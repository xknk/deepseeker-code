/**
 * @file session/writeLedger.ts
 * @description 写入账本（卡 2，2026-12-29 蚂蚁 DS 漂移治理）：本会话「实际成功写入过哪些文件」的
 *  代码侧事实源。写工具（edit_file/write_file/create_file/notebook_edit）每次成功回执追加一行到
 *  会话目录 sidecar <会话目录>/<sid>.jsonl.writes.jsonl（照 <sid>.jsonl.spawn.json 先例——追加式、
 *  不重写 state.json）；主循环压缩时把主 sid + 子代理 sidecar（<主sid>__sub__*.writes.jsonl，
 *  同会话目录、来源以 d 字段标注）汇总渲染进摘要槽 ⟦DSC:LEDGER⟧ 段——摘要模型合成检查点时
 *  「已完成」的建/改文件项以此为准，进度不再由摘要模型自述（12-28 检查点凭空写「[x] 新建
 *  craft-item-config/」而该 run 零写工具的事故治理）。
 *  安全边界：只记「成功回执」这一代码侧事实与路径字符串，不记内容——无脱敏面；append-only
 *  不覆盖；读写失败一律告警降级，绝不阻断主流程。
 */
import fs from "fs/promises";
import path from "path";
import { getSessionsDirPath, getTranscriptPath } from "./store.ts";
import { assertSafeSessionId } from "@/common/index.ts";

/** 记账的写工具白名单（与工具注册表 name 严格对齐；todo_write 等非文件写入不记）。 */
export const WRITE_LEDGER_TOOLS = new Set(["edit_file", "write_file", "create_file", "notebook_edit"]);

/** 单条账目：p=路径（工具 args.path 原样）、t=回执时刻、d=depth（0=主循环，>0=子代理——渲染时标注来源）。 */
type LedgerEntry = { p: string; t: string; d: number };

const writesPathOf = (sessionId: string): string => `${getTranscriptPath(sessionId)}.writes.jsonl`;

/** 列表上限：超过 40 个文件只列最近 40 个，其余注明条数（防巨型会话账本侵蚀槽空间）。 */
export const LEDGER_MAX_FILES = 40;

/** 账本段正文头部（渲染单点；槽装配侧 truncate.ts 只拼标记行 + 本正文）。 */
export const LEDGER_HEADER_TEXT =
    '写入账本（系统代码从工具成功回执记录，非模型自述；口径=截至本次压缩）——检查点「已完成」里的建/改文件项必须以此为准：本段没有的文件就是本会话没创建或修改过的。';

// —— 追加侧：进程内 pending 队列（onToolOutcome 是同步回调，落盘 fire-and-forget）——
// 读取侧（renderLedgerText）先 flush 再读，消除「同轮刚写就压缩」的竞态；上限只防异常膨胀。
const pendingWrites: Promise<void>[] = [];
const ensuredLedgerDirs = new Set<string>();

/**
 * 记一次成功写入（追加一行；调用方 runAgent 的 onToolOutcome）。空路径不记（防御性）。
 * 失败仅告警——账本是辅助事实源，绝不阻断工具链。
 */
export const appendWriteLedger = (sessionId: string, filePath: string, depth: number): void => {
    const p = String(filePath ?? '').trim();
    if (!p) return;
    const line = JSON.stringify({ p, t: new Date().toISOString(), d: depth }) + '\n';
    const job = (async () => {
        const dir = getSessionsDirPath(sessionId);
        if (!ensuredLedgerDirs.has(dir)) {
            await fs.mkdir(dir, { recursive: true });
            ensuredLedgerDirs.add(dir);
        }
        await fs.appendFile(writesPathOf(sessionId), line, 'utf-8');
    })().catch((e) => console.warn('⚠️ [ledger] 写入账本追加失败（忽略）:', e instanceof Error ? e.message : e));
    pendingWrites.push(job);
    if (pendingWrites.length > 128) pendingWrites.splice(0, pendingWrites.length - 128);
};

/** 等待全部在途追加落盘（读取前的竞态收口；测试也用）。 */
export const flushPendingLedgerWrites = async (): Promise<void> => {
    if (pendingWrites.length === 0) return;
    const ps = pendingWrites.splice(0, pendingWrites.length);
    await Promise.allSettled(ps);
};

/** 读单个账本 sidecar（JSONL，逐行宽容解析；文件不存在 → 空）。 */
const readLedgerFile = async (file: string): Promise<LedgerEntry[]> => {
    let raw: string;
    try { raw = await fs.readFile(file, 'utf-8'); } catch { return []; }
    const out: LedgerEntry[] = [];
    for (const line of raw.split('\n')) {
        const s = line.trim();
        if (!s) continue;
        try {
            const o = JSON.parse(s);
            if (o && typeof o.p === 'string' && o.p) out.push({ p: o.p, t: typeof o.t === 'string' ? o.t : '', d: Number(o.d) || 0 });
        } catch { /* 半行/脏行跳过 */ }
    }
    return out;
};

/**
 * 汇总读取：主 run 读自己；主循环（非 __sub__ sid）额外收编同会话目录下全部子代理 sidecar
 * （<主sid>__sub__*.jsonl.writes.jsonl——getFileName 把子代理归并到父目录，readdir 前缀匹配即可，
 * 含孙代理）。子代理条目以 d>0 标注来源。
 */
export const readWriteLedgerEntries = async (sessionId: string): Promise<LedgerEntry[]> => {
    assertSafeSessionId(sessionId);
    await flushPendingLedgerWrites();
    const entries = await readLedgerFile(writesPathOf(sessionId));
    if (sessionId.includes('__sub__')) return entries;
    const dir = getSessionsDirPath(sessionId);
    let names: string[];
    try { names = await fs.readdir(dir); } catch { return entries; }
    const prefix = `${sessionId}__sub__`;
    const suffix = '.jsonl.writes.jsonl';
    const out = [...entries];
    for (const name of names) {
        if (!name.startsWith(prefix) || !name.endsWith(suffix)) continue;
        out.push(...await readLedgerFile(path.join(dir, name)));
    }
    return out;
};

/** 展示路径：反斜杠归一为正斜杠；cwd 前缀（大小写不敏感）剥为相对路径。 */
const displayPathOf = (p: string, cwd?: string): string => {
    let s = p.replace(/\\/g, '/');
    if (cwd) {
        const c = `${cwd.replace(/\\/g, '/').replace(/\/+$/, '')}/`;
        if (s.toLowerCase().startsWith(c.toLowerCase())) s = s.slice(c.length);
    }
    return s;
};

/**
 * 渲染账本段正文（不含 ⟦DSC:LEDGER⟧ 标记行——装配侧统一拼）。零写入给显式「0 次」文案
 * （12-28 教训：账本缺席时摘要模型只能自述进度，零写入会话最容易被虚构「已完成」）。
 */
export const renderLedgerText = async (sessionId: string, cwd?: string): Promise<string> => {
    const entries = await readWriteLedgerEntries(sessionId);
    if (entries.length === 0) {
        return `${LEDGER_HEADER_TEXT}截至本次压缩，累计成功写入 0 次：本会话尚未创建或修改任何文件。`;
    }
    // 按（来源, 路径）聚合：次数累加、取最后回执时刻；最近写入在前（同刻退化保序）。
    const agg = new Map<string, { p: string; sub: boolean; count: number; lastT: string }>();
    for (const e of entries) {
        const sub = e.d > 0;
        const k = `${sub ? 1 : 0}|${e.p}`;
        const prev = agg.get(k);
        if (prev) { prev.count += 1; if (e.t > prev.lastT) prev.lastT = e.t; }
        else agg.set(k, { p: e.p, sub, count: 1, lastT: e.t });
    }
    const all = [...agg.values()].sort((a, b) => (a.lastT < b.lastT ? 1 : a.lastT > b.lastT ? -1 : 0));
    const totalWrites = all.reduce((s, x) => s + x.count, 0);
    const shown = all.slice(0, LEDGER_MAX_FILES);
    const lines = shown.map((x) => `- ${displayPathOf(x.p, cwd)} ×${x.count}${x.sub ? '（子代理）' : ''}`);
    const omitted = all.length - shown.length;
    if (omitted > 0) lines.push(`（另有 ${omitted} 个更早的文件未列出）`);
    return `${LEDGER_HEADER_TEXT}截至本次压缩，累计成功写入 ${totalWrites} 次，涉及 ${all.length} 个文件（最近写入在前）：\n${lines.join('\n')}`;
};
