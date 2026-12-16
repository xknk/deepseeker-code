/**
 * @file tool/computerSession.ts
 * @description computer-use 工具面的会话级状态（feat/computer-use P0，方案 §3.2）：
 *  1) settings 开关快照：computerUse.enabled（全局 settings.json，默认 false）按 sessionId 冻结——
 *     prepareToolsAndInjections 每个 run 都重跑 validateEnvironment，直接实时读 settings 会因
 *     「会话中途改配置」翻转工具表 → 全历史 re-prefill 击穿前缀缓存（红线 1）。快照在会话首个 run
 *     定格（null/false 也是定格态），改配置下一会话才生效（验收 7）。
 *  2) /computer 授权注册表：按 sessionId 保存在内存中——进程重启、新会话、spawn_agent 子代理
 *     （子会话 sessionId 不同）均不继承。/computer 只设标志不改工具表（执行层门控，同 planMode
 *     「执行层拒绝而非裁表」纪律）。
 *  3) computerUseGateDenial 纯函数：早门（toolExecution.resolveEarlyOutcome，同 planMode 门禁位）
 *     与工具 execute 兜底共用的拒绝判定——batch 恒拒（无解锁槽位）优先于授权判定。
 *
 *  分层约束：本模块是注册层/执行层共用的会话状态件，零 import agent 内部（runAgent/压缩/召回）；
 *  I/O 层（helper 进程）在 computerIO.ts，本模块只做纯内存状态 + 配置读取。
 *  ★ P0 只认全局 settings.json（appConfig.dataDir/settings.json），刻意不读项目级——
 *  项目级属高危开关，必须像 permissions/hooks 一样走信任闸门（includeProject 模式），P1 接入。
 */
import { readFileSync } from "fs";
import path from "path";
import { appConfig } from "@/config/index.ts";
import { computerT } from "./registry/strings/computerStrings.ts";

/** 「batch-」前缀：batchRunner 派生会话 id 的形态（batch-<工单id>）。方案 §3.2 batch 硬闸锚点。 */
const BATCH_SESSION_PREFIX = "batch-";

/** 读取全局 settings.json 的 computerUse.enabled（默认 false；文件缺失/解析失败一律 false，fail-closed）。 */
const readEnabledRaw = (): boolean => {
    try {
        const raw = readFileSync(path.join(appConfig.dataDir, "settings.json"), "utf-8");
        const parsed = JSON.parse(raw);
        return parsed?.computerUse?.enabled === true; // 严格 true 才开（默认关；缺键/非布尔均关）
    } catch {
        return false;
    }
};

/** 会话级开关快照：sessionId → 首个 run 定格值（false 也是定格态，同样不许中途翻转）。 */
const enabledSnapshots = new Map<string, boolean>();

/**
 * 会话冻结的开关值：validateEnvironment（工具在场性）唯一配置来源。
 * @param sessionId 会话 id（runAgent options 必传；undefined 属非标准调用，防御性回退实时读——
 *                  正常链路恒走快照分支）
 */
export const isComputerUseEnabledForSession = (sessionId?: string): boolean => {
    if (sessionId === undefined || sessionId === "") return readEnabledRaw();
    if (!enabledSnapshots.has(sessionId)) {
        enabledSnapshots.set(sessionId, readEnabledRaw()); // 首个 run 定格（false 也是定格态）
    }
    return enabledSnapshots.get(sessionId) === true;
};

/** /computer 授权注册表（仅内存）：sessionId → 已授权。无 TTL 无持久化（作者刻意设计域，对标「审批无 TTL」）。 */
const authorizedSessions = new Set<string>();

/** /computer 进入：置会话授权标志。只设标志，不改工具表。 */
export const authorizeComputerSession = (sessionId: string): void => {
    authorizedSessions.add(sessionId);
};

/** /computer 退出（toggle off）：撤销授权标志。返回撤销前是否已授权（供文案呈现）。 */
export const revokeComputerSession = (sessionId: string): boolean => {
    const had = authorizedSessions.has(sessionId);
    authorizedSessions.delete(sessionId);
    return had;
};

/** 会话是否已 /computer 授权。宿主在构造 RunAgentOptions 时查询（经 HostOptions.computerAuthorized
 *  显式传入 core，不走隐式读——与 planMode 的 options 透传同款纪律）。 */
export const isComputerAuthorizedSession = (sessionId: string): boolean => authorizedSessions.has(sessionId);

/**
 * computerUse 工具的门控判定（纯函数，早门与 execute 兜底共用）。
 * 判定序：batch 恒拒 > 未授权拒答 > 放行（null）。
 * @param authorized 会话授权标志（ctx.computerAuthorized === true 才算已授权）
 * @param sessionId  会话 id（batch- 前缀即拒，authorized 与否无关——硬闸不可被授权顶掉）
 * @returns null=放行；否则面向模型的拒绝文案（早门原样回灌；execute 兜底经 toolFailure() 包装）
 */
export const computerUseGateDenial = (authorized: boolean, sessionId: string | undefined): string | null => {
    const t = computerT();
    if (typeof sessionId === "string" && sessionId.startsWith(BATCH_SESSION_PREFIX)) return t.gateBatchDenied;
    if (!authorized) return t.gateNotAuthorized;
    return null;
};

/** 测试专用：清空全部会话态（快照 + 授权）。生产代码禁止调用。 */
export const resetComputerSessionStateForTest = (): void => {
    enabledSnapshots.clear();
    authorizedSessions.clear();
};
