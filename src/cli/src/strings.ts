/**
 * @file cli/src/strings.ts
 * @description CLI 面向用户文案集中管理（中英文 i18n）。
 *  S 为 Proxy：按当前 locale（getLocale/setLocale）分发，调用点 S.xxx 无需改动、随重渲染刷新。
 *  ★ 约束：禁止在模块加载期快照 S.x（如 const x = S.placeholder）——会脱离响应式；必须在 render/调用期读取。
 */
import type { Locale } from "@/common/index.ts";
import { setDefaultLocale } from "@/common/locale.ts";
import { readLocalVersion } from "./updateCheck.ts";

/** 版本号（运行时读 package.json：dev 与 bundle 布局均准确，见 updateCheck.readLocalVersion；手写常量会漂移成假版本）。 */
export const VERSION = `v${readLocalVersion()}`;

/** 文案字典类型（zh/en 同型约束，缺 key 编译期报错，杜绝两套漂移）。 */
interface StringDict {
    brand: string;
    welcomeTitle: string;
    tipLine: string;
    emptyHints: string[];
    placeholder: string;
    /** 底部「生成中」行的轮换动词（对标 CC 的 whimsical gerund）：每 3s 换一个，渲染时补 …。 */
    thinkVerbs: string[];
    round: (n: number | string) => string;
    thinkingStreaming: string;
    thinkingCollapsed: (lines: number) => string;
    thinkingExpanded: (lines: number) => string;
    toolRunning: (name: string) => string;
    toolDone: (name: string, ok: boolean) => string;
    toolDenied: (name: string) => string;
    planTitle: string;
    planPrompt: string;
    planAcceptAuto: string;
    planAcceptManual: string;
    planEdit: string;
    planReject: string;
    planEditTitle: string;
    planEditHint: string;
    /** 拒绝方案：留在计划模式继续迭代（对齐 Claude Code「No, keep planning」语义）。 */
    planKeepPlanning: string;
    /** I-1：计划轮结束未产出方案（模型没调 exit_plan_mode），明确告知仍在计划模式（不再静默）。 */
    planNoProposal: string;
    planEditEmpty: string;
    planAutoExecute: string;
    /** 卡 4（2026-12-30）：自动模式方案自动批准并执行的不打断提示（含方案文件路径）。 */
    autoPlanApproved: (planFile: string) => string;
    /** 输入框模式徽标：计划模式（Claude Code 同款紫色边框 + "plan mode on"）。 */
    inputBadgePlan: string;
    /** 输入框模式徽标：自动接受编辑。 */
    inputBadgeAuto: string;
    approvalTitle: string;
    approvalPrompt: string;
    approvalAllow: string;
    /** I-4：会话级记忆（本会话内免审，不落盘）。 */
    approvalAllowSession: string;
    approvalAllowAlways: string;
    approvalDeny: string;
    /** #18 拒绝附指令：选中拒绝项时的备注输入框 placeholder（Enter 进入编辑、留空提交=纯拒绝）。 */
    approvalDenyNotePh: string;
    errAborted: string;
    busyBlockSend: string;
    /** 底部「生成中」行动画的 esc 提示尾巴。 */
    escInterrupt: string;
    /** inbox steering：排队成功提示。 */
    inboxQueued: string;
    /** inbox steering：回合边界送达模型提示（n=条数）。 */
    inboxClaimed: (n: number) => string;
    /** inbox steering：run 结束仍未送达（已写入会话历史）提示（n=条数）。 */
    inboxCarryover: (n: number) => string;
    cmdHint: string;
    statusStreaming: string;
    statusIdle: string;
    statusAborting: string;
    statusPlan: string;
    statusAuto: string;
    /** 后台任务指示器（2026-12-11 对标 CC "N tasks" 胶囊）：底栏一段（n=运行中数）。 */
    bgTasksRunning: (n: number) => string;
    noApiKey: (env: string) => string;
    startupBanner: (cwd: string, projectKey: string, isHome: boolean) => string;
    /** 启动期更新提示（banner 后打印，随对话滚走；latest=远程最新，current=本地当前）。 */
    updateAvailable: (latest: string, current: string) => string;
    /** 本地命令描述（命令 name 不翻译，仅描述随 locale） */
    cmdHelp: string;
    cmdStatus: string;
    cmdPlan: string;
    cmdAuto: string;
    cmdModel: string;
    cmdThinking: string;
    cmdLang: string;
    /** P2-16 输出风格 */
    cmdOutputStyle: string;
    cmdClear: string;
    cmdExit: string;
    cmdSessions: string;
    /** P2-15 可观测性命令 */
    cmdUsage: string;
    /** 成本信任链·预算制运行 */
    cmdBudget: string;
    cmdContext: string;
    cmdPermissions: string;
    cmdMcp: string;
    cmdHooks: string;
    cmdTrust: string;
    cmdDebug: string;
    /** /sessions 选择器与 --continue */
    sessionsTitle: string;
    sessionsPrompt: string;
    noHistory: string;
    sessionLoaded: (id: string) => string;
    /** /new 开新会话 */
    cmdNew: string;
    sessionNew: (id: string) => string;
    sessionNewBusy: string;
    /** /fork 选择器（会话分叉） */
    cmdFork: string;
    forkTitle: string;
    forkPrompt: string;
    forkEmpty: string;
    forkDone: (id: string, roundNo: number) => string;
    forkFailed: (e: string) => string;
    /** I-3 /undo 撤销最近一次文件改动（内核审查报告第三批） */
    cmdUndo: string;
    undoNoSession: string;
    /** I-3 第四批 /rewind 按检查点选择回退 + /diff 本 run 改动红绿汇总 */
    cmdRewind: string;
    rewindTitle: string;
    rewindPrompt: string;
    rewindNoSession: string;
    rewindEmpty: string;
    rewindFail: (e: string) => string;
    cmdDiff: string;
    diffTitle: string;
    diffEmpty: string;
    /** I-6 第四批 审批弹窗「查看完整内容」展开（fullDetail 透传后出现） */
    approvalFullHint: string;
    /** /model 直输切换；/switch 选择器 */
    cmdSwitch: string;
    /** /plan-model 计划期模型覆盖（CC 多模型对齐方案 A，2026-12-18） */
    cmdPlanModel: string;
    planModelFollowOption: string;
    planModelPickerTitle: (current: string) => string;
    planModelPickerPrompt: string;
    planModelSet: (m: string) => string;
    planModelCleared: string;
    /** 计划期模型覆盖提示行（core model.plan_override 事件渲染，方案 A §2.6；解析在 core，端上只拼词） */
    planOverrideLine: (model: string, sessionModel: string) => string;
    /** ★ 卡 7（2026-12-31）：计划期模型不可用已退回会话模型（core model.plan_fallback 事件渲染，端上只拼词） */
    planFallbackLine: (planModel: string, sessionModel: string, reasonCode: string) => string;
    modelUsage: (current: string) => string;
    modelPickerTitle: (current: string) => string;
    modelPickerPrompt: string;
    modelCurrentTag: string;
    modelSwitched: (m: string) => string;
    /** 本地化的相对时间（"3 分钟前" / "3m ago"）；iso 非法/空 → 空串。 */
    relTime: (iso: string) => string;
    /** /lang 与启动期信任询问 */
    langCurrent: () => string;
    langSet: (l: string) => string;
    langInvalid: (arg: string) => string;
    /** P2-16 输出风格（/output-style） */
    outputStyleNone: () => string;
    outputStyleCurrent: (cur: string | undefined) => string;
    outputStyleHint: () => string;
    outputStyleCleared: () => string;
    outputStyleUnknown: (arg: string) => string;
    outputStyleSet: (name: string) => string;
    askTrust: (cwd: string) => string;
    optTrust: string;
    optExit: string;
    /** 本地命令回显（/trust /archive /plan /budget /auto /thinking 与未识别命令） */
    trustEmpty: string;
    trustList: (list: string) => string;
    trustRemoved: (target: string) => string;
    trustNotFound: (target: string) => string;
    archiveSummary: (s: string) => string;
    archiveNone: string;
    planModeSet: (on: boolean) => string;
    budgetView: (budget: number | undefined, last: number | undefined) => string;
    budgetOff: string;
    budgetUsage: string;
    budgetSet: (n: number) => string;
    autoModeSet: (on: boolean) => string;
    thinkingInvalid: (arg: string) => string;
    thinkingCurrent: (level: string) => string;
    thinkingSet: (lvl: string) => string;
    engineLoading: string;
    unknownCmd: (name: string) => string;
    /** `!` 直跑 shell（bang）与事件提示 */
    bangUsage: string;
    bangHead: (timedOut: boolean, ok: boolean, exitCode: number | null) => string;
    bangNoOutput: string;
    visionDowngraded: (model: string) => string;
    // —— #27 借眼睛 UI 5 键（与 core visionStrings / webview strings.js 同名同文案镜像）——
    visionRelayReading: (eye: string, n: number) => string;
    visionRelayNoEye: (model: string, auxPart: string) => string;
    visionRelayCallFailed: (reason: string) => string;
    visionRelayNoEyeAux: (aux: string) => string;
    visionRelayNoEyeNoAux: () => string;
    planEnterSwitched: (reason: string) => string;
    helpText: (model: string, thinking: string, locale: string) => string;
    /** planModel：/status 的计划期模型行（core resolvePlanModel 解析结果；undefined=命令层/env 层都未设，不显示该行） */
    statusText: (model: string, thinking: string, planOn: boolean, locale: string, cwd: string, planModel?: string) => string;
}

const STRINGS: Record<Locale, StringDict> = {
    zh: {
        brand: "DeepSeeker-Code",
        welcomeTitle: "✻ 欢迎使用 DeepSeeker-Code",
        tipLine: "输入需求开始 · 输入 / 唤出命令 · Ctrl+C 退出 · Esc 中止 · Ctrl+T 折叠思考",
        emptyHints: [
            "帮我看一下这个项目的结构",
            "把这个函数改成箭头函数",
            "解释 runAgent 的主循环逻辑",
        ],
        placeholder: "发送消息（Shift+Enter 换行，Enter 发送）…",
        thinkVerbs: ["思考中", "构思中", "推敲中", "斟酌中", "酝酿中", "编织中", "提炼中", "灵感涌现中"],
        round: (n) => `第 ${n} 轮`,
        thinkingStreaming: "✻ 深度思考中…",
        thinkingCollapsed: (lines) => `✻ 思考过程（${lines} 行）· Ctrl+T 展开`,
        thinkingExpanded: (lines) => `✻ 思考过程（${lines} 行）· Ctrl+T 收起`,
        toolRunning: (name) => `⏺ ${name} 运行中…`,
        toolDone: (name, ok) => `⏺ ${name} · ${ok ? "成功" : "失败"}`,
        toolDenied: (name) => `🚫 ${name} 已被拒绝`,
        planTitle: "准备开始编码？",
        planPrompt: "↑↓ 选择 · Enter 确认（编辑项进入编辑器，Enter 提交 / Esc 取消）。",
        planAcceptAuto: "是，并自动接受编辑（实现阶段免审批）",
        planAcceptManual: "是，并手动审批编辑（逐步审批每个工具）",
        planEdit: "编辑方案",
        planReject: "否，继续规划",
        planEditTitle: "✏️ 编辑方案",
        planEditHint: "Enter 按此方案执行 · Esc 取消回到选项",
        planKeepPlanning: "✋ 已留在计划模式：继续输入补充要求，模型将修订方案后再次提交（/plan 可退出）。",
        planNoProposal: "ℹ️ 本轮未收到方案（模型未提交 exit_plan_mode），仍在计划模式：可继续描述需求，或 /plan 关闭计划模式。",
        planEditEmpty: "方案不能为空",
        planAutoExecute: "⚡ 已进入自动执行：实现阶段工具将免审批直接运行。",
        autoPlanApproved: (planFile: string) => `🤖 自动模式：方案已自动批准并开始实现 · 方案文件：${planFile}（可随时查看/修改/中止）`,
        inputBadgePlan: "plan mode on（只读调研 → 方案审批 → 实现）",
        inputBadgeAuto: "auto-accept edits on",
        approvalTitle: "🔐 操作审批",
        approvalPrompt: "↑↓ 选择后 Enter（Esc 拒绝）：允许本次 / 总是允许（写持久规则）/ 拒绝。",
        approvalFullHint: "（按 f 查看/收起完整内容）",
        approvalAllow: "允许本次",
        approvalAllowSession: "本会话内允许（不落盘）",
        approvalAllowAlways: "总是允许（此项目）",
        approvalDeny: "拒绝",
        approvalDenyNotePh: "告诉 agent 怎么改（Enter 开始输入 · 留空提交=直接拒绝）",
        errAborted: "已中止当前轮。",
        busyBlockSend: "⏳ 正在生成，请等待或按 Esc 中止后再发送。",
        escInterrupt: "Esc 中止",
        inboxQueued: "📮 已排队，将在回合边界送达模型（Esc 仍可中止）。",
        inboxClaimed: (n: number) => `📬 已送达模型（${n} 条补充输入）`,
        inboxCarryover: (n: number) => `📬 本轮结束时 ${n} 条补充输入未在回合边界送达，已写入会话历史，下轮对话自动带入。`,
        cmdHint: "/help 帮助 · /plan 计划模式 · /auto 自动模式 · /model 切换模型 · /plan-model 计划期模型 · /thinking 思考等级 · /lang 语言 · /sessions 历史 · /clear 清屏 · /exit 退出",
        statusStreaming: "生成中",
        statusIdle: "就绪",
        statusAborting: "中止中…",
        statusPlan: "计划模式",
        statusAuto: "自动模式",
        bgTasksRunning: (n) => `后台任务 ${n}`,
        noApiKey: (env) => `❌ 未配置 ${env}，无法调用模型。\n请在环境变量中设置后重试，或先启动 serve 用 Web 界面。`,
        startupBanner: (cwd, projectKey, isHome) => {
            // 普通目录不打印（TopPanel 已显示）；仅家目录时打印黄色风险警告。
            if (!isHome) return "";
            const yellow = "\x1b[33m", dim = "\x1b[2m", reset = "\x1b[0m";
            return (
                `${yellow}⚠️  当前工作目录是用户家目录（${cwd}）${reset}\n` +
                `${yellow}   工具将以该目录为项目根读写文件，建议先 cd 到具体项目目录再运行。${reset}\n` +
                `${dim}   项目键：${projectKey}${reset}\n\n`
            );
        },
        updateAvailable: (latest, current) => {
            const cyan = "\x1b[36m", dim = "\x1b[2m", reset = "\x1b[0m";
            return (
                `${cyan}↻ 检测到新版本 ${latest}${reset} ${dim}（当前 ${current}）${reset}\n` +
                `${dim}  运行 npm i -g deepseeker-code@latest 更新${reset}\n\n`
            );
        },
        cmdHelp: "查看帮助与快捷键",
        cmdStatus: "查看当前模型/会话/模式",
        cmdPlan: "切换计划模式（只读调研→审批→实现）",
        cmdAuto: "切换自动模式（文件编辑分类器自动放行，高危转人工）",
        cmdModel: "切换模型（直输）：/model <模型id>，无参查看当前模型",
        cmdSwitch: "弹出候选模型选择器（↑↓ 选择）",
        cmdPlanModel: "计划期模型：/plan-model <模型id> 直输 · off 清除 · 无参弹选择器（仅计划模式 run 生效）",
        planModelFollowOption: "跟随会话模型（清除覆盖）",
        planModelPickerTitle: (current) => `🧠 选择计划期模型（当前：${current}）`,
        planModelPickerPrompt: "↑↓ 选择 · Enter 切换 · Esc 取消（其它模型：/plan-model <模型id> 直输）",
        planModelSet: (m) => `计划期模型已设置：${m}（仅计划模式 run 生效，重启后保持；实现期仍走 /model 会话模型，两者相互独立）`,
        planModelCleared: "计划期模型已清除（回落 env DEEP_SEEK_PLAN_MODEL；未设则跟随会话模型）。",
        planOverrideLine: (m, s) => `⚙ 计划期模型 ${m} · 会话模型 ${s}`,
        planFallbackLine: (m, s, r) => `⚠ 计划期模型 ${m} 不可用（${r}），已自动退回会话模型 ${s}`,
        cmdThinking: "切换思考等级：/thinking <off|high|max>",
        cmdLang: "切换界面语言：/lang <zh|en>",
        cmdOutputStyle: "切换输出风格：/output-style <name|off>",
        cmdClear: "清空当前屏幕",
        cmdExit: "退出 CLI",
        cmdSessions: "选择并载入历史会话（续接对话）",
        cmdUsage: "查看本会话 token 用量（主/子 agent、缓存命中）",
        cmdBudget: "预算制运行：/budget 0.5 设置每 run 上限 · /budget off 关闭 · /budget 查看",
        cmdContext: "查看上下文窗口治理（阈值、填充率、已归档）",
        cmdPermissions: "查看已加载的权限规则（allow/ask/deny）",
        cmdMcp: "查看已连接的 MCP server 与工具数",
        cmdHooks: "查看已注册的 hook 规则",
        cmdTrust: "管理已信任目录（列出 / 撤销）",
        cmdDebug: "排障快照（session/cwd/模型/配置/环境）",
        sessionsTitle: "📪 历史会话（↑↓ 选择 · Enter 载入续接）",
        sessionsPrompt: "↑↓ 选择 · Enter 载入 · Esc 取消",
        noHistory: "（暂无历史会话）",
        sessionLoaded: (id) => `已载入会话 ${id}（继续对话将续接此会话）`,
        cmdNew: "开启新会话（清屏；旧会话保留，/sessions 可找回）",
        sessionNew: (id) => `🆕 已开启新会话 ${id}（旧会话完整保留，/sessions 可找回）`,
        sessionNewBusy: "生成中——先 Esc/Ctrl+G 中止当前回复，再开新会话",
        cmdFork: "从当前会话的某轮回复处分叉出新会话",
        forkTitle: "🌿 分叉当前会话（↑↓ 选检查点 · Enter 分叉）",
        forkPrompt: "↑↓ 选择 · Enter 分叉 · Esc 取消",
        forkEmpty: "（当前会话暂无可分叉的检查点）",
        forkDone: (id, roundNo) => `已从第 ${roundNo} 轮分叉 → 新会话 ${id}（已载入，后续对话写入新会话，原会话不变）`,
        forkFailed: (e) => `分叉失败：${e}`,
        cmdUndo: "撤销最近一次文件改动（LIFO 逐步回走；回退前自动备份，可逆）",
        undoNoSession: "当前没有活动会话，无可回退项。",
        cmdRewind: "按检查点选择回退文件改动（↑↓ 选择，Enter 回退）",
        rewindTitle: "⏪ 回退文件改动（↑↓ 选择 · Enter 回退 · Esc 取消）",
        rewindPrompt: "↑↓ 选择 · Enter 回退 · Esc 取消",
        rewindNoSession: "当前没有活动会话，无可回退项。",
        rewindEmpty: "当前会话没有可回退的文件改动。",
        rewindFail: (e) => `回退失败：${e}`,
        cmdDiff: "本 run 文件改动红绿汇总（备份 vs 当前磁盘的净变化）",
        diffTitle: "📄 本 run 文件改动汇总",
        diffEmpty: "本 run 没有文件改动记录（改完一轮后再试 /diff）。",
        modelUsage: (current) => `当前模型：${current || "默认（DEEP_SEEK_MODEL）"}\n用法：/model <模型id> 直输切换，或 /switch 弹出候选选择器`,
        modelPickerTitle: (current) => `🧠 选择模型（当前：${current || "默认"}）`,
        modelPickerPrompt: "↑↓ 选择 · Enter 切换 · Esc 取消（其它模型：/model <模型id>）",
        modelCurrentTag: "当前",
        modelSwitched: (m) => `模型已切换：${m}（下次回复生效，重启后保持）`,
        relTime: (iso) => {
            const t = Date.parse(iso);
            if (!t) return "";
            const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
            if (s < 60) return "刚刚";
            const m = Math.floor(s / 60);
            if (m < 60) return `${m} 分钟前`;
            const h = Math.floor(m / 60);
            if (h < 24) return `${h} 小时前`;
            const d = Math.floor(h / 24);
            if (d < 30) return `${d} 天前`;
            return new Date(t).toLocaleDateString("zh-CN");
        },
        langCurrent: () => `当前界面语言：中文（/lang en 切换英文）`,
        langSet: (l) => `界面语言已切换：${l === "zh" ? "中文" : "English"}（AI 回复语言默认跟随每轮提问自动判断；纯代码/无文字轮次以此语言为准）`,
        langInvalid: (arg) => `无效语言：${arg}（可选：zh 中文 / en English）`,
        outputStyleNone: () => `未加载任何输出风格（在 ~/.deepseeker-code/output-styles/ 放 <name>.md）。`,
        outputStyleCurrent: (cur) => `当前输出风格：${cur ?? "默认（中性）"}。可用：`,
        outputStyleHint: () => `用法：/output-style <name> 选用 · /output-style off 回中性`,
        outputStyleCleared: () => `输出风格已清除，回到中性默认。`,
        outputStyleUnknown: (arg) => `未知输出风格：${arg}。可用：`,
        outputStyleSet: (name) => `输出风格已切换：${name}（下次回复生效）。`,
        askTrust: (cwd) => `安全检查：这是你信任的项目吗？\n${cwd}\n\nDeepSeeker-Code 将在此目录读取、编辑和执行文件。`,
        optTrust: "信任此目录",
        optExit: "退出",
        trustEmpty: "已信任目录：（无）。首次进入某目录时会询问是否信任。",
        trustList: (list) => `已信任目录（撤销用 /trust <序号 或 路径>）：\n${list}\n\n撤销后需重启 CLI 生效（项目级配置仅在启动时加载）。`,
        trustRemoved: (target) => `已撤销信任：${target}\n（重启 CLI 后生效——项目级配置仅在启动时加载）`,
        trustNotFound: (target) => `未找到该信任目录：${target}`,
        archiveSummary: (s) => `📜 最近一次压缩的归档摘要：\n${s}`,
        archiveNone: "本会话启动以来尚未发生过压缩（摘要仅保留运行时最近一次）。",
        planModeSet: (on) => `计划模式：${on ? "开（下次提问先只读调研并产出方案，审批后实现）" : "关"}`,
        budgetView: (budget, last) => `💰 预算：${budget != null ? `¥${budget}/run` : "未设置（/budget 0.5 设置每个 run 的花费上限）"}${last != null ? ` · 上个 run 已花 ¥${last.toFixed(3)}` : " · 尚无完成 run"}`,
        budgetOff: "💰 预算已关闭（不限花费）。",
        budgetUsage: "用法：/budget 0.5（元/run）· /budget off · /budget 查看",
        budgetSet: (n) => `💰 预算已设置：每 run ¥${n}（超限先提醒收敛，仍超 120% 将截断本 run）。`,
        autoModeSet: (on) => `自动模式：${on ? "开（工作区内文件编辑由分类器自动放行，高危转人工）" : "关"}`,
        thinkingInvalid: (arg) => `无效等级：${arg}（可选：off 关闭 / high 常规 / max 深度）`,
        thinkingCurrent: (level) => `当前思考等级：${level}（off 关闭 / high 常规 / max 深度）`,
        thinkingSet: (lvl) => `思考等级：${lvl}${lvl === "off" ? "（关闭，简单任务更快更省）" : lvl === "max" ? "（深度，复杂任务）" : "（常规）"}`,
        engineLoading: "⏳ 引擎加载中（MCP/skills/commands）…",
        unknownCmd: (name) => `未知命令：/${name || "(空)"}（输入 / 查看可用命令）`,
        bangUsage: "用法：!<shell 命令>（如 !git status）；输出会带入下轮对话上下文。",
        bangHead: (timedOut, ok, exitCode) => timedOut ? "⏱ 超时中止" : ok ? "✅ 退出码 0" : exitCode != null ? `❌ 退出码 ${exitCode}` : "❌ 已中止",
        bangNoOutput: "(无输出)",
        visionDowngraded: (model) => `🖼 模型 ${model} 不支持图片，已自动降级为文本处理（已记住，后续消息直接按文本发送）`,
        visionRelayReading: (eye, n) => `🔍 正在借 ${eye} 读图（${n} 张）…`,
        visionRelayNoEye: (model, auxPart) => `⚠️ 图片内容没送进去——当前没有能看图的模型（${model} 不收图${auxPart}），换个能看图的模型或设 DEEP_SEEK_VISION_MODEL`,
        visionRelayCallFailed: (reason) => `⚠️ 读图失败（${reason}），图片内容没送进去；下轮自动重试一次，连败 3 次后本会话不再自动读图`,
        visionRelayNoEyeAux: (aux) => `，辅助模型 ${aux} 也不收图`,
        visionRelayNoEyeNoAux: () => `，也未配置辅助模型`,
        planEnterSwitched: (reason) => `📋 模型请求进入计划模式${reason ? `：${reason}` : ""}，已切换…`,
        helpText: (model, thinking, locale) => [
            "/help · /status · /clear · /exit",
            "/plan  — 切换计划模式（只读调研 → 方案审批 → 实现）",
            `/model <模型id> — 切换模型（直输，当前 ${model}）`,
            "/switch — 弹出候选模型选择器",
            "/plan-model <模型id> — 计划期模型覆盖（仅计划模式 run 生效；off 清除，无参弹选择器）",
            "/archive — 查看最近一次压缩的归档摘要",
            `/thinking [off|high|max] — 切换思考等级（当前 ${thinking}）`,
            `/lang [zh|en] — 切换界面语言（当前 ${locale}）`,
            "/sessions  — 选择并载入历史会话（续接对话）",
            "/new       — 开启新会话（旧会话保留，/sessions 可找回）",
            "/fork      — 从当前会话的某轮回复处分叉出新会话",
            "/undo      — 撤销最近一次文件改动（自动备份，可逆）",
            "/rewind    — 按检查点选择回退文件改动（↑↓ 选择）",
            "/diff      — 本 run 文件改动红绿汇总",
            "/trust  — 管理已信任目录（项目级 hooks/skills 等仅在信任目录加载；CI 用 --trust 显式信任）",
            "Ctrl+C 退出 · Esc 中止/清输入 · Ctrl+G 中止 · Ctrl+T 展开/收起思考",
        ].join("\n"),
        statusText: (model, thinking, planOn, locale, cwd, planModel) => [
            `模型：${model}`,
            `思考等级：${thinking}`,
            `计划模式：${planOn ? "开" : "关"}`,
            ...(planModel ? [`计划期模型：${planModel}`] : []),
            `界面语言：${locale}`,
            `工作目录：${cwd}`,
        ].join("\n"),
    },
    en: {
        brand: "DeepSeeker-Code",
        welcomeTitle: "✻ Welcome to DeepSeeker-Code",
        tipLine: "Type a request to start · Type / for commands · Ctrl+C exit · Esc abort · Ctrl+T toggle thinking",
        emptyHints: [
            "Show me this project's structure",
            "Convert this function to an arrow function",
            "Explain runAgent's main loop",
        ],
        placeholder: "Send a message (Shift+Enter newline, Enter to send)…",
        thinkVerbs: ["Thinking", "Ideating", "Pondering", "Brewing", "Forging", "Weaving", "Distilling", "Synthesizing"],
        round: (n) => `Round ${n}`,
        thinkingStreaming: "✻ Thinking…",
        thinkingCollapsed: (lines) => `✻ Thoughts (${lines} lines) · Ctrl+T expand`,
        thinkingExpanded: (lines) => `✻ Thoughts (${lines} lines) · Ctrl+T collapse`,
        toolRunning: (name) => `⏺ ${name} running…`,
        toolDone: (name, ok) => `⏺ ${name} · ${ok ? "ok" : "failed"}`,
        toolDenied: (name) => `🚫 ${name} denied`,
        planTitle: "Ready to code?",
        planPrompt: "↑↓ then Enter (edit opens the editor: Enter to save / Esc to cancel).",
        planAcceptAuto: "Yes, and auto-accept edits (skip impl approvals)",
        planAcceptManual: "Yes, and manually approve edits (step-by-step)",
        planEdit: "Edit plan",
        planReject: "No, keep planning",
        planEditTitle: "✏️ Edit plan",
        planEditHint: "Enter to implement with this plan · Esc back to options",
        planKeepPlanning: "✋ Staying in plan mode: add feedback and the plan will be revised and resubmitted (/plan to exit).",
        planNoProposal: "ℹ️ No plan was proposed this turn (exit_plan_mode not called) — still in plan mode: keep describing the task, or /plan to exit.",
        planEditEmpty: "Plan cannot be empty",
        planAutoExecute: "⚡ Auto-run: implementation tools will execute without approval.",
        autoPlanApproved: (planFile: string) => `🤖 Auto mode: plan auto-approved, implementation started · plan file: ${planFile} (view/edit/abort anytime)`,
        inputBadgePlan: "plan mode on (read-only research → approve → implement)",
        inputBadgeAuto: "auto-accept edits on",
        approvalTitle: "🔐 Action approval",
        approvalPrompt: "↑↓ then Enter (Esc to deny): allow once / always allow (persist rule) / deny.",
        approvalFullHint: "(f to view/collapse full content)",
        approvalAllow: "Allow once",
        approvalAllowSession: "Allow for this session (in-memory)",
        approvalAllowAlways: "Always allow (this project)",
        approvalDeny: "Deny",
        approvalDenyNotePh: "Tell the agent what to do instead (Enter to type · empty submit = plain deny)",
        errAborted: "Aborted current turn.",
        busyBlockSend: "⏳ Still generating—wait or press Esc to abort before sending.",
        escInterrupt: "esc to interrupt",
        inboxQueued: "📮 Queued—will reach the model at the next round boundary (Esc still aborts).",
        inboxClaimed: (n: number) => `📬 Delivered to the model (${n} supplemental input${n > 1 ? "s" : ""})`,
        inboxCarryover: (n: number) => `📬 ${n} supplemental input${n > 1 ? "s" : ""} not claimed at a round boundary before this run ended; saved to session history and carried into the next turn.`,
        cmdHint: "/help help · /plan plan mode · /auto auto mode · /model switch model · /plan-model plan-stage model · /thinking thinking level · /lang language · /sessions history · /clear clear · /exit quit",
        statusStreaming: "streaming",
        statusIdle: "ready",
        statusAborting: "aborting…",
        statusPlan: "plan mode",
        statusAuto: "auto mode",
        bgTasksRunning: (n) => `${n} bg task${n > 1 ? "s" : ""}`,
        noApiKey: (env) => `❌ ${env} is not configured—cannot call the model.\nSet it as an env var and retry, or start serve for the Web UI.`,
        startupBanner: (cwd, projectKey, isHome) => {
            if (!isHome) return "";
            const yellow = "\x1b[33m", dim = "\x1b[2m", reset = "\x1b[0m";
            return (
                `${yellow}⚠️  Current working directory is your home directory (${cwd})${reset}\n` +
                `${yellow}   Tools will read/write files with this as project root—cd into the actual project first.${reset}\n` +
                `${dim}   Project key: ${projectKey}${reset}\n\n`
            );
        },
        updateAvailable: (latest, current) => {
            const cyan = "\x1b[36m", dim = "\x1b[2m", reset = "\x1b[0m";
            return (
                `${cyan}↻ New version ${latest} available${reset} ${dim}(current ${current})${reset}\n` +
                `${dim}  Run npm i -g deepseeker-code@latest to update${reset}\n\n`
            );
        },
        cmdHelp: "Show help & shortcuts",
        cmdStatus: "Show current model/session/mode",
        cmdPlan: "Toggle plan mode (read-only research → review → implement)",
        cmdAuto: "Toggle auto mode (classifier auto-approves file edits, escalates risky)",
        cmdModel: "Switch model (direct): /model <model-id>; no arg shows current",
        cmdSwitch: "Open the model picker (↑↓ to pick)",
        cmdPlanModel: "Plan-stage model: /plan-model <model-id> · off clears · no arg opens the picker (plan-mode runs only)",
        planModelFollowOption: "Follow session model (clear override)",
        planModelPickerTitle: (current) => `🧠 Pick a plan-stage model (current: ${current})`,
        planModelPickerPrompt: "↑↓ pick · Enter switch · Esc cancel (any other model: /plan-model <model-id>)",
        planModelSet: (m) => `Plan-stage model set: ${m} (plan-mode runs only, persists across restarts; implementation still uses the /model session model — independent of each other)`,
        planModelCleared: "Plan-stage model cleared (falls back to env DEEP_SEEK_PLAN_MODEL; if unset, follows the session model).",
        planOverrideLine: (m, s) => `⚙ Plan-stage model ${m} · session model ${s}`,
        planFallbackLine: (m, s, r) => `⚠ Plan-stage model ${m} unavailable (${r}), fell back to session model ${s}`,
        cmdThinking: "Switch thinking level: /thinking <off|high|max>",
        cmdLang: "Switch interface language: /lang <zh|en>",
        cmdOutputStyle: "Switch output style: /output-style <name|off>",
        cmdClear: "Clear the screen",
        cmdExit: "Quit the CLI",
        cmdSessions: "Pick a past session to resume",
        cmdUsage: "Show this session's token usage (main/sub agent, cache hit)",
        cmdBudget: "Budget mode: /budget 0.5 set per-run cap · /budget off disable · /budget view",
        cmdContext: "Show context window governance (threshold, fill, archived)",
        cmdPermissions: "Show loaded permission rules (allow/ask/deny)",
        cmdMcp: "Show connected MCP servers and tool counts",
        cmdHooks: "Show registered hook rules",
        cmdTrust: "Manage trusted dirs (list / revoke)",
        cmdDebug: "Debug snapshot (session/cwd/model/config/env)",
        sessionsTitle: "📪 Past sessions (↑↓ to pick · Enter to resume)",
        sessionsPrompt: "↑↓ pick · Enter resume · Esc cancel",
        noHistory: "(no past sessions)",
        sessionLoaded: (id) => `Resumed session ${id} (new messages continue it)`,
        cmdNew: "Start a new session (clears screen; old ones remain via /sessions)",
        sessionNew: (id) => `🆕 New session ${id} started (old sessions kept, resume via /sessions)`,
        sessionNewBusy: "Busy — abort the current reply first (Esc/Ctrl+G), then start a new session",
        cmdFork: "Fork the current session from a past round",
        forkTitle: "🌿 Fork current session (↑↓ to pick · Enter to fork)",
        forkPrompt: "↑↓ pick · Enter fork · Esc cancel",
        forkEmpty: "(no checkpoints to fork from in this session)",
        forkDone: (id, roundNo) => `Forked from round ${roundNo} → new session ${id} (loaded; new messages go to the fork, source untouched)`,
        forkFailed: (e) => `Fork failed: ${e}`,
        cmdUndo: "Undo the most recent file change (LIFO, repeatable; reverse-backed-up, reversible)",
        undoNoSession: "No active session — nothing to undo.",
        cmdRewind: "Rewind file changes — pick a checkpoint from the list",
        rewindTitle: "⏪ Rewind file changes (↑↓ select · Enter rewind · Esc cancel)",
        rewindPrompt: "↑↓ select · Enter rewind · Esc cancel",
        rewindNoSession: "No active session — nothing to rewind.",
        rewindEmpty: "No rewindable file changes in this session.",
        rewindFail: (e) => `Rewind failed: ${e}`,
        cmdDiff: "Red/green summary of file changes in this run (backup vs current disk)",
        diffTitle: "📄 File changes in this run",
        diffEmpty: "No file changes recorded in this run (try /diff after a turn with edits).",
        modelUsage: (current) => `Current model: ${current || "default (DEEP_SEEK_MODEL)"}\nUsage: /model <model-id> to switch directly, or /switch for the picker`,
        modelPickerTitle: (current) => `🧠 Pick a model (current: ${current || "default"})`,
        modelPickerPrompt: "↑↓ pick · Enter switch · Esc cancel (any other model: /model <id>)",
        modelCurrentTag: "current",
        modelSwitched: (m) => `Model switched: ${m} (takes effect on next reply, persists across restarts)`,
        relTime: (iso) => {
            const t = Date.parse(iso);
            if (!t) return "";
            const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
            if (s < 60) return "just now";
            const m = Math.floor(s / 60);
            if (m < 60) return `${m}m ago`;
            const h = Math.floor(m / 60);
            if (h < 24) return `${h}h ago`;
            const d = Math.floor(h / 24);
            if (d < 30) return `${d}d ago`;
            return new Date(t).toLocaleDateString("en-US");
        },
        langCurrent: () => `Interface language: English (/lang zh for 中文)`,
        langSet: (l) => `Interface language: ${l === "zh" ? "中文" : "English"} (AI reply language follows each question's language automatically; this is the fallback for code-only / text-less turns)`,
        langInvalid: (arg) => `Invalid language: ${arg} (choose zh / en)`,
        outputStyleNone: () => `No output styles loaded (drop a <name>.md in ~/.deepseeker-code/output-styles/).`,
        outputStyleCurrent: (cur) => `Current output style: ${cur ?? "default (neutral)"}. Available:`,
        outputStyleHint: () => `Usage: /output-style <name> to apply · /output-style off for neutral`,
        outputStyleCleared: () => `Output style cleared, back to neutral default.`,
        outputStyleUnknown: (arg) => `Unknown output style: ${arg}. Available:`,
        outputStyleSet: (name) => `Output style: ${name} (takes effect on next reply).`,
        askTrust: (cwd) => `Quick safety check: is this a project you trust?\n${cwd}\n\nDeepSeeker-Code will read, edit, and execute files here.`,
        optTrust: "Yes, I trust this folder",
        optExit: "No, exit",
        trustEmpty: "Trusted dirs: (none). You'll be asked on first entry to a directory.",
        trustList: (list) => `Trusted dirs (revoke with /trust <index or path>):\n${list}\n\nRevocation takes effect after a CLI restart (project config loads at startup only).`,
        trustRemoved: (target) => `Trust revoked: ${target}\n(takes effect after a CLI restart — project config loads at startup only)`,
        trustNotFound: (target) => `No such trusted dir: ${target}`,
        archiveSummary: (s) => `📜 Latest compaction summary:\n${s}`,
        archiveNone: "No compaction has happened since this session started (only the latest runtime summary is kept).",
        planModeSet: (on) => `Plan mode: ${on ? "on (next question starts read-only research, plan review, then implementation)" : "off"}`,
        budgetView: (budget, last) => `💰 Budget: ${budget != null ? `¥${budget}/run` : "not set (/budget 0.5 to cap per-run cost)"}${last != null ? ` · last run cost ¥${last.toFixed(3)}` : " · no completed run yet"}`,
        budgetOff: "💰 Budget disabled (no cap).",
        budgetUsage: "Usage: /budget 0.5 (¥/run) · /budget off · /budget to view",
        budgetSet: (n) => `💰 Budget set: ¥${n} per run (soft nudge on breach, hard truncation at 120%).`,
        autoModeSet: (on) => `Auto mode: ${on ? "on (in-workspace file edits auto-approved by classifier, risky ops to human)" : "off"}`,
        thinkingInvalid: (arg) => `Invalid level: ${arg} (choose: off / high / max)`,
        thinkingCurrent: (level) => `Current thinking level: ${level} (off / high / max)`,
        thinkingSet: (lvl) => `Thinking level: ${lvl}${lvl === "off" ? " (off — faster and cheaper for simple tasks)" : lvl === "max" ? " (deep, for complex tasks)" : " (standard)"}`,
        engineLoading: "⏳ Loading engine (MCP/skills/commands)…",
        unknownCmd: (name) => `Unknown command: /${name || "(empty)"} (type / to list commands)`,
        bangUsage: "Usage: !<shell command> (e.g. !git status); output joins the next turn's context.",
        bangHead: (timedOut, ok, exitCode) => timedOut ? "⏱ timed out" : ok ? "✅ exit code 0" : exitCode != null ? `❌ exit code ${exitCode}` : "❌ aborted",
        bangNoOutput: "(no output)",
        visionDowngraded: (model) => `🖼 Model ${model} doesn't support images; downgraded to text this turn (remembered — future messages send as text)`,
        visionRelayReading: (eye, n) => `🔍 Reading ${n} image(s) via ${eye}…`,
        visionRelayNoEye: (model, auxPart) => `⚠️ Image content was NOT delivered — no vision-capable model available (${model} rejects images${auxPart}). Switch to a vision model or set DEEP_SEEK_VISION_MODEL`,
        visionRelayCallFailed: (reason) => `⚠️ Image reading failed (${reason}); content NOT delivered. Auto-retry once next round; after 3 consecutive failures this session stops auto-reading`,
        visionRelayNoEyeAux: (aux) => `, aux model ${aux} rejects images too`,
        visionRelayNoEyeNoAux: () => `, no aux model configured`,
        planEnterSwitched: (reason) => `📋 Model requested plan mode${reason ? `: ${reason}` : ""}; switched…`,
        helpText: (model, thinking, locale) => [
            "/help · /status · /clear · /exit",
            "/plan  — Toggle plan mode (read-only research → review → implement)",
            `/model <model-id> — Switch model (direct input; current ${model})`,
            "/switch — Open the model picker",
            "/plan-model <model-id> — Plan-stage model override (plan-mode runs only; off clears, no arg opens the picker)",
            "/archive — Show the latest compaction summary",
            `/thinking [off|high|max] — Switch thinking level (current ${thinking})`,
            `/lang [zh|en] — Switch interface language (current ${locale})`,
            "/sessions  — Pick a past session to resume",
            "/new       — Start a new session (old ones remain via /sessions)",
            "/fork      — Fork the current session from a past round",
            "/undo      — Undo the most recent file change (auto-backed-up, reversible)",
            "/rewind    — Rewind file changes — pick a checkpoint from the list",
            "/diff      — Red/green summary of file changes in this run",
            "/trust  — Manage trusted dirs (project hooks/skills load only when trusted; CI uses --trust)",
            "Ctrl+C exit · Esc abort/clear input · Ctrl+G abort · Ctrl+T toggle thinking",
        ].join("\n"),
        statusText: (model, thinking, planOn, locale, cwd, planModel) => [
            `Model: ${model}`,
            `Thinking: ${thinking}`,
            `Plan mode: ${planOn ? "on" : "off"}`,
            ...(planModel ? [`Plan-stage model: ${planModel}`] : []),
            `Language: ${locale}`,
            `Working dir: ${cwd}`,
        ].join("\n"),
    },
};

let locale: Locale = "zh";
export const getLocale = (): Locale => locale;
export const setLocale = (l: Locale): void => {
    locale = l;
    // ★ #15（2026-12-03）：同步 core 的 defaultLocale 兜底档——run ALS 作用域外的屏显串
    //   （`!` bash 回显、loader 警告等）据此随 /lang 即时切换（ALS 优先级更高，见 common/locale.ts）。
    setDefaultLocale(l);
};

/**
 * 文案分发 Proxy：S.xxx 在读取时按当前 locale 返回，调用点无需改动、随重渲染刷新。
 * 函数属性 S.round(n) 自动 work（get 返回函数再调用）；symbol 键守卫防 React 内省（S.then 等）。
 */
export const S: StringDict = new Proxy({} as StringDict, {
    get: (_t, k) => (typeof k === "string" ? (STRINGS[locale] as any)[k] : undefined),
});

/** 本地斜杠命令名（name 是命令键不翻译；描述在渲染时用 S.cmdXxx 现取）。 */
// ★ I-3 第四批：rewind/diff 注册在 usage 之后（undo 族紧邻观测命令；第三方守门按「fork,undo,usage」
//   前缀断言，插入点选其后不破既有闸门）。
export const LOCAL_COMMAND_NAMES = ["help", "status", "plan", "auto", "model", "switch", "plan-model", "thinking", "lang", "output-style", "new", "sessions", "fork", "undo", "usage", "rewind", "diff", "budget", "context", "permissions", "mcp", "hooks", "trust", "debug", "clear", "exit"] as const;
