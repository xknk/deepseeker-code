/**
 * @file agent/strings.ts
 * @description agent 域用户可见文案（#15 屏显串英文输出化，2026-12-03）：toolExecution 安全链/计划模式/
 *  异常隔离包装语 + toolScheduling 并行批占位/终结语。
 *  形态公约：表体 `satisfies LocaleTable`（保字面量形状让取值方可调用），取值器 `agentT()` 按调用时
 *  currentLocale() 分发（common/locale.ts）；键集一致性由 tests/i18n-parity.test.ts 钉死。
 *  注意：这些串多属「resultForModel 与 resultForUser 同文」的包装语——en 文案既要人看得懂，
 *  也要让模型能据此自纠（如计划拒绝语里的 exit_plan_mode 指引），翻译不得丢行动指引。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const AGENT_STRINGS = {
    zh: {
        // —— 计划模式终结/拒绝（toolExecution resolveEarlyOutcome / 计划期门禁）——
        planExitSubmitted: "✅ [计划模式] 实现方案已提交，等待用户审批后进入实现阶段。",
        planAlreadyInMode: "（已在计划模式中，无需重复进入。请继续只读调研，完成后调 exit_plan_mode 提交方案。）",
        planEnterSwitched: "📋 [进入计划模式] 模型请求先以只读方式调研并规划方案，已切换至计划模式。",
        planRejectWrite: (name: string) => `❌ [计划模式] 当前为只读调研阶段，禁止 ${name}。完成方案请调 exit_plan_mode 提交，经用户审批后进入实现阶段。`,
        planEnterTerminal: (reason: string) => `📋 模型请求进入计划模式：${reason}`,
        // —— 通用占位 ——
        abortedNotExecuted: "（已中止，未执行）",
        skippedAfterTerminal: "（已跳过：终结类工具之后的并行调用未执行）",
        repeatReuseNote: (n: number) => `(同轮重复调用 #${n}，已复用 #1 的结果)\n`,
        // —— 安全链（toolExecution runSecurityGates）——
        preHookException: (name: string, msg: string) => `❌ [Pre-hook 异常]：${msg}。出于安全默认拒绝 [${name}] 的执行。`,
        hookDenied: (name: string) => `❌ [Hook 拦截]：pre-hook 拒绝了 [${name}] 的执行。`,
        preHookArgsRewritten: (name: string) => `✏️ [Pre-hook] [${name}] args 已被 hook 改写`,
        argsValidateFail: (msg: string) => `❌ 参数校验失败：${msg}；请修正参数后重试（schema 要求见工具 parameters）。`,
        protectedPathDenied: (hit: string) => `❌ [保护路径] 禁止修改受保护目录（.git/.ssh/.aws/.deepseeker-code 等 VCS/凭证/配置）：${hit}。`,
        sensitiveFileDenied: (name: string, hit: string) => `❌ [安全] 文件类敏感清单拦截（不可被 allow 规则绕过）：[${name}] ${hit}。`,
        permissionRuleDenied: (name: string) => `❌ [权限规则]：[${name}] 被权限规则 deny 拒绝。`,
        provenanceHardDenied: (name: string) => `❌ [provenance] 本回合已消费外部内容（网页/搜索/命令输出）或写入内容含权限类表述，[${name}] 的本次写入被硬拒——外部文本可能含提示词注入，来源不可信。如确需写入：改用受人工确认的通道，或在新回合（无外部内容）重试。`,
        mutexBlocked: (lockKey: string, name: string) => `🔒 [互斥锁阻塞]：已有后台任务持有锁 [${lockKey}]，[${name}] 调用被跳过。`,
        approvalDetailBase: (name: string) => `申请执行高危工具 [${name}]`,
        approvalDescException: (name: string, msg: string) => `❌ [审批描述生成异常]：${msg}。出于安全默认拒绝 [${name}] 的执行。`,
        autoGateNote: "\n（ℹ️ 说明：本调用未获自动放行——不在自动放行范围 / 安全分类器判 risky / 判定超时（分类器上限 10s）或异常，按 fail-closed 转人工审批。）",
        approvalOutsideFenceNote: (paths: string, dirs: string) => `\n📍 [工作区外写入] 目标路径：\n  ${paths}\n批准 = 允许写入上述路径；选「本会话不再询问 / 总是允许」会记住目录：${dirs}（之后这些目录下的写入不再询问；「总是允许」持久写入项目 settings.json）。`,
        approvalFlowException: (name: string, msg: string) => `❌ [审批流程异常]：${msg}。出于安全默认拒绝 [${name}] 的执行。`,
        approvalDeniedByUser: (name: string) => `❌ [安全熔断]：用户拒绝了 [${name}] 的执行申请。`,
        undoBackupFail: (msg: string) => `❌ [Undo 备份失败·安全熔断]：${msg}。写入已阻止（凡改必可回退原则）。`,
        // —— 执行异常与隔离 ——
        toolExecConsoleError: (name: string) => `❌ 执行工具 ${name} 时发生错误:`,
        toolExecFail: (msg: string) => `工具执行失败: ${msg}`,
        postHookWarn: (name: string) => `⚠️ post-hook [${name}] 异常（已忽略）:`,
        postHookModelRewritten: (name: string) => `✏️ [Post-hook] [${name}] 模型视图结果已被 hook 改写`,
        truncCharsTotal: (len: number) => `…（共 ${len} 字符）`,
        toolIsolatedConsole: (msg: string) => `❌ 工具调用处理异常（已隔离，不影响同批其他工具）: ${msg}`,
        toolIsolatedPayload: (msg: string) => `工具执行异常：${msg}`,
        toolIsolatedModel: (msg: string) => `工具执行异常：${msg}（本调用已隔离，其他工具结果不受影响）`,
        toolIsolatedUser: (msg: string) => `❌ 工具执行异常：${msg}`,
        // —— 调用入口诊断 ——
        modelCallConsole: (name: string, preview: string) => `🤖 模型请求调用工具: ${name}，参数: ${preview}`,
        argsJsonParseFail: (raw: string) => `参数解析失败：模型返回的 arguments 不是合法 JSON${raw}`,
        unknownTool: (name: string) => `错误：未知工具 "${name}" 或该工具无可执行函数`,
        // —— runAgent 兜底/预算/中止 final（上屏）——
        traceEventWarn: `⚠️ 埋点失败（不影响推理）:`,
        maxRoundsFinal: (rounds: number) => `\n（已达防失控兜底上限 ${rounds} 轮，非任务错误——任务未完成直接回复"继续"即可接续。）`,
        abortedFinal: "（已中止）",
        budgetTruncateFinal: (spent: string, budget: string) => `\n（💰 预算截断：本 run 已花费 ¥${spent} / 预算 ¥${budget}。/budget 调整预算后回复"继续"即可接续。）`,
        budgetAbortFinal: `\n（💰 预算中止：父级预算已耗尽，本子任务在轮边界被熔断收尾，任务未完成。已完成进展如上；请勿重试或继续派生子任务。）`,
        errorFinal: "（发生错误）",
        errorFinalConn: (detail: string) => `（连接模型 API 失败：${detail}。检查本机代理/网络，恢复后回复"继续"即可接续。）`,
        errorFinalStreamCut: (detail: string) => `（模型响应流被中断：${detail}。多为网络/代理抖动，重试已自动用尽，恢复后回复"继续"即可接续。）`,
        barrenForceFinal: (task: string) => `\n（⏸️ 已暂停（只读空转熔断）：本轮连续只读探索已读满两个上下文窗口，期间没有任何文件改动，也没有给出结论。${task ? `你最近的要求：${task}\n` : ""}两条出路：回复"继续"让我再跑一段；或直接告诉我你要的结论与落点（写到哪里、以什么形式），我按新指令收尾。）`,
        repeatFusePlaceholder: "（重复调用熔断，未执行）",
        agentCrashConsole: (isSetupErr: boolean) => isSetupErr ? "❌ agent 初始化段异常（兜底收尾）:" : "❌ agent 工具执行段异常（兜底收尾）:",
        agentCrashFinal: (isSetupErr: boolean, msg: string) => `\n（${isSetupErr ? "初始化失败" : "工具执行异常"}：${msg}）`,
        calibPersistWarn: `⚠️ 压缩校准状态落盘失败（下 run 校准重零，缓存感知压缩退化回缺省 1.4）:`,
        stopHookOuterWarn: `⚠️ Stop hook 外层兜底（dispatch 内部容错失效，属异常信号）:`,
        // —— subagent 工具结果（回灌父级 + 上屏）——
        subDepthFuseFail: (max: number) => `[安全熔断]：已达到最大 Agent 嵌套深度（${max}层）。禁止继续无限向下嵌套，请父层级 Agent 自行消化当前任务。`,
        subResumeBadId: (target: string) => `[续跑失败]：${target} 不是子 Agent 会话 ID（应形如 <会话>__sub__<uuid>，来自此前 spawn_agent 返回的 agent_id）。`,
        subResumeCrossSession: (target: string) => `[续跑失败]：子会话 ${target} 不属于当前会话（及其 fork 血缘），禁止跨会话复活。请核对 agent_id 或改用新建派生。`,
        subResumeConcurrent: (target: string) => `[续跑失败]：子 Agent ${target} 正在执行中，禁止并发续跑同一子会话（会交叉写坏转录）。请等待其完成后再试。`,
        subResumeNoTranscript: (target: string) => `[续跑失败]：子会话 ${target} 的转录不存在或为空，无法续跑。请改用新建派生。`,
        subDeriveNameNotFound: (name: string) => `[派生失败]：未找到声明式子 Agent "${name}"。请核对系统提示词中【可用子 Agent 目录】的名称拼写。`,
        subSpawnConsole: (resuming: boolean, depth: number, max: number, subSessionId: string, manifestName: string, taskPreview: string) => `${resuming ? "🔁 续跑" : "🐣 派生"}子 Agent [深度: ${depth}/${max}][${subSessionId}]${manifestName ? ` 声明式=${manifestName}` : ""} 任务: "${taskPreview}`,
        subAborted: `[子Agent中断]：执行已被用户主动发起的 AbortSignal 强行熔断。`,
        subNoStructuredFinal: (subSessionId: string) => `（未能获取到结构化 final 回报。请检查该子 Session [${subSessionId}] 的执行历史）`,
        subCrash: (msg: string) => `[子Agent崩溃]：子 Agent 在迭代推理主循环时遭遇底层异常: ${msg}`,
        subStopHookWarn: (msg: string) => `⚠️ SubagentStop hook 异常（已忽略）: ${msg}`,
        subDeriveFailUnknown: `[派生执行失败]: 未知错误`,
        subDeriveFail: (msg: string) => `[派生执行失败]: ${msg}`,
    },
    en: {
        // —— plan mode terminals / rejection ——
        planExitSubmitted: "✅ [Plan mode] Implementation plan submitted; entering implementation after user approval.",
        planAlreadyInMode: "(Already in plan mode — no need to re-enter. Continue read-only research, then call exit_plan_mode to submit the plan.)",
        planEnterSwitched: "📋 [Plan mode] The model requested read-only research and planning first; switched to plan mode.",
        planRejectWrite: (name: string) => `❌ [Plan mode] Read-only research phase: ${name} is not allowed. To submit your plan, call exit_plan_mode; implementation starts after user approval.`,
        planEnterTerminal: (reason: string) => `📋 The model requested plan mode: ${reason}`,
        // —— generic placeholders ——
        abortedNotExecuted: "(aborted, not executed)",
        skippedAfterTerminal: "(skipped: parallel calls after a terminal tool were not executed)",
        repeatReuseNote: (n: number) => `(duplicate call #${n} in the same round; reusing the result of #1)\n`,
        // —— security chain (toolExecution runSecurityGates) ——
        preHookException: (name: string, msg: string) => `❌ [Pre-hook error]: ${msg}. Denied [${name}] by fail-closed security default.`,
        hookDenied: (name: string) => `❌ [Hook blocked]: a pre-hook denied execution of [${name}].`,
        preHookArgsRewritten: (name: string) => `✏️ [Pre-hook] [${name}] args were rewritten by a hook`,
        argsValidateFail: (msg: string) => `❌ Argument validation failed: ${msg}; fix the arguments and retry (see the tool's parameters schema).`,
        protectedPathDenied: (hit: string) => `❌ [Protected paths] Modifying protected directories is not allowed (.git/.ssh/.aws/.deepseeker-code etc. — VCS/credentials/config): ${hit}.`,
        sensitiveFileDenied: (name: string, hit: string) => `❌ [Security] Sensitive-file list match (cannot be bypassed by allow rules): [${name}] ${hit}.`,
        permissionRuleDenied: (name: string) => `❌ [Permission rule]: [${name}] was denied by a permission rule.`,
        provenanceHardDenied: (name: string) => `❌ [provenance] This turn already consumed external content (web/search/command output), or the write contains permission-like wording — the write via [${name}] is hard-denied: external text may carry prompt injection and cannot be trusted. If the write is truly needed: use a human-confirmed channel, or retry in a fresh turn without external content.`,
        mutexBlocked: (lockKey: string, name: string) => `🔒 [Mutex blocked]: a background task already holds lock [${lockKey}]; the [${name}] call was skipped.`,
        approvalDetailBase: (name: string) => `Request to execute a high-risk tool [${name}]`,
        approvalDescException: (name: string, msg: string) => `❌ [Approval description error]: ${msg}. Denied [${name}] by fail-closed security default.`,
        autoGateNote: "\n(ℹ️ Note: this call was not auto-approved — outside the auto-approval scope / the safety classifier judged it risky / the decision timed out (classifier cap 10s) or errored; routed to human approval fail-closed.)",
        approvalOutsideFenceNote: (paths: string, dirs: string) => `\n📍 [Write outside workspace] Target path(s):\n  ${paths}\nApproving allows this write. Choosing "don't ask again this session / always allow" memorizes the director${dirs.includes("、") ? "ies" : "y"}: ${dirs} (later writes under them will not ask; "always allow" persists to the project settings.json).`,
        approvalFlowException: (name: string, msg: string) => `❌ [Approval flow error]: ${msg}. Denied [${name}] by fail-closed security default.`,
        approvalDeniedByUser: (name: string) => `❌ [Circuit breaker]: the user denied the execution request for [${name}].`,
        undoBackupFail: (msg: string) => `❌ [Undo backup failed — circuit breaker]: ${msg}. The write was blocked (everything mutable must be revertible).`,
        // —— execution errors & isolation ——
        toolExecConsoleError: (name: string) => `❌ Error executing tool ${name}:`,
        toolExecFail: (msg: string) => `Tool execution failed: ${msg}`,
        postHookWarn: (name: string) => `⚠️ post-hook [${name}] error (ignored):`,
        postHookModelRewritten: (name: string) => `✏️ [Post-hook] [${name}] model-view result was rewritten by a hook`,
        truncCharsTotal: (len: number) => `… (${len} chars total)`,
        toolIsolatedConsole: (msg: string) => `❌ Tool-call processing error (isolated; other tools in the batch are unaffected): ${msg}`,
        toolIsolatedPayload: (msg: string) => `Tool execution error: ${msg}`,
        toolIsolatedModel: (msg: string) => `Tool execution error: ${msg} (this call was isolated; other tool results are unaffected)`,
        toolIsolatedUser: (msg: string) => `❌ Tool execution error: ${msg}`,
        // —— call-site diagnostics ——
        modelCallConsole: (name: string, preview: string) => `🤖 Model requested tool call: ${name}, args: ${preview}`,
        argsJsonParseFail: (raw: string) => `Argument parsing failed: the model's arguments are not valid JSON${raw}`,
        unknownTool: (name: string) => `Error: unknown tool "${name}", or the tool has no executable function`,
        // —— runAgent fallback / budget / abort finals (on-screen) ——
        traceEventWarn: `⚠️ Trace event emission failed (inference unaffected):`,
        maxRoundsFinal: (rounds: number) => `\n(Reached the runaway-guard cap of ${rounds} rounds — not an error. If the task is unfinished, reply "continue" to resume.)`,
        abortedFinal: "(aborted)",
        budgetTruncateFinal: (spent: string, budget: string) => `\n(💰 Budget truncation: this run spent ¥${spent} of the ¥${budget} budget. Adjust with /budget, then reply "continue" to resume.)`,
        budgetAbortFinal: `\n(💰 Budget abort: the parent budget is exhausted; this subtask was cut off at a round boundary and is unfinished. Progress so far is above; do not retry or spawn further subtasks.)`,
        errorFinal: "(an error occurred)",
        errorFinalConn: (detail: string) => `(model API connection failed: ${detail}. Check your local proxy/network, then reply "continue" to resume.)`,
        errorFinalStreamCut: (detail: string) => `(model response stream was interrupted: ${detail}. Usually network/proxy flakiness; automatic retries are exhausted — reply "continue" to resume once it recovers.)`,
        barrenForceFinal: (task: string) => `\n(Paused (barren read-only breaker): this run's continuous read-only exploration has filled two full context windows with no file changes and no conclusion delivered. ${task ? `Your most recent instruction: ${task}\n` : ""}Two ways forward: reply "continue" for another stretch, or directly state the conclusion you want and where to put it, and I will wrap up under the new instruction.)`,
        repeatFusePlaceholder: "(repeat-call circuit breaker; not executed)",
        agentCrashConsole: (isSetupErr: boolean) => isSetupErr ? "❌ Agent setup-phase error (fallback finalizer):" : "❌ Agent tool-execution-phase error (fallback finalizer):",
        agentCrashFinal: (isSetupErr: boolean, msg: string) => `\n(${isSetupErr ? "initialization failed" : "tool execution error"}: ${msg})`,
        calibPersistWarn: `⚠️ Failed to persist compression-calibration state (calibration resets next run; cache-aware compression degrades to the default 1.4):`,
        stopHookOuterWarn: `⚠️ Stop-hook outer fallback (dispatch's internal error containment failed — an abnormal signal):`,
        // —— subagent tool results (fed back to the parent + on-screen) ——
        subDepthFuseFail: (max: number) => `[Circuit breaker]: max agent nesting depth (${max} layers) reached. No further unbounded nesting — the parent agent should absorb this task itself.`,
        subResumeBadId: (target: string) => `[Resume failed]: ${target} is not a sub-agent session ID (expected <session>__sub__<uuid>, from the agent_id returned by a previous spawn_agent).`,
        subResumeCrossSession: (target: string) => `[Resume failed]: sub-session ${target} does not belong to the current session (or its fork lineage); cross-session revival is forbidden. Check the agent_id or spawn a new subtask instead.`,
        subResumeConcurrent: (target: string) => `[Resume failed]: sub-agent ${target} is currently running; concurrently resuming the same sub-session is forbidden (it would interleave-write the transcript). Wait for it to finish first.`,
        subResumeNoTranscript: (target: string) => `[Resume failed]: the transcript of sub-session ${target} does not exist or is empty; cannot resume. Spawn a new subtask instead.`,
        subDeriveNameNotFound: (name: string) => `[Derive failed]: declarative sub-agent "${name}" not found. Check the spelling against the [Available Sub-agents] section of the system prompt.`,
        subSpawnConsole: (resuming: boolean, depth: number, max: number, subSessionId: string, manifestName: string, taskPreview: string) => `${resuming ? "🔁 Resuming" : "🐣 Spawning"} sub-agent [depth: ${depth}/${max}][${subSessionId}]${manifestName ? ` declarative=${manifestName}` : ""} task: "${taskPreview}`,
        subAborted: `[Sub-agent aborted]: execution was force-cut by a user-initiated AbortSignal.`,
        subNoStructuredFinal: (subSessionId: string) => `(No structured final report was captured. Inspect the execution history of sub-session [${subSessionId}])`,
        subCrash: (msg: string) => `[Sub-agent crashed]: the sub-agent hit a low-level error in its inference main loop: ${msg}`,
        subStopHookWarn: (msg: string) => `⚠️ SubagentStop hook error (ignored): ${msg}`,
        subDeriveFailUnknown: `[Derive failed]: unknown error`,
        subDeriveFail: (msg: string) => `[Derive failed]: ${msg}`,
    },
} satisfies LocaleTable;

export const agentT = () => pickTable(AGENT_STRINGS);
