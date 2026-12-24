/**
 * @file tests/awaits-user-guard.test.ts
 * @description awaitsUser 声明守门（2026-12-24 真机事故：ask_question 被非流式 120s 安全网熔断——
 *  execute 内合法等用户的工具被当 hang 熔掉，模态挂着、用户作答 resolve 孤儿 promise（答案蒸发），
 *  模型按「工具 hang 超时」自作主张）：
 *  1) collectToolResult noTimeout 分支：超时阈值内不熔断（慢但合法的工具照常收结果）、abort 仍即时打断、
 *     超时分支（默认路径）照旧熔断。
 *  2) 声明与接线（源码扫描）：ask_question 声明 awaitsUser:true；type.ts 有声明字段；toolExecution 按
 *     matchedTool 传 noTimeout；webview 提问键盘导航让位 input/textarea（帮凶修复）。
 * 沙盒惯例：DEEP_SEEK_STREAM_IDLE_TIMEOUT_MS 用 env 压到极小值驱动超时分支，零真等。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

process.env.DEEP_SEEK_STREAM_IDLE_TIMEOUT_MS = "60"; // 压小：默认路径 60ms 即熔断

const { collectToolResult } = await import("@/agent/toolResultCollect.ts");
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("collectToolResult noTimeout 豁免分支", () => {
    it("慢工具（合法等用户）+ noTimeout → 不熔断，正常收结果", async () => {
        const slow = (async () => { await sleep(200); return "用户选了 A"; })();
        const r = await collectToolResult(slow as any, undefined, undefined, { noTimeout: true });
        assert.equal(r.status, "success");
        assert.equal(r.content, "用户选了 A", "200ms > 60ms 阈值仍收全结果 = 豁免生效");
    });

    it("同款慢工具、默认路径（无 noTimeout）→ 60ms 熔断（回归：安全网仍在）", async () => {
        const slow = (async () => { await sleep(200); return "晚到"; })();
        const r = await collectToolResult(slow as any, undefined, undefined);
        assert.equal(r.status, "failed");
        assert.match(r.content, /工具执行超时/, "安全网照旧熔断");
    });

    it("noTimeout 下 abort 仍即时打断（豁免不放走中止通道）", async () => {
        const ac = new AbortController();
        const never = new Promise<string>(() => {}); // 永不 settle（模拟挂着的模态）
        const p = collectToolResult(never as any, undefined, ac.signal, { noTimeout: true });
        setTimeout(() => ac.abort(), 30);
        await assert.rejects(p, /aborted/, "abort race 保留");
    });
});

describe("声明与接线（源码扫描）", () => {
    it("ask_question 声明 awaitsUser；type.ts 有字段；toolExecution 按 matchedTool 传 noTimeout", async () => {
        const ask = await fs.readFile(path.join(REPO_ROOT, "src", "core", "src", "tool", "registry", "ask.ts"), "utf8");
        assert.match(ask, /awaitsUser:\s*true/, "ask_question 声明 awaitsUser");
        const type = await fs.readFile(path.join(REPO_ROOT, "src", "core", "src", "tool", "type.ts"), "utf8");
        assert.match(type, /awaitsUser\?:\s*boolean/, "CustomTool 声明字段在");
        const exec = await fs.readFile(path.join(REPO_ROOT, "src", "core", "src", "agent", "toolExecution.ts"), "utf8");
        assert.match(exec, /noTimeout:\s*matchedTool\.function\.awaitsUser === true/, "执行层按声明接线");
    });

    it("webview 提问键盘导航让位 input/textarea（帮凶：聊天框 Enter 被劫持成选选项）", async () => {
        const modals = await fs.readFile(path.join(REPO_ROOT, "src", "vscode", "src", "webview", "modals.js"), "utf8");
        // bindQuestionKeydown 内、q-other-input 特判之后，须有 TEXTAREA/INPUT 让位早退
        const m = modals.match(/q-other-input[\s\S]{0,600}?tag === "TEXTAREA" \|\| tag === "INPUT"\) return/);
        assert.ok(m, "提问键盘导航对其它输入框早退（聊天框 Enter 归 inbox，不再被模态劫持）");
    });
});

describe("E2E：真 ask_question 过 processToolCall 全链（回答晚于熔断阈值仍送达）", () => {
    it("用户 200ms 后作答（> 60ms 安全网阈值）→ 模型收到「已选择 B」而非「工具执行超时」", async () => {
        const { scheduleToolCalls } = await import("@/agent/toolScheduling.ts");
        const { processToolCall } = await import("@/agent/toolExecution.ts");
        const { askTools } = await import("@/tool/registry/ask.ts");
        const ctx: any = {
            sessionId: `awaits-e2e-${Date.now()}`, cwd: REPO_ROOT, depth: 0, round: 1, startTime: performance.now(),
            llmDecisionSource: "llm", signal: undefined,
            rawTools: askTools, events: async () => { },
            permissionMode: undefined, planMode: false,
            onUIEvent: undefined, requestApproval: undefined, ideAction: undefined,
            keepRecentUnits: 5, compactRatio: 0.72, modelWindow: 250000, parentSystemPrompt: "",
            readTracker: undefined, reportCost: undefined, toolCostSink: undefined, onAuxUsage: undefined,
            budgetCheck: undefined, batchBudgetChars: undefined,
            // ★ 模拟用户「想超 2 分钟才答」（压缩后 200ms > 60ms 阈值）：旧形态此处已被熔断、答案蒸发
            requestQuestion: async () => { await sleep(200); return { selected: ["B"] }; },
        };
        const message: any[] = [{ role: "system", content: "s" }, { role: "user", content: "q" }];
        const toolCall = { id: "aq1", type: "function", function: { name: "ask_question", arguments: JSON.stringify({ question: "A 还是 B？", options: [{ label: "A" }, { label: "B" }] }) } };
        const gen = scheduleToolCalls({ role: "assistant", content: null, tool_calls: [toolCall] }, message, ctx);
        let v = await gen.next();
        const ends: any[] = [];
        while (!v.done) { if ((v.value as any)?.type === "tool.end") ends.push(v.value); v = await gen.next(); }
        const end = ends.find((e) => e.toolCallId === "aq1");
        assert.ok(end, "tool.end 产出");
        assert.equal(end.ok, true, `工具正常完成：${JSON.stringify(end).slice(0, 160)}`);
        assert.doesNotMatch(end.result, /超时|熔断/, "不得被安全网熔断");
        assert.match(end.result, /B/, "用户答案送达模型");
    });
});
