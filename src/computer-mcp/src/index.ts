/**
 * @file deepseeker-computer-mcp —— computer-use 桌面操控 MCP server（stdio）
 *
 * 把 DeepSeeker-Code 的桌面操控原语（截图/UIA/点击/键盘/滚动/窗口管理）暴露给任何
 * MCP 宿主（Claude Code / Codex / DSH 等）——工具面模型无关，宿主自带强模型驱动。
 *
 * 架构：复用 core 的 tool/computerIO.ts（PowerShell 常驻 helper，零 agent 依赖——当初
 * 分层红线就是为这一步铺的）。安全壳在 server 内自保（方案 §6 红线：外部宿主不可信）：
 *   ① 密码框硬拒（helper 动作时点 Assert-NotPassword，闭竞态）
 *   ② UAC(consent.exe)/敏感进程黑名单（动作前 targetinfo 预检）
 *   ③ 高危键倒计时（Delete/聊天进程 Return → 3s，宿主可发 cancelled 中断）
 *   ④ batch 语义不适用（MCP 由用户显式配置挂载 = 授权即启动，无挂机面）
 *
 * 协议：MCP 2024-11-05（与主仓客户端 PROTOCOL_VERSION_STDIO 一致），line-delimited
 * JSON-RPC 2.0 over stdio。零依赖手搓（仓库 wire 协议先例：tool/mcp/client.ts）。
 */
import { createInterface } from "readline";
import { callHelper } from "../../core/src/tool/computerIO.ts";

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "deepseeker-computer-mcp", version: "0.1.0" };

// ============ 安全壳（server 内自保，外部宿主不可信） ============

/** 敏感进程黑名单（与主仓 SENSITIVE_PROCESSES 同源：密码管理器族）。 */
const SENSITIVE_PROCESSES = /1password|keepass|bitwarden|lastpass|dashlane|enpass|keychain| CredentialManager|vault/i;
/** UAC 提权同意窗进程。 */
const UAC_PROCESS = /^consent$/i;
/** 聊天应用清单（Return→send 倒计时触发面）。 */
const CHAT_PROCESSES = ["weixin", "wechat", "qq", "tim", "telegram", "discord", "slack", "feishu", "lark", "dingtalk"];
/** 高危倒计时毫秒。 */
const COUNTDOWN_MS = 3_000;

type Ctx = { cancelled: boolean; reqId: number };

/** 宿主取消（notifications/cancelled 按 id 匹配在途请求；倒计时轮询此表）。 */
const cancelledRequests = new Set<number>();

const sensitiveDenial = (proc: string | undefined): string | null => {
    const p = String(proc ?? "");
    if (UAC_PROCESS.test(p)) return "[Hard rule] A UAC/elevation consent window (consent.exe) is detected: elevated UI is not operated.";
    if (SENSITIVE_PROCESSES.test(p)) return `[Hard rule] Foreground is a sensitive process "${p}" (password manager family): desktop actions are refused.`;
    return null;
};

/** 动作类工具预检：前台敏感进程 + 密码框焦点。返回 null=放行。 */
const preflight = async (mode: "point" | "focused", point?: { x?: number; y?: number }): Promise<string | null> => {
    const ti = await callHelper("targetinfo", { mode, x: point?.x, y: point?.y });
    const deny = sensitiveDenial(ti?.fg?.process);
    if (deny) return deny;
    if (ti?.target?.pw === true) return "[Hard rule] The target is a password field (UIA IsPassword): no clicking, no typing — credential entry is left to the user.";
    return null;
};

/** 键盘高危语义（精简自主仓 classifyKeyDanger）：delete/send 类 → 倒计时；null=放行。 */
const keyDanger = (key: string, fgProcess: string | undefined): "delete" | "send" | null => {
    const parts = String(key ?? "").trim().toLowerCase().split("+").filter(Boolean);
    const mods = parts.filter((p) => ["ctrl", "control", "alt", "shift", "win", "meta", "cmd"].includes(p));
    const mains = parts.filter((p) => !["ctrl", "control", "alt", "shift", "win", "meta", "cmd"].includes(p));
    if (mains.length !== 1) return null;
    const main = mains[0];
    if (main === "delete" || main === "del") {
        if (mods.includes("shift")) return "delete";
        if (mods.length === 0) {
            // 编辑焦点放行：role=Edit 或 Value/Text pattern（explorer 文件项的 ListItem+Value 不算——
            // 精简判定：role 直判 Edit 才豁免，pattern 需 targetinfo；MCP 侧无 focus target 时从严=倒计时）
            return "delete";
        }
        return null;
    }
    if (main === "return" || main === "enter") {
        if (mods.length > 0) return null;
        const p = String(fgProcess ?? "").toLowerCase();
        return CHAT_PROCESSES.some((c) => p.includes(c)) ? "send" : null;
    }
    return null;
};

/** 3s 倒计时（宿主 cancelled notification 可中断）。返回 true=被取消。 */
const countdown = async (ctx: Ctx, label: string): Promise<boolean> => {
    process.stderr.write(`[computer-mcp] dangerous action countdown 3s: ${label} (cancellable)\n`);
    for (let t = 0; t < COUNTDOWN_MS; t += 100) {
        if (ctx.cancelled || cancelledRequests.has(ctx.reqId)) return true;
        await new Promise((r) => setTimeout(r, 100));
    }
    return ctx.cancelled || cancelledRequests.has(ctx.reqId);
};

// ============ 工具表（MCP 形态，宿主模型读的英文描述） ============

const TOOL_DEFS = [
    {
        name: "screenshot",
        description: "Capture the whole virtual desktop (multi-monitor, downscaled JPEG ~1536px edge). Returns screen metrics, DPI scale, foreground window, and the coordinate conversion factor (physical = image px * k + origin). Use to see the screen or verify UI state.",
        inputSchema: { type: "object", properties: {}, required: [] },
    },
    {
        name: "get_uia_tree",
        description: "Read the foreground window's UIA control tree (role/name/AutomationId/physical rect). Text-only, cheap, precise coordinates — preferred over screenshots for locating controls. Note: some apps (WeChat 4.x, canvas/game apps) expose no UIA tree; fall back to screenshot.",
        inputSchema: {
            type: "object",
            properties: {
                max_depth: { type: "number", description: "Max traversal depth (default 8, max 12)" },
                max_nodes: { type: "number", description: "Max nodes (default 250, max 600)" },
            },
            required: [],
        },
    },
    {
        name: "list_windows",
        description: "List top-level windows (process + title), including tray/hidden ones marked [background]. Check this BEFORE reaching an app: if listed, activate_window to switch — never re-launch via start-menu search.",
        inputSchema: { type: "object", properties: {}, required: [] },
    },
    {
        name: "activate_window",
        description: "Bring an open window to the foreground by title/process substring (case-insensitive, includes tray/hidden windows — they get woken up). Preferred way to reach a target app. Chinese aliases supported: 微信/飞书/钉钉/记事本/浏览器/资源管理器.",
        inputSchema: {
            type: "object",
            properties: { query: { type: "string", description: "Title or process substring, e.g. Weixin / 微信 / chrome" } },
            required: ["query"],
        },
    },
    {
        name: "click",
        description: "Move the real mouse and click at virtual-desktop physical pixel (x, y). Get coordinates from screenshot conversion or UIA rect first — never blind-click. button: left(default)/right; double: true for double-click.",
        inputSchema: {
            type: "object",
            properties: {
                x: { type: "number", description: "Physical pixel X (see screenshot conversion)" },
                y: { type: "number", description: "Physical pixel Y" },
                button: { type: "string", enum: ["left", "right"] },
                double: { type: "boolean" },
            },
            required: ["x", "y"],
        },
    },
    {
        name: "type_text",
        description: "Type text into the focused control char by char (Unicode, supports CJK, clipboard untouched; \\n = Return). Click the input box first. Max 4000 chars per call. Use press_key for control keys (Ctrl+S etc.).",
        inputSchema: {
            type: "object",
            properties: { text: { type: "string", description: "Text to type (CJK supported)" } },
            required: ["text"],
        },
    },
    {
        name: "press_key",
        description: "Send a key or combo to the focused app, e.g. Return / Esc / ctrl+s / ctrl+l / alt+Tab. Deleting keys (Delete/shift+Delete) and chat-app Enter go through a 3s cancellable countdown. Password fields are hard-refused.",
        inputSchema: {
            type: "object",
            properties: { key: { type: "string", description: "Key or combo: modifier+key, e.g. ctrl+s" } },
            required: ["key"],
        },
    },
    {
        name: "scroll",
        description: "Scroll the mouse wheel (default at (x,y), or focused window if omitted). direction up/down, amount 1-10 notches.",
        inputSchema: {
            type: "object",
            properties: {
                x: { type: "number" }, y: { type: "number" },
                direction: { type: "string", enum: ["up", "down"] },
                amount: { type: "number", description: "Notches 1-10 (default 3)" },
            },
            required: [],
        },
    },
] as const;

// ============ 工具执行（桥接 callHelper + 安全壳） ============

const APP_ALIAS: Record<string, string[]> = {
    "微信": ["weixin", "wechat"], "飞书": ["feishu", "lark"], "钉钉": ["dingtalk"],
    "记事本": ["notepad"], "浏览器": ["chrome", "msedge"], "资源管理器": ["explorer"], "终端": ["windowsterminal"],
};

const ok = (text: string) => ({ content: [{ type: "text", text }], isError: false });
const fail = (text: string) => ({ content: [{ type: "text", text }], isError: true });

const fgText = (fg: any): string => `${fg?.process ?? "?"} "${String(fg?.title ?? "").slice(0, 50)}"`;

const execTool = async (name: string, args: any, ctx: Ctx): Promise<any> => {
    if (process.platform !== "win32") return fail("This MCP server only supports Windows.");
    try {
        // 动作类：敏感进程/密码框预检
        if (name === "click" || name === "type_text" || name === "press_key" || name === "scroll") {
            const mode = name === "click" || (name === "scroll" && typeof args?.x === "number" && typeof args?.y === "number") ? "point" : "focused";
            const deny = await preflight(mode as "point" | "focused", mode === "point" ? { x: args?.x, y: args?.y } : undefined);
            if (deny) return fail(deny);
        }
        switch (name) {
            case "screenshot": {
                const r = await callHelper("screenshot", undefined);
                const s = r?.screen ?? {}, img = r?.image ?? {};
                const kx = (Number(s.w) / (Number(img.w) || 1)).toFixed(3);
                const ky = (Number(s.h) / (Number(img.h) || 1)).toFixed(3);
                return {
                    content: [
                        { type: "text", text: `Screen: origin(${s.x ?? 0},${s.y ?? 0}) ${s.w}x${s.h}, monitors=${s.monitors ?? 1}, scale=${s.primaryScale ?? 1}. Foreground: ${fgText(r?.fg)}. Image ${img.w}x${img.h}; physical = image-px * k + origin (kx=${kx}, ky=${ky}).` },
                        { type: "image", data: String(img.b64 ?? ""), mimeType: "image/jpeg" },
                    ],
                    isError: false,
                };
            }
            case "get_uia_tree": {
                const depth = Math.min(Math.max(Math.floor(Number(args?.max_depth)) || 8, 1), 12);
                const nodes = Math.min(Math.max(Math.floor(Number(args?.max_nodes)) || 250, 1), 600);
                const r = await callHelper("uia", { max_depth: depth, max_nodes: nodes });
                return ok(`UIA tree of foreground window (${fgText(r?.fg)}), depth<=${depth}, nodes<=${nodes}${r?.truncated ? " (TRUNCATED)" : ""}:\n${String(r?.tree ?? "")}`);
            }
            case "list_windows": {
                const r = await callHelper("winlist", undefined);
                const list: any[] = Array.isArray(r?.windows) ? r.windows : [];
                const lines = list.map((w) => `- ${w.process}  "${String(w.title).slice(0, 60)}"${w.v === false ? "  [background]" : ""}`);
                return ok(`${list.length} top-level windows (foreground: ${fgText(r?.fg)}):\n${lines.join("\n")}`);
            }
            case "activate_window": {
                const q = String(args?.query ?? "").trim();
                if (!q) return fail("query must not be empty.");
                const r = await callHelper("activate", { query: q, queries: [q, ...(APP_ALIAS[q] ?? [])] });
                return ok(`Switched to "${String(r?.activated ?? "?")}" (${r?.matches ?? 1} match(es)). Foreground now: ${fgText(r?.fg)}.`);
            }
            case "click": {
                const r = await callHelper("click", { x: args?.x, y: args?.y, right: args?.button === "right", double: args?.double === true });
                return ok(`Clicked (${args?.x},${args?.y})${args?.double === true ? " double" : ""}${args?.button === "right" ? " right" : ""}. Foreground: ${fgText(r?.fg)}.`);
            }
            case "type_text": {
                const text = String(args?.text ?? "");
                if (!text) return fail("text must not be empty.");
                if (text.length > 4000) return fail("text exceeds 4000 chars; split into multiple calls.");
                const r = await callHelper("type", { text });
                return ok(`Typed ${r?.count ?? text.length} chars. Foreground: ${fgText(r?.fg)}.`);
            }
            case "press_key": {
                const key = String(args?.key ?? "").trim();
                if (!key) return fail("key must not be empty.");
                const ti = await callHelper("targetinfo", { mode: "focused" });
                const cat = keyDanger(key, ti?.fg?.process);
                if (cat && await countdown(ctx, `${cat} via ${key}`)) return fail(`[Cancelled] The ${cat}-action countdown was aborted by the host.`);
                const r = await callHelper("key", { key });
                return ok(`Sent key ${key}${cat ? ` (after 3s ${cat} countdown)` : ""}. Foreground: ${fgText(r?.fg)}.`);
            }
            case "scroll": {
                const hasPoint = typeof args?.x === "number" && typeof args?.y === "number";
                const r = await callHelper("scroll", { x: hasPoint ? args?.x : undefined, y: hasPoint ? args?.y : undefined, up: args?.direction === "up", amount: Math.min(Math.max(Math.floor(Number(args?.amount)) || 3, 1), 10) });
                return ok(`Scrolled ${args?.direction === "up" ? "up" : "down"}${hasPoint ? ` at (${args?.x},${args?.y})` : ""}. Foreground: ${fgText(r?.fg)}.`);
            }
            default:
                return fail(`Unknown tool: ${name}`);
        }
    } catch (e: any) {
        return fail(`[helper error] ${e?.message ?? String(e)}`);
    }
};

// ============ stdio JSON-RPC 主循环 ============

const writeMsg = (msg: any): void => { process.stdout.write(JSON.stringify(msg) + "\n"); };

const rl = createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity });
rl.on("line", (line) => {
    const s = line.trim();
    if (!s) return;
    let msg: any;
    try { msg = JSON.parse(s); } catch { return; }
    // notification（无 id）
    if (msg?.id === undefined || msg?.id === null) {
        if (msg?.method === "notifications/cancelled" && typeof msg?.params?.id === "number") {
            cancelledRequests.add(msg.params.id);
        }
        return; // initialized / cancelled 之外的通知忽略
    }
    const { id, method, params } = msg;
    if (method === "initialize") {
        writeMsg({ jsonrpc: "2.0", id, result: { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO } });
        return;
    }
    if (method === "ping") { writeMsg({ jsonrpc: "2.0", id, result: {} }); return; }
    if (method === "tools/list") {
        writeMsg({ jsonrpc: "2.0", id, result: { tools: TOOL_DEFS.map((t) => ({ ...t, inputSchema: t.inputSchema as any })) } });
        return;
    }
    if (method === "tools/call") {
        const ctx: Ctx = { cancelled: false, reqId: id };
        void execTool(String(params?.name ?? ""), params?.arguments ?? {}, ctx)
            .then((result) => {
                cancelledRequests.delete(id);
                writeMsg({ jsonrpc: "2.0", id, result });
            })
            .catch((e) => writeMsg({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `[server error] ${e?.message ?? String(e)}` }], isError: true } }));
        return;
    }
    writeMsg({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
});

process.stderr.write(`[${SERVER_INFO.name} v${SERVER_INFO.version}] stdio MCP server ready (8 tools, Windows only)\n`);
