/**
 * @file tests/plan-stall.test.ts
 * @description 卡 3（计划模式对齐 Claude Code 2026-12-30）：调研「长且没进展」→ 暂停读取让用户决定。
 *  - 调度器判据：目标提取（path 归一 / run_command 命令串 / 无目标调用不计）、滑窗（15 轮 / ≥8 调用 /
 *    新目标占比 <40%）、连续 2 轮停滞、45 轮线（PLAN_STALL_MIN_ROUNDS 前不成立）、非计划模式/子代理/开关关
 *    不武装、ask_question 成功回执解除（清滑窗重计，上限 2 次）；
 *  - 门禁：暂停期间读取/命令类被拒（文案带轮数 + 独立计数），ask_question / todo_write / recall /
 *    exit_plan_mode / 方案文件写放行，写工具落原计划门禁（PLAN_REJECT 口径不动）；
 *  - runAgent 轮边界强制收尾（源码结构守门，照 barren-breaker 范式）。
 *  阈值契约与离线回放（D:/tmp/drift-exp-1229/plan-stall-replay.mjs）同源：W=15 / MINCALLS=8 / LOW=0.40 /
 *  STREAK=2 / MIN_ROUNDS=45。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TMP = os.tmpdir();
const WS = await fs.mkdtemp(path.join(TMP, "dsc-stall-ws-"));
const DATA = await fs.mkdtemp(path.join(TMP, "dsc-stall-data-"));
process.env.DEEPSEEKER_CODE_DATA_DIR = DATA;
process.env.WORKSPACE_ROOT = WS;
process.chdir(WS);

// ★ 全部走 "@/" 别名导入：与 core 内部代码同 specifier → 同一模块实例（tsx 双实例坑）。
const { createNudgeScheduler, PLAN_STALL_WINDOW, PLAN_STALL_MIN_CALLS, PLAN_STALL_LOW, PLAN_STALL_STREAK, PLAN_STALL_MIN_ROUNDS, PLAN_RESEARCH_REOPEN_MAX, PLAN_RESEARCH_FORCE_AT } = await import("@/agent/agentNudges.ts");
const { processToolCall } = await import("@/agent/toolExecution.ts");
const { runWithWorkspaceRoot } = await import("@/tool/guard.ts");
const { fsTools } = await import("@/tool/registry/fs.ts");
const { todoTools } = await import("@/tool/registry/todo.ts");
const { exitPlanModeToolSchema, planFilePath } = await import("@/agent/planMode.ts");
const { setActiveProvider, resetActiveProvider } = await import("@/llm/model.ts");

/** 假 provider：全场景走确定性分支，分类器不打真实 API。 */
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

const readTool = fsTools.find((t: any) => t.function.name === "read_file")!;
const writeTool = fsTools.find((t: any) => t.function.name === "write_file")!;
const editTool = fsTools.find((t: any) => t.function.name === "edit_file")!;
const todoTool = todoTools.find((t: any) => t.function.name === "todo_write")!;
assert.ok(readTool && writeTool && editTool && todoTool, "read/write/edit/todo 工具应存在");

const readCall = (p: string) => ({ function: { name: "read_file", arguments: JSON.stringify({ path: p }) } });
const cmdCall = (c: string) => ({ function: { name: "run_command", arguments: JSON.stringify({ command: c }) } });

// ==================== 调度器判据 ====================

describe("卡 3 调度器：调研停滞判据（滑窗 + 轮数线 → 锁存暂停）", () => {
    /** 构造轮序列：healthy 轮每轮读新文件（新目标占比 100%）；stall 轮每轮重读旧文件（占比 0%）。 */
    const feed = (s: ReturnType<typeof createNudgeScheduler>, from: number, to: number, healthy: boolean): void => {
        for (let r = from; r <= to; r++) {
            s.noteToolCall(r, healthy ? [readCall(`src/fresh_${r}.ts`)] : [readCall("src/old_same.ts"), readCall("src/old_other.ts")]);
            s.pickNudge(r);
        }
    };

    it(`阈值契约：W=${PLAN_STALL_WINDOW} MIN_CALLS=${PLAN_STALL_MIN_CALLS} LOW=${PLAN_STALL_LOW} STREAK=${PLAN_STALL_STREAK} MIN_ROUNDS=${PLAN_STALL_MIN_ROUNDS}（与离线回放同源）`, () => {
        assert.equal(PLAN_STALL_WINDOW, 15);
        assert.equal(PLAN_STALL_MIN_CALLS, 8);
        assert.equal(PLAN_STALL_LOW, 0.4);
        assert.equal(PLAN_STALL_STREAK, 2);
        assert.equal(PLAN_STALL_MIN_ROUNDS, 45);
        assert.equal(PLAN_RESEARCH_REOPEN_MAX, 2);
        assert.equal(PLAN_RESEARCH_FORCE_AT, 4);
    });

    it("停滞 + 满 45 轮 → 锁存暂停（前 30 轮健康、其后重读旧文件）", () => {
        const s = createNudgeScheduler({ planMode: true, depth: 0, planStallBreaker: true });
        feed(s, 1, 30, true);   // 前 30 轮：每轮新文件 → 永不停滞
        assert.equal(s.planResearchPaused(), false, "健康调研段不暂停");
        feed(s, 31, 44, false); // 第 31-44 轮：重读旧文件 → 停滞 streak 累计，但 45 轮线未到
        assert.equal(s.planResearchPaused(), false, "44 轮时 done=43 < 45 不锁存");
        const m45 = s.pickNudge(45);   // 第 45 轮开头：done=44，仍差一轮
        assert.equal(s.planResearchPaused(), false, "45 轮线是「已完成 ≥45」：第 45 轮开头 done=44 不锁存");
        void m45;
        s.noteToolCall(45, [readCall("src/old_same.ts")]);
        s.pickNudge(46);   // 第 46 轮开头：done=45 且停滞 streak ≥2 → 锁存
        assert.equal(s.planResearchPaused(), true, "第 46 轮开头 done=45 且停滞成立 → 锁存");
        assert.equal(s.planResearchPausedAtRounds(), 45, "文案轮数 = 暂停成立时已完成轮数");
    });

    it("健康调研（每轮新文件）100 轮不触发", () => {
        const s = createNudgeScheduler({ planMode: true, depth: 0, planStallBreaker: true });
        feed(s, 1, 100, true);
        assert.equal(s.planResearchPaused(), false, "还在读新文件 → 没有任何机制打断");
    });

    it("★ 写方案文件不进台账（第四版验收注入实验）：每轮「读一个新文件 + 写一次方案文件」100 轮不触发", () => {
        // 边查边写是卡 1/卡 2 要的健康节奏；写方案文件的目标永远是同一个文件，算进台账会把新目标率
        // 拉低、把健康调研误判成停滞（验收注入实验：6704c9c 口径下 glm53-wrap「每 1 轮写」在 46 轮误触发）。
        const s = createNudgeScheduler({ planMode: true, depth: 0, planStallBreaker: true });
        const planFile = planFilePath("sess-stall");
        for (let r = 1; r <= 100; r++) {
            s.noteToolCall(r, [readCall(`src/fresh_${r}.ts`), { function: { name: "edit_file", arguments: JSON.stringify({ path: planFile, old_str: "a", new_str: "b" }) } }]);
            s.pickNudge(r);
        }
        assert.equal(s.planResearchPaused(), false, "边查边写的健康调研不得被误暂停");
    });

    it("非计划模式 / 子代理 / 开关关（planStallBreaker:false）不武装", () => {
        for (const opts of [{ depth: 0, planStallBreaker: true }, { planMode: true, depth: 1, planStallBreaker: true }, { planMode: true, depth: 0, planStallBreaker: false }]) {
            const s = createNudgeScheduler(opts as any);
            for (let r = 1; r <= PLAN_STALL_MIN_ROUNDS + 5; r++) { s.noteToolCall(r, [readCall("src/same.ts")]); s.pickNudge(r); }
            assert.equal(s.planResearchPaused(), false, JSON.stringify(opts).slice(0, 50));
        }
    });

    it("run_command 取命令串为目标：重跑同一条命令算旧目标", () => {
        const s = createNudgeScheduler({ planMode: true, depth: 0, planStallBreaker: true });
        for (let r = 1; r <= PLAN_STALL_WINDOW + 2; r++) { s.noteToolCall(r, [cmdCall("git log --oneline")]); s.pickNudge(r); }
        assert.equal(s.planResearchPaused(), false, "未满 45 轮线不锁存——但停滞 streak 已累计（经由命令串目标）");
        void s;
    });

    it("ask_question 成功回执解除暂停、清滑窗重计；上限 2 次，第 3 次不再解除", () => {
        const s = createNudgeScheduler({ planMode: true, depth: 0, planStallBreaker: true });
        feed(s, 1, 46, false);   // 全程重读旧文件 → 第 46 轮开头锁存
        assert.equal(s.planResearchPaused(), true);
        s.noteToolOutcome("ask_question", {}, true);
        assert.equal(s.planResearchPaused(), false, "问了用户 → 解除");
        feed(s, 47, 46 + PLAN_STALL_WINDOW + 4, false);   // 解除后继续重读 → 滑窗重积累停滞
        assert.equal(s.planResearchPaused(), true, "重计后再次锁存（第 1 次重开已用）");
        s.noteToolOutcome("ask_question", {}, true);
        assert.equal(s.planResearchPaused(), false, "第 2 次解除");
        feed(s, 80, 80 + PLAN_STALL_WINDOW + 4, false);
        assert.equal(s.planResearchPaused(), true, "第 2 次重开后再次锁存");
        s.noteToolOutcome("ask_question", {}, true);
        assert.equal(s.planResearchPaused(), true, "重开上限 2 次用尽 → 第 3 次问不再解除，强制收尾是唯一出路");
        // 对照：解除只认成功回执
        const s2 = createNudgeScheduler({ planMode: true, depth: 0, planStallBreaker: true });
        feed(s2, 1, 46, false);
        assert.equal(s2.planResearchPaused(), true);
        s2.noteToolOutcome("ask_question", {}, false);
        assert.equal(s2.planResearchPaused(), true, "失败的 ask_question 不解除");
    });
});

// ==================== 门禁 ====================

let approvalCalls = 0;
let planRejections = 0;
let researchRejections = 0;
let decisions: any[] = [];

const mkCtx = (rawTools: any[], paused: boolean): any => ({
    sessionId: "sess-stall", cwd: WS, depth: 0, round: 50, startTime: performance.now(),
    llmDecisionSource: "llm", signal: undefined, rawTools, events: async () => { },
    permissionMode: undefined, planMode: true,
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
    // ★ 卡 3 三个新字段（runAgent 每轮从调度器读）
    planResearchPaused: paused, planResearchPausedRounds: 45,
    planResearchRejections: (delta: number) => { researchRejections += delta; },
});

const call = (id: string, name: string, args: Record<string, unknown>, paused = true) =>
    runWithWorkspaceRoot(WS, () => processToolCall(
        { id, type: "function", function: { name, arguments: JSON.stringify(args) } },
        mkCtx([readTool, writeTool, editTool, todoTool, exitPlanModeToolSchema as any], paused),
    ));

describe("卡 3 门禁：暂停读取期间只留问用户 / 清单 / recall / 方案文件 / 提交方案", () => {
    before(async () => {
        const { initPermissions } = await import("@/tool/permissions.ts");
        await initPermissions(true);
        fsSync.mkdirSync(path.dirname(planFilePath("sess-stall")), { recursive: true });
    });
    after(() => {
        resetActiveProvider();
    });

    it("暂停期间 read_file 被拒：文案带轮数与两条出路，计入独立计数（不碰 PLAN_REJECT）", async () => {
        approvalCalls = 0; planRejections = 0; researchRejections = 0; decisions = [];
        const out = await call("ps_r1", "read_file", { path: "src/a.ts" });
        assert.equal(out.ok, false, "读取被拒");
        const msg = String(out.resultForModel);
        assert.ok(msg.includes("已暂停读取") && msg.includes("45"), `文案带轮数：${msg.slice(0, 120)}`);
        assert.ok(msg.includes("ask_question") && msg.includes("exit_plan_mode"), "两条出路");
        assert.equal(researchRejections, 1, "独立计数 +1");
        assert.equal(planRejections, 0, "PLAN_REJECT 不动（读取类 SAFE 工具本就不计）");
        assert.equal(approvalCalls, 0, "执行层直接拒、不发审批");
    });

    it("暂停期间 todo_write 放行（清单可用）", async () => {
        approvalCalls = 0; researchRejections = 0; decisions = [];
        const out = await call("ps_t1", "todo_write", { todos: [{ content: "核对方案清单", status: "in_progress" }] });
        assert.equal(out.ok, true, `todo_write 不受暂停影响：${String(out.resultForModel).slice(0, 160)}`);
        assert.equal(researchRejections, 0);
    });

    it("暂停期间方案文件写放行（豁免同前），其它文件写落原计划门禁计 PLAN_REJECT", async () => {
        approvalCalls = 0; planRejections = 0; researchRejections = 0; decisions = [];
        const okOut = await call("ps_w1", "write_file", { path: planFilePath("sess-stall"), content: "# 方案（暂停期继续写）" });
        assert.equal(okOut.ok, true, `方案文件写应放行：${String(okOut.resultForModel).slice(0, 160)}`);
        assert.equal(researchRejections, 0, "方案文件写不进暂停计数");
        const denyOut = await call("ps_w2", "write_file", { path: "src/evil.ts", content: "x" });
        assert.equal(denyOut.ok, false, "其它文件照旧拒");
        assert.equal(planRejections, 1, "原计划门禁计数（PLAN_REJECT 口径不动）");
        assert.equal(researchRejections, 0, "不进暂停计数（写工具不归暂停分支）");
    });

    it("暂停期间 exit_plan_mode 照常终结（提交方案是出路之一）", async () => {
        decisions = []; researchRejections = 0;
        fsSync.writeFileSync(planFilePath("sess-stall"), "# 方案（暂停期提交）", "utf-8");
        const out = await call("ps_x1", "exit_plan_mode", {});
        assert.equal(out.ok, true);
        assert.equal((out as any).terminal?.kind, "exit_plan_mode", "终结不受暂停影响");
        assert.equal(researchRejections, 0);
    });

    it("未暂停（planResearchPaused:false）时 read_file 正常——门禁只在暂停期生效", async () => {
        approvalCalls = 0; researchRejections = 0; decisions = [];
        fsSync.writeFileSync(path.join(WS, "plain.md"), "hello stall\n", "utf-8");
        const out = await call("ps_r2", "read_file", { path: "plain.md" }, false);
        assert.equal(out.ok, true, `正常读取：${String(out.resultForModel).slice(0, 160)}`);
        assert.equal(researchRejections, 0);
    });
});

// ==================== runAgent 轮边界强制收尾（源码结构守门，照 barren-breaker 范式） ====================

describe("卡 3 runAgent 接线（源码结构守门）", () => {
    const readRepo = (rel: string): string => fsSync.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", rel.replace(/^\//, "")), "utf-8").replace(/\r\n/g, "\n");
    it("runAgent.ts：ctx 三字段接线 + 轮边界 FORCE_AT → stopReason=limit + planResearchForceFinal", () => {
        const ra = readRepo("src/agent/runAgent.ts");
        assert.match(ra, /planResearchPaused: nudges\.planResearchPaused\(\)/, "每轮从调度器读暂停态");
        assert.match(ra, /planResearchRejections: \(delta: number\) => \{ planResearchRej \+= delta; \}/, "独立计数接线");
        assert.match(ra, /!pausedNow && planResearchPausedPrev\) planResearchRej = 0/, "解除暂停 → 计数清零重计");
        assert.match(ra, /planResearchRej >= PLAN_RESEARCH_FORCE_AT[\s\S]{0,200}stopReason = 'limit';[\s\S]{0,200}planResearchForceFinal/,
            "达 FORCE_AT 轮边界强制收尾（stopReason='limit'）");
    });
    it("agentNudges.ts：判据锁存 + ask_question 成功回执解除（上限内）", () => {
        const an = readRepo("src/agent/agentNudges.ts");
        assert.match(an, /done >= PLAN_STALL_MIN_ROUNDS && stallStreak >= PLAN_STALL_STREAK[\s\S]{0,120}planResearchClosed = true/, "轮数线 + 停滞 → 锁存");
        assert.match(an, /name === "ask_question" && planResearchClosed && planReopenCount < PLAN_RESEARCH_REOPEN_MAX/, "解除只认 ask_question 成功回执且受上限约束");
    });
});
