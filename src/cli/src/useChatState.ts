/**
 * @file cli/src/useChatState.ts
 * @description CLI 会话聚合 hook：把 runAgent 的事件流（经 handleUnifiedChat 的 sink）映射为 React 状态，
 *  并封装 submit 编排（sessionId 复用 / 模型覆盖 / 计划模式两阶段）、工具审批、方案审批、中止。
 *
 *  职责边界：
 *   - 事件 → 状态：pushEvent 消费 AgentEvent（text/thinking/tool/round/plan/final）+ UIEvent（todo/denied）。
 *   - 审批：askApproval/resolveApproval 经 Ink 模态闭环（cliHost 注入 RequestApprovalFn）。
 *   - 计划两阶段：计划轮 yield plan.proposed 后 return，submit 取出方案弹模态，接受则以 planMode:false 重跑实现。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { handleUnifiedChat, type HostOptions } from "@/serve/chatProcessing.ts";
import { clearPlanModelFallback } from "@/llm/planModelFallback.ts";   // ★ 卡 7：/plan-model 重设清不可用缓存
import { getOrCreateSessionId, listSessions, type SessionSummary } from "@/session/store.ts";
import { readTranscriptLines } from "@/session/transcript.ts";
import { forkSession, listForkAnchors, type ForkAnchor } from "@/session/fork.ts";
import { pushSessionInbox } from "@/agent/inbox.ts";
import { registerWakeDriver, AGENT_DONE_SENTINEL } from "@/agent/agentWake.ts";
import { planFilePath } from "@/agent/planMode.ts";   // ★ 卡 4（2026-12-30）：自动模式提示里的方案文件路径（core 单一实现）
import { estimateTokens } from "@/session/contextCore.ts";
import { runBashDirect, formatBashEntry, recordBashEntry } from "@/commands/bashDirect.ts";
import { getActiveWorkspaceRoot } from "@/tool/guard.ts";
import type { TraceBase, Todo } from "@/observability/type.ts";
import type { ApprovalOutcome, ApprovalMeta, QuestionRequest, QuestionAnswer } from "@/host/type.ts";
import { MODEL_THINKING_ENABLED, MODEL_REASONING_EFFORT } from "@/llm/createModel.ts";
import { crossProviderSelectableModels } from "@/llm/providerRoute.ts";   // ★ #17 跨厂并集候选（双 key 发现路径，2026-12-23）
import { getGlobalModels } from "./preload-config.ts";   // ★ config.json models 接管（2026-12-24「一切以 models 为主」，非空=全权候选）
import type { ThinkingLevel } from "@/agent/type.ts";
import { ToolSafetyLevel } from "@/tool/index.ts";
import { clearSessionPermissionRules } from "@/tool/permissions.ts";
import { listUndoable, restoreByUndoId } from "@/tool/undo/restore.ts";
import { buildRunDiff } from "./diffSummary.ts";
import type { UndoRecord } from "@/tool/undo/type.ts";
import { createCliRequestApproval, createCliRequestQuestion } from "./cliHost.ts";
import { writePrefs } from "./prefs.ts";
import { S, getLocale } from "./strings.ts";
import { truncateMiddle, findTool } from "./util.ts";
import { buildReplayRows, type ChatRow } from "./replay.ts";

/** 一行转录（线性消息流）。定义在纯模块 replay.ts（便于脱离 React/Ink 单测）。 */
export type { ChatRow } from "./replay.ts";

/** 待审批请求（模态驱动）。★ I-6 第四批：fullDetail=截断前全文（core guard meta 透传），供「查看完整内容」展开。
 *  ★ #18 拒绝附指令：resolve 值放宽为 ApprovalOutcome（deny 可携带用户原话对象形态回灌模型）。 */
export type PendingApproval = { detail: string; toolName: string; fullDetail?: string; cause?: ApprovalMeta["cause"]; resolve: (v: ApprovalOutcome) => void };
/** P2-12 待答提问：ask_question 工具 → requestQuestion → 弹模态 → resolveQuestion 回传选择。 */
export type PendingQuestion = { req: QuestionRequest; resolve: (a: QuestionAnswer) => void };
/** 计划审批决策：accept=执行（plan 缺省=原方案，带 plan=编辑后方案；autoExecute=实现阶段免审批）；
 *  reject=终止回输入框。 */
export type PlanResolution =
    | { action: 'accept'; plan?: string; autoExecute?: boolean }
    | { action: 'reject' };
/** 待审批方案（计划模式两阶段）。 */
export type PendingPlan = { plan: string; resolve: (r: PlanResolution) => void };
/** 待选择的历史会话（/sessions 选择器）。resolve(null)=取消。 */
export type PendingSessions = { sessions: SessionSummary[]; resolve: (id: string | null) => void };
/** 待选择的分叉锚点（/fork 选择器）。resolve(null)=取消。 */
export type PendingFork = { anchors: ForkAnchor[]; resolve: (anchor: ForkAnchor | null) => void };
/** 待选择的模型（/model 选择器，内置候选清单）。resolve(null)=取消。
 *  current/title/prompt：/plan-model 选择器复用同一模态时的差异化位——current=当前生效项
 *  （计划期模型或「跟随会话模型」）、title/prompt=模态标题与提示（缺省回落 /model 文案）。 */
export type PendingModel = {
    models: string[];
    resolve: (model: string | null) => void;
    current?: string;
    title?: string;
    prompt?: string;
};
/** 待选择的回退记录（★ I-3 第四批 /rewind 选择器）。resolve(null)=取消。 */
export type PendingRewind = { records: UndoRecord[]; resolve: (undoId: string | null) => void };

/** 流式缓冲 flush 间隔：过小易闪屏（动态区高频重绘），过大跟手略迟。
 *  120ms≈8fps：在 Windows Terminal 上进一步减闪（帧数较 80ms 再降约 33%），流式文本/打字延迟仍可接受。
 *  闪屏与动态区高度成正比（Ink log-update 全量擦写无行级 diff）——减帧率（此处）+ 减面积
 *  （App.tsx streamTail cap 14 / 模态打开隐藏尾巴）双管齐下；仍闪则继续调大此处或再降 streamTail。 */
const FLUSH_MS = 120;

/** 中止安全网宽限期（ms）：用户 Esc/Ctrl+G 后，底层 run 若在此期间仍未结束（忽略 abort 信号、真挂起），
 *  强制复位 busy/aborting，避免 CLI 被永久卡死（表现：卡住后再次对话无任何输出——busy 恒 true，submit 被 `if(busy) return` 静默吞掉）。
 *  正常中止在 <1s 内完成（stream 经 signal 立即 break）→ 宽限期内清表，不触发强制复位。 */
const ABORT_GRACE_MS = 8000;

/** 模型自主进入计划模式后，重跑计划阶段发给模型的引导语（用户原文已入 transcript，勿重复）。
 *  ★ 卡 1（2026-12-30 计划模式对齐 Claude Code）：入口句改口径——调研以「够出方案」为准，不再要求把一切查实：
 *  旧「方案必须自足」（12-29 加）把模型往逐项查实推，是调研爬行（66/46/81 轮）的推手之一；现在交接保留会把
 *  方案点了名的文件原文带进实现阶段，实现阶段自己会按需读（各模型首写第 2～4 轮）。新句要求：做什么 / 文件清单
 *  （带目录路径）/ 已查实的关键事实 / 取舍与风险 / 需要用户决定的问题（单独列一节、每条带建议——卡 4 自动模式
 *  按建议继续）；没查实的细节列「待确认」不去核实，影响做法的用 ask_question 问用户。
 *  与 src/vscode/src/host.ts 同名常量逐字相同（core 测试钉住）。 */
const ENTER_PLAN_RESEARCH_PROMPT = "（已进入计划模式。请以只读方式完成调研，然后调用 exit_plan_mode 提交完整实现方案。）\n\n"
    + "目标是尽快给用户一份可以拍板的方案，不是把一切查实；方案边查边写进方案文件。方案必须有：做什么；新建或修改哪些文件（写出带目录的路径）；已查实的关键事实（接口的请求/响应字段名与类型、表格的行列结构这类，直接写）；取舍与风险；"
    + "需要用户决定的问题（单独列一节，每条写出你的建议——没人回答时按建议继续）。不必写实现级细节：要参照的既有代码写出带目录的路径即可，原文会带进实现阶段；没查实的细节不要去核实——列进「待确认」，会影响做法的先用 ask_question 问用户。"
    + "不要把新文件的完整实现代码写进方案，全文控制在 5000 字以内。调研完成的判据是方案文件每一节都非空：边查边写，查完一部分就写进方案文件一部分，不要攒到最后一起写；任务书/规格已给行号的改动点，读点名行段即算查实，不展开读全文、不读未点名文件。";

/** 思考行收尾：冻结耗时 + 估算 token（Static 渲染后不再变动，故必须在收尾时算好）。 */
const finalizeThinkingRow = (row: Extract<ChatRow, { kind: "thinking" }>): ChatRow => {
    const durationMs = row.startedAt ? Date.now() - row.startedAt : 0;
    const tokens = estimateTokens([{ role: "system", content: row.text }]);
    return { ...row, streaming: false, durationMs, tokens };
};

/**
 * CLI 会话 hook。
 * @param initialSessionId --resume 传入的会话 ID；缺省首轮由 getOrCreateSessionId 生成并复用。
 * @param initialPlanMode --plan 初始即进入计划模式。
 */
export const useChatState = (initialSessionId?: string, initialPlanMode?: boolean, initialAutoMode?: boolean) => {
    const [rows, setRows] = useState<ChatRow[]>([]);
    const [busy, setBusy] = useState(false);
    const [aborting, setAborting] = useState(false);
    /** 运行中子 agent 数（subagent.count UIEvent 镜像 core 在飞 Set size；生成行旁「● N agent」胶囊）。 */
    const [runningAgents, setRunningAgents] = useState(0);
    /** 是否展开显示思考全文（Ctrl+T 切换；仅对 streaming 思考生效，已完成思考恒收起）。 */
    const [showThinkingText, setShowThinkingText] = useState(false);
    const [pendingApproval, setPendingApproval] = useState<PendingApproval | null>(null);
    const [pendingQuestion, setPendingQuestion] = useState<PendingQuestion | null>(null);
    const [pendingPlan, setPendingPlan] = useState<PendingPlan | null>(null);
    const [pendingSessions, setPendingSessions] = useState<PendingSessions | null>(null);
    const [pendingFork, setPendingFork] = useState<PendingFork | null>(null);
    const [pendingModel, setPendingModel] = useState<PendingModel | null>(null);
    const [pendingRewind, setPendingRewind] = useState<PendingRewind | null>(null);

    const nextId = useRef(1);
    const assistantStreamingId = useRef<number | null>(null);
    const thinkingStreamingId = useRef<number | null>(null);
    const toolRowByCallId = useRef<Map<string, number>>(new Map());
    const textBuffer = useRef("");
    const thinkingBuffer = useRef("");
    const flushTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    /** 待 flush 的工具进度（运行中工具的最新片段，节流并入主 flush，避免逐行 stdout 渲染风暴）。 */
    const progressPending = useRef<{ id: number; msg: string } | null>(null);

    const sessionIdRef = useRef<string | null>(initialSessionId ?? null);
    const currentAcRef = useRef<AbortController | null>(null);
    /** 轮次代际：每轮 submit 自增；submit/runOnce 的 finally 据此判断「是否仍是本轮」，
     *  被中止安全网强制复位或新一轮接管时，旧轮 finally 不再改动状态（防串扰：旧轮复位 busy/aborting 会误伤新轮）。 */
    const turnGenRef = useRef(0);
    /** 中止安全网定时器句柄（abortCurrent 设、runOnce 正常结束时清）。 */
    const abortGuardRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    /** ★ inbox steering：已排队未送达模型的补充输入计数（inbox.claimed 递减；run 结束仍 >0 → carryover 提示）。 */
    const queuedUnclaimedRef = useRef(0);
    const proposedPlanRef = useRef<string | null>(null);
    /** 模型自主请求进入计划模式时的原因（plan.enterRequested 事件存入；submit 据此转入计划阶段）。 */
    const enterPlanReasonRef = useRef<string | null>(null);
    const modelRef = useRef<string>("");
    /** 计划期模型覆盖（/plan-model 设置；CC 多模型对齐方案 A，2026-12-18）。""=未设（跟随会话模型）。
     *  仅 planMode=true 的 run 经 runOnce 透传 opts.planModel 生效，优先级 命令层 > env 层。 */
    const planModelRef = useRef<string>("");
    const planModeRef = useRef<boolean>(initialPlanMode ?? false);
    const autoModeRef = useRef<boolean>(initialAutoMode ?? false);
    /** 思考等级（off/high/max），初始据全局 env 推导；/thinking 运行时覆盖，runOnce 透传给 model。 */
    const thinkingLevelRef = useRef<ThinkingLevel>(
        !MODEL_THINKING_ENABLED ? "off" : MODEL_REASONING_EFFORT === "max" ? "max" : "high",
    );
    /** 最近一次压缩的归档摘要（compact.done 随事件下发的 ⟦DSC:ARCHIVE-NOTES⟧ 段；运行时态，/archive 查看）。 */
    const archivedSummaryRef = useRef("");
    /** 最近一次 run 结算花费（元；run.receipt 随事件缓存，statusline last_run_cost_yuan 用；undefined=无价模型/尚无数据）。 */
    const lastRunCostRef = useRef<number | undefined>(undefined);
    /** 本会话累计花费（元；receipt 逐 run 累加，statusline session_cost_yuan 用；会话切换时重置）。 */
    const sessionCostRef = useRef<number | undefined>(undefined);
    /** 本主 run 花费预算上限（元；/budget 设置，成本信任链第二环 E1。undefined=不限，跨会话保留同 planMode）。 */
    const budgetYuanRef = useRef<number | undefined>(undefined);
    /** 最近一次 run 缓存命中率（0~1；receipt 随事件缓存，statusline last_run_cache_hit_rate 用，成本信任链 H3）。 */
    const lastRunCacheHitRef = useRef<number | undefined>(undefined);
    /** 最近一次上下文水位快照（context.usage 事件最后值，statusline context 键用，成本信任链 H3）。 */
    const contextUsageRef = useRef<{ used_tokens: number; window_tokens: number; fill_rate: number } | undefined>(undefined);
    /** ★ I-3 第四批 /diff 的「本 run」边界：最近一次 submit 发起时刻（ms）。run 内工具写盘的 undo 记录
     *  时间戳 ≥ 此值即归入本 run；0=本进程尚未发起过 run（/diff 提示无记录）。 */
    const lastSubmitAtRef = useRef<number>(0);
    /** 压缩进度瞬态行 id（compact.progress 单行更新；compact.done/final/error 时收敛删除，P1-3 防误中止）。 */
    const compactProgressIdRef = useRef<number | null>(null);
    /** 删除压缩进度瞬态行（完成收敛 / 压缩失败 / run 终结共用）。 */
    const dropCompactProgressRow = useCallback(() => {
        const pid = compactProgressIdRef.current;
        if (pid == null) return;
        compactProgressIdRef.current = null;
        setRows((prev) => prev.filter((r) => r.id !== pid));
    }, []);
    /** 子 agent 进度瞬态行槽（P3-7 长任务防「只见计数器」；I-7 每 agent 一行：key=agentKey → 行 id）。
     *  done 按 key 删行；run 终结（final/error）清全部。 */
    const subagentProgressRowsRef = useRef<Map<string, number>>(new Map());
    /** 删除子 agent 进度瞬态行：带 key 删对应 agent 行；不带 key 清全部（run 终结兜底）。 */
    const dropSubagentProgressRow = useCallback((key?: string) => {
        const m = subagentProgressRowsRef.current;
        if (key) {
            const rid = m.get(key);
            if (rid == null) return;
            m.delete(key);
            setRows((prev) => prev.filter((r) => r.id !== rid));
            return;
        }
        if (m.size === 0) return;
        const ids = new Set(m.values());
        m.clear();
        setRows((prev) => prev.filter((r) => !ids.has(r.id!)));
    }, []);
    /** 输出风格名（P2-16）；/output-style 运行时覆盖，runOnce 透传注入 system prompt 的 persona。undefined=中性默认。 */
    const outputStyleRef = useRef<string | undefined>(undefined);
    /** 最近一次 llm.response 的真实 usage（经 onTrace 透传），收尾时附到 assistant 行。 */
    const lastUsageRef = useRef<TraceBase['usage'] | null>(null);

    // ★ --resume：挂载时回放历史转录（user/assistant/tool/thinking），让用户看到先前对话。
    //   模型上下文由 buildContextMessages 从同一 transcript 读取，二者一致。
    useEffect(() => {
        if (!initialSessionId) return;
        void (async () => {
            try {
                const lines = await readTranscriptLines(initialSessionId);
                const seeded = buildReplayRows(lines, newRowId);
                if (seeded.length) setRows(seeded);
            } catch { /* 无历史或读取失败 → 空回放，不阻塞 */ }
        })();
        // 仅挂载时执行一次
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const newRowId = () => nextId.current++;

    /** 把缓冲里的增量合并进当前流式行（assistant / thinking），并清空缓冲。 */
    const flush = useCallback(() => {
        if (flushTimer.current) {
            clearTimeout(flushTimer.current);
            flushTimer.current = null;
        }
        const tBuf = textBuffer.current;
        const thBuf = thinkingBuffer.current;
        const pp = progressPending.current;
        textBuffer.current = "";
        thinkingBuffer.current = "";
        progressPending.current = null;
        if (!tBuf && !thBuf && !pp) return;
        const aId = assistantStreamingId.current;
        const thId = thinkingStreamingId.current;
        setRows((prev) => prev.map((row) => {
            if (tBuf && row.id === aId && row.kind === "assistant") return { ...row, text: row.text + tBuf };
            if (thBuf && row.id === thId && row.kind === "thinking") return { ...row, text: row.text + thBuf };
            // 运行中工具进度：覆盖式更新最新片段（ToolCard 只在 running 时展示）
            if (pp && row.id === pp.id && row.kind === "tool") return { ...row, progress: pp.msg };
            return row;
        }));
    }, []);

    const scheduleFlush = useCallback(() => {
        if (flushTimer.current) return;
        flushTimer.current = setTimeout(() => {
            flushTimer.current = null;
            flush();
        }, FLUSH_MS);
    }, [flush]);

    /** 关闭当前流式行（assistant/thinking 标记完成、清引用），用于工具边界 / 轮次结束。 */
    const closeStreaming = useCallback(() => {
        flush();
        const aId = assistantStreamingId.current;
        const thId = thinkingStreamingId.current;
        if (aId != null || thId != null) {
            setRows((prev) => prev.map((row) => {
                if (row.id === aId && row.kind === "assistant") {
                    // 附上本轮真实 usage（收尾时 llm.response 已到）；中途收尾无 usage 则保留原值
                    const usage = lastUsageRef.current ?? row.usage;
                    return { ...row, streaming: false, usage };
                }
                if (row.id === thId && row.kind === "thinking") return finalizeThinkingRow(row);
                return row;
            }));
        }
        assistantStreamingId.current = null;
        thinkingStreamingId.current = null;
    }, [flush]);

    const ensureAssistantRow = () => {
        if (assistantStreamingId.current != null) return;
        // 首段正文开始 → 关闭本轮思考行（思考先于正文），冻结耗时/token
        const thId = thinkingStreamingId.current;
        if (thId != null) {
            thinkingStreamingId.current = null;
            setRows((prev) => prev.map((r) => r.id === thId && r.kind === "thinking" ? finalizeThinkingRow(r) : r));
        }
        const id = newRowId();
        setRows((prev) => [...prev, { id, kind: "assistant", text: "", streaming: true }]);
        assistantStreamingId.current = id;
    };
    const ensureThinkingRow = () => {
        if (thinkingStreamingId.current != null) return;
        const id = newRowId();
        setRows((prev) => [...prev, { id, kind: "thinking", text: "", expanded: false, streaming: true, startedAt: Date.now() }]);
        thinkingStreamingId.current = id;
    };

    const pushUser = useCallback((text: string) => {
        // ★ 先关闭上一轮流式行（assistant/thinking 进 Static），再 append 新 user——否则新 user（Static）
        //   会渲染在上一轮仍 streaming 的 assistant 尾巴（动态区）上方，造成新旧对话交叉。
        //   closeStreaming 内含 flush 且幂等（final 已关则 no-op），作边界时序的兜底。
        closeStreaming();
        const id = newRowId();
        setRows((prev) => {
            // ★ 新轮开始：把上一轮的活动 todos 行冻结（active=false → 移入 Static），使其留在原位（新 user 消息上方），
            //   而非继续挂在动态区底部、落到新消息下方（"已办完的任务内容在新输入的信息下方"的根因）。
            const frozen = prev.map((r) => (r.kind === "todos" && r.active) ? { ...r, active: false } : r);
            return [...frozen, { id, kind: "user" as const, text }];
        });
    }, [closeStreaming]);

    /** 追加一条中性信息行（本地斜杠命令回显等，非错误、非轮次）。 */
    const pushInfo = useCallback((text: string) => {
        flush();
        const id = newRowId();
        setRows((prev) => [...prev, { id, kind: "info", text }]);
    }, [flush]);

    /**
     * 事件派发（sink）：消费 handleUnifiedChat 转发的 AgentEvent + UIEvent。
     * 与 onUIEvent 共用同一入口（handleUnifiedChat 对二者都调 sseWrite/onUIEvent）。
     */
    const pushEvent = useCallback((obj: Record<string, unknown>) => {
        const type = obj?.type as string;
        switch (type) {
            case "text.delta": {
                ensureAssistantRow();
                textBuffer.current += (obj.text as string) ?? "";
                scheduleFlush();
                break;
            }
            case "thinking.delta": {
                ensureThinkingRow();
                thinkingBuffer.current += (obj.text as string) ?? "";
                scheduleFlush();
                break;
            }
            case "text.reset": {
                // ★ 流式重试重置（内核审查报告 N1，2026-10-20）：streamInference stall/瞬态错误重试前发——
                //   重试从同一上下文重新生成，已累积的部分正文/思考必须丢弃，否则旧前导文案与新输出同行拼接。
                //   旧实现无此 case：textBuffer 里的半截文本留着，且 assistantStreamingId 未清导致
                //   ensureAssistantRow 早退，重试文本直接拼在废弃前导后面。三步对齐 VSCode resetStreams：
                //   ① 取消挂起的 flush 定时器（否则下一拍 flush 把旧缓冲写回行）；② 清空增量缓冲；
                //   ③ 清空流式行已显示文本（行保留、流式态不变——后续 delta 继续并入同一行，语义与 webview 一致）。
                if (flushTimer.current) { clearTimeout(flushTimer.current); flushTimer.current = null; }
                textBuffer.current = "";
                thinkingBuffer.current = "";
                const raId = assistantStreamingId.current;
                const rthId = thinkingStreamingId.current;
                if (raId != null || rthId != null) {
                    setRows((prev) => prev.map((row) => {
                        if (row.id === raId && row.kind === "assistant") return { ...row, text: "" };
                        if (row.id === rthId && row.kind === "thinking") return { ...row, text: "" };
                        return row;
                    }));
                }
                break;
            }
            case "tool.start": {
                closeStreaming();
                const id = newRowId();
                const callId = obj.toolCallId as string;
                toolRowByCallId.current.set(callId, id);
                setRows((prev) => [...prev, {
                    id, kind: "tool", toolCallId: callId, toolName: obj.toolName as string,
                    args: obj.args, status: "running", startedAt: Date.now(),
                }]);
                break;
            }
            case "tool.end": {
                flush();
                const id = toolRowByCallId.current.get(obj.toolCallId as string);
                if (id != null) {
                    setRows((prev) => prev.map((row) =>
                        row.id === id && row.kind === "tool"
                            ? { ...row, result: obj.result as string, ok: obj.ok as boolean, status: "done", durationMs: row.startedAt ? Date.now() - row.startedAt : undefined }
                            : row));
                }
                break;
            }
            case "tool.progress": {
                // 实时 stdout 等：节流并入 flush（覆盖运行中工具的最新片段），避免逐块 setRows 渲染风暴。
                //   注意字段名是 toolsId（与 tool.start/end 的 toolCallId 同值不同名）。
                const pid = toolRowByCallId.current.get(obj.toolsId as string);
                if (pid != null) {
                    progressPending.current = { id: pid, msg: (obj.message as string) ?? "" };
                    scheduleFlush();
                }
                break;
            }
            case "compact.progress": {
                // 压缩进度瞬态行（P1-3 防误中止）：多批压缩期间「正在压缩 n/N」，单行原位更新；
                // 完成时由 compact.done 收敛替换（先删进度行再插完成行）。恒留动态区（isDynamicRow）。
                flush();
                const done = (obj.done as number) ?? 0;
                const total = (obj.total as number) ?? 0;
                if (compactProgressIdRef.current == null) {
                    const id = newRowId();
                    compactProgressIdRef.current = id;
                    setRows((prev) => [...prev, { id, kind: "compact-progress", done, total }]);
                } else {
                    const pid = compactProgressIdRef.current;
                    setRows((prev) => prev.map((r) =>
                        r.id === pid && r.kind === "compact-progress" ? { ...r, done, total } : r));
                }
                break;
            }
            case "compact.done": {
                // 压缩显示（对标 CC「Compacted chat」行）：收尾流式行后插淡色斜体行；摘要存 ref 供 /archive 查看
                flush();
                dropCompactProgressRow(); // 进度瞬态行收敛替换
                archivedSummaryRef.current = (obj.summary as string) || "";
                setRows((prev) => [...prev, {
                    id: newRowId(), kind: "compact",
                    tokensBefore: (obj.tokensBefore as number) ?? 0,
                    tokensAfter: (obj.tokensAfter as number) ?? 0,
                    trigger: (obj.trigger as "auto" | "manual") ?? "auto",
                    hasSummary: !!(obj.summary as string),
                }]);
                break;
            }
            case "compact.fail": {
                // 压缩失败/中止终结（#16-①，2026-12-22）：core 三路失败（catch-break/abort/熔断）补发的
                // 终结事件——清进度瞬态行即止（静默，人话失败说明走既有 info/final 通道）。
                // 手动压缩失败时无活跃 run，等不到 final 兜底，没有本事件进度行会永挂。
                dropCompactProgressRow();
                break;
            }
            case "run.receipt": {
                // 任务结算单（成本信任链第一环）：run 收尾淡色一行（风格贴 compact/task.exit 行），
                // 累计本会话花费供 statusline（D3）。无价模型只显 token（null 语义，绝不编数）。
                flush();
                const rounds = (obj.rounds as number) ?? 0;
                const promptT = (obj.promptTokens as number) ?? 0;
                const completionT = (obj.completionTokens as number) ?? 0;
                const hitPct = Math.round(((obj.cacheHitRate as number) ?? 0) * 100);
                const durMs = (obj.durationMs as number) ?? 0;
                const durText = durMs >= 60000 ? `${Math.floor(durMs / 60000)}m${Math.round((durMs % 60000) / 1000)}s` : `${(durMs / 1000).toFixed(1)}s`;
                const cost = obj.costYuan as number | null | undefined;
                const toolCost = typeof obj.toolCostYuan === "number" && obj.toolCostYuan > 0 ? (obj.toolCostYuan as number) : null;
                // 辅助模型花费（P0-2：压缩摘要+风险分类器，按 AUX 价目折算；undefined=本 run 无 aux 调用）
                const auxCost = typeof obj.auxCostYuan === "number" && obj.auxCostYuan > 0 ? (obj.auxCostYuan as number) : null;
                // 子 run 花费（Q12：父结算单口径不含子 run，此处并列补偿展示；undefined=本 run 无子任务花费）
                const subCost = typeof obj.subCostYuan === "number" && obj.subCostYuan > 0 ? (obj.subCostYuan as number) : null;
                const tokTotal = promptT + completionT;
                const tokText = tokTotal >= 10000 ? `${(tokTotal / 1000).toFixed(1)}k` : String(tokTotal);
                const costText = typeof cost === "number" ? `¥${cost.toFixed(cost < 0.005 ? 4 : 3)}` : `${tokText} tok`;
                setRows((prev) => [...prev, {
                    id: newRowId(), kind: "meta",
                    text: `💰 本次 ${rounds} 轮 · ${costText}${toolCost != null ? ` · 联网 ¥${toolCost.toFixed(3)}` : ""}${auxCost != null ? ` · 辅助 ¥${auxCost.toFixed(3)}` : ""}${subCost != null ? ` · 子任务 ¥${subCost.toFixed(3)}` : ""} · 缓存命中 ${hitPct}% · ${durText}${obj.budgetTruncated ? " · 预算截断" : ""}`,
                }]);
                // 最近 run 花费（含辅助花费并账，预算口径与 runAgent 预算累计器一致；无价但有 aux 时显 aux）
                lastRunCostRef.current = typeof cost === "number" ? cost + (auxCost ?? 0) : (auxCost != null ? auxCost : undefined);
                sessionCostRef.current = typeof cost === "number" ? (sessionCostRef.current ?? 0) + cost : sessionCostRef.current;
                // 辅助花费并入会话累计（同为真金白银；statusline session_cost_yuan 口径完整）
                if (auxCost != null) sessionCostRef.current = (sessionCostRef.current ?? 0) + auxCost;
                lastRunCacheHitRef.current = typeof obj.cacheHitRate === "number" ? (obj.cacheHitRate as number) : undefined;
                break;
            }
            case "context.usage": {
                // 上下文水位（成本信任链第三环 H1）：CLI 无水位环，只缓存最后快照供 statusline context 键（H3）。
                const used = (obj.usedTokens as number) ?? 0;
                const win = (obj.windowTokens as number) ?? 0;
                if (win > 0) contextUsageRef.current = { used_tokens: used, window_tokens: win, fill_rate: used / win };
                break;
            }
            case "task.exit": {
                // 后台任务退出主动通知（对标 CC「Background command failed」）：成功淡色、失败醒目、中止中性
                flush();
                const cmd = (obj.command as string) ?? "";
                const id = newRowId();
                if (obj.ok) {
                    setRows((prev) => [...prev, { id, kind: "meta", text: `📧 后台任务完成（exit=0）：${cmd}` }]);
                } else if (obj.status === "killed") {
                    setRows((prev) => [...prev, { id, kind: "meta", text: `⏹ 后台任务已停止：${cmd}` }]);
                } else {
                    setRows((prev) => [...prev, { id, kind: "system", text: `⚠️ 后台任务失败（exit=${(obj.exitCode as number) ?? "?"}）：${cmd}` }]);
                }
                break;
            }
            case "subagent.count": {
                // 子 agent 运行计数（对标 CC「● N agent」）：直接镜像 core 的在飞 Set size，生成行旁内联显示
                setRunningAgents(Math.max(0, (obj.running as number) ?? 0));
                break;
            }
            case "subagent.progress": {
                // 子 agent 中间叙述瞬态行（P3-7）：~1s 节流的最后完整行；★ I-7 每 agent 一行
                // （key=agentKey 子会话 id，行首带 manifest 名），done 按 key 删行、run 终结清全部。
                // 纯 UX，恒留动态区（isDynamicRow），不落 Static。
                flush();
                const agentKey = typeof obj.agentKey === "string" && obj.agentKey ? obj.agentKey : "__default__";
                if (obj.done) { dropSubagentProgressRow(agentKey); break; }
                const ptext = String(obj.text ?? "").slice(0, 160);
                if (!ptext) break;
                const agentName = typeof obj.name === "string" && obj.name ? `⟨${obj.name}⟩ ` : "";
                const pline = `${agentName}${ptext}`;
                const rowMap = subagentProgressRowsRef.current;
                const existingId = rowMap.get(agentKey);
                if (existingId == null) {
                    const id = newRowId();
                    rowMap.set(agentKey, id);
                    setRows((prev) => [...prev, { id, kind: "subagent-progress", text: pline }]);
                } else {
                    setRows((prev) => prev.map((r) =>
                        r.id === existingId && r.kind === "subagent-progress" ? { ...r, text: pline } : r));
                }
                break;
            }
            case "round.start": {
                // 仅收尾当前流式行；不渲染轮次分割线（对齐 Claude Code：连续流，不暴露内部轮次）。
                closeStreaming();
                break;
            }
            case "plan.enterRequested": {
                flush();
                enterPlanReasonRef.current = (obj.reason as string) ?? "";
                break;
            }
            case "model.plan_override": {
                // 计划期模型覆盖提示（方案 A §2.6）：core 已完成命令层/env 层解析（单点），端上只渲染
                // 词表行、不复刻回退判断。触发条件（planMode + 已解析 + ≠会话模型）core 侧把关，缺一不来。
                flush();
                pushInfo(S.planOverrideLine(String(obj.model ?? ""), String(obj.sessionModel ?? "")));
                break;
            }
            case "model.plan_fallback": {
                // ★ 卡 7（2026-12-31）：计划期模型不可用已自动退回会话模型——仅在真退化时发，端上只拼词。
                flush();
                pushInfo(S.planFallbackLine(String(obj.planModel ?? ""), String(obj.sessionModel ?? ""), String(obj.reasonCode ?? "")));
                break;
            }
            case "plan.proposed": {
                // ★ 方案作为 Static 消息行渲染（写一次、不参与动态区擦写）→ 治审批切换闪屏。
                //   assistant kind 享 RichText（代码块/列表）；不带 streaming → 进 Static。proposedPlanRef 仍供编辑预填。
                closeStreaming();
                const planText = (obj.plan as string) ?? "";
                proposedPlanRef.current = planText;
                const id = newRowId();
                setRows((prev) => [...prev, { id, kind: "assistant", text: planText }]);
                break;
            }
            case "final": {
                closeStreaming();
                dropCompactProgressRow(); // 压缩失败/中止等终结路径：进度瞬态行随 run 终结清理（不留「压缩中」僵尸行）
                dropSubagentProgressRow(); // 同上：子 agent 进度瞬态行随 run 终结清理
                setRunningAgents(0); // 兜底归零：同步子 agent 必在 final 前经 stop 事件收敛，此处防事件丢失后胶囊卡死
                // ★ 兜底渲染：若本轮未流式产出正文，final.text 承载的是压缩超窗/模型错误/中止等终结消息
                //   （handleUnifiedChat 已据此决定是否转发；正常完成时 text 为空，不触发）。显示出来避免静默无输出。
                const ft = (obj.text as string) ?? "";
                if (ft) {
                    const id = newRowId();
                    setRows((prev) => [...prev, { id, kind: "system", text: ft }]);
                }
                break;
            }
            case "error": {
                closeStreaming();
                dropCompactProgressRow(); // 同 final：错误终结时清理进度行
                dropSubagentProgressRow(); // 同 final：错误终结时清理子 agent 进度行
                setRunningAgents(0); // 同 final：错误终结时兜底归零
                const id = newRowId();
                setRows((prev) => [...prev, { id, kind: "system", text: `❌ ${(obj.message as string) ?? "未知错误"}` }]);
                break;
            }
            case "todo.update": {
                // ★ 任务清单作为内联行渲染（同 tool 行）：更新当前活动 todos 行；无则追加一行。
                //   active=true 留动态区随状态刷新；pushUser 时冻结为 Static，留在原位（新消息上方）。
                const todos = (obj.todos as Todo[]) ?? [];
                const id = newRowId();
                setRows((prev) => {
                    const idx = prev.findIndex((r) => r.kind === "todos" && r.active);
                    if (idx >= 0) {
                        const copy = prev.slice();
                        const cur = copy[idx] as Extract<ChatRow, { kind: "todos" }>;
                        copy[idx] = { ...cur, todos };
                        return copy;
                    }
                    return [...prev, { id, kind: "todos" as const, todos, active: true }];
                });
                break;
            }
            case "tool.denied": {
                flush();
                const id = newRowId();
                setRows((prev) => [...prev, { id, kind: "meta", text: `🚫 ${obj.toolName as string} 被拒绝` }]);
                break;
            }
            case "approval_request":
                // 阻塞式审批由 requestApproval(cliHost) 直接驱动模态，此处不重复处理
                break;
            case "inbox.claimed": {
                // ★ inbox steering：排队文本已在 queueInput 时渲染过 user 行，此处仅提示送达（勿重复渲染）。
                const n = Array.isArray(obj.texts) ? (obj.texts as string[]).length : 0;
                if (n > 0) {
                    queuedUnclaimedRef.current = Math.max(0, queuedUnclaimedRef.current - n);
                    pushInfo(S.inboxClaimed(n));
                }
                break;
            }
            case "vision.downgraded":
                // ★ 零配置多模态自学习：当前模型不支持图片，本轮已自动折叠为文本重试（能力已记住）
                pushInfo(S.visionDowngraded(String(obj.model ?? "")));
                break;
            case "vision.relay.start":
                // ★ #27 借眼睛：开始批量转述（成功无事件——转述文本自身作为消息文本可见）
                pushInfo(S.visionRelayReading(String(obj.eye ?? ""), Number(obj.n ?? 0)));
                break;
            case "vision.relay.failed":
                // ★ #27 借眼睛：转述失败两类分流（config=没眼睛 / call=运行时失败）；
                //   辅助模型段宿主侧拿不到（core 事件未带），恒空串
                pushInfo(obj.failKind === "config"
                    ? S.visionRelayNoEye(String(obj.model ?? ""), "")
                    : S.visionRelayCallFailed(String(obj.reason ?? "")));
                break;
            default:
                break;
        }
    }, [closeStreaming, flush, scheduleFlush, pushInfo]);

    // —— 工具审批（RequestApprovalFn → Ink 模态） ——
    // ★ I-6 第四批：fullDetail（截断前全文）随 meta 透传进模态，「查看完整内容」展开用
    const askApproval = useCallback((detail: string, toolName: string, fullDetail?: string, cause?: ApprovalMeta["cause"]): Promise<ApprovalOutcome> =>
        new Promise<ApprovalOutcome>((resolve) => setPendingApproval({ detail, toolName, fullDetail, cause, resolve })), []);
    const resolveApproval = useCallback((v: ApprovalOutcome) => {
        setPendingApproval((prev) => { prev?.resolve(v); return null; });
    }, []);
    /** 自动执行审批钩子（计划「接受并自动执行」）：仅自动放行 SAFE/MUTATION；
     *  DANGER 工具（run_command/delete_path/web_fetch/MCP 等）与未知工具仍走真实人工审批，
     *  防 prompt 注入借道自动执行跑任意命令。deny 规则/环境断言/verifyResult/受保护路径均先于此生效。 */
    const autoRequestApproval = useCallback(async (_detail: string, meta: ApprovalMeta): Promise<ApprovalOutcome> => {
        const t = findTool(meta.toolName);
        if (!t || t.function.safetyLevel === ToolSafetyLevel.DANGER) return askApproval(_detail, meta.toolName, meta.fullDetail);
        // ★ 敏感文件不得借「接受并自动执行」静默放行（2026-12-25 分档）：MUTATION 编辑类本会被上面
        //   直接 allow-once，.env/密钥类必须落真实人工卡（sensitivePinned 语义在自动执行钩子同口径）。
        if (meta.cause === 'sensitive-file') return askApproval(_detail, meta.toolName, meta.fullDetail, meta.cause);
        return 'allow-once';
    }, [askApproval]);

    // —— 结构化提问（RequestQuestionFn → Ink 提问模态） ——
    const askQuestion = useCallback((req: QuestionRequest): Promise<QuestionAnswer> =>
        new Promise<QuestionAnswer>((resolve) => setPendingQuestion({ req, resolve })), []);
    const resolveQuestion = useCallback((a: QuestionAnswer) => {
        setPendingQuestion((prev) => { prev?.resolve(a); return null; });
    }, []);

    // —— 方案审批（计划模式两阶段） ——
    /** 取出本轮 yield 的方案文本（若有），并清空。供 submit 在计划轮结束后判断是否弹模态。 */
    const takeProposedPlan = useCallback((): string | null => {
        const p = proposedPlanRef.current;
        proposedPlanRef.current = null;
        return p;
    }, []);
    /** 取出本轮模型发起的进入计划模式请求（若有），并清空。供 submit 在普通轮结束后判断是否转入计划阶段。 */
    const takeEnterPlanRequest = useCallback((): string | null => {
        const r = enterPlanReasonRef.current;
        enterPlanReasonRef.current = null;
        return r;
    }, []);
    const setPlan = useCallback((plan: string): Promise<PlanResolution> =>
        new Promise<PlanResolution>((resolve) => setPendingPlan({ plan, resolve })), []);
    const resolvePlan = useCallback((r: PlanResolution) => {
        setPendingPlan((prev) => { prev?.resolve(r); return null; });
    }, []);

    /** trace 透传：捕获 llm.response 的真实 usage，供 assistant 行收尾时附上。 */
    const onTrace = useCallback((base: TraceBase) => {
        if (base.eventType === "llm.response" && base.usage) lastUsageRef.current = base.usage;
    }, []);

    /** 单次 runAgent 驱动（经 handleUnifiedChat）。planMode=true=只读调研。
     *  autoApprove=true=本轮免审批（实现阶段自动执行：requestApproval 全 allow-once 放行）。 */
    const runOnce = useCallback(async (sid: string, body: string, planMode: boolean, autoApprove = false) => {
        const ac = new AbortController();
        currentAcRef.current = ac;
        setBusy(true);
        setAborting(false);
        const opts: HostOptions = {
            requestApproval: autoApprove ? autoRequestApproval : createCliRequestApproval(askApproval),
            requestQuestion: createCliRequestQuestion(askQuestion),
            onUIEvent: pushEvent,
            onTrace,
            planMode,
            permissionMode: (!autoApprove && autoModeRef.current) ? 'auto' : undefined,
            model: modelRef.current || undefined,
            planModel: planModelRef.current || undefined, // ★ 计划期模型覆盖（方案 A）：""=未设不传，core 双层解析
            thinkingLevel: thinkingLevelRef.current,
            locale: getLocale(),
            outputStyle: outputStyleRef.current,
            budgetYuan: budgetYuanRef.current, // ★ 预算制运行（成本信任链第二环 E1）：/budget 设置，超限 soft nudge + 120% 硬截断
        };
        // ★ 子代理完成唤醒（agentWake）：每轮注册本会话的唤醒驱动（registerWakeDriver 覆盖式刷新，
        //   闭包持有本轮 opts——审批通道/预算/模型随最新一轮）。驱动被 core 唤醒泵在主 run idle 时调用：
        //   busy 编排与 submit 同构（turnGen 代际 + setBusy），唤醒轮期间输入框照常锁定、Esc 照常可中止；
        //   用户已切走会话（sessionIdRef 不再指向 sid）则跳过——汇报留 inbox，回来后下轮 claim 自然消化。
        registerWakeDriver(sid, async () => {
            if (sessionIdRef.current !== sid) return;
            const myGen = ++turnGenRef.current;
            setBusy(true);
            pushInfo("🤖 子代理完成，自动唤醒主会话继续…");
            try {
                // ★ 唤醒轮跟随当前计划模式态（2026-12-24 真机发现：唤醒轮曾硬编码 false——计划模式中
                //   子代理完成后的唤醒会以普通轮裸跑），并在结束后消费计划信号（enter/exit_plan_mode），
                //   与 submit 同构——否则唤醒轮里的 enter_plan_mode 信号被丢，修订轮吃不到 /plan-model。
                await runOnce(sid, AGENT_DONE_SENTINEL, planModeRef.current);
                await drainPlanSignals(sid);
            } finally {
                if (turnGenRef.current === myGen) setBusy(false);
            }
        });
        try {
            await handleUnifiedChat(
                { sessionId: sid, content: body },
                async () => { /* CLI 走 sink(pushEvent)，非 SSE 回退不会触发 */ },
                pushEvent,
                ac.signal,
                opts,
            );
        } catch (e) {
            pushEvent({ type: "error", message: e instanceof Error ? e.message : String(e) });
        } finally {
            // ★ 仅当仍是本轮 ac 时清理：被中止安全网强制复位、或新一轮已接管时 currentAcRef 已不是本 ac，
            //   跳过清理避免串扰（旧轮的 aborting 复位 / ac 清空会误伤正在跑的新轮）。
            if (currentAcRef.current === ac) {
                // ★ 中止收尾（问题4）：信号链路已打通（ac.signal → runAgent → SDK），此处补 CLI 侧状态/反馈——
                //   复位 aborting（原仅在下一次 runOnce 开头复位 → 中止后状态条永远卡"中止中"），并追加可见确认行。
                if (ac.signal.aborted) {
                    flush();
                    setRows((prev) => [...prev, { id: nextId.current++, kind: "meta", text: "🛑 已中止生成" }]);
                }
                setAborting(false);
                currentAcRef.current = null;
                if (abortGuardRef.current) { clearTimeout(abortGuardRef.current); abortGuardRef.current = null; }
                // ★ inbox steering 收尾：run 结束仍未在回合边界送达的补充输入已被 runAgent finally
                //   flush 落盘（此刻已完成），如实提示下轮自动带入。
                if (queuedUnclaimedRef.current > 0) {
                    pushInfo(S.inboxCarryover(queuedUnclaimedRef.current));
                    queuedUnclaimedRef.current = 0;
                }
            }
        }
    }, [askApproval, autoRequestApproval, flush, onTrace, pushEvent, pushInfo]);

    /** 方案审批 + 实现：弹出方案审批模态，接受则按方案实现（autoExecute=实现阶段免审批）。
     *  ★ 拒绝 = 继续规划（对齐 Claude Code「No, keep planning」）：留在计划模式，下轮输入即修订反馈，
     *    模型带着完整会话上下文（含上一版方案）重提方案。返回 true=已接受执行 / false=拒绝（或未产出方案）。 */
    const approveAndImplement = useCallback(async (sid: string, plan: string): Promise<boolean> => {
        // ★ 卡 4（2026-12-30 计划模式对齐 Claude Code，拍板点①=自动批准并执行）：自动模式不等人——方案提交后
        //   不等用户点，走与「批准 + 自动执行」同一条路（等价决策 { action:"accept", autoExecute:true }），
        //   界面只给一条不打断的提示（含方案文件路径：用户事后可看可改可中止）。自动模式关着时照旧弹方案
        //   审批模态（下方原逻辑逐字节不变）。
        if (autoModeRef.current) {
            const planFile = planFilePath(sid);
            planModeRef.current = false;
            pushInfo(S.autoPlanApproved(planFile));
            await runOnce(sid, `（用户已批准以下方案，请严格按方案开始实现）：\n\n${plan}`, false, true);
            return true;
        }
        const res = await setPlan(plan);
        if (res.action === 'accept') {
            // ★ 批准瞬间即退出计划模式（2026-12-25 与 VSCode host 同款修复）：旧代码在调用点等实现轮
            //   跑完才复位——实现期唤醒轮按 planModeRef=true 跑会误带 planModel（9b358c1 的镜像面）。
            planModeRef.current = false;
            // ★ 编辑后方案不在 transcript，必须把最终方案全文塞进实现轮 prompt，否则模型按原方案执行。
            const finalPlan = res.plan ?? plan;
            if (res.autoExecute) pushInfo(S.planAutoExecute);
            await runOnce(sid, `（用户已批准以下方案，请严格按方案开始实现）：\n\n${finalPlan}`, false, res.autoExecute);
            return true;
        }
        planModeRef.current = true; // 留在计划模式（主分支本就 true；普通轮直提方案路径借此处补开）
        pushInfo(S.planKeepPlanning);
        return false;
    }, [runOnce, setPlan, pushInfo]);

    /** 计划模式一轮：只读调研 → 取方案 → 审批 → 接受则实现。researchPrompt 为发起新一轮的文本。
     *  返回 true=已接受执行 / false=拒绝（留在计划模式）或未产出方案。 */

    const runPlanStage = useCallback(async (sid: string, researchPrompt: string): Promise<boolean> => {
        await runOnce(sid, researchPrompt, true);
        const plan = takeProposedPlan();
        // ★ I-1（内核审查报告第三批，2026-10-20）：计划轮未产出方案时不再静默——「拒绝方案」路径
        //   有 pushInfo（planKeepPlanning），此处对齐补提示，用户明确知道仍在计划模式及可选出路。
        if (plan == null) { pushInfo(S.planNoProposal); return false; }
        return await approveAndImplement(sid, plan);
    }, [runOnce, takeProposedPlan, approveAndImplement, pushInfo]);

    /** ★ inbox steering：busy 期间排队补充输入（入 core per-session 队列，runAgent 回合边界 claim）。
     *  本地立即渲染 user 行与提示行（runAgent claim 时会 appendMessage 落盘，回放不重复——本地行不落盘）。
     *  @returns false = 开关关/空串/队满 → 调用方回退旧 busy 报错路径。 */
    const queueInput = useCallback((content: string): boolean => {
        const text = content.trim();
        const sid = sessionIdRef.current;
        if (!text || !sid || !pushSessionInbox(sid, text)) return false;
        pushUser(text);
        pushInfo(S.inboxQueued);
        queuedUnclaimedRef.current++;
        return true;
    }, [pushUser, pushInfo]);

    /** 提交一轮对话。计划模式下走两阶段（调研 → 方案审批 → 实现）；模型亦可在普通轮主动请求进入计划模式。 */
        /** 普通轮结束后的计划信号消费（2026-12-24 从 submit 抽出——唤醒轮共用）：exit_plan_mode 直提方案
     *  → 方案审批弹窗；enter_plan_mode → 切计划模式补调研轮（走 /plan-model 计划期模型）。真机发现：
     *  评估循环中子代理完成唤醒轮调 enter_plan_mode，旧代码只在 submit 消费信号——唤醒轮信号被丢，
     *  host 没切计划模式，修订在普通轮裸跑、计划期模型失效（usageLog 实证修订轮走会话模型）。 */
    const drainPlanSignals = useCallback(async (sid: string): Promise<void> => {
        const proposedPlan = takeProposedPlan();
        if (proposedPlan != null) {
            await approveAndImplement(sid, proposedPlan);
            return;
        }
        const enterReason = takeEnterPlanRequest();
        if (enterReason != null) {
            pushInfo(S.planEnterSwitched(enterReason));
            planModeRef.current = true;
            const kept = await runPlanStage(sid, ENTER_PLAN_RESEARCH_PROMPT);
            // 仅「已接受执行」恢复原模式；拒绝（继续规划）保持计划模式开启（对齐 CC 闭环）
            if (kept) planModeRef.current = false;
        }
    }, [pushInfo, runPlanStage, takeEnterPlanRequest, takeProposedPlan, approveAndImplement]);

const submit = useCallback(async (content: string) => {
        const text = content.trim();
        if (!text || busy) return;
        // ★ busy 在此显式置 true 并以 try/finally 兜底复位：保证任何 await 抛错时 busy 不被遗留为 true
        //   （否则顶部 `if(busy) return` 会吞掉后续所有输入 → "卡住后再次对话无任何输出"）。
        setBusy(true);
        const myGen = ++turnGenRef.current;
        lastSubmitAtRef.current = Date.now(); // ★ I-3 /diff 的「本 run」边界戳
        try {
            // 首轮解析并固化 sessionId（跨轮复用，使 transcript/上下文累积）
            if (sessionIdRef.current == null) {
                sessionIdRef.current = await getOrCreateSessionId(initialSessionId ?? undefined);
            }
            const sid = sessionIdRef.current;
            pushUser(text);

            if (planModeRef.current) {
                const kept = await runPlanStage(sid, text);
                // ★ 对齐 Claude Code：接受方案（已执行实现）→ 退出计划模式；拒绝/未产出 → 留在计划模式。
                if (kept) planModeRef.current = false;
            } else {
                await runOnce(sid, text, false);
                await drainPlanSignals(sid);
            }
        } finally {
            // ★ 代际守卫：被中止安全网强制复位、或已被新一轮接管时（gen 变化）不再复位 busy，避免误伤新轮。
            if (turnGenRef.current === myGen) setBusy(false);
        }
    }, [busy, initialSessionId, pushUser, pushInfo, runOnce, runPlanStage, takeEnterPlanRequest, takeProposedPlan, approveAndImplement]);

    /** `!` shell 直执行：不经模型/审批，本机 shell 跑完回显；输出以 user 消息落 transcript（下轮模型可见）。
     *  首轮即可用（不依赖引擎闸门——不走 MCP/commands，只需 sessionId 落盘）。 */
    const runBangCommand = useCallback(async (raw: string) => {
        const cmd = raw.replace(/^!/, "").trim();
        if (!cmd) { pushInfo(S.bangUsage); return; }
        pushUser(raw);
        if (sessionIdRef.current == null) {
            sessionIdRef.current = await getOrCreateSessionId(initialSessionId ?? undefined);
        }
        const r = await runBashDirect(cmd, getActiveWorkspaceRoot());
        const head = S.bangHead(r.timedOut, r.ok, r.exitCode ?? null);
        pushInfo(`${head} · ${Math.round(r.durationMs / 100) / 10}s\n${r.output.trim() || S.bangNoOutput}`);
        await recordBashEntry(sessionIdRef.current, formatBashEntry(cmd, r));
    }, [initialSessionId, pushUser, pushInfo]);

    /** 中止当前轮（Esc / Ctrl+G）。
     *  ★ 安全网：abort 后若宽限期内本轮仍未结束（底层 run 忽略 abort 信号、真挂起——如卡在不查 signal 的
     *    工具/钩子里、或模型流 stall），强制复位 busy/aborting/currentAc，避免 CLI 被永久卡死。
     *    代际自增使挂起轮的 submit/runOnce finally 失效，不串扰后续轮。 */
    const abortCurrent = useCallback(() => {
        const ac = currentAcRef.current;
        if (!ac) return;
        setAborting(true);
        ac.abort();
        if (abortGuardRef.current) clearTimeout(abortGuardRef.current);
        abortGuardRef.current = setTimeout(() => {
            abortGuardRef.current = null;
            // 仍是这个 ac → 宽限期内未结束：底层真挂起，强制复位避免砖化
            if (currentAcRef.current === ac) {
                currentAcRef.current = null;
                turnGenRef.current++;            // 旧轮 finally 据此跳过状态改动，不误伤后续轮
                setBusy(false);
                setAborting(false);
                flush();
                setRows((prev) => [...prev, { id: nextId.current++, kind: "meta", text: "🛑 已强制中止（底层未响应中断，已复位，可继续对话）" }]);
            }
        }, ABORT_GRACE_MS);
    }, [flush]);

    /** Ctrl+T：切换思考全文显示（仅对 streaming 思考生效；已完成思考进 Static 冻结恒收起）。 */
    const toggleShowThinking = useCallback(() => setShowThinkingText((v) => !v), []);

    const clearRows = useCallback(() => {
        flush();
        setRows([]);
        setRunningAgents(0); // 清屏/载入/新会话路径一并复位计数胶囊（瞬时态不入转录，无需回放）
        toolRowByCallId.current.clear();
    }, [flush]);

    // —— 历史会话载入（/sessions 选择器） ——
    /** 载入指定会话：切换 sessionId + 清屏 + 回放转录，后续 submit 即续接此会话。
     *  ★ I-4 第四批：切出即清旧会话的 allow-session 规则桶（会话结束等价路径——「会话结束自动失效」）。 */
    const loadSession = useCallback(async (id: string) => {
        const prev = sessionIdRef.current;
        if (prev && prev !== id) clearSessionPermissionRules(prev);
        sessionIdRef.current = id;
        lastRunCostRef.current = undefined; // 会话切换：结算单累计随之清零（跨会话花费看 /usage，不串账）
        sessionCostRef.current = undefined;
        lastRunCacheHitRef.current = undefined; // H3：命中率/水位快照同属会话态，随切换清零
        contextUsageRef.current = undefined;
        clearRows();
        try {
            const lines = await readTranscriptLines(id);
            const seeded = buildReplayRows(lines, newRowId);
            if (seeded.length) setRows(seeded);
        } catch { /* 无历史或读取失败 → 空回放，不阻塞 */ }
        pushInfo(`📂 ${S.sessionLoaded(truncateMiddle(id, 12))}`);
    }, [clearRows, pushInfo]);
    /** 关闭选择器并回传结果（null=取消）。 */
    const resolveSession = useCallback((id: string | null) => {
        setPendingSessions((prev) => { prev?.resolve(id); return null; });
    }, []);
    /** 唤出 /sessions 选择器：枚举历史 → 模态选择 → 选定即载入。 */
    const openSessionPicker = useCallback(async () => {
        const sessions = await listSessions();
        if (sessions.length === 0) { pushInfo(S.noHistory); return; }
        const picked = await new Promise<string | null>((resolve) => setPendingSessions({ sessions, resolve }));
        if (picked) await loadSession(picked);
    }, [pushInfo, loadSession]);

    // —— 开新会话（/new，会话历史 UX 补齐：CLI 端此前只能退出重启） ——
    /** /new：显式新建 sessionId（不能只置 null——`--continue` 启动时 initialSessionId 有值，
     *  下轮 getOrCreateSessionId(initialSessionId) 会粘回旧会话）+ 清屏；旧会话文件不动，/sessions 可找回。 */
    const newSession = useCallback(async () => {
        // ★ I-4 第四批：同 loadSession——旧会话的会话级 allow 桶随切换清空
        const prev = sessionIdRef.current;
        if (prev) clearSessionPermissionRules(prev);
        sessionIdRef.current = await getOrCreateSessionId(undefined);
        lastRunCostRef.current = undefined; // 同 loadSession：结算单累计随会话清零
        sessionCostRef.current = undefined;
        lastRunCacheHitRef.current = undefined;
        contextUsageRef.current = undefined;
        clearRows();
        pushInfo(S.sessionNew(truncateMiddle(sessionIdRef.current, 12)));
    }, [clearRows, pushInfo]);

    // —— 会话分叉（/fork 选择器，会话历史 UX ③） ——
    /** 关闭分叉选择器并回传结果（null=取消）。 */
    const resolveFork = useCallback((anchor: ForkAnchor | null) => {
        setPendingFork((prev) => { prev?.resolve(anchor); return null; });
    }, []);
    /** 唤出 /fork 选择器：列当前会话各轮 assistant 检查点 → 选定即 forkSession 派生新会话并载入
     *  （in-process 直调 core 原语，不经 HTTP；源会话 transcript 不动，新会话字节级前缀拷贝）。 */
    const openForkPicker = useCallback(async () => {
        const sid = sessionIdRef.current;
        if (!sid) { pushInfo(S.forkEmpty); return; }
        let anchors: ForkAnchor[] = [];
        try { anchors = listForkAnchors(await readTranscriptLines(sid)); } catch { /* 读失败按无锚点处理 */ }
        if (anchors.length === 0) { pushInfo(S.forkEmpty); return; }
        const picked = await new Promise<ForkAnchor | null>((resolve) => setPendingFork({ anchors, resolve }));
        if (!picked) return;
        try {
            const r = await forkSession(sid, picked.lineId);
            await loadSession(r.sessionId);
            pushInfo(S.forkDone(truncateMiddle(r.sessionId, 12), picked.roundNo));
        } catch (e: any) {
            pushInfo(S.forkFailed(e?.message ?? String(e)));
        }
    }, [pushInfo, loadSession]);

    /** /model 设置模型覆盖（透传 RunAgentOptions.model）并持久化到 prefs.json（重启恢复，picker 与直输两条路都经此）。 */
    const setModelOverride = useCallback((m: string) => {
        modelRef.current = m;
        void writePrefs({ model: m });
    }, []);
    /** /plan-model 设置/清除计划期模型覆盖（CC 多模型对齐方案 A，2026-12-18）：持久化到 prefs.json
     *  planModel 键（与 /model 恒持久化同哲学）。undefined=清除（off / 「跟随会话模型」首项同此）——
     *  patch 里 undefined 键经 JSON.stringify 落盘时被剔除，即移除该键。清除后 core 回落 env 层（未设则跟随会话模型）。 */
    const setPlanModelOverride = useCallback((m: string | undefined) => {
        planModelRef.current = m ?? "";
        void writePrefs(m !== undefined ? { planModel: m } : { planModel: undefined });
    }, []);
    /** 关闭模型选择器并回传结果（null=取消）。 */
    const resolveModel = useCallback((model: string | null) => {
        setPendingModel((prev) => { prev?.resolve(model); return null; });
    }, []);
    /** 唤出 /model 选择器：内置候选清单（对标 Claude Code /model 的固定选项，任意模型 id 仍可直输）
     *  → 模态选择 → 选定即 setModelOverride（切换 + 持久化）。返回所选 id（null=取消），
     *  调用方据此同步展示态（modelDisplay），否则状态栏与下次打开的高亮/「当前」标记停留在旧模型。 */
    const openModelPicker = useCallback(async (): Promise<string | null> => {
        // ★ 候选随 provider（方案 §1 收口 5，2026-12-21）∪ 当前会话模型（#16-③，2026-12-22）：
        //   /model 直输过的自定义 id 不在内置清单时仍可在选择器里再选回（VSCode 并集修复同口径；
        //   CLI 无 models 自定义清单，无替换语义问题）。
        //   ★ #17 跨厂路由（方案 §4 / S8，2026-12-23）：内置源升级为跨厂并集 helper（对方 key 在场
        //     才并对方家族）——双 key 下 /switch 列得出对方家族 id，用户不再须背精确 id。与 VSCode
        //     activate 快照同源（core crossProviderSelectableModels，勿两处各写一份）。
        //   ★ models 接管（2026-12-24 用户拍板「一切以 models 为主」）：config.json models 非空 =
        //     全权候选（配什么弹什么，仅补当前防「当前」标记丢失）；空 = 自动跨厂并集。
        const configured = getGlobalModels();
        const models = configured.length > 0
            ? [...new Set([modelRef.current, ...configured].filter((m): m is string => !!m))]
            : [...new Set([modelRef.current, ...crossProviderSelectableModels()].filter((m): m is string => !!m))];
        const picked = await new Promise<string | null>((resolve) => setPendingModel({ models, resolve }));
        if (picked) {
            setModelOverride(picked);
            pushInfo(S.modelSwitched(picked));
        }
        return picked;
    }, [pushInfo, setModelOverride]);
    /** 唤出 /plan-model 选择器（CC 多模型对齐方案 A，2026-12-18）：复用 /model 的 picker 模态
     *  （current/title/prompt 差异化），候选 = 首项「跟随会话模型」（=清除，回落 env 层）+ SELECTABLE_MODELS。
     *  结果文案就地 pushInfo；计划期模型不进状态栏（/model 语义零污染），无需回传展示态。 */
    const openPlanModelPicker = useCallback(async (): Promise<void> => {
        const followLabel = S.planModelFollowOption;
        // 候选 ∪ 当前计划期模型（#16-③ 同口径）：直输过的自定义 id 不在内置清单时 ●标记/再选回仍可用。
        // ★ #17 跨厂并集 helper 同源（玩法 A 头号场景 = /plan-model glm-5.4，发现路径与 /switch 同口径）
        // ★ models 接管（2026-12-24 同 /switch 口径）：config.json models 非空 = 全权候选。
        const configuredP = getGlobalModels();
        const models = [followLabel, ...(configuredP.length > 0
            ? [...new Set([planModelRef.current, ...configuredP].filter((m): m is string => !!m))]
            : [...new Set([planModelRef.current, ...crossProviderSelectableModels()].filter((m): m is string => !!m))])];
        const picked = await new Promise<string | null>((resolve) =>
            setPendingModel({ models, resolve, current: planModelRef.current || followLabel, title: S.planModelPickerTitle(planModelRef.current || followLabel), prompt: S.planModelPickerPrompt }));
        if (picked == null) return; // Esc 取消，不动现状
        if (picked === followLabel) {
            if (planModelRef.current) clearPlanModelFallback(planModelRef.current);   // ★ 卡 7：清除时清缓存
            setPlanModelOverride(undefined);
            pushInfo(S.planModelCleared);
            return;
        }
        if (planModelRef.current && planModelRef.current !== picked) clearPlanModelFallback(planModelRef.current);   // ★ 卡 7：重设清旧 id 缓存
        setPlanModelOverride(picked);
        pushInfo(S.planModelSet(picked));
    }, [pushInfo, setPlanModelOverride]);

    // —— 回退选择器（★ I-3 第四批 /rewind，对标 VSCode 检查点回滚面板与 CC 形态） ——
    /** 关闭回退选择器并回传结果（null=取消）。 */
    const resolveRewind = useCallback((undoId: string | null) => {
        setPendingRewind((prev) => { prev?.resolve(undoId); return null; });
    }, []);
    /** 唤出 /rewind 选择器：列当前会话未回退的文件改动（listUndoable，新→旧）→ 用户选定 →
     *  restoreByUndoId 选择性回退该检查点（非仅 restoreLast；与模型 undo_restore 同一恢复链路，
     *  含反向备份可逆）。结果文案由 core 返回（成功/已回退过/找不到各有专门提示），busy 由 onSubmit 统一拦截。 */
    const openRewindPicker = useCallback(async () => {
        const sid = sessionIdRef.current;
        if (!sid) { pushInfo(S.rewindNoSession); return; }
        let records: UndoRecord[] = [];
        try { records = await listUndoable(sid); } catch { /* 读失败按无可回退处理 */ }
        if (records.length === 0) { pushInfo(S.rewindEmpty); return; }
        const picked = await new Promise<string | null>((resolve) => setPendingRewind({ records, resolve }));
        if (!picked) return;
        try {
            pushInfo(await restoreByUndoId(picked, sid));
        } catch (e: any) {
            pushInfo(S.rewindFail(e?.message ?? String(e)));
        }
    }, [pushInfo]);

    /** /diff：本 run 文件改动红绿汇总（★ I-3 第四批）。取 lastSubmitAtRef 之后、未回退的 undo 记录，
     *  经 buildRunDiff 装配「最早备份 vs 当前磁盘」净变化 diff 行，以 diff-summary 行推入消息流（进 Static）。 */
    const openDiff = useCallback(async () => {
        const sid = sessionIdRef.current;
        const sinceMs = lastSubmitAtRef.current;
        if (!sid || !sinceMs) { pushInfo(S.diffEmpty); return; }
        let records: UndoRecord[] = [];
        try { records = await listUndoable(sid); } catch { /* 读失败按无改动处理 */ }
        const sinceIso = new Date(sinceMs).toISOString();
        const runRecords = records.filter((r) => (r.timestamp || "") >= sinceIso);
        if (runRecords.length === 0) { pushInfo(S.diffEmpty); return; }
        const files = await buildRunDiff(sid, runRecords);
        if (files.length === 0) { pushInfo(S.diffEmpty); return; }
        setRows((prev) => [...prev, { id: newRowId(), kind: "diff-summary" as const, title: S.diffTitle, files }]);
    }, [pushInfo]);
    /** /plan 切换计划模式（影响下一次 submit 是否走两阶段）。 */
    const setPlanMode = useCallback((on: boolean) => { planModeRef.current = on; }, []);
    const getPlanMode = useCallback(() => planModeRef.current, []);
    /** 计划期模型命令层当前值（/status 经 core resolvePlanModel 解析展示用；""=命令层未设）。 */
    const getPlanModel = useCallback(() => planModelRef.current, []);
    /** /auto 切换自动权限模式（引擎层分类器：工作区内文件编辑自动放行，高危/异常转人工）。 */
    const setAutoMode = useCallback((on: boolean) => { autoModeRef.current = on; }, []);
    const getAutoMode = useCallback(() => autoModeRef.current, []);
    /** /thinking 切换思考等级（off/high/max），影响下一次 runOnce 透传给 model 的 thinking/reasoning_effort。 */
    const setThinkingLevel = useCallback((lvl: ThinkingLevel) => { thinkingLevelRef.current = lvl; }, []);
    const getThinkingLevel = useCallback((): ThinkingLevel => thinkingLevelRef.current, []);
    /** /output-style 切换输出风格（P2-16）：undefined=中性默认，否则注入对应风格 persona。 */
    const setOutputStyle = useCallback((name: string | undefined) => { outputStyleRef.current = name; }, []);
    const getOutputStyle = useCallback((): string | undefined => outputStyleRef.current, []);
    const getArchivedSummary = useCallback((): string => archivedSummaryRef.current, []);
    /** 结算单 getters（statusline D3）：undefined 自动省略键，旧 statusline 命令零破坏。 */
    const getLastRunCostYuan = useCallback((): number | undefined => lastRunCostRef.current, []);
    const getSessionCostYuan = useCallback((): number | undefined => sessionCostRef.current, []);
    /** H3 statusline：最近 run 缓存命中率 / 上下文水位快照（undefined=尚无数据，JSON 自动省略键）。 */
    const getLastRunCacheHitRate = useCallback((): number | undefined => lastRunCacheHitRef.current, []);
    const getLastContextUsage = useCallback((): { used_tokens: number; window_tokens: number; fill_rate: number } | undefined => contextUsageRef.current, []);
    /** 预算设置（成本信任链第二环 E1，/budget）：undefined=不限。 */
    const setBudgetYuan = useCallback((v: number | undefined) => { budgetYuanRef.current = v; }, []);
    const getBudgetYuan = useCallback((): number | undefined => budgetYuanRef.current, []);

    return {
        // 状态
        rows, busy, aborting, runningAgents, showThinkingText, pendingApproval, pendingQuestion, pendingPlan, pendingSessions, pendingFork, pendingModel, pendingRewind,
        sessionIdRef,
        // 动作
        submit, queueInput, abortCurrent, pushUser, pushInfo, pushEvent, runBangCommand,
        askApproval, resolveApproval, resolveQuestion, setPlan, resolvePlan,
        toggleShowThinking, clearRows, setModelOverride, setPlanModelOverride, setPlanMode, getPlanMode, getPlanModel, setAutoMode, getAutoMode,
        setThinkingLevel, getThinkingLevel, setOutputStyle, getOutputStyle, getArchivedSummary,
        getLastRunCostYuan, getSessionCostYuan, setBudgetYuan, getBudgetYuan, getLastRunCacheHitRate, getLastContextUsage,
        openSessionPicker, resolveSession, loadSession, openForkPicker, resolveFork, newSession,
        openModelPicker, openPlanModelPicker, resolveModel, openRewindPicker, resolveRewind, openDiff,
    };
};

export type ChatState = ReturnType<typeof useChatState>;
