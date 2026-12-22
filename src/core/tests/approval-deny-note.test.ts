/**
 * @file tests/approval-deny-note.test.ts
 * @description #18 审批第二批 B（拒绝附指令）守门（2026-12-22）：
 *  1. ★ 最高危红线：宿主回对象形态 deny 时 guard 不得放行（旧写法 `decision !== 'deny'` 对对象判真
 *     = 用户点了拒绝工具照跑）——guard 返回值非 true、e2e 工具不执行；
 *  2. deny+note → 拒绝结果含用户原话（模型下一轮按指示改法重试）；
 *  3. 裸 deny / 空白 note → 旧串 approvalDeniedByUser 逐字节不变（纯拒绝路径回归红线）。
 *
 *  e2e 沿用 fence-outside-approval.test.ts 的 harness：真实 run_command 工具全链 + 桩审批钩子。
 *  ★ 选 node -e（scriptRunner 供应链闸门 perm=null 强制人工首验）而非文件类工具——工作区内
 *  create_file 走分类器文件快路径免审、审批钩子不触发（首版实测踩坑）。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const TMP = os.tmpdir();
const WS = await fs.mkdtemp(path.join(TMP, "dsc-denynote-ws-"));
const DATA = await fs.mkdtemp(path.join(TMP, "dsc-denynote-data-"));

process.env.DEEPSEEKER_CODE_DATA_DIR = DATA;
process.env.WORKSPACE_ROOT = WS;
process.chdir(WS);

// ★ 全部走 "@/" 别名导入：与 core 内部代码同 specifier → 同一模块实例（tsx 双实例坑）。
const { initPermissions } = await import("@/tool/permissions.ts");
const { processToolCall } = await import("@/agent/toolExecution.ts");
const { requestApproval, runWithWorkspaceRoot } = await import("@/tool/guard.ts");
const { ToolSafetyLevel } = await import("@/tool/type.ts");
const { commandTools } = await import("@/tool/registry/command.ts");
const { agentT } = await import("@/agent/strings.ts");
const { setActiveProvider, resetActiveProvider } = await import("@/llm/model.ts");

/** 假 provider：classifyRisk 恒 risky（fail-closed 确定化，分类器不打真实 API）。 */
const riskyProvider: any = {
    id: "fake", displayName: "Fake", modelLabel: "Fake",
    streamChat: async function* () { },
    classifyRisk: async () => "risky",
    buildAssistantMessage: (p: any) => ({ role: "assistant", content: p.content ?? "" }) as any,
    isContextLengthError: () => false,
    isTransientError: () => false,
    isImageUnsupportedError: () => false,
    summarize: async () => ({ choices: [{ message: { content: "Fake 摘要" } }] }),
};
setActiveProvider(riskyProvider);

const runCommandTool = commandTools.find((t: any) => t.function.name === "run_command")!;
assert.ok(runCommandTool, "run_command 工具应存在");
// node -e 命中 scriptRunner 供应链闸门（perm=null 时强制人工首验）→ 审批钩子必触发（工作区内
// create_file 走分类器文件快路径免审、钩子不触发，故 e2e 不能用文件类工具）。
const CMD = 'node -e "process.stdout.write(\'deny-note-ok\')"';

/** 审批钩子档案：按队列回放决策（四态字符串或 #18 对象形态）。 */
let decisions: any[] = [];
const mkCtx = (rawTools: any[]): any => ({
    sessionId: "sess-deny-note", cwd: WS, depth: 0, round: 1, startTime: performance.now(),
    llmDecisionSource: "llm", signal: undefined, rawTools, events: async () => { },
    permissionMode: undefined, planMode: false,
    onUIEvent: undefined,
    requestApproval: async (_detail: string, _meta: any) => {
        const d = decisions.shift();
        if (!d) throw new Error("意外的审批请求（不应再问）");
        return d;
    },
    requestQuestion: undefined, ideAction: undefined,
    keepRecentUnits: 5, compactRatio: 0.72, modelWindow: 250000, parentSystemPrompt: "",
    contextTokensEst: undefined, readTracker: undefined, reportCost: undefined, toolCostSink: undefined,
    onAuxUsage: undefined, planWriteRejections: undefined, budgetCheck: undefined, batchBudgetChars: undefined,
});

const callRun = (id: string) => runWithWorkspaceRoot(WS, () => processToolCall(
    { id, type: "function", function: { name: "run_command", arguments: JSON.stringify({ command: CMD }) } },
    mkCtx([runCommandTool]),
));

before(async () => {
    await initPermissions(true);
});
after(() => {
    resetActiveProvider();
});

describe("#18-B guard 审批结果归一（对象形态 deny 不得放行）", () => {
    it("对象形态 deny：guard 返回值非 true（对象带 note），tool.denied 事件照发", async () => {
        const deniedEvents: any[] = [];
        const ctx: any = {
            sessionId: "s-obj", cwd: WS,
            requestApproval: async () => ({ decision: "deny", message: "请改用 python3 重跑" }),
            onUIEvent: (evt: any) => deniedEvents.push(evt),
        };
        const r = await requestApproval("run_command", "call_obj_deny", "申请执行 echo", ctx, ToolSafetyLevel.DANGER, { command: "echo hi" });
        assert.notEqual(r, true, "★ 最高危红线：对象形态 deny 不得放行");
        assert.equal(typeof r, "object");
        assert.equal((r as any).denied, true);
        assert.equal((r as any).note, "请改用 python3 重跑");
        assert.equal(deniedEvents.length, 1, "tool.denied 事件与纯 deny 同（照发）");
        assert.equal(deniedEvents[0].type, "tool.denied");
    });

    it("裸 deny：guard 返回严格 false（旧语义）", async () => {
        const ctx: any = { sessionId: "s-bare", cwd: WS, requestApproval: async () => "deny", onUIEvent: () => { } };
        const r = await requestApproval("run_command", "call_bare_deny", "申请执行 echo", ctx, ToolSafetyLevel.DANGER, { command: "echo hi" });
        assert.equal(r, false);
    });

    it("allow-once：guard 返回严格 true（放行语义不变）", async () => {
        const ctx: any = { sessionId: "s-allow", cwd: WS, requestApproval: async () => "allow-once", onUIEvent: () => { } };
        const r = await requestApproval("run_command", "call_allow_once", "申请执行 echo", ctx, ToolSafetyLevel.DANGER, { command: "echo hi" });
        assert.equal(r, true);
    });
});

describe("#18-B e2e（processToolCall 全链，真实 run_command）", () => {
    it("deny+note → 拒绝结果含用户原话，工具不执行", async () => {
        decisions = [{ decision: "deny", message: "请改用 python3 重跑" }];
        const out = await callRun("ad_note");
        assert.equal(out.ok, false, "被拒");
        assert.match(out.resultForModel, /安全熔断/, "拒绝文案头");
        assert.match(out.resultForModel, /用户指示：请改用 python3 重跑/, "★ 用户原话回灌模型");
    });

    it("裸 deny → 旧串 approvalDeniedByUser 逐字节不变", async () => {
        decisions = ["deny"];
        const out = await callRun("ad_bare");
        assert.equal(out.ok, false, "被拒");
        assert.equal(out.resultForModel, agentT().approvalDeniedByUser("run_command"), "★ 纯拒绝路径逐字节回归红线");
    });

    it("对象 deny 但 note 全空白 → 同样落旧串（空白视同纯拒绝）", async () => {
        decisions = [{ decision: "deny", message: "  \n\t " }];
        const out = await callRun("ad_blank");
        assert.equal(out.ok, false, "被拒");
        assert.equal(out.resultForModel, agentT().approvalDeniedByUser("run_command"), "空白 note 不得拼「用户指示」段");
    });

    it("allow-once → 工具执行成功（审批放行主路径不被本次改动破坏）", async () => {
        decisions = ["allow-once"];
        const out = await callRun("ad_allow");
        assert.equal(out.ok, true, `放行后执行成功（result=${String(out.resultForModel).slice(0, 200)}`);
        assert.match(String(out.resultForModel), /deny-note-ok/, "命令真实执行并回传输出");
    });
});
