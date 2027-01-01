/**
 * @file tests/provider-route.test.ts
 * @description #17 跨厂路由（路由核，2026-12-23）守门测试——桩 fetch 不打真 API，全部离线可跑。
 *
 *  断言矩阵 ↔ 方案 §2 测试清单：
 *   ① 路由解析矩阵：显式命中（静态 selectableModels）/ 前缀兜底 / unknown 回落默认厂（零回归锚）/
 *      replay 独占（路由禁用红线）/ 同厂解析返回 activeProvider 本体（第 5 步，Proxy 语义）；
 *   ② 测试注入回归：假 provider（id=recording/chain，非内置厂）+ deepseek-plan-a / glm-* 模型名
 *      → 恒走假 provider（第 0 步短路，防前缀规则劫持打真客户端）——31 个既有 setActiveProvider 系
 *      测试文件的零回归反向验证（全量绿即锚）；
 *   ③ 错误分类跟路由（最高风险点）：zhipu 429/1113（不可重试）/1305（可重试）/1261（超长）/
 *      1210+message 特征（贴图）fixture 经 routed 走 zhipu 分类器；DS 错误体对称；
 *      streamInference 行为级：1113 → 不重试快速失败（DS 分类器会重试——判别性负例）、
 *      1305/DS 429 → 重试后成功、1210 → 折叠图片重试一次；
 *   ④ 跨厂历史互操作（§1 承重假设钉死）：DS 构造 assistant（reasoning_content + tool_calls）历史
 *      → zhipu streamChat 实际请求体：出口剥思考 + tool_calls 同构；反向对称；
 *   ⑤ 跨厂双模型分流：主 deepseek-* / 子 glm-* 两轮 streamInference 各打各端点（URL 端口可辨）
 *      + 请求体 wire 形状判别（stream_options vs tool_stream）；双懒加载单例共存互不污染；
 *      tsx 同 specifier（双模块实例坑）：resolver 产物 === 测试侧同 specifier 导入的 provider 实例。
 *
 *  ★ import 入口序敏感（同 subagent-model-priority.test.ts）：subagent.ts 先于 tool/registry/* 展开
 *    既有模块环。回放逐字节回归由既有 replay.test.ts 承载，本文件只钉 resolver 层的 replay 禁用。
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// —— 沙盒先于一切动态 import（config 模块加载期即读 dataDir）——
const SANDBOX = await fs.mkdtemp(path.join(os.tmpdir(), "dsc-provider-route-"));
process.env.DEEPSEEKER_CODE_DATA_DIR = SANDBOX;
process.env.WORKSPACE_ROOT = SANDBOX;
process.env.DEEP_SEEK_API_KEY ??= "test-key";
// ★ 模型 env 清场（zhipu-provider.test.ts 范式）：断言以各 provider 缺省值为准，防机器环境耦合
delete process.env.DEEP_SEEK_MODEL;
delete process.env.DEEP_SEEK_AUX_MODEL;
delete process.env.DEEP_SEEK_THINKING;
delete process.env.DEEP_SEEK_REASONING_EFFORT;
delete process.env.ZHIPU_MODEL;
delete process.env.ZHIPU_AUX_MODEL;
// ★ 本文件默认厂 = deepseek（不设 DEEP_SEEK_PROVIDER）；两家 baseURL 指不同本地不可达端口：
//   桩漏接绝不外呼，且请求打哪家可从 URL 端口直接判（⑤ 分流判据）
delete process.env.DEEP_SEEK_PROVIDER;
process.env.DEEP_SEEK_API_URL = "http://127.0.0.1:9";
// ★ #27 借眼睛：本文件钉路由行为基线（出站请求数逐次断言）——400/1210 贴图用例若开转述，眼睛调用
//   会打到同一 fetch 桩把计数冲爆（借眼睛行为由 vision-relay.test.ts 专钉），此处硬关。
process.env.DEEP_SEEK_VISION_RELAY = "0";
process.env.ZHIPU_API_KEY = "test-zhipu-key";
process.env.ZHIPU_API_URL = "http://127.0.0.1:10";

const TEARDOWN_ENV_KEYS = [
    "DEEPSEEKER_CODE_DATA_DIR", "WORKSPACE_ROOT", "DEEP_SEEK_PROVIDER",
    "ZHIPU_API_KEY", "ZHIPU_API_URL", "DEEP_SEEK_API_URL", "DEEP_SEEK_API_KEY",
    "DEEP_SEEK_VISION_RELAY",
];
after(() => {
    for (const k of TEARDOWN_ENV_KEYS) delete process.env[k];
});

// ============ fetch 桩（shared 单点桩口，一次注入两家生效）============

type StubReply = { status?: number; body?: any; sse?: string };
let replyQueue: StubReply[] = [];
const stubCalls: Array<{ url: string; body: any }> = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: any, init: any): Promise<Response> => {
    stubCalls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
    const r: StubReply = replyQueue.length > 0 ? (replyQueue.shift() as StubReply) : {};
    if (r.sse != null) return new Response(r.sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
}) as unknown as typeof globalThis.fetch;

const { __setLlmFetchForTest, getModel } = await import("@/llm/providers/deepseek/client.ts");
__setLlmFetchForTest(globalThis.fetch);

// ★ 入口序：model.ts 先（作既有环安全序），subagent.ts 次于 model、先于 tool/registry（TDZ 陷阱，
//   subagent-model-priority.test.ts 同序）
const { activeProvider, setActiveProvider, resetActiveProvider } = await import("@/llm/model.ts");
const { resolveProviderForModel } = await import("@/llm/providerRoute.ts");
const { deepseekProvider } = await import("@/llm/providers/deepseek/index.ts");
const { zhipuProvider } = await import("@/llm/providers/zhipu/index.ts");
const { getZhipuModel } = await import("@/llm/providers/zhipu/client.ts");
const { streamChat: zhipuStreamChat } = await import("@/llm/providers/zhipu/stream.ts");
const { streamChat: dsStreamChat } = await import("@/llm/providers/deepseek/stream.ts");
const { createReplayProvider } = await import("@/llm/providers/replay/index.ts");
const { streamInference } = await import("@/agent/streamInference.ts");
const { resolveSubagentModel } = await import("@/agent/subagent.ts");
const { createRunLedger, roundYuan6 } = await import("@/agent/runLedger.ts");
const { calcCostYuan } = await import("@/config/prices.ts");
const { recordUsageRun, readUsageRecords } = await import("@/observability/usageLog.ts");
const { buildSystemPrompt } = await import("@/agent/systemPrompt.ts");

after(() => {
    globalThis.fetch = realFetch;
    __setLlmFetchForTest(undefined);
});

// ============ 桩工具 ============

/** OpenAI 形 SSE 帧（两家 wire 同形，DS/zhipu stream 解析器同构）。 */
const sseFrame = (delta: any, extra: any = {}): string =>
    JSON.stringify({ id: "t", object: "chat.completion.chunk", created: 0, model: "stub", choices: [{ index: 0, delta, finish_reason: null }], ...extra });

/** 干净成功流：正文一帧 + finish/usage 一帧 + DONE（非空流，不触发空断流防御）。 */
const OK_SSE: StubReply = {
    sse:
        `data: ${sseFrame({ role: "assistant", content: "好的" })}\n\n` +
        `data: ${sseFrame({ role: "assistant", content: "" }, { choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, prompt_tokens_details: { cached_tokens: 4 } } })}\n\n` +
        `data: [DONE]\n\n`,
};

/** 排队应答（按序消费；耗尽后默认 200 空体）。 */
const queue = (...replies: StubReply[]): void => { replyQueue = [...replies]; };

/** P8/P9 探针错误体原文形态（openai SDK APIError：status + error{code,message}）。 */
const zErr = (status: number, code: string, message: string): StubReply => ({ status, body: { error: { code, message } } });

/** streamInference 直驱（同 stream-retry-budget.test.ts 范式；默认厂 deepseek 不注入）。 */
const drive = async (modelId: string | undefined, msgs?: any[]) => {
    const captured: any[] = [];
    const ctx: any = {
        message: msgs ?? [{ role: "system", content: "s" }, { role: "user", content: "q" }],
        nudgeMsg: null, sessionId: `route-${Math.random().toString(36).slice(2, 10)}`, depth: 0, round: 1,
        startTime: performance.now(), userDecisionSource: "llm", llmDecisionSource: "llm", signal: undefined,
        cleanedToolSchemas: [], model: modelId, thinkingLevel: undefined,
        events: (b: any) => { captured.push(b); return Promise.resolve(); },
        keepRecentUnits: 5, compactRatio: 0.72, modelWindow: 250000, toolsTokens: 0,
    };
    const gen = streamInference(ctx);
    const yielded: any[] = [];
    let v = await gen.next();
    while (!v.done) { yielded.push(v.value); v = await gen.next(); }
    return { yielded, result: v.value as any, captured, ctx };
};

/** 假 provider（第 0 步判据的非内置 id 形态——镜像既有测试注入的 recording/chain 桩）。 */
const makeFake = (id: string, marker: string) => {
    let n = 0;
    return {
        id, displayName: id, modelLabel: id,
        fallbackModel: "fake-fallback", auxModel: "fake-aux", selectableModels: [],
        streamChat: async function* () {
            n++;
            yield { kind: "text" as const, text: marker };
            yield { kind: "usage" as const, usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
        },
        summarize: async () => { throw new Error("unused"); },
        classifyRisk: async () => "safe" as const,
        buildAssistantMessage: (p: any) => ({ role: "assistant", content: p.content }),
        isContextLengthError: () => false, isTransientError: () => false,
        isConnectivityError: () => false, isImageUnsupportedError: () => false,
        calls: () => n,
    } as any;
};

// ============ ① 路由解析矩阵 ============

describe("路由解析矩阵（显式 > 前缀 > 默认厂回落；replay 独占）", () => {
    it("显式命中：静态 selectableModels 双厂互达；同厂返回 activeProvider 本体（第 5 步）", () => {
        // active = deepseek（env 缺省）
        assert.equal(resolveProviderForModel("deepseek-flash"), activeProvider, "同厂显式命中 → activeProvider 本体（非静态对象，第 5 步）");
        assert.equal(resolveProviderForModel("deepseek-v4-pro"), activeProvider);
        assert.equal(resolveProviderForModel("glm-5.4"), zhipuProvider, "跨厂显式命中 → 对方静态 provider");
        assert.equal(resolveProviderForModel("glm-5.3-flash"), zhipuProvider);
        // active = zhipu（对称面）
        setActiveProvider(zhipuProvider);
        try {
            assert.equal(resolveProviderForModel("glm-5.2"), activeProvider, "反向同厂 → 本体");
            assert.equal(resolveProviderForModel("deepseek-flash"), deepseekProvider, "反向跨厂 → DS 静态 provider");
        } finally {
            resetActiveProvider();
        }
    });

    it("前缀兜底：glm-* / deepseek-* 自定义 id（网关改名场景挡网）", () => {
        assert.equal(resolveProviderForModel("glm-9.9-custom"), zhipuProvider);
        assert.equal(resolveProviderForModel("deepseek-custom-gw"), activeProvider, "deepseek-* 前缀同厂 → 本体");
    });

    it("unknown / 未传 → 回落默认厂 activeProvider（零回归锚，逐字节现状）", () => {
        assert.equal(resolveProviderForModel("gpt-4o"), activeProvider);
        assert.equal(resolveProviderForModel("my-model"), activeProvider);
        assert.equal(resolveProviderForModel(""), activeProvider);
        assert.equal(resolveProviderForModel(undefined), activeProvider);
        assert.equal(resolveProviderForModel("  "), activeProvider, "空白串视同未传");
    });

    it("replay 独占：activeProvider=replay 时路由整体禁用（红线 §8；逐字节回归由 replay.test.ts 承载）", () => {
        const replay = createReplayProvider({ turns: [{ kind: "reply", content: "回放正文" }] });
        setActiveProvider(replay);
        try {
            // 第 1 步返回 activeProvider（Proxy，get trap 实时转发 replay 本体）——身份与字段双向钉
            assert.equal(resolveProviderForModel("glm-5.4"), activeProvider);
            assert.equal(resolveProviderForModel("deepseek-flash"), activeProvider);
            assert.equal(resolveProviderForModel(undefined), activeProvider);
            assert.equal(resolveProviderForModel("glm-5.4").id, "replay", "字段读取穿透 Proxy 到 replay 本体");
        } finally {
            resetActiveProvider();
        }
    });
});

// ============ ② 测试注入回归（第 0 步短路 + 第 5 步本体）============

describe("测试注入回归：假 provider 恒不被前缀规则劫持", () => {
    it("id=recording 假 provider + deepseek-plan-a（既有测试常用的非在售模型名）→ 仍走假 provider", async () => {
        const fake = makeFake("recording", "FAKE-REC");
        setActiveProvider(fake);
        try {
            // 第 0 步恒返回 activeProvider（Proxy）——身份 + 字段穿透双钉（勿与注入对象直接 === 比较）
            assert.equal(resolveProviderForModel("deepseek-plan-a"), activeProvider, "deepseek-* 前缀不劫持非内置厂（第 0 步）");
            assert.equal(resolveProviderForModel("deepseek-plan-a").id, "recording", "字段读取穿透 Proxy 到假 provider");
            assert.equal(resolveProviderForModel("glm-5.4"), activeProvider, "glm-* 前缀同理");
            assert.equal(resolveProviderForModel(undefined), activeProvider);
            const before = stubCalls.length;
            const { yielded, result } = await drive("deepseek-plan-a");
            assert.equal(result.kind, "completed");
            assert.ok(yielded.some((e: any) => e.type === "text.delta" && e.text === "FAKE-REC"), "streamInference 消费的是假 provider 产物");
            assert.equal(fake.calls(), 1);
            assert.equal(stubCalls.length, before, "零真实出站请求（桩零命中）");
        } finally {
            resetActiveProvider();
        }
    });

    it("id=chain 假 provider 同款短路（第 5 步同厂判不误替换）", () => {
        const fake = makeFake("chain", "FAKE-CHAIN");
        setActiveProvider(fake);
        try {
            assert.equal(resolveProviderForModel("deepseek-flash"), activeProvider);
            assert.equal(resolveProviderForModel("deepseek-flash").id, "chain", "同厂显式命中在非内置厂下同样短路（第 0 步先于第 5 步）");
            assert.equal(resolveProviderForModel("deepseek-v4-pro"), activeProvider);
        } finally {
            resetActiveProvider();
        }
    });
});

// ============ ③ 错误分类跟路由（fixture 矩阵 + streamInference 行为级）============

describe("错误分类器跟路由（fixture 矩阵：zhipu 数字码 vs DS 英文码对称）", () => {
    // P9 探针原文：429/1113「余额不足或无可用资源包,请充值。」——429 形态但重试无意义。
    // ★ 1261 fixture 取 code-only 形态：正文若带 "Prompt exceeds max length" 会被 DS 英文宽正则
    //   （…|exceed）误中，判别力归零——code-only 才是两厂分类器的真分水岭。
    const E_1113 = { status: 429, error: { code: "1113", message: "余额不足或无可用资源包,请充值。" } };
    const E_1305 = { status: 429, error: { code: "1305", message: "该模型当前访问量过大，请您稍后再试" } };
    const E_1261 = { status: 400, error: { code: "1261", message: "参数非法" } };
    const E_DS_CTX = { status: 400, message: "This model's maximum context length is exceeded" };
    const E_1210 = { status: 400, error: { code: "1210", message: "messages.content.type 参数非法，取值范围 ['text']" }, message: "messages.content.type 参数非法，取值范围 ['text']" };

    it("routed(glm-*) = zhipu 分类器：1113 不可重试 / 1305 可重试 / 1261 超长 / 1210+特征贴图", () => {
        const P = resolveProviderForModel("glm-5.4");
        assert.equal(P, zhipuProvider);
        assert.equal(P.isTransientError(E_1113), false, "zhipu：1113 不可重试（工厂 noRetryCodes）");
        assert.equal(P.isTransientError(E_1305), true);
        assert.equal(P.isContextLengthError(E_1261), true);
        assert.equal(P.isContextLengthError({ status: 400, error: { code: "1261", message: "Prompt exceeds max length" }, message: "Prompt exceeds max length" }), true, "code 命中之外，英文正文正则兜底（P8 原文）");
        assert.equal(P.isImageUnsupportedError(E_1210), true);
    });

    it("对称差：同一 fixture 在 DS 分类器下判定相反（跨接即翻车形态）", () => {
        assert.equal(deepseekProvider.isTransientError(E_1113), true, "DS：429 一律可重试——误接 DS 分类器会把 1113 放大成重试风暴");
        assert.equal(deepseekProvider.isContextLengthError(E_1261), false, "DS 不认纯 1261 码（message 无英文超长词）——误接则该压缩降级不降级");
        assert.equal(zhipuProvider.isContextLengthError(E_DS_CTX), false, "zhipu 不认 DS 英文长词");
        assert.equal(resolveProviderForModel("deepseek-flash").isContextLengthError(E_DS_CTX), true, "routed(deepseek-*) = DS 分类器对称正确");
        assert.equal(zhipuProvider.isImageUnsupportedError(E_1210), true, "zhipu 认自家 1210");
        assert.equal(deepseekProvider.isImageUnsupportedError(E_1210), false, "DS 不认 zhipu 1210");
    });

    it("streamInference 行为级：zhipu 429/1113 → 不重试快速失败（判别性负例：DS 分类器会重试）", async () => {
        queue(zErr(429, "1113", "余额不足或无可用资源包,请充值。"));
        const { result } = await drive("glm-5.4");
        assert.equal(result.kind, "error", "1113 不进重试通道（routed=zhipu 分类器判不可重试）");
        assert.equal(stubCalls.length, 1, "恰好一次出站请求（若误接 DS 分类器此处 ≥2）");
    });

    it("streamInference 行为级：zhipu 429/1305 → 经 zhipu 分类器重试后成功", async () => {
        queue(zErr(429, "1305", "该模型当前访问量过大，请您稍后再试"), OK_SSE);
        const before = stubCalls.length;
        const { result } = await drive("glm-5.4");
        assert.equal(result.kind, "completed");
        assert.equal(stubCalls.length - before, 2, "首跑 + 一次瞬态重试");
    });

    it("streamInference 行为级：DS 429 → DS 分类器重试后成功（零回归锚）", async () => {
        queue(zErr(429, "", "rate limited"), OK_SSE);
        const before = stubCalls.length;
        const { result } = await drive("deepseek-flash");
        assert.equal(result.kind, "completed");
        assert.equal(stubCalls.length - before, 2, "首跑 + 一次瞬态重试（DS 分类器 429 一律可重试）");
    });

    it("streamInference 行为级：glm 轮贴图吃 zhipu 400/1210 → 折叠为文本占位重试一次（视觉自学习降级跟路由）", async () => {
        const IMG_MSGS = [
            { role: "system", content: "s" },
            { role: "user", content: [
                { type: "text", text: "看这张图" },
                { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } },
            ] },
        ];
        queue(
            zErr(400, "1210", "messages.content.type 参数非法，取值范围 ['text']"),
            OK_SSE,
        );
        const before = stubCalls.length;
        const { result, ctx } = await drive("glm-5.4", IMG_MSGS);
        assert.equal(result.kind, "completed", "折叠重试后成功");
        assert.equal(stubCalls.length, before + 2, "首跑 400 + 折叠重试");
        assert.ok(Array.isArray(stubCalls[stubCalls.length - 2].body.messages.at(-1)?.content), "首轮请求体带图片 part（乐观直发）");
        const folded = ctx.message[1];
        assert.equal(typeof folded.content, "string", "降级后消息数组槽位已折叠（引用共享，本 run 后续轮不再二次 400）");
        assert.match(folded.content as string, /图片未送达/);
    });
});

// ============ ④ 跨厂历史互操作（§1 承重假设：两家 wire 同形）============

describe("跨厂历史互操作：DS 构造历史进 zhipu 出口（反向对称）", () => {
    /** DS buildAssistantMessage 产物：reasoning_content + tool_calls（落盘原样进历史的形状）。 */
    const dsAssistant = deepseekProvider.buildAssistantMessage({
        content: "结论正文",
        reasoning: "思考过程记录",
        toolCalls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }],
    });
    const history = [
        { role: "system", content: "s" },
        dsAssistant,
        { role: "tool", tool_call_id: "call_1", content: "文件内容" },
        { role: "user", content: "继续" },
    ];

    const wireAssistantOf = (body: any) => body.messages.filter((m: any) => m.role === "assistant");

    it("DS 历史 → zhipu streamChat 请求体：出口剥 reasoning_content + tool_calls 同构", async () => {
        queue(OK_SSE);
        const before = stubCalls.length;
        for await (const _c of zhipuStreamChat(history as any, undefined, { model: "glm-5.4" })) void _c;
        const body = stubCalls[before].body;
        assert.equal(body.model, "glm-5.4");
        for (const m of body.messages) {
            assert.ok(!("reasoning_content" in m), "出口统一剥离历史思考记录（复用 stripHistoricalReasoning，P3 实证）");
        }
        const wa = wireAssistantOf(body);
        assert.equal(wa.length, 1);
        assert.equal(wa[0].content, "结论正文");
        assert.deepEqual(wa[0].tool_calls, [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }], "tool_calls 字段同构（OpenAI 形，跨厂会话不 400）");
        assert.equal(typeof (history[1] as any).reasoning_content, "string", "落盘构造不剥——入参原样（剥离只发生在请求出口）");
    });

    it("反向对称：zhipu 构造历史 → DS streamChat 请求体同款形状", async () => {
        queue(OK_SSE);
        const zpAssistant = zhipuProvider.buildAssistantMessage({
            content: "GLM 结论",
            reasoning: "GLM 思考",
            toolCalls: [{ id: "call_2", type: "function", function: { name: "edit_file", arguments: '{"path":"b.ts"}' } }],
        });
        const zHistory = [
            { role: "system", content: "s" },
            zpAssistant,
            { role: "tool", tool_call_id: "call_2", content: "结果" },
            { role: "user", content: "继续" },
        ];
        const before = stubCalls.length;
        for await (const _c of dsStreamChat(zHistory as any, undefined, { model: "deepseek-flash" })) void _c;
        const body = stubCalls[before].body;
        assert.equal(body.model, "deepseek-flash");
        for (const m of body.messages) {
            assert.ok(!("reasoning_content" in m), "DS 出口同款剥离（GLM 产 reasoning_content 字段名与 DS 同形）");
        }
        const wa = wireAssistantOf(body);
        assert.deepEqual(wa[0].tool_calls, [{ id: "call_2", type: "function", function: { name: "edit_file", arguments: '{"path":"b.ts"}' } }]);
    });
});

// ============ ⑤ 跨厂双模型分流 + 双懒加载单例 ============

describe("跨厂双模型分流（主 deepseek-* / 子 glm-*）与双懒加载单例共存", () => {
    it("两轮 streamInference 各打各端点：URL 端口可辨 + wire 形状判别（stream_options vs tool_stream）", async () => {
        queue(OK_SSE);
        const mainStart = stubCalls.length;
        const main = await drive("deepseek-flash");
        assert.equal((main.result as any).kind, "completed");
        const mainCall = stubCalls[mainStart];
        assert.match(mainCall.url, /127\.0\.0\.1:9/, "主轮打 DS 端点");
        assert.equal(mainCall.body.model, "deepseek-flash");
        assert.ok(mainCall.body.stream_options?.include_usage, "DS wire：stream_options.include_usage");
        assert.ok(!("tool_stream" in mainCall.body), "DS wire：无 tool_stream");
        assert.equal(main.captured.find((b: any) => b.eventType === "llm.request")?.metadata?.model, "deepseek-flash", "trace llm.request 模型字段分流①");

        queue(OK_SSE);
        const subStart = stubCalls.length;
        const sub = await drive("glm-5.4");
        assert.equal((sub.result as any).kind, "completed");
        const subCall = stubCalls[subStart];
        assert.match(subCall.url, /127\.0\.0\.1:10/, "子轮打 zhipu 端点");
        assert.equal(subCall.body.model, "glm-5.4");
        assert.equal(subCall.body.tool_stream, true, "zhipu wire：tool_stream:true（P7）");
        assert.ok(!("stream_options" in subCall.body), "zhipu wire：不带 stream_options（P4/P10）");
        assert.equal(sub.captured.find((b: any) => b.eventType === "llm.request")?.metadata?.model, "glm-5.4", "trace llm.request 模型字段分流②");

        assert.equal(resolveSubagentModel("glm-5.4", undefined, "deepseek-flash"), "glm-5.4", "spawn_agent 调用参数最高优先——glm id 流到 streamInference 即被路由");
    });

    it("双懒加载单例共存：两家 client 同进程各自单例、互不污染；同 specifier 实例同一（双模块实例坑锚）", () => {
        const ds1 = getModel();
        const ds2 = getModel();
        const zp1 = getZhipuModel();
        const zp2 = getZhipuModel();
        assert.equal(ds1, ds2, "DS client 单例");
        assert.equal(zp1, zp2, "zhipu client 单例");
        assert.notEqual(ds1, zp1, "两家 client 互不污染（各自 baseURL/key）");
        assert.match(String((ds1 as any).baseURL), /127\.0\.0\.1:9/);
        assert.match(String((zp1 as any).baseURL), /127\.0\.0\.1:10/);
        // tsx 双模块实例坑红线：resolver 内部与测试侧必须同一 module 实例（specifier 混用会产生
        // 第二份 provider 对象，热切换/setActiveProvider 语义静默失效——identity 即证据）
        assert.equal(resolveProviderForModel("glm-5.4"), zhipuProvider);
        assert.equal(resolveProviderForModel("deepseek-flash"), activeProvider);
    });
});

describe("跨厂并集候选 helper（#17 第三笔 / S8 发现路径：双 key picker 联动）", () => {
    it("双 key 齐备：默认厂面 ∪ 对方家族面（key 在场过滤、去重、默认厂在前）", async () => {
        const { crossProviderSelectableModels: union } = await import("@/llm/providerRoute.ts");
        assert.deepEqual(union(), [
            "deepseek-flash", "deepseek-v4-pro",
            "glm-5.4", "glm-5.3", "glm-5.3-flash", "glm-5.2", "glm-4.7-flash",
        ], "deepseek 默认厂 + ZHIPU_API_KEY 在场 → 两家族并列（S8 判据①）");
        setActiveProvider(zhipuProvider);
        try {
            assert.deepEqual(union(), [
                "glm-5.4", "glm-5.3", "glm-5.3-flash", "glm-5.2", "glm-4.7-flash",
                "deepseek-flash", "deepseek-v4-pro",
            ], "zhipu 默认厂 + DEEP_SEEK_API_KEY 在场 → 反向并列");
        } finally {
            resetActiveProvider();
        }
    });

    it("缺对方 key：只列默认厂家族（防列出不可用 id；现状行为逐字节）", async () => {
        const { crossProviderSelectableModels: union } = await import("@/llm/providerRoute.ts");
        const saved = process.env.ZHIPU_API_KEY;
        delete process.env.ZHIPU_API_KEY;
        try {
            assert.deepEqual(union(), ["deepseek-flash", "deepseek-v4-pro"]);
        } finally {
            process.env.ZHIPU_API_KEY = saved;
        }
        const savedDs = process.env.DEEP_SEEK_API_KEY;
        delete process.env.DEEP_SEEK_API_KEY;
        setActiveProvider(zhipuProvider);
        try {
            assert.deepEqual(union(), ["glm-5.4", "glm-5.3", "glm-5.3-flash", "glm-5.2", "glm-4.7-flash"]);
        } finally {
            process.env.DEEP_SEEK_API_KEY = savedDs;
            resetActiveProvider();
        }
    });

    it("replay 下不并任何家族（路由禁用红线在发现路径同口径）", async () => {
        const { crossProviderSelectableModels: union } = await import("@/llm/providerRoute.ts");
        const replay = createReplayProvider({ turns: [] });
        setActiveProvider(replay);
        try {
            assert.deepEqual(union(), [], "replay selectableModels 空 + 不并对方家族");
        } finally {
            resetActiveProvider();
        }
    });
});


describe("混合 run 计价分列（方案 §3 守门：glm 主模型 + DS aux）", () => {
    it("costYuan 按 glm-5.4 价、auxCostYuan 按 activeProvider.auxModel(deepseek-flash) 价，receipt 分列正确", () => {
        const l = createRunLedger({ model: "glm-5.4" });
        // glm-5.4 平价 8/28/2（元/M）：80K miss 输入 + 20K cacheHit + 10K 输出 = (80K×8+20K×2+10K×28)/1e6
        l.addUsage({ prompt_tokens: 100_000, completion_tokens: 10_000, total_tokens: 110_000, cached_tokens: 20_000 });
        // aux 跟默认厂（本文件默认厂 deepseek → deepseek-flash）：50K 输入按 flash 价折算
        l.reportAuxUsage({ prompt_tokens: 50_000, completion_tokens: 0, total_tokens: 50_000, cached_tokens: 0 }, "compact");
        const r = l.receiptFields();
        assert.equal(r.costYuan, roundYuan6((80_000 * 8 + 20_000 * 2 + 10_000 * 28) / 1e6), "主模型按 glm 价（主链 calcCostYuan 按模型名查表自动正确）");
        const auxExpect = calcCostYuan(activeProvider.auxModel, { promptTokens: 50_000, completionTokens: 0, cachedTokens: 0 });
        assert.ok(auxExpect != null && auxExpect > 0, "deepseek-flash 有价（calcCostYuan 非 null）");
        assert.equal(r.auxCostYuan, roundYuan6(auxExpect), "aux 按默认厂 auxModel 价（#16-② 口径不变）");
        assert.notEqual(r.costYuan, r.auxCostYuan, "glm 主价 ≠ flash aux 价——数值判别防误接单一价表");
        const f = l.usageLogFields();
        assert.equal(f.costYuan, r.costYuan, "usageLog 与 receipt 同分列");
        assert.equal(f.auxCostYuan, r.auxCostYuan);
    });
});

describe("usageLog provider 字段（#17 第二笔：run 级实际路由厂）", () => {
    it("recordUsageRun 落盘 provider 字段、readUsageRecords 读回（附加字段历史行缺省容错）", async () => {
        const ok = await recordUsageRun({
            v: 1, ts: new Date().toISOString(),
            sessionId: "route-usage-check-1", runId: "r1", depth: 0,
            model: "glm-5.4", provider: "zhipu",
            stopReason: "normal", rounds: 1, durationMs: 1, tools: {},
        });
        assert.equal(ok, true);
        const recs = await readUsageRecords();
        const hit = recs.find((r) => r.sessionId === "route-usage-check-1");
        assert.ok(hit, "记录落盘可读回");
        assert.equal((hit as any).provider, "zhipu");
        assert.equal((hit as any).model, "glm-5.4");
    });

    it("runAgent 落盘接线源码扫描：provider=resolveProviderForModel(effectiveModel).id（对 run 的 effectiveModel 同一 resolver）", async () => {
        const CORE_ROOT2 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
        const ra = await fs.readFile(path.join(CORE_ROOT2, "src/agent/runAgent.ts"), "utf-8");
        assert.match(ra, /provider: resolveProviderForModel\(effectiveModel\)\.id/);
        const ul = await fs.readFile(path.join(CORE_ROOT2, "src/observability/usageLog.ts"), "utf-8");
        assert.match(ul, /provider\?: string/, "UsageRunRecord 类型含 provider 附加字段");
    });
});

describe("身份段按主循环路由厂（#17 第二笔：v1 只修主循环段）", () => {
    it("行为级：路由厂 zhipu → 身份说智谱 GLM；默认厂 deepseek → 身份说 DeepSeek（buildSystemPrompt 纯函数）", () => {
        assert.match(buildSystemPrompt(resolveProviderForModel("glm-5.4")), /智谱 GLM/, "主循环跑 GLM 时身份不再错说 DeepSeek");
        assert.match(buildSystemPrompt(resolveProviderForModel("deepseek-flash")), /DeepSeek/);
        assert.doesNotMatch(buildSystemPrompt(resolveProviderForModel("glm-5.4")), /基于 DeepSeek/);
    });

    it("接线源码扫描：chatProcessing 身份段吃 resolver 产物（effectiveModel 同源）", async () => {
        const CORE_ROOT2 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
        const cp = await fs.readFile(path.join(CORE_ROOT2, "src/serve/chatProcessing.ts"), "utf-8");
        assert.match(cp, /buildSystemPrompt\(resolveProviderForModel\(effectiveModel\)\)/);
        assert.doesNotMatch(cp, /buildSystemPrompt\(activeProvider\)/, "身份段不得残留 activeProvider 直调");
    });
});

describe("旁路与可见性（#17 第二笔：listen 警告点名 + /debug 可达厂商）", () => {
    it("listen.ts hasLlmKey 维持按默认厂认 key（不改并集红线）+ 警告文案点名缺哪把 key", async () => {
        const CORE_ROOT2 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
        const s = await fs.readFile(path.join(CORE_ROOT2, "src/batch/feishu/listen.ts"), "utf-8");
        assert.match(s, /isZhipuDefault \? !!process\.env\.ZHIPU_API_KEY : !!process\.env\.DEEP_SEEK_API_KEY/, "按默认厂认 key——不改两 key 并集（并集会掩盖 PROVIDER=zhipu 缺 ZHIPU key 的真错配）");
        assert.doesNotMatch(s, /!!process\.env\.ZHIPU_API_KEY\s*\|\|\s*!!process\.env\.DEEP_SEEK_API_KEY/);
        assert.match(s, /gatekeeperNoKey", isZhipuDefault \? "ZHIPU_API_KEY" : "DEEP_SEEK_API_KEY/, "警告按当前 provider 点名缺哪把 key");
    });

    it("/debug 可达厂商行：按对方 key 在场列出另一家族（i18n 双语键齐）", async () => {
        const CORE_ROOT2 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
        const s = await fs.readFile(path.join(CORE_ROOT2, "src/observability/inspect.ts"), "utf-8");
        assert.match(s, /reachableOtherFamily/);
        assert.match(s, /dbgReachable/, "i18n 键");
        assert.match(s, /dbgReachableNone/, "i18n 缺省键");
        const zhCount = (s.match(/dbgReachable/g) ?? []).length;
        assert.equal(zhCount >= 3, true, "zh 词表 + en 词表 + 调用点三处齐（i18n-parity 闸门兜底键集一致）");
    });
});

// ============ ⑥ 红线回归（源码扫描防回退）============

describe("红线回归：显式面只认静态 selectableModels；streamInference 接线防回退", () => {
    // CORE_ROOT = src/core（同 zhipu-integration.test.ts 定位法：tests → core，不依赖进程 cwd）
    const CORE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const readRepo = (rel: string): Promise<string> => fs.readFile(path.join(CORE_ROOT, rel), "utf-8");
    const stripComments = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

    it("providerRoute.ts 代码面不含 fallbackModel / env 覆盖名消费（显式面收窄防回退，方案 §2 评估补）", async () => {
        const s = stripComments(await readRepo("src/llm/providerRoute.ts"));
        assert.doesNotMatch(s, /fallbackModel/, "显式命中面不得并入各厂 fallbackModel（env 覆盖名判错归属场景）");
        assert.doesNotMatch(s, /DEEP_SEEK_MODEL|ZHIPU_MODEL/, "env 覆盖名不参与路由判定");
        assert.match(s, /selectableModels/, "显式面 = 静态 selectableModels 合集");
        assert.match(s, /startsWith\("glm-"\)/);
        assert.match(s, /startsWith\("deepseek-"\)/);
    });

    it("streamInference 接线七点全走 routed（防回退扫描）", async () => {
        const s = stripComments(await readRepo("src/agent/streamInference.ts"));
        assert.match(s, /resolveProviderForModel\(effModel\(\)\)/);
        assert.match(s, /routed\.streamChat\(/);
        assert.match(s, /routed\.isConnectivityError\?\.\(streamErr\)/);
        assert.match(s, /routed\.isTransientError\(streamErr\)/);
        assert.match(s, /routed\.isContextLengthError\(streamErr\)/);
        assert.match(s, /routed\.isImageUnsupportedError\(streamErr\)/);
        assert.match(s, /routed\.buildAssistantMessage\(/);
        assert.match(s, /routed\.fallbackModel/);
        assert.doesNotMatch(s, /activeProvider\.streamChat|activeProvider\.isTransientError\(|activeProvider\.isContextLengthError\(|activeProvider\.isImageUnsupportedError\(|activeProvider\.buildAssistantMessage\(/, "消费点不得残留 activeProvider 直调（回落语义由 resolver 第 0/5 步承担）");
    });
});
