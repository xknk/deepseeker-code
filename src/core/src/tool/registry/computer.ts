/**
 * @file tool/registry/computer.ts
 * @description computer-use 工具面（feat/computer-use P0，方案 §2/§3）：Windows 桌面操控五工具——
 *   screenshot（SAFE 只读，externalContent）/ click（MUTATION 动作）/ type_text（MUTATION 动作）/
 *   press_key（MUTATION 动作）/ get_uia_tree（SAFE 只读，externalContent）。
 *
 *  注册层薄壳：I/O 全在 computerIO.ts（常驻 PowerShell helper，JSON-line stdio），本文件只做
 *  协议包装 + 门控 + 结果文案。分层红线：不 import 任何 agent 内部（runAgent/压缩/召回零依赖），
 *  为后期 I/O 层包 MCP server 对外留路（方案 §6）。
 *
 *  门控三层（方案 §3.2/§3.3，验收 4/5/8）：
 *  ① validateEnvironment：非 win32 / 全局开关未开（computerUse.enabled，会话冻结快照）/
 *     powershell 探活失败 → 工具不进表（会话内恒定，不因运行期状态漂移——helper 运行期故障走
 *     execute 层失败文案，不裁表，红线 1「工具表全会话恒定」优先于「helper 起不来时剔除」）；
 *  ② toolExecution.resolveEarlyOutcome 早门（computerUse 声明 + computerUseGateDenial）：
 *     batch-* 恒拒 / 未授权拒答「请先 /computer 进入」——不发审批、不加锁、不进 hook（planMode 同款）；
 *  ③ execute 入口兜底（belt）：门控判定再查一次——工具自包含，非标准执行路径直调 execute 也拒。
 *
 *  串行保障（方案 §3.1 四修）：screenshot/get_uia_tree 虽为 SAFE+isSync（canParallelize 默认放行），
 *  显式声明 parallelizable:false——防与 click 等动作类交叉执行（读屏与动作错位）；click/type_text/
 *  press_key 属 MUTATION 天然串行，无需声明。勿用 exclusiveLock（那是 isSync:false 后台任务占锁的语义）。
 *
 *  安全面（方案 §3.3 监督式）：screenshot/get_uia_tree 声明 externalContent:true（屏幕即不可信
 *  外部内容源，进 provenance 体系——「读了屏幕的回合想写记忆/改配置」仍被既有 provenance 门强制
 *  人工确认）；provenance 门不压在动作流上（computer 工具不声明 provenanceGate）。动作类已授权
 *  会话内跳过逐动作审批（runSecurityGates 按 computerUse + ctx.computerAuthorized 放行——
 *  「会话即授权替代逐动作审批」，Skydive 同款监督式设计）。
 */
import { toolFailure, CustomTool, ToolContext, ToolSafetyLevel, type ToolExecuteResult } from "../type.ts";
import { callHelper, probeHelperAvailable, SCREENSHOT_MAX_EDGE, TYPE_TEXT_MAX_CHARS, UIA_DEFAULT_DEPTH, UIA_MAX_DEPTH, UIA_DEFAULT_NODES, UIA_MAX_NODES } from "../computerIO.ts";
import { isComputerUseEnabledForSession, computerUseGateDenial } from "../computerSession.ts";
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
 * 环境断言（工具在场性唯一来源，方案 §3.2）：win32 + 全局开关会话快照 + powershell 探活（会话缓存）。
 * 刻意不做的两件事：helper 运行期 liveness（会话内故障不裁表，execute 层失败兜底——红线 1）；
 * 视觉能力（三修订：ToolContext 无模型字段 + /model 切换与 400 自学习会翻表，视觉兜底走 execute）。
 */
const computerEnvOk = async (ctx?: ToolContext): Promise<boolean> => {
    if (process.platform !== "win32") return false;
    const sid = ctx?.sessionId;
    if (!sid) return false; // fail-closed：validationCtx 恒带 sessionId，缺即非标准调用
    if (!isComputerUseEnabledForSession(sid)) return false;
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
                "需要看屏幕或验证界面状态时用；由任务需要驱动，勿每步必截。",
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
                "移动真实鼠标并点击虚拟桌面物理像素坐标 (x,y)（坐标系与换算系数见 screenshot/get_uia_tree 返回值；UIA 的 rect 即物理坐标可直接用）。" +
                "button 缺省 left，right 为右键；double=true 双击。点击前必须先 screenshot 或 get_uia_tree 定位。",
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
                const gate = requireComputerSession(ctx);
                if (gate) return gate;
                try {
                    const r = await callHelper('click', {
                        x: args?.x, y: args?.y,
                        right: args?.button === "right",
                        double: args?.double === true,
                    }, ctx?.abortSignal);
                    const desc = (args?.double === true ? "双击" : (args?.button === "right" ? "右键点击" : "左键点击"));
                    return computerT().clickOk(args?.x, args?.y, desc, fgText(r?.fg));
                } catch (e) {
                    return toolFailure(fillMsg(computerT().clickFail, e instanceof Error ? e.message : String(e)), 'runtime');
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
                "先 click 聚焦输入框再调用；回车提交、Ctrl+S 保存等按键语义用 press_key，勿把控制字符塞进 text。",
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
                const gate = requireComputerSession(ctx);
                if (gate) return gate;
                const text = typeof args?.text === "string" ? args.text : "";
                if (text.length === 0) return toolFailure(computerT().typeEmpty, 'syntax');
                if (text.length > TYPE_TEXT_MAX_CHARS) return toolFailure(computerT().typeTooLong(TYPE_TEXT_MAX_CHARS, text.length), 'syntax');
                try {
                    const r = await callHelper('type', { text }, ctx?.abortSignal);
                    return computerT().typeOk(Number(r?.count) || 0, fgText(r?.fg));
                } catch (e) {
                    return toolFailure(fillMsg(computerT().typeFail, e instanceof Error ? e.message : String(e)), 'runtime');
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
                "向焦点应用发送按键/组合键。示例（照抄形态）：Return / Esc / Tab / ctrl+s / ctrl+shift+esc / alt+Tab。" +
                "用于回车提交、快捷键保存等 type_text 输不了的按键。",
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
                const gate = requireComputerSession(ctx);
                if (gate) return gate;
                const key = typeof args?.key === "string" ? args.key.trim() : "";
                if (key.length === 0) return toolFailure(computerT().keyUnknown("(空)"), 'syntax');
                try {
                    const r = await callHelper('key', { key }, ctx?.abortSignal);
                    return computerT().keyOk(key, fgText(r?.fg));
                } catch (e) {
                    const msg = e instanceof Error ? e.message : String(e);
                    // helper 对无法识别的键名抛 "unsupported key"——转成引导文案而非笼统失败
                    if (/unsupported key/i.test(msg)) return toolFailure(computerT().keyUnknown(key), 'syntax');
                    return toolFailure(fillMsg(computerT().keyFail, msg), 'runtime');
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
                "纯文本省 token、坐标精确（rect 即 click 可用坐标）；密码控件只标记不读。视觉定位不确定时的兜底、非视觉模型的主感知通道；" +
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
];
