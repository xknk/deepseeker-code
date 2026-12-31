/**
 * @file llm/providers/shared/errors.ts
 * @description 厂商共享错误分类器（智谱接入方案 §3.2，2026-12-18）：**工厂 + 厂商参数注入**。
 *
 *  openai SDK 包装（APIConnectionError）与 undici cause 链（terminated / UND_ERR_SOCKET…）的判定是
 *  协议层知识——shared 原样共享；但**关键词/错误码是厂商级的**：DeepSeek 是英文长词
 *  （context_length_exceeded / This model does not support image），智谱是数字码 + 中外文案
 *  （P8/P9 探针实测：`400/1261「Prompt exceeds max length」`英文、`400/1210「messages.content.type
 *  参数非法，取值范围 ['text']」`中文、`429/1305「该模型当前访问量过大」`、`401/401「令牌已过期…」`）。
 *  纯共用英文正则会全线漏判 → 超长不触发强制压缩重试、非视觉贴图不降级、限流不重试。
 *  故抽取形态 = 本工厂：协议级骨架在此，厂商码/正则经参数注入（deepseek 传现值行为逐字节不变）。
 */
import { APIConnectionError } from "openai";
import { LLMProvider } from "../../provider.ts";

/** 厂商级错误判据参数（makeErrorClassifiers 的注入面）。 */
export type ErrorClassifierParams = {
    /** 上下文超长：status 门槛 + 厂商 error.code 白名单 + message 兜底正则（code 或正则任一命中即真）。 */
    contextLength: { statuses: number[]; codes: string[]; re: RegExp };
    /** 非视觉模型贴图：status 门槛 + 判据。codes 存在时 = code 命中 **且** msgRe 命中
     *  （智谱 1210 是通用参数错码——「该模型始终思考，不支持关闭思考」也是 1210，不能裸判 code，
     *  必须叠加 message 特征）；codes 缺省时 = msgRe 命中 **或** codeRe 命中（DeepSeek 宽匹配）。 */
    imageUnsupported: { statuses: number[]; msgRe: RegExp; codeRe?: RegExp; codes?: string[] };
    /** 429 中「重试无意义」的厂商 error.code（智谱 1113 = key/端点不匹配或无余额——429 形态但
     *  重试无意义，2026-12-18 探针 P1/P9 实测）。缺省 []（DeepSeek 429 一律可重试，行为不变）。 */
    transientNoRetryCodes?: string[];
    /** ★ #28 卡 7（2026-12-31）模型不可用白名单（计划期模型退化判据）：结构化状态码/业务码判定，
     *  不靠文案正则硬猜。两白名单独立 OR：statuses 命中（401 无权限/402 欠费/404 模型不存在）或
     *  codes 命中（429 形态厂商欠费码如 1113）→ 不可用；429 真限流/5xx/请求格式 400 不命中。
     *  msgRe 保留为可选字段（个别厂若需文案特征叠加时用，当前两厂均不需要）。 */
    modelUnavailable?: { statuses: number[]; codes: string[]; msgRe?: RegExp };
};

/** DeepSeek/OpenAI 兼容协议共享的「瞬时网络层」正则（协议层知识，厂商原样共享）。 */
export const TRANSIENT_NET_RE = /ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|socket hang up|fetch failed|network error|write EPIPE|other side closed|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_CLOSED/i;

/** 沿 cause 链收集 message / code 文本（最多 5 层，防环）：undici 把真实原因埋在 cause 里
 *  （流中断外层是裸 `terminated`，下一层才是 `other side closed` / `UND_ERR_SOCKET`）。 */
export const errorChainBlob = (e: any): string => {
    const parts: string[] = [];
    let cur: any = e;
    for (let i = 0; i < 5 && cur; i++) {
        if (typeof cur.message === "string") parts.push(cur.message);
        if (typeof cur.code === "string") parts.push(cur.code);
        cur = cur.cause;
    }
    return parts.join(" | ");
};

/** 读取 openai SDK 错误的业务码：SDK 把响应体 error 对象挂 e.error，裸对象（桩/回放）走 e.code。 */
export const errCodeOf = (e: any): unknown => e?.error?.code ?? e?.code;

/**
 * 错误分类器工厂：注入厂商参数，产出 LLMProvider 四个错误分类器（签名/语义与原 deepseek 内联版逐字节一致）。
 * - isContextLengthError → 强制压缩后重试本轮（streamInference 超长降级链的开关）
 * - isImageUnsupportedError → 记能力 + 折叠为文本占位重试一次（乐观直发降级链）
 * - isTransientError → 429/5xx/连接级失败原请求重试（streamInference 短次数预算）
 * - isConnectivityError → 本机网络/代理层不可达（独立长预算；语义 ⊆ isTransientError）
 */
export const makeErrorClassifiers = (p: ErrorClassifierParams) => {
    const noRetryCodes = p.transientNoRetryCodes ?? [];

    /**
     * 识别「上下文超长」错误（DeepSeek: context_length_exceeded；智谱: 1261「Prompt exceeds max length」）。
     * 仅此类错误可降级（强制压缩后重试本轮）；其它 400（如参数非法）不在此列，走原终止路径。
     * 容错优先：宽匹配 status 门槛 + code/正则，避免因 SDK/Provider 错误体字段差异漏判。
     */
    const isContextLengthError = (e: any): boolean => {
        if (!e) return false;
        const status = e.status ?? e.response?.status;
        if (!p.contextLength.statuses.includes(status)) return false;
        const code = errCodeOf(e);
        const msg = typeof e.message === "string" ? e.message : "";
        return p.contextLength.codes.includes(String(code)) || p.contextLength.re.test(msg);
    };

    /**
     * 识别「模型不支持图片输入」错误（零配置多模态的降级信号）。
     * 容错优先：漏判代价 = 用户整轮失败（高），误判代价 = 一次多余重试 + 一条可被 env=1 翻案的
     * 缓存（低）。先排除 contextLength——智谱两族都走 400，正则面不相交也防御性再排除一次防误吞。
     */
    const isImageUnsupportedError = (e: any): boolean => {
        if (!e || isContextLengthError(e)) return false;
        const status = e.status ?? e.response?.status;
        if (!p.imageUnsupported.statuses.includes(status)) return false;
        const code = errCodeOf(e);
        const msg = typeof e.message === "string" ? e.message : "";
        const codeStr = typeof code === "string" ? code : "";
        if (p.imageUnsupported.codes) {
            return p.imageUnsupported.codes.includes(String(code)) && p.imageUnsupported.msgRe.test(msg);
        }
        return p.imageUnsupported.msgRe.test(msg) || (p.imageUnsupported.codeRe ? p.imageUnsupported.codeRe.test(codeStr) : false);
    };

    /**
     * 识别 API「瞬时」错误（可安全原样重试）：429 限流、5xx 服务端错误、连接级网络复位/超时。
     * 漏判代价 = 用户被一次偶发限流/抖动中断长任务（高），误判代价 = 多一次廉价重试（低），故取宽匹配。
     * ★ 429 内的厂商不可重试码例外（智谱 1113：key/端点不匹配或无余额——重试无意义，快速失败比长等有用）。
     *
     * ★ openai SDK v6 连接错误包装（2026-12-09 生产实证补）：一切 fetch 层失败被包成 APIConnectionError
     *   （message 恒为 "Connection error."，超时子类恒为 "Request timed out."），真实原因（ECONNREFUSED 等）
     *   藏在 cause 链里——两个旧正则都不命中 → 流式路径判非瞬态、不重试。instanceof 之外保留 message
     *   兜底（桩/回放 provider 无 SDK 类型）。
     * ★ 流读中断补判（2026-12-14 生产实证，run eea88ee6 第 13 轮）：undici 在响应体传输中途被掐断时抛裸
     *   `TypeError: terminated`，cause 才是真实原因。① 裸 `terminated` 精确判定；② 沿 cause 链取
     *   message/code 一并匹配。用户中止自有 signal.aborted 门控，不会误吞。
     */
    const isTransientError = (e: any): boolean => {
        if (!e) return false;
        const status = e.status ?? e.response?.status;
        if (status === 429) {
            if (noRetryCodes.length === 0) return true;
            return !noRetryCodes.includes(String(errCodeOf(e)));
        }
        if (status >= 500 && status <= 599) return true;
        if (e instanceof APIConnectionError) return true;   // 含子类 APIConnectionTimeoutError
        const msg = typeof e.message === "string" ? e.message : "";
        if (/^Connection error\.$|^Request timed out\.$/i.test(msg)) return true;
        // 流读中断：undici 的 TypeError message 恒为裸 terminated（精确匹配，避免吞掉「terminated by user」类业务错误）
        if (/^terminated$/i.test(msg.trim())) return true;
        return TRANSIENT_NET_RE.test(errorChainBlob(e));
    };

    /** 连接不可达（本机网络/代理层）与「服务端可达但限流/故障」分流（2026-12-14 用户实测）：
     *  人工开关本机代理时端口瞬间关闭，请求 11~18ms 即失败（ECONNREFUSED / terminated）；链路恢复靠人手
     *  （点托盘→代理软件重启→生效，十几秒到一分钟）——streamInference 据此给独立的长时间预算，
     *  而 429/5xx 仍走短次数预算（账号级限流等不起，快速失败比长等有用）。
     *  429/5xx 明确排除：服务端既然回了状态码，说明连接本身是通的，不属「等网络恢复」场景。
     *  语义上 ⊆ isTransientError（凡本函数认的，后者必认）。 */
    const isConnectivityError = (e: any): boolean => {
        if (!e) return false;
        const status = e.status ?? e.response?.status;
        if (status === 429 || (status >= 500 && status <= 599)) return false;
        if (e instanceof APIConnectionError) return true;   // 含子类 APIConnectionTimeoutError
        const msg = typeof e.message === "string" ? e.message : "";
        if (/^Connection error\.$|^Request timed out\.$|^terminated$/i.test(msg.trim())) return true;
        return TRANSIENT_NET_RE.test(errorChainBlob(e));
    };

    /**
     * ★ #28 卡 7（2026-12-31）识别「模型不可用」错误（计划期模型退化的运行期判据）：
     *  仅白名单形态命中——401（无权限）/ 402（欠费）/ 404（模型不存在）+ 厂商业务码
     *  （智谱 1113 欠费形态）。429 限流/5xx/网络错误/请求格式 400 一律不命中（照旧重试或报错）。
     *  可选挂载（p.modelUnavailable 缺省 = 工厂不产出本分类器）——replay 不挂，消费点可选调用天然不触发。
     */
    const isModelUnavailableError = p.modelUnavailable ? ((e: any): boolean => {
        const mu = p.modelUnavailable!;   // 闭包内判窄：p 只读，守卫成立后恒在
        if (!e) return false;
        // 语义：status 白名单 与 业务码白名单 是独立 OR 判定——
        //  status ∈ statuses → 不可用（401/402/404 结构化状态即证据）；
        //  code ∈ codes → 不可用（429 形态的厂商欠费码如 1113，HTTP 状态不在白名单也能凭码命中）；
        //  两者都不中（如 429+1305 真限流、400 参数错）→ 不认，走既有重试/报错路径。
        const status = e.status ?? e.response?.status;
        if (mu.statuses.includes(status)) return true;
        const code = String(errCodeOf(e) ?? "");
        return mu.codes.includes(code);
    }) : undefined;

    return { isContextLengthError, isImageUnsupportedError, isTransientError, isConnectivityError, isModelUnavailableError };
};

/** 类型自检：工厂产物必须满足 LLMProvider 的错误分类器签名（防漂移，编译期守门）。 */
export type SharedErrorClassifiers = ReturnType<typeof makeErrorClassifiers>;
const _satisfies: Pick<LLMProvider, "isContextLengthError" | "isImageUnsupportedError" | "isTransientError" | "isConnectivityError"> = null as unknown as SharedErrorClassifiers;
void _satisfies;