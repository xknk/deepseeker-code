/**
 * @file llm/providerRoute.ts
 * @description 跨厂路由 resolver（#17 跨厂路由方案 §2，2026-12-23）：按模型 id 解析实际服务厂。
 *
 *  背景：DEEP_SEEK_PROVIDER 从「三选一独占」变「默认厂」语义（方案 §4）——两 key 同配时 DS 与智谱
 *  并行可达，角色插槽（/model 会话模型、/plan-model 计划期模型、spawn_agent/manifest 子代理模型）
 *  产出的模型 id 字符串按厂归属路由：glm-* 打智谱、deepseek-* 打 DeepSeek。
 *
 *  ★ 解析顺序钉死为六步（方案 §2 伪码逐条对应，评审三轮定案勿重排）：
 *    0. 测试注入/非内置厂短路——activeProvider.id ∉ {deepseek, zhipu, replay} → 恒返回 activeProvider
 *       （路由关闭）。既有 31 个测试文件用 setActiveProvider 注入 id=recording/chain 的假 provider、
 *       同时传 deepseek-plan-a 这类模型名——不短路会被第 3 步前缀规则绕过假 provider 打真客户端，
 *       测试大面积挂（2026-12-23 评估补，最高优先）。
 *    1. replay 独占——DEEP_SEEK_PROVIDER=replay 时恒返回 replay provider（路由禁用，方案 §8 红线，
 *       回放产物逐字节不变由 S7/既有回放测试钉死）。
 *    2. 显式命中——modelId ∈ 厂【静态】selectableModels 合集 → 返回该厂。刻意【不含】各厂
 *       fallbackModel / env 覆盖名（DEEP_SEEK_MODEL/ZHIPU_MODEL）：VSCode 设置项 deepseekerCode.model
 *       写进 DEEP_SEEK_MODEL→fallbackModel，双 key 下若填 glm-5.4，同时命中「DS fallbackModel」与
 *       glm- 前缀会判错归属；静态面 + 前缀已覆盖真实场景（2026-12-23 评估补）。
 *    3. 前缀兜底——glm-* → zhipu、deepseek-* → deepseek（自定义 id 挡网关改名场景）。
 *    4. 未命中/未传 → activeProvider（默认厂）——逐字节现状行为，零回归安全网。
 *    5. 同厂本体——解析结果厂 === activeProvider.id → 返回 activeProvider 本体（Proxy）而非静态
 *       provider 对象：保留惰性初始化/热切换/测试替换语义（2026-12-23 评估补；activeProvider 本体
 *       是 model.ts 的 Proxy，get trap 实时转发 _active，消费点经 ESM live binding 感知切换）。
 *
 *  ★ 红线（方案 §8）：不重建 activeProvider 单例（Proxy 惰性单例是模块环 TDZ 修复的承重墙）——
 *    本模块只新增 resolver，默认路径回落它；replay 下路由禁用。
 *  ★ key 未配语义：路由到未配 key 的厂 → 既有懒加载显式中文报错延迟到首次调用（两厂 client 先例），
 *    不做启动期预检（方案 §2 定案）。
 */
import { LLMProvider } from "./provider.ts";
import { activeProvider } from "./model.ts";
import { deepseekProvider } from "./providers/deepseek/index.ts";
import { zhipuProvider } from "./providers/zhipu/index.ts";

/** 内置厂白名单：跨厂路由只对内置三厂生效（第 0 步判据）。 */
const BUILTIN_PROVIDER_IDS: ReadonlySet<string> = new Set(["deepseek", "zhipu", "replay"]);

/**
 * 按模型 id 解析实际服务厂（六步算法见文件头；streamInference 是唯一接线点，一处收拢）。
 * @param modelId 生效模型 id（opts.model 已 trim 的非空值或 undefined——undefined 走第 4 步回落默认厂）。
 */
export const resolveProviderForModel = (modelId?: string): LLMProvider => {
    const activeId = activeProvider.id;
    // 第 0 步：测试注入/非内置厂短路——恒返回 activeProvider，路由整体关闭（防前缀规则劫持假 provider）
    if (!BUILTIN_PROVIDER_IDS.has(activeId)) return activeProvider;
    // 第 1 步：replay 独占——回放模式下路由禁用（红线 §8，S7 逐字节回归）
    if (activeId === "replay") return activeProvider;
    const m = typeof modelId === "string" ? modelId.trim() : "";
    let matched: LLMProvider | undefined;
    if (m) {
        // 第 2 步：显式命中——静态 selectableModels 合集（调用时读，随厂目录单一数据源）。
        // 刻意不查各厂 fallbackModel / env 覆盖名（判错归属场景见文件头第 2 步注释）。
        if ((deepseekProvider.selectableModels as readonly string[]).includes(m)) matched = deepseekProvider;
        else if ((zhipuProvider.selectableModels as readonly string[]).includes(m)) matched = zhipuProvider;
        // 第 3 步：前缀兜底——两家族 id 不撞名（deepseek-* vs glm-*），自定义 id 挡网关改名场景
        else if (m.startsWith("glm-")) matched = zhipuProvider;
        else if (m.startsWith("deepseek-")) matched = deepseekProvider;
    }
    // 第 4 步：未命中/未传 → activeProvider（默认厂）——逐字节现状行为
    if (!matched) return activeProvider;
    // 第 5 步：同厂本体——返回 activeProvider（Proxy）而非静态对象，保热切换/测试替换语义
    return matched.id === activeId ? activeProvider : matched;
};

/**
 * 跨厂并集候选（#17 方案 §4 / S8 发现路径，2026-12-23）：默认厂 selectableModels ∪ 对方家族
 * 静态 selectableModels——按【对方 key 在场】过滤（防列出不可用 id；缺对方 key 时行为与
 * 现状逐字节一致）。CLI /switch picker（useChatState openModelPicker/openPlanModelPicker）
 * 与 VSCode activate 快照（extension.ts selectableModels）同源读取本 helper——勿两处各写一份。
 * ★ VSCode 设置项 model/auxModel 在 zhipu 下不生效（走 env，§9 待拍板 3 定案）：双 key 推荐配置
 *   下切模型走 /model 或 picker，别在设置项里改（文档面须标清，见 CLAUDE.md 运行段）。
 */
export const crossProviderSelectableModels = (): string[] => {
    const out = [...activeProvider.selectableModels];
    const activeId = activeProvider.id;
    if (activeId === "deepseek" && process.env.ZHIPU_API_KEY) out.push(...zhipuProvider.selectableModels);
    else if (activeId === "zhipu" && process.env.DEEP_SEEK_API_KEY) out.push(...deepseekProvider.selectableModels);
    return [...new Set(out)];
};
