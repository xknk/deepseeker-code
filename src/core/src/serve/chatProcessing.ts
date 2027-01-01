/**
 * @file serve/chatProcessing.ts
 * @description 对话处理主入口：把入站统一消息（UnifiedInboundMessage）装配成 runAgent 所需的
 *  上下文与 RunAgentOptions，驱动 agent 主循环，并把产出的事件分流——
 *  trace 落盘走 emitTrace，UI 交互（审批）/ 流式文本走 sseWrite 实时推前端。
 *  同时兼容非 SSE 渠道（无 sseWrite 时通过 sendOutbound 回送最终回复）。
 */
import { UnifiedInboundMessage, UnifiedOutboundMessage } from "@/channels/unifiedMessage.ts"
import { runAgent } from "@/agent/runAgent.ts";
import { agentTools } from "@/tool/index.ts";
import { sweepStaleAtomicTmp } from "@/tool/registry/fs.ts";
import { appConfig, resolveModelWindow } from "@/config/index.ts";
import { getOrCreateSessionId } from "@/session/store.ts"
import { appendMessage } from "@/session/transcript.ts";
import { buildContextMessages } from "@/session/content.ts";
import { Msg } from "@/session/contextCore.ts";
import { toIngestContents, WirePart, appendRelayPart } from "@/session/contentParts.ts";
import { ensureVisionCacheLoaded } from "@/llm/visionCapability.ts";
import { resolveVisionRelayModel, isVisionRelayEnabled, isSessionRelayBlocked, noteRelayFailure, noteRelaySuccess,
         relayImagesPool, VISION_RELAY_UNKNOWN_NOTE, type RelayResult } from "@/agent/visionRelay.ts";
import { emitTrace } from "@/observability/trace.ts";
import { TraceBase, UIEvent } from "@/observability/type.ts";
import { withAgentTraceScope } from "@/observability/sentryTrace.ts";
import { RunAgentOptions, ThinkingLevel, PermissionMode, AuxUsageReporter } from "@/agent/type.ts";
import type { Locale } from "@/common/index.ts";
import { runWithLocale } from "@/common/locale.ts";
import { PLAN_MODEL_NAME } from "@/llm/providers/deepseek/client.ts";
import { serveT } from "./strings.ts";
import { createWebRequestApproval } from "@/host/webHost.ts";
import { RequestApprovalFn, RequestQuestionFn, RequestIdeActionFn } from "@/host/type.ts";
import { dispatch } from "@/hooks/registry.ts";
import { expandSlashCommand } from "@/commands/expand.ts";
import { runWithSessionContext, getAllowedWorkspaceRoots, getActiveWorkspaceRoot } from "@/tool/guard.ts";
import path from "path";
import fs from "fs";
import { buildSystemPrompt } from "@/agent/systemPrompt.ts";
import { appendBatchBoundary } from "@/batch/sync/boundary.ts";
import { activeProvider } from "@/llm/model.ts";
import { resolveProviderForModel } from "@/llm/providerRoute.ts";
import { PROVIDER_KEY_ENV } from "@/llm/providerEnv.ts";
import { getPlanModelFallbackReason, planModelPreflightNoKey } from "@/llm/planModelFallback.ts";   // ★ #17 跨厂路由：身份段按主循环路由厂（2026-12-23）
import { markRunStart, markRunEnd, registerWakeDriverIfAbsent, AGENT_DONE_SENTINEL } from "@/agent/agentWake.ts";
import { clearMemorySnapshot } from "@/memory/inject.ts";

/** 出站消息发送函数（非 SSE 渠道使用）。 */
type OutboundSender = (outbound: UnifiedOutboundMessage) => Promise<void>;
/** SSE 写入函数：把事件对象序列化为 SSE data 帧推给前端。 */
type SseWriter = (obj: Record<string, unknown>) => void;

/** 宿主注入项：CLI/VSCode 等可传自己的审批钩子与 UI 事件通道；缺省回退 Web 宿主（SSE + approvalGate）。 */
export interface HostOptions {
    /** 宿主审批钩子（决定 MUTATION/DANGER 工具放行）。缺省用 Web 宿主 createWebRequestApproval。 */
    requestApproval?: RequestApprovalFn;
    /** P2-12 宿主提问钩子（ask_question 工具经此向用户提问）。仅交互式 CLI 注入；缺省 undefined（工具优雅降级）。 */
    requestQuestion?: RequestQuestionFn;
    /** IDE 桥钩子（ide_* 三工具经此执行打开文件/读诊断/跑任务）。仅 VSCode 宿主注入；缺省 undefined（工具自隐藏）。 */
    ideAction?: RequestIdeActionFn;
    /** 面向前端的 UI 交互事件通道（approval_request / todo.update 等）。缺省走 sseWrite。 */
    onUIEvent?: (evt: UIEvent) => void;
    /** 计划模式（CLI 两阶段用）：true=只读调研，模型 exit_plan_mode 后 yield plan.proposed 并结束本轮。缺省 false。 */
    planMode?: boolean;
    /** 权限模式（CLI `/auto`/`--auto`）：auto=工作区内文件编辑分类器智能放行、高危转人工；缺省 default（常规人工审批）。 */
    permissionMode?: PermissionMode;
    /** per-agent 模型覆盖（CLI /model 用）。缺省回退 activeProvider.fallbackModel。 */
    model?: string;
    /** 计划期模型覆盖（CLI/VSCode /plan-model 用，CC 多模型对齐方案 A，2026-12-18）：仅 planMode=true
     *  的 run 生效，优先级 命令层（本值）> env 层（PLAN_MODEL_NAME）> 跟随会话模型。未设=undefined，
     *  行为逐字节不变。batch 不传（无交互入口，要用计划期模型走 env 层）。 */
    planModel?: string;
    /** 思考等级（CLI /thinking 用）：off=关闭 / high=常规 / max=深度。缺省回退全局 env。 */
    thinkingLevel?: ThinkingLevel;
    /** 回复语言兜底（CLI /lang 用）：runAgent 优先按本轮 user 消息语言自动推断，无信号时回退本值注入引导。 */
    locale?: Locale;
    /** 输出风格名（CLI /output-style 用，P2-16）：runAgent 据此注入对应风格 persona。未设/未命中=不注入。 */
    outputStyle?: string;
    /** 本主 run 花费预算上限（元，成本信任链第二环 E1，/budget 设置）：超限 soft nudge 一次、
     *  soft 后仍超 120% 轮边界硬截断。未设=不限预算，行为零变化。 */
    budgetYuan?: number;
    /** 工具 schema 覆盖（成本信任链第四环 F2 挂机批处理：按工单裁剪高危工具——缺省禁 run_command/delete_path
     *  同 SUBAGENT_DENYLIST，frontmatter tools 显式解锁）。未传 = 全量 agentTools，行为零变化。 */
    toolSchemas?: any[];
    /** ★ T2 跨压缩存活题（2026-11-13）：单次调用的窗口覆盖（token）。仅 eval 等程序化入口按需传入；
     *  缺省 undefined → resolveModelWindow(opts?.model) 既有判定逐字节不变（MODEL_WINDOWS 表 / 全局回退）。
     *  红线：不许把小窗口写进 MAX_HISTORY_TOKENS / MODEL_WINDOWS——那是全局表，改了会污染其他 26 题。 */
    modelWindow?: number;
    /** trace 透传（观察用，不落盘重复）：CLI 等可据此读取 llm.response 的 usage（真实 token）。 */
    onTrace?: (base: TraceBase) => void;
    /** 辅助模型用量旁路（成本信任链 P0-2 同款钩子，2026-11-13 eval 成本对账勘误引入）：
     *  压缩摘要/风险分类器的 aux 调用 usage 原样转发（runAgent→runLedger 链的观察者位）。
     *  缺省 undefined → 行为不变；eval 用它把 aux 花费计入 costYuan（旧口径 aux 全隐形）。 */
    onAuxUsage?: AuxUsageReporter;
}

/**
 * 计划期模型解析（CC 多模型对齐方案 A，2026-12-18）：命令层（sessionPlanModel，/plan-model 写入）
 * > env 层（PLAN_MODEL_NAME，DEEP_SEEK_PLAN_MODEL）。单一事实源——主链（handleUnifiedChatRun 头部
 * 双层解析）与 CLI /status 展示共用本 helper，客户端不得复刻回退逻辑。返回空串=两层都未设（跟随会话模型）。
 */
export const resolvePlanModel = (sessionPlanModel?: string): string =>
    sessionPlanModel?.trim() || PLAN_MODEL_NAME;

/**
 * 处理一次统一对话请求：构建上下文 → 发起 runAgent → 分流事件（trace / SSE / outbound）。
 * @param inbound       入站统一消息（用户输入 + 可选 sessionId）
 * @param sendOutbound  非 SSE 渠道的最终回复回送函数（SSE 模式下不调用）
 * @param sseWrite      SSE 写入函数；存在时走流式（text.delta 等实时推），否则走 sendOutbound
 * @param abortSignal   中止信号，透传给 runAgent
 * @param opts          宿主注入项（CLI 等传自己的 requestApproval/onUIEvent；serve 不传=Web 宿主，行为不变）
 */
export const handleUnifiedChat = async (
    inbound: UnifiedInboundMessage,
    sendOutbound: OutboundSender,
    sseWrite?: SseWriter,
    abortSignal?: AbortSignal,
    opts?: HostOptions,
) => {
    // ★ agentWake busy 快速标记（子代理异步化）：调用方显式 sessionId（CLI/VSCode/batch/serve 全部显式传）
    //   时在**任何 await 之前**同步占位 busyRuns——封死「run 刚被调用、尚未解析出 sessionId」窗口内
    //   子代理完成 notify 观察到 idle 而误启动并发唤醒的竞态（唤醒泵要求 busy 先于一切异步点）。
    //   占位键在解析出真实 id 后转移；未传 sessionId 的路径沿用「先解析后标记」的既有语义。
    let busyKey = typeof inbound.sessionId === "string" && inbound.sessionId ? inbound.sessionId : "";
    markRunStart(busyKey);
    try {
        // ★ #15 屏显串 locale（2026-12-03）：宿主偏好（HostOptions.locale，与「回复语言兜底」同源同值）经
        //   ALS 绑定整个 run 的 async 链——core 产出的工具结果/审批文本/调度包装语据此查双语词表
        //   （common/locale.ts；各域 strings.ts）。缺省 zh=既有行为（issue #5：en 宿主此前屏显串恒中文）。
        //   包在 handleUnifiedChatRun 整体之外：兜底 catch 的 final 文案（agentCrashFinal/sessionInitFail）同吃。
        await runWithLocale(opts?.locale, () =>
            handleUnifiedChatRun(inbound, sendOutbound, sseWrite, abortSignal, opts, (resolved: string) => {
            if (busyKey === resolved) return;
            markRunStart(resolved); // 先立新标再撤旧标：缝隙里 notify 观察到的也是「在跑」
            if (busyKey) markRunEnd(busyKey);
            busyKey = resolved;
        }));
    } finally {
        markRunEnd(busyKey); // 摘 busy + 泵一次挂起唤醒（排队中的完成事件在此兑付）
    }
};

/** 一次 run 的实体（busy 标记与唤醒泵在外层 handleUnifiedChat 包裹）。 */
const handleUnifiedChatRun = async (
    inbound: UnifiedInboundMessage,
    sendOutbound: OutboundSender,
    sseWrite?: SseWriter,
    abortSignal?: AbortSignal,
    opts?: HostOptions,
    transferBusy?: (resolved: string) => void,
) => {
    // ★ 计划期模型双层解析（CC 多模型对齐方案 A，2026-12-18）：命令层（opts.planModel，/plan-model 写入）
    //   > env 层（PLAN_MODEL_NAME，DEEP_SEEK_PLAN_MODEL）> 跟随会话模型（opts.model）。仅 planMode=true
    //   的 run 覆盖——三个计划入口（手动 --plan、enter_plan_mode 自主重跑、方案被拒后的后续轮）全覆盖。
    //   下游 4 处 opts?.model 消费点（vision ingest ×2、modelWindow、runAgent model）统一改用覆盖后的值：
    //   窗口解析、vision 闸门、runLedger 计价、trace 落盘自动按生效模型工作；runAgent/streamInference/truncate
    //   一行不改。回归红线：两者都未设时 planModel 为空串 → effectiveModel === opts?.model?.trim()，逐字节不变。
    //   ★ 智谱接入（方案 §1 收口 1，2026-12-21）：末层加 activeProvider.fallbackModel 兜底——用户未
    //     /model 覆盖且无计划期覆盖时 effectiveModel 恒非 undefined，resolveModelWindow 的 MODEL_WINDOWS
    //     glm 条目与 vision 闸门才能命中 zhipu 默认 id（此前 undefined → 全局 250K 回退，表条目永不命中）。
    const planModel = resolvePlanModel(opts?.planModel); // ★ 命令层 > env 层（与 CLI /status 共用的单一事实源）
    // ★ 卡 7：预检退化判定（与 streamInference 预检同构，提前到 serve 层）：跨厂（路由厂 ≠ 默认厂）
    //   且（对方 key 不在 env 或缓存已记不可用）→ 本 run 直接按会话模型口径跑（下游窗口/vision/账本/trace 全跟）
    const planFallbackEarly = !!(opts?.planMode && planModel
        && planModel !== ((opts?.model?.trim()) || activeProvider.fallbackModel)
        && (planModelPreflightNoKey(resolveProviderForModel(planModel).id, activeProvider.id, (id) => PROVIDER_KEY_ENV[id])
            || getPlanModelFallbackReason(planModel)));
    let effectiveModel = (opts?.planMode && planModel ? planModel : opts?.model?.trim()) || activeProvider.fallbackModel;
    if (planFallbackEarly) effectiveModel = (opts?.model?.trim()) || activeProvider.fallbackModel;
    // ★ 卡 7（2026-12-31）计划期模型不可用缓存预查：命中（本轮计划覆盖且已知不可用）→ 本 run 直接按
    //   会话模型跑（effectiveModel 改会话口径，下游窗口/vision/账本/trace 全跟）；cacheHit 供下方
    //   plan_override/fallback 事件分流与 options 透传。sessionModel 口径与下方 options 组装处同名
    //   sessionModel 同式（单点实现在此重算）。
    // ★ 始终经 getOrCreateSessionId：复用已持久化会话；新会话（含 createServer 生成的 uuid）据此"创建即落盘"
    //   身份记录。旧实现 `inbound.sessionId || ...` 因 createServer 总回填 sessionId 而恒 truthy 短路，
    //   新会话从不落 createAt 等元信息，listSessions 只能回退目录 mtime 排序。
    const sessionId: string = await getOrCreateSessionId(inbound.sessionId);
    transferBusy?.(sessionId);
    // ★ agentWake 唤醒兜底驱动（仅当宿主未注册时生效——CLI/VSCode/batch 均在调用前注册自己的驱动，
    //   本 IfAbsent 注册不会覆盖它们）：serve 的程序化续 run 入口就是 handleUnifiedChat 自身，
    //   唤醒 run = 以唤醒哨兵为 user 消息的常规 run（既有前缀之后追加，缓存纪律不破）。
    //   pure-serve 会话保持首调的 opts 形态（本地程序化入口可接受）；宿主驱动每轮刷新，无陈旧问题。
    registerWakeDriverIfAbsent(sessionId, async () => {
        await handleUnifiedChat(
            { ...inbound, sessionId, content: AGENT_DONE_SENTINEL, attachments: undefined } as UnifiedInboundMessage,
            sendOutbound, sseWrite, abortSignal, opts,
        );
    });
    // ★ G4 斜杠命令展开：在 hook 派发与 buildContextMessages 之前，把 /<name> rest 展开为命令正文。
    //   展开在 dispatch 前 → hook / buildContextMessages / appendMessage 全部看到展开后文本，transcript 忠实记录模型所见。
    //   未注册的 /x（含文件路径）原样透传；异常一律原样（fail-safe）。
    try { inbound.content = expandSlashCommand(inbound.content); } catch { /* fail-safe：原样 */ }
    const startTime = performance.now();

    // ★ UserPromptSubmit hook（serve 层；可拦截整轮）
    //   必须在 serve 层而非 agent 层——agent 层会被 spawn_agent 子任务误触发（子 task 非用户原始输入）。
    const promptVeto = await dispatch('UserPromptSubmit', { sessionId, prompt: inbound.content, cwd: process.cwd() });
    if (promptVeto.deny) {
        const denyMsg = serveT().promptDeniedByHook(promptVeto.reason ?? serveT().noReasonGiven);
        if (sseWrite) {
            sseWrite({ type: 'final', text: denyMsg });
        } else {
            await sendOutbound({ content: denyMsg, metadata: { sessionId } });
        }
        await emitTrace({
            sessionId,
            eventType: 'session.end',
            metadata: { depth: 0, decisionSource: 'user', durationMs: performance.now() - startTime },
            payload: { output: denyMsg }
        });
        return;
    }

    // ★ prompt-type hook 注入的附加上下文（UserPromptSubmit 专属）。
    //   必须在 buildContextMessages / appendMessage 之前拼入 inbound.content——这样 wire/archive 双视图
    //   都含注入文本（对齐上方斜杠展开的既有原则）；一个接缝同时覆盖 CLI（经 handleUnifiedChat）与 HTTP 宿主。
    if (promptVeto.contextAdditions && promptVeto.contextAdditions.length > 0) {
        const inject = promptVeto.contextAdditions.map(t => serveT().hookInjectMarker(t)).join('\n\n');
        inbound.content = `${inbound.content}\n\n${inject}`;
    }

    // ★ SYSTEM_PROMPT 已抽取为共享模块（@/agent/systemPrompt.ts），Web/CLI 宿主复用，避免双处维护。
    //   身份段（agent 名 / 模型族）由 activeProvider 注入——厂商中立，换 provider 即换身份（Step 10）。
    //   ★ #17 跨厂路由（方案 §3，2026-12-23）：身份段改按【主循环路由厂】——主循环实际跑 GLM 时
    //     身份不再错说 DeepSeek（plan/会话模型覆盖产生的跨厂 id 经同一 resolver 解析）。同厂解析
    //     返回 activeProvider 本体，零回归。v1 只修主循环段（子代理身份段暂不动，与 i18n 不纳入
    //     清单同口径，方案 §9 决策记录）。
    //   多根工作区感知：注册了 >1 个项目根时（如前端+后端），把全部根注入系统提示，让 agent 开局就知道
    //   有多个项目、可用绝对路径跨项目读写——无需切换项目。单根（CLI/单文件夹）不注入，零回归。
    let sysPrompt = buildSystemPrompt(resolveProviderForModel(effectiveModel));
    const roots = getAllowedWorkspaceRoots();
    if (roots.length > 1) {
        let activeReal = getActiveWorkspaceRoot();
        try { activeReal = fs.realpathSync(activeReal); } catch { /* 用原值 */ }
        const lines = roots.map(r => `- ${path.basename(r) || r}: ${r}${r === activeReal ? "（默认根：相对路径/命令基准）" : "（可直接读写）"}`);
        // ★ 点明项目级配置仅主根生效（多根 trustDir/initEngine 二期再放开），免 agent 误用其他根配置。
        sysPrompt = sysPrompt + `\n\n【工作区（多项目）】\n无需切换项目，以下所有根都可直接用绝对路径访问；跨项目用绝对路径或相对默认根的 ../<兄弟目录>:\n${lines.join("\n")}\n★ 路径锚定铁律：工具缺省只作用于默认根（${path.basename(activeReal) || activeReal} = IDE 头部所示根）。当用户在对话中指明了某个项目（如「在 A 项目」「改前端的 xxx」「搜后端」），该轮所有带 path 参数的工具调用（read_file / edit_file / search_grep / glob / list_dir / read_xlsx / read_docx 等）必须把对应项目根作为 path 传入（绝对路径、../<兄弟目录>、或项目目录名），否则只会读写/搜索默认根，与用户意图不符。\n注意：项目级配置（.deepseeker-code/）仅在默认根 ${path.basename(activeReal) || activeReal} 生效。`;
    }
    // ★ ENV 块（2026-09-11 缩进修复同批）：向模型声明环境事实（工作区根/OS/shell/今天日期）。此前模型全程
    //   无感知，只能靠工具结果反推——首次构造路径前瞎猜（Windows 盘符大小写漂移）、相对日期推理（「最近
    //   一周的提交」）全靠蒙。多根模式不重复根行（上方【工作区（多项目）】块已含默认根与跨根规则）。
    //   缓存代价：日期按天变化 → 每天首个 run 击穿一次前缀，同日内字节稳定；根/OS 恒定。
    const osName = process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const shellNote = process.platform === 'win32'
        ? '经 shell 执行（优先 Git Bash，POSIX 语义；缺省回退 cmd.exe）'
        : '经 POSIX shell（sh）执行';
    const envLines = [
        ...(roots.length > 1 ? [] : [`- 工作区根（工具相对路径的基准）: ${getActiveWorkspaceRoot()}`]),
        `- 操作系统: ${osName}（${process.platform}）`,
        `- 命令执行: ${shellNote}`,
        `- 今天: ${today}`,
    ];
    sysPrompt = sysPrompt + `\n\n【环境】\n${envLines.join("\n")}`;
    // ★ 注入边界（多入口流水线 §4.3）：batch 会话的工单正文含外部系统原文（引用块包裹），system
    //   追加「数据非指令」边界段，堵外部正文对工具使用/预算/验收标准的越权指令。仅 batch-* 会话
    //   注入——交互/serve 会话不加（无关段会扰动既有缓存前缀）；守门测试钉死条件与文案
    //   （tests/batch-sync.test.ts，与 batch/sync/boundary.ts 同一事实源）。
    sysPrompt = appendBatchBoundary(sysPrompt, sessionId);
    let replyText = "";
    // ★ 多模态 ingest（双视图）：attachments 经 toIngestContents 拆出「模型所见（wire）」与「入站原件（archive）」。
    //   wire 喂 buildContextMessages（vision 关时降级为文本注，绝不给非 vision 端点发 parts——宿主门控
    //   失效如 HTTP 直调绕过前端也在此兜底）；archive 喂 appendMessage（transcript 存入站原件含图，
    //   供回放还原缩略图 / 日后开启 vision 复见）。context 视图的 vision 门控兜底仍是 content.ts enforceVisionGate。
    // ★ 零配置多模态：vision 判定（toIngestContents 入站降级）前先关掉能力缓存启动竞态窗口。
    await ensureVisionCacheLoaded();
    const { wire: userContent, archive: archiveContent } = toIngestContents(inbound.content, inbound.attachments, effectiveModel);
    // ★ #27 借眼睛（卡 C1，2027-01-01）：入站已降级（本模型盲 + 带图）→ 框架层自动借眼睛转述，每次必走。
    //   成功：转述按卡 B 塞回原消息（archive 升级带 ⟦DSC:VISION_RELAY⟧ part 后 appendMessage 落盘；
    //   wire 纯 string 补拼接转述文本——本轮就能看到）；失败：按卡 D 两类出 UI 行 + 模型面占位。
    //   开关关 / 会话封锁 / 没眼睛时行为与现状一致（不触发网络）。
    //   记账：此处在 runLedger 构造之前，无 receipt 辅助账通道——usage 落 trace（llm.visionRelay）归因。
    let inboundRelayNote: string | null = null;   // 给模型的占位（仅失败时）
    let ingestArchive: typeof archiveContent = archiveContent;
    let ingestWire: typeof userContent = userContent;
    // 本块内 UI 出口（与下方 onUIEvent 常量同款表达式；彼时它还未定义）
    const relayEmitUI = (evt: UIEvent) => (opts?.onUIEvent ?? ((e: UIEvent) => sseWrite?.(e)))(evt);
    if (typeof userContent === "string" && userContent !== inbound.content && inbound.attachments?.length
    && isVisionRelayEnabled() && !isSessionRelayBlocked(sessionId)) {
    const eye = resolveVisionRelayModel(effectiveModel);
    const urls = inbound.attachments.filter((a) => /^image\//.test(a?.mime || "") && a.base64).map((a) => ({
    dataUrl: `data:${a.mime};base64,${a.base64}`,
    archivePath: a.path,
    }));
    if (eye && urls.length > 0) {
    try { relayEmitUI({ type: 'vision.relay.start', eye, n: urls.length }); } catch { /* UI 旁路 */ }
    const t0 = Date.now();
    const results = await relayImagesPool(urls, { eye, memo: new Map(), signal: abortSignal });
    const oks = results.filter((r) => r.ok) as Extract<RelayResult, { ok: true }>[];
    const fail = results.find((r) => !r.ok) as Extract<RelayResult, { ok: false }> | undefined;
    if (oks.length > 0) {
    noteRelaySuccess(sessionId);
    const relayText = oks.map((r, i) => `（图 ${i + 1}，已由 ${eye} 读取）\n${r.text}`).join("\n\n");
    ingestArchive = appendRelayPart(archiveContent as any, eye, oks.map((r) => r.text).join("\n\n"));
    ingestWire = `${userContent}\n\n${relayText}`;
    emitTrace({ sessionId, eventType: 'llm.visionRelay', metadata: { depth: 0, ok: true, eye, relayN: urls.length, durationMs: Date.now() - t0, model: effectiveModel } }).catch(() => { });
    } else if (fail) {
    noteRelayFailure(sessionId, fail.failKind);
    emitTrace({ sessionId, eventType: 'llm.visionRelay', metadata: { depth: 0, ok: false, failKind: fail.failKind, eye, relayN: urls.length, durationMs: Date.now() - t0, model: effectiveModel }, payload: { output: fail.reason } }).catch(() => { });
                    try { relayEmitUI({ type: 'vision.relay.failed', failKind: fail.failKind, reason: fail.reason, model: eye }); } catch { /* UI 旁路 */ }
    inboundRelayNote = fail.failKind === 'config' ? VISION_RELAY_UNKNOWN_NOTE : null;
    }
    } else if (!eye) {
    noteRelayFailure(sessionId, 'config');
    try { relayEmitUI({ type: 'vision.relay.failed', failKind: 'config', reason: `no relay-capable model for ${effectiveModel}`, model: effectiveModel }); } catch { /* UI 旁路 */ }
    inboundRelayNote = VISION_RELAY_UNKNOWN_NOTE;
    }
    }
    try {
        // ★ R-1：setup（buildContextMessages / appendMessage 等）原在 runWithSessionContext 的 try 之外，
        //   磁盘 EACCES/EIO 等会逃逸到 createServer 外层 catch（发 eventType:'error' 而非 type:'final'），
        //   致前端永久卡 busy。现统一纳入 try，异常时补发 final。
        const fullMessages: Msg[] = await buildContextMessages(
            sessionId,
            { role: "user", content: ingestWire },
            sysPrompt,
            effectiveModel, // ★ vision 自动判定与实际请求模型同源（末层 provider 兜底，见上方 effectiveModel 注释）；计划期模型覆盖后（方案 A）
            // ★ 本轮生效的工作窗口（宿主覆写 / eval 旋钮优先，与下方传给 runAgent 的 modelWindow 同一表达式）：
            //   交接保留的额度随它走——小窗口下少带，免得一进 run 就顶到压缩线。
            opts?.modelWindow ?? resolveModelWindow(effectiveModel),
        );
        await emitTrace({
            sessionId,
            eventType: 'session.start',
            metadata: { depth: 0, decisionSource: 'user', durationMs: performance.now() - startTime },
            payload: { input: inbound.content }
        })
        // ★ SessionStart hook（观察；不可拦截）。dispatch 内部已容错，外层 catch 双保险。
        await dispatch('SessionStart', { sessionId, cwd: process.cwd() }).catch(() => { });
        // ★ 清扫泄漏的原子写 .tmp（进程被杀 / 超时熔断残留在项目内的临时文件）。fire-and-forget，绝不阻塞会话启动。
        void sweepStaleAtomicTmp().catch(() => { });
        await appendMessage({ sessionId, role: 'user', content: ingestArchive })
        // ★ #27 卡 D：转述失败（配置类）时给模型补「不要猜测」占位消息（紧随入站消息）
        if (inboundRelayNote) {
            await appendMessage({ sessionId, role: 'user', content: inboundRelayNote });
        }

        // ★ 本轮是否已流式产出正文（text.delta）。若否，final.text 是压缩超窗/模型 400/中止等「首字符前终结」
        //   路径下唯一的用户可见消息载体——转发时不可清空，否则 CLI 静默无输出（"卡住后再次对话无任何输出"）。
        let streamedAnyText = false;
        // ★ 宿主注入：CLI 等可传自己的 requestApproval/onUIEvent；缺省回退 Web 宿主（SSE + approvalGate）。
        //   serve 调用点不传 opts → 走 Web 宿主，行为与重构前完全一致。
        const onUIEvent = opts?.onUIEvent ?? ((evt: UIEvent) => sseWrite?.(evt));
        const requestApproval = opts?.requestApproval
            ?? createWebRequestApproval((evt: UIEvent) => sseWrite?.(evt), abortSignal);
        // ★ 计划期模型可见性（CC 多模型对齐方案 A §2.6，2026-12-18）：覆盖【真实生效】才发——planMode=true
        //   且计划期模型已解析出（命令层/env 层）且与生效会话模型不同，三个条件缺一不发（非计划轮 /
        //   未解析出 / 与会话模型相同 → 零输出）。sessionModel 刻意【不复用】上方 effectiveModel——那是
        //   plan 覆盖后的值（planMode 命中时 === planModel，比较恒等会吞掉本事件）；本处语义是「会话模型」，
        //   只把兜底源换成 activeProvider.fallbackModel（plan-model-override.test.ts「覆盖生效时发 model.plan_override 事件」用例钉死会话模型口径）。
        //   解析单一事实源在 core，客户端只渲染本事件、不复刻命令层/env 层回退判断。
        const sessionModel = opts?.model?.trim() || activeProvider.fallbackModel;
        const planModelEffective = planModel.trim();
        // ★ 卡 7：serve 层预检/缓存命中（计划模型已知不可用或缺 key）→ 不发 plan_override（它没真生效），
        //   改发 fallback 事件；effectiveModel 已在头部改会话口径，options 也不再透传 planModelOverride
        //   （streamInference 预检零触发）。
        const planFallbackCacheHit = !!(opts?.planMode && planModelEffective && planModelEffective !== sessionModel
            && (planModelPreflightNoKey(resolveProviderForModel(planModelEffective).id, activeProvider.id, (id) => PROVIDER_KEY_ENV[id])
                || getPlanModelFallbackReason(planModelEffective)));
        if (planFallbackCacheHit) {
            onUIEvent({ type: 'model.plan_fallback', planModel: planModelEffective, sessionModel, reasonCode: (getPlanModelFallbackReason(planModelEffective) ?? 'no_key') });
        } else if (opts?.planMode && planModelEffective && planModelEffective !== sessionModel) {
            onUIEvent({ type: 'model.plan_override', model: planModelEffective, sessionModel });
        }
        const options: RunAgentOptions = {
            sessionId,
            cwd: process.cwd(),
            toolSchemas: opts?.toolSchemas ?? agentTools, // 宿主可按需裁剪（挂机批处理）；缺省全量，行为不变
            abortSignal,                        // ← 透传中止信号
            modelWindow: opts?.modelWindow ?? resolveModelWindow(effectiveModel), // ★ P1-4：窗口按本轮模型解析（MODEL_WINDOWS 表 / 全局回退）；T2：eval 单任务旋钮单点覆盖（缺省 undefined 时行为逐字节不变）；计划期模型覆盖后（方案 A）
            keepRecentUnits: appConfig.KEEP_RECENT_UNITS,
            compactRatio: appConfig.COMPACT_RATIO,
            parentSystemPrompt: sysPrompt,
            events: async (base: TraceBase) => {
                await emitTrace(base);          // 纯 trace 落盘，不再推前端
                opts?.onTrace?.(base);          // 透传宿主（CLI 据此读 usage 等真实计量）
            },
            onUIEvent,
            requestApproval,
            requestQuestion: opts?.requestQuestion,
            ideAction: opts?.ideAction,
            // ★ CLI 宿主注入项：计划模式两阶段 / 模型覆盖 / 思考等级。serve 不传 → 均为 undefined，行为不变。
            planMode: opts?.planMode,
            permissionMode: opts?.permissionMode,
            model: effectiveModel, // ★ 计划期模型覆盖后（方案 A）：都未设时 === opts?.model，逐字节不变
            // ★ 卡 7（2026-12-31）：计划期模型退化三件套——缓存命中时不透传（本轮已按会话模型跑，
            //   streamInference 预检零触发）；未命中且覆盖真实生效才透传（运行期 401/402/404/1113 退化链启用）。
            //   onPlanFallback 回调在 runAgent 内部消费（同步 effectiveModel + ledger.setModel——ledger
            //   在 runAgent 工厂内构造，serve 层拿不到，这里只传会话模型口径，计价同步由 runAgent 完成）。
            ...(opts?.planMode && planModelEffective && planModelEffective !== sessionModel && !planFallbackCacheHit
                ? { planModelOverride: true, sessionModel }
                : {}),
            thinkingLevel: opts?.thinkingLevel,
            locale: opts?.locale,
            outputStyle: opts?.outputStyle,
            budgetYuan: opts?.budgetYuan, // ★ 预算制运行（成本信任链第二环 E1）：主 run 传入，子 run 经 costSink 回灌
            onAuxUsage: opts?.onAuxUsage, // ★ aux 用量旁路（2026-11-13）：eval 等程序化入口计 aux 成本用；缺省不转发
            // ★ P0-1：本轮用户输入原文（inbound.content 已过 slash 展开与 hook 注入定型），供 firstPrompt
            //   判定取「当前轮」而非消息数组首条（首条复杂 + 本轮寒暄曾误触发 PLAN_FIRST/EARLY_FINAL）。
            currentUserText: inbound.content,
        }

        // ★ 外裹 session 上下文（携带 sessionId）：整个 turn 的 async 链（工具调用 / 路径解析 / hook 派发）
        //   据此经 per-session 注册表查「激活的 worktree」（enter_worktree 工具用）。ALS 跨 await 边界继承。
        //   无 session worktree 时 getActiveWorkspaceRoot/getActiveCwd 走原回退，行为零回归。
        // ★ 再裹 Sentry Agent Tracing 根 span（2026-12 挑战赛集成，默认关闭——env 不给 DSN 时纯透传）：
        //   gen_ai.invoke_agent 包住整个 runAgent 消费循环，ALS 作用域覆盖生成器每一帧续跑——
        //   子代理 / 工具 / 自动埋点的 openai 调用全部嵌进同一棵 trace 树。
        await runWithSessionContext(sessionId, async () => {
            await withAgentTraceScope(sessionId, async (trace) => {
                try {
                    for await (const event of runAgent(fullMessages, options)) {
                        if (event.type === 'text.delta') streamedAnyText = true;
                        if (event.type === 'final') {
                            replyText = event.text;        // 非 SSE 渠道靠 final 拿全文
                            // SSE/CLI 模式：本轮已流式推送过正文 → final 仅作结束信号（text 置空，避免前端重复显示全文）；
                            //   本轮【未产出正文】（压缩超窗/模型 400/中止等首字符前终结）→ final.text 是唯一可见消息，必须原样转发。
                            sseWrite?.({ type: 'final', text: streamedAnyText ? '' : event.text });
                        } else {
                            sseWrite?.(event);             // text.delta / tool.start / tool.end 实时推
                        }
                    }
                } catch (e) {
                    // ★ P0 兜底（双保险）：runAgent 理论上已用外层 catch 必发 final（见 runAgent 末尾），
                    //   但若 final 之前任何 setup/消费异常逃逸，此处确保也发一个 final，避免前端 busy 永不清。
                    const msg = e instanceof Error ? e.message : String(e);
                    sseWrite?.({ type: 'final', text: streamedAnyText ? '' : serveT().agentCrashFinal(msg) });
                    replyText = msg;
                }
                // run 收尾回填根 span 属性（禁用时 trace 为 undefined，短路跳过）
                trace?.setFinalAttributes({
                    'agent.reply_chars': replyText?.length ?? 0,
                    'agent.streamed_any_text': streamedAnyText,
                });
            });
        });
    } catch (e) {
        // ★ R-1：setup 阶段异常（buildContextMessages / appendMessage 等，runWithSessionContext 内层 try 之外）
        //   补发 type:'final'，防磁盘 EACCES/EIO 等导致前端永久卡 busy（原走 createServer 外层 catch 发 eventType:'error'）。
        const msg = e instanceof Error ? e.message : String(e);
        sseWrite?.({ type: 'final', text: serveT().sessionInitFail(msg) });
        replyText = msg;
    }

    // ★ SessionEnd hook（观察）。store 与 transcript 已物理隔离（<id>.state.json / <id>.jsonl），
    //   hook 现在可安全持久化到 state.json；transcript 永远只追加、不被覆盖。
    await dispatch('SessionEnd', { sessionId, cwd: process.cwd() }).catch(() => { });

    // ★ M2（缓存塌方治理）：会话结束释放记忆索引快照（防长驻 serve 进程 Map 随历史会话数无界增长）
    clearMemorySnapshot(sessionId);

    await emitTrace({
        sessionId,
        eventType: 'session.end',
        metadata: { depth: 0, decisionSource: 'user', durationMs: performance.now() - startTime },
        payload: { output: replyText }
    })

    // SSE 模式下最终回复已随 final 事件推出；非 SSE 渠道才走 sendOutbound
    if (!sseWrite) {
        const outboundMeta = { sessionId };
        await sendOutbound({ content: replyText || '', metadata: outboundMeta });
    }
}
