/**
 * @file config/prices.ts
 * @description 模型价格表 + token→钱折算（成本信任链第一环 D1）：DeepSeek 官网人民币口径，元/百万 tokens。
 *  红线一（价格数据）：价格常量须实现者当天上官网核实——本表 2026-10-16 核实自
 *  api-docs.deepseek.com/zh-cn/quick_start/pricing（模型 & 价格页），换价须重核后再改。
 *  ★ 2026-10-16 事故教训：上一版表（10-13「核实」）与官方实收差 2.7 倍、静默少报——故引入
 *    PRICES_VERIFIED_AT 日期戳 + /usage 过期提示（pricesAgeDays/PRICES_STALE_DAYS）：
 *    「价格表过期」必须可见，不允许静默错钱。表过期时的临时校准走 env 覆盖（见下）。
 *  红线二（估算口径）：折算只用 usage 真实回传数字（prompt/completion/cached tokens），
 *  绝不用 estimateTokens——钱的数字必须可对账。
 *  红线三（不编数）：无价格条目的模型 calcCostYuan 返回 null，上层 graceful 只显 token 不显钱
 *  （换新模型/模型改名不在表里 → 宁可不显示钱，也不猜一个价）。
 *  峰谷价：官网按北京时间分两档计费——工作日（不含法定节假日）9:00–12:00、14:00–18:00 为高峰，
 *  其余时段空闲（含午间 12–14、晚间、周末、节假日），空闲档 = 高峰价减半。本表两档都记、
 *  按折算时刻判档（runAgent 逐轮折算=轮内近似无偏差；历史记录折算传记录自身 ts）。
 *  法定节假日本地判不了（无节假日表）→ 节假日按工作日处理，方向=高估（预算闸偏保守，安全侧）。
 *  env 覆盖：DEEP_SEEK_PRICE_INPUT / DEEP_SEEK_PRICE_OUTPUT / DEEP_SEEK_PRICE_CACHEHIT
 *  （元/百万，浮点；适配调价窗口/自建中转等场景。无效值忽略；部分设置=逐字段覆盖，
 *  三键全设可为无表价模型声明完整价格，用户声明价同样不算编数；env 价为平价——峰谷两档同用）。
 */

/** 单价三元组（元/百万 tokens，单档）。 */
export interface ModelPrice {
    /** 输入（缓存未命中）单价。 */
    input: number;
    /** 输出单价。 */
    output: number;
    /** 输入（缓存命中）单价。 */
    cacheHit: number;
}

/** 峰谷双档价格（官网按时段计费，空闲档 = 高峰价减半）。 */
export interface TieredPrice {
    /** 空闲档：工作日 9–12/14–18 之外的时段（含周末与节假日）。 */
    idle: ModelPrice;
    /** 高峰档：工作日 9:00–12:00、14:00–18:00（北京时间）。 */
    peak: ModelPrice;
}

/**
 * 官网价（2026-10-16 核实，按当天官方账单对账验证：flash 高峰档代入仪表盘 token 分毫不差）：
 *  deepseek-flash 命中 ¥0.02/¥0.04（空闲/高峰）、未命中 ¥1/¥2、输出 ¥4/¥8；
 *  deepseek-v4-pro ¥0.15/¥0.30、¥4.5/¥9、¥13.5/¥27。
 *  只填 SELECTABLE_MODELS 内的模型（明确不做价格表泛化）；
 *  deepseek-flash-vision-exp 官网无独立报价行，但脚注明示「按 Flash 价格计费」（见下）→ 与 flash 同价。
 *  2026-10-19 复核：12 项峰谷数字与官网逐项一致；官网脚注 (1)——旧模型名 deepseek-v4-flash /
 *  deepseek-flash-vision-exp 仍可调用，已下线模型由 V4.1-Flash-1017 提供服务并按 Flash 价格计费。
 *  ★ 2026-12-16 更正：实测 API 已收紧为 400「supported: deepseek-flash, deepseek-v4-pro」，vision-exp
 *  拒收（上注「仍可调用」过时）。价目条目保留——历史会话/trace 折算仍可能遇到该名。
 */
export const MODEL_PRICES: Record<string, TieredPrice> = {
    "deepseek-flash": {
        idle: { input: 1, output: 4, cacheHit: 0.02 },
        peak: { input: 2, output: 8, cacheHit: 0.04 },
    },
    // 官网脚注明示旧名按 Flash 价格计费（2026-10-19 核实），非猜测——与 flash 同价条目
    "deepseek-flash-vision-exp": {
        idle: { input: 1, output: 4, cacheHit: 0.02 },
        peak: { input: 2, output: 8, cacheHit: 0.04 },
    },
    // ★ #17 真机验收环境补行（2026-12-24）：官网脚注明示 deepseek-flash 现由 DeepSeek-V4.1-Flash-1214
    //   提供服务、旧名请求同按 Flash 价格计费（platform.deepseek.com/api-docs/pricing，当日 prices:check
    //   12 项一致）——本 id 即 flash 的当前服务名（蚂蚁网关/env 覆盖名 DEEP_SEEK_MODEL 直接暴露此 id），
    //   别名条目与 flash 同价。⚠ 蚂蚁网关自身计价未公开、按官方价暂记；网关实收不同时用
    //   DEEP_SEEK_PRICE_INPUT/OUTPUT/CACHEHIT env 覆盖（对本条目逐字段生效，见 priceFor）。
    "deepseek-v4.1-flash-1214": {
        idle: { input: 1, output: 4, cacheHit: 0.02 },
        peak: { input: 2, output: 8, cacheHit: 0.04 },
    },
    "deepseek-v4-pro": {
        idle: { input: 4.5, output: 13.5, cacheHit: 0.15 },
        peak: { input: 9, output: 27, cacheHit: 0.3 },
    },
    // —— 智谱 GLM（2026-12-21 核对自 docs.bigmodel.cn/cn/guide/start/pricing 官方定价页 + 模型概览，
    //     2026-12-18 探针日首核、21 日复核对齐；仅收 selectableModels 平价/免费档，分档价模型不进表）。
    //     平价制（官网无峰谷）→ idle/peak 同值。5.1/5/5-turbo/4.7 系按输入长度分档，TieredPrice 表达不了，
    //     不进表（/model 直输可用，价表外=只显 token 不显钱）。
    "glm-5.4": {
        idle: { input: 8, output: 28, cacheHit: 2 },
        peak: { input: 8, output: 28, cacheHit: 2 },
    },
    "glm-5.3": {
        idle: { input: 8, output: 28, cacheHit: 2 },
        peak: { input: 8, output: 28, cacheHit: 2 },
    },
    "glm-5.2": {
        idle: { input: 8, output: 28, cacheHit: 2 },
        peak: { input: 8, output: 28, cacheHit: 2 },
    },
    "glm-5.3-flash": {
        idle: { input: 0.8, output: 2.8, cacheHit: 0.23 },
        peak: { input: 0.8, output: 2.8, cacheHit: 0.23 },
    },
    // 免费（模型概览 free 档标注「免费文本模型」，2026-12-21 仍在售；定价页 21 日起不再列免费行——
    // check-prices 对非 deepseek 条目跳过官网核对，见 scripts/check-prices.ts）
    "glm-4.7-flash": {
        idle: { input: 0, output: 0, cacheHit: 0 },
        peak: { input: 0, output: 0, cacheHit: 0 },
    },
};

/** 价格表核实日期——过期提示与「换价须重核」红线的锚点。
 *  ★ 核对口径（2026-12-21 刷新）：deepseek 三条经 scripts/check-prices.ts 对官网逐项核对（12 项一致）
 *    后刷戳；glm 五条对 docs.bigmodel.cn 定价页/模型概览人工核对（12-18 探针日首核、12-21 复核同值）。
 *    全表单一日期戳的语义 = 两家都在当日核过；后续调价须同口径双核再刷。 */
export const PRICES_VERIFIED_AT = "2026-12-21";

/** 过期提示门槛（天）：超过即 /usage 显「价格表 N 天未复核」——过期必须可见，不静默错钱。 */
export const PRICES_STALE_DAYS = 30;

/** 价格表距今天数（供过期提示；核实日期写未来时按 0 算）。 */
export const pricesAgeDays = (): number =>
    Math.max(0, Math.floor((Date.now() - Date.parse(`${PRICES_VERIFIED_AT}T00:00:00Z`)) / 86_400_000));

/**
 * 北京时间峰谷判定：工作日（周一~周五）9:00–12:00、14:00–18:00 为高峰，其余空闲。
 * 北京时间 = UTC+8 无夏令时（位移后按 UTC 读数，无时区库依赖）；法定节假日判不了 → 按工作日（高估侧）。
 */
export const isBeijingPeak = (ts: Date = new Date()): boolean => {
    const bj = new Date(ts.getTime() + 8 * 3_600_000);
    const day = bj.getUTCDay(); // 0=周日 … 6=周六
    if (day === 0 || day === 6) return false;
    const h = bj.getUTCHours();
    return (h >= 9 && h < 12) || (h >= 14 && h < 18);
};

/** env 覆盖解析：有效非负浮点返回数值，否则 undefined（无效值静默忽略，与 DEEP_SEEK_* 家族同风格）。 */
const envPrice = (name: string): number | undefined => {
    const raw = process.env[name];
    if (!raw) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
};

/** env 覆盖快照（模块加载时定值；部分设置时未设字段为 undefined → 回退表价；env 价为平价，两档同用）。 */
const ENV_OVERRIDE: Partial<ModelPrice> | null = (() => {
    const input = envPrice("DEEP_SEEK_PRICE_INPUT");
    const output = envPrice("DEEP_SEEK_PRICE_OUTPUT");
    const cacheHit = envPrice("DEEP_SEEK_PRICE_CACHEHIT");
    if (input === undefined && output === undefined && cacheHit === undefined) return null;
    return { input, output, cacheHit };
})();

/**
 * 取模型单价三元组：按 ts 判峰谷档取表价，env 所设字段逐项覆盖（平价语义）。
 * ★ env 覆盖门控（智谱接入方案 §3.5，2026-12-21）：不对「表内非 deepseek 模型」生效——用户在
 *   deepseek 中转场景设过的 DEEP_SEEK_PRICE_* 不得污染 zhipu 表内价（错价记账）；表外模型
 *   （无表价条目）的「三键全设 = 用户声明完整价格」既有语义保持不变。
 * @param ts 折算时刻（历史记录传记录自身时间；缺省现在）。
 * @returns 无价可用（无表价且 env 三键不全）→ null，上层只显 token 不显钱。
 */
export const priceFor = (model: string, ts?: Date): ModelPrice | null => {
    const tier = MODEL_PRICES[model];
    const base = tier ? (isBeijingPeak(ts ?? new Date()) ? tier.peak : tier.idle) : undefined;
    if (!ENV_OVERRIDE) return base ?? null;
    if (tier && !model.startsWith("deepseek-")) return base ?? null;
    const input = ENV_OVERRIDE.input ?? base?.input;
    const output = ENV_OVERRIDE.output ?? base?.output;
    const cacheHit = ENV_OVERRIDE.cacheHit ?? base?.cacheHit;
    if (input === undefined || output === undefined || cacheHit === undefined) return null;
    return { input, output, cacheHit };
};

/** 折算入参（口径 = UsageSnapshot：DeepSeek 真实回传的 prompt/completion/cached tokens）。 */
export interface UsageTokens {
    promptTokens?: number;
    completionTokens?: number;
    cachedTokens?: number;
}

/**
 * 按 usage 真实回传数字折算成本（元）：(未命中输入×input + 命中×cacheHit + 输出×output) / 1e6。
 * 非缓存输入 = promptTokens − cachedTokens（各分量下限 0 防御脏数据）；全零 usage → 0（合法值，非 null）。
 * @param ts 折算时刻（判峰谷档；缺省现在——runAgent 逐轮调用即逐轮判档，跨峰谷边界的 run 误差 ≤ 一轮）。
 * @returns 无价格条目 → null（绝不编数，上层 graceful 只显 token）。
 */
export const calcCostYuan = (model: string, u: UsageTokens, ts?: Date): number | null => {
    const p = priceFor(model, ts);
    if (!p) return null;
    const cached = Math.max(0, u.cachedTokens ?? 0);
    const miss = Math.max(0, (u.promptTokens ?? 0) - cached);
    const completion = Math.max(0, u.completionTokens ?? 0);
    return (miss * p.input + cached * p.cacheHit + completion * p.output) / 1e6;
};
