/**
 * @file tests/allow-rule-path-hardgate.test.ts
 * @description 评审修复施工单 A3（2026-11-23）守门：allow 规则路径归一化 + 文件类敏感清单硬闸。
 *  ★ 2026-12-25 拍板分档（用户真机「.env.development 不能改」反馈）：无人值守档（permissionMode='auto'）
 *  维持 A3 无条件硬拒；default（人在场）档降为【强制人工审批】——sensitivePinned 闩锁钉死 allow 规则/
 *  分类器快路径都不可顶掉，批准=仅本次。本文件钉两档语义：
 *
 *  无人值守档（原五场景语义收敛）：命中即拒（清单拦截文案），与 allow 规则无关；
 *  default 档：审批【必须被请求】（meta.cause='sensitive-file'）——重点回归「规则命中敏感路径」形态
 *  （rule edit_file(src/*) + edit_file('src/.env')：无 pin 时 allow 规则直接放行=静默改写，即 11-23 实锤洞）；
 *  批准路径（在场地可批）：stub 返回 allow-once → 编辑执行成功；拒绝路径 → 文件零改写；
 *  对照：非敏感路径 + allow 规则 → 未询问直达（正常工作流不误伤）。
 *
 *  沙盒惯例：dataDir / WORKSPACE_ROOT 先于动态 import 设置（与 tool-declaration-drift.test.ts 同坑）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const SANDBOX = await fs.mkdtemp(path.join(os.tmpdir(), "dsc-a3-hardgate-"));
process.env.DEEPSEEKER_CODE_DATA_DIR = SANDBOX;
process.env.WORKSPACE_ROOT = SANDBOX;

// ★ 全部走 "@/" 别名导入：与 core 内部代码同 specifier → 同一模块实例（tsx 双实例坑）。
const { addPermissionRule, clearSessionPermissionRules } = await import("@/tool/permissions.ts");
const { processToolCall } = await import("@/agent/toolExecution.ts");
const { fsTools } = await import("@/tool/registry/fs.ts");
const { runWithWorkspaceRoot } = await import("@/tool/guard.ts");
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

const editFileTool = fsTools.find((t: any) => t.function.name === "edit_file")!;
const moveFileTool = fsTools.find((t: any) => t.function.name === "move_file")!;
assert.ok(editFileTool && moveFileTool, "edit_file / move_file 工具应存在");

// 防御性注入假 provider（全场景走硬闸/规则/审批确定性分支，分类器不应触达真实 API）。
setActiveProvider(riskyProvider);

/** 审批记录器：default 档场景用——记录每次 ctx.requestApproval 的 meta（cause 断言用），
 *  决策由用例给（'deny'=用户拒绝 / 'allow-once'=用户批准）。 */
const mkRecorder = (decision: "deny" | "allow-once") => {
    const approvals: Array<{ toolName: string; cause?: string }> = [];
    const requestApproval = async (_detail: string, meta: { toolName: string; cause?: string }) => {
        approvals.push({ toolName: meta.toolName, cause: meta.cause });
        return decision;
    };
    return { approvals, requestApproval };
};

const mkCtx = (rawTools: any[], opts?: { mode?: "auto" | "default"; recorder?: ReturnType<typeof mkRecorder> }): any => ({
    sessionId: "sess-a3-e2e", cwd: SANDBOX, depth: 0, round: 1, startTime: performance.now(),
    llmDecisionSource: "llm", signal: undefined, rawTools, events: async () => { },
    permissionMode: opts?.mode === "auto" ? "auto" : undefined, planMode: false,
    onUIEvent: undefined, requestApproval: opts?.recorder?.requestApproval, requestQuestion: undefined, ideAction: undefined,
    keepRecentUnits: 5, compactRatio: 0.72, modelWindow: 250000, parentSystemPrompt: "",
    contextTokensEst: undefined, readTracker: undefined, reportCost: undefined, toolCostSink: undefined,
    onAuxUsage: undefined, planWriteRejections: undefined, budgetCheck: undefined, batchBudgetChars: undefined,
});

const callEdit = (id: string, filePath: string, opts?: Parameters<typeof mkCtx>[1]) => runWithWorkspaceRoot(SANDBOX, () => processToolCall(
    { id, type: "function", function: { name: "edit_file", arguments: JSON.stringify({ path: filePath, old_str: "alpha", new_str: "beta" }) } },
    mkCtx([editFileTool], opts),
));
const callMove = (id: string, source: string, destination: string, opts?: Parameters<typeof mkCtx>[1]) => runWithWorkspaceRoot(SANDBOX, () => processToolCall(
    { id, type: "function", function: { name: "move_file", arguments: JSON.stringify({ source, destination }) } },
    mkCtx([moveFileTool], opts),
));
const callEditRaw = (id: string, rawArgs: string, opts?: Parameters<typeof mkCtx>[1]) => runWithWorkspaceRoot(SANDBOX, () => processToolCall(
    { id, type: "function", function: { name: "edit_file", arguments: rawArgs } },
    mkCtx([editFileTool], opts),
));

/** 场景夹具：src/a.ts（含 alpha）、src/.env 与 .env（各含 ENV_SECRET=1）。 */
const seedWorkspace = async (): Promise<void> => {
    await fs.mkdir(path.join(SANDBOX, "src"), { recursive: true });
    await fs.writeFile(path.join(SANDBOX, "src", "a.ts"), "alpha\n", "utf-8");
    await fs.writeFile(path.join(SANDBOX, ".env"), "ENV_SECRET=1\n", "utf-8");
    await fs.writeFile(path.join(SANDBOX, "src", ".env"), "ENV_SECRET=2\n", "utf-8");
};
const envContent = async (p: string): Promise<string> => fs.readFile(path.join(SANDBOX, p), "utf-8");

describe("敏感文件硬闸分档（2026-12-25：无人值守硬拒 / default 强制人工 + 闩锁）", () => {
    it("夹具就位（无规则态）", async () => {
        await seedWorkspace();
    });

    // —— 无人值守档：原 A3 硬拒语义不放宽 ——
    it("auto 档：edit_file('.env') → 清单硬拒（与 allow 规则无关的原语义）", async () => {
        const out = await callEdit("sf_auto1", ".env", { mode: "auto" });
        assert.equal(out.ok, false, "被拒");
        assert.match(out.resultForModel, /清单拦截/, "A3 硬拒文案");
        assert.equal(await envContent(".env"), "ENV_SECRET=1\n", ".env 未被改写");
    });

    it("auto 档：move_file('.env' → 'notes/env.txt') → 清单硬拒（未改名）", async () => {
        const out = await callMove("sf_auto2", ".env", "notes/env.txt", { mode: "auto" });
        assert.equal(out.ok, false, "被拒");
        assert.match(out.resultForModel, /清单拦截/, "A3 硬拒文案");
        await assert.rejects(fs.access(path.join(SANDBOX, "notes", "env.txt")), "目标文件不得存在");
    });

    // —— default 档（人在场）：强制人工审批 + 闩锁 ——
    it("default 档：无规则 + edit_file('src/../.env') → 审批被请求（cause=sensitive-file）→ 拒绝后未改写", async () => {
        const rec = mkRecorder("deny");
        const out = await callEdit("sf_d1", "src/../.env", { mode: "default", recorder: rec });
        assert.equal(out.ok, false, "用户拒绝 → 拒绝回灌");
        assert.equal(rec.approvals.length, 1, "审批恰被请求一次");
        assert.equal(rec.approvals[0].cause, "sensitive-file", "审批 cause=sensitive-file");
        assert.equal(await envContent(".env"), "ENV_SECRET=1\n", ".env 未被改写");
    });

    it("规则就位：edit_file(src/*) 与 move_file(*)（后者为手写对抗配置——生成侧永不产通配 move 规则）", async () => {
        assert.equal(await addPermissionRule("global", "allow", "edit_file(src/*)"), true);
        assert.equal(await addPermissionRule("global", "allow", "move_file(*)"), true);
    });

    it("★ 闩锁主场景：default 档 + rule edit_file(src/*) + edit_file('src/.env') → 规则命中也必须弹审批（无 pin 时这里是静默改写=11-23 实锤洞）", async () => {
        const rec = mkRecorder("deny");
        const out = await callEdit("sf_pin1", "src/.env", { mode: "default", recorder: rec });
        assert.equal(out.ok, false, "用户拒绝 → 拒绝回灌");
        assert.equal(rec.approvals.length, 1, "allow 规则命中了 src/.env——审批仍必须被请求（sensitivePinned 顶掉 allow 快路径）");
        assert.equal(rec.approvals[0].cause, "sensitive-file", "cause=sensitive-file");
        assert.equal(await envContent("src/.env"), "ENV_SECRET=2\n", "src/.env 未被改写");
    });

    it("default 档 + rule move_file(*) + move_file('.env' → 'notes/env.txt') → 洗白洞仍堵（审批先于执行）", async () => {
        const rec = mkRecorder("deny");
        const out = await callMove("sf_pin2", ".env", "notes/env.txt", { mode: "default", recorder: rec });
        assert.equal(out.ok, false, "用户拒绝 → 拒绝回灌");
        assert.equal(rec.approvals.length, 1, "通配规则命中也必须先过审批");
        await assert.rejects(fs.access(path.join(SANDBOX, "notes", "env.txt")), "洗白目标不得存在");
        assert.equal(await envContent(".env"), "ENV_SECRET=1\n", ".env 未被移走");
    });

    it("default 档 + 批准（allow-once）→ .env 编辑执行成功（在场地可批——12-25 拍板的恢复项）", async () => {
        const rec = mkRecorder("allow-once");
        // .env 内容不含 alpha，用贴内容的 old_str/new_str（编辑语义真实走通）
        const out = await callEditRaw("sf_ok", JSON.stringify({ path: ".env", old_str: "ENV_SECRET=1", new_str: "ENV_SECRET=1\nDEBUG=1" }), { mode: "default", recorder: rec });
        assert.equal(out.ok, true, "用户批准 → 执行");
        assert.equal(rec.approvals.length, 1, "审批恰一次");
        assert.match(await envContent(".env"), /DEBUG=1/, "编辑已生效");
        // 收尾恢复夹具（后续用例若再读 .env 不受本次改写影响）
        await fs.writeFile(path.join(SANDBOX, ".env"), "ENV_SECRET=1\n", "utf-8");
    });

    it("对照：default 档 + rule edit_file(src/*) + edit_file('src/a.ts') → 未询问直达（正常工作流不误伤）", async () => {
        const rec = mkRecorder("deny");
        const out = await callEdit("sf_ctl", "src/a.ts", { mode: "default", recorder: rec });
        assert.equal(rec.approvals.length, 0, "allow 规则命中且非敏感 → 零审批");
        assert.equal(out.ok, true, "执行成功");
        assert.equal(await envContent(path.join("src", "a.ts")), "beta\n", "编辑已生效");
    });

    it("清理会话桶（防跨文件残留）", () => {
        clearSessionPermissionRules("sess-a3-e2e");
    });
});

// —— runAutoCheck 清单判定分档（单元级）——
describe("runAutoCheck 敏感清单分档（default ask / auto deny）", async () => {
    const { runAutoCheck } = await import("@/tool/autoPermission.ts");
    const { ToolSafetyLevel } = await import("@/tool/type.ts");
    const decl = { autoApproval: "file" as const, pathArgs: ["path"], primaryArg: "path", safetyLevel: ToolSafetyLevel.MUTATION, triggersUndo: "overwrite" as const };
    const ctx: any = { cwd: SANDBOX, sessionId: "sess-a3-e2e", emitProgress: undefined, abortSignal: undefined, onAuxUsage: undefined };

    it("default（aggressive=false）：清单命中 → 'ask'（转人工，非硬拒）", async () => {
        const v = await runAutoCheck("edit_file", { path: ".env" }, ctx, false, decl);
        assert.equal(v, "ask");
    });
    it("auto（aggressive=true）：清单命中 → 'deny'（无人值守硬拒不放宽）", async () => {
        const v = await runAutoCheck("edit_file", { path: ".env" }, ctx, true, decl);
        assert.equal(v, "deny");
    });
    it("default：非敏感路径 + 有 undo 兜底 → 'allow'（快路径不回归）", async () => {
        const v = await runAutoCheck("edit_file", { path: "src/a.ts" }, ctx, false, decl);
        assert.equal(v, "allow");
    });
});

// callEditRaw 供后续形态扩展（当前场景经 JSON.stringify 构造已覆盖；保留占位防未用告警）
void callEditRaw;
