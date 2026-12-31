/**
 * @file llm/providers/zhipu/index.ts
 * @description 智谱 GLM LLMProvider 实现（智谱接入方案 §3.3，2026-12-18）：聚合 client + stream，
 *  镜像 deepseek/index.ts 结构——summarize / classifyRisk / buildAssistantMessage（挂 reasoning_content）/
 *  错误分类器（shared 工厂 zhipu 参数）。
 *
 *  ★ reasoning_content 字段名在 zhipu provider 内仅两处出现：stream.ts（读取映射，探针 P3 实测同款
 *    字段名）+ 此处 buildAssistantMessage（写入挂载）。通用 agent 层零感知该字段。
 */
import { LLMProvider, AssistantParts } from "../../provider.ts";
import { Msg } from "@/session/contextCore.ts";
import { outMsg, toolMsg, MsgParams } from "../../type.ts";
import { getZhipuModel, ZHIPU_AUX_MODEL, ZHIPU_MODEL } from "./client.ts";
import { streamChat } from "./stream.ts";
import { stripHistoricalReasoning } from "../deepseek/stream.ts";
import { sanitizeChatMessages } from "@/llm/surrogateGuard.ts";
import { sliceHeadNoSplit } from "@/session/content.ts";
import { makeErrorClassifiers } from "../shared/errors.ts";
import type { AuxUsageReporter } from "@/agent/type.ts";

/**
 * 非流式摘要（走辅助模型 ZHIPU_AUX_MODEL）：用于上下文压缩等不需流式的场景。镜像 deepseek 版结构。
 * ★ 思考参数有意分叉（探针 P5，2026-12-18）：glm-5.3-flash 属强制思考清单，不接受 disabled（标准端点
 *   400/1210「该模型始终思考，不支持关闭思考」）——与 deepseek aux 的 thinking:disabled 不同，改传
 *   enabled + reasoning_effort:"low" 控思考成本（P5 实测 effort low 时 reasoning_tokens≈49 远低于
 *   max≈127）。
 * ★ opts.onAuxUsage 在成功响应后回传 usage——runAgent 按 auxModel 计价入账（第二笔接线；回调抛错
 *   不影响摘要本体，旁路计量）。
 */
const summarize = async (
    messages: Msg[],
    tools: toolMsg[] | undefined,
    opts: { signal?: AbortSignal; onAuxUsage?: AuxUsageReporter; maxOutputTokens?: number },
): Promise<outMsg> => {
    try {
        const requestBody = {
            messages: sanitizeChatMessages(stripHistoricalReasoning(messages)),   // ★ 出口剥离历史思考记录（复用 deepseek 版，P3 实证）+ 孤立代理守门
            model: ZHIPU_AUX_MODEL,
            // ★ 卡 3（2026-12-29）：显式输出上限——缺省 undefined 不带该键（请求体逐字节不变，端点默认）；
            //   计划模式 6000 字事实清单按上限要（GLM 旧 flash 档默认 1024/上限 4K 会被静默掐断）。
            ...(opts.maxOutputTokens ? { max_tokens: opts.maxOutputTokens } : {}),
            tool_choice: "auto",
            tools: tools,
            // 强制思考档不可关（P5 实证）：enabled + effort low 控思考成本——与 deepseek 的 disabled 有意分叉
            thinking: { type: "enabled" },
            reasoning_effort: "low",
            stream: false,
        } as MsgParams;
        const completion = await getZhipuModel().chat.completions.create(requestBody, {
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
 * 工具调用风险分类器（auto permission mode 用）：走轻量辅助模型（ZHIPU_AUX_MODEL），非流式。
 * 只回 'safe'/'risky'。严格解析——只接受显式 SAFE，其余一律 risky（fail-closed）。
 * 静默：异常/超时（10s）/中止 → risky，不 console.error/throw（避免污染 CLI 的 Ink stdout 追踪）。
 * ★ thinking 形态与 summarize 同款有意分叉（P5：强制思考档 enabled + effort low）。
 * ★ P0-3 后文件类不再进本分类器（上游二元分流）；onAuxUsage 成功响应后回传 usage。
 */
const classifyRisk = async (
    toolName: string, args: any, detail: string, signal?: AbortSignal, onAuxUsage?: AuxUsageReporter,
): Promise<'safe' | 'risky'> => {
    // 合并「外部中止信号」与「10s 超时」——分类器不能拖慢审批（client 默认 timeout 120s 太长）
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 10_000);
    if (signal) signal.addEventListener('abort', () => ac.abort(), { once: true });
    try {
        const completion = await getZhipuModel().chat.completions.create({
            // ★ 孤立代理守门：detail 可含文件内容片段（diff 预览等），与 streamChat/summarize 两出口同守
            messages: sanitizeChatMessages([
                { role: 'system', content: '你是工具调用风险分类器。只回 SAFE 或 RISKY，不要任何解释。按工具类型判定：①文件(edit/write/create/move_file/delete_path)——工作区内常规文件操作(含移动/重命名)=SAFE，覆盖/删除/移动敏感文件(.env/.git/.ssh/.aws/密钥/credentials/settings.json)或工作区外=RISKY；②命令(run_command/run_in_background)——只读/构建/测试/查看类(ls/cat/git status/npm test/pnpm build/node -v/tsc/lint)=SAFE，破坏性/外向/提权(rm -rf、格式化、curl|sh、外传文件、chmod 777、shutdown、写系统目录、安装陌生包)=RISKY；③网络(web_fetch/web_search)——抓取公开文档/常规 URL=SAFE，内网/可疑/未知 URL=RISKY；④git_commit——常规提交=SAFE，含恶意脚本/异常改动=RISKY；⑤MCP(mcp__*)——默认 RISKY(黑盒工具无法判定内部行为)。任何不确定一律 RISKY。' },
                { role: 'user', content: `工具:${toolName}\n参数:${sliceHeadNoSplit(JSON.stringify(args), 800)}\n说明:${detail || ''}` },
            ]),
            model: ZHIPU_AUX_MODEL,
            thinking: { type: 'enabled' },
            reasoning_effort: 'low',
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
 * 错误分类器（shared 工厂 + 智谱参数注入，P8/P9 探针实测错误体定案 2026-12-18）：
 * - 超长：`400/1261「Prompt exceeds max length」`（英文文案，正则兜底）
 * - 贴图：`400/1210 且 message 含 "messages.content.type"`（1210 是通用参数错码——「该模型始终思考，
 *   不支持关闭思考」也是 1210，不能裸判 code，必须叠加 message 特征）
 * - 瞬态：429/5xx 同款 + **1113 不可重试**（key/端点不匹配或无余额——429 形态但重试无意义，
 *   快速失败比长等有用）；401（code "401"）鉴权失败自然不命中。
 */
const { isContextLengthError, isImageUnsupportedError, isTransientError, isConnectivityError, isModelUnavailableError } = makeErrorClassifiers({
    contextLength: {
        statuses: [400],
        codes: ["1261"],
        re: /prompt exceeds max length/i,
    },
    imageUnsupported: {
        statuses: [400],
        codes: ["1210"],
        msgRe: /messages\.content\.type/i,
    },
    transientNoRetryCodes: ["1113"],
    // ★ #28 卡 7（2026-12-31）：模型不可用白名单——401 无权限 / 404 模型不存在；欠费是两形态：
    // 402（标准 HTTP）与 1113（429 形态业务码，蚂蚁/智谱欠费实报）。结构化状态码/码判定，不猜文案。
    modelUnavailable: { statuses: [401, 402, 404], codes: ["1113"] },
});

/**
 * 构造智谱 wire assistant 消息：把推理 / 工具调用零件序列化成智谱协议格式（与 deepseek 逐字节同款——
 * 探针 P3 实证 reasoning_content 挂载协议相同）。
 * ★ 挂 reasoning_content 扩展字段——此产物用于【落盘】（UI 思考过程展示 / recall 归档召回依赖它）；
 *   API 回传侧由复用的 stripHistoricalReasoning 统一剥离（探针 P3 七形状 200 实证剥历史安全）。
 */
const buildAssistantMessage = (parts: AssistantParts): Msg => ({
    role: 'assistant',
    content: parts.content,
    ...(parts.reasoning ? { reasoning_content: parts.reasoning } : {}),
    ...(parts.toolCalls ? { tool_calls: parts.toolCalls } : {}),
} as Msg);

/** 智谱 LLMProvider 实例（字段语义见 provider.ts 三模型字段注释）。
 *  selectableModels 全平价/免费档（探针 P1 套餐端点实测 200 + 记账精确）：5.1/5/5-turbo/4.7/4.5 系是
 *  「按输入长度分档价」，TieredPrice 表达不了，不进候选——用户 `/model <id>` 直输仍可用（价表外=只显 token）。 */
export const zhipuProvider: LLMProvider = {
    id: 'zhipu',
    displayName: 'DeepSeeker-Code',
    modelLabel: '智谱 GLM',
    fallbackModel: ZHIPU_MODEL,
    auxModel: ZHIPU_AUX_MODEL,
    selectableModels: ["glm-5.4", "glm-5.3", "glm-5.3-flash", "glm-5.2", "glm-4.7-flash"],
    streamChat,
    summarize,
    classifyRisk,
    buildAssistantMessage,
    isContextLengthError,
    isTransientError,
    isConnectivityError,
    isImageUnsupportedError,
    isModelUnavailableError,
};
