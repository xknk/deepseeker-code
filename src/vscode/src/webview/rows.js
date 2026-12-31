/**
 * @file vscode/src/webview/rows.js
 * @description 消息流渲染（从 app.js 拆出，2026-09-16 防腐化拆分）：
 *  行构建/追加/更新（user·assistant·thinking·tool·turnHeader·meta·info·system）、流式缓冲与 rAF 节流
 *  flush、轮次折叠头、任务清单面板、空态、初始化错误横幅、贴图 chip。
 *  流式缓冲（textBuf/thinkBuf/progressBuf）与消费它们的 flush 同模块——缓冲生命周期不跨模块泄漏。
 *  历史回放「尾段先渲染」：回放行先进缓冲（events.js 的 replayStart/replayDone 之间），replayDone 时经
 *  replayPlan 规划一次成型——尾段直接落底显示最新内容，更早的行留 backlog，往上滚才分批补挂。
 */
import { vscode, $, state, nextKey, copyText, flashCopied } from "./state.js";
import { S } from "./strings.js";
import { escapeHtml, mdToHtml, truncate } from "./markdown.js";
import { EDIT_TOOL_NAMES, buildDiffHtml } from "./diff.js";
import { planReplay } from "./replayPlan.js";

// ———————— 消息流渲染 ————————
const messagesEl = () => $("#messages");

function nearBottom() {
  const el = messagesEl();
  return el.scrollHeight - el.scrollTop - el.clientHeight < 100;
}

function scrollToBottom(instant = false) {
  const el = messagesEl();
  if (instant) {
    // 瞬时跳底：临时关 CSS smooth，避免回放落底变成可见的平滑滚动动画
    const prev = el.style.scrollBehavior;
    el.style.scrollBehavior = "auto";
    el.scrollTop = el.scrollHeight;
    el.style.scrollBehavior = prev;
  } else {
    el.scrollTop = el.scrollHeight;
  }
  state.stickPaused = false; // 程序化落底 = 跟随重新接管（用户行发送/回放落底后恢复贴底）
  syncStuckRows();
}

// ★ 提问块钉顶卡片（pin-holder + stuck 类）：真行不参与钉顶——它是自然流全高气泡（贴日志类
//   输入块内自滚至 320px），若行盒自己 sticky+钉住态视觉钳高，钳掉的 ~254px 布局高度在钉住态
//   悬空成大片空白，后随内容要再滚完这段才接上来（2026-10 用户反馈实锤）。改为每个 user 行前
//   挂一个 height:0 的 sticky 占位（.pin-holder，见 ensurePinHolder），卡片克隆悬挂其上——
//   钉住与否都不占布局、不动 scrollHeight，「滚动 ⇄ 布局」彻底解耦。滚动时给占位打 .stuck，
//   钉住判定=真行顶边已越过容器顶（严格小于 + 半像素容差；行顶=容器顶时不打，否则会话顶端
//   scrollTop=0 处卡片与完整气泡同屏重影）。只读 rect 不写 scrollTop，与贴底跟随互不干扰；
//   scrollToBottom（回放落底/跟随跳底）也刷新一遍，防重建行后类状态滞留。
const syncStuckRows = () => {
  const el = messagesEl();
  if (!el) return;
  // ★ 判定基准=滚动容器 #messages 自身顶边，绝非视口 0（历史 bug：旧判定 rect.top<=1 是视口坐标，
  //   而 #toolbar 恒在 #messages 上方（~35px），真钉住的行 top≈35 恒不≤1——.stuck 自 1.0.86 引入
  //   起从未打上过，渐变/钳高全部从未渲染，连续四版「没生效」反馈同根因）。
  const base = el.getBoundingClientRect().top;
  for (const h of el.querySelectorAll(".pin-holder")) {
    const row = h.nextElementSibling; // 占位恒紧贴其行（ensurePinHolder 保证），钉住状态取自行
    const pinned = !!row && row.getBoundingClientRect().top < base - 0.5;
    h.classList.toggle("stuck", pinned);
  }
};
let lastMsgsTop = messagesEl().scrollTop;
messagesEl().addEventListener("scroll", () => {
  // 解除口：必须「向下滚 且 真到底（≤2px）」才解除——nearBottom() 的 100px 窗口与打架窗口同宽，
  //   上滚 60px 后的首个 scroll 事件同样命中它，会把 wheel 刚打的暂停标当场清掉（12-25 浏览器矩阵实锤）。
  const elNow = messagesEl();
  const topNow = elNow.scrollTop;
  const movedDown = topNow >= lastMsgsTop;
  lastMsgsTop = topNow;
  if (state.stickPaused && movedDown && elNow.scrollHeight - topNow - elNow.clientHeight <= 2) state.stickPaused = false;
  // ★ backlog 懒补挂：接近顶部即补一批（同步执行——补挂自身平移 scrollTop，用户继续上滚无缝衔接）
  if (state.backlog.length && messagesEl().scrollTop < BACKLOG_TRIGGER_PX) prependBacklogChunk();
  requestAnimationFrame(syncStuckRows);
}, { passive: true });
// ★ 用户上滚意图 = 显式停止跟随（2026-12-25「轻微打架」治理）：流式期间贴底跟随是无状态的
//   「变更前 100px 内贴底就落底」，用户在阈值窗口内上滚（一两格滚轮 ~60px）会被下一次 flush
//   拉回底部——反复打架直到一次滚出窗口才能逃逸。wheel 上滚是显式用户意图信号（程序化 stickTo
//   只改 scrollTop 不产生 wheel 事件，不会自触），打上暂停标记后 stickNow 恒 false，视口归用户；
//   ★ scrollTop > 0 门：内容不满一屏（无滚动条）时滚轮上滚不产生 scroll 事件，若此时也打标，
//   标记永无解除口 → 下条长回复不再跟随（同日矩阵回归实锤）——没滚动的上滚不算意图。
//   滚回底部（向下滚且距底≤2px）/发送消息（user 行强制 stick → scrollToBottom 解除）自然恢复。
messagesEl().addEventListener("wheel", (e) => {
  if (e.deltaY < 0 && messagesEl().scrollTop > 0) state.stickPaused = true;
}, { passive: true });
// ★ 兜底重刷：rebuildRow（整行 replaceWith）/turn 折叠/回放重建都会变更行几何但不触发 scroll
//   事件——只靠滚动打标的话，钉住态滞留/缺失直到下次滚动。监听 childList 兜底（本函数只切
//   class，不产生 childList 变更，无回环），rAF 合并同帧成批变更，一帧至多一次布局读。
new MutationObserver(() => requestAnimationFrame(syncStuckRows)).observe(messagesEl(), { childList: true, subtree: true });

// ★ 贴底跟随原语（先测后改）：stickNow 必须在 DOM 变更【前】测，stickTo 在变更【后】落（一律 instant）。
//   旧实现「先插行后 nearBottom()」：单次插入 ≥100px（多行气泡+轮头/整块代码段）时距底距离被新行自身
//   撑过阈值 → 门禁自锁，流式后续增量全被跳过且永不自愈，只能手动滚；再叠加 smooth 动画期间
//   scrollTop 滞后，小增量也误判。先测后改 + 瞬时落底两刀全断。
const stickNow = () => !state.replaying && !state.stickPaused && nearBottom();
const stickTo = (stick) => { if (stick) scrollToBottom(true); };

// ★ 长文本一律自然流内联（对标终端风：内容就地读，不折叠头、不点击放大浮层）；
//   用户气泡封顶内滚 + 「展开」pill 就地放开，assistant 全文直出。
const isLongUser = (t) => { const s = t || ""; return s.split("\n").length > 2 || s.length > 300; };
// ★ 用户行时间戳格式化（transcript ts 为 ISO 字符串）：本地时区 HH:MM，非法值返回空串（不渲染）
const fmtTime = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

// ★ 用户输入块构建（真行与钉卡克隆共用，见 ensurePinHolder）：时间戳 + 气泡 + 展开 pill + ↺ 徽标。
//   附件缩略图不在此——它挂在行级（wrap），钉卡只克隆块级内容（钉住态视觉本就钳在 ~2 行）。
const buildUserBlockEl = (row, clone = false) => {
  const block = document.createElement("div");
  // ★ CC 同款输入块：圆角边框盒子（撤掉 CLI `> ` 前缀——盒子本身就是「这是你说的」的视觉标识）；
  //   纯图片行不渲染空盒子。.user-block 是 ↺ 徽标的定位基准。
  // ★ 时间戳（对标 CC 卡片右上角 9:25 AM）：卡片上方右侧淡显 HH:MM，随卡片一起钉住；缺 ts 不渲染。
  const t = row.ts ? fmtTime(row.ts) : "";
  const time = t ? `<span class="user-time">${t}</span>` : "";
  const bubble = row.text ? `<div class="user-bubble">${escapeHtml(row.text)}</div>` : "";
  block.className = `user-block${t ? " has-time" : ""}`;
  block.innerHTML = `${time}${bubble}`;
  // ★ 超过 2 行的提问（isLongUser，与钉住态钳高对齐）：气泡封顶内滚 + 右下角「展开」pill
  //   【就地】放开 max-height（展开⇄收起），不再弹全屏浮层——内容区点击不弹窗。
  const bubbleEl = block.querySelector(".user-bubble");
  if (bubbleEl && isLongUser(row.text)) {
    const more = document.createElement("span");
    more.className = "user-more";
    const sync = () => {
      bubbleEl.classList.toggle("expanded", !!row.userOpen);
      more.textContent = row.userOpen ? S.rwLess : S.rwMore;
    };
    more.addEventListener("click", () => {
      // ★ 钉卡克隆上的 pill：气泡被 clip-path 钳高、就地放开看不见 → 平滑滚到真行读全文；
      //   真行上的 pill：就地放开/收起 max-height。两条路都不弹窗（浮层已随重设计移除）。
      if (clone) {
        messagesEl().querySelector(`[data-key="${CSS.escape(String(row.key))}"]`)?.scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }
      row.userOpen = !row.userOpen;
      sync();
    });
    block.appendChild(more);
    sync();
  }
  // ★ 逐消息撤回（对标 CC 消息级 ↺）：徽标贴输入块右上角，hover 该行显形——点击回滚到此消息
  //   发送前（host 侧对话+文件 modal 照常弹），原文回填输入框可改写重发；无检查点的行不渲染。
  if (row.cpId) {
    const undo = document.createElement("button");
    undo.className = "msg-undo";
    undo.title = S.rwUndoTitle;
    undo.innerHTML = '<span class="codicon codicon-discard"></span>';
    undo.addEventListener("click", () => {
      const inp = document.querySelector("#input");
      if (inp && row.text) {
        inp.value = row.text;
        inp.dispatchEvent(new Event("input")); // 复用输入监听做 autoGrow/slash 菜单刷新
        inp.focus();
      }
      vscode.postMessage({ type: "rewindToCheckpoint", id: row.cpId });
    });
    block.appendChild(undo);
  }
  return block;
};

function buildRowEl(row) {
  const wrap = document.createElement("div");
  wrap.className = `row row-${row.kind}`;
  wrap.dataset.key = row.key;

  switch (row.kind) {
    case "user": {
      wrap.appendChild(buildUserBlockEl(row));
      // ★ 多模态：随行缩略图（实时回显与历史回放同构；dataURL 直出，CSP img-src data: 已放行）
      const atts = Array.isArray(row.attachments) ? row.attachments : [];
      if (atts.length) {
        const box = document.createElement("div");
        box.className = "user-attachments";
        for (const a of atts) {
          const img = document.createElement("img");
          img.className = "attach-thumb";
          img.src = String(a.dataUrl || "");
          img.alt = String(a.name || S.rwImage);
          img.title = String(a.name || S.rwImage);
          box.appendChild(img);
        }
        wrap.appendChild(box);
      }
      // ★ 选区折叠块（与缩略图同为行级）：有 sel 字段才渲染（回放反解与实时同构）
      if (row.sel && row.sel.label) wrap.appendChild(buildUserSelEl(row.sel));
      break;
    }
    case "assistant": {
      // ★ 正文自然流内联（对标终端风/CC）：不折叠头、不点击放大——长文就地读，选词复制零干扰。
      // ★ 消息级复制 ⧉ float 在正文右上（首行右侧让位）——旧版绝对定位悬在首行上会压字
      //   （2026-12-17 反馈截图实锤）；float 占位恒定，hover 显形无位移，正文永不被盖。
      //   流式中不挂，收尾 rebuildRow 后自然生效。
      const copyBtn = row.streaming ? "" : `<button type="button" class="msg-copy" title="${S.rwCopyMsg}">⧉</button>`;
      wrap.innerHTML = `<div class="assistant-body">${copyBtn}${mdToHtml(row.text, { streaming: row.streaming })}${row.streaming ? '<span class="cursor">▊</span>' : ""}</div>`;
      wrap.querySelector(".msg-copy")?.addEventListener("click", (e) => {
        e.stopPropagation();
        flashCopied(e.currentTarget, copyText(row.text || ""));
      });
      break;
    }
    case "thinking": {
      const lines = (row.text || "").split("\n").length;
      if (row.expanded) {
        wrap.classList.add("expanded");
        const dur = row.durationMs ?? (row.startedAt ? Date.now() - row.startedAt : 0);
        wrap.innerHTML =
          `<div class="think-head"><span class="think-caret">▾</span><span class="think-head-label">Thought for ${Math.round(dur / 1000)}s</span></div>` +
          `<div class="think-body">${escapeHtml(row.text)}</div>`;
      } else if (row.streaming) {
        const elapsed = row.startedAt ? Math.max(0, Math.round((Date.now() - row.startedAt) / 1000)) : 0;
        wrap.innerHTML = `<div class="think-head"><span class="think-caret">›</span><span class="think-head-label">Thinking... ${elapsed}s</span></div>`;
      } else if (row.durationMs != null) {
        wrap.innerHTML = `<div class="think-head"><span class="think-caret">›</span><span class="think-head-label">Thought for ${Math.round(row.durationMs / 1000)}s</span></div>`;
      } else {
        wrap.innerHTML = `<div class="think-head"><span class="think-caret">›</span><span class="think-head-label">${S.rwThoughts(lines)}</span></div>`;
      }
      wrap.querySelector(".think-head")?.addEventListener("click", () => {
        row.expanded = !row.expanded;
        rebuildRow(row);
      });
      break;
    }
case "tool": {
      const level = toolLevel(row.toolName);
      const running = row.status === "running";
      const statusIcon = running ? "" : row.ok ? "✓" : "✗";
      const statusCls = running ? "run" : row.ok ? "ok" : "fail";
      // 运行中徽标：codicon 自转 spinner + 已耗时（秒数由全局 1s ticker 只改 textContent，零整行重渲染）
      const runningBadge = running
        ? `<span class="tool-status run"><span class="codicon codicon-loading codicon-modifier-spin"></span><span class="t-elapsed" data-s="${row.startedAt || ""}"></span></span>`
        : "";
      const head = `<span class="tool-icon lvl-${level}">⏺</span><span class="tool-name lvl-${level}">${escapeHtml(row.toolName)}</span>` +
        (statusIcon ? `<span class="tool-status ${statusCls}">${statusIcon}${!running && row.durationMs != null ? " " + fmtSecs(row.durationMs) : ""}</span>` : runningBadge);
      // ★ 一体化终端卡（方案 A，2026-12-17 用户拍板）：IN+OUT 合进一张卡、中缝 hairline 分隔，
      //   标签竖排在卡内左列、复制钮各段右上角（hover 显形）。全文进 DOM、钳高纯 CSS
      //   （底缘渐隐示意「还有更多」），点击段面就地展开——不弹窗；复制钮只复制本段全文。
      let body = "";
      const inv = formatInvocation(row.toolName, row.args);
      let outText = "";
      if (running) {
        outText = row.progress ? (String(row.progress).replace(/\r/g, "").split("\n").map((s) => s.trim()).filter(Boolean).pop() || "") : "";
      } else if (row.status === "done" && row.result != null && String(row.result).trim()) {
        outText = String(row.result);
      }
      if (inv || outText) body += buildToolCard(row, inv, outText, running);
      // ★ 编辑类工具：args → 左右对比 diff（纯 UI 计算，回放同样可看）；host 有修改前快照时附「打开对比」按钮
      if (!running && row.ok && EDIT_TOOL_NAMES.includes(row.toolName)) {
        const diffHtml = buildDiffHtml(row.toolName, row.args);
        if (diffHtml) body += diffHtml;
        if (diffHtml && row.diffReady && row.toolCallId) {
          body += `<button class="diff-open-btn" title="${S.rwOpenDiffTitle}">${S.rwOpenDiff}</button>`;
        }
      }
      wrap.innerHTML = `<div class="tool-head">${head}</div>${body}`;
      // 钳高段点击=就地展开/收起（选中文本视为复制不触发）；open 态记在 row 上，rebuildRow 不丢。
      // pill 文字/定位类随态同步（展开=⌃收起 随流，钳高=⋯展开 居中悬浮）——状态必须看得见。
      wrap.querySelectorAll(".tool-sec.clamped").forEach((sec) => {
        sec.addEventListener("click", () => {
          if (window.getSelection()?.toString()) return;
          if (sec.classList.contains("in")) row.inOpen = !row.inOpen;
          else row.outOpen = !row.outOpen;
          sec.classList.toggle("open");
          const pill = sec.querySelector(".sec-toggle");
          if (pill) {
            pill.textContent = sec.classList.contains("open") ? S.rwIOLessPill : S.rwIOMore;
            pill.classList.toggle("more", !sec.classList.contains("open"));
          }
        });
      });
      // 段级复制钮：只复制本段全文（sec-body 恒为全文，钳高只是视觉）
      wrap.querySelectorAll(".sec-copy").forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          flashCopied(btn, copyText(btn.closest(".tool-sec")?.querySelector(".sec-body")?.textContent ?? ""));
        });
      });
      wrap.querySelector(".diff-open-btn")?.addEventListener("click", (e) => {
        e.stopPropagation();
        vscode.postMessage({ type: "openDiff", toolCallId: row.toolCallId });
      });
      break;
    }
    case "turnHeader": {
      const caret = row.collapsed ? "▸" : "▾";
      const summaryHtml = row.collapsed && row.summary ? ` <span class="turn-summary">${escapeHtml(row.summary)}</span>` : "";
      wrap.innerHTML = `<div class="turn-head"><span class="turn-caret">${caret}</span><span class="turn-seq">${S.rwTurn(row.seq)}</span>${summaryHtml}</div>`;
      wrap.querySelector(".turn-head")?.addEventListener("click", () => toggleTurn(row.seq));
      break;
    }
    case "meta": {
wrap.innerHTML = `<div class="meta-line">${escapeHtml(row.text)}</div>`;
break;
}
case "info":
      wrap.innerHTML = `<div class="info-line">› ${escapeHtml(row.text)}</div>`;
      break;
    case "compact": {
      // 压缩行：附归档摘要时可点击展开/收起（Show more），直接 DOM 切换不走整行重绘
      const caret = row.summary ? ' <span class="compact-caret">▸</span>' : "";
      const pre = row.summary ? `<pre class="compact-summary" style="display:${row.expanded ? "block" : "none"}">${escapeHtml(row.summary)}</pre>` : "";
      wrap.innerHTML = `<div class="compact-line${row.summary ? " expandable" : ""}"${row.summary ? ` title="${S.rwCompactTitle}"` : ""}>${escapeHtml(row.text)}${caret}</div>${pre}`;
      if (row.summary) {
        wrap.querySelector(".compact-line")?.addEventListener("click", () => {
          row.expanded = !row.expanded;
          const box = wrap.querySelector(".compact-summary");
          const c = wrap.querySelector(".compact-caret");
          if (box) box.style.display = row.expanded ? "block" : "none";
          if (c) c.textContent = row.expanded ? "▾" : "▸";
        });
      }
      break;
    }
    case "system":
      wrap.innerHTML = `<div class="system-line">! ${escapeHtml(row.text)}</div>`;
      break;
    default:
      break;
  }
  return wrap;
}

function toolLevel(name) {
  // 视觉层级：危险/变更/安全 —— 与 core 的 safetyLevel 对齐（本地启发式）
  if (/delete|rm\b|run_command|run_in_background/.test(name)) return "danger";
  if (/edit|write|create|move|git_commit|undo_restore|stop_background/.test(name)) return "mutation";
  return "safe";
}

// ★ 调用原文（IN 卡正文）：命令类=命令全文；编辑类=路径+处数（内容看下方 diff 卡，不重复）；
//   其余=关键参数逐行 `k: v`（常用键优先，超长值截断）。复制钮取 io-body textContent——看到什么复制什么。
const INV_KEYS = ["command", "cmd", "path", "file_path", "filePath", "pattern", "query", "url", "name"];
const safeJson = (v) => { try { return JSON.stringify(v); } catch { return String(v); } };
function formatInvocation(toolName, args) {
  if (args == null || args === "") return "";
  if (typeof args !== "object") return String(args);
  if (EDIT_TOOL_NAMES.includes(toolName)) {
    const p = String(args.path ?? args.file_path ?? args.filePath ?? "");
    const n = Array.isArray(args.edits) ? args.edits.length : args.old_str ? 1 : 0;
    return [p, n > 1 ? `edits: ${n}` : ""].filter(Boolean).join("\n");
  }
  const cmd = args.command ?? args.cmd;
  if (typeof cmd === "string" && cmd) return cmd;
  const lines = [];
  const push = (k, v) => {
    if (v == null || v === "") return;
    lines.push(`${k}: ${truncate(typeof v === "string" ? v : safeJson(v), 200)}`);
  };
  for (const k of INV_KEYS) push(k, args[k]);
  for (const k of Object.keys(args).sort()) if (!INV_KEYS.includes(k)) push(k, args[k]);
  return lines.join("\n");
}

// ★ 一体化终端卡骨架（方案 A）：.tool-card 内含 IN/OUT 两段（.tool-sec，hairline 分隔）。
//   每段=左列标签 + 右上角复制钮 + 正文 pre；全文进 DOM，超阈值才挂 .clamped
//   （渐隐条 + 展开 pill + 点击就地展开），短内容无交互负担。
//   IN/OUT 阈值统一 {3 行, 160 字符}（2026-12-17 用户拍板「两边一致」）：旧 IN 阈值 14 行/1400
//   漏掉中等长度命令（用户截图实锤：~10 行命令整卡直出无 pill），收齐后基本全量钳 3 行。
const IO_CLAMP = { lines: 3, chars: 160 };
const ioClampable = (t) => t.split("\n").length > IO_CLAMP.lines || t.length > IO_CLAMP.chars;
const fmtSecs = (ms) => {
  const s = Math.max(0, ms / 1000);
  return s >= 10 ? `${Math.round(s)}s` : `${Math.round(s * 10) / 10}s`;
};
function buildToolSec(kind, text, open, tone) {
  const clamp = ioClampable(text);
  const cls = `tool-sec ${kind}${tone ? ` ${tone}` : ""}${clamp ? " clamped" : ""}${clamp && open ? " open" : ""}`;
  const title = clamp ? ` title="${S.rwIOExpand}"` : "";
  const copyTitle = kind === "in" ? S.rwCopyIn : S.rwCopyOut;
  // 展开态可见化（2026-12-17 用户反馈「越窄越高」误触展开后无从辨认）：钳高段渐隐区常驻「⋯ 展开」钮，
  // 展开后末尾常驻「⌃ 收起」钮——状态看得见、点按钮即切，点卡面切换仍保留（按钮只是显式入口）。
  const togglePill = clamp
    ? (open
      ? `<button type="button" class="sec-toggle">${S.rwIOLessPill}</button>`
      : `<button type="button" class="sec-toggle more">${S.rwIOMore}</button>`)
    : "";
  return `<div class="${cls}"${title}>` +
    `<span class="sec-label">${kind.toUpperCase()}</span>` +
    `<button type="button" class="sec-copy" title="${copyTitle}">⧉</button>` +
    `<pre class="sec-body">${escapeHtml(text)}</pre>` +
    (clamp ? `<div class="sec-fade"></div>` : "") +
    togglePill +
    `</div>`;
}
function buildToolCard(row, inv, outText, running) {
  let secs = "";
  if (inv) secs += buildToolSec("in", inv, row.inOpen, "");
  if (outText) secs += buildToolSec("out", outText, row.outOpen, running ? "run" : row.ok ? "ok" : "fail");
  return `<div class="tool-card">${secs}</div>`;
}

function rebuildRow(row) {
  const el = messagesEl().querySelector(`[data-key="${CSS.escape(row.key)}"]`);
  if (el) {
    const fresh = buildRowEl(row);
    el.replaceWith(fresh);
  }
  ensurePinHolder(row); // 钉卡克隆随行重灌（ts/检查点等变更同步进卡片）
}

/** 思考行流式增量就地刷新（不整行重建）：flush 每 60ms 一次 rebuildRow 会整块换 DOM，
 *  重播 .row-thinking.expanded .think-body 的 thinkIn 入场动画（opacity 0→1 + 下移）并丢选区
 *  → 展开思考块时持续闪屏（2026-12-28 用户反馈）。对齐 assistant 分支的定点更新：只改
 *  正文 textContent 与头行 label；行元素缺失（异常态）才退回整行重建。
 *  展开/收起点击仍走 rebuildRow——一次性重建，thinkIn 只在首次展开时播一次。 */
function patchThinkingRow(row) {
  const el = messagesEl().querySelector(`[data-key="${CSS.escape(row.key)}"]`);
  if (!el) {
    rebuildRow(row);
    return;
  }
  const body = el.querySelector(".think-body");
  if (body) body.textContent = row.text || "";
  const label = el.querySelector(".think-head-label");
  if (label) {
    if (row.expanded) {
      const dur = row.durationMs ?? (row.startedAt ? Date.now() - row.startedAt : 0);
      label.textContent = `Thought for ${Math.round(dur / 1000)}s`;
    } else if (row.streaming) {
      const elapsed = row.startedAt ? Math.max(0, Math.round((Date.now() - row.startedAt) / 1000)) : 0;
      label.textContent = `Thinking... ${elapsed}s`;
    }
  }
}

// ★ 钉卡占位（零布局占位设计见 syncStuckRows 注）：每个 user 行前挂 height:0 的 sticky 占位，
//   卡片=行内 .user-block 克隆（时间行+气泡+展开 pill+↺ 徽标，与真行同一构建器保证同源）。
//   占位恒紧贴其行（adjacency 在重建/插入两路都保持），钉住判定由 syncStuckRows 按行顶测。
const ensurePinHolder = (row) => {
  if (row.kind !== "user") return;
  const el = messagesEl().querySelector(`[data-key="${CSS.escape(row.key)}"]`);
  if (!el) return;
  let holder = messagesEl().querySelector(`[data-pin-for="${CSS.escape(String(row.key))}"]`);
  if (holder && holder.nextElementSibling !== el) holder.remove(); // 邻接被破坏（不应发生）：弃旧重建防孤儿卡错钉
  if (!holder || !holder.isConnected) {
    holder = document.createElement("div");
    holder.className = "pin-holder row-user"; // 携带 row-user：整套卡片视觉规则（渐隐/垫板/钳高）原样复用
    holder.dataset.pinFor = String(row.key);
    el.before(holder);
  }
  holder.replaceChildren(buildUserBlockEl(row, true));
  // 归属 turn 已折叠 → 卡随行隐藏（appendRow 折叠续写与 toggleTurn 展开收起两路都经此对齐）
  holder.style.display = el.style.display === "none" ? "none" : "";
};

// ★ 开启新一轮对话 turn：插可折叠头（seq + user 摘要），后续行归入此 turn。
//   由 appendRow 在 user 行入栈时统一调用——覆盖实时 / 回放 / 所有 row 入口，无需各入口重复处理。
function beginUserTurn(text) {
  state.roundSeq = (state.roundSeq || 0) + 1;
  state.currentTurn = state.roundSeq;
  const header = { key: nextKey(), kind: "turnHeader", seq: state.roundSeq, turn: state.roundSeq, summary: truncate(text || "", 50), collapsed: false };
  state.turnHeaderBySeq.set(state.roundSeq, header);
  appendRow(header); // turnHeader.kind !== "user"，不会递归触发
}

// ★ 折叠/展开某 turn：切换该 turn 下所有非头行的 display（user 消息 + agent 工具/思考/回复/info 全收起）。
function toggleTurn(seq) {
  const header = state.turnHeaderBySeq.get(seq);
  if (!header) return;
  const stick = stickNow(); // ★ 先测后改：展开会成批显行，改完再测会被新增高度关死门禁
  header.collapsed = !header.collapsed;
  rebuildRow(header);
  const hide = header.collapsed;
  for (const k of state.order) {
    const r = state.rowMap.get(k);
    if (r && r.turn === seq && r.kind !== "turnHeader") {
      const el = messagesEl().querySelector(`[data-key="${CSS.escape(k)}"]`);
      if (el) {
        el.style.display = hide ? "none" : "";
        // user 行的钉卡占位随行同步显隐（折叠的 turn 滚过顶端时不许钉卡探出来）
        const holder = messagesEl().querySelector(`[data-pin-for="${CSS.escape(k)}"]`);
        if (holder) holder.style.display = el.style.display;
      }
    }
  }
  if (!hide) stickTo(stick);
}

// ———————— 历史回放：尾段先渲染 + backlog 懒补挂（规划逻辑见 replayPlan.js） ————————
// 对标 CC「进面板就是最新内容」：回放行先缓冲（events.js 的 replayStart/replayDone 之间），replayDone 一次
//   成型——只挂尾段并落底，更早的行留在 state.backlog，滚到顶部再分批往前补挂。
const REPLAY_TAIL_ROWS = 120; // 尾段行数目标（软）
const REPLAY_TAIL_MAX_ROWS = 400; // 最后一轮单独超目标时的硬顶
const BACKLOG_CHUNK_ROWS = 80; // 往上滚时每批补挂的行数
const BACKLOG_TRIGGER_PX = 240; // 距顶多少像素内触发补挂

/** replayDone：缓冲的回放行一次成型（尾段入 DOM）→ 退出回放态 → 等一帧布局落底。
 *  尾段不足两屏时继续从 backlog 补挂再落底（短屏会话不至于顶着一截空白；补挂会平移 scrollTop，故末尾重新落底）。 */
function finishReplay(rows) {
  appendReplay(rows);
  state.replaying = false;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const el = messagesEl();
    for (let guard = 0; state.backlog.length && el.scrollHeight < el.clientHeight * 2 && guard < 50; guard++) {
      prependBacklogChunk();
    }
    scrollToBottom(true);
  }));
}

/** 回放行规划：离线编轮（轮头入 state.turnHeaderBySeq，含 backlog 里的——补挂时才查得到折叠态）→ 尾段上栈。 */
function appendReplay(rows) {
  const plan = planReplay(rows, { nextKey, summarize: truncate, target: REPLAY_TAIL_ROWS, max: REPLAY_TAIL_MAX_ROWS });
  state.roundSeq = plan.turns;
  state.currentTurn = plan.turns;
  for (const r of plan.ordered) if (r.kind === "turnHeader") state.turnHeaderBySeq.set(r.seq, r);
  state.backlog = plan.ordered.slice(0, plan.start);
  for (const row of plan.ordered.slice(plan.start)) appendRow(row);
  updateHistoryMore();
}

/** 消息流里首个已渲染行的最前元素（user 行则是其钉卡占位）——backlog 补挂一律插在它前面。 */
function topAnchor() {
  const first = state.order.length ? state.rowMap.get(state.order[0]) : null;
  const rowEl = first ? messagesEl().querySelector(`[data-key="${CSS.escape(String(first.key))}"]`) : null;
  if (!rowEl) return null;
  const prev = rowEl.previousElementSibling;
  return prev && prev.classList.contains("pin-holder") ? prev : rowEl;
}

/** 从 backlog 末尾取一批（离已渲染顶部最近的行）插到消息流最前，滚动位置同步平移（视口里的内容不动）。 */
function prependBacklogChunk() {
  const el = messagesEl();
  if (!state.backlog.length || !el) return;
  let anchor = topAnchor();
  if (!anchor) {
    // 无已渲染行（短屏会话 / 清理竞态）：退到「上方还有更早消息」提示行作锚——backlog 非空时必有它
    updateHistoryMore();
    anchor = messagesEl().querySelector(".history-more");
  }
  // 仍无锚（消息区被清空的竞态）就放弃本次补挂：backlog 原样留着，下次滚动再来。
  //   绝不能像旧实现那样 forEach(appendRow) 兜底——appendRow 追加到末尾，会把时间线整段写倒。
  if (!anchor) return;
  const from = Math.max(0, state.backlog.length - BACKLOG_CHUNK_ROWS);
  const chunk = state.backlog.slice(from);
  state.backlog = state.backlog.slice(0, from);
  // ★ 关浏览器滚动锚定 + 手动平移：锚定调整在「同帧有程序化滚动」等情形被抑制，是否生效取决于帧内时序，
  //   不可依赖；关掉后高度差全归我们补，视口内容恒不动。
  const prevAnchorStyle = el.style.overflowAnchor;
  el.style.overflowAnchor = "none";
  const prevHeight = el.scrollHeight;
  const keys = [];
  for (const row of chunk) {
    state.rowMap.set(row.key, row);
    keys.push(row.key);
    const wrap = buildRowEl(row);
    // 归属轮已折叠 → 补挂的行同样隐藏（与 appendRow 的折叠续写一致）
    if (state.turnHeaderBySeq.get(row.turn)?.collapsed) wrap.style.display = "none";
    el.insertBefore(wrap, anchor); // 逐行插在锚前保持顺序；ensurePinHolder 把钉卡占位紧贴到行前
    ensurePinHolder(row);
  }
  state.order = [...keys, ...state.order];
  el.scrollTop += el.scrollHeight - prevHeight;
  el.style.overflowAnchor = prevAnchorStyle;
  updateHistoryMore();
}

/** 「上方还有更早的消息」提示行：backlog 非空时常驻消息流最前（点击=立即补挂；滚到顶部也自动补挂）。
 *  没有它，尾段顶部看着就像对话开头——用户无从知道上面还有历史。 */
function updateHistoryMore() {
  const host = messagesEl();
  let el = host.querySelector(".history-more");
  if (!state.backlog.length) { if (el) el.remove(); return; }
  if (!el) {
    el = document.createElement("div");
    el.className = "history-more";
    el.addEventListener("click", () => prependBacklogChunk());
    host.prepend(el);
  }
  el.textContent = S.rwHistoryMore(state.backlog.length);
}

// ———————— CC 风格思考动画行（对标「✳ Creating...」）————————
// 常驻消息流末尾的动画行：busy 期间显示在最后一条消息下方（内容区里，非输入框上方），
// 工具执行 / API 等待等「无动静」间隙也有可见生命感。appendRow 一律插到它之前，保证它恒为末行。
let thinkRowEl = null;

const ensureThinkRow = () => {
  if (thinkRowEl?.isConnected) return thinkRowEl;
  thinkRowEl = document.createElement("div");
  thinkRowEl.className = "row row-think busy-think";
  thinkRowEl.id = "busy-think";
  thinkRowEl.hidden = true;
  thinkRowEl.innerHTML = `<span class="think-glyph">✳&#xFE0E;</span><span id="think-verb">${S.thinkVerbs[0]}</span><span class="think-ellipsis">…</span>`;
  messagesEl().appendChild(thinkRowEl);
  return thinkRowEl;
};

function setThinkVisible(on) {
  const el = ensureThinkRow();
  if (!!on === !el.hidden) return;
  const stick = stickNow(); // ★ 先测后改：显示思考行也增高
  el.hidden = !on;
  if (on) stickTo(stick); // 用户贴底时才跟随落底，不抢滚动位置
}

function appendRow(row) {
  // ★ 先测后改（贴底跟随的门禁必须在变更前测：插行后距底距离被新行自身撑高，后测会把
  //   「正在跟随」误判成「已离开」而自锁，流式期间永不自愈只能手动滚）。
  //   user 行 = 用户主动发言：发送即视为「要跟随最新内容」（对标 CC 发送即落底），不受视口位置影响。
  const stick = row.kind === "user" ? !state.replaying : stickNow();
  // user 行 = turn 边界：先开新 turn（插折叠头），统一覆盖所有 row 入口。
  //   例外：回放尾段行已由 planReplay 离线编好轮（折叠头自带上栈）——带 turn 入栈的 user 行不再开新轮。
  if (row.kind === "user" && row.turn == null) beginUserTurn(row.text);
  if (row.turn == null) row.turn = state.currentTurn;
  state.order.push(row.key);
  state.rowMap.set(row.key, row);
  const wrap = buildRowEl(row);
  wrap.classList.add("row-enter");
  // 归属 turn 已折叠 → 新行也隐藏（流式新行尊重已有折叠状态）
  if (row.kind !== "turnHeader" && row.turn != null && state.turnHeaderBySeq.get(row.turn)?.collapsed) {
    wrap.style.display = "none";
  }
  messagesEl().insertBefore(wrap, thinkRowEl?.isConnected ? thinkRowEl : null); // 思考行存在则插它前面（恒为末行）
  ensurePinHolder(row); // user 行挂钉卡占位（其他 kind 直接返回）
  stickTo(stick); // 回放中不逐条跟随（stickNow/stick 均含回放抑制），replayDone 统一落底
  updateEmptyState();
}

function updateRow(key, patch) {
  const row = state.rowMap.get(key);
  if (!row) return;
  const stick = stickNow(); // ★ 先测后改：rebuildRow 整行替换
  Object.assign(row, patch);
  rebuildRow(row);
  stickTo(stick);
}

/** 整行删除（state 与 DOM 同步清理）：压缩进度瞬态行收敛删除等瞬态行生命周期用。 */
function removeRow(key) {
  if (key == null || !state.rowMap.has(key)) return;
  state.rowMap.delete(key);
  state.order = state.order.filter((k) => k !== key);
  messagesEl().querySelector(`[data-key="${CSS.escape(String(key))}"]`)?.remove();
  messagesEl().querySelector(`[data-pin-for="${CSS.escape(String(key))}"]`)?.remove(); // 钉卡占位随行清理，防孤儿卡
  updateEmptyState();
}

// ———————— 流式缓冲（text/thinking/progress）与节流 flush ————————
// 缓冲本体模块内私有；事件侧（events.js）经下方 appendXxx/setProgress/resetStreams 操作——
// 缓冲只被 flush 消费，跨模块只暴露动作、不暴露变量（防止绕过节流直接改缓冲）。
const FLUSH_MS = 60;
let textBuf = "";
let thinkBuf = "";
let progressBuf = null;
let flushTimer = null;

/** text.delta 事件侧入栈（rAF 节流 flush 消费）。 */
export const appendTextDelta = (t) => { textBuf += t; };
/** thinking.delta 事件侧入栈。 */
export const appendThinkDelta = (t) => { thinkBuf += t; };
/** tool.progress 事件侧入栈（单槽，后到覆盖）。 */
export const setProgress = (key, msg) => { progressBuf = { key, msg }; };
/** 流式 stall 重试前：丢弃已累积的部分正文/思考并清空对应行视图（避免重试后重复显示）。 */
export function resetStreams() {
  textBuf = "";
  thinkBuf = "";
  if (state.currentAssistant != null) {
    const row = state.rowMap.get(state.currentAssistant);
    if (row) {
      row.text = "";
      const el = messagesEl().querySelector(`[data-key="${CSS.escape(row.key)}"] .assistant-body`);
      if (el) el.innerHTML = '<span class="cursor">▊</span>';
    }
  }
  if (state.currentThinking != null) {
    const trow = state.rowMap.get(state.currentThinking);
    if (trow) {
      trow.text = "";
      const body = messagesEl().querySelector(`[data-key="${CSS.escape(trow.key)}"] .think-body`);
      if (body) body.textContent = "";
    }
  }
}

function closeStreaming() {
  flush();
  if (state.currentAssistant != null) {
    updateRow(state.currentAssistant, { streaming: false });
    state.currentAssistant = null;
  }
  if (state.currentThinking != null) {
    const row = state.rowMap.get(state.currentThinking);
    if (row) updateRow(state.currentThinking, { streaming: false, expanded: false, durationMs: row.startedAt ? Date.now() - row.startedAt : 0 });
    state.currentThinking = null;
  }
}

function ensureAssistantRow() {
  if (state.currentAssistant != null) return;
  closeThinking();
  const row = { key: nextKey(), kind: "assistant", text: "", streaming: true };
  state.currentAssistant = row.key;
  appendRow(row);
}

function closeThinking() {
  if (state.currentThinking != null) {
    const row = state.rowMap.get(state.currentThinking);
    if (row) updateRow(state.currentThinking, { streaming: false, durationMs: row.startedAt ? Date.now() - row.startedAt : 0 });
    state.currentThinking = null;
  }
}

function ensureThinkingRow() {
  if (state.currentThinking != null) return;
  const row = { key: nextKey(), kind: "thinking", text: "", streaming: true, expanded: false, startedAt: Date.now() };
  state.currentThinking = row.key;
  appendRow(row);
}

// 流式节流 flush
function scheduleFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flush();
  }, FLUSH_MS);
}

function flush() {
  // ★ 整帧增量一次度量（先测后改）：流式里单帧可能长出一大块（整段代码/表格），改完再测会被
  //   本帧新增高度关死门禁、后续增量全被跳过；变更前测一次，末尾统一瞬时落底。
  const stick = stickNow();
  const t = textBuf;
  textBuf = "";
  const th = thinkBuf;
  thinkBuf = "";
  const pp = progressBuf;
  progressBuf = null;
  if (t && state.currentAssistant != null) {
    const row = state.rowMap.get(state.currentAssistant);
    if (row) {
      row.text += t;
      const el = messagesEl().querySelector(`[data-key="${CSS.escape(row.key)}"] .assistant-body`);
      if (el) el.innerHTML = mdToHtml(row.text, { streaming: true }) + '<span class="cursor">▊</span>';
    }
  }
  if (th && state.currentThinking != null) {
    const row = state.rowMap.get(state.currentThinking);
    if (row) {
      row.text += th;
      patchThinkingRow(row);
    }
  }
  stickTo(stick);
  if (pp && pp.key) updateRow(pp.key, { progress: pp.msg });
}

function addInfo(text) {
  const row = { key: nextKey(), kind: "info", text };
  // 回放进行中（如 host 回放收尾的「已载入会话」提示）：进缓冲跟随回放顺序，别抢在缓冲行前面上屏
  if (state.replayBuf) {
    state.replayBuf.rows.push(row);
    state.replayBuf.byKey.set(row.key, row);
    return;
  }
  appendRow(row);
}

// ★ 图片预览 chip：上传后在 composer 输入框上方显示缩略图（#16-⑤，2026-12-22 改版：去文件名 span，
//   只留缩略图 + hover × 删除——对标 CC 贴图 chip；文件名仍在 img.title 悬浮可见）（data URL，CSP img-src data: 已放行）
//   待发送附件一律可移除（点 ×）；× 只在 hover chip 时显形防误触。引用/选区 chip 同容器不同类，不受影响。
function appendImagePreview(dataUrl, name, removable) {
  const box = $("#composer-attachments");
  if (!box) return;
  const chip = document.createElement("div");
  chip.className = "attach-chip attach-img-chip";
  const img = document.createElement("img");
  img.src = dataUrl;
  img.alt = name;
  img.title = name;   // 文件名悬浮可见（不占版面）
  chip.appendChild(img);
  if (removable) {
    const btn = document.createElement("button");
    btn.className = "attach-remove";
    btn.title = S.rwRemoveImg;
    btn.innerHTML = '<span class="codicon codicon-close"></span>';
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      state.pendingImages = state.pendingImages.filter((p) => !(p.dataUrl === dataUrl && p.name === name));
      chip.remove();
    });
    chip.appendChild(btn);
  }
  box.appendChild(chip);
}

/** 清空待发送贴图（vision 模式）：chip DOM + 待发数组一并重置（新会话/发送成功后调用）。
 *  ★ 只清图片 chip：引用 chip（.ref-chip，B1 @ 引用）与贴图同住 #composer-attachments，
 *    整箱 innerHTML="" 会把引用也抹掉而 pendingRefs 还在——错配。 */
function clearPendingImages() {
  state.pendingImages = [];
  const box = $("#composer-attachments");
  if (box) box.querySelectorAll(".attach-chip:not(.ref-chip)").forEach((c) => c.remove());
}

// ★ 文件引用 chip（B1 @ 引用 / B2 大文件自动转引用）：与贴图 chip 同排（#composer-attachments）、
//   同 × 移除交互；submit 时引用以路径清单并入消息文本（core 不动，模型按需 read_file）。
function appendRefChip(refPath) {
  const box = $("#composer-attachments");
  if (!box) return;
  const chip = document.createElement("div");
  chip.className = "attach-chip ref-chip";
  chip.title = refPath; // 路径可能椭圆截断，悬浮看全名
  const ic = document.createElement("span");
  ic.className = "codicon codicon-file";
  const span = document.createElement("span");
  span.textContent = refPath;
  chip.appendChild(ic);
  chip.appendChild(span);
  const btn = document.createElement("button");
  btn.className = "attach-remove";
  btn.title = S.rwRemoveRef;
  btn.innerHTML = '<span class="codicon codicon-close"></span>';
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    state.pendingRefs = (state.pendingRefs || []).filter((r) => r.path !== refPath);
    chip.remove();
  });
  chip.appendChild(btn);
  box.appendChild(chip);
}

/** 清空待发送引用：chip DOM + 待发数组一并重置（新会话/发送成功后调用）。 */
function clearPendingRefs() {
  state.pendingRefs = [];
  const box = $("#composer-attachments");
  if (box) box.querySelectorAll(".ref-chip").forEach((c) => c.remove());
}

// ★ 选区注入 chip（对标 CC ide_selection）：与贴图/引用 chip 同排（#composer-attachments）。
//   host 推送快照（selectionChanged）→ 存 state.pendingSel 并渲染；× 只清 webview 侧
//   （host 下次选区变化才重推）；发送即消费（composer doSend），不做 live 跟随重发。
function removePendingSelChip() {
  const box = $("#composer-attachments");
  if (box) box.querySelectorAll(".sel-chip").forEach((c) => c.remove());
}

function renderPendingSel() {
  removePendingSelChip();
  const sel = state.pendingSel;
  if (!sel || !sel.label) return;
  const box = $("#composer-attachments");
  if (!box) return;
  const chip = document.createElement("div");
  chip.className = "attach-chip sel-chip";
  chip.title = S.cpSelTitle;
  const ic = document.createElement("span");
  ic.className = "codicon codicon-code";
  const span = document.createElement("span");
  span.textContent = sel.label;
  chip.appendChild(ic);
  chip.appendChild(span);
  const btn = document.createElement("button");
  btn.className = "attach-remove";
  btn.title = S.rwRemoveSel;
  btn.innerHTML = '<span class="codicon codicon-close"></span>';
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    state.pendingSel = null;
    chip.remove();
  });
  chip.appendChild(btn);
  box.appendChild(chip);
}

// ★ 消息行内的选区折叠块（对标 CC「Selected code: file#L22-23 ⌄」）：summary=标签，展开看选区原文。
//   实时行与回放行同构（行文本都是用户原文——标签块只进模型可见正文，host 侧拼接/回放侧反解）。
function buildUserSelEl(sel) {
  const det = document.createElement("details");
  det.className = "user-sel";
  const sum = document.createElement("summary");
  sum.title = S.rwSelTitle;
  const ic = document.createElement("span");
  ic.className = "codicon codicon-code";
  const label = document.createElement("span");
  label.textContent = sel.label;
  sum.appendChild(ic);
  sum.appendChild(label);
  const pre = document.createElement("pre");
  pre.textContent = String(sel.text ?? "");
  det.appendChild(sum);
  det.appendChild(pre);
  return det;
}

function clearMessages() {
  closeStreaming();
  state.order = [];
  state.rowMap.clear();
  state.toolRowByCallId.clear();
  // ★ 轮次状态随会话重置：杜绝跨会话/回放累积（旧 bug：回放历史会话时 roundSeq 一路累加显示"第20+轮"）
  state.roundSeq = 0;
  state.currentTurn = 0;
  state.turnHeaderBySeq = new Map();
  // ★ 未挂载的更早历史与在途回放缓冲同属会话：一并作废（残留会让下个会话回放后「往上滚」冒出旧会话的行）
  state.backlog = [];
  state.replayBuf = null;
  state.replaying = false;
  messagesEl().innerHTML = "";
  buildEmptyState();
  renderTodos();
updateEmptyState();
}

// ———————— 初始化错误横幅（缺 API Key 等配置问题） ————————
function renderInitError(msg) {
let el = $("#init-error");
if (!msg) {
if (el) el.remove();
return;
}
if (!el) {
el = document.createElement("div");
el.id = "init-error";
messagesEl().parentElement.insertBefore(el, messagesEl());
}
el.textContent = "⚠️ " + msg;
}

// ———————— 任务清单 ————————
function renderTodos() {
  let panel = $("#todos-panel");
  if (!panel) {
    panel = document.createElement("div");
    panel.id = "todos-panel";
    messagesEl().parentElement.insertBefore(panel, messagesEl());
  }
  if (!state.showTodos || state.todos.length === 0) {
    panel.style.display = "none";
    return;
  }
  panel.style.display = "";
  panel.innerHTML =
    `<div class="todos-title">${S.rwTodos}</div>` +
    state.todos
      .map((t) => {
        const mark = t.status === "completed" ? "✓" : t.status === "in_progress" ? "◉" : "☐";
        const cls = t.status === "completed" ? "done" : t.status === "in_progress" ? "active" : "";
        const label = t.status === "in_progress" && t.activeForm ? t.activeForm : t.content;
        return `<div class="todo-item ${cls}"><span class="todo-mark">${mark}</span> ${escapeHtml(label)}</div>`;
      })
      .join("");
}

function buildEmptyState() {
const host = messagesEl();
if ($("#empty-state")) return;
const el = document.createElement("div");
el.id = "empty-state";
el.className = "empty-state";
el.innerHTML = `
<svg width="32" height="32" viewBox="0 0 16 16" fill="#D97706" aria-hidden="true">
<rect x="3" y="0" width="2" height="2"/><rect x="11" y="0" width="2" height="2"/>
<rect x="4" y="2" width="8" height="2"/>
<rect x="2" y="4" width="2" height="2"/><rect x="6" y="4" width="4" height="2"/><rect x="12" y="4" width="2" height="2"/>
<rect x="3" y="6" width="2" height="2"/><rect x="5" y="6" width="2" height="2"/><rect x="9" y="6" width="2" height="2"/><rect x="11" y="6" width="2" height="2"/>
<rect x="4" y="8" width="2" height="2"/><rect x="10" y="8" width="2" height="2"/>
<rect x="3" y="10" width="2" height="2"/><rect x="11" y="10" width="2" height="2"/>
</svg>
<div class="empty-title">DeepSeeker-Code</div>
<div class="empty-sub">You've come to the absolutely right place!</div>`;
host.appendChild(el);
}

function updateEmptyState() {
const el = $("#empty-state");
if (!el) return;
el.style.display = state.order.length > 0 ? "none" : "";
}

export {
  messagesEl, nearBottom, scrollToBottom,
  appendRow, updateRow, rebuildRow, removeRow,
  finishReplay, updateHistoryMore,
  closeStreaming, ensureAssistantRow, closeThinking, ensureThinkingRow,
  scheduleFlush, flush, addInfo,
  appendImagePreview, clearPendingImages, appendRefChip, clearPendingRefs, clearMessages,
  renderPendingSel, removePendingSelChip,
  renderInitError, renderTodos, buildEmptyState, updateEmptyState,
  setThinkVisible,
};
