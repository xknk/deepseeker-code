/**
 * @file tool/registry/strings/webStrings.ts
 * @description web_fetch / web_search（web.ts）的用户可见结果串双语词表（#15，2026-12-03）。
 *  范围公约：只收「结果/错误/审批 detail」这类上屏串；schema description 是模型面提示词工程串，
 *  **保持中文不进词表**（web.ts 内残留中文属预期，扫描闸门白名单已登记）。
 *  形态公约：表体 `satisfies LocaleTable`，取值器 `webT()` 按调用时 currentLocale() 分发
 *  （common/locale.ts）；键集一致性由 tests/i18n-parity.test.ts 钉死。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const WEB_STRINGS = {
    zh: {
        // —— SSRF 前置校验（ssrfGuard）——
        ssrfMetadataBlocked: (h: string) => `目标主机 ${h} 为云元数据端点，即便 allow_private 也拦截（防凭证窃取）`,
        ssrfLocalBlocked: (h: string) => `目标主机 ${h} 为本地地址（localhost/.local），已阻断；如需抓取本地服务请传 allow_private=true`,
        ssrfPrivateIpBlocked: (h: string, detail: string | undefined) => `目标主机 ${h} 本身是内网/可疑 IP 字面量（${detail}），已阻断 SSRF；如为正当需求请传 allow_private=true`,
        ssrfDnsPrivateBlocked: (h: string, detail: string | undefined) => `目标主机 ${h} DNS 解析到内网/回环/链路本地地址（${detail}），已阻断 SSRF；如为正当本地服务请传 allow_private=true（环境变量 WEB_FETCH_ALLOW_PRIVATE=1 可全局开启）`,
        ssrfDnsNoRecord: (h: string) => `目标主机 ${h} DNS 无解析记录（域名可能不存在或网络异常），非 SSRF 拦截；建议改用 web_search 或核对域名`,
        ssrfDnsFail: (h: string, detail: string) => `目标主机 ${h} DNS 解析失败（${detail}），非 SSRF 拦截；建议检查网络/DNS 或改用 web_search`,
        // —— API key 缺配（throw → toolFailure 上屏）——
        errNoDeepSeekKey: "未配置 DEEP_SEEK_API_KEY（与 LLM 调用同 key，DeepSeek 控制台申请）",
        errNoTavilyKey: "未配置 TAVILY_API_KEY",
        noTitle: "(无标题)",
        unknownType: "未知类型",
        unknownError: "未知错误",
        // —— web_search 结果 ——
        searchSitePathHint: (query: string, provider: string, host: string) => `[web_search | "${query}" | ${provider}]：0 命中——site: 后带了路径（site: 只接域名，带路径恒 0 条）。改用：site:${host} 页面标题或主题关键词`,
        searchNoResults: (query: string, provider: string) => `[web_search | "${query}" | ${provider}]：未找到相关结果。`,
        searchAnswerPrefix: (answer: string) => `💡 摘要: ${answer}\n\n`,
        searchTruncated: (query: string, provider: string, maxChars: number) => `[web_search | "${query}" | ${provider} | 已截断前 ${maxChars} 字符]`,
        searchHiddenTail: "\n[... ⚠️ 内容过长，已隐藏剩余部分，可调小 max_results ...]",
        // —— DNS 解析回调（进 SSRF detail，最终上屏）——
        dnsNoResult: "DNS 无解析结果",
        dnsPrivateBlocked: (address: string) => `DNS 解析到内网/保留地址 ${address}，已阻断 SSRF`,
        dnsMetadataBlocked: (address: string) => `DNS 解析到云元数据端点 ${address}，allow_private 下仍拦截（防凭证窃取）`,
        // —— 重定向保护（throw → 上屏）——
        redirectLoopExceeded: "重定向次数超出上限（疑似重定向环）",
        protocolNotAllowed: (protocol: string) => `仅允许 http/https 协议，拒绝 ${protocol}`,
        httpsDowngradeDenied: "拒绝 https→http 降级重定向",
        redirectMissingLocation: (status: number) => `重定向 ${status} 缺少 Location 头`,
        // —— web_fetch 审批 ——
        approvalFetch: (url: string, allowPrivate: boolean) => `⚠️【联网抓取审批】\n目标 URL: ${url}${allowPrivate ? "\n🔓 allow_private=true：已放行内网/回环地址（云元数据端点仍拦）" : ""}\n（将发起对外网络请求，且抓取到的内容会进入云端模型上下文；请确认 URL 来源可信、不含敏感回传数据）`,
        // —— web_fetch 执行结果 ——
        fetchBadUrl: (url: string) => `[抓取失败]：URL 格式不合法：${url}`,
        fetchProtocolDenied: (protocol: string) => `[安全熔断]：仅允许 http/https 协议，拒绝 ${protocol}`,
        fetchTruncatedDeepseek: (href: string, maxChars: number, total: number) => `[web_fetch | deepseek | ${href} | 已截断前 ${maxChars} 字符，原文共 ${total} 字符]`,
        fetchHiddenTail: (remaining: number) => `\n[... ⚠️ 内容过长，已隐藏剩余 ${remaining} 字符，可调大 max_length ...]`,
        fetchTimeout: (seconds: number, href: string) => `[抓取超时]：${seconds}s 内未响应：${href}`,
        fetchAborted: (href: string) => `⏹️ [已中止]：用户中断了抓取：${href}`,
        fetchFailDeepseek: (msg: string, hostname: string) => `[抓取失败 | deepseek]：${msg}（该后端对反爬/国际站点同样受限；可改用 web_search 从索引侧拿正文——site: 只接域名不带路径，例：site:${hostname} 页面标题或主题关键词）`,
        fetchFailHttp: (status: number, statusText: string, href: string) => `[抓取失败]：HTTP ${status} ${statusText}（${href}）`,
        contentTypeUnsupported: (contentType: string) => `⚠️ [内容类型不支持]：目标返回 ${contentType}（非文本），web_fetch 仅处理文本/HTML/JSON，已跳过。`,
        rawBytesTruncated: (maxBytes: number) => `\n[... ⚠️ 原始响应超过 ${maxBytes} 字节，已在抓取阶段截断，转换后内容可能不完整 ...]`,
        fetchTruncated: (href: string, maxChars: number, total: number) => `[web_fetch | ${href} | 已截断前 ${maxChars} 字符，原文共 ${total} 字符]`,
        fetchHiddenTailGeneric: (remaining: number) => `\n[... ⚠️ 内容过长，已隐藏剩余 ${remaining} 字符，可调大 max_length 或改用更精确的 URL ...]`,
        fetchTimeoutGeneric: (seconds: number, href: string) => `[抓取超时]：${seconds}s 内未响应：${href}`,
        fetchFail: (msg: string) => `[抓取失败]：${msg}`,
        // —— web_search 审批/执行 ——
        approvalSearch: (query: string) => `⚠️【联网搜索审批】\n搜索词: ${query}\n（将发起对外搜索请求，结果会进入云端模型上下文）`,
        searchTimeout: (seconds: number) => `[web_search 超时]：${seconds}s 内未响应。`,
        searchAborted: "⏹️ [已中止]：用户中断了搜索。",
        searchBingHint: "（可设 SEARCH_PROVIDER=bing 临时切回本地爬虫后端）",
        searchFail: (provider: string, msg: string, hint: string) => `[web_search 失败 | ${provider}]：${msg}${hint}`,
    },
    en: {
        // —— SSRF guard ——
        ssrfMetadataBlocked: (h: string) => `Target host ${h} is a cloud metadata endpoint — blocked even with allow_private (credential-theft guard)`,
        ssrfLocalBlocked: (h: string) => `Target host ${h} is a local address (localhost/.local) — blocked; pass allow_private=true to fetch local services`,
        ssrfPrivateIpBlocked: (h: string, detail: string | undefined) => `Target host ${h} is itself a private/suspicious IP literal (${detail}) — SSRF blocked; pass allow_private=true if this is legitimate`,
        ssrfDnsPrivateBlocked: (h: string, detail: string | undefined) => `Target host ${h} DNS resolves to private/loopback/link-local addresses (${detail}) — SSRF blocked; pass allow_private=true for legitimate local services (env WEB_FETCH_ALLOW_PRIVATE=1 enables globally)`,
        ssrfDnsNoRecord: (h: string) => `Target host ${h} has no DNS records (domain may not exist or network issue) — not an SSRF block; consider web_search or verify the domain`,
        ssrfDnsFail: (h: string, detail: string) => `Target host ${h} DNS resolution failed (${detail}) — not an SSRF block; check network/DNS or use web_search`,
        // —— missing API keys ——
        errNoDeepSeekKey: "DEEP_SEEK_API_KEY not configured (same key as LLM calls; get one from the DeepSeek console)",
        errNoTavilyKey: "TAVILY_API_KEY not configured",
        noTitle: "(no title)",
        unknownType: "unknown type",
        unknownError: "unknown error",
        // —— web_search results ——
        searchSitePathHint: (query: string, provider: string, host: string) => `[web_search | "${query}" | ${provider}]: 0 hits — a path was placed after site: (site: only accepts a bare domain; paths always yield 0). Use: site:${host} plus page-title or topic keywords`,
        searchNoResults: (query: string, provider: string) => `[web_search | "${query}" | ${provider}]: no relevant results found.`,
        searchAnswerPrefix: (answer: string) => `💡 Summary: ${answer}\n\n`,
        searchTruncated: (query: string, provider: string, maxChars: number) => `[web_search | "${query}" | ${provider} | truncated to first ${maxChars} chars]`,
        searchHiddenTail: "\n[... ⚠️ Content too long; the rest is hidden. Lower max_results ...]",
        // —— DNS resolution callbacks (feed SSRF detail) ——
        dnsNoResult: "DNS returned no records",
        dnsPrivateBlocked: (address: string) => `DNS resolves to a private/reserved address ${address} — SSRF blocked`,
        dnsMetadataBlocked: (address: string) => `DNS resolves to a cloud metadata endpoint ${address} — blocked even under allow_private (credential-theft guard)`,
        // —— redirect protection ——
        redirectLoopExceeded: "Redirect count exceeded the cap (suspected redirect loop)",
        protocolNotAllowed: (protocol: string) => `Only http/https protocols allowed; refused ${protocol}`,
        httpsDowngradeDenied: "Refused https→http downgrade redirect",
        redirectMissingLocation: (status: number) => `Redirect ${status} missing Location header`,
        // —— web_fetch approval ——
        approvalFetch: (url: string, allowPrivate: boolean) => `⚠️【Web fetch approval】\nTarget URL: ${url}${allowPrivate ? "\n🔓 allow_private=true: private/loopback addresses allowed (cloud metadata endpoints still blocked)" : ""}\n(This makes an outbound network request and the fetched content enters the cloud model's context; confirm the URL is trusted and carries no sensitive callback data)`,
        // —— web_fetch execution results ——
        fetchBadUrl: (url: string) => `[Fetch failed]: invalid URL format: ${url}`,
        fetchProtocolDenied: (protocol: string) => `[Circuit breaker]: only http/https protocols allowed; refused ${protocol}`,
        fetchTruncatedDeepseek: (href: string, maxChars: number, total: number) => `[web_fetch | deepseek | ${href} | truncated to first ${maxChars} of ${total} chars]`,
        fetchHiddenTail: (remaining: number) => `\n[... ⚠️ Content too long; ${remaining} chars hidden. Increase max_length ...]`,
        fetchTimeout: (seconds: number, href: string) => `[Fetch timeout]: no response within ${seconds}s: ${href}`,
        fetchAborted: (href: string) => `⏹️ [Aborted]: the user interrupted the fetch: ${href}`,
        fetchFailDeepseek: (msg: string, hostname: string) => `[Fetch failed | deepseek]: ${msg} (this backend is also limited by anti-scraping/international sites; use web_search to get content from the index — site: takes a bare domain without a path, e.g. site:${hostname} plus page-title or topic keywords)`,
        fetchFailHttp: (status: number, statusText: string, href: string) => `[Fetch failed]: HTTP ${status} ${statusText} (${href})`,
        contentTypeUnsupported: (contentType: string) => `⚠️ [Unsupported content type]: target returned ${contentType} (non-text); web_fetch handles text/HTML/JSON only — skipped.`,
        rawBytesTruncated: (maxBytes: number) => `\n[... ⚠️ Raw response exceeded ${maxBytes} bytes and was truncated at fetch time; converted content may be incomplete ...]`,
        fetchTruncated: (href: string, maxChars: number, total: number) => `[web_fetch | ${href} | truncated to first ${maxChars} of ${total} chars]`,
        fetchHiddenTailGeneric: (remaining: number) => `\n[... ⚠️ Content too long; ${remaining} chars hidden. Increase max_length or use a more precise URL ...]`,
        fetchTimeoutGeneric: (seconds: number, href: string) => `[Fetch timeout]: no response within ${seconds}s: ${href}`,
        fetchFail: (msg: string) => `[Fetch failed]: ${msg}`,
        // —— web_search approval/execution ——
        approvalSearch: (query: string) => `⚠️【Web search approval】\nQuery: ${query}\n(This makes an outbound search request; results enter the cloud model's context)`,
        searchTimeout: (seconds: number) => `[web_search timeout]: no response within ${seconds}s.`,
        searchAborted: "⏹️ [Aborted]: the user interrupted the search.",
        searchBingHint: " (set SEARCH_PROVIDER=bing to switch back to the local scraper backend temporarily)",
        searchFail: (provider: string, msg: string, hint: string) => `[web_search failed | ${provider}]: ${msg}${hint}`,
    },
} satisfies LocaleTable;

export const webT = () => pickTable(WEB_STRINGS);
