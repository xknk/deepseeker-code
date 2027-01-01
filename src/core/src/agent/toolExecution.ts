/**
 * @file agent/toolExecution.ts
 * @description 单个 tool_call 的完整处理（纯函数）：解析→终结/abort 判定→匹配→权限→保护路径→
 *  灾难命令→锁→分类器审批→pre-hook→undo 备份→execute→verify→post-hook→脱敏→截断→outputFilter。
 *
 *  从 runAgent 抽出（原内联闭包），把运行期状态显式打包成 ToolCallContext，使本函数可被
 *  toolScheduling 的 Promise.all 并发调用，且不依赖任何 agent 主循环闭包。
 *  纯数据契约：不 yield / 不 message.push / 不 appendMessage——副作用（yield tool.end / message.push /
 *  appendMessage）由调度层（toolScheduling）统一 flush。
 */
import { truncateToolResult } from "./truncate.ts";
import { collectToolResult } from "./toolResultCollect.ts";
import { agentT } from "./strings.ts";
import { ToolContext, ToolSafetyLevel, ToolExecutionResultStatus, ToolExecuteResult } from "@/tool/index.ts";
import { validateToolArgs } from "@/tool/argsValidator.ts";
import { requestApproval, isProtectedWrite, getActiveWorkspaceRoot, isOutsideBoundaryRoots, type ApprovalGateResult } from "@/tool/guard.ts";
import { checkPermission } from "@/tool/permissions.ts";
import { markExternalContent } from "@/tool/provenance.ts";
import { runPreHooks, runPostHooks } from "@/tool/hooks.ts";
import { computeLockKey, isLockHeld } from "@/tool/lockManager.ts";
import { runBackgroundTool } from "./backgroundTool.ts";
import { beforeMutationBackup } from "@/tool/undo/backup.ts";
import { runAutoCheck, matchCommandDeny, matchBuiltinDeny, isReadOnlyCommand, isScriptRunnerCommand } from "@/tool/autoPermission.ts";
import { resolveMcpPermissionName } from "@/tool/mcp/loader.ts";
import { appConfig } from "@/config/index.ts";
import path from "path";
import fsSync from "fs";
import { writeSidecarArchive } from "@/session/sidecar.ts";
import { sliceHeadNoSplit } from "@/session/content.ts";
import { RunAgentEvents, PermissionMode, AuxUsageReporter } from "./type.ts";
import { UIEvent, TraceDecisionSource } from "@/observability/type.ts";
import { withToolTraceSpan, captureAgentError } from "@/observability/sentryTrace.ts";
import { RequestApprovalFn, RequestQuestionFn, RequestIdeActionFn } from "@/host/type.ts";
import { planFilePath } from "./planMode.ts";

// ★ #28 卡 1：run_command 自动转后台哨兵（⟦DSC_BG⟧，定义在 tool/registry/command.ts）。
//   字面量与正则源同值——autoBg 信号判定与 AUTO_BG_SENTINEL_RE 同口径（尾部命中），
//   若 command.ts 侧改哨兵，本常量与源文件字面量同步改（scan 测试钉住两处一致）。
const AUTO_BG_SENTINEL_SOURCE = "⟦DSC_BG⟧";

// ★ #8b（2026-09-16）：成败前缀嗅探通道（FAILED_PREFIXES + explicitOk）结构性退役——
//   ok 判定唯一来源是本函数内 resultStatus 结构化跟踪：execute 返回的 ToolExecuteResult.status /
//   verifyResult 的 FAILED / 各拒绝路径显式置 failed。文案不再承载成败语义，动态透传的命令 stdout
//   恰以 "❌" 等前缀开头不再被误判失败（路线 #8 痛点修正）。防漂移断言见
//   tests/tool-failure-consistency.test.ts（C 规则：本文件不得再出现嗅探设施）。

/**
 * 应用工具声明的隐私脱敏规则（防云端模型读到 .env / 密钥等机密）：
 *  - RegExp[]：逐条全局替换为 [MASKED_SECRET]；
 *  - 函数：交由工具自定义脱敏（可结合 args 动态决策）。
 * 容错优先：脱敏异常返回原文，绝不阻断工具结果回灌。
 */
export const applyPrivacyMasking = (
    rules: RegExp[] | ((args: any, rawOutput: string) => string) | undefined,
    args: any,
    output: string,
): string => {
    if (!rules) return output;
    try {
        if (typeof rules === 'function') return rules(args, output);
        let masked = output;
        for (const re of rules) {
            const flags = re.flags.includes('g') ? re.flags : re.flags + 'g';
            masked = masked.replace(new RegExp(re.source, flags), '[MASKED_SECRET]');
        }
        return masked;
    } catch {
        return output;
    }
};

/**
 * 单个 tool_call 的处理结果（processToolCall 返回）。纯数据——副作用（yield tool.end / message.push /
 * appendMessage）由分波调度层统一 flush，使 processToolCall 可被 Promise.all 并发调用。
 */
export type ToolCallOutcome = {
    toolCallId: string;
    calledName: string;
    calledArgs: any;
    resultForModel: string;
    resultForUser: string;
    ok: boolean;
    aborted?: boolean;
    /** ★ P1-6 声明化终结：kind 随工具声明 terminal 分流（plan_exit→exit_plan_mode 语义 / plan_enter→enter_plan_mode
     *  语义 / generic=通用终结：结果只给用户、不再回喂模型续推）。 */
    terminal?: { kind: 'exit_plan_mode' | 'enter_plan_mode' | 'generic'; plan?: string; reason?: string };
    /** ★ read_image 附带图像（base64 只在此中转，不进 resultForModel 文本）——调度层注入 user 附件消息 */
    imageAttachments?: ToolExecuteResult['images'];
    /** ★ #28 卡 1（2026-12-31）收尾提醒闸的信号快照：denied=被闸门/审批拒（参数校验失败不算）；
     *  readOnly=SAFE 免审工具；awaitingUser=ask_question 没拿到回答；autoBg=命令被自动转后台。
     *  计划门禁拒绝（resolveEarlyOutcome 提前 return）与调研暂停拒绝不置本字段——它们是模式指引，
     *  不是「被拦」，收尾提醒闸不吃这个信号（有 PLAN_REJECT/调研暂停自己的提醒链）。 */
    denied?: boolean;
    readOnly?: boolean;
    awaitingUser?: boolean;
    autoBg?: boolean;
};

/**
 * processToolCall 运行期依赖的上下文（原 runAgent 闭包变量的显式打包）。
 * 每轮推理后由主循环/调度层构造一次，透传给本函数。逐字段比对 ToolContext，避免漏传
 * onUIEvent/requestApproval/requestQuestion/permissionMode（subagent 透传这些给子 agent toolCtx，漏传则审批死锁）。
 */
/**
 * ★ P2-11（内核审查报告第三批，2026-10-20，轻量落地）：宿主通道/运行期可选字段全部 required
 * （类型含 undefined）。原「逐字段比对避免漏传」是手工纪律（toolScheduling 注释自承）——可选字段
 * 下 runAgent 构造处漏写属性名编译器不报错，字段一多漂移必现（planWriteRejections/budgetCheck
 * 两批各加一个即是信号）。required 化后：新增字段忘在构造处对齐 → TS「missing property」编译错，
 * 手工纪律退役为编译期穷尽。值语义不变（`field: T | undefined`，消费点 `?.()` 照旧）。
 */
export type ToolCallContext = {
    sessionId: string;
    cwd: string;
    depth: number;
    round: number;
    startTime: number;
    llmDecisionSource: TraceDecisionSource;
    signal: AbortSignal | undefined;
    rawTools: any[];
    events: RunAgentEvents;
    permissionMode: PermissionMode | undefined;
    /** ★ P0-A 计划模式（runtime 档执行层门禁用）：计划期写工具在 processToolCall 拒绝，工具表不裁剪（保前缀缓存）。 */
    planMode: boolean | undefined;
    onUIEvent: ((evt: UIEvent) => void) | undefined;
    requestApproval: RequestApprovalFn | undefined;
    requestQuestion: RequestQuestionFn | undefined;
    ideAction: RequestIdeActionFn | undefined;
    keepRecentUnits: number;
    compactRatio: number;
    modelWindow: number;
    parentSystemPrompt: string;
    /** ★ P2-1 本时刻上下文用量估算（token，estReal 口径）：截断预算随窗口余量自适应收缩。
     *  每轮构造 toolCallCtx 时算一次（已含本轮 assistant，常数近似足够，不逐工具更新）；
     *  undefined → 不缩放，截断行为逐字节不变（向后兼容）。 */
    contextTokensEst: number | undefined;
    /** ★ P3-8 run 级 read_file 读取追踪（runAgent 每 run 建一个 Map、逐轮传同一引用），见 ToolContext.readTracker。 */
    readTracker: Map<string, { mtimeMs: number; count: number }> | undefined;
    /** ★ 子 run 成本回灌父累计器（成本信任链第二环 E1），见 ToolContext.reportCost。 */
    reportCost: ((yuan: number) => void) | undefined;
    /** ★ 按次计费工具成本上报（DeepSeek Search/Fetch），见 ToolContext.toolCostSink。 */
    toolCostSink: ((yuan: number) => void) | undefined;
    /** ★ 辅助模型用量上报（成本信任链 P0-2），见 ToolContext.onAuxUsage。 */
    onAuxUsage: AuxUsageReporter | undefined;
    /** ★ P1-7 计划拒绝熔断：计划期非 SAFE 工具被拒时增量回调（每次 +1）；计数器与熔断判定在 runAgent。 */
    planWriteRejections: ((delta: number) => void) | undefined;
    /** ★ P1-5 子任务预算熔断探测，见 ToolContext.budgetCheck（经此透传给 runSubagent → 子 runAgent）。 */
    budgetCheck: (() => boolean) | undefined;
    /** ★ A 批批级输出字符上限（仅并行批且批内工具数 ≥ 2 时由调度层分摊下发）：
     *  finalizeOutcome 取 min(工具自身 maxOutputCharacters, 本值) 后再走 fill 缩放。
     *  undefined = 不设批级上限（单工具 / 串行 / 去重复用路径），截断行为与改前逐字节一致。
     *  read_file 单次 128K × 并行 N 个无总量控制会一次注入十余万 token 直击压缩阈值——本字段把
     *  「距压缩阈值的剩余窗口」按批分摊，目标是降低压缩触发频率（降频非消灭，越阈由 ensureFitsWindow 兜底）。 */
    batchBudgetChars: number | undefined;
    /** ★ T1 VERIFY_UNPROVEN 武装/解除信号（2026-11-13）：工具执行【后】的结局回传（name/args/ok）。
     *  在 processToolCall 包装层单点调用——processToolCallInner 有 6+ 个提前 return（计划类/中止/
     *  审批拒绝/校验失败…），只有包装层能无遗漏拿到最终结果；aborted:true 的 outcome 也回传
     *  （ok:false 天然不武装，不必特判）。回调自身异常由消费侧 catch，不影响工具结果。
     *  ★ #28 卡 1（2026-12-31）扩第 4 参 meta（denied/readOnly/awaitingUser/autoBg）：收尾提醒闸
     *  「正当停下不推」的三类信号源；缺省 undefined = 调度器不判（向后兼容）。 */
    onToolOutcome: ((name: string, args: any, ok: boolean, meta?: { denied?: boolean; readOnly?: boolean; awaitingUser?: boolean; autoBg?: boolean }) => void) | undefined;
    /** ★ 父 run 实际生效模型（方案 B 继承修正，2026-12-18）：runAgent 注入 effectiveModel，
     *  经 processToolCallInner 转成 toolCtx.model 供 spawn_agent/run_workflow 的子代理继承链消费。 */
    model: string | undefined;
    /** ★ 卡 3（2026-12-30）调研停滞暂停读取：生效期间计划门禁拒绝读取/搜索/命令类工具（见 resolveEarlyOutcome）。
     *  调度器（nudges.planResearchPaused）每轮构造 toolCallCtx 时读。 */
    planResearchPaused: boolean | undefined;
    /** ★ 卡 3：暂停成立时的已完成调研轮数（拒绝文案「调研已 N 轮」用）。 */
    planResearchPausedRounds: number | undefined;
    /** ★ 卡 3：暂停期拒绝独立计数回调（runAgent 累计，达 PLAN_RESEARCH_FORCE_AT 轮边界强制收尾；
     *  刻意不碰 PLAN_REJECT 的计数与阈值）。 */
    planResearchRejections: ((delta: number) => void) | undefined;
};

/**
 * P2-1 截断预算随窗口余量自适应（纯函数，供单测）：
 *  - fill≤0.5 原值（半满以下不干预——小结果不缩，省下的没几个 token，白添截断噪声）；
 *  - 0.5<fill≤0.85 线性降到 0.4×base；
 *  - fill>0.85 取 0.35×base（已近满窗，最坏组合「最满时来最大输出」正是高发压缩诱因）；
 *  - 下限 2000 字符（且绝不高于 base——极小自定义预算不被「下限」反向抬高）。
 * fill 缺省/非有限 → 原值（缺省路径逐字节不变）。
 */
export const scaleTruncBudget = (base: number, fill: number | undefined): number => {
    if (!Number.isFinite(base) || base <= 0) return base;
    if (fill === undefined || !Number.isFinite(fill) || fill <= 0.5) return base;
    const floor = Math.min(base, 2000);
    if (fill > 0.85) return Math.max(floor, Math.floor(base * 0.35));
    const factor = 1 - ((fill - 0.5) / 0.35) * 0.6; // (0.5,1.0] → (0.85,0.4] 线性内插
    return Math.max(floor, Math.floor(base * factor));
};

/**
 * ★ P2-10（内核审查报告第四批，2026-10-21）：processToolCall 的可变中间态——原闭包局部变量
 *   （calledName/calledArgs/result/denied/…）显式打包，供各阶段函数共享。字段随阶段推进填充：
 *   pre-hook argsOverride 改写 calledArgs、各拒绝路径置 denied/result、execute 填 result/images。
 */
type ToolCallState = {
    calledName: string;
    calledArgs: any;
    parseFailed: boolean;
    matchedTool: any | undefined;
    result: string;
    // ★ #8b 结构化成败跟踪（替代 FAILED_PREFIXES 前缀嗅探 + explicitOk 手工短路）：
    //   默认 success；拒绝/熔断/解析失败/verifyResult FAILED 显式置 failed。文案只是呈现，成败看状态。
    resultStatus: ToolExecuteResult['status'];
    errorCategory: ToolExecuteResult['errorCategory'];
    denied: boolean;
    /** PostToolUse hook 改写的模型视图结果（在 outputFilter 之后套用；用户视图 resultForUser 不动） */
    postHookOverride: string | undefined;
    /** 视觉读取：工具结果附带的 images（read_image）——不在 result 文本里（base64 三不进），
     *  由调度层在本波工具 flush 完后组装成独立 user 附件消息（tool role 携带 image part 会被端点 400）。 */
    imageAttachments: ToolExecuteResult['images'];
    /** isSync:false 后台工具标记 + 互斥锁 key（安全链中段判定，execute 阶段消费）。 */
    isBgTool: boolean;
    lockKey: string | null;
    /** ★ P1-B（终审，2026-11-19）：本次审批的触发原因——宿主（尤其无人值守的 batch）据此裁决：
     *  'provenance' = 内容/来源不可信（不接受"白名单自动放行"，必须人工或直接拒绝）。
     *  缺省 undefined = 常规 safetyLevel / 权限规则触发。 */
    approvalCause?: ApprovalCause;
    /** ★ #28 卡 1：ask_question 没拿到回答（宿主超时/无提问通道/用户取消）——工具结果结构化标记
     *  经 executeTool 抄到 state，finalizeOutcome 组装进 outcome。不靠比对文案。 */
    awaitingUser?: boolean;
};

/** 审批触发原因（ApprovalMeta.cause 的取值源）。
 *  ★ 'outside-fence'（2026-12-11）：写类工具的目标路径落在全部围栏根之外——批准后的记忆是
 *    「并入围栏根」（guard.fenceApproval 分支），且 batch 无人值守对此类与 provenance 同口径直接拒。
 *  ★ 'sensitive-file'（2026-12-25 拍板「默认模式降为人工审批」）：.env/密钥/credentials 类目标——
 *    无人值守档（auto/batch）维持 A3 硬拒；default（人在场）转人工审批，sensitivePinned 闩锁钉死
 *    「不可被 allow 规则/分类器快路径顶掉」（堵 11-23 A3 的 move_file(*) 洗白洞的性质不变：永不静默放行），
 *    批准=仅本次（guard 侧不落记忆豁免）。 */
export type ApprovalCause = 'provenance' | 'safety' | 'permission' | 'classifier' | 'outside-fence' | 'sensitive-file';

/** 置失败文案 + 状态（errorCategory 缺省 runtime；syntax 收模型调用形态错）。 */
const failResult = (state: ToolCallState, text: string, cat: ToolExecuteResult['errorCategory'] = 'runtime'): void => {
    state.result = text;
    state.resultStatus = 'failed';
    state.errorCategory = cat;
};

/** tool.validation.failed 事件统一发射（原五处逐字重复的 metadata/payload 形状）。 */
const emitValidationFailed = (ctx: ToolCallContext, toolCall: any, state: ToolCallState): void => {
    ctx.events({ sessionId: ctx.sessionId, eventType: 'tool.validation.failed', metadata: { depth: ctx.depth, decisionSource: ctx.llmDecisionSource, durationMs: performance.now() - ctx.startTime, round: ctx.round, tools_id: toolCall.id, toolName: state.calledName, toolSource: 'builtin', ok: false, attempt: ctx.round }, payload: { output: state.result } });
};

/**
 * ★ 评审修复 A5（2026-11-23，V9）：计划期工具放行判定——显式声明 planAllowed:true，或
 *  「safetyLevel === SAFE 且未显式声明 planAllowed:false」。原「未声明即拒绝」把 18 个 SAFE 工具
 *  （recall/load_skill/memory_read/memory_list/read_xlsx/read_docx/read_pdf/get_background_output/
 *  find_references/inspect_dependencies/undo_list/worktree_status/todo_write/ask_question/spawn_agent/
 *  run_workflow/stop_background_task/wait_http_ready）也拒在计划期外，与「计划期只读调研」语义相悖；
 *  新判定即计划期唯一放行口径。显式排除面（planAllowed:false 四个）：
 *  spawn_agent / run_workflow（花钱、子代理可能写）、stop_background_task（副作用）、wait_http_ready（联网）。
 */
const planToolAllowed = (matchedTool: any | undefined): boolean => {
    const f = matchedTool?.function;
    if (!f) return false;   // 幻觉工具名（matchedTool 缺失）：恒拒（与旧缺省一致，fail-closed）
    return f.planAllowed === true
        || (f.safetyLevel === ToolSafetyLevel.SAFE && f.planAllowed !== false);
};

/**
 * ★ 卡 2（计划模式对齐 Claude Code 2026-12-30）：路径归一比对（写豁免专用）——相对路径按 cwd 补全、
 *  正反斜杠统一、大小写按平台折叠（Windows 不分大小写，POSIX 精确）。只认与方案文件完全一致的目标；
 *  其余写入在计划模式照旧拒绝并计入 PLAN_REJECT（口径一行不改）。
 */
const samePathNormalized = (raw: unknown, target: string, cwd?: string): boolean => {
    if (typeof raw !== "string" || !raw) return false;
    try {
        const base = cwd || process.env.WORKSPACE_ROOT || process.cwd();
        const a = path.resolve(base, raw);
        const b = path.resolve(target);
        return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
    } catch { return false; }
};

/**
 * 阶段一：终结/abort/计划模式门禁（P2-10 自 processToolCall 前段原样移出）。
 *   ★ P1-6 终结类声明化：流程形态（调用即终结本轮、结果不再回喂模型）随工具声明 terminal 走——
 *   原 exit/enter_plan_mode 按名特判退役为未声明者兜底（两者已带声明；兜底防第三方注册表未同步时计划流程断裂）。
 *   优先于 abort：模型已提交的方案/进入请求应呈现给用户，不被中止吞掉——「计划先于执行」。
 * @returns 命中即返回 outcome（调度层据此短路）；未命中返回 null 继续安全链
 */
const resolveEarlyOutcome = (ctx: ToolCallContext, toolCall: any, state: ToolCallState): ToolCallOutcome | null => {
    const { signal, planMode, planWriteRejections } = ctx;
    const { calledName, calledArgs, matchedTool, parseFailed } = state;
    const declaredTerminal = matchedTool?.function?.terminal;
    if (declaredTerminal === 'plan_exit' || (!declaredTerminal && calledName === "exit_plan_mode")) {
        // ★ 卡 2（计划模式对齐 Claude Code 2026-12-30）：方案文件是方案的唯一事实源——
        //   plan 参数为空 → 读方案文件作为方案（交方案的唯一方式是先把方案写进文件）；文件不存在或只有
        //   空白 → 不终结本轮，返回普通结果引导模型先把方案写进去，模型继续；
        //   plan 参数有内容 → 照旧行为（兼容），并把它写回方案文件（保证文件与用户审批看到的一致；写失败
        //   不阻断提交——方案全文仍在 plan.proposed 事件里，文件落后一版无碍）。
        const argPlan = typeof calledArgs?.plan === "string" ? calledArgs.plan : "";
        const pFile = planFilePath(ctx.sessionId);
        if (!argPlan.trim()) {
            let fromFile = "";
            try { fromFile = fsSync.readFileSync(pFile, "utf-8"); } catch { /* 文件不存在 → 引导先写 */ }
            if (!fromFile.trim()) {
                const note = agentT().planFileMissing(pFile);
                return { toolCallId: toolCall.id, calledName, calledArgs, resultForModel: note, resultForUser: note, ok: false };
            }
            const note = agentT().planExitSubmittedFromFile(pFile);
            return { toolCallId: toolCall.id, calledName, calledArgs, resultForModel: note, resultForUser: note, ok: true, terminal: { kind: 'exit_plan_mode', plan: fromFile } };
        }
        try {
            fsSync.mkdirSync(path.dirname(pFile), { recursive: true });
            fsSync.writeFileSync(pFile, argPlan, "utf-8");
        } catch (e: any) { console.warn(`[plan-file] 方案写回文件失败（不阻断提交）：${e?.message ?? e}`); }
        const note = agentT().planExitSubmitted;
        return { toolCallId: toolCall.id, calledName, calledArgs, resultForModel: note, resultForUser: note, ok: true, terminal: { kind: 'exit_plan_mode', plan: argPlan } };
    }
    if (declaredTerminal === 'plan_enter' || (!declaredTerminal && calledName === "enter_plan_mode")) {
        // ★ P0-A runtime 档：工具表恒定后计划模式也暴露 enter_plan_mode——已在计划模式时不再作为终结信号
        //   （防「重复进入 → 上层翻转重跑」循环），以普通结果引导模型继续调研/提交方案。
        if (planMode) {
            const note = agentT().planAlreadyInMode;
            return { toolCallId: toolCall.id, calledName, calledArgs, resultForModel: note, resultForUser: note, ok: true };
        }
        const reason = typeof calledArgs?.reason === "string" ? calledArgs.reason : "";
        const note = agentT().planEnterSwitched;
        return { toolCallId: toolCall.id, calledName, calledArgs, resultForModel: note, resultForUser: note, ok: true, terminal: { kind: 'enter_plan_mode', reason } };
    }
    // abort 占位（调度层据此设 abortedDuringTools 并为剩余 tool_call 补占位）
    if (signal?.aborted) {
        const placeholder = agentT().abortedNotExecuted;
        return { toolCallId: toolCall.id, calledName, calledArgs, resultForModel: placeholder, resultForUser: placeholder, ok: false, aborted: true };
    }
    // ★ 卡 3（2026-12-30 计划模式对齐 Claude Code）调研停滞暂停读取：调度器判据（≥45 轮 + 连续 2 轮滑窗
    //   新目标占比 <40%）成立后锁存——期间计划门禁拒绝「原本会放行」的读取/搜索/命令类工具（planToolAllowed
    //   放行面里除 ask_question / todo_write / recall 之外都拒），把「继续还是先出方案」交给用户：
    //   ① ask_question 让用户决定（成功回执解除暂停，上限 2 次）；② exit_plan_mode 提交方案（没查清的写进
    //   「待确认」）。方案文件写（豁免同前）、终结类照常可用。独立拒绝计数 planResearchRejections——达
    //   PLAN_RESEARCH_FORCE_AT(4) 仍没交方案也没问 → runAgent 轮边界强制收尾（无人应答自然走到这里）。
    //   写工具不进此分支（非 planToolAllowed）→ 落下方原计划门禁，PLAN_REJECT 计数与阈值口径不动。
    if (!parseFailed && planMode && ctx.planResearchPaused
        && calledName !== 'exit_plan_mode' && calledName !== 'enter_plan_mode'
        && declaredTerminal !== 'plan_enter' && declaredTerminal !== 'plan_exit'
        && calledName !== 'ask_question' && calledName !== 'todo_write' && calledName !== 'recall'
        && (planToolAllowed(matchedTool)
            || (matchedTool?.function?.argKind === 'command' && matchedTool.function.isSync !== false))) {
        const note = agentT().planResearchPausedReject(ctx.planResearchPausedRounds ?? 0);
        ctx.planResearchRejections?.(1);
        state.result = note;
        emitValidationFailed(ctx, toolCall, state);
        return { toolCallId: toolCall.id, calledName, calledArgs, resultForModel: note, resultForUser: note, ok: false };
    }
    // ★ P0-A 计划模式执行层门禁：工具表全会话恒定（systemInjections 统一
    //   appendPlanControlTools），计划期改由此处拒绝未声明 planAllowed 的工具——不发审批、不加锁、
    //   不进 hook 流水线，直接以结果文案引导模型转只读/提交方案（计划先于执行的语义不变）。
    //   ★ #8a：原 PLAN_ALLOWED_TOOLS 工具名名单退役，白名单改读工具声明——★ 评审修复 A5（2026-11-23，
    //   V9）新默认：planAllowed===true，或「safetyLevel===SAFE 且未显式 planAllowed:false」（见
    //   planToolAllowed 注释）；matchedTool 匹配相应前移至本门禁之前。计划控制终结类（含声明式
    //   plan_enter/plan_exit）已在上方拦截返回，此处保留显式豁免（双保险）。
    //   （★ 卡 3，2026-11-24：schema 档回退路径已删，本 gate 为唯一计划期判定。）
    //   ★ 卡 4（2026-12-29 调研阶段收敛治理）：前台命令工具（argKind==='command' 且 isSync!==false，
    //   即 run_command）计划期不再直接拒绝——对齐 CC 计划模式形态（官方文档 permission-modes：
    //   计划期只读命令直接跑、其余命令弹审批，被拦的是改文件的工具）。放行进阶段二安全链按既有
    //   口径裁决：isReadOnlyCommand → 只读免审直接执行；非只读 → 正常人工审批（审批记忆/deny 规则/
    //   灾难命令硬闸/供应链闸门/hook 全部照常）；无审批应答方（headless）经 guard 缺席默认拒绝、
    //   batch 经宿主自动应答器恒拒——无人值守口径不变。run_command 不在本门禁计入 PLAN_REJECT（它不再
    //   被门禁拒）；但阶段二里计划期命令被拒（用户拒绝 / 无应答方）会补记同一熔断计数（见 runSecurityGates
    //   审批段）——防「命令被拒循环」。文件修改类工具照旧拒绝、后台命令工具（isSync:false）不豁免。
    //   ★ 卡 2（计划模式对齐 Claude Code 2026-12-30）方案文件写豁免：计划模式下模型唯一能写的是本会话
    //   方案文件（planFilePath(sessionId)）——create_file / write_file / edit_file 且目标路径恰好等于它 →
    //   放行进阶段二安全链（分类器快路径 / 审批 / undo / 围栏判定照常；scratch 根恒在写入围栏内，不弹 outside-fence）。
    //   路径比对两边归一（相对补全 / 正反斜杠 / 大小写按平台）；其余写入照旧拒绝并计入 PLAN_REJECT。
    //   ★ 卡 2 第 7 条（第六版 2026-12-30）：豁免补 create_file——模型建新文件的习惯工具是它，第三跑实测
    //   路径写对了仍被拒、换 write_file 才成功（一次提交多绕 3 轮、多计 2 次计划拒绝）；delete_path / move_file
    //   不放行。目标仍只认那一个精确文件。
    if (!parseFailed && planMode
        && calledName !== 'enter_plan_mode' && calledName !== 'exit_plan_mode'
        && declaredTerminal !== 'plan_enter' && declaredTerminal !== 'plan_exit'
        && !planToolAllowed(matchedTool)
        && !(matchedTool?.function?.argKind === 'command' && matchedTool.function.isSync !== false)
        && !((calledName === 'create_file' || calledName === 'write_file' || calledName === 'edit_file')
            && samePathNormalized(calledArgs?.path, planFilePath(ctx.sessionId), ctx.cwd))) {
        // ★ P1-7 计划拒绝熔断：只计「真写工具」的拒绝——matchedTool 存在且非 SAFE（ask_question 等SAFE 交互类
        //   被拒属正常流程，不计；幻觉工具名 matchedTool 缺失，同样不计）。增量回传 runAgent 熔断。
        if (matchedTool && matchedTool.function.safetyLevel !== ToolSafetyLevel.SAFE) planWriteRejections?.(1);
        //   ★ 卡 2 第 8 条（第七版 2026-12-30）：拒绝提示带上方案文件路径——模型动笔时离首轮 PLAN_FILE 提醒已隔十几二十轮，
        //   两个模型两次都没照抄路径；被拒的那一刻把正确路径给它（两个模型里一个据此一次写对，另一个被拒后没再试文件）。
        const note = agentT().planRejectWrite(calledName, planFilePath(ctx.sessionId));
        state.result = note;
        emitValidationFailed(ctx, toolCall, state);
        return { toolCallId: toolCall.id, calledName, calledArgs, resultForModel: note, resultForUser: note, ok: false };
    }
    return null;
};

/**
 * 阶段二：安全链（P2-10 自 processToolCall 中段原样移出；顺序敏感——
 *   pre-hook 改写 → 参数校验 → 保护路径 → 权限规则 → 命令语义/只读免审 → 灾难命令 → 互斥锁 →
 *   分类器 → 人工审批 → 旧位 pre-hook → undo 备份）。任一环节拒绝即置 state.denied + result 文案，
 *   后续环节按 !denied 短路（与原逐行等价）。
 */
const runSecurityGates = async (ctx: ToolCallContext, toolCall: any, state: ToolCallState, toolCtx: ToolContext): Promise<void> => {
    const { sessionId, permissionMode } = ctx;
    const { calledName, calledArgs, matchedTool } = state;
    // ★ 安全分级审批：SAFE 免审；MUTATION/DANGER 执行前请求用户审批
    const level = matchedTool.function.safetyLevel;
    let needApproval = level === ToolSafetyLevel.MUTATION || level === ToolSafetyLevel.DANGER;
    let autoGateAsked = false; // ★ I-5：auto 分类器未放行（'ask'）→ 审批 detail 补来由说明
    // ★ provenance 强制人工闩锁（终审 P1-A 补漏，2026-11-19）：provenanceGate 判 'confirm' 后置 true，
    //   审批条件改读 `needApproval || provenancePinned`。为何需要闩锁而非仅置 needApproval=true：
    //   门之后还有两处会把它改回 false——只读命令免审（下方）与分类器 auto==='allow'（下方分类器段）；
    //   当前无工具同时声明 provenanceGate 与 autoApproval/命令语义，故未真正失守，但那是「巧合安全」：
    //   新工具一旦两者兼有，分类器的确定性快路径（autoApproval='file' + 非 DANGER + 有 undo 兜底）
    //   或只读命令免审就会把 provenance 的强制人工直接顶掉。用独立闩锁而非逐处打补丁，
    //   使未来任何新增的 needApproval=false 分支都结构性地无法覆盖 provenance。
    let provenancePinned = false;
    // ★ 围栏外写入闩锁（2026-12-11，provenancePinned 同款纪律）：isOutsideBoundaryRoots 命中后置 true，
    //   终审条件改读 `needApproval || provenancePinned || outsideFencePinned`——后续任何把 needApproval
    //   改回 false 的分支（路径型 allow 规则、分类器 allow 快路径、只读免审）都结构性无法覆盖
    //   「围栏外写入必须人工点头一次」。批准落地经 guard 的 fenceApproval 分支并入围栏根。
    let outsideFencePinned = false;
    // ★ 敏感文件强制人工闩锁（2026-12-25 拍板「默认模式降为人工审批」，outsideFencePinned 同款纪律）：
    //   .env/密钥/credentials 类目标在 default（人在场）档不再硬拒而是转人工，但必须钉死——allow 规则
    //   （checkPermission 'allow'）与分类器快路径（runAutoCheck 'allow'）都结构性无法覆盖（下方两处
    //   重新拉回 needApproval=true）。无人值守档（permissionMode==='auto'）维持 A3 硬拒不放宽。
    let sensitivePinned = false;
    // ★ 改写型 PreToolUse（第二梯队 #3，开关开时的正确位置）：位于全部安全门禁之前——
    //   改写后的 args 才是被保护路径/权限规则/灾难命令/互斥锁/审批/undo 备份评估的对象
    //   （否则 hook 改写会绕过门禁，或用户批了 X 而 hook 已改成 Y）。deny 亦前置（省无谓审批
    //   弹窗，对齐 Claude Code 顺序）。开关关（DEEP_SEEK_HOOK_REWRITE=0）→ 跳过此处，
    //   回退下方旧位（审批后、仅 deny），行为与改造前一致。
    let preHooksAdvanced = false;
    if (appConfig.hookRewrite) {
        preHooksAdvanced = true;
        let veto: { deny: boolean; reason?: string; argsOverride?: any };
        // ★ P1-MCP 对称性：hook 匹配与权限层同用合成名（mcp_call → mcp__<server>__<tool>），
        //   声明式 PreToolUse 规则才能按 mcp__server__tool（或尾部 * 通配）精准拦截单个 MCP 工具，
        //   而非只能拦 mcp_call 整体。其余工具 resolveMcpPermissionName 原样返回，行为不变。
        try { veto = await runPreHooks(resolveMcpPermissionName(calledName, calledArgs), calledArgs, toolCtx); }
        catch (e: any) { veto = { deny: true, reason: agentT().preHookException(calledName, e?.message ?? String(e)) }; }
        if (veto.deny) {
            state.denied = true;
            failResult(state, veto.reason || agentT().hookDenied(calledName), 'permission');
        } else if (veto.argsOverride !== undefined && veto.argsOverride !== null && typeof veto.argsOverride === 'object' && !Array.isArray(veto.argsOverride)) {
            console.log(agentT().preHookArgsRewritten(calledName));
            state.calledArgs = veto.argsOverride;
        }
    }
    // ★ #8c 运行时参数校验（后续路线 #8c，2026-09-16）：位置在 pre-hook argsOverride 之后
    //   （改写后的 args 才是被校验对象），保护路径检查之前——与 parseFailed 同类：模型产出
    //   畸形调用早退，不发审批弹窗、不进锁/undo 备份/hook 后续，也不执行工具。
    //   schema 缺省的工具、MCP wrapped 的宽松回退、schema 编译失败（fail-open）天然零影响。
    //   coerceTypes 就地修正的 args 直接供后续门禁/execute 使用（修正后的值才是被执行对象）。
    {
        const paramsSchema = matchedTool.function.parameters;
        if (paramsSchema && typeof paramsSchema === 'object' && !Array.isArray(paramsSchema)) {
            const verdict = validateToolArgs(paramsSchema as Record<string, unknown>, state.calledArgs);
            if (!verdict.ok) {
                state.denied = true;
                failResult(state, agentT().argsValidateFail(verdict.message), 'syntax');
                emitValidationFailed(ctx, toolCall, state);
            }
        }
    }
    // ★ P1-7 / P0-3 保护路径硬规则：写工具碰受保护目录（.git/.ssh/.aws/.deepseeker-code 等）→ 无论授权都拒。
    //   优先级最高（先于 checkPermission 用户规则）：即使用户 allow 了，也禁改 VCS/凭证/项目配置目录。
    //   ★ #8a 声明化：取参按工具声明 pathArgs（缺省：triggersUndo 工具 ['path']，否则不检查）——
    //   原 move_file 按名特判（P0-3：双路径不进 Undo 名单但同样必须拦，否则可 move 进 .git/hooks/ 实现
    //   持久化 RCE）退役，move_file 以 pathArgs:['source','destination'] 声明携带，新工具漏声明不再静默豁免。
    const pathArgs: string[] = matchedTool.function.pathArgs ?? (matchedTool.function.triggersUndo ? ['path'] : []);
    const protectedPaths = pathArgs.map(k => state.calledArgs?.[k]);
    const hitProtected = protectedPaths.find(p => typeof p === 'string' && isProtectedWrite(p, toolCtx.cwd));
    if (hitProtected) {
        state.denied = true;
        failResult(state, agentT().protectedPathDenied(hitProtected), 'permission');
    }
    // ★ 评审修复 A3（2026-11-23）→ 2026-12-25 拍板分档：文件类内置敏感清单硬闸分两档——
    //   无人值守档（permissionMode==='auto'，batch 走独立 cause 恒拒）维持无条件硬拒（堵 move_file(*)
    //   改名洗白洞的原语义：命中即拒，与 allow 规则/分类器无关）；default（人在场）档降为【强制人工
    //   审批】——sensitivePinned 闩锁保证后续 allow 规则/分类器快路径都无法顶掉（见 L426/L528 两处
    //   重新拉回），批准=仅本次（guard 不落记忆豁免）。修复的口子不变：11-23 实锤 allow 规则命中后
    //   审批整段被跳过、.env 可被静默改写读出——本闸保证敏感文件在任何档位都【绝无静默放行】。
    //   判定：工具声明 autoApproval==='file' 时，对 pathArgs 的每个路径串（原始串与归一化相对路径各查
    //   一次）执行 matchBuiltinDeny。runAutoCheck 里原有的清单判定保留（分档语义见其内注）。
    if (!state.denied && matchedTool.function.autoApproval === 'file') {
        const gatePaths = pathArgs
            .map(k => state.calledArgs?.[k])
            .filter((p): p is string => typeof p === 'string' && p.length > 0);
        for (const p of gatePaths) {
            const candidates = [p];
            try {
                const gateRoot = toolCtx.cwd || process.env.WORKSPACE_ROOT || process.cwd();
                const rel = path.relative(gateRoot, path.resolve(gateRoot, p));
                if (!path.isAbsolute(rel) && !rel.startsWith('..')) candidates.push(rel.replace(/\\/g, '/'));
            } catch { /* 解析失败只查原始串 */ }
            const hitSensitive = candidates.find(c => matchBuiltinDeny(c));
            if (hitSensitive) {
                if (permissionMode === 'auto') {
                    state.denied = true;
                    failResult(state, agentT().sensitiveFileDenied(calledName, hitSensitive), 'permission');
                } else {
                    sensitivePinned = true;
                    needApproval = true;
                    state.approvalCause = 'sensitive-file';
                }
                break;
            }
        }
    }
    // ★ 围栏外写入审批（2026-12-11 对标 CC additional directories——「批准即放行 + 目录级记忆」）：
    //   写类工具（声明 pathArgs / triggersUndo）的目标路径解析后落在全部围栏根（注册集 ∪ worktree ∪
    //   scratch ∪ 已批准根）之外 → 转人工审批（cause='outside-fence'）；批准后经 guard 的 fenceApproval
    //   分支并入围栏（once=精确路径 / session·always=目录，always 另持久化 permissions.extraRoots），
    //   execute 期的 resolveSafePath / assertWithinWorkspace 自然放行。
    //   此前这里是死胡同：分类器对工作区外转人工、用户批准、execute 仍被围栏 SECURITY ALERT 硬拦——
    //   批准无效。检测用声明化 pathArgs（与保护路径/敏感清单同一来源，新工具漏声明不豁免）；
    //   闩锁（outsideFencePinned）防 allow 规则/分类器快路径把强制人工顶掉。move_file 双路径逐个检。
    let fenceApproval: { outsidePaths: string[]; rememberDirs: string[] } | undefined;
    if (!state.denied && pathArgs.length > 0) {
        // ★ 基准 = 活动根（execute 期 resolveSafePath 同基；toolCtx.cwd 生产链路恒等于活动根，
        //   测试 env 预置 WORKSPACE_ROOT 时可能错位——以围栏自己的基准为准，杜绝判定裂缝）。
        const fenceBase = getActiveWorkspaceRoot();
        const outside: string[] = [];
        for (const k of pathArgs) {
            const v = state.calledArgs?.[k];
            if (typeof v !== "string" || !v) continue;
            try {
                const abs = path.resolve(fenceBase, v);
                if (isOutsideBoundaryRoots(abs)) outside.push(abs);
            } catch { /* 路径解析失败：execute 期围栏权威判定（fail-closed），门禁层不重复拦 */ }
        }
        if (outside.length > 0) {
            fenceApproval = {
                outsidePaths: outside,
                rememberDirs: [...new Set(outside.map(p => path.dirname(p)))],
            };
            needApproval = true;
            outsideFencePinned = true;
            state.approvalCause = 'outside-fence';
        }
    }
    // ★ G1 细粒度权限规则（deny>ask>allow）：allow 免审、deny 直拒、ask 强制审批；未匹配走默认 safetyLevel
    let perm: ReturnType<typeof checkPermission> = null;
    try {
        // ★ P1-MCP dispatcher 兼容：mcp_call 在权限层用合成名 mcp__<server>__<tool> 匹配规则
        //   （用户既有 permissions 规则含 mcp__server__* 通配，语义不变）；其余工具名原样。
        //   ★ I-4 第四批：尾参传 sessionId——allow-session 会话桶与本会话裁决挂钩（多会话进程隔离）。
        //   ★ 评审修复 A3：尾参传 toolCtx.cwd——路径型 allow 规则按归一化相对路径匹配（越界不命中）。
        perm = checkPermission(resolveMcpPermissionName(calledName, state.calledArgs), state.calledArgs, matchedTool.function.primaryArg, sessionId, toolCtx.cwd);
        if (perm === 'deny') { state.denied = true; failResult(state, agentT().permissionRuleDenied(calledName), 'permission'); }
        else if (perm === 'allow') { needApproval = false; }
        else if (perm === 'ask') { needApproval = true; }
    } catch { perm = null; /* fail-safe：权限裁决异常 → 走默认 safetyLevel 行为 */ }
    // ★ sensitivePinned 闩锁回拉其一：allow 规则（含手写 move_file(*) 洗白形态）不得顶掉敏感文件强制人工
    if (sensitivePinned && !state.denied) needApproval = true;
    // ★ P0-A provenance 门（评审修复批 2026-11-19；终审 P1-A 改为恒调用 + 三态）：声明 provenanceGate
    //   的工具在 checkPermission 之后获得一次「覆盖既有授权」的机会：
    //   'confirm' = 既有 allow 规则（含 allow-always 持久规则）本次不生效、强制人工过目一次；
    //   'reject'  = 硬拒不发审批（外部来源绝不应触发的写入，如 memory_save 的 project 源）；
    //   'pass'    = 不干预，保留 checkPermission 裁定（工具自行用 hasExternalContent 判断场景）。
    //   ★ 为何从「有外部内容才调」改为「总是调」：内容级防线（如 memory_save 对「权限修饰语」的
    //   检查）不依赖来源——投毒文本可能经 read_file / 项目内的 CLAUDE.md 进入上下文，而这些路径
    //   未声明 externalContent。由工具自己决定看不看来源，比外层硬编码更准（#8a 声明化纪律）。
    //   置于 checkPermission 之后：「被注入内容诱导的写入」不能借既有授权静默通过。
    if (!state.denied && matchedTool.function.provenanceGate) {
        const decl = matchedTool.function.provenanceGate;
        let policy: 'confirm' | 'reject' | 'pass';
        try { policy = typeof decl === 'function' ? decl(state.calledArgs, toolCtx) : decl; }
        catch { policy = 'confirm'; /* 判定异常 fail-closed：宁多审一次 */ }
        if (policy === 'reject') {
            state.denied = true;
            failResult(state, agentT().provenanceHardDenied(calledName), 'permission');
            state.approvalCause = 'provenance';
        } else if (policy === 'confirm') {
            needApproval = true;
            provenancePinned = true; // 闩锁：后续只读免审/分类器 allow 不得回落
            state.approvalCause = 'provenance';
        }
    }
    // ★ 命令语义判定（P1-6 声明化）：「命令执行器」改读工具声明 argKind==='command'，
    //   原 run_command / run_in_background 按名特判退役（两者已带声明）。前台性看 isSync：
    //   argKind='command' 且 isSync !== false 才是前台命令（run_in_background 后台工具不享受只读免审）。
    const isCommandTool = matchedTool.function.argKind === 'command';
    const isForegroundCommand = isCommandTool && matchedTool.function.isSync !== false;
    // ★ 默认模式只读命令免审（P1-8）：仅前台命令工具、且用户未设显式权限规则（perm===null）时，
    //   对只读命令直接免审，消除审批疲劳。★ A1（2026-11-09）isReadOnlyCommand 升级为引号感知分段判定：
    //   链式全只读（grep … | head; echo '---'; git show … | head——trace 实证 ~60/92 条）同样免审；
    //   命令替换 / 白名单外重定向 / 任一非只读段仍转人工（判定细节见 autoPermission.isReadOnlyCommand）。
    //   安全：COMMAND_DENY 硬闸门（下方紧接判定）+ hasShellMetachars（isReadOnlyCommand 内）双闸兜底；
    //         收紧：permissions.ask/deny 优先级始终更高（perm!==null 时本判定不生效，用户可 opt-out）；
    //         不含后台命令工具（isSync:false，任务持续运行，免审风险更高）；
    //         npm/pnpm/npx/yarn「跑脚本」类被 scriptRunnerBlocked 单独拦下（供应链面，见下），不再免审。
    // ★ 供应链免审防绕过（P0 修复）：scriptRunnerBlocked 命令同时关闭只读免审（本判定）与 auto 分类器
    //   （下方 runAutoCheck）——package.json scripts 与 npx 未装包拉取是仓库作者的任意代码，
    //   hasShellMetachars 只验证命令串本身、拦不到脚本内容，分类器同样看不见脚本内容。
    //   perm 为 null（无用户显式规则）时强制转人工审批一次；用户选 allow-always 后由 buildScopedAllowRule
    //   落【精确命令串】allow 规则，之后 perm==='allow' 自然免审——即「首次确认，记住」语义。
    //   ★ cwd 漂移重审（收口）：allow 规则只记命令串、不含 cwd——若模型事后带 cwd 指到 monorepo 子包，
    //     同串命令会免审执行【另一个】package.json 的脚本（npm/pnpm 脚本解析以 cwd 下的 package.json 为准，
    //     投毒面与首次审批时看到的不是同一份）。故 script-runner 类命令显式 cwd ≠ 工作区根时视同未确认，
    //     重新审批一次（fail-closed；审批 detail 会带目录，用户知情）。非包管理器命令不受影响。
    const cmdIsScriptRunner = isCommandTool
        && isScriptRunnerCommand(typeof state.calledArgs?.command === 'string' ? state.calledArgs.command : '');
    const argCwd = typeof state.calledArgs?.cwd === 'string' ? state.calledArgs.cwd.trim() : '';
    const samePath = (a: string, b: string): boolean => {
        try { const ra = path.resolve(a), rb = path.resolve(b); return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb; }
        catch { return false; }
    };
    const scriptRunnerCwdDrift = cmdIsScriptRunner && argCwd !== '' && !samePath(argCwd, toolCtx.cwd ?? process.cwd());
    const scriptRunnerBlocked = cmdIsScriptRunner && (perm === null || scriptRunnerCwdDrift);
    if (scriptRunnerCwdDrift) needApproval = true; // perm='allow' 已置 false → 漂移时强制拉回审批
    if (perm === null && needApproval && !state.denied && !scriptRunnerBlocked && isForegroundCommand
        && isReadOnlyCommand(typeof state.calledArgs?.command === 'string' ? state.calledArgs.command : '', toolCtx.cwd)) {
        needApproval = false;
    }
    // ★ P0-2 灾难命令硬闸门：与 needApproval / allow 规则解耦——堵住「裸 allow 规则让
    //   checkPermission='allow' 跳过 runAutoCheck（含 COMMAND_DENY）」的审批绕过路径。
    //   即使用户 allow 了命令工具，rm -rf /、curl|sh、外传密钥等灾难命令仍硬拒。
    if (isCommandTool
        && matchCommandDeny(typeof state.calledArgs?.command === 'string' ? state.calledArgs.command : '')) {
        state.denied = true;
        // ★ 防劈代理对切头：文案回灌模型（= 进 API 消息），裸 slice 会把命令里的 emoji 劈半（2026-11-13 事故形态）
        failResult(state, `❌ [安全] 灾难命令清单拦截（不可被 allow 规则绕过）：[${calledName}] ${sliceHeadNoSplit(String(state.calledArgs?.command ?? ''), 100)}`, 'permission');
    }
    // ★ isSync:false 后台工具的互斥锁（快查）：锁被持有则直接拒绝，省去一次无谓审批弹窗。
    //   真正的获锁在 runBackgroundTool 启动时执行、其 finalize 必定释放——
    //   check-then-act 形态为有意设计（单人本地工具，并发窗口无害），勿改预占式。
    state.isBgTool = matchedTool.function.isSync === false;
    state.lockKey = state.isBgTool ? computeLockKey(matchedTool.function.exclusiveLock, state.calledArgs, toolCtx) : null;
    if (state.lockKey && isLockHeld(state.lockKey)) {
        state.denied = true;
        failResult(state, agentT().mutexBlocked(state.lockKey, calledName));
    }
    // ★ 分类器审批（P1-6，2026-08-06 两档）：
    //   default（permissionMode!=='auto'）：文件增删改 + 命令执行（run_command/run_in_background）跑分类器——高频。
    //     文件类有 undo 备份兜底；命令类有「只读免审 + COMMAND_DENY 硬闸」在前，分类器只兜非只读的安全命令（build/lint…），
    //     safe 免审、risky 转人工，减少审批疲劳。
    //   /auto（permissionMode==='auto'）：相对 default 再覆盖 web_fetch/web_search、git_commit、MCP——显式 opt-in 的激进档；
    //     外向/不可 undo/黑盒，prompt injection 重灾区。COMMAND_DENY 清单（rm -rf /、curl|sh、外传敏感…）硬拒始终生效。
    //   两档共用：safe→免审放行、risky/异常/超时→转人工、敏感文件/高危命令 deny 清单→硬拒（fail-closed，绝不静默放行）。
    //   想对某项目/工具强制人工：配 permissions.ask（优先级高于分类器）。
    //   优先级：保护路径 > checkPermission 显式规则（上方已判）> deny 清单 > 分类器 > requestApproval 人工。
    if (needApproval && !state.denied && !scriptRunnerBlocked) {
        // ★ P1-MCP：同上，auto 分类器亦按合成名参与（isMcpTool / aggressive 档判定与旧逐工具名路径一致）
        //   scriptRunnerBlocked 命令跳过分类器：分类器只见命令串、看不见 scripts 内容，无法负责任地判 safe
        //   （含 /auto 档——供应链面不因 opt-in 激进档而豁免人工首验；用户可预配 allow 规则跳过）。
        const auto = await runAutoCheck(resolveMcpPermissionName(calledName, state.calledArgs), state.calledArgs, toolCtx, permissionMode === 'auto',
            // ★ P0-3（裁定 B 方案）：decl 补齐 safetyLevel/triggersUndo——快路径三条件缺一不可，
            //   两者都来自工具声明（勿在此处按名特判，名单已 #8a 声明化退役）。
            { autoApproval: matchedTool.function.autoApproval, pathArgs: matchedTool.function.pathArgs, primaryArg: matchedTool.function.primaryArg, safetyLevel: matchedTool.function.safetyLevel, triggersUndo: matchedTool.function.triggersUndo });
        if (auto === 'allow') { needApproval = false; }
        else if (auto === 'deny') { state.denied = true; failResult(state, `❌ [auto] 内置高危清单拦截：[${calledName}] ${state.calledArgs?.path ?? ''}。`, 'permission'); }
        else { autoGateAsked = true; } // ★ I-5：'ask'（risky/不确定/超时/异常/未声明 autoApproval/工作区外）→ 落人工，审批 detail 补说明
    }
    // ★ sensitivePinned 闩锁回拉其二：分类器 allow 快路径（autoApproval='file'+非 DANGER+有 undo 的确定性放行）
    //   同样不得顶掉敏感文件强制人工
    if (sensitivePinned && !state.denied) needApproval = true;
    if ((needApproval || provenancePinned || outsideFencePinned || sensitivePinned) && !state.denied) {
        const ra = matchedTool.function.requireApproval;
        let detail = agentT().approvalDetailBase(calledName);
        try { if (ra) detail = typeof ra === 'function' ? await ra(state.calledArgs, toolCtx) : ra; }
        catch (e: any) { state.denied = true; failResult(state, agentT().approvalDescException(calledName, e?.message ?? String(e)), 'permission'); }
        // ★ I-5 分类器可见性（内核审查报告第三批，2026-10-20）：安全闸未自动放行的调用转人工时，
        //   审批弹窗补一句来由说明——用户面对的不再是无解释的弹窗；配合 runAutoCheck 的
        //   「安全判定中…」进度（分类器 10s 静默期间可见），静默停顿 → 有进度 → 有说明闭环。
        if (autoGateAsked) detail += agentT().autoGateNote;
        // ★ 卡 4（2026-12-29）：计划模式下命令走审批属正常流程——审批卡补一句说明（对齐 CC：
        //   计划期非只读命令弹审批），让用户知情「这是计划期命令」而非误以为计划模式失效。
        if (ctx.planMode && isCommandTool) detail += agentT().planModeApprovalNote;
        // ★ 围栏外写入说明（2026-12-11）：列目标路径 + 各档记忆语义（once=仅此路径 / session·always=目录）。
        if (fenceApproval) detail += agentT().approvalOutsideFenceNote(fenceApproval.outsidePaths.join("\n  "), fenceApproval.rememberDirs.join("、"));
        // ★ 敏感文件说明（2026-12-25 分档）：点明为何拦到人工 + 「批准仅本次」语义（记忆豁免刻意不落）。
        if (sensitivePinned) detail += agentT().approvalSensitiveFileNote;
        if (!state.denied) {
            // ★ B 拒绝附指令（2026-12-22 双点其二）：guard 返回三态 true | false | {denied, note}（ApprovalGateResult）。
            //   统一 `gate !== true` 判拒绝——对象形态 deny 在 guard 已归一，此处不可能被旧写法 `!== 'deny'` 放跑。
            //   note 非空 → 用户原话拼进拒绝文案回灌模型（模型下一轮按指示改法重试）；纯拒绝恒落旧串（逐字节不变）。
            let gate: ApprovalGateResult = false;
            // ★ 审批也用合成名（2026-11-10 y38a 实锤）：mcp_call 分发器模式下 hooks/权限规则/分类器
            //   都按 resolveMcpPermissionName 收到 mcp__<server>__<tool>，唯独这里曾传裸 calledName
            //   （"mcp_call"）——宿主审批的解锁名单（batch 工单 tools: 逐名/通配条目）永远匹配不上，
            //   每次调用都落人工卡（浏览器票真机 15 卡实锤）。补齐后逐名解锁、mcp__server__* 通配、
            //   审批记忆键粒度全部恢复语义；detail 文案与 UI 展示同步拿到具体工具名。
            const approvalName = resolveMcpPermissionName(calledName, state.calledArgs);
            try { gate = await requestApproval(approvalName, toolCall.id, detail, toolCtx, level, state.calledArgs, matchedTool.function.primaryArg, state.approvalCause, fenceApproval); }
            catch (e: any) {
                state.denied = true;
                if (ctx.planMode && isForegroundCommand) ctx.planWriteRejections?.(1);   // 无审批应答方 → 计划期命令被拒，同样计入熔断
                failResult(state, agentT().approvalFlowException(calledName, e?.message ?? String(e)), 'permission');
            }
            if (gate !== true && !state.denied) {
                state.denied = true;
                // ★ 计划期命令被拒熔断（2026-12-29 调研阶段收敛治理卡 4）：卡 4 放开 run_command 后，用户拒绝的
                //   非只读命令不再经过计划门禁计数——这里补记，模型反复重发被拒命令时 PLAN_REJECT（2 次转向 /
                //   4 次强制交还）继续兜住，不留「命令被拒循环」缺口。只读命令免审执行，走不到这里。
                if (ctx.planMode && isForegroundCommand) ctx.planWriteRejections?.(1);
                failResult(state, (typeof gate === 'object' && gate.note)
                    ? agentT().approvalDeniedWithNote(calledName, gate.note)
                    : agentT().approvalDeniedByUser(calledName), 'permission');
            }
        }
    }
    // ★ pre-hooks（旧位兜底）：开关关时保持改造前行为（审批后、仅 deny，改写字段已被 dispatch 忽略）；
    //   开关开时已在分支顶部前置执行（deny+改写），此处跳过防重复执行。
    if (!state.denied && !preHooksAdvanced) {
        let veto: { deny: boolean; reason?: string };
        // ★ P1-MCP 对称性：同上方改写位，hook 匹配用合成名（见 runPreHooks 首个调用点注释）
        try { veto = await runPreHooks(resolveMcpPermissionName(calledName, state.calledArgs), state.calledArgs, toolCtx); }
        catch (e: any) { veto = { deny: true, reason: agentT().preHookException(calledName, e?.message ?? String(e)) }; }
        if (veto.deny) { state.denied = true; failResult(state, veto.reason || agentT().hookDenied(calledName), 'permission'); }
    }
    // ★ Undo 写前备份：审批+pre-hook 放行后、execute 写盘前快照原文件/目录（凡改必可回退，失败则阻断写入）。
    //   （denied 取门禁推进至此的快照——审批拒绝已置位，快路径 allow 不影响该值）
    //   ★ #8a 声明化：是否备份/备份策略改读工具声明 triggersUndo（原 MUTATION_TOOLS 名单退役）。
    const denied = state.denied;
    if (!denied && matchedTool.function.triggersUndo) {
        try { await beforeMutationBackup(matchedTool.function.triggersUndo, calledName, state.calledArgs, toolCall.id, sessionId); }
        catch (e: any) { state.denied = true; failResult(state, agentT().undoBackupFail(e?.message ?? String(e))); }
    }
};

/**
 * 阶段三：执行（P2-10 自 processToolCall 原样移出）——execute → 收集 → verifyResult →
 *   成败分流事件 → post-hooks（观察 + 收集 resultOverride）。仅 denied=false 时被调用
 *   （与原 if (!denied) 门控等价）。
 */
const executeTool = async (ctx: ToolCallContext, toolCall: any, state: ToolCallState, toolCtx: ToolContext): Promise<void> => {
    const { sessionId, depth, round, startTime, llmDecisionSource, signal, events } = ctx;
    const { calledName, calledArgs, matchedTool } = state;
    // ★ Sentry Agent Tracing（2026-12 挑战赛集成，默认关闭）：gen_ai.execute_tool span 包住执行段
    //   （provenance/post-hooks 属记账，不入 span）。三分支按真实结果回填 tool.ok / error_category。
    await withToolTraceSpan(calledName, calledArgs, toolCall.id, async (traceMeta) => {
        try {
            events({ sessionId, eventType: 'tool.execute.start', metadata: { depth, decisionSource: llmDecisionSource, durationMs: performance.now() - startTime, round, tools_id: toolCall.id, toolName: calledName, toolSource: 'builtin' }, payload: { output: JSON.stringify(calledArgs) } });
            // 执行工具（取消由 ctx.abortSignal 驱动；长任务走 isSync:false 后台模式，不挂固定 timeout）
            const execRet = matchedTool.function.execute(calledArgs, toolCtx);
            // ★ #8b：两条收集路径均已结构化——string 自动归一 success，toolFailure() 返回体携带 failed
            const collected: ToolExecuteResult = state.isBgTool
                ? await runBackgroundTool(execRet as any, state.lockKey, calledName, signal)
                : await collectToolResult(execRet, (chunk) => toolCtx.emitProgress?.(chunk), signal,
                    // ★ awaitsUser 豁免安全网（2026-12-24 ask_question 熔断事故）：execute 内合法等用户的工具不设 120s 熔断
                    { noTimeout: matchedTool.function.awaitsUser === true });
            state.result = collected.content;
            state.resultStatus = collected.status;
            state.imageAttachments = collected.images;
            state.awaitingUser = collected.awaitingUser === true ? true : undefined;
            if (collected.status === 'failed') state.errorCategory = collected.errorCategory ?? 'runtime';
            // verifyResult 判定：FAILED 时置结构化失败并前置警告（防模型对报错产生"成功"幻觉）。
            //   ★ #8b：ok 不再依赖「【系统判定」文案前缀——状态由 verdict 直接驱动，文案仅保留提示职责。
            //   ★ #28 卡 6b（2026-12-31，已拍板①）：verdict.plain=true 时改纯事实前缀——不打「执行失败」
            //   横幅不加训诫（非零退出码 ≠ 执行失败）；缺哨兵/被杀等「结果不可信」类仍走横幅（plain 缺省）。
            if (matchedTool.function.verifyResult) {
                const verdict = matchedTool.function.verifyResult(state.result, toolCtx);
                if (verdict.status === ToolExecutionResultStatus.FAILED) {
                    const prefix = verdict.plain
                        ? `${verdict.summary ?? ''}\n`
                        : `【系统判定：执行失败】${verdict.summary ?? ''}\n请正视下方输出，不要乐观假设成功。\n\n`;
                    state.result = `${prefix}${state.result}`;
                    state.resultStatus = 'failed';
                    state.errorCategory = verdict.errorCategory ?? 'unknown';
                }
            }
            // ★ #8b：end 事件按结构化成败分流（原硬编码 ok:true——toolFailure 字符串返回时误报成功）
            if (state.resultStatus === 'success') {
                events({ sessionId, eventType: 'tool.execute.end', metadata: { depth, decisionSource: llmDecisionSource, durationMs: performance.now() - startTime, round, tools_id: toolCall.id, toolName: calledName, toolSource: 'builtin', ok: true }, payload: { output: state.result } });
                traceMeta.ok = true;
            } else {
                events({ sessionId, eventType: 'tool.failed', metadata: { depth, decisionSource: llmDecisionSource, durationMs: performance.now() - startTime, round, tools_id: toolCall.id, toolName: calledName, toolSource: 'builtin', ok: false, attempt: round, errorCategory: state.errorCategory ?? 'unknown' }, payload: { output: state.result } });
                traceMeta.ok = false;
                traceMeta.errorCategory = state.errorCategory ?? 'unknown';
            }
        } catch (err) {
            console.error(agentT().toolExecConsoleError(calledName), err);
            failResult(state, agentT().toolExecFail(err instanceof Error ? err.message : String(err)));
            events({ sessionId, eventType: 'tool.failed', metadata: { depth, decisionSource: llmDecisionSource, durationMs: performance.now() - startTime, round, tools_id: toolCall.id, toolName: calledName, toolSource: 'builtin', ok: false, attempt: round, errorCategory: state.errorCategory ?? 'runtime' }, payload: { output: state.result } });
            captureAgentError(err, { tool: calledName, round, sessionId });
            traceMeta.ok = false;
            traceMeta.errorCategory = state.errorCategory ?? 'runtime';
        }
    });
    // ★ P0-A provenance 标记（评审修复 A6，2026-11-23，S3）：成败都标记。原「仅成功标记：失败输出非注入面」
    //   的注释前提不成立——run_command 非零退出即判 failed，其 stdout/stderr 照样回灌模型；抛异常路径工具
    //   可能已产出部分输出。凡声明 externalContent 且【确实执行过】（进到本函数 = 已过全部门禁、未被审批
    //   拒绝——拒绝路径在 runSecurityGates 内短路，不会走到这里），同回合内 provenanceGate 受门工具据此降权。
    if (matchedTool?.function?.externalContent) markExternalContent(sessionId);
    // ★ post-hooks：执行后观察（不拦截，自身异常仅告警）+ 开关开时收集 resultOverride
    //   （改写模型视图；hook 观察到的 result 是 4K 截断视图，其自写回的 override 不受该截断）
    try {
        // ★ P1-MCP 对称性：hook 匹配用合成名（见 runPreHooks 首个调用点注释）
        const post = await runPostHooks(resolveMcpPermissionName(calledName, calledArgs), calledArgs, state.result, toolCtx);
        state.postHookOverride = post?.resultOverride;
    } catch (e: any) {
        console.warn(agentT().postHookWarn(calledName), e?.message ?? e);
    }
};

/**
 * 阶段四：收尾（P2-10 自 processToolCall 尾段原样移出）——脱敏 → 自适应截断预算 → 侧车存档 →
 *   截断 → outputFilter → post-hook override 套用 → 通用终结声明 → 组装 outcome。
 */
const finalizeOutcome = async (ctx: ToolCallContext, toolCall: any, state: ToolCallState): Promise<ToolCallOutcome> => {
    const { sessionId, modelWindow, contextTokensEst } = ctx;
    const { calledName, calledArgs, matchedTool } = state;
    // 脱敏（verifyResult 之后、truncate 之前；只影响发往云端模型的视图）
    state.result = applyPrivacyMasking(matchedTool?.function?.privacyMaskingRules, calledArgs, state.result);
    // ★ P2-1 截断预算随窗口余量自适应：fill=上下文已填充比（contextTokensEst/modelWindow）。
    //   ★ 顺序红线：先算 scaled truncBudget，再做 result.length > truncBudget 的侧车落盘判定——预算变小后
    //   判定条件仍是「截断条件」的超集（microcompact 只缩不涨），『截断必命中侧车』不变量保持；若顺序颠倒
    //   （先按旧预算判侧车、再按新预算截断）会出现「截了却没存档」的信息丢失。
    const fill = contextTokensEst !== undefined && modelWindow > 0 ? contextTokensEst / modelWindow : undefined;
    // ★ A 批批级预算（§1.2）：并行批 ≥2 时调度层下发的 per-tool 字符上限——与工具自身声明取 min 后
    //   再走 fill 缩放。undefined（单工具 / 串行 / 去重复用路径）→ 与改前逐字节一致（R2 硬约束）。
    const baseBudget = matchedTool?.function?.maxOutputCharacters ?? appConfig.MAX_TOOL_RESULT_CHARS;
    const capped = ctx.batchBudgetChars !== undefined ? Math.min(baseBudget, ctx.batchBudgetChars) : baseBudget;
    const truncBudget = scaleTruncBudget(capped, fill);
    // ★ 侧车原文存档（recall 配套）：此处 result 已脱敏、尚未截断——transcript 落盘的是截断后视图，
    //   被去中间的原文若不另存将无处可寻。仅在确会触发截断时落盘（缓存定位、非真相源；recall 的
    //   with_full 按需取回）。判定条件是“原始长度超预算”的超集（microcompact 只缩不涨，故截断必命中
    //   本条件；反之可能白存一份无人引用的缓存，无害）。失败仅降级为普通截断提示，绝不阻断回灌。
    //   路径/标记文案/总量闸经 session/sidecar.ts 共享契约（写读两侧单一出处，防隐式字符串契约漂移）。
    const sidecarNote = state.result.length > truncBudget
        ? await writeSidecarArchive(sessionId, String(toolCall.id), state.result)
        : undefined;
    state.result = truncateToolResult(state.result, truncBudget, sidecarNote);
    // ★ #8b：ok 判定唯一来源 = 结构化状态（前缀嗅探/explicitOk 已退役）
    const resultStatus = state.resultStatus;
    const ok = resultStatus === 'success';
    // outputFilter：分流 toModel（精简，喂模型）/ toUser（完整，给用户看）；未声明则两者均原 result
    let resultForModel = state.result;
    let resultForUser = state.result;
    if (matchedTool?.function?.outputFilter) {
        try {
            const split = matchedTool.function.outputFilter(state.result);
            resultForModel = split.toModel;
            resultForUser = split.toUser;
        } catch { /* 容错：outputFilter 异常则两者均用原 result */ }
    }
    // ★ PostToolUse hook 改写（第二梯队 #3）：仅替换模型视图，用户视图保持工具真实输出；
    //   套用工具自身 maxOutputCharacters 同上限（override 由用户 hook 产生，同样需有界）。
    //   transcript 落盘的是 resultForModel → 模型实际所见，回放/压缩/fork 天然一致。
    //   ★ 改写视图同样接侧车（2026-09-16 顺手登记项收口）：此前 override 超预算截断后无存档无提示，
    //   被截去的改写内容无处可寻。覆盖写同 id 侧车——模型视图已被 hook 改写，with_full 的「取回该
    //   结果全文」语义跟随改写后视图；override 未超预算时不写不提示（原工具结果侧车若已存在则保留，
    //   recall 语义不变）。
    if (state.postHookOverride !== undefined) {
        console.log(agentT().postHookModelRewritten(calledName));
        // ★ P2-1：override 与主截断同尺度（同一 fill、同一 capped 预算），先算 scaled 预算再判侧车（顺序红线同上）
        const overrideBudget = scaleTruncBudget(capped, fill);
        const overrideNote = state.postHookOverride.length > overrideBudget
            ? await writeSidecarArchive(sessionId, String(toolCall.id), state.postHookOverride)
            : undefined;
        resultForModel = truncateToolResult(state.postHookOverride, overrideBudget, overrideNote);
    }
    // ★ P1-6 通用终结声明（terminal:true）：照常走完全部门禁与 execute 后终结本轮——结果只给用户
    //  （terminalText=resultForUser），调度层不再回喂模型续推。成败不改变终结性（提交即终结）。
    const declaredTerminal = matchedTool?.function?.terminal;
    if (declaredTerminal === true) {
        return { toolCallId: toolCall.id, calledName, calledArgs, resultForModel, resultForUser, ok, imageAttachments: state.imageAttachments, terminal: { kind: 'generic' } };
    }
    return { toolCallId: toolCall.id, calledName, calledArgs, resultForModel, resultForUser, ok, imageAttachments: state.imageAttachments,
        denied: state.denied && state.errorCategory !== 'syntax' ? true : undefined,
        readOnly: matchedTool?.function?.safetyLevel === ToolSafetyLevel.SAFE ? true : undefined,
        awaitingUser: state.awaitingUser,
        autoBg: state.result?.includes(AUTO_BG_SENTINEL_SOURCE) ? true : undefined,
    };
};

/**
 * B 批（并行批异常隔离）：参数预览——异常路径保留「模型当时传了什么」的线索，
 * 又不能让日志/事件爆字符。极小本地函数，勿引外部依赖。
 */
const previewArgs = (raw: string | undefined, max: number): string | undefined =>
    // ★ 防劈代理对切头（低危字段仅进 trace 排查，不进 API 消息——顺手对齐截断纪律）
    raw === undefined ? undefined : raw.length > max ? sliceHeadNoSplit(raw, max) + agentT().truncCharsTotal(raw.length) : raw;

/**
 * B 批（并行批异常隔离）顶层保护：processToolCallInner 的安全链各阶段大多自带 try/catch，但仍有
 * 未包裹的 await（finalizeOutcome 内 IO 分支等）——Promise.all 下任一条 reject 会炸掉整批结果，
 * 已落盘的 tool_calls 留下孤儿。此处把未预期异常收敛成失败 outcome（与串行路径「工具执行失败」
 * 语义一致），同批其他工具结果不受影响。R6/R7：不吞 abort（aborted 原样上抛给调度层 aborted 分支）、
 * ok:false + 文案明确「已隔离」、tool.failed 埋点照发（埋点自身再包一层，防 mock/旁路异常破坏隔离）。
 */
export const processToolCall = async (toolCall: any, ctx: ToolCallContext): Promise<ToolCallOutcome> => {
    let outcome: ToolCallOutcome;
    try {
        outcome = await processToolCallInner(toolCall, ctx);
    } catch (e: any) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error(agentT().toolIsolatedConsole(msg));
        try {
            ctx.events({
                sessionId: ctx.sessionId, eventType: 'tool.failed',
                metadata: { depth: ctx.depth, decisionSource: ctx.llmDecisionSource, durationMs: performance.now() - ctx.startTime, round: ctx.round, tools_id: toolCall?.id ?? "", toolName: toolCall?.function?.name ?? "unknown", toolSource: 'builtin', ok: false, attempt: ctx.round, errorCategory: 'runtime' },
                payload: { output: agentT().toolIsolatedPayload(msg) },
            });
        } catch { /* 埋点失败不影响隔离 outcome */ }
        outcome = {
            toolCallId: toolCall?.id ?? "",
            calledName: toolCall?.function?.name ?? "unknown",
            calledArgs: { _preview: previewArgs(toolCall?.function?.arguments, 300) },  // ★ 保留参数上下文（截断预览）：否则 tool.failed 排查时看不到模型当时传了什么
            resultForModel: agentT().toolIsolatedModel(msg),
            resultForUser: agentT().toolIsolatedUser(msg),
            ok: false,
            aborted: ctx.signal?.aborted ? true : undefined,   // ★ 不吞 abort
        };
    }
    // ★ T1 VERIFY_UNPROVEN 计量（2026-11-13）：执行【后】结局单点回传——成功路径与 catch 兜底路径统一
    //   在此接住（内层 6+ 个提前 return 全被覆盖）。aborted:true 的 outcome 同样回传（ok:false，
    //   天然不武装）。旁路计量绝不阻塞主链路：回调异常吞掉，工具结果照常返回。
    //   ★ #28 卡 1：第 4 参透传收尾提醒闸信号快照（denied/readOnly/awaitingUser/autoBg）。
    try { ctx.onToolOutcome?.(outcome.calledName, outcome.calledArgs, outcome.ok, { denied: outcome.denied, readOnly: outcome.readOnly, awaitingUser: outcome.awaitingUser, autoBg: outcome.autoBg }); } catch { /* 计量旁路不阻塞 */ }
    return outcome;
};

/**
 * P2-10（内核审查报告第四批，2026-10-21）拆分后主入口（B 批起更名 processToolCallInner，逻辑零变化，
 * 由上方 processToolCall 顶层包装提供并行批异常隔离）：单个 tool_call 的完整处理
 *   （解析→终结/abort 判定→匹配→权限→锁→审批→pre-hook→undo 备份→execute→verify→post-hook→
 *   脱敏→截断→outputFilter）。
 *   纯函数——不 yield / 不 message.push / 不 appendMessage（副作用统一由调度层 flush），便于并发 Promise.all。
 *   ★ 纯移动重构：安全链各阶段抽为本文件内的阶段函数（resolveEarlyOutcome / runSecurityGates /
 *   executeTool / finalizeOutcome），共享 ToolCallState 可变中间态——阶段顺序即原执行顺序，
 *   permission→lock→approval→hook→undo→execute 的顺序敏感性不变，本函数只保留阶段编排。
 * @param toolCall 模型产出的单个 tool_call 对象
 * @param ctx     运行期上下文（见 ToolCallContext）
 * @returns 处理结果（纯数据），调度层据此 flush
 */
const processToolCallInner = async (toolCall: any, ctx: ToolCallContext): Promise<ToolCallOutcome> => {
    const state: ToolCallState = {
        calledName: "", calledArgs: {}, parseFailed: false, matchedTool: undefined,
        result: "", resultStatus: "success", errorCategory: undefined, denied: false,
        postHookOverride: undefined, imageAttachments: undefined, isBgTool: false, lockKey: null,
    };
    if (toolCall.type === 'function') {
        state.calledName = toolCall.function.name;
        try { state.calledArgs = JSON.parse(toolCall.function.arguments || "{}"); }
        catch { state.parseFailed = true; }
        // ★ E 批（§5）日志截断：write 类工具参数（content 全文）动辄数万字符纯刷屏（长会话 stdout 主要噪声源）。
        //   默认 >200 字符截断；DSC_DEBUG_TOOL_ARGS=1 恢复全量（排查参数类问题时用）。
        const argsLog = JSON.stringify(state.calledArgs) ?? "";
        const argsPreview = process.env.DSC_DEBUG_TOOL_ARGS === '1'
            ? argsLog
            : argsLog.length > 200 ? argsLog.slice(0, 200) + agentT().truncCharsTotal(argsLog.length) : argsLog;
        console.log(agentT().modelCallConsole(state.calledName, argsPreview));
    }
    state.matchedTool = ctx.rawTools.find((t: any) => t.function.name === state.calledName);
    // 终结类（plan_enter/plan_exit）/ abort / 计划模式门禁：任一命中即提前返回 outcome
    const early = resolveEarlyOutcome(ctx, toolCall, state);
    if (early) return early;
    // ★ toolCtx.cwd 与工具内部根同源：所有工具（fs/glob/search/command）内部 spawn/读取/搜索根都走 ALS 的
    //   getActiveWorkspaceRoot()。原先 cwd: getActiveCwd(cwd) 回退 process.cwd()，与 getActiveWorkspaceRoot()
    //   的回退（process.env.WORKSPACE_ROOT || process.cwd()）不同源——在 VSCode 多根重定向未 chdir / run_workflow
    //   worktree 子 agent 下，审批网关 isProtectedWrite(path, toolCtx.cwd) 与工具实际操作的根会指向不同目录。
    //   统一到 getActiveWorkspaceRoot() 消除错位（ToolCallContext.cwd 字段仍保留，供 subagent/runAgent 透传）。
    const { sessionId, depth, signal, events, permissionMode, onUIEvent, requestApproval: hostRequestApproval, requestQuestion: hostRequestQuestion, ideAction,
        keepRecentUnits, compactRatio, modelWindow, parentSystemPrompt, readTracker, reportCost, toolCostSink, onAuxUsage, budgetCheck, model } = ctx;
    const toolCtx: ToolContext = { sessionId, cwd: getActiveWorkspaceRoot(), abortSignal: signal, depth, keepRecentUnits, compactRatio, modelWindow, parentSystemPrompt, events, onUIEvent, requestApproval: hostRequestApproval, requestQuestion: hostRequestQuestion, ideAction, emitProgress: (m: string) => onUIEvent?.({ type: 'tool.progress', toolsId: toolCall.id, toolName: state.calledName, message: m }), permissionMode, readTracker, reportCost, toolCostSink, onAuxUsage, budgetCheck, model };
    if (state.parseFailed) {
        // ★ 同上（畸形 arguments 原文里同样可能带 emoji：裸 slice 劈半即回灌孤立代理给模型）
        failResult(state, agentT().argsJsonParseFail(sliceHeadNoSplit(JSON.stringify(toolCall), 300)), 'syntax');
        emitValidationFailed(ctx, toolCall, state);
    } else if (state.matchedTool && typeof state.matchedTool.function.execute === 'function') {
        // 安全链（顺序敏感）：pre-hook→参数校验→保护路径→权限规则→命令语义→灾难命令→锁→分类器→人工审批→旧位 pre-hook→undo 备份
        await runSecurityGates(ctx, toolCall, state, toolCtx);
        if (!state.denied) await executeTool(ctx, toolCall, state, toolCtx);
    } else {
        failResult(state, agentT().unknownTool(state.calledName), 'syntax');
        emitValidationFailed(ctx, toolCall, state);
    }
    return await finalizeOutcome(ctx, toolCall, state);
};
