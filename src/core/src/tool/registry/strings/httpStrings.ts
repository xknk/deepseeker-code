/**
 * @file tool/registry/strings/httpStrings.ts
 * @description http_request / wait_http_ready（http.ts）的用户可见结果串双语词表（#15，2026-12-03）。
 *  范围公约：只收「结果/错误/审批 detail/进度」这类上屏串；schema description 数组（模型面）保持中文。
 *  形态公约：表体 `satisfies LocaleTable`，取值器 `httpT()` 按调用时 currentLocale() 分发；键集一致性
 *  由 tests/i18n-parity.test.ts 钉死。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const HTTP_STRINGS = {
    zh: {
        // —— http_request 审批/校验 ——
        approvalTitle: "⚠️【HTTP 请求审批】",
        approvalFooter: "（将发起网络请求；默认放行 localhost/内网便于联调，仍拦云元数据；响应会进入云端模型上下文，请确认不含敏感回传）",
        badMethod: (method: string, allowed: string) => `[http_request] 不支持的方法：${method}（允许 ${allowed})`,
        badUrl: (url: string) => `[http_request] URL 不合法：${url}`,
        protocolDenied: (protocol: string) => `[http_request] 仅允许 http/https，拒绝 ${protocol}`,
        // —— http_request 响应渲染 ——
        noContentType: "(无)",
        bodyTruncated: (maxBytes: number) => `\n[... ⚠️ 响应体过大，已截断（原始约 ≥ ${maxBytes} 字节或超出 max_length） ...]`,
        non2xxMark: "（非 2xx，请确认是否符合预期）",
        headersLine: (bits: string) => `[响应头] ${bits}`,
        emptyBody: "(空响应体)",
        httpTimeout: (seconds: number, href: string) => `[http_request 超时]：${seconds}s 内未响应：${href}`,
        httpAborted: (href: string) => `⏹️ [http_request 已中止]：用户中断：${href}`,
        httpFail: (method: string, msg: string) => `[http_request 失败 | ${method}]：${msg}`,
        // —— wait_http_ready ——
        waitBadUrl: (url: string | undefined) => `[wait_http_ready] URL 不合法：${url}`,
        waitProtocolDenied: (protocol: string) => `[wait_http_ready] 仅允许 http/https，拒绝 ${protocol}`,
        waitLoopbackDenied: (hostname: string) => `[wait_http_ready] 仅支持本地地址（localhost/127.x/[::1]），拒绝 ${hostname}。外部 URL 请用 http_request（DANGER 审批）发起。`,
        waitNotStarted: "尚未发起探测",
        waitAborted: (seconds: number) => `⏹️ [wait_http_ready 已中止]：用户中断（已等待 ${seconds}s）`,
        waitReady: (href: string, status: number, statusText: string, attempts: number, seconds: number) => `✅ 服务就绪 ${href}（HTTP ${status}${statusText ? " " + statusText : ""}，第 ${attempts} 次探测，耗时 ${seconds}s）`,
        waitMismatch: (status: number, statusText: string, expect: number) => `HTTP ${status} ${statusText}（期望 ${expect}，继续等）`,
        waitProbeTimeout: "探测超时（服务未响应）",
        waitConnFail: (msg: string) => `连接失败：${msg}`,
        waitProgress: (href: string, remaining: number, lastLine: string) => `仍在等待 ${href}（剩余 ${remaining}s）：${lastLine}`,
        waitTimeout: (timeoutS: number, attempts: number, lastLine: string) => `[wait_http_ready 超时]：${timeoutS}s 内未就绪（共 ${attempts} 次探测）。最后状态：${lastLine}`,
        waitClue: (clue: string) => `\n响应 body 摘要：${clue}`,
    },
    en: {
        // —— http_request approval/validation ——
        approvalTitle: "⚠️【HTTP request approval】",
        approvalFooter: "(This makes a network request; localhost/intranet allowed by default for local dev, cloud metadata always blocked; the response enters the cloud model's context — confirm it carries no sensitive callback data)",
        badMethod: (method: string, allowed: string) => `[http_request] unsupported method: ${method} (allowed: ${allowed})`,
        badUrl: (url: string) => `[http_request] invalid URL: ${url}`,
        protocolDenied: (protocol: string) => `[http_request] only http/https allowed; refused ${protocol}`,
        // —— http_request response rendering ——
        noContentType: "(none)",
        bodyTruncated: (maxBytes: number) => `\n[... ⚠️ Response body too large, truncated (raw ≈ ≥ ${maxBytes} bytes or over max_length) ...]`,
        non2xxMark: " (non-2xx — confirm this is expected)",
        headersLine: (bits: string) => `[headers] ${bits}`,
        emptyBody: "(empty body)",
        httpTimeout: (seconds: number, href: string) => `[http_request timeout]: no response within ${seconds}s: ${href}`,
        httpAborted: (href: string) => `⏹️ [http_request aborted]: interrupted by user: ${href}`,
        httpFail: (method: string, msg: string) => `[http_request failed | ${method}]: ${msg}`,
        // —— wait_http_ready ——
        waitBadUrl: (url: string | undefined) => `[wait_http_ready] invalid URL: ${url}`,
        waitProtocolDenied: (protocol: string) => `[wait_http_ready] only http/https allowed; refused ${protocol}`,
        waitLoopbackDenied: (hostname: string) => `[wait_http_ready] loopback addresses only (localhost/127.x/[::1]); refused ${hostname}. For external URLs use http_request (DANGER approval).`,
        waitNotStarted: "probe not started yet",
        waitAborted: (seconds: number) => `⏹️ [wait_http_ready aborted]: interrupted by user (waited ${seconds}s)`,
        waitReady: (href: string, status: number, statusText: string, attempts: number, seconds: number) => `✅ Service ready at ${href} (HTTP ${status}${statusText ? " " + statusText : ""}, probe #${attempts}, ${seconds}s)`,
        waitMismatch: (status: number, statusText: string, expect: number) => `HTTP ${status} ${statusText} (expected ${expect}; still waiting)`,
        waitProbeTimeout: "probe timed out (service did not respond)",
        waitConnFail: (msg: string) => `connection failed: ${msg}`,
        waitProgress: (href: string, remaining: number, lastLine: string) => `still waiting for ${href} (${remaining}s left): ${lastLine}`,
        waitTimeout: (timeoutS: number, attempts: number, lastLine: string) => `[wait_http_ready timeout]: not ready within ${timeoutS}s (${attempts} probes total). Last status: ${lastLine}`,
        waitClue: (clue: string) => `\nResponse body excerpt: ${clue}`,
    },
} satisfies LocaleTable;

export const httpT = () => pickTable(HTTP_STRINGS);
