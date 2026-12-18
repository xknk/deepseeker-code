/**
 * @file vscode/src/webview/composer.js
 * @description 底部输入区（从 app.js 拆出，2026-09-16 防腐化拆分）：
 *  输入框自适应高度、发送/中止一体按钮、文件入库与贴图（file picker + Ctrl+V 粘贴共用 ingestImageFile）、
 *  本地斜杠命令（与 CLI LOCAL_COMMAND_NAMES 对齐）与 / 菜单（含 core 注册的自定义命令合并）、
 *  模式胶囊按钮与配置面板的 DOM 挂载（交互逻辑在 toolbar.js，经 modeRefs 回填引用）。
 */
import { vscode, $, state } from "./state.js";
import { S } from "./strings.js";
import { escapeHtml } from "./markdown.js";
import { addInfo, clearMessages, clearPendingImages, appendImagePreview, appendRefChip, clearPendingRefs, removePendingSelChip } from "./rows.js";
import { toggleSessionsPanel, toggleForkPanel, toggleCheckpointsPanel } from "./panels.js";
import { syncToolbar, toggleModePopover, updateModeToggle, modeRefs, showRingCard, hideRingCard } from "./toolbar.js";
import { toggleModelPicker, closeModelPicker } from "./modals.js";
import { toggleActionPanel, closeActionPanel, bindComposerBridge } from "./actionPanel.js";

// ———————— 本地斜杠命令（与 CLI 对齐） ————————
export function maybeLocalCommand(text) {
if (!text.startsWith("/")) return false;
const parts = text.slice(1).trim().split(/\s+/);
const cmd = parts[0];
const arg = parts.slice(1).join(" ");
switch (cmd) {
case "plan": {
state.planMode = !state.planMode;
vscode.postMessage({ type: "setPlanMode", on: state.planMode });
addInfo(S.cpPlanMode(state.planMode));
syncToolbar();
return true;
}
case "auto": {
state.autoMode = !state.autoMode;
vscode.postMessage({ type: "setAutoMode", on: state.autoMode });
addInfo(S.cpAutoMode(state.autoMode));
syncToolbar();
return true;
}
case "model":
if (arg) {
state.model = arg;
vscode.postMessage({ type: "setModel", model: arg });
addInfo(S.cpModelSet(arg));
syncToolbar();
} else {
addInfo(S.cpModelView(state.model));
}
return true;
case "plan-model":
// ★ 计划期模型覆盖（方案 A）：<id> 直输 · off/清除 · 无参弹选择器（host 回环带最新候选）。
//   仅 planMode=true 的 run 生效（core 双层解析：命令层 > env > 跟随会话模型），与 /model 相互独立。
if (arg && arg.toLowerCase() !== "off") {
state.planModel = arg;
vscode.postMessage({ type: "setPlanModel", model: arg });
addInfo(S.cpPlanModelSet(arg));
} else if (arg) {
state.planModel = "";
vscode.postMessage({ type: "setPlanModel", model: "" });
addInfo(S.cpPlanModelCleared);
} else {
vscode.postMessage({ type: "pickPlanModel" });
}
return true;
case "switch":
// ★ 一律走 host 回环（pickModel → openModelPicker 带最新候选）：设置项 deepseekerCode.models
//   改动即时生效。此前快照命中时本地直开，但 state.models 只在 state 消息时刷新——
//   改了设置没有新快照落地就会吃到旧清单（删掉的模型还出现在选择器里）。
//   消息回环天然跨事件，Enter 冒泡误确认（原「延迟一拍」防的坑）不会发生。
vscode.postMessage({ type: "pickModel" });
return true;
case "thinking":
if (["off", "high", "max"].includes(arg)) {
state.thinkingLevel = arg;
vscode.postMessage({ type: "setThinking", level: arg });
addInfo(S.cpThinkingSet(arg));
syncToolbar();
} else {
addInfo(S.cpThinkingView(state.thinkingLevel));
}
return true;
case "lang":
if (arg === "zh" || arg === "en") {
state.locale = arg;
vscode.postMessage({ type: "setLocale", locale: arg });
// ★ 语言切换即时重建静态 DOM 文案（工具栏/输入区/浮层锚点重建 + 草稿与 chip 恢复，
//   见 app.js ds-locale 监听）；addInfo 在重建前打出（新语言提示行）。
window.dispatchEvent(new CustomEvent("ds-locale"));
addInfo(S.cpLangSet(arg));
syncToolbar();
} else if (!arg) {
addInfo(S.cpLangView(state.locale));
}
return true;
case "output-style":
case "usage":
case "budget":
case "context":
case "permissions":
case "mcp":
case "hooks":
case "trust":
case "debug":
// ★ 观测/管理类：数据在扩展宿主进程（trace/registry/store）采集，localObs 往返后 info 行回显
vscode.postMessage({ type: "localObs", cmd, arg });
return true;
case "fork":
toggleForkPanel();
vscode.postMessage({ type: "listForkAnchors" });
return true;
case "compact":
// ★ H1 手动压缩（水位环点击同一条路）：host compactNow——busy 拒绝、进度/压缩行走 sink 照常
vscode.postMessage({ type: "compactNow" });
return true;
case "clear":
clearMessages();
return true;
case "export":
// ★ 导出会话为 Markdown：extension 弹原生保存对话框落盘，结果以 info 行回显
vscode.postMessage({ type: "exportConversation" });
return true;
case "bookmark":
// ★ B3 书签：/bookmark <文本> 收藏（host globalState 持久，跨项目通用）；裸命令给用法
if (arg) {
vscode.postMessage({ type: "bookmarkAdd", text: arg });
input.value = "";
autoGrow(input);
} else {
addInfo(S.cpBookmarkUsage);
}
return true;
case "new":
vscode.postMessage({ type: "newSession" });
return true;
case "sessions":
toggleSessionsPanel();
return true;
case "help":
addInfo(S.cpHelp);
return true;
case "status":
addInfo(S.cpStatus({ planMode: state.planMode, autoMode: state.autoMode, thinkingLevel: state.thinkingLevel, locale: state.locale, model: state.model, planModel: state.planModel, projectRoot: state.projectRoot }));
return true;
default:
return false; // 非本地命令 → 交给 agent（自定义 slash 命令）
}
}

function autoGrow(el) {
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 160) + "px";
  }

// ★ / 菜单刷新的跨模块出口：updateSlashMenu 依赖 buildComposer 闭包内的 input/menu/slashItems，
//   buildComposer 挂载后回填引用。此前 app.js 单文件时代 onMessage 的 "commands" 分支直接调用
//   闭包内函数 = ReferenceError（潜在 bug，host 推自定义命令必炸）——拆分后经此转发自然修复。
let updateSlashMenuRef = null;
export const updateSlashMenu = () => updateSlashMenuRef?.();
// @ 菜单跨模块出口：fileList 候选回包后刷新触发中的菜单（同 updateSlashMenu 转发模式，防模块环）
let updateAtMenuRef = null;
export const updateAtMenu = () => updateAtMenuRef?.();

// ★ 附加菜单外点关闭（模块级注册一次，getElementById 现取菜单）：原实现在 buildComposer 闭包内
//   document.addEventListener，/lang 等触发的 composer 重建会重复累积监听（旧闭包引用失联节点）。
document.addEventListener("click", (e) => {
const attachMenu = document.getElementById("attach-menu");
if (!attachMenu || attachMenu.style.display === "none") return;
if (attachMenu.contains(e.target)) return;
if (e.target.closest?.("#btn-file")) return;
attachMenu.style.display = "none";
});

function buildComposer() {
const c = $("#composer");
c.innerHTML = `
<div class="composer-shell">
<div class="composer-line">
<span class="composer-prompt">❯</span>
<textarea id="input" rows="1" placeholder="${S.cpPlaceholder}" spellcheck="false"></textarea>
</div>
<div class="composer-bar">
<div class="composer-bar-left">
<button class="icon-btn" id="btn-file" title="${S.cpFileTitle}"><span class="codicon codicon-add"></span></button>
<button class="slash-btn" id="btn-actions" title="${S.cpActionsTitle}"><span class="slash-glyph">/</span></button>
<svg id="ctx-ring" class="ctx-ring" viewBox="0 0 18 18" width="16" height="16" style="display:none" title="">
  <circle class="ctx-ring-bg" cx="9" cy="9" r="7"></circle>
  <circle class="ctx-ring-arc" cx="9" cy="9" r="7"></circle>
  <text class="ctx-ring-count" x="9" y="9" text-anchor="middle" dominant-baseline="central"></text>
</svg>
<span id="agents-pill" class="agents-pill" title="${S.cpAgentsTitle}"><span class="agents-dot">●</span><span id="agents-pill-label">0 agent</span></span>
<button class="model-chip" id="btn-model" title="${S.cpModelChipTitle}"><span id="model-chip-label">…</span><span class="codicon codicon-chevron-down"></span></button>
<input type="file" id="image-input" accept="image/*" style="display:none" />
</div>
<div class="composer-bar-right">
<button class="icon-btn" id="btn-rewind" title="${S.cpRewindTitle}"><span class="codicon codicon-history"></span></button>
<button class="mode-toggle" id="btn-mode" title="${S.cpModeTitle}">
<span class="codicon codicon-comment"></span>
<span class="mode-label">${S.tbModeLabel("manual")}</span>
</button>
<button class="composer-send-btn" id="btn-send" title="${S.tbSend}">↑</button>
</div>
</div>
<div class="mode-popover" id="mode-popover" style="display:none">
<div class="mode-section">
<div class="mode-title">Modes</div>
<div class="mode-option" data-mode="manual">
<span class="codicon codicon-comment"></span>
<div class="mode-opt-text"><div class="mode-opt-name">${S.cpModeManual}</div><div class="mode-opt-desc">${S.cpModeManualDesc}</div></div>
<span class="mode-check codicon codicon-check"></span>
</div>
<div class="mode-option" data-mode="auto">
<span class="codicon codicon-sync"></span>
<div class="mode-opt-text"><div class="mode-opt-name">${S.cpModeAuto}</div><div class="mode-opt-desc">${S.cpModeAutoDesc}</div></div>
<span class="mode-check codicon codicon-check"></span>
</div>
<div class="mode-option" data-mode="plan">
<span class="codicon codicon-list-tree"></span>
<div class="mode-opt-text"><div class="mode-opt-name">${S.cpModePlan}</div><div class="mode-opt-desc">${S.cpModePlanDesc}</div></div>
<span class="mode-check codicon codicon-check"></span>
</div>
</div>
<div class="mode-divider"></div>
<div class="mode-think">
<span class="think-label">${S.cpThinkLabel}</span>
<div class="think-switch" id="think-switch">
<span class="think-opt" data-level="off">off</span>
<span class="think-opt" data-level="high">high</span>
<span class="think-opt" data-level="max">max</span>
</div>
</div>
</div>
<div class="slash-menu" id="slash-menu" style="display:none"></div>
<div class="slash-menu" id="at-menu" style="display:none"></div>
<div class="attach-menu" id="attach-menu" style="display:none">
<div class="attach-item" data-kind="file" title="${S.cpAttachFileTitle}"><span class="codicon codicon-new-file"></span><span class="attach-label">${S.cpAttachFile}</span></div>
<div class="attach-item" data-kind="image" title="${S.cpAttachImgTitle}"><span class="codicon codicon-file-media"></span><span class="attach-label">${S.cpAttachImg}</span></div>
</div>
<div class="composer-attachments" id="composer-attachments"></div>
<span class="mode-badge plan">${S.cpBadgePlan}</span>
<span class="mode-badge auto">⏻ auto-accept edits on</span>
</div>
`;
const input = $("#input");
const menu = $("#slash-menu");
const atMenu = $("#at-menu");
const btnSend = $("#btn-send");
modeRefs.btn = $("#btn-mode");
modeRefs.popover = $("#mode-popover");

// ★ 弹层收编为 composer 子节点：配合 CSS（position:absolute; bottom:calc(100%+6px)）悬浮在输入框正上方、
//   覆盖消息区——出现/消失零布局影响（修「弹窗出现时消息区/logo 被顶上去」）。懒建的 panels 经
//   approval-anchor.before(panel) 插入时也会落在这里，同样吃悬浮规则。
//   （历史会话抽屉不在此列：它是 body 级覆盖层，不随 composer 重建销毁，见 panels.js buildSessionsPanel）
for (const floatId of ["approval-anchor", "fork-panel"]) {
    const el = document.getElementById(floatId);
    if (el) c.appendChild(el);
}

// 命令驱动表：全部功能经斜杠命令交互，UI 零控件。
// ★ 与 CLI 的 LOCAL_COMMAND_NAMES 对齐（去掉无意义的 /exit）；obs=true 的命令数据在扩展宿主
//   进程采集（trace/registry/store），经 localObs 消息往返后以 info 行回显。
//   引擎加载完成后再合并 core 注册的自定义命令（state.customCommands，/ 菜单常驻可见）。
// ★ 双语：表里只存 hintKey（strings.js 键名），hint 在 allSlashItems 渲染时经 S 解析——
//   模块加载期不快照文案，/lang 切换后下一次菜单渲染即新语言。
const SLASH = [
{ cmd: "/help", hintKey: "slHelp", arg: false },
{ cmd: "/status", hintKey: "slStatus", arg: false },
{ cmd: "/plan", hintKey: "slPlan", arg: false },
{ cmd: "/auto", hintKey: "slAuto", arg: false },
{ cmd: "/model", hintKey: "slModel", arg: true },
{ cmd: "/plan-model", hintKey: "slPlanModel", arg: true },
{ cmd: "/switch", hintKey: "slSwitch", arg: false },
{ cmd: "/thinking", hintKey: "slThinking", arg: true },
{ cmd: "/lang", hintKey: "slLang", arg: true },
{ cmd: "/output-style", hintKey: "slOutputStyle", arg: true, obs: true },
{ cmd: "/sessions", hintKey: "slSessions", arg: false },
{ cmd: "/fork", hintKey: "slFork", arg: false },
{ cmd: "/usage", hintKey: "slUsage", arg: false, obs: true },
{ cmd: "/compact", hintKey: "slCompact", arg: false },
{ cmd: "/budget", hintKey: "slBudget", arg: true, obs: true },
{ cmd: "/context", hintKey: "slContext", arg: false, obs: true },
{ cmd: "/permissions", hintKey: "slPermissions", arg: false, obs: true },
{ cmd: "/mcp", hintKey: "slMcp", arg: false, obs: true },
{ cmd: "/hooks", hintKey: "slHooks", arg: false, obs: true },
{ cmd: "/trust", hintKey: "slTrust", arg: true, obs: true },
{ cmd: "/debug", hintKey: "slDebug", arg: false, obs: true },
{ cmd: "/new", hintKey: "slNew", arg: false },
{ cmd: "/clear", hintKey: "slClear", arg: false },
{ cmd: "/export", hintKey: "slExport", arg: false },
{ cmd: "/bookmark", hintKey: "slBookmark", arg: true },
];

let slashItems = [];
let selIdx = -1;

function runSlash(s) {
if (s.arg) {
input.value = s.cmd + " ";
input.focus();
autoGrow(input);
} else {
input.value = s.cmd;
doSend();
}
updateSlashMenu();
}

/** 合并本地命令表 + core 注册的自定义命令（引擎就绪后经 "commands" 消息送达；本地同名优先）。
 *  hint 此刻经 S 解析（调用即渲染：/ 菜单 updateSlashMenu、动作面板 buildCommandItems——均每次打开现取）。 */
function allSlashItems() {
const seen = new Set(SLASH.map((s) => s.cmd));
const extra = (state.customCommands || [])
.filter((c) => c && c.name && !seen.has("/" + c.name))
.map((c) => ({ cmd: "/" + c.name, hint: c.description || S.slCustom, arg: false, custom: true }));
return SLASH.map((s) => ({ ...s, hint: S[s.hintKey] })).concat(extra);
}

function updateSlashMenu() {
const v = input.value;
if (!v.startsWith("/")) { menu.style.display = "none"; slashItems = []; selIdx = -1; return; }
const q = v.toLowerCase();
// ★ 不再截前 6 条：菜单 CSS 限高可滚动，选中项 scrollIntoView 跟随（修「命令显示不全」）
slashItems = allSlashItems().filter((s) => s.cmd.startsWith(q) || q.startsWith(s.cmd));
if (!slashItems.length) { menu.style.display = "none"; slashItems = []; selIdx = -1; return; }
selIdx = Math.min(Math.max(selIdx, 0), slashItems.length - 1);
menu.innerHTML = slashItems.map((s, i) =>
`<div class="slash-item${i === selIdx ? " selected" : ""}" data-i="${i}"><span class="slash-cmd">${s.cmd}</span><span class="slash-hint">${escapeHtml(s.hint)}</span></div>`
).join("");
menu.style.display = "";
const selEl = menu.querySelector(".slash-item.selected");
if (selEl) selEl.scrollIntoView({ block: "nearest" });
menu.querySelectorAll(".slash-item").forEach((el) => {
el.addEventListener("click", () => runSlash(slashItems[Number(el.dataset.i)]));
});
}
updateSlashMenuRef = updateSlashMenu; // 挂载后回填跨模块出口（见文件头说明）

// ———— @ 文件引用菜单（B1）：输入 `@token` 触发工作区文件模糊搜索，选中转引用 chip
//      （路径清单随 submit 并入消息，core 不动——模型按需 read_file）。候选清单 host findFiles
//      一次性回包缓存（state.fileList），webview 端子序列模糊过滤。 ————
let atItems = [];
let atIdx = 0;
/** 子序列模糊命中（与动作面板 Filter 同策略；q 为空=全量）。 */
const fuzzyHit = (q, text) => {
if (!q) return true;
let i = 0;
for (const ch of text) {
if (ch === q[i]) i++;
if (i >= q.length) return true;
}
return false;
};
const renderAtMenu = () => {
atMenu.innerHTML = atItems.map((p, i) =>
`<div class="slash-item${i === atIdx ? " selected" : ""}" data-i="${i}"><span class="slash-cmd">@${escapeHtml(p)}</span></div>`
).join("");
const selEl = atMenu.querySelector(".slash-item.selected");
if (selEl) selEl.scrollIntoView({ block: "nearest" });
atMenu.querySelectorAll(".slash-item").forEach((el) => {
el.addEventListener("click", () => pickRef(atItems[Number(el.dataset.i)]));
});
};
const updateAtMenu = () => {
const m = input.value.match(/(^|\s)@([^\s@]*)$/);
if (!m || input.value.startsWith("/")) { atMenu.style.display = "none"; atItems = []; atIdx = 0; return; }
if (!state.fileList) {
// 首次触发才请求候选清单（host findFiles 全仓扫有成本，防每次击键重复发）
if (!state.fileListLoading) {
state.fileListLoading = true;
vscode.postMessage({ type: "requestFileList" });
}
atMenu.innerHTML = `<div class="slash-item"><span class="slash-hint">${S.cpIndexing}</span></div>`;
atMenu.style.display = "";
return;
}
const q = m[2].toLowerCase();
atItems = state.fileList.filter((p) => fuzzyHit(q, p.toLowerCase()))
.sort((a, b) => a.length - b.length) // 短路径优先（近似相关度，零依赖朴素排序）
.slice(0, 50);
atIdx = 0;
if (!atItems.length) {
atMenu.innerHTML = `<div class="slash-item"><span class="slash-hint">${S.cpNoFileMatch}</span></div>`;
atMenu.style.display = "";
return;
}
renderAtMenu();
atMenu.style.display = "";
};
const pickRef = (p) => {
input.value = input.value.replace(/(^|\s)@[^\s@]*$/, "$1"); // 摘掉 @token，其余原文不动
if (!(state.pendingRefs || []).some((r) => r.path === p)) {
state.pendingRefs = [...(state.pendingRefs || []), { path: p }];
appendRefChip(p);
}
autoGrow(input);
input.focus();
updateAtMenu(); // token 已摘 → 菜单自然收起
};
atMenu.addEventListener("mousedown", (e) => e.preventDefault()); // 菜单内 mousedown 不夺焦点（同 slash 菜单）
updateAtMenuRef = updateAtMenu; // 挂载后回填跨模块出口（fileList 回包刷新用）

const doSend = () => {
const text = input.value;
const hasPending = (state.pendingImages || []).length > 0;
const refs = state.pendingRefs || [];
if (!text.trim() && !hasPending) return; // 引用不解锁空消息（只有引用没有正文对模型无意义）
if (maybeLocalCommand(text)) {
input.value = "";
autoGrow(input);
updateSlashMenu();
return;
}
// ★ B1 @ 引用：待发引用以路径清单并入消息文本（core 不动，模型按需 read_file），随后清空 chip
let outText = text;
if (refs.length) {
outText += "\n\n" + S.cpRefsHeader + "\n" + refs.map((r) => "- " + r.path).join("\n");
}
// ★ 选区注入：待发选区随 submit 回传 host（host 拼标签块进模型正文）；发送即消费——
//   一次性附带（同贴图/引用），选区仍在编辑器里时下一条消息不自动重发（避免陈旧重背）
const sel = state.pendingSel || null;
const selPayload = sel ? { selection: sel } : {};
// ★ 多模态：待发贴图随 submit 上送（vision 开启时才有积累），随后清空 chip 与暂存
if (hasPending) {
vscode.postMessage({
type: "submit",
text: outText,
attachments: state.pendingImages.map((p) => ({ name: p.name, mime: p.mime, base64: p.base64, ...(p.savedPath ? { path: p.savedPath } : {}) })),
...selPayload,
});
clearPendingImages();
} else {
vscode.postMessage({ type: "submit", text: outText, ...selPayload });
}
if (refs.length) clearPendingRefs();
if (sel) {
state.pendingSel = null;
removePendingSelChip();
}
input.value = "";
autoGrow(input);
input.focus();
updateSlashMenu();
};
// ★ 全键盘驱动：@ 菜单开着时键盘归它（↑↓ 选择 / Enter·Tab 选中 / Esc 关）；否则归 slash 菜单；
//   两菜单都关时 Enter 发送
input.addEventListener("keydown", (e) => {
if (atMenu.style.display !== "none" && atItems.length) {
if (e.key === "ArrowUp" || e.key === "ArrowDown") {
e.preventDefault();
atIdx = e.key === "ArrowUp"
? (atIdx <= 0 ? atItems.length - 1 : atIdx - 1)
: (atIdx + 1) % atItems.length;
renderAtMenu();
return;
}
if (e.key === "Enter" || e.key === "Tab") {
e.preventDefault();
pickRef(atItems[atIdx] || atItems[0]);
return;
}
if (e.key === "Escape") {
e.preventDefault();
atMenu.style.display = "none";
return;
}
}
if (e.key === "ArrowUp" || e.key === "ArrowDown") {
if (menu.style.display !== "none" && slashItems.length) {
e.preventDefault();
selIdx = e.key === "ArrowUp"
? (selIdx <= 0 ? slashItems.length - 1 : selIdx - 1)
: (selIdx + 1) % slashItems.length;
updateSlashMenu();
}
return;
}
if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey) {
e.preventDefault();
if (menu.style.display !== "none" && slashItems.length) {
const sel = slashItems[selIdx >= 0 ? selIdx : 0];
// ★ 仅「输入仍是选中命令名的前缀」（如 /lan → /lang）才补全回填；已打到参数阶段
//   （/lang zh）或恰好敲完命令名（/lang，无参=查看当前值）时直接发送。
//   修：带参命令（/lang /model /thinking 等）菜单常驻时 Enter 回填抹掉已输参数。
if (sel.cmd !== input.value && sel.cmd.toLowerCase().startsWith(input.value.toLowerCase())) {
runSlash(sel);
} else {
doSend();
}
return;
}
doSend();
}
});
input.addEventListener("input", () => { autoGrow(input); updateSlashMenu(); updateAtMenu(); });
// 主输入框聚焦时收起动作面板（两入口互斥：输 / 走 slash 菜单路径，面板以搜索框为焦点）
input.addEventListener("focus", () => { closeActionPanel(); updateSlashMenu(); updateAtMenu(); });
input.addEventListener("blur", () => setTimeout(() => { menu.style.display = "none"; atMenu.style.display = "none"; }, 150));
// ★ 菜单内 mousedown 不夺焦点（防拖滚动条/点条目时 blur 收起菜单）；click 仍正常触发
menu.addEventListener("mousedown", (e) => e.preventDefault());

// 发送/中止一体按钮：空闲 ↑（发送），生成中 ■（中止）
$("#btn-rewind").addEventListener("click", () => toggleCheckpointsPanel());
btnSend.addEventListener("click", () => {
if (state.busy) {
vscode.postMessage({ type: "abort" });
} else {
doSend();
}
});
// ★ 附加文件（B2 双形态）：选择器迁 host 侧 showOpenDialog——webview File 对象拿不到绝对路径，
//   而引用形态（大文件自动转引用 chip）必须有可 read_file 的路径。host stat 按大小分流：
//   ≤100KB 回全文（fileContent 注入输入框，原体验不变）；>100KB 回引用路径（attachRefs → chip）。
// ★ "+" 按钮二级菜单（对标 CC + 弹小菜单）：菜单收编两个上传入口（附加文件 / 上传图片），
//   底栏不再放独立图片按钮（bar 形态对齐 CC：+ / 模型胶囊）。菜单与面板同 shell absolute 悬浮机制。
const btnFile = $("#btn-file");
// 模型胶囊：toggle 语义——未开弹选择器（host 回环带最新候选），已开就地关闭
$("#btn-model").addEventListener("click", () => toggleModelPicker());
// ★ H1 手动压缩入口（对齐 CC「Click to compact now」）：点水位环立即压缩当前会话；
//   hover 出水位悬浮卡（大号百分比），移开/点击即隐（点击后水位将变化，留旧卡会误导）
const ctxRing = $("#ctx-ring");
ctxRing.addEventListener("click", () => { hideRingCard(); vscode.postMessage({ type: "compactNow" }); });
ctxRing.addEventListener("mouseenter", showRingCard);
ctxRing.addEventListener("mouseleave", hideRingCard);
const imageInput = $("#image-input");
const attachMenu = $("#attach-menu");
const closeAttachMenu = () => { if (attachMenu) attachMenu.style.display = "none"; };
const toggleAttachMenu = () => {
if (!attachMenu) return;
const willOpen = attachMenu.style.display === "none";
closeActionPanel();
closeModelPicker();
if (modeRefs.popover) modeRefs.popover.style.display = "none";
attachMenu.style.display = willOpen ? "" : "none";
};
btnFile.addEventListener("click", (e) => {
e.stopPropagation(); // 防文档委托双触发（下方 document 外点关闭的同 id 判断是双保险）
toggleAttachMenu();
});
attachMenu.addEventListener("click", (e) => {
const item = e.target.closest(".attach-item");
if (!item) return;
closeAttachMenu();
if (item.dataset.kind === "image") {
addInfo(S.cpImgInfo);
imageInput.click();
} else {
vscode.postMessage({ type: "attachFile" });
}
});
// 点外部关闭（同 actionPanel 委托形态；+ 按钮与菜单内点击不关——按钮侧 stopPropagation 双保险）
// ★ 挪到模块级 dsAttachOutsideClick（getElementById 现取菜单）——原实现闭包捕获 attachMenu，
//   /lang 触发的 buildComposer 重建会再注册一份 document 监听（旧引用失联且累积泄漏）。
// ★ 贴图统一入口（file picker 与 Ctrl+V 粘贴共用 ingestImageFile）——零配置多模态：
//   不再按 state.vision 分叉：图片进 pendingImages 待发（chip 带 × 可移除）随 submit 上送（base64 直达，
//   乐观发送，core 侧按端点实测自学习判定能力）；同时无条件 uploadImage 落工作区 tmp 拿存档路径——
//   回包路径只回填到待发附件（随 submit 上送）：乐观成功时模型可经工具复读原图，端点拒绝降级时
//   路径线索随 wire 尾注给模型（图像识别 MCP 中转读图）。
const ingestImageFile = (f) => {
if (!f) return;
if (f.size > 8 * 1024 * 1024) { addInfo(S.cpImgTooLarge(f.name)); return; }
const reader = new FileReader();
reader.onload = () => {
const dataUrl = String(reader.result ?? "");
const commaIdx = dataUrl.indexOf(",");
const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : "";
const mime = f.type || "image/png";
state.pendingImages.push({ name: f.name, mime, base64, dataUrl });
appendImagePreview(dataUrl, f.name, true);
vscode.postMessage({ type: "uploadImage", name: f.name, mime, base64 });
addInfo(S.cpImgAdded(f.name));
};
reader.onerror = () => addInfo(S.cpImgReadFail(f.name));
reader.readAsDataURL(f);
};
imageInput.addEventListener("change", () => {
const f = imageInput.files && imageInput.files[0];
imageInput.value = "";
ingestImageFile(f);
});
// ★ Ctrl+V 粘贴贴图：截图工具（微信/QQ/Snipaste 等）的剪贴板位图直接粘贴入待发；
//   只拦截图片项，文本粘贴不受影响。剪贴板位图无业务文件名（Chromium 恒为 image.png），兜底 pasted-<时间戳>.png。
input.addEventListener("paste", (e) => {
const items = e.clipboardData && e.clipboardData.items;
if (!items) return;
const images = [];
for (const it of items) {
if (it.kind === "file" && it.type && it.type.startsWith("image/")) {
const f = it.getAsFile();
if (f) images.push(f);
}
}
if (!images.length) return;
e.preventDefault();
const ts = new Date();
const pad = (n) => String(n).padStart(2, "0");
const stamp = `${ts.getFullYear()}${pad(ts.getMonth() + 1)}${pad(ts.getDate())}-${pad(ts.getHours())}${pad(ts.getMinutes())}${pad(ts.getSeconds())}`;
images.forEach((f, i) => {
const name = f.name && f.name !== "image.png" ? f.name : `pasted-${stamp}${images.length > 1 ? `-${i + 1}` : ""}.png`;
ingestImageFile(new File([f], name, { type: f.type || "image/png" }));
});
});
// —— 模式胶囊按钮：切换弹出配置面板（toggle）——
modeRefs.btn.addEventListener("click", (e) => {
e.stopPropagation();
toggleModePopover();
});
modeRefs.popover.addEventListener("click", (e) => {
const opt = e.target.closest(".mode-option");
if (opt) {
const m = opt.dataset.mode;
const planOn = m === "plan";
const autoOn = m === "auto";
state.planMode = planOn;
state.autoMode = autoOn;
vscode.postMessage({ type: "setPlanMode", on: planOn });
vscode.postMessage({ type: "setAutoMode", on: autoOn });
addInfo(S.cpModeSwitched(m));
syncToolbar();
return;
}
const th = e.target.closest(".think-opt");
if (th) {
state.thinkingLevel = th.dataset.level;
vscode.postMessage({ type: "setThinking", level: state.thinkingLevel });
addInfo(S.cpThinkingSet(state.thinkingLevel));
syncToolbar();
}
});
// —— 统一动作面板："/" 按钮（toggle）+ 闭包能力桥（命令执行/文件选择沿用本闭包现有路径，
//    面板模块零复制 doSend/file-input 逻辑；详见 actionPanel.js 文件头） ——
$("#btn-actions").addEventListener("click", (e) => {
e.stopPropagation(); // 防 document 外点关闭委托把 toggle 吃成开+关
toggleActionPanel();
});
bindComposerBridge({
runCommand: runSlash,
getCommands: allSlashItems,
openFilePicker: () => vscode.postMessage({ type: "attachFile" }),
// B3 书签：读输入框现文（Bookmark current input）/ 插入书签文本到输入框（Bookmarks 组点击）
getInputText: () => input.value,
insertText: (t) => {
input.value = input.value ? input.value + "\n\n" + t : t;
autoGrow(input);
input.focus();
},
});
updateModeToggle();
}

export { buildComposer, autoGrow };
