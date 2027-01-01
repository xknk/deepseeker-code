/**
 * @file tool/type.ts
 * @description 工具系统的核心协议定义：
 *  1) 安全等级枚举 ToolSafetyLevel、执行状态枚举 ToolExecutionResultStatus；
 *  2) 运行时上下文 ToolContext（会话、中止信号、深度、审批通道等）；
 *  3) 终极工具协议 CustomTool —— 兼容 OpenAI Tool Call，并扩展执行调度 / 安全风控 /
 *     并发锁 / 上下文裁剪 / 环境断言 / 防幻觉校验 / 终端渲染等工业级字段。
 */
import OpenAI from "openai";
import { RunAgentEvents, PermissionMode, AuxUsageReporter } from "@/agent/type.ts";
import { UIEvent } from "@/observability/type.ts";
import { RequestApprovalFn, RequestQuestionFn, RequestIdeActionFn } from "@/host/type.ts";

export const MAX_AGENT_DEPTH = 3;

/**
 * ============================================================================
 * 1. 基础枚举与核心状态定义 (Enums & core statuses)
 * ============================================================================
 */

/**
 * 安全等级：供执行层做初筛，是极致自动化与绝对安全的平衡点
 */
export enum ToolSafetyLevel {
    /** 读操作（如查看文件、搜索、查看 git 状态），完全免审批，保障流畅度 */
    SAFE = 'safe',
    /** 写操作（如修改文件、创建目录、本地 commit），用户配置了 --yes 或免审目录时可自动放行 */
    MUTATION = 'mutation',
    /** 高危系统操作（如执行任意 BASH 命令、删除、对外网络请求），必须强制弹窗拦截审批 */
    DANGER = 'danger'
}

/**
 * 工具底层硬编码断言的执行状态结果（verifyResult 专用）
 * 用于防止大模型对错误日志产生幻觉（如选择性无视编译报错）
 * ★ #8b（2026-09-16）：死枚举 TIMEOUT/ABORTED 删除（零生产零消费——超时/中止在执行层分别由
 *   collectToolResult 熔断分支与 abortSignal 驱动，从不经本枚举表达）。
 */
export enum ToolExecutionResultStatus {
    SUCCESS = 'success',
    FAILED = 'failed'
}

/**
 * 结构化工具结果（#8b，2026-09-16）：execute 可返回；缺省 string 返回视为 success。
 * **ok 判定唯一来源**——执行层不再做任何文案前缀嗅探（FAILED_PREFIXES/explicitOk 已退役），
 * 动态透传的命令 stdout 恰以 "❌" 等前缀开头不再被误判失败。
 */
export type ToolExecuteResult = {
    /** 面向模型的文本（与旧字符串结果同视：脱敏 → 截断 → outputFilter 照常生效） */
    content: string;
    status: 'success' | 'failed';
    /** 失败归类（与 verifyResult.errorCategory 对齐）：syntax=调用形态错，runtime=执行期错误，permission=拒绝/越权，unknown=未分类 */
    errorCategory?: 'syntax' | 'runtime' | 'permission' | 'unknown';
    /**
     * ★ 视觉读取（read_image）：随结果附带的图像，调度层在其后注入一条独立 user 消息承载
     *  （OpenAI 兼容端点不接受 tool role 携带 image part——直接塞 tool 消息会 400）。
     *  base64 只存此字段，content 文本绝不内联（base64 三不进红线：不进 token 估算/索引扫描/摘要批次）。
     *  生命周期与 image_url parts 同规：vision 关闸折叠、跨 run 衰减折叠、估算按张计价。
     */
    images?: Array<{ name?: string; mime: string; base64: string }>;
    /** ★ #28 卡 1（2026-12-31）收尾提醒闸信号：true = 本次提问没拿到回答（宿主无提问通道 / 请求异常 /
     *  用户取消未选）。ask_question 出口带标记，执行层原样抄到 ToolCallState → outcome——收尾提醒
     *  据此判定「模型在等用户」不推轮。仅结构化标记，不改变 status/ok 语义。 */
    awaitingUser?: boolean;
};

/**
 * 把已带前缀的文本包成结构化失败——供中间层把字符串契约升格为结构化出口
 * （如 subagent 内部 result.output 为纯文本契约，spawn_agent 在工具出口统一结构化）。
 */
export const asToolFailure = (content: string, errorCategory: ToolExecuteResult['errorCategory'] = 'runtime'): ToolExecuteResult =>
    ({ content, status: 'failed', errorCategory });

/**
 * 失败文案统一工厂（#8b 起返回结构化 ToolExecuteResult，content 仍为 `❌ ${msg}`）：
 * 一切面向模型的失败/拒绝/越界/超时提示**必须经本工厂出口**——文本前缀保证人类/模型可读性，
 * status:'failed' 保证执行层结构化判失败（不再依赖前缀嗅探）。
 * tests/tool-failure-consistency.test.ts 扫描工具出口的裸失败文案——写不对就过不了测试。
 */
export const toolFailure = (msg: string, errorCategory: ToolExecuteResult['errorCategory'] = 'runtime'): ToolExecuteResult =>
    asToolFailure(`❌ ${msg}`, errorCategory);


/**
 * ============================================================================
 * 2. 运行时上下文定义 (Runtime Context)
 * ============================================================================
 */

/**
 * 完整的 Agent 运行时上下文，维持工具执行期间的状态连续性
 */
export interface ToolContext {
    // ---- 基础运行时标识 ----
    sessionId: string;
    /** 用户手动中止、全局超时或财务熔断触发的信号，工具内部的长任务（如编译、安装）必须监听并响应 */
    abortSignal?: AbortSignal;
    /** 当前 Agent 嵌套调用的深度（1 -> MAX_AGENT_DEPTH） */
    depth: number;

    // ---- 终端持久化状态（解决 cd 失效与状态变脏的关键） ----
    /** 当前终端会话的物理工作目录（用于保持 cd 状态） */
    cwd?: string;
    /** 当前会话的环境变量集合 */
    env?: Record<string, string>;

    // ---- 策略与控制参数（针对大模型上下文剪裁） ----
    keepRecentUnits: number;
    compactRatio: number;
    modelWindow: number;
    parentSystemPrompt: string;

    // ---- 监控、事件与进度上报 ----
    events: RunAgentEvents;
    /** 面向前端的 UI 交互事件通道（审批请求等），供审批网关/工具通知前端 */
    onUIEvent?: (evt: UIEvent) => void;
    /** 宿主审批钩子（前端无关）：MUTATION/DANGER 工具执行前由 guard 调用，宿主决定放行/拒绝。未注入时默认拒绝。 */
    requestApproval?: RequestApprovalFn;
    /** P2-12 宿主提问钩子：ask_question 工具经此向用户结构化提问（阻塞至用户作答）。仅交互式 CLI 注入。 */
    requestQuestion?: RequestQuestionFn;
    /** IDE 桥钩子：ide_* 三工具经此请求宿主（VSCode）执行打开文件/读诊断/跑任务。未注入时工具自隐藏。 */
    ideAction?: RequestIdeActionFn;
    /** 权限模式透传（spawn_agent 子 agent 继承父级 auto mode）：auto=分类器智能放行；缺省 default。 */
    permissionMode?: PermissionMode;
    /** ★ 父 run 实际生效模型（runAgent 构造 toolCtx 时注入 effectiveModel，方案 B 继承修正 2026-12-18）：
     *  spawn_agent/run_workflow 未声明模型时缺省继承父模型——替代旧「回退 env 常量 MODEL_NAME」行为
     *  （对标 CC「缺省继承父会话模型」），消除「强模型会话里匿名子代理悄悄降档到 env 默认」的可感知不一致。
     *  优先级末层消费（resolveSubagentModel：调用参数 > manifest.model > env > 本值）。 */
    model?: string;
    /** 允许工具在异步执行期间，实时向终端用户刷新进度文字（如 "正在下载依赖包 45%..."）。
     *  已注入默认实现：runAgent 构造 toolCtx 时将其转发为 tool.progress UIEvent 推前端（onUIEvent）。 */
    emitProgress?: (message: string) => void;
    /** P3-8 run 级 read_file 读取追踪（absPath → mtime + 次数）：重复读同一文件时结果头标
     *  「第 N 次读取（本 run）· 内容自上次读取未变更/已变更」，让模型自决是否还需要重读。
     *  ★ 刻意不做结果缓存/截断——压缩后旧读取可能已出上下文，硬缓存会饿死模型（只做信息标注）。 */
    readTracker?: Map<string, { mtimeMs: number; count: number }>;
    /** 子 run 成本回灌父累计器（成本信任链第二环 E1）：runSubagent 经此把子 runAgent 总花费报给父，
     *  父在轮边界预算检查时天然包含子 run 花费（父预算自动继承约束）。runAgent 构造 toolCtx 时注入。 */
    reportCost?: (yuan: number) => void;
    /** 按次计费工具成本上报（DeepSeek Search/Fetch 接入）：web_search/web_fetch 等按次计费后端在
     *  成功调用后经此上报当次花费（元），runAgent 汇入 run 级账本工具账（runLedger）→ receipt/usageLog 落盘
     *  并并入预算累计器（E2 圈）。命名呼应 reportCost（E1）。DEEP_SEEK_TOOL_COST=0 时 runAgent 不注入
     *  （回退开关：成本链异常时保结算单不脏）。 */
    toolCostSink?: (yuan: number) => void;
    /** 辅助模型用量上报（成本信任链 P0-2）：auto 档风险分类器的 aux 调用经此回传 runAgent 计价入账
     *  （汇入账本辅助账（runLedger）→ receipt/usageLog + 预算圈）。runAgent 构造 toolCtx 时注入 reportAuxUsage。 */
    onAuxUsage?: AuxUsageReporter;
    /** ★ 子任务预算熔断探测（内核审查报告 P1-5）：父级注入的闭包，返回 true=父预算已耗尽、子任务应立即中止。
     *  主 run 不设（自身熔断在轮边界自管）；spawn_agent/run_workflow 经 ToolContext → 子 runAgent options
     *  透传，子 runAgent 在每轮边界探测，命中即 stopReason='limit' 收尾——父级不再等子 run 全额烧完才知道超支。 */
    budgetCheck?: () => boolean;
}


/**
 * ============================================================================
 * 3. 终极工具协议定义 (Ultimate Custom Tool Specification)
 * ============================================================================
 */

/**
 * 终极全自动化终端 CustomTool 协议定义
 * 完全兼容 OpenAI Tool Call 标准，并扩展了工业级 Agent 所需的全套工程护城河字段
 */
export type CustomTool = OpenAI.Chat.Completions.ChatCompletionTool & {
    function: {
        /* ================= 3.1 执行与调度层 (Execution & Scheduling) ================= */

        /**
         * 工具核心执行逻辑
         * - 支持返回 AsyncGenerator 以实现流式输出（如 tail -f 的实时日志或长任务进度）
         * - 返回 string 视为 success；失败经 toolFailure() 返回结构化 ToolExecuteResult（#8b），
         *   执行层按 status 判 ok，不再嗅探文案前缀
         */
        execute: (args: any, ctx: ToolContext) => Promise<string | ToolExecuteResult> | AsyncGenerator<string | ToolExecuteResult>;

        /**
         * 是否可以同步执行
         * - true: 阻塞后续步骤，执行层必须等待其返回
         * - false: 允许后台异步挂起（例如启动一个本地 Web Dev Server）
         */
        isSync: boolean;

        /* ================= 3.2 安全与风控层 (Security & Approvals) ================= */

        /**
         * 安全等级：供执行层进行自动化流转预判
         */
        safetyLevel: ToolSafetyLevel;

        /* ================= 3.2.1 策略声明层 (Strategy Declarations) =================
         *  五处「按工具名硬编码的中心名单」（undo/backup MUTATION_TOOLS、autoPermission AUTO_SCOPE 系列、
         *  permissions PRIMARY_ARG、planMode PLAN_ALLOWED_TOOLS、toolExecution move_file 特判）的结构性退役
         *  （后续路线 #8a，2026-09-16）：名单改读本层声明——新增工具只声明不动名单，漏声明 = fail-closed
         *  （多一次人工审批 / 计划期不可用），不再静默降级。防漂移断言见 tests/tool-declaration-drift.test.ts。 */

        /**
         * Undo 备份策略；存在即触发：undo 写前备份 + 保护路径检查 + 串行调度屏障（替代 MUTATION_TOOLS 名单）。
         * 值 = 备份策略，beforeMutationBackup 按此分发（restore 侧本就按 backupKind 分发，天然兼容新工具）：
         * - 'overwrite'：快照 args[path] 原内容（edit/write/notebook 类，文件不存在时自动记 creation_marker）
         * - 'create'：creation_marker（create 类，回退 = 删除新建文件）
         * - 'delete'：文件全文 / 目录整树快照（delete 类）
         */
        triggersUndo?: 'overwrite' | 'create' | 'delete';

        /**
         * 权限规则 ToolName(argGlob) 的主参数名（替代 permissions.ts PRIMARY_ARG 名单）。
         * 缺省 = 带作用域规则退化为按裸名匹配、allow-always 不持久化（宁窄勿宽的现状语义）。
         */
        primaryArg?: string;

        /**
         * 需保护路径硬规则检查的参数名列表（.git/.ssh/.aws/.deepseeker-code 等，guard.isProtectedWrite）。
         * 缺省：triggersUndo 工具为 ['path']，否则 []。move_file 以此声明双路径（['source','destination']），
         * 替代 toolExecution / autoPermission 里按名硬编码的 move_file 特判（P0-3 洞的声明化收口）。
         */
        pathArgs?: string[];

        /**
         * 分类器自动审批作用域（替代 autoPermission.ts AUTO_SCOPE / AUTO_DEFAULT_EXTRA / AUTO_AGGRESSIVE_EXTRA 三名单）：
         * - 'file'：default 档（工作区围栏 + 敏感文件 deny，按 pathArgs 取参）
         * - 'command'：default 档（COMMAND_DENY 灾难命令硬拒）
         * - 'aggressive'：仅 /auto 档（web / git_commit 类，prompt injection 重灾区或不可 undo）
         * - 'loopback'：default 档确定性免审，仅限【字面回环目标】127.0.0.1 / localhost / [::1]（可带端口；
         *   按 primaryArg 取 URL 判定，A3 2026-11-09）——本地联调零打扰；其余目标恒转人工，
         *   工具内 SSRF 闸（钉 IP / 元数据端点硬拦）独立生效不受影响。
         * 缺省 = 恒转人工审批（fail-closed，现状语义；如 notebook_edit 刻意不声明以维持恒人工审批）。
         */
        autoApproval?: 'file' | 'command' | 'aggressive' | 'loopback';

        /**
         * 计划模式白名单（替代 planMode.ts PLAN_ALLOWED_TOOLS 名单）。
         * ★ 评审修复 A5（2026-11-23，V9）语义：三态——
         *  - true               ：计划期（只读调研）显式可用（含非 SAFE 工具的显式豁免）；
         *  - 缺省（undefined）  ：按 safetyLevel 判定——SAFE 放行（只读调研是计划期的本职）、
         *                         非 SAFE（MUTATION/DANGER）拒绝（写工具 / 命令 / 后台任务等）；
         *  - false              ：显式排除——SAFE 但有理由不进计划期的工具（spawn_agent / run_workflow：
         *                         花钱且子代理可能写；stop_background_task：杀进程副作用；wait_http_ready：联网）。
         * 放行判定唯一出处：toolExecution.planToolAllowed（卡 3 后无第二路径）。
         */
        planAllowed?: boolean;

        /**
         * ★ 轮次终结声明（内核审查报告 P1-6 声明化收尾）：调用本工具即终结当前推理轮，调度层不把结果
         *  喂回模型续推——这是「流程形态」属性，随工具声明走，不再按名字特判。
         * - 'plan_exit'：终结并提交实现方案（exit_plan_mode 语义：调度层发 plan.proposed，上层审批）；
         * - 'plan_enter'：终结并请求进入计划模式（enter_plan_mode 语义：调度层发 plan.enterRequested）；
         * - true：通用终结——照常走全部门禁与 execute，结果只给用户不再续推（调度层 return terminal）。
         * 缺省 = 非终结（结果回喂模型，现状语义）。
         */
        terminal?: boolean | 'plan_exit' | 'plan_enter';

        /**
         * ★ 并行放行声明（P1-6）：false = 显式否决并行、强制串行调度（如 ask_question 阻塞等用户作答，
         *  与其它工具并发会乱序）。缺省不否决——canParallelize 按既有判据（SAFE 只读 + isSync 前台）自动推导。
         */
        parallelizable?: boolean;

        /**
         * ★ 参数语义声明（P1-6）：primaryArg 所指参数的语义类别，命令语义特判（命令拒绝清单 / 只读免审 /
         *  看门狗降级）按此识别「命令执行器」，不再按名字匹配 run_command / run_in_background。
         * - 'command'：primaryArg 是 shell 命令文本（run_command / run_in_background）；
         * - 'path'：主参数是文件路径（read_file / edit_file 等，缺省语义）；
         * - 'text'：主参数是自由文本。
         * 缺省视为非命令类（现状语义）。
         */
        argKind?: 'command' | 'path' | 'text';

        /**
         * ★ 子代理放行声明（P1-6）：false = 子 agent（spawn_agent/run_workflow 的子 run）不可用。
         * 缺省按宿主兜底名单（subagent.ts SUBAGENT_DENYLIST）判定——名单退化为未声明者的默认集合。
         */
        subagentAllowed?: boolean;

        /**
         * ★ 挂机批处理放行声明（P1-6）：false = 挂机 batch 工单（自动审批环境）不可用。
         * 缺省按 CLI 宿主兜底名单（batchRunner BATCH_DEFAULT_DENYLIST）判定，同上退化逻辑。
         */
        batchAllowed?: boolean;

        /**
         * 声明式风险标记（仅在 safetyLevel 为 MUTATION 或 DANGER 时被执行层消费）
         * - 真正的拦截由执行层统一完成，工具本身不感知弹窗协议
         * - string: 固定说明
         * - 回调函数: 结合参数和上下文动态生成更精准的提示（例如：显示具体的 git diff 或是即将被 rm 的路径）
         */
        requireApproval?: string | ((args: any, ctx: ToolContext) => string | Promise<string>);

        /**
         * ★ P0-A provenance 声明（评审修复批 2026-11-19）：true = 本工具的【输出】是外部内容
         * （网页/搜索结果/命令 stdout——可能携带不可信的注入文本）。此类工具成功执行后，同回合内
         * provenance 即视为命中（tool/provenance.ts）：声明 provenanceGate 的工具（如 memory_save）
         * 的既有 allow 规则不再免审。#8a 声明化纪律：新增外部内容源在此声明，执行层不按工具名特判。
         */
        externalContent?: boolean;

        /**
         * ★ 用户交互等待声明（2026-12-24 真机事故：ask_question 被 120s 安全网熔断）：true = 本工具
         * execute 内部合法地无限期等待用户输入（如 ask_question 挂模态等作答）——工具收集器的
         * 非流式安全网超时对本工具豁免（审批/方案条在 execute 之前的门禁期等待，不经收集器，天然免疫；
         * 本声明只管「execute 内部等用户」形态）。中止仍由 abortSignal 驱动，不受豁免影响。
         * #8a 声明化纪律：新增用户交互类工具在此声明，收集器不按工具名特判。
         */
        awaitsUser?: boolean;


        /**
         * ★ P0-A provenance 门（评审修复批 2026-11-19；评审终审 P1-A 扩三态 + 恒调用）：本工具的降权策略——
         * - 'confirm'：既有 allow 规则（含 allow-always 持久规则）本次不生效，强制转人工审批一次
         *   （审批 detail 应带外部内容警示——「可能源自不可信文本」）；
         * - 'reject'：直接拒绝执行（不发审批弹窗）——用于「外部来源绝不应触发的写入」硬闸
         *   （如 memory_save 的 project 源：随 git 扩散给所有克隆者，注入面 = 供应链投毒）；
         * - 'pass'：不干预，一切按 checkPermission / safetyLevel 既定语义（工具可据此在「无风险
         *   场景」上保住 allow-always 的零摩擦）。
         * ★ 判定时机（P1-A 修正）：门【总是】被调用，不再要求外层先命中 hasExternalContent——
         *   否则「内容级防线」（如 memory_save 对权限修饰语的检查）无从表达：投毒文本可能经
         *   read_file（未声明 externalContent）而非 web_fetch 进入上下文。是否看"本回合有无外部
         *   内容"由工具自己经 hasExternalContent(ctx.sessionId) 决定（已传 ctx）。
         * 函数形态可按 args 细分。缺省 = 无 provenance 门（现状语义，绝大多数工具如是）。
         */
        provenanceGate?: 'confirm' | 'reject' | 'pass' | ((args: any, ctx: ToolContext) => 'confirm' | 'reject' | 'pass');

        /**
         * 敏感数据动态脱敏标记（数据隐私与防外泄护城河）
         * 场景：DeepSeek 是云端模型，当本工具（如 read_file）读到**非敏感名文件**（如 config.js）
         * 中的内联密钥（apiKey/token 等）时，执行层在把文本发给云端前，会根据此策略将密钥替换为
         * `[MASKED_SECRET]`。
         * 注意：.env/.npmrc/.netrc/私钥/credentials 等敏感凭证文件不走本脱敏——read_file 在
         * isSensitiveReadTarget/assertReadable 处直接硬拒读取（模型拿不到内容），防泄密更彻底。
         */
        privacyMaskingRules?: RegExp[] | ((args: any, rawOutput: string) => string);

        /* ================= 3.3 并发与资源锁 (Concurrency & Workspace Locking) ================= */

        /**
         * 独占锁/并发控制标签（防止同一个 workspace 的状态被多线程改写导致脏数据）
         * - 当一个 `isSync: false` 的后台任务占有该锁时，后续相同锁特征的工具调用将被挂起或拒绝
         * - 返回 string 作为锁的物理标识（例如返回当前的敏感文件路径或 "bash_session_lock"）
         */
        exclusiveLock?: string | ((args: any, ctx: ToolContext) => string);

        /* ================= 3.4 上下文与 Token 优化层 (Context & Information Filtering) ================= */

        /**
         * 结果裁剪与压缩阈值（防范 DeepSeek 长上下文下被巨量日志或大文件撑爆）
         * 规定该工具返回结果的最大体积（字符数）。超过此限制执行层自动去中间留头尾截断（见 truncateToolResult）。
         */
        maxOutputCharacters?: number;

        /**
         * 工具结果的“动态可见性”过滤器（用户体验与大模型注意力的分离核心）
         * 场景：执行 `npm install` 产生了 2000 行依赖下载进度条。
         * - toUser: 终端用户需要实时看到的酷炫安装动画/流式字符。
         * - toModel: 真正喂给大模型上下文的纯净结论（例如：`"Successfully installed 45 packages."`）。
         * 已接线：toolExecution 据此把结果分为 toModel（写回 message 与 transcript）与 toUser（yield 给前端）。
         */
        outputFilter?: (rawOutput: string) => { toModel: string; toUser: string };
        /* ================= 3.5 环境自适应与引导 (Environment & Tool Hints) ================= */
        /**
         * 工具前置物理环境断言 (Environment Assertion)
         * 在把工具喂给大模型之前，先在本地执行此断言。如果返回 false，runAgent 会直接从工具列表中剔除该工具。
         * 场景：如 typescript 工具需要本地安装 typescript 包、web_search 需要配置 TAVILY_API_KEY，断言失败则根本不暴露给大模型，避免无效调用。
         */
        validateEnvironment?: (ctx: ToolContext) => boolean | Promise<boolean>;

        /**
         * 单次工具取消阈值（毫秒）—— 【刻意不消费】
         * 对标 Claude Code：CC 不在工具级挂固定定时器（会误杀合法的长构建/测试/install），而是用「每调用由模型
         * 可控的 timeout 参数」+ 后台模式。本框架沿用同一原则：取消统一由用户主动中断（ctx.abortSignal）驱动，
         * 长任务走 isSync:false 后台。故本字段保留定义但不接入执行层——别被「预留」字眼诱惑而重接（会引入误杀）。
         */
        timeoutMs?: number;

        /**
         * 确定性状态断言（硬编码防幻觉护城河）
         * 场景：工具运行完后，由工具底层逻辑直接分析 stdout/stderr，并强行返回状态。
         * 执行层如果收到 FAILED，会在给模型的 ToolResult 中置顶插入一行警告：
         * "【系统判定：执行失败】<verdict.summary>\n请正视下方输出，不要乐观假设成功。"
         * ★ #28 卡 6b（2026-12-31）：plain=true 时改为纯事实前缀（不打「执行失败」横幅不加训诫）——
         *   适用「非零退出码 ≠ 执行失败」的事实性失败（命令真的退出非零但成败语义由输出承载）；
         *   缺省/false 照旧横幅（缺退出码哨兵、进程被杀这类「结果不可信」仍需强提醒）。
         */
        verifyResult?: (rawOutput: string, ctx: ToolContext) => {
            status: ToolExecutionResultStatus;
            errorCategory?: 'syntax' | 'runtime' | 'permission' | 'unknown';
            summary?: string; // 强制喂给模型的第一句大白话结论
            plain?: boolean;  // ★ #28 卡 6b：true=纯事实呈现（无横幅无训诫），成败状态不变
        };

        /* ================= 3.8 多维终端交互与元数据 (UI & Metadata) ================= */
        // 已移除 displayStrategy / ToolStreamPayload（无消费方死字段，2026-08-06 清理）：
        //   displayStrategy 仅 todo 赋值但执行层无分支读取；ToolStreamPayload 在 collectToolResult 只收 string。
        //   需要面板/hidden 分流或 spinner/metrics 流式载荷时再加回。
    };
};
