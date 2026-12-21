/**
 * @file tests/zhipu-provider.test.ts
 * @description 智谱 GLM provider 核心（第一笔，2026-12-18）守门测试——桩 fetch，不打真 API。
 *
 *  ★ 本文件必须先设 env 再 import：ZHIPU_* 常量与 DEEP_SEEK_PROVIDER 都在模块加载期读取
 *    （镜像 plan-model-env-layer.test.ts 范式；node --test 每个文件独立进程，env 互不污染）。
 *    测试设置过的 env 在 after teardown 清干净（全量并发防串）。
 *
 *  断言矩阵 ↔ 方案 §7 单测①②：
 *   ① provider 解析：=zhipu → activeProvider.id；缺 key 首次调用才抛（非加载期）；三字段值；
 *   ② zhipu streamChat chunk 映射：reasoning_content→reasoning、tool_call_delta 两形态（P7 实测的
 *      tool_stream 小片增量 / 整块单帧）、末帧 usage 含 cached_tokens 归一；
 *      强制思考分档：off 下 glm-5.4 无 thinking 字段、可关档有 disabled（桩捕获请求体断言）；
 *      错误分类器 zhipu 参数（1261/1210+message 特征/429 可重试/1113 不可重试/401 不命中）。
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const SANDBOX = await fs.mkdtemp(path.join(os.tmpdir(), "dsc-zhipu-provider-"));
process.env.DEEPSEEKER_CODE_DATA_DIR = SANDBOX;
process.env.WORKSPACE_ROOT = SANDBOX;
process.env.DEEP_SEEK_API_KEY ??= "test-key";
// ★ 模型/思考 env 清场（镜像 run-ledger.test.ts 范式）：下方断言以各 provider 缺省值为准
//   （deepseek-flash / glm-5.4 / effort high），开发者机器若设了这些 env 不清会让测试与机器环境耦合
//   （2026-12-21 验证实测：本机 DEEP_SEEK_MODEL=deepseek-v4.1-flash-1214 时 replay/deepseek 三字段断言红 2 条）。
delete process.env.DEEP_SEEK_MODEL;
delete process.env.DEEP_SEEK_AUX_MODEL;
delete process.env.DEEP_SEEK_THINKING;
delete process.env.DEEP_SEEK_REASONING_EFFORT;
delete process.env.ZHIPU_MODEL;
delete process.env.ZHIPU_AUX_MODEL;
// ★ baseURL 指向本地不可达地址：桩漏接也绝不外呼真实 API（同 reasoning-strip.test.ts）
process.env.DEEP_SEEK_API_URL = "http://127.0.0.1:9";
process.env.DEEP_SEEK_PROVIDER = "zhipu";
process.env.ZHIPU_API_KEY = "test-zhipu-key";
process.env.ZHIPU_API_URL = "http://127.0.0.1:9";

const TEARDOWN_ENV_KEYS = [
    "DEEPSEEKER_CODE_DATA_DIR", "WORKSPACE_ROOT", "DEEP_SEEK_PROVIDER",
    "ZHIPU_API_KEY", "ZHIPU_API_URL", "DEEP_SEEK_API_URL", "DEEP_SEEK_API_KEY",
];
after(() => {
    for (const k of TEARDOWN_ENV_KEYS) delete process.env[k];
    delete process.env.ZHIPU_MODEL;
    delete process.env.ZHIPU_AUX_MODEL;
});

// ============ fetch 桩（shared 单点桩口——经 deepseek client re-export 注入即两家生效）============

let lastBody: any = null;
let sseBody: string | null = null;   // 置非 null 时返回 SSE，否则返回普通 JSON
const realFetch = globalThis.fetch;
globalThis.fetch = (async (_url: any, init: any): Promise<Response> => {
    lastBody = JSON.parse(String(init?.body ?? "{}"));
    if (sseBody !== null) return new Response(sseBody, { status: 200, headers: { "content-type": "text/event-stream" } });
    return new Response(JSON.stringify({ id: "c", choices: [{ message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } }), {
        status: 200, headers: { "content-type": "application/json" },
    });
}) as unknown as typeof globalThis.fetch;

const { __setLlmFetchForTest } = await import("@/llm/providers/deepseek/client.ts");
__setLlmFetchForTest(globalThis.fetch);

const { activeProvider } = await import("@/llm/model.ts");
const { zhipuProvider } = await import("@/llm/providers/zhipu/index.ts");
const { streamChat } = await import("@/llm/providers/zhipu/stream.ts");
const { getZhipuModel } = await import("@/llm/providers/zhipu/client.ts");
const { createReplayProvider } = await import("@/llm/providers/replay/index.ts");

/** 智谱 P7 实测 SSE 帧工具：chunk(delta, extra)——extra 放 finish_reason/usage（外挂顶层）。 */
const zchunk = (delta: any, extra: any = {}): string =>
    JSON.stringify({ id: "z", object: "chat.completion.chunk", created: 0, model: "glm-5.3-flash", choices: [{ index: 0, delta, finish_reason: null }], ...extra });

const driveStream = async (msgs: any[], opts: any = {}): Promise<any[]> => {
    const chunks: any[] = [];
    for await (const c of streamChat(msgs as any, undefined, opts as any)) chunks.push(c);
    return chunks;
};

const BASIC_MSGS: any[] = [
    { role: "system", content: "s" },
    { role: "user", content: "q" },
];

// ============ ① provider 解析与三字段 ============

describe("zhipu provider 解析（启动期 env）", () => {
    it("DEEP_SEEK_PROVIDER=zhipu → activeProvider 即 zhipuProvider，身份/模型字段符合探针定案", () => {
        assert.equal(activeProvider.id, "zhipu");
        assert.equal(zhipuProvider.displayName, "DeepSeeker-Code");
        assert.equal(zhipuProvider.modelLabel, "智谱 GLM");
        assert.equal(zhipuProvider.fallbackModel, "glm-5.4");
        assert.equal(zhipuProvider.auxModel, "glm-5.3-flash");
        assert.deepEqual(zhipuProvider.selectableModels, ["glm-5.4", "glm-5.3", "glm-5.3-flash", "glm-5.2", "glm-4.7-flash"]);
    });

    it("replay provider 三字段补齐：fallbackModel 非空（回放键位逐字节一致）、selectableModels 空", () => {
        const replay = createReplayProvider({ turns: [] });
        assert.equal(replay.fallbackModel, "deepseek-flash", "MODEL_NAME 缺省值——回放键位与既有产物逐字节一致");
        assert.equal(replay.auxModel, "deepseek-flash");
        assert.deepEqual(replay.selectableModels, []);
    });

    it("缺 ZHIPU_API_KEY 首次调用才抛清晰错误（非加载期）", () => {
        const saved = process.env.ZHIPU_API_KEY;
        delete process.env.ZHIPU_API_KEY;
        try {
            assert.throws(() => getZhipuModel(), /ZHIPU_API_KEY 未设置/);
        } finally {
            process.env.ZHIPU_API_KEY = saved;
        }
    });

    it("deepseekProvider 三字段补齐（SELECTABLE_MODELS 自 createModel re-export 面不变）", async () => {
        const { deepseekProvider } = await import("@/llm/providers/deepseek/index.ts");
        const { SELECTABLE_MODELS } = await import("@/llm/createModel.ts");
        assert.equal(deepseekProvider.fallbackModel, "deepseek-flash");
        assert.equal(deepseekProvider.auxModel, "deepseek-flash");
        assert.deepEqual(SELECTABLE_MODELS, ["deepseek-flash", "deepseek-v4-pro"]);
        assert.equal(deepseekProvider.selectableModels, SELECTABLE_MODELS, "同一数组（单一数据源）");
    });
});

// ============ ② streamChat chunk 映射（P7 两形态）============

describe("zhipu streamChat chunk 标准化映射", () => {
    it("tool_stream 小片增量形态：reasoning / 分片 argumentsDelta / 末帧 usage(cached_tokens) 顺序归一", async () => {
        // 智谱 P7 实测形状：首帧带 id/name，后续帧仅 index+arguments 增量；末帧（finish_reason 帧）usage 外挂
        sseBody =
            `data: ${zchunk({ role: "assistant", reasoning_content: "想一想" })}\n\n` +
            `data: ${zchunk({ tool_calls: [{ id: "call_1", index: 0, type: "function", function: { name: "get_weather", arguments: "{" } }] })}\n\n` +
            `data: ${zchunk({ tool_calls: [{ index: 0, type: "function", function: { arguments: "location" } }] })}\n\n` +
            `data: ${zchunk({ content: "北京天气" })}\n\n` +
            `data: ${zchunk({ role: "assistant", content: "" }, { choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 171, completion_tokens: 37, total_tokens: 208, prompt_tokens_details: { cached_tokens: 37 }, completion_tokens_details: { reasoning_tokens: 25 } } })}\n\n` +
            `data: [DONE]\n\n`;
        try {
            const chunks = await driveStream(BASIC_MSGS);
            assert.deepEqual(chunks, [
                { kind: "reasoning", text: "想一想" },
                { kind: "tool_call_delta", index: 0, id: "call_1", type: "function", nameDelta: "get_weather", argumentsDelta: "{" },
                { kind: "tool_call_delta", index: 0, id: undefined, type: "function", nameDelta: undefined, argumentsDelta: "location" },
                { kind: "text", text: "北京天气" },
                { kind: "usage", usage: { prompt_tokens: 171, completion_tokens: 37, total_tokens: 208, cached_tokens: 37 } },
            ], "P7 小片增量：分片逐 yield（streamInference 按 index 累积拼接），usage 归一含 cached_tokens");
        } finally {
            sseBody = null;
        }
    });

    it("整块单帧形态（不带 tool_stream 的服务端行为）：单帧全量 tool_call → 单个 tool_call_delta 全字段", async () => {
        sseBody =
            `data: ${zchunk({ role: "assistant", tool_calls: [{ id: "call_2", index: 0, type: "function", function: { name: "calc", arguments: '{"expr":"2+2"}' } }] })}\n\n` +
            `data: ${zchunk({}, { choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 4 } } })}\n\n` +
            `data: [DONE]\n\n`;
        try {
            const chunks = await driveStream(BASIC_MSGS);
            const toolChunks = chunks.filter((c) => c.kind === "tool_call_delta");
            assert.equal(toolChunks.length, 1, "整块=单分片（index 累积映射天然兼容）");
            assert.deepEqual(toolChunks[0], { kind: "tool_call_delta", index: 0, id: "call_2", type: "function", nameDelta: "calc", argumentsDelta: '{"expr":"2+2"}' });
            assert.deepEqual(chunks[chunks.length - 1], { kind: "usage", usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cached_tokens: 0 } });
        } finally {
            sseBody = null;
        }
    });
});

// ============ ③ 强制思考清单分档（桩捕获请求体）============

describe("zhipu thinking 强制思考清单分档（P5 定案）", () => {
    it("THINKING 关闭 + glm-5.4（强制思考清单内）→ 请求体无 thinking 字段（不发 disabled）", async () => {
        await driveStream(BASIC_MSGS, { thinkingLevel: "off" });
        assert.equal(lastBody.model, "glm-5.4");
        assert.ok(!("thinking" in lastBody), "强制思考档不发 thinking.type（标准端点 disabled 会 400/1210）");
        assert.equal(lastBody.reasoning_effort, "high", "off 时 effort 回落 high（与 deepseek 版同口径）");
        assert.equal(lastBody.tool_stream, true, "P7：请求体带 tool_stream:true");
        assert.ok(!("stream_options" in lastBody), "P4/P10：不带 stream_options（裸流式末帧自带 usage）");
        assert.equal(lastBody.stream, true);
    });

    it("THINKING 关闭 + glm-5.2（可关档）→ 请求体带 thinking:{type:'disabled'}（开关生效，P5 实测）", async () => {
        await driveStream(BASIC_MSGS, { thinkingLevel: "off", model: "glm-5.2" });
        assert.deepEqual(lastBody.thinking, { type: "disabled" });
        assert.equal(lastBody.model, "glm-5.2");
    });

    it("开启思考 + glm-5.4 → thinking:{type:'enabled'}（强制档默认形态）", async () => {
        await driveStream(BASIC_MSGS, { thinkingLevel: "high" });
        assert.deepEqual(lastBody.thinking, { type: "enabled" });
        assert.equal(lastBody.reasoning_effort, "high");
    });

    it("缺省 opts（env 层）→ thinking enabled + effort 回落 ZHIPU_REASONING_EFFORT", async () => {
        await driveStream(BASIC_MSGS, {});
        assert.deepEqual(lastBody.thinking, { type: "enabled" });
        assert.equal(lastBody.reasoning_effort, "high");
    });

    it("thinkingLevel:max 透传 max（zhipu effort 档兼容）", async () => {
        await driveStream(BASIC_MSGS, { thinkingLevel: "max" });
        assert.equal(lastBody.reasoning_effort, "max");
    });
});

// ============ ④ 错误分类器（工厂 zhipu 参数，P8/P9 探针错误体原文定案）============

describe("zhipu 错误分类器（shared 工厂参数）", () => {
    const P = zhipuProvider;

    it("isContextLengthError：400/1261 命中；message 英文正则兜底；非 400/其它码不命中", () => {
        // P8 探针错误体原文：{"error":{"code":"1261","message":"Prompt exceeds max length"}}
        // （openai SDK APIError 形态：响应体 error 对象挂 e.error，响应 message 同时进顶层 e.message）
        assert.equal(P.isContextLengthError({ status: 400, error: { code: "1261", message: "Prompt exceeds max length" }, message: "Prompt exceeds max length" }), true);
        assert.equal(P.isContextLengthError({ status: 400, message: "Prompt exceeds max length" }), true, "正则兜底（code 缺失形态）");
        assert.equal(P.isContextLengthError({ status: 400, error: { code: "1210", message: "参数非法" }, message: "参数非法" }), false);
        assert.equal(P.isContextLengthError({ status: 500, error: { code: "1261" } }), false, "status 门槛");
    });

    it("isImageUnsupportedError：400/1210+messages.content.type 命中；1210 通用码不带 message 特征不命中（关键负例）", () => {
        // P6 探针错误体原文：{"error":{"code":"1210","message":"messages.content.type 参数非法，取值范围 ['text']"}}
        assert.equal(P.isImageUnsupportedError({ status: 400, error: { code: "1210", message: "messages.content.type 参数非法，取值范围 ['text']" }, message: "messages.content.type 参数非法，取值范围 ['text']" }), true);
        // P5 探针错误体原文（同为 1210 的通用参数错）：不得误判为贴图错误
        assert.equal(P.isImageUnsupportedError({ status: 400, error: { code: "1210", message: "该模型始终思考，不支持关闭思考；请使用 low、high 或 max。" }, message: "该模型始终思考，不支持关闭思考；请使用 low、high 或 max。" }), false);
        assert.equal(P.isImageUnsupportedError({ status: 400, error: { code: "1261", message: "Prompt exceeds max length" }, message: "Prompt exceeds max length" }), false);
        assert.equal(P.isImageUnsupportedError({ status: 429, error: { code: "1210", message: "messages.content.type 参数非法" }, message: "messages.content.type 参数非法" }), false, "status 门槛");
    });

    it("isTransientError：429/5xx 命中；1113 不可重试（关键负例）；401 不命中；连接层错误命中", () => {
        // P9 探针错误体原文：429/1305「该模型当前访问量过大，请您稍后再试」
        assert.equal(P.isTransientError({ status: 429, error: { code: "1305", message: "该模型当前访问量过大，请您稍后再试" } }), true);
        assert.equal(P.isTransientError({ status: 500, message: "内部错误" }), true);
        // 1113「余额不足或无可用资源包,请充值。」——429 形态但重试无意义（端点/key 不匹配）
        assert.equal(P.isTransientError({ status: 429, error: { code: "1113", message: "余额不足或无可用资源包,请充值。" } }), false, "1113 不可重试（工厂 noRetryCodes）");
        // P9 探针错误体原文：401/401「令牌已过期或验证不正确」（code 与文档码表 1000/1001 不一致，实测为准）
        assert.equal(P.isTransientError({ status: 401, error: { code: "401", message: "令牌已过期或验证不正确" } }), false);
        assert.equal(P.isTransientError(new TypeError("terminated")), true, "裸 terminated（undici 流中断）");
    });

    it("isConnectivityError：连接层命中、429/5xx 排除（⊆ isTransientError）", () => {
        assert.equal(P.isConnectivityError(new TypeError("terminated")), true);
        assert.equal(P.isConnectivityError({ status: 429, error: { code: "1305" } }), false);
        assert.equal(P.isConnectivityError({ status: 503, message: "" }), false);
    });
});

// ============ ⑤ aux 链请求体（summarize/classifyRisk 有意分叉）============

describe("zhipu aux 链（summarize / classifyRisk）", () => {
    it("summarize 走 aux 模型 + thinking:enabled + effort low（P5 有意分叉：5.3-flash 强制思考不可关）", async () => {
        await zhipuProvider.summarize([{ role: "user", content: "长文" } as any], undefined, {});
        assert.equal(lastBody.model, "glm-5.3-flash");
        assert.deepEqual(lastBody.thinking, { type: "enabled" }, "5.3-flash 强制思考不可关（disabled 在标准端点 400/1210）");
        assert.equal(lastBody.reasoning_effort, "low", "effort low 控思考成本（P5：reasoning_tokens≈49 vs max≈127）");
        assert.equal(lastBody.stream, false);
    });

    it("classifyRisk fail-closed：桩 200 下按内容判 SAFE；异常路径回 risky", async () => {
        const verdict = await zhipuProvider.classifyRisk("read_file", { path: "a.txt" }, "查看");
        assert.equal(verdict, "risky", "桩返回 'ok' 非显式 SAFE → fail-closed");
    });
});

// 恢复全局 fetch（进程内后续 import 不受污染；teardown 只清 env）
after(() => {
    globalThis.fetch = realFetch;
});
