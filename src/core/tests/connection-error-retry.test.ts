/**
 * @file tests/connection-error-retry.test.ts
 * @description 连接级错误重试守门（2026-12-09 生产实证：本机代理关闭瞬间，两个新会话亚 10ms
 *  "Connection error." 直接终结整轮——openai v6 把一切 fetch 层失败包成 APIConnectionError，
 *  message 恒为 "Connection error."，旧 isTransientError 正则不命中 → 流式路径判非瞬态不重试）。
 *  1. 真实分类器：APIConnectionError / APIConnectionTimeoutError / message 兜底 / cause.code 兜底
 *     均判瞬态；400 / 用户中止 / 随机错误不误判。
 *  2. 集成（真实分类器过 streamInference 重试门）：conn → ok 两 calls 完成，不再一轮死。
 *  3. 终态透传：cause 链根因（connect ECONNREFUSED 127.0.0.1:7897）拼进 err.message——trace /
 *     stderr / 上屏 final 可见真实断点，不再只有 "Connection error."。
 *  4. 流读中断同档（2026-12-14 生产 eea88ee6 实证）：undici 在响应体传输中途被掐断抛裸 `terminated`
 *     （cause: other side closed / UND_ERR_SOCKET）——旧分类器既非 APIConnectionError、message 也不在
 *     正则里 → 判非瞬态整轮终结。现判瞬态重试 + 终态 message 带 cause 根因。
 *  5. 预算分流（2026-12-14 用户实证）：「本机网络层」（isConnectivityError）按累计等待 2 分钟封顶
 *     （退避 1s→2s→4s→8s→15s…），「服务端 429/5xx」保持 3 次短预算——连接恢复靠人手切代理，
 *     限流释放靠服务端，两者恢复机制不同。测试把累计预算调为 3s（DSC_CONNECT_RETRY_WAIT_MS）。
 *  注：用例 3 与「流中断耗尽」用例均走满 3 次重试预算（1s+2s+4s 退避），全文件 ~9s。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

// —— 沙盒先于一切动态 import（config 模块加载期即读 dataDir）——
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "dsc-conn-retry-"));
process.env.DEEPSEEKER_CODE_DATA_DIR = SANDBOX;
process.env.WORKSPACE_ROOT = SANDBOX;
// 连接类错误现在是「累计等待 2 分钟」预算：测试调小到 3s，避免真等（真实默认值另设一例断言）
process.env.DSC_CONNECT_RETRY_WAIT_MS = "3000";

const { deepseekProvider } = await import("@/llm/providers/deepseek/index.ts");
const { APIConnectionError, APIConnectionTimeoutError, APIUserAbortError } = await import("openai");
const { setActiveProvider, resetActiveProvider } = await import("@/llm/model.ts");

const refusedCause = () => Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:7897"), { code: "ECONNREFUSED" });
/** undici 流读中断的真实形态：外层裸 TypeError: terminated，原因在 cause（2026-12-14 trace 实据）。 */
const terminatedErr = () => Object.assign(new TypeError("terminated"), {
    cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
});

describe("连接级错误分类（deepseekProvider.isTransientError）", () => {
    it("SDK 包装类型判瞬态：APIConnectionError / Timeout 子类 / 空参默认 message", () => {
        assert.equal(deepseekProvider.isTransientError(new APIConnectionError({})), true);
        assert.equal(deepseekProvider.isTransientError(new APIConnectionError({ cause: refusedCause() })), true);
        assert.equal(deepseekProvider.isTransientError(new APIConnectionError({ message: "custom msg" })), true);
        assert.equal(deepseekProvider.isTransientError(new APIConnectionTimeoutError()), true);
    });
    it("message / cause.code 兜底（桩 provider 无 SDK 类型）", () => {
        assert.equal(deepseekProvider.isTransientError(Object.assign(new Error("Connection error."), { cause: refusedCause() })), true);
        assert.equal(deepseekProvider.isTransientError(new Error("Connection error.")), true);
        assert.equal(deepseekProvider.isTransientError(new Error("Request timed out.")), true);
        assert.equal(deepseekProvider.isTransientError(Object.assign(new Error("x"), { cause: { code: "ECONNREFUSED" } })), true);
        assert.equal(deepseekProvider.isTransientError(new Error("other side closed")), true);
    });
    it("不误判：400 / 用户中止 / 随机错误 / 空值", () => {
        const e400: any = new Error("400 bad request");
        e400.status = 400;
        assert.equal(deepseekProvider.isTransientError(e400), false);
        assert.equal(deepseekProvider.isTransientError(new APIUserAbortError()), false);
        assert.equal(deepseekProvider.isTransientError(new Error("some random failure")), false);
        assert.equal(deepseekProvider.isTransientError(undefined), false);
    });
    it("流读中断判瞬态：undici 裸 terminated（含 cause 为 other side closed / UND_ERR_SOCKET）", () => {
        assert.equal(deepseekProvider.isTransientError(new TypeError("terminated")), true);
        assert.equal(deepseekProvider.isTransientError(terminatedErr()), true, "cause 链的 other side closed / UND_ERR_SOCKET 应命中");
        // 只认裸 terminated：业务语义里的 terminated（如 "terminated by user"）不属网络抖动，不能当抖动反复重试
        assert.equal(deepseekProvider.isTransientError(new Error("terminated by user")), false);
        assert.equal(deepseekProvider.isTransientError(new Error("job terminated unexpectedly")), false);
    });
    it("连接类分流：本机网络层算，429/5xx 不算（后者走短预算）", () => {
        // 本机网络/代理层 → 长预算（连接恢复靠人手）
        assert.equal(deepseekProvider.isConnectivityError(new APIConnectionError({ cause: refusedCause() })), true);
        assert.equal(deepseekProvider.isConnectivityError(new TypeError("terminated")), true);
        assert.equal(deepseekProvider.isConnectivityError(Object.assign(new Error("Connection error."), { cause: refusedCause() })), true);
        // 服务端可达（回了状态码）→ 不属连接类，保持 3 次短预算
        assert.equal(deepseekProvider.isConnectivityError(Object.assign(new Error("429"), { status: 429 })), false);
        assert.equal(deepseekProvider.isConnectivityError(Object.assign(new Error("503"), { status: 503 })), false);
        assert.equal(deepseekProvider.isConnectivityError(undefined), false);
        // 不变式：连接类 ⊆ 瞬时类
        for (const e of [new TypeError("terminated"), new APIConnectionError({}), Object.assign(new Error("Connection error."), { cause: refusedCause() })]) {
            assert.equal(deepseekProvider.isTransientError(e), true, "连接类必须同时是瞬时类");
        }
    });
});

// —— 集成：真实分类器过 streamInference 重试门（混合 provider：真分类器 + 桩 streamChat）——
type Step = "conn" | "cut" | "ok";

const makeHybridProvider = (script: Step[]) => {
    let n = 0;
    return {
        ...deepseekProvider,
        streamChat: async function* () {
            const step = script[n];
            n++;
            if (step === "conn") throw Object.assign(new Error("Connection error."), { cause: refusedCause() });
            if (step === "cut") throw terminatedErr();
            yield { kind: "usage", usage: { prompt_tokens: 10, completion_tokens: 1 } };
        },
    };
};

const driveInference = async (provider: any) => {
    setActiveProvider(provider);
    const captured: any[] = [];
    try {
        const ctx: any = {
            message: [{ role: "system", content: "s" }, { role: "user", content: "q" }],
            nudgeMsg: null, sessionId: `conn-retry-${Date.now()}`, depth: 0, round: 1, startTime: performance.now(),
            userDecisionSource: "llm", llmDecisionSource: "llm", signal: undefined,
            cleanedToolSchemas: [], model: undefined, thinkingLevel: undefined,
            events: (b: any) => { captured.push(b); return Promise.resolve(); },
            keepRecentUnits: 5, compactRatio: 0.72, modelWindow: 250000, toolsTokens: 0,
        };
        const gen = (await import("@/agent/streamInference.ts")).streamInference(ctx);
        const yielded: any[] = [];
        let v = await gen.next();
        while (!v.done) { yielded.push(v.value); v = await gen.next(); }
        return { yielded, result: v.value, captured };
    } finally {
        resetActiveProvider();
    }
};

describe("连接级错误过 streamInference 重试门", () => {
    it("conn → ok：重试后完成，不再一轮死（改前第 1 call 即 error）", async () => {
        const provider = makeHybridProvider(["conn", "ok"]);
        const { result } = await driveInference(provider);
        assert.equal(result.kind, "completed", "连接错误应触发应用层重试后成功");
        assert.equal(result.assistantMessage?.role, "assistant");
    });

    it("conn 耗尽累计等待预算 → error，且 message 带 cause 链根因（上屏/trace 可见真实断点）", { timeout: 30_000 }, async () => {
        const provider = makeHybridProvider(["conn", "conn", "conn", "conn"]);
        const { result, captured } = await driveInference(provider);
        assert.equal(result.kind, "error", "预算封顶仍应 error（重试不放大预算）");
        assert.match(String(result.error?.message), /^Connection error\.（connect ECONNREFUSED 127\.0\.0\.1:7897）$/);
        const errEvent = captured.find((b) => b.eventType === "llm.error");
        assert.match(String(errEvent?.payload?.output), /ECONNREFUSED 127\.0\.0\.1:7897/, "trace payload 同样带根因");
    });

    it("cut → ok：流中断同样触发应用层重试后完成（改前第 1 call 即 error）", async () => {
        const provider = makeHybridProvider(["cut", "ok"]);
        const { result } = await driveInference(provider);
        assert.equal(result.kind, "completed", "裸 terminated 应判瞬态并重试成功");
    });

    it("cut 耗尽累计等待预算 → error，message 带 cause 根因（other side closed）", { timeout: 30_000 }, async () => {
        const provider = makeHybridProvider(["cut", "cut", "cut", "cut"]);
        const { result, captured } = await driveInference(provider);
        assert.equal(result.kind, "error", "预算封顶仍应 error（重试不放大预算）");
        assert.equal(String(result.error?.message), "terminated（other side closed）");
        const errEvent = captured.find((b) => b.eventType === "llm.error");
        assert.match(String(errEvent?.payload?.output), /other side closed/, "trace payload 同样带根因");
    });
});
