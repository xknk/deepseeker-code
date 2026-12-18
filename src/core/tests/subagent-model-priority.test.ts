/**
 * @file tests/subagent-model-priority.test.ts
 * @description 子代理模型优先级（CC 多模型对齐方案 B，2026-12-18）守门测试——env 未设侧矩阵 + 继承回归。
 *
 *  解析链（resolveSubagentModel 四层，对标 CC「调用参数 > 定义 model > env > 继承父会话模型」）：
 *  调用参数（spawn_agent/run_workflow model）> manifest.model（.agent.md frontmatter）
 *  > SUBAGENT_MODEL_NAME（env DEEP_SEEK_SUBAGENT_MODEL，方案 C）> ctx.model（父 run effectiveModel）。
 *
 *  本文件管【env 未设】矩阵；env 层见 subagent-model-env.test.ts（SUBAGENT_MODEL_NAME 模块加载期读取，须分文件）。
 *
 *  注桩：录制型 provider 捕获 streamChat 收到的 model（runAgent→streamInference 原样透传），
 *  spawn_agent 经 execute generator 直驱（同 agent-async-wake.test.ts ① 的注桩模式）。
 *  用例 ↔ 方案 §7 单测②③：
 *   ① 调用参数 > 父模型继承；② manifest > 父模型继承；
 *   ③ 继承回归——父 run model=deepseek-v4-pro 时匿名子代理收到 v4-pro（修前收到 env 默认 flash）；
 *   ④ resolveSubagentModel 纯函数矩阵（含空白防御、四层全未设 → undefined 旧兜底不变）。
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SANDBOX = await fs.mkdtemp(path.join(os.tmpdir(), "dsc-sub-model-"));
process.env.DEEPSEEKER_CODE_DATA_DIR = SANDBOX;
// ★ 本文件管 env 未设矩阵：显式清掉 env（防宿主机遗留）
delete process.env.DEEP_SEEK_SUBAGENT_MODEL;

const keepAlive = setInterval(() => { }, 100);
after(() => clearInterval(keepAlive));

const { setActiveProvider } = await import("@/llm/model.ts");
// ★ 入口序敏感（tool/index → registry/agent → subagent → runAgent → tool/index 既有环）：
//   registry/agent.ts 作图首入口会在 tool/index body 命中 createAgentTools TDZ——先 import
//   subagent.ts（被测模块）把环按安全序展开（同 agent-async-wake.test.ts 的注桩序）。
const { resolveSubagentModel } = await import("@/agent/subagent.ts");
const { createAgentTools } = await import("@/tool/registry/agent.ts");
const { registerAgent } = await import("@/agents/registry.ts");
const { handleUnifiedChat } = await import("@/serve/chatProcessing.ts");
const { waitSessionQuiescent } = await import("@/agent/agentWake.ts");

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

/** 直驱 spawn_agent execute generator：首个 next() 拿 agent_id（prepare 完成），第二个 next() 驱动子 run 至终态。 */
const runSpawn = async (sid: string, args: Record<string, unknown>, ctxModel?: string) => {
    const h = createRecordingProvider();
    setActiveProvider(h.provider as any);
    const [spawnTool] = createAgentTools(() => []);
    const gen = (spawnTool.function as any).execute(args, makeCtx(sid, ctxModel));
    await gen.next(); // agent_id（此刻零 LLM 调用）
    await gen.next(); // 启动并驱动子 run 至终态
    return { calls: h.calls };
};

describe("子代理模型优先级（方案 B）· env 未设", () => {
    it("① 调用参数层：spawn_agent 传 model 压过父模型继承", async () => {
        const { calls } = await runSpawn("sm-call", { task: "子任务", model: "deepseek-call-a" }, "deepseek-parent-x");
        assert.equal(calls.length, 1, "恰好一次子 run LLM 调用");
        assert.equal(calls[0]!.model, "deepseek-call-a", "调用参数（第 1 层）胜出");
    });

    it("② manifest 层：.agent.md frontmatter model 压过父模型继承", async () => {
        registerAgent({
            name: "sm-manifest-m", description: "守门测试 manifest", tools: [],
            model: "deepseek-manifest-m", body: "manifest 正文", source: "project", dir: SANDBOX,
        });
        const { calls } = await runSpawn("sm-manifest", { task: "子任务", name: "sm-manifest-m" }, "deepseek-parent-x");
        assert.equal(calls[0]!.model, "deepseek-manifest-m", "manifest.model（第 2 层）胜过继承");
    });

    it("③ 继承回归：父 run model=deepseek-v4-pro 时匿名子代理收到 v4-pro（修前收到 env 默认 flash）", async () => {
        const { calls } = await runSpawn("sm-inherit", { task: "子任务" }, "deepseek-v4-pro");
        assert.equal(calls[0]!.model, "deepseek-v4-pro", "匿名子代理缺省继承父会话模型（方案 B 修正项）");
    });

    it("④ ctx.model 未设（程序化直调）：子代理 undefined 透传，runAgent 仍回退 MODEL_NAME（旧兜底不变）", async () => {
        const { calls } = await runSpawn("sm-noparent", { task: "子任务" });
        assert.equal(calls[0]!.model, undefined, "四层全未设 → undefined（行为逐字节不变）");
    });

    it("resolveSubagentModel 纯函数矩阵（env 未设）", () => {
        assert.equal(resolveSubagentModel("call", "manifest", "parent"), "call", "调用参数最高");
        assert.equal(resolveSubagentModel(undefined, "manifest", "parent"), "manifest", "manifest 次之");
        assert.equal(resolveSubagentModel("   ", "manifest", "parent"), "manifest", "空白调用参数视为未设");
        assert.equal(resolveSubagentModel(undefined, "  ", "parent"), "parent", "空白 manifest 视为未设 → 继承父模型");
        assert.equal(resolveSubagentModel(undefined, undefined, "parent"), "parent", "继承父模型（修正项，替代旧 env 常量回退）");
        assert.equal(resolveSubagentModel(undefined, undefined, undefined), undefined, "四层全未设 → undefined（runAgent 回退 MODEL_NAME 保留）");
    });

    it("全链继承：handleUnifiedChat 主 run model=v4-pro → runAgent toolCallCtx → spawn execute → 匿名子代理收 v4-pro", async () => {
        const chainCalls: { model: unknown; isSub: boolean }[] = [];
        const streamChat = async function* (messages: any[], _tools: any, opts: any): AsyncGenerator<any> {
            const isSub = messages.some((m: any) => String(m?.content ?? "").includes("独立智能体助手"));
            chainCalls.push({ model: opts?.model, isSub });
            if (isSub) {
                yield { kind: "text", text: "全链继承子任务已全部完成，产出已交付父级，无待续事项。" };
            } else if (chainCalls.filter((c) => !c.isSub).length === 1) {
                // 主 run 第 1 轮：派 spawn_agent（无参 model → 走继承链）
                yield { kind: "tool_call_delta", index: 0, id: "call_1", type: "function", nameDelta: "spawn_agent" };
                yield { kind: "tool_call_delta", index: 0, argumentsDelta: JSON.stringify({ task: "全链继承守门子任务" }) };
            } else {
                // 主 run 第 2 轮（claim/消化）/ 唤醒轮：消化收尾
                yield { kind: "text", text: "子代理已全部完成，汇报内容已全部消化，无待续事项，本轮到此收敛。" };
            }
            yield { kind: "usage", usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
        };
        const provider = {
            id: "chain", displayName: "Chain", modelLabel: "chain", streamChat,
            summarize: async () => ({
                id: "s", object: "chat.completion", created: 0, model: "chain",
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
        setActiveProvider(provider as any);
        const sid = "sm-chain";
        const [spawnTool] = createAgentTools(() => []);
        await handleUnifiedChat(
            { sessionId: sid, content: "请派子代理做全链继承演练-主标记" },
            async () => { },
            undefined, undefined,
            { model: "deepseek-v4-pro", toolSchemas: [spawnTool] } as any,
        );
        await waitSessionQuiescent(sid);
        const subCall = chainCalls.find((c) => c.isSub);
        assert.ok(subCall, "子代理的 LLM 调用存在");
        assert.equal(subCall.model, "deepseek-v4-pro", "匿名子代理经 runAgent→toolCallCtx→toolCtx 全链继承父模型（修前收到 env 默认 flash）");
    });

    it("结构扫描：run_workflow 步骤 model 透传 + runAgent→toolCallCtx→toolCtx 注入链在位", async () => {
        const CORE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
        const read = async (rel: string): Promise<string> => await fs.readFile(path.join(CORE_ROOT, rel), "utf-8");
        const runAgentSrc = await read("src/agent/runAgent.ts");
        assert.match(runAgentSrc, /model: effectiveModel/, "runAgent 构造 toolCallCtx 注入父生效模型");
        const toolExecSrc = await read("src/agent/toolExecution.ts");
        assert.match(toolExecSrc, /budgetCheck, model \} = ctx/, "processToolCallInner 解构含 model");
        const wfSrc = await read("src/tool/registry/workflow.ts");
        assert.match(wfSrc, /model: s\.model \? String\(s\.model\) : undefined/, "run_workflow 步骤 model 透传 SubagentSpec");
        const wfHelpersSrc = await read("src/tool/registry/workflowHelpers.ts");
        assert.match(wfHelpersSrc, /model\?: string/, "WorkflowStep 类型含 model 字段");
        const agentSrc = await read("src/tool/registry/agent.ts");
        assert.match(agentSrc, /model: args\.model/, "spawn_agent execute 透传调用级 model");
    });
});
