/**
 * @file tests/plan-mode-command.test.ts
 * @description 卡 4（调研阶段收敛治理 2026-12-29）：计划模式命令策略对齐 Claude Code——
 *  run_command 计划期不再执行层直接拒绝，放行进阶段二安全链按既有口径裁决：
 *  - 只读命令（isReadOnlyCommand）→ 免审直接执行（不经审批）；
 *  - 非只读命令 → 正常人工审批（批准后执行 / 拒绝后不执行）；
 *  - 无审批应答方（headless）→ 非只读被拒（guard 缺席默认拒绝，fail-closed）；
 *  - 文件修改类工具（edit_file）仍被拒且计入 PLAN_REJECT；run_command 不经门禁计入，但计划期命令
 *    在审批处被拒（用户拒绝 / 无应答方）补记同一熔断计数（防「命令被拒循环」）；
 *  - 系统提示词【计划模式】段新措辞源码扫描钉。
 *  e2e 沿用 approval-deny-note.test.ts harness：真实 run_command 工具全链 + 桩审批钩子 +
 *  classifyRisk 恒 risky 的假 provider（分类器不打真实 API，非只读恒落人工）。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TMP = os.tmpdir();
const WS = await fs.mkdtemp(path.join(TMP, "dsc-plancmd-ws-"));
const DATA = await fs.mkdtemp(path.join(TMP, "dsc-plancmd-data-"));

process.env.DEEPSEEKER_CODE_DATA_DIR = DATA;
process.env.WORKSPACE_ROOT = WS;
process.chdir(WS);

// ★ 全部走 "@/" 别名导入：与 core 内部代码同 specifier → 同一模块实例（tsx 双实例坑）。
const { initPermissions } = await import("@/tool/permissions.ts");
const { processToolCall } = await import("@/agent/toolExecution.ts");
const { runWithWorkspaceRoot } = await import("@/tool/guard.ts");
const { commandTools } = await import("@/tool/registry/command.ts");
const { fsTools } = await import("@/tool/registry/fs.ts");
const { setActiveProvider, resetActiveProvider } = await import("@/llm/model.ts");

/** 假 provider：classifyRisk 恒 risky（fail-closed 确定化——非只读命令必落人工审批）。 */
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
const editFileTool = fsTools.find((t: any) => t.function.name === "edit_file")!;
assert.ok(runCommandTool && editFileTool, "run_command / edit_file 工具应存在");

/** 审批钩子档案与计数器。 */
let decisions: any[] = [];
let approvalCalls = 0;
/** PLAN_REJECT 熔断增量档案（planWriteRejections spy）。 */
let planRejections = 0;

const mkCtx = (rawTools: any[], withApprover = true): any => ({
    sessionId: "sess-plan-cmd", cwd: WS, depth: 0, round: 1, startTime: performance.now(),
    llmDecisionSource: "llm", signal: undefined, rawTools, events: async () => { },
    permissionMode: undefined, planMode: true,   // ★ 计划模式
    onUIEvent: undefined,
    requestApproval: withApprover ? async (_detail: string, _meta: any) => {
        approvalCalls++;
        const d = decisions.shift();
        if (!d) throw new Error("意外的审批请求（不应再问）");
        return d;
    } : undefined,   // ★ 无审批应答方（headless）形态
    requestQuestion: undefined, ideAction: undefined,
    keepRecentUnits: 5, compactRatio: 0.72, modelWindow: 250000, parentSystemPrompt: "",
    contextTokensEst: undefined, readTracker: undefined, reportCost: undefined, toolCostSink: undefined,
    onAuxUsage: undefined, planWriteRejections: (delta: number) => { planRejections += delta; }, budgetCheck: undefined, batchBudgetChars: undefined,
});

const call = (id: string, name: string, args: Record<string, unknown>, rawTools: any[], withApprover?: boolean) =>
    runWithWorkspaceRoot(WS, () => processToolCall(
        { id, type: "function", function: { name, arguments: JSON.stringify(args) } },
        mkCtx(rawTools, withApprover),
    ));

before(async () => {
    await initPermissions(true);
});
after(() => {
    resetActiveProvider();
});

describe("卡 4：计划模式命令策略对齐 CC", () => {
    it("只读命令（ls）不经审批直接执行，不计入 PLAN_REJECT", async () => {
        decisions = []; approvalCalls = 0; planRejections = 0;
        const out = await call("pc_ro", "run_command", { command: "ls" }, [runCommandTool]);
        assert.equal(out.ok, true, `只读命令应直接执行：${String(out.resultForModel).slice(0, 160)}`);
        assert.equal(approvalCalls, 0, "不经审批（只读免审）");
        assert.equal(planRejections, 0, "run_command 不计入 PLAN_REJECT");
    });

    it("非只读命令触发审批：批准后执行", async () => {
        decisions = ["allow-once"]; approvalCalls = 0; planRejections = 0;
        const out = await call("pc_appr", "run_command", { command: "mkdir plan-cmd-dir" }, [runCommandTool]);
        assert.equal(approvalCalls, 1, "应触发一次人工审批");
        assert.equal(out.ok, true, `批准后执行：${String(out.resultForModel).slice(0, 160)}`);
        assert.equal(planRejections, 0, "run_command 不计入 PLAN_REJECT（它不再被计划门禁拒）");
    });

    it("非只读命令：用户拒绝后不执行，返回拒绝文案", async () => {
        decisions = ["deny"]; approvalCalls = 0;
        const out = await call("pc_deny", "run_command", { command: "mkdir plan-cmd-deny-dir" }, [runCommandTool]);
        assert.equal(out.ok, false, "拒绝后不执行");
        assert.match(String(out.resultForModel), /拒绝/, `拒绝文案：${String(out.resultForModel).slice(0, 160)}`);
        assert.equal(approvalCalls, 1, "拒绝路径也先经审批");
    });

    it("计划期命令被拒计入 PLAN_REJECT：用户拒绝 +1、带备注拒绝 +1、无应答方 +1；只读命令执行不计入", async () => {
        // ★ 防循环保险（2026-12-29 规格补记）：卡 4 放开 run_command 后，被拒的非只读命令不再经过计划门禁
        //   计数——必须在审批拒绝处补记，模型反复重发被拒命令时 PLAN_REJECT（2 次转向 / 4 次强制交还）才兜得住。
        planRejections = 0;
        decisions = ["deny"]; approvalCalls = 0;
        await call("pc_cnt1", "run_command", { command: "mkdir plan-cnt-1" }, [runCommandTool]);
        assert.equal(planRejections, 1, "纯拒绝：+1");
        decisions = [{ decision: "deny", message: "计划期不要建目录" }]; approvalCalls = 0;
        await call("pc_cnt2", "run_command", { command: "mkdir plan-cnt-2" }, [runCommandTool]);
        assert.equal(planRejections, 2, "拒绝附指令：+1");
        await call("pc_cnt3", "run_command", { command: "mkdir plan-cnt-3" }, [runCommandTool], false);
        assert.equal(planRejections, 3, "无审批应答方（headless）被拒：+1");
        decisions = []; approvalCalls = 0;
        await call("pc_cnt4", "run_command", { command: "ls" }, [runCommandTool]);
        assert.equal(planRejections, 3, "只读命令免审执行：不计入");
    });

    it("无审批应答方（headless）：非只读命令被拒（guard 缺席默认拒绝）", async () => {
        const out = await call("pc_noresp", "run_command", { command: "mkdir plan-cmd-headless" }, [runCommandTool], false);
        assert.equal(out.ok, false, "无人值守非只读恒拒");
        assert.match(String(out.resultForModel), /拒绝|熔断/, `拒绝文案：${String(out.resultForModel).slice(0, 160)}`);
    });

    it("文件修改类工具（edit_file）计划模式仍被拒且计入 PLAN_REJECT", async () => {
        decisions = []; approvalCalls = 0; planRejections = 0;
        const out = await call("pc_edit", "edit_file", { path: "plan-cmd-target.md", old_str: "a", new_str: "b" }, [editFileTool]);
        assert.equal(out.ok, false, "计划模式文件修改工具仍被拒");
        assert.match(String(out.resultForModel), /计划模式/, "返回计划模式拒绝文案");
        assert.equal(planRejections, 1, "PLAN_REJECT 熔断计数（真写工具被拒）");
        assert.equal(approvalCalls, 0, "不发审批（执行层直接拒）");
    });

    it("系统提示词【计划模式】段新措辞（源码扫描钉——措辞即行为契约）", () => {
        const source = fsSync.readFileSync(
            path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/agent/systemPrompt.ts"),
            "utf8",
        ).replace(/\r\n/g, "\n");
        assert.ok(source.includes("计划模式下文件修改类工具（edit_file / create_file / write_file / delete_path 等）不可用"), "文件修改类不可用措辞");
        // ★ 卡 2 第 6 条（第五版 2026-12-30）：边界句带方案文件例外（边调研边写方案是唯一放行的写）
        assert.ok(source.includes("唯一的例外是本会话的方案文件（路径见系统提醒）：边调研边把方案写进去，其它文件一律待方案批准后再改"), "方案文件例外措辞");
        assert.ok(source.includes("只读命令（查看/检索类）可直接执行，其它命令需要用户批准"), "命令两档措辞");
        assert.ok(source.includes("调研阶段尽量只用读取与检索类工具，不要执行会改动文件的命令"), "收敛引导措辞");
        // 旧措辞已退役（与新行为矛盾的「严禁执行命令」不再出现于【计划模式】段）
        const planSection = source.split("【计划模式】")[1]?.split("【持久记忆】")[0] ?? "";
        assert.ok(!planSection.includes("严禁修改任何文件或执行命令"), "旧措辞已退役");
    });
});
