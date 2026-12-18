/**
 * @file tests/subagent-model-env.test.ts
 * @description 子代理模型优先级（CC 多模型对齐方案 C，2026-12-18）守门测试——env 层（DEEP_SEEK_SUBAGENT_MODEL）。
 *
 *  ★ 本文件必须先设 env 再 import：SUBAGENT_MODEL_NAME 在 client.ts 模块加载期读取（镜像 AUX/PLAN 范式），
 *    node --test 每个文件独立进程。env 未设侧矩阵见 subagent-model-priority.test.ts。
 *
 *  断言矩阵 ↔ 方案 §7 单测②（env 层侧）：
 *   ① env 层生效：调用参数与 manifest 都未指定时，匿名子代理跑 env 指定模型（压过父模型继承）；
 *   ② manifest > env：声明式 agent 显式 model 仍胜过 env 兜底；
 *   ③ resolveSubagentModel helper：env 兜底 + 调用参数最高；env 在 ctx.model 未设时也生效（层级在父模型之上）。
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const SANDBOX = await fs.mkdtemp(path.join(os.tmpdir(), "dsc-sub-model-env-"));
process.env.DEEPSEEKER_CODE_DATA_DIR = SANDBOX;
// ★ 必须在 import 核心模块前设置（模块加载期读取）；本文件内该值恒定
process.env.DEEP_SEEK_SUBAGENT_MODEL = "deepseek-sub-env";

const keepAlive = setInterval(() => { }, 100);
after(() => clearInterval(keepAlive));

const { setActiveProvider } = await import("@/llm/model.ts");
// ★ 入口序敏感（同 priority 文件头注）：先 subagent.ts 再 registry/agent.ts，防 tool/index TDZ
const { resolveSubagentModel } = await import("@/agent/subagent.ts");
const { createAgentTools } = await import("@/tool/registry/agent.ts");
const { registerAgent } = await import("@/agents/registry.ts");

// ============ 录制型 provider（捕获 streamChat 的 opts.model） ============

const SUB_FINAL_TEXT = "子代理模型守门测试：本子任务已全部完成，无待续事项，汇报正文超过三十字以绕开草率收尾守护。";

const createRecordingProvider = () => {
    const calls: { model: unknown }[] = [];
    const streamChat = async function* (_messages: any[], _tools: any, opts: any): AsyncGenerator<any> {
        calls.push({ model: opts?.model });
        yield { kind: "text", text: SUB_FINAL_TEXT };
        yield { kind: "usage", usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
    };
    const provider = {
        id: "recording",
        displayName: "Recording",
        modelLabel: "recording",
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

const makeCtx = (sessionId: string, model?: string): any => ({
    sessionId,
    depth: 0,
    cwd: SANDBOX,
    keepRecentUnits: 9999,
    compactRatio: 1.4,
    modelWindow: 10_000_000,
    parentSystemPrompt: "【测试规范】仅用于守门回归。",
    events: async () => { },
    ...(model !== undefined ? { model } : {}),
});

const runSpawn = async (sid: string, args: Record<string, unknown>, ctxModel?: string) => {
    const h = createRecordingProvider();
    setActiveProvider(h.provider as any);
    const [spawnTool] = createAgentTools(() => []);
    const gen = (spawnTool.function as any).execute(args, makeCtx(sid, ctxModel));
    await gen.next(); // agent_id
    await gen.next(); // 驱动子 run 至终态
    return { calls: h.calls };
};

describe("子代理模型优先级（方案 C）· env 层（DEEP_SEEK_SUBAGENT_MODEL 已设）", () => {
    it("① env 层生效：匿名子代理跑 env 指定模型（压过父模型继承——主会话 v4-pro 把探索类子代理压档省钱）", async () => {
        const { calls } = await runSpawn("sme-env", { task: "子任务" }, "deepseek-v4-pro");
        assert.equal(calls[0]!.model, "deepseek-sub-env", "env（第 3 层）压过父模型继承（第 4 层）");
    });

    it("② manifest > env：声明式 agent 显式 model 仍胜过 env 兜底", async () => {
        registerAgent({
            name: "sme-manifest-m", description: "守门测试 manifest", tools: [],
            model: "deepseek-manifest-m", body: "manifest 正文", source: "project", dir: SANDBOX,
        });
        const { calls } = await runSpawn("sme-manifest", { task: "子任务", name: "sme-manifest-m" }, "deepseek-parent-x");
        assert.equal(calls[0]!.model, "deepseek-manifest-m", "manifest.model（第 2 层）胜过 env（第 3 层）");
    });

    it("③ 调用参数最高：spawn_agent 传 model 压过 env", async () => {
        const { calls } = await runSpawn("sme-call", { task: "子任务", model: "deepseek-call-a" }, "deepseek-parent-x");
        assert.equal(calls[0]!.model, "deepseek-call-a");
    });

    it("resolveSubagentModel helper（env 已设）：env 兜底在父模型之上、ctx.model 未设时也生效", () => {
        assert.equal(resolveSubagentModel(undefined, undefined, "deepseek-parent-x"), "deepseek-sub-env", "env 压过父模型继承");
        assert.equal(resolveSubagentModel(undefined, undefined, undefined), "deepseek-sub-env", "父模型也未设 → env 仍生效（层级在父之上，非兜底后置）");
        assert.equal(resolveSubagentModel("call", undefined, "parent"), "call", "调用参数最高");
        assert.equal(resolveSubagentModel(undefined, "manifest", "parent"), "manifest", "manifest 次之");
    });
});
