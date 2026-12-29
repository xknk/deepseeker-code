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
import { hasImagePart, replaceImageParts, isVisionEnabled, collapseToText, VISION_DEGRADE_NOTE } from "./contentParts.ts";
import { readTranscriptLines, isEventLine } from "./transcript.ts";
import { getRollingState } from "./store.ts";
import { appConfig } from "@/config/index.ts";
import { ensureVisionCacheLoaded } from "@/llm/visionCapability.ts";
import { recoverSession, repairOrphanToolCalls, RecoveryReport } from "./recovery.ts";

// ==================== 方案→实现交接保留（2026-12-29 调研阶段收敛治理补遗）====================
// ★ 病理（真实任务复测，lg-wms-admin 备件报表）：方案批准进入实现 run 时，上面的跨 run 衰减把调研读过的原文
//   全部截成 500 字——而方案是按「参考 xxx.vue 的写法」「字段见接口文档」引用这些文件的，实现阶段要照着写
//   就只能重读（实测首写前 17 轮里 14 次是在重读调研已读过、且方案点名的文件）。
// ★ 规则：本次 user 消息是「已批准方案」时，方案里点名的每个文件，调研阶段读到的**最完整的一份**工具结果
//   不折叠（同文件的其余分片照常衰减——同一文件常被分多片读，全留会白白占窗口）。
// ★ 大文件例外（2026-12-29 第二次真实复测补）：点名文件最长的一片都超过单份帽（调研只能分片读）时，原规则
//   「只取最长一份」会让整个文件一片都不留——原型 html 分 7 片读、最长 31,830 字符超帽 → 实现阶段重读方案引用的
//   三个行区间。改为：最近读取优先逐片带（方案引用的行区间多半是调研末尾反复读的那几段），每片 ≤ 单份帽、
//   合计 ≤ 每文件预算，装不下即止。
//   逐份 / 每文件 / 总量三帽防撑爆。
//   实现阶段反正要把这些内容读进上下文（重读后同样一直带着），预先带上不增加稳态负担，只省掉「先丢再捡」
//   的一来一回。非「已批准方案」的 run 行为逐字节不变。只作用于内存视图，不改写 transcript。
/** 已批准方案实现轮 prompt 的前缀（两宿主拼法逐字相同，core 测试钉住）；agentNudges / truncate 同源取用。 */
const APPROVED_PLAN_PREFIX_RE = /^（用户已批准以下方案/;
/** 首条指令是否为「已批准方案」实现轮 prompt。 */
export const isApprovedPlanDirective = (text: unknown): boolean => APPROVED_PLAN_PREFIX_RE.test(String(text ?? ''));
/** 方案点名文件的单份保留帽（字符）：一片超过它就读不进来（大文件按分片带，见 PLAN_CITED_KEEP_PER_FILE_CHARS）。 */
export const PLAN_CITED_KEEP_PER_RESULT_CHARS = 24_000;
/** 大文件（最长一片超单份帽）的分片预算（字符）：最近读取优先逐片占，装不下即止。
 *  与单份帽同值——一个点名文件最多带相当于「一份完整读取」的量。 */
export const PLAN_CITED_KEEP_PER_FILE_CHARS = 24_000;
/** 方案点名文件的保留总量帽（字符）：按文件首次出现顺序占用，帽满后的文件走常规衰减。
 *  96000 → 128000（2026-12-29 第二次真实复测实需）：9 个点名文件已占 8.2 万字符，大文件分片再占约 2 万；
 *  原 9.6 万会把排在后面的点名文件挤掉（当次被挤的是 axios 拦截器 index.ts，模型实现时仍要重读）。 */
export const PLAN_CITED_KEEP_TOTAL_CHARS = 128_000;
/** 方案里出现的带扩展名文件路径（路径必须含分隔符——裸文件名如 `index.vue` 指向不明，不作为保留依据）。 */
const CITED_PATH_RE = /(?=[A-Za-z0-9_@.\-\/\\\u4e00-\u9fa5()]*[\/\\])[A-Za-z0-9_@.\-\/\\\u4e00-\u9fa5()]+?\.(?:vue|ts|tsx|js|jsx|mjs|cjs|md|html?|csv|xlsx|xls|json|ya?ml|scss|less|css|py|java|xml|txt|sh|sql)(?![A-Za-z0-9_])/g;
/** 路径归一（比对键）：去 shell 转义括号、反斜杠转正斜杠、去 `./` 前缀、小写。 */
export const normFileKey = (p: unknown): string => {
    let n = String(p ?? '').trim().replace(/\\([()[\]])/g, '$1').replace(/\\/g, '/').replace(/^\.\//, '');
    return n.toLowerCase();
};
/** 从已批准方案原文里抽出去重后的点名文件路径（归一键）。 */
export const extractCitedPaths = (text: unknown): string[] => {
    const out: string[] = [];
    for (const raw of String(text ?? '').match(CITED_PATH_RE) || []) {
        const key = normFileKey(raw.replace(/^[\]\)`(,\s]+/, ''));
        if (key.includes('/') && !out.includes(key)) out.push(key);
    }
    return out;
};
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
/** 交接保留的点名路径：当前任务是「执行一份已批准方案」才给——本次 user 消息是批准方案，或摘要槽任务锚里仍是
 *  批准方案（实现中途「继续」/ 被上限停下后续跑的形态）。否则空数组=行为不变。 */
export const pickHandoffCitedPaths = (currentUserMsg: Msg | null | undefined, slot: unknown): string[] => {
    const cur = userTextOf(currentUserMsg);
    if (isApprovedPlanDirective(cur)) return extractCitedPaths(cur);
    const anchor = taskAnchorText(slot);
    if (isApprovedPlanDirective(anchor)) return extractCitedPaths(anchor);
    return [];
};
/** 选出不折叠的 tool_call_id：被方案点名的每个文件取旧单元里最长的一份，逐份/每文件/总量三帽，按文件首次出现
 *  顺序占帽；最长一份超单份帽的大文件按最近读取优先带多片（见文件头「大文件例外」）。
 *  会话里被写过的文件不保留（其内容以磁盘为准，照旧重读）。 */
const pickPlanCitedKeepIds = (units: Msg[][], cutoffUnitIdx: number, citedPaths: string[]): Set<string> => {
    const lenOf = new Map<string, number>();
    const written = new Set<string>();
    for (let u = 0; u < units.length; u++) for (const m of units[u]) {
        const mm = m as any;
        if (mm.role === 'tool' && typeof mm.tool_call_id === 'string') lenOf.set(mm.tool_call_id, typeof mm.content === 'string' ? mm.content.length : 0);
        const calls: any[] = mm?.tool_calls;
        if (!Array.isArray(calls)) continue;
        for (const tc of calls) {
            if (!WRITE_FILE_TOOLS.has(tc?.function?.name)) continue;
            let args: any = {};
            try { args = JSON.parse(tc?.function?.arguments || '{}'); } catch { /* 坏参按空参 */ }
            const file = normFileKey(args.path);
            if (file) written.add(file);
        }
    }
    const isCited = (file: string): boolean => citedPaths.some(c => file.endsWith(c) || c.endsWith(file));
    // 点名文件 → 该文件在旧单元里的各次读取（时间顺序）。range = read_file 的起止行（去重用；命令/搜索结果没有）
    type Read = { id: string; len: number; u: number; k: number; range: [number, number] | null };
    const reads = new Map<string, Read[]>();   // Map 保插入序=文件首次出现顺序
    for (let u = 0; u < cutoffUnitIdx; u++) for (const m of units[u]) {
        const calls: any[] = (m as any)?.tool_calls;
        if (!Array.isArray(calls)) continue;
        for (let k = 0; k < calls.length; k++) {
            const tc = calls[k];
            let args: any = {};
            try { args = JSON.parse(tc?.function?.arguments || '{}'); } catch { /* 坏参按空参 */ }
            const file = toolCallFileKey(tc?.function?.name, args);
            if (!file || !isCited(file) || written.has(file)) continue;
            const start = Number(args.start_line), end = Number(args.end_line);
            const range: Read['range'] = Number.isFinite(start) && start > 0 ? [start, Number.isFinite(end) && end >= start ? end : start] : null;
            const list = reads.get(file);
            const read: Read = { id: tc.id, len: lenOf.get(tc?.id) || 0, u, k, range };
            if (list) list.push(read); else reads.set(file, [read]);
        }
    }
    const ids = new Set<string>();
    let total = 0;
    for (const [, list] of reads) {
        const longest = Math.max(0, ...list.map(r => r.len));
        if (longest <= 0) continue;
        if (longest <= PLAN_CITED_KEEP_PER_RESULT_CHARS) {
            // 常态：最长的一份在单份帽内 → 只留它（同文件其余分片照常衰减）
            if (total + longest > PLAN_CITED_KEEP_TOTAL_CHARS) continue;
            total += longest;
            ids.add(list.find(r => r.len === longest)!.id);
            continue;
        }
        // 大文件：最近读取优先逐片带（同一单元内按发出顺序），每片 ≤ 单份帽、合计 ≤ 每文件预算、与大伙共用总量帽。
        // 与已选分片同行区间的重复读取不重复带（同一区间常在任务段与调研段各读一遍）。
        const ordered = [...list].sort((a, b) => b.u - a.u || a.k - b.k);
        const covered: [number, number][] = [];
        let used = 0;
        for (const r of ordered) {
            if (r.len <= 0 || r.len > PLAN_CITED_KEEP_PER_RESULT_CHARS) continue;
            if (r.range && covered.some(([s, e]) => r.range![0] >= s && r.range![1] <= e)) continue;
            if (used + r.len > PLAN_CITED_KEEP_PER_FILE_CHARS || total + used + r.len > PLAN_CITED_KEEP_TOTAL_CHARS) break;
            used += r.len;
            ids.add(r.id);
            if (r.range) covered.push(r.range);
        }
        total += used;
    }
    return ids;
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

export const decayOldToolResults = (msgs: Msg[], opts?: { citedPaths?: string[] }): Msg[] => {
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
    // ★ 方案→实现交接保留：被已批准方案点名的文件各留最长的一份（见文件头「方案→实现交接保留」）。
    //   keep 缺省 / 无点名路径 → 空集，下方行为与改造前逐字节一致。
    const keepFullIds = opts?.citedPaths?.length ? pickPlanCitedKeepIds(units, cutoffUnitIdx, opts.citedPaths) : new Set<string>();
    return msgs.map((m) => {
        if (!oldRefs.has(m)) return m;
        const mm = m as any;
        if (mm.role === 'tool' && decayIds.has(mm.tool_call_id) && typeof mm.content === 'string' && mm.content.length > keep) {
            if (keepFullIds.has(mm.tool_call_id)) return m;   // 方案点名文件的最完整一份：原样保留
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
 */
const enforceVisionGate = (msgs: Msg[], modelId?: string): Msg[] => isVisionEnabled(modelId)
    ? msgs
    : msgs.map((m) => collapseToText(m, VISION_DEGRADE_NOTE) as Msg);

/**
 * 跨会话构建发给模型的上下文视图：
 * - 输出布局 [system, 摘要槽, ...active, user]，与 runAgent.ensureSummarySlot 一致
 * - modelId：本轮生效模型名（chatProcessing 传宿主 /model 覆盖、subagent 传 manifest.model，
 *   缺省回退全局 MODEL_NAME）——vision 重建闸门与实际发请求的模型（opts.model ?? MODEL_NAME）同源。
 * 必须在 appendMessage(本次user) 之前调用，否则本次 user 被重复读入。
 * currentUserMsg 传 null = 不附加本轮消息（手动压缩 compactSessionNow 用：只压既有历史）。
 */
export const buildContextMessages = async (sessionId: string, currentUserMsg: Msg | null, systemPrompt: string, modelId?: string) => {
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
    // ★ 方案→实现交接保留（见文件头）：当前任务是「执行一份已批准方案」时（本次 user 消息是批准方案，或摘要槽
    //   任务锚里仍是批准方案——实现中途「继续」/ 续跑的形态），方案点名的文件路径交给衰减器，各留最长的一份不折叠。
    //   非此任务形态 citedPaths 为空，衰减行为与改造前逐字节一致。
    const citedPaths = pickHandoffCitedPaths(currentUserMsg, recovery.compaction.rollingSummary);
    result.push(...decayOldToolResults(repair.msgs, citedPaths.length ? { citedPaths } : undefined));
    if (currentUserMsg) result.push(currentUserMsg);
    return enforceVisionGate(result, modelId);
}
