
import { toolFailure, type ToolExecuteResult } from "@/tool/type.ts";
import { wfT } from "./strings/workflowStrings.ts";   // ★ #15 屏显串双语（2026-12-03）：校验/汇总串查词表：buildPipelineTask 模型面保持中文
import { toolT } from "../strings.ts";   // 跨域契约：diff “无改动”标记同键（tool/strings.ts wtNoDiff）

/**
 * @file tool/registry/workflowHelpers.ts
 * @description run_workflow 的纯逻辑层：参数校验 / 标签 / 流水线上下文拼接 / 结果聚合格式化。
 *
 *  独立成模块的原因：这些函数零 agent 依赖（不引入 runSubagent / runAgent / tool/index），
 *  从而【不进入 tool/index → workflow → subagent → runAgent → tool/index 的模块循环】。
 *  若合并在 workflow.ts 内，单测直接 import workflow.ts 会成为模块图入口，触发该循环并在
 *  tool/index 顶层 `const x = createWorkflowTools(...)` 处命中 TDZ（createWorkflowTools 未初始化）。
 *  抽离后单测 import 本模块即可，纯函数可直接断言。
 */

/** 单个工作流步骤（模型入参）。 */
export type WorkflowStep = {
    task: string;
    name?: string;
    role?: string;
    /** 调用级模型覆盖（CC 多模型对齐方案 B，2026-12-18）：优先级同 spawn_agent——本参数 > manifest.model > env > 继承父模型。 */
    model?: string;
    key?: string;
};

/** 单步产物（worktree 隔离模式，卡 2）：补丁绝对路径 + 保留分支名。 */
export type StepArtifact = {
    /** 补丁文件绝对路径（dataDir/worktree-artifacts/<项目桶>/<会话>/ 下，含新文件与二进制改动）。 */
    patchPath: string;
    /** 保留分支名（dsc-keep-* 前缀，7 天后启动期回收）。 */
    branch: string;
};

/** 内部归一化后的单步结果（已截断 + 带标签，供聚合格式化）。 */
export type StepOutcome = {
    ok: boolean;
    output: string;
    label: string;
    /** worktree 隔离模式下，该子 agent 在其独立 worktree 的改动 diff 首尾摘要（供父 agent/用户速览）。 */
    diff?: string;
    /** 卡 2：worktree 隔离模式下保全下来的产物（改动非空时才有）。 */
    artifact?: StepArtifact;
};

/** 参数校验：非法返回结构化失败（#8b：经 run_workflow execute 直返执行层），合法返回 null（纯函数，可单测）。 */
export const validateWorkflowArgs = (args: any, maxSteps: number): ToolExecuteResult | null => {
    const steps = args?.steps;
    if (!Array.isArray(steps) || steps.length === 0) {
        return toolFailure(wfT().stepsMustBeArray);
    }
    if (steps.length > maxSteps) {
        return toolFailure(wfT().stepsTooMany(steps.length, maxSteps));
    }
    for (let i = 0; i < steps.length; i++) {
        const s = steps[i];
        if (!s || typeof s.task !== "string" || !s.task.trim()) {
            return toolFailure(wfT().taskMustBeString(i));
        }
    }
    return null;
};

/** 步骤人类可读标签：key > 声明式 name > 任务首句片段（纯函数，可单测）。 */
export const stepLabel = (step: WorkflowStep, index: number): string => {
    if (step.key && step.key.trim()) return step.key.trim();
    if (step.name && step.name.trim()) return step.name.trim();
    const snippet = (step.task || "").replace(/\s+/g, " ").trim();
    return snippet.length > 42 ? snippet.slice(0, 42) + "…" : snippet || wfT().stepFallbackLabel(index + 1);
};

/**
 * 流水线阶段任务构造：把上一阶段产出作为上下文拼入本阶段任务（纯函数，可单测）。
 * 上一阶段失败时仍透传其错误产出（标注失败），让本阶段据此调整而非盲目继续。
 */
export const buildPipelineTask = (step: WorkflowStep, prior: StepOutcome): string => {
    const header = prior.ok
        ? `【上一阶段产出·${prior.label}】\n${prior.output}`
        : `【上一阶段失败·${prior.label}】（产出含错误，请据此调整）\n${prior.output}`;
    return `${header}\n\n─── 本阶段任务 ───\n${step.task}`;
};

/** 聚合格式化（纯函数，可单测；输入为已截断的 StepOutcome 列表）。 */
export const formatWorkflowResult = (mode: "parallel" | "pipeline", results: StepOutcome[]): string => {
    if (results.length === 0) return wfT().noResults;
    const hasAnyDiff = results.some(r => r.diff && r.diff.trim() && !r.diff.includes(toolT().wtNoDiff));
    const renderStep = (r: StepOutcome, i: number, prefix: string): string => {
        const head = `${prefix} ${r.label}${r.ok ? "" : " ❌"}\n${r.output}`;
        // worktree 模式：附该子 agent 的独立改动 diff 首尾摘要（无改动则略；完整产物见产物清单）
        if (r.diff && r.diff.trim() && !r.diff.includes(toolT().wtNoDiff)) {
            return head + wfT().diffSection(r.label, r.diff);
        }
        return head;
    };
    if (mode === "pipeline") {
        const parts = results.map((r, i) => renderStep(r, i, wfT().pipelineStageHead(i + 1)));
        const last = results[results.length - 1];
        const tail = wfT().pipelineTail(results.length, last.output);
        return [wfT().pipelineTitle(results.length), ...parts, tail].join("\n\n");
    }
    const parts = results.map((r, i) => renderStep(r, i, `### [${i + 1}]`));
    const failed = results.filter(r => !r.ok).length;
    const summary = failed === 0 ? wfT().allSuccess : wfT().nFailed(failed);
    const iso = hasAnyDiff ? wfT().isoSuffix : "";
    return [wfT().parallelTitle(results.length, summary, iso), ...parts].join("\n\n");
};

/**
 * 产物清单（卡 2，纯函数，可单测）：每步一行「标签 → 补丁路径、分支名」。
 * 拼进终态消息时置于会被 18000 字符截断的汇总【之外】——单列清单不受截断，保证每条路径完整可读。
 */
export const formatArtifactManifest = (results: StepOutcome[]): string => {
    const lines = results
        .map((r, i) => r.artifact ? wfT().artifactLine(i + 1, r.label, r.artifact.patchPath, r.artifact.branch) : null)
        .filter((l): l is string => l !== null);
    if (lines.length === 0) return "";
    return [
        wfT().artifactsTitle,
        ...lines,
        wfT().patchApplyHint,
        wfT().keepBranchHint,
    ].join("\n");
};
