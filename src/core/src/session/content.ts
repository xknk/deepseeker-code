/**
 * @file session/content.ts
 * @description ★ 唯一跨 run LLM 上下文派生函数 buildContextMessages（正式化契约，事件日志化改造）：
 *  从 transcript 读取历史（消息行，事件行过滤）→ 恢复层（recovery.ts）诊断中断/校验压缩 →
 *  跳过已归档条数 → 修复孤儿 tool_call → 衰减旧 tool 结果 → 拼接 [system, 摘要槽, ...active, 本次user]。
 *  布局与 runAgent.ensureSummarySlot 保持一致。
 *
 *  契约（调用方必须遵守）：
 *  1. 必须在 appendMessage(本次user) 之前调用，否则本次 user 被重复读入；
 *  2. 全仓跨 run 的「transcript → LLM messages」派生只允许走本函数（现调用方：serve/chatProcessing、
 *     agent/subagent 子会话）；UI 回放（cli/replay、vscode/host）是另一类消费（渲染行，不进 LLM）；
 *  3. 函数内允许一次有界写（recoverSession 给崩溃 run 补 run.abandoned 闭墓标记），禁止改写既有行
 *     （transcript 永远 append-only）。
 */
import { cleanMsg, groupUnits, Msg } from "./contextCore.ts";
import { hasImagePart, replaceImageParts, isVisionEnabled, collapseToText, VISION_DEGRADE_NOTE, msgText, hasRelayPart, stripRelayParts } from "./contentParts.ts";
import { readTranscriptLines, isEventLine } from "./transcript.ts";
import { getRollingState } from "./store.ts";
import { appConfig, resolveModelWindow } from "@/config/index.ts";
import { ensureVisionCacheLoaded } from "@/llm/visionCapability.ts";
import { recoverSession, repairOrphanToolCalls, RecoveryReport } from "./recovery.ts";

// ==================== 交接保留（2026-12-29 调研阶段收敛治理补遗；原名「方案→实现交接保留」，2026-12-30 扩到两个触发面）====================
// ★ 病理：跨 run 重建上下文时，上面的跨 run 衰减把上一个 run 的工具结果截成 500 字符。「先弄清楚、再动手」被拆成
//   两个 run 时（计划模式的调研 → 实现；不走计划模式的「先看看怎么改」→「改吧」；实现卡住后用户催一句再跑），
//   调研读过的原文进不了下一个 run——而下一步要照着这些既有代码写，只能逐个重读，首笔迟迟落不下去
//   （真实任务取证：首写前 17 轮几乎全是重读；事故催办 run 首写前读 33 次、29 次是重读，第 81 轮才动笔）。
// ★ 规则（只对下面 ⑥⑦ 两种「接着干」的 run 生效；其它 run 的衰减与改造前逐字节一致）。
//   ① 方案点名的文件（方案里带目录的路径）——方案是调研与实现之间的契约：方案点名了什么，就把调研读到的什么带进实现。
//      整份读过的带最近一次整份，同文件其余读取照常衰减（全留白占窗口）。
//   ② 没能带整份的，两种情形：
//      · 整份读取超过单份上限、而方案给了行区间 → 从那次整份读取里按行区间截摘录带过去（excerptByLineRanges；数据就在
//        转录里，也正是模型当时看到的内容）；
//      · 只读了片段（按行区间读，或用 shell 命令分片读）→ 按片带：方案给了行区间的，先带覆盖这些区间的片；没给或还有
//        余量时，最近读过的片优先。被另一片段完整包含的重读不单独占位，带够每文件预算为止。
//      同一文件的几种路径写法（绝对 / 相对）按方案里的写法归并，共用一份每文件预算。
//   ③ 触发面二带什么：只带上一个 run（纯调研）读过的文件内容，最近读过的优先、每文件一份——调研读的就是接下来要动的
//      文件，带得准；搜索 / 目录 / 命令结果不参与。触发面一不带「方案没点名的文件」：拿真实会话模拟过，按最近读取去猜
//      下一步要用什么，带进来的文件里七成本 run 用不到，白占窗口；方案没点到的，入口句要求它写上路径（治源头）。
//   ④ 带多少随窗口走（planKeepBudget）：窗口小就少带，窗口大也不超过绝对上限——带得越多，下一步的上下文越高，
//      而压缩阈值在缓存未命中后会下降，带太多等于把长任务往压缩线上推。途中真撞上窗口时，压缩前的衰减
//      （truncate.ensureFitsWindow 调 decayOldToolResults 不带保留参数）会先放弃这些保留内容。
//   ⑤ 读在写之前的结果不留（内容已过期，以磁盘为准）；写完之后重读到的现行内容可以带。
//   ⑥ 触发面一（任务仍是「执行一份已批准方案」）：本次消息是批准方案；或方案之后只有简短跟进（「继续」「干完了？」
//      「第 3 步先别做」——任务框架没换）；或活动消息都已归档、摘要槽任务锚里仍是这份方案。之后来了成段的新指令才算
//      任务换了。带 ①②。
//   ⑦ 触发面二（不走计划模式的「先调研后放行」）：上一个 run 是纯调研（零写入、读过的文件达到下限），本次是简短
//      跟进——只带上一个 run 读过的文件，按 ③ 带。没有方案可点名，不带 ①②。
//   总开关 appConfig.handoffKeep（env DEEP_SEEK_HANDOFF_KEEP=0 关）：关掉后所有 run 的衰减与改造前逐字节一致。
//   下一步反正要把这些内容读进上下文，预先带上只省掉「先丢再捡」的一来一回。只作用于内存视图，不改写 transcript。
/** 已批准方案实现轮 prompt 的前缀（两宿主拼法逐字相同，core 测试钉住）；agentNudges / truncate 同源取用。 */
const APPROVED_PLAN_PREFIX_RE = /^（用户已批准以下方案/;
/** 首条指令是否为「已批准方案」实现轮 prompt。 */
export const isApprovedPlanDirective = (text: unknown): boolean => APPROVED_PLAN_PREFIX_RE.test(String(text ?? ''));
/** 单份保留上限（字符）：一片超过它就读不进来。默认窗口下的上限值，小窗口由 planKeepBudget 等比收紧。 */
export const PLAN_CITED_KEEP_PER_RESULT_CHARS = 24_000;
/** 每文件分片预算（字符）：一个点名文件最多带相当于「一份完整读取」的量。默认窗口下的上限值，小窗口等比收紧。 */
export const PLAN_CITED_KEEP_PER_FILE_CHARS = 24_000;
/** 交接保留总量的绝对上限（字符）。 */
export const PLAN_CITED_KEEP_TOTAL_CHARS = 128_000;
/** 触发面二（带上一个 run 读过的文件）的额度上限（字符），另受剩余总量约束。 */
export const PLAN_RECENT_KEEP_TOTAL_CHARS = 40_000;
/** 由总量上限推出单份 / 每文件 / 触发面二额度：单份与每文件 ≤ 总量 ÷ 4（保证总量至少容得下四个文件），触发面二 ≤ 总量。 */
const keepBudgetOf = (total: number): { total: number; perFile: number; recent: number } => ({
    total,
    perFile: Math.min(PLAN_CITED_KEEP_PER_FILE_CHARS, Math.floor(total / 4)),
    recent: Math.min(PLAN_RECENT_KEEP_TOTAL_CHARS, total),
});
/** 交接保留的额度（字符）随窗口走：总量 ≤ 窗口 token 数 ÷ 2（估算口径约 2.5 字符折 1 token，即最多占窗口约
 *  20% 的 token）且 ≤ 绝对上限。默认 25 万窗口：总量 12.5 万字符、单份 2.4 万；10 万窗口：总量 5 万、单份 1.25 万。
 *  窗口未知（未传 / 非法）按全局缺省窗口算。 */
export const planKeepBudget = (windowTokens?: number): { total: number; perFile: number; recent: number } => {
    const win = typeof windowTokens === 'number' && Number.isFinite(windowTokens) && windowTokens > 0 ? windowTokens : appConfig.MAX_HISTORY_TOKENS;
    return keepBudgetOf(Math.min(PLAN_CITED_KEEP_TOTAL_CHARS, Math.floor(win / 2)));
};
/** 「简短跟进」的长度上限（字符）：方案批准 / 调研之后的后续消息不到这个长度，视为同一任务的跟进，任务框架没换；
 *  达到这个长度才算来了新任务。判错的代价不对称——把新任务误当跟进只是多带一轮旧文件，把跟进误当新任务则是
 *  整段原料被折叠、动手前全部重读，所以上限取得宽。 */
export const FOLLOWUP_MAX_CHARS = 120;
/** 触发面二里「纯调研 run」读过的文件数下限：低于它不算调研（随手看两三个文件不算）。 */
export const INVESTIGATION_MIN_FILES = 5;
/** 方案里会出现的文件扩展名：点名路径与行区间归属两个正则共用这一份清单。 */
const FILE_EXT_LIST = 'vue|ts|tsx|js|jsx|mjs|cjs|md|html?|csv|xlsx|xls|json|ya?ml|scss|less|css|py|java|xml|txt|sh|sql';
/** 文件名 / 路径的字符集（中文、括号、盘符之外的常见字符）。 */
const FILE_NAME_CHARS = '[A-Za-z0-9_@.\\-\\/\\\\\u4e00-\u9fa5()]';
/** 方案里出现的带扩展名文件路径（路径必须含分隔符——裸文件名如 `index.vue` 指向不明，不作为保留依据）。 */
const CITED_PATH_RE = new RegExp(`(?=${FILE_NAME_CHARS}*[\\/\\\\])${FILE_NAME_CHARS}+?\\.(?:${FILE_EXT_LIST})(?![A-Za-z0-9_])`, 'g');
/** 方案里出现的任何文件名（不带目录的也算）：本身不作保留依据，但它的出现意味着前一个路径的行区间说明到此为止。 */
const ANY_FILE_RE = new RegExp(`${FILE_NAME_CHARS}+?\\.(?:${FILE_EXT_LIST})(?![A-Za-z0-9_])`, 'g');
/** 路径归一（比对键）：去 shell 转义括号、反斜杠转正斜杠、去 `./` 前缀、小写。 */
export const normFileKey = (p: unknown): string => {
    let n = String(p ?? '').trim().replace(/\\([()[\]])/g, '$1').replace(/\\/g, '/').replace(/^\.\//, '');
    return n.toLowerCase();
};
/** 一段文字里的行区间：带前缀的 `L53-61` / `L53` / `lines 53-61` / `第 387-470 行`，带后缀的 `988-1161 行`，
 *  以及紧跟在路径后面的冒号写法（路径后接冒号与起止行）。起点须为正、终点不小于起点；跨度设上限防把两个不相干的
 *  数误认成区间。 */
const citeRangesIn = (seg: string): [number, number][] => {
    const out: [number, number][] = [];
    const push = (a: string | undefined, b: string | undefined): void => {
        const start = Number(a), end = Number(b ?? a);
        if (Number.isFinite(start) && start > 0 && end >= start && end - start <= 50_000) out.push([start, end]);
    };
    for (const m of seg.matchAll(/(?:\bL|lines?\s+|第)\s*(\d{1,6})(?:\s*[-–—~至到]\s*(\d{1,6}))?(?!\d)/gi)) push(m[1], m[2]);
    for (const m of seg.matchAll(new RegExp(`(?<![\\d.])(\\d{1,6})\\s*[-–—~至到]\\s*(\\d{1,6})\\s*行`, 'g'))) push(m[1], m[2]);
    const colon = /^[`'")\]]*\s*[:：]\s*(\d{1,6})(?:\s*[-–—~]\s*(\d{1,6}))?(?![\w.])/.exec(seg);
    if (colon) push(colon[1], colon[2]);
    return out;
};
/** 从已批准方案原文里抽出点名文件及行区间：paths = 去重后的点名路径键（首次出现顺序）；ranges = 路径键 → 行区间
 *  （只含给了行区间的路径）。行区间的归属：路径之后、下一条路径或句末（。；换行）之前的文字，最多看 200 字符。 */
export const extractPlanCitations = (text: unknown): { paths: string[]; ranges: Record<string, [number, number][]> } => {
    const s = String(text ?? '');
    const hits = [...s.matchAll(CITED_PATH_RE)];
    const paths: string[] = [];
    const ranges: Record<string, [number, number][]> = {};
    hits.forEach((m, i) => {
        const key = normFileKey(m[0].replace(/^[\]\)`(,\s]+/, ''));
        if (!key.includes('/')) return;
        if (!paths.includes(key)) paths.push(key);
        const from = (m.index ?? 0) + m[0].length;
        // 归属到哪为止：下一条路径、或任何一个文件名（不带目录的也算——「`permission.ts` L121-152；先例：`sso.ts` L430-435」
        // 里 430-435 是 sso.ts 的）、或 200 字符，取最近者；再看句末。
        const nextName = ANY_FILE_RE.exec(s.slice(from));
        let seg = s.slice(from, Math.min(hits[i + 1]?.index ?? s.length, nextName ? from + nextName.index : s.length, from + 200));
        const stop = seg.search(/[。；\n]/);
        if (stop >= 0) seg = seg.slice(0, stop);
        const found = [...new Map(citeRangesIn(seg).map((r) => [r.join('-'), r])).values()];   // 同一区间两种写法只记一次
        if (found.length) ranges[key] = [...(ranges[key] || []), ...found];
    });
    return { paths, ranges };
};
/** 从已批准方案原文里抽出去重后的点名文件路径（归一键）。 */
export const extractCitedPaths = (text: unknown): string[] => extractPlanCitations(text).paths;
/** 读取路径命中的点名路径（两者互为后缀即算：方案常写省掉前缀的短路径）。 */
const citedPathsOf = (file: string, citedPaths: string[]): string[] => citedPaths.filter(c => file.endsWith(c) || c.endsWith(file));
/** 工具调用的目标文件键（读/搜类取 path；run_command 取命令里唯一的文件型 token，多个=归属不明不取）。 */
const toolCallFileKey = (name: unknown, args: unknown): string => {
    const a: any = args && typeof args === 'object' ? args : {};
    if (/^(read_file|read_xlsx|read_image|read_docx|read_pdf|search_grep|glob|view_symbol_outline)$/.test(String(name))) return normFileKey(a.path);
    if (name === 'run_command') {
        const toks = [...new Set((String(a.command ?? '').match(/[A-Za-z0-9_@.\-\/\u4e00-\u9fa5()\\]+?\.(?:vue|ts|tsx|js|jsx|mjs|cjs|md|html?|csv|xlsx|xls|json|ya?ml|scss|less|css|py|java|xml|txt|sh|sql)(?![A-Za-z0-9_])/g) || []).map(normFileKey).filter(k => k.includes('/')))];
        return toks.length === 1 ? toks[0] : '';
    }
    return '';
};
/** 写类工具（文件内容会被改）：会话里被写过的文件不留旧读取——留着会让模型照改前的内容出手。 */
const WRITE_FILE_TOOLS = new Set(['edit_file', 'write_file', 'create_file', 'notebook_edit']);
/** 摘要槽任务锚里的最近一条指令原文（槽语法：⟦DSC:TASK⟧ 段内「- 最近一条：」起、至 ⟦DSC:ARCHIVE-INDEX⟧ 止；无锚 → 空串）。 */
export const taskAnchorText = (slot: unknown): string => {
    const s = String(slot ?? '');
    const t = s.indexOf('⟦DSC:TASK⟧');
    if (t < 0) return '';
    const end = s.indexOf('⟦DSC:ARCHIVE-INDEX⟧', t);
    const seg = (end > t ? s.slice(t, end) : s.slice(t)).replace(/⟦/g, '⟦');
    const li = seg.indexOf('- 最近一条：');
    return li >= 0 ? seg.slice(li + '- 最近一条：'.length).trim() : '';
};
/** 交接保留的触发面与依据（规则见文件头 ⑥⑦）。续跑词 / 系统注入的判定与任务锚落槽同口径（单一事实源在此，
 *  2026-12-30 自 truncate.ts 迁入）。 */
/** 文件内容读取类工具：其结果是某个文件的内容，才参与「未点名的文件读取」保留（③）。 */
const READ_FILE_TOOLS = /^(read_file|read_xlsx|read_docx|read_pdf)$/;
/** 续跑 / 附和词——不构成任务内容；压缩后窗口里只剩这类消息时，任务线索只能靠任务锚。 */
export const CONTINUATION_RE = /^(?:\s|请|那|嗯|，|,|。|\.|!|！|~|～)*(?:(?:继续|接着|往下|go\s*on|continue|proceed|keep\s*going|next|ok(?:ay)?|好的|好|嗯+|行|可以|是的?|对|没错|yes|no|[yn])[啊呀吧呢哦啦，,。.!！~～\s]*)+$/i;
/** 系统注入的 user 角色消息（read_image 跟随图等）——不是用户说的。 */
export const SYSTEM_INJECTED_RE = /^\s*[（(]\s*系统注入\s*[:：]/;
/** 单条用户消息的指令文本：非 user / 空 / 系统注入 / 纯续跑词 → null。只取 text 视图（base64 三不进红线）。 */
export const directiveTextOf = (m: Msg): string | null => {
    if (!m || m.role !== 'user') return null;
    const text = msgText(m.content).trim();
    if (!text || SYSTEM_INJECTED_RE.test(text) || CONTINUATION_RE.test(text)) return null;
    // 槽结构防护：原文里的 fence 起始符 / 条目标签行不得冒充槽标记（换成形近字符，可读性不变）
    return text.replace(/⟦/g, '［').replace(/^(\s*)- (最近一条|此前一条)：/gm, '$1- $2﹕');
};
/** 摘要槽任务锚里的指令条目（新 → 旧）：⟦DSC:TASK⟧ 段内「- 最近一条：」「- 此前一条：」各起一条，其余行是上一条的续行。
 *  槽里按旧 → 新落（与 truncate.parseTaskAnchors 同序），这里反过来给，方便从最近的指令往回找。 */
export const taskAnchorTexts = (slot: unknown): string[] => {
    const s = String(slot ?? '');
    const t = s.indexOf('⟦DSC:TASK⟧');
    if (t < 0) return [];
    const end = s.indexOf('⟦DSC:ARCHIVE-INDEX⟧', t);
    const out: string[] = [];
    for (const line of (end > t ? s.slice(t, end) : s.slice(t)).split('\n')) {
        const m = /^- (?:最近一条|此前一条)：/.exec(line);
        if (m) out.push(line.slice(m[0].length));
        else if (out.length) out[out.length - 1] += `\n${line}`;
    }
    return out.reverse();
};
/** 一串指令（新 → 旧）里找任务框架：碰到已批准方案 → 返回它；碰到成段的新指令 → 任务已换；都只是简短跟进 → 没结论。 */
const findPlanFrame = (directives: (string | null)[]): { plan: string | null; changed: boolean } => {
    for (const t of directives) {
        if (t === null) continue;
        if (isApprovedPlanDirective(t)) return { plan: t, changed: false };
        if (t.trim().length >= FOLLOWUP_MAX_CHARS) return { plan: null, changed: true };
    }
    return { plan: null, changed: false };
};
/** 触发面一的方案原文：当前任务仍是「执行一份已批准方案」时返回它（点名路径与行区间的来源），否则 null。
 *  先看活动历史里最近的实质用户指令（旧 → 新倒着找），没有结论再看摘要槽任务锚的条目（新 → 旧）。 */
const handoffPlanText = (currentUserMsg: Msg | null | undefined, slot: unknown, history: Msg[]): string | null => {
    const cur = userTextOf(currentUserMsg);
    if (isApprovedPlanDirective(cur)) return cur;
    const found = findPlanFrame([...history].reverse().map((m) => directiveTextOf(m)));
    if (found.plan !== null || found.changed) return found.plan;
    return findPlanFrame(taskAnchorTexts(slot).map((t) => t.trim() || null)).plan;
};
/** 本次 user 消息是否是「简短跟进」：用户说的、非系统注入、不到 FOLLOWUP_MAX_CHARS（纯续跑词也算）。 */
const isFollowUpMessage = (currentUserMsg: Msg | null | undefined): boolean => {
    const t = userTextOf(currentUserMsg).trim();
    return t.length > 0 && t.length < FOLLOWUP_MAX_CHARS && !SYSTEM_INJECTED_RE.test(t);
};
/** 一段消息是否是「纯调研」：零写入、读过的文件不少于 INVESTIGATION_MIN_FILES 个（诊断 / 问答 /「先看看怎么改」）。 */
const isInvestigation = (msgs: Msg[]): boolean => {
    const files = new Set<string>();
    let writes = 0;
    for (const m of msgs) {
        const calls: any[] = (m as any)?.tool_calls;
        if (!Array.isArray(calls)) continue;
        for (const tc of calls) {
            if (WRITE_FILE_TOOLS.has(tc?.function?.name)) writes++;
            else if (READ_FILE_TOOLS.test(String(tc?.function?.name))) {
                let args: any = {};
                try { args = JSON.parse(tc?.function?.arguments || '{}'); } catch { /* 坏参按空参 */ }
                const file = normFileKey(args.path);
                if (file) files.add(file);
            }
        }
    }
    return writes === 0 && files.size >= INVESTIGATION_MIN_FILES;
};
/** 交接保留选项（decayOldToolResults 用）：触发面一给点名路径与行区间；触发面二只带上一个 run 读过的文件。
 *  两个触发面都不成立 → null（衰减与改造前一致）。 */
export const pickHandoffKeep = (currentUserMsg: Msg | null | undefined, slot: unknown, history: Msg[], prevRunMsgs: Msg[] = []): HandoffKeepOptions | null => {
    if (!appConfig.handoffKeep) return null;
    const plan = handoffPlanText(currentUserMsg, slot, history);
    if (plan !== null) {
        const citations = extractPlanCitations(plan);
        return { planFace: true, citedPaths: citations.paths, citedRanges: citations.ranges, restrictTo: null };
    }
    if (!isFollowUpMessage(currentUserMsg) || !isInvestigation(prevRunMsgs)) return null;
    return { planFace: false, citedPaths: [], citedRanges: {}, restrictTo: new Set(prevRunMsgs.flatMap((m) => ((m as any)?.tool_calls || []).map((tc: any) => tc?.id).filter(Boolean))) };
};
/** 交接保留的点名路径（触发面一；非触发面 → 空数组）。导出供测试与旧调用方。 */
export const pickHandoffCitedPaths = (currentUserMsg: Msg | null | undefined, slot: unknown, history: Msg[] = []): string[] => pickHandoffKeep(currentUserMsg, slot, history)?.citedPaths || [];
/** 交接保留的行区间（触发面一；键 = 点名路径）。导出供测试。 */
export const pickHandoffCitedRanges = (currentUserMsg: Msg | null | undefined, slot: unknown, history: Msg[] = []): Record<string, [number, number][]> => pickHandoffKeep(currentUserMsg, slot, history)?.citedRanges || {};
type CitedRanges = Record<string, [number, number][]>;
/** 交接保留选项（decayOldToolResults 的入参）：
 *  - planFace / citedPaths 非空：触发面一——带方案点名的文件（①②）；
 *  - restrictTo：触发面二——只带这组 tool_call_id（上一个 run 的读取）里的文件内容读取，按 ③ 带；
 *  - keepTotalChars：总量额度（字符），随窗口算出来（planKeepBudget）；缺省按全局缺省窗口算。
 *  - citedRanges：点名路径 → 行区间（大文件选片用）。 */
export type HandoffKeepOptions = { planFace?: boolean; citedPaths?: string[]; citedRanges?: CitedRanges; restrictTo?: Set<string> | null; keepTotalChars?: number };
/** 一次可保留的读取：tool_call id、结果长度、时序号（单元号与单元内序，定先后）、read_file 的起止行（没有则 null）、
 *  是否整份读取（read_file 类且不带起止行；shell 命令的输出算不上整份）。 */
type KeepRead = { id: string; len: number; seq: number; range: [number, number] | null; whole: boolean };
/** 交接保留的选片结果：ids = 原样保留的 tool_call_id；excerpts = 需要改写成摘录的（整份太大、按方案行区间截）。 */
type KeepPick = { ids: Set<string>; excerpts: Map<string, string> };
/** 从整份读取的结果里按行区间截摘录。结果格式：首行「[File: 路径 | Lines a-b]」之类（可能有前置提示行）+ 每行
 *  「行号: 内容」。行号按每行开头的「数字 + 冒号」认；一行都截不出 → 空串。带不进上限的行从截断处停。 */
export const excerptByLineRanges = (content: string, ranges: [number, number][], maxChars: number): string => {
    const picked: string[] = [];
    let header = '', used = 0;
    for (const line of content.split('\n')) {
        const m = /^\s*(\d+): ?/.exec(line);
        if (!m) { if (!header && line.startsWith('[')) header = line; continue; }
        const n = Number(m[1]);
        if (!ranges.some(([s, e]) => n >= s && n <= e)) continue;
        if (used + line.length + 1 > maxChars) break;
        picked.push(line);
        used += line.length + 1;
    }
    if (!picked.length) return '';
    const label = ranges.map(([s, e]) => (s === e ? String(s) : `${s}-${e}`)).join('、');
    return [header, `[系统摘录：方案点名的行区间 ${label}，共 ${picked.length} 行；其余行已折叠，需要时按行区间重读]`, ...picked].join('\n');
};
/** 选出不折叠的 tool_call_id（规则见文件头 ①～⑤）：点名文件按首次出现顺序占总量额度；触发面二另带上一个 run 读过的
 *  文件、最近读过的优先。放不下的跳过、继续看后面的——不让一个放不下的大文件把排在它后面的都挡住。 */
const pickHandoffKeepIds = (units: Msg[][], cutoffUnitIdx: number, keep: HandoffKeepOptions, budget: { total: number; perFile: number; recent: number }): KeepPick => {
    const citedPaths = keep.citedPaths || [];
    const seqOf = (u: number, k: number): number => u * 1_000_000 + k;
    const lenOf = new Map<string, number>();
    const textOf = new Map<string, string>();
    const lastWrite = new Map<string, number>();   // 文件的路径键 → 最后一次写入的时序号
    for (let u = 0; u < units.length; u++) for (const m of units[u]) {
        const mm = m as any;
        if (mm.role === 'tool' && typeof mm.tool_call_id === 'string') {
            lenOf.set(mm.tool_call_id, typeof mm.content === 'string' ? mm.content.length : 0);
            if (typeof mm.content === 'string') textOf.set(mm.tool_call_id, mm.content);
        }
        const calls: any[] = mm?.tool_calls;
        if (!Array.isArray(calls)) continue;
        for (let k = 0; k < calls.length; k++) {
            if (!WRITE_FILE_TOOLS.has(calls[k]?.function?.name)) continue;
            let args: any = {};
            try { args = JSON.parse(calls[k]?.function?.arguments || '{}'); } catch { /* 坏参按空参 */ }
            const file = normFileKey(args.path);
            if (file) lastWrite.set(file, seqOf(u, k));
        }
    }
    /** 两个路径键指向同一个文件：互为后缀即算（同一个文件常混用绝对 / 相对、正反斜杠几种写法）。 */
    const sameFile = (a: string, b: string): boolean => a.endsWith(b) || b.endsWith(a);
    /** 读在写之前：内容已过期（以磁盘为准）。写入与读取的路径写法可以不同。 */
    const stale = (file: string, seq: number): boolean => {
        for (const [written, at] of lastWrite) if (at >= seq && sameFile(written, file)) return true;
        return false;
    };
    const citedOf = (file: string): string[] => citedPathsOf(file, citedPaths);
    // 保留区之前各单元里的读取 → 文件键：各次读取（时间顺序）。点名文件按方案里的写法归并（同一文件的几种路径写法并到一起，
    // 共用一份每文件预算）；触发面二的文件读取按读取时的写法。两批分开。
    const citedReads = new Map<string, KeepRead[]>();   // Map 保插入序=文件首次出现顺序
    const otherReads = new Map<string, KeepRead[]>();
    for (let u = 0; u < cutoffUnitIdx; u++) for (const m of units[u]) {
        const calls: any[] = (m as any)?.tool_calls;
        if (!Array.isArray(calls)) continue;
        for (let k = 0; k < calls.length; k++) {
            const tc = calls[k];
            const name = String(tc?.function?.name);
            let args: any = {};
            try { args = JSON.parse(tc?.function?.arguments || '{}'); } catch { /* 坏参按空参 */ }
            const file = toolCallFileKey(name, args);
            if (!file) continue;
            const seq = seqOf(u, k);
            if (stale(file, seq)) continue;                                      // 读在写之前：内容已过期
            const cited = citedOf(file);
            if (!cited.length && !READ_FILE_TOOLS.test(name)) continue;           // 搜索 / 目录 / 命令结果不参与触发面二
            if (keep.restrictTo && !keep.restrictTo.has(tc?.id)) continue;        // 触发面二：只带上一个 run 的读取
            const start = Number(args.start_line), end = Number(args.end_line);
            const range: KeepRead['range'] = Number.isFinite(start) && start > 0 ? [start, Number.isFinite(end) && end >= start ? end : start] : null;
            const read: KeepRead = { id: tc.id, len: lenOf.get(tc?.id) || 0, seq, range, whole: READ_FILE_TOOLS.test(name) && !(start > 0) };
            const target = cited.length ? citedReads : otherReads;
            const key = cited.length ? cited[0] : file;
            const list = target.get(key);
            if (list) list.push(read); else target.set(key, [read]);
        }
    }
    const tiny = appConfig.BOUNDARY_TOOL_KEEP_CHARS;
    const pick: KeepPick = { ids: new Set<string>(), excerpts: new Map<string, string>() };
    let total = 0;
    /** 为一个文件选片并记账，返回占用的总量额度（字符；0 = 没带上）。cap = 这一批另有的额度上限；
     *  skipTiny = 不超过折叠阈值的短结果不占额度（它们本来就不会被折叠）。 */
    const take = (key: string, list: KeepRead[], cap: number, skipTiny: boolean): number => {
        const room = Math.min(cap, budget.total - total);
        const usable = (r: KeepRead): boolean => r.len > 0 && r.len <= budget.perFile && !(skipTiny && r.len <= tiny);
        // ① 整份读过的带整份（最近一次；整份超过单份上限的不算整份），同文件其余读取照常衰减
        const whole = list.filter((r) => r.whole && usable(r)).sort((a, b) => b.seq - a.seq)[0];
        if (whole) {
            if (whole.len > room) return 0;
            total += whole.len;
            pick.ids.add(whole.id);
            return whole.len;
        }
        const want = citedOf(key).flatMap((c) => (keep.citedRanges || {})[c] || []);
        // ② 整份读取超过单份上限、而方案给了行区间：从那次整份读取里按行区间截摘录带过去——数据就在转录里，
        //    不必读磁盘，也正是模型当时看到的内容。截不出行号（结果不是带行号的格式）再退到按片带。
        const oversized = list.filter((r) => r.whole && r.len > budget.perFile).sort((a, b) => b.seq - a.seq)[0];
        if (oversized && want.length) {
            const text = excerptByLineRanges(textOf.get(oversized.id) || '', want, Math.min(budget.perFile, room));
            if (text) {
                total += text.length;
                pick.ids.add(oversized.id);
                pick.excerpts.set(oversized.id, text);
                return text.length;
            }
        }
        // ③ 没整份读过——只读了片段（按行区间读，或用 shell 命令分片读）——按片带：先带覆盖方案点名行区间的片，其余按最近
        //    读取优先；稳定排序保证组内仍是最近优先。每片 ≤ 单份上限、合计 ≤ 每文件预算、与大伙共用总量额度。
        const covers = (r: KeepRead): boolean => r.range !== null && want.some(([s, e]) => r.range![0] <= e && r.range![1] >= s);
        // 被另一片段完整包含的读取不单独参与——它那一段由包含它的片段代表。否则最近重读的小区间排在前面，
        // 会把包含它的大区间挤出预算，结果只带了小区间、丢了上下文。
        const outermost = (r: KeepRead): boolean => r.range === null || !list.some((o) => o !== r && usable(o)
            && o.range !== null && o.range[0] <= r.range![0] && o.range[1] >= r.range![1] && (o.range[0] < r.range![0] || o.range[1] > r.range![1]));
        const ordered = [...list].sort((a, b) => b.seq - a.seq).sort((a, b) => Number(covers(b)) - Number(covers(a))).filter(outermost);
        const covered: [number, number][] = [];
        let used = 0;
        for (const r of ordered) {
            if (!usable(r)) continue;
            if (r.range && covered.some(([s, e]) => r.range![0] >= s && r.range![1] <= e)) continue;
            if (used + r.len > budget.perFile || used + r.len > room) continue;   // 这一片放不下：跳过，继续看更早的片
            used += r.len;
            pick.ids.add(r.id);
            if (r.range) covered.push(r.range);
        }
        total += used;
        return used;
    };
    // 触发面一：点名文件按首次出现顺序占总量额度
    for (const [key, list] of citedReads) take(key, list, Infinity, false);
    // 触发面二：上一个 run 读过的文件，最近读过的优先
    if (keep.restrictTo) {
        const lastSeq = (list: KeepRead[]): number => Math.max(...list.map(r => r.seq));
        let recentLeft = Math.min(budget.recent, budget.total - total);
        for (const [key, list] of [...otherReads].sort((a, b) => lastSeq(b[1]) - lastSeq(a[1]))) recentLeft -= take(key, list, recentLeft, true);
    }
    return pick;
};
/** user 消息的文本视图（string 或 parts 里的 text 段）。 */
const userTextOf = (m: Msg | null | undefined): string => {
    if (!m) return '';
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) return (m.content as any[]).filter(p => p && typeof p === 'object' && p.type === 'text').map(p => String(p.text ?? '')).join('\n');
    return '';
};
/**
 * ★ 跨 run 历史工具结果衰减：保留最近 KEEP_RECENT_UNITS 个对话单元的 tool 结果全文，更早的（跨 run 旧 tool）
 *  content 截断到 BOUNDARY_TOOL_KEEP_CHARS + 折叠提示。旧 tool 的结论早已被后续 assistant 消化进文本/方案，
 *  原文无需跨 run 完整保留——砍掉跨 run 重复背负的只读检索体积（grep/read 输出），零 LLM 开销、不破坏配对。
 *  按对话单元边界切分，永不切断 tool_calls↔tool 配对；仅衰减 tool content 长度，assistant 文本/方案不动。
 *  只作用于内存视图，不改写 transcript。导出供 truncate.ensureFitsWindow 复用（压缩前免费衰减，2026-09-15）。
 */
/** ★ 防劈代理对切头（2026-11-13 事故）：UTF-16 码元切点落在增补平面字符（emoji 等）的代理对中间
 *  会产出孤立高代理 → JSON.stringify 成 \udXXX → DeepSeek 解析器 400（措辞误导为
 *  "unexpected end of hex escape"，实为不配对代理转义），会话每次装载必死。切点前一位是高代理时回退一位。 */
export const sliceHeadNoSplit = (s: string, keep: number): string => {
    if (keep >= s.length) return s;
    let end = keep;
    const prev = s.charCodeAt(end - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) end -= 1;
    return s.slice(0, end);
};
/** 防劈代理对切尾（同上）：tail 起点若落在代理对中间会产出孤立低代理，起点是低代理时前进一位。 */
export const sliceTailNoSplit = (s: string, keep: number): string => {
    if (keep >= s.length) return s;
    let start = s.length - keep;
    const first = s.charCodeAt(start);
    if (first >= 0xdc00 && first <= 0xdfff) start += 1;
    return s.slice(start);
};

export const decayOldToolResults = (msgs: Msg[], opts?: HandoffKeepOptions): Msg[] => {
    const units = groupUnits(msgs); // assistant(tool_calls)+紧跟 tool = 不可分割单元
    const cutoffUnitIdx = Math.max(0, units.length - appConfig.KEEP_RECENT_UNITS);
    if (cutoffUnitIdx === 0) return msgs; // 全部落在保留区，无需衰减
    // 标记「保留区之前」单元里的 tool_call_id 与老图持有者（按单元边界，配对完整）
    const decayIds = new Set<string>();
    let hasOldImage = false;
    for (let u = 0; u < cutoffUnitIdx; u++) {
        for (const m of units[u]) {
            const mm = m as any;
            if (mm.role === 'tool' && typeof mm.tool_call_id === 'string') decayIds.add(mm.tool_call_id);
            // ★ 多模态：老单元的 image part 也属衰减对象（跨 run 每轮重发整段 base64 是纯浪费）
            if (hasImagePart((m as any).content)) hasOldImage = true;
        }
    }
    if (decayIds.size === 0 && !hasOldImage) return msgs;
    const keep = appConfig.BOUNDARY_TOOL_KEEP_CHARS;
    // ★ 衰减归属判定：按单元收敛出的消息引用集合（保留区之外），避免误伤最新 KEEP_RECENT_UNITS 区
    const oldRefs = new Set<any>();
    for (let u = 0; u < cutoffUnitIdx; u++) for (const m of units[u]) oldRefs.add(m);
    // ★ 交接保留（见文件头）：触发面成立时，方案点名的文件 / 最近读过的文件不折叠。
    //   总开关关着、opts 缺省或两个触发面都不成立 → 空集，下方行为与改造前逐字节一致。
    const keepOn = !!opts && appConfig.handoffKeep && (opts.planFace || !!opts.citedPaths?.length || !!opts.restrictTo?.size);
    const keepPick: KeepPick = keepOn
        ? pickHandoffKeepIds(units, cutoffUnitIdx, { ...opts!, citedPaths: opts!.citedPaths || [] }, keepBudgetOf(opts!.keepTotalChars ?? planKeepBudget().total))
        : { ids: new Set<string>(), excerpts: new Map<string, string>() };
    const keepFullIds = keepPick.ids;
    return msgs.map((m) => {
        if (!oldRefs.has(m)) return m;
        const mm = m as any;
        if (mm.role === 'tool' && decayIds.has(mm.tool_call_id) && typeof mm.content === 'string' && mm.content.length > keep) {
            if (keepFullIds.has(mm.tool_call_id)) {   // 交接保留选中的结果：原样保留（整份太大、按方案行区间截了摘录的换成摘录）
                const excerpt = keepPick.excerpts.get(mm.tool_call_id);
                return excerpt ? { ...mm, content: excerpt } as Msg : m;
            }
            // ★ 折叠头走防劈代理对切法（见 sliceHeadNoSplit 注释，2026-11-13 事故）
            const head = sliceHeadNoSplit(mm.content, keep);
            // ★ 提示与摘要槽头部引导（truncate.ts）同口径：先 recall 检索、with_full 取存档原文，
            //   均无果再重跑工具——只说「重新调用工具」会诱导模型白白重跑昂贵调用。
            //   tool_call_id 本消息自带，with_full 有确切值可传（未存档时 recall 会明确回报「未曾触发截断」）。
            return { ...mm, content: `${head}\n\n[… 历史工具输出已折叠（共 ${mm.content.length} 字符）：细节先用 recall 工具按关键词检索本会话历史（原文若曾截断存档，recall 传 with_full="${mm.tool_call_id}" 可取回全文），无果再重新调用工具 …]` } as Msg;
        }
        // ★ 多模态折叠：老单元的贴图消息 image part → 占位文本（内存视图，transcript 原件不动）
        return replaceImageParts(mm, '[历史图片已折叠：原图仍在会话归档中，如需再次查看请重新提供该图片]') as Msg;
    });
};
/** vision 关闭时重建视图的图片占位文案：与入站降级/400 自学习降级共用全局常量（contentParts.ts）。 */

/**
 * ★ 多模态重建闸门：vision 关闭时，transcript 里已落盘的 parts 数组（含 decay 未覆盖的
 *  保留区近图）一律折叠回纯 string——否则 image_url parts 直发非 vision 端点 → API 400，
 *  贴图会话续跑每轮必死（parts 永久留在 transcript，每轮重建都会带出）。
 *  与 chatProcessing 入站闸门（只管本轮新输入）互补：本闸门管「历史里已落盘的 parts」。
 *  内存视图操作（transcript 原件不动）；无数组消息零开销直通；vision 开启时整体直通。
 *  判定按「本轮生效模型」（modelId 覆盖 || env 显式 || 全局 MODEL_NAME 自动推断）——会话中途
 *  换模型（vision-exp ↔ flash）下一轮立即按新模型能力重建，无需重启。
 *  ★ #27 借眼睛互斥取舍（卡 B）：两态互斥，永不重复送——
 *   - 生效模型看不了图：折叠全部 parts（collapseToText；已带转述 part 的消息转述文本天然进拼接、
 *     不追加 imageNote 占位）→ 盲模型拿到「文字版」；
 *   - 生效模型能看图：保留图片、抠掉带 ⟦DSC:VISION_RELAY⟧ 前缀的 text part（模型能亲眼看，
 *     转述是冗余还占 token）。
 *   存量消息（无转述 part）两条路都与改造前逐字节一致。
 */
const enforceVisionGate = (msgs: Msg[], modelId?: string): Msg[] => isVisionEnabled(modelId)
    ? msgs.map(stripRelayParts)   // vision 开：保图抠转述（互斥另一半；无转述零变化直通）
    : msgs.map((m) => collapseToText(m, VISION_DEGRADE_NOTE) as Msg);   // vision 关：折叠（转述保留）

/**
 * 跨会话构建发给模型的上下文视图：
 * - 输出布局 [system, 摘要槽, ...active, user]，与 runAgent.ensureSummarySlot 一致
 * - modelId：本轮生效模型名（chatProcessing 传宿主 /model 覆盖、subagent 传 manifest.model，
 *   缺省回退全局 MODEL_NAME）——vision 重建闸门与实际发请求的模型（opts.model ?? MODEL_NAME）同源。
 * 必须在 appendMessage(本次user) 之前调用，否则本次 user 被重复读入。
 * currentUserMsg 传 null = 不附加本轮消息（手动压缩 compactSessionNow 用：只压既有历史）。
 * windowTokens：本轮生效的工作窗口（宿主覆写 / eval 旋钮优先）——交接保留的额度随它走；不传按模型解析。
 */
export const buildContextMessages = async (sessionId: string, currentUserMsg: Msg | null, systemPrompt: string, modelId?: string, windowTokens?: number) => {
    await ensureVisionCacheLoaded();   // vision 判定（enforceVisionGate）前关掉能力缓存启动竞态窗口
    const lines = await readTranscriptLines(sessionId);
    const store = await getRollingState(sessionId);
    // ★ 恢复层接线（事件日志化）：开关开（或既存文件已含事件行——中途关开关的会话仍按事件恢复）→
    //   事件确认档（recoverSession 含 run.abandoned 幂等补写 = 契约允许的一次有界写）；
    //   开关关且无事件行 → 纯内存启发式（= 改造前行为，零碰盘副作用）。
    const eventAware = appConfig.transcriptEvents || lines.some(isEventLine);
    const recovery: Pick<RecoveryReport, 'interruption' | 'compaction'> = eventAware
        // ★ 传入已读好的 lines/store：recoverSession 不再二次 readTranscriptLines + getRollingState
        //   （同一 turn 内重复碰盘是纯浪费；crashed 补写只 append 新行，快照语义一致，见 recovery.ts 注释）
        ? await recoverSession(sessionId, {
            lines,
            state: { archivedMessageCount: store.archivedMessageCount, rollingSummary: store.rollingSummary },
        })
        : {
            interruption: { kind: 'legacy' },
            compaction: { archivedMessageCount: store.archivedMessageCount, rollingSummary: store.rollingSummary, desync: 'legacy' },
        };
    const all = lines.filter((l) => !isEventLine(l)).map(cleanMsg); // 事件行不进 LLM 上下文
    const result: Msg[] = [
        { role: 'system', content: systemPrompt }, // 存储系统提示词
        { role: 'system', content: recovery.compaction.rollingSummary }, // 后续存储摘要使用
    ] // 压缩后最终消息组
    const archivedMessageCount = recovery.compaction.archivedMessageCount // reconcile 裁决后仍以 state 为准（slice 执行闸门）
    const messageAll = all.slice(archivedMessageCount)
    if (messageAll.length === 0) {
        if (currentUserMsg) result.push(currentUserMsg)
        return enforceVisionGate(result, modelId)
    }
    // ★ 先 slice 后 repair（顺序不可换）：孤儿占位行会插入消息流，若先修后切会移位归档计数基准。
    //   confirmedUnclosed 由事件判定升级档位：事件确认未闭合 → 占位文案区分（成因不指认，D1）；
    //   legacy/闭合 → 与改造前文案一致。
    //   repair 后再入 decayOldToolResults 衰减（assistant 文本/方案不衰减，仅旧 tool content 截断）。
    const repair = repairOrphanToolCalls(messageAll, recovery.interruption.kind === 'crashed')
    // ★ 交接保留（见文件头「方案→实现交接保留」）：触发面成立（任务仍是执行已批准方案 / 上一个 run 纯调研后简短跟进）时，
    //   该带的文件读取交给衰减器不折叠；额度随本轮工作窗口走。触发面不成立 → 不传选项，衰减与改造前逐字节一致。
    const handoff = pickHandoffKeep(currentUserMsg, recovery.compaction.rollingSummary, repair.msgs, lastRunMessages(lines));
    result.push(...decayOldToolResults(repair.msgs, handoff
        ? { ...handoff, keepTotalChars: planKeepBudget(windowTokens ?? resolveModelWindow(modelId)).total }
        : undefined));
    if (currentUserMsg) result.push(currentUserMsg);
    return enforceVisionGate(result, modelId);
}
/** 上一个 run 的消息：转录里最后一个 run.start 事件之后的消息行（本函数在追加本次 user 之前调用，所以最后一个
 *  run.start 属于上一个 run）。没有事件行（旧会话 / 事件关闭）→ 空数组（触发面二不成立，行为同改造前）。 */
const lastRunMessages = (lines: any[]): Msg[] => {
    let start = -1;
    for (let i = lines.length - 1; i >= 0; i--) if (lines[i]?.dscEvent === 'run.start') { start = i; break; }
    return start < 0 ? [] : lines.slice(start + 1).filter((l) => !isEventLine(l)).map(cleanMsg);
};
