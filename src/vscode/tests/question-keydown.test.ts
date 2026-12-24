/**
 * @file vscode/tests/question-keydown.test.ts
 * @description 提问模态键盘导航让位守卫（2026-12-24 真机事故：焦点在底部聊天输入框时 Enter 被
 *  document 级导航劫持成「提交高亮选项/取消」，用户打的字从未发出）——行为测试：裸 node 直 import
 *  webview 源码模块（webview-module-node-testing 法：桩 acquireVsCodeApi + document 采集 addEventListener）。
 *  断言：焦点在 input/textarea（含聊天框）→ 按键让位（不发 answer）；焦点在非输入元素 → 照常提交高亮项；
 *  q-other-input 仍走自由输入提交（原语义不回归）。
 *  注意：keydown 绑定发生在首次 renderQuestion（bound 门闩），非 import 期——先渲染再断言。
 *  运行：cd src/vscode && node --import tsx --test tests/question-keydown.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";

// toolbar.js 顶层 setInterval（工具栏轮询）会挂住事件循环防进程退出——桩掉（本测试用不到定时器）
const realSetInterval = globalThis.setInterval.bind(globalThis);
(globalThis as any).setInterval = () => 0;

// —— 桩先于一切 import（state.js 顶层 acquireVsCodeApi；顶层 await 在本工程 CJS 形态不可用 → 00 setup 内动态 import）——
type Handler = (e: any) => void;
const keydownHandlers: Handler[] = [];
const posted: any[] = [];
const stubElement: any = () => ({
    innerHTML: "", value: "", style: {}, classList: { add() {}, remove() {}, toggle() {} },
    addEventListener() {}, removeEventListener() {}, appendChild() {}, remove() {}, focus() {},
    querySelector: () => stubElement(),
    setAttribute() {}, dataset: {},
});
(globalThis as any).acquireVsCodeApi = () => ({
    postMessage: (msg: any) => posted.push(msg),
    getState: () => ({}), setState: () => {},
});
(globalThis as any).document = {
    addEventListener: (_: string, h: Handler) => { if (_ === "keydown") keydownHandlers.push(h); },
    removeEventListener() {},
    querySelector: () => stubElement(),
    getElementById: () => stubElement(),
    createElement: () => stubElement(),
    body: stubElement(),
};
(globalThis as any).window = { addEventListener() {}, getSelection: () => null };
// rows.js 顶层挂 MutationObserver 观察消息流（webview 专用 API）——桩掉
(globalThis as any).MutationObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };

const dispatch = (e: any): void => {
    // 多个 document 级导航并存（审批/提问/选择器/方案/diff 覆盖层），事件对象须带完整抑制接口
    const evt: any = { preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {}, ...e };
    for (const h of [...keydownHandlers]) h(evt);
};

let state: any, vscodeApi: any, renderQuestion: any;

test("00 setup：桩 import webview 源码模块（同 specifier 同实例）", async () => {
    // @ts-ignore 动态 import 无声明 .js（webview 源码模块裸 node 测试法，TS7016 抑制——修 CI 51557548657）
    const st = await import("../src/webview/state.js");
    state = st.state; vscodeApi = st.vscode;
    // @ts-ignore 同上
    const md = await import("../src/webview/modals.js");
    renderQuestion = md.renderQuestion;
    assert.ok(typeof state.pendingQuestion !== "undefined", "state 单例到手");
    assert.ok(typeof vscodeApi.postMessage === "function", "vscode 桩被真实持有");
});

const armQuestion = (): void => {
    state.pendingQuestion = { question: "A 还是 B？", options: [{ label: "A" }, { label: "B" }] };
    state.questionSel = 1; // 高亮 B
    posted.length = 0;
    renderQuestion(); // ★ 绑定门闩在此：首次渲染才注册 document keydown
};

test("焦点在聊天输入框（INPUT #chat-input）→ Enter 让位：不发 question answer", () => {
    armQuestion();
    dispatch({ key: "Enter", target: { tagName: "INPUT", id: "chat-input" } });
    assert.equal(posted.filter((m) => m.type === "question").length, 0, "聊天框按键归输入框，模态不得抢答");
    state.pendingQuestion = null;
});

test("焦点在 textarea（聊天框多行形态）→ 同样让位", () => {
    armQuestion();
    dispatch({ key: "Enter", target: { tagName: "TEXTAREA", id: "chat-input" } });
    assert.equal(posted.filter((m) => m.type === "question").length, 0, "textarea 同纪律");
    state.pendingQuestion = null;
});

test("焦点在非输入元素（消息区空白）→ Enter 照常提交高亮项（原键盘化不回归）", () => {
    armQuestion();
    dispatch({ key: "Enter", target: { tagName: "DIV" } });
    const ans = posted.find((m) => m.type === "question");
    assert.ok(ans, "模态照常应答");
    assert.deepEqual(ans.answer?.selected, ["B"], "高亮项提交");
    state.pendingQuestion = null;
});

test("焦点在 q-other-input → Enter 仍提交自由输入（原语义保留）", () => {
    armQuestion();
    const el = stubElement(); el.value = "  用户自由文本  ";
    const origQS = (globalThis as any).document.querySelector;
    (globalThis as any).document.querySelector = (sel: string) =>
        sel === "#q-other-input" ? el : origQS(sel); // submitQuestionFree 经 $（querySelector）读 Other 框
    try {
        dispatch({ key: "Enter", target: { tagName: "INPUT", id: "q-other-input" } });
    } finally {
        (globalThis as any).document.querySelector = origQS;
    }
    const ans = posted.find((m) => m.type === "question");
    assert.ok(ans, "Other 档照常应答");
    assert.equal((ans.answer?.freeText ?? "").trim(), "用户自由文本", "自由输入原语义");
    state.pendingQuestion = null;
});
