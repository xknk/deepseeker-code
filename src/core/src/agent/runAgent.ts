
/**
 * @file agent/runAgent.ts
 * @description Agent 主循环：驱动「模型推理 ↔ 工具调用」的多轮循环，是整个 agent 的核心。
 *
 *  每轮 while(true) 的职责：
 *  1) 窗口治理 —— ensureFitsWindow 判断并触发上下文压缩 / 滚动摘要；
 *  2) 流式推理 —— chatWithModelWithTools 流式拉取，边收边 yield text.delta / thinking.delta，
 *     按 index 拼接 tool_calls 分片，末包收 usage；
 *  3) 工具执行 —— 解析 tool_calls，按 safetyLevel 做审批熔断，执行（含超时 / verifyResult 校验），
 *     截断结果后回写上下文与本地会话；
 *  4) 退出判定 —— 无工具调用则结束；连续 3 次相同调用则熔断；用户中止则立即结束。
 *
 *  产出：通过 AsyncGenerator<AgentEvent> 向上层 yield 流程事件；通过 options.events 回传埋点。
 */
import OpenAI from "openai";
import { statSync } from "node:fs";   // ★ #30：方案文件实况闭包（PLAN_WRAP 触发轮 O(1) 读 size）
import { appendMessage, appendMessages, appendEvent } from "@/session/transcript.ts";
import { claimSessionInbox, flushLeftoverToTranscript } from "./inbox.ts";
import { createVisionRelayRunState } from "./visionRelay.ts";
import { clearQueuedWake } from "./agentWake.ts";
import { createUUID } from "@/common/index.ts";
import { estimateTokens } from "@/session/contextCore.ts";
import { msgText } from "@/session/contentParts.ts";
import { getCalibration, updateCalibration } from "@/session/store.ts";
import { ensureFitsWindow, latestTaskAnchor } from "./truncate.ts";
import { WRITE_LEDGER_TOOLS, appendWriteLedger } from "@/session/writeLedger.ts";
import { AgentEvent, RunAgentEvents, RunAgentOptions, WindowCheckInfo } from "./type.ts";
import { agentT } from "./strings.ts";   // ★ #15 屏显串双语（2026-12-03）
import { dispatch } from "@/tool/hooks.ts";
import { resetExternalContent, opensFreshTurn } from "@/tool/provenance.ts";
import { ToolCallContext } from "./toolExecution.ts";
import { createRepeatBreaker } from "./repeatBreaker.ts";
import { prepareToolsAndInjections } from "./systemInjections.ts";
import { scheduleToolCalls, ScheduleResult } from "./toolScheduling.ts";
import { streamInference, InferenceResult } from "./streamInference.ts";
import { createNudgeScheduler, nudgeFenceOf, PLAN_REJECT_FORCE_AT, PLAN_REJECT_FORCE_FINAL_TEXT, PLAN_RESEARCH_FORCE_AT } from "./agentNudges.ts";
import { planFilePath } from "./planMode.ts";   // ★ 卡 2（2026-12-30）：计划模式首轮方案文件提醒的路径源（单一实现）
import { createRunLedger } from "./runLedger.ts";
import { recordUsageRun } from "@/observability/usageLog.ts";
import { flushTraceBuffer } from "@/observability/trace.ts";
import { activeProvider } from "@/llm/model.ts";   // ★ 生效模型兜底走 provider 字段（智谱接入方案 §1 收口，2026-12-21）
import { resolveProviderForModel } from "@/llm/providerRoute.ts";   // ★ #17 跨厂路由：usageLog provider 字段解析（2026-12-23）
import { hasInFlightSubagents } from "./agentWake.ts";   // ★ #28 卡 1：收尾提醒闸 ③ 信号源（闭包注入，不进 agentNudges 防模块环）
import { listBackgroundTasks } from "@/tool/registry/background.ts";   // ★ #28 卡 1：后台任务在飞判定（同上）

// ★ 估算校准 EMA 权重（打磨计划 C 项提为常量）：历史 0.6 / 新观测 0.4——平滑单轮抖动（消费点见主循环校准处）。
const CALIB_EMA_KEEP = 0.6;
const CALIB_EMA_NEW = 0.4;

// ============ 主流程 ============
/**
 * P0-1（内核审查报告，2026-10-20）：firstPrompt 解析抽成纯函数——供 PLAN_FIRST / EARLY_FINAL 的
 * looksComplex 判定取「当前轮」用户输入。取值顺序：
 *  1) 显式 `options.currentUserText`（宿主在 slash 展开后、hook 注入前定型的本轮输入原文）；
 *  2) 回退扫消息数组**末尾**最近一条非空 user 文本（多轮对话下等价本轮输入；多模态 parts 取纯文本视图，
 *     纯贴图轮空文本继续向前找）。
 * 旧实现 `find` 从头取**首条** user 消息——「首条复杂 prompt + 第 2 轮寒暄」会被误判成复杂轮，
 * 在寒暄轮误注入 PLAN_FIRST 引导 / 误拦 EARLY_FINAL。修复只动取值方向，判定逻辑（agentNudges）不动。
 * depth 门保留在这里而非调用方：subagent 工具表含 enter_plan_mode，firstPrompt 泄漏给子 run 会诱导
 * 其提前进入计划模式（PLAN_FIRST 对子 agent 是病理），抽函数后仍不许绕过。
 */
export const resolveFirstPrompt = (
    message: OpenAI.Chat.ChatCompletionMessageParam[],
    options: { currentUserText?: string; depth?: number },
): string => {
    if ((options.depth ?? 0) !== 0) return "";
    const explicit = options.currentUserText?.trim();
    if (explicit) return explicit;
    const arr = message as any[];
    for (let i = arr.length - 1; i >= 0; i--) {
        if (arr[i]?.role !== "user") continue;
        const t = msgText(arr[i]?.content);
        if (t.trim()) return t;
    }
    return "";
};

/**
 * ★ run 事件包装层（评审修复 A8，2026-11-23：抽出的纯函数，供嵌套单测）。
 *  包装序与胜出方：外层（本 run）先执行、内层（既有包装，如父 run 经 subagent 透传的那层）后执行，
 *  故 metadata 的最终胜出方是【内层】。据此——
 *   - runId 由内层覆盖：子 run 发出的埋点最终带父 run 的 runId（子 run 事件归入父 run 的 trace 切片，
 *     既有设计，勿改；逐 run 正确的 runId 记录在 transcript 的 run.start 事件行）；
 *   - agentId 仅在 metadata 未携带时注入本 run 的值（`??` 语义：已存在——哪怕父层已注入父 agentId——
 *     则保留不覆盖）。修前 `{ ...base.metadata, runId, agentId }` 的父包装后执行会把子 run 的 agentId
 *     覆盖成父的（当日会话实测：转录 run.start 14 个 agentId，trace 1,368 条带 runId 事件只有 5 个
 *     agentId、9 个子 run 的 runId 一次都没出现）。
 *  埋点异常吞掉不冒泡（旁路埋点不拖垮主业务推理，既有铁律）。
 */
export const wrapRunEvents = (rawEvents: RunAgentEvents, runId: string, agentId: string): RunAgentEvents => {
    return async (base) => {
        try {
            await rawEvents({ ...base, metadata: { ...base.metadata, runId, agentId: base.metadata?.agentId ?? agentId } });
        } catch (e) { console.warn(agentT().traceEventWarn, e instanceof Error ? e.message : e); }
    };
};

/**
 * 运行 Agent 主循环（流式）。
 *
 * 持续进行「模型推理 → 工具调用」的多轮循环，直到模型不再请求工具、检测到重复调用熔断、
 * 或调用方中止（abortSignal）。过程中通过 yield 向外推送阶段事件（AgentEvent），
 * 通过 options.events 回传可观测性埋点。
 *
 * @param message  对话上下文（原地修改：追加 assistant / tool 消息）。约定 [0]=系统提示词、[1]=滚动摘要槽
 * @param options  运行配置，见 {@link RunAgentOptions}
 * @yields AgentEvent  round.start / text.delta / thinking.delta / tool.start / tool.end / final
 */
export async function* runAgent(message: OpenAI.Chat.ChatCompletionMessageParam[], options: RunAgentOptions): AsyncGenerator<AgentEvent> {
    const sessionId = options.sessionId; // 本次会话id
    const runId = createUUID(); // 本次 run（一次用户输入的回合）唯一 ID：事件行 + 埋点 metadata.runId 同源
    // ★ agentId（评审 #9，2026-11-19）：本 run 的子代理链唯一标识。runId 在并行扇出下不唯一
    //   （spawn_agent/run_workflow 的 5 路并行子代理共享父 sessionId+runId+depth），链归属/成本
    //   分账/失败归因都缺唯一键——每 run（主/子一视同仁）生成 agentId，随事件包装层注入所有
    //   metadata、随 run.start/run.end/round.end/usageLog 落盘。★ 勿动 store.ts 的 __sub__ 归一
    //   rootId（防双重计量的有意设计；agentId 是附加字段不是替代）。
    const agentId = createUUID();
    // ★ 可观测性埋点安全包装：trace/落盘层异常（磁盘满、JSON 序列化失败、网络上报失败）一律 catch，
    //   绝不冒泡成 unhandled rejection 击垮 agent 主循环（旁路埋点不应拖垮主业务推理）。
    //   全部埋点点位自动获得该保护，无需逐个 await/.catch。
    // ★ runId 自动注入（P2）：主/子/压缩/工具各埋点统一带 metadata.runId——trace 可按 run 聚合切片
    //   （单 run token/耗时/工具序列），与 transcript 的 run.start/run.end 事件行同 ID 互查。
    //   ★ agentId 同注入（评审 #9）：并行子代理共父 runId 时的链唯一键，见上方声明处。
    //   子 agent 传入的 ctx.events 已含父级包装，此处再包一层——★ 评审修复 A8（2026-11-23）包装序：
    //   外层（本 run）先执行、内层（父包装）后执行，故 metadata 的胜出方是内层——runId 由内层（父）
    //   覆盖（子 run 事件归入父 run 的 trace 切片，既有设计）；agentId 已存在时保留（子 run 自己的
    //   agentId 不被父的值抹掉——修前父包装后执行会覆盖，当日会话实测转录 14 个 agentId vs trace 仅 5 个）。
    const rawEvents = options.events; // 原始回调方法
    const events: typeof rawEvents = wrapRunEvents(rawEvents, runId, agentId);
    const modelWindow = options.modelWindow; // 最大上下文token
    const signal = options.abortSignal; // 主动停止
    const depth = options.depth ?? 0;
    // ★ P0-A provenance（评审修复批 2026-11-19）：主 run 启动时若开启新回合，清上一回合的外部内容标记
    //   （回合粒度，见 tool/provenance.ts）。★ #28 卡 3（2026-12-31）清理条件收紧：只有用户发来的
    //   新消息才开新回合才清——子 run（depth>0）不清（子代理与父回合共享同一根键的标记）；系统续跑
    //   （子代理完成唤醒 run，首条 user 消息以 ⟦DSC:AGENT-DONE⟧ 哨兵开头）不清（否则子代理跑过命令
    //   后唤醒父会话，provenance 门被唤醒悄悄洗掉——git 2273e9bc 会话事故点）；用户发来的新消息照常清。
    const firstPrompt = resolveFirstPrompt(message, options);
    if (opensFreshTurn(depth, firstPrompt)) resetExternalContent(sessionId);
    // ★ 工作目录：hook 子进程 cwd / 工具相对路径基准；缺省取 process.cwd()，spawn_agent 透传以保持一致
    const cwd = options.cwd ?? process.cwd();
    const keepRecentUnits = options.keepRecentUnits
    const compactRatio = options.compactRatio
    const parentSystemPrompt = options.parentSystemPrompt
    // ★ 生效模型（P1-4 上移至此）：校准按模型维度分键读取/写回需要它，成本折价与 usageLog 同源共用
    //   ★ 卡 7（2026-12-31）：改 let——计划期模型运行期退化时经 onPlanFallback 回调同步（usageLog 事件 /
    //   provider 解析 / 校准写回全部跟实际模型）。
    let effectiveModel = options.model?.trim() || activeProvider.fallbackModel;
    // ★ setup：工具表裁剪（planMode/env）+ schema 清洗 + 摘要槽 + fence 注入（locale/outputStyle/skills/
    //   agents/projectGuide/memory）。抽出到 systemInjections.ts；validationCtx 在其内部构造。
    //   fence 注入幂等、不动 message 下标——保 DeepSeek 隐式前缀缓存（P0-4）。
    //   ★ P1-D（评审修复批 2026-11-19）：两处 setup await（prepareToolsAndInjections / getCalibration）
    //   原在主 try 之外——任一抛出（磁盘满/权限/memory 文件畸形，prepareToolsAndInjections 内串
    //   validateEnvironment/injectMemory 等多个 IO 点）→ 异常冲出 generator → final 永不发（宿主 busy
    //   永不清）、run.start 不落盘（trace 断链）。改为：run.start 先落盘 → setup 移入主 try 顶部
    //   （异常走主 catch：final 必发 + finally 全套收尾 run.end/结算单/Stop hook）。结果变量 let
    //   声明在函数体（try 块级作用域不可外泄）、赋值在 try 内。
    let round = 0;
    let lastContent: string | undefined = "";
    let stopReason: 'normal' | 'aborted' | 'error' | 'repeat' | 'limit' = 'normal';
    // ★ 压缩后 400 恢复重试标记（2026-12-25「压缩完不干活」韧性）：每 run 至多一次——见错误分支注。
    let postCompact400Retried = false;
    // ★ 预算硬截断标记（成本信任链第二环 E2）：true 时 final 提示 /budget 可调，结算单行同步标注
    let budgetTruncated = false;
    // ★ D5 三轮（8bdb712 遗留项工单 2026-11-03）：degraded/markDegraded 上提到函数体顶部——主循环里
    //   的调用点（round.end 事件行 / assistant/user 消息落盘）同样要上报降级，定义在 finally 内则
    //   主循环作用域不可达。finally 收尾段沿用同一份列表（去重语义不变）。（P1-D 后前移至 run.start 之前）
    const degraded: string[] = [];
    const markDegraded = (name: string): void => { if (!degraded.includes(name)) degraded.push(name); };
    // run.start 事件行：appendEvent 契约是吞错回 false，此处消费返回值上报降级；仍包 try/catch——
    //   防「永不抛错」契约被未来改动破坏（D1 教训：别假设内层永远可靠）。★ P1-D：置于 setup 两 await
    //   之前——setup 异常时 trace 仍见 run.start（排障能看到本次 run 存在过，事件行不缺记）。
    try {
        const ok = await appendEvent(sessionId, { dscEvent: 'run.start', runId, depth, agentId });
        if (!ok) markDegraded('appendEvent(run.start)');
    } catch { markDegraded('appendEvent(run.start)'); /* 兜底：违反吞错契约的异常信号 */ }
    let rawTools: any[] = [];
    let cleanedToolSchemas: any[] = [];
    let toolsTokens = 0;
    // ★ 估算校准 + 缓存感知压缩状态（跨轮维护）：calibRatio 用「真实 prompt_tokens / 本地估算」的 EMA
    //   修正 estimateTokens 的系统性低估（实测约 31%）；lastReal/lastCached 取自上一轮 API 真实 usage。
    //   ★ 跨 run 持久化：复用前一 run 攒的真实校准与缓存数据（getCalibration；P1-4 按模型维度分键）。
    let calibRatio = 1.4;  // 回落 1.4（保守偏高，偏早压缩，安全侧）
    let lastRealPromptTokens: number | undefined;
    let lastCachedTokens: number | undefined;
    // F-1：轮数治理——"让模型自决"为主，硬上限仅作极高兜底（零用户配置、零心智负担）。
    //  主机制：周期性 ephemeral nudge（NUDGE 周期自评 / PHANTOM 空 content / EARLY_FINAL 早收尾）由模型自决
    //         "收尾给答案"还是"继续推进"（对标 CC：不在低轮数硬停，靠模型自收敛 + 用户中止）。
    //         文案/阈值/触发/预算/死循环保险统一抽到 agentNudges.ts；此处仅持实例 + 薄调用，控制流与提示词解耦。
    //  兜底：MAX_AGENT_ROUNDS 极高（500），仅防失控烧 token 的病理死循环；正常任务不会触及，触及亦 graceful（可"继续"接续）。
    const MAX_AGENT_ROUNDS = 500;
    // ★ 首轮 PLAN_FIRST nudge 入参：「当前轮」user prompt（仅顶层 agent；subagent 不引导自主进计划模式）+ 当前 planMode。
    //   looksComplex 命中即在首轮注入「先调 enter_plan_mode 规划」引导，配合 systemPrompt 强提示扭转从不进计划模式的问题。
    //   （★ #28 卡 3：firstPrompt 计算已上移至 depth===0 的 provenance 清理点之前——清理要用它判「是否用户新消息」，
    //   此处沿用同一份值，不再重复计算。）
    // ★ 成本账本（成本信任链 D2/E1/E2/P0-2/P1-5/Q12 全部账目）：五本账 + 预算圈 + 子 run 成本中继收拢于
    //   runLedger.ts（分账/并账关系、flush 基数=子树完整口径、精度红线论证见其文件头）。预算仅主 run 且
    //   >0 时武装——工厂拿不到 depth，调用处收窄（保留 != null 链，NaN/undefined 边界与改前逐字节同判）。
    const ledger = createRunLedger({
        model: effectiveModel,
        budgetYuan: depth === 0 && options.budgetYuan != null && options.budgetYuan > 0 ? options.budgetYuan : undefined,
        costSink: options.costSink,
        onAuxUsage: options.onAuxUsage,
    });
    // 别名锚点：ensureFitsWindow / streamInference / toolCallCtx 三注入点 + 守门断言（kernel-audit-firstbatch:199）共用，勿删
    const reportAuxUsage = ledger.reportAuxUsage;
    // ★ 按次计费工具成本 sink（DeepSeek Search/Fetch）：DEEP_SEEK_TOOL_COST=0 回退开关留在编排层（环境开关不入账本）。
    const toolCostSink = process.env.DEEP_SEEK_TOOL_COST === "0" ? undefined : ledger.addToolCost;
    // ★ 本 run 压缩计数（成本信任链第三环 H1，context.usage.compactCount 用）：经 ensureFitsWindow 的
    //   onUIEvent 旁路数 compact.done（不改 truncate 本体）；会话级累计由前端在 compact.done 消费处自加。
    let runCompactCount = 0;
    // ★ P1-2：给 nudge 调度器传上下文用量闭包（惰性——闭包仅在调度器真正要发 NUDGE/REPEAT nudge 的轮内
    //   被调用，pickNudge 每轮都调、不能每轮全量扫描 estimateTokens）。口径与 ensureFitsWindow 的 estReal
    //   同公式（estimateTokens × calibRatio + toolsTokens），nudge 文案里标「估算」；calibRatio 是跨轮 EMA，
    //   闭包捕获绑定、首次调用在主循环内（晚于下方声明），无 TDZ 问题。
    // ★ 预算状态闭包（E2）：仅主 run 且已设预算时武装；spent 为 O(1) 读数。soft 文案投递见 agentNudges。
    //   ★ 卡 B（2026-12-29 撤清单快照）：todo 预取闭包已删（影子期快照非空 2/4 且都是陈旧清单、5 轮内
    //   清单跟进 0/4），POSTCOMPACT_TODO 保留通用句注入——武装换显式开关 postCompactArmed，注入时机
    //   语义（noteCompaction 置位后下一轮消费）不变。
    const nudges = createNudgeScheduler({
        firstPrompt,
        planMode: !!options.planMode,
        noEarlyFinal: !!options.noEarlyFinal,
        depth, // ★ T1：VERIFY_UNPROVEN 不武装子 agent（depth>0 直接不判定）
        cwd, // ★ §12 共享 helper：相对路径归一进已见集合的基准（与 toolCtx.cwd 同源）
        getContextUsage: () => ({ usedTokens: Math.round(estimateTokens(message) * calibRatio + toolsTokens), windowTokens: modelWindow }),
        getBudgetStatus: ledger.getBudgetStatus, // ★ E2 预算 soft 读数（闭包在账本内 O(1) 读数；未武装返回 null，管线自判）
        postCompactArmed: true, // ★ 卡 B：post-compact 通用句注入武装（runAgent 创建的调度器恒武装，与撤快照前同口径）
        planFilePath: planFilePath(sessionId), // ★ 卡 2（2026-12-30）：计划模式首轮 PLAN_FILE 提醒的路径源（非计划模式由 planWrapActive 挡住不注入）
        // ★ #30（2026-12-31 真机 1a06dbc1）：方案文件实况闭包——PLAN_WRAP 触发轮读一次 statSync，
        //   文件空 → 收敛提醒升级为「先写已查明的」当场命令（治 49 轮 0 写方案文件的不收敛）。
        getPlanFileState: () => {
            try { const st = statSync(planFilePath(sessionId)); return { exists: true, bytes: st.size }; }
            catch { return { exists: false, bytes: 0 }; }
        },
        // ★ #28 卡 1（2026-12-31）收尾提醒闸 ③：本会话在飞子代理非空，或后台任务表里本会话有 running 任务。
        //   闭包注入——agentNudges 不 import agentWake/background（防模块环）；缺省 undefined 时调度器不判 ③。
        isAsyncPending: () => hasInFlightSubagents(sessionId)
            || listBackgroundTasks().some((t: any) => t.sessionId === sessionId && t.status === "running"),
    });
    // ★ P3-8 run 级 read_file 读取追踪（path → mtime + 次数）：本 run 内重复读同一文件时结果头标
    //   「第 N 次读取 · 内容未变更/已变更」，让模型自决是否还需重读。每 run 一个 Map、逐轮传同一引用；
    //   ★ 刻意不做结果缓存——压缩后旧读取可能已出上下文，硬缓存会饿死模型（只标注，不截断）。
    const readTracker = new Map<string, { mtimeMs: number; count: number }>();
    const userDecisionSource = depth > 0 ? 'spawn_agent' : 'user'
    const llmDecisionSource = depth > 0 ? 'llm_spawn_agent' : 'llm'
    // ★ 上下文水位透出（成本信任链第三环 H1）：每轮 round.end 发一次（门禁仅主 agent 且有出口）。
    //   口径与 nudge 的 getContextUsage 同公式（estimateTokens×calibRatio+toolsTokens）——勿在此再发明
    //   第二套估算；fillRate 除数防御 0。零改动 message 数组，纯旁路 UIEvent（前缀缓存纪律）。
    const emitContextUsage = (): void => {
        if (depth !== 0 || !options.onUIEvent) return;
        const usedTokens = Math.round(estimateTokens(message) * calibRatio + toolsTokens);
        options.onUIEvent({
            type: 'context.usage',
            usedTokens,
            windowTokens: modelWindow,
            fillRate: modelWindow > 0 ? usedTokens / modelWindow : 0,
            compactCount: runCompactCount,
        });
    };

    const startTime = performance.now();
    // ★ 重复工具调用熔断器（完整签名连续 3 次 / 后台忙轮询同任务连续 4 轮，带 wait_seconds 的等待查询豁免）：
    //   跨轮有状态，每轮推理后 check()。从 runAgent 抽出到 repeatBreaker.ts；
    //   breaker 持有安全 events 自行发 tool.resolve / tool.repeat_break 埋点。
    const breaker = createRepeatBreaker({ sessionId, depth, llmDecisionSource, startTime, events });
    // ★ 事件日志化：run 边界事件行直接落盘（不经 AgentEvent 通道——subagent abort 时 break 出 for-await，
    //   generator return 的 finally 不能 yield，AgentEvent 送不出去；直接落盘同时自动覆盖主/子会话，
    //   且不污染 SSE/UI 事件流）。appendEvent 内部查开关，关闭时 no-op。
    // ★ P1-5 子任务预算熔断探测：父级经 options.budgetCheck 注入（子 run 链式透传）；主 run 且设预算时
    //   自我武装（闭包= ledger.overHardLimit，与轮边界硬截断同阈值同读数）——子任务（spawn_agent/
    //   run_workflow）经 toolCtx.budgetCheck 每轮边界探测，父预算耗尽即收尾，不再等子任务全额烧完。
    const inheritedBudgetCheck = options.budgetCheck
        ?? (depth === 0 ? ledger.overHardLimit : undefined);
    // ★ P1-7 计划拒绝熔断计数器：计划期非 SAFE 写类工具被拒时由 processToolCall 增量回传（每次 +1）。
    //   NUDGE_AT（2）次经 nudge 管线转向；FORCE_AT（4）次在轮边界强制收尾（见 completed 分支末尾）。
    let planWriteRej = 0;
    let planResearchRej = 0;   // ★ 卡 3：调研停滞暂停期的独立拒绝计数（本暂停期内；解除即清零重计）
    let planResearchPausedPrev = false;   // 卡 3：上一轮边界的暂停态（解除检测用）
    // ★ 使用日志（路线 #6 真实使用数据回路）：本 run 工具分布，按模型请求的 tool_calls 按名计数
    //   （请求口径而非执行口径：含被拒/校验失败——工具分布反映模型行为；随 finally 的 run 记录一并落盘）
    const toolCounts: Record<string, number> = {};
    try {
        // ★ P1-D：setup 两 await 在主 try 内执行——任一抛出走下方主 catch（final 必发，round===0 时
        //   文案区分「初始化失败」）+ finally 全套收尾（run.end stopReason='error'/结算单/Stop hook/
        //   usageLog/校准回写），异常收尾语义与工具执行段完全同款。
        const setup = await prepareToolsAndInjections(message, options, events);
        rawTools = setup.rawTools;
        cleanedToolSchemas = setup.cleanedToolSchemas;
        toolsTokens = setup.toolsTokens;
        const persistedCalib = await getCalibration(sessionId, effectiveModel);
        calibRatio = persistedCalib.calibRatio ?? 1.4;
        lastRealPromptTokens = persistedCalib.lastRealPromptTokens;
        lastCachedTokens = persistedCalib.lastCachedTokens;
        while (true) {
            round++;
            if (round > MAX_AGENT_ROUNDS) {
                stopReason = 'limit';
                yield { type: 'final', text: (lastContent || "") + agentT().maxRoundsFinal(MAX_AGENT_ROUNDS) };
                return;
            }
            // ★ P0-4 前缀稳定性：NUDGE 轮数自评已移至「推理时附加尾部副本」（见下方 inferenceMessages 构造），
            //   不再改写 message[0]——保 message[0] 前缀绝对稳定，DeepSeek 隐式缓存跨轮命中。
            //   机制不变：每 NUDGE_EVERY 轮由模型自决收尾（对标 CC：靠模型自收敛 + 用户中止，不硬停）。
            // ★ 前端用户主动停止运行：检测先于 round.start，避免中止后再多发一个 round.start 事件。
            if (signal?.aborted) {
                events({
                    sessionId,
                    eventType: 'user.aborted',
                    metadata: {
                        depth,
                        decisionSource: 'user',
                        ok: false,
                        attempt: round,
                        durationMs: performance.now() - startTime,
                    },
                    payload: {
                        output: lastContent,
                    }
                })
                yield { type: 'final', text: lastContent || agentT().abortedFinal };
                return;

            }
            // ★ 预算硬截断（成本信任链第二环 E2）：soft 提醒（nudge 管线）后仍超 120% → 轮边界干净截断。
            //   stopReason 复用 'limit'（usageLog 已有枚举）；仅主 run（子 run 花费经 reportCost 计入父累计器，
            //   由父统一执行）。soft 与 hard 间隔一整轮：触顶轮先收到 soft 文案，下一轮边界仍超 120% 才截——
            //   极端场景（soft 槽位被更高优 pending 占用而花费一轮穿顶）直接截断也是预算语义内的正确行为。
            if (depth === 0 && ledger.overHardLimit()) {
                const snap = ledger.budgetSnapshot()!; // 硬线命中蕴含已武装（depth=0 且 budget>0），必非 null
                stopReason = 'limit';
                budgetTruncated = true;
                yield { type: 'final', text: (lastContent || "") + agentT().budgetTruncateFinal(snap.spent.toFixed(3), snap.budget.toFixed(3)) };
                return;
            }
            // ★ P1-5 子任务预算熔断消费点（第五轮复核收尾，2026-10-20）：budgetCheck 闭包此前只被链式
            //   透传（runAgent 自武装 → toolCallCtx → subOptions）、从未被调用——子 run 仍会全额烧完，
            //   父级只能在自己下一轮边界才发现超支。此处每轮边界探测：命中即 stopReason='limit' 干净收尾，
            //   final 文案随 spawn_agent 的工具结果回传父模型（父级可据此停止继续派生）。置于 depth=0 硬截断
            //   块之后且显式 depth>0 门禁：主 run 预算截断走上方专属文案不受影响（即便宿主误传 budgetCheck
            //   也不会被本分支截断）；inheritedBudgetCheck（含主 run 自武装闭包）仍经 toolCallCtx 下传孙代，链路不变。
            if (depth > 0 && options.budgetCheck?.()) {
                stopReason = 'limit';
                yield { type: 'final', text: (lastContent || "") + agentT().budgetAbortFinal };
                return;
            }
            // ★ inbox steering：回合边界认领运行中排队的补充输入。位于防失控上限/中止检查之后、round.start 之前——
            //   认领即 push + 落盘并广播（本轮推理随即消费）；撞上收尾出口（final/limit/aborted）则不认领，
            //   由 finally flushLeftoverToTranscript 落盘，下轮 buildContextMessages 自然带入。
            const inboxTexts = claimSessionInbox(sessionId);
            if (inboxTexts.length > 0) {
                // ★ 子代理完成唤醒（agentWake）：非空 claim = 完成汇报已由本 run 在跑消化，
                //   撤销挂起的唤醒标记——否则 run 结束时 pumpWake 会再泵一次「纯确认」空唤醒轮。
                clearQueuedWake(sessionId);
                for (const t of inboxTexts) {
                    message.push({ role: 'user', content: t });
                    // ★ D5 三轮：消费内层返回值——补充输入落盘失败（内存有/磁盘无，重启后缺行）可观测；
                    //   单条失败不断循环（try/catch 在 for 内，逐条独立）。
                    try {
                        const ok = await appendMessage({ sessionId, role: 'user', content: t } as any);
                        if (!ok) markDegraded('appendMessage(user)');
                    } catch { markDegraded('appendMessage(user)'); /* 兜底：违反吞错契约的异常信号 */ }
                }
                yield { type: 'inbox.claimed', texts: inboxTexts };
            }
            yield { type: 'round.start', round };
            // ★ M1（缓存塌方治理，2026-11-04）：本轮窗口治理判定快照——ensureFitsWindow 每轮必经
            //   onWindowCheck 产出（含 noop，全路径覆盖），随下方 streamInference 的 llm.request 落 trace 三值。
            let lastWindowCheck: WindowCheckInfo | undefined;
            // ★ #27 借眼睛：run 级转述状态（memo/预算盒跨轮共享；每 run 新建，跨 run 不复用预算）
            const relayState = createVisionRelayRunState();
            // ★ 压缩后 400 恢复重试的快照（2026-12-25「压缩完不干活」韧性）：窗口治理前留一份【结构】快照
            //   （纯引用拷贝，零内容成本）——压缩把 messageArr 重排/裁剪后，若紧随的请求被端点 400 拒
            //   （4955399f 实证：压缩提交成功→请求 12 条消息被拒「messages 参数非法」→170 轮 run 即死），
            //   恢复快照结构重试一次。压缩前的结构本就被端点接受（上一轮同构请求 200），毒必在重排产物。
            const preWindowSnapshot = [...message];
            try {
                // 判断是否需要压缩上下文并触发摘要
                await ensureFitsWindow(
                    {
                        sessionId,
                        messageArr: message,
                        keepRecentUnits,
                        compactRatio,
                        modelWindow,
                        events,
                        depth,
                        signal,
                        correctionRatio: calibRatio,
                        lastRealPromptTokens,
                        lastCachedTokens,
                        toolsTokens,
                        // ★ 卡 3（2026-12-29 调研阶段收敛治理）：计划模式压缩保住调研事实——检查点带
                        //   「已查实事实」清单，压缩后模型凭原词事实直接写方案，不再重读归档原文。
                        planMode: !!options.planMode,
                        // ★ P0-2：压缩摘要（summarize）的 aux usage 回传计价（见 reportAuxUsage 声明处）
                        onAuxUsage: reportAuxUsage,
                        // ★ H1：旁路数 compact.done 供 context.usage.compactCount（透传不拦截）
                        // ★ 卡 C：压缩成功同步回报调度器——零进展区间内压缩计数 +1（只读空转熔断判据）。
                        // ★ 卡 B：同回调置位（noteCompaction；下一轮消费 POSTCOMPACT 通用句）。
                        onUIEvent: (evt) => {
                            if (evt.type === 'compact.done') { runCompactCount++; nudges.noteCompaction(round); }
                            options.onUIEvent?.(evt);
                        },
                        // ★ M1：判定快照出口（含 noop；抛异常路径不回调——那轮推理本就不发生）
                        onWindowCheck: (check) => { lastWindowCheck = check; },
                        // ★ 卡 2：写入账本渲染的 cwd 基准（账本条目剥前缀为相对路径；与 toolCtx.cwd 同源）
                        cwd,
                    }

                );
            } catch (e) {
                // ★ 用户主动中止（点清空 / 停止）恰好打断压缩摘要请求：summarize 的 API 请求会抛
                //   "Request was aborted"。此处优先判 signal.aborted 走安静收尾，避免污染错误日志
                //   + 向用户显示"（Request was aborted）"误导性文案。
                if (signal?.aborted) {
                    yield { type: 'final', text: lastContent || agentT().abortedFinal };
                    return;
                }
                const msg = e instanceof Error ? e.message : String(e);
                console.error("❌ " + msg);
                stopReason = 'error';
                yield { type: 'final', text: (lastContent || "") + `\n（${msg}）` };
                return
            }

            // ★ ephemeral nudge（NUDGE/PHANTOM/EARLY_FINAL 三类）：走「推理时附加尾部副本」，不进 message 数组/
            //   transcript/压缩 → 保 message[0] 前缀绝对稳定，DeepSeek 隐式缓存跨轮命中。优先级与文案见 agentNudges.ts。
            const nudgeMsg = nudges.pickNudge(round);
            // ★ T1 nudge 计量（2026-11-13，施工单 §2.2⑤）：本处 = 真注入的唯一记账点。pickNudge 返回非 null
            //   即本轮推理将携带该 nudge（含 4 个 interceptFinal pending 的消费 + BUDGET/PLAN_REJECT/周期
            //   NUDGE/REPEAT/PLAN_FIRST 直返），按 fence 记一条 nudge.injected(injected:true)。
            //   injected:false 的 dry-run/解除事件在下方 interceptFinal 出口发——两出口分工避免双计数。
            //   fire-and-forget（旁路埋点不 await，与既有调用点同款）。
            if (nudgeMsg) {
                events({
                    sessionId,
                    eventType: 'nudge.injected',
                    metadata: {
                        depth,
                        round,
                        fence: nudgeFenceOf(nudgeMsg.content),
                        injected: true,
                        ...(nudgeMsg.disposition ? { disposition: nudgeMsg.disposition } as any : {}),
                    },
                });
            }
            // ★ 流式推理抽出到 streamInference.ts：yield text.delta/thinking.delta/text.reset，return InferenceResult。
            //   yield* 委托透传流式事件并取 return value（内含 idle/API/context_length 三道有限重试、abort partial 落盘、
            //   llm.request/response/error 埋点、assistantMessage 拼装）。final 永远在此处 yield，streamInference 不 yield final。
            let infResult: InferenceResult = yield* streamInference({
                message, nudgeMsg, sessionId, depth, round, startTime,
                userDecisionSource, llmDecisionSource, signal,
                cleanedToolSchemas, model: options.model, thinkingLevel: options.thinkingLevel,
                events, keepRecentUnits, compactRatio, modelWindow, toolsTokens,
                onUIEvent: options.onUIEvent,
                onAuxUsage: reportAuxUsage,
                windowCheck: lastWindowCheck,
                // ★ #27 借眼睛：run 级转述状态（memo + 预算盒跨轮共享；每 run 新建——跨 run 不复用预算）
                visionRelayState: relayState,
                // ★ 卡 7（2026-12-31）：计划期模型退化三件套透传（serve 层按 planMode 命中才传；缺省 undefined 全关零变化）。
                //   onPlanFallback 缺省闭包同步本 run 的 effectiveModel + ledger 计价键（usageLog/provider 解析/
                //   校准写回全部跟实际模型；退化前 plan 模型零成功 usage，无账目分段污染）。
                planModelOverride: options.planModelOverride,
                sessionModel: options.sessionModel,
                onPlanFallback: options.onPlanFallback ?? ((info) => { effectiveModel = info.sessionModel; ledger.setModel(info.sessionModel); }),
            });
            if (infResult.kind === 'aborted') {
                // partialText 由 streamInference 在仅文本无半截 tool_call 时落盘后带回；异常路径中止则空，回落 lastContent
                yield { type: 'final', text: infResult.partialText || lastContent || agentT().abortedFinal };
                return;
            }
            if (infResult.kind === 'error') {
                const errMsg = infResult.error instanceof Error ? infResult.error.message : String(infResult.error ?? '');
                // ★ 压缩后 400 恢复重试（2026-12-25 真机 4955399f「压缩完不干活」韧性）：压缩提交成功、
                //   紧随请求被端点 400 拒（「messages 参数非法」）→ 170 轮 run 即死。而盘上同一份历史经
                //   恢复链重建的请求全部 200（离线双探针实证）——毒在压缩重排的活结构里。恢复 preWindow
                //   快照结构（压缩前形态，上一轮同构请求刚被接受过）重试一次；再失败才走原 error 收尾。
                //   错误发生在流式首字节之前（无 text.delta 已发），重试 UI 干净。每 run 至多一次防循环。
                if (depth === 0 && !postCompact400Retried
                    && lastWindowCheck?.decision === 'compact'
                    && /\b400\b|参数非法|messages 参数/.test(errMsg)) {
                    postCompact400Retried = true;
                    console.warn(`⚠️ [压缩后 400 恢复] ${errMsg.slice(0, 160)}——恢复压缩前结构重试一次`);
                    message.length = 0;
                    message.push(...preWindowSnapshot);
                    infResult = yield* streamInference({
                        message, nudgeMsg, sessionId, depth, round, startTime,
                        userDecisionSource, llmDecisionSource, signal,
                        cleanedToolSchemas, model: options.model, thinkingLevel: options.thinkingLevel,
                        events, keepRecentUnits, compactRatio, modelWindow, toolsTokens,
                        onUIEvent: options.onUIEvent,
                        onAuxUsage: reportAuxUsage,
                        windowCheck: lastWindowCheck,
                        planModelOverride: options.planModelOverride,
                        sessionModel: options.sessionModel,
                        onPlanFallback: options.onPlanFallback ?? ((info) => { effectiveModel = info.sessionModel; ledger.setModel(info.sessionModel); }),
                    });
                }
            }
            if (infResult.kind === 'aborted') {
                // partialText 由 streamInference 在仅文本无半截 tool_call 时落盘后带回；异常路径中止则空，回落 lastContent
                yield { type: 'final', text: infResult.partialText || lastContent || agentT().abortedFinal };
                return;
            }
            if (infResult.kind === 'error') {
                stopReason = 'error';
                // ★ 连接级失败单独成 final（2026-12-09 代理关闭实证）：streamInference 已把 cause 根因拼进
                //   message，这里带出取代无信息的「发生错误」——用户当场可见 ECONNREFUSED 127.0.0.1:7897
                //   这类线索；其他错误维持原口径不变。
                const errMsg = infResult.error instanceof Error ? infResult.error.message : '';
                // ★ 流中断单独成档（2026-12-14 生产 eea88ee6 实证）：undici 在响应体传输中途被掐断时抛裸
                //   `terminated`，与「连接建立失败」的处置不同——重试预算已自动耗尽，需给用户可判断的提示，
                //   而不是无信息的「（发生错误）」。判定前缀与 provider.isTransientError 的 terminated 口径一致。
                // ★ 400 端点拒绝单独成档（2026-12-25）：恢复重试已自动尝试，失败仍要让用户看到根因而非
                //   无信息的「（发生错误）」——trace llm.error 的 msgShape 指纹同步落地供定位毒消息。
                yield { type: 'final', text: lastContent
                    || (/^(Connection error\.|Request timed out\.)/.test(errMsg) ? agentT().errorFinalConn(errMsg)
                        : /^terminated/i.test(errMsg) ? agentT().errorFinalStreamCut(errMsg)
                        : /\b400\b|参数非法/.test(errMsg) ? agentT().errorFinalBadRequest(errMsg.slice(0, 160))
                        : agentT().errorFinal) };
                return;
            }
            // ★ 用本轮真实 usage 校准估算系数 + 记录缓存数据（供下一轮 ensureFitsWindow 缓存感知判定）。
            //   message 此时正是推理时的上下文（push assistant 在下文），与真实 prompt_tokens 时序对齐；
            //   EMA（历史 0.6 / 新观测 0.4）平滑单轮抖动，estAtInfer>1000 过滤极小上下文的噪声。
            //   ★ P2 口径修正：分母加上工具 schema 常数项（toolsTokens）——真实 prompt_tokens 含这段而
            //   estimateTokens(message) 不含（实测 44 工具 ≈9-10K，首轮曾致观测比 3.9x）。常数显式计入后
            //   EMA 只修正角色折算误差（收敛 ≈1.0-1.5），不再把常数吸收成漂移乘数。
            //   过渡期：旧会话持久化的 calibRatio（旧口径含常数）会短暂双重计入 → 偏早压缩（安全侧），
            //   按 0.4/轮的观测权重数轮内收敛到新口径，随后 updateCalibration 持久化新口径值。
            if (infResult.usage?.prompt_tokens) {
                const estAtInfer = estimateTokens(message) + toolsTokens;
                if (estAtInfer > 1000) {
                    const observed = infResult.usage.prompt_tokens / estAtInfer;
                    calibRatio = calibRatio * CALIB_EMA_KEEP + observed * CALIB_EMA_NEW;
                }
                lastRealPromptTokens = infResult.usage.prompt_tokens;
                lastCachedTokens = infResult.usage.cached_tokens;
            }
            ledger.addUsage(infResult.usage); // completed 轮用量累计进 run.end（事件日志化）
            // assistantMessage 已由 streamInference 委托 provider.buildAssistantMessage 构造完成（含厂商扩展字段，
            //   如 DeepSeek 的 reasoning_content）。此处整体落盘 + ...spread 透传，杜绝手工列举字段名漏挂——
            //   落盘保留 reasoning_content（UI 思考展示 / recall 依赖）；API 回传侧由 provider 出口的
            //   stripHistoricalReasoning 统一剥离（2026-09-10 探针证实不强制回传，剥历史省 ~25%）；
            //   cleanMsg / appendMessage 均 ...rest 透传，保证会话恢复后 buildContextMessages 重建的上下文
            //   仍带该字段，UI 链路不中断。
            // as any：Msg(ChatCompletionMessageParam) 是联合类型，.content/.tool_calls 不在所有成员上，
            //   直接访问触发「不存在属性」；此处一律按 any 窄化访问（与原 .tool_calls as any 同惯法）。
            const assistantMessage = infResult.assistantMessage as any;
            // ★ 空响应防御（2026-11-03 生产 0d245bd0 实证，DS 服务故障期）：content 空(null)且无
            //   tool_calls 的 assistant 消息【不 push 不落盘】——DS API 校验 assistant 必须有 content
            //   或 tool_calls，带上即 400；且一旦落盘，本会话每个后续 run 重建上下文都带它，服务恢复
            //   也救不回（当轮 400 三连实锤）。跳过后走下方既有无工具分支 interceptFinal → PHANTOM
            //   nudge 重试，控制流不变；该轮 reasoning_content 一并丢弃（UI 已实时见过思考增量；
            //   落盘即毒化，两害取其轻）。出口侧另有 stripHistoricalReasoning 兜底清洗历史存量。
            const emptyAssistant = !(typeof assistantMessage.content === 'string' && assistantMessage.content.length > 0)
                && !(Array.isArray(assistantMessage.tool_calls) && assistantMessage.tool_calls.length > 0);
            if (emptyAssistant) {
                markDegraded('emptyAssistantSkip');   // D5 可观测：receipt 可见空响应曾发生且被跳过
            } else {
                message.push(assistantMessage);
                // ★ D5 三轮：消费内层返回值——assistant 落盘失败（每轮必经；丢的是对话本体而非边界标记，
                //   内存有/磁盘无，重启后历史缺行）可观测，GUI 宿主下内层 warn 用户不可见。
                try {
                    const ok = await appendMessage({ ...assistantMessage, sessionId } as any);
                    if (!ok) markDegraded('appendMessage(assistant)');
                } catch { markDegraded('appendMessage(assistant)'); /* 兜底：违反吞错契约的异常信号 */ }
                // 存储最后一条消息，以供后面返回使用
                // ★ 多模态防御：assistant content 按协议恒 string（数组会污染后续字符串拼接/回显），非 string 不入
                if (typeof assistantMessage.content === 'string' && assistantMessage.content) {
                    lastContent = assistantMessage.content;
                }
            }

            // 1、如果本次无调用工具或者工具调用完成后，则主动跳出循环
            if (!assistantMessage.tool_calls || assistantMessage.tool_calls.length === 0) {
                // ★ 事件日志化：本轮 assistant 已落盘、无工具调用（无待 flush 项）→ round 完整闭合。
                //   放 interceptFinal 之前：被拦截续跑的轮同样已完整落盘，事件不缺记。
                //   ★ D5 三轮：round.end 缺失即异常收尾取证信号 → 写失败同样可观测（消费内层返回值）。
                try {
                    const ok = await appendEvent(sessionId, { dscEvent: 'round.end', runId, round, usage: infResult.usage, agentId });
                    if (!ok) markDegraded('appendEvent(round.end)');
                } catch { markDegraded('appendEvent(round.end)'); /* 兜底：违反吞错契约的异常信号 */ }
                emitContextUsage();
                // ★ P1-5：本 run 若为子 run，逐轮把增量报给父累计器（基数=预算圈子树完整口径，论证统一见 runLedger.ts 文件头）。主 run 无 sink，flush 为 no-op。
                ledger.flushRelay();
                const finalText = (typeof assistantMessage.content === 'string' ? assistantMessage.content : "") || "";
                // ★ 收尾拦截（TOOL_DIGEST / PHANTOM / EARLY_FINAL / TODO_INCOMPLETE / VERIFY_UNPROVEN）：
                //   命中返回 {fence, injected, disposition}，判定/文案/预算/死循环保险全在 agentNudges.interceptFinal。
                //   ★ T1 发射规则（施工单 §2.2⑤，防双计数）：本出口只发「没真注入」的事件（dry-run/解除，
                //   injected:false）——injected:true 的 pending 交给下一轮 pickNudge 消费时记账；
                //   则 dry 档 VERIFY 事件只在此出现（1 条）、on 档只在 pickNudge 出现（1 条），每 nudge 恰好一条。
                const intercepted = nudges.interceptFinal(finalText, round);
                if (intercepted) {
                    if (!intercepted.injected) {
                        events({
                            sessionId,
                            eventType: 'nudge.injected',
                            metadata: { depth, round, fence: intercepted.fence, injected: false, disposition: intercepted.disposition, ...(intercepted.reason ? { reason: intercepted.reason } : {}) },
                        });
                    }
                    if (intercepted.injected) continue;
                }
                // 优先用当前轮 content，避免纯工具轮后 lastContent 陈旧导致终态回显旧文本
                yield { type: 'final', text: finalText || lastContent || "" };
                return;
            }
            // 有 tool_calls = 实质推进 → 通知 nudge 调度器重置空响应预算（只计连续空包）
            //   + 透传 tool_calls 供重复检索检测（read_file 路径 / search_grep·glob 检索词计数，命中阈值 → 下一轮 nudge）
            //   + 本轮用户输入（§12.6-1 点名豁免判定只取本轮：resolveFirstPrompt 即 firstPrompt/currentUserText 同源）
            //   + 本轮输出 token（卡 4 THINK_SPIN：infResult.usage 在此处可得；轮边界 thinkSpinDue 结算）
            nudges.noteToolCall(round, assistantMessage.tool_calls, resolveFirstPrompt(message, options));
            nudges.noteRoundOutput(round, infResult.usage?.completion_tokens);
            for (const tc of assistantMessage.tool_calls) {
                const name = tc?.function?.name || "unknown";
                toolCounts[name] = (toolCounts[name] ?? 0) + 1;
            }
            // 2、重复工具调用熔断（完整签名连续 3 次 / 后台忙轮询同任务连续 4 轮，等待查询豁免）：委托 repeatBreaker。
            //    breaker 内部发 tool.repeat_break / tool.resolve 埋点；tripped 则 yield final + return。
            const repeatVerdict = breaker.check(assistantMessage.tool_calls, round, lastContent);
            if (repeatVerdict.tripped) {
                stopReason = 'repeat';
                // ★ 熔断硬化（事件日志化配套）：assistant 已于上方落盘，若直接 return 会留下孤儿 tool_calls，
                //   续接时只能靠孤儿修复启发式兜底。镜像 toolScheduling 中止占位写法逐条补齐（push + 落盘），
                //   使「闭合 run 无孤儿」成为不变式。本路径不写 round.end——缺失即「异常收尾」取证信号。
                //   P2-2：占位落盘合批一次写（顺序 = tool_calls 序，与逐条一致）。
                for (const tc of assistantMessage.tool_calls) {
                    const ph = agentT().repeatFusePlaceholder;
                    message.push({ role: 'tool', tool_call_id: tc.id, content: ph });
                }
                // ★ D5 四轮：占位落盘失败可观测（与下方 round.end 同理）——占位行缺失会使恢复侧
                //   repairOrphanToolCalls 下次启动补写，但会丢失“熔断而非真实结果”的语义。
                try {
                    const phWrite = await appendMessages(sessionId, assistantMessage.tool_calls.map((tc: any) =>
                        ({ sessionId, role: 'tool', tool_call_id: tc.id, content: agentT().repeatFusePlaceholder })));
                    if (phWrite.failed > 0) markDegraded('appendMessages(repeat-placeholder)');
                } catch { markDegraded('appendMessages(repeat-placeholder)'); /* 兜底：违反吞错契约的异常信号 */ }
                yield { type: 'final', text: repeatVerdict.text };
                return;
            }
            // ★ 工具执行上下文：每轮推理后构造一次，透传给 scheduleToolCalls→processToolCall。
            //   round 取当前轮值（每轮递增）；逐字段比对 ToolCallContext，避免漏传 onUIEvent/requestApproval/
            //   requestQuestion/permissionMode（subagent 透传给子 agent toolCtx，漏传则审批死锁）。
            const toolCallCtx: ToolCallContext = {
                sessionId, cwd, depth, round, startTime, llmDecisionSource,
                signal, rawTools, events,
                permissionMode: options.permissionMode,
                planMode: !!options.planMode, // ★ P0-A runtime 档：计划期写工具在 processToolCall 执行层拒绝（工具表恒定不裁剪；★ 卡 4 例外：前台命令工具放行进安全链按只读免审/人工审批裁决）
                onUIEvent: options.onUIEvent,
                requestApproval: options.requestApproval,
                requestQuestion: options.requestQuestion,
                ideAction: options.ideAction,
                keepRecentUnits, compactRatio, modelWindow, parentSystemPrompt,
                // ★ P2-1：本时刻上下文用量估算（此时已含本轮 assistant，常数近似足够，不逐工具更新）——
                //   processToolCall 据此收缩截断预算：最坏组合「上下文已 75% 满时跑大输出命令 → 16K 字符
                //   进上下文 → 下一轮立刻压缩」被釜底抽薪；口径与 ensureFitsWindow/nudge 闭包同公式。
                contextTokensEst: Math.round(estimateTokens(message) * calibRatio + toolsTokens),
                readTracker, // ★ P3-8：run 级读取追踪（同一引用透传，跨轮累计）
                // ★ 子 run 成本回灌（成本信任链第二环 E1）：runSubagent 经 toolCtx.reportCost 把子 run 花费
                //   记进账本预算圈 + 展示账——父预算自动继承约束（守卫与分账语义在 runLedger.reportSubCost）。
                reportCost: ledger.reportSubCost,
                // ★ 按次计费工具成本上报（DeepSeek Search/Fetch）：web 工具经 toolCtx.toolCostSink 拿到闭包，
                //   成功调用后按次上报进本 run 累计器。
                toolCostSink,
                // ★ P0-2：auto 档风险分类器（classifyToolRisk）的 aux usage 回传计价（见 reportAuxUsage 声明处）
                onAuxUsage: reportAuxUsage,
                // ★ P1-7 计划拒绝熔断：计划期非 SAFE 工具被拒增量回传（计数 + 通知 nudge 调度器发转向文案）
                planWriteRejections: (delta: number) => { planWriteRej += delta; nudges.notePlanWriteRejected(planWriteRej); },
                // ★ 卡 3（2026-12-30）：调研停滞暂停读取——门禁据此拒读取/搜索/命令类工具；独立计数
                //   （刻意不碰 PLAN_REJECT），达 PLAN_RESEARCH_FORCE_AT 轮边界强制收尾（下方轮边界检查）。
                planResearchPaused: nudges.planResearchPaused(),
                planResearchPausedRounds: nudges.planResearchPausedAtRounds(),
                planResearchRejections: (delta: number) => { planResearchRej += delta; },
                // ★ P1-5 子任务预算熔断：runSubagent 经 toolCtx.budgetCheck 拿到探测闭包，子 runAgent 每轮边界自检
                budgetCheck: inheritedBudgetCheck,
                // ★ 父 run 实际生效模型（方案 B 继承修正，2026-12-18）：spawn_agent/run_workflow 未声明模型时
                //   子代理缺省继承本值（resolveSubagentModel 优先级末层），不再悄悄回退 env 常量。
                model: effectiveModel,
                // ★ A 批批级预算：主循环不设（undefined）；仅并行批 ≥2 时由调度层浅拷贝下发（R4/R5：
                //   required 字段，构造处显式对齐，漏写即 tsc 打红）
                batchBudgetChars: undefined,
                // ★ T1 VERIFY_UNPROVEN 武装/解除信号（required 字段结构）：工具执行后结局回传 nudge 调度器
                //   ★ 卡 2（2026-12-29）：写工具成功回执同步记入写入账本 sidecar（代码侧事实源——压缩时
                //   ⟦DSC:LEDGER⟧ 段的原料，检查点「已完成」的建/改文件项以此为准）。子 run 写自己 sub sid
                //   的 sidecar，主循环压缩渲染时自动收编并标「（子代理）」。fire-and-forget：账本失败不阻断工具链。
                onToolOutcome: (name: string, args: any, ok: boolean, meta?: { denied?: boolean; readOnly?: boolean; awaitingUser?: boolean; autoBg?: boolean }) => {
                    nudges.noteToolOutcome(name, args, ok, meta);
                    if (ok && WRITE_LEDGER_TOOLS.has(name)) appendWriteLedger(sessionId, String(args?.path ?? ''), depth);
                },
            };
            // ★ 分波调度抽出到 toolScheduling.ts：yield tool.start/tool.end/plan.*，return ScheduleResult。
            //   yield* 委托透传工具事件并取 return value；aborted/terminal yield final + return，completed 继续下一轮。
            //   调度内部异常不自理，上抛至此处外层 catch(toolErr) 兜底 yield final（与原内联实现一致）。
            const scheduleResult: ScheduleResult = yield* scheduleToolCalls(assistantMessage, message, toolCallCtx);
            // ★ D5 四轮：调度层落盘降级并入 run 级 degraded。工具结果丢失 = 上下文永久残缺（恢复时补
            //   占位，原始结果不可逆），是比边界事件更重的信号；aborted/terminal 提前 return 也要带上。
            if (scheduleResult.degraded) for (const name of scheduleResult.degraded) markDegraded(name);
            if (scheduleResult.kind === 'aborted') {
                yield { type: 'final', text: lastContent || agentT().abortedFinal };
                return;
            }
            if (scheduleResult.kind === 'terminal') {
                yield { type: 'final', text: scheduleResult.terminalText };
                return;
            }
            // completed：继续下一轮推理
            // ★ 事件日志化：本轮 assistant + 全部 tool 结果已完整 flush → round 闭合（两条正常路径都写：
            //   此处与无工具收尾处；abort/error/repeat/terminal 不写，缺失即取证信号）。
            //   ★ D5 三轮：写失败可观测（消费内层返回值，理由同无工具收尾处）。
            try {
                const ok = await appendEvent(sessionId, { dscEvent: 'round.end', runId, round, usage: infResult.usage, agentId });
                if (!ok) markDegraded('appendEvent(round.end)');
            } catch { markDegraded('appendEvent(round.end)'); /* 兜底：违反吞错契约的异常信号 */ }
            emitContextUsage();
            // ★ P1-5：本 run 若为子 run，逐轮把增量报给父累计器（父轮边界预算检查即时生效；基数口径见 runLedger.ts 文件头）。
            ledger.flushRelay();
            // ★ P1-7 计划拒绝熔断：连续 FORCE_AT（4）次计划期写工具被拒 → 强制收尾（模型未能产出方案，
            //   不陪空转烧轮数）。round.end 已写（本轮完整闭合），stopReason='limit' 与预算截断同枚举。
            //   转向 nudge 在 NUDGE_AT（2）次时已注入过一次（pickNudge 消费），给过机会仍不转向才熔断。
            if (options.planMode && planWriteRej >= PLAN_REJECT_FORCE_AT) {
                stopReason = 'limit';
                yield { type: 'final', text: PLAN_REJECT_FORCE_FINAL_TEXT(planWriteRej) };
                return;
            }
            // ★ 卡 3（2026-12-30 计划模式对齐 Claude Code）：调研停滞暂停期被拒满 PLAN_RESEARCH_FORCE_AT(4)
            //   次仍没交方案也没问 → 轮边界强制收尾（stopReason='limit'，与 PLAN_REJECT 同形态）。ask_question
            //   成功回执会解除暂停（调度器内）——解除时清零重计；无人应答（挂机、无提问通道）自然走到这里。
            {
                const pausedNow = nudges.planResearchPaused();
                if (!pausedNow && planResearchPausedPrev) planResearchRej = 0;   // 解除（问过用户）→ 本暂停期计数清零
                planResearchPausedPrev = pausedNow;
                if (options.planMode && pausedNow && planResearchRej >= PLAN_RESEARCH_FORCE_AT) {
                    stopReason = 'limit';
                    yield { type: 'final', text: agentT().planResearchForceFinal(Math.max(nudges.planResearchPausedAtRounds(), round - 1)) };
                    return;
                }
            }
            // ★ 卡 C 只读空转熔断：强提醒（⟦DSC:BARREN⟧）发出后 BARREN_FORCE_AFTER 轮仍零写入 →
            //   轮边界强制交还（stopReason='limit'，与计划拒绝熔断同形态）。final 文案带出摘要槽
            //   最近一条任务锚原文（latestTaskAnchor）——用户一眼看到「它以为在干什么」，
            //   判断该纠正范围还是直接给结论，不再陪只读空转烧窗口。
            if (nudges.barrenForceDue(round)) {
                stopReason = 'limit';
                yield { type: 'final', text: agentT().barrenForceFinal(latestTaskAnchor(message[1]?.content)) };
                return;
            }
            // ★ #29 追加卡（2026-12-31）：普通模式只读长跑熔断——READ_ONLY_CAP 强提醒发出后观察窗内仍零写入
            //   → 轮边界强制交还（stopReason='limit'，与 barrenForceDue 同形态，final 带任务锚）。
            //   BARREN 按「成功压缩次数」武装，压缩失败/衰减锯齿下永不触发（4926c804：185 轮全只读烧 ¥53）；
            //   本闸按轮数兜底，计划模式/子代理不武装（前者有卡 3 停滞闸，后者由父治理）。
            if (nudges.readOnlyForceDue(round)) {
                stopReason = 'limit';
                yield { type: 'final', text: agentT().readOnlyCapFinal(round, latestTaskAnchor(message[1]?.content)) };
                return;
            }
            // ★ 卡 A v2 REPEAT 升级梯（复核空转治理 §二，2026-12-22）：dry 档只记 would_fire 事件不动作
            //   （影子期数据，§11.3-3）；strong 档 STRONG 已设 pending（经 pickNudge 消费口记账 injected:true，
            //   此处不发事件防双计数）、FORCE 仍只记；on 档 FORCE 轮边界强制交还（stopReason='limit'，
            //   与 barrenForceDue 同形态，final 文案带任务锚 + 连续零新信息轮数，走 agentT() 双语）。
            if (nudges.repeatStrongDue(round) && nudges.repeatBreakerMode() === 'dry') {
                events({
                    sessionId,
                    eventType: 'nudge.injected',
                    metadata: {
                        depth, round, fence: 'REPEAT_STRONG', injected: false, disposition: 'would_fire',
                        zeroInfoStreakAtFire: nudges.repeatZeroInfoStreak(), v1CollisionsAtFire: nudges.repeatV1Collisions(),
                    },
                });
            }
            if (nudges.repeatForceDue(round)) {
                if (nudges.repeatBreakerMode() === 'on') {
                    stopReason = 'limit';
                    yield { type: 'final', text: agentT().repeatForceFinal(nudges.repeatZeroInfoStreak(), latestTaskAnchor(message[1]?.content)) };
                    return;
                }
                events({
                    sessionId,
                    eventType: 'nudge.injected',
                    metadata: {
                        depth, round, fence: 'REPEAT_FORCE', injected: false, disposition: 'would_fire',
                        zeroInfoStreakAtFire: nudges.repeatZeroInfoStreak(), v1CollisionsAtFire: nudges.repeatV1Collisions(),
                    },
                });
            }
            // ★ 卡 4 THINK_SPIN dry 记录器（2026-12-29 蚂蚁 DS 漂移治理，后续路线 #23）：长思考×只读轮
            //   结算（本函数内含）+ 阈值 would_fire（每 run 一次）。只记账不动作——不实现 strong/on、
            //   不注入任何提示；planMode / depth>0 调度器内部不武装（照 EVIDENCE_SCOPE 口径）。
            if (nudges.thinkSpinDue(round)) {
                events({
                    sessionId,
                    eventType: 'nudge.injected',
                    metadata: {
                        depth, round, fence: 'THINK_SPIN', injected: false, disposition: 'would_fire',
                        ...nudges.thinkSpinMeta(),
                    },
                });
            }
        }
    } catch (toolErr) {
        // ★ 兜底收尾（P0 + P1-D）：工具执行段（assistantMessage 落盘 / processToolCall / appendMessage /
        //   Promise.all）与初始化段（setup 两 await 移入主 try）任一抛出未守护异常——原先会逃出 generator
        //   → 消费层 for-await 无 catch → final 永不发 → 前端 busy 永不清（永久卡死）。此处兜住，必定
        //   yield final 收尾；finally 全套收尾照常执行（run.end/结算单/Stop hook/usageLog/校准回写）。
        //   流式推理段的异常已被上方内层 catch 处理（yield final + return），不会到达此处。
        if (signal?.aborted) {
            yield { type: 'final', text: lastContent || "（已中止）" };
            return;
        }
        const errMsg = toolErr instanceof Error ? toolErr.message : String(toolErr);
        // round===0 = 尚未进入推理循环 → 初始化段（setup）异常，文案如实区分（排障一眼定位段位）
        const isSetupErr = round === 0;
        console.error(agentT().agentCrashConsole(isSetupErr), errMsg);
        stopReason = 'error';
        yield { type: 'final', text: (lastContent || "") + agentT().agentCrashFinal(isSetupErr, errMsg) };
        return;
    } finally {
        // ★ D5 聚合健康信号（审查报告 2026-11-03）：收尾段 8 个旁路逐个容错（单点判断正确、任何依赖
        //   都不该击垮收尾），但组合效应是异常环境下（如磁盘满）trace/用量/结算单/校准可能集体静默
        //   失效且无任何汇总线索。degraded[] 收集本 run 全程失败的组件名，末尾一句聚合 warn（开发者
        //   可见兜底通道）+ run.receipt 可选字段（用户可见通道）——旁路降级从「无声」变「可观测」。
        // ★ D5 二轮（4f15287 复核）：首轮把 push 接在外层 catch 上，但 D5 立案点名的组件（事件行/trace/
        //   用量/inbox）全部在函数内层就吞了错误只 warn——外层 catch 永不触发（死信号，与 D1 病根同源；
        //   recordUsageRun 还叠加 void fire-and-forget，异步拒绝连同步 catch 都进不了，双重死）。
        //   二轮改为：内层如实回报成败（返回值/失败计数），按返回值 push；外层 catch 保留作兜底
        //   （防内层容错被未来改动破坏），markDegraded 去重使两路不重复报。禁用开关（transcriptEvents
        //   关 / USAGE_LOG=0）内层返回成功——有意 no-op ≠ 降级，误报即狼来了。
        // ★ D5 三轮（8bdb712 遗留项工单 2026-11-03）：信号采集范围扩到主循环——round.end 事件行与
        //   assistant/user 消息落盘同样消费内层返回值（degraded/markDegraded 已上提至函数体顶部，
        //   run.start 一并消费并包 try 兜底）。
        // ★ receipt 快照边界（工单 P2-1，方案 A 已执行）：updateCalibration 前移至结算单之前（纯本地
        //   文件写，前置零风险），Stop hook 保持在后（dispatch 会跑用户配置的 shell 命令，可能数秒，
        //   不能拖结算单 UI）——故快照含 8 项旁路中的 6 项；进不去的两项：Stop-hook（在结算单之后）、
        //   run.receipt（无法报自身）。主循环段（round.end / 消息落盘）降级发生在 receipt 前，天然入快照。
        // ★ inbox 收尾：未认领的补充输入落盘成 user 消息。置于 run.end 事件行之前——
        //   fork 缺省锚点（最后一个 run.end）的前缀包含它们，分叉语义完整。
        try {
            const flushResult = await flushLeftoverToTranscript(sessionId);
            if (flushResult.failed > 0) markDegraded('flushLeftoverToTranscript'); // 内层按条聚合失败数（D5 二轮）
        } catch { markDegraded('flushLeftoverToTranscript'); /* 兜底：内层容错失效属异常信号 */ }
        // ★ 事件日志化：run 闭合事件行——必须在 finally 直接落盘（generator return 路径不能 yield，
        //   AgentEvent 通道送不出去）；stopReason 与 Stop hook 同口径（signal.aborted 覆盖推断）。
        //   放 Stop hook / updateCalibration 之前：run 边界元数据先于旁路持久化。
        try {
            const ok = await appendEvent(sessionId, { dscEvent: 'run.end', runId, stopReason: signal?.aborted ? 'aborted' : stopReason, rounds: round, usage: ledger.usageSummary(), agentId });
            if (!ok) markDegraded('appendEvent(run.end)'); // 内层吞错只回 false（D5 二轮）
        } catch { markDegraded('appendEvent(run.end)'); /* 兜底：appendEvent 契约是吞错回 false，抛错即异常信号 */ }
        // ★ D 批（§4.2-3）显式 drain：trace 批量缓冲收尾不丢尾——200ms 窗口内的普通事件尾巴在此落盘
        //   （错误类事件已即时落盘，§4.2-5；无参 flush 全部会话，子 run 共文件一并收尾）。与 appendEvent 同级容错。
        try {
            const failedSessions = await flushTraceBuffer();
            if (failedSessions > 0) markDegraded('flushTraceBuffer'); // 内层逐会话吞错只回失败计数（D5 二轮）
        } catch { markDegraded('flushTraceBuffer'); /* 兜底：flushTraceBuffer 契约是吞错回计数，抛错即异常信号 */ }
        // ★ 使用日志落盘（路线 #6 真实使用数据回路）：每 run 一行（轮数/token/工具分布/停止原因），
        //   按月分片纯本地留存、绝不上报。★ D5 二轮：void 改 await——原 void fire-and-forget 连同
        //   内层吞错构成双重死（异步拒绝进不了同步 catch、内层吞错进不了外 catch），await 拿返回值
        //   是观测闭环的必要条件；旁路计量仍不击垮收尾链路（本段自有 try/catch）。
        try {
            const us = ledger.usageSummary();
            const ok = await recordUsageRun({
                v: 1,
                ts: new Date().toISOString(),
                sessionId, runId, depth, agentId, // ★ agentId（评审 #9）：usageLog 行级并行链标识——分账读侧按 agentId 拆并行子 run

                model: effectiveModel,   // ★ 复用已算好的 effectiveModel（智谱接入方案 §1 收口 2：去掉与 :137 的重复兜底——旧式重算在 zhipu 下落盘 deepseek id）
                // ★ #17 跨厂路由（方案 §3，2026-12-23）：实际路由厂按 run 的 effectiveModel 跑同一 resolver
                //   得出（run 内模型同质，勿在 streamChat 处另做跟踪）——蚂蚁网关对账不再靠模型 id 反推
                provider: resolveProviderForModel(effectiveModel).id,
                stopReason: signal?.aborted ? 'aborted' : stopReason,
                rounds: round,
                durationMs: Math.round(performance.now() - startTime),
                promptTokens: us?.prompt_tokens,
                completionTokens: us?.completion_tokens,
                totalTokens: us?.total_tokens,
                cachedTokens: us?.cached_tokens,
                ...ledger.usageLogFields(), // costYuan/toolCostYuan/auxCostYuan（口径与舍入在 runLedger）
                // ★ 卡 4（2026-12-29）：本 run 长思考只读轮累计（0 省略——usageLog 惯例，无信号不占字段）
                ...(nudges.thinkSpinRounds() > 0 ? { longReadOnlyRounds: nudges.thinkSpinRounds() } : {}),
                tools: toolCounts,
            });
            if (!ok) markDegraded('recordUsageRun'); // 内层吞错只回 false（D5 二轮）
        } catch { markDegraded('recordUsageRun'); /* 兜底：recordUsageRun 契约是吞错回 false，抛错即异常信号 */ }
        // ★ 子 run 成本回灌（E1 + P1-5）：本 runAgent 为子 run 时（options.costSink 已注入），收尾补报余量
        //   给父累计器——各 round.end 已增量上报过，此处 flush 只补差额（中继幂等）。基数=预算圈子树完整
        //   口径（含下级 relay 回灌），论证统一见 runLedger.ts 文件头。旁路，绝不击垮收尾。
        try {
            ledger.flushRelay();
        } catch { markDegraded('ledger.flushRelay'); /* 成本回灌失败不影响收尾（父预算检查按已有读数执行） */ }
        // ★ 持久化压缩校准状态：让下一 run（同会话续接/实现阶段）复用本 run 攒的真实校准与缓存命中率。
        //   ★ P1-4 按 effectiveModel 分键写回（旧扁平字段镜像同步），切模型后各模型校准互不污染。
        //   旁路操作，失败绝不阻塞主流程（与 Stop hook 同级容错）。
        //   ★ D5 三轮（工单 P2-1 方案 A）：自 Stop hook 之后前移到结算单之前——纯本地文件写，前置零风险，
        //   使其降级能进 receipt 快照（8 项旁路中 6 项可进用户可见通道）。
        try {
            await updateCalibration(sessionId, effectiveModel, { calibRatio, lastRealPromptTokens, lastCachedTokens });
        } catch (e) { markDegraded('updateCalibration'); console.warn(agentT().calibPersistWarn, e instanceof Error ? e.message : e); }
        // ★ 任务结算单（成本信任链第一环 D2）：run 收尾向用户展示本次花费。门禁照 compact.done——仅主 agent
        //   且 onUIEvent 出口存在；ledger.usageSummary() 缺失（未产生推理的空 run）不发零单。finally 内不能 yield（同 run.end
        //   事件行先例），经 onUIEvent 直发；旁路 UI 绝不击垮收尾链路。
        try {
            const us = ledger.usageSummary();
            if (depth === 0 && options.onUIEvent && us) {
                const prompt = us.prompt_tokens ?? 0;
                options.onUIEvent({
                    type: 'run.receipt',
                    rounds: round,
                    promptTokens: prompt,
                    completionTokens: us.completion_tokens ?? 0,
                    cachedTokens: us.cached_tokens ?? 0,
                    cacheHitRate: prompt > 0 ? (us.cached_tokens ?? 0) / prompt : 0,
                    ...ledger.receiptFields(), // costYuan(null=无价)/toolCostYuan/auxCostYuan/subCostYuan（口径与舍入在 runLedger）
                    durationMs: Math.round(performance.now() - startTime),
                    budgetTruncated: budgetTruncated || undefined, // 预算截断标注（E2；undefined 自动省略）
                    degraded: degraded.length > 0 ? [...degraded] : undefined, // D5：结算单发出前已降级的旁路快照（边界=updateCalibration 之后、Stop hook 之前；undefined 自动省略）
                });
            }
        } catch { markDegraded('run.receipt'); /* 结算单是旁路 UI，失败不影响收尾 */ }
        // ★ Stop hook（观察）：agent 主循环退出时触发；reason 由各出口标记 + signal.aborted 推断。
        //   dispatch 内部已容错，外层再包 try/catch，绝不击垮主流程。
        try {
            const reason = signal?.aborted ? 'aborted' : stopReason;
            // 与 SessionStart/SessionEnd 对齐：补 cwd，使声明式 Stop hook 的 shell 命令落在项目目录而非 process.cwd() 默认值
            await dispatch('Stop', { sessionId, cwd, lastText: lastContent || '', reason });
        } catch (e) { markDegraded('Stop-hook'); console.warn(agentT().stopHookOuterWarn, e instanceof Error ? e.message : e); }
        // ★ D5 聚合兜底（末尾一句，不依赖 receipt 通道存在）：本 run 有旁路降级时聚合告警一次。
        //   限制：VSCode 宿主 console.warn 未必进用户面板（全库既有现状），此通道是开发者可见；
        //   用户可见通道 = run.receipt 的 degraded 字段。组件名可 grep 定位实现。
        //   ★ 措辞限定为「降级组件」而不具体枚举后果：degraded 现已包含三类不同性质的信号——
        //   收尾旁路（计量/校准/结算）、消息落盘（对话本体）、emptyAssistantSkip（模型空响应，
        //   不是故障而是被跳过的异常输入）。旧措辞「计量/校准/结算可能不完整」只描述第一类，
        //   拿它统摄后两类会误导读数（D5 四轮修正）。
        if (degraded.length > 0) {
            console.warn(`⚠️ [run 降级] ${degraded.length} 项（不影响主流程；具体后果见组件名）: ${degraded.join(', ')}`);
        }
    }
}
