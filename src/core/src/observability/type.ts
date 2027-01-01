/**
 * @file observability/type.ts
 * @description 可观测性的核心类型：
 *  TraceDecisionSource（决策来源）、TraceEventType（生命周期事件枚举）、
 *  TraceBase（结构化埋点对象，含 metadata / usage / payload）、UIEvent（面向前端的交互事件）。
 */

/**
 * 编排/路由决策来源追踪分类
 */
export type TraceDecisionSource =
    | "rule"
    | "spawn_agent"
    | "user"
    | "default"
    | 'llm'
    | 'llm_spawn_agent'
    | 'summary';

/**
 * 追踪事件类型：定义了 AI Agent 生命周期中的关键观测点
 */
export type TraceEventType =
    | "session.start"           // 会话开始：用户发起请求，系统初始化
    | "session.summary"   // 会话提取摘要（完美对接你的 compactToLine 机制）
    | "session.end"             // 会话结束：响应完全结束或连接断开
    | "llm.request"             // LLM 请求：准备向大模型发送 Prompt
    | "llm.response"            // LLM 响应：收到大模型的回复（含 Token 消耗等）
    | "llm.error"               // LLM 调用失败：网络/模型/配置等导致本轮推理未返回
    | "llm.visionDowngraded"    // 视觉自学习降级：端点拒绝图片输入（400）→ 记能力 + 折叠为文本重试
    | "llm.visionRelay"         // ★ #27 借眼睛：自动转述一批图（metadata: eye/n/ok/failKind/durationMs；入站点与 400 分支共用）
    | "llm.contextDowngraded"   // 上下文超长降级：API 400 context_length_exceeded → 强制压缩后重试本轮（缓存塌方治理 M1，2026-11-04）
    | "context.check"           // 窗口治理判定：仅 decision≠noop 的轮发，压缩/衰减归因数据源（缓存塌方治理 M1，2026-11-04）
    | "context.decay"           // 窗口治理免费衰减生效：老工具结果折叠前后 token 快照（缓存塌方治理 M1，2026-11-04）
    | "tool.resolve"            // 工具解析：系统识别出需要调用哪个插件/工具
    | "tool.execute.start"      // 工具执行开始：具体的函数或 API 开始运行
    | "tool.execute.end"        // 工具执行结束：拿到工具返回的结果
    | "tool.denied"             // 工具拒绝：可能触发了安全策略或用户手动拒绝执行
    | "tool.repeat_break"       // 重复熔断：连续多轮完全相同的工具调用被系统主动中止（非用户拒绝）
    | "tool.validation.failed"  // 校验失败：工具入参不符合定义（Schema 校验失败）
    | "tool.failed"            // 工具执行失败：工具执行过程中发生错误
    | "tool.batch.budget"      // A 批并行批批级预算校准埋点：批大小/批上限/每工具上限 + 实际注入字符数与 token 增量（§1.4-6，密度校准数据源）
    | "nudge.injected"         // ephemeral nudge 计量（T1，2026-11-13）：哪个 fence 真注入/本该注入（dry-run），
                               //   9 个 fence 触发频次的数据源（机制台账「连续 90 天 0 次 → 候选删除」判据用）。
                               //   injected:true=真注入（推了一轮）；false=dry-run / 武装后被解除（verified/disclaimed）。
                               //   同一事件名承担「已注入」与「本该注入」两种语义——统计脚本一个过滤条件搞定，勿拆第二个事件名。
    | "user.aborted"           // 会话开始：用户发起请求，系统初始化
    | "approval_request"        // 审批请求：需要用户手动审批的操作
    | "tool_guard_block"        //工具
/**
 * 👈 【对齐你的精美结构】：完全尊重并将资产打包进 metadata 的追踪事件对象接口
 * 用于结构化日志存储、性能分析及费用审计
 */
export interface TraceBase {
    sessionId: string;  // 当前主/子会话的 ID
    parentId?: string;  // 选填：派生出当前动作的父级唯一 traceId（锁定子 Agent 因果链树状拓扑）
    eventType: TraceEventType; // 一级核心事件标记，代表当前事件的物理动作
    timestamp?: string;  // 物理执行时间戳（由 emitTrace 在第一层自动焊死，便于全局时间线检索）
    metadata: {
        messageId?: string; // 选填：关联的落盘消息 ID
        tools_id?: string;  // 选填：关联的工具调用唯一 ID
        runId?: string;     // 选填：所属 run（一次用户输入的回合）ID——runAgent 事件包装层自动注入，
                            //  trace 据此按 run 聚合切片（单 run token/耗时/工具序列），与 transcript 事件行同源
        agentId?: string;   // 选填：本 run 的子代理链标识（评审 #9，2026-11-19）——runAgent 每 run 生成唯一
                            //  ID 随包装层注入。runId 在并行扇出下不唯一（5 路子代理共父 runId+sid），链归属/
                            //  成本分账/失败归因靠 agentId 区分。★ 附加字段，勿动 store.ts 的 __sub__ 归一
                            //  rootId（防双重计量的有意设计，agentId 是补充维度不是替代）。
        depth: number;      // 强力穿透主子宇宙，标记当前的嵌套深度层级（主Agent为0，子Agent为1）
        decisionSource?: TraceDecisionSource; // 路由/编排决策来源
        toolName?: string;  // 调用工具的名称
        toolSource?: "builtin" | "skill" | "mcp" | "policy" | "registry" | "guard"; // 工具来源
        ok?: boolean;       // 执行是否成功
        errorCategory?: 'syntax' | 'runtime' | 'permission' | 'unknown'; // 失败归类（#8b 结构化工具结果；tool.failed 事件随附）
        durationMs?: number; // 该步骤消耗的时长（毫秒）
        attempt?: number;   // 重试次数
        round?: number; // 运行次数
        model?: string; // 生效模型 id（llm.request/llm.response 埋点）：跨模型对账/按模型折算费用用
        batchSize?: number;         // A 批 tool.batch.budget：并行批去重后执行数
        batchCapChars?: number;     // A 批 tool.batch.budget：批级输出字符上限
        perToolCapChars?: number;   // A 批 tool.batch.budget：分摊到每工具的字符上限
        // —— 缓存塌方治理 M1（2026-11-04）窗口治理判定随附 ——
        // 载体：context.check / context.decay 事件与 llm.request metadata 三值增补。
        // 目的：把「当时为什么触发/为什么没触发」焊进 trace，事后回算不再依赖散落参数。
        estReal?: number;              // 校准后真实口径估算（estimateTokens×correctionRatio + toolsTokens）
        thresholdAtSend?: number;      // 本轮生效压缩阈值（modelWindow × effectiveRatio，四舍五入）
        correctionRatioUsed?: number;  // 本轮使用的估算校准系数
        windowDecision?: 'noop' | 'compact' | 'selfCompact'; // 判定动作（M3-1 后 decay 并入 compact 的预处理，以 decayed 语义标注；noop 只进 llm.request 回调不落 trace）
        hitRateAtCheck?: number | null; // 判定时缓存命中率（无真实 usage 时 null）
        cacheFactorAtCheck?: number;    // 判定时缓存感知阈值系数（∈[0.9,1.1]，无 usage 时 1.0）
        decayTokensBefore?: number;     // context.decay：衰减前 token 快照
        decayTokensAfter?: number;      // context.decay：衰减后 token 快照
        // —— nudge.injected 计量随附（T1，2026-11-13）——
        fence?: string;                     // 命中/将命中的 fence 标识（⟦DSC:XXX⟧ 内的 XXX，如 NUDGE / VERIFY_UNPROVEN）
        injected?: boolean;                 // true=真的注入了（推了一轮）；false=dry-run / 已解除（Gate 分母事件恒 false）
        disposition?: 'fired' | 'verified' | 'disclaimed' | 'would_fire' | 'held';  // 仅 VERIFY_UNPROVEN 有实际语义：会拦 / 已跑成功验证 / 文案已交代；
                                                            //   would_fire=卡 A v2 dry 档 REPEAT_STRONG/REPEAT_FORCE 本该触发（2026-12-22，
                                                            //   只记不动作）；其余 fence 恒 'fired'（§2.2② 施工单 2026-11-13）
        zeroInfoStreakAtFire?: number;  // 卡 A v2 would_fire 随附：触发时刻连续零新信息轮数（影子期回测定 K1/K2 用）
        v1CollisionsAtFire?: number;    // 卡 A v2 would_fire 随附：触发时刻 v1 字面撞键累计（对照指标，§二-27 仅记录不触发）
        // —— llm.error 消息形状指纹（2026-12-25「压缩完不干活」取证）——
        // 400 类端点拒绝定位毒消息的地面真值：每条消息 role/tool_calls 配对 id/内容形态与长度/扩展字段，
        // 串接截断 1600。离线用盘上数据重建全 200、活对象才 400 的教训：没有形状指纹只能黑盒猜。
        msgShape?: string;
        // —— #27 借眼睛（llm.visionRelay 随附，2027-01-01）——
        eye?: string;                    // 眼睛模型 id（计价/归因）
        relayN?: number;                 // 本批转述图数（durationMs 复用既有字段）
        failKind?: 'config' | 'call';    // 失败归类（ok:false 时）
    };
    // 商业级大模型 Agent 上下文可观测性的灵魂计费数据资产
    usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
        compress_tokens?: number; // 压缩后tokens
        prompt_cache_hit_tokens?: number;  // 让你一眼看清 DeepSeek V4 缓存命中了多少
        prompt_cache_miss_tokens?: number; // 让你看清每一次 Miss 付出了多少 Pre-fill 费用
    };
    // 防御性大文本快照数据（存储当前的 Prompt 或是工具返回的干净内容，方便肉眼 Debug）
    payload?: {
        input?: string;
        output?: string;
    };
}

/**
 * 任务清单条目（由 todo_write 工具维护，经 UIEvent 推前端渲染勾选进度）
 * 对齐 Claude Code 的 TodoWrite：content 用过去时态描述任务，activeForm 为进行中的现在时态标签。
 */
export interface Todo {
    content: string;                                  // 任务内容（过去时态，如「实现 web_fetch 工具」）
    status: "pending" | "in_progress" | "completed";  // 任务状态
    activeForm?: string;                              // 进行中时的现在时态标签（可选，如「正在实现 web_fetch」）
}

/**
 * 面向前端/UI 的交互事件（与 trace 解耦的独立通道）
 * - 只承载“需要用户感知或交互”的事件，不含任何运维/计费数据
 * - 工具进度（tool.start/end）不在此处，由 AgentEvent 负责，避免重复
 */
export type UIEvent =
    | { type: 'approval_request'; sessionId: string; toolsId: string; toolName: string; detail: string; fullDetail?: string;
        /** 审批触发原因（ApprovalMeta.cause 透传）：'sensitive-file' 时前端据此收窄选项组为「允许本次/拒绝」
         *  （敏感文件批准仅本次、会话/总是记忆不生效——假按钮不展示，A1 场景化同款纪律）。缺省=常规触发。 */
        cause?: 'provenance' | 'safety' | 'permission' | 'classifier' | 'outside-fence' | 'sensitive-file' }
    | { type: 'tool.denied'; toolsId: string; toolName: string }
    | { type: 'tool.progress'; toolsId?: string; toolName?: string; message: string }
    | { type: 'todo.update'; todos: Todo[] }
    /** 上下文压缩完成（对标 CC「Compacted chat」行）：仅主 agent（depth 0）且确有释放时发。前端在消息流插淡色一行。
     *  summary=本次压缩后的归档叙述（⟦DSC:ARCHIVE-NOTES⟧ 段，截断封顶），供前端「查看摘要」展开；缺省=旧格式不可展开。 */
    | { type: 'compact.done'; tokensBefore: number; tokensAfter: number; durationMs: number; trigger: 'auto' | 'manual'; summary?: string }
    /** 上下文压缩进度（P1-3 防误中止）：多批压缩 2~5 次辅助调用、每次数十秒，期间 UI 静默会被当成卡死而中止
     *  （整轮压缩白做 + 上下文原样超限）。批压缩启动前发 {done:0,total:N}，各批完成时按完成序递增；
     *  完成后由 compact.done 行收敛替换（前端删瞬态进度行）。门禁与 compact.done 一致：仅主 agent 且有出口。 */
    | { type: 'compact.progress'; done: number; total: number }
    /** 上下文压缩失败终结事件（#16-①，2026-12-22）：compact.progress 必配终结——失败/中止路径无 compact.done
     *  （它只在确有尺寸释放时发），进度行会永挂（手动压缩失败时无活跃 run，等不到 final/error 的兜底清扫，
     *  2026-12-21 用户实测 18/25 批 429 失败残留实锤）。三路退出（批间异常 catch-break / abort / 连败熔断
     *  throw）均发本事件，reason=失败原因（短文案，详因走既有 info/final 通道）；前端消费后清进度行。
     *  门禁与 compact.progress 一致：仅主 agent（depth 0）且 PreCompact 已发（有进度行才有清理语义）。 */
    | { type: 'compact.fail'; reason: string }
    /** 任务结算单（成本信任链第一环 D2）：run 收尾向用户展示本次花费（对标 CC /cost 的每 run 实时行版）。
     *  只用 usage 真实回传数字按当时单价折算（官网价可对账）；无价模型 costYuan=null（前端只显 token 不显钱）。
     *  门禁照 compact.done：仅主 agent（depth 0）且有 onUIEvent 出口；未产生推理的空 run（无 usageSum）不发零单。 */
    | { type: 'run.receipt'; rounds: number; promptTokens: number; completionTokens: number; cachedTokens: number; cacheHitRate: number; costYuan: number | null; toolCostYuan?: number; auxCostYuan?: number; subCostYuan?: number; durationMs: number; budgetTruncated?: boolean; degraded?: string[] }
    /** 后台任务退出主动通知（对标 CC「Background command X failed」）：进程退出（含被杀）即发，
     *  不再依赖模型轮询 get_background_output。ok=exited 且 exitCode===0；killed=用户中止/手动停止。 */
    | { type: 'task.exit'; taskId: string; command: string; status: 'exited' | 'killed'; exitCode: number | null; ok: boolean }
    /** 子 agent 运行计数（对标 CC 输入区「● N agent」胶囊）：runSubagent 进入/finally 退出各发一次，
     *  running=此刻进程内在飞子 agent 数（模块级 activeSubagents.size 为准，并发/嵌套天然准确）。
     *  前端仅镜像 running；phase/name/depth 供调试与未来扩展。 */
    | { type: 'subagent.count'; running: number; phase: 'start' | 'stop'; name?: string; depth: number }
    /** P3-7 子 agent 中间叙述透出：~1s 节流取最后完整行（纯 UX，防长任务静默被当卡死）。
     *  done=true 表示该子 agent 已结束 → 前端清其瞬态行。
     *  ★ I-7：agentKey（子会话 id，唯一）供前端每 agent 一行（原单行槽并发时 last-writer-wins）；
     *  name（manifest 名）供行首标注。 */
    | { type: 'subagent.progress'; text: string; done?: boolean; agentKey?: string; name?: string }
    /** 上下文水位（成本信任链第三环 H1）：每轮 round.end 发（门禁仅主 agent depth=0）。
     *  usedTokens 为估算口径（estimateTokens×calibRatio+toolsTokens，与 ensureFitsWindow/nudge 同公式，非 API 真实值）；
     *  compactCount=本 run 内已发生压缩次数（前端另有会话级累计，见 events.js compact.done 消费处）。
     *  前端据 fillRate 渲染水位环（绿<70% / 橙 70~90% / 红>90%）；数据不依赖 busy 态，生成中照常更新。 */
    | { type: 'context.usage'; usedTokens: number; windowTokens: number; fillRate: number; compactCount: number }
    /** 计划期模型覆盖提示（CC 多模型对齐方案 A §2.6，2026-12-18）：仅当覆盖真实生效才发——
     *  planMode=true 且计划期模型已解析出（命令层/env 层）且与生效会话模型不同，三个条件缺一不发。
     *  sessionModel 与 runAgent effectiveModel 兜底同式（opts.model 未设回退 MODEL_NAME），比较与展示同口径。
     *  ★ 解析单一事实源在 core（chatProcessing），客户端只渲染本事件、不得复刻命令层/env 层回退判断。 */
    | { type: 'model.plan_override'; model: string; sessionModel: string }
    /** ★ #28 卡 7（2026-12-31）：计划期模型不可用已自动退回会话模型。仅在真的退化时发——
     *  客户端只渲染词表行、不复刻触发判断。 */
    | { type: 'model.plan_fallback'; planModel: string; sessionModel: string; reasonCode: string }
    /** ★ #27 借眼睛：开始批量转述（成功无事件——转述文本自身作为消息文本可见）。 */
    | { type: 'vision.relay.start'; eye: string; n: number }
    /** ★ #27 借眼睛：转述失败（failKind 分流：config=结构性没眼睛 / call=运行时失败），两类都必须有 UI 行（失败不静默）。 */
    | { type: 'vision.relay.failed'; failKind: 'config' | 'call'; reason: string; model: string };
