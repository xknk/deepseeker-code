/**
 * @file tool/registry/strings/gitStrings.ts
 * @description git_diff / git_status / git_log / git_commit（git.ts）的用户可见结果串双语词表
 *  （#15，2026-12-03）。范围公约：只收「结果/错误/审批 detail」上屏串；schema description（模型面）
 *  与 git stderr 原文透传保持原样。
 *  形态公约：表体 `satisfies LocaleTable`，取值器 `gitT()` 按调用时 currentLocale() 分发；键集一致性
 *  由 tests/i18n-parity.test.ts 钉死。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const GIT_STRINGS = {
    zh: {
        diffClean: "[Git Diff]：当前工作区代码极其纯净，未发现任何相比于最新 Commit 的物理改动。",
        diffSummaryTruncated: (omitted: number, head: number, tail: number) => `[Git Diff Summary | 变更行数较多，已省略中间约 ${omitted} 行，保留首 ${head} 行 + 末 ${tail} 行]`,
        diffHiddenMiddle: (omitted: number) => `\n\n[... ⚠️ 提示：Diff 改动过长，已自动隐藏中间 ${omitted} 行改动 ...]`,
        diffPerFileHint: "\n建议使用具体的文件路径参数 [path] 分文件精准核对差异。",
        diffNotARepo: "[Diff 失败]：当前工作区尚未初始化 Git 仓库，无法嗅探代码版本改动差异。",
        diffFail: (msg: string) => `读取代码差异失败: ${msg}`,
        statusClean: "[Git Status]：工作区干净，无任何未提交改动。",
        statusNotARepo: "[Git Status 失败]：当前工作区尚未初始化 Git 仓库。",
        statusFail: (msg: string) => `读取 Git 状态失败: ${msg}`,
        logEmpty: "[Git Log]：当前分支尚无任何提交记录。",
        logHeader: (limit: number) => `[Git Log | 最近 ${limit} 条]`,
        logNotARepo: "[Git Log 失败]：当前工作区尚未初始化 Git 仓库。",
        logFail: (msg: string) => `读取 Git 历史失败: ${msg}`,
        approvalCommit: (stageAll: boolean, message: string) => `申请 Git 提交${stageAll ? "（🔥 含 git add -A 暂存全部改动）" : "（仅提交已暂存改动）"}\n提交说明: ${message}`,
        commitNoSummary: "✅ [git_commit]：提交指令已执行，但未返回摘要（可能没有暂存的改动）。",
        commitDone: (summary: string) => `[git_commit 提交完成]\n${summary}`,
        commitNotARepo: "[Git Commit 失败]：当前工作区尚未初始化 Git 仓库。",
        commitNothingToCommit: "ℹ️ [git_commit]：没有可提交的改动（nothing to commit）。如需提交请先暂存（stage_all=true 或 git add）。",
        commitFail: (text: string) => `[git_commit 失败]：${text}`,
    },
    en: {
        diffClean: "[Git Diff]: the working tree is pristine — no physical changes against the latest commit.",
        diffSummaryTruncated: (omitted: number, head: number, tail: number) => `[Git Diff Summary | large change set: ~${omitted} middle lines omitted, showing first ${head} + last ${tail} lines]`,
        diffHiddenMiddle: (omitted: number) => `\n\n[... ⚠️ Note: diff is long; ${omitted} middle lines hidden ...]`,
        diffPerFileHint: "\nConsider passing a specific [path] to inspect differences file by file.",
        diffNotARepo: "[Diff failed]: the workspace has no git repository initialized; cannot diff against a commit.",
        diffFail: (msg: string) => `Failed to read diff: ${msg}`,
        statusClean: "[Git Status]: working tree clean — no uncommitted changes.",
        statusNotARepo: "[Git Status failed]: the workspace has no git repository initialized.",
        statusFail: (msg: string) => `Failed to read git status: ${msg}`,
        logEmpty: "[Git Log]: the current branch has no commits yet.",
        logHeader: (limit: number) => `[Git Log | last ${limit}]`,
        logNotARepo: "[Git Log failed]: the workspace has no git repository initialized.",
        logFail: (msg: string) => `Failed to read git history: ${msg}`,
        approvalCommit: (stageAll: boolean, message: string) => `Git commit request${stageAll ? " (🔥 includes git add -A staging all changes)" : " (committed changes only)"}\nMessage: ${message}`,
        commitNoSummary: "✅ [git_commit]: commit command executed but produced no summary (nothing staged?).",
        commitDone: (summary: string) => `[git_commit done]\n${summary}`,
        commitNotARepo: "[Git Commit failed]: the workspace has no git repository initialized.",
        commitNothingToCommit: "ℹ️ [git_commit]: nothing to commit. Stage changes first (stage_all=true or git add).",
        commitFail: (text: string) => `[git_commit failed]: ${text}`,
    },
} satisfies LocaleTable;

export const gitT = () => pickTable(GIT_STRINGS);
