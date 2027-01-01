/**
 * @file vscode/tests/markdown-fence.test.ts
 * @description webview 流式围栏渲染回归（#28 卡 5，2026-12-31）：mdFences 未闭合到 EOF 时整段按
 *  代码块渲染到文末（CommonMark 与 CLI MessageBlock.tsx 同构），不再还原纯文本——修复「四反引号包
 *  提示词」流式中被行内规则当场画成标题/表格、开栏行被行内码规则劈出三个裸反引号（会话 eca428a9
 *  截图实锤），以及被中止的消息永远停在错误形态。另钉流式尾巴压行：开栏瞬间只流出半截语言名的
 *  末行先不画，等换行或更多内容到了再画；收尾与非流式不压。
 *  2026-12-31 追加「流式压住半截标记」：完整开栏行已到但闭栏未到期间，开栏行及其后已流出正文一并
 *  不画（openFenceCut 与 mdFences 同构逐行扫描），闭栏到达整段成形——此前正文在「卡片外普通文字 ⇄
 *  卡片内代码」间每 60ms 翻转，用户看到「卡片内外同样内容同步更新、收尾只剩卡片」。
 *  行为测试：裸 node 直 import webview 源码模块（webview-module-node-testing 法）——mdToHtml 只依赖
 *  strings.js 的 S（renderKey 复制按钮 title 取词），S 是 Proxy、不在 import 期取词，仅需 acquireVsCodeApi
 *  与极薄 document 桩；strings.js 顶层无 DOM/定时器副作用（toolbar.js 的 setInterval 不在 import 链上）。
 *  运行：cd src/vscode && node --import tsx --test tests/markdown-fence.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";

// —— 桩先于一切 import（state.js 顶层 acquireVsCodeApi）——
const stubElement: any = () => ({
    innerHTML: "", value: "", style: {}, classList: { add() {}, remove() {}, toggle() {} },
    addEventListener() {}, removeEventListener() {}, appendChild() {}, remove() {}, focus() {},
    querySelector: () => stubElement(),
    setAttribute() {}, dataset: {},
});
(globalThis as any).acquireVsCodeApi = () => ({
    postMessage: () => {}, getState: () => ({}), setState: () => {},
});
(globalThis as any).document = {
    addEventListener() {}, removeEventListener() {}, querySelector: () => stubElement(),
    getElementById: () => stubElement(), createElement: () => stubElement(), body: stubElement(),
};
(globalThis as any).window = { addEventListener() {}, getSelection: () => null };

// 顶层 await 在本工程 CJS 形态不可用 → 首个 setup 测试内动态 import（后续测试串行依赖它）
let mdToHtml: (src: string, opts?: { streaming?: boolean }) => string;
test("00 setup：动态 import webview 渲染模块", async () => {
    // @ts-ignore 动态 import 无声明 .js（webview 源码模块裸 node 测试法，TS7016 抑制——照 question-keydown.test.ts）
    ({ mdToHtml } = await import("../src/webview/markdown.js"));
});

test("未闭合围栏：整段按代码块渲染到文末（md-code + pre/code），不还原纯文本", () => {
    const src = "````\n给你提示词：\n```js\ncode()\n```\n结尾";
    const html = mdToHtml(src);
    assert.ok(html.includes('<div class="md-code">'), "未闭合围栏应产出 .md-code 容器");
    assert.ok(html.includes("<pre><code>"), "应产出 pre/code 代码块");
    assert.ok(html.includes("⧉"), "应带复制按钮（与闭合块同构）");
    // 围栏内的三反引号与内容不得被行内规则加工成标题/表格
    assert.ok(!html.includes("<strong class='md-h'>"), "围栏内不得出现标题");
    assert.ok(!html.includes("<table>"), "围栏内不得出现表格");
});

test("闭合围栏照旧：同一块自然成形，内容不翻转", () => {
    const src = "前文\n````\n内部含\n```js\nnested()\n```\n嵌套\n````\n后文";
    const html = mdToHtml(src);
    const count = html.split('<div class="md-code">').length - 1;
    assert.equal(count, 1, "四反引号包三反引号应只产出 1 个代码块（不劈块）");
    assert.ok(html.includes("nested()"), "嵌套内容应在块内原样保留");
    assert.ok(html.includes("后文"), "闭栏后的正文照常渲染");
});

test("流式尾巴：半截围栏行（开栏行未收完）被压住不画", () => {
    // 模拟 ````ts 刚流出半截（无换行）
    const html = mdToHtml("好的，如下：\n````ts", { streaming: true });
    assert.ok(!html.includes("md-code"), "半截开栏行不应被画成代码块");
    assert.ok(!html.includes("````"), "半截开栏行的反引号不应裸露");
});

test("流式尾巴：压行时前缀保格式——标题/行内码仍是 markdown 产物，不塌成转义纯文本", () => {
    // 验收纠偏钉死（2026-12-31）：此前分支返回 escapeHtml(整条前缀)，开栏瞬间整条消息闪成纯文本再弹回
    const html = mdToHtml("# 标题\n\n用 `npm test` 验证\n\n````ts", { streaming: true });
    assert.ok(html.includes("<strong class='md-h'>"), "前缀标题应仍渲染为标题");
    assert.ok(html.includes("<code>npm test</code>"), "前缀行内码应仍渲染为行内码");
    assert.ok(!html.includes("# 标题"), "前缀不得退化为转义纯文本（# 字面裸露=闪屏形态）");
    assert.ok(!html.includes("md-code") && !html.includes("````"), "半截开栏行仍被压住不画");
});

test("流式：完整开栏行已到、闭栏未到——开栏行及其后正文一并不画（#28 卡 5「流式压住半截标记」）", () => {
    // 2026-12-31 实锤：此前开栏行一成形就整段画代码块，后续正文在「卡片外普通文字 ⇄ 卡片内代码」
    //   之间每 60ms 翻转，收尾只剩卡片。现压到闭栏到达再整段成形。
    const html = mdToHtml("好的，如下：\n````ts\nprint(1)", { streaming: true });
    assert.ok(!html.includes("md-code"), "闭栏未到不应画代码块");
    assert.ok(!html.includes("print(1)"), "开栏后已流出的正文应一并压住");
    assert.ok(html.includes("好的"), "开栏前的前缀照常渲染");
});

test("流式：围栏正文含标题/列表，闭栏未到时不得被行内规则画成 md-h/md-bullet", () => {
    const html = mdToHtml("前文\n```md\n# 标题\n- 项", { streaming: true });
    assert.ok(!html.includes("md-h") && !html.includes("md-bullet"), "围栏内不得漏进行内规则");
    assert.ok(!html.includes("标题"), "围栏正文应整体压住");
});

test("流式：嵌套围栏——四反引号外层未闭时，内部三反引号行不被误判为闭栏而提前放出", () => {
    const html = mdToHtml("````md\n```js\nx\n```\n仍在外层", { streaming: true });
    assert.ok(!html.includes("md-code") && !html.includes("仍在外层"), "外层未闭 → 整段压住");
    const done = mdToHtml("````md\n```js\nx\n```\n````\n后", { streaming: true });
    assert.ok(done.includes("md-code") && done.includes("后"), "外层闭合 → 整段成形");
});

test("流式：多个已闭合围栏各自成形，中间正文照常，不压", () => {
    const html = mdToHtml("```js\na\n```\n中间\n```js\nb\n```", { streaming: true });
    assert.equal(html.split('<div class="md-code">').length - 1, 2, "两个闭合块各产出 1 个代码块");
    assert.ok(html.includes("中间"), "块间正文照常渲染");
});

test("流式尾巴：普通行尾（含单个反引号的行内码）不被压", () => {
    const html = mdToHtml("用 `npm test` 验证", { streaming: true });
    assert.ok(html.includes("<code>npm test</code>"), "行内码照常渲染");
});

test("非流式：同样的半截文本不压（收尾重建按原文渲染）", () => {
    const html = mdToHtml("````ts");
    assert.ok(html.includes("md-code"), "非流式不压尾巴——完整开栏行按未闭合代码块渲染");
});

test("非流式缺省：未传 opts 时行为与旧签名兼容（闭合围栏照常）", () => {
    const html = mdToHtml("```\nhello()\n```");
    assert.ok(html.includes("md-code"));
    assert.ok(html.includes("hello()"));
});
