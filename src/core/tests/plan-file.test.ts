/**
 * @file tests/plan-file.test.ts
 * @description 卡 2（计划模式对齐 Claude Code 2026-12-30）：方案文件——边调研边写的唯一可写文件。
 *  - planFilePath：单一实现（<scratch 根>/plans/<sid>.plan.md）+ sessionId 路径净化；
 *  - 写豁免：计划门禁放行「write_file/edit_file 且目标路径恰好等于方案文件」——放行后照常走阶段二
 *    安全链（scratch 根恒在写入围栏内，P0-3 分类器快路径免审，不弹 outside-fence）；
 *    其余写入（同目录其它文件）照旧拒绝并计入 PLAN_REJECT；
 *  - 路径写法归一：反斜杠 / 大小写（win32）等价，只认那一个精确文件；
 *  - exit_plan_mode：plan 参数为空 → 读方案文件作为方案（文件缺失 → 不终结、普通结果引导）；
 *    plan 参数有值 → 照旧行为并写回方案文件；
 *  - 非计划模式行为不变（写豁免只在 planMode 下生效）。
 *  e2e 沿用 plan-mode-command.test.ts harness：processToolCall 全链 + classifyRisk 恒 risky 的假 provider
 *  （write_file/edit_file 走 P0-3 确定性快路径、分类器零调用，不打真实 API）。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";

const TMP = os.tmpdir();
const WS = await fs.mkdtemp(path.join(TMP, "dsc-planfile-ws-"));
const DATA = await fs.mkdtemp(path.join(TMP, "dsc-planfile-data-"));

process.env.DEEPSEEKER_CODE_DATA_DIR = DATA;
process.env.WORKSPACE_ROOT = WS;
process.chdir(WS);

// ★ 全部走 "@/" 别名导入：与 core 内部代码同 specifier → 同一模块实例（tsx 双实例坑）。
const { initPermissions } = await import("@/tool/permissions.ts");
const { processToolCall } = await import("@/agent/toolExecution.ts");
const { runWithWorkspaceRoot, getScratchRoot } = await import("@/tool/guard.ts");
const { fsTools } = await import("@/tool/registry/fs.ts");
const { exitPlanModeToolSchema, planFilePath } = await import("@/agent/planMode.ts");
const { setActiveProvider, resetActiveProvider } = await import("@/llm/model.ts");

/** 假 provider：classifyRisk 恒 risky（写豁免放行后 write_file/edit_file 走 P0-3 快路径、分类器零调用；
 *  万一快路径失效也 fail-closed 落人工——审批档案能抓到）。 */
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

const writeTool = fsTools.find((t: any) => t.function.name === "write_file")!;
const editTool = fsTools.find((t: any) => t.function.name === "edit_file")!;
const createTool = fsTools.find((t: any) => t.function.name === "create_file")!;
assert.ok(writeTool && editTool && createTool, "write_file / edit_file / create_file 工具应存在");

let approvalCalls = 0;
let planRejections = 0;
let decisions: any[] = [];

const mkCtx = (rawTools: any[], planMode = true): any => ({
    sessionId: "sess-plan-file", cwd: WS, depth: 0, round: 1, startTime: performance.now(),
    llmDecisionSource: "llm", signal: undefined, rawTools, events: async () => { },
    permissionMode: undefined, planMode,   // ★ 计划模式（豁免只在此档生效）
    onUIEvent: undefined,
    requestApproval: async (_detail: string, _meta: any) => {
        approvalCalls++;
        const d = decisions.shift();
        if (!d) throw new Error("意外的审批请求（不应再问）");
        return d;
    },
    requestQuestion: undefined, ideAction: undefined,
    keepRecentUnits: 5, compactRatio: 0.72, modelWindow: 250000, parentSystemPrompt: "",
    contextTokensEst: undefined, readTracker: undefined, reportCost: undefined, toolCostSink: undefined,
    onAuxUsage: undefined, planWriteRejections: (delta: number) => { planRejections += delta; }, budgetCheck: undefined, batchBudgetChars: undefined,
});

const call = (id: string, name: string, args: Record<string, unknown>, planMode = true) =>
    runWithWorkspaceRoot(WS, () => processToolCall(
        { id, type: "function", function: { name, arguments: JSON.stringify(args) } },
        mkCtx([createTool, writeTool, editTool, exitPlanModeToolSchema as any], planMode),
    ));

const PLAN = () => planFilePath("sess-plan-file");

before(async () => {
    await initPermissions(true);
    fsSync.mkdirSync(path.dirname(PLAN()), { recursive: true });   // <scratch>/plans/ 预建（write_file 也会自建，显式建一次便于断言）
});
after(() => {
    resetActiveProvider();
});

describe("卡 2：方案文件（计划模式下唯一能写的文件）", () => {
    it("planFilePath：单一实现 = <scratch 根>/plans/<sid>.plan.md，sessionId 净化防目录跳跃", () => {
        assert.equal(path.basename(PLAN()), "sess-plan-file.plan.md");
        assert.equal(path.basename(path.dirname(PLAN())), "plans");
        assert.equal(path.dirname(path.dirname(PLAN())), getScratchRoot().replace(/[\\/]+$/, ""), "直接放 scratch 根下");
        const weird = planFilePath("../../evil/sid");
        assert.ok(!weird.includes(".."), "sessionId 里的 .. 已被净化");
        assert.equal(path.basename(weird), "______evil_sid.plan.md", "非法字符逐个替换为 _");
    });

    it("写豁免：计划模式 write_file 到方案文件 → 放行免审（P0-3 快路径、零审批、不计 PLAN_REJECT），内容落盘", async () => {
        approvalCalls = 0; planRejections = 0; decisions = [];
        const out = await call("pf_w1", "write_file", { path: PLAN(), content: "# 方案\n- 改 a.ts" });
        assert.equal(out.ok, true, `方案文件写应放行：${String(out.resultForModel).slice(0, 200)}`);
        assert.equal(approvalCalls, 0, "scratch 恒在围栏内 + P0-3 快路径 → 零审批（含 outside-fence）");
        assert.equal(planRejections, 0, "写豁免不计 PLAN_REJECT");
        assert.equal(await fs.readFile(PLAN(), "utf-8"), "# 方案\n- 改 a.ts", "内容落盘");
    });

    it("写豁免：edit_file 到方案文件同样放行（补充修改）", async () => {
        approvalCalls = 0; planRejections = 0; decisions = [];
        const out = await call("pf_e1", "edit_file", { path: PLAN(), old_str: "- 改 a.ts", new_str: "- 改 a.ts\n- 改 b.ts" });
        assert.equal(out.ok, true, `方案文件编辑应放行：${String(out.resultForModel).slice(0, 200)}`);
        assert.equal(planRejections, 0);
        assert.ok((await fs.readFile(PLAN(), "utf-8")).includes("- 改 b.ts"), "编辑落盘");
    });

    it("★ 卡 2 第 7 条：create_file 到方案文件放行；到同目录其它文件照旧拒并计 PLAN_REJECT", async () => {
        const createTool = (await import("@/tool/registry/fs.ts")).fsTools.find((t: any) => t.function.name === "create_file")!;
        assert.ok(createTool, "create_file 工具应存在");
        approvalCalls = 0; planRejections = 0; decisions = [];
        await fs.rm(PLAN(), { force: true });   // create_file 仅用于新建：先删掉前面用例留下的方案文件
        // 豁免链里 create_file 与 write_file 同待遇：放行免审、内容落盘
        const okOut = await call("pf_c1", "create_file", { path: PLAN(), content: "# 方案（create_file 建的）" }, true);
        assert.equal(okOut.ok, true, `create_file 到方案文件应放行：${String(okOut.resultForModel).slice(0, 200)}`);
        assert.equal(planRejections, 0);
        assert.equal(await fs.readFile(PLAN(), "utf-8"), "# 方案（create_file 建的）");
        // 同目录其它文件照旧拒（豁免只认那一个精确文件，create_file 不例外）
        const denyOut = await call("pf_c2", "create_file", { path: path.join(path.dirname(PLAN()), "other-c.md"), content: "x" }, true);
        assert.equal(denyOut.ok, false, "create_file 到其它文件照旧拒");
        assert.match(String(denyOut.resultForModel), /计划模式/, "计划模式拒绝文案");
        assert.equal(planRejections, 1, "真写工具被拒 +1");
    });

    it("路径写法归一：反斜杠写法仍认（两平台）；win32 下大小写不同也认", async () => {
        approvalCalls = 0; planRejections = 0; decisions = [];
        const backslash = PLAN().replace(/\//g, "\\");
        const out = await call("pf_bs", "write_file", { path: backslash, content: "# 方案（反斜杠写法）" });
        assert.equal(out.ok, true, `反斜杠写法应豁免：${String(out.resultForModel).slice(0, 200)}`);
        assert.equal(planRejections, 0);
        if (process.platform === "win32") {
            const cased = path.join(path.dirname(PLAN()), path.basename(PLAN()).toUpperCase());
            const out2 = await call("pf_case", "write_file", { path: cased, content: "# 方案（大小写写法）" });
            assert.equal(out2.ok, true, "win32 大小写折叠：同盘同目录同名不同大小写 = 同一文件");
            assert.equal(planRejections, 0);
        }
    });

    it("同目录其它文件仍被拒且计入 PLAN_REJECT（豁免只认那一个精确路径）", async () => {
        approvalCalls = 0; planRejections = 0; decisions = [];
        const other = path.join(path.dirname(PLAN()), "other.plan.md");
        const out = await call("pf_other", "write_file", { path: other, content: "不该写进来" });
        assert.equal(out.ok, false, "同目录其它文件照旧拒");
        assert.match(String(out.resultForModel), /计划模式/, "计划模式拒绝文案");
        // ★ 卡 2 第 8 条（第七版 2026-12-30）：拒绝提示直接给出方案文件的正确路径——两个模型两次实测，模型第一次写方案文件
        //   都没照抄路径；被拒的那一刻把路径给它（glm-5.3 第三跑靠同类引导一次写对，flash 被拒后没再试文件）。
        assert.ok(String(out.resultForModel).includes(PLAN()) && String(out.resultForModel).includes("逐字照抄"), "拒绝提示带方案文件路径");
        assert.equal(planRejections, 1, "真写工具被拒 +1");
        assert.equal(approvalCalls, 0, "执行层直接拒、不发审批");
        await assert.rejects(fs.access(other), "其它文件不得落盘");
    });

    it("exit_plan_mode：plan 参数为空 → 读方案文件作为方案提交（terminal.plan = 文件内容）", async () => {
        decisions = []; planRejections = 0;
        await fs.writeFile(PLAN(), "# 方案（文件版）\n- 需要用户决定：要不要保留旧接口", "utf-8");
        const out = await call("pf_x1", "exit_plan_mode", {});
        assert.equal(out.ok, true, `应成功提交：${String(out.resultForModel).slice(0, 200)}`);
        assert.equal((out as any).terminal?.kind, "exit_plan_mode", "终结");
        assert.equal((out as any).terminal?.plan, "# 方案（文件版）\n- 需要用户决定：要不要保留旧接口", "方案 = 文件内容");
        assert.match(String(out.resultForModel), /方案文件/, "文案说明来源是方案文件");
    });

    it("exit_plan_mode：文件缺失/空白 → 不终结，普通结果引导先写方案（不计 PLAN_REJECT）", async () => {
        decisions = []; planRejections = 0;
        await fs.rm(PLAN(), { force: true });
        const out = await call("pf_x2", "exit_plan_mode", {});
        assert.equal(out.ok, false, "调用未成功");
        assert.equal((out as any).terminal, undefined, "不终结本轮——模型继续");
        assert.match(String(out.resultForModel), /没找到方案文件/, "引导文案");
        assert.ok(String(out.resultForModel).includes(PLAN()), "文案带方案文件路径");
        assert.equal(planRejections, 0, "不计 PLAN_REJECT（不是写工具被拒）");
    });

    it("exit_plan_mode：plan 参数有值 → 照旧行为（兼容）且写回方案文件（文件与用户看到的一致）", async () => {
        decisions = []; planRejections = 0;
        await fs.rm(PLAN(), { force: true });
        const plan = "# 方案（参数版）\n- 直接给参数的兼容形态";
        const out = await call("pf_x3", "exit_plan_mode", { plan });
        assert.equal(out.ok, true);
        assert.equal((out as any).terminal?.plan, plan, "行为照旧：方案 = 参数");
        assert.equal(await fs.readFile(PLAN(), "utf-8"), plan, "参数内容写回方案文件");
    });

    it("非计划模式不受影响：同一 write_file 调用走正常链（无豁免语义、无计划拒绝）", async () => {
        approvalCalls = 0; planRejections = 0; decisions = [];
        const normal = path.join(WS, "normal.md");
        const out = await call("pf_normal", "write_file", { path: normal, content: "普通模式写入" }, false);
        assert.equal(out.ok, true, `非计划模式写入照常：${String(out.resultForModel).slice(0, 200)}`);
        assert.equal(planRejections, 0);
        // 对照：非计划模式下写方案文件路径同样只是普通写入（豁免判断只在 planMode 分支内）
        const out2 = await call("pf_normal2", "write_file", { path: PLAN(), content: "非计划模式也可写（本就允许）" }, false);
        assert.equal(out2.ok, true);
    });
});
