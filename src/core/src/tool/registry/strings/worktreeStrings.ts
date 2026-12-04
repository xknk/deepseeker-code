/**
 * @file tool/registry/strings/worktreeStrings.ts
 * @description enter_worktree / exit_worktree / worktree_status（worktree.ts）的用户可见结果串
 *  双语词表（#15，2026-12-03）。范围与形态公约见 strings/fsStrings.ts 头注。
 *  ★ 空态 diff 判定：harvestDiff 的空态标记来自 toolT().wtNoDiff（tool/strings.ts 单一真相源），
 *  worktree.ts 侧用同词表比对，勿写死任一语言字面量。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const WORKTREE_STRINGS = {
    zh: {
        approvalEnter: (reason: string) => `⚠️【进入 worktree 审批】\n原因：${reason}\n（将创建临时分支的 git worktree 并把会话工作区切换过去；改动隔离，需 commit/merge 才能并回主仓）`,
        reasonNotProvided: "(未提供)",
        missingSession: (tool: string) => `[${tool}] 缺少会话上下文（sessionId）。`,
        alreadyInWorktree: (path: string) => `⚠️ 当前会话已在 worktree 内（${path}）。请先 exit_worktree 再重新进入，避免泄漏。`,
        notARepo: "[enter_worktree] 主工作区不是 git 仓库，无法创建 worktree。",
        createFail: (msg: string) => `[enter_worktree] 创建 worktree 失败：${msg}`,
        enterOkHead: `✅ 已进入 worktree。`,
        enterPath: (path: string) => `路径：${path}`,
        enterBranch: (branch: string, sha: string) => `分支：${branch}（基座 HEAD ${sha}）`,
        enterLifecycleNote: `本会话后续的文件操作 / run_command 已自动落到此 worktree。若改动需要保留：先把分支合并回主仓（或打补丁带走），再 exit_worktree 退出——直接退出会连同分支一起删除，未合并的提交会变成不可达对象。`,
        approvalExit: `⚠️【退出 worktree 审批】\n（将删除当前 worktree 及其临时分支；未提交改动会丢失，未合并的提交会变成不可达对象。如需保留请先合并回主仓。）`,
        notInWorktree: "ℹ️ 当前会话不在任何 worktree 内（无需退出）。",
        dirtyDiffNote: (diff: string) => `\n\n⚠️ 该 worktree 有未提交改动（已随删除丢失，摘要如下）：\n${diff.slice(0, 1500)}`,
        exitOk: (branch: string) => `✅ 已退出并删除 worktree（分支 ${branch}）。会话工作区已回到主仓。`,
        statusNoSession: "（无会话上下文）",
        statusMainRepo: "当前会话不在 worktree 内（工作区为主仓）。",
        statusInWorktree: (path: string, branch: string, sha: string) => `当前会话在 worktree 内：\n- 路径：${path}\n- 分支：${branch}\n- 基座 HEAD：${sha}`,
    },
    en: {
        approvalEnter: (reason: string) => `⚠️ [Enter worktree approval]\nReason: ${reason}\n(Creates a git worktree on a temporary branch and switches the session workspace to it; changes are isolated — commit/merge them back into the main repo to keep them)`,
        reasonNotProvided: "(not provided)",
        missingSession: (tool: string) => `[${tool}] missing session context (sessionId).`,
        alreadyInWorktree: (path: string) => `⚠️ This session is already inside a worktree (${path}). Exit with exit_worktree before re-entering to avoid leaks.`,
        notARepo: "[enter_worktree] the main workspace is not a git repository; cannot create a worktree.",
        createFail: (msg: string) => `[enter_worktree] failed to create worktree: ${msg}`,
        enterOkHead: `✅ Entered worktree.`,
        enterPath: (path: string) => `Path: ${path}`,
        enterBranch: (branch: string, sha: string) => `Branch: ${branch} (base HEAD ${sha})`,
        enterLifecycleNote: `Subsequent file operations / run_command in this session land in this worktree automatically. To keep the changes: merge the branch back into the main repo (or take a patch away) first, then exit via exit_worktree — exiting directly deletes the branch along with the worktree, and unmerged commits become unreachable objects.`,
        approvalExit: `⚠️ [Exit worktree approval]\n(The current worktree and its temporary branch will be deleted; uncommitted changes are lost, and unmerged commits become unreachable objects. Merge back into the main repo first if you need them.)`,
        notInWorktree: "ℹ️ This session is not inside any worktree (nothing to exit).",
        dirtyDiffNote: (diff: string) => `\n\n⚠️ The worktree had uncommitted changes (lost with the deletion; summary below):\n${diff.slice(0, 1500)}`,
        exitOk: (branch: string) => `✅ Exited and removed the worktree (branch ${branch}). The session workspace is back on the main repo.`,
        statusNoSession: "(no session context)",
        statusMainRepo: "This session is not inside a worktree (workspace is the main repo).",
        statusInWorktree: (path: string, branch: string, sha: string) => `This session is inside a worktree:\n- Path: ${path}\n- Branch: ${branch}\n- Base HEAD: ${sha}`,
    },
} satisfies LocaleTable;

export const worktreeT = () => pickTable(WORKTREE_STRINGS);
