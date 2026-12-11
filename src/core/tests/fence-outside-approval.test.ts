/**
 * @file tests/fence-outside-approval.test.ts
 * @description 围栏外写入审批制（2026-12-11，对标 CC additional working directories）守门：
 *  scratch 选址优先级 + 围栏外写入「批准即放行、目录级记忆」全链（真实工具、无桩审批钩子）。
 *
 *  覆盖场景：
 *   1. resolveScratchBase 优先级：env DEEPSEEKER_SCRATCH_ROOT > settings.json scratchRoot >
 *      默认 <工作区父目录>/.deepseeker-scratch（跟工作区同盘、不进项目本身、不落盘根）；
 *   2. 围栏外 create_file：无审批钩子 → fail-closed 拒绝（文件不落盘）；
 *   3. allow-once：批准后写入成功（精确路径入运行期根；同路径再写不再问）；
 *   4. allow-session：目录记忆生效（同目录【另一文件】不再弹审批）；
 *   5. allow-always：目录持久化到项目 settings.json 的 permissions.extraRoots + 内存立即生效；
 *   6. move_file destination 在围栏外 → 双路径逐一检测，批准后移动成功；
 *   7. 审批拒绝（deny）→ 写入被阻、文件不存在。
 *
 *  沙盒惯例：dataDir / WORKSPACE_ROOT 先于动态 import 设置（与 allow-rule-path-hardgate.test.ts 同坑）；
 *  工作区沙盒与围栏外目录均为 tmpdir 下的兄弟目录（互不包含 → 「围栏外」语义成立）。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const TMP = os.tmpdir();
const WS = await fs.mkdtemp(path.join(TMP, "dsc-fence-ws-"));
const DATA = await fs.mkdtemp(path.join(TMP, "dsc-fence-data-"));
const OUTSIDE = await fs.mkdtemp(path.join(TMP, "dsc-fence-out-"));

process.env.DEEPSEEKER_CODE_DATA_DIR = DATA;
process.env.WORKSPACE_ROOT = WS;
process.chdir(WS); // addExtraRoot('project') 的落点 = cwd/.deepseeker-code → 收在沙盒内

// ★ 全部走 "@/" 别名导入：与 core 内部代码同 specifier → 同一模块实例（tsx 双实例坑）。
const { initPermissions, clearSessionPermissionRules } = await import("@/tool/permissions.ts");
const { processToolCall } = await import("@/agent/toolExecution.ts");
const { fsTools } = await import("@/tool/registry/fs.ts");
const { runWithWorkspaceRoot, resolveScratchBase, isOutsideBoundaryRoots, addRuntimeApprovedRoot } = await import("@/tool/guard.ts");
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

const createFileTool = fsTools.find((t: any) => t.function.name === "create_file")!;
const moveFileTool = fsTools.find((t: any) => t.function.name === "move_file")!;
assert.ok(createFileTool && moveFileTool, "create_file / move_file 工具应存在");

/** 审批钩子档案：记录每次请求的 (detail, meta)，按队列回放决策。 */
const approvals: { detail: string; meta: any }[] = [];
let decisions: ("allow-once" | "allow-session" | "allow-always" | "deny")[] = [];
const mkCtx = (rawTools: any[]): any => ({
    sessionId: "sess-fence-e2e", cwd: WS, depth: 0, round: 1, startTime: performance.now(),
    llmDecisionSource: "llm", signal: undefined, rawTools, events: async () => { },
    permissionMode: undefined, planMode: false,
    onUIEvent: undefined,
    requestApproval: async (detail: string, meta: any) => {
        approvals.push({ detail, meta });
        const d = decisions.shift();
        if (!d) throw new Error("意外的审批请求（不应再问）");
        return d;
    },
    requestQuestion: undefined, ideAction: undefined,
    keepRecentUnits: 5, compactRatio: 0.72, modelWindow: 250000, parentSystemPrompt: "",
    contextTokensEst: undefined, readTracker: undefined, reportCost: undefined, toolCostSink: undefined,
    onAuxUsage: undefined, planWriteRejections: undefined, budgetCheck: undefined, batchBudgetChars: undefined,
});

const callCreate = (id: string, filePath: string, content = "hello-fence") => runWithWorkspaceRoot(WS, () => processToolCall(
    { id, type: "function", function: { name: "create_file", arguments: JSON.stringify({ path: filePath, content }) } },
    mkCtx([createFileTool]),
));
const callMove = (id: string, source: string, destination: string) => runWithWorkspaceRoot(WS, () => processToolCall(
    { id, type: "function", function: { name: "move_file", arguments: JSON.stringify({ source, destination }) } },
    mkCtx([moveFileTool]),
));

before(async () => {
    await initPermissions(true); // trustedProject=true：addExtraRoot('project') 可持久化（落 cwd=WS 沙盒内）
});
after(() => {
    clearSessionPermissionRules("sess-fence-e2e");
    resetActiveProvider();
    delete process.env.DEEPSEEKER_SCRATCH_ROOT;
});

describe("scratch 选址（resolveScratchBase 优先级）", () => {
    it("默认 = 工作区父目录的 .deepseeker-scratch（跟工作区同盘、不在项目内）", () => {
        delete process.env.DEEPSEEKER_SCRATCH_ROOT;
        assert.equal(resolveScratchBase(), path.join(path.dirname(WS), ".deepseeker-scratch"));
    });
    it("settings.json scratchRoot（绝对路径）覆盖默认", async () => {
        const want = path.join(OUTSIDE, "scratch-by-settings");
        await fs.writeFile(path.join(DATA, "settings.json"), JSON.stringify({ scratchRoot: want }), "utf-8");
        assert.equal(resolveScratchBase(), want);
    });
    it("env DEEPSEEKER_SCRATCH_ROOT 最优先", () => {
        const want = path.join(OUTSIDE, "scratch-by-env");
        process.env.DEEPSEEKER_SCRATCH_ROOT = want;
        assert.equal(resolveScratchBase(), want);
        delete process.env.DEEPSEEKER_SCRATCH_ROOT;
    });
});

describe("围栏外写入审批制（真实工具全链）", () => {
    it("判定基元：isOutsideBoundaryRoots + addRuntimeApprovedRoot", () => {
        assert.equal(isOutsideBoundaryRoots(path.join(WS, "a.ts")), false, "工作区内 → 非围栏外");
        const out1 = path.join(OUTSIDE, "probe.md");
        assert.equal(isOutsideBoundaryRoots(out1), true, "兄弟目录 → 围栏外");
        addRuntimeApprovedRoot(out1);
        assert.equal(isOutsideBoundaryRoots(out1), false, "批准精确路径后 → 围栏内");
    });

    it("无审批钩子 → fail-closed 拒绝，文件不落盘", async () => {
        const target = path.join(OUTSIDE, "no-hook.md");
        const out = await runWithWorkspaceRoot(WS, () => processToolCall(
            { id: "f_noHook", type: "function", function: { name: "create_file", arguments: JSON.stringify({ path: target, content: "x" }) } },
            (() => { const c = mkCtx([createFileTool]); c.requestApproval = undefined; return c; })(),
        ));
        assert.equal(out.ok, false, "被拒");
        await assert.rejects(fs.access(target), "文件不得落盘");
    });

    it("deny → 用户拒绝文案，文件不落盘", async () => {
        approvals.length = 0;
        decisions = ["deny"];
        const target = path.join(OUTSIDE, "denied.md");
        const out = await callCreate("f_deny", target);
        assert.equal(out.ok, false, "被拒");
        assert.match(out.resultForModel, /安全熔断|拒绝/, "用户拒绝文案");
        assert.equal(approvals.length, 1, "恰好一次审批");
        assert.equal(approvals[0].meta.cause, "outside-fence", "审批原因透传");
        assert.match(approvals[0].detail, /工作区外写入/, "detail 带围栏外说明");
        await assert.rejects(fs.access(target), "文件不得落盘");
    });

    it("allow-once → 写入成功；同路径再写不再问（精确路径记忆）", async () => {
        approvals.length = 0;
        decisions = ["allow-once"];
        const target = path.join(OUTSIDE, "once", "a.md");
        const out = await callCreate("f_once1", target);
        assert.equal(out.ok, true, `批准后写入成功（result=${out.resultForModel.slice(0, 200)}`);
        assert.equal(await fs.readFile(target, "utf-8"), "hello-fence", "内容落盘");
        assert.equal(approvals.length, 1);
        // 同路径第二次：决策队列空 → 钩子抛「不应再问」即失败；成功 = 未再问
        const out2 = await callCreate("f_once2", target, "second-write");
        assert.equal(out2.ok, false, "create_file 语义：已存在则拒（但不是因为审批——未弹）");
        assert.equal(approvals.length, 1, "同路径未再弹审批");
        assert.match(out2.resultForModel, /已存在|exists/, "走到 execute 的存在性检查（证明围栏已放行）");
    });

    it("allow-session → 目录记忆：同目录另一文件零审批写入", async () => {
        approvals.length = 0;
        decisions = ["allow-session"];
        const dir = path.join(OUTSIDE, "session-dir");
        const out = await callCreate("f_sess1", path.join(dir, "one.md"));
        assert.equal(out.ok, true, "首次批准后写入成功");
        const out2 = await callCreate("f_sess2", path.join(dir, "two.md"), "second");
        assert.equal(out2.ok, true, "同目录第二文件免审写入");
        assert.equal(approvals.length, 1, "只弹了一次审批");
    });

    it("allow-always → 目录持久化到项目 settings.json 的 permissions.extraRoots + 立即生效", async () => {
        approvals.length = 0;
        decisions = ["allow-always"];
        const dir = path.join(OUTSIDE, "always-dir");
        const out = await callCreate("f_alw1", path.join(dir, "persist.md"));
        assert.equal(out.ok, true, "批准后写入成功");
        const cfg = JSON.parse(await fs.readFile(path.join(WS, ".deepseeker-code", "settings.json"), "utf-8"));
        assert.ok(
            (cfg.permissions?.extraRoots ?? []).some((d: string) => path.resolve(d) === dir),
            `extraRoots 应含 ${dir}，实际 ${JSON.stringify(cfg.permissions?.extraRoots)}`,
        );
    });

    it("move_file：destination 围栏外 → 批准后移动成功（双路径检测）", async () => {
        const src = path.join(WS, "mv-src.txt");
        await fs.writeFile(src, "move-me", "utf-8");
        approvals.length = 0;
        decisions = ["allow-once"];
        const dst = path.join(OUTSIDE, "mv-dst.txt");
        const out = await callMove("f_move", src, dst);
        assert.equal(out.ok, true, `批准后移动成功（result=${out.resultForModel.slice(0, 200)}`);
        assert.equal(await fs.readFile(dst, "utf-8"), "move-me", "目标在围栏外落位");
        await assert.rejects(fs.access(src), "源已移走");
    });
});
