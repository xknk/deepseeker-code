/**
 * @file tool/registry/computer.ts
 * @description computer-use 工具面（feat/computer-use，方案 §2/§3）：Windows 桌面操控六工具——
 *   screenshot（SAFE 只读，externalContent）/ click（MUTATION 动作）/ type_text（MUTATION 动作）/
 *   press_key（MUTATION 动作）/ scroll（MUTATION 动作，P1）/ get_uia_tree（SAFE 只读，externalContent）。
 *
 *  注册层薄壳：I/O 全在 computerIO.ts（常驻 PowerShell helper，JSON-line stdio），本文件只做
 *  协议包装 + 门控 + 监督式安全面 + 结果文案。分层红线：不 import 任何 agent 内部（runAgent/
 *  压缩/召回零依赖），为后期 I/O 层包 MCP server 对外留路（方案 §6）。
 *
 *  门控三层（方案 §3.2，验收 4/5/8）：
 *  ① validateEnvironment：非 win32 / 全局开关未开（或受信任项目级未开）会话冻结快照 /
 *     powershell 探活失败 → 工具不进表（会话内恒定；helper 运行期故障走 execute 层失败文案，
 *     不裁表，红线 1「工具表全会话恒定」优先于「helper 起不来时剔除」）；
 *  ② toolExecution.resolveEarlyOutcome 早门（computerUse 声明 + computerUseGateDenial）：
 *     batch-* 恒拒 / 未授权拒答「请先 /computer 进入」——不发审批、不加锁、不进 hook（planMode 同款）；
 *  ③ execute 入口兜底（belt）：门控判定再查一次——工具自包含，非标准执行路径直调 execute 也拒。
 *
 *  串行保障（方案 §3.1 四修）：screenshot/get_uia_tree 虽为 SAFE+isSync（canParallelize 默认放行），
 *  显式声明 parallelizable:false——防与 click 等动作类交叉执行；click/type_text/press_key/scroll
 *  属 MUTATION 天然串行，无需声明。勿用 exclusiveLock（那是 isSync:false 后台任务占锁的语义）。
 *
 *  监督式安全面（方案 §3.3）：
 *  - 第二层（会话即授权 + 全程可见 + 随时可中断）：动作流不弹逐动作审批（runSecurityGates 按
 *    computerUse + ctx.computerAuthorized 放行）；abortSignal 即停；P1 新增「用户输入永远优先」：
 *    GetLastInputInfo 墙钟晚于让渡水位 → 动作让渡一次（takeoverRequired）。
 *  - 第三层（高危倒计时，P1）：click 目标控件按 UIA 角色+名称启发式识别高危（发送/删除/支付/上传，
 *    classifyDanger）——本会话同类第一次经 requestApproval 人工确认（会话级记忆，不跨会话持久化），
 *    之后同类只走 3s 倒计时（emitProgress 展示 + Esc 可取消）。尽力而为，漏判兜底=第二层。
 *  - 第四层（硬性禁区，P1，靠客观信号不靠文本猜）：UIA IsPassword 真属性（helper 在动作时点二次
 *    硬拒 + 预检提前拒）、UAC 提权窗（consent.exe 进程）、敏感进程黑名单（密码管理器类）→ 直接拒；
 *    不读剪贴板（helper 从未实现剪贴板通道）；不向密码框输入凭据。
 *  - provenance：screenshot/get_uia_tree 声明 externalContent:true（屏幕即不可信外部内容源）；
 *    provenance 门不压在动作流上（computer 工具不声明 provenanceGate）。
 */
import { toolFailure, CustomTool, ToolContext, ToolSafetyLevel, type ToolExecuteResult } from "../type.ts";
import { callHelper, probeHelperAvailable, SCREENSHOT_MAX_EDGE, TYPE_TEXT_MAX_CHARS, UIA_DEFAULT_DEPTH, UIA_MAX_DEPTH, UIA_DEFAULT_NODES, UIA_MAX_NODES } from "../computerIO.ts";
import {
    isComputerUseEnabledForSession, computerUseGateDenial,
    isDangerCategoryConfirmed, markDangerCategoryConfirmed, getAckWall, setAckWall, takeoverRequired,
    type ComputerDangerCategory,
} from "../computerSession.ts";
import { computerT, fillMsg } from "./strings/computerStrings.ts";
import { isVisionEnabled } from "@/session/contentParts.ts";

/**
 * execute 入口兜底门（belt）：早门（toolExecution.resolveEarlyOutcome）是第一道，此处是第二道——
 * 非标准执行路径（测试直调 / 第三方注册表漏接早门）也 fail-closed。命中即返回结构化失败。
 */
const requireComputerSession = (ctx?: ToolContext): ReturnType<typeof toolFailure> | null => {
    const denial = computerUseGateDenial(ctx?.computerAuthorized === true, ctx?.sessionId);
    return denial ? toolFailure(denial, 'permission') : null;
};

/**
 * 环境断言（工具在场性唯一来源，方案 §3.2）：win32 + 开关会话快照（全局 或 受信任项目级）+
 * powershell 探活（会话缓存）。刻意不做的两件事：helper 运行期 liveness（会话内故障不裁表，
 * execute 层失败兜底——红线 1）；视觉能力（三修订：ToolContext 无模型字段 + /model 切换与
 * 400 自学习会翻表，视觉兜底走 execute）。
 */
const computerEnvOk = async (ctx?: ToolContext): Promise<boolean> => {
    if (process.platform !== "win32") return false;
    const sid = ctx?.sessionId;
    if (!sid) return false; // fail-closed：validationCtx 恒带 sessionId，缺即非标准调用
    if (!(await isComputerUseEnabledForSession(sid))) return false;
    return await probeHelperAvailable(sid);
};

/** helper 异常统一出口（结构化失败 + 降级指引）。 */
const helperFail = (e: unknown): ReturnType<typeof toolFailure> => {
    const t = computerT();
    return toolFailure(fillMsg(t.helperFail, e instanceof Error ? e.message : String(e)), 'runtime');
};

/** 前台窗口文案（动作类结果附作用域提示行——切换应用/开新窗口的知会不阻断，方案 §3.3 P0 形态）。 */
const fgText = (fg: { process?: string; title?: string } | undefined): string => {
    const t = computerT();
    return t.fgInfo(fg?.title ?? "?", fg?.process ?? "?");
};

// —— 第四层：硬性禁区（客观信号） ——

/** 敏感进程黑名单（密码管理器类，小写 contains 匹配）。consent.exe（UAC 提权确认窗）单独硬拒。 */
export const SENSITIVE_PROCESSES = [
    "keepass", "keepassxc", "1password", "bitwarden", "lastpass", "dashlane",
    "enpass", "roboform", "nordpass", "protonpass", "passwordsafe",
];

/** 敏感进程判定（纯函数，测试锚点）：consent=UAC 提权窗；黑名单命中=密码管理器。返回拒绝文案或 null。 */
export const sensitiveProcessDenial = (processName: string | undefined): string | null => {
    const p = String(processName ?? "").toLowerCase();
    if (!p) return null;
    const t = computerT();
    if (p === "consent") return t.consentRefused;
    const hit = SENSITIVE_PROCESSES.find((k) => p.includes(k));
    return hit ? t.sensitiveProcess(p) : null;
};

// —— 第三层：高危识别（尽力而为，UIA 角色+名称启发式） ——

/** 高危关键词（首批清单：发送/删除/支付/上传；中英双语）。刻意从窄——误报的代价是多一次确认/倒计时。 */
const DANGER_PATTERNS: Array<{ category: ComputerDangerCategory; re: RegExp }> = [
    { category: "send", re: /^(发送|发出|提交|发布|回复|send|submit|publish|post|reply)/i },
    { category: "delete", re: /(删除|移除|清空|格式化|永久|delete|remove|clear|empty trash|permanently|format)/i },
    { category: "pay", re: /(支付|付款|购买|结算|转账|pay|payment|purchase|buy|checkout|transfer)/i },
    { category: "upload", re: /(上传|导出|upload|export)/i },
];
/** 角色门（防正文文本误触发）：只有按钮类控件参与高危匹配。 */
const BUTTONISH_ROLES = /button|splitbutton|menuitem|hyperlink|tabitem|treeitem|listitem|custom/i;

/**
 * 高危识别（纯函数，测试锚点）：按钮类控件 + 名称命中高危关键词 → 类别；否则 null。
 * role/name 来自 helper 的 UIA 目标查询（方案 §3.3：尽力而为，漏判兜底=第二层可见+可中断）。
 */
export const classifyDanger = (role: string | undefined, name: string | undefined): ComputerDangerCategory | null => {
    const n = String(name ?? "").trim();
    if (!n || !BUTTONISH_ROLES.test(String(role ?? ""))) return null;
    for (const p of DANGER_PATTERNS) if (p.re.test(n)) return p.category;
    return null;
};

/** 高危类别展示名（词表取值必须在调用期）。 */
const dangerLabel = (category: ComputerDangerCategory): string => {
    const t = computerT();
    switch (category) {
        case "send": return t.dangerCatSend;
        case "delete": return t.dangerCatDelete;
        case "pay": return t.dangerCatPay;
        case "upload": return t.dangerCatUpload;
    }
};

/** 高危倒计时时长（ms，方案 §3.3：3~5s 取 3s）。 */
const COUNTDOWN_MS = 3_000;

// —— P2：键盘高危语义映射（方案七修拍板落地，press_key 的 Delete/Return 盲区修复）——
//  背景：classifyDanger 只判 click 目标按钮，聊天窗「打完字按 Return 发送」与资源管理器
//  「按 Delete 删文件」两大键盘主路径不经高危判定（P1 真机实测零确认直落，工单 §九发现 2）。
//  从窄实现（宁漏勿滥，漏判兜底=第二层）：编辑焦点放行护住普通文本编辑（场景 A 清空重写）。

/** 聊天应用进程清单（Return→send 的唯一触发面；清单外回车一律不判——地址栏/记事本/表单零误伤）。 */
export const CHAT_PROCESSES = ["weixin", "wechat", "qq", "tim", "telegram", "discord", "slack", "feishu", "lark", "dingtalk"];

/** 可编辑焦点判定：role=Edit（文本框本体）直判；Document/Text 等宽义角色必须看 Value/Text
 *  pattern（只读文档视图无编辑 pattern——裸 Delete 对选中项是破坏性操作，不豁免）。
 *  ★ P2 真机实证修正（2026-12-16，K2 诊断）：Win11 explorer 文件项 role=ListItem 却带
 *  ValuePattern（重命名/详细信息面板用）——纯 pattern 启发式把"选中项"误判成可编辑，裸 Delete
 *  漏拦。两条反信号封口：项类角色（ListItem/TreeItem 等）恒不可编辑；带 SelectionItemPattern
 *  = 可被选中项 ≠ 编辑框（explorer 文件项实证形态：Invoke+Value+SelectionItem+ScrollItem）。 */
const EDITABLE_ROLE = /^edit$/i;
const EDITABLE_PATTERN = /valuepattern|textpattern/i;
/** 项类角色：其 ValuePattern 是显示值（重命名/详情），不是可编辑文本。 */
const ITEMISH_ROLES = /^(listitem|treeitem|dataitem|header|headeritem|menuitem|tabitem|combobox)$/i;
const isEditableTarget = (target: TargetInfo | undefined): boolean => {
    const role = String(target?.role ?? "");
    if (ITEMISH_ROLES.test(role)) return false;
    const pats = (target?.patterns ?? []).map(String);
    if (pats.some((p) => /selectionitempattern/i.test(p))) return false;
    return EDITABLE_ROLE.test(role) || pats.some((p) => EDITABLE_PATTERN.test(p));
};

/**
 * 键盘高危语义映射（纯函数，测试锚点）：焦点角色/pattern + 键名 → 高危类别；null=放行。
 * - Delete/Del：非编辑焦点裸按 → delete 类；shift+Delete（资源管理器永久删除/浏览器清数据）
 *   无论焦点 → delete 类；ctrl(+alt)+Delete（词/行删除）→ 放行。
 * - Backspace：编辑删除/浏览器返回皆非破坏性，一律放行。
 * - Return/Enter：可编辑焦点 且 前台进程 ∈ 聊天清单 → send 类；其余一律放行。
 * - 其余按键 / 组合键无主键 / 多主键 / 无目标信息 → null（fail-open 到第二层可见+可停）。
 */
export const classifyKeyDanger = (
    key: string,
    target: TargetInfo | undefined,
    processName: string | undefined,
): ComputerDangerCategory | null => {
    const raw = String(key ?? "").trim().toLowerCase();
    if (!raw) return null;
    const MODIFIERS = new Set(["ctrl", "control", "alt", "shift", "win", "meta", "cmd"]);
    const parts = raw.split("+").filter((p) => p !== "");
    const mods = new Set(parts.filter((p) => MODIFIERS.has(p)));
    const mains = parts.filter((p) => !MODIFIERS.has(p));
    if (mains.length !== 1) return null; // 无主键 / 多主键：语义不明，不判
    const main = mains[0];
    if (main === "delete" || main === "del") {
        if (mods.has("shift")) return "delete"; // 永久删除 / 清浏览数据类，编辑焦点也拦
        if (mods.size === 0) return isEditableTarget(target) ? null : "delete"; // 裸 Delete：编辑=放行
        return null; // ctrl/alt+Delete = 词/行删除（编辑语义）
    }
    if (main === "return" || main === "enter") {
        if (mods.size > 0) return null;
        // ★ 照抄 Skydive 口径（2026-12-16 真机拍板）：聊天进程内回车一律 send，不看焦点形态——
        //   微信 4.0 UIA 空壳实证（树仅 Window+Pane，输入框无语义控件），可编辑判定无从命中。
        //   触发后恒走 3s 倒计时（首次也无弹窗，Skydive「暂停几秒可打断」同款）。
        const p = String(processName ?? "").toLowerCase();
        return CHAT_PROCESSES.some((c) => p.includes(c)) ? "send" : null;
    }
    return null;
};

/** 可中断倒计时：返回 true=被中止（Esc/Ctrl+C）。100ms 步进轮询 abortSignal（3s 级别足够）。 */
const runCountdown = async (ms: number, signal?: AbortSignal): Promise<boolean> => {
    for (let elapsed = 0; elapsed < ms; elapsed += 100) {
        if (signal?.aborted) return true;
        await new Promise((r) => setTimeout(r, 100));
    }
    return signal?.aborted === true;
};

// —— 动作预检管线（click/type_text/press_key/scroll 共用；方案 §3.3 二/三/四层收口） ——

type TargetInfo = { role?: string; name?: string; pw?: boolean; patterns?: string[] };
type PreflightOk = { target: TargetInfo; li: number; fg?: { process?: string; title?: string } };

/**
 * 动作预检：目标查询（点/焦点）→ 硬性禁区（UAC/敏感进程）→ 密码框提前拒 → 接管让渡。
 * 全部通过返回 {target, li, fg}；任一命中返回结构化失败。不发审批（第三层在动作工具内续跑）。
 */
const actionPreflight = async (
    ctx: ToolContext | undefined,
    mode: "point" | "focused",
    point?: { x?: number; y?: number },
): Promise<ReturnType<typeof toolFailure> | PreflightOk> => {
    const gate = requireComputerSession(ctx);
    if (gate) return gate;
    const t = computerT();
    // 目标查询（顺带取前台窗口 + 用户输入墙钟）
    let ti: any;
    try {
        ti = await callHelper('targetinfo', { mode, x: point?.x, y: point?.y }, ctx!.abortSignal);
    } catch (e) {
        return helperFail(e);
    }
    // ① UAC 提权窗 / 敏感进程黑名单（硬性禁区，客观信号）
    const procDenial = sensitiveProcessDenial(ti?.fg?.process);
    if (procDenial) return toolFailure(procDenial, 'permission');
    // ② 密码框（预检提前拒；helper 在动作时点还会二次硬拒——闭竞态窗口）
    if (ti?.target?.pw === true) return toolFailure(t.passwordDenied, 'permission');
    // ③ 接管让渡（用户输入永远优先）：真实输入晚于让渡水位 → 让渡一次并抬水位
    const li = Number(ti?.li) || 0;
    if (takeoverRequired(li, getAckWall(ctx!.sessionId))) {
        setAckWall(ctx!.sessionId, li);
        return toolFailure(t.takeoverYielded, 'permission');
    }
    return { target: ti?.target ?? {}, li, fg: ti?.fg };
};

/**
 * 高危续跑（click 命中 classifyDanger / press_key 命中 classifyKeyDanger 时）：本会话同类首次经
 * requestApproval 人工确认（宿主审批通道，会话级记忆）；之后同类走 3s 倒计时（emitProgress 可见 +
 * Esc 可取消）。★ send 类恒 countdownOnly（照抄 Skydive：首次也只暂停几秒可打断，无弹窗——
 * 2026-12-16 真机拍板；亦不依赖审批通道）。
 * @returns null=放行；否则结构化失败（用户拒绝 / 无审批通道 / 倒计时被中止）
 */
const dangerCountdown = async (ctx: ToolContext, category: ComputerDangerCategory, targetDesc: string, countdownOnly = false): Promise<ReturnType<typeof toolFailure> | null> => {
    const t = computerT();
    const label = dangerLabel(category);
    if (!countdownOnly && !ctx.requestApproval) return toolFailure(t.noApprovalChannel, 'permission');
    if (!countdownOnly && !isDangerCategoryConfirmed(ctx.sessionId, category)) {
        // 本会话同类首次：人工确认一次（approval 交互本身就是用户真实输入，确认后本动作跳过让渡判定、
        // 以动作响应的 li 重抬水位——见调用方 ackInjection）。TS 窄化兜底：块内重查通道（countdownOnly
        // 路径不进本块，但控制流分析不跨分支共享上一行的非空结论）
        if (!ctx.requestApproval) return toolFailure(t.noApprovalChannel, 'permission');
        let decision: string;
        try {
            decision = await ctx.requestApproval(t.approvalDanger(label, targetDesc), {
                toolName: "click", toolCallId: `cu-danger-${ctx.sessionId}-${category}-${Date.now()}`,
                sessionId: ctx.sessionId, cause: 'safety',
            });
        } catch {
            return toolFailure(t.noApprovalChannel, 'permission');
        }
        if (decision === 'deny') return toolFailure(t.dangerDeniedByUser, 'permission');
        markDangerCategoryConfirmed(ctx.sessionId, category);
    }
    // 倒计时（Skydive 同款：展示将做什么 + 可打断，非审批窗）
    ctx.emitProgress?.(t.countdownProgress(label, Math.round(COUNTDOWN_MS / 1000)));
    if (await runCountdown(COUNTDOWN_MS, ctx.abortSignal)) return toolFailure(t.countdownAborted, 'runtime');
    return null;
};

/** 动作成功后的水位抬升：以 helper 响应的 li（含本次注入期间的用户输入）为新让渡水位。 */
const ackInjection = (ctx: ToolContext | undefined, r: any): void => {
    if (!ctx) return;
    const li = Number(r?.li) || 0;
    setAckWall(ctx.sessionId, li > 0 ? li : Date.now());
};

export const computerTools: CustomTool[] = [
    {
        type: "function",
        function: {
            name: "screenshot",
            computerUse: true,
            planAllowed: false,
            batchAllowed: false,
            parallelizable: false,
            externalContent: true,
            validateEnvironment: computerEnvOk,
            description:
                `截取整个虚拟桌面（多屏拼接）为视觉图像（长边降采样 ${SCREENSHOT_MAX_EDGE}px JPEG），返回屏幕物理尺寸/缩放/前台窗口与坐标换算系数（click 用虚拟桌面物理像素 = 图中坐标 × k + 原点）。` +
                "需要看屏幕/验证界面时用；勿每步必截。",
            parameters: { type: "object", properties: {}, required: [] },
            safetyLevel: ToolSafetyLevel.SAFE,
            isSync: true,
            async execute(_args: Record<string, never>, ctx?: ToolContext): Promise<string | ToolExecuteResult> {
                const gate = requireComputerSession(ctx);
                if (gate) return gate;
                // 非视觉模型兜底（三修订）：能力退出工具表过滤，由 execute 返回明示文案引导
                //（isVisionEnabled 调用时读：/model 切换与 400 自学习即时生效，与 read_image 同规）
                if (!isVisionEnabled()) return toolFailure(computerT().noVision, 'permission');
                try {
                    const r = await callHelper('screenshot', undefined, ctx?.abortSignal);
                    const screen = r?.screen ?? {};
                    const img = r?.image ?? {};
                    const w = Number(img.w) || 0, h = Number(img.h) || 0;
                    const sw = Number(screen.w) || 0, sh = Number(screen.h) || 0;
                    const t = computerT();
                    const screenTxt = t.screenInfo(Number(screen.x) || 0, Number(screen.y) || 0, sw, sh, Number(screen.monitors) || 1, Number(screen.primaryScale) || 1);
                    // 降采样系数：k = 物理尺寸 / 图像尺寸（模型按此把图中坐标换算成 click 物理坐标）
                    const kx = w > 0 ? (sw / w).toFixed(4) : "?";
                    const ky = h > 0 ? (sh / h).toFixed(4) : "?";
                    const content = t.shotOk(screenTxt, t.imgInfo(w, h, kx, ky, Number(screen.x) || 0, Number(screen.y) || 0), fgText(r?.fg));
                    // base64 只进 images 字段（调度层转独立 user 附件消息），content 文本绝不内联——与 read_image 同规
                    return { content, status: 'success', images: [{ name: "screenshot.jpg", mime: "image/jpeg", base64: String(img.b64 ?? "") }] };
                } catch (e) {
                    return toolFailure(fillMsg(computerT().shotFail, e instanceof Error ? e.message : String(e)), 'runtime');
                }
            },
        },
    },
    {
        type: "function",
        function: {
            name: "click",
            computerUse: true,
            planAllowed: false,
            batchAllowed: false,
            validateEnvironment: computerEnvOk,
            description:
                "移动真实鼠标并点击虚拟桌面物理像素坐标 (x,y)（坐标系见 screenshot 返回值；UIA rect 即物理坐标）。" +
                "button 缺省 left，right 为右键；double=true 双击。点击前必须先 screenshot 或 get_uia_tree 定位。" +
                "发送/删除/支付/上传类目标自动走确认或倒计时。",
            parameters: {
                type: "object",
                properties: {
                    x: { type: "number", description: "虚拟桌面物理像素 X（见 screenshot 返回的坐标换算公式）" },
                    y: { type: "number", description: "虚拟桌面物理像素 Y" },
                    button: { type: "string", enum: ["left", "right"], description: "鼠标键（缺省 left）" },
                    double: { type: "boolean", description: "true=双击（缺省单击）" },
                },
                required: ["x", "y"],
            },
            safetyLevel: ToolSafetyLevel.MUTATION,
            isSync: true,
            requireApproval: (args: { x?: number; y?: number; double?: boolean }) =>
                computerT().approvalClick(Number(args?.x) || 0, Number(args?.y) || 0, args?.double === true),
            async execute(args: { x: number; y: number; button?: "left" | "right"; double?: boolean }, ctx?: ToolContext): Promise<string | ToolExecuteResult> {
                const pre = await actionPreflight(ctx, "point", { x: args?.x, y: args?.y });
                if (!pre || !("target" in pre)) return pre as ReturnType<typeof toolFailure>;
                const ok = pre as PreflightOk;
                // 第三层：高危目标（发送/删除/支付/上传类控件）→ 首次人工确认 + 倒计时（尽力而为）
                const t = computerT();
                const targetDesc = `(${args?.x},${args?.y}) ${ok.target?.role ?? ""} "${ok.target?.name ?? ""}"`;
                const category = classifyDanger(ok.target?.role, ok.target?.name);
                if (category) {
                    const denial = await dangerCountdown(ctx!, category, targetDesc);
                    if (denial) return denial;
                }
                try {
                    const r = await callHelper('click', {
                        x: args?.x, y: args?.y,
                        right: args?.button === "right",
                        double: args?.double === true,
                    }, ctx?.abortSignal);
                    ackInjection(ctx, r);
                    const desc = (args?.double === true ? "双击" : (args?.button === "right" ? "右键点击" : "左键点击"));
                    return computerT().clickOk(args?.x, args?.y, desc, fgText(r?.fg));
                } catch (e) {
                    const msg = e instanceof Error ? e.message : String(e);
                    // helper 动作时点二次密码硬拒（闭预检→动作的竞态窗口）
                    if (/password field/i.test(msg)) return toolFailure(t.passwordDenied, 'permission');
                    return toolFailure(fillMsg(t.clickFail, msg), 'runtime');
                }
            },
        },
    },
    {
        type: "function",
        function: {
            name: "type_text",
            computerUse: true,
            planAllowed: false,
            batchAllowed: false,
            validateEnvironment: computerEnvOk,
            description:
                `向当前焦点控件逐字符键入文本（SendInput Unicode 注入，支持中文，不经剪贴板；\\n 按 Return 键注入；单次 ≤${TYPE_TEXT_MAX_CHARS} 字符）。` +
                "先 click 聚焦输入框；回车/Ctrl+S 等按键语义用 press_key。密码框与凭据输入是硬性禁区。",
            parameters: {
                type: "object",
                properties: {
                    text: { type: "string", description: "要键入的文本（支持中文；\\n 视作 Return 键）" },
                },
                required: ["text"],
            },
            safetyLevel: ToolSafetyLevel.MUTATION,
            isSync: true,
            requireApproval: (args: { text?: string }) =>
                computerT().approvalType(String(args?.text ?? "").slice(0, 80)),
            async execute(args: { text: string }, ctx?: ToolContext): Promise<string | ToolExecuteResult> {
                const pre = await actionPreflight(ctx, "focused");
                if (!pre || !("target" in pre)) return pre as ReturnType<typeof toolFailure>;
                const text = typeof args?.text === "string" ? args.text : "";
                if (text.length === 0) return toolFailure(computerT().typeEmpty, 'syntax');
                if (text.length > TYPE_TEXT_MAX_CHARS) return toolFailure(computerT().typeTooLong(TYPE_TEXT_MAX_CHARS, text.length), 'syntax');
                try {
                    const r = await callHelper('type', { text }, ctx?.abortSignal);
                    ackInjection(ctx, r);
                    return computerT().typeOk(Number(r?.count) || 0, fgText(r?.fg));
                } catch (e) {
                    const msg = e instanceof Error ? e.message : String(e);
                    if (/password field/i.test(msg)) return toolFailure(computerT().passwordDenied, 'permission');
                    return toolFailure(fillMsg(computerT().typeFail, msg), 'runtime');
                }
            },
        },
    },
    {
        type: "function",
        function: {
            name: "press_key",
            computerUse: true,
            planAllowed: false,
            batchAllowed: false,
            validateEnvironment: computerEnvOk,
            description:
                "向当前焦点应用发送按键/组合键。示例（照抄形态）：Return / Esc / Tab / ctrl+s / ctrl+shift+esc / alt+Tab。" +
                "回车提交/快捷键保存用。密码框是硬性禁区；聊天窗回车发送与非编辑焦点 Delete 属高危路径，自动走确认或倒计时。",
            parameters: {
                type: "object",
                properties: {
                    key: { type: "string", description: "键名或组合键（修饰符 ctrl/alt/shift/win + 主键，如 ctrl+s）" },
                },
                required: ["key"],
            },
            safetyLevel: ToolSafetyLevel.MUTATION,
            isSync: true,
            requireApproval: (args: { key?: string }) => computerT().approvalKey(String(args?.key ?? "")),
            async execute(args: { key: string }, ctx?: ToolContext): Promise<string | ToolExecuteResult> {
                const pre = await actionPreflight(ctx, "focused");
                if (!pre || !("target" in pre)) return pre as ReturnType<typeof toolFailure>;
                const key = typeof args?.key === "string" ? args.key.trim() : "";
                if (key.length === 0) return toolFailure(computerT().keyUnknown("(空)"), 'syntax');
                // P2 键盘高危语义映射（七修拍板 + 12-16 照抄口径）：非编辑焦点裸 Delete / shift+Delete /
                // 聊天进程内 Return → 高危类别；send 类恒倒计时（Skydive「暂停几秒可打断」同款，无弹窗），
                // delete 类走首确认 + 倒计时
                const ok = pre as PreflightOk;
                const keyCategory = classifyKeyDanger(key, ok.target, ok.fg?.process);
                if (keyCategory) {
                    const denial = await dangerCountdown(ctx!, keyCategory, `按键 ${key}（焦点：${ok.target?.role ?? ""} "${ok.target?.name ?? ""}"）`, keyCategory === "send");
                    if (denial) return denial;
                }
                try {
                    const r = await callHelper('key', { key }, ctx?.abortSignal);
                    ackInjection(ctx, r);
                    return computerT().keyOk(key, fgText(r?.fg));
                } catch (e) {
                    const msg = e instanceof Error ? e.message : String(e);
                    // helper 对无法识别的键名抛 "unsupported key"——转成引导文案而非笼统失败
                    if (/unsupported key/i.test(msg)) return toolFailure(computerT().keyUnknown(key), 'syntax');
                    if (/password field/i.test(msg)) return toolFailure(computerT().passwordDenied, 'permission');
                    return toolFailure(fillMsg(computerT().keyFail, msg), 'runtime');
                }
            },
        },
    },
    {
        type: "function",
        function: {
            name: "scroll",
            computerUse: true,
            planAllowed: false,
            batchAllowed: false,
            validateEnvironment: computerEnvOk,
            description:
                "在指定物理像素坐标（缺省当前鼠标位置）滚动滚轮：direction up/down，amount 格数（缺省 3，上限 10）。" +
                "页面/列表滚动用；点按用 click。",
            parameters: {
                type: "object",
                properties: {
                    x: { type: "number", description: "滚动目标物理像素 X（可选）" },
                    y: { type: "number", description: "滚动目标物理像素 Y（可选）" },
                    direction: { type: "string", enum: ["up", "down"], description: "滚动方向（缺省 down）" },
                    amount: { type: "number", description: "滚动格数（缺省 3，上限 10）" },
                },
                required: [],
            },
            safetyLevel: ToolSafetyLevel.MUTATION,
            isSync: true,
            requireApproval: (args: { direction?: string; amount?: number }) =>
                computerT().approvalScroll(args?.direction === "up" ? "up" : "down", Number(args?.amount) || 3),
            async execute(args: { x?: number; y?: number; direction?: "up" | "down"; amount?: number }, ctx?: ToolContext): Promise<string | ToolExecuteResult> {
                const hasPoint = typeof args?.x === "number" && typeof args?.y === "number";
                const pre = await actionPreflight(ctx, hasPoint ? "point" : "focused", hasPoint ? { x: args?.x, y: args?.y } : undefined);
                if (!pre || !("target" in pre)) return pre as ReturnType<typeof toolFailure>;
                const t = computerT();
                const up = args?.direction === "up";
                const amount = Math.min(Math.max(Math.floor(Number(args?.amount)) || 3, 1), 10);
                try {
                    const r = await callHelper('scroll', {
                        x: hasPoint ? args?.x : undefined, y: hasPoint ? args?.y : undefined,
                        up, amount,
                    }, ctx?.abortSignal);
                    ackInjection(ctx, r);
                    const at = hasPoint ? ` 在 (${args?.x},${args?.y})` : "";
                    const dir = up ? t.scrollDirUp : t.scrollDirDown;
                    return t.scrollOk(at, dir, Number(r?.amount) || amount, fgText(r?.fg));
                } catch (e) {
                    return toolFailure(fillMsg(t.scrollFail, e instanceof Error ? e.message : String(e)), 'runtime');
                }
            },
        },
    },
    {
        type: "function",
        function: {
            name: "get_uia_tree",
            computerUse: true,
            planAllowed: false,
            batchAllowed: false,
            parallelizable: false,
            externalContent: true,
            maxOutputCharacters: 12000,
            validateEnvironment: computerEnvOk,
            description:
                `读取前台窗口 UIA 控件树（角色/名称/AutomationId/物理坐标矩形；默认深度≤${UIA_DEFAULT_DEPTH}、节点≤${UIA_DEFAULT_NODES}，上限 ${UIA_MAX_DEPTH}/${UIA_MAX_NODES}）。` +
                "纯文本省 token、坐标精确（rect 即 click 可用坐标）；密码控件只标记不读。非视觉模型的主感知通道与视觉不确定时的兜底；" +
                "非 UIA 应用（画布/游戏/远程桌面）无树，改用 screenshot。",
            parameters: {
                type: "object",
                properties: {
                    max_depth: { type: "number", description: `最大遍历深度（缺省 ${UIA_DEFAULT_DEPTH}，上限 ${UIA_MAX_DEPTH}）` },
                    max_nodes: { type: "number", description: `最大节点数（缺省 ${UIA_DEFAULT_NODES}，上限 ${UIA_MAX_NODES}）` },
                },
                required: [],
            },
            safetyLevel: ToolSafetyLevel.SAFE,
            isSync: true,
            async execute(args: { max_depth?: number; max_nodes?: number }, ctx?: ToolContext): Promise<string | ToolExecuteResult> {
                const gate = requireComputerSession(ctx);
                if (gate) return gate;
                const depth = Math.min(Math.max(Math.floor(Number(args?.max_depth)) || UIA_DEFAULT_DEPTH, 1), UIA_MAX_DEPTH);
                const nodes = Math.min(Math.max(Math.floor(Number(args?.max_nodes)) || UIA_DEFAULT_NODES, 1), UIA_MAX_NODES);
                try {
                    const r = await callHelper('uia', { max_depth: depth, max_nodes: nodes }, ctx?.abortSignal);
                    const t = computerT();
                    const head = t.uiaOk(fgText(r?.fg), depth, nodes, r?.truncated ? t.uiaTruncated : "");
                    return head + String(r?.tree ?? "");
                } catch (e) {
                    return toolFailure(fillMsg(computerT().uiaFail, e instanceof Error ? e.message : String(e)), 'runtime');
                }
            },
        },
    },
    {
        type: "function",
        function: {
            name: "list_windows",
            computerUse: true,
            planAllowed: false,
            batchAllowed: false,
            maxOutputCharacters: 6000,
            validateEnvironment: computerEnvOk,
            description:
                "列出顶层窗口（进程+标题，含托盘/后台隐藏窗口，标[后台]）。到目标应用先查此表：在则 activate_window 切换（勿搜索勿重开），不在才启动。",
            parameters: { type: "object", properties: {}, required: [] },
            safetyLevel: ToolSafetyLevel.SAFE,
            isSync: true,
            async execute(_args: Record<string, never>, ctx?: ToolContext): Promise<string | ToolExecuteResult> {
                const gate = requireComputerSession(ctx);
                if (gate) return gate;
                try {
                    const r = await callHelper('winlist', undefined, ctx?.abortSignal);
                    const t = computerT();
                    const list: any[] = Array.isArray(r?.windows) ? r.windows : [];
                    const lines = list.map((w) => `- ${w?.process ?? "?"}  "${String(w?.title ?? "").slice(0, 60)}"${w?.v === false ? "  [后台]" : ""}`);
                    return t.winlistOk(list.length, fgText(r?.fg)) + (lines.length ? "\n" + lines.join("\n") : "\n(无可见窗口)");
                } catch (e) {
                    return toolFailure(fillMsg(computerT().winlistFail, e instanceof Error ? e.message : String(e)), 'runtime');
                }
            },
        },
    },
    {
        type: "function",
        function: {
            name: "activate_window",
            computerUse: true,
            planAllowed: false,
            batchAllowed: false,
            validateEnvironment: computerEnvOk,
            description:
                "按标题/进程名子串把已打开窗口切到前台（大小写不敏感，多匹配取最前）。到达目标应用的优先手段，勿搜索重开。",
            parameters: {
                type: "object",
                properties: {
                    query: { type: "string", description: "标题或进程子串（如 微信 / chrome）" },
                },
                required: ["query"],
            },
            safetyLevel: ToolSafetyLevel.MUTATION,
            isSync: true,
            requireApproval: (args: { query?: string }) => computerT().approvalActivate(String(args?.query ?? "").slice(0, 40)),
            async execute(args: { query: string }, ctx?: ToolContext): Promise<string | ToolExecuteResult> {
                const gate = requireComputerSession(ctx);
                if (gate) return gate;
                const q = typeof args?.query === "string" ? args.query.trim() : "";
                if (!q) return toolFailure(computerT().activateEmpty, 'syntax');
                // 常用应用中文别名 → 进程名候选（托盘态标题如 WxTrayIconMessageWindow 不含中文，须按进程兜底）
                const ALIAS: Record<string, string[]> = {
                    "微信": ["weixin", "wechat"], "飞书": ["feishu", "lark"], "钉钉": ["dingtalk"],
                    "记事本": ["notepad"], "浏览器": ["chrome", "msedge"], "资源管理器": ["explorer"], "终端": ["windowsterminal"],
                };
                const queries = [q, ...(ALIAS[q] ?? [])];
                try {
                    const r = await callHelper('activate', { query: q, queries }, ctx?.abortSignal);
                    ackInjection(ctx, r);
                    return computerT().activateOk(String(r?.activated ?? "?"), Number(r?.matches) || 1, fgText(r?.fg));
                } catch (e) {
                    return toolFailure(fillMsg(computerT().activateFail, e instanceof Error ? e.message : String(e)), 'runtime');
                }
            },
        },
    },
];
