/**
 * @file vscode/src/webview/events.js
 * @description host → webview 消息分发（从 app.js 拆出，2026-09-16 防腐化拆分）。
 *  两条消息通道（见 vscode-webview-two-msg-channels）：
 *  - sink 包裹：{ type:"evt", evt } → handleEvent（agent 流事件/回放行）
 *  - 回调直发：其余顶层 type（state/question/plan/sessions/commands/…）→ onMessage
 *  本模块在 import 时注册 window message 监听（与原单文件时代一致：先于初始化、早于 ready postMessage）。
 */
import { vscode, state, nextKey } from "./state.js";
import { S } from "./strings.js";
import {
  appendRow, updateRow, removeRow, closeStreaming, ensureAssistantRow, ensureThinkingRow,
  scheduleFlush, flush, addInfo, renderTodos, clearMessages, clearPendingImages,
  appendRefChip, clearPendingRefs, renderPendingSel, removePendingSelChip,
  renderInitError, appendTextDelta, appendThinkDelta, setProgress, resetStreams, scrollToBottom,
  finishReplay,
} from "./rows.js";
import { syncToolbar, syncContextRing, flashCompactRing } from "./toolbar.js";
import { renderApproval, renderQuestion, renderPlan, openModelPicker, openPlanModelPicker } from "./modals.js";
import { renderSessionsPanel, patchSessionCounts, openSessionsPanel, renderForkPanel, renderCheckpointsPanel } from "./panels.js";
import { updateSlashMenu, updateAtMenu } from "./composer.js";

// ———————— 事件分发（host → webview） ————————
/** ★ I-7 多行槽清理：run 终结（final/error）时移除全部子 agent 进度行（final/error 共用）。 */
function dropAllSubagentProgressRows() {
  const m = state.subagentProgressKeys;
  if (!m || m.size === 0) return;
  for (const pk of m.values()) removeRow(pk);
  m.clear();
}

/** 回放/实时行事件（type:"row"）→ webview 行对象。实时与回放同一套字段透传（两路同构，回放反解靠它）。 */
function rowFromEvt(evt) {
  // ★ 轮次折叠头由 appendRow 统一在 user 行入栈时插入（覆盖实时 / 回放 / 所有 row 入口），此处不再单独插分割线
  const row = { key: evt.key || nextKey(), kind: evt.kind, text: evt.text ?? "" };
  // ★ 用户行时间戳（对标 CC 卡片右上角时间）：host 透传 transcript 的 ts（回放=真实历史时刻）；
  //   实时行缺 ts 就地盖章（=发送时刻）。老会话消息行可能没存过 ts——回放行宁缺勿假，
  //   不拿加载时间冒充历史时间。
  if (evt.ts) row.ts = String(evt.ts);
  else if (evt.kind === "user" && !state.replaying) row.ts = new Date().toISOString();
  if (evt.kind === "tool") {
    row.toolName = String(evt.toolName ?? "");
    row.args = evt.args;
    row.status = evt.status || "running";
    if (row.status === "running") row.startedAt = row.startedAt || Date.now();
  }
  if (evt.kind === "thinking") row.expanded = false;
  // ★ 多模态：用户行的贴图缩略图字段透传（缺省 undefined，纯文本行零开销）
  if (Array.isArray(evt.attachments)) row.attachments = evt.attachments;
  // ★ 选区注入：用户行的选区折叠块字段透传（实时行与回放行同路而来）
  if (evt.sel && typeof evt.sel === "object") row.sel = evt.sel;
  // ★ 逐消息撤回：host 贴的检查点 id（有 = 该行 hover 显 ↺；排队轮无检查点不显）
  if (evt.cpId) row.cpId = String(evt.cpId);
  return row;
}

function handleEvent(evt) {
if (!evt || typeof evt !== "object") return;
// ★ host 经 sink 发来的完整行（用户消息 / 回放 / meta），与 onMessage 顶层 row 逻辑一致
if (evt.type === "row" || evt.type === "rowUpdate") {
if (evt.type === "row") {
// 回放进行中：进缓冲（replayDone 一次成型，不逐条入 DOM）；否则实时上栈
const row = rowFromEvt(evt);
if (state.replayBuf) {
state.replayBuf.rows.push(row);
state.replayBuf.byKey.set(row.key, row);
} else {
appendRow(row);
}
} else {
// 回放中的补丁（工具结果等）合进缓冲行——首次构建即终态，省一次整行重建
const pending = state.replayBuf?.byKey.get(String(evt.key ?? ""));
if (pending) Object.assign(pending, evt.patch || {});
else if (evt.key) updateRow(evt.key, evt.patch || {});
}
return;
}
switch (evt.type) {
      case "text.delta": {
        ensureAssistantRow();
        appendTextDelta(String(evt.text ?? ""));
        scheduleFlush();
        break;
      }
      case "text.reset": {
        // 流式 stall 重试前：丢弃本轮已累积的部分正文/思考，避免重试重新生成后重复显示
        resetStreams();
        break;
      }
      case "thinking.delta": {
        ensureThinkingRow();
        appendThinkDelta(String(evt.text ?? ""));
        scheduleFlush();
        break;
      }
      case "tool.start": {
        closeStreaming();
        const key = nextKey();
        state.toolRowByCallId.set(String(evt.toolCallId ?? ""), key);
        appendRow({ key, kind: "tool", toolName: String(evt.toolName ?? ""), args: evt.args, status: "running", startedAt: Date.now(), toolCallId: String(evt.toolCallId ?? "") });
        break;
      }
      case "tool.end": {
        flush();
        const key = state.toolRowByCallId.get(String(evt.toolCallId ?? ""));
        const trow = key ? state.rowMap.get(key) : null;
        // ★ 终态耗时（对标终端卡「✓ 3.2s」）：startedAt 在 tool.start 落行上，此处差值入行
        if (key) updateRow(key, { status: "done", result: String(evt.result ?? ""), ok: !!evt.ok, durationMs: trow?.startedAt ? Date.now() - trow.startedAt : null });
        break;
      }
      case "tool.progress": {
        const key = state.toolRowByCallId.get(String(evt.toolsId ?? ""));
        if (key) {
          setProgress(key, String(evt.message ?? ""));
          scheduleFlush();
        }
        break;
      }
      case "round.start":
        closeStreaming();
        break;
      case "plan.proposed": {
        closeStreaming();
        appendRow({ key: nextKey(), kind: "assistant", text: String(evt.plan ?? ""), streaming: false });
        break;
      }
      case "plan.enterRequested": {
        closeStreaming();
        addInfo(S.evPlanEnter(evt.reason ? String(evt.reason) : ""));
        break;
      }
      case "final":
        closeStreaming();
        if (state.compactProgressKey != null) { removeRow(state.compactProgressKey); state.compactProgressKey = null; } // 压缩失败/中止终结路径：不留「压缩中」僵尸行
        dropAllSubagentProgressRows(); // ★ I-7 多行槽：run 终结清理全部子 agent 进度行
        if (state.runningAgents) { state.runningAgents = 0; syncToolbar(); } // 兜底归零：同步子 agent 必在 final 前收敛，防事件丢失胶囊卡死
        break;
      case "error": {
        closeStreaming();
        if (state.compactProgressKey != null) { removeRow(state.compactProgressKey); state.compactProgressKey = null; } // 同 final：错误终结时清理进度行
        dropAllSubagentProgressRows(); // ★ I-7 多行槽：错误终结同款清理
        if (state.runningAgents) { state.runningAgents = 0; syncToolbar(); } // 同 final：错误终结时兜底归零
        appendRow({ key: nextKey(), kind: "system", text: S.evError(String(evt.message ?? S.evUnknownError)) });
        break;
      }
      case "info":
        closeStreaming();
        addInfo(String(evt.text ?? ""));
        break;
      case "replayStart":
        // ★ 回放开始（host loadSession 在送出回放行前发出）：进入回放态并建缓冲——行不逐条入 DOM，
        //   replayDone 时一次成型（只挂尾段并落底，见 rows.js finishReplay）。窗口重载/复活、历史面板
        //   切会话、分叉、回滚四条回放路都由 host 发起点统一驱动，不再靠前端点击处预置 replaying。
        state.replaying = true;
        state.replayBuf = { rows: [], byKey: new Map() };
        break;
      case "replayDone": {
        // ★ 回放结束：缓冲行一次成型——尾段直接落底展示最新对话（对标 CC 进面板就是最新内容），
        //   更早的行留 backlog 往上滚再补。rAF 等一帧布局再量 scrollHeight，避免异步渲染/图片高度未定导致量到旧值。
        const buf = state.replayBuf;
        state.replayBuf = null;
        if (buf) finishReplay(buf.rows);
        else requestAnimationFrame(() => requestAnimationFrame(() => scrollToBottom(true))); // 无缓冲（中途清屏作废）：只落底
        break;
      }
      case "todo.update": {
        state.todos = Array.isArray(evt.todos) ? evt.todos : [];
        renderTodos();
        break;
      }
      case "context.usage": {
        // ★ H1 上下文水位（成本信任链第三环）：镜像快照刷水位环（绿/橙/红分级在 syncContextRing 内）。
        //   生成中照常更新（不依赖 busy 态）；纯旁路事件，不进消息流。
        state.contextUsage = {
          usedTokens: Number(evt.usedTokens) || 0,
          windowTokens: Number(evt.windowTokens) || 0,
          fillRate: Number(evt.fillRate) || 0,
        };
        syncContextRing();
        break;
      }
      case "tool.denied": {
        flush();
        addInfo(S.evDenied(String(evt.toolName ?? "")));
        break;
      }
      case "fileDiff.ready": {
        // ★ host 已为该次文件修改留存「修改前」快照 → 工具行亮出「打开左右对比」按钮（回放无快照不亮）
        const key = state.toolRowByCallId.get(String(evt.toolCallId ?? ""));
        if (key) updateRow(key, { diffReady: true });
        break;
      }
      case "mode.change": {
        // ★ host 内部翻转模式（拒绝方案→留在计划模式 / 接受→退出）：同步本地态与输入框模式标识
        if (typeof evt.planMode === "boolean") state.planMode = evt.planMode;
        if (typeof evt.autoMode === "boolean") state.autoMode = evt.autoMode;
        syncToolbar();
        break;
      }
      case "approval_request": {
        closeStreaming();
        state.approvalSel = 0;
        state.approvalNote = ""; // ★ #18：新审批先清上轮残留草稿（非提交路径关审批条时草稿可能未清）
        state.pendingApproval = {
          sessionId: String(evt.sessionId ?? ""),
          toolsId: String(evt.toolsId ?? ""),
          toolName: String(evt.toolName ?? ""),
          detail: String(evt.detail ?? ""),
          // ★ 审批原因透传（2026-12-25）：sensitive-file → 选项组收窄「允许本次/拒绝」（批准仅本次，
          //   会话/总是记忆对敏感文件不生效——假按钮不展示，A1 场景化同款纪律）
          ...(evt.cause ? { cause: String(evt.cause) } : {}),
          // ★ I-6：截断前全文（VSCode in-process 链路附带；「查看完整 diff」overlay 优先用它渲染）
          ...(typeof evt.fullDetail === "string" && evt.fullDetail ? { fullDetail: evt.fullDetail } : {}),
        };
        renderApproval();
        break;
      }
      case "vision.downgraded": {
        // ★ 零配置多模态自学习：当前模型不支持图片，本轮已自动折叠为文本重试（能力已记住）
        flush();
        addInfo(S.evVisionDown(String(evt.model ?? "")));
        break;
      }
      case "vision.relay.start": {
        // ★ #27 借眼睛：开始批量转述（成功无事件——转述文本自身作为消息文本可见）
        flush();
        addInfo(S.visionRelayReading(String(evt.eye ?? ""), Number(evt.n ?? 0)));
        break;
      }
      case "vision.relay.failed": {
        // ★ #27 借眼睛：转述失败两类分流（config=没眼睛 / call=运行时失败）；
        //   辅助模型段宿主侧拿不到（core 事件未带），恒空串
        flush();
        addInfo(evt.failKind === "config"
          ? S.visionRelayNoEye(String(evt.model ?? ""), "")
          : S.visionRelayCallFailed(String(evt.reason ?? "")));
        break;
      }
      case "model.plan_override": {
        // ★ 计划期模型覆盖提示（方案 A §2.6）：core 已完成命令层/env 层解析（单点），前端只渲染
        //   词表行、不复刻回退判断。触发条件（planMode + 已解析 + ≠会话模型）core 侧把关，缺一不来。
        flush();
        addInfo(S.evPlanOverride(String(evt.model ?? ""), String(evt.sessionModel ?? "")));
        break;
      }
      case "model.plan_fallback": {
        // ★ 卡 7（2026-12-31）：计划期模型不可用已自动退回会话模型——仅在真退化时发，前端只渲染词表行。
        flush();
        addInfo(S.evPlanFallback(String(evt.planModel ?? ""), String(evt.sessionModel ?? ""), String(evt.reasonCode ?? "")));
        break;
      }
      case "subagent.count": {
        // ★ 子 agent 运行计数（对标 CC「● N agent」胶囊）：镜像 core 在飞 Set size，经 syncToolbar 刷生成中条内胶囊
        state.runningAgents = Math.max(0, Number(evt.running) || 0);
        syncToolbar();
        break;
      }
      case "subagent.progress": {
        // ★ P3-7 子 agent 中间叙述（~1s 节流的最后完整行）；★ I-7 每 agent 一行：
        //   key=agentKey（子会话 id）→ 行 key 映射存 state.subagentProgressKeys，done 按 key 删行。
        //   复用 compact 行型（同款淡色斜体样式，P1-3 先例）；行首带 manifest 名。
        closeStreaming();
        const agentKey = typeof evt.agentKey === "string" && evt.agentKey ? evt.agentKey : "__default__";
        if (!state.subagentProgressKeys) state.subagentProgressKeys = new Map();
        if (evt.done) {
          const pk = state.subagentProgressKeys.get(agentKey);
          if (pk != null) { removeRow(pk); state.subagentProgressKeys.delete(agentKey); }
          break;
        }
        const ptext = String(evt.text ?? "").slice(0, 160);
        if (!ptext) break;
        const agentName = typeof evt.name === "string" && evt.name ? `⟨${evt.name}⟩ ` : "";
        const pline = S.evSubagent(`${agentName}${ptext}`);
        const pk = state.subagentProgressKeys.get(agentKey);
        if (pk != null && state.rowMap.has(pk)) {
          updateRow(pk, { text: pline });
        } else {
          const pkey = nextKey();
          state.subagentProgressKeys.set(agentKey, pkey);
          appendRow({ key: pkey, kind: "compact", text: pline });
        }
        break;
      }
      case "run.receipt": {
        // ★ 任务结算单（成本信任链第一环）：run 收尾 info 行（对标 CLI 淡色行）——
        //   花费只在此行可见（底栏不显钱：cost-pill 已撤，2026-10-13）。无价模型只显 token（null 语义，绝不编数）。
        closeStreaming();
        const rounds = Number(evt.rounds) || 0;
        const hitPct = Math.round((Number(evt.cacheHitRate) || 0) * 100);
        const durMs = Number(evt.durationMs) || 0;
        const durText = durMs >= 60000 ? `${Math.floor(durMs / 60000)}m${Math.round((durMs % 60000) / 1000)}s` : `${(durMs / 1000).toFixed(1)}s`;
        const cost = typeof evt.costYuan === "number" ? evt.costYuan : null;
        // 按次计费工具花费（DeepSeek Search/Fetch）：>0 才拼段，无调用不出现（undefined 自动省略）
        const toolCost = typeof evt.toolCostYuan === "number" && evt.toolCostYuan > 0 ? evt.toolCostYuan : null;
        // 辅助模型花费（P0-2：压缩摘要+风险分类器，按 AUX 价目折算）：同款 >0 才拼段
        const auxCost = typeof evt.auxCostYuan === "number" && evt.auxCostYuan > 0 ? evt.auxCostYuan : null;
        // 子 run 花费（Q12：父结算单口径不含子 run，此处并列补偿展示）：同款 >0 才拼段
        const subCost = typeof evt.subCostYuan === "number" && evt.subCostYuan > 0 ? evt.subCostYuan : null;
        const tokTotal = (Number(evt.promptTokens) || 0) + (Number(evt.completionTokens) || 0);
        const tokText = tokTotal >= 10000 ? `${(tokTotal / 1000).toFixed(1)}k` : String(tokTotal);
        const costText = cost != null ? `¥${cost.toFixed(cost < 0.005 ? 4 : 3)}` : `${tokText} tok`;
        addInfo(S.evReceipt(rounds, costText, hitPct, durText, !!evt.budgetTruncated,
          toolCost != null ? S.evReceiptWeb(toolCost) : "",
          auxCost != null ? S.evReceiptAux(auxCost) : "",
          subCost != null ? S.evReceiptSub(subCost) : ""));
        break;
      }
      case "task.exit": {
        // ★ 后台任务退出主动通知（对标 CC「Background command failed」）：成功淡色 info、失败醒目 system、停止中性
        closeStreaming();
        const cmd = String(evt.command ?? "");
        if (evt.ok) addInfo(S.evTaskDone(cmd));
        else if (evt.status === "killed") addInfo(S.evTaskKilled(cmd));
        else appendRow({ key: nextKey(), kind: "system", text: S.evTaskFail(String(evt.exitCode ?? "?"), cmd) });
        break;
      }
      case "compact.progress": {
        // ★ 压缩进度瞬态行（P1-3 防误中止）：多批压缩 2~5 次辅助调用、每次数十秒，静默会被当成卡死而中止。
        //   单行原位更新「正在压缩 n/N」，完成时由 compact.done 收敛替换；复用 compact 行型（同款淡色斜体样式）。
        closeStreaming();
        const done = Math.max(0, Number(evt.done) || 0);
        const total = Math.max(0, Number(evt.total) || 0);
        const text = S.evCompacting(done, total);
        if (state.compactProgressKey != null && state.rowMap.has(state.compactProgressKey)) {
          updateRow(state.compactProgressKey, { text });
        } else {
          const key = nextKey();
          state.compactProgressKey = key;
          appendRow({ key, kind: "compact", text });
        }
        break;
      }
      case "compact.done": {
        // ★ 压缩显示（对标 CC「Compacted chat」行）：主 agent 压缩完成且确有释放时，消息流插淡色斜体一行；
        //   附 re-cache 提示；归档摘要随行存储，点击行可展开（Show more）。
        //   H1：会话级压缩计数在此累加（spec：计数器在消费处累加）+ 水位环闪一次、环心显「×N」。
        closeStreaming();
        if (state.compactProgressKey != null) { removeRow(state.compactProgressKey); state.compactProgressKey = null; } // 进度瞬态行收敛替换
        state.compactCount += 1;
        flashCompactRing();
        const freed = Math.max(0, (Number(evt.tokensBefore) || 0) - (Number(evt.tokensAfter) || 0));
        const freedText = freed >= 1000 ? `${Math.round(freed / 1000)}k` : String(freed);
        const trigger = S.evCompactTrigger(evt.trigger === "manual" ? "manual" : "auto");
        // ★ H1：水位环即时回落——快照按本次释放量同口径减量（不另造第二套估算），下轮 context.usage 校准回真值
        if (state.contextUsage && freed > 0) {
          const used = Math.max(0, state.contextUsage.usedTokens - freed);
          state.contextUsage = {
            ...state.contextUsage,
            usedTokens: used,
            fillRate: state.contextUsage.windowTokens > 0 ? used / state.contextUsage.windowTokens : 0,
          };
          syncContextRing();
        }
        appendRow({ key: nextKey(), kind: "compact", text: S.evCompactDone(trigger, freedText), summary: String(evt.summary ?? "") });
        break;
      }
      case "compact.fail": {
        // ★ 压缩失败/中止终结（#16-①，2026-12-22）：core 三路失败（catch-break/abort/熔断）补发的终结
        //   事件——清进度瞬态行即止（静默；人话失败说明走既有 info/final 通道）。手动压缩失败时
        //   无活跃 run，等不到 final/error 的兜底清扫，没有本事件进度行会永挂（12-21 用户实测残留）。
        closeStreaming();
        if (state.compactProgressKey != null) { removeRow(state.compactProgressKey); state.compactProgressKey = null; }
        break;
      }
      default:
        break;
    }
}

function onMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  switch (msg.type) {
    case "evt":
      handleEvent(msg.evt);
      break;
    case "row": {
      // 回放/用户行：完整行追加
      const row = { key: msg.key || nextKey(), kind: msg.kind, text: msg.text ?? "" };
      if (msg.kind === "tool") {
        row.toolName = String(msg.toolName ?? "");
        row.args = msg.args;
        row.status = msg.status || "running";
        if (row.status === "running") row.startedAt = row.startedAt || Date.now();
      }
      if (msg.kind === "thinking") row.expanded = false;
      // ★ 多模态：用户行的贴图缩略图字段透传
      if (Array.isArray(msg.attachments)) row.attachments = msg.attachments;
      // ★ 选区注入：用户行的选区折叠块字段透传（与 sink 通道 row 分支同构）
      if (msg.sel && typeof msg.sel === "object") row.sel = msg.sel;
      // ★ 逐消息撤回：检查点 id 同透传（回放行与实时行同构）
      if (msg.cpId) row.cpId = String(msg.cpId);
      appendRow(row);
      break;
    }
    case "rowUpdate": {
      if (msg.key) updateRow(msg.key, msg.patch || {});
      break;
    }
    case "state": {
      state.busy = !!msg.state?.busy;
      state.planMode = !!msg.state?.planMode;
      state.autoMode = !!msg.state?.autoMode;
      // ★ 界面语言随快照同步（host 持久化为准）：与本地不等才派发 ds-locale 重建静态文案
      //   （宿主快照可能来自窗口重载后的 workspaceState，或另一入口改过 /lang）。
      const snapLocale = msg.state?.locale === "en" ? "en" : "zh";
      if (snapLocale !== state.locale) {
        state.locale = snapLocale;
        window.dispatchEvent(new CustomEvent("ds-locale"));
      }
      // ★ 模型快照（扩展端 host 为准）：修掉 webview 初始为空、/model 提示恒显硬编码默认值的问题
      state.model = String(msg.state?.model ?? state.model);
      // ★ 计划期模型覆盖快照（方案 A）：裸覆盖值（""=未设），选择器「当前」定位与清除态判定用
      if (typeof msg.state?.planModel === "string") state.planModel = msg.state.planModel;
      // ★ 候选清单随快照下发：/switch 面板内选择器无需往返即可渲染
      if (Array.isArray(msg.state?.models)) state.models = msg.state.models.map(String);
      state.projectRoot = String(msg.state?.projectRoot ?? "");
      // ★ 多模态开关（决定贴图按钮行为：原生附件 vs MCP 中转兜底）
      state.vision = !!msg.state?.vision;
      syncToolbar();
      renderInitError(String(msg.state?.initError ?? ""));
      break;
    }
    case "selectProjectRoot":
      vscode.postMessage({ type: "selectProjectRoot" });
      break;
    case "question":
      state.pendingQuestion = msg.req || {};
      state.questionSel = 0;
      state.questionPicked = [];
      renderQuestion();
      break;
    case "plan":
      state.pendingPlan = { plan: String(msg.plan ?? "") };
      state.planSel = 1;
      state.planEditing = false;
      state.planCollapsed = false; // 每条新计划默认展开
      renderPlan();
      break;
    case "sessionState":
      // ★ 页签序列化态（窗口重载/重启后页签复活的唯一数据源——VS Code 只保存 webview 自己 setState 的内容）：
      //   host 在会话切换与 webview ready 时推来当前会话 id，存下即可，复活时原样交回扩展的序列化器。
      vscode.setState({ sessionId: typeof msg.sessionId === "string" ? msg.sessionId : undefined });
      break;
    case "sessions":
      state.sessions = Array.isArray(msg.sessions) ? msg.sessions : [];
      renderSessionsPanel();
      break;
    case "sessionCounts":
      // ★ 历史抽屉懒加载明细回包（消息数）：panels.js 存索引并原位补进行尾
      patchSessionCounts(msg.counts);
      break;
    case "showSessions":
      // 命令面板「历史会话」入口：host 已 reveal 面板，这里打开抽屉（抽屉自会请求索引）
      openSessionsPanel();
      break;
    case "commands":
      // core 自定义命令目录（引擎后台就绪时 / panel ready 时推来）：合并进 / 菜单
      state.customCommands = Array.isArray(msg.commands) ? msg.commands : [];
      updateSlashMenu();
      break;
    case "openModelPicker":
      // 命令面板「切换模型」入口：host 已 reveal 面板，这里渲染面板内选择器（与 /switch 同一路）
      if (Array.isArray(msg.models)) state.models = msg.models.map(String);
      openModelPicker();
      break;
    case "openPlanModelPicker":
      // /plan-model 无参回环：host 已带最新候选（webview 补首项「跟随会话模型」本地化标签后渲染）
      if (Array.isArray(msg.models)) state.models = msg.models.map(String);
      openPlanModelPicker();
      break;
    case "forkAnchors":
      state.forkAnchors = Array.isArray(msg.anchors) ? msg.anchors : [];
      renderForkPanel();
      break;
    case "checkpoints":
      // ★ C1 回滚面板清单（listCheckpoints 回包）
      state.checkpoints = Array.isArray(msg.checkpoints) ? msg.checkpoints : [];
      renderCheckpointsPanel();
      break;
    case "sessionReset":
      clearMessages();
      clearPendingImages();   // ★ 多模态：跨会话清空未发送贴图，防串会话
      clearPendingRefs();     // ★ B1：跨会话清空未发送文件引用，防串会话
      // ★ 选区注入：跨会话清空待发选区（chip 一并撤）
      state.pendingSel = null;
      removePendingSelChip();
      // ★ HUD 态同属会话：水位/压缩计数清零，环随之隐藏
      state.contextUsage = null;
      state.compactCount = 0;
      syncContextRing();
      break;
    case "imageSaved": {
      // extension 已把图片存到工作区临时目录：路径只回填到待发附件（submit 随 attachments 上送，
      // core 在非 vision wire 尾注里给模型 MCP 读图线索）——不再注入输入框，贴图交互与 Claude Code 一致（零文本）。
      const p = String(msg.path ?? "");
      if (!p) {
        addInfo(S.evImgSaveFail(String(msg.error ?? S.evUnknownError)));
        break;
      }
      const pending = (state.pendingImages || []).find((x) => x.name === String(msg.name ?? "") && !x.savedPath);
      if (pending) pending.savedPath = p;
      break;
    }
    case "fileList": {
      // ★ B1 @ 引用：host findFiles 候选回包缓存，刷新触发中的 @ 菜单
      state.fileList = Array.isArray(msg.files) ? msg.files.map(String) : [];
      state.fileListLoading = false;
      updateAtMenu();
      break;
    }
    case "fileContent": {
      // ★ B2 附加双形态·小文件支：host 读好的全文注入输入框（原 FileReader 体验，代码点迁到这里）
      const inp = document.querySelector("#input");
      const name = String(msg.name ?? "");
      if (!inp || !name) break;
      inp.value += `\n\n${S.evFileIngest(name)}\n\`\`\`\n${String(msg.content ?? "")}\n\`\`\`\n`;
      inp.dispatchEvent(new Event("input")); // 复用输入监听做 autoGrow/slash/@ 菜单刷新
      inp.focus();
      addInfo(S.evFileIngested(name));
      break;
    }
    case "attachRefs": {
      // ★ B2 附加双形态·大文件支：>100KB 不灌全文，转引用 chip（submit 时路径清单并入消息，模型 read_file）
      const paths = Array.isArray(msg.paths) ? msg.paths.map(String).filter(Boolean) : [];
      for (const p of paths) {
        if (!(state.pendingRefs || []).some((r) => r.path === p)) {
          state.pendingRefs = [...(state.pendingRefs || []), { path: p }];
          appendRefChip(p);
        }
      }
      if (paths.length) addInfo(S.evRefsConverted(paths));
      break;
    }
    case "selectionChanged": {
      // ★ 选区注入（对标 CC ide_selection）：host 维护的活动编辑器选区快照（null=无选区/已作废）。
      //   chip 带 × 可忽略本次；发送即消费（composer doSend）——host 只在选区变化时重推。
      state.pendingSel = msg.sel && typeof msg.sel === "object" ? msg.sel : null;
      renderPendingSel();
      break;
    }
    case "bookmarks": {
      // ★ B3 书签：host globalState 清单回推（ready/add/remove 后）。面板每次打开现取 state，
      //   打开中的删除走本地重建，无需在此触达 UI。
      state.bookmarks = Array.isArray(msg.bookmarks)
        ? msg.bookmarks.filter((b) => b && typeof b.text === "string" && typeof b.id === "string")
        : [];
      break;
    }
    default:
      break;
  }
}
window.addEventListener("message", (e) => onMessage(e.data));
