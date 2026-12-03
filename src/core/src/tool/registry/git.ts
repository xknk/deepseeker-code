/**
 * @file tool/registry/git.ts
 * @description Git 类工具集：把高频 git 操作包成专用工具，避免只读操作也走 DANGER 级 run_command 触发审批。
 *  - get_git_diff（SAFE，纯读，工作区改动差异，带截断保护）
 *  - git_status（SAFE，纯读，工作区状态 + 分支）
 *  - git_log（SAFE，纯读，提交历史）
 *  - git_commit（MUTATION，提交暂存区；可选 stage_all 一并 git add -A）
 *  设计：统一用 execFile（不走 shell，天然防注入）+ getActiveWorkspaceRoot() 锚定 + 非 git 仓库兜底。
 */
import { toolFailure, CustomTool, ToolSafetyLevel } from "../type.ts";
import { getActiveWorkspaceRoot, resolveSafePath } from "../guard.ts";
import { execFileSmart } from "@/common/index.ts";
import { gitT } from "./strings/gitStrings.ts";   // ★ #15 屏显串双语（2026-12-03）：结果/审批串查词表，description 与 git stderr 透传保持原样

/** 统一 git 执行入口：锚定工作区根，限制缓冲，返回 { stdout, stderr }。 */
function runGit(args: string[], maxBuffer = 1024 * 1024 * 15) {
    return execFileSmart("git", args, { cwd: getActiveWorkspaceRoot(), maxBuffer });
}

/** 判定是否「非 git 仓库」错误（兼容大小写与 stderr/message 两种来源）。 */
function isNotARepoError(e: any): boolean {
    const text = `${e?.message || ""} ${e?.stderr || ""}`.toLowerCase();
    return text.includes("not a git repository");
}

export const gitTools: CustomTool[] = [
    {
        type: "function",
        function: {
            name: "get_git_diff",
            planAllowed: true,
            description: "获取当前工作区中所有相比于 Git 暂存区/最近一次提交的未提交代码改动（红绿色 Diff 差异）。适合在修改代码后、或运行测试前，自主走查修改是否精准无低级错误。★ 只读安全，可与其它只读工具在同一条消息里并行调用。",
            parameters: {
                type: "object",
                properties: {
                    path: { type: "string", description: "指定查看某个文件的 diff 差异（可选，默认查看全工作区改动）" }
                }
            },
            safetyLevel: ToolSafetyLevel.SAFE, // 纯读操作，安全级别高
            isSync: true,
            async execute(args: { path?: string }) {
                try {
                    const diffArgs = ["diff", "HEAD", "--no-color"];
                    if (args.path) diffArgs.push("--", resolveSafePath(args.path)); // ★ 统一过 resolveSafePath（拒越界 / ..），与其他 fs 工具口径一致

                    // ★ maxBuffer 超限降级：大仓库全量 diff 常超 maxBuffer，Node 在 error.stdout 附已读取的
                    //   截断内容——捕获后走下方的头尾截断，而非整体丢失（catch 只判 isNotARepoError）。
                    let stdout: string;
                    try {
                        ({ stdout } = await runGit(diffArgs));
                    } catch (e: any) {
                        if (e?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && typeof e.stdout === "string") stdout = e.stdout;
                        else throw e;
                    }
                    if (!stdout.trim()) {
                        return gitT().diffClean;
                    }

                    // 拦截机制：防止 Diff 文本过长撑爆大模型上下文（去中间留头尾，与 truncateToolResult 同口径）。
                    // 旧实现只留头部 120 行，多文件改动时排在后面的文件 diff 会被整段丢失；改为头尾各留一半。
                    const HEAD = 60, TAIL = 60;
                    const maxDiffLines = HEAD + TAIL; // 120
                    const lines = stdout.split("\n");
                    if (lines.length > maxDiffLines) {
                        const omitted = lines.length - maxDiffLines;
                        return [
                            gitT().diffSummaryTruncated(omitted, HEAD, TAIL),
                            lines.slice(0, HEAD).join("\n"),
                            gitT().diffHiddenMiddle(omitted),
                            lines.slice(-TAIL).join("\n"),
                            gitT().diffPerFileHint
                        ].join("\n");
                    }
                    return `[Current Code Changes (Git Diff)]\n${stdout}`;
                } catch (error: any) {
                    if (isNotARepoError(error)) {
                        return toolFailure(gitT().diffNotARepo);
                    }
                    return toolFailure(gitT().diffFail(error.message));
                }
            }
        }
    },
    {
        type: "function",
        function: {
            name: "git_status",
            planAllowed: true,
            description: "查看当前 Git 工作区状态（当前分支、与远端的领先/落后、以及改动/暂存/未跟踪文件的精简清单）。纯读，免审批，用于替代走 run_command 跑 git status 的繁琐。★ 可与其它只读工具在同一条消息里并行调用。",
            parameters: {
                type: "object",
                properties: {}
            },
            safetyLevel: ToolSafetyLevel.SAFE,
            isSync: true,
            async execute() {
                try {
                    // -sb：short + branch，首行给出分支与远端领先/落后，后续每行一个文件状态
                    const { stdout } = await runGit(["status", "-sb", "--no-column"]);
                    if (!stdout.trim()) {
                        return gitT().statusClean;
                    }
                    return `[Git Status | ${getActiveWorkspaceRoot()}]\n${stdout.trim()}`;
                } catch (error: any) {
                    if (isNotARepoError(error)) {
                        return toolFailure(gitT().statusNotARepo);
                    }
                    return toolFailure(gitT().statusFail(error.message));
                }
            }
        }
    },
    {
        type: "function",
        function: {
            name: "git_log",
            planAllowed: true,
            description: "查看当前分支的最近若干条提交历史（短哈希 + 日期 + 提交说明）。纯读，免审批。用于了解项目演进、定位某次改动或确认提交是否成功。★ 可与其它只读工具在同一条消息里并行调用。",
            parameters: {
                type: "object",
                properties: {
                    limit: { type: "number", description: "返回的最近提交条数（默认 20，最大 100）" }
                }
            },
            safetyLevel: ToolSafetyLevel.SAFE,
            isSync: true,
            async execute(args: { limit?: number }) {
                try {
                    const limit = Math.max(1, Math.min(args.limit ?? 20, 100));
                    const { stdout } = await runGit([
                        "log", `-n`, String(limit),
                        `--pretty=format:%h | %ad | %s`,
                        `--date=short`,
                        `--no-decorate`
                    ]);
                    if (!stdout.trim()) {
                        return gitT().logEmpty;
                    }
                    return `${gitT().logHeader(limit)}
${stdout.trim()}`;
                } catch (error: any) {
                    if (isNotARepoError(error)) {
                        return toolFailure(gitT().logNotARepo);
                    }
                    return toolFailure(gitT().logFail(error.message));
                }
            }
        }
    },
    {
        type: "function",
        function: {
            name: "git_commit",
            // ★ #8a：分类器仅 /auto 激进档纳入（不可 undo，显式 opt-in）
            autoApproval: 'aggressive',
            description: "将当前暂存区的改动提交为一次新的 Git commit。可选 stage_all=true 一并执行 git add -A（暂存全部改动含新增/删除）后再提交。注意：不会自动 push。",
            parameters: {
                type: "object",
                properties: {
                    message: { type: "string", description: "本次提交的说明信息（commit message）" },
                    stage_all: { type: "boolean", description: "是否在提交前执行 git add -A 暂存全部改动（默认 false，仅提交已暂存内容）" }
                },
                required: ["message"]
            },
            safetyLevel: ToolSafetyLevel.MUTATION,
            isSync: true,
            requireApproval: (args: { message: string; stage_all?: boolean }) =>
                gitT().approvalCommit(!!args.stage_all, args.message),
            async execute(args: { message: string; stage_all?: boolean }) {
                try {
                    if (args.stage_all) {
                        await runGit(["add", "-A"]);
                    }
                    // git commit 的摘要输出在 stderr（如 "[main abc1234] msg, 2 files changed"）
                    const { stdout, stderr } = await runGit(["commit", "-m", args.message]);
                    const summary = `${stdout}${stderr}`.trim();
                    if (!summary) {
                        return gitT().commitNoSummary;
                    }
                    return gitT().commitDone(summary);
                } catch (error: any) {
                    if (isNotARepoError(error)) {
                        return toolFailure(gitT().commitNotARepo);
                    }
                    const text = `${error?.stderr || error?.message || ""}`;
                    // nothing to commit 时 git 以非零码退出，给出友好提示
                    if (text.toLowerCase().includes("nothing to commit")) {
                        return gitT().commitNothingToCommit;
                    }
                    return toolFailure(gitT().commitFail(text.trim()));
                }
            }
        }
    }
];
