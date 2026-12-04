/**
 * @file serve/strings.ts
 * @description serve 域用户可见文案（#15 屏显串英文输出化，2026-12-03）：handleUnifiedChat 兜底 final 等。
 *  形态公约：表体 `satisfies LocaleTable`（保字面量形状让取值方可调用），取值器 `xxxT()` 按调用时
 *  currentLocale() 分发（common/locale.ts）；键集一致性由 tests/i18n-parity.test.ts 钉死。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const SERVE_STRINGS = {
    zh: {
        /** runAgent 外层兜底（双保险）仍未发出 final 时的最终文案（chatProcessing 内外两道 catch）。 */
        agentCrashFinal: (msg: string) => `（agent 异常退出：${msg}）`,
        /** setup 阶段（建上下文/落盘等）异常逃逸的 final 文案（R-1 外层 catch）。 */
        sessionInitFail: (msg: string) => `（会话初始化失败：${msg}）`,
        // —— createServer.ts（HTTP 错误响应 message + 诊断）——
        errContentNotString: "content 必须为字符串",
        errAttachmentsShape: "attachments 必须为 {name?, mime, base64} 对象数组",
        errNeedSessionId: "需要 { sessionId: string }",
        errNoActiveTask: "未找到该会话的活跃任务（可能已结束）",
        errNeedSessionIdContent: "需要 { sessionId: string, content: string }",
        errSubsessionQueueUnsupported: "不支持向子会话排队",
        errInboxDisabled: "inbox steering 已禁用（DEEP_SEEK_INBOX=0）",
        errSessionNotRunning: "会话不在运行中（请直接 /api/chat 发送）",
        errNeedSessionIdUpTo: "需要 { sessionId: string, upToLineId?: string }",
        hooksHandlerCrash: "[express] /hooks 处理异常:",
        errInternalServer: "服务器内部错误",
        apiCrashLog: "接口执行崩溃:",
        errApiInternal: "服务器内部错误",
        unhandledRouteLog: "[express] 未处理路由异常:",
        // —— auth.ts（启动横幅/回退打印）——
        authTokenWritten: (file: string) => `🔑 AUTH TOKEN 已写入 ${file}（权限 0600），未打印到 stdout。`,
        authTokenWriteFail: (file: string, msg: string) => `🚮 写入 token 文件失败 (${file})：${msg}，回退打印：`,
        authTokenFallback: (token: string) => `  AUTH TOKEN（回退）: ${token}`,
        authTokenStdoutWarning: `⚠️ [安全] AUTH TOKEN 将打印到 stdout——若 stdout 被重定向/共享会导致 token 泄露。生产环境请改用环境变量 DEEPSEEKER_CODE_TOKEN（跨重启稳定）或 DEEPSEEKER_CODE_TOKEN_FILE（落盘权限 0600）。`,
        authTokenRunBlock: (token: string) => `  🔑 AUTH TOKEN（本次运行生成，重启即变）:\n   ${token}\n  设环境变量 DEEPSEEKER_CODE_TOKEN 可跨重启稳定。\n`,
        authTokenPersisted: (file: string) => `🔑 AUTH TOKEN 已落盘到 ${file}（权限 0600），未打印到 stdout。`,
        authTokenPersistAdvice: `  生产环境推荐设环境变量 DEEPSEEKER_CODE_TOKEN（跨重启稳定）或 DEEPSEEKER_CODE_TOKEN_FILE 指定路径。`,
        authTokenPersistFail: (file: string, msg: string) => `🚮 落盘 token 失败（${file}）：${msg}，回退打印到 stdout（请尽快改用 DEEPSEEKER_CODE_TOKEN）：`,
        // —— chatProcessing.ts（hook 拦截/注入标记）——
        promptDeniedByHook: (reason: string) => `🚫 [Hook 拦截] 本次输入被拒绝：${reason}`,
        noReasonGiven: "未提供原因",
        hookInjectMarker: (text: string) => `📎 [Hook 注入]\n${text}`,
    },
    en: {
        agentCrashFinal: (msg: string) => `(agent exited abnormally: ${msg})`,
        sessionInitFail: (msg: string) => `(session initialization failed: ${msg})`,
        // —— createServer.ts ——
        errContentNotString: "content must be a string",
        errAttachmentsShape: "attachments must be an array of {name?, mime, base64} objects",
        errNeedSessionId: "requires { sessionId: string }",
        errNoActiveTask: "No active task for this session (it may have finished)",
        errNeedSessionIdContent: "requires { sessionId: string, content: string }",
        errSubsessionQueueUnsupported: "Queueing input for sub-sessions is not supported",
        errInboxDisabled: "inbox steering is disabled (DEEP_SEEK_INBOX=0)",
        errSessionNotRunning: "Session is not running (send directly via /api/chat)",
        errNeedSessionIdUpTo: "requires { sessionId: string, upToLineId?: string }",
        hooksHandlerCrash: "[express] /hooks handler error:",
        errInternalServer: "internal server error",
        apiCrashLog: "API handler crashed:",
        errApiInternal: "internal server error",
        unhandledRouteLog: "[express] Unhandled route error:",
        // —— auth.ts ——
        authTokenWritten: (file: string) => `🔑 AUTH TOKEN written to ${file} (perms 0600); not printed to stdout.`,
        authTokenWriteFail: (file: string, msg: string) => `🚮 Failed to write token file (${file}): ${msg}; falling back to stdout:`,
        authTokenFallback: (token: string) => `  AUTH TOKEN (fallback): ${token}`,
        authTokenStdoutWarning: `⚠️ [Security] The AUTH TOKEN will be printed to stdout — leaking it if stdout is redirected/shared. In production set the DEEPSEEKER_CODE_TOKEN env var (stable across restarts) or DEEPSEEKER_CODE_TOKEN_FILE (written with perms 0600).`,
        authTokenRunBlock: (token: string) => `  🔑 AUTH TOKEN (generated for this run, changes on restart):\n   ${token}\n  Set the DEEPSEEKER_CODE_TOKEN env var to keep it stable across restarts.\n`,
        authTokenPersisted: (file: string) => `🔑 AUTH TOKEN persisted to ${file} (perms 0600); not printed to stdout.`,
        authTokenPersistAdvice: `  For production, set the DEEPSEEKER_CODE_TOKEN env var (stable across restarts) or DEEPSEEKER_CODE_TOKEN_FILE to choose the path.`,
        authTokenPersistFail: (file: string, msg: string) => `🚮 Failed to persist token (${file}): ${msg}; printing to stdout as fallback (switch to DEEPSEEKER_CODE_TOKEN soon):`,
        // —— chatProcessing.ts ——
        promptDeniedByHook: (reason: string) => `🚫 [Hook blocked] This input was denied: ${reason}`,
        noReasonGiven: "no reason provided",
        hookInjectMarker: (text: string) => `📎 [Hook injection]\n${text}`,
    },
} satisfies LocaleTable;

export const serveT = () => pickTable(SERVE_STRINGS);
