/**
 * @file tests/plan-model-env-layer.test.ts
 * @description 计划期模型覆盖（CC 多模型对齐方案 A，2026-12-18）守门测试——env 层（DEEP_SEEK_PLAN_MODEL）矩阵。
 *
 *  ★ 本文件必须先设 env 再 import：PLAN_MODEL_NAME 在 client.ts 模块加载期读取（镜像 AUX_MODEL_NAME 范式），
 *    node --test 每个文件独立进程，env 互不污染。命令层矩阵（env 未设）见 plan-model-override.test.ts。
 *
 *  断言矩阵 ↔ 方案 §7 单测①（env 层侧）：
 *   ① 命令层 > env 层优先级
 *   ② off 清除（命令层未设）→ 回落 env 层（清除只清命令层，env 兜底仍在）
 *   ③ 非 planMode 一律会话模型（env 层同样不越权实现轮）
 *   ④ 纯空白 planModel 视为未设 → env 层兜底
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const SANDBOX = await fs.mkdtemp(path.join(os.tmpdir(), "dsc-plan-model-env-"));
process.env.DEEPSEEKER_CODE_DATA_DIR = SANDBOX;
// ★ 必须在 import 核心模块前设置（模块加载期读取）；本文件内该值恒定
process.env.DEEP_SEEK_PLAN_MODEL = "deepseek-plan-env-model";

const keepAlive = setInterval(() => { }, 100);
after(() => clearInterval(keepAlive));

const { setActiveProvider } = await import("@/llm/model.ts");
const { handleUnifiedChat } = await import("@/serve/chatProcessing.ts");
// ★ 假 provider 的 fallbackModel 与 env 默认同源（chatProcessing 的 sessionModel 兜底取
//   activeProvider.fallbackModel；智谱接入方案 §1 收口 1）。
const { MODEL_NAME } = await import("@/llm/providers/deepseek/client.ts");

// ============ 录制型 provider（捕获 streamChat 的 opts.model） ============

const FINAL_TEXT = "计划期模型守门测试：本轮调研已全部完成，无待续事项，此正文超过三十字以绕开草率收尾守护。";

const createRecordingProvider = () => {
    const calls: { model: unknown; thinkingLevel: unknown }[] = [];
    const streamChat = async function* (_messages: any[], _tools: any, opts: any): AsyncGenerator<any> {
        calls.push({ model: opts?.model, thinkingLevel: opts?.thinkingLevel });
        yield { kind: "text", text: FINAL_TEXT };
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

const runTurn = async (sid: string, opts: { planMode?: boolean; model?: string; planModel?: string }) => {
    const h = createRecordingProvider();
    setActiveProvider(h.provider as any);
    const uiEvents: any[] = [];
    await handleUnifiedChat(
        { sessionId: sid, content: "计划期模型守门：请直接回答即可。" },
        async () => { },
        undefined, undefined, { ...opts, onUIEvent: (e: any) => uiEvents.push(e) } as any,
    );
    return { calls: h.calls, uiEvents };
};

describe("计划期模型覆盖（方案 A）· env 层（DEEP_SEEK_PLAN_MODEL 已设）", () => {
    it("① 命令层 > env 层：两层都设时命令层胜出", async () => {
        const { calls } = await runTurn("pme-cmd-over-env", { planMode: true, planModel: "deepseek-plan-a", model: "deepseek-session-x" });
        assert.equal(calls[0]!.model, "deepseek-plan-a", "命令层优先于 env 层");
    });

    it("② off 清除（命令层未设）→ 回落 env 层（清除只清命令层）", async () => {
        const { calls } = await runTurn("pme-off-to-env", { planMode: true, model: "deepseek-session-x" });
        assert.equal(calls[0]!.model, "deepseek-plan-env-model", "命令层清除后 env 层兜底生效");
    });

    it("② 纯空白 planModel 视为未设 → env 层兜底", async () => {
        const { calls } = await runTurn("pme-blank-to-env", { planMode: true, planModel: "   ", model: "deepseek-session-x" });
        assert.equal(calls[0]!.model, "deepseek-plan-env-model");
    });

    it("③ 非 planMode 一律会话模型：env 层同样不越权实现轮", async () => {
        const { calls } = await runTurn("pme-plain", { planMode: false, model: "deepseek-session-x" });
        assert.equal(calls[0]!.model, "deepseek-session-x", "env 层只在 planMode=true 的 run 生效");
    });

    it("① planMode=true + env 层 + 会话模型未设：env 层独立生效", async () => {
        const { calls } = await runTurn("pme-env-nosession", { planMode: true });
        assert.equal(calls[0]!.model, "deepseek-plan-env-model");
    });

    it("§2.6 off 清除后 env 层兜底生效 → 事件 model=env 值（端上不复刻 env 回退，靠 core 事件）", async () => {
        const { uiEvents } = await runTurn("pme-ev-env", { planMode: true, model: "deepseek-session-x" });
        const ev = uiEvents.find((e) => e?.type === "model.plan_override");
        assert.ok(ev, "env 层覆盖真实生效也应发事件");
        assert.equal(ev.model, "deepseek-plan-env-model", "model=env 层计划期模型");
        assert.equal(ev.sessionModel, "deepseek-session-x", "sessionModel=会话模型");
    });

    it("resolvePlanModel helper（/status 与主链共用的单一事实源）· env 已设：env 兜底、命令层覆盖", async () => {
        const { resolvePlanModel } = await import("@/serve/chatProcessing.ts");
        assert.equal(resolvePlanModel(), "deepseek-plan-env-model", "命令层未设 → env 层兜底（/status 显示 env 值）");
        assert.equal(resolvePlanModel("  deepseek-plan-a  "), "deepseek-plan-a", "命令层胜出并 trim");
    });
});
