/**
 * @file llm/providers/deepseek/client.ts
 * @description DeepSeek OpenAI SDK 客户端懒加载单例 + 模型参数（DEEP_SEEK_* env 接入）。
 *  从 llm/createModel.ts 搬迁（单一数据源迁入 provider）。所有 DeepSeek 对话（流式 / 摘要 / 分类）复用此 client。
 */
import OpenAI from "openai";
// ★ HTTP 层已抽取至 shared（智谱接入方案 §3.2，2026-12-18）：dispatcher/fetch 包装/测试桩口为
//   厂商共享单点——__setLlmFetchForTest 的 override 存于 shared 唯一变量，deepseek/zhipu 两家
//   client 的 fetch 都经 shared llmFetch 包装，桩注入一次即同时生效两家（zhipu 单测漏注桩不致打真网）。
//   本文件 re-export 保持既有导入面（reasoning-strip / retry-unify / vision-capability 测试与
//   getLlmDispatcher 消费点零改动）。
import { llmFetch } from "../shared/http.ts";

export { getLlmDispatcher, __setLlmFetchForTest } from "../shared/http.ts";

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

/**
 * ★ 实验 0（复核空转治理方案 §11.2，2026-12-22）：钉采样参数——harness 此前不发 temperature/top_p
 * （src/core/src 全库无此二词），纯吃服务端默认；官方 API 默认 temperature=1.0/top_p=1.0，
 * 蚂蚁 MaaS 网关默认未知。12-21 换蚂蚁 key 后复核空转 4 起（官网 key 时代 trace 可查为 0 起），
 * 显式带 temperature=1.0/top_p=1.0 复刻官网 key 时代的服务端默认采样，隔离网关默认差异（H1 判别实验）。
 * 跨厂可插拔架构下本就该显式（智谱及后续厂默认各异）。仅 deepseek provider，zhipu 不动。
 * 回退方法：设 DEEP_SEEK_SAMPLING_PIN=0 关闭（请求体恢复不带采样参数 = 改造前行为），作对照实验。
 */
export const SAMPLING_PIN = process.env.DEEP_SEEK_SAMPLING_PIN !== "0";
// ★ 固定形状（非三元联合）：spread 进 requestBody 后仍走既有的 as MsgParams 断言（联合形状会让 TS 判
//   「重叠不足」打红，2026-12-22 实锤）。off 分支空对象 = 请求体恢复不带采样参数（改造前行为）。
export const SAMPLING_PIN_PARAMS: { temperature: number; top_p: number } = SAMPLING_PIN
    ? { temperature: 1.0, top_p: 1.0 }
    : {} as { temperature: number; top_p: number };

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
