/**
 * @file agent/planMode.ts
 * @description Plan mode（计划模式）：让 agent 先只读调研、产出实现方案，经用户审批后再进入实现阶段。
 *  非纯工具——它改变 runAgent 的工具可见性与循环终结条件，故归 agent 层而非 tool/registry。
 *
 *  三件套（手动/计划轮方向）：
 *  1) CustomTool 声明 planAllowed —— 计划模式允许的只读/研究类工具标记
 *     （★ #8a：原 PLAN_ALLOWED_TOOLS 工具名名单已退役，改读工具声明；★ 评审修复 A5，2026-11-23：
 *     缺省按「safetyLevel === SAFE 且未显式 planAllowed:false」放行，显式 false / 非 SAFE 才拒；
 *     ★ 卡 4，2026-12-29：前台命令工具（argKind==='command' 且 isSync!==false，即 run_command）
 *     计划期不直接拒——放行进 toolExecution 阶段二安全链按既有口径裁决（isReadOnlyCommand 只读
 *     免审直接执行 / 非只读正常人工审批 / 无人值守恒拒），对齐 CC 计划模式形态）；
 *  2) exitPlanModeToolSchema —— 暴露给模型的 exit_plan_mode 工具 schema（runAgent 特殊拦截，不走常规 execute）。
 *     （★ 卡 3，2026-11-24：schema 档裁表旧路径已删——计划期裁表由
 *     appendPlanControlTools 恒定工具表 + toolExecution 执行层按 planAllowed 拒绝全权承担。）
 *
 *  对偶入口（让模型自主进入计划模式，而非只能用户手动开启）：
 *  4) enterPlanModeToolSchema / appendPlanControlTools —— 非计划模式下暴露 enter_plan_mode（主动进入计划模式）+ exit_plan_mode（自行调研后直接提交方案）；
 *  5) PLAN_MODE_AUTO_ENTER_HINT —— 引导模型对非平凡任务优先进入计划模式的系统提示词片段（systemPrompt.ts 拼入【计划模式】段段首）。
 */
import { join } from "path";
import { getScratchRoot } from "@/tool/guard.ts";
import { CustomTool } from "@/tool/index.ts";
// ★ 本文件被 systemPrompt（fs → guard → truncate → systemPrompt → 本文件）链路拉起，
//   刻意不 import 任何经聚合出口 @/tool/index.ts 的运行时值（历史上 ToolSafetyLevel 经聚合
//   出口曾激活 planMode → tool/index → registry/search 模块环，撞 maskSecretsInContent TDZ；
//   现 ToolSafetyLevel 已随卡 3 删裁表函数而不再需要）。CustomTool 仅类型注解使用（esbuild 剥除）。
//   guard.ts 是链上更早的叶子模块（在 planMode 之前已加载），不构成环。

/**
 * 卡 2（计划模式对齐 Claude Code 2026-12-30）：本会话的方案文件路径 = `<scratch 根>/plans/<sessionId>.plan.md`。
 * 落点选 scratch 根：它的写入围栏恒预授权（写豁免放行后不弹 outside-fence 审批）；放会话目录会落围栏外、
 * 每次写都要审批。这是计划模式下模型唯一能写的文件（toolExecution 计划门禁的写豁免只认本函数返回的精确路径），
 * 也是用户审批时看到的内容（exit_plan_mode 无 plan 参数时读本文件）。单一实现：调度器提醒（PLAN_FILE）、
 * 写豁免判定、exit_plan_mode 读文件三处同源。sessionId 做路径安全净化（防拼接出目录跳跃）。
 */
export const planFilePath = (sessionId: string): string => {
    const sid = String(sessionId || "").trim().replace(/[^a-zA-Z0-9_-]/g, "_") || "session";
    return join(getScratchRoot(), "plans", `${sid}.plan.md`);
};

// P0-4：计划模式约束已静态化进 SYSTEM_PROMPT（agent/systemPrompt.ts【计划模式】段），不再随 planMode 状态
//   动态改写 message[0]（避免破坏 DeepSeek 隐式前缀缓存）。模式强制：由 toolExecution
//   按工具声明 planAllowed 在执行层拒绝写工具（工具表恒定）。

/**
 * exit_plan_mode 工具 schema。
 * 注意：它不是常规 CustomTool（无 execute/safetyLevel），调度层按 terminal 声明终结本轮（P1-6 声明化；
 * 旧「按名特殊拦截」退化为未声明者兜底）。
 */
export const exitPlanModeToolSchema = {
    type: "function",
    function: {
        name: "exit_plan_mode",
        // ★ P1-6 终结声明：调用即提交方案并终结本轮（调度层发 plan.proposed，上层呈现审批）
        //   ★ 卡 2 第 6 条（第五版，2026-12-30）：plan 改可选——方案以方案文件为准（工具定义每次请求都带、
        //   模型听工具的；一次性提醒它不听，第一跑实测）。带 plan 时的兼容行为保留（toolExecution 写回文件）。
        terminal: 'plan_exit',
        description: "计划模式专用：先把方案写进方案文件（路径见系统提醒，write_file 新建、edit_file 补充），写好后调用本工具提交，它读取方案文件；计划模式下除方案文件外只能读取与搜索。提交后方案会呈现给用户审批，审批通过后才进入实现阶段（届时才允许修改文件/执行命令）。",
        parameters: {
            type: "object",
            properties: {
                plan: { type: "string", description: "可选，一般留空，方案以方案文件为准；不要把方案内容重复填在这里" }
            },
            required: []
        }
    }
};

// ─── 自主进入计划模式（enter_plan_mode，exit_plan_mode 的对偶入口）──────────────────────────
//  动机：原计划模式只能由用户手动开启（--plan / 快捷键），模型在普通轮遇到非平凡实现任务时
//  无法主动「先规划再动手」。enter_plan_mode 让模型自主发信号 → 上层（runAgent 拦截 + CLI 编排）
//  接管：翻转 planMode、以只读重跑计划阶段、复用既有方案审批闸门。真正落约束（剔写工具、走审批）
//  仍由 harness 完成——模型只能发信号，无法单方面自我设限。

/**
 * enter_plan_mode 工具 schema：exit_plan_mode 的对偶入口，非计划模式下暴露给模型。
 * 模型判断任务复杂、需先规划时调用 → 调度层按 terminal 声明终结本轮（P1-6 声明化）→
 * 上层据此翻转 planMode 并以只读重跑（工具表恒定 + PLAN_MODE_SYSTEM_HINT，写工具由执行层拒绝）。
 * 与 exit_plan_mode 同：非常规 CustomTool（无 execute/safetyLevel）。
 */
export const enterPlanModeToolSchema = {
    type: "function",
    function: {
        name: "enter_plan_mode",
        // ★ P1-6 终结声明：调用即请求进入计划模式并终结本轮（调度层发 plan.enterRequested）
        terminal: 'plan_enter',
        description: "自主进入计划模式：当任务是非平凡的实现任务（多文件改动、架构决策、不确定路径、高风险操作）时调用。调用后本轮结束并进入调研阶段——以读取与搜索为主，边查边把方案写进方案文件（路径见系统提醒），写好后用 exit_plan_mode 提交，经用户审批后再实现。简单任务无需调用，直接实现。",
        parameters: {
            type: "object",
            properties: {
                reason: { type: "string", description: "为何要进入计划模式（任务的复杂点、需先厘清的关键问题）" }
            },
            required: ["reason"]
        }
    }
};

/**
 * 非计划模式（正常模式）下追加计划控制工具：enter_plan_mode（请求进入专属计划模式）+ exit_plan_mode
 * （已在正常轮自行只读调研后直接提交方案）。两者均为 runAgent 按名拦截的「终结类」工具。
 *
 * ★ 为何正常模式也暴露 exit_plan_mode：DeepSeek 有时会跳过 enter_plan_mode、自行用只读工具（read_file 等）
 *   先调研，随后想提交方案却找不到 exit_plan_mode（原仅计划模式注入）→ 退回纯文本方案，方案审批弹窗永不触发。
 *   正常模式一并暴露 exit_plan_mode，使「自行调研后提交方案」也能正确走审批弹窗；enter_plan_mode 仍保留给
 *   「想进入强制只读的专属计划模式」语义。两条路径都收敛到方案审批。
 * @param tools 完整工具表（agentTools）
 * @returns 追加了 enter_plan_mode + exit_plan_mode 的工具表
 */
export function appendPlanControlTools(tools: CustomTool[]): CustomTool[] {
    return [
        ...tools,
        enterPlanModeToolSchema as unknown as CustomTool,
        exitPlanModeToolSchema as unknown as CustomTool,
    ];
}

/**
 * 计划模式强引导片段（由 systemPrompt.ts 拼入【计划模式】段段首）：把「非平凡任务先规划」立为默认动作，
 * 给出可操作的非平凡判据，扭转 DeepSeek 在无强约束下倾向直接动手、从不调 enter_plan_mode 的问题。
 * 与 enterPlanModeToolSchema.description 呼应——让模型自觉在首轮对复杂任务发出进入计划模式信号。
 */
export const PLAN_MODE_AUTO_ENTER_HINT = `【任务分类（收到实现类请求时的首个动作）】先判断复杂度，再决定是否先规划：
- **非平凡任务**（满足任一即算：涉及多个文件改动 / 需要架构决策 / 实现路径不确定 / 高风险操作 / 预估 ≥3 个步骤）→ **默认先调用 enter_plan_mode 进入计划模式**：以只读方式专注调研、理清现状与改造点，再调用 exit_plan_mode 提交完整实现方案（要改哪些文件、具体怎么改、为何这么做、有什么风险与取舍），方案经用户审批后才进入实现阶段。
- **简单任务**（单文件、单行修复、明确的小调整、纯查询或解释）→ 无需规划，直接实现或作答。
- 判据示例：「新增/实现一个功能模块」「重构/改造 XX 子系统」「把 A 迁移到 B」「调整整体数据流」→ 非平凡，先规划；「改一下第 N 行的变量名」「解释这段代码」「跑一下测试」→ 简单，直接做。`;
