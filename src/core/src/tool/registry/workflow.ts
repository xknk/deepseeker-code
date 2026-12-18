/**
 * @file tool/registry/workflow.ts
 * @description P0-3 多 subagent 并行编排工具集：提供 run_workflow，把「大规模审查 / 迁移分析 / 多角度调研」
 *  这类可分解任务一次性扇出给多个独立子 agent 并发执行（parallel），或串成数据流水线逐级精炼（pipeline），
 *  突破 spawn_agent 只能串行委派的能力上限（对标分析 G6）。
 *
 *  两种原语：
 *  - parallel（默认）：N 个步骤各自独立子 agent，受并发上限节流并发执行，结果按原序聚合（屏障语义）。
 *      适用：互相独立的只读/分析任务（审查 N 个模块、对 N 个方案各派一个调研 agent）。
 *  - pipeline：步骤串行，阶段 N 的任务自动拼入阶段 N-1 的产出，逐级精炼，返回各阶段结果 + 最终产出。
 *      适用：分阶段加工（先抽取 → 再归类 → 再总结；先分析 → 再生成修复方案）。
 *
 *  复用 agent/subagent.ts 的 runSubagent 内核（与 spawn_agent 同源：深度熔断 / manifest / 工具收权 / 审批透传），
 *  故叶子工具的安全（SAFE 免审、MUTATION/DANGER 审批）仍由各子 agent 内部 runAgent 执行层强制。
 *
 *  关键工程护城河：
 *  - 并发节流（createSemaphore）：防模型一次性派生十几个子 agent 打爆 API 速率 / 计费；
 *  - 审批串行化（approvalMutex）：并行子 agent 共享一把互斥锁包裹 requestApproval，确保同一时刻只有一个
 *    审批弹窗（CLI 单弹窗模型），并发高危请求排队而非竞态；
 *  - 单步结果截断 + 整体 maxOutputCharacters：防单个巨型结果挤占聚合输出 / 撑爆上下文；
 *  - abort 响应：每步派生前检测 abortSignal；中止时已派生步骤各自经 runSubagent 内部中止通道收尾。
 */
import { toolFailure, CustomTool, MAX_AGENT_DEPTH, ToolContext, ToolSafetyLevel } from "../type.ts";
import { wfT } from "./strings/workflowStrings.ts";   // ★ #15 屏显串双语（2026-12-03）：结果/汇总串查词表，schema description 与子 agent 任务前置保持模型面中文
import { toolT } from "../strings.ts";   // 跨域契约：worktree diff “无改动”标记与判断同键（tool/strings.ts wtNoDiff）
import { runSubagent, SubagentResult } from "@/agent/subagent.ts";
import { createSemaphore } from "@/common/index.ts";
import { truncateToolResult } from "@/agent/truncate.ts";
import { appConfig } from "@/config/index.ts";
import { runWithWorkspaceRoot } from "../guard.ts";
import { createWorktree, harvestDiff, removeWorktree, exportPatchArtifact, commitWorktreeChanges, type WorktreeHandle } from "../worktree/manager.ts";
import type { RequestApprovalFn } from "@/host/type.ts";
import { notifySubagentDone } from "@/agent/agentWake.ts";
// 纯逻辑层（校验 / 标签 / 流水线拼接 / 聚合）独立成模块：零 agent 依赖，不进 tool/index 循环，可被单测直接 import。
import {
    validateWorkflowArgs,
    stepLabel,
    buildPipelineTask,
    formatWorkflowResult,
    formatArtifactManifest,
    type WorkflowStep,
    type StepOutcome,
} from "./workflowHelpers.ts";

// 透传纯逻辑层的导出，便于上层 / 单测从 workflow.ts 统一入口取用。
export { validateWorkflowArgs, stepLabel, buildPipelineTask, formatWorkflowResult, formatArtifactManifest };
export type { WorkflowStep, StepOutcome };

/**
 * 创建「多 subagent 并行编排」工具集（当前仅 run_workflow）。
 * 与 createAgentTools 同源：通过 getGlobalTools 闭包在运行时拿完整工具表，规避定义期循环依赖。
 */
export const createWorkflowTools = (getGlobalTools: () => CustomTool[]): CustomTool[] => [
    {
        type: "function",
        function: {
            name: "run_workflow",
            description: [
                "异步多子 agent 编排：把可分解的大任务派给多个独立子 agent，调用立即返回（不等待完成），全部步骤结束后一条终态汇总自动注入本会话并唤醒你继续推进（中间态不回流，防事件洪峰）。parallel（默认）=各步骤并发执行、结果按序聚合，适合互相独立的只读/分析任务；pipeline=步骤串行，前阶段产出自动作为后阶段输入，适合分阶段加工（抽取→归类→汇总）。",
                "派出后你可立即继续派活 / 处理其他事务 / 回复用户；当前无其他事务时可简短告知已编排并结束本轮——汇总送达时你会被自动唤醒。",
                "步骤可用 name 套用声明式子 Agent（见【可用子 Agent 目录】）、key 作结果标签。parallel 默认共享工作区，仅适合并行读/分析；isolation=\"worktree\"（每步独立 git worktree）适合并行写/迁移：步骤结束后改动自动保全为补丁文件（落在数据目录，含新文件与二进制改动）并保留 git 分支（dsc-keep-* 前缀，7 天后启动期回收），终态汇总外的【产物清单】逐行列出每步的补丁路径与分支名（该清单不受汇总截断）。diff 正文仍只回传首尾各 60 行摘要。应用补丁：对主工作区 git apply --3way <补丁路径>——基座漂移遇冲突时退出码 1、工作区留冲突标记，需人工处理；应用前相应文件不应有未提交改动。",
                "与 spawn_agent 的分工：单任务串行委派用 spawn_agent；任务可分解、多分支或流水线式时用本工具。",
            ].join("\n"),
            parameters: {
                type: "object",
                properties: {
                    mode: {
                        type: "string",
                        enum: ["parallel", "pipeline"],
                        description: "parallel=并发扇出（默认，步骤互不依赖）；pipeline=串行流水线（前阶段产出作后阶段输入）。",
                    },
                    steps: {
                        type: "array",
                        description: "步骤列表（parallel=每个是独立子 agent 任务；pipeline=按序各阶段）。",
                        items: {
                            type: "object",
                            properties: {
                                task: { type: "string", description: "子 agent 任务描述（parallel 须自包含；pipeline 只写本阶段职责）" },
                                name: { type: "string", description: "声明式子 Agent 名（可选，套用其系统词/工具白名单/model）" },
                                role: { type: "string", description: "角色补充（可选）" },
                                model: { type: "string", description: "本步骤子 agent 的模型覆盖（可选）。优先级：本参数 > 声明式 agent 的 manifest.model > env DEEP_SEEK_SUBAGENT_MODEL > 继承父会话模型" },
                                key: { type: "string", description: "结果标签（可选，默认取任务首句）" },
                            },
                            required: ["task"],
                        },
                        minItems: 1,
                    },
                    concurrency: {
                        type: "number",
                        description: "parallel 最大并发数（默认 4，受全局上限约束；1=串行）。",
                    },
                    isolation: {
                        type: "string",
                        enum: ["none", "worktree"],
                        description: "none=共享工作区（默认，只读/分析）；worktree=每步独立 git worktree（并行写/迁移）——步骤改动以补丁文件+保留分支（dsc-keep-*，7 天回收）保全，路径见终态消息的产物清单。仅 parallel 支持。",
                    },
                },
                required: ["steps"],
            },
            safetyLevel: ToolSafetyLevel.SAFE,
            // ★ 评审修复 A5（2026-11-23，V9）：显式排除计划期——SAFE 默认放行新默认下须显式声明 false
            //   （花钱、多子代理可能写；与 spawn_agent 同理，见 §1.2 V1 对 worktree 生命周期的裁定）。
            planAllowed: false,
            isSync: false,
            // 聚合输出整体兜底截断（各子 agent 结果已按 workflowPerStepChars 单独截断）。
            // ★ 异步化后工具结果 = 首个 yield 的启动回执（天然短）；此上限改用于终态汇总的 inbox 报文截断。
            maxOutputCharacters: 18000,
            // ★ 子代理异步化（方案 §4.4）：async* + 首个 yield 立即回执；全部步骤在 generator 挂起期间后台执行，
            //   完成后一条终态汇总经 agentWake.notifySubagentDone 回流（中间态不回流，防事件洪峰）。
            //   宿主中止时执行层 gen.return() 拦在 await 前 → 不产生中止后的唤醒（与 spawn_agent 同语义）。
            async *execute(args: any, ctx?: ToolContext) {
                if (!ctx) { yield toolFailure(wfT().missingCtx); return; }

                const maxSteps = appConfig.workflowMaxSteps;
                const validationError = validateWorkflowArgs(args, maxSteps);
                if (validationError) { yield validationError; return; }

                // mode 归一化：非 "pipeline" 一律按 parallel（默认）
                const mode: "parallel" | "pipeline" = args.mode === "pipeline" ? "pipeline" : "parallel";
                // isolation 归一化：仅 "worktree" 视为隔离，其余按 none（默认，共享工作区）
                const isolation: "none" | "worktree" = args.isolation === "worktree" ? "worktree" : "none";
                // worktree 隔离仅支持 parallel（pipeline 串行隔离收益小，v1 不开）
                if (isolation === "worktree" && mode === "pipeline") {
                    yield toolFailure(wfT().worktreeNeedsParallel);
                    return;
                }
                const steps = (args.steps as WorkflowStep[]).map(s => ({
                    task: String(s.task),
                    name: s.name ? String(s.name) : undefined,
                    role: s.role ? String(s.role) : undefined,
                    model: s.model ? String(s.model) : undefined, // ★ 方案 B：步骤级模型覆盖透传 SubagentSpec（resolveSubagentModel 解析）
                    key: s.key ? String(s.key) : undefined,
                }));

                // ★ 深度预检：当前 agent 已达 MAX_AGENT_DEPTH → 任何子 agent 都派不出去，一次性清晰报错
                if (ctx.depth >= MAX_AGENT_DEPTH) {
                    yield toolFailure(wfT().depthExceeded(MAX_AGENT_DEPTH));
                    return;
                }

                // ★ 首个 yield = 工具结果（立即返回；各步骤此后在 generator 挂起期间后台执行）
                yield [
                    wfT().startedHeader(mode, steps.length, isolation === "worktree"),
                    wfT().startedHint,
                ].join("\n");

                // ★ 并发子 agent 共享审批互斥锁：包裹 requestApproval，确保并行高危请求排队审批（CLI 单弹窗），
                //   而非并发竞态。pipeline 模式天然串行无竞态，包裹亦无副作用（无争用）。
                const approvalMutex = createSemaphore(1);
                const serializedApproval: RequestApprovalFn | undefined = ctx.requestApproval
                    ? async (...raArgs: Parameters<RequestApprovalFn>) => {
                        await approvalMutex.acquire();
                        try { return await ctx.requestApproval!(...raArgs); }
                        finally { approvalMutex.release(); }
                    }
                    : undefined;

                // 并发上限：模型可调小（含 1=串行），但不超全局上限；非 parallel 模式忽略（pipeline 串行）
                const globalMax = appConfig.workflowConcurrency;
                let concurrency = Number(args.concurrency);
                if (!Number.isFinite(concurrency) || concurrency < 1) concurrency = globalMax;
                concurrency = Math.min(concurrency, globalMax);

                const perStep = appConfig.workflowPerStepChars;
                const total = steps.length;
                let done = 0;
                /** 派生单步并归一化为 StepOutcome（截断 + 标签 + 进度）。 */
                const runStep = async (step: WorkflowStep, index: number, subCtx: ToolContext): Promise<StepOutcome> => {
                    const res: SubagentResult = await runSubagent(step, subCtx, getGlobalTools);
                    const outcome: StepOutcome = {
                        ok: res.ok,
                        output: truncateToolResult(res.output, perStep),
                        label: stepLabel(step, index),
                    };
                    done++;
                    ctx.emitProgress?.(wfT().progressLine(mode === "pipeline" ? wfT().labelPipeline : wfT().labelParallel, done, total, outcome.label));
                    return outcome;
                };
                /**
                 * worktree 隔离版 runStep：创建独立 worktree → runWithWorkspaceRoot 包住子 agent
                 * （cwd 也设到 worktree，hooks/isProtectedWrite 一致）→ 收割 diff → 产物保全（卡 2：
                 * 补丁落盘 + 快照提交 + 分支保留改名）→ 回收。
                 * worktree 创建失败则该步标失败（不击垮整条工作流）。
                 * 产物保全三连各自降级：补丁失败只剩分支保底、提交失败改动仍在补丁里、两者都失败至少
                 * 保留分支名（其 tip 可能仍是基座——此时改动确实无处可寻，只留告警）。
                 */
                const runStepIsolated = async (step: WorkflowStep, index: number): Promise<StepOutcome> => {
                    let wt: WorktreeHandle;
                    try {
                        wt = await createWorktree(ctx.sessionId, String(index));
                    } catch (e: any) {
                        // StepOutcome.output 为文本契约（#8b：步骤失败属信息性，聚合层不判失败），此处仅取文案
                        const msg = toolFailure(wfT().wtCreateFail(e?.message ?? String(e))).content;
                        done++;
                        ctx.emitProgress?.(wfT().wtCreateFailProgress(done, total, stepLabel(step, index)));
                        return { ok: false, output: msg, label: stepLabel(step, index) };
                    }
                    let cleanedUp = false;
                    let keepBranch = false; // 中途异常走 finally 时也按「有改动则保留」兜底（产物保全优先）
                    try {
                        // ★ cwd + ALS 双设：ctx.cwd 供 hooks/isProtectedWrite，ALS 供 resolveSafePath/ignore
                        const subCtx: ToolContext = { ...ctx, cwd: wt.path, requestApproval: serializedApproval ?? ctx.requestApproval };
                        const outcome = await runWithWorkspaceRoot(wt.path, () => runStep(step, index, subCtx));
                        outcome.diff = await harvestDiff(wt);
                        const hasChanges = !outcome.diff.includes(toolT().wtNoDiff);
                        keepBranch = hasChanges;
                        if (hasChanges) {
                            // ★ 卡 2 产物保全：补丁（绝对路径，含新文件/二进制）→ 快照提交（分支保底）→ 保留分支改名
                            let patchPath: string | undefined;
                            try {
                                patchPath = await exportPatchArtifact(wt, ctx.sessionId, String(index));
                            } catch (e: any) {
                                console.warn(wfT().wtPatchExportFail(stepLabel(step, index), e?.message ?? String(e)));
                            }
                            await commitWorktreeChanges(wt, wfT().wtCommitMsg(stepLabel(step, index)));
                            const keep = await removeWorktree(wt, { keepBranch: true });
                            cleanedUp = true;
                            if (patchPath && keep) outcome.artifact = { patchPath, branch: keep };
                            else if (keep) outcome.output += wfT().patchExportFailedNote(keep);
                        } else {
                            await removeWorktree(wt);
                            cleanedUp = true;
                        }
                        return outcome;
                    } finally {
                        if (!cleanedUp) {
                            await removeWorktree(wt, { keepBranch }).catch((e: any) => console.warn(wfT().wtCleanupFail(e?.message ?? String(e))));
                        }
                    }
                };

                let outcomes: StepOutcome[];
                try {
                    if (mode === "pipeline") {
                        // ★ 流水线：串行，阶段 N 任务拼入阶段 N-1 产出
                        outcomes = [];
                        let prior: StepOutcome | null = null;
                        for (let i = 0; i < steps.length; i++) {
                            if (ctx.abortSignal?.aborted) {
                                outcomes.push({ ok: false, output: wfT().abortedNotExecuted, label: stepLabel(steps[i], i) });
                                break;
                            }
                            const step = steps[i];
                            const fullTask = prior ? buildPipelineTask(step, prior) : step.task;
                            const subCtx: ToolContext = { ...ctx, requestApproval: serializedApproval ?? ctx.requestApproval };
                            prior = await runStep({ ...step, task: fullTask }, i, subCtx);
                            outcomes.push(prior);
                        }
                    } else {
                        // ★ 并行：受信号量节流并发，结果按原序（map 保序）聚合；单步失败不阻断其余（屏障语义）
                        const sem = createSemaphore(concurrency);
                        const subCtx: ToolContext = { ...ctx, requestApproval: serializedApproval ?? ctx.requestApproval };
                        const running = steps.map(async (step, i) => {
                            await sem.acquire();
                            try {
                                if (ctx.abortSignal?.aborted) {
                                    return { ok: false, output: wfT().abortedNotExecuted, label: stepLabel(step, i) } as StepOutcome;
                                }
                                // worktree 隔离：每步独立 worktree（安全并行写）；否则共享工作区
                                return isolation === "worktree"
                                    ? await runStepIsolated(step, i)
                                    : await runStep(step, i, subCtx);
                            } finally {
                                sem.release();
                            }
                        });
                        // 派生前再次校验中止（信号量等待期间可能已被用户中断）
                        if (ctx.abortSignal?.aborted) {
                            ctx.emitProgress?.(wfT().abortProgress);
                        }
                        outcomes = await Promise.all(running);
                    }
                } catch (err: any) {
                    // ★ 编排级异常同样走完成回调（status=error 定态）：主会话必有终态可收，不产生悬挂等待
                    await notifySubagentDone(ctx.sessionId, [
                        wfT().doneHeader(mode, steps.length),
                        wfT().statusErrorLine,
                        wfT().summaryLabel,
                        wfT().orchestrationError(err?.message ?? String(err)),
                    ].join("\n"));
                    return;
                }

                // ★ 终态汇总回调（§4.4）：全部步骤结束后一条聚合消息推入主会话 inbox 并编排唤醒。
                //   宿主中止时执行层 gen.return() 拦在上一个 await 前——本段不执行。
                const allOk = outcomes.every((o) => o.ok);
                const abortedCount = outcomes.filter((o) => !o.ok && o.output.includes(wfT().abortedNotExecuted)).length;
                const status: "final" | "aborted" | "error" =
                    abortedCount === outcomes.length ? "aborted" : allOk ? "final" : "error";
                const statusLabel =
                    status === "final" ? wfT().statusFinal
                        : status === "aborted" ? wfT().statusAborted
                            : wfT().statusError;
                // ★ 卡 2：产物清单拼在汇总之后——汇总受 18000 截断，清单必须单列在外，每条补丁路径/分支名完整可读
                const artifactManifest = formatArtifactManifest(outcomes);
                await notifySubagentDone(ctx.sessionId, [
                    wfT().doneHeader(mode, steps.length),
                    wfT().statusLine(statusLabel),
                    wfT().summaryLabel,
                    // 截断口径与原同步返回一致（maxOutputCharacters 18000）
                    truncateToolResult(formatWorkflowResult(mode, outcomes), 18000),
                    ...(artifactManifest ? ["", artifactManifest] : []),
                ].join("\n"));
            },
        },
    },
];
