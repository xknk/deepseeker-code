/**
 * @file llm/providers/zhipu/stream.ts
 * @description 智谱 GLM 流式对话（智谱接入方案 §3.3，2026-12-18）：镜像 deepseek/stream.ts 结构——
 *  idle stall 超时、yield 前把 chunk 映射为标准化 ProviderStreamChunk。
 *
 *  ★ chunk 映射照抄 deepseek 版：`reasoning_content` 字段名与 deepseek 同款（探针 P3 seed 实测）、
 *    tool_calls 按 index 累积——探针 P7 实测两种分片形态（tool_stream:true 小片增量 / 不带 tool_stream
 *    整块单帧）都兼容此映射（整块=单分片）。
 *  ★ stripHistoricalReasoning 复用 deepseek 版（探针 P3 七形状全 200 实证剥历史安全；空 assistant
 *    自愈一并生效——P2 实证 content:null 无 tool_calls 消息智谱接受，与 DS 空消息丢弃并存无害）。
 */
import { Msg } from "@/session/contextCore.ts";
import { toolMsg, MsgParams } from "../../type.ts";
import { ProviderStreamChunk, ProviderStreamOpts } from "../../provider.ts";
import { getZhipuModel, ZHIPU_MODEL, ZHIPU_REASONING_EFFORT, ZHIPU_THINKING_ENABLED } from "./client.ts";
import { stripHistoricalReasoning } from "../deepseek/stream.ts";
import { sanitizeChatMessages } from "@/llm/surrogateGuard.ts";

/**
 * 强制思考清单（探针 P5，2026-12-18 实测）：这批 id 不接受 thinking.type=disabled——标准端点
 * `400/1210「该模型始终思考，不支持关闭思考；请使用 low、high 或 max。」`（套餐端点宽松收下但思考
 * 仍内部跑，两网关行为不一致）。产品侧一律不发 disabled：DEEP_SEEK_THINKING=0 时对这批 id 跳过
 * thinking.type（模型按默认开思考跑），可关档才发 disabled。
 */
const FORCED_THINKING_MODELS = new Set(["glm-5.4", "glm-5.3", "glm-5.3-flash", "glm-5.3-flashx"]);

/** 流式 idle 超时阈值（ms）：镜像 deepseek/stream.ts（思考模式长间隔亦安全；env 可覆盖同款）。 */
const STREAM_IDLE_TIMEOUT_MS = Number(process.env.DEEP_SEEK_STREAM_IDLE_TIMEOUT_MS) || 120_000;

/**
 * ★ #30 真机 bea19dd2（2026-12-31）压缩后 400 根因修复：智谱 OpenAI 兼容端点要求 messages 至少含
 *  一条 user 角色——压缩把 user 消息（任务书）折进摘要槽后，保留区只剩 assistant/tool 轮，零 user
 *  请求被端点 400/1214「messages 参数非法」拒（离线确定性矩阵：无 user 恒 400、同形态插一条 user
 *  恒 200；DS 端点无此约束，故仅智谱暴露。12-25 4955399f 同签名，当时只打了「恢复重试一次/run」
 *  的绷带未挖到此根因）。此处补契约：无 user 时在 system 块之后插入一条最小 user 消息（活文档语义：
 *  「继续当前任务」——模型把它当续跑指令，与压缩后继续推进的实际意图一致）。纯函数，导出供单测。
 */
export const ensureUserTurn = (messages: Msg[]): Msg[] => {
    if (messages.some(m => m.role === 'user')) return messages;
    let i = 0;
    while (i < messages.length && messages[i].role === 'system') i++;
    const out = [...messages];
    out.splice(i, 0, { role: 'user', content: '（继续当前任务）' } as Msg);
    return out;
};

/**
 * 智谱流式对话：yield 标准化 ProviderStreamChunk。
 * - thinking 等级映射（运行时覆盖，缺省回退全局 env：ZHIPU_THINKING_ENABLED / ZHIPU_REASONING_EFFORT）
 *   ★ 分档（P5 定案）：关闭思考（level==='off' / env=0）时——强制思考清单内 id 不发 thinking.type
 *     （客户端跳过），清单外才发 thinking:{type:"disabled"}
 * - idle stall 超时（本地 idleAc + 外部 signal 用 AbortSignal.any 合成）
 * - chunk 标准化：delta.content→text、reasoning_content→reasoning、tool_calls→tool_call_delta、usage→usage
 */
export const streamChat = async function* (
    messages: Msg[],
    tools: toolMsg[] | undefined,
    opts: ProviderStreamOpts,
): AsyncGenerator<ProviderStreamChunk> {
    // ★ 思考等级映射（镜像 deepseek 版结构）。effort 档位 zhipu 侧 low/high/max 默认 max，但 env clamp
    //   口径与 deepseek 同款（high/max）——「关闭思考」时强制思考清单内 id 不发 thinking.type。
    const level = opts.thinkingLevel;
    const effectiveModel = opts.model ?? ZHIPU_MODEL;
    const thinkingEnabled = level === undefined ? ZHIPU_THINKING_ENABLED : level !== "off";
    const effort: "high" | "max" = level === "max" ? "max"
        : level === "high" ? "high"
        : level === "off" ? "high"        // 关思考时 effort 无意义，回落默认 high（与 deepseek 版同口径）
        : ZHIPU_REASONING_EFFORT;          // undefined → 回退全局 env
    const thinkingType: "enabled" | "disabled" = thinkingEnabled ? "enabled" : "disabled";
    // 强制思考清单分档：清单内 id 关思考时跳过 thinking.type（不发 disabled——标准端点会 400/1210）
    const omitThinking = !thinkingEnabled && FORCED_THINKING_MODELS.has(effectiveModel);
    const requestBody = {
        messages: sanitizeChatMessages(stripHistoricalReasoning(ensureUserTurn(messages))),   // ★ 出口剥离历史思考记录（复用 deepseek 版，P3 七形状 200 实证）+ 孤立代理守门 + user 角色契约（#30 压缩后 400 根因修复）
        model: effectiveModel, // per-agent 覆盖（声明式子 Agent）；缺省回退 zhipu 全局
        tool_choice: "auto",
        tools,
        ...(omitThinking ? {} : { thinking: { type: thinkingType } }),   // ★ 分档：强制思考清单内不发 disabled（P5 定案）；始终显式 enabled（其余场景）
        reasoning_effort: effort,
        stream: true,
        // ★ 智谱流式三差异（探针 P4/P7/P10 定案，2026-12-18）：
        //   ① 不带 stream_options:{include_usage:true}——裸流式末帧（finish_reason 帧）已自带完整 usage；
        //   ② 带 tool_stream:true——工具参数随流小片增量（5.4 卡推荐；不带时整块单帧，index 累积映射两者兼容）；
        //   ③ thinking/reasoning_effort 形态见上。
        tool_stream: true,
    } as MsgParams;

    // ★ 流式 idle 超时：本地 idleAc 与外部 signal 用 AbortSignal.any 合成后传给 SDK，任一触发都中止 fetch。
    const idleAc = new AbortController();
    const extSignal = opts.signal;
    const combinedSignal = extSignal ? AbortSignal.any([idleAc.signal, extSignal]) : idleAc.signal;
    // ★ 瞬态重试单层化（流式）：SDK 内建重试在此关闭（maxRetries: 0），统一交给 streamInference 的应用层
    //   重试（idle / 瞬态含 Retry-After 退避 / context_length 降级）——语义见 deepseek/stream.ts 同款注释。
    // stream:true 时 SDK 返回 Stream<ChatCompletionChunk>（AsyncIterable），手动驱动 reader 消费
    const stream = await getZhipuModel().chat.completions.create(requestBody, {
        signal: combinedSignal,
        maxRetries: 0,
    }) as unknown as AsyncIterable<any>;

    const reader = stream[Symbol.asyncIterator]();
    try {
        while (true) {
            if (extSignal?.aborted) break;   // 调用方中止则停止拉取（双保险）
            // 每片拉取前起 idle 定时器：到点未收到下一 chunk → idleAc.abort() → 中止 fetch → reader.next() reject；
            //   其 await 被 catch 后识别为 idle 超时。
            const idleTimer = setTimeout(() => idleAc.abort(), STREAM_IDLE_TIMEOUT_MS);
            let next: IteratorResult<any>;
            try {
                next = await reader.next();
            } catch (e) {
                // idle 超时（本地定时器触发，非用户中止）→ 抛带标记错误供 streamInference 识别重试/收尾
                if (idleAc.signal.aborted && !extSignal?.aborted) throw new Error('stream_idle_timeout');
                // 用户中止（extSignal）→ 吞掉 AbortError 并干净结束流，交调用方既有的 signal.aborted 检查处理
                if (extSignal?.aborted) break;
                throw e;   // 其他意外错误原样上抛
            } finally {
                clearTimeout(idleTimer);
            }
            if (next.done) break;
            if (extSignal?.aborted) break;
            // ★ chunk 标准化映射（与 deepseek/stream.ts 逐字节同款）：把智谱（OpenAI 兼容）的 delta + usage
            //   拆解为 ProviderStreamChunk。一个 chunk 可能同时含 content/reasoning/tool_calls/usage
            //   → yield 多个标准化 chunk。P7 实测智谱末帧形状 = finish_reason 帧 choices 内 + usage 外挂，
            //   同帧 yield text/tool 与 usage——与 deepseek 版「usage 单独帧」的差异被映射吸收。
            const chunk = next.value;
            const delta = chunk.choices?.[0]?.delta;
            if (delta) {
                if (delta.content) yield { kind: 'text', text: delta.content };
                // ★ reasoning_content 字符串在 zhipu provider 内只在此处读取（窄化读取，探针 P3 实证同款字段名）
                const reasoning = (delta as { reasoning_content?: string }).reasoning_content;
                if (reasoning) yield { kind: 'reasoning', text: reasoning };
                if (delta.tool_calls) {
                    for (const tc of delta.tool_calls) {
                        yield {
                            kind: 'tool_call_delta',
                            index: tc.index ?? 0,
                            id: tc.id,
                            type: tc.type,
                            nameDelta: tc.function?.name,
                            argumentsDelta: tc.function?.arguments,
                        };
                    }
                }
            }
            if (chunk.usage) {
                yield {
                    kind: 'usage',
                    usage: {
                        prompt_tokens: chunk.usage.prompt_tokens,
                        completion_tokens: chunk.usage.completion_tokens,
                        total_tokens: chunk.usage.total_tokens,
                        cached_tokens: chunk.usage.prompt_tokens_details?.cached_tokens,
                    },
                };
            }
        }
    } finally {
        // 流句柄清理：正常结束 / 用户中止 / idle 超时均触发，释放底层连接避免句柄泄漏
        await reader.return?.();
    }
};
