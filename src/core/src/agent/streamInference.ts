/**
 * @file agent/streamInference.ts
 * @description 流式推理消费（async generator）。
 *  驱动 routed.streamChat（#17 跨厂路由：effModel 经 resolveProviderForModel 解析，同厂/注入场景
 *  逐字节回落 activeProvider）流式拉取标准化 ProviderStreamChunk：边收边 yield text.delta / thinking.delta；
 *  按 index 拼接 tool_calls 分片；末包收 usage。含四道有限重试——流式 stall（idle 超时）/ API 瞬时错误
 *  （429/5xx/网络复位）/ 上下文超长降级（context_length_exceeded → 强制压缩后重试）/ 视觉自学习降级
 *  （端点 400 不支持图片 → 记能力 + 折叠为文本占位重试）。重试前若已推过文本则先 yield text.reset。
 *
 *  从 runAgent 流式推理段抽出。yield text.delta|thinking.delta|text.reset，return InferenceResult——
 *  final 永远由主循环 yield，本模块绝不 yield final。消费方用 `yield* streamInference(ctx)` 委托。
 *  ★ 厂商中立：消费 ProviderStreamChunk（kind: text/reasoning/tool_call_delta/usage），不再直接读 DeepSeek 的
 *    reasoning_content 字段名——映射在 provider.streamChat 内（Step 8 切换完成）。拼装 assistantMessage 委托
 *    provider.buildAssistantMessage（DeepSeek 在其内挂 reasoning_content 扩展字段），杜绝手工列举漏挂。
 */
import { createHash } from "node:crypto";
import { Msg } from "@/session/contextCore.ts";
import { AgentEvent, RunAgentEvents, ThinkingLevel, AuxUsageReporter, WindowCheckInfo } from "./type.ts";
import { TraceDecisionSource, UIEvent } from "@/observability/type.ts";
import { captureAgentError, startChatTraceSpan, type ChatTraceHandle } from "@/observability/sentryTrace.ts";
import { activeProvider } from "@/llm/model.ts";
import { resolveProviderForModel } from "@/llm/providerRoute.ts";
import type { ProviderUsage } from "@/llm/provider.ts";
import { ensureFitsWindow } from "./truncate.ts";
import { appendMessage } from "@/session/transcript.ts";
import { estimateTokens } from "@/session/contextCore.ts";
import { msgText, collapseToText, VISION_DEGRADE_NOTE, hasImagePart, appendRelayPart } from "@/session/contentParts.ts";
import { learnVisionCapability } from "@/llm/visionCapability.ts";
import { resolveVisionRelayModel, isVisionRelayEnabled, isSessionRelayBlocked, noteRelayFailure, noteRelaySuccess,
         collectRelayTargets, relayImagesPool, createVisionRelayRunState, VISION_RELAY_UNKNOWN_NOTE,
         VISION_RELAY_HISTORY_MAX, type VisionRelayRunState, type RelayResult } from "./visionRelay.ts";
import { updateMessageContent } from "@/session/transcript.ts";
import { getPlanModelFallbackReason, setPlanModelFallback, planModelPreflightNoKey, reasonCodeOfStatus } from "@/llm/planModelFallback.ts";
import { PROVIDER_KEY_ENV } from "@/llm/providerEnv.ts";
import { errCodeOf } from "@/llm/providers/shared/errors.ts";

/** sha1 前 10 位短哈希：前缀分段指纹用（只入 trace 供跨会话对比，不上模型）。 */
const sha1short = (s: string): string => createHash('sha1').update(s).digest('hex').slice(0, 10);

/** tools 段指纹缓存（数组引用 → sha1）：cleanedToolSchemas 整 run 恒定（systemInjections 每 run 构造一次），
 *  原实现每轮 JSON.stringify(~40KB)+sha1。缓存命中跳过 stringify；schema 内容变化必然伴随新数组
 *  （systemInjections 按工具名单 memo，名单变→新数组→新指纹），引用键不会撞陈旧值。
 *  指纹值不变 → trace 字段与原实现逐字节一致，不影响任何缓存判定。 */
const toolsFingerprintCache = new WeakMap<object, string>();

/** message[0] 注入边界正则：与 injectMarkedBlock 的追加形态（`\n\n${fence}\n${body}`）同构——
 *  段名只收大写/下划线（注入器约定 ⟦DSC:XXX⟧）；不匹配该形态的 ⟦DSC:…⟧ 字样（摘要槽 ARCHIVE-*、
 *  正文引用的 fence 等）不切。与注入器同一假设：fence 是罕用串，正文逐字节复现该形态按边界处理。 */
const SYS_SEGMENT_RE = /\n\n⟦DSC:([A-Z_]+)⟧\n/g;

/**
 * message[0] 按 fence 切段（T1 分段归因，2026-12-04）：纯函数，供 buildPrefixFingerprint 与单测用。
 *  - 切分点 = 每个 `\n\n⟦DSC:XXX⟧\n` 的起始处（开头的 `\n\n` 归下一段）；
 *  - 第一个 fence 之前的内容是模板头，段名 `tpl`；其余段名取 fence 里的 XXX；
 *  - 无损：各段文本按序拼回恒等于原 content（边界单调、末段吃到串尾）；
 *  - 无 fence → 只有 tpl 一段（其哈希 == sysHash）。段文本的哈希由调用方算，这里只切不哈希。
 */
export const splitSystemSegments = (content: string): Array<[string, string]> => {
    const segs: Array<[string, string]> = [];
    let prev = 0;
    let prevName = 'tpl';
    SYS_SEGMENT_RE.lastIndex = 0; // 模块级正则带 g 旗标，重入必须复位（前次调用可能停在非零 lastIndex）
    for (let m = SYS_SEGMENT_RE.exec(content); m !== null; m = SYS_SEGMENT_RE.exec(content)) {
        segs.push([prevName, content.slice(prev, m.index)]);
        prev = m.index;
        prevName = m[1];
    }
    segs.push([prevName, content.slice(prev)]);
    return segs;
};

/**
 * 前缀分段指纹（P0 缓存诊断；M1 首步提为纯函数以便单测钉住定义，2026-11-04）：
 *  - toolsHash = sha1short(JSON.stringify(cleanedToolSchemas))——工具表分歧（env 门控漂移 / 版本迭代）；
 *  - sysHash   = sha1short(message[0].content)——message[0] 注入漂移（locale/skills/memory）；
 *  - sumHash   = sha1short(message[1].content)——【摘要槽内容 hash】★ 定义钉死（prefix-fingerprint.test.ts）：
 *    2026-11-04 全天 trace sumHash 恒 `da39a3ee5e`（=sha1('')）即「摘要槽全天从未被写入」的直接证据，
 *    由此排除 r54「压缩写槽」候选根因（若写槽 sumHash 必变）——指纹三段全恒定时分歧点必在 message[2] 起
 *    （活动历史被改写），B 项归因方向据此定向。空槽/无槽位 message[1]?.content ?? '' → 同一空串 hash。
 *  - msgCount  = message.length。
 *  ★ T1 分段增字段（2026-12-04）：sysHash 一漂时可直接定位到漂的是哪一段（tpl/语言/输出风格/技能/
 *    子代理/项目指引/记忆），把「索引漂移」从推断变可实测。纯 trace 增字段，不改任何缓存判定：
 *    - sysSegs   = [[段名, sha1short(段文本)], ...] 按原顺序（splitSystemSegments 切段后逐段哈希）；
 *    - toolsCount = cleanedToolSchemas.length——工具数一变即知有 MCP 服务器掉了（toolsHash 变的定性补充）。
 *    每轮现算（7 次 sha1 over ~10KB，可忽略），与 sysHash 同节奏；旧 trace 无这两个字段，读侧按缺省处理。
 */
export const buildPrefixFingerprint = (message: Msg[], cleanedToolSchemas: any[]): {
    toolsHash: string; sysHash: string; sumHash: string; msgCount: number;
    sysSegs: Array<[string, string]>; toolsCount: number;
} => {
    const sysContent = String((message[0] as any)?.content ?? '');
    return {
        toolsHash: (() => {
            let h = toolsFingerprintCache.get(cleanedToolSchemas as object);
            if (h === undefined) {
                h = sha1short(JSON.stringify(cleanedToolSchemas));
                toolsFingerprintCache.set(cleanedToolSchemas as object, h);
            }
            return h;
        })(),
        sysHash: sha1short(sysContent),
        sumHash: sha1short(String((message[1] as any)?.content ?? '')),
        msgCount: message.length,
        sysSegs: splitSystemSegments(sysContent).map(([name, text]) => [name, sha1short(text)] as [string, string]),
        toolsCount: cleanedToolSchemas.length,
    };
};

/** 退避上限（ms）：服务器给天价 Retry-After 时封顶，防止 agent 被单次限流冻结半小时+。 */
const RETRY_BACKOFF_CAP_MS = 30_000;

/**
 * 连接类错误（本机网络/代理层）的【累计等待】预算（ms），默认 2 分钟。
 * ★ 与 429/5xx 分流的根据是恢复机制不同：限流靠服务端释放（快失败比长等有用），本机抖动靠人手切
 *   开关（点托盘→代理退出→链路重建，实测十几秒到一分钟）。旧口径只有一个 7 秒短预算，人工切代理
 *   必然耗尽 → 整轮以「发生错误」死亡（2026-12-14 用户实测：11~18ms 即失败，零重试）。
 * ★ 环境变量 DSC_CONNECT_RETRY_WAIT_MS 可覆盖（测试把它调小以免真等；用户想调长/关掉也无需改代码）。
 *   模块级求值：策略常量不必每轮重算。
 */
export const MAX_CONNECT_WAIT_MS = (() => {
    const n = Number(process.env.DSC_CONNECT_RETRY_WAIT_MS);
    return Number.isFinite(n) && n >= 0 ? n : 120_000;
})();

/**
 * 从 API 错误中提取 Retry-After 头（毫秒）。SDK 的 APIError.headers 可能是 Headers 实例或普通对象，
 * 头名可能是 `retry-after`（HTTP 日期或秒数）或 `retry-after-ms`（毫秒，OpenAI 系扩展）。
 * 解析不了（缺失 / HTTP 日期形式 / 非数字）→ 返回 null，调用方回落固定指数退避。导出供测试。
 */
export const extractRetryAfterMs = (e: any): number | null => {
    try {
        const h = e?.headers;
        if (!h) return null;
        const get = (k: string): string | undefined =>
            typeof h.get === 'function' ? (h.get(k) ?? undefined) : (h[k] ?? h[k.toLowerCase()]);
        const ms = get('retry-after-ms');
        if (ms != null) {
            const n = Number(ms);
            if (Number.isFinite(n) && n >= 0) return n;
        }
        const sec = get('retry-after');
        if (sec != null) {
            const n = Number(sec);
            if (Number.isFinite(n) && n >= 0) return n * 1000; // 仅数字秒；HTTP 日期形式不解析（罕见），回落指数退避
        }
    } catch { /* 头读取容错 */ }
    return null;
};

/** 推理结果（判别联合）：
 *  - completed —— 流式正常结束，携带拼装好的 assistantMessage（provider 产物，含厂商扩展字段如 reasoning_content），主循环落盘后继续；
 *  - aborted   —— 用户中止；若仅有 partial 文本（无半截 tool_call）已在本模块内落盘，partialText 供主循环拼 final；
 *  - error     —— 推理异常（已发 llm.error 埋点），主循环 yield final(发生错误) + return。 */
export type InferenceResult =
    | { kind: 'completed'; assistantMessage: Msg; usage?: ProviderUsage }
    | { kind: 'aborted'; partialText: string }
    | { kind: 'error'; error: Error };

/** streamInference 运行期依赖（原 runAgent 推理段闭包变量的显式打包）。message 为引用共享——
 *  本模块在 abort 落盘 / context_length 降级压缩时原地修改它，主循环可见。 */
export type StreamInferenceContext = {
    message: Msg[];
    /** NUDGE 自评尾部副本（每 NUDGE_EVERY 轮），主循环构造；降级重试时据此重算 inferenceMessages */
    nudgeMsg: { role: 'system'; content: string } | null;
    sessionId: string;
    depth: number;
    round: number;
    startTime: number;
    userDecisionSource: TraceDecisionSource;
    llmDecisionSource: TraceDecisionSource;
    signal?: AbortSignal;
    cleanedToolSchemas: any[];
    model?: string;
    thinkingLevel?: ThinkingLevel;
    events: RunAgentEvents;
    keepRecentUnits: number;
    compactRatio: number;
    modelWindow: number;
    /** ★ 工具 schema 常数项（token，P2 口径修正）：真实 prompt_tokens 含 cleanedToolSchemas 段而
     *  estimateTokens(messages) 不含。llm.request 估算与校准分母都须加上，缺省 0（兼容旧调用方）。 */
    toolsTokens?: number;
    /** 压缩完成 UI 事件出口：透传给 context_length 降级路径的 ensureFitsWindow（compact.done 行）。缺省不发。 */
    onUIEvent?: (evt: UIEvent) => void;
    /** ★ P0-2 aux 用量出口：context_length 降级路径的 ensureFitsWindow 压缩摘要同样烧辅助模型钱，
     *  经 runAgent 注入的 reportAuxUsage 计价入账（罕见路径也不漏账）。缺省不报（旧调用方兼容）。 */
    onAuxUsage?: AuxUsageReporter;
    /** ★ M1 三值增补（缓存塌方治理，2026-11-04）：本 run 上一轮窗口治理判定快照（WindowCheckInfo），
     *  由 runAgent 经 onWindowCheck 收集后随每轮 llm.request 落 trace（estReal/thresholdAtSend/
     *  correctionRatioUsed 三值 + windowDecision）。缺省不落（首轮/旧调用方兼容）。 */
    windowCheck?: WindowCheckInfo;
    /** ★ #28 卡 7（2026-12-31）计划期模型退化三件套（可选，serve 层按 planMode 命中才传）：
     *  planModelOverride=本轮跑的是计划期模型（≠会话模型）；sessionModel=会话模型口径（退化目标）；
     *  onPlanFallback=退化发生回调（runAgent 同步 effectiveModel / ledger 计价键）。
     *  缺省全不传 = 全部退化逻辑关闭，行为与改前逐字节一致（非计划轮零变化红线）。 */
    planModelOverride?: boolean;
    sessionModel?: string;
    onPlanFallback?: (info: { planModel: string; sessionModel: string; reasonCode: string }) => void;
    /** ★ #27 借眼睛：run 级转述状态（memo + 预算盒，跨轮共享；runAgent 每 run 建一个注入）。
     *  缺省首次用时自动建（单轮调用方兼容）；传引用则跨轮/跨调用共享。 */
    visionRelayState?: VisionRelayRunState;
};

/**
 * nudge 尾附（ephemeral，不进 message 数组）。
 * ★ DS thinking 严格档规避：nudge 跟在 assistant 草稿之后时（EARLY_FINAL/PHANTOM 守护轮线形状
 *   [.., 草稿 assistant, nudge]），请求落入「续写」严格校验档（最后一条非 system 消息为 assistant）——
 *   任何一条 assistant 缺 reasoning_content 都 400，而模型简答时草稿天然无思考字段（round 1
 *   reasoning=0chars 实测），stripHistoricalReasoning 的「全量回传」无从保留。把 nudge 角色改成 user
 *   （请求以 user 结尾 → 宽松档）从根上绕开；语义不变（推模型继续的指令），纯 wire 层，落盘不动。
 */
const withNudgeTail = (base: Msg[], nudge: { role: string; content: string } | null): Msg[] => {
    if (!nudge) return base;
    const lastRole = (base[base.length - 1] as any)?.role;
    return [...base, lastRole === "assistant" ? { ...nudge, role: "user" } : nudge] as Msg[];
};

/**
 * 流式推理一轮。yield 流式事件，return InferenceResult。
 * 三道有限重试（idle stall / API 瞬时 / context_length 降级）均内置；耗尽或不可重试异常 → return error/aborted。
 */
export const streamInference = async function* (ctx: StreamInferenceContext): AsyncGenerator<AgentEvent, InferenceResult> {
    // ★ #27 借眼睛：run 级转述状态（memo/预算盒跨轮共享——runAgent 注入同一引用；单轮调用方自动建）
    let visionRelayState: VisionRelayRunState | undefined = ctx.visionRelayState;
    const { message, nudgeMsg, sessionId, depth, round, startTime, userDecisionSource, llmDecisionSource,
        signal, cleanedToolSchemas, thinkingLevel, events, keepRecentUnits, compactRatio, modelWindow,
        toolsTokens = 0, windowCheck,
        planModelOverride = false, sessionModel, onPlanFallback } = ctx;
    // ★ 卡 7：model 从解构中提出改 let——退化时局部改写（后续 streamChat/trace/span 全跟新值），
    //   ctx 本体不动（调用方经 onPlanFallback 获知）。
    let model: string | undefined = ctx.model;
    // ★ 跨厂路由（#17 方案 §2，2026-12-23）一处收拢：effModel（opts.model 优先，回落默认厂兜底模型——
    //   与 runAgent effectiveModel 同口径）→ resolver 解析实际服务厂 routed。streamChat / 四个错误分类器 /
    //   buildAssistantMessage / trace span 全部改走 routed——发给智谱的请求必须用智谱的分类器判
    //   （1113 不可重试/1261 超长/1210+message 特征贴图；错用 DS 分类器=重试风暴或压缩链失效）。
    //   第 0/5 步保证：测试注入假 provider（非内置 id）与同厂场景逐字节回落 activeProvider 本体
    //   （31 个既有 setActiveProvider 系测试文件零回归，providerRoute.test.ts 反向钉死）。
    const effModel = (): string => (typeof model === "string" && model.trim()) ? model.trim() : activeProvider.fallbackModel;
    let routed = resolveProviderForModel(effModel());
    // ★ 卡 7 免费预检（发请求前）：计划轮 + 跨厂（路由厂 ≠ 默认厂）且对方 key 不在 env，或缓存已记
    //   不可用 → 不发请求直接退化（不发 = 不烧一次全量 re-prefill 的失败请求）。
    if (planModelOverride && sessionModel
        && (planModelPreflightNoKey(routed.id, activeProvider.id, (id) => PROVIDER_KEY_ENV[id])
            || getPlanModelFallbackReason(effModel()) !== undefined)) {
        const planModelId = effModel();
        const reasonCode = getPlanModelFallbackReason(planModelId) ?? 'no_key';
        console.warn(`⚠️ [计划期模型退化] ${planModelId} ${reasonCode === 'no_key' ? '所在厂未配 key' : `已知不可用（${reasonCode}）`}，改用会话模型 ${sessionModel} 继续`);
        try {
            ctx.onUIEvent?.({ type: 'model.plan_fallback', planModel: planModelId, sessionModel, reasonCode });
        } catch { /* UI 旁路 */ }
        onPlanFallback?.({ planModel: planModelId, sessionModel, reasonCode });
        model = sessionModel;
        routed = resolveProviderForModel(effModel());
    }
    // ★ 卡 7 退化一次性标志（仿 visionDegradedThisRound）：每轮最多退化一次，二次仍不可用交既有收尾报错。
    let planFallbackDegradedThisRound = false;
    let inferenceMessages = withNudgeTail(message, nudgeMsg);
    let assistantMessage: Msg = { role: 'assistant', content: null } as Msg;
    try {
        // ★ 前缀分段指纹（P0 缓存诊断）：tools 段 / system 段 / 摘要槽各记 sha1 短哈希 + 消息数。
        //   DS 前缀缓存按序列化字节匹配，跨会话对比这四个字段即可二分定位「fresh-session 首轮 miss」的分歧点：
        //   toolsHash 变 → 工具表分歧（env 门控漂移 / 版本迭代）；sysHash 变 → message[0] 注入漂移（locale/
        //   skills/memory）；全同仍 miss → DS 服务端缓存 TTL/LRU 驱逐，非本地前缀问题。
        const prefixFingerprint = buildPrefixFingerprint(message, cleanedToolSchemas);
        // ★ M1 三值增补（缓存塌方治理，2026-11-04）：本 run 上一轮窗口治理判定快照（ensureFitsWindow 经
        //   onWindowCheck 产出）——estReal/thresholdAtSend/correctionRatioUsed 齐了，「回算不触发却触发了」
        //   类口径出入（2026-11-04 r53 实例）当场可判。首轮无判定（undefined）→ 字段缺省不落。
        const wc = windowCheck;
        events({
            sessionId,
            eventType: 'llm.request',
            metadata: {
                depth, decisionSource: userDecisionSource, ok: true, durationMs: performance.now() - startTime, round, model,
                ...prefixFingerprint,
                ...(wc ? {
                    estReal: wc.estReal,
                    thresholdAtSend: wc.threshold,
                    correctionRatioUsed: wc.correctionRatio,
                    windowDecision: wc.decision,
                } : {}),
            },
            // ★ P2 口径：估算加上工具 schema 常数项（与 API 真实 prompt_tokens 同口径，trace 里 est/real 才可比）
            usage: { prompt_tokens: estimateTokens(inferenceMessages) + toolsTokens },
            payload: { input: msgText(message[message.length - 1].content) },   // ★ 多模态：trace 只记文本视图
        });
        console.log(`🔄 代理推理第 ${round} 轮（流式）...`);

        // ★ 流式消费：累积 content（边收边 yield text.delta）+ 按 index 拼接 tool_calls 分片 + 收 usage
        let contentBuf = "";
        let reasoningBuf = ""; // 思考增量累积（provider 映射后的 reasoning chunk；工具调用轮后续须回传给 API）
        const toolCallsBuf = new Map<number, { id?: string; type?: string; function: { name: string; arguments: string } }>();
        let lastUsage: ProviderUsage | undefined;
        // ★ 流式 stall 有限重试：provider 的 idle 超时会抛 stream_idle_timeout。只要重试预算未耗尽就重试
        //   （P1-1：工具执行严格发生在 streamInference 返回之后——runAgent yield* 委托 → scheduleToolCalls，
        //   缓冲区里的 tool_call 只是解析好的文本、零副作用；旧门控「已拼出完整 tool_call 则不重试（避免重复
        //   执行已敲定的工具）」理由不成立，只会让「连接在 finish 事件前断掉」这一中低频高伤害场景以 error
        //   死亡，被迫手动续接一次全量 re-prefill）。已 yield 给前端的文本/思考在重试前经 text.reset 丢弃
        //   （重试重新生成，不重复显示）。重试耗尽、或非 idle 错误 → 抛交外层 catch 优雅收尾
        //   （emit llm.error + return error → 主循环 yield final，busy 自动清零，杜绝永久卡死）。
        const MAX_STREAM_RETRIES = 2;
        // ★ API 瞬时错误（429/5xx/网络复位）的有限重试预算：与 idle 重试独立计数，互不挤占。每轮重置，
        //   避免一次长任务被偶发限流永久中断。★ 流式请求已关 SDK 内建重试（stream.ts maxRetries: 0，
        //   单层化防 15 次放大），本层是唯一重试通道，预算 2→3（1+3=4 次尝试，对齐原 SDK 侧 5 次的量级）。
        const MAX_API_RETRIES = 3;
        // ★ 连接类错误独享「累计等待时长」预算（2026-12-14 用户实证，切本机代理必挂 agent）：见模块级
        //   MAX_CONNECT_WAIT_MS 注释。此处只留预算声明，退避阶梯在下方重试分支。
        const CONNECT_BACKOFF_CAP_MS = 15_000;   // 连接类单次退避封顶（末段稳定 15s 一轮）
        let apiRetries = 0;
        let connectWaitedMs = 0;
        let connectAttempts = 0;   // 连接类重试阶梯计数（退避 1s→2s→4s→8s→15s→15s…）
        // ★ C 批（§3）重试计数解耦：idle 重试原共用外层 for 的 streamAttempt——API 重试 continue 也使其
        //   +1，「先限流再卡流」的组合下 idle 预算被挤占（吃两次 429 后 stall 直接 error，与上方注释承诺
        //   相反）。改为独立计数，形态与 apiRetries 对齐（不新增抽象）；控制流/退避/text.reset/清缓冲不变。
        let idleRetries = 0;
        // ★ 本轮是否已做过「上下文超长强制压缩」降级：最多降级一次，二次仍超长交外层 catch 优雅收尾
        let compactedThisRound = false;
        // ★ 本轮是否已做过「视觉自学习降级」：乐观直发图片被端点拒绝时折叠为文本占位重试，同样最多一次
        let visionDegradedThisRound = false;
        for (;;) {
            // ★ Sentry gen_ai.chat span（挑战赛集成，默认关闭）：每次尝试一条——重试风暴瀑布图直接可见
            let chatTrace: ChatTraceHandle | null = null;
            try {
                chatTrace = startChatTraceSpan({
                    // ★ 跨厂路由（#17）：兜底口径跟 routed——跨厂轮 span 记实际服务厂的兜底模型，不再错挂默认厂 id
                    model: model?.trim() || routed.fallbackModel, round, toolCount: cleanedToolSchemas.length, thinkingLevel,
                    // ★ Conversations 回放正文（内容开关门控在模块内）：请求视图逐条取文本
                    messages: inferenceMessages.map(m => ({ role: String((m as any).role), content: msgText((m as any).content) })),
                });
                // ★ 消费标准化 ProviderStreamChunk（provider 已把 DeepSeek/OpenAI delta+usage 映射好）。
                //   reasoning_content 字段名不再出现于此（provider 内映射为 kind:'reasoning'）。
                for await (const chunk of routed.streamChat(inferenceMessages, cleanedToolSchemas, { signal, model, thinkingLevel })) {
                    if (signal?.aborted) break;
                    switch (chunk.kind) {
                        case 'text':
                            contentBuf += chunk.text;
                            yield { type: 'text.delta', text: chunk.text };
                            break;
                        case 'reasoning':
                            reasoningBuf += chunk.text;
                            yield { type: 'thinking.delta', text: chunk.text };
                            break;
                        case 'tool_call_delta': {
                            const idx = chunk.index;
                            let buf = toolCallsBuf.get(idx);
                            if (!buf) { buf = { function: { name: "", arguments: "" } }; toolCallsBuf.set(idx, buf); }
                            if (chunk.id) buf.id = chunk.id;
                            if (chunk.type) buf.type = chunk.type;
                            if (chunk.nameDelta) buf.function.name += chunk.nameDelta;
                            if (chunk.argumentsDelta) buf.function.arguments += chunk.argumentsDelta;
                            break;
                        }
                        case 'usage':
                            lastUsage = chunk.usage;
                            break;
                    }
                }
                // ★ 空断流防御（2026-11-03 生产 0d245bd0 实证，DS 服务故障期）：流"干净"结束但 0 内容、
                //   0 tool_call、0 usage——include_usage 下真实完成必有 usage 末包，此形态 = 服务端断流
                //   （当日实测：126s 0 chunk 后连接正常关闭，连异常都不抛）。旧逻辑当 completed 返回 →
                //   content:null 的 assistant 消息进历史 → 后续请求 400 "Invalid assistant message:
                //   content or tool_calls must be set"。处置：按 stall 同款重试（共享 idleRetries 预算，
                //   防长故障下请求放大）；耗尽则如实带 emptyStream 标记返回 completed，由主循环空响应
                //   防御（不落盘）+ PHANTOM nudge 接管收尾。
                //   ★ 必须让位于中止：消费循环因 signal.aborted break 出来时同样是 0 内容 0 usage，
                //   此处若抢先重试 = 拿已中止信号再发请求（agent-async-wake 中止演练死锁实证）——
                //   与 API 瞬时错误重试同款 !signal?.aborted 门控，中止路径交下方既有 aborted 分支。
                if (!signal?.aborted && !contentBuf && toolCallsBuf.size === 0 && !lastUsage && idleRetries < MAX_STREAM_RETRIES) {
                    idleRetries++;
                    if (reasoningBuf) yield { type: 'text.reset' };   // 思考增量已推前端，重试前重置防重复
                    console.warn(`⚠️ 流空结束（0 内容 0 usage，疑似服务端断流），第 ${idleRetries}/${MAX_STREAM_RETRIES} 次重试...`);
                    contentBuf = ""; reasoningBuf = ""; toolCallsBuf.clear(); lastUsage = undefined;
                    chatTrace?.end({ note: 'empty_stream_retry' });
                    continue;
                }
                chatTrace?.end({
                    usage: lastUsage, toolCalls: toolCallsBuf.size, outputChars: contentBuf.length + reasoningBuf.length,
                    responseText: contentBuf || undefined,
                    responseToolCalls: toolCallsBuf.size > 0
                        ? [...toolCallsBuf.values()].map(tc => ({ id: tc.id, name: tc.function.name, arguments: tc.function.arguments }))
                        : undefined,
                });
                break; // 流正常结束（含用户中止经 provider 干净 break）→ 跳出重试循环
            } catch (streamErr) {
                // 用户中止：provider 已干净 break 不会到此；防御性判断交外层 signal.aborted 分支处理
                if (signal?.aborted) throw streamErr;
                const isIdleTimeout = streamErr instanceof Error && streamErr.message === 'stream_idle_timeout';
                // stall 形态仅用于日志文案（三种情形）：尚无输出 / 已有完整 tool_call（流尾部 stall）/ tool_call 未流完
                const hasCompleteToolCall = [...toolCallsBuf.values()].some(
                    tc => { try { JSON.parse(tc.function.arguments); return true; } catch { return false; } }
                );
                const noOutputYet = !contentBuf && !reasoningBuf && toolCallsBuf.size === 0;
                // ★ P1-1 放开门控：只要重试预算未耗尽就重试。「已拼出完整 tool_call 则不重试（避免重复执行
                //   已敲定的工具）」的旧理由不成立——工具执行严格发生在 streamInference 返回之后，缓冲区里的
                //   tool_call 只是解析好的文本、零副作用；不重试只会让 run 以「发生错误」死亡（一次全量 re-prefill）。
                if (isIdleTimeout && idleRetries < MAX_STREAM_RETRIES) {
                    idleRetries++;
                    // ★ 重试前若已向前端推过文本/思考，发 text.reset 让前端丢弃这部分（重试会重新生成，避免重复显示）
                    if (!noOutputYet) yield { type: 'text.reset' };
                    const stallShape = noOutputYet ? '，尚无输出' : hasCompleteToolCall ? '，已有完整 tool_call（流尾部 stall）' : '，tool_call 未流完';
                    console.warn(`⚠️ 流式 stall（idle 超时${stallShape}），第 ${idleRetries}/${MAX_STREAM_RETRIES} 次重试...`);
                    contentBuf = ""; reasoningBuf = ""; toolCallsBuf.clear(); lastUsage = undefined;
                    chatTrace?.end({ error: streamErr, note: 'idle_retry' });
                    continue;
                }
                // ★ API 瞬时错误重试：429 限流 / 5xx 服务端错误 / 连接级网络复位 → 原请求重试 + 退避。
                //   缘由：原逻辑对这类错误直接 throw → 外层 catch final 终结整轮，单用户依赖云端模型场景下，一次偶发
                //   限流/抖动就中断长 coding 任务且不可自动恢复（只能手动续接）。重试前若已向前端推过文本/思考，
                //   发 text.reset 让前端丢弃，避免重试重新生成时重复显示（与 idle 重试同处理）。退避 sleep 期间用户
                //   中止 → sleep reject → 冒泡至外层 catch 的 signal.aborted 分支优雅收尾（partial 文本落盘 + final）。
                //   ★ Retry-After 感知：服务器明确给出等待时长（retry-after / retry-after-ms）时以其为准
                //   （DS 限流是账号级的，盲目短退避只会连续撞墙）；未给则指数退避 1s→2s→4s；统一 30s 封顶。
                //   ★ 两类预算分流（见 MAX_CONNECT_WAIT_MS 注释）：连接类按累计等待 2 分钟封顶、
                //   退避 1s→2s→4s→8s→15s→15s…（末段稳定 15s）；服务端类保持 3 次短预算。
                // ★ 可选调用：provider 接口新增 isConnectivityError（2026-12-14），第三方/测试桩/旧实现可能
                //   未实现——缺失时视为「非连接类」回落短预算，不得因此炸掉推理（桩漏实现曾致 3 个回归用例
                //   全挂于 TypeError）。
                // ★ 错误分类跟路由（#17 最高风险点）：四类判别全问 routed——跨厂后发给智谱的请求
                //   用智谱分类器判（429 形态但 1113 不可重试快速失败；DS 对称）。可选调用容错沿用。
                const isConnect = routed.isConnectivityError?.(streamErr) ?? false;
                const withinBudget = isConnect ? connectWaitedMs < MAX_CONNECT_WAIT_MS : apiRetries < MAX_API_RETRIES;
                if (routed.isTransientError(streamErr) && withinBudget && !signal?.aborted) {
                    const retryAfterMs = extractRetryAfterMs(streamErr);
                    let backoffMs: number;
                    let attemptLabel: string;
                    if (isConnect) {
                        // 连接类：退避 1s→2s→4s→8s→15s（封顶）→ 之后稳定 15s，且不超出剩余预算
                        const step = Math.min(1000 * Math.pow(2, Math.min(connectAttempts, 4)), CONNECT_BACKOFF_CAP_MS);
                        const remainMs = MAX_CONNECT_WAIT_MS - connectWaitedMs;
                        backoffMs = Math.max(200, Math.min(Math.max(step, retryAfterMs ?? 0), remainMs));
                        connectAttempts++;
                        connectWaitedMs += backoffMs;
                        attemptLabel = `第 ${connectAttempts} 次重试，累计等待 ${(connectWaitedMs / 1000).toFixed(0)}/${(MAX_CONNECT_WAIT_MS / 1000).toFixed(0)}s`;
                    } else {
                        apiRetries++;
                        backoffMs = Math.min(
                            Math.max(1000 * Math.pow(2, apiRetries - 1), retryAfterMs ?? 0),
                            RETRY_BACKOFF_CAP_MS,
                        );
                        attemptLabel = `第 ${apiRetries}/${MAX_API_RETRIES} 次重试`;
                    }
                    if (!noOutputYet) yield { type: 'text.reset' };
                    const statusHint = (streamErr as any)?.status ? `${(streamErr as any).status} ` : '';
                    const raHint = retryAfterMs != null ? `，遵 Retry-After=${retryAfterMs}ms` : '';
                    console.warn(`⚠️ API 瞬时错误（${statusHint}${streamErr instanceof Error ? streamErr.message : String(streamErr)}），${backoffMs}ms 后${attemptLabel}${raHint}...`);
                    await new Promise<void>((resolve, reject) => {
                        const onAbort = () => { clearTimeout(t); reject(new Error('aborted')); };
                        const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, backoffMs);
                        signal?.addEventListener('abort', onAbort, { once: true });
                    });
                    contentBuf = ""; reasoningBuf = ""; toolCallsBuf.clear(); lastUsage = undefined;
                    chatTrace?.end({ error: streamErr, note: 'api_retry' });
                    continue;
                }
                // ★ 上下文超长降级：API 返回 context_length_exceeded（400）且本轮尚未产出任何内容 → 强制压缩后重试本轮。
                //   缘由：本地 estimateTokens 对代码/JSON 严重低估（CJK 1:1、英文 ÷4.8），常出现"本地没超阈值→不压缩→API 端实际超限 400"。
                //         现有 ensureFitsWindow 只在推理前基于本地估算触发，与 API 实际超长错误解耦——此处补"推理时降级"路径，避免暴力终止。
                //   做法：复用 ensureFitsWindow（keepRecentUnits 砍半，更激进归档旧消息并生成摘要落盘），压缩后重算 inferenceMessages 续推。
                //   最多一次（compactedThisRound）；强制压缩自身若失败（物理熔断/超窗口）会冒泡至外层 catch 优雅收尾。
                if (routed.isContextLengthError(streamErr) && noOutputYet && !compactedThisRound) {
                    console.warn(`⚠️ 上下文超长（API 400 context_length_exceeded），强制压缩后重试本轮推理...`);
                    await ensureFitsWindow({
                        sessionId,
                        messageArr: message,
                        keepRecentUnits: Math.max(1, Math.floor((keepRecentUnits ?? 6) / 2)),
                        compactRatio,
                        modelWindow,
                        // ★ 评审修复 B1（2026-11-23，C2）：必压——API 已实报超长，这里的兜底是最后一次机会；
                        //   无 forceCompact 时判定用 est×1.4+T ≤ 窗口×阈值，真实窗口低于约 13 万 token 的模型
                        //   此判定必然 noop（est 远小于 250K 级本地窗口），重试后再次 400。不补 correctionRatio
                        //   /缓存数据（实测补传仍 noop）——「必压」语义由 forceCompact 承担，与手动压缩同义。
                        forceCompact: true,
                        events,
                        depth,
                        signal,
                        toolsTokens,
                        onUIEvent: ctx.onUIEvent,
                        onAuxUsage: ctx.onAuxUsage,
                    });
                    // ★ M1（缓存塌方治理，2026-11-04）：降级动作落 trace——压缩前/后 est 快照可当场
                    //   回答「API 实报超长时本地估算是多少」（r54 的 180K billed vs 本地估算出入靠它对账）。
                    events({
                        sessionId,
                        eventType: 'llm.contextDowngraded',
                        metadata: {
                            depth, decisionSource: llmDecisionSource, ok: true, round, model,
                            estReal: estimateTokens(withNudgeTail(message, nudgeMsg)) + (toolsTokens ?? 0),
                        },
                        payload: { output: streamErr instanceof Error ? streamErr.message : String(streamErr) },
                    });
                    inferenceMessages = withNudgeTail(message, nudgeMsg);
                    compactedThisRound = true;
                    contentBuf = ""; reasoningBuf = ""; toolCallsBuf.clear(); lastUsage = undefined;
                    chatTrace?.end({ error: streamErr, note: 'context_downgrade' });
                    continue;
                }
                // ★ 视觉自学习降级（零配置多模态）+ #27 借眼睛（2027-01-01 卡 C2）：乐观直发图片 → 端点 400
                //   不支持图片输入 → 按生效模型记住能力 + 自动借眼睛把图转述成文字塞回原消息 → 重试一次。
                //   前提安全不变：该 400 从 provider 的 create() 抛出（流开始前），此刻必然 noOutputYet、
                //   零 chunk 已 yield → 重试对用户完全不可见。折叠语义不变：折叠的是 message 数组槽位
                //   （ctx 契约：引用共享原地修改主循环可见）→ 本 run 后续工具轮不再二次 400；transcript
                //   归档原件（含图）经 appendRelayPart 保留；下一轮 buildContextMessages 经
                //   enforceVisionGate 按缓存 false 折叠历史（转述文本随消息文本存活，卡 B）。
                //   切换逻辑（拍板②）：本轮图全部转 + 历史图取最近 RELAY_MAX 张（无转述的）+ 每 run 封顶
                //   budget.left（写死 5 不设 env）；并发 ≤3；失败分两类（卡 D）：配置类→模型占位防编 +
                //   本会话封锁；调用类→带原因 UI 行，本 run 重试 1 次，会话连败 3 次封锁。
                if (routed.isImageUnsupportedError(streamErr) && noOutputYet && !visionDegradedThisRound) {
                    // ★ 卡 7：effModel 已改函数，能力缓存按模型 id 取当前值
                    learnVisionCapability(effModel(), false);   // 内存同步生效（重试前即见），落盘异步
                    visionDegradedThisRound = true;
                    const relay = visionRelayState ?? createVisionRelayRunState();
                    visionRelayState = relay;
                    const eye = resolveVisionRelayModel(effModel());
                    if (eye && !isSessionRelayBlocked(sessionId)) {
                        const { current, historical } = collectRelayTargets(message, VISION_RELAY_HISTORY_MAX());
                        const targets = [...current, ...historical];
                        if (targets.length > 0) {
                            yield { type: 'vision.relay.start', eye, n: targets.length };
                            console.warn(`🔍 正在借 ${eye} 读图（${targets.length} 张）...`);
                            const t0 = Date.now();
                            const results = await relayImagesPool(
                                targets.map((t) => ({ dataUrl: t.dataUrl, archivePath: t.archivePath })),
                                { eye, memo: relay.memo, budget: relay.budget, signal, onAuxUsage: ctx.onAuxUsage },
                            );
                            // 成功：塞回原消息（内存原地 + transcript 原行更新——转述已算「该消息文本的一部分」，
                            // 后续轮与下一 run 的 enforceVisionGate 按 wire 能力互斥取舍，不重复转述）
                            const succeededIdx: number[] = [];
                            let configFailReason: string | null = null;
                            let callFailReason: string | null = null;
                            results.forEach((r, i) => {
                                if (r.ok) succeededIdx.push(i);
                                else if (r.failKind === 'config' && !configFailReason) configFailReason = r.reason;
                                else if (r.failKind === 'call' && !callFailReason) callFailReason = r.reason;
                            });
                            // 同一消息多图：成功转述按消息分组合并成一段再挂（appendRelayPart 每消息只挂
                            // 一个转述 part——逐张调用会因幂等短路丢掉第 2+ 张的文本）
                            const textsByMsg = new Map<any, string[]>();
                            for (const i of succeededIdx) {
                                const arr = textsByMsg.get(targets[i].msg) ?? [];
                                arr.push((results[i] as any).text);
                                textsByMsg.set(targets[i].msg, arr);
                            }
                            for (const [msg, texts] of textsByMsg) {
                                const withRelay = appendRelayPart(msg, eye, texts.join("\n\n"));
                                if (withRelay !== msg && Array.isArray(msg.content)) {
                                    msg.content = (withRelay as any).content;   // 引用共享：原地写回主循环可见
                                    if (msg.id) void updateMessageContent(sessionId, msg.id, msg.content);   // fire-and-forget
                                }
                            }
                            if (succeededIdx.length > 0) noteRelaySuccess(sessionId);
                            // 失败归类（两类都必须有 UI 行——失败不静默；占位/重试策略按卡 D）
                            if (configFailReason) {
                                noteRelayFailure(sessionId, 'config');
                                events({ sessionId, eventType: 'llm.visionRelay', metadata: { depth, ok: false, failKind: 'config', eye, relayN: targets.length, durationMs: Date.now() - t0, model: effModel() }, payload: { output: configFailReason } });
                                try { ctx.onUIEvent?.({ type: 'vision.relay.failed', failKind: 'config', reason: configFailReason, model: eye }); } catch { /* UI 旁路 */ }
                            } else if (callFailReason) {
                                noteRelayFailure(sessionId, 'call');
                                events({ sessionId, eventType: 'llm.visionRelay', metadata: { depth, ok: false, failKind: 'call', eye, relayN: targets.length, durationMs: Date.now() - t0, model: effModel() }, payload: { output: callFailReason } });
                                try { ctx.onUIEvent?.({ type: 'vision.relay.failed', failKind: 'call', reason: callFailReason, model: eye }); } catch { /* UI 旁路 */ }
                            } else {
                                events({ sessionId, eventType: 'llm.visionRelay', metadata: { depth, ok: true, eye, relayN: targets.length, durationMs: Date.now() - t0, model: effModel() } });
                            }
                        }
                    } else if (!eye) {
                        // 没有可用眼睛（含开关关之外的结构性缺眼睛）：配置类失败——占位防编 + UI 行 + 本会话封锁。
                        // 开关关（DEEP_SEEK_VISION_RELAY=0）时 resolveVisionRelayModel 也回 null——但那是「用户主动
                        // 退出」，行为须与现状逐字节一致：不封锁、不发新 UI 行，只按旧口径折叠。
                        if (isVisionRelayEnabled()) {
                            noteRelayFailure(sessionId, 'config');
                            try { ctx.onUIEvent?.({ type: 'vision.relay.failed', failKind: 'config', reason: `no relay-capable model for ${effModel()}`, model: effModel() }); } catch { /* UI 旁路 */ }
                        }
                    }
                    // 重试 wire：全部 image part 折叠为占位（成功图的转述文本已在 msgText 拼接结果里，
                    // collapseToText 转述优先不再叠加 VISION_DEGRADE_NOTE；历史图无转述的吃占位「图片未送达」）
                    for (let i = 0; i < message.length; i++) {
                        if (isVisionRelayEnabled() && isSessionRelayBlocked(sessionId) && Array.isArray(message[i]?.content) && hasImagePart(message[i].content)) {
                            // 本会话已封锁（配置类/连败）：图的位置放「内容未知不要猜测」占位（防模型编，卡 D）
                            message[i] = { ...message[i], content: collapseToText(message[i], VISION_RELAY_UNKNOWN_NOTE).content };
                        } else {
                            message[i] = collapseToText(message[i], VISION_DEGRADE_NOTE) as Msg;
                        }
                    }
                    inferenceMessages = withNudgeTail(message, nudgeMsg);   // 重算请求视图（nudge ephemeral 副本）
                    events({
                        sessionId,
                        eventType: 'llm.visionDowngraded',
                        metadata: { depth, decisionSource: llmDecisionSource, ok: true, round, model: effModel() },
                        payload: { output: streamErr instanceof Error ? streamErr.message : String(streamErr) },
                    });
                    yield { type: 'vision.downgraded', model: effModel() };
                    console.warn(`⚠️ 模型 ${effModel()} 不支持图片输入（API ${(streamErr as any)?.status ?? '?'}），已自动降级为文本占位并重试（能力已记住，后续消息直接按文本发送）`);
                    contentBuf = ""; reasoningBuf = ""; toolCallsBuf.clear(); lastUsage = undefined;
                    chatTrace?.end({ error: streamErr, note: 'vision_downgrade' });
                    continue;
                }
                // ★ 卡 7（2026-12-31）计划期模型不可用退化：白名单错误（401/402/404/1113）+ 首次尝试
                //   且零 delta（缓冲全空——未向用户推过任何字，重试对用户不可见）→ 退化一次：切回会话模型、
                //   重解析路由厂、缓存记原因码、发 UI 事件 + 回调，清缓冲 continue 重发。429/5xx/瞬时
                //   已在上方 isTransientError 分支走既有重试，到不了这里；已出 delta / 400 请求格式错 /
                //   超长也不退化（各自有既有路径）。
                if (planModelOverride && sessionModel && !planFallbackDegradedThisRound && noOutputYet
                    && routed.isModelUnavailableError?.(streamErr)) {
                    const planModelId = effModel();
                    const reasonCode = reasonCodeOfStatus((streamErr as any)?.status ?? 0, String(errCodeOf(streamErr) ?? ""));
                    setPlanModelFallback(planModelId, reasonCode);   // 进程级缓存：本 run 后续轮预检直接退化
                    console.warn(`⚠️ [计划期模型退化] ${planModelId} 不可用（${reasonCode}），改用会话模型 ${sessionModel} 重发本轮`);
                    try {
                        ctx.onUIEvent?.({ type: 'model.plan_fallback', planModel: planModelId, sessionModel, reasonCode });
                    } catch { /* UI 旁路 */ }
                    onPlanFallback?.({ planModel: planModelId, sessionModel, reasonCode });
                    model = sessionModel;
                    routed = resolveProviderForModel(effModel());
                    planFallbackDegradedThisRound = true;
                    contentBuf = ""; reasoningBuf = ""; toolCallsBuf.clear(); lastUsage = undefined;
                    chatTrace?.end({ error: streamErr, note: 'plan_model_fallback' });
                    continue;
                }
                chatTrace?.end({ error: streamErr });
                throw streamErr; // 重试耗尽 / 已有部分输出 / 非 idle/超长 错误 → 交外层 catch 优雅收尾
            }
        }
        if (signal?.aborted) {
            // ★ 中止落盘：仅有文本、无半截 tool_call 时，把用户已看到的 partial assistant 文本落盘，
            //   恢复会话后仍可见；若有半截 tool_call（不可保留半工具），整体丢弃。
            if (contentBuf && toolCallsBuf.size === 0) {
                message.push({ role: 'assistant', content: contentBuf });
                // ★ 评审修复 B5（2026-11-23）：中止落盘的返回值此前被丢弃——appendMessage 吞错返回布尔，
                //   false = partial 文本只在内存 message 里、transcript 未持久化（恢复后不可见且无痕），补告警。
                const persisted = await appendMessage({ sessionId, role: 'assistant', content: contentBuf });
                if (!persisted) console.warn('⚠️ [streamInference] 中止落盘失败：partial 文本未写入 transcript（恢复后不可见）');
            }
            return { kind: 'aborted', partialText: contentBuf };
        }

        // 流式拼接出 assistantMessage（委托 provider 构造厂商特定 wire 格式）。
        // ★ reasoning_content 落盘：思考增量拼进 assistantMessage 供 UI 思考展示 / recall 归档召回；
        //   provider.buildAssistantMessage 内统一挂载，本处不再手工列举字段名（杜绝漏挂的回归点）。
        //   API 回传侧由 provider 出口的 stripHistoricalReasoning 统一剥离（2026-09-10 探针证实
        //   DeepSeek 不强制回传——官方「必须完整回传否则 400」口径比服务端实际校验严格，剥历史省 ~25%）。
        const toolCallsArr = toolCallsBuf.size > 0
            ? Array.from(toolCallsBuf.entries())
                .sort((a, b) => a[0] - b[0])
                .map(([idx, tc]) => ({ id: tc.id ?? `call_${round}_${idx}`, type: tc.type || 'function', function: tc.function }))
            : undefined;
        assistantMessage = routed.buildAssistantMessage({
            content: contentBuf || null,
            reasoning: reasoningBuf || undefined,
            toolCalls: toolCallsArr,
        });

        events({
            sessionId,
            eventType: 'llm.response',
            // ★ emptyStream 标记：0 内容 0 usage 的退化完成（重试耗尽仍空）——修复前该形态记 ok:true
            //   无任何异常痕迹（0d245bd0 取证时 trace 里完全看不出 round 13 是空流），此处如实回报。
            metadata: { depth, decisionSource: llmDecisionSource, ok: true, durationMs: performance.now() - startTime, round, model,
                ...(!contentBuf && toolCallsBuf.size === 0 && !lastUsage ? { emptyStream: true } : {}) },
            usage: {
                prompt_tokens: lastUsage?.prompt_tokens,
                completion_tokens: lastUsage?.completion_tokens,
                total_tokens: lastUsage?.total_tokens,
                prompt_cache_hit_tokens: lastUsage?.cached_tokens,
                prompt_cache_miss_tokens: (lastUsage?.prompt_tokens || 0) - (lastUsage?.cached_tokens || 0),
            },
            payload: { input: msgText(message[message.length - 1].content) },   // ★ 多模态：trace 只记文本视图
        });
        // ★ 带出本轮真实 usage（prompt_tokens/cached_tokens）：供 runAgent 维护「估算校准系数」
        //   （修正 estimateTokens 对代码/CJK 的系统性低估）与「缓存命中率」（缓存感知压缩决策）。
        //   仅 completed 路径有；aborted/error 不带，调用方按 undefined 处理（回落保守默认）。
        return { kind: 'completed', assistantMessage, usage: lastUsage };
    } catch (error) {
        // 异常路径中止（如退避 sleep 被 abort reject）：不落盘 partial，主循环用 lastContent 收尾
        if (signal?.aborted) {
            return { kind: 'aborted', partialText: '' };
        }
        const err = error instanceof Error ? error : new Error(String(error));
        // ★ 连接级 / 流中断错误透传真实原因（2026-12-09 代理关闭实证 + 2026-12-14 流中断实证）：
        //   openai v6 把建立阶段的 fetch 失败包成 APIConnectionError（message 恒为 "Connection error."）；
        //   响应体传输中途被掐断则抛裸 `TypeError: terminated`（undici，message 就是 "terminated"）。
        //   两者的根因（connect ECONNREFUSED 127.0.0.1:7897 / other side closed）都在 cause 链底（须走链取根）。
        //   不透传时 trace/stderr/上屏 final 全是干巴巴的 "Connection error." / "terminated"，用户无从判断
        //   是代理/网络/DNS 哪层断了。rootMsg 与自身 message 相同时不重复拼接。
        if (/^(Connection error\.|Request timed out\.|terminated)/i.test(err.message)) {
            let root: any = (error as any)?.cause;
            for (let i = 0; i < 4 && root?.cause; i++) root = root.cause;   // 链深封顶防环
            const rootMsg = root instanceof Error ? root.message : typeof root?.message === 'string' ? root.message : undefined;
            if (rootMsg && rootMsg !== err.message) err.message = `${err.message}（${rootMsg}）`;
        }
        events({
            sessionId,
            eventType: 'llm.error',
            metadata: {
                depth, decisionSource: llmDecisionSource, ok: false, durationMs: performance.now() - startTime, attempt: round,
                // ★ 消息形状指纹（2026-12-25「压缩完不干活」取证）：400 类端点拒绝需要知道请求里每条消息的
                //   形状（role/tool_calls 配对 id/内容形态与长度/扩展字段）才能定位毒消息——离线用盘上数据
                //   重建全 200、活对象才 400 的教训：没有形状指纹就没有地面真值，只能整段黑盒猜。
                msgShape: (message as any[]).map((m: any) => {
                    const tc = Array.isArray(m?.tool_calls) ? `+tc[${m.tool_calls.map((c: any) => c?.id ?? '?').join(',')}]` : '';
                    const tid = m?.tool_call_id ? `(${m.tool_call_id})` : '';
                    const c = m?.content;
                    const cs = Array.isArray(c) ? `parts[${c.map((p: any) => p?.type ?? '?').join(',')}]`
                        : typeof c === 'string' ? `str${c.length}`
                        : c == null ? 'null' : typeof c;
                    const extra = Object.keys(m ?? {}).filter(k => !['role', 'content', 'tool_calls', 'tool_call_id'].includes(k)).join('/');
                    return `${m?.role}${tc}${tid}:${cs}${extra ? `!${extra}` : ''}`;
                }).join(' | ').slice(0, 1600),
            },
            payload: { input: msgText(message[message.length - 1].content), output: err.message },   // ★ 多模态：文本视图
        });
        // ★ Sentry Agent Tracing（挑战赛集成，默认关闭）：推理失败上报 Sentry Issues（带轮次/会话上下文）；
        //   重试耗尽后的最终失败才走到这里（重试中的中间失败不重复上报）。
        captureAgentError(err, { stage: 'llm', round, sessionId, depth });
        console.error(`❌ 推理失败（round ${round}）：${err.message}`);
        return { kind: 'error', error: err };
    }
};
