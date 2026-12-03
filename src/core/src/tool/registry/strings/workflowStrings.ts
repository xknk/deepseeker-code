/**
 * @file tool/registry/strings/workflowStrings.ts
 * @description run_workflow（workflow.ts + workflowHelpers.ts）的用户可见结果串双语词表（#15，2026-12-03）。
 *  范围公约：只收「结果/错误/进度/终态汇总/审批与产物说明」这类上屏串；schema description 与
 *  buildPipelineTask（子 agent 任务前缀，模型面）保持中文不进词表。
 *  ★ 域内契约：abortedNotExecuted 同时是 includes 判断键（abortedCount 统计）——产出与判断必须同键同语言。
 *  ★ 跨域契约：worktree diff「无改动」标记产自 tool/worktree/manager.ts（词表键 tool/strings.ts wtNoDiff），
 *  workflow 侧 includes 判断引用同键（wtT().wtNoDiff），两语言自洽。
 *  形态公约：表体 `satisfies LocaleTable`，取值器 `wfT()` 按调用时 currentLocale() 分发；键集一致性由
 *  tests/i18n-parity.test.ts 钉死。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const WORKFLOW_STRINGS = {
    zh: {
        missingCtx: "[工作流]：run_workflow 缺少必须的智能体运行上下文。",
        worktreeNeedsParallel: "[工作流]：isolation=\"worktree\" 暂仅支持 parallel 模式（pipeline 串行无需隔离）。请改 mode=parallel 或 isolation=none。",
        depthExceeded: (max: number) => `[安全熔断]：已达到最大 Agent 嵌套深度（${max}层），无法派生工作流子 agent。请在本层级自行消化任务。`,
        // —— 启动回执 ——
        startedHeader: (mode: string, n: number, isolated: boolean) => `✅ 工作流已异步启动（mode=${mode}，共 ${n} 步${isolated ? "，每步独立 git worktree 隔离" : ""}）。`,
        startedHint: "全部步骤后台执行完毕后，一条终态汇总会自动送达本会话并唤醒你继续（中间态不回流）；期间无需等待——可继续派活 / 处理其他事务，无其他事务时简短告知用户即可收尾本轮。",
        labelPipeline: "流水线",
        labelParallel: "并行",
        progressLine: (modeLabel: string, done: number, total: number, label: string) => `${modeLabel}编排：${done}/${total} 完成（${label}）`,
        // —— worktree 隔离路径 ——
        wtCreateFail: (msg: string) => `[worktree 创建失败]：${msg}（worktree 隔离需要主工作区是 git 仓库）。该步骤未执行。`,
        wtCreateFailProgress: (done: number, total: number, label: string) => `并行编排：${done}/${total} worktree 创建失败（${label}）`,
        wtPatchExportFail: (label: string, msg: string) => `⚠️ [worktree] 步骤补丁导出失败（${label}，产物只剩分支保底）: ${msg}`,
        wtCommitMsg: (label: string) => `workflow 步骤产物快照（${label}）`,
        patchExportFailedNote: (keep: string) => `\n（⚠️ 补丁导出失败，该步改动只经保留分支 ${keep} 保全，可 checkout 取回）`,
        wtCleanupFail: (msg: string) => `⚠️ [worktree] 清理失败: ${msg}`,
        // —— 中止占位与统计（域内契约：产出与 includes 判断同键）——
        abortedNotExecuted: "（已中止，未执行）",
        abortProgress: "并行编排：检测到中止，已派生的子 agent 各自收尾",
        // —— 终态汇总 ——
        doneHeader: (mode: string, n: number) => `🤖 [工作流完成]（mode=${mode}，共 ${n} 步）`,
        statusLine: (label: string) => `状态：${label}`,
        statusErrorLine: "状态：error（编排异常）",
        summaryLabel: "汇总：",
        orchestrationError: (msg: string) => `⚠️ [工作流编排异常]：${msg}`,
        statusFinal: "final（全部步骤正常完成）",
        statusAborted: "aborted（全部步骤被中止）",
        statusError: "error（部分步骤失败/中止）",
        // —— helpers：入参校验 ——
        stepsMustBeArray: "[工作流] steps 必须是非空数组（至少 1 个步骤）。",
        stepsTooMany: (n: number, max: number) => `[工作流] 步骤数 ${n} 超过上限 ${max}（防失控派生烧 token）。请拆分为多次 run_workflow 调用，或精简步骤。`,
        taskMustBeString: (i: number) => `[工作流] steps[${i}].task 必须是非空字符串。`,
        stepFallbackLabel: (i: number) => `步骤${i}`,
        // —— helpers：终态汇总渲染 ——
        noResults: "（工作流无结果）",
        diffSection: (label: string, diff: string) => `\n\n📦 worktree 改动 diff 摘要（${label}）：\n----- diff -----\n${diff}\n----- end diff -----`,
        pipelineStageHead: (i: number) => `### 阶段 [${i}]`,
        pipelineTail: (n: number, output: string) => `\n\n**🔗 流水线最终产出（阶段 ${n}）：**\n${output}`,
        pipelineTitle: (n: number) => `## 🔗 工作流·流水线结果（${n} 阶段）`,
        allSuccess: "全部成功",
        nFailed: (n: number) => `${n} 个失败`,
        isoSuffix: "·worktree 隔离",
        parallelTitle: (n: number, summary: string, iso: string) => `## 🌐 工作流·并行结果（${n} 个子 agent，${summary}${iso}）`,
        artifactLine: (i: number, label: string, patchPath: string, branch: string) => `[${i}] ${label} → 补丁: ${patchPath}｜分支: ${branch}`,
        artifactsTitle: "📦 产物清单（本清单不受汇总截断，逐条完整可读）：",
        patchApplyHint: "应用补丁：git apply --3way <补丁路径>——基座漂移遇冲突时退出码 1、工作区留冲突标记，需人工处理；应用前相应文件不应有未提交改动。",
        keepBranchHint: "保留分支 7 天后启动期回收，期间可 checkout 对照。",
    },
    en: {
        missingCtx: "[workflow]: run_workflow is missing the required agent run context.",
        worktreeNeedsParallel: "[workflow]: isolation=\"worktree\" currently supports parallel mode only (serial pipeline needs no isolation). Use mode=parallel or isolation=none.",
        depthExceeded: (max: number) => `[Circuit breaker]: max agent nesting depth reached (${max} layers); cannot spawn workflow subagents. Handle the task at this level yourself.`,
        // —— start receipt ——
        startedHeader: (mode: string, n: number, isolated: boolean) => `✅ Workflow started asynchronously (mode=${mode}, ${n} steps${isolated ? ", each step in its own isolated git worktree" : ""}).`,
        startedHint: "After all steps finish in the background, a final summary is automatically delivered to this session and you will be woken to continue (intermediate state does not flow back); no need to wait — you may keep dispatching work / handle other business, and if there is none just briefly tell the user and end the turn.",
        labelPipeline: "pipeline",
        labelParallel: "parallel",
        progressLine: (modeLabel: string, done: number, total: number, label: string) => `${modeLabel} orchestration: ${done}/${total} done (${label})`,
        // —— worktree isolation path ——
        wtCreateFail: (msg: string) => `[worktree creation failed]: ${msg} (worktree isolation requires the main workspace to be a git repository). This step was not executed.`,
        wtCreateFailProgress: (done: number, total: number, label: string) => `parallel orchestration: ${done}/${total} worktree creations failed (${label})`,
        wtPatchExportFail: (label: string, msg: string) => `⚠️ [worktree] step patch export failed (${label}; output kept only on the fallback branch): ${msg}`,
        wtCommitMsg: (label: string) => `workflow step output snapshot (${label})`,
        patchExportFailedNote: (keep: string) => `\n(⚠️ patch export failed; this step's changes are preserved only on the kept branch ${keep} — checkout to retrieve)`,
        wtCleanupFail: (msg: string) => `⚠️ [worktree] cleanup failed: ${msg}`,
        // —— abort placeholder & count (in-domain contract: output and includes check share this key) ——
        abortedNotExecuted: "(aborted, not executed)",
        abortProgress: "parallel orchestration: abort detected; spawned subagents are wrapping up on their own",
        // —— final summary ——
        doneHeader: (mode: string, n: number) => `🤖 [workflow finished] (mode=${mode}, ${n} steps)`,
        statusLine: (label: string) => `Status: ${label}`,
        statusErrorLine: "Status: error (orchestration exception)",
        summaryLabel: "Summary:",
        orchestrationError: (msg: string) => `⚠️ [workflow orchestration error]: ${msg}`,
        statusFinal: "final (all steps completed normally)",
        statusAborted: "aborted (all steps were aborted)",
        statusError: "error (some steps failed/aborted)",
        // —— helpers: args validation ——
        stepsMustBeArray: "[workflow] steps must be a non-empty array (at least 1 step).",
        stepsTooMany: (n: number, max: number) => `[workflow] step count ${n} exceeds the cap of ${max} (guards against runaway spawning burning tokens). Split into multiple run_workflow calls, or trim the steps.`,
        taskMustBeString: (i: number) => `[workflow] steps[${i}].task must be a non-empty string.`,
        stepFallbackLabel: (i: number) => `step ${i}`,
        // —— helpers: final summary rendering ——
        noResults: "(workflow produced no results)",
        diffSection: (label: string, diff: string) => `\n\n📦 worktree changes diff summary (${label}):\n----- diff -----\n${diff}\n----- end diff -----`,
        pipelineStageHead: (i: number) => `### Stage [${i}]`,
        pipelineTail: (n: number, output: string) => `\n\n**🔗 Pipeline final output (stage ${n}):**\n${output}`,
        pipelineTitle: (n: number) => `## 🔗 Workflow — pipeline results (${n} stages)`,
        allSuccess: "all succeeded",
        nFailed: (n: number) => `${n} failed`,
        isoSuffix: " · worktree isolation",
        parallelTitle: (n: number, summary: string, iso: string) => `## 🌐 Workflow — parallel results (${n} subagents, ${summary}${iso})`,
        artifactLine: (i: number, label: string, patchPath: string, branch: string) => `[${i}] ${label} → patch: ${patchPath} | branch: ${branch}`,
        artifactsTitle: "📦 Artifact list (not subject to summary truncation; each item fully readable):",
        patchApplyHint: "Apply a patch: git apply --3way <patch-path> — on base drift it exits 1 leaving conflict markers for manual handling; the affected files should have no uncommitted changes before applying.",
        keepBranchHint: "Kept branches are recycled at startup after 7 days; checkout them in the meantime for comparison.",
    },
} satisfies LocaleTable;

export const wfT = () => pickTable(WORKFLOW_STRINGS);
