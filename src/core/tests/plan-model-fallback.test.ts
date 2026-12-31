/**
 * @file tests/plan-model-fallback.test.ts
 * @description #28 卡 7（2026-12-31）计划期模型不可用自动退回会话模型守门——规格 12 条。
 *
 *  两层判定 + 一个退化动作：
 *  ① 免费预检（streamInference 发请求前）：跨厂且对方 key 不在 env（或缓存命中）→ 不发请求直接退化；
 *  ② 运行期白名单错误（401/402/404 + 智谱 1113）：首次尝试零 delta → 退化一次并用会话模型重发；
 *  ③ 退化动作：切模型重解析路由、缓存记原因码、发 model.plan_fallback UI 事件、onPlanFallback 同步
 *     effectiveModel + ledger 计价键（usageLog 记实际模型）。
 *
 *  非计划轮 / 计划=会话 / replay：行为逐字节不变（规格红线，零变化用例钉死）。
 *  既有四测试（plan-model-override / plan-model-env-layer / providerRoute / zhipu-integration）照旧全绿
 *  ——分别由各自文件与 core 全量承载。
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const SANDBOX = await fs.mkdtemp(path.join(os.tmpdir(), "dsc-plan-fallback-"));
process.env.DEEPSEEKER_CODE_DATA_DIR = SANDBOX;
delete process.env.DEEP_SEEK_PLAN_MODEL;
delete process.env.ZHIPU_API_KEY;   // 本文件默认场：默认厂 deepseek、无智谱 key（预检退化主场景）

// ★ 事件循环保活（同 plan-model-override）：等待全部是纯 promise，循环清空会致进程提前退出
const keepAlive = setInterval(() => { }, 100);
after(() => clearInterval(keepAlive));

const { setActiveProvider } = await import("@/llm/model.ts");
const { handleUnifiedChat } = await import("@/serve/chatProcessing.ts");
const { MODEL_NAME } = await import("@/llm/providers/deepseek/client.ts");
const { getPlanModelFallbackReason, setPlanModelFallback, clearPlanModelFallback } = await import("@/llm/planModelFallback.ts");
const { PROVIDER_KEY_ENV } = await import("@/llm/providerEnv.ts");

const FINAL_TEXT = "计划期模型退化守门测试：本轮已全部完成，无待续事项，此正文超过三十字以绕开草率收尾守护。";

/** 构造指定行为的 provider：id 可指定（deepseek/zhipu 走真路由白名单），streamChat 行为由 throwFactory 控制。 */
const { makeErrorClassifiers } = await import("@/llm/providers/shared/errors.ts");

const createStubProvider = (id: string, behavior: "ok" | "unavailable402" | "rateLimited429" | "bad400" | "late402") => {
    const calls: { model: unknown }[] = [];
    const streamChat = async function* (_messages: any[], _tools: any, opts: any): AsyncGenerator<any> {
        calls.push({ model: opts?.model });
        if (behavior === "unavailable402" || behavior === "late402") {
            const err: any = new Error("Insufficient Balance");
            err.status = 402;
            err.code = "402";
            throw err;
        }
        if (behavior === "rateLimited429") {
            const err: any = new Error("rate limited");
            err.status = 429;
            throw err;
        }
        if (behavior === "bad400") {
            const err: any = new Error("Invalid request: 参数非法");
            err.status = 400;
            throw err;
        }
        yield { kind: "text", text: FINAL_TEXT };
        yield { kind: "usage", usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
    };
    const cls = makeErrorClassifiers({
        contextLength: { statuses: [400], codes: ["context_length_exceeded"], re: /context_length/i },
        imageUnsupported: { statuses: [400, 422], msgRe: /image/i, codeRe: /image/i },
        transientNoRetryCodes: [],
        modelUnavailable: { statuses: [401, 402, 404], codes: [] },
    });
    const provider: any = {
        id, displayName: "Stub", modelLabel: "stub",
        fallbackModel: MODEL_NAME, auxModel: MODEL_NAME, selectableModels: id === "deepseek" ? ["deepseek-flash"] : ["glm-5.4"],
        streamChat,
        summarize: async () => ({
            id: "s", object: "chat.completion", created: 0, model: "stub",
            choices: [{ index: 0, message: { role: "assistant", content: "（测试摘要）", refusal: null }, finish_reason: "stop", logprobs: null }],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        }),
        classifyRisk: async () => "safe" as const,
        buildAssistantMessage: (parts: any) => {
            const m: any = { role: "assistant", content: parts.content };
            if (parts.toolCalls?.length) m.tool_calls = parts.toolCalls;
            return m;
        },
        ...cls,
    };
    return { provider, calls };
};

/** 跑一轮 handleUnifiedChat。 */
const runTurn = async (sid: string, stub: { provider: any; calls: { model: unknown }[] }, opts: Record<string, unknown>) => {
    setActiveProvider(stub.provider as any);
    const uiEvents: any[] = [];
    let outbound = "";
    await handleUnifiedChat(
        { sessionId: sid, content: "计划期模型退化守门：请直接回答即可。" },
        async (o) => { outbound = String((o as any)?.content ?? ""); },
        undefined, undefined, { ...opts, onUIEvent: (e: any) => uiEvents.push(e) } as any,
    );
    return { calls: stub.calls, outbound, uiEvents };
};

const fallbackEv = (uiEvents: any[]) => uiEvents.find((e) => e?.type === "model.plan_fallback");

describe("计划期模型不可用自动退化（#28 卡 7）· 预检层", () => {
    it("① 跨厂无 key 预检退化：计划模型 glm-5.4、无 ZHIPU_API_KEY → 不发请求直接退化到会话模型 + 事件字段正确", async () => {
        clearPlanModelFallback("glm-5.4");
        const h = createStubProvider("deepseek", "ok");   // 会话厂 deepseek，正常返回
        const { calls, uiEvents } = await runTurn("pf-preflight", h, {
            planMode: true, planModel: "glm-5.4", model: "deepseek-session-x",
        });
        assert.equal(calls.length, 1, "恰好一次 LLM 调用");
        assert.equal(calls[0]!.model, "deepseek-session-x", "预检退化 → 实际请求用会话模型");
        const ev = fallbackEv(uiEvents);
        assert.ok(ev, "model.plan_fallback 事件已发");
        assert.equal(ev.planModel, "glm-5.4");
        assert.equal(ev.sessionModel, "deepseek-session-x");
        assert.equal(ev.reasonCode, "no_key");
        assert.ok(!uiEvents.some((e) => e?.type === "model.plan_override"), "预检退化轮 plan_override 不发");
    });

    it("② 对方 key 在场 → 不退化（预检放行，运行期按 provider 实际返回走）", async () => {
        process.env.ZHIPU_API_KEY = "sk-test";
        // ★ patch 真 zhipuProvider.streamChat：key 在场时 routed 会解析到静态 zhipu 厂（providerRoute
        //   第 2/3 步查静态目录，stub 拦不住跨厂路由）——不 patch 会打真 API（假 key → 401 → 运行期退化）。
        const { zhipuProvider } = await import("@/llm/providers/zhipu/index.ts");
        const origZhipuStream = zhipuProvider.streamChat;
        (zhipuProvider as any).streamChat = async function* () {
            yield { kind: "text", text: FINAL_TEXT };
            yield { kind: "usage", usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
        };
        try {
            clearPlanModelFallback("glm-5.4");
            const h = createStubProvider("deepseek", "ok");
            const { uiEvents } = await runTurn("pf-key-present", h, {
                planMode: true, planModel: "glm-5.4", model: "deepseek-session-x",
            });
            const ev = fallbackEv(uiEvents);
            assert.ok(!ev, "key 在场 → 预检不退化不发 fallback 事件");
            assert.ok(uiEvents.some((e) => e?.type === "model.plan_override"), "plan_override 照常发（覆盖真实生效）");
        } finally {
            (zhipuProvider as any).streamChat = origZhipuStream;
            delete process.env.ZHIPU_API_KEY;
        }
    });

    it("③ 非计划轮零变化：planMode=false 时不退化、不发 fallback、不走计划模型", async () => {
        clearPlanModelFallback("glm-5.4");
        const h = createStubProvider("deepseek", "ok");
        const { calls, uiEvents } = await runTurn("pf-plain", h, {
            planMode: false, planModel: "glm-5.4", model: "deepseek-session-x",
        });
        assert.equal(calls[0]!.model, "deepseek-session-x", "实现轮永远会话模型");
        assert.ok(!fallbackEv(uiEvents) && !uiEvents.some((e) => e?.type === "model.plan_override"));
    });

    it("④ 计划=会话零变化：覆盖与不覆盖同值 → 无事件不退化", async () => {
        clearPlanModelFallback("deepseek-session-x");
        const h = createStubProvider("deepseek", "ok");
        const { calls, uiEvents } = await runTurn("pf-same", h, {
            planMode: true, planModel: "deepseek-session-x", model: "deepseek-session-x",
        });
        assert.equal(calls[0]!.model, "deepseek-session-x");
        assert.ok(!fallbackEv(uiEvents) && !uiEvents.some((e) => e?.type === "model.plan_override"));
    });

    it("⑤ replay 不触发：路由禁用（replay 下预检的跨厂判定不成立，不退化）", async () => {
        // replay provider 由 model.ts 按 env 装配；此处以「同厂默认」形态验证预检恒 false（routed.id === active.id）
        clearPlanModelFallback("glm-5.4");
        const h = createStubProvider("replay", "ok");
        const { calls, uiEvents } = await runTurn("pf-replay", h, {
            planMode: true, planModel: "glm-5.4", model: MODEL_NAME,
        });
        // replay 路由禁用：resolveProviderForModel 恒回 activeProvider，跨厂不成立 → 预检不退化
        assert.ok(!fallbackEv(uiEvents), "replay 下预检不触发");
        void calls;
    });

    it("⑥ 缓存命中：第二次 run 直接退化（预检短路，不发请求）", async () => {
        setPlanModelFallback("glm-5.4", "quota");
        const h = createStubProvider("deepseek", "ok");
        const { calls, uiEvents } = await runTurn("pf-cache", h, {
            planMode: true, planModel: "glm-5.4", model: "deepseek-session-x",
        });
        assert.equal(calls[0]!.model, "deepseek-session-x", "缓存命中 → 直接按会话模型跑");
        const ev = fallbackEv(uiEvents);
        assert.ok(ev && ev.reasonCode === "quota", "fallback 事件带缓存原因码");
        assert.ok(!uiEvents.some((e) => e?.type === "model.plan_override"), "缓存命中轮 plan_override 不发");
        clearPlanModelFallback("glm-5.4");
    });

    it("⑥b /plan-model 重设清缓存：clear 后预检恢复 key 判定路径", () => {
        setPlanModelFallback("glm-5.4", "quota");
        assert.equal(getPlanModelFallbackReason("glm-5.4"), "quota");
        clearPlanModelFallback("glm-5.4");
        assert.equal(getPlanModelFallbackReason("glm-5.4"), undefined, "清除后缓存为空");
    });
});

describe("计划期模型不可用自动退化（#28 卡 7）· 运行期层", () => {
    it("⑦ 运行期 402 首次零 delta → 退化一次并用会话模型重发（重发成功返回正文）", async () => {
        clearPlanModelFallback("glm-5.4");
        // 会话厂 deepseek 正常；计划模型同厂（deepseek 计划 id）→ 预检不拦（key 在场），402 走运行期退化
        process.env.DEEP_SEEK_API_KEY = process.env.DEEP_SEEK_API_KEY || "sk-test";
        const planModelId = "deepseek-plan-a";
        clearPlanModelFallback(planModelId);
        let attempt = 0;
        const h = createStubProvider("deepseek", "ok");
        const orig = h.provider.streamChat;
        h.provider.streamChat = async function* (...args: any[]) {
            attempt++;
            if (attempt === 1) {   // 首次（计划模型）402——orig 未被委托，手动补记调用供断言
                (h.calls as any).push({ model: (args[2] as any)?.model });
                const err: any = new Error("Insufficient Balance");
                err.status = 402; err.code = "402";
                throw err;
            }
            return yield* (orig as any)(...args);
        };
        try {
            const { calls, uiEvents, outbound } = await runTurn("pf-runtime402", h, {
                planMode: true, planModel: planModelId, model: "deepseek-session-x",
            });
            assert.equal(attempt, 2, "首次 402 → 退化重发一次");
            assert.equal(calls[1]!.model, "deepseek-session-x", "重发用会话模型");
            assert.match(outbound, /已全部完成/, "重发成功正常收敛");
            const ev = fallbackEv(uiEvents);
            assert.ok(ev && ev.reasonCode === "quota", "事件字段 reasonCode=quota");
            assert.equal(getPlanModelFallbackReason(planModelId), "quota", "原因码已入缓存");
        } finally {
            delete process.env.DEEP_SEEK_API_KEY;
            clearPlanModelFallback(planModelId);
        }
    });

    it("⑧ 429 不退化：走既有瞬时重试路径（不产生 fallback 事件，最终按既有语义收尾）", async () => {
        clearPlanModelFallback("glm-5.4");
        const planModelId = "deepseek-plan-429";
        clearPlanModelFallback(planModelId);
        let attempt = 0;
        const h = createStubProvider("deepseek", "ok");
        const orig = h.provider.streamChat;
        h.provider.streamChat = async function* (...args: any[]) {
            attempt++;
            const err: any = new Error("rate limited");
            err.status = 429;
            throw err;
        };
        try {
            const { uiEvents, outbound } = await runTurn("pf-429", h, {
                planMode: true, planModel: planModelId, model: "deepseek-session-x",
            });
            assert.ok(attempt >= 2, "429 走瞬时重试（多次尝试）");
            assert.ok(!fallbackEv(uiEvents), "429 不产生 fallback 事件");
            assert.equal(getPlanModelFallbackReason(planModelId), undefined, "429 不入缓存");
            assert.ok(!/已全部完成/.test(outbound), "重试耗尽按既有错误语义收尾（非正常完成）");
        } finally {
            clearPlanModelFallback(planModelId);
        }
    });

    it("⑨ 已出 delta 后 402 不退化：用户已见部分输出 → 不再退化（交既有收尾）", async () => {
        const planModelId = "deepseek-plan-delta";
        clearPlanModelFallback(planModelId);
        let attempt = 0;
        const h = createStubProvider("deepseek", "ok");
        h.provider.streamChat = async function* (): AsyncGenerator<any> {
            attempt++;
            if (attempt === 1) {
                yield { kind: "text", text: "部分输出已推给用户..." };
                const err: any = new Error("Insufficient Balance");
                err.status = 402; err.code = "402";
                throw err;
            }
            const err: any = new Error("Insufficient Balance");
            err.status = 402; err.code = "402";
            throw err;
        };
        try {
            const { uiEvents } = await runTurn("pf-late402", h, {
                planMode: true, planModel: planModelId, model: "deepseek-session-x",
            });
            assert.equal(attempt, 1, "已出 delta → 不退化不重发");
            assert.ok(!fallbackEv(uiEvents), "无 fallback 事件");
            assert.equal(getPlanModelFallbackReason(planModelId), undefined);
        } finally {
            clearPlanModelFallback(planModelId);
        }
    });

    it("⑩ 400 请求格式错不退化：白名单外错误走既有终止路径", async () => {
        const planModelId = "deepseek-plan-400";
        clearPlanModelFallback(planModelId);
        let attempt = 0;
        const h = createStubProvider("deepseek", "ok");
        h.provider.streamChat = async function* (): AsyncGenerator<any> {
            attempt++;
            const err: any = new Error("Invalid request: 参数非法");
            err.status = 400;
            throw err;
        };
        try {
            const { uiEvents } = await runTurn("pf-400", h, {
                planMode: true, planModel: planModelId, model: "deepseek-session-x",
            });
            assert.equal(attempt, 1, "400 不重试不退化");
            assert.ok(!fallbackEv(uiEvents));
            assert.equal(getPlanModelFallbackReason(planModelId), undefined);
        } finally {
            clearPlanModelFallback(planModelId);
        }
    });
});

describe("计划期模型不可用自动退化（#28 卡 7）· 账目与事件口径", () => {
    it("⑪ 退化后 usageLog 记实际模型（onPlanFallback 同步 effectiveModel——源码锚点 + ledger.setModel 在位）", async () => {
        // 行为面：runAgent 内 onPlanFallback 缺省闭包同步 effectiveModel + ledger.setModel。
        //   端到端 usageLog 行已由 handleUnifiedChat 链路产生（SANDBOX 下 usage/usage-YYYY-MM.jsonl）；
        //   此处以「本轮 run 后 usageLog 有记录且 model=会话模型」为准。
        clearPlanModelFallback("glm-5.4");
        const h = createStubProvider("deepseek", "ok");
        const { uiEvents } = await runTurn("pf-usagelog", h, {
            planMode: true, planModel: "glm-5.4", model: "deepseek-session-x",
        });
        assert.ok(fallbackEv(uiEvents), "本轮发生了预检退化");
        // 读 usage 日志（读侧剔除受控前缀会话——本用例 sid 非受控前缀，能读到）
        const { readUsageRecords } = await import("@/observability/usageLog.ts");
        const recs = await readUsageRecords();
        const mine = recs.filter((r) => r.sessionId === "pf-usagelog");
        assert.ok(mine.length >= 1, "usageLog 有本 run 记录");
        assert.equal(mine[mine.length - 1]!.model, "deepseek-session-x", "usageLog 记实际模型（会话模型）");
        assert.equal(mine[mine.length - 1]!.provider, "deepseek", "provider 按实际模型解析");
    });

    it("⑫ 缓存命中轮 plan_override 不发、fallback 必发（事件互斥口径，@type 单源）", async () => {
        setPlanModelFallback("glm-5.4", "no_key");
        const h = createStubProvider("deepseek", "ok");
        const { uiEvents } = await runTurn("pf-mutual", h, {
            planMode: true, planModel: "glm-5.4", model: "deepseek-session-x",
        });
        assert.ok(fallbackEv(uiEvents) && !uiEvents.some((e) => e?.type === "model.plan_override"), "fallback 与 override 互斥");
        clearPlanModelFallback("glm-5.4");
    });

    it("源码锚点：runAgent 透传三字段 + onPlanFallback 缺省闭包同步 ledger；chatProcessing 290 行红线未动", async () => {
        const fsSync = await import("node:fs");
        const pathMod = await import("node:path");
        const { fileURLToPath } = await import("node:url");
        const coreRoot = pathMod.resolve(pathMod.dirname(fileURLToPath(import.meta.url)), "..");
        const read = (rel: string): string => fsSync.readFileSync(pathMod.join(coreRoot, rel), "utf8").replace(/\r\n/g, "\n");
        const ra = read("src/agent/runAgent.ts");
        assert.match(ra, /let effectiveModel = options\.model\?\.trim\(\) \|\| activeProvider\.fallbackModel;/, "effectiveModel 已改 let");
        assert.match(ra, /onPlanFallback: options\.onPlanFallback \?\? \(\(info\) => \{ effectiveModel = info\.sessionModel; ledger\.setModel\(info\.sessionModel\); \}\)/, "缺省闭包同步 ledger");
        const cp = read("src/serve/chatProcessing.ts");
        assert.match(cp, /const sessionModel = opts\?\.model\?\.trim\(\) \|\| activeProvider\.fallbackModel;/, "zhipu-integration :52 钉死的红线行原文未动");
        const si = read("src/agent/streamInference.ts");
        assert.match(si, /planFallbackDegradedThisRound = true/, "退化一次性标志在位");
        const zf = read("src/llm/providers/zhipu/index.ts");
        assert.match(zf, /modelUnavailable: \{ statuses: \[401, 402, 404\], codes: \["1113"\] \}/, "zhipu 白名单含 1113");
    });
});
