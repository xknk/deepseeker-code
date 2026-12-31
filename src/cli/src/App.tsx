/**
 * @file cli/src/App.tsx
 * @description CLI 主界面（对齐 Claude Code 视觉/交互）：
 *  - 已完成消息用 <Static> 只渲染一次（写入滚动缓冲），杜绝流式全量重绘闪屏；动态区只留流式尾巴 + 输入。
 *  - 头部 logo 在 main 启动时打印一次（随对话滚走，符合 CC）；状态条常驻底部。
 *  - 斜杠：未知命令不发给模型；菜单 Enter 执行选中命令。
 *  按键：Ctrl+C 退出 · Esc 中止/清输入 · Ctrl+G 中止 · Ctrl+T 切换思考 · 模态/菜单 ↑↓Enter。
 *  useInput 闭包易过期：input/selectIdx/busy 用 ref 镜像读取最新值。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Static, Text, useApp, useInput, useStdout } from "ink";
import { listCommands } from "@/commands/registry.ts";
import { listOutputStyles } from "@/outputStyles/registry.ts";
import { readStatusLineConfig, type StatusLineConfig } from "@/statusLine/config.ts";
import { readTrustedDirs, untrustDir } from "@/trust/index.ts";
import { runStatusLine, type StatusLineContext } from "@/statusLine/runner.ts";
import { activeProvider } from "@/llm/model.ts";
import { listBackgroundTaskSummaries } from "@/tool/registry/background.ts";
import type { ThinkingLevel } from "@/agent/type.ts";
import { useChatState, type ChatRow } from "./useChatState.ts";
import { THEME } from "./theme.ts";
import { S, LOCAL_COMMAND_NAMES, getLocale, setLocale } from "./strings.ts";
import { writeLocale, readModelPref, readPlanModelPref } from "./prefs.ts";
import type { Locale } from "@/common/index.ts";
import { dimRule, truncateMiddle } from "./util.ts";
import { MessageBlock } from "./components/MessageBlock.tsx";
import { ThinkingBlock } from "./components/ThinkingBlock.tsx";
import { ToolCard } from "./components/ToolCard.tsx";
import { TodosPanel } from "./components/TodosPanel.tsx";
import { ApprovalModal, optionGroupFor } from "./components/ApprovalModal.tsx";
import { QuestionModal } from "./components/QuestionModal.tsx";
import { PlanModal } from "./components/PlanModal.tsx";
import { PlanEditor } from "./components/PlanEditor.tsx";
import { SessionPicker } from "./components/SessionPicker.tsx";
import { ForkPicker } from "./components/ForkPicker.tsx";
import { ModelPicker } from "./components/ModelPicker.tsx";
import { RewindPicker } from "./components/RewindPicker.tsx";
import { DiffSummaryCard } from "./components/DiffSummaryCard.tsx";
import { SlashMenu, type MenuEntry } from "./components/SlashMenu.tsx";
import { MultilineInput } from "./components/MultilineInput.tsx";
import { StatusStrip } from "./components/StatusStrip.tsx";
import { TopPanel } from "./components/TopPanel.tsx";
import { inspectUsage, inspectContext, inspectPermissions, inspectMcp, inspectHooks, inspectDebug } from "@/observability/inspect.ts";
import { restoreLast } from "@/tool/undo/restore.ts";
import { clearPlanModelFallback } from "@/llm/planModelFallback.ts";   // ★ 卡 7：/plan-model 重设清不可用缓存
import { resolvePlanModel } from "@/serve/chatProcessing.ts";

const CWD = process.cwd();

/** 单行渲染分发：tool/thinking/todos 走专用组件，其余走 MessageBlock。 */
const RowView = ({ row, wrapW, streamTail, showThinking }: { row: ChatRow; wrapW: number; streamTail?: number; showThinking?: boolean }): React.ReactElement => {
    if (row.kind === "todos") return <TodosPanel todos={row.todos} wrapW={wrapW} />;
    if (row.kind === "tool") return <ToolCard toolName={row.toolName} args={row.args} result={row.result} ok={row.ok} status={row.status} progress={row.progress} wrapW={wrapW} durationMs={row.durationMs} />;
    if (row.kind === "diff-summary") return <DiffSummaryCard title={row.title} files={row.files} wrapW={wrapW} />;
    if (row.kind === "thinking") return <ThinkingBlock streaming={row.streaming ?? false} startedAt={row.startedAt} durationMs={row.durationMs} tokens={row.tokens} text={row.text} expanded={showThinking} wrapW={wrapW} />;
    // ★ 每轮对话（user 提问）前加淡色横线，视觉分隔各轮，便于在长对话中定位（user 提问 + assistant 回复 = 一个轮次单元）
    if (row.kind === "user") {
        return (
            <Box flexDirection="column" marginTop={1}>
                <Text color={THEME.grayDim}>{"─".repeat(Math.max(8, wrapW))}</Text>
                <MessageBlock row={row} wrapW={wrapW} streamTail={streamTail} />
            </Box>
        );
    }
    return <MessageBlock row={row} wrapW={wrapW} streamTail={streamTail} />;
};

/** 是否留在动态区：仅流式中的 assistant/thinking、运行中的 tool、活动中的 todos 行、压缩进度瞬态行。
 *  ★ 思考行完成后回 Static——之前"始终动态"导致已完成的思考堆积在末尾（消息混乱）。
 *  ★ todos 行 active 时留动态区随状态刷新；pushUser 冻结为 Static，留在原位（新消息上方）。
 *  ★ compact-progress 行生命周期内原位刷新（P1-3），完成即被删除（永进 Static）。
 *  ★ subagent-progress 行同理（P3-7）：子 agent 干活期间原位刷新瞬态行。 */
const isDynamicRow = (r: ChatRow): boolean =>
    (r.kind === "assistant" && !!r.streaming) ||
    (r.kind === "thinking" && !!r.streaming) ||
    (r.kind === "tool" && r.status === "running") ||
    (r.kind === "todos" && !!r.active) ||
    r.kind === "compact-progress" ||
    r.kind === "subagent-progress";

/** 底部「生成中」行的 braille 帧表（与 Ink Spinner dots 同源）。
 *  ★ 动画只允许出现在这一行——工具卡内严禁逐帧动画（Ink 擦除失准会把上一帧叠在下面，
 *    历史上表现为同一工具出现两行不同的 ⠋/⠸，见 components/ToolCard.tsx 头注）。 */
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export const App = ({ resumeSessionId, initialPlanMode, initialAutoMode, initialIncludeProject, engineReady }: { resumeSessionId?: string; initialPlanMode?: boolean; initialAutoMode?: boolean; initialIncludeProject?: boolean; engineReady: Promise<unknown> }): React.ReactElement => {
    const state = useChatState(resumeSessionId, initialPlanMode, initialAutoMode);
    const { exit } = useApp();
    const { stdout } = useStdout();
    const cols = stdout?.columns ?? 80;
    const wrapW = Math.max(16, cols - 2);
    /** 流式正文动态区保留的尾部行数：终端高度 - 预留（任务面板/生成指示/输入/状态/留白）。
     *  稳定动态区高度 → 治闪屏/错位；收尾后整行进 Static 渲染全文，不丢内容。
     *  ★ rows-18（原 -12）：Ink log-update 全量擦写动态区，高度越低越不闪；30 行终端→12 行尾巴。
     *  ★ cap 14（治"生成过多闪屏"）：大终端按 rows-18 会算出几十行尾巴，擦写面积大→闪；
     *    取尾部 14 行已够流式上下文，封顶后动态区高度与终端高度解耦，大屏不再更闪。 */
    const streamTail = Math.min(Math.max(4, (stdout?.rows ?? 24) - 18), 14);

    const [input, setInput] = useState("");
    const [cursor, setCursor] = useState(0);
    const [selectIdx, setSelectIdx] = useState(0);
    const [modelDisplay, setModelDisplay] = useState(activeProvider.fallbackModel);   // ★ 智谱接入（方案 §1 收口 3）：启动显示当前厂商默认模型
    /** 语言切换计数器：setLocale 后 setTick 触发重渲染，刷新界面文案（S 在 render 期读取）。 */
    const [tick, setTick] = useState(0);
    /** 引擎就绪标记：main 后台跑 initEngine（MCP/skills/commands），就绪后刷新斜杠菜单自定义命令。
     *  UI 先行渲染不等待引擎——首次提交前 gate（见 ensureEngine）。 */
    const [engineReadyFlag, setEngineReadyFlag] = useState(false);
    useEffect(() => {
        let alive = true;
        void engineReady.then(() => { if (alive) setEngineReadyFlag(true); });
        return () => { alive = false; };
    }, [engineReady]);
    /** 计划方案编辑相位：pendingPlan 下选「修改」进入编辑器，预填原方案；Enter 确认 / Esc 取消回选项。 */
    const [planEditing, setPlanEditing] = useState(false);
    const [planDraft, setPlanDraft] = useState("");
    const [planCursor, setPlanCursor] = useState(0);
    /** ★ I-6 审批「查看完整内容」展开态（f 切换；模态开合时重置，见下方 effect）。 */
    const [approvalFull, setApprovalFull] = useState(false);
    /** P2-12 提问模态：qCursor=选项光标（0..n-1 选项，n=Other 自由输入行），qChecked=多选已勾选项集合。 */
    const [qCursor, setQCursor] = useState(0);
    const [qChecked, setQChecked] = useState<Set<number>>(new Set());
    /** Other 自由输入编辑态：内嵌 MultilineInput 接管打字（同 PlanEditor 模式，主输入框此时 inactive）。 */
    const [qEditing, setQEditing] = useState(false);
    const [qDraft, setQDraft] = useState("");
    const [qDraftCursor, setQDraftCursor] = useState(0);
    /** ★ #18 拒绝附指令：选中拒绝项 Enter 进入备注编辑态（denyNoteFocus，MultilineInput 接管打字，
     *  同 QuestionModal Other 模式）；Esc 清空失焦回导航，模态开合即重置（effect 见下方）。 */
    const [approvalEditing, setApprovalEditing] = useState(false);
    const [approvalNote, setApprovalNote] = useState("");
    const [approvalNoteCursor, setApprovalNoteCursor] = useState(0);
    const qCursorRef = useRef(0);
    const qCheckedRef = useRef<Set<number>>(new Set());
    const qEditingRef = useRef(false);
    const qDraftRef = useRef("");
    const denyNoteFocusRef = useRef(false); // ★ #18：备注编辑态镜像 ref（useInput 闭包读）
    const approvalNoteRef = useRef("");

    const inputRef = useRef(input);
    const selectIdxRef = useRef(selectIdx);
    const busyRef = useRef(state.busy);
    const planEditingRef = useRef(false);
    const planDraftRef = useRef("");
    inputRef.current = input;
    selectIdxRef.current = selectIdx;
    busyRef.current = state.busy;
    planEditingRef.current = planEditing;
    planDraftRef.current = planDraft;
    qCursorRef.current = qCursor;
    qCheckedRef.current = qChecked;
    qEditingRef.current = qEditing;
    qDraftRef.current = qDraft;
    denyNoteFocusRef.current = approvalEditing;
    approvalNoteRef.current = approvalNote;

    // ★ P2-16 statusline（对标 Claude Code）：加载用户 settings.json 的 statusLine.command，
    //   按轮次边界 + 5s 慢速轮询刷新底部状态栏；无配置则全程跳过（零开销）。出错保留上次好值防闪烁。
    const statusLineCfgRef = useRef<StatusLineConfig | null>(null);
    const statusLineRunRef = useRef(false);
    const [statusLineText, setStatusLineText] = useState("");
    /** 组装上下文并执行一次状态栏命令；cfg 缺失/重入中 → 直接返回。 */
    const refreshStatusLine = useCallback(async () => {
        const cfg = statusLineCfgRef.current;
        if (!cfg || statusLineRunRef.current) return;
        statusLineRunRef.current = true;
        try {
            const ctx: StatusLineContext = {
                session_id: state.sessionIdRef.current ?? "",
                cwd: CWD,
                model: modelDisplay,
                state: state.aborting ? "aborting" : state.busy ? "busy" : "idle",
                plan_mode: state.getPlanMode(),
                auto_mode: state.getAutoMode(),
                output_style: state.getOutputStyle() ?? null,
                workspace: { current_dir: CWD, project_dir: CWD },
                last_run_cost_yuan: state.getLastRunCostYuan(), // 结算单（成本信任链 D3）：undefined 自动省略键
                session_cost_yuan: state.getSessionCostYuan(),
                last_run_cache_hit_rate: state.getLastRunCacheHitRate(), // H3：undefined 自动省略键
                context: state.getLastContextUsage(), // H3 水位：undefined 自动省略键
            };
            const text = await runStatusLine(cfg, ctx);
            if (text) setStatusLineText(text); // 仅非空更新；出错/超时返回 "" → 保留上次好值
        } finally {
            statusLineRunRef.current = false;
        }
    }, [modelDisplay, state.busy, state.aborting, state.getPlanMode, state.getAutoMode, state.getOutputStyle, state.sessionIdRef, state.getLastRunCostYuan, state.getSessionCostYuan, state.getLastRunCacheHitRate, state.getLastContextUsage]);
    const refreshStatusLineRef = useRef(refreshStatusLine);
    refreshStatusLineRef.current = refreshStatusLine;
    // 挂载时加载配置并首刷
    useEffect(() => {
        void (async () => {
            statusLineCfgRef.current = await readStatusLineConfig(initialIncludeProject ?? false); // 信任闸门：未信任时不读项目级 statusLine（其 command 以 shell 执行）
            await refreshStatusLineRef.current();
        })();
    }, []);
    // 启动恢复上次 /model 选择（prefs.json.model）：runOnce 每次 submit 才读 modelRef，首刷前完成即可，无竞态
    // ★ 同恢复 /plan-model（prefs.json.planModel，方案 A）：仅进 planModelRef，无状态栏展示态
    useEffect(() => {
        void (async () => {
            const saved = await readModelPref();
            if (saved) { state.setModelOverride(saved); setModelDisplay(saved); }
            const savedPlan = await readPlanModelPref();
            if (savedPlan) state.setPlanModelOverride(savedPlan);
        })();
        // 仅挂载时执行一次
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    // 轮次边界（busy/aborting/模型 翻转）刷新
    useEffect(() => { void refreshStatusLineRef.current(); }, [state.busy, state.aborting, modelDisplay]);
    // 慢速 idle 轮询（5s），让状态栏反映命令内部的时间敏感信息（如 git 分支/时钟）
    useEffect(() => {
        const id = setInterval(() => { void refreshStatusLineRef.current(); }, 5000);
        return () => clearInterval(id);
    }, []);
    // ★ 后台任务胶囊（2026-12-11 对标 CC "N tasks"）：2s 轮询 core 注册表 running 计数（进程内 Map，零开销），
    //   >0 时 StatusStrip 加一段「● 后台任务 N」；customLine 用户态替代内置行时刻意仍隐藏（自定义行是用户完整接管）。
    const [bgRunning, setBgRunning] = useState(0);
    useEffect(() => {
        let alive = true;
        const tick = (): void => {
            try {
                const n = listBackgroundTaskSummaries().filter((t) => t.status === "running").length;
                if (alive) setBgRunning(n);
            } catch { /* 注册表读取异常静默：胶囊缺位不伤主流程 */ }
        };
        tick();
        const id = setInterval(tick, 2000);
        return () => { alive = false; clearInterval(id); };
    }, []);

    const staticRows = useMemo(() => state.rows.filter((r) => !isDynamicRow(r)), [state.rows]);
    const dynamicRows = useMemo(() => state.rows.filter(isDynamicRow), [state.rows]);

    // ★ 顶部双列卡片作为 Static 首项：位于最顶端、只渲染一次（零闪屏），随对话超过屏幕后滚走（同 Claude Code）。
    type StaticItem = { id: number; kind: "__header" } | ChatRow;
    const HEADER_ITEM: StaticItem = { id: -1, kind: "__header" };
    const staticItems = useMemo<StaticItem[]>(() => [HEADER_ITEM, ...staticRows], [staticRows]);

    // 斜杠菜单条目：本地命令 + 核心注册命令（本地优先去重）
    const menuEntries = useMemo<MenuEntry[]>(() => {
        const descOf = (name: string): string => {
            switch (name) {
                case "help": return S.cmdHelp;
                case "status": return S.cmdStatus;
                case "plan": return S.cmdPlan;
                case "auto": return S.cmdAuto;
                case "model": return S.cmdModel;
                case "switch": return S.cmdSwitch;
                case "plan-model": return S.cmdPlanModel;
                case "thinking": return S.cmdThinking;
                case "lang": return S.cmdLang;
                case "output-style": return S.cmdOutputStyle;
                case "new": return S.cmdNew;
                case "sessions": return S.cmdSessions;
                case "fork": return S.cmdFork;
                case "undo": return S.cmdUndo;
                case "usage": return S.cmdUsage;
                case "rewind": return S.cmdRewind;
                case "diff": return S.cmdDiff;
                case "budget": return S.cmdBudget;
                case "context": return S.cmdContext;
                case "permissions": return S.cmdPermissions;
                case "mcp": return S.cmdMcp;
                case "hooks": return S.cmdHooks;
                case "trust": return S.cmdTrust;
                case "debug": return S.cmdDebug;
                case "clear": return S.cmdClear;
                case "exit": return S.cmdExit;
                default: return "";
            }
        };
        const map = new Map<string, MenuEntry>();
        for (const name of LOCAL_COMMAND_NAMES) map.set(name, { name, description: descOf(name) });
        for (const c of listCommands()) if (!map.has(c.name)) map.set(c.name, { name: c.name, description: c.description });
        return [...map.values()];
        // tick 用于语言切换后重算描述（S.cmdXxx 随 locale 变）；engineReadyFlag 用于引擎后台
        // 就绪后重扫 listCommands()（自定义命令在 initEngine 期间注册）；两者均不在体内直接引用。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [tick, engineReadyFlag]);
    const filteredCommands = useMemo(() => {
        if (!input.startsWith("/")) return [];
        const q = input.slice(1).toLowerCase();
        return menuEntries.filter((c) => c.name.toLowerCase().startsWith(q));
    }, [input, menuEntries]);

    const menuActive = state.pendingApproval != null || state.pendingQuestion != null || state.pendingPlan != null || state.pendingSessions != null || state.pendingFork != null || state.pendingModel != null || state.pendingRewind != null;
    /** 底部「生成中」行动画时钟：120ms 一帧 braille + 1s 粒度秒表。
     *  仅 busy 且无模态时走 setInterval 逐帧重绘——模态打开时动态区必须零额外重绘（治闪屏，
     *  见 cli-render-flicker 记忆）。起点存 ref：模态开合停/启帧但秒表连续；帧取自 Date.now()
     *  整除区间，interval 抖动不跳帧。 */
    const [busyClock, setBusyClock] = useState({ frame: 0, sec: 0 });
    const busyStartRef = useRef(0);
    useEffect(() => {
        if (!state.busy) {
            busyStartRef.current = 0;
            setBusyClock((c) => (c.frame === 0 && c.sec === 0 ? c : { frame: 0, sec: 0 }));
            return;
        }
        if (busyStartRef.current === 0) busyStartRef.current = Date.now();
        if (menuActive) return; // 模态独占动态区，停帧
        const drive = () => setBusyClock({
            frame: Math.floor(Date.now() / 120) % SPINNER_FRAMES.length,
            sec: Math.floor((Date.now() - busyStartRef.current) / 1000),
        });
        drive();
        const t = setInterval(drive, 120);
        return () => clearInterval(t);
    }, [state.busy, menuActive]);
    const slashVisible = !menuActive && input.startsWith("/") && filteredCommands.length > 0;
    // ★ 斜杠菜单时输入仍活跃（suppressSubmit 仅把 Enter 交 App 执行选中命令）：可继续打字过滤命令、
    //   Tab 补全后输参数（如 /thinking max）。仅模态打开时才禁用输入。
    const inputActive = !menuActive;

    useEffect(() => { setSelectIdx(0); setPlanEditing(false); setApprovalFull(false); setApprovalEditing(false); setApprovalNote(""); setApprovalNoteCursor(0); }, [state.pendingApproval, state.pendingQuestion, state.pendingPlan, state.pendingSessions, state.pendingFork, state.pendingModel, state.pendingRewind, slashVisible, filteredCommands.length]);
    // ★ 提问模态打开/切换时重置光标、已勾选与 Other 编辑态
    useEffect(() => { setQCursor(0); setQChecked(new Set()); setQEditing(false); setQDraft(""); setQDraftCursor(0); }, [state.pendingQuestion]);
    // ★ 模型选择器打开时初始定位到当前模型所在行（不在清单则落 0）；/plan-model 选择器以 current 差异化
    useEffect(() => {
        if (state.pendingModel) {
            const cur = state.pendingModel.current ?? modelDisplay;
            const idx = state.pendingModel.models.indexOf(cur);
            setSelectIdx(idx >= 0 ? idx : 0);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [state.pendingModel]);

    // —— 本地斜杠命令（异步：可观测性命令需读 trace / MCP / store）——
    const runLocalSlash = async (text: string): Promise<boolean> => {
        const [cmd, ...rest] = text.trim().split(/\s+/);
        const arg = rest.join(" ");
        switch (cmd) {
            case "/exit":
            case "/quit":
                exit();
                return true;
            case "/clear":
                state.clearRows();
                return true;
            case "/new":
                // 生成中拒绝换会话：清屏会冲掉进行中的输出行，且旧轮 finally 还会写回旧会话
                if (state.busy) { state.pushInfo(S.sessionNewBusy); return true; }
                void state.newSession();
                return true;
            case "/sessions":
                void state.openSessionPicker();
                return true;
            case "/fork":
                void state.openForkPicker();
                return true;
            case "/undo": {
                // ★ I-3（内核审查报告第三批，2026-10-20）：CLI 文件恢复入口——B 方案快路径的安全叙事
                //   依赖「放行即可回滚」，CLI 此前无恢复入口。/undo = restoreLast（恢复最近一次写操作，
                //   LIFO 弹栈；重复执行沿反向备份记录逐步回走，含"撤销撤销"）。结果文案由 core 返回
                //   （成功含恢复详情 + 反向备份 id，无可回退项有专门提示）。busy 时 onSubmit 统一拦截，
                //   不存在与在途工具写盘的竞态。
                const sid = state.sessionIdRef.current;
                if (!sid) { state.pushInfo(S.undoNoSession); return true; }
                state.pushInfo(await restoreLast(sid));
                return true;
            }
            case "/rewind":
                // ★ I-3 第四批：按检查点选择回退——listUndoable 列表 → 选择器 → restoreByUndoId 选择性 restore
                void state.openRewindPicker();
                return true;
            case "/diff":
                // ★ I-3 第四批：本 run 改动红绿汇总（最早备份 vs 当前磁盘净变化，进 Static 消息流）
                void state.openDiff();
                return true;
            case "/help":
                state.pushInfo(S.helpText(modelDisplay, state.getThinkingLevel(), getLocale()));
                return true;
            case "/status":
                // ★ 计划期模型行（方案 A §2.6，与 VSCode cpStatus 对称）：生效值经 core resolvePlanModel
                //   解析（命令层 > env 层，单一事实源）——两层都未设（空串）不显示该行，客户端不复刻回退。
                state.pushInfo(S.statusText(modelDisplay, state.getThinkingLevel(), state.getPlanMode(), getLocale(), CWD, resolvePlanModel(state.getPlanModel()) || undefined));
                return true;
            case "/usage":
                state.pushInfo(await inspectUsage(state.sessionIdRef.current ?? "", getLocale()));
                return true;
            case "/context":
                state.pushInfo(await inspectContext(state.sessionIdRef.current ?? "", getLocale()));
                return true;
            case "/permissions":
                state.pushInfo(inspectPermissions(getLocale()));
                return true;
            case "/mcp":
                state.pushInfo(await inspectMcp(getLocale()));
                return true;
            case "/hooks":
                state.pushInfo(inspectHooks(getLocale()));
                return true;
            case "/trust": {
                const trusted = await readTrustedDirs();
                if (!arg) {
                    if (trusted.length === 0) { state.pushInfo(S.trustEmpty); return true; }
                    const list = trusted.map((d, i) => `  [${i}] ${d}`).join("\n");
                    state.pushInfo(S.trustList(list));
                    return true;
                }
                const idx = Number(arg);
                const target = Number.isInteger(idx) && idx >= 0 && idx < trusted.length ? trusted[idx] : arg;
                const removed = await untrustDir(target);
                state.pushInfo(removed ? S.trustRemoved(target) : S.trustNotFound(target));
                return true;
            }
            case "/debug":
                state.pushInfo(inspectDebug(state.sessionIdRef.current ?? "", getLocale()));
                return true;
            case "/archive": {
                // 最近一次压缩的归档摘要（compact.done 随事件下发；运行时态，重启后为空）
                const s = state.getArchivedSummary();
                state.pushInfo(s ? S.archiveSummary(s) : S.archiveNone);
                return true;
            }
            case "/plan": {
                const on = !state.getPlanMode();
                state.setPlanMode(on);
                state.pushInfo(S.planModeSet(on));
                return true;
            }
            case "/budget": {
                // 预算制运行（成本信任链第二环 E1）：/budget 0.5 设置每主 run 上限 · /budget off 关闭 · /budget 查看
                const v = arg.trim().toLowerCase();
                if (!v) {
                    const b = state.getBudgetYuan();
                    const last = state.getLastRunCostYuan();
                    state.pushInfo(S.budgetView(b, last));
                    return true;
                }
                if (v === "off" || v === "0") { state.setBudgetYuan(undefined); state.pushInfo(S.budgetOff); return true; }
                const n = Number(v);
                if (!Number.isFinite(n) || n <= 0) { state.pushInfo(S.budgetUsage); return true; }
                state.setBudgetYuan(n);
                state.pushInfo(S.budgetSet(n));
                return true;
            }
            case "/auto": {
                const on = !state.getAutoMode();
                state.setAutoMode(on);
                state.pushInfo(S.autoModeSet(on));
                return true;
            }
            case "/model":
                if (!arg) {
                    state.pushInfo(S.modelUsage(modelDisplay)); // /model 本义=直输模型名；无参只提示
                    return true;
                }
                state.setModelOverride(arg);
                setModelDisplay(arg);
                state.pushInfo(S.modelSwitched(arg));
                return true;
            case "/switch":
                // 候选模型选择器（内置清单；VSCode 端可经设置项 deepseekerCode.models 扩充）。
                // 选中后同步 modelDisplay：/model 直输路径两态同更（上方 case），picker 路径此前漏了展示态
                void state.openModelPicker().then((picked) => { if (picked) setModelDisplay(picked); });
                return true;
            case "/plan-model": {
                // 计划期模型覆盖（CC 多模型对齐方案 A，2026-12-18）：/plan-model <id> 直输 · off 清除 · 无参弹选择器。
                // 仅 planMode=true 的 run 生效（core 双层解析：命令层 > env DEEP_SEEK_PLAN_MODEL > 跟随会话模型）；
                // 与 /model 相互独立，实现期模型永远走 /model 链路。
                // ★ 卡 7（2026-12-31）：重设/清除时清该 id 的不可用缓存（充值/配 key 后给一次重试机会）。
                const a = arg.trim();
                if (!a) { void state.openPlanModelPicker(); return true; }
                if (a.toLowerCase() === "off") {
                    const prev = state.getPlanModel();
                    if (prev) clearPlanModelFallback(prev);
                    state.setPlanModelOverride(undefined); state.pushInfo(S.planModelCleared); return true;
                }
                clearPlanModelFallback(a);
                state.setPlanModelOverride(a);
                state.pushInfo(S.planModelSet(a));
                return true;
            }
            case "/thinking": {
                const lvl = arg.toLowerCase();
                if (arg && lvl !== "off" && lvl !== "high" && lvl !== "max") {
                    state.pushInfo(S.thinkingInvalid(arg));
                    return true;
                }
                if (!arg) {
                    state.pushInfo(S.thinkingCurrent(state.getThinkingLevel()));
                    return true;
                }
                state.setThinkingLevel(lvl as ThinkingLevel);
                state.pushInfo(S.thinkingSet(lvl));
                return true;
            }
            case "/lang": {
                const l = arg.toLowerCase();
                if (arg && l !== "zh" && l !== "en") {
                    state.pushInfo(S.langInvalid(arg));
                    return true;
                }
                if (!arg) {
                    state.pushInfo(S.langCurrent());
                    return true;
                }
                setLocale(l as Locale);
                void writeLocale(l as Locale);   // 持久化（异步，不阻塞）
                setTick((t) => t + 1);            // 触发重渲染，刷新界面文案
                state.pushInfo(S.langSet(l));
                return true;
            }
            case "/output-style": {
                const styles = listOutputStyles();
                if (styles.length === 0) { state.pushInfo(S.outputStyleNone()); return true; }
                const listText = styles.map((s) => `  · ${s.name} — ${s.description}`).join("\n");
                if (!arg) {
                    const cur = state.getOutputStyle();
                    state.pushInfo(`${S.outputStyleCurrent(cur)}\n${listText}\n${S.outputStyleHint()}`);
                    return true;
                }
                const a = arg.toLowerCase();
                if (a === "off" || a === "none" || a === "default") {
                    state.setOutputStyle(undefined);
                    state.pushInfo(S.outputStyleCleared());
                    return true;
                }
                if (!styles.some((s) => s.name === a)) {
                    state.pushInfo(`${S.outputStyleUnknown(arg)}\n${listText}`);
                    return true;
                }
                state.setOutputStyle(a);
                state.pushInfo(S.outputStyleSet(a));
                return true;
            }
            default:
                return false;
        }
    };

    /** 引擎就绪闸门：后台 initEngine 未完成时提示并等待（MCP 工具/自定义命令随后可用）。 */
    const ensureEngine = async (): Promise<void> => {
        if (engineReadyFlag) return;
        state.pushInfo(S.engineLoading);
        await engineReady;
    };

    /** 执行斜杠命令：本地优先 → 注册命令（expandSlashCommand 展开）→ 未知则提示，绝不把 `/xxx` 发给模型。 */
    const executeSlash = async (fullText: string): Promise<void> => {
        const text = fullText.trim();
        if (!text.startsWith("/")) { await state.submit(text); return; }
        await ensureEngine();
        if (await runLocalSlash(text)) return;
        const name = text.slice(1).split(/\s+/)[0] ?? "";
        if (listCommands().some((c) => c.name === name)) { await state.submit(text); return; }
        state.pushInfo(S.unknownCmd(name));
    };

    const onSubmit = async () => {
        const v = inputRef.current.trim();
        if (!v) return;
        if (busyRef.current) {
            // ★ inbox steering：busy 期间普通输入排队至回合边界送达模型；斜杠命令/`!` 直执行不排队
            //   （需本地立即执行，与"发给模型的补充指示"语义不符），仍走 busy 提示（输入框不清）。
            if (!v.startsWith("/") && !v.startsWith("!") && state.queueInput(v)) {
                setInput("");
                setCursor(0);
            } else {
                state.pushEvent({ type: "error", message: S.busyBlockSend });
            }
            return;
        }
        setInput("");
        setCursor(0);
        if (v.startsWith("!")) { await state.runBangCommand(v); return; }
        if (v.startsWith("/")) { await executeSlash(v); return; }
        await ensureEngine();
        await state.submit(v);
    };

    /** 计划编辑器确认（编辑态 Enter）：空方案不确认；否则以编辑后方案接受。 */
    const confirmPlanEdit = () => {
        if (!planDraftRef.current.trim()) { state.pushInfo(S.planEditEmpty); return; }
        state.resolvePlan({ action: 'accept', plan: planDraftRef.current });
    };

    /** Other 自由输入提交（编辑态 Enter）：空文本不提交；多选已勾选项随 freeText 一并回传。 */
    const confirmQuestionDraft = () => {
        const q = state.pendingQuestion?.req;
        const text = qDraftRef.current.trim();
        if (!q || !text) return;
        const sel = q.multiSelect
            ? [...qCheckedRef.current].sort((a, b) => a - b).map(i => q.options[i]?.label).filter(Boolean)
            : [];
        state.resolveQuestion({ selected: sel, freeText: text });
    };

    /** ★ #18 拒绝附指令提交（备注编辑态 Enter）：有内容→deny+note 对象形态回灌模型；空→纯拒绝。 */
    const confirmApprovalNote = () => {
        const note = approvalNoteRef.current.trim();
        state.resolveApproval(note ? { decision: 'deny', message: note } : 'deny');
    };

    // —— 全局按键分发（模态优先） ——
    useInput((ch, key) => {
        if (key.ctrl && ch === "c") { exit(); return; }
        if (state.pendingApproval) {
            // ★ A1 场景化选项组（#18）：导航与 ApprovalModal 渲染共用 optionGroupFor(toolName, cause) 同源结果，
            //   防「键盘选到隐藏项 / 下标错位」（read_mcp_resource/get_mcp_prompt 与 cause=sensitive-file
            //   收窄两档，其余全四项）。
            const decisions = optionGroupFor(state.pendingApproval.toolName, state.pendingApproval.cause).map((o) => o.value);
            // ★ #18 拒绝附指令：备注编辑态（denyNoteFocus）——MultilineInput 接管字符/↑↓/Enter，
            //   本层只认 Esc（清空失焦回导航态）。Enter 由 MultilineInput onSubmit 进 confirmApprovalNote。
            if (denyNoteFocusRef.current) {
                if (key.escape || (key.ctrl && ch === "g")) { setApprovalEditing(false); setApprovalNote(""); setApprovalNoteCursor(0); }
                return;
            }
            if (ch === "f" || ch === "F") { setApprovalFull((v) => !v); return; } // ★ I-6：查看/收起完整内容
            if (key.upArrow) setSelectIdx((i) => (i - 1 + decisions.length) % decisions.length);
            else if (key.downArrow) setSelectIdx((i) => (i + 1) % decisions.length);
            else if (key.return) {
                // ★ #18：Enter 在拒绝项上 = 进入备注编辑态（Esc 仍是纯拒绝一键，现状不变）；其余选项照旧直提
                const d = decisions[selectIdxRef.current] ?? 'deny';
                if (d === 'deny') { setApprovalEditing(true); }
                else state.resolveApproval(d);
            }
            else if (key.escape || (key.ctrl && ch === "g")) state.resolveApproval('deny');
            return;
        }
        if (state.pendingQuestion) {
            const q = state.pendingQuestion.req;
            const n = q.options.length + 1; // 光标范围含末行 Other 自由输入档
            const multi = !!q.multiSelect;
            if (qEditingRef.current) {
                // Other 编辑态：内嵌 MultilineInput 接管打字，本层仅处理 Esc 返回选项
                if (key.escape || (key.ctrl && ch === "g")) { setQEditing(false); setQDraft(""); setQDraftCursor(0); }
                return;
            }
            if (key.upArrow) setQCursor((i) => (i - 1 + n) % n);
            else if (key.downArrow) setQCursor((i) => (i + 1) % n);
            else if (multi && ch === " ") {
                // Other 行 Space = 进入自由输入（勾选语义仅对选项行生效）
                if (qCursorRef.current >= q.options.length) { setQDraft(""); setQDraftCursor(0); setQEditing(true); }
                else setQChecked((prev) => { const nx = new Set(prev); nx.has(qCursorRef.current) ? nx.delete(qCursorRef.current) : nx.add(qCursorRef.current); return nx; });
            } else if (key.return) {
                if (qCursorRef.current >= q.options.length) { setQDraft(""); setQDraftCursor(0); setQEditing(true); }
                else if (multi) {
                    const sel = qCheckedRef.current.size > 0
                        ? [...qCheckedRef.current].sort((a, b) => a - b).map(i => q.options[i]?.label).filter(Boolean)
                        : [q.options[qCursorRef.current]?.label].filter(Boolean);
                    state.resolveQuestion({ selected: sel });
                } else {
                    state.resolveQuestion({ selected: [q.options[qCursorRef.current]?.label].filter(Boolean) });
                }
            } else if (key.escape || (key.ctrl && ch === "g")) state.resolveQuestion({ selected: [] });
            return;
        }
        if (state.pendingPlan) {
            // 编辑态：仅 Esc/Ctrl+G 取消回选项；其余按键交给 PlanEditor 的 MultilineInput 处理
            if (planEditingRef.current) {
                if (key.escape || (key.ctrl && ch === "g")) setPlanEditing(false);
                return;
            }
            if (key.upArrow) setSelectIdx((i) => (i - 1 + 4) % 4);
            else if (key.downArrow) setSelectIdx((i) => (i + 1) % 4);
            else if (key.return) {
                const idx = selectIdxRef.current;
                if (idx === 0) state.resolvePlan({ action: 'accept', autoExecute: true });
                else if (idx === 1) state.resolvePlan({ action: 'accept', autoExecute: false });
                else if (idx === 2) {
                    // 进入编辑器，预填原方案、光标置末尾
                    setPlanDraft(state.pendingPlan.plan);
                    setPlanCursor(state.pendingPlan.plan.length);
                    setPlanEditing(true);
                } else state.resolvePlan({ action: 'reject' });
            } else if (key.escape || (key.ctrl && ch === "g")) state.resolvePlan({ action: 'reject' });
            return;
        }
        if (state.pendingSessions) {
            const list = state.pendingSessions.sessions;
            if (key.upArrow) setSelectIdx((i) => (i - 1 + list.length) % list.length);
            else if (key.downArrow) setSelectIdx((i) => (i + 1) % list.length);
            else if (key.return) {
                const sel = list[Math.min(selectIdxRef.current, list.length - 1)];
                state.resolveSession(sel?.sessionId ?? null);
            }
            else if (key.escape || (key.ctrl && ch === "g")) state.resolveSession(null);
            return;
        }
        if (state.pendingFork) {
            const list = state.pendingFork.anchors;
            if (key.upArrow) setSelectIdx((i) => (i - 1 + list.length) % list.length);
            else if (key.downArrow) setSelectIdx((i) => (i + 1) % list.length);
            else if (key.return) {
                const sel = list[Math.min(selectIdxRef.current, list.length - 1)];
                state.resolveFork(sel ?? null);
            }
            else if (key.escape || (key.ctrl && ch === "g")) state.resolveFork(null);
            return;
        }
        if (state.pendingModel) {
            const list = state.pendingModel.models;
            if (key.upArrow) setSelectIdx((i) => (i - 1 + list.length) % list.length);
            else if (key.downArrow) setSelectIdx((i) => (i + 1) % list.length);
            else if (key.return) {
                const sel = list[Math.min(selectIdxRef.current, list.length - 1)];
                state.resolveModel(sel ?? null);
            }
            else if (key.escape || (key.ctrl && ch === "g")) state.resolveModel(null);
            return;
        }
        if (state.pendingRewind) {
            const list = state.pendingRewind.records;
            if (key.upArrow) setSelectIdx((i) => (i - 1 + list.length) % list.length);
            else if (key.downArrow) setSelectIdx((i) => (i + 1) % list.length);
            else if (key.return) {
                const sel = list[Math.min(selectIdxRef.current, list.length - 1)];
                state.resolveRewind(sel?.undoId ?? null);
            }
            else if (key.escape || (key.ctrl && ch === "g")) state.resolveRewind(null);
            return;
        }
        if (key.ctrl && ch === "t") { state.toggleShowThinking(); return; }
        if (key.ctrl && ch === "g") { state.abortCurrent(); return; }
        if (slashVisible) {
            const list = filteredCommands;
            if (key.upArrow) setSelectIdx((i) => (i - 1 + list.length) % list.length);
            else if (key.downArrow) setSelectIdx((i) => (i + 1) % list.length);
            else if (key.tab) {
                const sel = list[Math.min(selectIdxRef.current, list.length - 1)];
                if (sel) { const completed = `/${sel.name} `; setInput(completed); setCursor(completed.length); }
            } else if (key.escape) { setInput(""); setCursor(0); }
            else if (key.return) {
                const sel = list[Math.min(selectIdxRef.current, list.length - 1)];
                setInput(""); setCursor(0);
                if (sel) void executeSlash(`/${sel.name}`);
            }
            return;
        }
        if (key.escape) {
            if (busyRef.current) state.abortCurrent();
            else { setInput(""); setCursor(0); }
            return;
        }
    });

    const sessionShort = state.sessionIdRef.current ? truncateMiddle(state.sessionIdRef.current, 12) : "";

    return (
        <Box flexDirection="column" width={cols}>
            {/* 顶部卡片（首项）+ 已完成消息：Static 只渲染一次，避免流式全量重绘闪屏 */}
            <Static items={staticItems}>
                {(item) => item.kind === "__header"
                    ? <TopPanel key="header" cwd={CWD} cols={cols} />
                    : <RowView key={item.id} row={item} wrapW={wrapW} streamTail={streamTail} showThinking={state.showThinkingText} />}
            </Static>

            {/* 动态区：流式尾巴 + 模态 + 输入 + 状态（任务清单已改为内联行，见 RowView / isDynamicRow） */}
            <Box flexDirection="column" width={cols}>
                {/* ★ 治"审批/模态选择闪屏"：任意模态打开时（审批/提问/计划/会话）不渲染流式尾巴，
                    动态区瘦到只剩模态本身 + 输入 + 状态条。否则 ↑↓ 选择会触发 Ink log-update
                    全量擦写「长尾巴 + 高模态」的大动态区 → 闪屏（根因见 cli-render-flicker）。 */}
                {menuActive ? null : (
                    <Box flexDirection="column" paddingX={1}>
                        {dynamicRows.map((row) => <RowView key={row.id} row={row} wrapW={wrapW} streamTail={streamTail} showThinking={state.showThinkingText} />)}
                        {state.busy ? (
                            <Box marginTop={0.5}>
                                <Text color={THEME.coralBright}>
                                    {`${SPINNER_FRAMES[busyClock.frame]} ${S.thinkVerbs[Math.floor(busyClock.sec / 3) % S.thinkVerbs.length]}… (${busyClock.sec}s · ${S.escInterrupt})`}
                                    {/* 子 agent 运行计数（对标 CC「● N agent」）：内联追加不增行高，不动动态区稳定性 */}
                                    {state.runningAgents > 0 ? (
                                        <Text color="green"> · ● {state.runningAgents} agent{state.runningAgents > 1 ? "s" : ""}</Text>
                                    ) : null}
                                </Text>
                            </Box>
                        ) : null}
                    </Box>
                )}

                <Box flexDirection="column" paddingX={1} flexShrink={0}>
                    {state.pendingApproval ? (
                        <ApprovalModal toolName={state.pendingApproval.toolName} detail={state.pendingApproval.detail} fullDetail={state.pendingApproval.fullDetail} cause={state.pendingApproval.cause} expanded={approvalFull} selectedIndex={selectIdx} wrapW={wrapW}
                            noteEditing={approvalEditing} noteDraft={approvalNote} noteDraftCursor={approvalNoteCursor}
                            onNoteChange={(v, c) => { setApprovalNote(v); setApprovalNoteCursor(c); }} onNoteSubmit={confirmApprovalNote} />
                    ) : null}
                    {state.pendingQuestion ? (
                        <QuestionModal
                            question={state.pendingQuestion.req.question}
                            options={state.pendingQuestion.req.options}
                            multiSelect={!!state.pendingQuestion.req.multiSelect}
                            cursor={qCursor}
                            checked={qChecked}
                            wrapW={wrapW}
                            editing={qEditing}
                            draft={qDraft}
                            draftCursor={qDraftCursor}
                            onDraftChange={(v, c) => { setQDraft(v); setQDraftCursor(c); }}
                            onDraftSubmit={confirmQuestionDraft}
                        />
                    ) : null}
                    {state.pendingPlan ? (
                        planEditing ? (
                            <PlanEditor
                                value={planDraft}
                                cursor={planCursor}
                                onChange={(v, c) => { setPlanDraft(v); setPlanCursor(c); }}
                                onSubmit={confirmPlanEdit}
                            />
                        ) : (
                            <PlanModal selectedIndex={selectIdx} />
                        )
                    ) : null}
                    {state.pendingSessions ? (
                        <SessionPicker sessions={state.pendingSessions.sessions} selectedIndex={selectIdx} wrapW={wrapW} />
                    ) : null}
                    {state.pendingFork ? (
                        <ForkPicker anchors={state.pendingFork.anchors} selectedIndex={selectIdx} wrapW={wrapW} />
                    ) : null}
                    {state.pendingModel ? (
                        <ModelPicker models={state.pendingModel.models} currentModel={state.pendingModel.current ?? modelDisplay} selectedIndex={selectIdx} wrapW={wrapW} title={state.pendingModel.title} prompt={state.pendingModel.prompt} />
                    ) : null}
                    {state.pendingRewind ? (
                        <RewindPicker records={state.pendingRewind.records} selectedIndex={selectIdx} wrapW={wrapW} />
                    ) : null}
                    {slashVisible ? (
                        <SlashMenu entries={filteredCommands} selectedIndex={selectIdx} cols={cols} />
                    ) : null}
                </Box>

                <Box flexDirection="column" paddingX={1} marginTop={1} flexShrink={0}>
                    {(() => {
                        // ★ 模式激活时输入框换彩边框 + 角标（对齐 Claude Code：plan mode 紫 / auto-accept 橙；
                        //   未激活维持原分隔线样式。plan 优先于 auto——两者理论上互斥，双开时以 plan 呈现。）
                        const planOn = state.getPlanMode();
                        const autoOn = !planOn && state.getAutoMode();
                        const inputEl = (
                            <MultilineInput
                                value={input}
                                cursor={cursor}
                                onChange={(v, c) => { setInput(v); setCursor(c); }}
                                onSubmit={() => { void onSubmit(); }}
                                active={inputActive}
                                suppressSubmit={slashVisible}
                                placeholder={S.placeholder}
                            />
                        );
                        if (planOn || autoOn) {
                            return (
                                <Box flexDirection="column" borderStyle="round" borderColor={planOn ? THEME.thinking : THEME.warn} paddingX={1}>
                                    <Text color={planOn ? THEME.thinking : THEME.warn}>{planOn ? S.inputBadgePlan : S.inputBadgeAuto}</Text>
                                    {inputEl}
                                </Box>
                            );
                        }
                        return (
                            <>
                                <Text dimColor color={THEME.gray}>{dimRule(cols)}</Text>
                                {inputEl}
                            </>
                        );
                    })()}
                </Box>

                <Box paddingX={1} marginTop={1} flexShrink={0}>
                    <StatusStrip model={modelDisplay} busy={state.busy} aborting={state.aborting} planMode={state.getPlanMode()} autoMode={state.getAutoMode()} sessionShort={sessionShort} cols={cols} customLine={statusLineText} bgTasks={statusLineText ? undefined : bgRunning} />
                </Box>
            </Box>
        </Box>
    );
};
