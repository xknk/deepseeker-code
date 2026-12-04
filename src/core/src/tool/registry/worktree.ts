/**
 * @file tool/registry/worktree.ts
 * @description 独立 worktree 工具集（P2-13）：让模型主动把会话切换进 git worktree 工作、再切回。
 *
 *  与 run_workflow 的 isolation:"worktree" 区别：后者是「单次 subagent 作用域」（整个 subagent 包在一个
 *  runWithWorkspaceRoot 内，结束即 remove）；本工具集是「会话作用域」——enter 后跨轮次/跨工具持久，
 *  经 per-session 注册表（sessionRegistry）+ 外裹 session ALS（chatProcessing）+ getActiveCwd/getActiveWorkspaceRoot
 *  优先级查询实现：enter 后所有文件操作 / run_command / 路径解析自动落到 worktree，exit 后回主仓。
 *
 *  清理：模型显式 exit_worktree；启动期 sweepOrphanedWorktrees 回收崩溃孤儿；进程退出 dispose 清全部。
 *  worktree 落仓外 tmpdir（见 manager.ts），不污染项目目录；改动在临时分支上，需 commit/merge 才能回主仓。
 */
import { toolFailure, CustomTool, ToolSafetyLevel, ToolContext } from "../type.ts";
import { createWorktree, removeWorktree, harvestDiff, isNotARepoError } from "../worktree/manager.ts";
import { worktreeT } from "./strings/worktreeStrings.ts";   // ★ #15 屏显串双语（2026-12-03）
import { toolT } from "../strings.ts";
import {
    setSessionWorktree,
    getSessionWorktree,
    clearSessionWorktree,
} from "../worktree/sessionRegistry.ts";

export const worktreeTools: CustomTool[] = [
    {
        type: "function",
        function: {
            name: "enter_worktree",
            description: "把当前会话切换进一个新的 git worktree（基于主仓当前 HEAD 的临时分支）。切换后，本会话后续所有文件读写、run_command、路径解析都落在该 worktree 内（与主工作区隔离），便于做实验性改动而不污染主仓。改动需后续 commit/merge 才能并回主仓。仅主工作区是 git 仓库时可用。",
            parameters: {
                type: "object",
                properties: {
                    reason: { type: "string", description: "为何要进入 worktree（简述任务，便于审批展示与溯源）" },
                },
                required: ["reason"],
            },
            safetyLevel: ToolSafetyLevel.DANGER,
            isSync: true,
            requireApproval: (args: any) =>
                worktreeT().approvalEnter(args?.reason ?? worktreeT().reasonNotProvided),
            async execute(args: any, ctx?: ToolContext) {
                const sessionId = ctx?.sessionId;
                if (!sessionId) return toolFailure(worktreeT().missingSession("enter_worktree"));
                if (getSessionWorktree(sessionId)) {
                    return worktreeT().alreadyInWorktree(getSessionWorktree(sessionId)?.path ?? "");
                }
                let wt;
                try {
                    // stepId 用 "session" 稳定命名（区别于 run_workflow 的数字 stepId），一个 session 同一时刻只一个
                    wt = await createWorktree(sessionId, "session");
                } catch (e: any) {
                    if (isNotARepoError(e)) return toolFailure(worktreeT().notARepo);
                    return toolFailure(worktreeT().createFail(e?.message ?? String(e)));
                }
                setSessionWorktree(sessionId, wt);
                const t = worktreeT();
                return [
                    t.enterOkHead,
                    t.enterPath(wt.path),
                    t.enterBranch(wt.branch, wt.baseSha.slice(0, 8)),
                    t.enterLifecycleNote,
                ].join("\n");
            },
        },
    },
    {
        type: "function",
        function: {
            name: "exit_worktree",
            description: "退出当前会话的 worktree 并删除它（临时分支一并删除）。退出后会话工作区回到主仓。⚠️ 未提交的改动会随删除丢失；已提交但未合并回主仓的改动也会变成不可达对象——如需保留，先合并回主仓再退出。",
            parameters: {
                type: "object",
                properties: {
                    keep_changes: { type: "boolean", description: "已无用：本工具总是删除 worktree。如需保留改动，请先合并回主仓。" },
                },
            },
            safetyLevel: ToolSafetyLevel.DANGER,
            isSync: true,
            requireApproval: (args: any) =>
                worktreeT().approvalExit,
            async execute(_args: any, ctx?: ToolContext) {
                const sessionId = ctx?.sessionId;
                if (!sessionId) return toolFailure(worktreeT().missingSession("exit_worktree"));
                const wt = clearSessionWorktree(sessionId);
                if (!wt) return worktreeT().notInWorktree;
                // 删除前收割 diff 快照（让模型/用户知道丢弃了什么；best-effort，失败不阻断清理）
                const diff = await harvestDiff(wt).catch(() => "");
                await removeWorktree(wt).catch(() => { });
                // ★ 空态标记与 harvestDiff 同词表（toolT().wtNoDiff），语言耦合勿写死
                const diffNote = diff && !diff.includes(toolT().wtNoDiff)
                    ? worktreeT().dirtyDiffNote(diff)
                    : "";
                return worktreeT().exitOk(wt.branch) + diffNote;
            },
        },
    },
    {
        type: "function",
        function: {
            name: "worktree_status",
            description: "查询当前会话是否在 worktree 内及其状态（路径/分支/基座）。进入前或想确认当前工作区时调用。",
            parameters: { type: "object", properties: {} },
            safetyLevel: ToolSafetyLevel.SAFE,
            isSync: true,
            async execute(_args: any, ctx?: ToolContext) {
                const sessionId = ctx?.sessionId;
                if (!sessionId) return worktreeT().statusNoSession;
                const wt = getSessionWorktree(sessionId);
                if (!wt) return worktreeT().statusMainRepo;
                return worktreeT().statusInWorktree(wt.path, wt.branch, wt.baseSha.slice(0, 8));
            },
        },
    },
];
