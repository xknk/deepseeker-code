/**
 * @file llm/planModelFallback.ts
 * @description #28 卡 7（2026-12-31）计划期模型不可用退化的进程级缓存 + 预检判定。
 *
 *  背景：计划期模型（/plan-model 或 env DEEP_SEEK_PLAN_MODEL）覆盖会话模型跑计划轮时，若该模型
 *  所在厂 key 未配 / 401 无权限 / 402·1113 欠费 / 404 模型不存在，run 直接死。本模块支撑两层退化：
 *  ① 发请求前的免费预检（跨厂且对方 key 不在 env → 直接退化不发请求）；② 运行期首次零 delta
 *  收到不可用错误 → 退化一次并用会话模型重发。两处的「已知不可用」结论都缓存在此（进程级、
 *  不落盘——重启即清，充值/配 key 后重选 /plan-model 也清）。
 *
 *  零 core import 叶子：只依赖 node 与 providerEnv 的常量表（防模块环，与 providerEnv 同纪律）。
 */

/** 模型不可用的原因码（UI 事件 model.plan_fallback 的 reasonCode 字段源）。 */
export type PlanModelFallbackReason = 'no_key' | 'unauthorized' | 'quota' | 'not_found';

/** 进程级缓存：计划模型 id → 已知不可用原因码。重启即清；/plan-model 重设同 id 时清除（重试机会）。 */
const fallbackCache = new Map<string, PlanModelFallbackReason>();

/** 查询：该计划模型 id 是否已知不可用（预检第二判据）。 */
export const getPlanModelFallbackReason = (planModelId: string): PlanModelFallbackReason | undefined =>
    fallbackCache.get(planModelId);

/** 写入：运行期实测不可用后记原因码（同 id 覆盖——以最新一次实测为准）。 */
export const setPlanModelFallback = (planModelId: string, reason: PlanModelFallbackReason): void => {
    fallbackCache.set(planModelId, reason);
};

/** 清除：/plan-model 重新设定该 id 时调用（给一次重试机会——充值/配 key 后立即可用）。 */
export const clearPlanModelFallback = (planModelId: string): void => {
    fallbackCache.delete(planModelId);
};

/**
 * 免费预检判定（streamInference 发请求前调用）：计划模型 id 解析到的路由厂 ≠ 默认厂（跨厂）
 * 且该厂 key 不在环境变量 → no_key。key 在场与否查 env——两宿主最终都把 provider 配置写进 env
 * （VSCode activate applyProvidersConfig / CLI preload-config 回填），读 env 即含配置组生效结果。
 * @param routedId        计划模型经 resolveProviderForModel 解析出的厂 id
 * @param activeId        默认厂 id（activeProvider.id）
 * @param keyEnvOf        厂 id → key env 名（注入 PROVIDER_KEY_ENV，保持本模块零 import 面）
 */
export const planModelPreflightNoKey = (
    routedId: string,
    activeId: string,
    keyEnvOf: (id: string) => string | undefined,
): boolean => routedId !== activeId && !(keyEnvOf(routedId) && process.env[keyEnvOf(routedId)!]);

/** 原因码 → HTTP 状态映射（运行期实测分类用）：401=无权限、402/1113=欠费、404=模型不存在。 */
export const reasonCodeOfStatus = (status: number, code: string): PlanModelFallbackReason => {
    if (status === 401) return 'unauthorized';
    if (status === 402 || code === '1113') return 'quota';
    if (status === 404) return 'not_found';
    return 'unauthorized';   // 防御缺省（分类器白名单已收窄，理论不可达）
};
