/**
 * @file agent/subagent.ts
 * @description 子 Agent 派生与执行的共享内核：把「构造子系统词 / 工具表收权 / 初始化子会话 / 驱动 runAgent /
 *  采集 final / 异常熔断」封装为纯函数 runSubagent，供 spawn_agent（串行单派生）与 run_workflow（并行/流水线
 *  编排）复用，避免两处复制粘贴同一套深度检查 / manifest 加载 / 收权 / 中止逻辑。
 *
 *  设计契约：
 *  - 不做任何面向模型/用户的「文案包装」（🎉 汇报框、🚨 同步通知等留给调用方，spawn_agent 保持原输出不变）；
 *  - 支持续跑：spec.resumeSessionId 指向既有子会话时经 lineage 归属校验后复用其磁盘历史
 *    （fork 后跨时间线续跑同理），缺省新建；
 *  - 返回 { ok, output, sessionId, manifestName } 纯数据 —— 成功 output 为 final 文本，失败 output 为 ❌ 错误串；
 *  - 深度 / manifest / 崩溃 / 中止 / 外层异常均以 ok:false + 错误串表达，调用方据此决定如何呈现与聚合。
 */
import { runAgent } from "@/agent/runAgent.ts";
import { agentT } from "./strings.ts";   // ★ #15 屏显串双语（2026-12-03）
import { SUBAGENT_MODEL_NAME } from "@/llm/providers/deepseek/client.ts";
import { resolveModelWindow } from "@/config/index.ts";
import { buildContextMessages } from "@/session/content.ts";
import { appendMessage, readTranscriptLines, readSpawnIdentity, writeSpawnIdentity, SpawnIdentity } from "@/session/transcript.ts";
import { createUUID } from "@/common/index.ts";
import { RunAgentOptions } from "@/agent/type.ts";
import { toolFailure, CustomTool, MAX_AGENT_DEPTH, ToolContext } from "@/tool/type.ts";
import { getAgent, AgentManifest } from "@/agents/registry.ts";
import { dispatch } from "@/tool/hooks.ts";
import { ownerCanApprove } from "@/session/lineage.ts";
import { trackSubagentInFlight, releaseSubagentInFlight, notifySubagentDone, buildSubagentDoneReport } from "./agentWake.ts";

/**
 * 子 agent 工具收权黑名单：嵌套深度 ≥ 1 的子 agent 不再拥有 shell 执行（run_command）、
 * 递归删除（delete_path）与后台挂起（run_in_background）能力——前两者是爆炸半径最大的高危原语，
 * 后者在子 agent 场景无意义且失控（父 run 收尾时后台任务成孤儿，产物无人验收；
 * 审查报告 P1-8′，2026-10-20）。
 * 保留 read/edit/write（委派代码工作合理）；MUTATION/DANGER 仍各自走审批网关作为真正后盾。
 *
 * ★ P1-6 声明化：名单退化为「未声明 subagentAllowed 者的默认收权集合」——工具显式声明
 *   subagentAllowed:false 同样收权（新工具只声明不动名单），声明与名单任一命中即拒。
 * ★ 声明式子 Agent 的显式 tools 白名单会替代此黑名单（对标 Claude Code agents 的有意授权）；
 *   仅当未声明 tools（或缺省/空）时才回退此黑名单，保证现有 spawn_agent 行为不变。
 */
export const SUBAGENT_DENYLIST = new Set(["run_command", "delete_path", "run_in_background"]);

/**
 * 子 agent 工具表收权（纯函数，供单测）：manifest.tools 白名单优先（显式授权替代 deny-list）；
 * 未声明白名单时回退收权——工具声明 subagentAllowed:false 或命中 SUBAGENT_DENYLIST 均拒
 * （P1-6：新增高危工具只带声明即被正确收权，漏声明由名单兜底，fail-closed 双保险）。
 */
export const filterToolsForSubagent = (allTools: CustomTool[], manifest?: { tools: string[] }): CustomTool[] => {
    if (manifest && manifest.tools.length > 0) {
        // P1-MCP dispatcher 兼容：manifest 声明 mcp__*（旧逐工具名）、mcp_call 或 mcp_list_tools 时，
        //   一并授予两个恒定分发器工具（dispatcher 模式下全局表不再有 mcp__server__tool 独立名）。
        const wantsMcp = manifest.tools.some(t => t === 'mcp_call' || t === 'mcp_list_tools' || t.startsWith('mcp__'));
        return allTools.filter((t: any) => manifest.tools.includes(t.function.name)
            || (wantsMcp && (t.function.name === 'mcp_call' || t.function.name === 'mcp_list_tools')));
    }
    return allTools.filter((t: any) =>
        t.function.subagentAllowed !== false && !SUBAGENT_DENYLIST.has(t.function.name));
};

/**
 * 子代理模型解析（CC 多模型对齐方案 B+C，2026-12-18；纯函数，供单测）——对标 CC 优先级
 * 「调用参数 > 定义 model > env > 继承父会话模型」：
 *
 * | 层 | 来源 | 说明 |
 * |---|---|---|
 * | 1 | spec.model（spawn_agent/run_workflow 调用参数） | 自由字符串，typo 由 API 400 在子 run 内浮现 |
 * | 2 | manifest.model（.agent.md frontmatter） | 已有（loader 全链路落地） |
 * | 3 | SUBAGENT_MODEL_NAME（env DEEP_SEEK_SUBAGENT_MODEL，方案 C） | 空串=未设不参与解析 |
 * | 4 | ctx.model（父 run effectiveModel） | ★ 继承修正项：替代旧「undefined → runAgent 回退 env 常量 MODEL_NAME」 |
 *
 * 返回 undefined = 四层全未设（仅程序化直接调 runSubagent 且 ctx 无 model 时可能）——
 * RunAgentOptions.model=undefined → runAgent 仍回退 MODEL_NAME，旧兜底行为保留。
 * 命名与第一笔 resolvePlanModel 同范式（单一事实源纯函数）。
 */
export const resolveSubagentModel = (
    callModel: string | undefined,
    manifestModel: string | undefined,
    parentModel: string | undefined,
): string | undefined => {
    const byCall = callModel?.trim();
    if (byCall) return byCall;
    const byManifest = manifestModel?.trim();
    if (byManifest) return byManifest;
    if (SUBAGENT_MODEL_NAME) return SUBAGENT_MODEL_NAME;
    return parentModel?.trim() || undefined;
};

/** 单个子 agent 的派生规格（spawn_agent 与 run_workflow 的每个步骤均产出一个）。 */
export interface SubagentSpec {
    /** 交给子 agent 的具体微观任务描述。 */
    task: string;
    /** 声明式子 Agent 名称（命中 .deepseeker-code/agents/<name>.agent.md 则套用其专长词/工具白名单/model）。 */
    name?: string;
    /** 角色/专长补充（可选，声明式 agent 自带 role 时作补充，不覆盖 manifest.body）。 */
    role?: string;
    /**
     * 调用级模型覆盖（CC 多模型对齐方案 B，2026-12-18，优先级第 1 层）：本子 agent 用指定模型跑。
     * 任意模型 id 自由字符串（同 /model 哲学，不做白名单；typo 由 API 400 在子 run 内浮现）。
     * 完整优先级见 resolveSubagentModel：本参数 > manifest.model > env > 继承父会话模型。
     */
    model?: string;
    /**
     * 续跑目标：此前 spawn_agent 返回的 agent_id。给出则复用该子会话的磁盘历史（完整上下文恢复，
     * 不随主会话 fork 回滚——fork 只分叉对话，子 Agent 进展以磁盘现状为准）；缺省新建。
     * 归属校验经 session/lineage.ts（字符串派生链 ∪ fork 链），禁止跨会话复活他人子 Agent。
     */
    resumeSessionId?: string;
}

/** 在飞子 agent 会话 ID 集（同进程并发护栏：同 ID 二次续跑会交叉写坏 transcript，直接拒绝）。 */
const activeSubagents = new Set<string>();

/**
 * 失败文案（经 toolFailure 工厂取 ❌ 文本）：SubagentResult.output 保持纯文本契约
 * （SubagentStop hook 与 workflow 聚合均按字符串插值消费），结构化出口由调用方
 * spawn_agent 的 execute（tool/registry/agent.ts）在 !ok 分支经 asToolFailure 统一升格。
 */
const failText = (msg: string): string => toolFailure(msg).content;

/** 续跑首条 user 消息补充：父级对子会话历史零记忆（fork 时间线里此前的工具返回是孤儿占位文案），
 *  责成子 agent 先回顾进展再继续，汇报也要先概述（父级全靠汇报对齐）。
 *  放 user 段不进 system：续跑 system 与首跑逐字节一致，首轮可命中首跑写入的历史前缀（缓存友好）。 */
const RESUME_NOTE = [
    `\n# 【续跑说明】`,
    `你此前的工作历史已完整恢复到本次上下文（磁盘最新状态，可能比你上次记忆更新）。`,
    `请先对照历史简要回顾已完成 / 未完成部分，再继续执行新任务；最终汇报也请先概述此前进展。`,
].join("\n");

/**
 * P3-7 子 agent 进度节流器（纯逻辑抽出让单测可打）：累积 text.delta，按 throttleMs 节流、
 * 取最后「完整」行（已落 \n 的非空行；末元素是未写完的当前行不取）回调，限宽 120 字符。
 * now 可注入（单测用假时钟）。检查即武装（即便无完整行也推进节流点）——发送节奏恒 ≤1 条/秒。
 */
export const createProgressThrottler = (
    onEmit: (line: string) => void,
    throttleMs = 1000,
    now: () => number = Date.now,
): { push: (delta: string) => void } => {
    let acc = "";
    let lastAt = 0;
    return {
        push(delta: string): void {
            acc += delta ?? "";
            const t = now();
            if (t - lastAt < throttleMs) return;
            lastAt = t;
            const lines = acc.split("\n");
            const complete = lines.slice(0, -1).filter((l) => l.trim().length > 0);
            let last = complete[complete.length - 1] ?? "";
            if (!last) return;
            if (last.length > 120) last = last.slice(0, 119) + "…"; // 进度行限宽，防巨量单行刷屏
            onEmit(last);
        },
    };
};

/** runSubagent 的返回：纯数据，调用方据此包装文案 / 聚合。 */
export interface SubagentResult {
    /** 是否成功拿到 final 文本（深度/manifest/崩溃/中止/异常均 false）。 */
    ok: boolean;
    /** 成功=final 文本（或兜底摘要）；失败=❌ 错误串（调用方可直接透传给模型）。 */
    output: string;
    /** 子会话 ID（追溯 / 调试用）。 */
    sessionId: string;
    /** 命中的声明式 agent 名（未用声明式则 undefined）。 */
    manifestName?: string;
    /**
     * ★ 子代理异步化（agentWake）：终态分类——完成汇报经 buildSubagentDoneReport 按此标注
     * 「final（正常完成）/ aborted（被中止）/ error（异常）」，主 agent 据此决定续推或止损。
     * ok=true ⇒ 'final'（含「未取到结构化 final」的兜底摘要——run 本身正常结束）；
     * ok=false 按成因分流：中止='aborted'，崩溃/异常/未知='error'。
     */
    status: "final" | "aborted" | "error";
}

/** 派生前置校验与计算的产物（spawn_agent 异步首 yield 之前完成——不含任何运行期副作用）。 */
export interface PreparedSubagent {
    /** 子会话 ID（新建=本会话派生的 __sub__ UUID；续跑=resumeSessionId）。即对外 agent_id。 */
    subSessionId: string;
    /** 是否续跑既有子会话。 */
    resuming: boolean;
    /** 命中的声明式 agent（未用声明式则 undefined）。 */
    manifest?: AgentManifest;
    /** 子系统词（message[0]，同会话恒定内容——缓存友好设计见 prepareSubagent 内注释）。 */
    subSystem: string;
    /** 首条 user 消息（task/role/续跑说明等 per-spawn 可变注入）。 */
    subTaskPrompt: string;
    /** 收权后的子 agent 工具表。 */
    toolSchemas: CustomTool[];
    /** ★ 解析后的子 agent 生效模型（方案 B，2026-12-18，resolveSubagentModel 四层优先级产物）：
     *  undefined=四层全未设（RunAgentOptions.model=undefined → runAgent 回退 activeProvider.fallbackModel，
     *  智谱接入方案 §1 收口后）。
     *  runPreparedSubagent 三处消费点（vision 闸门 / modelWindow / RunAgentOptions.model）统一用它。 */
    resolvedModel?: string;
    /** SubagentStart/Stop hook 上下文。 */
    startCtx: { sessionId: string; parentSessionId: string; task: string; depth: number; name?: string; cwd?: string };
    /** 任务摘要（完成汇报的括注，取 task 前 60 字符）。 */
    taskBrief: string;
    /** ★ 首派身份（新派生才产；续跑=undefined 不改写——首派声明是事实源）：显式给过的 name/model，
     *  runPreparedSubagent 落盘 sidecar，续跑不重传时据此找回（2026-12-24 resume 静默丢 manifest 修复）。 */
    identity?: SpawnIdentity;
}

/** prepareSubagent 的返回：校验失败（深度/续跑形态/归属/并发/存在性/manifest 未命中）→ ok:false + ❌ 文案。 */
export type PrepareOutcome =
    | { ok: false; error: string }
    | { ok: true; prepared: PreparedSubagent };

/**
 * 派生前置阶段：校验（深度/续跑/manifest）+ 计算（子系统词/任务词/工具表/hook 上下文），零运行期副作用。
 *
 * ★ 与 runPreparedSubagent 拆分的动因（子代理异步化，方案《子代理异步化与完成唤醒》§4.1）：
 *   spawn_agent 改 async* 后，全部校验与计算须在**首个 yield 之前**完成——校验失败可当场同步
 *   返回错误（模型立即看到，不产生唤醒）；真正的 runAgent 驱动（可能数分钟）挂在 yield 之后，
 *   以 generator 挂起形态在后台进行，完成经 agentWake.notifySubagentDone 回流。
 */
export const prepareSubagent = async (
    spec: SubagentSpec,
    ctx: ToolContext,
    getGlobalTools: () => CustomTool[],
): Promise<PrepareOutcome> => {
    const { task, name, role, resumeSessionId } = spec;
    const resuming = typeof resumeSessionId === "string" && resumeSessionId.length > 0;

    // ★ 深度熔断：达到 MAX_AGENT_DEPTH 禁止继续向下嵌套（与原 spawn_agent 一致）
    if (ctx.depth >= MAX_AGENT_DEPTH) {
        return { ok: false, error: failText(agentT().subDepthFuseFail(MAX_AGENT_DEPTH)) };
    }

    // ★ 续跑前置校验（形态 / 归属 / 并发 / 存在性），全部通过才允许复用既有子会话；任一失败即拒，不静默降级为新建
    if (resuming) {
        const target = resumeSessionId!;
        if (!target.includes("__sub__")) {
            return { ok: false, error: failText(agentT().subResumeBadId(target)) };
        }
        if (!ownerCanApprove(target, ctx.sessionId)) {
            return { ok: false, error: failText(agentT().subResumeCrossSession(target)) };
        }
        if (activeSubagents.has(target)) {
            return { ok: false, error: failText(agentT().subResumeConcurrent(target)) };
        }
        const existing = await readTranscriptLines(target);
        if (existing.length === 0) {
            return { ok: false, error: failText(agentT().subResumeNoTranscript(target)) };
        }
    }

    const subSessionId = resuming ? resumeSessionId! : `${ctx.sessionId}__sub__${createUUID()}`;
    const parentSystemPrompt = ctx.parentSystemPrompt || '';

    // ★ 续跑身份找回（2026-12-24 缺陷候补转正）：resume 不重传 name/model 时从首派 sidecar 自动找回——
    //   旧形态静默回落「通用模板人设 + 会话默认模型」（真机实证：评估/验收首派 DS 报错后续跑全跑
    //   glm-5.3-flash，manifest.model 与人设/工具白名单一并丢失）。显式传参仍胜出（调用参数 > 首派声明
    //   > manifest/env/父模型常规链）。sidecar 缺失/损坏 → 找回跳过，行为与旧版一致（不劣化）。
    let effName = name;
    let effModel = spec.model;
    if (resuming && (!effName || !effModel)) {
        const identity = await readSpawnIdentity(resumeSessionId!);
        if (identity) {
            if (!effName && typeof identity.name === "string" && identity.name) effName = identity.name;
            if (!effModel && typeof identity.model === "string" && identity.model) effModel = identity.model;
        }
    }

    // ★ 声明式子 Agent：name 显式给出（或续跑找回）→ 按 manifest 声明加载；未命中 → 显式报错（不静默回退）
    const manifest = effName ? getAgent(effName) : undefined;
    if (effName && !manifest) {
        return { ok: false, error: failText(agentT().subDeriveNameNotFound(effName)) };
    }

    // ★ 子系统词：声明式 agent 用其 manifest.body；否则用精炼的默认模板（防上下文轰炸）。
    //   ★ 缓存友好（DS 前缀缓存以 message[0] 起逐字节匹配，tools 段不贡献命中）：system 段只留同会话
    //   恒定内容——task 大纲/角色补充/续跑说明全部挪到首条 user 消息（subTaskPrompt）。此前 task/role 编在
    //   system 里导致每个子 run 的 sysHash 互不相同，同批并行派生首轮前缀在 system 即分叉、DS 端首轮恒
    //   0%（实测 20 子 run × ~15k 全价 miss，占当日成本 ~3/4）；挪后同 manifest 的兄弟派生 system 逐字节
    //   一致可互相命中首轮前缀，续跑（RESUME_NOTE 同步挪出）首轮也能命中首跑写入的历史前缀。
    // ★ F2（§6.1）汇报要求：两分支模板尾部统一追加（常量保证逐字节一致）。措辞定稿一次上——
    //   子系统词是子 agent 前缀缓存的一部分，每次微调 = 所有声明式模板全价 re-prefill 一次。
    const SUBAGENT_REPORT_REQ = `【汇报要求】最终汇报控制在一屏内：已完成/改动点（文件路径）/验证结果/未完成项。不要复述过程与工具输出——父级可直接经 resume 追问细节。`;
    const subSystem = (manifest
        ? [
            `# 子 Agent 身份：${manifest.name}`,
            manifest.body,
            `\n# 任务上下文`,
            `当前所处的任务执行嵌套深度: Depth ${ctx.depth + 1} / ${MAX_AGENT_DEPTH}`,
            `\n# 【继承的全局代码规范】`,
            parentSystemPrompt,
            SUBAGENT_REPORT_REQ,
        ].filter(Boolean).join("\n")
        : [
            `# 任务上下文`,
            `当前所处的任务执行嵌套深度: Depth ${ctx.depth + 1} / ${MAX_AGENT_DEPTH}`,
            `\n# 【核心重构铁律】`,
            `你直接共享并操作本地文件系统。当你对文件全量写入或局部修改时，必须确保操作的绝对精准。完成指定子任务后，请使用最终的文本总结向父级 Agent 交付结果。`,
            `\n# 【继承的全局代码规范】`,
            parentSystemPrompt,
            SUBAGENT_REPORT_REQ,
        ].join("\n"));

    // ★ per-spawn 可变注入（角色/任务/续跑说明）并入首条 user 消息，不进 system（缓存友好，见上）
    const subTaskPrompt = [
        role ? (manifest ? `# 本次角色补充: ${role}` : `【你的专属角色】: ${role}`)
            : (manifest ? "" : `【你的专属角色】: 专注执行特定局部子任务的独立智能体助手`),
        task,
        ...(resuming ? [RESUME_NOTE] : []),
    ].filter(Boolean).join("\n\n");

    // ★ 工具表：manifest.tools 非空 → 显式 allowlist（替代 deny-list）；否则回退收权过滤（声明 subagentAllowed:false / 名单兜底）。
    const allTools = getGlobalTools();
    const toolSchemas = filterToolsForSubagent(allTools, manifest);

    // ★ 模型解析（方案 B+C，2026-12-18）：调用参数（或续跑找回的首派声明）> manifest.model > env
    //   DEEP_SEEK_SUBAGENT_MODEL > 父模型继承（ctx.model，修正项——替代旧「undefined 回退 env 常量 MODEL_NAME」）。
    //   收敛于纯函数 resolveSubagentModel 单点，runPreparedSubagent 三处消费点（vision 闸门/窗口/RunAgentOptions）统一用 resolvedModel。
    const resolvedModel = resolveSubagentModel(effModel, manifest?.model, ctx.model);

    console.log(agentT().subSpawnConsole(resuming, ctx.depth + 1, MAX_AGENT_DEPTH, subSessionId, manifest?.name ?? "", task.slice(0, 50) + "..."));

    // ★ P1-8 SubagentStart/Stop hook 上下文（prepare 期组装——纯数据；dispatch 在 run 期）
    const startCtx = { sessionId: subSessionId, parentSessionId: ctx.sessionId, task, depth: ctx.depth + 1, name: manifest?.name, cwd: ctx.cwd };
    // 首派身份（新派生才产；显式给过的 name/model）——runPreparedSubagent 落盘 sidecar 供续跑找回
    const identity: SpawnIdentity | undefined = resuming ? undefined : { name: manifest?.name, model: spec.model };
    return { ok: true, prepared: { subSessionId, resuming, manifest, subSystem, subTaskPrompt, toolSchemas, resolvedModel, startCtx, taskBrief: task.slice(0, 60), identity } };
};

/**
 * 运行已 prepared 的子 agent（runAgent 递归驱动），采集其 final 文本。
 *
 * ★ 并发护栏（同 ID 在飞拒续跑，transcript 单写者）与在飞归属登记都在函数体**最前的同步前缀**：
 *   prepare 放行 ⇒ 护栏必登记。若挂到首个 await 之后，spawn_agent 异步化下宿主中止（执行层
 *   gen.return 拦在 generator 的 await 前）可能令本函数永不执行而校验已放行——同步登记封死该窗口。
 *   finally 统一释放（正常/中止/崩溃均走此），与 prepare 校验的 check-then-act 窗口同原实现。
 */
export const runPreparedSubagent = async (prepared: PreparedSubagent, ctx: ToolContext, opts?: { notifyDone?: boolean }): Promise<SubagentResult> => {
    const { subSessionId, manifest, subTaskPrompt, subSystem, toolSchemas, resolvedModel, startCtx, resuming, identity } = prepared;
    const manifestName = manifest?.name;

    activeSubagents.add(subSessionId); // 同 ID 并发护栏（新建 UUID 天然不撞，续跑同会话在此拦住）——须在首个 await 前的同步前缀（见上注）
    trackSubagentInFlight(ctx.sessionId, subSessionId); // ★ agentWake：在飞归属（waitSessionQuiescent 的收敛判据）
    // ★ UI 侧「运行中子 agent」计数（对标 CC「● N agent」）：add 后立即发 start，finally delete 后发 stop——
    //   running 取 Set.size（进程级真值），正常/中止/崩溃均经 finally 收敛回 0；嵌套子 agent 同通道汇入，计数天然准确。
    ctx.onUIEvent?.({ type: 'subagent.count', running: activeSubagents.size, phase: 'start', name: manifest?.name, depth: startCtx.depth });
    try {
        // ★ 首派身份落盘（护栏同步前缀之后才允许 await；新派生才写、续跑不改写——首派声明是事实源）。
        //   失败静默（找回是增益不是依赖：漏写仅致续跑回退旧解析链，不劣化现状）。
        if (!resuming && identity && (identity.name || identity.model)) {
            await writeSpawnIdentity(subSessionId, identity);
        }
        // 构建并初始化子智能体的独立消息队列
        // ★ 生效模型同源传入（方案 B resolvedModel，含继承修正），子 agent vision 闸门按其判定；工作窗口与下方传给
        //   runAgent 的 modelWindow 同一表达式（交接保留的额度随它走）。
        const subWindow = resolvedModel && resolvedModel !== ctx.model ? resolveModelWindow(resolvedModel) : ctx.modelWindow;
        const subMessages = await buildContextMessages(subSessionId, { role: "user", content: subTaskPrompt }, subSystem, resolvedModel, subWindow);
        await appendMessage({ sessionId: subSessionId, role: 'user', content: subTaskPrompt });

        let subResult = "";
        let hasFinalResult = false;

        const subOptions: RunAgentOptions = {
            sessionId: subSessionId,
            cwd: ctx.cwd, // ★ 透传父级工作目录，子 agent 的 hook/工具相对路径与父级一致
            toolSchemas,
            abortSignal: ctx.abortSignal,
            // ★ P1-4：生效模型（方案 B resolvedModel：调用参数 > manifest > env > 父模型继承）与父模型
            //   【不同】时窗口按子模型解析（MODEL_WINDOWS 表 / 全局回退）；继承态（含显式指定与父同 id）
            //   沿用父的 ctx.modelWindow——保留宿主单 run 窗口覆写（如 eval windowTokens），否则匿名子代理
            //   会丢掉该覆写。四层全未设（仅程序化直调可能）同样继承父窗口不变。
            modelWindow: resolvedModel && resolvedModel !== ctx.model ? resolveModelWindow(resolvedModel) : ctx.modelWindow,
            depth: ctx.depth + 1,
            keepRecentUnits: ctx.keepRecentUnits,
            compactRatio: ctx.compactRatio,
            parentSystemPrompt: ctx.parentSystemPrompt,
            events: ctx.events,
            onUIEvent: ctx.onUIEvent, // ★ 必须透传：否则子 agent 调用需审批工具时前端收不到弹窗，waitForUserApproval 永久挂起（死锁）
            requestApproval: ctx.requestApproval, // ★ 同步透传宿主审批钩子，子 agent 高危工具仍走同一审批通道
            ideAction: ctx.ideAction, // ★ IDE 桥透传：ide_diagnostics 等 SAFE 只读动作子 agent 也可用（缺省 undefined → 工具自隐藏）
            permissionMode: ctx.permissionMode, // ★ P1-6 透传：子 agent 工作区文件编辑也走 auto 分类器
            noEarlyFinal: true, // ★ 子 agent final 是交付父级的汇报，EARLY_FINAL 误推一轮纯浪费；父可经续跑纠错
            model: resolvedModel, // ★ per-agent 生效模型（方案 B：调用参数 > manifest > env > 父模型继承）；undefined 时 runAgent 仍回退全局 MODEL_NAME
            costSink: ctx.reportCost, // ★ 子 run 成本回灌父累计器（成本信任链第二环 E1）：父预算自动继承约束
            budgetCheck: ctx.budgetCheck, // ★ P1-5 预算熔断链式透传：子 runAgent 轮边界探测父预算，超支即收尾（不等烧完）
        };

        // ★ P1-8 SubagentStart：子 agent 实际启动（观察事件；声明式名/深度/任务供 hook 记录/计量）
        await dispatch('SubagentStart', startCtx);

        // ★ 异步生存流的异常与中止熔断监控；SubagentStop 在 finally 统一收尾（正常/中止/崩溃均触发）
        let result: SubagentResult | undefined;
        // ★ P3-7 中间叙述透出：text.delta 经节流器取最后**完整**行转发 onUIEvent——
        //   长任务几分钟里用户不再只看「● N agent」计数器（静默被当卡死是 P1-3 同族问题）。
        //   纯 UX 旁路：只读 e.type、不经手任何控制流，final 语义不变。
        //   ★ I-7（内核审查报告第三批，2026-10-20）：带 agentKey（子会话 id，唯一）+ name（manifest 名）
        //   ——并发多子 agent 时前端按 key 各占一行（原单行槽 last-writer-wins 只见最后说话者）。
        const progress = createProgressThrottler((line) => ctx.onUIEvent?.({ type: 'subagent.progress', text: line, agentKey: subSessionId, name: manifest?.name }));
        try {
            for await (const e of runAgent(subMessages, subOptions)) {
                if (ctx.abortSignal?.aborted) {
                    result = { ok: false, output: failText(agentT().subAborted), sessionId: subSessionId, manifestName: manifest?.name, status: "aborted" };
                    break;
                }
                if (e.type === 'final') {
                    subResult = e.text;
                    hasFinalResult = true;
                } else if (e.type === 'text.delta') {
                    progress.push(e.text ?? "");
                }
            }
            if (result === undefined) {
                // 生成器异常结束未返回 final 文本 → 抓取兜底摘要
                if (!hasFinalResult || !subResult.trim()) {
                    subResult = agentT().subNoStructuredFinal(subSessionId);
                }
                result = { ok: true, output: subResult, sessionId: subSessionId, manifestName: manifest?.name, status: "final" };
            }
        } catch (streamError: any) {
            result = { ok: false, output: failText(agentT().subCrash(streamError.message)), sessionId: subSessionId, manifestName: manifest?.name, status: "error" };
        } finally {
            // ★ P3-7：子 agent 结束（正常/中止/崩溃均走此）→ 通知前端清瞬态进度行
            try { ctx.onUIEvent?.({ type: 'subagent.progress', text: "", done: true, agentKey: subSessionId }); } catch { /* 纯 UX 旁路不击垮收尾 */ }
            // ★ P1-8 SubagentStop：观察事件，best-effort（hook 异常不击垮子 agent）。output 截断防巨量回灌 hook
            if (result) {
                await dispatch('SubagentStop', { ...startCtx, ok: result.ok, output: result.output.slice(0, 2000) }).catch((e: any) => console.warn(agentT().subStopHookWarn(e?.message ?? String(e))));
            }
        }
        // ★ agentWake（异步化）：完成回调先于在飞释放——notify→pump 同步占 busyRuns，release 才触发
        //   quiescence 等待者，waitSessionQuiescent 因此真正意味着「无在跑 run、无待发唤醒」（batch 验收
        //   不会与最后一次唤醒 run 赛跑）。默认关闭：hooks/workflow 深层步骤/直调 runSubagent 的调用方
        //   行为零变化，仅 spawn_agent 工具层显式开启；aborted 不回调（宿主中止 → 无中止后唤醒红线）。
        if (opts?.notifyDone && result && result.status !== "aborted") {
            try {
                await notifySubagentDone(ctx.sessionId, buildSubagentDoneReport(subSessionId, prepared.taskBrief, { status: result.status, output: result.output }));
            } catch { /* 完成回调失败不影响子 run 交付 */ }
        }
        return result ?? { ok: false, output: failText(agentT().subDeriveFailUnknown), sessionId: subSessionId, manifestName: manifest?.name, status: "error" };
    } catch (error: any) {
        return { ok: false, output: failText(agentT().subDeriveFail(error.message)), sessionId: subSessionId, manifestName: manifest?.name, status: "error" };
    } finally {
        activeSubagents.delete(subSessionId); // 释放并发护栏（正常/中止/崩溃均走此）
        releaseSubagentInFlight(ctx.sessionId, subSessionId); // ★ agentWake：撤在飞归属 + 唤醒 quiescence 等待者
        ctx.onUIEvent?.({ type: 'subagent.count', running: activeSubagents.size, phase: 'stop', name: manifestName, depth: startCtx.depth }); // 计数收敛（与 start 配对）
    }
};

/**
 * 派生并运行单个子 agent（prepare + run 组合）。保留单入口：run_workflow 与既有 e2e 单测同源复用。
 *
 * @param spec        任务规格（task / name / role / resumeSessionId）
 * @param ctx         父级工具上下文（透传 cwd / abortSignal / requestApproval / onUIEvent / permissionMode 等）
 * @param getGlobalTools 运行时获取完整工具表的闭包（规避定义期循环依赖，与 spawn_agent 同源）
 * @returns {@link SubagentResult}；调用方负责文案包装与聚合
 */
export const runSubagent = async (
    spec: SubagentSpec,
    ctx: ToolContext,
    getGlobalTools: () => CustomTool[],
): Promise<SubagentResult> => {
    const prep = await prepareSubagent(spec, ctx, getGlobalTools);
    if (!prep.ok) {
        return { ok: false, output: prep.error, sessionId: "", status: "error" };
    }
    return runPreparedSubagent(prep.prepared, ctx);
};
