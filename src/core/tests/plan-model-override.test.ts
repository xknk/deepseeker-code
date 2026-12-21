/**
 * @file tests/plan-model-override.test.ts
 * @description 计划期模型覆盖（CC 多模型对齐方案 A，2026-12-18）守门测试——命令层矩阵 + 回归红线。
 *
 *  解析链：命令层（opts.planModel，/plan-model 写入）> env 层（PLAN_MODEL_NAME）> 跟随会话模型（opts.model），
 *  仅 planMode=true 的 run 生效（chatProcessing.handleUnifiedChatRun 头部单点解析，下游 4 处消费点统一改用）。
 *
 *  本文件管【env 未设】的矩阵；env 层（DEEP_SEEK_PLAN_MODEL 已设）见 plan-model-env-layer.test.ts——
 *  PLAN_MODEL_NAME 在 client.ts 模块加载期读取，须分文件（各自独立进程）设 env 后再 import。
 *
 *  注桩：录制型 provider 捕获 streamChat 收到的 opts.model（runAgent→streamInference 原样透传），
 *  模型串不透明透传、不破坏既有测试。断言矩阵 ↔ 方案 §7 单测①：
 *   ① 命令层 > 跟随会话模型（planMode=true 且命令层已设 → 覆盖生效）
 *   ② 非 planMode 一律会话模型（命令层/env 层都不越权）
 *   ③ 全未设时落 provider 兜底模型（智谱接入 §1 收口 1 起 effectiveModel 恒非 undefined；假 provider
 *      fallbackModel 与 env 默认 MODEL_NAME 同值，等价原「透传 undefined」的回归口径）
 *   ④ off 清除（命令层未设）+ env 未设 → 跟随会话模型；纯空白 planModel 视为未设
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const SANDBOX = await fs.mkdtemp(path.join(os.tmpdir(), "dsc-plan-model-"));
process.env.DEEPSEEKER_CODE_DATA_DIR = SANDBOX;
// ★ 本文件管命令层矩阵：显式清掉 env（防宿主机遗留），保证「全未设」分支为真未设
delete process.env.DEEP_SEEK_PLAN_MODEL;

// ★ 事件循环保活（同 agent-async-wake）：等待全部是纯 promise，循环清空会致进程提前退出
const keepAlive = setInterval(() => { }, 100);
after(() => clearInterval(keepAlive));

const { setActiveProvider } = await import("@/llm/model.ts");
const { handleUnifiedChat } = await import("@/serve/chatProcessing.ts");
// ★ 假 provider 的 fallbackModel 与 env 默认同源（chatProcessing 的 sessionModel 兜底取
//   activeProvider.fallbackModel；智谱接入方案 §1 收口 1）——测试断言用的是同值 MODEL_NAME。
const { MODEL_NAME } = await import("@/llm/providers/deepseek/client.ts");

// ============ 录制型 provider（捕获 streamChat 的 opts.model） ============

const FINAL_TEXT = "计划期模型守门测试：本轮调研已全部完成，无待续事项，此正文超过三十字以绕开草率收尾守护。";

const createRecordingProvider = () => {
    const calls: { model: unknown; thinkingLevel: unknown }[] = [];
    const streamChat = async function* (_messages: any[], _tools: any, opts: any): AsyncGenerator<any> {
        calls.push({ model: opts?.model, thinkingLevel: opts?.thinkingLevel });
        yield { kind: "text", text: FINAL_TEXT };
        // ★ wire 保真：末包补 usage（真实 DS 任何完成都带 usage 末包，缺了会被空断流防御当断流重试）
        yield { kind: "usage", usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
    };
    const provider = {
        id: "recording",
        displayName: "Recording",
        modelLabel: "recording",
        // ★ 智谱接入 §1 收口后 chatProcessing 的 sessionModel 兜底取 activeProvider.fallbackModel
        //   （此前兜底 MODEL_NAME 与 provider 无关）——假 provider 补上该字段，取与 env 默认同值。
        fallbackModel: MODEL_NAME,
        auxModel: MODEL_NAME,
        selectableModels: [],
        streamChat,
        summarize: async () => ({
            id: "s", object: "chat.completion", created: 0, model: "recording",
            choices: [{ index: 0, message: { role: "assistant", content: "（测试摘要）", refusal: null }, finish_reason: "stop", logprobs: null }],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        }),
        classifyRisk: async () => "safe" as const,
        buildAssistantMessage: (parts: any) => {
            const m: any = { role: "assistant", content: parts.content };
            if (parts.toolCalls?.length) m.tool_calls = parts.toolCalls;
            return m;
        },
        isContextLengthError: () => false,
        isTransientError: () => false,
        isImageUnsupportedError: () => false,
    };
    return { provider, calls };
};

/** 跑一轮 handleUnifiedChat（非 SSE 通道），返回 streamChat 首次调用收到的 model、最终回复与 UI 事件。 */
const runTurn = async (sid: string, opts: { planMode?: boolean; model?: string; planModel?: string }) => {
    const h = createRecordingProvider();
    setActiveProvider(h.provider as any);
    let outbound = "";
    const uiEvents: any[] = [];
    await handleUnifiedChat(
        { sessionId: sid, content: "计划期模型守门：请直接回答即可。" },
        async (o) => { outbound = String((o as any)?.content ?? ""); },
        undefined, undefined, { ...opts, onUIEvent: (e: any) => uiEvents.push(e) } as any,
    );
    return { calls: h.calls, outbound, uiEvents };
};

describe("计划期模型覆盖（方案 A）· env 未设 · 命令层矩阵", () => {
    it("③ 全未设 + planMode=true：streamChat 收到 provider 兜底模型（智谱接入 §1 收口 1 后行为）", async () => {
        const { calls, outbound } = await runTurn("pm-none-plan", { planMode: true });
        assert.equal(calls.length, 1, "恰好一次 LLM 调用");
        assert.equal(calls[0]!.model, MODEL_NAME, "未 /model 覆盖时 effectiveModel 落 activeProvider.fallbackModel（假 provider 取 MODEL_NAME 同值）");
        assert.match(outbound, /已全部完成/, "run 正常收敛");
    });

    it("③ 全未设 + planMode=false：同样落 provider 兜底模型", async () => {
        const { calls } = await runTurn("pm-none-plain", {});
        assert.equal(calls[0]!.model, MODEL_NAME, "非计划轮零覆盖 → provider 兜底");
    });

    it("① planMode=true + 命令层已设：覆盖会话模型（命令层生效）", async () => {
        const { calls } = await runTurn("pm-cmd", { planMode: true, planModel: "deepseek-plan-a", model: "deepseek-session-x" });
        assert.equal(calls[0]!.model, "deepseek-plan-a", "计划轮跑命令层计划期模型");
    });

    it("① planMode=true + 命令层已设 + 会话模型未设：命令层独立生效", async () => {
        const { calls } = await runTurn("pm-cmd-nosession", { planMode: true, planModel: "deepseek-plan-a" });
        assert.equal(calls[0]!.model, "deepseek-plan-a");
    });

    it("② 非 planMode 一律会话模型：命令层不越权实现轮", async () => {
        const { calls } = await runTurn("pm-plain", { planMode: false, planModel: "deepseek-plan-a", model: "deepseek-session-x" });
        assert.equal(calls[0]!.model, "deepseek-session-x", "实现轮永远走会话模型");
    });

    it("④ off 清除（命令层未设）+ env 未设：回落跟随会话模型", async () => {
        const { calls } = await runTurn("pm-off", { planMode: true, model: "deepseek-session-x" });
        assert.equal(calls[0]!.model, "deepseek-session-x", "清除后无 env 兜底 → 跟随会话模型");
    });

    it("④ 纯空白 planModel 视为未设（trim 防御）", async () => {
        const { calls } = await runTurn("pm-blank", { planMode: true, planModel: "   ", model: "deepseek-session-x" });
        assert.equal(calls[0]!.model, "deepseek-session-x");
    });

    it("§2.6 覆盖生效时发 model.plan_override 事件且字段正确（命令层）", async () => {
        const { uiEvents } = await runTurn("pm-ev-on", { planMode: true, planModel: "deepseek-plan-a", model: "deepseek-session-x" });
        const ev = uiEvents.find((e) => e?.type === "model.plan_override");
        assert.ok(ev, "事件已发出");
        assert.equal(ev.model, "deepseek-plan-a", "model=计划期模型");
        assert.equal(ev.sessionModel, "deepseek-session-x", "sessionModel=会话模型");
    });

    it("§2.6 不生效 → 无事件（非计划轮 / 未解析出 / 与会话模型相同，缺一不提示）", async () => {
        const plain = await runTurn("pm-ev-plain", { planMode: false, planModel: "deepseek-plan-a", model: "deepseek-session-x" });
        assert.ok(!plain.uiEvents.some((e) => e?.type === "model.plan_override"), "非计划轮不发");
        const none = await runTurn("pm-ev-none", { planMode: true });
        assert.ok(!none.uiEvents.some((e) => e?.type === "model.plan_override"), "计划期模型未解析出不发");
        const same = await runTurn("pm-ev-same", { planMode: true, planModel: "deepseek-session-x", model: "deepseek-session-x" });
        assert.ok(!same.uiEvents.some((e) => e?.type === "model.plan_override"), "与会话模型相同不发");
    });

    it("§2.6 会话模型未设时 sessionModel 回退 env 默认（与 runAgent effectiveModel 同口径）", async () => {
        const { uiEvents } = await runTurn("pm-ev-fallback", { planMode: true, planModel: "deepseek-plan-a" });
        const ev = uiEvents.find((e) => e?.type === "model.plan_override");
        assert.ok(ev, "事件已发出");
        assert.equal(ev.sessionModel, MODEL_NAME, "sessionModel=MODEL_NAME（未 /model 覆盖时的 env 默认）");
    });

    it("resolvePlanModel helper（/status 与主链共用的单一事实源）· env 未设：命令层 trim 生效、未设空串", async () => {
        const { resolvePlanModel } = await import("@/serve/chatProcessing.ts");
        assert.equal(resolvePlanModel("  deepseek-plan-a  "), "deepseek-plan-a", "命令层 trim 后生效");
        assert.equal(resolvePlanModel(), "", "env 未设 → 空串（/status 不显示该行）");
        assert.equal(resolvePlanModel(""), "", "空串同未设");
    });
});
