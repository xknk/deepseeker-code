/**
 * @file vscode/tests/thinking-stream-no-flicker-scan.test.ts
 * @description 守门（2026-12-28 思考过程流式闪屏治理，纯源码扫描）：
 *  展开态思考块流式刷新时持续闪屏——根因是 flush() 的 thinking 分支每 60ms 调 rebuildRow
 *  整行 replaceWith，重建后的 .row-thinking.expanded .think-body 每次都重新触发
 *  style.css 的 thinkIn 入场动画（opacity 0→1 + 下移），60ms 一轮即肉眼闪屏。
 *  三条不变量钉死：
 *   1. flush 的 thinking 分支绝不 rebuildRow（必须走 patchThinkingRow 定点更新）；
 *   2. patchThinkingRow 只改 .think-body 的 textContent 与 .think-head-label 的文本；
 *   3. buildRowEl 的 thinking 分支头行文案必须包在 .think-head-label 里（否则 patch 不到）。
 *
 *  运行：cd src/vscode && node --import tsx --import ../core/tests/ascii-stdout.mjs --test tests/thinking-stream-no-flicker-scan.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const HERE = dirname(fileURLToPath(import.meta.url));
// ★ 换行归一化：Windows CI checkout 常把工作副本转成 CRLF，本文件的正则锚点（`break;\n    }` 等）
//   只认 LF——2026-12-28 CI 首跑实锤（本地 LF 绿、runner CRLF 挂第 3 例），统一折平再匹配。
const rowsSrc = readFileSync(join(HERE, "..", "src", "webview", "rows.js"), "utf-8").replace(/\r\n/g, "\n");

test("守门：flush 的 thinking 分支不得 rebuildRow（走 patchThinkingRow 定点更新）", () => {
  const m = rowsSrc.match(/if \(th && state\.currentThinking != null\) \{[\s\S]*?\n  \}/);
  assert.ok(m, "rows.js 须存在 flush 的 thinking 分支（if (th && state.currentThinking != null) {...}）");
  assert.ok(!/rebuildRow\(/.test(m[0]), "thinking 流式 flush 分支不得调用 rebuildRow——整行重建会重播 thinkIn 动画致闪屏");
  assert.ok(/patchThinkingRow\(row\)/.test(m[0]), "thinking 流式 flush 分支须调用 patchThinkingRow(row) 就地更新");
});

test("守门：patchThinkingRow 只写 textContent（不重建 DOM / 不改 innerHTML）", () => {
  const m = rowsSrc.match(/function patchThinkingRow\(row\) \{[\s\S]*?\n\}/);
  assert.ok(m, "rows.js 须定义 patchThinkingRow(row)");
  const body = m[0];
  assert.ok(/body\.textContent = row\.text/.test(body), "patchThinkingRow 须以 textContent 写入思考正文（不触发动画重播、不丢选区）");
  assert.ok(/\.think-head-label/.test(body), "patchThinkingRow 须定位 .think-head-label 更新头行文案");
  assert.ok(!/innerHTML/.test(body), "patchThinkingRow 不得写 innerHTML——那会整块换 DOM 重播 thinkIn 动画");
  // 仅「行元素缺失」异常态才允许退回整行重建（should be the only rebuildRow in the function）
  const rebuildCount = (body.match(/rebuildRow\(/g) || []).length;
  assert.equal(rebuildCount, 1, "patchThinkingRow 内只允许元素缺失的兜底 rebuildRow（最多一处）");
});

test("守门：thinking 头行文案包在 .think-head-label 里（patch 锚点）", () => {
  const m = rowsSrc.match(/case "thinking": \{[\s\S]*?break;\n    \}/);
  assert.ok(m, "rows.js 须存在 buildRowEl 的 thinking 分支");
  const branch = m[0];
  const labelCount = (branch.match(/class="think-head-label"/g) || []).length;
  assert.ok(labelCount >= 4, "thinking 分支的四种头行文案（expanded/streaming/durationMs/fallback）都须包 .think-head-label");
});
