/**
 * @file vscode/src/extension.ts
 * @description VS Code 插件激活入口 ——【主编辑器区多 Tab 架构】（对齐 Claude Code 工作区形态）：
 *  1) 读扩展配置（apiKey/model/locale）→ 注入环境变量 → chdir（必须在加载 core 之前）；
 *  2) 加载 core 模块 + 后台初始化引擎（initEngine）；
 *  3) 命令驱动：deepseekerCode.openChat 等 → vscode.window.createWebviewPanel；
 *  4) ★ 一个聊天 Tab = 一个 WebviewPanel + 一个独立 ChatHost（会话宿主）：
 *     「新会话」在已有对话的 Tab 里触发时**开新页签**，旧对话原样保留、仍可切回续聊
 *     （与 Claude Code 的多会话页签形态一致）；空白 Tab 原地复用，不堆积空页。
 *  5) ★ 页签复活（WebviewPanelSerializer）：聊天页签随编辑器布局保存，窗口重载/重启后由 VS Code 经
 *     onWebviewPanel 激活事件唤醒扩展、原位复活页签并各回各的会话（见 doActivate 开头的注册处）。
 */
import * as vscode from "vscode";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { randomUUID } from "crypto";
// ★ type-only：host 及其 core 依赖必须在 process.chdir(workspaceRoot) 之后动态加载，
// 否则模块加载期按「插件安装目录」cwd 初始化（createModel 等），导致读取/执行错目录。
import type { ChatHost, ChatHostCallbacks } from "./host";
import { createIdeActionHandler } from "./ideBridge";
import { parseInboundSelection, withLabel, type EditorSelectionRef } from "./selection";
import { makeT, setVscodeLanguage, envLocale } from "./i18n";
import type { InboundImageAttachment } from "@/channels/unifiedMessage.ts";
import type { ApprovalOutcome } from "@/host/type.ts";

let engineDispose: (() => void) | null = null;

/** 无 tab 语境文案（activate 期/命令面板/全局通知）：按 VS Code 显示语言（activate 首步注入）。 */
const envT = makeT(envLocale);

// —— core 观测/命令目录访问器（activate 第 4 步动态 import 后赋值；webview 的 /usage 等本地命令用） ——
let inspectUsage: (sessionId: string, locale?: "zh" | "en") => Promise<string> = async () => envT("engineNotLoaded");
let inspectContext: (sessionId: string, locale?: "zh" | "en") => Promise<string> = async () => envT("engineNotLoaded");
let inspectPermissions: (locale?: "zh" | "en") => string = () => envT("engineNotLoaded");
let inspectMcp: (locale?: "zh" | "en") => Promise<string> = async () => envT("engineNotLoaded");
let inspectHooks: (locale?: "zh" | "en") => string = () => envT("engineNotLoaded");
let inspectDebug: (sessionId: string, locale?: "zh" | "en") => string = () => envT("engineNotLoaded");
let listCommandsForWebview: () => Array<{ name: string; description: string }> = () => [];
let listOutputStylesForWebview: () => Array<{ name: string; description: string }> = () => [];
let readTrustedDirsFn: () => Promise<string[]> = async () => [];
let untrustDirFn: (dir: string) => Promise<boolean> = async () => false;
/** 会话存在性检查（页签复活时校验序列化态里的会话 id；activate 第 4 步动态 import 后赋值）。 */
let sessionExistsFn: (id: string) => Promise<boolean> = async () => false;
/** /model 选择器的内置候选清单（activate 动态 import 后赋值 = activeProvider.selectableModels——
 *  候选随 provider，智谱接入方案 §1 收口 5，2026-12-21）。模块级缺省仅覆盖 activate 前窗口。 */
let selectableModels: string[] = ["deepseek-flash", "deepseek-v4-pro"];
/** config.json `models` 键读取器（activate 期挂入 core 实现；未挂前空清单=回落自动并集）。 */
let readGlobalConfigModelsForPicker: () => string[] = () => [];
/** 全局默认模型名快照（activate 动态 import 后赋值 = activeProvider.fallbackModel；状态快照下发
 *  「生效模型」用。模块级缺省仅覆盖 activate 前窗口——扩展宿主无法提前感知 provider env）。 */
let modelName = "deepseek-flash";
/** 视觉开关判定器（activate 第 4 步动态 import 后赋值 = contentParts.isVisionEnabled；状态快照下发 vision 用）。
 *  ★ #16-②（2026-12-22）：**勿改回顶层静态 import**——那会在模块加载期（env 注入前）经
 *  contentParts → llm/model → deepseek/client 链把 MODEL_NAME/AUX_MODEL_NAME 冻结为 "deepseek-flash"
 *  （auxModel 设置从此永不生效）。守门测试 tests/extension-import-guard.test.ts 钉此红线。
 *  缺省 true 仅覆盖 activate 前窗口（彼时无 tab，postState 不可达，防御值）。 */
let isVisionEnabledFn: (modelId?: string) => boolean = () => true;
/** per-workspace 持久化（模型选择等）；activate 赋值。 */
let workspaceState: vscode.Memento | null = null;
// ★ 跨重启偏好单源（2026-12-24）：prefs.json（双宿主与 CLI 同源）——未命名工作区窗口每次重启换
//   workspaceStorage 身份，workspaceState 存不住偏好（用户每次开窗都得重设 /model //plan-model//lang）。
//   恢复优先级 workspaceState 值（老用户迁移期回退）> prefs.json；保存双写（workspaceState 本窗内即时，
//   prefs.json 跨重启）。activate step 2 动态载入 core 叶子（零 core import，chdir 前安全）。
type UserPrefsLike = { locale?: string; model?: string; planModel?: string };
let userPrefsCache: UserPrefsLike = {};
let userPrefsUpdate: ((patch: Record<string, string | undefined>) => Promise<void>) | null = null;
/** ★ 卡 7（2026-12-31）：计划期模型不可用缓存清除器（activate 期动态注入；null=引擎未就绪，跳过即可）。 */
let clearPlanModelFallbackFn: ((id: string) => void) | null = null;
/** 全局状态栏 busy 指示（懒建）：任一页签执行中即显示旋转图标，面板被编辑器盖住时仍可见。 */
let busyStatusBar: vscode.StatusBarItem | null = null;

/** 依当前存活页签的 busy 情况同步状态栏（busy 翻转必经 onBusy→postState；Tab 销毁时补调一次）。 */
const syncBusyStatusBar = (): void => {
  if (!busyStatusBar) {
    busyStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
    busyStatusBar.name = "DeepSeeker-Code";
    busyStatusBar.command = "deepseekerCode.openChat";
  }
  const anyBusy = tabs.some((t) => !t.disposed && t.host.isBusy);
  if (anyBusy) {
    busyStatusBar.text = "$(sync~spin) DeepSeeker-Code";
    busyStatusBar.tooltip = envT("busyTooltip");
    busyStatusBar.show();
  } else {
    busyStatusBar.hide();
  }
};

// —— 后台任务指示器（2026-12-11 对标 CC "N tasks" 胶囊）：状态栏胶囊 → QuickPick 列表 → 虚拟文档详情 ——
/** core 注册表访问器（activate 第 4 步动态 import 后赋值；引擎未载时恒空表，胶囊不出现）。 */
let listBgTaskSummaries: () => Array<{ taskId: string; command: string; cwd: string; sessionId: string; startedAt: string; status: "running" | "exited" | "killed"; exitCode: number | null }> = () => [];
let getBgTaskOutput: (taskId: string) => string | null = () => null;
/** 任务胶囊（懒建）：运行中任务 >0 才出现；prominent 背景成胶囊形，点击开列表。 */
let tasksStatusBar: vscode.StatusBarItem | null = null;
/** 2s 轮询句柄（注册表是进程内 Map，轮询零开销；事件驱动需跨 host 桥，不值当）。 */
let tasksTimer: ReturnType<typeof setInterval> | null = null;
/** 后台任务详情的虚拟文档 scheme（打开时定格快照，输出持续滚动就走「重新打开」刷新）。 */
const TASKS_SCHEME = "deepseeker-tasks";
const taskDetailDocs = new Map<string, string>();

const syncTasksStatusBar = (): void => {
  const running = listBgTaskSummaries().filter((t) => t.status === "running").length;
  if (running <= 0) {
    tasksStatusBar?.hide();
    return;
  }
  if (!tasksStatusBar) {
    tasksStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49);
    tasksStatusBar.name = "DeepSeeker-Code tasks";
    tasksStatusBar.command = "deepseekerCode.showBackgroundTasks";
    tasksStatusBar.backgroundColor = new vscode.ThemeColor("statusBarItem.prominentBackground");
  }
  tasksStatusBar.text = `$(circle-filled) ${running}`;
  tasksStatusBar.tooltip = envT("tasksTooltip")(running);
  tasksStatusBar.show();
};

/** QuickPick 列表 → 选中项定格输出详情（60s 保留窗外的任务提示不可看）。 */
const showBackgroundTaskList = async (): Promise<void> => {
  const all = listBgTaskSummaries();
  if (all.length === 0) {
    void vscode.window.showInformationMessage(envT("tasksEmpty"));
    return;
  }
  const now = Date.now();
  const items = all.map((t) => {
    const ranFor = Math.max(0, Math.round((now - Date.parse(t.startedAt)) / 1000));
    const statusText = t.status === "running" ? envT("tasksRunning") : t.status === "killed" ? envT("tasksKilled") : envT("tasksExited")(t.exitCode);
    const icon = t.status === "running" ? "$(play)" : t.status === "killed" ? "$(circle-slash)" : t.exitCode === 0 ? "$(check)" : "$(error)";
    const brief = t.command.length > 60 ? `${t.command.slice(0, 60)}…` : t.command;
    return {
      label: `${icon} ${brief}`,
      description: `${statusText} · ${envT("tasksRanFor")(ranFor)}`,
      detail: t.cwd,
      taskId: t.taskId,
      statusText,
    };
  });
  const picked = await vscode.window.showQuickPick(items, { placeHolder: envT("tasksPlaceholder"), title: envT("tasksTitle") });
  if (!picked) return;
  const t = all.find((x) => x.taskId === picked.taskId)!;
  const output = getBgTaskOutput(picked.taskId);
  if (output === null) {
    void vscode.window.showInformationMessage(envT("tasksDetailMissing"));
    return;
  }
  taskDetailDocs.set(picked.taskId, envT("tasksDetailHeader")(t.command, picked.statusText, t.startedAt, t.cwd) + (output.length > 4000 ? `…\n${output.slice(-4000)}` : output));
  const uri = vscode.Uri.parse(`${TASKS_SCHEME}:/${picked.taskId}/output.log`);
  const doc = await vscode.workspace.openTextDocument(uri);
  void vscode.window.showTextDocument(doc, { preview: true });
};

// —— 引擎后台加载状态（治启动顿挫：activate 不再 await initEngine，见 activate 第 8 步） ——
/** 引擎就绪闸门：activate 启动后台 initEngine，host 首轮 runAgent 前等待（失败也放行，仅缺 MCP/skills）。 */
let waitEngine: () => Promise<void> = async () => {};
let engineSettled = false;

// —— 激活结局闸门（页签复活用，见 WebviewPanelSerializer 注册处）——
/** pending=激活进行中；ready=host 构造器与 workspaceState 已就绪；aborted=无工作区/切根失败，扩展不可用。 */
let activationOutcome: "pending" | "ready" | "aborted" = "pending";
const activationWaiters: Array<(outcome: "ready" | "aborted") => void> = [];
const settleActivation = (outcome: "ready" | "aborted"): void => {
  if (activationOutcome !== "pending") return;
  activationOutcome = outcome;
  for (const w of activationWaiters.splice(0)) w(outcome);
};
const activationSettled = (): Promise<"ready" | "aborted"> =>
  activationOutcome === "pending"
    ? new Promise((resolve) => activationWaiters.push(resolve))
    : Promise.resolve(activationOutcome);

/** ChatHost 构造器（activate 第 5 步动态 import 后赋值：host 及其 core 依赖必须在 chdir 之后加载）。 */
let newChatHost: ((callbacks: ChatHostCallbacks) => ChatHost) | null = null;

/** 页签序列化态（随编辑器布局保存，窗口重载/重启后经 WebviewPanelSerializer 原样交回）：只存会话 id。 */
type ChatTabState = { sessionId?: string };

/**
 * 聊天页签（多开）：一个 Tab = 一个面板 + 一个会话宿主，各自独立会话/模式/模型。
 * 事件投递按 Tab 定向（host sink 只发自己的 panel），互不串扰。
 */
interface ChatTab {
  panel: vscode.WebviewPanel;
  host: ChatHost;
  /** panel 已销毁（关 Tab）：之后的 in-flight 事件直接丢弃（host 已 abort，防投递报错）。 */
  disposed: boolean;
  /** webview 已发过 ready（此后直发消息必有监听者）；ready 前的开窗类请求记在 pendingShowSessions。 */
  webviewReady?: boolean;
  pendingShowSessions?: boolean;
}

/** 全部存活的聊天页签（尾部 = 最近创建）。 */
let tabs: ChatTab[] = [];
/** 最近活动的页签（openChat reveal 目标 + 会话 id 持久化收口）。 */
let activeTab: ChatTab | null = null;
/** workspaceState 里的活动会话 id 只给 activate 后首个页签恢复一次（后续新页签一律空白会话）。 */
let persistedRestored = false;

// —— 「打开左右对比」：修改前快照的虚拟文档（vscode.diff 左侧） ——
//  URI 形如 deepseeker-diff:/<safeKey>/<文件名>；safeKey 为本类自生成 UUID（URL 安全，
//  不从 URI 反解 toolCallId，规避 percent-decode 语义分歧）。内容 = host 快照的修改前文本。
const DIFF_SCHEME = "deepseeker-diff";
const diffDocs = new Map<string, string>();

/** 初始化错误（如缺 API Key）；随 state 快照发给 webview 显示提示横幅。 */
let initError: string | null = null;

/** activate 上下文（webview newSession 分支要开新页签；activate 里赋值，命令只能晚于 activate 触发）。 */
let context0: vscode.ExtensionContext | null = null;

/** 主根（相对路径/命令基准 + 图片上传落盘根）。多根工作区下 agent 仍可经绝对路径访问所有 folder
 *  （沙箱 setAllowedWorkspaceRoots 放行），主根仅作默认锚——「无切换·全可见」模型。
 *  ★ activate 时一次性确定并持久化（workspaceState），运行期稳定——不再随活动编辑器跳变；
 *    selectProjectRoot 可显式切换。core 文件沙箱（getActiveWorkspaceRoot 实时读 env）据此跟随。 */
let workspaceRoot: string | null = null;

/** 存储隔离键重导钩子（activate 第 4 步 core config 加载后注入）：applyProjectRoot 切根时调用。
 *  会话/trace/undo/worktree/用量的按项目分桶键（appConfig.userWorkspaceDir）跟随新主根。 */
let rekeyWorkspaceStorage: ((root: string) => void) | null = null;

/**
 * 解析主根：优先「活动编辑器所属工作区文件夹」（activate 时若用户正看着某项目，就以其为主根），
 * 回退 folder[0]。返回 null 表示无任何打开的文件夹。
 * ★ 仅在 activate 初始解析 + selectProjectRoot 用——运行期不再随活动编辑器跳变。
 *   用 getWorkspaceFolder(activeEditor.document.uri) 而非 workspaceFolders[0]，避免多根下无脑取排序首位。
 */
const resolveProjectRoot = (): string | null => {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) return null;
  const active = vscode.window.activeTextEditor;
  if (active) {
    const wf = vscode.workspace.getWorkspaceFolder(active.document.uri);
    if (wf) return wf.uri.fsPath;
  }
  return folders[0].uri.fsPath;
};

/**
 * 应用项目根：更新全局态 + 注入 env + chdir（core 经 getActiveWorkspaceRoot 实时读 env，故可运行期重定向）。
 * 返回是否成功切换；chdir 失败时保留旧根（避免半切换状态）。 */
const applyProjectRoot = (root: string): boolean => {
  const prev = workspaceRoot;
  if (root === prev) return true;
  try {
    process.chdir(root);
  } catch (e) {
    void vscode.window.showErrorMessage(
      envT("rootSwitchFail")(root, e instanceof Error ? e.message : String(e)),
    );
    return false; // chdir 失败：保留旧根，不动 env，避免沙箱根与 cwd 错位
  }
  workspaceRoot = root;
  process.env.WORKSPACE_ROOT = root;
  // ★ 存储隔离键跟随切根（2026-10-21）：会话/trace/undo/worktree/用量按 userWorkspaceDir 分桶，
  //   该键在 core config 模块加载期按当时 cwd 算定——切根不重导，新会话仍落旧桶，历史列表跨项目串显。
  //   activate 首次调用（本函数在 core import 之前）时钩子未注入=跳过；首次挂载的键由
  //   activate 第 4 步钩子注入后的无条件 rekeyWorkspaceStorage(workspaceRoot) 兜住（2026-11-03 修，
  //   静态 import 链会抢在 chdir 前求值 config，模块加载期 cwd 不可信，勿依赖）。
  rekeyWorkspaceStorage?.(root);
  return true;
};

/** 取工作区所有文件夹路径（多根沙箱注册用）。 */
const getAllWorkspaceRoots = (): string[] =>
  (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);

/**
 * 贴图临时目录：用户级数据目录 ~/.deepseeker-code/tmp/paste/（env DEEPSEEKER_CODE_DATA_DIR 可整体改址）。
 * ★ 刻意不落工作区：临时产物进项目目录会污染 git status（甚至被误提交进仓库）；用户目录对项目零感知。
 * 路径为绝对路径，MCP 图像识别工具按参数直读（MCP 参数不做工作区根校验），与落盘位置无关。
 */
const imageTmpDir = (): string => {
  const base = process.env.DEEPSEEKER_CODE_DATA_DIR || path.join(os.homedir(), ".deepseeker-code");
  return path.join(base, "tmp", "paste");
};

/** 贴图临时文件最长保留时长：超过即被清扫（激活/新会话/插件关闭时执行）。 */
const IMAGE_TMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * 清扫贴图临时文件（<dataDir>/tmp/paste/ 下 mtime 超 24h 的文件）。
 * 按 mtime 定向删而非整目录 rm -rf：多窗口共存不互删在用文件、崩溃/强杀残留由下次激活兜底。
 * 图片落盘仅因模型非视觉、需 MCP 工具读取，agent 消费后无保留价值。失败静默（目录不存在等）。
 */
const cleanImageTmp = (): void => {
  const dir = imageTmpDir();
  fs.promises.readdir(dir)
    .then((files) => Promise.all(files.map(async (f) => {
      const p = path.join(dir, f);
      try {
        const st = await fs.promises.stat(p);
        if (Date.now() - st.mtimeMs > IMAGE_TMP_MAX_AGE_MS) await fs.promises.rm(p, { force: true });
      } catch { /* 单文件失败不影响其余 */ }
    })))
    .catch(() => { /* 目录尚不存在 = 无残留 */ });
};

/**
 * 最近活动的页签（无则 null）。
 * ★ 只认活页签：activeTab 可能短暂指向已销毁面板（onDidDispose 清理前/清理竞态），
 *   一旦放行，revealTab 会对死面板 reveal 抛「Webview is disposed」且永不自愈（重载窗口才恢复）。
 */
const latestTab = (): ChatTab | null => {
  if (activeTab && !activeTab.disposed) return activeTab;
  const alive = tabs.filter((t) => !t.disposed);
  return alive.length ? alive[alive.length - 1] : null;
};

/** 定向投递：事件只发给所属页签的 webview（多 Tab 各聊各的，互不串扰）；Tab 已销毁则丢弃。 */
const deliverTo = (tab: ChatTab, msg: Record<string, unknown>): void => {
  if (tab.disposed) return;
  void tab.panel.webview.postMessage(msg);
};

// —— IDE 选区快照（对标 Claude Code 的 ide_selection 注入） ——
//  只维护「最近活动文本编辑器的非空选区」，变化即推送各聊天页签（composer 上方待发 chip）；
//  提交时 webview 把快照随 submit 回传，host 拼标签块进模型正文（host.ts）。判断纯机械：
//  非空且有非空白字符即快照，相关性交给模型。webview 聚焦后 activeTextEditor 变 undefined，
//  故必须持续跟踪快照而非提交时现读。多 Tab 同见一个选区（单人工具，可接受）。
let selectionSnapshot: EditorSelectionRef | null = null;
let selDebounce: ReturnType<typeof setTimeout> | null = null;

/** 读编辑器当前选区：空选区/纯空白（如拖过空行）返回 null——无信息量不注入。 */
const readSelectionRef = (ed: vscode.TextEditor): EditorSelectionRef | null => {
  const s = ed.selection;
  if (!s || s.isEmpty) return null;
  const text = ed.document.getText(s);
  if (!text.trim()) return null;
  return { path: ed.document.uri.fsPath, startLine: s.start.line + 1, endLine: s.end.line + 1, text };
};

const pushSelection = (): void => {
  const sel = selectionSnapshot ? withLabel(selectionSnapshot) : null;
  for (const t of tabs) deliverTo(t, { type: "selectionChanged", sel });
};

/** 拖拽选区时事件高频触发（getText O(选区大小)）：150ms 尾沿去抖，只处理停点。 */
const applySelection = (ed: vscode.TextEditor | undefined): void => {
  selectionSnapshot = ed ? readSelectionRef(ed) : null;
  pushSelection();
};

/** 通知某页签前端一次状态快照（busy/模式/模型…），数据取自该 Tab 自己的 host。 */
const postState = (tab: ChatTab): void => {
  deliverTo(tab, {
    type: "state",
    state: {
      busy: tab.host.isBusy,
      planMode: tab.host.currentPlanMode,
      autoMode: tab.host.currentAutoMode,
      // ★ UI 语言随快照下发：webview 首载/语言切换后比对派发 ds-locale 重建静态文案
      locale: tab.host.currentLocale,
      // ★ 下发「生效模型」而非裸覆盖值：currentModel 为 ""（未覆盖、走 core 默认）时兜底全局默认，
      //   webview 才能显示「当前：…」与 ● 标记、预选光标落在真实生效模型上（否则空串匹配不到任何候选）。
      model: tab.host.currentModel || modelName,
      // ★ 计划期模型覆盖随快照下发（方案 A）：裸覆盖值（""=未设），选择器「当前」定位与清除态判定用
      planModel: tab.host.currentPlanModel,
      // ★ 候选清单随快照下发：webview /switch 面板内选择器无需往返即可渲染；
      //   当前生效模型并进候选（#16-③ 同口径），●标记才匹配得到
      models: modelCandidates(tab.host.currentModel || modelName),
      initError: initError ?? "",
      projectRoot: workspaceRoot ?? "",
      // ★ 多模态：视觉开关下发 webview——决定贴图走原生附件（true）还是 MCP 中转兜底（false）。
      //   按当前生效模型自动判定（env DEEP_SEEK_VISION 仍可显式强开/强关）：切 vision 模型即原生贴图，无感。
      vision: isVisionEnabledFn(tab.host.currentModel || undefined),
    },
  });
  syncBusyStatusBar();
};

/**
 * 模型候选清单（现读设置即生效；**models 主导口径**，2026-12-24 用户拍板「一切以 models 为主 +
 * 两宿主统一 config.json」——推翻 #16-③ 的「只追加不隐藏」并集）：
 * - 接管链（先到先接管）：VSCode `models` 设置 > **config.json `models` 键**（单源，与 CLI 同源）。
 *   非空 → **全权接管**：候选 = 该清单 ∪ `model` 设置值 ∪ 当前生效模型——仅补后两者（防「当前模型
 *   不在清单里」时选择器开天窗/丢「当前」标记），内置清单不再并入——配什么弹什么，多一个都不塞
 *   （auto 并集对精心筛选清单的用户=覆盖意图，12-24 实证）。
 * - 两层都空/未配 → 自动并集兜底：当前 ∪ model 设置值 ∪ 跨厂并集 selectableModels
 *   （#17 双 key 发现路径，懒得配的用户开箱即得两家族）。
 * 脏条目防护沿用：设置 UI 里容易把整个 JSON 数组文本当成一个条目粘进来（含 [ ] " , 等字符），
 * 这类字符串不可能是合法模型 id，直接跳过；`current` 同样过防护再并入。
 */
function modelCandidates(current?: string): string[] {
  const cfg = vscode.workspace.getConfiguration("deepseekerCode");
  const list: string[] = [];
  const push = (m: unknown): void => {
    if (typeof m !== "string") return;
    const t = m.trim();
    if (t && !/[[\]",]/.test(t) && !list.includes(t)) list.push(t);
  };
  const configured = (cfg.get<unknown[]>("models") ?? []).filter((m) => typeof m === "string" && m.trim() && !/[[\]",]/.test(String(m).trim()));
  const globalModels = readGlobalConfigModelsForPicker();
  for (const m of (configured.length > 0 ? configured : globalModels)) push(m);
  push(cfg.get<string>("model"));
  push(current);
  if (configured.length === 0 && globalModels.length === 0) for (const m of selectableModels) push(m);   // 两层都没配才并内置（跨厂并集）
  return list.length ? list : [...selectableModels];
}

/**
 * 模型选择器（命令面板 deepseekerCode.selectModel / webview /switch 共用）：
 * 不弹原生 QuickPick——向聊天面板投递 openModelPicker，由 webview 渲染面板内选择器
 * （与 / 命令菜单、提问条同一套 ↑↓/Enter/Esc 交互）。选中后 webview 走 setModel 消息回环
 * （setModel 分支统一做 host.setModel + workspaceState 持久化）。`/model <id>` 是另一条路：直输切换。
 */
const pickModel = (tab: ChatTab): void => {
  // 当前生效模型并进候选（#16-③ 同口径）：直输过的自定义 id 不在清单里也能再选回
  deliverTo(tab, { type: "openModelPicker", models: modelCandidates(tab.host.currentModel || modelName) });
};

// —— 面板 HTML ——

function getNonce(): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let text = "";
  for (let i = 0; i < 32; i++) text += chars.charAt(Math.floor(Math.random() * chars.length));
  return text;
}

function renderHtml(webview: vscode.Webview, extensionUri: vscode.Uri, locale: "zh" | "en"): string {
  const nonce = getNonce();
  const distUri = vscode.Uri.joinPath(extensionUri, "dist");
  const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(distUri, "style.css"));
  const codiconCssUri = webview.asWebviewUri(vscode.Uri.joinPath(distUri, "codicon.css"));
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(distUri, "webview.js"));
  const csp = [
    "default-src 'none'",
    `img-src ${webview.cspSource} data:`,
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `script-src 'nonce-${nonce}'`,
    // ★ codicon.ttf 经 webview URI 加载（codicon.css 内 @font-face url("./codicon.ttf")）
    `font-src ${webview.cspSource}`,
  ].join("; ");

  return `<!DOCTYPE html>
<html lang="${locale === "en" ? "en" : "zh-CN"}">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<link rel="stylesheet" href="${styleUri}" />
<link rel="stylesheet" href="${codiconCssUri}" />
<title>DeepSeeker-Code</title>
</head>
<body>
<div id="app">
<header id="toolbar"></header>
<main id="messages"></main>
<div id="approval-anchor"></div>
<footer id="composer"></footer>
</div>
<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}

// —— 面板创建（主编辑器区多 Tab） ——

/**
 * ChatHost 事件回调（per-Tab 定向投递 + 会话 id 持久化按活动页签收口）。
 * revived：窗口重载/重启后复活的页签——只回序列化态里自己的会话，不回落 workspaceState 的活动会话
 * （活动会话可能正属于另一个复活页签，回落会让两个页签续接同一会话）。新建页签才享受「首个页签恢复活动会话」。
 */
const makeCallbacks = (tab: ChatTab, revived?: ChatTabState): ChatHostCallbacks => ({
  sink: (evt) => deliverTo(tab, { type: "evt", evt }),
  onBusy: () => postState(tab),
  onQuestion: (req) => deliverTo(tab, { type: "question", req }),
  // ★ IDE 桥：ide_* 三工具的 vscode 动作（open/diagnostics/task）在本文件集中委托 ideBridge 执行
  //   （locale getter 惰性取本 Tab host——回调创建早于 host 赋值，事件期取值已就绪）
  onIdeAction: createIdeActionHandler(() => tab.host.currentLocale),
  onPlan: (plan) => deliverTo(tab, { type: "plan", plan }),
  onSessionReset: () => deliverTo(tab, { type: "sessionReset" }),
  // ★ 活动会话 id 持久化（workspaceState，per-workspace 跨重载）：仅活动页签写——多 Tab 各自续接
  //   自己的会话；没有页签被复活的窗口重载/重启，首个新建页签恢复最近活动的那个（其余经 /sessions 续接）。
  getPersistedSessionId: () =>
    revived
      ? revived.sessionId
      : !persistedRestored
        ? workspaceState?.get<string | undefined>("deepseekerCode.activeSessionId")
        : undefined,
  setPersistedSessionId: (id) => {
    if (activeTab === tab) void workspaceState?.update("deepseekerCode.activeSessionId", id ?? undefined);
    // ★ 页签复活用的序列化态只能由 webview 自己存（vscode.setState，随编辑器布局保存）：会话一变就推给它
    deliverTo(tab, { type: "sessionState", sessionId: id ?? null });
  },
  // ★ 引擎就绪闸门：后台 initEngine 未完成时提示一句再等（MCP 工具/自定义命令注入后才跑 agent）。
  waitEngineReady: async () => {
    if (engineSettled) return;
    deliverTo(tab, { type: "info", text: makeT(() => tab.host.currentLocale)("engineLoading") });
    await waitEngine();
  },
});

/** 页签默认 UI 语言：/lang 持久化（workspaceState 迁移回退 > prefs.json 单源）> 设置项 deepseekerCode.locale > VS Code 显示语言。 */
const resolveDefaultLocale = (): "zh" | "en" => {
  const saved = workspaceState?.get<string>("deepseekerCode.locale")
    ?? (typeof userPrefsCache.locale === "string" ? userPrefsCache.locale : undefined);
  if (saved === "en" || saved === "zh") return saved;
  const cfg = vscode.workspace.getConfiguration("deepseekerCode").get<string>("locale");
  if (cfg === "en" || cfg === "zh") return cfg;
  return envLocale();
};

/**
 * 把一个 webview 面板收编为聊天页签（新建与复活共用）：会话宿主、事件回调、消息路由、视图状态与销毁清理、
 * 页签默认值。窗口重载/重启后复活的面板走同一套接线——复活面板的 webview 内容不随布局保存（序列化的只有
 * viewType/标题/扩展自定义状态），必须在这里重设 html，之后 webview 发 ready → 回放会话，与新建无异。
 * revived：复活页签的序列化态（该页签自己的会话 id；没有=空白会话）。缺省=新建页签。
 */
const adoptPanel = (
  context: vscode.ExtensionContext,
  panel: vscode.WebviewPanel,
  revived?: ChatTabState,
): ChatTab => {
  const tab: ChatTab = { panel, host: null as unknown as ChatHost, disposed: false };
  if (!newChatHost) throw new Error(envT("hostNotLoaded"));
  // ★ host 先于 html 与消息监听就位：webview 一加载就会发 ready，晚注册会丢掉首包（回放/状态快照全失）
  tab.host = newChatHost(makeCallbacks(tab, revived));
  const defaultLocale = resolveDefaultLocale(); // renderHtml 的 <html lang> 与 host 初始语言同源
  // ★ 顶部页卡图标（dist/icon.svg）：与工具栏品牌一致的 sparkle
  panel.iconPath = vscode.Uri.joinPath(context.extensionUri, "dist", "icon.svg");
  panel.webview.html = renderHtml(panel.webview, context.extensionUri, defaultLocale);
  panel.webview.onDidReceiveMessage((msg) => handleMessage(tab, msg as Record<string, unknown>));
  panel.onDidChangeViewState(() => {
    if (panel.active) activeTab = tab; // 用户点页签切换：openChat/持久化收口跟着走
  });
  panel.onDidDispose(() => {
    // ★ 关 Tab = 结束该 Tab 的运行（防后台静默烧 token）；transcript 已落盘，可经 /sessions 续接。
    tab.disposed = true;
    if (tab.host.isBusy) tab.host.abort();
    tabs = tabs.filter((t) => t !== tab);
    // ★ 修复死引用：此刻 activeTab 仍 === tab，latestTab() 会原样返回它（等于没清），
    //   之后 openChat/reveal 对死面板 reveal 必抛「Webview is disposed」。直接从过滤后的 tabs 取尾。
    if (activeTab === tab) activeTab = tabs.length ? tabs[tabs.length - 1] : null;
    syncBusyStatusBar(); // 销毁的页签可能正 busy：状态栏立即熄灭，不留假指示
  });
  tabs.push(tab);
  activeTab = tab;
  // 多开时页签标题带序号，便于分辨（首个保持纯品牌名）
  if (tabs.length > 1) panel.title = `DeepSeeker-Code ${tabs.length}`;
  // ★ 仅首个页签消费 workspaceState 里的活动会话 id（后续页签一律空白会话，避免多 host 写同一会话）
  persistedRestored = true;
  // 页签默认值：语言/模型（每个 Tab 的 host 各自应用同一份持久化偏好）
  tab.host.setLocale(defaultLocale);
  const savedModel = workspaceState?.get<string>("deepseekerCode.model")
    ?? (typeof userPrefsCache.model === "string" && userPrefsCache.model ? userPrefsCache.model : undefined);
  if (savedModel) tab.host.setModel(savedModel);
  // ★ /plan-model 跨重载恢复（方案 A，与 /model 同款）：workspaceState 迁移回退 > prefs.json 单源；键缺失/空串=未设
  const savedPlanModel = workspaceState?.get<string>("deepseekerCode.planModel")
    ?? (typeof userPrefsCache.planModel === "string" && userPrefsCache.planModel ? userPrefsCache.planModel : undefined);
  if (savedPlanModel) tab.host.setPlanModel(savedPlanModel);
  return tab;
};

/**
 * 锁定聊天所在编辑器组：避免「再打开一个文件」时文件落到对话侧遮挡会话。
 *   组一旦上锁，新文件改投到未锁的编辑器组（文件侧），聊天 tab 始终留在原位不被覆盖。
 *   仅在 openBeside（聊天独占侧栏列）时锁定——若聊天与文件同列（openBeside=false），
 *   锁定会迫使所有文件开到新组，反而干扰正常编辑。createWebviewPanel 已聚焦聊天组，
 *   故 lockEditorGroup 命中正确组；仅在创建时锁（reveal 走 preserveFocus，活动组非聊天组）。
 * ★ 复活的页签不重锁：它落回的编辑器组带着布局里保存的锁状态原样恢复。
 */
const lockEditorGroup = (): void => {
  void vscode.commands
    .executeCommand("workbench.action.lockEditorGroup")
    .then(undefined, () => {
      /* 命令不可用时静默（极旧版本/被禁用） */
    });
};

/**
 * 已有的空白分栏（新建聊天页签时优先落进去，不再另切一列）。
 * ★ 旧版页签不随布局保存：重开窗口后它独占的那一列被原样恢复成「空白且上锁」的编辑器组，看着就是一块
 *   黑屏——聊天下次打开落回这一列，那块空白就地治好。用户自己留的空分栏同理复用。
 */
const pickBlankColumn = (): vscode.ViewColumn | undefined => {
  const groups = vscode.window.tabGroups.all;
  if (groups.length < 2) return undefined; // 只有一个组：交给 VS Code 默认落点
  return groups.find((g) => g.tabs.length === 0)?.viewColumn;
};

/**
 * 新建聊天页签（独立 ChatHost，空白会话）。
 * 落点：显式 col > 首个聊天页签所在列（同组新页签，聊天堆在一起）> 已有空白分栏 > openBeside 配置。
 */
const createTab = (context: vscode.ExtensionContext, col?: vscode.ViewColumn): ChatTab => {
  const openBeside = vscode.workspace
    .getConfiguration("deepseekerCode")
    .get<boolean>("openBeside", true);
  const target =
    col ??
    tabs[0]?.panel.viewColumn ??
    (openBeside ? pickBlankColumn() ?? vscode.ViewColumn.Beside : vscode.ViewColumn.One);
  const panel = vscode.window.createWebviewPanel(
    "deepseekerCode.chat",
    "DeepSeeker-Code",
    target,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, "dist")],
    },
  );
  const tab = adoptPanel(context, panel);
  if (openBeside) lockEditorGroup();
  return tab;
};

/** 打开/聚焦聊天：有页签则 reveal 最近活动的（preserveFocus 不抢焦点），没有才新建。 */
const revealTab = (context: vscode.ExtensionContext): ChatTab => {
  const t = latestTab();
  if (t) {
    t.panel.reveal(t.panel.viewColumn ?? vscode.ViewColumn.One, true);
    activeTab = t;
    return t;
  }
  return createTab(context);
};

/**
 * 新会话（统一入口，webview「新会话」按钮 //new 与命令面板共用）：
 * ★ 恒开新页签（2026-12-31 用户拍板，字面语义）：不管当前页签有没有内容/是否空闲，一律新页签跑新会话，
 *   当前页签现场原样保留、可切回续聊（不再有「空白页签原地清屏复用」的分支）。
 */
const startNewSession = async (context: vscode.ExtensionContext, tab: ChatTab): Promise<void> => {
  cleanImageTmp(); // 清理上一会话的图片上传临时文件
  createTab(context, tab.panel.viewColumn ?? undefined); // 恒开新页签（聚焦），旧 Tab 现场不动
  deliverTo(tab, { type: "info", text: makeT(() => tab.host.currentLocale)("newSessionNewTab") });
};

// —— webview → host ——

/** 推送历史会话索引（轻量：标题/预览/时间；消息数由 webview 按可见行另经 countSessionMessages 懒取）。 */
const sendSessions = (tab: ChatTab): void => {
  void (async () => {
    try {
      deliverTo(tab, { type: "sessions", sessions: (await tab.host.listSessionIndex()) ?? [] });
    } catch {
      deliverTo(tab, { type: "sessions", sessions: [] });
    }
  })();
};

/**
 * 图片上传（MCP 中转）：webview 把 base64 发来 → 存到用户目录 <dataDir>/tmp/paste/<uuid>.<ext> → 回传绝对路径。
 * 非 vision 模型无法直接"看"图；图片落到用户临时目录后，由 agent 调用用户配置的图像理解
 * MCP 工具读取该路径、把图转成文字描述（走现有 mcp__* 工具链路，core 不感知二进制）。
 */
const handleUploadImage = async (tab: ChatTab, msg: Record<string, unknown>): Promise<void> => {
  if (tab.disposed) return;
  const base64 = String(msg.base64 ?? "");
  if (!base64) return;
  const mime = String(msg.mime ?? "image/png");
  const name = String(msg.name ?? "image");
  // 扩展名按 mime 推断（image/png→png）；非法回退 png
  const ext = (mime.split("/")[1] || "png").split(";")[0] || "png";
  try {
    const dir = imageTmpDir();
    await fs.promises.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, `${randomUUID()}.${ext}`);
    await fs.promises.writeFile(filePath, Buffer.from(base64, "base64"));
    // 落盘 await 期间面板可能已销毁（关 Tab/重载）：死面板 postMessage 会抛「Webview is disposed」
    if (tab.disposed) return;
    tab.panel.webview.postMessage({ type: "imageSaved", path: filePath, name });
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    if (tab.disposed) return;
    tab.panel.webview.postMessage({ type: "imageSaved", path: "", name, error: m });
  }
};

// ———— B3 书签：globalState 持久（常用 prompt 跨项目通用），变更即推各存活页签 ————
type Bookmark = { id: string; text: string; createdAt: number };
const BOOKMARKS_KEY = "deepseeker-code.bookmarks";
const readBookmarks = (): Bookmark[] => {
  const v = context0?.globalState.get<Bookmark[]>(BOOKMARKS_KEY);
  return Array.isArray(v) ? v.filter((b) => !!b && typeof b.text === "string") : [];
};
const pushBookmarks = (tab?: ChatTab) => {
  if (tab) { deliverTo(tab, { type: "bookmarks", bookmarks: readBookmarks() }); return; }
  for (const t of tabs) deliverTo(t, { type: "bookmarks", bookmarks: readBookmarks() });
};

const handleMessage = (tab: ChatTab, msg: Record<string, unknown>): void => {
  const type = msg?.type as string;
  const h = tab.host;
  // 本 Tab 文案查表：getter 惰性读 host 当前语言（/lang 后续消息即时跟随）
  const t = makeT(() => h.currentLocale);
  switch (type) {
    case "ready":
      // 前端就绪（panel 首次加载/webview 重载/页签复活）：状态快照 → 重放活动会话历史 → 重广播挂起交互。
      //  串行顺序：先重放（含清屏）后重广播，避免增量/交互被 replayCurrentSession 的清屏擦掉。
      void (async () => {
        tab.webviewReady = true;
        postState(tab);
        // 复活/重载的页签在 webview 加载前就已带着会话 id（host 构造时取回），setPersistedSessionId 那条推送
        // 早于 webview 就绪会丢——这里补推一次，让 webview 把当前会话 id 存进自己的序列化态
        deliverTo(tab, { type: "sessionState", sessionId: h.activeSessionId });
        await h.replayCurrentSession();
        for (const m of h.collectPendingUI()) deliverTo(tab, m);
        // 自定义斜杠命令目录（引擎后台加载晚于面板打开时由此补推；engineSettled 后 listCommands 已就绪）
        deliverTo(tab, { type: "commands", commands: listCommandsForWebview().map((c) => ({ name: c.name, description: c.description })) });
        // B3 书签清单（globalState 同步读，无延迟）
        pushBookmarks(tab);
        // 历史抽屉的开窗请求早于 webview 就绪（命令面板刚建页签就点）：等回放完再开，免得消息落在加载前丢掉
        if (tab.pendingShowSessions) {
          tab.pendingShowSessions = false;
          deliverTo(tab, { type: "showSessions" });
        }
      })();
      break;
    case "localObs": {
      // ★ 本地观测命令（与 CLI runLocalSlash 对齐）：/usage /context /permissions /mcp /hooks /debug /
      //   /output-style /trust ——数据在扩展宿主进程采集（trace/registry/store），结果以 info 行回显。
      // ★ 观测命令硬超时（2026-12-25 lg-wms 真机 /context 选中后零回显实证）：inspect* 正常毫秒级，
      //   真机上曾整链静默——挂死既无反馈也无从取证。现挂起 10s 必回一句显式超时 info（「忙/挂起拒绝
      //   静默 return」同族红线：宿主侧任何静默都是丢反馈），并把挂起命令留痕输出面板供取证。
      void (async () => {
        const cmd = String(msg.cmd ?? "");
        const arg = String(msg.arg ?? "").trim();
        const sid = h.activeSessionId ?? "";
        const OBS_TIMEOUT_MS = 10_000;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const text = await Promise.race([
          (async (): Promise<string> => {
            try {
              if (cmd === "usage") return await inspectUsage(sid, h.currentLocale);
              if (cmd === "context") return await inspectContext(sid, h.currentLocale);
              if (cmd === "permissions") return inspectPermissions(h.currentLocale);
              if (cmd === "mcp") return await inspectMcp(h.currentLocale);
              if (cmd === "hooks") return inspectHooks(h.currentLocale);
              if (cmd === "debug") return inspectDebug(sid, h.currentLocale);
              if (cmd === "output-style") {
                const styles = listOutputStylesForWebview();
                const listText = styles.map((s) => `  · ${s.name} — ${s.description}`).join("\n");
                if (!arg) return `${t("styleCurrent")(h.currentOutputStyle ?? t("styleDefault"))}\n${listText || t("styleListEmpty")}\n${t("styleUsage")}`;
                const a = arg.toLowerCase();
                if (a === "off" || a === "none" || a === "default") {
                  h.setOutputStyle(undefined);
                  return t("styleOff");
                }
                if (styles.some((s) => s.name === a)) {
                  h.setOutputStyle(a);
                  return t("styleSwitched")(a);
                }
                return `${t("styleUnknown")(arg)}\n${listText}`;
              }
              if (cmd === "budget") {
                // 预算制运行（成本信任链第二环 E1）：/budget 0.5 设置每主 run 上限 · /budget off 关闭 · /budget 查看
                if (!arg) return t("budgetView")(h.currentBudgetYuan ?? null, h.lastRunCost ?? null);
                if (arg.toLowerCase() === "off" || arg === "0") {
                  h.setBudgetYuan(undefined);
                  return t("budgetOff");
                }
                const n = Number(arg);
                if (!Number.isFinite(n) || n <= 0) return t("budgetUsage");
                h.setBudgetYuan(n);
                return t("budgetSet")(n);
              }
              if (cmd === "trust") {
                const trusted = await readTrustedDirsFn();
                if (!arg) {
                  return trusted.length === 0
                    ? t("trustListEmpty")
                    : t("trustList")(trusted.map((d, i) => `  [${i}] ${d}`).join("\n"));
                }
                const idx = Number(arg);
                const target = Number.isInteger(idx) && idx >= 0 && idx < trusted.length ? trusted[idx] : arg;
                const removed = await untrustDirFn(target);
                return removed ? t("trustRemoved")(target) : t("trustMiss")(target);
              }
              return t("obsUnknown")(cmd);
            } catch (e) {
              return t("obsFail")(e instanceof Error ? e.message : String(e));
            }
          })(),
          new Promise<never>((_, rej) => {
            timer = setTimeout(() => rej(new Error(`localObs ${cmd} 挂起超时`)), OBS_TIMEOUT_MS);
          }),
        ]).catch((e) => {
          console.error(`[DeepSeeker-Code] /${cmd} 观测查询挂起超 ${OBS_TIMEOUT_MS / 1000}s，已中断并回显超时提示`);
          return t("obsTimeout")(OBS_TIMEOUT_MS / 1000);
        }).finally(() => clearTimeout(timer));
        deliverTo(tab, { type: "info", text });
      })();
      break;
    }
    case "submit": {
      const text = String(msg.text ?? "");
      // ★ 多模态：webview 随 submit 携带的贴图附件（vision 开启时）；形状非法的元素直接剔除
      const rawAtt = Array.isArray(msg.attachments) ? (msg.attachments as unknown[]) : [];
      const attachments: InboundImageAttachment[] | undefined = rawAtt.length
        ? rawAtt
          .filter((a): a is Record<string, unknown> => !!a && typeof a === "object" && typeof (a as any).base64 === "string" && !!(a as any).base64)
          .map((a) => ({
            name: String((a as any).name ?? "image"),
            mime: String((a as any).mime ?? "image/png"),
            base64: String((a as any).base64),
            // 已落盘路径（imageSaved 回填）：随附件上送，core 在非 vision wire 尾注给模型 MCP 读图线索
            ...(typeof (a as any).path === "string" && (a as any).path ? { path: String((a as any).path) } : {}),
          }))
        : undefined;
      if (!text.trim() && !(attachments && attachments.length)) break;
      // ★ 选区注入（对标 CC ide_selection）：webview 随 submit 回传的选区快照，形状不符静默降级
      const selection = parseInboundSelection(msg.selection);
      // ★ 无切换·全可见：不按活动编辑器切根。主根 activate 时定（selectProjectRoot 可显式切换），
      //   agent 经绝对路径访问所有 folder；切项目无需切编辑器/关对话。
      void h.submit(text, attachments, selection ?? undefined);
      break;
    }
    case "abort":
      h.abort();
      break;
    case "approval": {
      const decision = msg.decision as string;
      if (!["allow-once", "allow-session", "allow-always", "deny"].includes(decision)) return; // ★ I-4 四态
      // ★ #18 拒绝附指令（2026-12-22）：deny 且 message 为非空字符串 → 组装对象形态带用户原话；
      //   否则原决策字符串（旧 webview / 纯拒绝路径零改动兼容）。note 只对 deny 有意义。
      const note = typeof msg.message === "string" ? msg.message.trim() : "";
      const outcome: ApprovalOutcome = decision === "deny" && note
        ? { decision: "deny", message: note }
        : (decision as ApprovalOutcome);
      h.resolveApproval(String(msg.sessionId ?? ""), String(msg.toolsId ?? ""), outcome);
      break;
    }
    case "plan": {
      const d = msg.decision as string;
      if (d === "accept") h.resolvePlan({ action: "accept" });
      else if (d === "acceptAuto") h.resolvePlan({ action: "accept", autoExecute: true });
      else if (d === "acceptEdited") h.resolvePlan({ action: "accept", plan: String(msg.plan ?? "") });
      else if (d === "reject") h.resolvePlan({ action: "reject" });
      break;
    }
    case "question":
      h.resolveQuestion((msg.answer ?? {}) as never);
      break;
    case "newSession":
      if (context0) void startNewSession(context0, tab);
      break;
    case "listSessions":
      sendSessions(tab);
      break;
    case "countSessionMessages": {
      // ★ 历史抽屉懒加载明细：webview 把「已渲染但还没有消息数」的会话 id 批量发来。消息数须读完整
      //   transcript，只对可见行取；host 侧按文件 size+mtime 缓存，反复开列表不重读全文。
      const ids = (Array.isArray(msg.ids) ? (msg.ids as unknown[]) : [])
        .filter((x): x is string => typeof x === "string")
        .slice(0, 200);
      if (ids.length) {
        void h.countMessages(ids).then(
          (counts) => deliverTo(tab, { type: "sessionCounts", counts }),
          () => {
            /* 计数失败不提示：行尾只是少一个数字 */
          },
        );
      }
      break;
    }
    case "listForkAnchors":
      void (async () => {
        const anchors = (await h.listForkAnchors()) ?? [];
        deliverTo(tab, { type: "forkAnchors", anchors });
      })();
      break;
    case "fork":
      void (async () => {
        try {
          await h.forkFrom(String(msg.lineId ?? ""));
        } catch (e) {
          void vscode.window.showErrorMessage(t("forkFail")(e instanceof Error ? e.message : String(e)));
        }
      })();
      break;
    case "loadSession":
      void h.loadSession(String(msg.id ?? ""));
      break;
    case "viewBatchQueue":
      // 挂机队列只读入口（动作面板 Batch queue... 项）：转发到既有命令（三态 QuickPick + 报告打开）。
      void vscode.commands.executeCommand("deepseekerCode.viewBatchQueue");
      break;
    case "exportConversation":
      // ★ 导出会话为 Markdown：host 组装（transcript → core 格式化），这里弹原生保存对话框落盘。
      //   结果经 info 行回显（sink 通道既有事件，零新 host→webview 消息类型，绕开双通道坑）。
      void (async () => {
        try {
          const data = await h.exportConversation();
          if (!data) {
            deliverTo(tab, { type: "info", text: t("exportNone") });
            return;
          }
          const uri = await vscode.window.showSaveDialog({
            title: t("exportDialogTitle"),
            defaultUri: vscode.Uri.file(path.join(workspaceRoot ?? os.homedir(), data.fileName)),
            filters: { "Markdown": ["md"] },
          });
          if (!uri) {
            deliverTo(tab, { type: "info", text: t("exportCancelled") });
            return;
          }
          await fs.promises.writeFile(uri.fsPath, data.markdown, "utf-8");
          deliverTo(tab, { type: "info", text: t("exportDone")(uri.fsPath) });
        } catch (e) {
          void vscode.window.showErrorMessage(t("exportFail")(e instanceof Error ? e.message : String(e)));
        }
      })();
      break;
    case "attachFile": {
      // ★ B2 附加文件双形态：host 侧选文件 + stat 分流——≤100KB 全文回灌（fileContent，webview 注入输入框，
      //   原 FileReader 体验不变）；>100KB 转引用（attachRefs → chip，submit 时路径清单并入消息，模型按需
      //   read_file）。选择器必须在 host：webview File 对象拿不到绝对路径，引用形态无从谈起。
      void (async () => {
        try {
          const uris = await vscode.window.showOpenDialog({
            title: t("attachDialogTitle"),
            canSelectMany: false,
            canSelectFolders: false,
            defaultUri: workspaceRoot ? vscode.Uri.file(workspaceRoot) : undefined,
          });
          const uri = uris?.[0];
          if (!uri) return; // 用户取消：静默
          const stat = await vscode.workspace.fs.stat(uri);
          if (stat.size > 100 * 1024) {
            deliverTo(tab, { type: "attachRefs", paths: [uri.fsPath] });
          } else {
            const content = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString("utf-8");
            deliverTo(tab, { type: "fileContent", name: path.basename(uri.fsPath), content });
          }
        } catch (e) {
          deliverTo(tab, { type: "info", text: t("attachReadFail")(e instanceof Error ? e.message : String(e)) });
        }
      })();
      break;
    }
    case "requestFileList": {
      // ★ B1 @ 引用候选：findFiles 全仓扫（排除重目录），相对路径统一正斜杠，webview 端做模糊过滤。
      //   上限 3000 个——模糊搜索够用，避免巨型仓库全量回包拖慢 webview。
      void (async () => {
        try {
          const uris = await vscode.workspace.findFiles(
            "**/*",
            "**/{node_modules,.git,dist,out,build,coverage,.next,.nuxt,.venv,venv,__pycache__,target}/**",
            3000,
          );
          const files = uris
            .map((u) => vscode.workspace.asRelativePath(u).replace(/\\/g, "/"))
            .filter((p) => p.length < 260);
          deliverTo(tab, { type: "fileList", files });
        } catch {
          deliverTo(tab, { type: "fileList", files: [] });
        }
      })();
      break;
    }
    case "listCheckpoints":
      // ★ C1 回滚面板：枚举当前会话检查点（host 转发 core 侧车读取）
      void (async () => {
        const checkpoints = await h.listCheckpoints();
        deliverTo(tab, { type: "checkpoints", checkpoints });
      })();
      break;
    case "rewindToCheckpoint":
      // ★ C1+C2：先预检文件波及（C2）——有可恢复文件则 modal 确认清单（对话+文件 / 仅对话 / 取消），
      //   无则沿 C1 直接回滚；host 内部时序红线：先文件恢复、再截断对话；失败以 info 行回显不弹窗
      void (async () => {
        try {
          const plan = await h.planRewind(String(msg.id ?? ""));
          const ok = plan.filter((f) => f.ok);
          const bad = plan.filter((f) => !f.ok);
          if (ok.length > 0) {
            const detail = [
              ok.map((f) => `• ${f.relativePath}（${t("rewindKindText")(f.kind)}）`).join("\n"),
              bad.length ? t("rewindMissingBackup")(bad.length) : "",
            ].filter(Boolean).join("\n");
            const bothBtn = t("rewindBoth");
            const chatOnlyBtn = t("rewindChatOnly");
            const choice = await vscode.window.showWarningMessage(
              t("rewindTitle")(ok.length),
              { modal: true, detail },
              bothBtn,
              chatOnlyBtn,
            );
            if (choice !== bothBtn && choice !== chatOnlyBtn) return; // 取消/关窗 = 不动
            await h.rewindToCheckpoint(String(msg.id ?? ""), choice === bothBtn);
          } else {
            await h.rewindToCheckpoint(String(msg.id ?? ""), false);
          }
        } catch (e) {
          deliverTo(tab, { type: "info", text: t("rewindFail")(e instanceof Error ? e.message : String(e)) });
        }
      })();
      break;
    case "compactNow":
      // ★ H1 手动压缩（成本信任链第三环）：水位环点击 / /compact——host 内部拒绝 busy、经 sink 回显
      void h.compactNow();
      break;
    case "bookmarkAdd": {
      // ★ B3：收藏常用 prompt（globalState 持久）。同文本去重（重复收藏只保留原条，新条插最前）。
      void (async () => {
        const text = String(msg.text ?? "").trim();
        if (!text) return;
        const list = readBookmarks();
        if (!list.some((b) => b.text === text)) {
          list.unshift({ id: `bm-${Date.now()}`, text, createdAt: Date.now() });
          await context0?.globalState.update(BOOKMARKS_KEY, list);
        }
        pushBookmarks();
        deliverTo(tab, { type: "info", text: t("bookmarkSaved")(readBookmarks().length) });
      })();
      break;
    }
    case "bookmarkRemove": {
      void (async () => {
        const id = String(msg.id ?? "");
        if (!id) return;
        await context0?.globalState.update(BOOKMARKS_KEY, readBookmarks().filter((b) => b.id !== id));
        pushBookmarks();
      })();
      break;
    }
    case "renameSession":
      void (async () => {
        try { await h.renameSession(String(msg.id ?? ""), String(msg.title ?? "")); }
        catch (e) { void vscode.window.showErrorMessage(t("renameFail")(e instanceof Error ? e.message : String(e))); }
        finally { sendSessions(tab); }
      })();
      break;
    case "archiveSession":
      // ★ 历史抽屉折叠段：归档/取消归档只改 state.archived 标记，列表刷新由 sendSessions 推送
      void (async () => {
        try { await h.archiveSession(String(msg.id ?? ""), msg.archived === true); }
        catch (e) { void vscode.window.showErrorMessage(t("renameFail")(e instanceof Error ? e.message : String(e))); }
        finally { sendSessions(tab); }
      })();
      break;
    case "starSession":
      // ★ 历史抽屉置顶：收藏/取消收藏只改 state.starred 标记（不动 updatedAt），列表刷新由 sendSessions 推送
      void (async () => {
        try { await h.starSession(String(msg.id ?? ""), msg.starred === true); }
        catch (e) { void vscode.window.showErrorMessage(t("starFail")(e instanceof Error ? e.message : String(e))); }
        finally { sendSessions(tab); }
      })();
      break;
    case "deleteSession":
      void (async () => {
        try { await h.deleteSession(String(msg.id ?? "")); }
        catch (e) { void vscode.window.showErrorMessage(t("deleteFail")(e instanceof Error ? e.message : String(e))); }
        finally { sendSessions(tab); }
      })();
      break;
    case "clear":
      void h.newSession();
      break;
    case "setModel":
      h.setModel(String(msg.model ?? ""));
      void workspaceState?.update("deepseekerCode.model", String(msg.model ?? "")); // 持久化收口：/model 直输与选择器两条路都落盘（本窗内即时）
      void userPrefsUpdate?.({ model: String(msg.model ?? "") || undefined }); // ★ 跨重启单源 prefs.json（未命名工作区窗口换 storage 身份存不住 workspaceState）
      postState(tab);
      break;
    case "pickModel":
      pickModel(tab); // /switch → 面板内模型选择器（openModelPicker 消息，webview 渲染）
      break;
    case "setPlanModel": {
      // ★ /plan-model 收口（CC 多模型对齐方案 A，2026-12-18）：webview 直输/选择器/清除三条路统一走这里
      //   （与 setModel 同款收口）。空串/undefined=清除；双写 workspaceState（本窗）+ prefs.json（跨重启单源，
      //   与 CLI 同键；清除=undefined 移除键，匹配 CLI「off/首项移除」语义）。
      //   ★ 卡 7（2026-12-31）：重设/清除时清旧 id 的不可用缓存（充值/配 key 后给一次重试机会）。
      const pm = typeof msg.model === "string" ? msg.model.trim() : "";
      const prevPm = h.currentPlanModel;
      if (prevPm && prevPm !== pm) clearPlanModelFallbackFn?.(prevPm);
      h.setPlanModel(pm || undefined);
      void workspaceState?.update("deepseekerCode.planModel", pm);
      void userPrefsUpdate?.({ planModel: pm || undefined });
      postState(tab);
      break;
    }
    case "pickPlanModel":
      // /plan-model 无参 → 面板内计划期模型选择器（首项「跟随会话模型」由 webview 以本地化文案补入）；
      // 当前计划期模型并进候选（#16-③ 同口径），●标记才匹配得到
      deliverTo(tab, { type: "openPlanModelPicker", models: modelCandidates(tab.host.currentPlanModel || undefined) });
      break;
    case "setPlanMode":
      h.setPlanMode(!!msg.on);
      postState(tab);
      break;
    case "setAutoMode":
      h.setAutoMode(!!msg.on);
      postState(tab);
      break;
    case "setThinking":
      h.setThinkingLevel(msg.level as never);
      break;
    case "setLocale": {
      // /lang 选择持久化（workspaceState 本窗 + prefs.json 跨重启单源，与 CLI 同键同语义）
      const l = msg.locale === "en" ? "en" : "zh";
      h.setLocale(l);
      void workspaceState?.update("deepseekerCode.locale", l);
      void userPrefsUpdate?.({ locale: l });
      postState(tab); // 快照下发 locale：webview 比对后派发 ds-locale 重建静态文案
      break;
    }
    case "uploadImage":
      void handleUploadImage(tab, msg);
      break;
    case "openDiff": {
      // ★ 聊天面板「打开左右对比」：host 快照的修改前内容 vs 盘上现状 → 原生 vscode.diff 编辑器。
      //   preview tab + preserveFocus：不抢聊天面板焦点；无快照（回放/重载）友好提示回退内嵌对比。
      void (async () => {
        const snap = h.getDiffSnapshot(String(msg.toolCallId ?? ""));
        if (!snap) {
          void vscode.window.showInformationMessage(t("diffNoSnapshot"));
          return;
        }
        const safeKey = randomUUID();
        diffDocs.set(safeKey, snap.old);
        if (diffDocs.size > 100) {
          const oldest = diffDocs.keys().next().value;
          if (oldest !== undefined) diffDocs.delete(oldest);
        }
        const name = path.basename(snap.path);
        const oldUri = vscode.Uri.parse(`${DIFF_SCHEME}:/${safeKey}/${encodeURIComponent(name)}`);
        await vscode.commands.executeCommand(
          "vscode.diff",
          oldUri,
          vscode.Uri.file(snap.path),
          t("diffTitle")(name),
          { preview: true, preserveFocus: true },
        );
      })();
      break;
    }
    default:
      break;
  }
};

// —— 激活 ——

/**
 * 激活入口：真正流程在 doActivate。这里只兜一件事——激活中途抛错时放行等待中的页签复活请求
 * （否则那个页签永远停在空白，见 doActivate 开头注册的 WebviewPanelSerializer）。
 */
export async function activate(context: vscode.ExtensionContext): Promise<void> {
  try {
    await doActivate(context);
  } catch (e) {
    settleActivation("aborted");
    throw e;
  }
}

async function doActivate(context: vscode.ExtensionContext): Promise<void> {
  context0 = context;
  setVscodeLanguage(vscode.env.language); // 宿主侧文案（命令面板/通知）按 VS Code 显示语言
  activationOutcome = "pending"; // 同一宿主进程内被停用后再次激活：结局闸门重新计票

  // ★ 页签复活（窗口重载 / 关掉 VS Code 再开）：编辑区 webview 页签默认随布局保存，但能否复活取决于扩展
  //   有没有注册序列化器——没注册时页签在恢复时被丢弃，它独占的（已上锁的）编辑器组却被原样恢复成一个
  //   空白组，看上去就是「重开后 agent 界面黑屏」。注册后页签原位复活：重设 webview 内容 → ready →
  //   回放该页签自己的会话。配套的激活事件 onWebviewPanel:deepseekerCode.chat 在 package.json 显式声明
  //   （命令的隐式激活不覆盖它；不声明 VS Code 不会为复活唤醒扩展，页签永远等不到序列化器）。
  //   先于工作区校验注册：复活请求可能在 activate 进行中就到达，deserializeWebviewPanel 里等激活结局再定夺。
  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer("deepseekerCode.chat", {
      deserializeWebviewPanel: async (panel, state) => {
        // VS Code 在被序列化的页签首次可见时才调用本回调（隐藏在别的页签后面的先不复活）
        const outcome = await activationSettled();
        // 激活中止（无工作区 / 切根失败 / 中途抛错）：扩展在这个窗口里不可用，复活出来的页签无处可挂——
        // 关掉它，别留一块空白（错误原因已由激活流程弹过通知）
        if (outcome !== "ready" || !newChatHost) {
          panel.dispose();
          return;
        }
        // state=该页签 webview 自己经 vscode.setState 存下的会话 id（host 每次切会话都推给 webview，见
        // makeCallbacks.setPersistedSessionId）：每个页签各回各的会话。
        const saved = (state ?? {}) as Partial<ChatTabState>;
        const sid = typeof saved.sessionId === "string" ? saved.sessionId : "";
        // 会话已被删除（比如在别的页签里删过）：按空白会话复活，不续接一个不存在的 id
        adoptPanel(context, panel, sid && (await sessionExistsFn(sid)) ? { sessionId: sid } : {});
      },
    }),
  );

  // —— 1. 工作区校验 + 主根解析（持久化优先，否则按活动编辑器/folder[0] 解析）——
  //  ★ chdir 在此完成（先于 core import）：applyProjectRoot 失败即中止激活。
  //  ★ 主根持久化（workspaceState）：Reload Window 后 activeTextEditor 常为空、会回退 folder[0]，
  //    致主根漂移、历史对话相对路径与 undo 基准错位。故优先恢复上次主根（且校验仍在工作区内）。
  const folderPaths = new Set((vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath));
  const persistedRoot = context.workspaceState.get<string | undefined>("deepseekerCode.activeProjectRoot");
  const initialRoot = persistedRoot && folderPaths.has(persistedRoot) ? persistedRoot : resolveProjectRoot();
  if (!initialRoot) {
    workspaceRoot = null;
    settleActivation("aborted");
    void vscode.window.showErrorMessage(envT("noWorkspace"));
    return;
  }
  if (!applyProjectRoot(initialRoot)) {
    settleActivation("aborted");
    return;
  }
  void context.workspaceState.update("deepseekerCode.activeProjectRoot", initialRoot);
  cleanImageTmp(); // 激活期清扫：上次会话/崩溃残留在用户临时目录里的过期贴图（>24h）

  // —— 2. providers 配置组归一 + API Key 校验（★ 必须在 step 4 动态 import core 之前——core 加载期即把 env 拍成定值）——
  const cfg = vscode.workspace.getConfiguration("deepseekerCode");
  // ★ providers 动态组（2026-12-24「一次改好」，#18 配置面前置）：deepseekerCode.providers（键=厂 id，
  //   值 {apiKey, apiUrl, model, auxModel}）+ deepseekerCode.provider（默认厂）。优先级（逐字段，真值才写）：
  //   组 > 旧扁平四项（apiKey/apiUrl/model/auxModel，deepseek 语义，兼容保留）> 裸 env。
  //   统一经 core 的 applyProvidersConfig 写 env——env 仍是 core 唯一事实源，zhipu 从此也可经设置组配置
  //   （取代旧「zhipu 不读设置、只走 env」口径；旧扁平四项维持 deepseek-only 语义不扩）。
  //   providerEnv.ts 只依赖 node 内建，此处提前 import 不拉 core 链（chdir 前加载安全）。
  const { applyProvidersConfig, applyGlobalProvidersConfig, readGlobalConfigModels } = await import("@/llm/providerEnv.ts");
  // ★ 偏好单源叶子（同 providerEnv 纪律：node 内建 only）：activate 期读一次缓存（adoptPanel 是同步路径）
  const prefsLeaf = await import("@/config/userPrefs.ts");
  userPrefsCache = prefsLeaf.readUserPrefs() as UserPrefsLike;
  userPrefsUpdate = prefsLeaf.updateUserPrefs;
  readGlobalConfigModelsForPicker = readGlobalConfigModels;
  // ★ 卡 7（2026-12-31）：计划期模型不可用缓存清除器（setPlanModel 消息处理点用——重设/清除时给重试机会）。
  //   planModelFallback.ts 同 providerEnv 纪律（零 core import 叶子，node only），提前动态 import 安全。
  clearPlanModelFallbackFn = (await import("@/llm/planModelFallback.ts")).clearPlanModelFallback;
  const flat = {
    apiKey: cfg.get<string>("apiKey"),
    apiUrl: cfg.get<string>("apiUrl"),
    model: cfg.get<string>("model"),
    auxModel: cfg.get<string>("auxModel"),
  };
  const group = cfg.get<Record<string, unknown>>("providers") ?? {};
  const merged: Record<string, unknown> = {
    // 组字段覆盖扁平（同字段组值胜出；扁平独有字段照旧生效——现有配置零迁移）
    deepseek: { ...flat, ...(typeof group.deepseek === "object" && group.deepseek !== null ? group.deepseek : {}) },
  };
  if (typeof group.zhipu === "object" && group.zhipu !== null) merged.zhipu = group.zhipu;
  // ★ 单源（2026-12-24 用户拍板「合到一个地方」+ 当晚 401 事故加固）：**先落 config.json（覆盖语义），
  //   再落 VSCode 设置（真值覆盖）**——终态优先级 VSCode 设置（组>扁平）> config.json > 裸 env。
  //   顺序反不得：旧实现「设置先行 + onlyIfUnset 回填」会让宿主进程启动期快照里的陈旧 env（注册表项
  //   已删但 explorer 未收广播刷新 → 旧官方 key/URL 在进程 env 里一直活着）反压 config.json——
  //   12-24 蚂蚁 key 恒 401 的根因（报错 key 尾 3c4c=已废弃官方 key，config.json 的蚂蚁 key 没进场）。
  //   CLI 不受影响（preload-config 维持 env 逃生通道语义）。
  applyGlobalProvidersConfig();
  applyProvidersConfig(merged, { defaultProvider: cfg.get<string>("provider") });

  // ★ 智谱接入（2026-12-21）：DEEP_SEEK_PROVIDER=zhipu 时改认 ZHIPU_API_KEY（组归一后 env 即含组值，
  //   此处只读 env）。此前只查 DEEP_SEEK_API_KEY，只配智谱 key 的机器会被 initError 拦下。
  const isZhipuProvider = (process.env.DEEP_SEEK_PROVIDER || "").trim() === "zhipu";
  const apiKey = isZhipuProvider
    ? (process.env.ZHIPU_API_KEY || "").trim()
    : (process.env.DEEP_SEEK_API_KEY || "").trim();
  initError = apiKey ? null : envT(isZhipuProvider ? "initErrorNoZhipuKey" : "initErrorNoKey");

  // —— 3. 注入其余配置（VSCode 设置项 → env；优先级：设置项 > 环境变量 > core 默认）——
  /** 仅在配置值为真值时写 env（空串/0=未配置，保留 env 回退）。 */
  const setEnvIfSet = (envKey: string, v: string | undefined): void => {
    const s = (v ?? "").trim();
    if (s) process.env[envKey] = s;
  };
  setEnvIfSet("SEARCH_PROVIDER", cfg.get<string>("searchProvider")); // web_search 后端（web.ts pickSearchProvider 直读 env）
  setEnvIfSet("DEEP_SEEK_REASONING_EFFORT", cfg.get<string>("reasoningEffort"));
  if (cfg.get<string>("thinking") === "off") process.env.DEEP_SEEK_THINKING = "0"; // 默认开；仅 off 关
  if (cfg.get<boolean>("parallelSafeTools") === false) process.env.DEEP_SEEK_PARALLEL_SAFE_TOOLS = "0"; // 默认开；仅 false 回退串行
  const wfc = cfg.get<number>("workflowConcurrency");
  if (wfc && wfc > 0) process.env.DEEP_SEEK_WORKFLOW_CONCURRENCY = String(wfc);
  const wms = cfg.get<number>("workflowMaxSteps");
  if (wms && wms > 0) process.env.DEEP_SEEK_WORKFLOW_MAX_STEPS = String(wms);
  const sit = cfg.get<number>("streamIdleTimeoutMs");
  if (sit && sit > 0) process.env.DEEP_SEEK_STREAM_IDLE_TIMEOUT_MS = String(sit);

  // —— 4. 加载 core 模块（chdir 已完成；但 config 可能已被顶部静态 import 链提前加载，
  //     模块加载期 cwd 口径不可信——存储分桶键以下方钩子重导为准，勿依赖此处 cwd） ——
  const [{ initEngine }, { agentTools }, { setAllowedWorkspaceRoots }, { trustDir, readTrustedDirs, untrustDir }, { listCommands }, inspect, { listOutputStyles }, {}, { activeProvider }, { crossProviderSelectableModels }, { appConfig: coreAppConfig, deriveWorkspaceKey }, { sessionExists: coreSessionExists }] = await Promise.all([
    import("@/bootstrap.ts"),
    import("@/tool/index.ts"),
    import("@/tool/guard.ts"),
    import("@/trust/index.ts"),
    import("@/commands/registry.ts"),
    import("@/observability/inspect.ts"),
    import("@/outputStyles/registry.ts"),
    import("@/llm/createModel.ts"),
    import("@/llm/model.ts"),   // ★ activeProvider（智谱接入方案 §1 收口 5，2026-12-21——createModel 无此导出）
    import("@/llm/providerRoute.ts"),   // ★ #17 跨厂并集候选（2026-12-23：CLI picker 与本快照同源读取，勿两处各写一份）
    import("@/config/index.ts"),
    import("@/session/store.ts"),
  ]);
  // ★ #16-②（2026-12-22）：isVisionEnabled 惰性加载——原顶部静态 import（→ contentParts →
  //   llm/model → deepseek/client）会在扩展模块加载期（上一节 env 注入**之前**）把 client.ts 的
  //   MODEL_NAME/AUX_MODEL_NAME 冻结为 "deepseek-flash"（auxModel 设置从此永不生效）。
  //   此处求值已在 env 注入后，函数本身运行时现读 env，行为正确。红线由
  //   tests/extension-import-guard.test.ts 钉死；访问器缺省值说明见模块级 isVisionEnabledFn。
  isVisionEnabledFn = (await import("@/session/contentParts.ts")).isVisionEnabled;
  // ★ 存储隔离键重导钩子注入（applyProjectRoot 切根时把分桶键跟随新主根，见该函数注释）
  rekeyWorkspaceStorage = (root: string) => {
    coreAppConfig.userWorkspaceDir = deriveWorkspaceKey(root);
  };
  // ★ 首次挂载也必须重导（2026-11-03 修）：当年本文件顶部有 core 的**运行时静态 import 链**
  //   （extension.ts → session/contentParts.ts → llm/visionCapability.ts → config/index.ts），
  //   config 在扩展模块加载期（chdir 之前）即被求值，userWorkspaceDir 钉死扩展宿主 cwd
  //   （实测 = VSCode 安装目录 → 「App-Microsoft VS Code」桶，VSCode 端会话/trace/undo/usage
  //   全部错落）。#16-② 已把该静态链断掉（contentParts 改上方动态 import），但 rekey 兜底
  //   **必须保留**：① 2026-10 真实错桶数据的存量修复依赖它；② applyProjectRoot 切根路径全靠
  //   此钩子；③ workspace-key.test.ts 源码扫描钉死这三处调用。幂等：CLI 形态下
  //   deriveWorkspaceKey(root) 与模块初值同键，赋值零行为差异。
  //   （workspaceRoot 此时必非空——activate 对无根/切根失败已提前 return，守卫仅满足 TS 收窄）
  if (workspaceRoot) rekeyWorkspaceStorage(workspaceRoot);
  // 观测/命令目录函数提升为模块级（handleMessage 是模块级函数，webview 的 /usage 等命令要用）
  inspectUsage = inspect.inspectUsage;
  inspectContext = inspect.inspectContext;
  inspectPermissions = inspect.inspectPermissions;
  inspectMcp = inspect.inspectMcp;
  inspectHooks = inspect.inspectHooks;
  inspectDebug = inspect.inspectDebug;
  listCommandsForWebview = listCommands;
  listOutputStylesForWebview = listOutputStyles;
  readTrustedDirsFn = readTrustedDirs;
  untrustDirFn = untrustDir;
  sessionExistsFn = coreSessionExists;
  // ★ #17 跨厂路由（方案 §4 / S8，2026-12-23）：快照升级为跨厂并集 helper（对方 key 在场才并对方
  //   家族）——双 key 下 VSCode 选择器列得出对方家族 id，与 CLI picker 同源（core 单一实现）。
  //   注意 activate 期快照语义不变：追加 key 后需 reload 才刷新（与既有快照口径一致）。
  //   VSCode 设置项 model/auxModel 在 zhipu 下不生效（走 env）——切模型走 /model 或本选择器。
  selectableModels = crossProviderSelectableModels();
  modelName = activeProvider.fallbackModel;             // ★ 初始「生效模型」= 厂商默认（zhipu 下不再错显 deepseek id）
  // ★ 后台任务指示器：注册表访问器（同批动态 import，引擎未就绪期间胶囊恒隐藏）
  const bgRegistry = await import("@/tool/registry/background.ts");
  listBgTaskSummaries = bgRegistry.listBackgroundTaskSummaries;
  getBgTaskOutput = bgRegistry.getBackgroundTaskOutput;

  // ★ 多根沙箱：注册工作区所有文件夹 → core 的 resolveSafePath 放行「落在任一文件夹内」的绝对路径，
  //   仅拦截逃出整个工作区的路径。多根工作区下 agent 可直接读写任意项目，不再被锁死在 folder[0]。
  setAllowedWorkspaceRoots(getAllWorkspaceRoots());
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => setAllowedWorkspaceRoots(getAllWorkspaceRoots())),
    // —— IDE 选区快照（对标 CC ide_selection）：活动编辑器选区变化 → 去抖快照 → 推送各聊天页签 ——
    vscode.window.onDidChangeTextEditorSelection((e) => {
      // 非活动编辑器不跟：后台 tab 的陈旧选区不注入
      if (e.textEditor !== vscode.window.activeTextEditor) return;
      if (selDebounce) clearTimeout(selDebounce);
      selDebounce = setTimeout(() => {
        selDebounce = null;
        applySelection(e.textEditor);
      }, 150);
    }),
    vscode.window.onDidChangeActiveTextEditor((ed) => {
      // 聚焦 webview 时 activeTextEditor 变 undefined 且本事件照发——此刻不清快照：
      // 用户正切到输入框准备发送，清了等于自废选区（chip 恰在发送前消失）。
      // 只有切到另一个文本编辑器才作废旧快照（防把 A 文件的选区附到看 B 文件的消息上），
      // 新编辑器有选区则 applySelection 内重取。
      if (ed === undefined) return;
      if (selDebounce) {
        clearTimeout(selDebounce);
        selDebounce = null;
      }
      applySelection(ed);
    }),
  );

  // —— 5. 会话宿主构造器 + workspaceState 句柄（★ 动态加载 host：其 core 依赖此时才执行模块加载期代码，cwd=workspace；
  //        createTab 的会话 id/模型恢复用它；命令只能晚于 activate 触发，先赋值安全） ——
  const { ChatHost } = await import("./host.js");
  newChatHost = (cb) => new ChatHost(cb);
  workspaceState = context.workspaceState;
  settleActivation("ready"); // 此刻起等待中的页签复活请求可以收编面板（见 doActivate 开头的序列化器）

  // ★ 「打开左右对比」虚拟文档供给：deepseeker-diff:/<safeKey>/<文件名> → 修改前快照内容
  //  （文件名带真实扩展名，左侧虚拟文档的语言高亮与右侧一致）。
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(DIFF_SCHEME, {
      provideTextDocumentContent: (uri) => diffDocs.get(uri.path.split("/").filter(Boolean)[0] ?? "") ?? "",
    }),
    // ★ 后台任务详情虚拟文档：deepseeker-tasks:/<taskId>/output.log → 打开时定格的输出快照
    vscode.workspace.registerTextDocumentContentProvider(TASKS_SCHEME, {
      provideTextDocumentContent: (uri) => taskDetailDocs.get(uri.path.split("/").filter(Boolean)[0] ?? "") ?? "",
    }),
  );

  // ★ 后台任务指示器轮询：2s 一拍（进程内 Map 快照，零开销）；随 subscriptions 一并回收
  syncTasksStatusBar();
  tasksTimer = setInterval(syncTasksStatusBar, 2000);
  context.subscriptions.push({
    dispose: () => {
      if (tasksTimer) clearInterval(tasksTimer);
      tasksTimer = null;
      tasksStatusBar?.dispose();
      tasksStatusBar = null;
    },
  });

  // —— 6. 命令（主编辑器区多 Tab：openChat 聚焦最近页签/新建，newSession 开新页签） ——
  //  ★ 无切换·全可见：openChat/newSession/submit 不再切根——主根 activate 时定并持久化，运行期稳定；
  //    agent 经绝对路径访问所有 folder（沙箱放行）。selectProjectRoot 为唯一显式换主根入口。
  context.subscriptions.push(
    vscode.commands.registerCommand("deepseekerCode.openChat", () => {
      const t = revealTab(context);
      postState(t);
    }),
    vscode.commands.registerCommand("deepseekerCode.showBackgroundTasks", () => {
      void showBackgroundTaskList();
    }),
    vscode.commands.registerCommand("deepseekerCode.newSession", () => {
      // 与 webview「新会话」按钮同路：已有对话开新页签，空白页签原地复用；先把最近页签调到前台
      const t = revealTab(context);
      void startNewSession(context, t);
    }),
    vscode.commands.registerCommand("deepseekerCode.selectProjectRoot", async () => {
      const folders = vscode.workspace.workspaceFolders ?? [];
      if (folders.length === 0) {
        void vscode.window.showErrorMessage(envT("noWorkspaceShort"));
        return;
      }
      const items = folders.map((f) => ({ label: f.name, description: f.uri.fsPath, picked: f.uri.fsPath === workspaceRoot }));
      const picked = await vscode.window.showQuickPick(items, {
        placeHolder: envT("pickRootPlaceholder"),
        title: envT("pickRootTitle"),
      });
      if (!picked) return;
      if (applyProjectRoot(picked.description!)) {
        void context.workspaceState.update("deepseekerCode.activeProjectRoot", picked.description);
        // ★ 切根=换项目上下文（2026-10-21）：开新会话——旧对话整体留在旧项目的分桶里（切回可从历史续接），
        //   不换则会话在两个项目桶各留半截，两边历史列表都被污染。多根文件访问面不变：沙箱仍全可见，
        //   跨项目同聊照旧（存储归主根桶）。脏页签开新页签（旧现场原样保留），空白页签原地复用。
        const t = revealTab(context);
        void startNewSession(context, t);
        postState(t);
        void vscode.window.showInformationMessage(envT("rootSwitched")(picked.label));
      }
    }),
    vscode.commands.registerCommand("deepseekerCode.listSessions", () => {
      // 命令面板「历史会话」：调出聊天页签并打开历史抽屉（抽屉打开时自行请求索引）。
      // 页签刚建、webview 未就绪时先记下，ready 流程回放完再开（见 handleMessage 的 ready 分支）。
      const t = revealTab(context);
      if (t.webviewReady) deliverTo(t, { type: "showSessions" });
      else t.pendingShowSessions = true;
    }),
    vscode.commands.registerCommand("deepseekerCode.selectModel", () => {
      const t = revealTab(context); // 先 reveal 面板，再投递面板内选择器
      pickModel(t);
    }),
    vscode.commands.registerCommand("deepseekerCode.abort", () => {
      latestTab()?.host.abort();
    }),
    vscode.commands.registerCommand("deepseekerCode.togglePlanMode", () => {
      const t = latestTab();
      if (!t) return;
      t.host.setPlanMode(!t.host.currentPlanMode);
      postState(t);
    }),
    vscode.commands.registerCommand("deepseekerCode.toggleAutoMode", () => {
      const t = latestTab();
      if (!t) return;
      t.host.setAutoMode(!t.host.currentAutoMode);
      postState(t);
    }),
    vscode.commands.registerCommand("deepseekerCode.manageTrust", async () => {
      const trusted = await readTrustedDirs();
      if (trusted.length === 0) {
        void vscode.window.showInformationMessage(envT("trustNone"));
        return;
      }
      const items = trusted.map((d) => ({ label: d }));
      const picked = await vscode.window.showQuickPick(items, {
        placeHolder: envT("trustPickPlaceholder"),
        title: envT("trustPickTitle"),
      });
      if (!picked) return;
      const removed = await untrustDir(picked.label);
      void vscode.window.showInformationMessage(
        removed ? envT("trustRevoked")(picked.label) : envT("trustNotFound"),
      );
    }),
    vscode.commands.registerCommand("deepseekerCode.viewBatchQueue", async () => {
      // 挂机批处理队列只读展示（成本信任链第四环 F1 第一版：投递/执行/清理走 CLI `deepseeker-code batch`）。
      // 直读三态目录、不走 core queue：扩展宿主 process.cwd() ≠ 项目根（batchQueueRoot 的 cwd 基准失配），
      // env 重定向也是进程级全局——只读文件层直读最稳，且天然跟随当前项目根。
      if (!workspaceRoot) {
        void vscode.window.showErrorMessage(envT("noWorkspaceShort"));
        return;
      }
      const root = vscode.Uri.joinPath(vscode.Uri.file(workspaceRoot), ".deepseeker-code", "batch");
      const listTickets = async (state: string): Promise<string[]> => {
        try {
          return (await vscode.workspace.fs.readDirectory(vscode.Uri.joinPath(root, state)))
            .map(([n]) => n)
            .filter((n) => n.endsWith(".md") && !n.endsWith(".report.md"))
            .sort();
        } catch {
          return []; // 目录不存在 = 该状态无任务
        }
      };
      const [pending, running, done] = await Promise.all([listTickets("pending"), listTickets("running"), listTickets("done")]);
      if (pending.length + running.length + done.length === 0) {
        void vscode.window.showInformationMessage(envT("batchEmpty"));
        return;
      }
      type Item = vscode.QuickPickItem & { report?: vscode.Uri };
      const items: Item[] = [
        ...running.map((n) => ({ label: `$(sync~spin) ${n.replace(/\.md$/, "")}`, description: envT("batchRunning") })),
        ...pending.map((n) => ({ label: `$(clock) ${n.replace(/\.md$/, "")}`, description: envT("batchPending") })),
        ...done.map((n) => ({
          label: `$(check) ${n.replace(/\.md$/, "")}`,
          description: envT("batchDone"),
          report: vscode.Uri.joinPath(root, "done", `${n.replace(/\.md$/, "")}.report.md`),
        })),
      ];
      const picked = await vscode.window.showQuickPick(items, {
        placeHolder: envT("batchPlaceholder"),
        title: envT("batchTitle"),
      });
      if (!picked?.report) return;
      try {
        await vscode.window.showTextDocument(picked.report, { preview: true });
      } catch {
        void vscode.window.showWarningMessage(envT("batchReportMissing"));
      }
    }),
  );

  // —— 7. 项目级配置加载：本地单人工具，默认信任并加载当前工作区的项目级配置（.deepseeker-code/），不再弹窗确认。
  //   trustDir 内部去重（已信任则不重复写）；持久化后本地 serve 入口（isTrustedDir）也能一致启用。
  //   TODO（已知局限）：initEngine 仅 activate 跑一次；中途 selectProjectRoot/切编辑器改根不会重载项目级配置——如需加载新项目配置请重载窗口。
  let includeProject = false;
  if (workspaceRoot) {
    await trustDir(workspaceRoot);
    includeProject = true;
  }

  // —— 8. 后台初始化引擎（★ 治启动顿挫：不再 await 阻塞 activate） ——
  //   原 await initEngine（MCP spawn+握手常达秒级）期间 activate 未完成 → contributes.commands 的
  //   隐式 onCommand 激活要等 activate promise resolve 才派发 → 点 sparkle 图标后面板迟迟不弹（顿挫主因）。
  //   改 UI 先行：activate 立即返回、面板秒开；引擎后台加载，首轮提交经 host.waitEngineReady 闸门等待；
  //   加载完成后把自定义斜杠命令目录推给各存活页签的 webview 合并进 / 菜单。
  console.log("DeepSeeker-Code：引擎后台初始化中…（MCP/skills/agents/commands 加载）");
  let resolveEngine: () => void = () => {};
  const engineReadyPromise = new Promise<void>((r) => { resolveEngine = r; });
  waitEngine = () => engineReadyPromise;
  // ★ 引擎初始化看门狗（2026-12-25 引擎悬挂治理）：initEngine 任一 loader 挂死（无超时的第三方行为等）
  //   会让 engineReadyPromise 永不 settle → waitEngineReady 闸门后的全部功能静默悬挂（转圈不停、提交无响应）。
  //   现挂 120s 强制降级结算：引擎标记就绪、显式报错留痕（与「初始化失败」同口径的降级档——缺 MCP/skills/
  //   自定义命令但可用）。若 initEngine 事后才完成，其注入照常生效、完成行照常推送（结算幂等无副作用）；
  //   各 loader 各自的 [init] 完成行（bootstrap 埋点）即悬挂点取证。
  const ENGINE_INIT_WATCHDOG_MS = 120_000;
  const engineSettle = (): void => {
    engineSettled = true;
    resolveEngine();
    // 命令目录就绪后推给各存活页签（panel 未开则跳过——ready 流程会重推）
    for (const t of tabs) {
      deliverTo(t, { type: "commands", commands: listCommandsForWebview().map((c) => ({ name: c.name, description: c.description })) });
    }
  };
  const engineWatchdog = setTimeout(() => {
    if (engineSettled) return;
    console.error(`[DeepSeeker-Code] 引擎初始化超 ${ENGINE_INIT_WATCHDOG_MS / 1000}s 未结算，强制降级启动（MCP/skills/自定义命令可能缺失）；悬挂点见上方各 loader 的 [init] 完成行`);
    void vscode.window.showErrorMessage(envT("engineInitWatchdog")(ENGINE_INIT_WATCHDOG_MS / 1000));
    engineSettle();
  }, ENGINE_INIT_WATCHDOG_MS);
  void (async () => {
    try {
      engineDispose = await initEngine(agentTools, { includeProject });
      console.log("✓ DeepSeeker-Code 引擎就绪（MCP/skills/agents 已注入）");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("❌ DeepSeeker-Code 引擎初始化失败：" + msg);
      void vscode.window.showErrorMessage(envT("engineInitFail")(msg));
    } finally {
      clearTimeout(engineWatchdog);
      engineSettle();
    }
  })();

  console.log("✓ DeepSeeker-Code 插件已激活（工作区：" + workspaceRoot + "）");
}

export function deactivate(): void {
  settleActivation("aborted"); // 激活未走完就被停用：别让等待中的页签复活请求挂到天荒地老
  cleanImageTmp(); // 插件卸载/窗口关闭时清扫过期贴图临时文件（>24h，见 cleanImageTmp 注释）
  try {
    engineDispose?.();
  } catch {
    /* 忽略退出期清理异常 */
  }
  engineDispose = null;
  tabs = [];
  activeTab = null;
}
