/**
 * @file llm/providers/deepseek/client.ts
 * @description DeepSeek OpenAI SDK 客户端懒加载单例 + 模型参数（DEEP_SEEK_* env 接入）。
 *  从 llm/createModel.ts 搬迁（单一数据源迁入 provider）。所有 DeepSeek 对话（流式 / 摘要 / 分类）复用此 client。
 */
import OpenAI from "openai";
import { EnvHttpProxyAgent, fetch as undiciFetch, type Dispatcher } from "undici";

/**
 * LLM 请求专用 dispatcher（根治「切代理必挂 agent」，2026-12-14）。
 *
 * ★ 为什么必须显式传：VSCode 扩展宿主进程启动时会把 undici 的【全局 dispatcher】替换成
 *   @vscode/proxy-agent 包装的 ProxyAgent（跟随 Windows 系统代理）——堆栈见
 *   microsoft/vscode#276454：`new ProxyAgent(...) ← @vscode/proxy-agent/out/index.js ← extensionHostProcess.js`。
 *   本 agent 的 LLM 请求正跑在该进程里，于是**隐式走 127.0.0.1:7897**。用户一关代理，
 *   端口即刻不可达，请求 11~18ms 就 ECONNREFUSED（比 DNS 失败还快，包根本没出本机），
 *   长任务整轮死掉。显式带 dispatcher 调 undici fetch 可完全绕开那次全局替换
 *   （已实测：全局 dispatcher 指向死代理时，显式 Agent 仍能直连成功）。
 *   ★ Claude Code 不受影响正是因为它不依赖该全局 dispatcher，此处对齐。
 *
 * ★ 为何用 EnvHttpProxyAgent 而非裸 Agent：既绕开 VSCode 的隐式注入，又保留
 *   「显式设了 HTTP_PROXY/HTTPS_PROXY 环境变量就走代理」的用户意图（含 NO_PROXY 旁路）。
 *   国内直连 api.deepseek.com 可达（实测 0.2~0.4s），无环境变量即直连。
 *   需要强制走代理时：设 HTTPS_PROXY 环境变量后重启会话即可。
 */
let _llmDispatcher: Dispatcher | undefined;
export const getLlmDispatcher = (): Dispatcher => (_llmDispatcher ??= new EnvHttpProxyAgent());

/** 包一层只为注入 dispatcher：openai SDK 的 fetch 选项是标准的 (input, init) => Response。
 *  ★ 断言里必须经 unknown：undici 的 Response 与 lib.dom 的 Response 在 Symbol.dispose 等
 *    细节上类型不完全互通（与 web.ts 里 ReadableStream 泛型冲突同源），直接断言会 TS2352。 */
const defaultLlmFetch = (input: any, init?: any) =>
    undiciFetch(input, { ...init, dispatcher: getLlmDispatcher() });

/**
 * 测试专用：注入出站 fetch 桩（生产代码不得调用）。
 *
 * ★ 为何需要这个口子：SDK 只认构造时传入的 `fetch`，一旦它被硬编成 undici 版本，
 *   仓库里普遍采用的「先替换 globalThis.fetch 再 import client」式桩全部失效——
 *   reasoning-strip / retry-unify / vision-capability 三组用例曾因此真的把请求发向
 *   网络（并隔着「连接类 2 分钟重试预算」硬等，致全量测试从 75s 飙到撞 300s 超时）。
 *   保留注入口后：生产走自带 dispatcher 的 undici fetch（绕开 VSCode 全局代理注入），
 *   测试仍可精确接管出站请求。
 */
let _fetchOverride: typeof globalThis.fetch | undefined;
export const __setLlmFetchForTest = (f?: typeof globalThis.fetch): void => {
    _fetchOverride = f;
};

const llmFetch = ((input: any, init?: any) =>
    (_fetchOverride ?? defaultLlmFetch)(input, init)) as unknown as typeof globalThis.fetch;

let _model: OpenAI | undefined;
/**
 * 全局共享的 OpenAI 客户端懒加载单例（DeepSeek 兼容 OpenAI 协议），首次 getModel() 时构造。
 * ★ 懒加载是硬要求而非风格：OpenAI 构造在缺 DEEP_SEEK_API_KEY 时即 throw，顶层构造会炸掉整条
 *   import 链——曾致 27/40 个测试文件在无凭证环境「加载期整文件失败」，表象像测试坏了、实为缺
 *   环境变量。按需构造后，缺 key 报错延迟到真正发起 API 调用时，模块加载零副作用（2026-09-14 修）。
 */
export const getModel = (): OpenAI =>
    (_model ??= new OpenAI({
        baseURL: process.env.DEEP_SEEK_API_URL || 'https://api.deepseek.com',
        apiKey: process.env.DEEP_SEEK_API_KEY,
        // ★ 显式 fetch + 自有 dispatcher，绕开 VSCode 扩展宿主的全局 ProxyAgent 替换
        //   （详见文件头 getLlmDispatcher 注释）——这是「切系统代理即挂」的根治点。
        fetch: llmFetch,
        // ★ 瞬态错误自动指数退避重试（SDK 内置：408/409/429/500/502/503/504 + 连接错误），
        //   覆盖非流式 helper（summarize / classifyRisk）。★ 流式对话不在此列：stream.ts 按
        //   maxRetries: 0 关掉 SDK 层，瞬态重试单层归 streamInference 应用层（Retry-After 感知 +
        //   text.reset/abort/超长降级语义，SDK 层不具备）——两层同开会把 429 放大成 5×3=15 次请求。
        maxRetries: 4,
        timeout: 120_000, // 单次请求 120s 兜底（长上下文 / 长生成场景）
    }));

// Q-4：模型参数外置到环境变量（换模型 / 关 reasoning 不必改源码）。
export const MODEL_NAME = process.env.DEEP_SEEK_MODEL || "deepseek-flash";
/**
 * 辅助模型（摘要 / 未来 auto 审批分类器等轻量任务专用）：独立于主 agent 模型，默认 deepseek-flash（便宜快）。
 * 设 DEEP_SEEK_AUX_MODEL 覆盖。与主模型分开 —— 主 agent 可换更强模型（DEEP_SEEK_MODEL），而辅助任务仍走轻量
 * 模型以控成本。默认与主模型同为 flash（未配 DEEP_SEEK_MODEL 时）。
 */
export const AUX_MODEL_NAME = process.env.DEEP_SEEK_AUX_MODEL || "deepseek-flash";
/**
 * 计划期模型（CC 多模型对齐方案 A，2026-12-18）：planMode=true 的 run 用它覆盖会话模型
 * （对标 CC opusplan：计划期跑更强/更便宜的模型，实现期仍走 /model 管的会话模型）。
 * 设 DEEP_SEEK_PLAN_MODEL 覆盖；**空串=未设（不参与解析，planMode 跟随会话模型，行为逐字节不变）**
 * ——有意与 AUX_MODEL_NAME 的 "deepseek-flash" 缺省不同：aux 未设也该有便宜兜底，而 plan 覆盖是
 * 「可选特性」，缺省必须等于关闭。命令层 /plan-model（CLI prefs / VSCode workspaceState）优先于本层。
 * 命名注意：与历史上的 DEEP_SEEK_PLAN_ENFORCEMENT（dsh 计划执行门禁开关）同前缀不同名，无冲突。
 * 读取时 trim 首尾空格（env 带空格不致被当成模型 id 原样透传 API）。
 */
export const PLAN_MODEL_NAME = process.env.DEEP_SEEK_PLAN_MODEL?.trim() || "";
/**
 * 子代理兜底模型（CC 多模型对齐方案 C，2026-12-18）：主会话跑强模型时把批量探索类匿名子代理统一压档省钱。
 * 设 DEEP_SEEK_SUBAGENT_MODEL 覆盖；**空串=未设（不参与解析）**。仅当 spawn_agent/run_workflow 调用参数
 * 与 manifest.model 都未指定时生效——优先级位于两者之下、父模型继承之上（解析收敛见
 * subagent.ts resolveSubagentModel，对标 CC 的 CLAUDE_CODE_SUBAGENT_MODEL；不做 FORCE 强制变体，§5）。
 * 读取时 trim 首尾空格（与 PLAN_MODEL_NAME 同防）。
 */
export const SUBAGENT_MODEL_NAME = process.env.DEEP_SEEK_SUBAGENT_MODEL?.trim() || "";
/**
 * DeepSeek V4 reasoning_effort 合法档位（low/medium 已废弃，兼容映射为 high）。
 * 用 clamp 校验环境变量，避免「原值 truthy → 未经校验 → 被强转成合法类型」的失真
 * （如 DEEP_SEEK_REASONING_EFFORT=low 会被原样当成合法值发给 API）。非法/未设一律回落 "high"。
 */
const REASONING_EFFORTS = ["high", "max"] as const;
type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
const clampReasoningEffort = (raw: string | undefined): ReasoningEffort =>
    raw && (REASONING_EFFORTS as readonly string[]).includes(raw) ? (raw as ReasoningEffort) : "high";
export const MODEL_REASONING_EFFORT: ReasoningEffort = clampReasoningEffort(process.env.DEEP_SEEK_REASONING_EFFORT);
/** 深度思考开关：默认开启；设 DEEP_SEEK_THINKING=0 关闭。 */
export const MODEL_THINKING_ENABLED = process.env.DEEP_SEEK_THINKING !== "0";
