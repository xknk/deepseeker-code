/**
 * @file agent/type.ts
 * @description Agent 运行模块的类型定义集合。
 *  包含三部分核心类型：
 *  1) RunAgentEvents —— 可观测性埋点回调（推理/工具/压缩各阶段回传数据，用于落盘）；
 *  2) RunAgentOptions / ensureOptions —— runAgent 主循环与上下文压缩的入参；
 *  3) AgentEvent —— runAgent 通过 AsyncGenerator 向外 yield 的结构化流程事件，供前端驱动 UI。
 *  注意：events(埋点) 与 AgentEvent(流程事件) 职责不同，前者给观测层，后者给 UI/上层。
 */
import { TraceBase, UIEvent } from "@/observability/type.ts";
import { Msg } from "@/session/contextCore.ts";
import { RequestApprovalFn, RequestQuestionFn, RequestIdeActionFn } from "@/host/type.ts";
import type { Locale } from "@/common/index.ts";

/**
 * 可观测性事件回调：runAgent 在推理、工具、压缩等各阶段，
 * 把埋点数据（token 用量、耗时、成败等）回传给调用方。调用方通常转发给
 * trace/observability 模块落盘，与面向用户的 AgentEvent 解耦。
 */
export type RunAgentEvents = (base: TraceBase) => Promise<void>

/**
 * runAgent 主循环的运行配置。
 *
 * 设计要点：
 * - toolSchemas 必传，runAgent 不再内置默认工具列表，避免与 tool/index.ts 产生循环依赖；
 * - events(埋点) 与 onUIEvent(面向前端 UI，如审批请求) 分离，职责不同；
 * - depth 表示 agent 嵌套深度，主 agent 为 0，spawn_agent 创建的子 agent 递增。
 */
/** 思考等级（运行时可切换，缺省回退全局 env 配置）：off=关闭思考 / high=常规 / max=深度。映射见 llm/model.ts。 */
export type ThinkingLevel = "off" | "high" | "max";
/**
 * 权限模式（运行时可切换）。两档共用同一套自动判定（审查报告 P0-3 裁定 B 方案，2026-10-20）：
 * 工作区内文件编辑走**确定性三条件快路径**放行——`autoApproval==='file' && safetyLevel!==DANGER
 * && triggersUndo 为 overwrite/create`（缺一不可）；其余文件类调用一律转人工（二元分类，
 * LLM 分类器对文件类**整体退出**）。分类器只保留给 command/aggressive 类。
 * delete_path（DANGER）与 move_file（无 undo）因此**必须**仍走人工审批，不得回落分类器。
 * ★ 快路径与文件/命令判定**不分档**（default 亦生效，安全定位见 tool/autoPermission.ts）：
 *   两档差异仅在作用域——auto 额外纳入 'aggressive' 类（web_fetch/web_search、git_commit）与 MCP（mcp__*）。
 */
export type PermissionMode = "default" | "auto";

/**
 * 辅助模型（AUX_MODEL_NAME）用量上报回调（成本信任链 P0-2）：压缩摘要（kind='compact'）、
 * 风险分类器（kind='classify'）与借眼睛转述（kind='vision'，#27）的 aux 调用经此回传 runAgent，
 * 按【第三参 model ?? AUX_MODEL_NAME】单价折算汇入账本辅助账（runLedger）→ receipt/usageLog 落盘
 * + 预算圈。usage 缺省时回调仍触发，计价侧容错跳过（缺失不计、不阻断）。无价（calcCostYuan=null）同样跳过。
 * ★ 第三参 model（#27 可选，现有调用点零改动）：vision 转述走眼睛模型——可能与 AUX 不同厂，
 *   计价键必须带实际模型（跨厂路由）；compact/classify 不传回退 activeProvider.auxModel（原语义）。
 */
export type AuxUsageReporter = (
    usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; cached_tokens?: number } | undefined | null,
    kind: "compact" | "classify" | "vision",
    model?: string,
) => void;

export interface RunAgentOptions {
    /** 工具 schema 列表（必传）。不在 runAgent 内置默认，避免与 tool/index.ts 循环依赖。 */
    toolSchemas?: any[];
    /** 主动中止信号，前端可触发以停止当前推理 / 工具执行。 */
    abortSignal?: AbortSignal;
    /** 本次会话唯一 ID，用于持久化、埋点与会话隔离。 */
    sessionId: string;
    /** 本次会话的工作目录（hook 子进程 cwd / 工具相对路径基准）；缺省取 process.cwd()。spawn_agent 透传以保持父子一致。 */
    cwd?: string;
    /** 当前 agent 实例 ID。 */
    agentId?: string;
    /** 可观测性事件回调，见 {@link RunAgentEvents}。 */
    events: RunAgentEvents;
    /** 面向前端的 UI 交互事件通道（审批请求等），与 events(trace) 解耦。 */
    onUIEvent?: (evt: UIEvent) => void;
    /** 宿主审批钩子（前端无关，见 host/type.ts）：决定 MUTATION/DANGER 工具是否放行。未注入时默认拒绝。
     *  Web 注入 HTTP/SSE 审批；CLI/VSCode（预留）注入终端/IDE 交互。 */
    requestApproval?: RequestApprovalFn;
    /** P2-12 宿主提问钩子：ask_question 工具经此向用户结构化提问。未注入时工具优雅降级（仅交互式 CLI 注入）。 */
    requestQuestion?: RequestQuestionFn;
    /** IDE 桥钩子：ide_* 三工具经此请求宿主执行 IDE 动作。未注入（CLI/HTTP 宿主）时工具自隐藏。 */
    ideAction?: RequestIdeActionFn;
    /** 模型上下文窗口大小（token），超出 modelWindow * compactRatio 时触发压缩。 */
    modelWindow: number;
    /** agent 嵌套深度，主 agent 为 0，spawn_agent 子 agent 递增。 */
    depth?: number;
    /** 压缩时保留的最近消息条数（按“对话单元”计，见 splitUntils）。 */
    keepRecentUnits: number,
    /** 触发压缩的阈值比例：上下文 token 超过 modelWindow * compactRatio 时开始压缩。 */
    compactRatio: number,
    /** 父级系统提示词，spawn_agent 时透传给子 agent，保持一致的人设 / 约束。 */
    parentSystemPrompt: string,
    /** per-agent 模型覆盖（声明式子 Agent 的 frontmatter.model）。缺省回退全局 MODEL_NAME。 */
    model?: string,
    /** 已归档（被压缩）的消息条数，用于统计与展示。 */
    archivedMessageCount?: number,
    /** 计划模式：仅允许只读/研究类工具 + exit_plan_mode，先调研产出方案、经用户审批后再实现（见 agent/planMode.ts）。 */
    planMode?: boolean,
    /** 关闭 EARLY_FINAL 早收尾守护（子 agent 用）：final 是交付父级的汇报，「轮次少且无完成声明」是常态而非病理，
     *  误推一轮 = 白烧一次全上下文调用；父级可经 spawn_agent 续跑纠错。TOOL_DIGEST/PHANTOM 不受影响仍拦。 */
    noEarlyFinal?: boolean,
    /** 权限模式（CLI `/auto` 或 `--auto`）：两档共用文件类三条件快路径与命令类分类器判定（default 亦自动放行，
     *  见 PermissionMode 注与 tool/autoPermission.ts——勿再写「default=纯人工审批」）；auto 仅额外纳入
     *  'aggressive' 类（web_fetch/web_search、git_commit）与 MCP。 */
    permissionMode?: PermissionMode,
    /** 思考等级（运行时覆盖，缺省回退全局 env）：off=关闭 / high=常规 / max=深度（映射见 llm/model.ts）。 */
    thinkingLevel?: ThinkingLevel,
    /** 回复语言兜底（运行时覆盖）：优先按本轮 user 消息语言自动推断（common/detectTextLocale），无信号（纯代码/符号）时回退本值；据此注入回复语言引导。 */
    locale?: Locale,
    /** 输出风格名（运行时覆盖，P2-16）：runAgent 据此向 system prompt 注入对应风格的 persona 文本。未设/未命中=不注入。 */
    outputStyle?: string,
    /** 本主 run 花费预算上限（元，成本信任链第二环 E1）：超限先经 nudge 管线发 soft 提醒（一次），
     *  soft 后仍超 120% → 轮边界硬截断（stopReason='limit'，final 提示 /budget 可调）。undefined=未设预算，行为零变化。
     *  仅主 run 生效（depth=0）；子 run 花费经 costSink 计入父累计器，由父统一执行熔断。 */
    budgetYuan?: number,
    /** 子 run 成本回灌父级（成本信任链第二环 E1）：本 runAgent 结束时把自身总花费（元）报给父累计器。
     *  仅 runSubagent 经 ToolContext.reportCost 注入；主 run 不设。注意：只进父的预算累计器，
     *  不进父的 receipt/usageLog costYuan（后者按 run 自身 usage 落盘、读侧按 depth 拆分，避免双重计量）。 */
    costSink?: (yuan: number) => void,
    /** ★ 子任务预算熔断探测（内核审查报告 P1-5）：父级注入的闭包，返回 true=父预算已耗尽。子 runAgent
     *  在每轮边界探测，命中即 stopReason='limit' 收尾——不再等子任务全额烧完才由父级发现超支。
     *  主 run 不设（自身熔断在轮边界自管）；runSubagent 经 ToolContext.budgetCheck 链式透传。 */
    budgetCheck?: () => boolean,
    /** ★ 本轮用户输入原文（成本信任链 P0-1）：供 agentNudges 的 firstPrompt 判定用「当前轮」输入。
     *  由 serve/cli 宿主定型传入（serve 侧取 slash 展开且 hook 注入**之后**的 inbound.content，值可能含
     *  hook 注入文本——仅作 nudge 判定用，行为无害）；缺省回退「消息数组末尾最近一条
     *  非空 user 文本」（多轮对话下等价于本轮输入，修复旧实现 find 从头取首条导致的 PLAN_FIRST 误触发）。 */
    currentUserText?: string,
    /** 辅助模型用量上报（成本信任链 P0-2）：runAgent 注入给压缩摘要与工具分类器的回调，
     *  按 AUX_MODEL_NAME 计价汇入账本辅助账（runLedger：receipt.auxCostYuan / usageLog / 预算圈）。 */
    onAuxUsage?: AuxUsageReporter,
    /** ★ #28 卡 7（2026-12-31）计划期模型退化三件套（serve 层 planMode 命中才传，缺省全关零变化）：
     *  planModelOverride=本轮跑计划期模型；sessionModel=退化目标（会话模型口径）；
     *  onPlanFallback=退化发生时同步本 run 的 effectiveModel / ledger 计价键。 */
    planModelOverride?: boolean,
    sessionModel?: string,
    onPlanFallback?: (info: { planModel: string; sessionModel: string; reasonCode: string }) => void,
}

/**
 * 单轮窗口治理判定快照（缓存塌方治理 M1，2026-11-04）：
 * ensureFitsWindow 每轮判定产出（含 noop），经 onWindowCheck 回调交 runAgent 存为 lastWindowCheck，
 * 随本轮 llm.request 落 trace（estReal / thresholdAtSend / correctionRatioUsed 三值）——
 * 「回算不触发却触发了」类口径出入（2026-11-04 r53 实例）靠这三值当场可判。
 * decision≠noop 时 ensureFitsWindow 另发 context.check / context.decay trace 事件（字段同源）。
 */
export interface WindowCheckInfo {
    /** 校准后真实口径估算（estimateTokens × correctionRatio + toolsTokens）。 */
    estReal: number;
    /** 本轮生效压缩阈值（modelWindow × effectiveRatio，四舍五入）。 */
    threshold: number;
    /** 本轮使用的估算校准系数。 */
    correctionRatio: number;
    /** 本轮生效工具 schema 常数项（token）。 */
    toolsTokens: number;
    /** 判定时缓存命中率；无上一轮真实 usage 时 null。 */
    hitRate: number | null;
    /** 判定时缓存感知阈值系数（∈[0.9,1.1]；无 usage 时 1.0）。 */
    cacheFactor: number;
    /** 判定动作：noop=未触发治理 / compact=LLM 压缩（M3-1 后 decay 只是其预处理步骤，
     *  不再是独立判定——衰减生效以 decayed=true 标注）/ selfCompact=仅摘要自收敛（无新归档）。 */
    decision: 'noop' | 'compact' | 'selfCompact';
    /** 本轮免费衰减是否改写过历史（compact 的预衰减步骤置 true——衰减+压缩合并为一次历史改写，M3-1）。 */
    decayed?: boolean;
}

/**
 * ensureFitsWindow（上下文窗口压缩）所需参数。
 */
export interface ensureOptions  {
    /** 会话 ID。 */
    sessionId: string,
    /** 待压缩的全量上下文消息数组（原地修改）。 */
    messageArr: Msg[],
    /** 触发压缩的阈值比例（见 RunAgentOptions.compactRatio）。 */
    compactRatio: number,
    /** 压缩时保留的最近条数。 */
    keepRecentUnits: number,
    /** 模型上下文窗口大小（token）。 */
    modelWindow: number,
    /** 可观测性事件回调。 */
    events: RunAgentEvents,
    /** agent 嵌套深度。 */
    depth: number,
    /** 主动中止信号。 */
    signal?: AbortSignal,
    /** ★ 估算校准系数（runAgent 用真实 prompt_tokens/本地估算 的 EMA 维护）：
     *  修正 estimateTokens 对代码/JSON/CJK 的系统性低估（实测约 31%），让压缩判定按「真实 token 口径」进行，
     *  避免长任务真实 token 逼近窗口而本地估算仍以为安全 → 靠 API 400 兜底（每次漏判是一次完整失败的付费请求）。
     *  缺省 1.4（首轮/无反馈时的保守偏高值，偏早压缩，安全侧）。 */
    correctionRatio?: number,
    /** 上一轮 API 真实 prompt_tokens（用于算缓存命中率，驱动缓存感知的压缩阈值）。 */
    lastRealPromptTokens?: number,
    /** 上一轮 API 前缀缓存命中 token 数（cached_tokens）。与 lastRealPromptTokens 配对算命中率。 */
    lastCachedTokens?: number,
    /** ★ 工具 schema 常数项（token，P2 口径修正）：cleanedToolSchemas 序列化的 token 粗估（≈字节数/4）。
     *  API 真实 prompt_tokens 含此段而 estimateTokens(messageArr) 不含——压缩阈值须显式加上，
     *  否则校准 EMA 被迫把它吸收成乘数（长对话后期乘数虚高 → 提前压缩 → 无谓击穿前缀缓存）。缺省 0。 */
    toolsTokens?: number,
    /** 压缩 UI 事件（compact.done 完成行 + compact.progress 多批进度）出口：仅主 agent 且确有释放/多批时发
     *  （前端消息流插「已压缩」淡色行，多批压缩期间先显示瞬态进度行防误中止）。
     *  未注入（headless / 子 agent 过滤在 emit 处）则跳过，零影响。 */
    onUIEvent?: (evt: UIEvent) => void,
    /** 手动压缩（compactSessionNow）：健康会话也至少跑一遍压缩循环——入口阈值与免费衰减早退均跳过
     *  （显式指令优先于自动治理的「不超不压」，对齐 CC /compact「压了才走」语义）。自动路径不传，零变化。 */
    forceCompact?: boolean,
    /** compact.done 的 trigger 标记（自动治理缺省 'auto'；手动压缩传 'manual'，前端压缩行据此显示「手动」）。 */
    compactTrigger?: 'auto' | 'manual',
    /** 辅助模型用量上报（成本信任链 P0-2）：压缩摘要调用的 aux usage 经此回传 runAgent 计价入账。 */
    onAuxUsage?: AuxUsageReporter,
    /** ★ 单轮窗口治理判定出口（缓存塌方治理 M1，2026-11-04）：每轮判定（含 noop）经此回调产出
     *  WindowCheckInfo——runAgent 存为 lastWindowCheck 随 llm.request 落 trace 三值。缺省不回调，零影响。 */
    onWindowCheck?: (check: WindowCheckInfo) => void,
    /** ★ 卡 2（2026-12-29）：写入账本渲染的工作目录基准（账本条目剥 cwd 前缀为相对路径），
     *  与 runAgent 的 toolCtx.cwd 同源。缺省不剥前缀（账本条目按原样路径展示）。 */
    cwd?: string,
    /** ★ 卡 3（2026-12-29 调研阶段收敛治理）：计划模式压缩——检查点追加「已查实事实」节（6000 字
     *  预算、自收敛阈值放宽、aux 输出上限拉高、分批摘要保事实），让压缩后模型凭原词事实直接写方案、
     *  不重读原文。缺省 false（普通模式提示词与压缩行为逐字节不变）。 */
    planMode?: boolean,
}

/**
 * runAgent 通过 AsyncGenerator 向外 yield 的阶段事件，供前端 / 上层驱动 UI 与流程。
 * 与 events(埋点) 不同：这是面向“流程消费”的结构化事件流。
 */
export type AgentEvent =
    /** 一轮推理开始（round 从 1 递增）。 */
    | { type: 'round.start'; round: number }
    /** 流式正式回复文本增量。 */
    | { type: 'text.delta'; text: string }
    /** 流式思考过程增量（DeepSeek reasoning_content，前端可折叠展示）。 */
    | { type: 'thinking.delta'; text: string }
    /** 重置已流式推送的正文/思考（流式 stall 重试前发）：通知前端丢弃本轮已累积的部分文本，
     *  因为重试会从同一上下文重新生成，避免"让我读取 X"这类前导文案重复显示。 */
    | { type: 'text.reset' }
    /** 单个工具调用开始（解析出名称与参数后）。 */
    | { type: 'tool.start'; toolCallId: string; toolName: string; args: any }
    /** 单个工具调用结束，携带结果与成败标记。 */
    | { type: 'tool.end'; toolCallId: string; toolName: string; result: string; ok: boolean }
    /** 非计划模式下模型主动请求进入计划模式（调用 enter_plan_mode）：上层据此翻转 planMode 并以只读重跑计划阶段。 */
    | { type: 'plan.enterRequested'; reason: string }
    /** 计划模式：模型调用 exit_plan_mode 提交实现方案（供上层呈现给用户审批，审批通过后退出计划模式进入实现）。 */
    | { type: 'plan.proposed'; plan: string }
    /** 整个 agent 运行结束的最终文本（正常结束 / 中止 / 出错）。 */
    | { type: 'final'; text: string }
    /** inbox steering：回合边界认领了运行中排队的补充输入（已注入上下文并落盘；texts 仅供前端提示，勿重复渲染）。 */
    | { type: 'inbox.claimed'; texts: string[] }
    /** 视觉自学习降级：当前模型不支持图片输入，本轮已自动折叠为文本占位重试（能力已记住，后续直接按文本发送）。 */
    | { type: 'vision.downgraded'; model: string }
    /** ★ #27 借眼睛：开始批量转述（成功无事件——转述文本自身作为消息文本可见）。 */
    | { type: 'vision.relay.start'; eye: string; n: number }
    /** ★ #27 借眼睛：转述失败（failKind 分流：config=结构性没眼睛 / call=运行时失败），两类都必须有 UI 行（失败不静默）。 */
    | { type: 'vision.relay.failed'; failKind: 'config' | 'call'; reason: string; model: string };
