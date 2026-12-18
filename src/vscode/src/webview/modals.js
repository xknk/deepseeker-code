/**
 * @file vscode/src/webview/modals.js
 * @description 底部锚点浮层族（从 app.js 拆出，2026-09-16 防腐化拆分）：
 *  审批条（允许本次/总是允许/拒绝 + edit_file 左右对比）、提问条（单选/多选键盘化）、
 *  面板内模型选择器、计划方案条（含编辑态）。全部键盘化：↑↓ 移动 · Enter 确认 · Esc 取消，
 *  document 级 keydown 首次渲染时注册一次（bindXxxKeydown 的 bound 门闩）。
 */
import { vscode, $, state } from "./state.js";
import { S } from "./strings.js";
import { escapeHtml, mdToHtml } from "./markdown.js";
import { buildApprovalDiffHtml, setApprovalDiffSource, openDiffOverlay } from "./diff.js";
import { addInfo } from "./rows.js";
import { syncToolbar } from "./toolbar.js";

// ———————— 审批条 ————————
// ★ I-4 四态：allow-session=会话级记忆（core 纯内存规则，不落盘，对标 CC「本会话不再询问」）
const APPROVAL_DECISIONS = ["allow-once", "allow-session", "allow-always", "deny"];
let approvalKeydownBound = false;
/** 注册一次审批键盘导航（↑↓ 切换 / Enter 确认 / Esc 拒绝），首次渲染审批条时绑定。 */
function bindApprovalKeydown() {
  if (approvalKeydownBound) return;
  approvalKeydownBound = true;
  document.addEventListener("keydown", (e) => {
    if (!state.pendingApproval) return;
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      const n = APPROVAL_DECISIONS.length;
      state.approvalSel = e.key === "ArrowUp"
        ? ((state.approvalSel ?? 0) <= 0 ? n - 1 : (state.approvalSel ?? 0) - 1)
        : ((state.approvalSel ?? 0) + 1) % n;
      renderApproval();
    } else if (e.key === "Enter") {
      e.preventDefault();
      sendApproval(APPROVAL_DECISIONS[state.approvalSel ?? 0]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      sendApproval("deny");
    }
  });
}
function sendApproval(decision) {
  const p = state.pendingApproval;
  if (!p) return;
  vscode.postMessage({ type: "approval", sessionId: p.sessionId, toolsId: p.toolsId, decision });
  state.pendingApproval = null;
  renderApproval();
}
function renderApproval() {
  const anchor = $("#approval-anchor");
  if (!state.pendingApproval) {
    anchor.innerHTML = "";
    setApprovalDiffSource(null);
    return;
  }
  const p = state.pendingApproval;
  const sel = state.approvalSel ?? 0;
  const opts = [
    { d: "allow-once", cls: "ok", label: S.mdAllowOnce },
    { d: "allow-session", cls: "ok", label: S.mdAllowSession },
    { d: "allow-always", cls: "warn", label: S.mdAllowAlways },
    { d: "deny", cls: "danger", label: S.mdDeny },
  ];
  const buttons = opts.map((o, i) =>
    `<button class="btn ${o.cls}${i === sel ? " selected" : ""}" data-d="${o.d}">${o.label}</button>`
  ).join("");
  // ★ edit_file：detail 含【减少】/【增加】结构 → 左右对比（红删绿增），其余工具维持纯文本
  const diffHtml = buildApprovalDiffHtml(p.detail, p.toolName);
  setApprovalDiffSource(diffHtml ? { detail: p.fullDetail ?? p.detail, toolName: p.toolName } : null); // ★ I-6：overlay 优先全文
  anchor.innerHTML = `
    <div class="modal approval">
      <div class="modal-title">${S.mdApprovalTitle(escapeHtml(p.toolName))}</div>
      ${diffHtml || `<pre class="modal-detail">${escapeHtml(p.detail || S.mdNoDetail)}</pre>`}
      <div class="modal-actions">${buttons}</div>
      <div class="modal-hint">${S.mdApprovalHint}</div>
    </div>`;
  anchor.querySelectorAll(".modal-actions .btn").forEach((b) => {
    b.addEventListener("click", () => sendApproval(b.dataset.d));
  });
  bindApprovalKeydown();
}

// ———————— 提问条（键盘化：↑↓ 移动 · 单选 Enter 提交 · 多选 Space 勾选/Enter 确定 · Esc 取消） ————————
function sendQuestion(answer) {
  vscode.postMessage({ type: "question", answer });
  state.pendingQuestion = null;
  state.questionPicked = [];
  renderQuestion();
}
function submitQuestionOne(i) {
  const req = state.pendingQuestion;
  if (!req) return;
  const options = Array.isArray(req.options) ? req.options : Array.isArray(req.choices) ? req.choices : [];
  const values = options.map((o) => (typeof o === "string" ? o : o.value ?? o.label ?? ""));
  const label = typeof options[i] === "string" ? options[i] : (options[i]?.value ?? options[i]?.label ?? "");
  // ★ 协议 QuestionAnswer.selected: string[]（host/type.ts）——字段名必须是 selected，
  //   否则 ask.ts 判定「用户取消」、模型后续放弃结构化提问。
  sendQuestion({ selected: [values[i] ?? label ?? ""] });
}
function submitQuestionMulti() {
  const req = state.pendingQuestion;
  if (!req) return;
  const options = Array.isArray(req.options) ? req.options : Array.isArray(req.choices) ? req.choices : [];
  const values = options.map((o) => (typeof o === "string" ? o : o.value ?? o.label ?? ""));
  sendQuestion({ selected: state.questionPicked.map((i) => values[i] ?? String(options[i] ?? "")) });
}
/** Other 自由输入提交：输入框有文本才提交（多选时已勾选项随 freeText 一并回传），否则聚焦回输入框。 */
function submitQuestionFree() {
  const req = state.pendingQuestion;
  if (!req) return;
  const options = Array.isArray(req.options) ? req.options : Array.isArray(req.choices) ? req.choices : [];
  const multi = !!(req.multiSelect ?? req.multiple ?? false);
  const input = $("#q-other-input");
  const text = (input?.value ?? "").trim();
  if (!text) { input?.focus(); return; }
  const values = options.map((o) => (typeof o === "string" ? o : o.value ?? o.label ?? ""));
  const selected = multi ? state.questionPicked.map((i) => values[i] ?? String(options[i] ?? "")) : [];
  // ★ 协议 QuestionAnswer.freeText（host/type.ts）：selected 与 freeText 一起回传，ask.ts 拼进工具结果
  sendQuestion({ selected, freeText: text });
}
function toggleQuestionPick(i) {
  const idx = state.questionPicked.indexOf(i);
  if (idx >= 0) state.questionPicked.splice(idx, 1);
  else state.questionPicked.push(i);
  renderQuestion();
}
let questionKeydownBound = false;
/** 注册一次提问键盘导航：↑↓ 移动高亮（含 Other 自由输入行）、Space 多选勾选、Enter 提交、Esc 取消。
 *  焦点在 Other 输入框内时按键归输入框自理：Enter 提交 freeText、Esc 取消提问，方向键移文本光标。 */
function bindQuestionKeydown() {
  if (questionKeydownBound) return;
  questionKeydownBound = true;
  document.addEventListener("keydown", (e) => {
    if (!state.pendingQuestion) return;
    const req = state.pendingQuestion;
    const options = Array.isArray(req.options) ? req.options : Array.isArray(req.choices) ? req.choices : [];
    const multi = !!(req.multiSelect ?? req.multiple ?? false);
    if (e.target && e.target.id === "q-other-input") {
      if (e.key === "Enter") { e.preventDefault(); submitQuestionFree(); }
      else if (e.key === "Escape") { e.preventDefault(); sendQuestion({ selected: [] }); }
      return;
    }
    const n = options.length + 1; // 末行 = Other 自由输入档
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      state.questionSel = e.key === "ArrowUp"
        ? (state.questionSel <= 0 ? n - 1 : state.questionSel - 1)
        : (state.questionSel + 1) % n;
      renderQuestion();
    } else if (e.key === " " && multi) {
      e.preventDefault();
      if (state.questionSel >= options.length) $("#q-other-input")?.focus();
      else toggleQuestionPick(state.questionSel);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (state.questionSel >= options.length) submitQuestionFree();
      else if (multi) submitQuestionMulti();
      else submitQuestionOne(state.questionSel);
    } else if (e.key === "Escape") {
      e.preventDefault();
      // 空 selected → ask.ts 判定「用户取消」，模型按默认继续，不阻断。
      sendQuestion({ selected: [] });
    }
  });
}
function renderQuestion() {
  const anchor = $("#approval-anchor");
  if (!state.pendingQuestion) {
    anchor.innerHTML = "";
    return;
  }
  const req = state.pendingQuestion;
  const prompt = String(req.prompt ?? req.question ?? req.message ?? S.mdQDefaultPrompt);
  const options = Array.isArray(req.options) ? req.options : Array.isArray(req.choices) ? req.choices : [];
  const multi = !!(req.multiSelect ?? req.multiple ?? false);
  const sel = Math.min(state.questionSel ?? 0, options.length); // options.length = Other 自由输入行
  anchor.innerHTML = `
    <div class="modal question">
      <div class="modal-title">${S.mdQuestionTitle}</div>
      <div class="modal-detail q-prompt">${escapeHtml(prompt)}</div>
      <div class="modal-options"></div>
      <div class="modal-actions"><button class="btn ${multi ? "ok" : "info"}" id="q-ok">${multi ? S.mdQOk : S.mdQCancel}</button></div>
      <div class="modal-hint">${multi ? S.mdQHintMulti : S.mdQHintSingle}</div>
    </div>`;
  const optBox = anchor.querySelector(".modal-options");
  options.forEach((opt, i) => {
    const label = typeof opt === "string" ? opt : String(opt.label ?? opt.title ?? S.mdQOpt(i));
    const desc = typeof opt === "object" ? opt.description : undefined;
    const picked = multi && state.questionPicked.includes(i);
    const btn = document.createElement("button");
    btn.className = ["btn", "opt", i === sel && "selected", picked && "picked"].filter(Boolean).join(" ");
    const mark = multi ? (picked ? "☑ " : "☐ ") : "";
    btn.innerHTML = `${mark}${escapeHtml(label)}${desc ? `<span class="opt-desc">${escapeHtml(desc)}</span>` : ""}`;
    btn.addEventListener("click", () => {
      if (multi) toggleQuestionPick(i);
      else submitQuestionOne(i);
    });
    optBox.appendChild(btn);
  });
  // ★ Other 自由输入档（对标 Claude Code）：点击选中并聚焦输入框；光标落此行时 renderQuestion 末尾自动聚焦
  const otherRow = document.createElement("div");
  otherRow.className = ["btn", "opt", "q-other", sel >= options.length && "selected"].filter(Boolean).join(" ");
  otherRow.innerHTML = `<span class="q-other-label">✎ Other</span><input id="q-other-input" type="text" placeholder="${S.mdQOtherPh}" />`;
  otherRow.addEventListener("click", () => {
    state.questionSel = options.length;
    renderQuestion();
  });
  optBox.appendChild(otherRow);
  anchor.querySelector("#q-ok")?.addEventListener("click", () => {
    // 多选 = 确定（提交已选）；单选 = 取消（空 selected，ask.ts 判定用户取消）。
    if (multi) submitQuestionMulti();
    else sendQuestion({ selected: [] });
  });
  bindQuestionKeydown();
  if (sel >= options.length) $("#q-other-input")?.focus();
}

// ———————— 模型选择器（面板内：与提问条同一套 modal + ↑↓/Enter/Esc + 点击交互） ————————
// ★ /plan-model 选择器（方案 A）复用同一模态与键盘导航：planModelPicker=true 时渲染计划期候选
//  （首项「跟随会话模型」=清除覆盖），items/current/标题/选中行为经 activePicker() 差异化。
function activePicker() {
  if (state.planModelPicker) {
    const items = state.planPickerItems;
    return { items, current: state.planModel || S.mdPlanModelFollow, isPlan: true };
  }
  return { items: state.models, current: state.model, isPlan: false };
}
function openModelPicker() {
  if (!state.models.length) {
    addInfo(S.mdModelsEmpty);
    return;
  }
  state.planModelPicker = false;
  state.modelPicker = true;
  state.modelPickerSel = Math.max(0, state.models.indexOf(state.model)); // 当前模型不在候选里则落在首项
  renderModelPicker();
}
/** /plan-model 无参 → host pickPlanModel 回环带候选 → 此处渲染（首项「跟随会话模型」由本地化文案补入）。 */
function openPlanModelPicker() {
  state.planPickerItems = [S.mdPlanModelFollow, ...(state.models || [])];
  state.planModelPicker = true;
  state.modelPicker = true;
  const cur = state.planModel || S.mdPlanModelFollow;
  state.modelPickerSel = Math.max(0, state.planPickerItems.indexOf(cur));
  renderModelPicker();
}
function closeModelPicker() {
  state.modelPicker = false;
  state.planModelPicker = false;
  renderModelPicker();
}
/** 模型胶囊点击入口：已开则就地关闭（toggle 语义，修「再点一次关不掉」）；未开走 host 回环取最新候选（与 /switch 同通道）。 */
export function toggleModelPicker() {
  if (state.modelPicker) {
    closeModelPicker();
    return;
  }
  vscode.postMessage({ type: "pickModel" });
}
function pickModelLocal(i) {
  const p = activePicker();
  const m = p.items[i];
  if (!m) return;
  if (p.isPlan) {
    // setPlanModel 分支统一 host.setPlanModel + workspaceState 持久化（/plan-model 直输与选择器两条路同收口）
    const cleared = m === S.mdPlanModelFollow;
    state.planModel = cleared ? "" : m;
    vscode.postMessage({ type: "setPlanModel", model: cleared ? "" : m });
    addInfo(cleared ? S.mdPlanModelCleared : S.mdPlanModelSwitched(m));
  } else {
    state.model = m;
    // setModel 分支统一 host.setModel + workspaceState 持久化（/model 直输与选择器两条路同收口）
    vscode.postMessage({ type: "setModel", model: m });
    addInfo(S.mdModelSwitched(m));
  }
  syncToolbar();
  closeModelPicker();
}
function renderModelPicker() {
  let anchor = $("#model-picker-anchor");
  if (!anchor) {
    anchor = document.createElement("div");
    anchor.id = "model-picker-anchor";
    // ★ 挂进 #composer（配合 CSS bottom:calc(100%+6px) 悬浮在输入框正上方），不再挤占消息区布局
    document.getElementById("composer").appendChild(anchor);
  }
  if (!state.modelPicker) {
    anchor.innerHTML = "";
    return;
  }
  const p = activePicker();
  const cur = p.current;
  const sel = Math.min(state.modelPickerSel ?? 0, p.items.length - 1);
  const title = p.isPlan ? S.mdPlanModelPickTitle(escapeHtml(cur)) : S.mdModelPickTitle(cur ? escapeHtml(cur) : "");
  const hint = p.isPlan ? S.mdPlanModelHint : S.mdModelHint;
  anchor.innerHTML = `
    <div class="modal model-picker">
      <div class="modal-title">${title}</div>
      <div class="modal-options"></div>
      <div class="modal-hint">${escapeHtml(hint)}</div>
    </div>`;
  const optBox = anchor.querySelector(".modal-options");
  p.items.forEach((m, i) => {
    const isCur = m === cur;
    const btn = document.createElement("button");
    btn.className = ["btn", "opt", i === sel && "selected"].filter(Boolean).join(" ");
    btn.innerHTML = `${isCur ? "● " : ""}${escapeHtml(m)}${isCur ? `<span class="opt-desc">${S.mdModelCurrent}</span>` : ""}`;
    btn.addEventListener("click", () => pickModelLocal(i));
    optBox.appendChild(btn);
  });
  bindModelPickerKeydown();
}
let modelPickerKeydownBound = false;
/** 注册一次选择器键盘导航：↑↓ 移动高亮、Enter 切换、Esc 取消（document 级，与提问条同构）。 */
function bindModelPickerKeydown() {
  if (modelPickerKeydownBound) return;
  modelPickerKeydownBound = true;
  document.addEventListener("keydown", (e) => {
    if (!state.modelPicker) return;
    const n = activePicker().items.length;
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      state.modelPickerSel = e.key === "ArrowUp"
        ? (state.modelPickerSel <= 0 ? n - 1 : state.modelPickerSel - 1)
        : (state.modelPickerSel + 1) % n;
      renderModelPicker();
    } else if (e.key === "Enter") {
      e.preventDefault();
      pickModelLocal(state.modelPickerSel);
    } else if (e.key === "Escape") {
      e.preventDefault();
      closeModelPicker();
    }
  });
}

// ———————— 计划方案条（键盘化：↑↓ 选择 · Enter 确认 · Esc 拒绝 · 编辑态 Ctrl+Enter 提交） ————————
const PLAN_DECISIONS = ["acceptAuto", "accept", "edit", "reject"];
function sendPlan(payload) {
  vscode.postMessage({ type: "plan", ...payload });
  state.pendingPlan = null;
  state.planEditing = false;
  renderPlan();
}
function applyPlanDecision(d) {
  if (d === "edit") {
    // 进入编辑态：展开 textarea 接管键盘（document keydown 让位），Ctrl+Enter 提交、Esc 退出。
    state.planEditing = true;
    renderPlan();
    $("#plan-edit")?.focus();
    return;
  }
  if (d === "acceptEdited") {
    const edited = $("#plan-edit")?.value ?? state.pendingPlan?.plan ?? "";
    sendPlan({ decision: "acceptEdited", plan: edited });
    return;
  }
  sendPlan({ decision: d });
}
let planKeydownBound = false;
/** 注册一次计划键盘导航：↑↓ 移动、Enter 触发选中项、Esc 拒绝；编辑态让位 textarea。 */
function bindPlanKeydown() {
  if (planKeydownBound) return;
  planKeydownBound = true;
  document.addEventListener("keydown", (e) => {
    const tag = String(e.target?.tagName ?? "").toLowerCase();
    if (tag === "textarea" || tag === "input") return;  // 编辑态 textarea 按键不拦截（Ctrl+Enter/Esc 由其自身处理，避免冒泡误触发 reject）
    if (!state.pendingPlan || state.planEditing) return;
    const n = PLAN_DECISIONS.length;
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      state.planSel = e.key === "ArrowUp"
        ? (state.planSel <= 0 ? n - 1 : state.planSel - 1)
        : (state.planSel + 1) % n;
      renderPlan();
    } else if (e.key === "Enter") {
      e.preventDefault();
      applyPlanDecision(PLAN_DECISIONS[state.planSel]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      sendPlan({ decision: "reject" });
    }
  });
}
function renderPlan() {
  const anchor = $("#approval-anchor");
  if (!state.pendingPlan) {
    anchor.innerHTML = "";
    return;
  }
  const plan = state.pendingPlan.plan;
  const editing = state.planEditing;
  const collapsed = state.planCollapsed; // 折叠态（编辑态正文为空，折叠无视觉差异）
  const sel = state.planSel ?? 1;
  // ★ 文案对齐 Claude Code：Ready to code? + 是/是/否三选项（编辑为额外能力保留）
  const opts = [
    { d: "acceptAuto", cls: "ok", label: S.mdPlanAuto },
    { d: "accept", cls: "warn", label: S.mdPlanManual },
    { d: editing ? "acceptEdited" : "edit", cls: "info", label: editing ? S.mdPlanEdited : S.mdPlanEdit },
    { d: "reject", cls: "danger", label: S.mdPlanReject },
  ];
  const buttons = opts.map((o, i) =>
    `<button class="btn ${o.cls}${i === sel ? " selected" : ""}" data-d="${o.d}">${o.label}</button>`
  ).join("");
  const hideText = editing || collapsed; // 编辑态正文为空 / 折叠态用户收起 —— 都不占位，把空间让给 textarea
  anchor.innerHTML = `
    <div class="modal plan">
      <div class="modal-title plan-toggle" title="${S.mdPlanToggle}">
        <span class="plan-caret">${collapsed ? "▶" : "▼"}</span>${S.mdPlanTitle}${collapsed ? `<span class="plan-collapsed-hint">${S.mdPlanCollapsedHint}</span>` : ""}` +
        `<button type="button" class="plan-zoom" title="${S.mdPlanZoom}"><span class="codicon codicon-screen-full"></span></button>` +
      `</div>
      <div class="modal-detail plan-text" style="${hideText ? "display:none" : ""}">${editing ? "" : mdToHtml(plan)}</div>
      <textarea id="plan-edit" spellcheck="false" style="${editing ? "" : "display:none"}">${escapeHtml(plan)}</textarea>
      <div class="modal-actions plan-actions">${buttons}</div>
      <div class="modal-hint">${editing ? S.mdPlanHintEdit : S.mdPlanHintNav}</div>
    </div>`;
  anchor.querySelector(".plan-toggle")?.addEventListener("click", () => {
    state.planCollapsed = !state.planCollapsed;
    renderPlan();
  });
  // ★ 放大阅读走标题行显式按钮（旧版点正文任意处弹全屏浮层，「随便一点击就弹窗」反馈的收窄项）
  anchor.querySelector(".plan-zoom")?.addEventListener("click", (e) => {
    e.stopPropagation();
    openDiffOverlay(S.mdPlanOverlay, `<div class="plan-overlay-content">${mdToHtml(plan)}</div>`);
  });
  anchor.querySelectorAll(".plan-actions .btn").forEach((b) => {
    b.addEventListener("click", () => applyPlanDecision(b.dataset.d));
  });
  if (editing) {
    const editBox = anchor.querySelector("#plan-edit");
    // 编辑态：textarea content 已是 plan（.value 经实体解码回原文）；Enter 换行不提交，
    //   Ctrl+Enter 才提交编辑后方案，Esc 退出编辑态回导航。
    editBox?.focus();
    editBox?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        applyPlanDecision("acceptEdited");
      } else if (e.key === "Escape") {
        e.preventDefault();
        state.planEditing = false;
        renderPlan();
      }
    });
  }
  bindPlanKeydown();
}

function closeAllModals() {
  state.pendingApproval = null;
  state.pendingQuestion = null;
  state.pendingPlan = null;
  document.querySelector("#approval-anchor").innerHTML = "";
}

export {
  renderApproval, renderQuestion, openModelPicker, openPlanModelPicker, closeModelPicker, renderPlan, closeAllModals,
};
