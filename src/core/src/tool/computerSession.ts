/**
 * @file tool/computerSession.ts
 * @description computer-use 工具面的会话级状态（feat/computer-use，方案 §3.2/§3.3）：
 *  1) settings 开关快照：全局 `~/.deepseeker-code/settings.json` 的 computerUse.enabled（默认 false）
 *     + P1 项目级信任闸门——项目 `.deepseeker-code/settings.json` 可启用，但仅当 cwd 已被用户信任
 *     （trust/index.ts isTrustedDir，与 permissions/hooks 的 includeProject 同源闸门）：恶意仓库一句
 *     项目 settings 解锁桌面操控的门被关死。语义=并集（全局开 或 受信任项目开）。快照按 sessionId
 *     冻结——prepareToolsAndInjections 每个 run 都重跑 validateEnvironment，实时读会翻转工具表
 *     → 全历史 re-prefill 击穿前缀缓存（红线 1）；改配置下一会话才生效（验收 7）。
 *  2) /computer 授权注册表：按 sessionId 保存在内存中——进程重启、新会话、spawn_agent 子代理
 *     （子会话 sessionId 不同）均不继承。/computer 只设标志不改工具表（执行层门控，同 planMode
 *     「执行层拒绝而非裁表」纪律）。
 *  3) computerUseGateDenial 纯函数：早门（toolExecution.resolveEarlyOutcome，同 planMode 门禁位）
 *     与工具 execute 兜底共用的拒绝判定——batch 恒拒（无解锁槽位）优先于授权判定。
 *  4) 监督式安全面 P1 会话记忆（方案 §3.3 第三/二层）：
 *     - 高危类别首确认记忆：本会话同类（send/delete/pay/upload）第一次人工确认后，后续同类只走
 *       倒计时不再弹确认（会话级、不跨会话持久化——屏幕识别是启发式，always 级不发放送/删除/支付类）；
 *     - 接管让渡水位：上次「已认可的用户输入/注入」墙钟（GetLastInputInfo 启发式，用户输入永远优先
 *       ——真实输入晚于水位 = 用户接管，动作让渡一次并抬水位）。
 *
 *  分层约束：本模块是注册层/执行层共用的会话状态件，零 import agent 内部（runAgent/压缩/召回）；
 *  I/O 层（helper 进程）在 computerIO.ts，本模块只做纯内存状态 + 配置/信任读取。
 */
import { readFileSync } from "fs";
import path from "path";
import { appConfig } from "@/config/index.ts";
import { isTrustedDir } from "@/trust/index.ts";
import { injectMarkedBlock } from "@/common/index.ts";
import { computerT } from "./registry/strings/computerStrings.ts";

/** 「batch-」前缀：batchRunner 派生会话 id 的形态（batch-<工单id>）。方案 §3.2 batch 硬闸锚点。 */
const BATCH_SESSION_PREFIX = "batch-";

/** 读取一份 settings.json 的 computerUse.enabled（严格 true 才开；文件缺失/解析失败=false，fail-closed）。 */
const readEnabledFrom = (configPath: string): boolean => {
    try {
        const raw = readFileSync(configPath, "utf-8");
        const parsed = JSON.parse(raw);
        return parsed?.computerUse?.enabled === true;
    } catch {
        return false;
    }
};

/** 全局开关（始终生效）。 */
const readGlobalEnabled = (): boolean => readEnabledFrom(path.join(appConfig.dataDir, "settings.json"));

/** 项目级开关基准目录：WORKSPACE_ROOT 优先（guard/config 的测试与多根惯例），缺省 process.cwd()。 */
const projectBaseDir = (): string => process.env.WORKSPACE_ROOT || process.cwd();

/** 项目级开关：<基准目录>/.deepseeker-code/settings.json；仅当该目录受信任时生效（信任闸门，P1 接入）。 */
const readProjectEnabledIfTrusted = async (): Promise<boolean> => {
    const base = projectBaseDir();
    const projectEnabled = readEnabledFrom(path.join(base, ".deepseeker-code", "settings.json"));
    if (!projectEnabled) return false;
    try {
        return await isTrustedDir(base); // 未信任目录：项目配置一律视同关闭
    } catch {
        return false; // 信任读取异常 → fail-closed
    }
};

/** 会话级开关快照：sessionId → 定格 Promise（false 也是定格态，同样不许中途翻转）。 */
const enabledSnapshots = new Map<string, Promise<boolean>>();

/**
 * 会话冻结的开关值：validateEnvironment（工具在场性）唯一配置来源。
 * 语义=并集：全局开 或（cwd 受信任 且 项目级开）。
 * @param sessionId 会话 id（runAgent options 必传；undefined 属非标准调用，防御性回退实时读——
 *                  正常链路恒走快照分支）
 */
export const isComputerUseEnabledForSession = async (sessionId?: string): Promise<boolean> => {
    if (sessionId === undefined || sessionId === "") return readGlobalEnabled();
    if (!enabledSnapshots.has(sessionId)) {
        enabledSnapshots.set(sessionId, (async () =>
            readGlobalEnabled() || (await readProjectEnabledIfTrusted()))());
    }
    return (await enabledSnapshots.get(sessionId)!) === true;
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

// —— P1 监督式安全面：高危首确认记忆 + 接管让渡水位（方案 §3.3 第二/三层，会话级不持久化） ——

/** 高危类别（首批清单，方案 §3.3 第三层）。屏幕识别是启发式（UIA 角色+文本），漏判兜底=全程可见+可中断。 */
export type ComputerDangerCategory = "send" | "delete" | "pay" | "upload";

/** 本会话已人工确认过的高危类别（key = sessionId:category）。之后同类走倒计时不再弹确认。 */
const dangerConfirmed = new Set<string>();

/** 高危类别本会话是否已确认过（第一次确认后 true）。 */
export const isDangerCategoryConfirmed = (sessionId: string, category: ComputerDangerCategory): boolean =>
    dangerConfirmed.has(`${sessionId}:${category}`);

/** 记录本会话某高危类别已人工确认。 */
export const markDangerCategoryConfirmed = (sessionId: string, category: ComputerDangerCategory): void => {
    dangerConfirmed.add(`${sessionId}:${category}`);
};

/** 接管让渡水位（key = sessionId）：上次已认可的用户输入/注入墙钟（ms）。 */
const ackWalls = new Map<string, number>();

/** 读取让渡水位（未记录=0，即「尚无基线」→ 不触发让渡）。 */
export const getAckWall = (sessionId: string): number => ackWalls.get(sessionId) ?? 0;

/** 抬高让渡水位（动作成功注入后 / 让渡确认后调用；只增不减）。 */
export const setAckWall = (sessionId: string, wallMs: number): void => {
    const cur = ackWalls.get(sessionId) ?? 0;
    if (wallMs > cur) ackWalls.set(sessionId, wallMs);
};

/**
 * 接管判定（纯函数）：helper 报告的「最近一次真实用户输入」晚于让渡水位 + 容差 → 用户接管，动作让渡。
 * @param liWall  helper 侧换算的最近用户输入墙钟（GetLastInputInfo → 墙钟 ms；0=无从读取，不触发）
 * @param ackWall 当前水位（getAckWall）
 * @param toleranceMs 容差（默认 500ms：注入与输入采样的时钟缝隙）
 */
export const takeoverRequired = (liWall: number, ackWall: number, toleranceMs = 500): boolean =>
    Number.isFinite(liWall) && liWall > 0 && liWall > ackWall + toleranceMs;

/** 测试专用：清空全部会话态（快照 + 授权 + 高危记忆 + 水位）。生产代码禁止调用。 */
export const resetComputerSessionStateForTest = (): void => {
    enabledSnapshots.clear();
    authorizedSessions.clear();
    dangerConfirmed.clear();
    ackWalls.clear();
};

// —— P2：computer-use 使用守则（fence 注入，方案 §4 P2「提示词」面 + 工单 §九发现 3 效率对策）——
//  承载：定位优先级 / 截图节流 / 失败换路径 / grounding 自检。开关按会话冻结 → 注入文本跨 run
//  字节恒定，不破前缀缓存（fence 幂等机制与 memory/locale 同款）。

const COMPUTER_FENCE = "⟦DSC:COMPUTER⟧";

/** 守则正文（模型面，固定中文；改动=下一会话生效，会话内字节恒定）。刻意不进 locale 词表——
 *  工具 schema description 同为模型面中文惯例。 */
const COMPUTER_GUIDANCE = `【computer-use 使用守则】
- 到达目标应用的优先级（勿颠倒）：先 list_windows 查清单 → 已在列表（**含[后台]托盘窗口，标[后台]也能 activate_window 唤醒，勿因后台而搜索重开**）→ activate_window 直接切换（**绝不用开始菜单搜索重新开**）；确认不在列表 → 开始菜单搜索启动一次。已在前台就直接用，任何切换都别绕路。
- 打开/切换/操作应用程序（微信/浏览器/记事本/资源管理器等）一律走上述 computer 工具路径，**勿用 run_command 启动应用**——命令执行会触发人工审批打断任务，且绕过窗口管理。
- 动作前先定位：优先 get_uia_tree（省 token，rect 即物理坐标），辅以 screenshot；无定位凭据不盲点坐标。
- 截图节流：仅在需要判断界面状态时截图；连续动作（输入→回车→保存）不必每步截图，任务节点处再截。
- 失败处理：点击无反应先重定位（get_uia_tree/截图），勿原地重复同一坐标；同点连续 2 次无效即换路径或报告用户。
- 提交类动作（发送/保存/删除）完成后截图确认实际效果再继续（grounding 自检）。
- 文本编辑中 Ctrl+A+Delete 清空重写属合法编辑；密码框/凭据输入由用户处理，勿尝试。
- 应用未启动/未登录：正常打开后遇登录界面（二维码/密码/验证码）立即停止并报告用户，等用户完成后继续；勿尝试扫码、输入凭据或绕过。
- 坐标一律虚拟桌面物理像素（screenshot 返回已附换算系数）。`;

/** 注入使用守则到系统提示词（fence 幂等）。调用方（systemInjections）须先判 win32 + 会话开关已开
 *  （await isComputerUseEnabledForSession）——本函数不做判定，只负责注入。 */
export const injectComputerGuidance = (message: any[]): void => {
    injectMarkedBlock(message, COMPUTER_FENCE, COMPUTER_GUIDANCE);
};
