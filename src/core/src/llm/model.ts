/*
 * @Author: fanqianliang 2438756801@qq.com
 * @Date: 2026-06-10 15:25:11
 * @LastEditTime: 2026-08-18 00:00:00
 * @FilePath: \deepSeekCode\src\core\src\llm\model.ts
 * @Description: LLM 门面层（薄）—— 单一职责：暴露 activeProvider + 向后兼容 re-export。
 *
 *  厂商实现（流式对话 streamChat / 摘要 summarize / 风险分类 classifyRisk / 错误分类 / assistant 消息构造
 *  buildAssistantMessage）已全部迁入 llm/providers/<厂商>/，通用 agent 层只依赖 activeProvider 中性接口
 *  （见 llm/provider.ts）。本文件仅保留 re-export，使 truncate.ts / autoPermission.ts / tests 等既有导入零改动。
 *  ★ 智谱接入（方案 §3.4，2026-12-18）：resolveInitialProvider 显式白名单 deepseek / replay / zhipu，
 *    非法值启动期 fail-fast（宁启动失败，不静默走错厂商）。
 *
 *  ★ Provider 选择（第二梯队 #4 ReplayProvider，2026-08-18）：
 *    - env `DEEP_SEEK_PROVIDER=replay` + `DEEP_SEEK_REPLAY_SCRIPT=<script.json>` → 启动期换装回放
 *      provider（零成本确定性回归 / 演示驱动，剧本格式见 providers/replay/index.ts）。缺省固定 DeepSeek，
 *      不设 env 时行为与改造前逐字节一致。
 *    - replay 配置非法 → 模块加载期抛错（fail-fast：宁可启动失败，绝不静默回落真实付费 API）。
 *    - 运行期可 setActiveProvider 热切换（测试注入）+ resetActiveProvider 复位（teardown）。
 *      streamInference / chatProcessing 等消费方经 import 的 ESM live binding 感知切换。
 *    - 兼容 re-export（chatWithModelWithSummary / classifyToolRisk / isXxxError）改为动态委托
 *      activeProvider——切换回放后压缩摘要/风险分类/错误分类一致走回放，不再残留 DeepSeek 快照。
 */
import { readFileSync } from "fs";
import { LLMProvider } from "./provider.ts";
import { deepseekProvider } from "./providers/deepseek/index.ts";
import { zhipuProvider } from "./providers/zhipu/index.ts";
import { createReplayProvider, ReplayScript } from "./providers/replay/index.ts";

/**
 * 启动期按 env 解析初始 provider（缺省 DeepSeek；智谱接入方案 §3.4，2026-12-18）。
 * ★ 显式白名单 deepseek / replay / zhipu，非法值 fail-fast（对齐 replay 的哲学：宁启动失败，
 *   不静默走错厂商）——此前 `!== "replay"` 一律 DeepSeek 是隐式宽容，接入第二家后必须收紧。
 * replay 路径：读 DEEP_SEEK_REPLAY_SCRIPT 指向的剧本 JSON（裸 turns 数组或 { turns, riskVerdict?, summarizeText? }）。
 */
const resolveInitialProvider = (): LLMProvider => {
    const p = (process.env.DEEP_SEEK_PROVIDER || "").trim() || "deepseek";
    if (p === "zhipu") return zhipuProvider;
    if (p === "replay") {
        const scriptPath = process.env.DEEP_SEEK_REPLAY_SCRIPT;
        if (!scriptPath) {
            throw new Error("DEEP_SEEK_PROVIDER=replay 需同时设置 DEEP_SEEK_REPLAY_SCRIPT=<script.json>（回放剧本路径）");
        }
        let raw: any;
        try {
            raw = JSON.parse(readFileSync(scriptPath, "utf-8"));
        } catch (e: any) {
            throw new Error(`回放剧本加载失败（${scriptPath}）: ${e?.message ?? e}`);
        }
        return createReplayProvider((Array.isArray(raw) ? { turns: raw } : raw) as ReplayScript);
    }
    if (p === "deepseek") return deepseekProvider;
    throw new Error(`未知 DEEP_SEEK_PROVIDER=${p}（合法值：deepseek / replay / zhipu）`);
};

/**
 * 当前激活的 LLM Provider（缺省 DeepSeek；env 可选 replay）。
 * 通用 agent 层（streamInference / chatProcessing）依赖此中性接口——不直接感知厂商字段，
 * 厂商差异全部收敛在 provider 实现内。setter：测试热切换 / env 初始化唯一赋值点。
 *
 * ★ 惰性初始化（智谱接入第二笔 TDZ 修复，2026-12-21）：activeProvider 曾是顶层立即执行
 *   resolveInitialProvider() 的 let——但 model.ts 与 deepseek/index.ts 构成模块环
 *   （deepseek/index.ts → session/content.ts → truncate.ts → model.ts；zhipu/index.ts →
 *   deepseek/stream.ts 侧新增后，ESM 求值序使 model.ts 顶层先于 deepseekProvider 定义行执行），
 *   顶层解引用即 TDZ「Cannot access 'deepseekProvider' before initialization」（connection-error-retry
 *   等 4 文件实证）。改为 Proxy 转发 + 首次属性读取时初始化：消费点用法零改动（.xxx 读取经 get trap
 *   落到真实 provider；setActiveProvider/resetActiveProvider 赋值实时可见——ESM live binding 语义保真）。
 *   注意 activeProvider 不再是 provider 本体（身份比较 === 语义上无此用法，仓库内零实例）。
 */
let _active: LLMProvider | undefined;
const ensureActive = (): LLMProvider => (_active ??= resolveInitialProvider());
export const activeProvider: LLMProvider = new Proxy({} as LLMProvider, {
    get: (_t, key) => Reflect.get(ensureActive(), key),
});

/** 运行期热切换 provider（测试注入回放 provider 等）。 */
export const setActiveProvider = (p: LLMProvider): void => {
    _active = p;
};

/** 复位回默认厂商 provider（DeepSeek；测试 teardown 用）。 */
export const resetActiveProvider = (): void => {
    _active = deepseekProvider;
};

/** 限流形态识别（2026-12-31 #29 卡 1）：与 truncate.ts isRateLimitFailure 同口径的本地副本——
 *  刻意不 import truncate（model ↔ truncate 已有反向依赖，再加正向即成环）；宽匹配有意
 *  （各网关错误体格式不一，见 truncate 侧注释），此处参与控制流（决定是否跨厂降级）。 */
const isRateLimitLikeFailure = (e: unknown): boolean => {
    const status = (e as { status?: unknown })?.status;
    return status === 429 || /\b429\b|rate[ _-]?limit|\brpm\b/i.test(String((e as Error)?.message ?? ""));
};

/**
 * 摘要备厂解析（2026-12-31 #29 卡 1）：另一内置厂且其 key 在 env（在场判定口径与
 * providerRoute.crossProviderSelectableModels 同款）。replay / 非内置厂（测试注入）恒 undefined——
 * 回放打真 API 是红线，假 provider 无备份语义。env DEEP_SEEK_AUX_CROSS_FALLBACK=0 关闭降级（逃生通道惯例）。
 * 导出供测试直测解析逻辑（不经真实 summarize 调用）。
 */
export const resolveAuxBackupProvider = (): LLMProvider | undefined => {
    if (process.env.DEEP_SEEK_AUX_CROSS_FALLBACK === "0") return undefined;
    const id = activeProvider.id;
    if (id === "deepseek" && process.env.ZHIPU_API_KEY) return zhipuProvider;
    if (id === "zhipu" && process.env.DEEP_SEEK_API_KEY) return deepseekProvider;
    return undefined;
};

/** 测试缝（对齐 setActiveProvider/resetActiveProvider 惯例）：覆写备厂解析以注入假 provider
 *  断言降级行为；传 undefined 复位默认解析。env 开关只在默认解析内生效（测试注入不受其门控）。 */
let auxBackupOverride: (() => LLMProvider | undefined) | undefined;
export const setAuxBackupResolverForTests = (fn?: () => LLMProvider | undefined): void => {
    auxBackupOverride = fn;
};

/** 非流式摘要（向后兼容 re-export）：truncate.ts 上下文压缩继续从此导入，签名不变。
 *  动态委托 activeProvider（回放模式下压缩摘要同样确定性、不打真 API）。
 *  ★ aux 跨厂降级（2026-12-31 #29 卡 1）：首选厂失败时换另一内置厂重试一次——402/欠费/网络类
 *    key 级失败同厂换模型无解，只有跨厂能活（当日 4926c804 实证：默认厂蚂蚁 402，摘要三连败熔断，
 *    第一次失败到熔断间 7 分钟白跑 ~140 轮、占该 run token 76%）。成功即走既有成功路径（失败计数
 *    经既有链清零）；备厂再失败原样冒泡，失败计数 → 熔断链不变。
 *    不降级的三态：用户中止（signal.aborted）；限流形态（换厂无意义且可能同因，保 truncate 侧
 *    429 自愈指引）；无备厂（replay / 测试厂 / 未配对方 key / env 开关关）。
 *    计价注：降级期间 onAuxUsage 仍按主厂 aux 价目折算（回调签名不带模型），估算偏差接受（方案文档 §二）。 */
export const chatWithModelWithSummary: typeof deepseekProvider.summarize = async (messages, tools, opts) => {
    try {
        return await activeProvider.summarize(messages, tools, opts);
    } catch (e) {
        if (opts?.signal?.aborted) throw e;
        if (isRateLimitLikeFailure(e)) throw e;
        const backup = (auxBackupOverride ?? resolveAuxBackupProvider)();
        if (!backup) throw e;
        console.warn(`⚠️ 摘要辅助模型调用失败（${String((e as Error)?.message ?? e).slice(0, 160)}），降级用 ${backup.id}/${backup.auxModel} 重试一次`);
        return backup.summarize(messages, tools, opts);
    }
};

/** 工具调用风险分类器（向后兼容 re-export）：autoPermission.ts 继续从此导入。
 *  动态委托 activeProvider（回放模式默认裁决 'safe'，harness 回归免审批）。
 *  第 5 参 onAuxUsage 透传（成本信任链 P0-2：分类器 aux usage 入 run 级成本账）。 */
export const classifyToolRisk: typeof deepseekProvider.classifyRisk = (toolName, args, detail, signal, onAuxUsage) =>
    activeProvider.classifyRisk(toolName, args, detail, signal, onAuxUsage);

/** 错误分类（向后兼容 re-export）：tests/model.test.ts 继续从此导入。
 *  动态委托 activeProvider（回放 provider 自识别注入的故障标记）。 */
export const isContextLengthError: typeof deepseekProvider.isContextLengthError = (e) =>
    activeProvider.isContextLengthError(e);
export const isTransientApiError: typeof deepseekProvider.isTransientError = (e) =>
    activeProvider.isTransientError(e);
export const isConnectivityApiError: typeof deepseekProvider.isConnectivityError = (e) =>
    activeProvider.isConnectivityError(e);
export const isImageUnsupportedError: typeof deepseekProvider.isImageUnsupportedError = (e) =>
    activeProvider.isImageUnsupportedError(e);
