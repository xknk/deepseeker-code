/**
 * @file observability/sentryTrace.ts
 * @description Sentry Agent Tracing 出口（2026-12 Sentry 挑战赛集成）——默认完全关闭：
 *  仅当 env 指定 `DEEPSEEKER_CODE_SENTRY_DSN` 时才动态加载 @sentry/node 并 init；
 *  依赖缺失（VSCode 宿主不带此依赖）/ 加载失败 / init 抛错 → 永久降级 no-op，绝不影响主业务。
 *
 *  span 形态对齐 Sentry 官方手动埋点范式（getsentry/llm-manual-agent-monitoring-example）：
 *  - 根 `gen_ai.invoke_agent`（host 级 handleUnifiedChat 消费循环外包裹，一次用户输入 = 一条 trace；
 *    ALS 作用域在此建立 → runAgent 生成器所有续帧 / 子代理 / 自动埋点的 openai 调用全嵌同一棵树）
 *  - `gen_ai.chat`（零手动代码：core 的 LLM 调用全走 openai SDK，@sentry/node v11 开箱自动埋点，
 *    含流式；辅助模型调用——压缩摘要 / 风险分类——同样自动捕获，Models 面板按 model 维度分列）
 *  - `gen_ai.execute_tool`（toolExecution.executeTool 手动包裹，带 tool.ok / error_category 属性）
 *
 *  ★ 隐私红线（比默认设置更严的三道）：
 *  1. 不设 DSN = 代码一行不执行、依赖不加载，零开销零外发；
 *  2. `sendDefaultPii: false` 恒定；会话内容（消息/工具参数）默认外发仅因 Conversations 回放需要，
 *     `DEEPSEEKER_CODE_SENTRY_DISABLE_CONTENT=1` 一键关内容（Sentry dataCollection.genAI 开关）；
 *  3. 被 trace 的会话严禁含客户专有代码——本模块只提供开关，红线靠使用纪律（文章/README 口径同此）。
 *
 *  会话标识：`Sentry.setConversationId(sessionId)` → Conversations 面板按会话聚合多轮回放；
 *  用户标识：hostname+用户名的 sha1 前 12 位（不可逆，不外发原始机器标识）。
 */
import { createHash } from 'node:crypto';
import { hostname, userInfo } from 'node:os';

const DSN_ENV = 'DEEPSEEKER_CODE_SENTRY_DSN';
const DISABLE_CONTENT_ENV = 'DEEPSEEKER_CODE_SENTRY_DISABLE_CONTENT';
const ENV_NAME_ENV = 'DEEPSEEKER_CODE_SENTRY_ENV';

/** 工具输出/入参进 span 属性的截断上限（字符）。真实全文在本地 trace/侧车，Sentry 只需可读现场。 */
const SPAN_ATTR_CAP = 8_000;

/** 动态加载的 @sentry/node 模块（命名空间；null = 降级 no-op）。 */
let sentry: any = null;
/** init 去重（并发首次调用共享同一份加载 promise）。 */
let initPromise: Promise<any> | null = null;
/** 用户指纹只 set 一次（进程级）。 */
let userSet = false;

/** 是否启用（env 给了非空 DSN 即启用；未 init 完成也为 true——宿主入口会先等 init）。 */
export const agentTracingEnabled = (): boolean =>
    Boolean(process.env[DSN_ENV]?.trim());

/** 机器指纹：sha1(hostname + username) 前 12 位——不可逆哈希，原始机器标识不出本机。 */
const userFingerprint = (): string => {
    let raw = '';
    try {
        raw = `${hostname()}:${userInfo().username}`;
    } catch { raw = hostname(); }
    return createHash('sha1').update(raw).digest('hex').slice(0, 12);
};

/** span 属性字符串截断（超长打尾巴标 + 总长标注）。 */
const capText = (s: unknown): string => {
    const str = typeof s === 'string' ? s : String(s ?? '');
    return str.length <= SPAN_ATTR_CAP ? str : str.slice(0, SPAN_ATTR_CAP) + `…[capped ${str.length}]`;
};

/** 内容采集总开关（Conversations 回放需要 inputs/outputs；红线场景 DISABLE_CONTENT=1 一键关）。 */
const contentEnabled = (): boolean => process.env[DISABLE_CONTENT_ENV] !== '1';

/** 请求消息序列化上限（字符）——对话历史逐轮增长，超限截尾保近期消息。 */
const MESSAGES_ATTR_CAP = 30_000;

/**
 * 懒加载 + init（幂等、并发安全）。返回加载后的模块或 null（降级）。
 * 失败面全部吞掉：依赖缺失（ERR_MODULE_NOT_FOUND）/ DSN 非法 / init 抛错 → null，本进程不再重试。
 */
const loadSentry = async (): Promise<any> => {
    if (initPromise) return initPromise;
    initPromise = (async () => {
        try {
            const mod: any = await import('@sentry/node');
            mod.init({
                dsn: process.env[DSN_ENV]!.trim(),
                environment: process.env[ENV_NAME_ENV]?.trim() || 'local',
                sendDefaultPii: false,
                tracesSampleRate: 1.0,
                // 验收/写文章用：DEEPSEEKER_CODE_SENTRY_DEBUG=1 时 SDK 向 stderr 打信封级日志（可见 span 真的发出去）
                debug: process.env.DEEPSEEKER_CODE_SENTRY_DEBUG === '1',
                // 内容开关（Conversations 回放需要 inputs/outputs；红线场景一键关）
                dataCollection: {
                    genAI: {
                        inputs: process.env[DISABLE_CONTENT_ENV] !== '1',
                        outputs: process.env[DISABLE_CONTENT_ENV] !== '1',
                    },
                },
            });
            return mod;
        } catch (e) {
            console.warn(`⚠️ [sentryTrace] @sentry/node 加载/init 失败，Agent Tracing 降级关闭：${e instanceof Error ? e.message : String(e)}`);
            return null;
        }
    })();
    const mod = await initPromise;
    if (mod) sentry = mod;
    return mod;
};

/** 宿主入口显式预热（可选）：不启用时零开销。 */
export const initAgentTracing = async (): Promise<void> => {
    if (!agentTracingEnabled()) return;
    await loadSentry();
};

/** 根 span 尾段属性句柄：宿主在 run 收尾时回填 stop/产物摘要（禁用时全部 no-op）。 */
export type AgentTraceHandle = {
    setFinalAttributes: (attrs: Record<string, string | number | boolean>) => void;
};

/**
 * 根 span 包裹（host 级）：`gen_ai.invoke_agent` + 会话作用域。
 * 在 handleUnifiedChat 的 runAgent 消费循环外包裹——ALS 作用域覆盖生成器每一帧续跑，
 * 内部所有 span（自动 openai / 手动工具 / 子代理）自动挂到同一棵 trace 树。
 * 禁用时直接 fn()，行为零变化。
 */
export const withAgentTraceScope = async <T>(
    sessionId: string,
    fn: (handle: AgentTraceHandle) => Promise<T>,
): Promise<T> => {
    if (!agentTracingEnabled()) return fn(undefined as any);
    const S = await loadSentry();
    if (!S) return fn(undefined as any);
    return S.withIsolationScope(async () => {
        S.setConversationId(sessionId);
        if (!userSet) { S.setUser({ id: userFingerprint(), username: 'local-dev' }); userSet = true; }
        return S.startSpan(
            {
                name: 'invoke_agent deepseeker-code',
                op: 'gen_ai.invoke_agent',
                attributes: {
                    'gen_ai.operation.name': 'invoke_agent',
                    'gen_ai.agent.name': 'deepseeker-code',
                    'gen_ai.system': 'deepseek',
                    'conversation.session_id': sessionId,
                },
            },
            (span: any) => fn({
                setFinalAttributes: (attrs) => {
                    try { span?.setAttributes(attrs); } catch { /* 旁路绝不击垮主流程 */ }
                },
            }),
        );
    });
};

/** 工具 span 元数据回填口：executeTool 三分支按真实结果置位（禁用时是纯透传对象）。 */
export type ToolTraceMeta = { ok?: boolean; errorCategory?: string };

/**
 * 工具 span 的属性构造（独立导出供守门测试直测两态，无需加载 @sentry/node）。
 * ★ gen_ai.tool.input 内容开关门控（2026-12-15 评估修复）：工具入参即会话内容（write_file 的
 *   文件正文 / edit_file 的 old_str·new_str / memory_save 的 body），DISABLE_CONTENT=1 时不上报
 *   ——与 gen_ai.request.messages / gen_ai.response.text 同闸。修前本属性是全模块唯一未过闸的
 *   内容型属性，「一键关内容」承诺被击穿（红线场景下用户以为只发计量与元数据）。
 */
export const toolSpanAttributes = (toolName: string, args: unknown, toolCallId: unknown): Record<string, unknown> => {
    const attrs: Record<string, unknown> = {
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.tool.name': toolName,
        'gen_ai.tool.type': 'function',
        'agent.tool.call_id': String(toolCallId ?? ''),
    };
    if (contentEnabled()) {
        // 门控顺带把 JSON.stringify 挡在关态之外：序列化异常风险面只存在于开态。
        attrs['gen_ai.tool.input'] = capText(typeof args === 'string' ? args : JSON.stringify(args));
    }
    return attrs;
};

/**
 * 工具 span 包裹：`gen_ai.execute_tool`（op/属性名对齐官方范式）。
 * 禁用时等价 fn(meta)；启用时 span 在 fn settle 后自动收口，成败/错误类别进属性。
 */
export const withToolTraceSpan = async (
    toolName: string,
    args: unknown,
    toolCallId: string,
    fn: (meta: ToolTraceMeta) => Promise<void>,
): Promise<void> => {
    const meta: ToolTraceMeta = {};
    if (!agentTracingEnabled()) return fn(meta);
    const S = await loadSentry();
    if (!S) return fn(meta);
    return S.startSpan(
        {
            name: `execute_tool ${toolName}`,
            op: 'gen_ai.execute_tool',
            attributes: toolSpanAttributes(toolName, args, toolCallId),
        },
        async (span: any) => {
            try {
                await fn(meta);
            } finally {
                try {
                    span?.setAttributes({
                        'tool.ok': meta.ok === true,
                        ...(meta.errorCategory ? { 'tool.error_category': meta.errorCategory } : {}),
                    });
                } catch { /* 旁路 */ }
            }
        },
    );
};

/**
 * 错误上报（Sentry Issues 面板）：llm.error / 工具异常路径调用。
 * 同步、零 await——模块未加载（启用但首轮 init 未完成）时静默跳过，此类错误本地 trace 已有全量记录。
 */
export const captureAgentError = (err: unknown, context?: Record<string, unknown>): void => {
    if (!agentTracingEnabled() || !sentry) return;
    try {
        if (context) sentry.withScope((scope: any) => { scope.setContexts('agent', context); sentry.captureException(err); });
        else sentry.captureException(err);
    } catch { /* 旁路 */ }
};

// —— gen_ai.chat 手动 span ——
// 为何手动：core 的 openai 依赖在宿主启动时即随静态 import 链加载，而 Sentry 的模块注入钩子只覆盖
// 之后首次加载的模块 → 自动埋点接不到（smoke 实证：只有泛型 http span，无 gen_ai.chat）。
// 手动挂点反而信息更全：每轮真实 usage（含 DS 特有的 cached_tokens 缓存命中）进 span 属性，
// 且重试（stall/API 瞬时/超长降级/视觉降级）每次尝试各一条 span——重试风暴在瀑布图上直接可见。

/** DeepSeek usage 的最小视图（只读字段，避免反向依赖 provider 类型）。 */
export type ProviderUsageLike = {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    cached_tokens?: number;
};

/** chat span 收口句柄：每次尝试结束时调用一次（幂等；重复调用忽略）。 */
export type ChatTraceHandle = {
    end: (info: {
        usage?: ProviderUsageLike;
        toolCalls?: number;
        outputChars?: number;
        error?: unknown;
        note?: string;   // 重试/空流等尝试结局标注（agent.note 属性）
        responseText?: unknown;        // 本轮模型正文（Conversations 回放；内容开关门控）
        responseToolCalls?: unknown;   // 本轮模型 tool_calls（JSON 化后进属性；内容开关门控）
    }) => void;
};

/**
 * 请求消息序列化（Conversations 回放约定：role/content 数组的 JSON 串，对齐官方示例的
 * gen_ai.request.messages 形态）。单条 content 截 2000 字符、整体超 30K 从头丢消息（保近期——
 * 对话近期上下文才是回放重点）。
 */
const capSerializedMessages = (messages: Array<{ role: string; content: string }>): string => {
    const perMsgCap = 2_000;
    const shaped = messages.map(m => ({ role: m.role, content: m.content.length <= perMsgCap ? m.content : m.content.slice(0, perMsgCap) + '…' }));
    let json = JSON.stringify(shaped);
    if (json.length <= MESSAGES_ATTR_CAP) return json;
    for (let drop = 1; drop < shaped.length - 3; drop++) {
        json = JSON.stringify(shaped.slice(drop));
        if (json.length <= MESSAGES_ATTR_CAP) return json;
    }
    return capText(json);
};

/**
 * LLM 调用 span：`gen_ai.chat`（op/属性名对齐官方手动埋点范式 getsentry/llm-manual-agent-monitoring-example）。
 * 在 streamChat 消费段创建（父=当前根 span），尝试结束/重试/失败时经 handle.end 收口。
 * 消息正文（gen_ai.request.messages / gen_ai.response.text）仅在内容开关开启时上报
 * （Conversations 回放数据源；DISABLE_CONTENT=1 时只有计量与元数据）。禁用时返回 null（调用方 ?.end 短路）。
 */
export const startChatTraceSpan = (info: {
    model?: string;
    round: number;
    toolCount: number;
    thinkingLevel?: string;
    messages?: Array<{ role: string; content: string }>;
}): ChatTraceHandle | null => {
    if (!agentTracingEnabled() || !sentry) return null;
    try {
        const requestAttrs: Record<string, unknown> = {
            'gen_ai.operation.name': 'chat',
            'gen_ai.system': 'deepseek',
            'gen_ai.request.model': String(info.model ?? ''),
            ...(info.thinkingLevel ? { 'gen_ai.request.thinking_level': info.thinkingLevel } : {}),
            'agent.round': info.round,
            'agent.tool_count': info.toolCount,
        };
        if (contentEnabled() && info.messages?.length) {
            requestAttrs['gen_ai.request.messages'] = capSerializedMessages(info.messages);
        }
        let span: any;
        sentry.startSpanManual(
            { name: `chat ${info.model || 'unknown'}`, op: 'gen_ai.chat', attributes: requestAttrs },
            (s: any) => { span = s; },
        );
        let done = false;
        return {
            end: (e) => {
                if (done) return;
                done = true;
                try {
                    const errMsg = e.error instanceof Error ? e.error.message : e.error != null ? String(e.error) : undefined;
                    const responseAttrs: Record<string, unknown> = {
                        ...(e.usage?.prompt_tokens != null ? { 'gen_ai.usage.input_tokens': e.usage!.prompt_tokens } : {}),
                        ...(e.usage?.completion_tokens != null ? { 'gen_ai.usage.output_tokens': e.usage!.completion_tokens } : {}),
                        ...(e.usage?.total_tokens != null ? { 'gen_ai.usage.total_tokens': e.usage!.total_tokens } : {}),
                        ...(e.usage?.cached_tokens != null ? { 'gen_ai.usage.cache_read_input_tokens': e.usage!.cached_tokens } : {}),
                        // ★ 官方约定 gen_ai.response.tool_calls = tool_calls 的 JSON 串；数量放自定义 agent.tool_calls
                        ...(e.toolCalls != null ? { 'agent.tool_calls': e.toolCalls } : {}),
                        ...(e.outputChars != null ? { 'agent.output_chars': e.outputChars } : {}),
                        ...(e.note ? { 'agent.note': e.note } : {}),
                        ...(errMsg ? { 'error.type': e.error instanceof Error ? e.error.name : 'Error', 'error.message': capText(errMsg) } : {}),
                    };
                    if (contentEnabled()) {
                        if (e.responseText) responseAttrs['gen_ai.response.text'] = capText(e.responseText);
                        if (e.responseToolCalls) responseAttrs['gen_ai.response.tool_calls'] = capText(JSON.stringify(e.responseToolCalls));
                    }
                    span?.setAttributes(responseAttrs);
                    if (e.error) span?.setStatus({ code: 2, message: capText(errMsg ?? 'error') });
                } catch { /* 旁路 */ }
                try { span?.end(); } catch { /* 旁路 */ }
            },
        };
    } catch {
        return null;
    }
};
