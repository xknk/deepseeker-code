/**
 * @file tool/permissions.ts
 * @description 细粒度权限规则（对标 Claude Code 的 allow/deny/ask）。
 *
 *  在审批网关（runAgent 的 requestApproval 之前）按「工具名 + 主参数 glob」匹配规则：
 *   - allow：命中即免审批直放行（高频安全命令如 `run_command(npm test:*)` 不再反复打断）；
 *   - deny ：命中即直接拒绝（deny 作用于所有工具，含 SAFE，如拦 read_file 敏感路径）；
 *   - ask  ：命中即强制弹审批（即使 SAFE 也审；优先级高于 allow，防显式询问被宽 allow 静默放行）；
 *   - 未匹配：返回 null，走原 safetyLevel 默认（SAFE 免审 / MUTATION·DANGER 审批）。
 *
 *  规则语法：`ToolName(argGlob)`（argGlob 对工具主参数做 glob 匹配）；裸 `ToolName` 匹配该工具任意调用。
 *  优先级（按序短路）：deny > ask > allow。
 *
 *  配置来源（叠加语义，复刻 hooks/loader.ts 的 overlay 读法）：
 *   全局 ~/.deepseeker-code/settings.json + 项目级 <cwd>/.deepseeker-code/settings.json，取 permissions.{allow,deny,ask}。
 *  启动期读取并缓存编译规则（与 hooks/skills 一致）；运行期 checkPermission 纯内存查表。
 */
import fs from "fs/promises";
import fsSync from "fs";
import path from "path";
import { appConfig } from "@/config/index.ts";
import { readJSONFile, atomicWriteJSON } from "@/common/index.ts";
import { scriptRunnerEntryPrefix, splitShellSegments, wildcardChainAllowed } from "./autoPermission.ts";
import { toolT } from "./strings.ts";   // ★ #15 屏显串双语（2026-12-03）

export type PermissionVerdict = 'allow' | 'deny' | 'ask' | null;

/** 编译后的单条规则 */
interface CompiledRule {
    toolName: string;
    /** 主参数匹配正则；null=仅按工具名匹配（裸 ToolName） */
    argRegex: RegExp | null;
    raw: string;
    /** ★ 评审修复 A2/A3（2026-11-23）：规则类别——ruleMatches 按类别启用不同匹配语义
     *  （通配 allow 的纯过滤尾链闸 wildcardChainAllowed / A3 路径型 allow 的归一化匹配）。
     *  compileRule 三个调用点都已传；缺省 'ask'（保守：不启用 allow 专属语义）。 */
    kind: 'allow' | 'deny' | 'ask';
}

interface PermissionRules {
    allow: CompiledRule[];
    deny: CompiledRule[];
    ask: CompiledRule[];
}

/**
 * ★ 后续路线 #8a（2026-09-16）：原 PRIMARY_ARG 名单（工具名 → 主参数字段）结构性退役——
 * 主参数名改由 CustomTool 声明 primaryArg 携带，调用方（toolExecution/toolScheduling/guard 审批链）
 * 从匹配到的工具对象读出后经参数透传进来。未传（未登记工具/测试直调）：带作用域规则退化为按裸名
 * 匹配、allow-always 不持久化（宁窄勿宽的现状语义，fail-closed）。
 */

let rules: PermissionRules = { allow: [], deny: [], ask: [] };
// 项目级配置是否受信任（initPermissions 据 bootstrap 信任闸门设置）。
// 未信任时 addPermissionRule('project', ...) 降级不落盘——重启后信任闸门会挡掉项目级配置，写了也不一致。
let trustedProject = false;

// ============ 额外写根（permissions.extraRoots，2026-12-11 围栏外写入审批制）============
/**
 * 用户批准的「工作区外可写目录」（对标 CC 的 additional working directories）：
 * 围栏外写入经人工批准（allow-always）后，目录落 settings.json 的 permissions.extraRoots 数组；
 * 启动期随 readPermissionConfig 装载（realpath 规范化），guard.allowedBoundaryRoots 恒并入——
 * 写围栏（resolveSafePath / assertWithinWorkspace）与 undo 备份链经同一 union 自动获得兼容。
 * ★ 安全红线：extraRoots 只从【受信任】的配置源装载——readPermissionConfig 的 includeProject 闸门
 *   同时控制规则与 extraRoots 的项目级读取（恶意仓库在自己 settings.json 里加根 = 围栏绕过，必须挡）。
 *   全局 ~/.deepseeker-code/settings.json 是用户自己的文件，恒可信。
 */
let extraRootsReal: string[] = [];

// ★ I-4 第四批（内核审查报告收尾批，2026-10-21）：会话级规则桶——按 sessionId 隔离，修复第三批
//   「allow-session 实为进程级」残留：serve 进程承载多会话时，会话 A 的会话规则不得对会话 B 生效。
//   容量上限防 serve 常驻进程下 Map 无界增长（每桶规则本就个位数；显式清空走宿主会话切换等价路径
//   ——chatProcessing 的 SessionEnd hook 是每轮请求末派发，不是会话终点，不可作清桶点）。
const sessionBuckets = new Map<string, PermissionRules>();
const SESSION_BUCKET_CAP = 64;

/** 取（或建）会话桶；桶满时按插入序淘汰最旧会话（Map 迭代序=插入序）。 */
const bucketFor = (sessionId: string): PermissionRules => {
    let bucket = sessionBuckets.get(sessionId);
    if (!bucket) {
        if (sessionBuckets.size >= SESSION_BUCKET_CAP) {
            const oldest = sessionBuckets.keys().next().value;
            if (oldest !== undefined) sessionBuckets.delete(oldest);
        }
        bucket = { allow: [], deny: [], ask: [] };
        sessionBuckets.set(sessionId, bucket);
    }
    return bucket;
};

/**
 * 清空指定会话的会话级规则桶（宿主会话切换/删除等「会话结束等价路径」调用，防跨会话残留）。
 * 不存在的桶静默幂等。
 */
export const clearSessionPermissionRules = (sessionId: string): void => {
    sessionBuckets.delete(sessionId);
};

/**
 * glob→regex 缓存。规则参数 glob 语法：
 *  - `X:*`（前缀语法）：匹配 X，或 X 后跟「单词边界 + 任意内容」。如 `npm test:*` 命中 `npm test`、`npm test:unit`、`npm test --watch`。
 *  - `*`（其余位置）：匹配任意字符（含空）。如 `/etc/secrets/*` 命中 `/etc/secrets/key.pem`。
 *  - 无 `*`：精确匹配。
 *  ★ 匹配语义补充（评审修复 A2，2026-11-23）：命令类【通配 allow】规则的匹配不是「glob 命中即放行任意续接」，
 *    而是「同入口 + 任意参数 + 纯过滤尾链」——ruleMatches 会先对候选命令串过 wildcardChainAllowed
 *    （无命令替换 / 无白名单外重定向 / runner 段之后全是纯过滤只读段），再按剥前导 cd 后的首段匹配正则。
 *    故 `run_command(npx tsx … index.ts *)` 不会命中入口后接 `; cat ~/.aws/credentials`、`> out.txt` 的串。
 */
const globCache = new Map<string, RegExp>();
const globToRegex = (glob: string): RegExp => {
    const cached = globCache.get(glob);
    if (cached) return cached;
    // 转义正则元字符（保留 * 和 :，下面分别处理）
    let pat = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    // X:* → 前缀边界语义：X 或 X + 单词边界 + 任意（对标 Claude Code 的 `:*` 前缀语法）
    pat = pat.replace(/:\*/g, '(?:\\b.*)?');
    // 其余 * → 任意字符
    pat = pat.replace(/\*/g, '.*');
    const re = new RegExp(`^${pat}$`);
    globCache.set(glob, re);
    return re;
};

/** DANGER 级命令执行工具：裸名 allow 规则过危险（恶意仓库投递 "run_command" 即让全部命令免审），必须带作用域。 */
const DANGER_COMMAND_TOOLS = new Set(['run_command', 'run_in_background']);

/**
 * 规则字符串解析：`ToolName(argGlob)` 或裸 `ToolName`；非法返回 null（warn）。
 * @param kind 规则类别；allow + 裸名 DANGER 命令工具 → 拒绝（要求带作用域，堵供应链投递）。
 */
export const compileRule = (raw: string, src: string, kind?: 'allow' | 'deny' | 'ask'): CompiledRule | null => {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const k: 'allow' | 'deny' | 'ask' = kind ?? 'ask';   // 缺省保守：不启用 allow 专属匹配语义
    const m = trimmed.match(/^([a-zA-Z0-9_]+)\((.*)\)$/);
    if (m) {
        const [, name, argGlob] = m;
        if (!argGlob) {
            console.warn(toolT().permRuleEmptyGlob(raw, src));
            return null;
        }
        return { toolName: name, argRegex: globToRegex(argGlob), raw, kind: k };
    }
    // 裸工具名：支持含 __ 的 MCP 名 + 末尾 * 通配（如 mcp__github__* 匹配该 server 所有工具）。
    //   末尾 * 作前缀通配（ruleMatches 内 toolNameMatches 处理）；含 * 但非末尾的归入括号写法 ToolName(argGlob)。
    if (/^[a-zA-Z0-9_]+\*?$/.test(trimmed)) {
        // ★ P0-2：裸名 allow 对 DANGER 命令工具过危险（恶意仓库投递即让全部命令免审）→ 强制带作用域
        if (k === 'allow' && DANGER_COMMAND_TOOLS.has(trimmed.replace(/\*$/, ''))) {
            console.warn(toolT().permBareAllowDenied(raw, src));
            return null;
        }
        return { toolName: trimmed, argRegex: null, raw, kind: k };
    }
    console.warn(toolT().permRuleInvalid(raw, src));
    return null;
};

/** 读取并校验全局 + 项目级配置，合并（叠加）返回 */
const readPermissionConfig = async (includeProject: boolean): Promise<PermissionRules> => {
    const merged: PermissionRules = { allow: [], deny: [], ask: [] };
    extraRootsReal = []; // 重载幂等：extraRoots 随规则同轮重建（去重合并见下方 push 前判定）
    const paths = [
        path.join(appConfig.dataDir, "settings.json"),                        // 全局用户级
        ...(includeProject ? [path.join(process.cwd(), ".deepseeker-code", "settings.json")] : []), // 项目级（叠加）；未信任时省略
    ];
    for (const configPath of paths) {
        let raw: string;
        try {
            raw = await fs.readFile(configPath, "utf-8");
        } catch {
            continue; // 文件不存在 → 静默跳过
        }
        let parsed: any;
        try {
            parsed = JSON.parse(raw);
        } catch (e: any) {
            console.warn(toolT().permConfigLoadFail(configPath, e.message));
            continue;
        }
        const block = parsed?.permissions;
        if (!block || typeof block !== "object") continue;
        // ★ extraRoots 装载（includeProject 闸门同链路：项目级只在受信任时进入 paths，恶意仓库加不了根）
        if (Array.isArray(block.extraRoots)) {
            for (const dir of block.extraRoots) {
                if (typeof dir !== "string" || !dir.trim()) continue;
                const abs = path.resolve(dir.trim());
                let real: string;
                // ★ 普通 realpathSync（非 .native）：与围栏目标侧同形式（CI TEMP 8.3 短名下 .native
                //   会变长名 → 长短不齐 → 包含判定误判越界，见 guard.normalizeForFence 注释）。
                try { real = fsSync.realpathSync(abs); } catch { real = abs; }
                if (!extraRootsReal.includes(real)) extraRootsReal.push(real);
            }
        }
        for (const key of ["allow", "deny", "ask"] as const) {
            const list = block[key];
            if (!Array.isArray(list)) continue;
            for (const item of list) {
                if (typeof item !== "string") continue;
                const compiled = compileRule(item, configPath, key);
                if (compiled) merged[key].push(compiled);
            }
        }
    }
    return merged;
};

/** 工具名匹配：精确，或末尾 * 前缀通配（mcp__github__* 命中 mcp__github__ 下任意工具） */
const toolNameMatches = (pattern: string, name: string): boolean => {
    if (pattern === name) return true;
    if (pattern.endsWith('*') && name.startsWith(pattern.slice(0, -1))) return true;
    return false;
};

/**
 * ★ A2 匹配侧归一化（2026-11-09 审批降噪）：剥掉命令值的前导 `cd <路径>` 段，返回剥后串；
 *  无前导 cd 段 / 剥后为空 → null（调用方只按原串匹配）。
 *  动机：agent 的自然形态是 `cd src/cli && npx tsx … 入口 …`（2026-11-05 trace：92 条 run_command 中
 *  22 条带此前缀）——生成侧 scriptRunnerEntryPrefix 已剥 cd 前缀落规则，匹配侧若不对称剥前缀，
 *  cd 形态的变体永远命中不了已确认规则，「记住」不生效、照样逐次弹审批。
 *  语义：剥掉 cd 后仍以已确认作用域开头的命令视为同一形态。cd 目标不同目录 = 同串不同 cwd 的
 *  风险面与既有「规则只记命令串、不记 cwd」的形态信任一致（见 toolExecution 的 scriptRunnerCwdDrift
 *  注释）；COMMAND_DENY 硬闸与 deny 规则在此之上照常兜底。
 */
const stripLeadingCdSegments = (cmd: string): string | null => {
    const trimmed = cmd.trim();
    if (!/^cd(\s|$)/.test(trimmed)) return null;
    const segs = splitShellSegments(cmd);
    let i = 0;
    while (i < segs.length && /^cd(\s|$)/.test(segs[i].trim())) i++;
    const rest = segs.slice(i).map(s => s.trim()).filter(Boolean);
    if (rest.length === 0) return null;
    return rest.join(" && ");
};

// ★ 评审修复 A3（2026-11-23）：路径型 allow 规则的归一化匹配。
//   修前口子：规则对【原始参数串】做正则匹配——edit_file(src/*) 编译成 ^src/.*$ 会命中 src/../.env
//   （命中后分类器整段被跳过，内置敏感清单随之失效）。
/** 非文件系统路径（scheme:// 形态 URL——web_fetch/http_request 的规则参数）：归一化不适用。 */
const URL_LIKE_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

/** 路径值归一化结果：url=非 FS 路径按原始串匹配；escape=越界（出工作区/跨盘/解析失败）；rel=归一化相对路径。 */
type NormalizedRulePath = 'url' | 'escape' | { rel: string };

const normalizeRulePath = (val: string, rootDir: string): NormalizedRulePath => {
    if (URL_LIKE_RE.test(val.trim())) return 'url';
    try {
        const abs = path.resolve(rootDir, val);
        const rel = path.relative(rootDir, abs).replace(/\\/g, '/');
        if (rel.startsWith('..') || path.isAbsolute(rel)) return 'escape';   // 越界/跨盘 → allow 不命中
        return { rel };
    } catch { return 'escape'; }
};

/** 判断单条编译规则是否命中当前工具调用 */
const ruleMatches = (rule: CompiledRule, toolName: string, args: any, primaryArg?: string, cwd?: string): boolean => {
    if (!toolNameMatches(rule.toolName, toolName)) return false;
    if (rule.argRegex === null) return true; // 裸工具名：任意调用都命中（含末尾通配名）
    if (!primaryArg) return true; // 工具未声明主参数：带括号的规则退化为按名匹配
    const val = args?.[primaryArg];
    if (typeof val !== "string") return false;
    // ★ 评审修复 A2（2026-11-23，S2）：通配 allow 命令规则只吞参数、不吞命令——
    //   仅【kind=allow + 规则文本含 * + 主参数是 command】启用新语义：候选串先过 wildcardChainAllowed
    //   （无命令替换 / 无白名单外重定向 / runner 段之后全是纯过滤只读段），再用【剥前导 cd 后的首段】
    //   匹配正则——通配规则的语义是「同入口 + 任意参数 + 纯过滤尾链」，不是「入口后任意续接」。
    //   入口后接 `; cat ~/.aws/credentials`、`&& curl -d "$(…)" …`、`> out.txt`、`| grep "" ~/.ssh/id_rsa`
    //   等形态不再命中 → 本规则不匹配 → 上层落回 null（常规审批）。
    //   精确串规则（不含 *）、deny / ask 规则、路径型规则的匹配逻辑不变。
    if (rule.kind === 'allow' && primaryArg === 'command' && rule.raw.includes('*')) {
        if (!wildcardChainAllowed(val)) return false;
        const segs = splitShellSegments(val).map(s => s.trim());
        let i = 0;
        while (i < segs.length && /^cd(\s|$)/.test(segs[i])) i++;
        const first = segs[i];
        return !!first && rule.argRegex.test(first);
    }
    // ★ 评审修复 A3（2026-11-23）：路径型 allow 规则（kind=allow 且主参数非 command）按【归一化相对路径】
    //   匹配——值统一成正斜杠、path.resolve(root, value) 后取相对 root 的路径再测正则；
    //   相对路径以 .. 开头或为绝对路径（越界/跨盘）→ 不命中（落回常规审批，误伤只允许「多问」方向）。
    //   root 取 checkPermission 尾参 cwd（toolExecution / toolScheduling 各传自己的），缺省回退
    //   WORKSPACE_ROOT || cwd。URL 型参数（scheme://）非文件系统路径，维持原始串匹配现状。
    if (rule.kind === 'allow' && primaryArg !== 'command') {
        const n = normalizeRulePath(val, cwd ?? (process.env.WORKSPACE_ROOT || process.cwd()));
        if (n === 'url') {
            const stripped = stripLeadingCdSegments(val);
            return rule.argRegex.test(val) || (stripped !== null && rule.argRegex.test(stripped));
        }
        if (n === 'escape') return false;
        return rule.argRegex.test(n.rel);
    }
    if (rule.argRegex.test(val)) return true;
    // ★ A2 匹配侧归一化：剥前导 cd 段后再试（与生成侧 scriptRunnerEntryPrefix 的剥前缀对称）。
    //   归一化候选对 deny / ask / allow 三类规则同样生效（同一候选集、同一短路序），
    //   deny > ask > allow 的优先级契约不变；deny/ask 因此覆盖 cd 前缀变体（收紧方向）。
    const stripped = stripLeadingCdSegments(val);
    if (stripped !== null && rule.argRegex.test(stripped)) return true;
    // ★ 评审修复 A3：deny / ask 规则【同时】匹配归一化串（收紧方向）——覆盖 ./前缀 与反斜杠变体，
    //   越界串（..）归一化后同样参与，deny 覆盖面只增不减。
    const n = normalizeRulePath(val, cwd ?? (process.env.WORKSPACE_ROOT || process.cwd()));
    return n !== 'url' && n !== 'escape' && rule.argRegex.test(n.rel);
};

/**
 * 启动期加载权限规则（供 serve/index.ts 调用）。
 * 无配置 / 加载失败均静默跳过（空规则集 → 所有 checkPermission 返回 null，走默认审批流），绝不阻断启动。
 * 同时复位会话桶（重启即全清，与「会话级规则纯内存、重启失效」的承诺一致）。
 */
export const initPermissions = async (includeProject: boolean): Promise<void> => {
    trustedProject = includeProject;
    sessionBuckets.clear();
    try {
        rules = await readPermissionConfig(includeProject);
        const total = rules.allow.length + rules.deny.length + rules.ask.length;
        if (total > 0) {
            console.log(toolT().permLoaded(total, rules.allow.length, rules.deny.length, rules.ask.length));
        }
    } catch (e: any) {
        console.warn(toolT().permLoadFailSkip(e?.message ?? String(e)));
        rules = { allow: [], deny: [], ask: [] };
    }
};

/**
 * 权限裁决（运行期纯内存查表）。
 * 优先级：deny > ask > allow；都未命中返回 null（走 safetyLevel 默认）。
 * @param primaryArg 工具声明的主参数名（CustomTool.function.primaryArg，#8a 声明化透传）；
 *   缺省 = 带作用域规则退化为按裸名匹配（未登记工具的现状语义）。
 * @param sessionId 可选尾参（★ I-4 第四批）：传入时全局规则与该会话桶合并裁决——同类规则拼接后仍按
 *   deny > ask > allow 短路，会话桶里的 ask/deny 不会被全局 allow 掩盖，反之亦然；缺省只查全局
 *   （旧行为逐字节不变）。任何异常一律返回 null（fail-safe：降级为默认审批流，绝不阻断工具执行）。
 * @param cwd 可选尾参（★ 评审修复 A3，2026-11-23）：路径型规则的归一化根（path.resolve(root, value) 后
 *   取相对路径再匹配）；调用方传自己的工作区根（toolExecution 的 toolCtx.cwd / toolScheduling 的
 *   getActiveWorkspaceRoot()），缺省回退 WORKSPACE_ROOT || process.cwd()。
 */
export const checkPermission = (toolName: string, args: any, primaryArg?: string, sessionId?: string, cwd?: string): PermissionVerdict => {
    try {
        const bucket = sessionId ? sessionBuckets.get(sessionId) : undefined;
        const deny = bucket ? [...rules.deny, ...bucket.deny] : rules.deny;
        const ask = bucket ? [...rules.ask, ...bucket.ask] : rules.ask;
        const allow = bucket ? [...rules.allow, ...bucket.allow] : rules.allow;
        for (const r of deny) if (ruleMatches(r, toolName, args, primaryArg, cwd)) return 'deny';
        for (const r of ask) if (ruleMatches(r, toolName, args, primaryArg, cwd)) return 'ask';
        for (const r of allow) if (ruleMatches(r, toolName, args, primaryArg, cwd)) return 'allow';
        return null;
    } catch {
        return null;
    }
};

/**
 * 列出当前已加载的权限规则（供 /permissions 可观测命令展示）。
 * @returns 三类规则的序列化视图（toolName + raw 原文），不含内部正则。
 */
export const listPermissionRules = (): { allow: { toolName: string; raw: string }[]; deny: { toolName: string; raw: string }[]; ask: { toolName: string; raw: string }[] } => {
    const proj = (rs: CompiledRule[]) => rs.map(r => ({ toolName: r.toolName, raw: r.raw }));
    return { allow: proj(rules.allow), deny: proj(rules.deny), ask: proj(rules.ask) };
};

/**
 * 构造 allow-always 持久化的 allow 规则字符串；返回 null 表示「无法安全生成作用域，不应持久化」。
 *
 *  ★ 安全优先（M5 加固）：自动生成的 allow 规则宁可窄不可宽。allow-always = 「以后这类别再问就免审」，
 *    作用域过宽 = 把 prompt 注入驱动的危险变体也静默放行（checkPermission='allow' → needApproval=false）。
 *   - 命令类（run_command/run_in_background，argKey=command）：分轨（★ A2，2026-11-09 审批降噪）——
 *       ① runner 族（npm/pnpm/yarn/npx/corepack 整族，scriptRunnerEntryPrefix 命中）：落【入口前缀】规则
 *          `run_command(<解释器+入口脚本> *)`（尾随 `空格*` = token 边界），如
 *          `run_command(npx tsx --tsconfig ./tsconfig.json ./src/main.tsx *)`。
 *          动机：同一入口形状的变体（batch status / batch sync --check / 尾随 2>&1 | head）执行的是同一份
 *          入口脚本代码，逐变体确认零安全增益、纯摩擦（2026-11-05 trace：~21 次点击全是同一入口的变体）。
 *          供应链「首次人工确认」语义保留——每个入口形状第一次仍问；SCRIPT_RUNNER_HEADS 整族拦截不拆，
 *          本函数只改「记住」的方式。★ 匹配侧（ruleMatches）：通配 allow 规则的命中 = 同入口 + 任意参数
 *          + 纯过滤尾链——候选串先过 wildcardChainAllowed（无命令替换/白名单外重定向、runner 段之后
 *          全是纯过滤只读段），再按剥前导 cd 后首段匹配正则；入口后接敏感读/写重定向/灾难段不再命中。
 *          手写的 `:*` 规则同样受此闸约束。
 *       ② 非 runner 族 / runner 族但定位不到入口脚本 token（npm test / npm install / pnpm dlx 等）：
 *          落【精确命令串】（如 run_command(npm test)），M5 现状一个字不改——刻意不落 `npm install*`
 *          包名通配（会把 npm install <恶意包> 静默放行）。旧版教训仍有效：取首 token + `:*` 写成
 *          run_command(npm:*) 会把 `npm install <恶意包>` / `npm publish` / 链式 `npm test; evil`
 *          一并静默放行；用户若确需「一族命令免审」，可手动在 settings.json 写 run_command(npm test:*)
 *          显式声明（globToRegex 仍支持 :*）。
 *   - 路径类（argKey=path）：顶层目录 + `*`（edit_file(src/*) 覆盖 src 下任意深度）；根级文件退化为精确值；
 *     非 path 的路径类主参数（如 move_file 的 source）落到下方精确值分支——无 undo 兜底的工具不放大作用域；
 *   - 其余（url/query/pattern 等）：精确值；
 *   - 无主参数映射 / 缺值 / 非字符串 / 空串 → 返回 null（不可安全作用域 → 不持久化，降级 allow-once；
 *       旧版回退裸 ToolName 会把该工具【所有】后续调用静默放行，对 MCP/未映射的 DANGER 工具尤其危险）。
 *  安全兜底：COMMAND_DENY 独立硬闸门（run_command/run_in_background，不依赖 allow）+ PROTECTED_WRITE_DIRS 保护路径硬拒，
 *    allow 了也拦 rm -rf / 改 .git。
 */
export const buildScopedAllowRule = (toolName: string, args: any, primaryArg?: string): string | null => {
    const argKey = primaryArg;
    const val = argKey ? args?.[argKey] : undefined;
    if (!argKey || typeof val !== 'string' || !val) return null;
    if (argKey === 'command') {
        const cmd = val.trim();
        if (!cmd) return null;
        // ★ A2：runner 族落「入口前缀」规则（见上方函数注释的分轨论证）；其余精确串现状不变。
        //   ★ 尾随 ` *`（带空格，2026-11-09 验证补口）：globToRegex 的裸 `*` → `.*`，若写成 `main.tsx*`
        //     会连 `main.tsx.evil.mjs`（换了脚本文件、入口 token 的无分隔延续）一并静默放行——注入链
        //     实证：先 edit_file 写 evil 变体（文件快路径放行）再套前缀规则执行，M5 同款病灶复活。
        //     空格 = token 边界：变体必须形如「同入口 + 空格 + 运行期参数」才命中；bare 入口（无尾参）
        //     不命中、重新首验一次（罕见形态，代价可接受）。
        const prefix = scriptRunnerEntryPrefix(cmd);
        if (prefix) return `${toolName}(${prefix} *)`;
        return `${toolName}(${cmd})`; // 精确命令串：杜绝跨子命令 / 链式注入的静默放行
    }
    // ★ 第 17 项补丁（2026-10-21）：'src' 分支已退役——move_file 主参数改称 'source' 后，全仓再无
    //   工具以 'src' 作主参数（gs 声明由 tool-declaration-drift 全表断言钉住），该分支成为死代码。
    if (argKey === 'path') {
        // 规范化：反斜杠→正斜杠、去 ./ 前缀、去 Windows 盘符（D:），取顶层目录
        const norm = val.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^[a-zA-Z]:/, '');
        const slashIdx = norm.indexOf('/');
        if (slashIdx > 0) {
            const topDir = norm.slice(0, slashIdx);
            return `${toolName}(${topDir}/*)`;
        }
        return `${toolName}(${val})`; // 根级文件（无目录段）：精确值兜底
    }
    return `${toolName}(${val})`;
};

/**
 * 审批记忆白名单：允许落【裸名 allow 规则】的工具集（2026-12-01 对齐 CC「always allow = 记住该工具」）。
 *
 * 背景：buildScopedAllowRule 依赖主参数生成保守作用域，无 primaryArg / 参数天然逐次不同的工具
 * 恒返回 null → 「本会话内不再问」与「总是允许」静默降级 allow-once、逐次弹审（实锤：playwright
 * 手抄报会话 46 次调用 46 次审批；git_commit 每次提交都问且 message 精确串规则永不复用）。
 * 本白名单收录「工具身份本身就是足够信任作用域」的工具，审批记忆落裸名规则（仅该工具免审、参数不限）：
 *  - mcp__<server>__<tool>：审批链传入的已是合成名（toolExecution 经 resolveMcpPermissionName 统一合成；
 *    逐工具暴露模式下工具名本身就是该形态），loader sanitize 后仅 [a-zA-Z0-9_]，落在 compileRule
 *    裸名 charset 内。per-tool 刻意窄于 server 级通配 mcp__server__*，与用户手写同一条规则等价。
 *  - git_commit：本地可回退操作；message 逐次不同使精确串作用域失去意义，对标 CC 的 Bash(git commit:*)。
 *  - enter_worktree / exit_worktree / undo_restore：无可作用域参数的本地状态操作，裸名是唯一合理作用域。
 *
 * 刻意不收录 read_mcp_resource / get_mcp_prompt：二者把外部内容拉入模型上下文（注入面），
 * 审批文案明确要求逐次确认来源可信——每次拉取都是新注入面，逐次审批是对的设计（且低频无摩擦痛点）。
 * 其余未映射 DANGER 工具维持 M5 宁窄勿宽现状（不在此名单 → 返回 null → 降级 allow-once）。
 */
const BARE_ALLOW_TOOLS = new Set(["git_commit", "enter_worktree", "exit_worktree", "undo_restore"]);

export const buildBareAllowRule = (toolName: string): string | null => {
    if (BARE_ALLOW_TOOLS.has(toolName)) return toolName;
    if (/^mcp__[a-zA-Z0-9_]+$/.test(toolName)) return toolName;
    return null;
};

/**
 * MCP 会话记忆升格服务器级（2026-12-25 用户真机报障「mcp 审批弹窗太多」）：MCP 合成名的 allow-session
 * 规则改落 mcp__<server>__* 通配——playwright 验证流一轮十余子工具各为独立审批身份，逐工具记忆挡不住
 * 轮番弹卡（lg-wms-admin 真机 49 次 mcp_call 实证）。会话桶纯内存、会话结束即失效，爆炸半径有界；
 * allow-always 持久化维持 per-tool 精确口径（buildBareAllowRule 白名单的刻意窄不受影响）。
 * 非 MCP 裸名 / 带作用域规则原样返回。
 */
export const widenMcpSessionRule = (ruleStr: string): string => {
    const m = ruleStr.match(/^(mcp__[a-zA-Z0-9_]+?)__[a-zA-Z0-9_]+$/);
    return m ? `${m[1]}__*` : ruleStr;
};

/** 解析 settings.json 路径：global=~/.deepseeker-code，project=<cwd>/.deepseeker-code */
const resolveSettingsPath = (scope: 'global' | 'project'): string =>
    scope === 'global'
        ? path.join(appConfig.dataDir, "settings.json")
        : path.join(process.cwd(), ".deepseeker-code", "settings.json");

/**
 * ★ I-4（内核审查报告第三批，2026-10-20；第四批 2026-10-21 修真会话级）：会话级规则——只进内存、
 *   绝不落盘。对标 CC 审批「本会话内不再询问」：比 allow-once 省反复打断、比 allow-always（写
 *   settings.json）轻一个量级的信任承诺。作用域规则仍经 buildScopedAllowRule 保守生成（同持久路径）。
 * @param sessionId 可选尾参：传入 → 入该会话桶（进程内按会话隔离，clearSessionPermissionRules /
 *   initPermissions / 容量上限三种途径失效）；缺省 → 入全局 rules（遗留直调兼容，行为同第三批——
 *   生产链路 guard.ts 恒带 ctx.sessionId，此分支仅供旧测试/脚本直调不破）。
 * @returns true=已生效；false=非法格式（compileRule 内部已 warn）
 */
export const addSessionPermissionRule = (ruleStr: string, kind: 'allow' | 'deny' | 'ask' = 'allow', sessionId?: string): boolean => {
    const compiled = compileRule(ruleStr, 'runtime:addSessionPermissionRule(session)', kind);
    if (!compiled) return false;
    const target = sessionId ? bucketFor(sessionId) : rules;
    if (!target[kind].some(r => r.raw === compiled.raw)) target[kind].push(compiled);
    return true;
};

/**
 * 运行期新增一条权限规则并持久化（对标 CC 审批"总是允许"→写 allowlist）。
 * 读改写 settings.json（保留其它顶层字段 hooks/mcpServers 等）+ 同步 push 进内存 rules（立即生效）。
 * @param scope   'global' | 'project'；project 在未信任目录下返回 false（不落盘，避免写了不生效的不一致）
 * @param kind    'allow' | 'deny' | 'ask'
 * @param ruleStr 规则字符串（裸 ToolName 或 ToolName(argGlob)）
 * @returns true=已写入（或磁盘已存在）且内存生效；false=非法规则 / 未信任目录 / 写入异常
 */
export const addPermissionRule = async (
    scope: 'global' | 'project',
    kind: 'allow' | 'deny' | 'ask',
    ruleStr: string,
): Promise<boolean> => {
    if (scope === 'project' && !trustedProject) return false; // 未信任目录：项目级写入降级
    const compiled = compileRule(ruleStr, `runtime:addPermissionRule(${scope})`, kind);
    if (!compiled) return false; // 非法格式：不入盘不入内存（compileRule 内部已 warn）
    try {
        const file = resolveSettingsPath(scope);
        const cfg = (await readJSONFile<any>(file, {})) ?? {};
        cfg.permissions ??= {};
        const arr = Array.isArray(cfg.permissions[kind]) ? cfg.permissions[kind] : (cfg.permissions[kind] = []);
        if (!arr.includes(ruleStr)) {           // 精确字符串去重
            arr.push(ruleStr);
            await fs.mkdir(path.dirname(file), { recursive: true });
            await atomicWriteJSON(file, cfg);   // 原子写，保留其它顶层字段
        }
        if (!rules[kind].some(r => r.raw === compiled.raw)) rules[kind].push(compiled); // 内存立即生效
        return true;
    } catch (e: any) {
        console.warn(toolT().permRuleWriteFail(scope, kind, ruleStr, e?.message ?? String(e)));
        return false;
    }
};

/** 取已装载的额外写根（realpath 规范化后）。guard.allowedBoundaryRoots 每次围栏判定时并入。 */
export const getExtraRoots = (): string[] => [...extraRootsReal];

/**
 * 持久化一个额外写根（围栏外写入审批 allow-always 的落点）。与 addPermissionRule 同纪律：
 * 读改写 settings.json（保留其它字段）+ 内存立即生效（本次进程内围栏已由 guard 的运行期根放行，
 * 这里保证的是重启后仍生效）。项目级未信任时返回 false（不落盘）。
 */
export const addExtraRoot = async (scope: 'global' | 'project', dir: string): Promise<boolean> => {
    if (scope === 'project' && !trustedProject) return false;
    const abs = path.resolve(dir.trim());
    let real: string;
    try { real = fsSync.realpathSync(abs); } catch { real = abs; } // 普通 realpath：与围栏目标侧同形式（8.3 短名纪律，见 guard 注释）
    try {
        const file = resolveSettingsPath(scope);
        const cfg = (await readJSONFile<any>(file, {})) ?? {};
        cfg.permissions ??= {};
        const arr = Array.isArray(cfg.permissions.extraRoots) ? cfg.permissions.extraRoots : (cfg.permissions.extraRoots = []);
        if (!arr.includes(abs)) {
            arr.push(abs);
            await fs.mkdir(path.dirname(file), { recursive: true });
            await atomicWriteJSON(file, cfg);
        }
        if (!extraRootsReal.includes(real)) extraRootsReal.push(real);
        return true;
    } catch (e: any) {
        console.warn(toolT().permRuleWriteFail(scope, 'extraRoots', abs, e?.message ?? String(e)));
        return false;
    }
};
