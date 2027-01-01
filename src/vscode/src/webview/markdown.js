/**
 * @file vscode/src/webview/markdown.js
 * @description 零依赖 markdown/文本渲染工具（从 app.js 拆出，2026-09-16 防腐化拆分）：
 *  escapeHtml / 围栏代码块 + GFM 表格 + 行内规则的 mdToHtml / 摘要截断 truncate。
 *  mdToHtml 产出的代码块自带 .md-copy 按钮（i18n 文案经 strings.js 的 S 取词——本模块唯一的非纯依赖）。
 *  （argHint 已随 2026-12-17 IN/OUT 卡重设计移除——调用展示由 rows.js formatInvocation 接管。）
 */
import { S } from "./strings.js";

export const escapeHtml = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// GFM 表格块解析：表头行（含 |）后紧跟分隔行（只含 |:- 和空白、且必有 - 和 |）时，连同后续数据行整体转 <table>。
// 输出的 table HTML 不含换行，不会被末尾 \n→<br/> 破坏；单元格内的 **加粗**/`行内码` 交给后续行内规则自然带入。
const mdTables = (seg) => {
  const lines = seg.split("\n");
  const isRow = (l) => l.includes("|");
  const isSep = (l) => /^[ \t|:-]+$/.test(l) && l.includes("-") && l.includes("|");
  const cells = (l) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (isRow(lines[i]) && i + 1 < lines.length && isSep(lines[i + 1])) {
      const head = cells(lines[i]);
      const rows = [];
      let j = i + 2;
      while (j < lines.length && isRow(lines[j])) rows.push(cells(lines[j++]));
      out.push(
        "<table><thead><tr>" + head.map((c) => `<th>${c}</th>`).join("") + "</tr></thead><tbody>" +
        rows.map((r) => "<tr>" + r.map((c) => `<td>${c}</td>`).join("") + "</tr>").join("") +
        "</tbody></table>"
      );
      i = j - 1;
      continue;
    }
    out.push(lines[i]);
  }
  return out.join("\n");
};

// 行内/块级 markdown 规则（只作用于围栏外文本）：表格 → 行内码 → 加粗 → 链接 → 标题 → 列表 → 引用
const mdInline = (seg) => {
  let h = mdTables(seg);
  h = h.replace(/`([^`]+)`/g, (_m, c) => `<code>${c}</code>`);
  h = h.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  h = h.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');
  h = h.replace(/(^|\n)\s*#{1,6}\s+([^\n]+)/g, "$1<strong class='md-h'>$2</strong>");
  h = h.replace(/(^|\n)\s*[-*•]\s+/g, "$1<span class='md-bullet'>•</span> ");
  h = h.replace(/(^|\n)\s*(\d+)[.)]\s+/g, "$1<span class='md-bullet'>$2.</span> ");
  h = h.replace(/(^|\n)\s*&gt;\s+/g, "$1<span class='md-quote'>›</span> ");
  return h;
};

// 围栏代码块解析（CommonMark：闭栏反引号数 ≥ 开栏才算闭合）：逐行扫描取代此前的 ```...``` 懒匹配正则——
// 懒匹配撞上块内第一个 ``` 就误收栏，模型用 4+ 反引号包整份可复制文档（内部再嵌 ``` 块）时，
// 一份完整围栏被切成多个 pre + 裸文本散段（截图实锤：交接文档前半进孤块、报错段漏成正文）。
// 未闭合到 EOF 时整段当代码块画到文末（CommonMark 与 CLI MessageBlock.tsx 同构，#28 卡 5 2026-12-31）：
// 闭栏到了自然成形不再翻转；被中止的消息也停在正确的样子（带复制按钮）。旧行为「还原纯文本」会让
// 围栏内内容被行内规则当场画成标题/表格、开栏行被行内码规则劈出裸反引号（会话 eca428a9 截图实锤）。
const mdFences = (seg) => {
  const lines = seg.split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i].match(/^\s*(`{3,})([a-z0-9_-]*)\s*$/);
    if (!open) {
      out.push(lines[i]);
      continue;
    }
    const body = [];
    let close = -1;
    for (let j = i + 1; j < lines.length; j++) {
      const mark = lines[j].match(/^\s*(`{3,})\s*$/);
      if (mark && mark[1].length >= open[1].length) {
        close = j;
        break;
      }
      body.push(lines[j]);
    }
    // 未闭合：与闭合路径同构产出代码块（body 到文末），闭栏到达后渲染结果不变（不翻转）
    out.push(
      `<div class="md-code"><button type="button" class="md-copy" title="${S.rwCopyCode}">⧉</button><pre><code>${body.join("\n").trim()}</code></pre></div>`
    );
    if (close >= 0) i = close;
  }
  return out.join("\n");
};

// 流式未闭合围栏：从头正向逐行扫描，返回「最后一个尚未闭合的开栏行」之前（含该行）的切点下标；
//   无未闭合围栏返回 -1。与 mdFences 的解析规则同构：开栏=整行 ≥3 反引号（可带语言名），
//   闭栏=整行反引号数 ≥ 开栏才闭合；围栏内的行不参与开/闭栏判定（不嵌套、不回溯）。
const openFenceCut = (src) => {
  const lines = src.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    const open = t.match(/^(`{3,})([a-z0-9_-]*)$/);
    if (!open) continue;
    // 命中整行反引号形态：向前找它的闭栏，找不到=未闭合 → 切点打在该行（压住开栏行及其后正文）
    let closed = false;
    let closeAt = -1;
    for (let j = i + 1; j < lines.length; j++) {
      const mark = lines[j].trim().match(/^(`{3,})$/);
      if (mark && mark[1].length >= open[1].length) { closed = true; closeAt = j; break; }
    }
    if (!closed) return i;
    // 已闭合：跳到闭栏行，围栏内的行不参与后续判定（防 "``` 内的 ``` 被当成开栏）
    i = closeAt;
  }
  return -1;
};

// 流式尾巴压行判定：开栏瞬间只流出半截语言名（如 "````ts" 无换行）——该行还处在「正在变成开栏行」
// 的中间态，此时画会出现裸反引号闪现；先不画（保留纯文本），等换行或更多内容到了再画。仅流式生效，
// 收尾重建与非流式渲染不压（row.streaming === false/undefined）。
const isHalfOpenFenceTail = (src) => {
  const last = src.split("\n").pop() ?? "";
  return /^`{2,}[a-z0-9_-]*$/i.test(last.trim()) && last.trim().length < 20;
};

export const mdToHtml = (src, opts = {}) => {
  if (!src) return "";
  // ★ 流式未闭合围栏压住（#28 卡 5「流式压住半截标记」）：开栏行已到、闭栏未到期间，开栏行及其后
  //   已流出的正文一并不画——等闭栏到达整段成形。此前卡 5 落地后流式期每 60ms 整条重渲染：围栏正文
  //   先被行内规则画成普通文字（卡片外），骨架一成形又翻成代码块卡片（卡片里），用户看到「卡片内外
  //   同样内容同步更新、收尾只剩卡片」（2026-12-31 实锤）。
  //   前缀仍走 markdown 规则（递归调自身、不带 streaming）——不得 escapeHtml 整条前缀，那会让已渲染的
  //   标题/粗体/代码块塌成纯转义文本再弹回（整条消息闪一下）。
  if (opts.streaming) {
    const fc = openFenceCut(src);
    if (fc >= 0) return mdToHtml(src.split("\n").slice(0, fc).join("\n"));
  }
  // 流式尾巴：半截开栏行「先不画」——整行从渲染里掐掉（等完整成行再出现），其余照常。
  //   cut 以 \n 结尾（或为空串）→ isHalfOpenFenceTail 不会再命中，无递归风险。
  if (opts.streaming && isHalfOpenFenceTail(src)) {
    const cut = src.slice(0, src.lastIndexOf("\n") + 1);
    return mdToHtml(cut);
  }
  let h = escapeHtml(src);
  // 围栏代码块包一层 .md-code + 右上角复制按钮（点击行为全局委托在 app.js；title 渲染时经 S 取词，/lang 重渲染即跟随）
  h = mdFences(h);
  // 围栏外段落才喂 markdown 规则——围栏内是代码原样（此前列表/标题/引用规则会漏进代码块加 bullet/加粗）；
  // \n→<br/> 同样只喂围栏外：pre 段保留真实换行（pre 自带保留换行语义），复制走 textContent 才是原样代码
  h = h.split(/(<div class="md-code">[\s\S]*?<\/div>)/g)
    .map((seg) => (seg.startsWith('<div class="md-code">') ? seg : mdInline(seg).replace(/\n/g, "<br/>")))
    .join("");
  return h;
};

export const truncate = (s, n) => {
  const t = String(s ?? "").replace(/\s+\n/g, "\n").trim();
  return t.length > n ? t.slice(0, n) + "…" : t;
};
