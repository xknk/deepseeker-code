/**
 * @file llm/providers/zhipu/client.ts
 * @description 智谱 GLM OpenAI SDK 客户端懒加载单例 + 模型参数（ZHIPU_* env 接入，智谱接入方案 §3.3）。
 *  镜像 deepseek/client.ts 结构：懒加载是硬要求而非风格——OpenAI 构造在缺 key 时即 throw，顶层构造会
 *  炸掉整条 import 链（表象像测试坏了、实为缺环境变量），按需构造后缺 key 报错延迟到真正发起调用时。
 */
import OpenAI from "openai";
import { llmFetch } from "../shared/http.ts";

/** 端点分轨（探针 2026-12-18 实测，方案 §3.3）：标准 key 用按量计费端点；GLM Coding Plan 套餐 key
 *  不关联按量钱包，打标准端点的付费模型恒 `429/1113「余额不足或无可用资源包」`——套餐 key 必须显式
 *  设 ZHIPU_API_URL=https://open.bigmodel.cn/api/coding/paas/v4。不做自动探测（从简：用户类型自明，
 *  错误文案在 P9 错误体里可见 1113 语义）。国际端点 api.z.ai 经 env 覆盖，不设默认。 */
export const ZHIPU_API_URL = process.env.ZHIPU_API_URL?.trim() || "";

/** 主模型默认（探针 P1 两轮实测套餐端点 200）：glm-5.4 旗舰（Loop Transformer，1M 窗口/128K 输出）。
 *  设 ZHIPU_MODEL 覆盖。 */
export const ZHIPU_MODEL = process.env.ZHIPU_MODEL?.trim() || "glm-5.4";
/** 辅助模型默认（summarize / classifyRisk 等轻量任务专用）：glm-5.3-flash 平价原生多模态
 *  （0.8/2.8 元/M）。设 ZHIPU_AUX_MODEL 覆盖。与主模型分开——主 agent 可换更强模型，辅助任务
 *  仍走轻量档控成本（镜像 deepseek AUX 语义）。 */
export const ZHIPU_AUX_MODEL = process.env.ZHIPU_AUX_MODEL?.trim() || "glm-5.3-flash";

/**
 * 深度思考开关：沿用 DEEP_SEEK_THINKING（app 配置族名，方案 §4/§9 定案——不另设 ZHIPU_THINKING）。
 * 默认开启；设 =0 关闭。注意 glm-5.4/5.3/5.3-flash/5.3-flashx 强制思考不接受 disabled（stream.ts
 * 按强制思考清单分档处理）。
 */
export const ZHIPU_THINKING_ENABLED = process.env.DEEP_SEEK_THINKING !== "0";

/**
 * zhipu reasoning_effort 合法档位 low/high/max（探针 P5：支持且默认 max，low 档实测 reasoning_tokens
 * 显著低于 max）。DEEP_SEEP_REASONING_EFFORT 的 clamp 口径与 deepseek 同款：非法/未设回落 "high"
 * （high/max 直接透传兼容；low 档 v1 不从 env 开放——deepseek 侧 low/medium 已废弃，跨厂语义对齐）。
 */
const REASONING_EFFORTS = ["high", "max"] as const;
type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
const clampReasoningEffort = (raw: string | undefined): ReasoningEffort =>
    raw && (REASONING_EFFORTS as readonly string[]).includes(raw) ? (raw as ReasoningEffort) : "high";
export const ZHIPU_REASONING_EFFORT: ReasoningEffort = clampReasoningEffort(process.env.DEEP_SEEK_REASONING_EFFORT);

/**
 * 全局共享的智谱 OpenAI 客户端懒加载单例（bigmodel.cn 兼容 OpenAI 协议），首次调用时构造。
 * ★ 缺 ZHIPU_API_KEY 时显式检查（比 SDK 英文报错更清晰），延迟到首次调用才抛——模块加载零副作用。
 * ★ fetch 走 shared 单点（dispatcher 绕 VSCode 全局代理注入 + 测试桩口两家共用，见 shared/http.ts）。
 * ★ maxRetries=4 / timeout 120s 镜像 deepseek（SDK 自动重试只覆盖非流式 helper；流式 maxRetries=0
 *   单层归 streamInference 应用层，见 deepseek/stream.ts 注释——zhipu streamChat 同款口径）。
 */
let _client: OpenAI | undefined;
export const getZhipuModel = (): OpenAI => {
    if (!process.env.ZHIPU_API_KEY) {
        throw new Error("ZHIPU_API_KEY 未设置（zhipu provider 需要；DEEP_SEEK_PROVIDER=zhipu 时请提供智谱开放平台 API Key，Coding Plan 套餐 key 须同时设 ZHIPU_API_URL=https://open.bigmodel.cn/api/coding/paas/v4）");
    }
    return (_client ??= new OpenAI({
        baseURL: ZHIPU_API_URL || "https://open.bigmodel.cn/api/paas/v4",
        apiKey: process.env.ZHIPU_API_KEY,
        fetch: llmFetch,
        maxRetries: 4,
        timeout: 120_000, // 单次请求 120s 兜底（长上下文 / 长生成场景）
    }));
};
