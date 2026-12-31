/**
 * @file llm/provider.ts
 * @description LLMProvider 适配器接口：把厂商差异（流式协议字段、思考模式参数、错误分类、身份文本）
 *  收敛到 provider 实现内，通用 agent 层只依赖此中性接口——为多厂商铺路。
 *
 *  核心设计：streamChat 直接 yield 标准化 ProviderStreamChunk——通用层（streamInference）不再知道
 *  DeepSeek 的 reasoning_content 字段名（映射在 provider 内）。buildAssistantMessage 把推理/工具调用
 *  序列化成厂商特定 wire 格式（DeepSeek 挂 reasoning_content 扩展字段），落盘时直接用其产物，
 *  杜绝手工列举字段漏挂 reasoning_content（原 runAgent 400 回归点的温床）。
 */
import { Msg } from "@/session/contextCore.ts";
import { outMsg, toolMsg } from "./type.ts";
import { ThinkingLevel, AuxUsageReporter } from "@/agent/type.ts";

/** 标准化流式 chunk（provider 在 yield 前把厂商字段映射为此联合）。
 *  - text：正文增量（DeepSeek/OpenAI 的 delta.content）
 *  - reasoning：思考增量（DeepSeek 的 reasoning_content；标准 OpenAI 无此字段）
 *  - tool_call_delta：工具调用分片（按 index 累积，streamInference 流完拼整 JSON.parse）
 *  - usage：末包用量（含 cached_tokens） */
export type ProviderStreamChunk =
    | { kind: 'text'; text: string }
    | { kind: 'reasoning'; text: string }
    | { kind: 'tool_call_delta'; index: number; id?: string; type?: string; nameDelta?: string; argumentsDelta?: string }
    | { kind: 'usage'; usage: ProviderUsage };

/** 标准化用量（provider 在 yield 前归一化厂商 usage 结构）。 */
export type ProviderUsage = {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    cached_tokens?: number;  // DeepSeek/OpenAI prompt_tokens_details.cached_tokens（前缀缓存命中）
};

/** buildAssistantMessage 的输入（中性零件）：content / reasoning / toolCalls。
 *  provider 据此构造厂商特定 wire 消息（DeepSeek 挂 reasoning_content 扩展字段）。 */
export type AssistantParts = {
    content: string | null;
    reasoning?: string;
    toolCalls?: { id: string; type: string; function: { name: string; arguments: string } }[];
};

/** streamChat 调用选项。 */
export type ProviderStreamOpts = {
    signal?: AbortSignal;
    model?: string;
    thinkingLevel?: ThinkingLevel;
};

/** LLM 厂商适配器接口。通用 agent 层（streamInference / truncate / autoPermission）只依赖此接口；
 *  厂商特定细节（reasoning_content 读写、thinking 参数、DEEP_SEEK_* env、错误分类、身份文本）封装在实现内。 */
export interface LLMProvider {
    /** 厂商标识（'deepseek'）。 */
    readonly id: string;
    /** 展示名（agent / 产品名，注入 system prompt 身份段 + 日志），如 "DeepSeeker-Code"。 */
    readonly displayName: string;
    /** 模型族标签（注入 system prompt 身份段），如 "DeepSeek"——拼成「基于 X 大模型」「由 X 模型驱动」。 */
    readonly modelLabel: string;

    /** 厂商默认主模型（会话模型缺省兜底）：opts.model / /model 覆盖未设时生效。
     *  智谱接入方案 §3.1（2026-12-18）。回放模式必须填非空（MODEL_NAME 缺省 deepseek-flash）——
     *  回放路径下 trace / usageLog / 校准 / vision 键位须与既有产物逐字节一致。 */
    readonly fallbackModel: string;
    /** 辅助模型 id：summarize / classifyRisk 实际使用的模型——runLedger 辅助计价用（第二笔接线）。 */
    readonly auxModel: string;
    /** /switch 候选清单（当前 provider 在售档）；回放模式为空数组（选择器无候选可接受）。 */
    readonly selectableModels: string[];

    /** 流式对话：yield 标准化 ProviderStreamChunk。调用方（streamInference）消费。
     *  厂商 idle stall 超时、思考模式参数（thinking/reasoning_effort）映射均在实现内。 */
    streamChat: (messages: Msg[], tools: toolMsg[] | undefined, opts: ProviderStreamOpts) => AsyncGenerator<ProviderStreamChunk>;

    /** 非流式摘要（走辅助模型、关思考）。签名对齐 chatWithModelWithSummary。
     *  opts.onAuxUsage：成功响应后回传 aux usage（成本信任链 P0-2，runAgent 计价入账）。
     *  opts.maxOutputTokens（卡 3，2026-12-29）：显式输出上限（请求体 max_tokens）；缺省 undefined
     *  = 请求体不带该键（端点默认，普通模式行为逐字节不变）。计划模式 6000 字事实清单用。 */
    summarize: (messages: Msg[], tools: toolMsg[] | undefined, opts: { signal?: AbortSignal; onAuxUsage?: AuxUsageReporter; maxOutputTokens?: number }) => Promise<outMsg>;

    /** 工具调用风险分类器（走辅助模型、关思考、fail-closed）。签名对齐 classifyToolRisk。
     *  onAuxUsage：成功响应后回传 aux usage（P0-2）。注意 P0-3 后文件类不再进本分类器（上游二元分流）。 */
    classifyRisk: (toolName: string, args: any, detail: string, signal?: AbortSignal, onAuxUsage?: AuxUsageReporter) => Promise<'safe' | 'risky'>;

    /** 把推理/工具调用零件构造成厂商特定 wire 消息（DeepSeek 挂 reasoning_content）。
     *  streamInference 落盘时直接 push/append 此产物，杜绝手工列举字段漏挂 reasoning_content。
     *  注意：此产物面向落盘（UI/recall 依赖）；API 回传侧由 provider 出口统一剥离（DeepSeek 的
     *  stripHistoricalReasoning，2026-09-10 探针证实不强制回传）。 */
    buildAssistantMessage: (parts: AssistantParts) => Msg;

    /** 识别「上下文超长」错误（context_length_exceeded）→ 降级压缩后重试。 */
    isContextLengthError: (e: any) => boolean;
    /** 识别「瞬时」错误（429/5xx/网络复位）→ 原请求重试。 */
    isTransientError: (e: any) => boolean;
    /** 识别「连接不可达」错误（本机网络/代理层：ECONNREFUSED / terminated / Connection error.）→
     *  与 429/5xx 分流：连接恢复靠人手（切代理十几秒到一分钟），故 streamInference 给它独立的
     *  「累计等待时长」长预算（默认 2 分钟），服务端限流仍走短次数预算。语义上 ⊆ isTransientError。 */
    isConnectivityError: (e: any) => boolean;
    /** 识别「模型不支持图片输入」错误（乐观直发的降级信号）→ 记能力 + 折叠为文本占位重试一次。 */
    isImageUnsupportedError: (e: any) => boolean;
    /** ★ #28 卡 7（2026-12-31）识别「模型不可用」错误（可选）：计划期模型覆盖时收 401/402/404/1113
     *  → 首次零 delta 自动退化到会话模型重发（计划模型不可用不烂尾整轮）。缺省未挂（replay/旧实现）
     *  = 消费点可选调用天然不触发，行为与改前一致。 */
    isModelUnavailableError?: (e: any) => boolean;
}
