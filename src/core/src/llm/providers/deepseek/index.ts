/**
 * @file llm/providers/deepseek/index.ts
 * @description DeepSeek LLMProvider 实现：聚合 client + stream，搬迁 model.ts 的
 *  summarize / classifyRisk / 错误分类，实现 buildAssistantMessage（挂 reasoning_content 扩展字段）。
 *
 *  ★ reasoning_content 字段名在 deepseek provider 内仅两处出现：stream.ts（读取映射）+ 此处
 *    buildAssistantMessage（写入挂载）。通用 agent 层零感知该字段——为多厂商铺路（换 provider 即换思考字段协议）。
 *    （ReplayProvider 回放 DeepSeek wire 格式，自带同名字段读写，不在此约束内。）
 */
import { APIConnectionError } from "openai";
import { LLMProvider, AssistantParts } from "../../provider.ts";
import { Msg } from "@/session/contextCore.ts";
import { outMsg, toolMsg, MsgParams } from "../../type.ts";
import { getModel, AUX_MODEL_NAME } from "./client.ts";
import { streamChat, stripHistoricalReasoning } from "./stream.ts";
import { sanitizeChatMessages } from "@/llm/surrogateGuard.ts";
import { sliceHeadNoSplit } from "@/session/content.ts";
import type { AuxUsageReporter } from "@/agent/type.ts";

/**
 * 非流式摘要（走辅助模型 AUX_MODEL_NAME、关思考）：用于上下文压缩等不需流式的场景。
 * 从 llm/model.ts chatWithModelWithSummary 搬迁，逻辑等价。
 * ★ P0-2：opts.onAuxUsage 在成功响应后回传 usage——runAgent 按 AUX_MODEL_NAME 计价入账
 *   （成本信任链：辅助调用不入账则预算被压缩调用打穿）。旁路计量，回调抛错不影响摘要本体。
 */
const summarize = async (
    messages: Msg[],
    tools: toolMsg[] | undefined,
    opts: { signal?: AbortSignal; onAuxUsage?: AuxUsageReporter },
): Promise<outMsg> => {
    try {
        const requestBody = {
            messages: sanitizeChatMessages(stripHistoricalReasoning(messages)),   // ★ 出口剥离历史思考记录（压缩输入全价计费，省得最实）+ 孤立代理守门（2026-11-13 事故终防线）
            model: AUX_MODEL_NAME,
            tool_choice: "auto",
            tools: tools,
            // 摘要/归并是直白的文本压缩任务，走轻量辅助模型（AUX_MODEL_NAME）+ 显式关闭思考，控成本。
            thinking: { type: "disabled" },
            stream: false,
        } as MsgParams;
        const completion = await getModel().chat.completions.create(requestBody, {
            signal: opts.signal,
        });
        try { opts.onAuxUsage?.((completion as any).usage, 'compact'); } catch { /* 旁路计量 */ }
        if (completion && 'choices' in completion) return completion as outMsg;
        throw new Error("API 响应异常，未包含 choices 结构");
    } catch (error) {
        console.error("❌ 接口调用失败:", error);
        throw error;
    }
};

/**
 * 工具调用风险分类器（auto permission mode 用）：走轻量辅助模型（AUX_MODEL_NAME），非流式、关思考。
 * 只回 'safe'/'risky'。严格解析——只接受显式 SAFE，其余一律 risky（fail-closed）。
 * 静默：异常/超时（10s）/中止 → risky，不 console.error/throw（避免污染 CLI 的 Ink stdout 追踪）。
 * 从 llm/model.ts classifyToolRisk 搬迁，逻辑等价。
 * ★ P0-2：第 5 参 onAuxUsage 在成功响应后回传 usage（计价入账见 summarize 注；异常路径无 usage 不回调）。
 * ★ P0-3（裁定 B 方案）：文件类调用在本函数上游已被二元快路径分流（autoPermission.runAutoCheck），
 *   本分类器只保留给 command/aggressive 类——勿在文件类路径重新接回（快路径缺一不可，见 autoPermission.ts）。
 */
const classifyRisk = async (
    toolName: string, args: any, detail: string, signal?: AbortSignal, onAuxUsage?: AuxUsageReporter,
): Promise<'safe' | 'risky'> => {
    // 合并「外部中止信号」与「10s 超时」——分类器不能拖慢审批（model 单例默认 timeout 120s 太长）
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 10_000);
    if (signal) signal.addEventListener('abort', () => ac.abort(), { once: true });
    try {
        const completion = await getModel().chat.completions.create({
            // ★ 孤立代理守门（2026-11-13 事故终防线第三通道收口）：detail 可含文件内容片段（diff 预览等），
            //   存量孤立代理经此直发同样会 400——与 streamChat/summarize 两条出口同守（此前唯独本通道漏接；
            //   异常仅降级 risky 多一次审批不崩，故登记为低危，2026-11-20 补齐）。
            messages: sanitizeChatMessages([
                { role: 'system', content: '你是工具调用风险分类器。只回 SAFE 或 RISKY，不要任何解释。按工具类型判定：①文件(edit/write/create/move_file/delete_path)——工作区内常规文件操作(含移动/重命名)=SAFE，覆盖/删除/移动敏感文件(.env/.git/.ssh/.aws/密钥/credentials/settings.json)或工作区外=RISKY；②命令(run_command/run_in_background)——只读/构建/测试/查看类(ls/cat/git status/npm test/pnpm build/node -v/tsc/lint)=SAFE，破坏性/外向/提权(rm -rf、格式化、curl|sh、外传文件、chmod 777、shutdown、写系统目录、安装陌生包)=RISKY；③网络(web_fetch/web_search)——抓取公开文档/常规 URL=SAFE，内网/可疑/未知 URL=RISKY；④git_commit——常规提交=SAFE，含恶意脚本/异常改动=RISKY；⑤MCP(mcp__*)——默认 RISKY(黑盒工具无法判定内部行为)。任何不确定一律 RISKY。' },
                { role: 'user', content: `工具:${toolName}\n参数:${sliceHeadNoSplit(JSON.stringify(args), 800)}\n说明:${detail || ''}` },
            ]),
            model: AUX_MODEL_NAME,
            thinking: { type: 'disabled' },
            stream: false,
        } as MsgParams, { signal: ac.signal });
        try { onAuxUsage?.((completion as any).usage, 'classify'); } catch { /* 旁路计量 */ }
        const text = ((completion as outMsg).choices[0]?.message?.content ?? '').trim().toUpperCase();
        return text.startsWith('SAFE') ? 'safe' : 'risky';
    } catch {
        return 'risky';   // 异常/超时/中止 → fail-closed（由调用方转人工）
    } finally {
        clearTimeout(timer);
    }
};

/**
 * 识别 API 返回的「上下文超长」错误（context_length_exceeded）。
 * DeepSeek/OpenAI 兼容协议下为 400，error.code=context_length_exceeded 或 message 含相关关键词。
 * 仅此类错误可降级（强制压缩后重试本轮）；其它 400（如 reasoning_content 缺失）不在此列，走原终止路径。
 * 容错优先：宽匹配 status=400 + 关键词，避免因 SDK/Provider 错误体字段差异漏判。
 * 从 llm/model.ts isContextLengthError 搬迁，逻辑等价。
 */
const isContextLengthError = (e: any): boolean => {
    if (!e) return false;
    const status = e.status ?? e.response?.status;
    if (status !== 400) return false;
    const code = e.error?.code ?? e.code;
    const msg = typeof e.message === 'string' ? e.message : '';
    return code === 'context_length_exceeded'
        || /context_length|context length|maximum context|input length|too long|exceed/i.test(msg);
};

/**
 * 识别「模型不支持图片输入」错误（零配置多模态的降级信号）。
 * DeepSeek 官方对无视觉模型收图返回 400 + "This model does not support image"；OpenAI 兼容端点
 * 常见 400/422 + image 关键词（message 或 error.code）。容错优先：漏判代价 = 用户整轮失败（高），
 * 误判代价 = 一次多余重试 + 一条可被 env=1 翻案的缓存（低），故取宽匹配。与 isContextLengthError
 * 关键词面不相交（超长错误不含 image 词），防御性再排除一次防误吞。
 */
const isImageUnsupportedError = (e: any): boolean => {
    if (!e || isContextLengthError(e)) return false;
    const status = e.status ?? e.response?.status;
    if (status !== 400 && status !== 422) return false;
    const code = e.error?.code ?? e.code;
    const msg = typeof e.message === 'string' ? e.message : '';
    const codeStr = typeof code === 'string' ? code : '';
    return /image|multimodal|vision|image_url/i.test(msg) || /image/i.test(codeStr);
};

/**
 * 识别 API「瞬时」错误（可安全原样重试）：429 限流、5xx 服务端错误、连接级网络复位/超时。
 * 漏判代价 = 用户被一次偶发限流/抖动中断长任务（高），误判代价 = 多一次廉价重试（低），故取宽匹配。
 * 从 llm/model.ts isTransientApiError 搬迁，逻辑等价。
 *
 * ★ openai SDK v6 连接错误包装（2026-12-09 生产实证补）：一切 fetch 层失败被包成 APIConnectionError
 *   （message 恒为 "Connection error."，超时子类恒为 "Request timed out."），真实原因（ECONNREFUSED 等）
 *   藏在 cause 链里——两个旧正则都不命中 → 流式路径判非瞬态、不重试。实证场景：本机代理关闭瞬间，
 *   新会话亚 10ms Connection error 直接终结整轮（同窗长会话因已有连接不受影响）。SDK 非流式路径
  *   （maxRetries=4）对连接失败本就自动重试（client.js fetch reject 分支），流式路径 maxRetries=0
  *   单层归本分类器——补上即两层行为对齐。instanceof 之外保留 message 兜底（桩/回放 provider 无 SDK 类型）。
  *
  * ★ 流读中断补判（2026-12-14 生产实证，run eea88ee6 第 13 轮）：请求发出 72s 后 llm.error output 恰为
  *   `terminated`——undici 在【响应体传输中途】被对端/中间代理掐断时抛裸 `TypeError: terminated`，
  *   cause 才是真实原因（`other side closed` / code `UND_ERR_SOCKET`）。它既不是 APIConnectionError
  *   （SDK 那层包装只覆盖连接建立阶段），message 也不在旧正则里 → 判非瞬态、不重试，整轮直接终结，
  *   用户只看到无信息的「（发生错误）」。同会话 2026-12-09 已中过一次同款（第 6 轮 34s 时 terminated），
  *   属稳定复现的判定缺口而非偶发。两处补齐：① 裸 `terminated` 精确判定；② 沿 cause 链取 message/code
  *   一并匹配（旧实现只读 cause.code，`other side closed` 明明在名单里却因藏在 cause.message 而错过）。
  *   用户中止自有 signal.aborted 门控（streamInference 内先 throw + !signal?.aborted 条件），不会误吞。
  */
 const TRANSIENT_NET_RE = /ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|socket hang up|fetch failed|network error|write EPIPE|other side closed|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_CLOSED/i;
 /** 沿 cause 链收集 message / code 文本（最多 5 层，防环）：undici 把真实原因埋在 cause 里
  *  （流中断外层是裸 `terminated`，下一层才是 `other side closed` / `UND_ERR_SOCKET`）。 */
 const errorChainBlob = (e: any): string => {
     const parts: string[] = [];
     let cur: any = e;
     for (let i = 0; i < 5 && cur; i++) {
         if (typeof cur.message === 'string') parts.push(cur.message);
         if (typeof cur.code === 'string') parts.push(cur.code);
         cur = cur.cause;
     }
     return parts.join(' | ');
 };
 const isTransientError = (e: any): boolean => {
     if (!e) return false;
     const status = e.status ?? e.response?.status;
     if (status === 429 || (status >= 500 && status <= 599)) return true;
     if (e instanceof APIConnectionError) return true;   // 含子类 APIConnectionTimeoutError
     const msg = typeof e.message === 'string' ? e.message : '';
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
 const msg = typeof e.message === 'string' ? e.message : '';
 if (/^Connection error\.$|^Request timed out\.$|^terminated$/i.test(msg.trim())) return true;
 return TRANSIENT_NET_RE.test(errorChainBlob(e));
 };

/**
 * 构造 DeepSeek wire assistant 消息：把推理 / 工具调用零件序列化成 DeepSeek 协议格式。
 * ★ 挂 reasoning_content 扩展字段——此产物用于【落盘】（message.push / appendMessage），UI 思考过程
 *   展示与 recall 归档召回依赖它。API 回传侧由 stream.ts 的 stripHistoricalReasoning 统一剥离
 *   （2026-09-10 协议探针证实服务端不强制回传，剥历史省 ~25% 请求体积），杜绝手工列举字段漏挂。
 */
const buildAssistantMessage = (parts: AssistantParts): Msg => ({
    role: 'assistant',
    content: parts.content,
    ...(parts.reasoning ? { reasoning_content: parts.reasoning } : {}),
    ...(parts.toolCalls ? { tool_calls: parts.toolCalls } : {}),
} as Msg);

/** DeepSeek LLMProvider 实例。
 *  displayName/modelLabel 在 Step 10 迁入 systemPrompt.ts 的 buildSystemPrompt，拼装身份段（字节级等价原硬编码）。 */
export const deepseekProvider: LLMProvider = {
    id: 'deepseek',
    displayName: 'DeepSeeker-Code',
    modelLabel: 'DeepSeek',
    streamChat,
    summarize,
    classifyRisk,
    buildAssistantMessage,
    isContextLengthError,
    isTransientError,
    isConnectivityError,
    isImageUnsupportedError,
};
