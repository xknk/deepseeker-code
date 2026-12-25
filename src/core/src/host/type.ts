/**
 * @file host/type.ts
 * @description 宿主（Host）抽象接口：把「核心引擎」与「前端形态」彻底解耦。
 *
 *  核心引擎（runAgent + 工具 + 安全策略）与前端无关，它只通过本文件定义的钩子与外界交互：
 *   - 审批怎么问、怎么收结果 —— 由各宿主自己决定；
 *   - 流式输出怎么渲染 —— 已由 runAgent 的 AsyncGenerator<AgentEvent> 解耦，各宿主自行迭代消费。
 *
 *  当前接入的宿主：
 *   - Web（HTTP/SSE）：host/webHost.ts —— 推 approval_request 到 SSE + 经 /api/approve 回传。
 *
 *  预留（接口已就位，暂不实现）：
 *   - CLI：终端打印 detail + readline y/n（in-process，无 token / 无端口）。
 *   - VSCode 插件：window.showInformationMessage / QuickPick（in-process，无 token / 无端口）。
 *
 *  要新增一个宿主，只需实现 RequestApprovalFn 并注入 RunAgentOptions.requestApproval，核心代码零改动。
 */

/** 审批请求元信息：告知宿主「为哪个工具、哪个工具调用、哪个会话」请求审批。 */
export interface ApprovalMeta {
    /** 工具名（如 run_command / edit_file） */
    toolName: string;
    /** 本次工具调用的唯一凭证（模型 tool_call_id），宿主可用它关联回传 */
    toolCallId: string;
    /** 所属会话 ID（Web 宿主据此做跨会话审批越权校验） */
    sessionId: string;
        /** ★ I-6（内核审查报告第三批，2026-10-20）：截断前的审批说明全文——detail 进审批流前经
         *  truncateApprovalDetail（2000 字符）防大帧，宿主若提供「查看完整 diff」入口（VSCode overlay）
         *  用本字段渲染全文。可选：带宽受限通道（SSE）可不附带。 */
        fullDetail?: string;
        /** ★ P1-B（终审，2026-11-19）：本次审批的触发原因。
         *  'provenance' = 内容/来源不可信（本回合消费过外部内容、或写入内容含权限类表述）——
         *  宿主应把它当【不可自动放行】处理：无人值守场景（batch）直接拒绝并留痕；交互场景
         *  照常弹审批，但不因「工具在白名单」而自动放行，也不因 allow-always 规则而免审。
         *  ★ 'outside-fence'（2026-12-11 围栏外写入审批制）：写目标落在全部围栏根之外——
         *  交互场景照常弹审批（批准记忆 = 目录级并入围栏）；无人值守场景与 provenance 同口径
         *  直接拒绝（写工作区外 = 工单外越权落盘）。宿主无感知可忽略，行为由 cause 消费方定义。
         *  缺省 undefined = 常规 safetyLevel / 权限规则触发（宿主既有行为不变）。
         *  ★ 'sensitive-file'（2026-12-25 分档）：目标命中敏感文件清单（.env/密钥/credentials）——
         *  无人值守场景（batch）与 provenance/outside-fence 同口径直接拒；交互场景弹审批，
         *  批准仅本次（宿主「会话/总是」记忆按钮对此 cause 不生效，guard 侧刻意不落豁免规则）。 */
        cause?: 'provenance' | 'safety' | 'permission' | 'classifier' | 'outside-fence' | 'sensitive-file';
    }

/**
 * 审批决策（对标 Claude Code 的三选一；I-4 扩出会话级记忆）：
 *  - 'allow-once'：仅本次放行，不记忆；
 *  - 'allow-session'：放行并写会话级 allow 规则（permissions.addSessionPermissionRule，纯内存），
 *    本会话内命中同作用域免审，会话结束即失效（对标 CC「本会话不再询问」）；
 *  - 'allow-always'：放行并把该工具写成持久 allow 规则（见 permissions.addPermissionRule），
 *    下次 checkPermission 直接命中免审；
 *  - 'deny'：拒绝。
 */
export type ApprovalDecision = 'allow-once' | 'allow-session' | 'allow-always' | 'deny';

/**
 * 审批结果形态（#18 拒绝附指令，2026-12-22）：宿主可返回对象携带用户原话（deny + note），
 * 返回裸 'deny' 的旧宿主零改动兼容。三个 allow 值语义不变——allow 记忆落表在 guard.ts 完成后
 * 由宿主只回传决策值，note 只对 deny 有意义（宿主不碰记忆表）。
 */
export type ApprovalOutcome = ApprovalDecision | { decision: 'deny'; message: string };

// ============ P2-12 结构化提问（ask_question 工具的宿主钩子）============

/** 一个可选项：label 为简短选项（展示 + 回传），description 为说明（可选）。 */
export interface QuestionOption {
    label: string;
    description?: string;
}

/** 模型向用户提问的请求（经 ask_question 工具 → ctx.requestQuestion → 宿主模态）。 */
export interface QuestionRequest {
    /** 问题正文（展示给用户）。 */
    question: string;
    /** 2-4 个选项。 */
    options: QuestionOption[];
    /** 多选（true）或单选（false/缺省）。 */
    multiSelect?: boolean;
}

/**
 * 用户的选择回传：selected 为被选选项的 label 数组（单选时长度 1；用户取消时为空数组）。
 * 用 label 而非下标回传——模型用人类可读 label 提问，回传 label 语义自洽。
 * freeText 为用户在「Other」自由输入档键入的原文（如粘贴 token/路径）：与选项互斥时 selected 为空，
 * 多选下可同时勾选选项并补充文字；两者皆空 = 取消。
 */
export interface QuestionAnswer {
    selected: string[];
    freeText?: string;
}

/**
 * 宿主提问钩子：ask_question 工具执行时调用，由宿主弹交互模态、阻塞至用户作答。
 * 未注入时（如 headless HTTP）ask_question 工具优雅降级（返回「不支持，请用纯文本提问」）。
 */
export type RequestQuestionFn = (req: QuestionRequest) => Promise<QuestionAnswer>;

// ============ IDE 桥（ide_open_file / ide_diagnostics / ide_run_task 三工具的宿主钩子）============

/** IDE 桥诊断条目：宿主在边界把 vscode.Diagnostic 映射成纯数据，vscode 类型不进 core。 */
export interface IdeDiagnosticItem {
    /** 相对工作区根的展示路径 */
    file: string;
    /** 1-based 行/列 */
    line: number;
    column: number;
    severity: 'error' | 'warning' | 'info';
    message: string;
    /** 诊断来源语言服务器/工具（'vue' | 'typescript' | 'eslint' …） */
    source?: string;
    code?: string | number;
}

/** IDE 动作请求（三动作 discriminated union，与 ide.ts 三工具一一对应）。 */
export type IdeActionRequest =
    | { action: 'open'; path: string; line?: number; column?: number }
    | { action: 'diagnostics'; path?: string; severity?: 'error' | 'warning' | 'all' }
    | { action: 'task'; name?: string };

export type IdeActionResult =
    | { ok: true; action: 'open'; message: string }
    | { ok: true; action: 'diagnostics'; items: IdeDiagnosticItem[]; truncated?: number }
    | { ok: true; action: 'task'; message: string }
    | { ok: false; message: string };

/**
 * 宿主 IDE 桥钩子：core 工具请求宿主执行 IDE 动作并拿回结构化结果。
 * 仅 VSCode 宿主注入；未注入时 ide_* 三工具经 validateEnvironment 自隐藏（不暴露给模型），
 * execute 内的兜底降级（仿 ask.ts）为第二层防御。
 */
export type RequestIdeActionFn = (req: IdeActionRequest) => Promise<IdeActionResult>;

/**
 * 宿主审批钩子：核心在执行 MUTATION/DANGER 工具前调用，由宿主决定放行/拒绝。
 * @param detail 工具声明的风险说明（已由核心瘦身，适合直接展示）
 * @param meta   审批元信息
 * @returns 审批结果（见 ApprovalOutcome：四态决策值，或 deny 附用户指示的对象形态）
 *
 * 各宿主实现要点：
 *  - Web：见 host/webHost.ts 的 createWebRequestApproval（/api/approve 回传 ApprovalDecision）。
 *  - CLI：cliHost.ts → Ink 审批模态（ApprovalModal 三选项），in-process 无 HTTP，模型无法程序化自批准。
 *  - VSCode（预留）：vscode.window 的 InformationMessage/QuickPick。
 */
export type RequestApprovalFn = (detail: string, meta: ApprovalMeta) => Promise<ApprovalOutcome>;
