/**
 * @file llm/providers/deepseek/index.ts
 * @description DeepSeek LLMProvider 实现：聚合 client + stream，搬迁 model.ts 的
 *  summarize / classifyRisk / 错误分类，实现 buildAssistantMessage（挂 reasoning_content 扩展字段）。
 *
 *  ★ reasoning_content 字段名在 deepseek provider 内仅两处出现：stream.ts（读取映射）+ 此处
 *    buildAssistantMessage（写入挂载）。通用 agent 层零感知该字段——为多厂商铺路（换 provider 即换思考字段协议）。
 *    （ReplayProvider 回放 DeepSeek wire 格式，自带同名字段读写，不在此约束内。）
 */
import { LLMProvider, AssistantParts } from "../../provider.ts";
import { Msg } from "@/session/contextCore.ts";
import { outMsg, toolMsg, MsgParams } from "../../type.ts";
import { getModel, AUX_MODEL_NAME, MODEL_NAME, SAMPLING_PIN_PARAMS } from "./client.ts";
import { streamChat, stripHistoricalReasoning } from "./stream.ts";
import { sanitizeChatMessages } from "@/llm/surrogateGuard.ts";
import { sliceHeadNoSplit } from "@/session/content.ts";
import { makeErrorClassifiers } from "../shared/errors.ts";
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
    opts: { signal?: AbortSignal; onAuxUsage?: AuxUsageReporter; maxOutputTokens?: number },
): Promise<outMsg> => {
    try {
        const requestBody = {
            messages: sanitizeChatMessages(stripHistoricalReasoning(messages)),   // ★ 出口剥离历史思考记录（压缩输入全价计费，省得最实）+ 孤立代理守门（2026-11-13 事故终防线）
            model: AUX_MODEL_NAME,
            ...SAMPLING_PIN_PARAMS,   // ★ 实验 0（复核空转治理 §11.2）：显式钉采样，绕开网关默认差异（摘要链路同钉，client.ts 有说明与回退）
            // ★ 卡 3（2026-12-29）：显式输出上限——缺省 undefined 不带该键（请求体逐字节不变，端点默认）；
            //   计划模式 6000 字事实清单按上限要（端点默认常为 4K，装不下即被静默掐断），8192 = deepseek 系硬上限。
            ...(opts.maxOutputTokens ? { max_tokens: opts.maxOutputTokens } : {}),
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
            ...SAMPLING_PIN_PARAMS,   // ★ 实验 0（复核空转治理 §11.2）：分类器链路同钉采样（官网默认即 1.0，仅隔离网关差异）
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
 * 错误分类器（shared 工厂 + deepseek 现值参数注入，智谱接入方案 §3.2，2026-12-18）：
 * 判定逻辑自原四个内联函数原样搬入 shared/errors.ts 的 makeErrorClassifiers（协议级骨架共享），
 * 此处传 DeepSeek 英文关键词/错误码现值——行为逐字节不变（model.test.ts 等既有错误分类测试为验收线）。
 * 历史实证注释（SDK cause 链包装 / terminated 补判 / connectivity 分流）随实现迁至工厂内，不再重复。
 */
const { isContextLengthError, isImageUnsupportedError, isTransientError, isConnectivityError, isModelUnavailableError } = makeErrorClassifiers({
    contextLength: {
        statuses: [400],
        codes: ["context_length_exceeded"],
        re: /context_length|context length|maximum context|input length|too long|exceed/i,
    },
    imageUnsupported: {
        statuses: [400, 422],
        msgRe: /image|multimodal|vision|image_url/i,
        codeRe: /image/i,
    },
    // DeepSeek 现状：429 一律可重试（无厂商不可重试码）
    transientNoRetryCodes: [],
    // ★ #28 卡 7（2026-12-31）：模型不可用白名单——401 无权限 / 402 欠费 / 404 模型不存在
    // （计划期模型退化判据；DS 无类似 1113 的 429 形态业务码）。code 面留空 → 全靠 status 判定。
    modelUnavailable: { statuses: [401, 402, 404], codes: [] },
});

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

/** /model 选择器的内置候选清单（对标 Claude Code /model 的固定选项列表）。
 *  与 DeepSeek 官方当前在售模型同步（2026-12-16 核对：API 400 实测仅认 deepseek-flash / deepseek-v4-pro；
 *  V4.1-Flash 起原生多模态收编进 deepseek-flash，旧实验名 deepseek-flash-vision-exp 已拒收——真机复现见
 *  .ai-docs/computer-use-P0验收工单-2026-12-16.md §九发现 1）。
 *  仅作快捷选择展示，不构成白名单——任意模型 id 仍可 `/model <id>` 直输。
 *  ★ 智谱接入（2026-12-18）：自 createModel.ts 迁入（单一数据源 = provider 目录），createModel.ts
 *    re-export 保持 cli/vscode 既有导入面不变。 */
export const SELECTABLE_MODELS = ["deepseek-flash", "deepseek-v4-pro"];

/** DeepSeek LLMProvider 实例。
 *  displayName/modelLabel 在 Step 10 迁入 systemPrompt.ts 的 buildSystemPrompt，拼装身份段（字节级等价原硬编码）。
 *  ★ 三模型字段（智谱接入方案 §3.1，2026-12-18）：fallbackModel=会话模型缺省兜底、auxModel=辅助链实际
 *    模型（runLedger 计价用，第二笔接入）、selectableModels=/switch 候选源（第二笔接线）。 */
export const deepseekProvider: LLMProvider = {
    id: 'deepseek',
    displayName: 'DeepSeeker-Code',
    modelLabel: 'DeepSeek',
    fallbackModel: MODEL_NAME,
    auxModel: AUX_MODEL_NAME,
    selectableModels: SELECTABLE_MODELS,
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
