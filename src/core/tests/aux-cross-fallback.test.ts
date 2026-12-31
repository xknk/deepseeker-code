/**
 * @file tests/aux-cross-fallback.test.ts
 * @description #29 卡 1（2026-12-31）：摘要 aux 跨厂降级——chatWithModelWithSummary 失败路径行为钉。
 *  背景：12-31 会话 4926c804 默认厂（蚂蚁网关）key 欠费 402，摘要三连败压缩熔断收场；第一次失败到
 *  熔断之间 7 分钟白跑 ~140 轮（占该 run token 76%）。402 是 key 级失败——同厂换模型无解，降级必须跨厂。
 *  钉：非限流失败换厂恰重试一次并返回备厂结果；429 / 用户中止 / 无备厂不降级原样抛；备厂再失败
 *  冒泡（既有失败计数 → 熔断链不变）；resolveAuxBackupProvider 默认解析七态。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
    chatWithModelWithSummary,
    setActiveProvider,
    resetActiveProvider,
    setAuxBackupResolverForTests,
    resolveAuxBackupProvider,
} from "@/llm/model.ts";
import { deepseekProvider } from "@/llm/providers/deepseek/index.ts";
import { zhipuProvider } from "@/llm/providers/zhipu/index.ts";
import { LLMProvider } from "@/llm/provider.ts";
import type { outMsg } from "@/llm/type.ts";

/** 最小假 provider：只实现本测试触达的面（summarize 可注入行为，其余占位抛错防误用）。 */
const fakeProvider = (id: string, summarizeImpl?: LLMProvider["summarize"]): LLMProvider => ({
    id,
    displayName: id,
    modelLabel: id,
    fallbackModel: `${id}-main`,
    auxModel: `${id}-aux`,
    selectableModels: [],
    streamChat: (() => { throw new Error("unused in this test"); }) as LLMProvider["streamChat"],
    summarize: summarizeImpl ?? (async () => { throw new Error("primary-boom"); }) as LLMProvider["summarize"],
    classifyRisk: (async () => "risky") as LLMProvider["classifyRisk"],
    buildAssistantMessage: (() => ({ role: "assistant", content: "" })) as LLMProvider["buildAssistantMessage"],
    isContextLengthError: () => false,
    isTransientError: () => false,
    isConnectivityError: () => false,
    isImageUnsupportedError: () => false,
});

const okResp = (text: string): outMsg => ({ choices: [{ index: 0, message: { role: "assistant", content: text } }] }) as unknown as outMsg;

const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ["ZHIPU_API_KEY", "DEEP_SEEK_API_KEY", "DEEP_SEEK_AUX_CROSS_FALLBACK"] as const;

describe("aux 跨厂降级 — chatWithModelWithSummary 失败路径（#29 卡 1）", () => {
    beforeEach(() => {
        for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    });
    afterEach(() => {
        for (const k of ENV_KEYS) {
            if (savedEnv[k] === undefined) delete process.env[k];
            else process.env[k] = savedEnv[k];
        }
        resetActiveProvider();
        setAuxBackupResolverForTests(undefined);
    });

    it("非限流失败 + 备厂在场 → 恰调备厂一次、返回其结果（402 场景，主错不抛）", async () => {
        let backupCalls = 0;
        const backup = fakeProvider("zhipu", async () => { backupCalls++; return okResp("from-backup"); });
        setActiveProvider(fakeProvider("deepseek", async () => {
            throw Object.assign(new Error("402 Insufficient balance: apikey status is overdue"), { status: 402 });
        }));
        setAuxBackupResolverForTests(() => backup);
        const resp = await chatWithModelWithSummary([{ role: "user", content: "x" } as any], [], {});
        assert.equal(backupCalls, 1, "备厂恰被调用一次");
        assert.equal(resp.choices[0].message.content, "from-backup");
    });

    it("限流（429）→ 不降级，原错抛（换厂无意义，保 429 自愈指引链）", async () => {
        let backupCalls = 0;
        const backup = fakeProvider("zhipu", async () => { backupCalls++; return okResp("nope"); });
        setActiveProvider(fakeProvider("deepseek", async () => {
            throw Object.assign(new Error("429 rpm rate limit exceeded"), { status: 429 });
        }));
        setAuxBackupResolverForTests(() => backup);
        await assert.rejects(chatWithModelWithSummary([{ role: "user", content: "x" } as any], [], {}), /429/);
        assert.equal(backupCalls, 0);
    });

    it("message 含 429 字样（无 status 字段）同样不降级（宽匹配口径）", async () => {
        let backupCalls = 0;
        const backup = fakeProvider("zhipu", async () => { backupCalls++; return okResp("nope"); });
        setActiveProvider(fakeProvider("deepseek", async () => { throw new Error("rate limit hit"); }));
        setAuxBackupResolverForTests(() => backup);
        await assert.rejects(chatWithModelWithSummary([{ role: "user", content: "x" } as any], [], {}), /rate limit/);
        assert.equal(backupCalls, 0);
    });

    it("用户中止（signal.aborted）→ 不降级，原错抛", async () => {
        let backupCalls = 0;
        const backup = fakeProvider("zhipu", async () => { backupCalls++; return okResp("nope"); });
        setActiveProvider(fakeProvider("deepseek", async () => { throw new Error("This operation was aborted"); }));
        setAuxBackupResolverForTests(() => backup);
        const ac = new AbortController();
        ac.abort();
        await assert.rejects(chatWithModelWithSummary([{ role: "user", content: "x" } as any], [], { signal: ac.signal }), /aborted/);
        assert.equal(backupCalls, 0);
    });

    it("无备厂（解析返回 undefined）→ 原错原样抛", async () => {
        setActiveProvider(fakeProvider("deepseek", async () => { throw new Error("402 no balance"); }));
        setAuxBackupResolverForTests(() => undefined);
        await assert.rejects(chatWithModelWithSummary([{ role: "user", content: "x" } as any], [], {}), /402 no balance/);
    });

    it("备厂再失败 → 冒泡备厂错误（只重试一次，走既有失败计数→熔断链）", async () => {
        setActiveProvider(fakeProvider("deepseek", async () => { throw new Error("402 primary"); }));
        setAuxBackupResolverForTests(() => fakeProvider("zhipu", async () => { throw new Error("backup-down"); }));
        await assert.rejects(chatWithModelWithSummary([{ role: "user", content: "x" } as any], [], {}), /backup-down/);
    });

    it("成功路径零降级开销：首选成功时不触碰备厂解析", async () => {
        let resolverTouches = 0;
        setActiveProvider(fakeProvider("deepseek", async () => okResp("primary-ok")));
        setAuxBackupResolverForTests(() => { resolverTouches++; return fakeProvider("zhipu"); });
        const resp = await chatWithModelWithSummary([{ role: "user", content: "x" } as any], [], {});
        assert.equal(resp.choices[0].message.content, "primary-ok");
        assert.equal(resolverTouches, 0, "成功路径不应解析备厂");
    });
});

describe("aux 跨厂降级 — resolveAuxBackupProvider 默认解析（不触真实调用）", () => {
    beforeEach(() => {
        for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
    });
    afterEach(() => {
        for (const k of ENV_KEYS) {
            if (savedEnv[k] === undefined) delete process.env[k];
            else process.env[k] = savedEnv[k];
        }
        resetActiveProvider();
        setAuxBackupResolverForTests(undefined);
    });

    it("active=deepseek 且 ZHIPU_API_KEY 在场 → zhipuProvider", () => {
        delete process.env.DEEP_SEEK_AUX_CROSS_FALLBACK;
        process.env.ZHIPU_API_KEY = "k";
        setActiveProvider(deepseekProvider);
        assert.equal(resolveAuxBackupProvider()?.id, "zhipu");
    });

    it("active=zhipu 且 DEEP_SEEK_API_KEY 在场 → deepseekProvider（双向）", () => {
        delete process.env.DEEP_SEEK_AUX_CROSS_FALLBACK;
        process.env.DEEP_SEEK_API_KEY = "k";
        setActiveProvider(zhipuProvider);
        assert.equal(resolveAuxBackupProvider()?.id, "deepseek");
    });

    it("对方 key 不在场 → undefined（key 在场判定同 crossProviderSelectableModels 口径）", () => {
        delete process.env.DEEP_SEEK_AUX_CROSS_FALLBACK;
        delete process.env.ZHIPU_API_KEY;
        setActiveProvider(deepseekProvider);
        assert.equal(resolveAuxBackupProvider(), undefined);
    });

    it("active=replay → undefined（回放打真 API 是红线）", () => {
        setActiveProvider(fakeProvider("replay"));
        assert.equal(resolveAuxBackupProvider(), undefined);
    });

    it("测试注入厂（id 非内置三厂）→ undefined", () => {
        setActiveProvider(fakeProvider("recording"));
        assert.equal(resolveAuxBackupProvider(), undefined);
    });

    it("env DEEP_SEEK_AUX_CROSS_FALLBACK=0 → 恒 undefined（逃生通道）", () => {
        process.env.ZHIPU_API_KEY = "k";
        process.env.DEEP_SEEK_AUX_CROSS_FALLBACK = "0";
        setActiveProvider(deepseekProvider);
        assert.equal(resolveAuxBackupProvider(), undefined);
    });

    it("同厂无备厂语义：active=deepseek 且只有 DEEP_SEEK_API_KEY → undefined", () => {
        delete process.env.ZHIPU_API_KEY;
        delete process.env.DEEP_SEEK_AUX_CROSS_FALLBACK;
        process.env.DEEP_SEEK_API_KEY = "k";
        setActiveProvider(deepseekProvider);
        assert.equal(resolveAuxBackupProvider(), undefined);
    });
});
