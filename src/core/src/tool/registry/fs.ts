/**
 * @file tool/registry/fs.ts
 * @description 文件系统类工具集，覆盖读写删查全流程：
 *  read_file（分片读，带行号）、list_dir（带 gitignore 过滤的目录树）、
 *  edit_file（唯一性局部替换）、create_file（新建，拒覆盖）、
 *  delete_path（DANGER 递归删除）、write_file（全量覆盖写）。
 *  所有路径经 resolveSafePath 校验，防止工作区越界 / 软链接逃逸。
 */
import fs from "fs/promises";
import type * as ts from "typescript";   // P0-1：type-only——esbuild 编译期剥离，运行时不 resolve（CLI 不发布 typescript）
import path from "path";
import { toolFailure, CustomTool, ToolSafetyLevel, ToolExecuteResult, ToolContext } from "../type.ts";
// typescript 模块惰性加载（view_symbol_outline 的 AST + 代码导航/诊断的 LanguageService 共用）已收敛到 tsHost，
//   本文件不再持私有副本。CLI 经 esbuild 打包且不发布 typescript，顶层静态 import 会让 npm 全局安装后启动即崩；
//   type-only import（上方）保留类型注解；运行时按需加载，缺失则 view_symbol_outline 降级提示。
import { getTs, checkSupportedSourceExt } from "../tsHost.ts";
import {
    getActiveWorkspaceRoot,
    resolveSafePath,
    resolveReadablePath,
    assertWithinWorkspace,
    initializeWorkspaceIgnore,
    checkIsPathIgnored
} from "../guard.ts";
import { isVisionEnabled, MAX_IMAGE_BYTES } from "@/session/contentParts.ts";
import { fsT } from "./strings/fsStrings.ts";   // ★ #15 屏显串双语（2026-12-03）：结果/审批串查词表，schema description 保持模型面中文
import { visionT } from "./strings/visionStrings.ts";   // ★ #27 借眼睛：read_image 转述结果/失败双语串
import { resolveVisionRelayModel, isVisionRelayEnabled, isSessionRelayBlocked, noteRelayFailure, noteRelaySuccess, relayImage } from "@/agent/visionRelay.ts";
import { emitTrace } from "@/observability/trace.ts";
import { isSensitivePath } from "../sensitivePaths.ts";
import { renameWithRetry } from "@/common/fsRetry.ts";
import { maskSecretsInContent } from "../privacyMask.ts";

/** read_image 支持的扩展名 → MIME 映射（OpenAI image_url dataURL 用） */
const IMAGE_MIME_BY_EXT: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
};
import { createReadStream } from "fs";
import * as readline from "readline"
import { Stats } from "fs";

/**
 * 读保护敏感文件判定：密钥 / 凭证 / 私钥类文件，即便未被 .gitignore 收录也拒绝明文读取。
 * 原因：read_file 是 SAFE 免审批工具，内容会原样回灌云端模型上下文——
 *   prompt injection（被 web_fetch 抓取的恶意页面诱导）或模型猜路径即可读走密钥。
 * 与 undo/backup.ts 的 isSensitivePath 同源，此处聚焦"读取"语义。
 *
 * ★ 入参改为【已解析的绝对路径】（resolveReadablePath 产物）：read 系工具已放行 `..`/绝对路径跨界读，
 *   相对活动根的 rel 对工作区外文件会带 `..` 前缀甚至跨盘符绝对路径——直接对物理路径串做正则更稳。
 *   随放行跨界新增无扩展名凭证（AWS ~/.aws/credentials）/ .netrc / .htpasswd：旧围栏在时这些在工作区外碰不到，
 *   现在能被 agent 显式读到，须补拦。
 * ★ A1（评审修复施工单 2026-11-23）：模式数组迁往 tool/sensitivePaths.ts 单一出处（命令通道共用同一份，
 *   并补齐 .envrc / .git-credentials / .pgpass / .docker/.kube/.config(gh|gcloud) 与敏感目录条目），
 *   本处仅保留读保护语义的委托调用。
 */
const isSensitiveReadTarget = (resolvedPath: string): boolean => isSensitivePath(resolvedPath);

/**
 * 剥离 read_file 输出的「<行号>: 」前缀（如 "   123: code" → "code"）。
 * read_file 会给每行加 5 位右对齐行号 + ": "（见其 execute），模型构造 old_str 时若整段照抄会带上该前缀，
 * 导致 edit_file 精确匹配失败。此处仅当 old_str 的【所有非空行】都匹配 /^\s*\d+:\s?/ 时才剥离——
 * 这是"整段照抄 read_file"的强信号；只要有任一行不匹配即原样返回（保守，避免误伤合法的「数字:」内容）。
 */
const stripReadFileLineNumbers = (s: string): string => {
    const lines = s.split("\n");
    const nonEmpty = lines.filter(l => l.length > 0);
    if (nonEmpty.length === 0) return s;
    const re = /^\s*\d+:\s?/;
    if (!nonEmpty.every(l => re.test(l))) return s;
    return lines.map(l => (l.length === 0 ? l : l.replace(re, ""))).join("\n");
};

// 内容级脱敏已迁至 tool/privacyMask.ts（零依赖独立模块，命令类工具同用）；本文件自用走 import。

/** 原子写临时路径：absPath + 时间戳 + 随机段（防同目录同毫秒并发碰撞）。create_file / write_file / notebook_edit 共用。 */
export const makeTmpPath = (absPath: string): string =>
    `${absPath}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.tmp`;

/**
 * 原子写临时文件命名指纹：`.<时间戳>.<随机段>.tmp`。makeTmpPath 生成、本处清扫消费，共用同一正则——
 * 仅认这个结构，绝不盲删用户正经的 `*.tmp`（误删风险收敛到「文件名恰好是 xxx.1690000000.a3f2k.tmp」这种天文小概率）。
 */
const ATOMIC_TMP_RE = /\.\d+\.[a-z0-9]{1,12}\.tmp$/i;

/**
 * 启动清扫：删除工作区内泄漏的原子写临时文件（makeTmpPath 产物）。
 * 正常成功路径被 rename 消费、抛错路径被 finally/unlink 回收；唯有「硬中断」（进程被杀 / 超时熔断 / 断电）
 * 停在 writeFile(tmp) 与 rename(tmp→target) 之间时会永久泄漏——会话启动扫一次即可根治「项目里攒一堆 .tmp」。
 *
 * - 仅删指纹匹配（ATOMIC_TMP_RE）且 mtime 早于 staleSeconds 的文件：避开启动瞬间理论上的在途写入。
 * - 跳过重型目录（node_modules/.git 等）防止深树慢扫；其余递归。
 * - 永不抛错（catch 吞掉）、fire-and-forget 调用方不阻塞会话启动。返回删除条数（仅供 trace/调试）。
 */
export const sweepStaleAtomicTmp = async (root?: string, staleSeconds = 60): Promise<number> => {
    const wsRoot = root ?? getActiveWorkspaceRoot();
    const skipDirs = new Set(["node_modules", ".git", ".venv", "dist", "build", "target", ".next", "out", ".idea", ".vscode"]);
    const cutoff = Date.now() - staleSeconds * 1000;
    let removed = 0;
    const walk = async (dir: string): Promise<void> => {
        let entries;
        try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
            const full = path.join(dir, e.name);
            if (e.isDirectory()) {
                if (!skipDirs.has(e.name)) await walk(full);
                continue;
            }
            if (!e.isFile() || !ATOMIC_TMP_RE.test(e.name)) continue;
            try {
                const st = await fs.stat(full);
                if (st.mtimeMs > cutoff) continue; // 太新——可能在途，放过
                await fs.unlink(full);
                removed++;
            } catch { /* 已删 / 权限问题，忽略单文件失败不中断清扫 */ }
        }
    };
    await walk(wsRoot);
    return removed;
};

/**
 * 读保护闸门：敏感凭证文件拒读。read_file / view_symbol_outline / read_docx / read_pdf / read_xlsx /
 *  get_diagnostics / goto_definition 共用。
 * @param absPath 已解析的绝对路径（resolveReadablePath 产物）——直接对其做凭证正则判定，
 *   对 `..`/绝对路径跨界读同样有效（read 系工具已放行跨界，凭证防线须跟随到工作区外）。
 * @param displayPath 展示给用户/模型的原始路径
 * @returns 拦截时返回提示字符串（直接 return 给模型）；放行返回 null。
 */
export const assertReadable = async (absPath: string, displayPath: string): Promise<string | null> => {
    if (isSensitiveReadTarget(absPath)) {
        return fsT().sensitiveReadBlocked(displayPath);
    }
    // ★ 不再按 .gitignore / 通用忽略拦截 read：gitignore 是 VCS 概念（不入库 ≠ agent 不能读）。
    //   agent 明确指定路径的文件即应可读——业务文档/配置常被 gitignore 本地保留，agent 需读以理解接口与上下文，
    //   拦截会造成"明明指明了文件却读不到"的误伤。密钥外泄防线由上方 isSensitiveReadTarget 单独硬拒
    //   （.env/.npmrc/私钥/credentials），安全不降级。目录树噪音过滤仍由 list_dir 自持 checkIsPathIgnored 负责。
    return null;
};

/**
 * 文件头探测（读前 8 字节，零依赖）：判别 ZIP 本地头（xlsx/docx 等 OOXML 容器）与 OLE2 复合文档
 * （老版 .xls 等）。read_file 的二进制转介与 read_xlsx 的内容识别共用——两处只此一份，勿各写。
 * 探测失败/不可读返回 null：调用方按「不能判定」继续原路径（read_file 照常文本读、read_xlsx 交给
 * exceljs 报真实 IO 错误），不因探测失败阻断正常读取。
 */
export type FileHeadKind = "zip" | "ole2" | "other";
export const sniffFileHead = async (absPath: string): Promise<FileHeadKind | null> => {
    let fh: Awaited<ReturnType<typeof fs.open>>;
    try {
        fh = await fs.open(absPath, "r");
    } catch {
        return null;
    }
    try {
        const buf = Buffer.alloc(8);
        const { bytesRead } = await fh.read(buf, 0, 8, 0);
        if (bytesRead < 4) return "other";   // 不足 4 字节：成不了任何已知容器
        if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) return "zip";
        if (buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0) return "ole2";
        return "other";
    } catch {
        return null;
    } finally {
        try { await fh.close(); } catch { /* 关闭失败不掩盖探测结果 */ }
    }
};

/** 去除字符串首尾的空行（不触碰行内/缩进空白）。容错模型在 old_str 首尾多带的空行。 */
const stripEdgeBlankLines = (s: string): string => {
    const lines = s.split("\n");
    while (lines.length > 1 && lines[0].trim() === "") lines.shift();
    while (lines.length > 1 && lines[lines.length - 1].trim() === "") lines.pop();
    return lines.join("\n");
};

/**
 * 逐行容错的块匹配（edit_file 兜底）：按 `norm` 归一化每行后逐行整行比对，命中的连续行块用 splice
 * 替换为 newBlock 对应行。未命中行原样保留，绝不污染文件其余行的空白。仅当 old_str 覆盖完整连续行时
 * 生效（行内局部替换走精确子串路径）。返回替换后全文或失败原因。
 * @param norm 单行归一函数：
 *   - 行尾空白（`l => l.replace(/[ \t]+$/, "")`）：保前导缩进精确，仅兜模型丢/加行尾空格——最高频、最安全；
 *   - 全空白（`l => l.trim()`）：连前导空白一并归一，兜"前导 tab↔空格"失配——模型复现代码时第二高频的缩进差异。
 *     作为行尾空白归一失败后的下一档（更宽容）；冲突检测不放松（多处命中且非 replace_all → 报冲突，防误改）。
 */
const matchLineBlockWith = (
    content: string, oldBlock: string, newBlock: string, replaceAll: boolean,
    norm: (l: string) => string, anchorAlign: boolean,
): { ok: true; content: string; count: number } | { ok: false; reason: "none" | "conflict"; count: number } => {
    const contentLines = content.split("\n");
    const oldLines = oldBlock.split("\n");
    if (oldLines.length === 0 || oldLines.length > contentLines.length) {
        return { ok: false, reason: "none", count: 0 };
    }
    const hits: number[] = [];
    for (let i = 0; i + oldLines.length <= contentLines.length; i++) {
        let matched = true;
        for (let j = 0; j < oldLines.length; j++) {
            if (norm(contentLines[i + j]) !== norm(oldLines[j])) { matched = false; break; }
        }
        if (matched) hits.push(i);
    }
    if (hits.length === 0) return { ok: false, reason: "none", count: 0 };
    if (!replaceAll && hits.length > 1) return { ok: false, reason: "conflict", count: hits.length };
    const out = [...contentLines];
    // 倒序替换避免索引漂移。缩进对齐两档：
    //   - 行尾空白归一（anchorAlign=false）：模型 old_str 前导缩进与文件逐字一致（否则到不了这档），
    //     其相对缩进可信 → 沿用 reindentToBase：按【文件命中块首非空行真实缩进】对齐基线、保留相对层级
    //     （修模型丢基线→顶格）。
    //   - 全空白归一（anchorAlign=true）：模型 old_str 的缩进已被证明与文件不符（前几档口径都没命中），
    //     new_str 的相对缩进同样不可信 → 逐行锚定文件真实缩进（alignIndentsByAnchor），零锚点才回退基线对齐。
    for (let k = hits.length - 1; k >= 0; k--) {
        const start = hits[k];
        let baseIndent = "";
        for (let j = start; j < start + oldLines.length; j++) {
            if (contentLines[j].trim() !== "") { baseIndent = contentLines[j].match(/^[ \t]*/)?.[0] ?? ""; break; }
        }
        let aligned = baseIndent ? reindentToBase(newBlock, baseIndent) : newBlock;
        if (anchorAlign) {
            const anchored = alignIndentsByAnchor(newBlock, oldLines, contentLines, start);
            if (anchored !== null) aligned = anchored;
        }
        out.splice(start, oldLines.length, ...aligned.split("\n"));
    }
    return { ok: true, content: out.join("\n"), count: hits.length };
};

/**
 * 逐行诊断 old_str：找出第一行（去尾空白后）在文件中无任何逐字匹配的行，提示缩进/Tab/字符不一致。
 * 让模型一次性定位错行，而非盲目重读整个文件再试（降低往返、避免反复失败）。
 */
const diagnoseOldStr = (content: string, oldBlock: string): string => {
    const contentLines = content.split("\n").map(l => l.replace(/[ \t]+$/, ""));
    const oldLines = oldBlock.split("\n");
    for (let i = 0; i < oldLines.length; i++) {
        const line = oldLines[i].replace(/[ \t]+$/, "");
        if (line.trim().length === 0) continue; // 跳过空行
        if (!contentLines.some(cl => cl.includes(line))) {
            const preview = line.length > 60 ? line.slice(0, 60) + "…" : line;
            return fsT().oldStrLineMiss(i, preview);
        }
    }
    return ""; // 各行单独都能找到 → 大概率是行序/上下文不连续或 old_str 非连续整段
};

/**
 * edit_file 写入前的「缩进基线对齐」：以 old_str 在文件里的真实缩进为基线，重新对齐 new_str。
 *
 * 解决痛点：模型给的 new_str 常丢失基础缩进（本该 2 层缩进却写成顶格），工具原样写入 → 代码顶格、与上下文错位。
 * 算法：以 new_str【首个非空行】的前导空白为模型的残基（dedent 基准，保留内部相对层级），再统一补上真实基线。
 *   - new_str 缩进本来就正确：首行前导恰好等于基线，dedent 后补回 → 原样不破坏；
 *   - new_str 丢了基线（顶格 / 基线偏浅）：dedent 去残基 + 补真实基线 → 修复顶格。
 * ★ 基准取首行而非全块公共前缀（2026-12-25 lg-wms-admin 255 轮死循环实证）：块内合法的更浅行
 *   （如收尾 `}` 回到顶层）会把公共前缀拉塌成空 → 旧行为给全块强加基线（`}` 被顶进缩进、字段被
 *   再压一层）→ 模型照坏状态重写 → 再被改坏，复利式恶化直至整文件重写。现更浅于首行基准的行
 *   （不含公共前缀者）原样透传，不做平移——收尾括号类合法 dedent 得以幸存。
 * 不做 tab↔空格深度折算（避免猜 tabSize 改坏代码），仅对齐基线；空行原样（不补前导，避免无意义尾随空白）。
 *
 * @param newStr    模型给的 new_str（已去 CRLF）
 * @param baseIndent old_str 第一非空行在文件里的真实前导空白（缩进基线，如 "\t\t" / "    "）
 */
const reindentToBase = (newStr: string, baseIndent: string): string => {
    const lines = newStr.split("\n");
    const first = lines.find(l => l.trim() !== "");
    if (!first) return newStr; // 全空行，不动
    // 模型残基 = 首个非空行的前导空白（非全块公共前缀——防合法浅行拉塌，见上注）
    const common = first.match(/^[ \t]*/)?.[0] ?? "";
    // dedent 去掉首行基准，再统一补真实基线；不含基准前缀的更浅行（收尾括号等）原样透传不平移
    return lines.map(l => {
        if (l.trim() === "") return l;
        return l.startsWith(common) ? baseIndent + l.slice(common.length) : l;
    }).join("\n");
};

/**
 * 逐行锚定缩进映射（全空白归一路径专用）：old_str 已按 trim 口径匹配到文件块（行号一一对应），
 * new_str 各行按「去前导空白的行内容」在 old_str 中顺序找锚（游标只进不退，防重复行错位），
 * 锚中即采用文件对应行的【真实缩进】；插入行（old_str 中不存在的行）沿用上一锚点缩进；空行原样。
 * 一个锚都没有（new_str 与 old_str 无公共非空行，纯整块重写）→ 返回 null，调用方回退 reindentToBase。
 *
 * 为什么全空白归一路径不用 reindentToBase：能走到这档说明模型 old_str 的前导缩进已与文件不符
 * （精确子串/行尾空白两档都未命中），此时 new_str 的【相对】缩进同样不可信——reindentToBase
 * 只对齐基线、原样保留模型的相对错位（如字段行整体多一层 Tab），写入后与上下文错位、需多轮修复。
 * 文件才是缩进的 ground truth，逐行以文件为准。
 */
const alignIndentsByAnchor = (
    newBlock: string, oldLines: string[], contentLines: string[], start: number,
): string | null => {
    const stripLead = (l: string): string => l.replace(/^[ \t]+/, "");
    const out: string[] = [];
    let cursor = 0;                     // old_str 顺序游标（重复行防错位）
    let lastIndent: string | null = null;
    let anchors = 0;
    for (const line of newBlock.split("\n")) {
        if (line.trim() === "") { out.push(line); continue; }   // 空行原样
        const bare = stripLead(line);
        let idx = -1;
        for (let i = cursor; i < oldLines.length; i++) {
            if (oldLines[i].trim() !== "" && stripLead(oldLines[i]) === bare) { idx = i; break; }
        }
        if (idx === -1) {
            // 插入行：沿用上一锚点缩进；此前无锚则原样保留
            out.push(lastIndent === null ? line : lastIndent + bare);
            continue;
        }
        cursor = idx + 1;
        lastIndent = contentLines[start + idx].match(/^[ \t]*/)?.[0] ?? "";
        anchors++;
        out.push(lastIndent + bare);
    }
    return anchors > 0 ? out.join("\n") : null;
};

/** edit_file 入参：单条（old_str/new_str）与批量（edits 数组）两种形态并存，edits 优先。 */
type EditFileArgs = {
    path: string;
    old_str?: string;
    new_str?: string;
    replace_all?: boolean;
    edits?: Array<{ old_str: string; new_str: string; replace_all?: boolean }>;
};

/**
 * edit_file 单条替换：对【已归一（\n）的全文】应用一条 old_str→new_str，纯内存操作不落盘。
 * 批量模式（edits 数组）的循环体——全部条目成功后由调用方一次性写盘，保证整体原子；
 * 单条老参数（old_str/new_str）等价于长度 1 的批量。多级容错匹配口径与历史行为完全一致：
 * ①精确子串 ②剥首尾空行 ③剥 read_file 行号前缀 ④逐行容错（行尾空白→全空白）⑤逐行诊断。
 * @internal 导出仅供单测（tests/edit-file.test.ts）直驱多级容错口径，不经落盘 execute。
 */
export const applyOneEditToContent = (
    normalizedContent: string, oldStr: string, newStr: string, replaceAll: boolean,
): { ok: true; content: string; summary: string } | { ok: false; error: ToolExecuteResult } => {
    const normalizedNew = newStr.replace(/\r\n/g, "\n");
    const normalizedOldRaw = oldStr.replace(/\r\n/g, "\n");

    // —— 多级容错匹配（CRLF 已双向归一）。逐级尝试子串命中，命中即用其口径做替换 ——
    // ① 精确子串；② 剥首尾空行（模型常多带空行）；③ 剥 read_file 行号前缀（整段照抄）
    const lnStripped = stripReadFileLineNumbers(normalizedOldRaw);
    const candidates: Array<{ old: string; note: string }> = [
        { old: normalizedOldRaw, note: "" },
        { old: stripEdgeBlankLines(normalizedOldRaw), note: fsT().tolerateEdgeBlank },
    ];
    if (lnStripped !== normalizedOldRaw) candidates.push({ old: lnStripped, note: fsT().tolerateLineNumPrefix });

    let normalizedOld: string | null = null;
    let note = "";
    for (const c of candidates) {
        if (c.old.length > 0 && normalizedContent.includes(c.old)) { normalizedOld = c.old; note = c.note; break; }
    }

    // ④ 逐行容错（子串口径全未命中时）：按行块匹配 + splice 替换。先「行尾空白」归一（保前导
    //    缩进精确），再「全空白」归一（含前导 tab↔空格）兜模型复现代码时最高频的缩进差异。
    //    行对齐替换不污染文件其余行；冲突检测不放松（多处命中且非 replace_all → 报冲突，防误改）。
    if (normalizedOld == null) {
        const base = lnStripped !== normalizedOldRaw ? lnStripped : normalizedOldRaw;
        const norms: Array<{ norm: (l: string) => string; tag: string; anchor: boolean }> = [
            // 行尾空白归一：old_str 前导缩进与文件一致（可信）→ 只对齐基线（anchor=false）
            { norm: (l: string): string => l.replace(/[ \t]+$/, ""), tag: fsT().tagTrailingWs, anchor: false },
            // 全空白归一：模型前导缩进已证明不符（不可信）→ 逐行锚定文件真实缩进（anchor=true）
            { norm: (l: string): string => l.trim(), tag: fsT().tagFullTrim, anchor: true },
        ];
        for (const { norm, tag, anchor } of norms) {
            const lm = matchLineBlockWith(normalizedContent, base, normalizedNew, replaceAll, norm, anchor);
            if (lm.ok) {
                return {
                    ok: true,
                    content: lm.content,
                    summary: fsT().editOkSummary(replaceAll, lm.count, tag),
                };
            }
            if (lm.reason === "conflict") {
                return { ok: false, error: toolFailure(fsT().editNotUniqueTagged(tag, lm.count)) };
            }
        }
        // ⑤ 全失败：逐行诊断，精确指出最先失配的行，让模型一次定位（避免盲目重读整文件反复试错）
        const diag = diagnoseOldStr(normalizedContent, normalizedOldRaw);
        return { ok: false, error: toolFailure(fsT().editNotFound(diag)) };
    }

    // 精确口径：子串替换
    const matchCount = normalizedContent.split(normalizedOld).length - 1;
    // replace_all=true：放行多匹配，全量替换；默认：要求唯一，否则报冲突
    if (!replaceAll && matchCount > 1) {
        return { ok: false, error: toolFailure(fsT().editNotUnique(matchCount)) };
    }
    // ★ 缩进基线对齐：以 old_str 在文件里的真实缩进为基线重排 new_str，修模型丢基础缩进（顶格）。
    //   baseIndent = old_str 第一非空行的真实前导；为空（old 本身顶格）则跳过、原样写入。
    const oldFirstNonBlank = normalizedOld.split("\n").find(l => l.trim() !== "") ?? "";
    const baseIndent = oldFirstNonBlank.match(/^[ \t]*/)?.[0] ?? "";
    const alignedNew = baseIndent ? reindentToBase(normalizedNew, baseIndent) : normalizedNew;
    const updatedContent = replaceAll
        ? normalizedContent.split(normalizedOld).join(alignedNew) // 字面量全量替换（不受正则元字符影响）
        : normalizedContent.replace(normalizedOld, () => alignedNew); // ★ 函数替换：规避 replacement string 的 $ 特殊模式（$&/$`/$'），new_str 含这些字符（正则/模板/转义）时不会被错误展开导致静默损坏
    return {
        ok: true,
        content: updatedContent,
        summary: fsT().editOkPlain(replaceAll, matchCount, note),
    };
};

export const fsTools: CustomTool[] = [
    {
        type: "function",
        function: {
            name: "read_file",
            // ★ #8a 策略声明：计划模式可用；权限规则作用域主参数
            planAllowed: true,
            primaryArg: 'path',
            description: "读取指定【文本】文件的文本内容，并自动带上用于对齐定位的物理行号。支持大文件分片读取，防止 Token 爆炸。★ 仅处理文本文件——二进制文件会读出乱码：.xlsx 改用 read_xlsx，.docx 改用 read_docx，.pdf 改用 read_pdf。★ 需读多个文件时，把多个 read_file 调用放进同一条消息并行发出（自动并发执行），勿读完一个再发下一个。",
            parameters: {
                type: "object",
                properties: {
                    path: { type: "string", description: "文件路径：相对活动工作区根（支持 ../ 跨兄弟项目）、或绝对路径" },
                    start_line: { type: "number", description: "起始行号（从 1 开始，默认 1）" },
                    end_line: { type: "number", description: "结束行号（默认最多往后读 2000 行）" }
                },
                required: ["path"],
            },
            safetyLevel: ToolSafetyLevel.SAFE,
            isSync: true,
            // ★ 单条读取预算脱离通用 16K 兜底：2000 行精读约 120K 字符，给足避免被二次截断（对齐 Claude Code 的宽松读取）
            maxOutputCharacters: 128000,
            // ★ 内容级脱敏（defense-in-depth）：黑名单外的代码文件也可能内联硬编码密钥，
            //   在 verifyResult 之后、回灌云端模型之前由 runAgent 调用，仅影响"发给模型的视图"。
            privacyMaskingRules: maskSecretsInContent,
            async execute(args: { path: string; start_line?: number; end_line?: number }, toolCtx?: ToolContext) {
                try {
                    const absPath = resolveReadablePath(args.path);

                    // ★ 二进制文件拦截：xlsx/docx/pdf 有专用工具，read_file 强行 UTF-8 读会满屏乱码——
                    //   直接引导到专用工具，省一次无意义的乱码读取（agent 常误用 read_file 读表格/文档）。
                    const lowerExt = absPath.toLowerCase();
                    if (IMAGE_MIME_BY_EXT[path.extname(lowerExt)]) return fsT().imageUseReadImage(args.path);
                    if (lowerExt.endsWith(".xlsx")) return fsT().xlsxUseReadXlsx(args.path);
                    if (lowerExt.endsWith(".docx")) return fsT().docxUseReadDocx(args.path);
                    if (lowerExt.endsWith(".pdf")) return fsT().pdfUseReadPdf(args.path);
                    // ★ 卡 1(2026-12-29)文件头兜底:导出后被改名的 xlsx(如 .csv)内容是 ZIP 容器,按
                    //   UTF-8 文本读会满屏乱码——转介 read_xlsx,不再读出乱码。.docx/.pdf 扩展名已在上方
                    //   各自转介(内容同为 ZIP 的 docx 不误伤);探测失败(null)按不能判定继续文本读。
                    if (await sniffFileHead(absPath) === "zip") return fsT().xlsxUseReadXlsx(args.path);

                    // ★ 读保护闸（防密钥外泄到云端模型）：敏感凭证文件（.env/私钥/credentials）硬拒读。
                    //   注：不再按 .gitignore 拦截 read——gitignore 是 VCS 概念（不入库 ≠ agent 不能读），
                    //   业务文档常被 gitignore 本地保留而 agent 需读，拦截会造成误伤（assertReadable 已同步调整）。
                    //   ★ 跨界读：read_file 走 resolveReadablePath（不围栏），支持 ../跨项目与绝对路径；
                    //     assertReadable 对物理路径做凭证判定，工作区外的 .env/私钥同样拦得住。
                    const readBlock = await assertReadable(absPath, args.path);
                    if (readBlock) return readBlock;

                    // 1. 先用最轻量的方式获取文件总行数（可选，若不需要显示 totalLines，甚至可以省略这一步以追求极致性能）
                    // 这里提供一个仅针对所需区间的高效单次流读取方案：
                    const start = args.start_line ? Math.max(1, args.start_line) : 1;
                    const maxLinesToRead = 2000; // 默认单次精读 2000 行（对齐 Claude Code；250K token 窗口下约 120K 字符、占窗口不到一半，安全且大幅减少大文件往返次数）
                    const end = args.end_line ? Math.max(start, args.end_line) : start + maxLinesToRead - 1;

                    const fileStream = createReadStream(absPath, { encoding: "utf-8" });
                    const rl = readline.createInterface({ input: fileStream, crlfDelay: Infinity });

                    let currentLineNum = 0;
                    const requestedLines: string[] = [];

                    for await (const line of rl) {
                        currentLineNum++;
                        if (currentLineNum >= start && currentLineNum <= end) {
                            requestedLines.push(`${String(currentLineNum).padStart(5)}: ${line}`);
                        }
                        // 2. 核心优化：一旦读够了需要的行数，立刻关闭流，不往下读了！
                        if (currentLineNum > end) {
                            rl.close();
                            fileStream.destroy();
                            break;
                        }
                    }

                    const formattedCode = requestedLines.join("\n");
                    // hasMore：仅当确实读超了 end（文件在 end 之后还有行）才提示后续；
                    //   去掉旧条件 `requestedLines.length === (end-start+1)`——它在「恰好读到 EOF」时会误报还有内容
                    const hasMore = currentLineNum > end;
                    const realEnd = Math.min(currentLineNum, end);

                    if (requestedLines.length === 0) {
                        // 请求区间完全在文件之外（如 start 超出总行数）：明确提示，避免 header 行号倒挂
                        return fsT().emptyLineRange(args.path, start, end, currentLineNum);
                    }
                    // ★ P3-8 读取戳（信息标注，非缓存）：run 级重复读同一文件时在结果头标「第 N 次读取 +
                    //   内容自上次读取未变更/已变更」，让模型自决是否还需整文件重读。跨 run 不记忆、
                    //   分片区间不参与判定（mtime 只回答「文件变没变」）；tracker 缺省（异常路径）零开销跳过。
                    let readStamp = "";
                    if (toolCtx?.readTracker) {
                        try {
                            const st = await fs.stat(absPath);
                            const prev = toolCtx.readTracker.get(absPath);
                            const count = (prev?.count ?? 0) + 1;
                            const changed = prev !== undefined && prev.mtimeMs !== st.mtimeMs;
                            toolCtx.readTracker.set(absPath, { mtimeMs: st.mtimeMs, count });
                            if (count > 1) {
                                readStamp = fsT().readStamp(count, changed);
                            }
                        } catch { /* stat 失败：标注缺失无害，不影响读取本身 */ }
                    }
                    return `${readStamp}[File: ${args.path} | Lines ${start}-${realEnd}]\n${formattedCode}${hasMore ? fsT().readHasMore : ""}`;

                } catch (error: any) {
                    return toolFailure(fsT().readFail(args.path, error.message));
                }
            },
        },
    },
    {
        type: "function",
        function: {
            name: "list_dir",
            planAllowed: true,
            // ★ 第 17 项补丁（2026-10-21）：原声明 primaryArg:'path' 系漂移（当时参数表没有 path，实参被静默忽略、
            //   永远只列工作区根）。2026-11-10 直答真机实锤该缺位是跨仓查证的死穴——模型按教学传绝对路径
            //   list_dir "D:/code/…" 却拿回当前工作区的树，两次被骗后只能全盘 glob 撞回收站 EPERM/万节点上限。
            //   现在把 path 真正实现（可选，缺省=工作区根，行为不变）：外部目录按该 base 建独立 ignore 引擎
            //   （guard.ts 多 base 基建现成），BUILTIN 规则（node_modules/.git…）对任意 base 生效，万条熔断照旧。
            description: "扫描并精简列出目录树（缺省=当前工作区根）。跨仓库查证时传 path 指定任意目录的绝对路径（如 D:/code/中联）。自动合并通用忽略规则与该目录多层子目录级 .gitignore 规范。★ 只读安全，可与其它只读工具在同一条消息里并行调用。",
            parameters: {
                type: "object",
                properties: {
                    max_depth: { type: "number", description: "最大嵌套扫描深度（默认值为 3）" },
                    path: { type: "string", description: "要列的目录（绝对路径；缺省=当前工作区根）" }
                }
            },
            safetyLevel: ToolSafetyLevel.SAFE,
            isSync: true,
            async execute(args: { max_depth?: number; path?: string }) {
                try {
                    // ★ 上限 10 + 计数熔断：防模型传极大 max_depth 或未被 gitignore 覆盖的深树（如 node_modules）递归扫描失控
                    const maxDepth = Math.min(args.max_depth ? Math.max(1, args.max_depth) : 3, 10);
                    const MAX_SCAN_ENTRIES = 10000;
                    let scannedEntries = 0;
                    let hitScanLimit = false;
                    const activeRoot = getActiveWorkspaceRoot();
                    const root = args.path ? path.resolve(activeRoot, args.path) : activeRoot;
                    const rootStat = await fs.stat(root).catch(() => null);
                    if (!rootStat?.isDirectory()) return toolFailure(fsT().dirNotFound(root));
                    await initializeWorkspaceIgnore(root);

                    const buildTreeText = async (currentPath: string, currentDepth: number, prefix = ""): Promise<string> => {
                        if (currentDepth > maxDepth || hitScanLimit) return "";

                        const entries = await fs.readdir(currentPath, { withFileTypes: true });

                        // 过滤掉被忽略的文件/文件夹 + 跳过 symlink（与 glob.ts 对齐，防列出指向工作区外的链接）
                        const validEntries = entries.filter(entry => {
                            if (entry.isSymbolicLink()) return false;
                            const fullPath = path.join(currentPath, entry.name);
                            const relPath = path.relative(root, fullPath).replace(/\\/g, "/");
                            return !checkIsPathIgnored(entry.isDirectory() ? `${relPath}/` : relPath, root);
                        });

                        let output = "";

                        // 🚨 注意：这里必须使用 for...of 循环，以便在循环内部正确使用 await 递归
                        for (let index = 0; index < validEntries.length; index++) {
                            scannedEntries++;
                            if (scannedEntries > MAX_SCAN_ENTRIES) {
                                hitScanLimit = true;
                                output += `${prefix}${fsT().scanLimitReached(MAX_SCAN_ENTRIES)}\n`;
                                break;
                            }
                            const entry = validEntries[index];
                            const isLast = index === validEntries.length - 1;
                            const pointer = isLast ? "└── " : "├── ";

                            output += `${prefix}${pointer}${entry.name}${entry.isDirectory() ? "/" : ""}\n`;

                            if (entry.isDirectory()) {
                                const nextPrefix = prefix + (isLast ? "    " : "│   ");
                                const fullPath = path.join(currentPath, entry.name);
                                // 递归构建子树，并将生成的子树字符串拼接到当前输出中
                                const subTree = await buildTreeText(fullPath, currentDepth + 1, nextPrefix);
                                output += subTree;
                            }
                        }
                        return output;
                    };

                    // 🚨 关键修复：在此处调用递归函数，并直接 return 最终的树状字符串结果
                    const treeResult = await buildTreeText(root, 1);

                    if (!treeResult.trim()) return fsT().treeEmpty(root);

                    return `[${args.path ? `Dir Tree: ${root} | ` : "Workspace Universal Tree | "}Max Depth: ${maxDepth}]\n${treeResult}`;

                } catch (error: any) {
                    // catch 块也严格返回 string，确保类型安全
                    return toolFailure(fsT().treeScanFail(error.message));
                }
            }
        }
    },
    {
        type: "function",
        function: {
            name: "edit_file",
            // ★ #8a 策略声明：undo 备份（快照原内容）+ 分类器作用域 + 权限主参数；计划模式缺省拒绝
            triggersUndo: 'overwrite',
            autoApproval: 'file',
            primaryArg: 'path',
            description: "对文件做局部精准修改。★ 同一文件多处要改时一次传 edits 数组全部完成（按序应用、整体原子：任一处失败全部不写入），勿逐处多次调用。old_str 须与文件原文逐字符一致：去掉 read_file 返回的「<行号>: 」前缀，保留原缩进（Tab/空格）与行尾空白。默认须全文唯一；replace_all=true 替换全部匹配（批量重命名/统一改写）。",
            parameters: {
                type: "object",
                properties: {
                    path: { type: "string", description: "目标文件路径" },
                    old_str: { type: "string", description: "现有旧代码块（单处修改用；多处改用 edits）" },
                    new_str: { type: "string", description: "替换后的新代码块（单处修改用）" },
                    replace_all: { type: "boolean", description: "替换全文所有匹配（默认 false 仅唯一匹配）。顶层仅作用单条 old_str/new_str；edits 内每条可独立设置" },
                    edits: {
                        type: "array",
                        description: "★ 同文件多处修改首选：一次按序完成全部替换。第 N 条 old_str 基于前 N-1 条应用后的内容构造；任一条未命中则整组不写入（原子），修正后整组重试",
                        items: {
                            type: "object",
                            properties: {
                                old_str: { type: "string", description: "现有旧代码块" },
                                new_str: { type: "string", description: "新代码块" },
                                replace_all: { type: "boolean", description: "替换全部匹配（默认 false）" }
                            },
                            required: ["old_str", "new_str"]
                        }
                    }
                },
                required: ["path"]
            },
            safetyLevel: ToolSafetyLevel.MUTATION,
            isSync: true,
            requireApproval: (args: EditFileArgs) => {
                const list = args.edits && args.edits.length > 0
                    ? args.edits
                    : [{ old_str: args.old_str ?? "", new_str: args.new_str ?? "", replace_all: args.replace_all }];
                // ★ #15：`【减少】:`/`【增加】:` 是 CLI diffView.parseApprovalDiff 的解析锚点——字形跨语言固定，勿翻译
                const t = fsT();
                const patches = list
                    .map((e, i) => `${t.editPatchHeader(i, !!e.replace_all)}\n${t.anchorRemoved}\n${e.old_str}\n${t.anchorAdded}\n${e.new_str}`)
                    .join("\n\n");
                return `${t.approvalEdit(args.path, list.length)}\n${patches}`;
            },
            async execute(args: EditFileArgs) {
                try {
                    // ★ 批量模式：edits 数组优先；单条老参数（old_str/new_str）向后兼容归一为长度 1 的列表。
                    //   按序应用（第 N 条的 old_str 基于前 N-1 条应用后的内容）；整体原子——任一条未命中即整体放弃、不写盘。
                    const editList: Array<{ old_str: string; new_str: string; replace_all?: boolean }> =
                        args.edits && args.edits.length > 0
                            ? args.edits
                            : [{ old_str: args.old_str ?? "", new_str: args.new_str ?? "", replace_all: args.replace_all }];
                    if (editList.length === 0 || editList.some(e => typeof e.old_str !== "string" || e.old_str.length === 0)) {
                        return toolFailure(fsT().editsArrayRequired);
                    }

                    const absPath = resolveSafePath(args.path);
                    const rawContent = await fs.readFile(absPath, "utf-8");
                    const isCRLF = rawContent.includes("\r\n");
                    let content = rawContent.replace(/\r\n/g, "\n");

                    const summaries: string[] = [];
                    for (let i = 0; i < editList.length; i++) {
                        const r = applyOneEditToContent(content, editList[i].old_str, editList[i].new_str ?? "", !!editList[i].replace_all);
                        if (!r.ok) {
                            // 单条直返原文案（与历史行为一致）；批量时前缀定位到第几条（剥内层重复的 ❌ 前缀），并明确整体未写入（原子）
                            // ★ #8b：r.error 已是结构化 ToolExecuteResult——单条直返透传结构；批量取 .content 剥内层前缀再工厂包装
                            return editList.length === 1
                                ? r.error
                                : toolFailure(fsT().editApplyMiss(i, editList.length) + r.error.content.replace(/^❌ \[(?:代码修补失败|Edit failed)\][：:] ?/, ""));
                        }
                        content = r.content;
                        summaries.push(editList.length === 1 ? r.summary : `  ${i + 1}. ${r.summary}`);
                    }

                    // 全部条目成功 → 一次写盘（批量也只写一次，TOCTOU 复检随之收口到这一处）
                    assertWithinWorkspace(absPath); // ★ TOCTOU 二次围栏复检（写前夕再 realpath）
                    await fs.writeFile(absPath, isCRLF ? content.replace(/\n/g, "\r\n") : content, "utf-8");
                    return editList.length === 1
                        ? fsT().editOkOne(args.path, summaries[0])
                        : fsT().editOkMany(args.path, editList.length, summaries.join("\n"));
                } catch (error: any) {
                    return toolFailure(fsT().opFail(error.message));
                }
            }
        }
    },
    {
        type: "function",
        function: {
            name: "create_file",
            triggersUndo: 'create',
            autoApproval: 'file',
            primaryArg: 'path',
            description: "在工作区内创建一个全新的文件，并写入初始内容。如果文件已存在，本工具会拒绝执行以防止源码被全量误覆盖。请直接写入用户指定的最终路径，勿自行发明暂存/临时目录（如 .dsc_tmp）——产物会真实落盘且对用户可见。",
            parameters: {
                type: "object",
                properties: {
                    path: { type: "string", description: "新文件相对路径" },
                    content: { type: "string", description: "新文件的初始内容，可选" }
                },
                required: ["path"]
            },
            safetyLevel: ToolSafetyLevel.MUTATION,
            isSync: true,
            requireApproval: (args: { path: string; content?: string }) =>
                fsT().approvalCreate(args.path, (args.content || "").length),
            async execute(args: { path: string; content?: string }) {
                let tmpPath: string | null = null;
                try {
                    const absPath = resolveSafePath(args.path);

                    // 💡 创建语义：文件已存在则拒绝（防止源码被全量误覆盖——修改请用 edit_file，覆盖请用 write_file）
                    //   仅当 ENOENT（确实不存在）才继续；EACCES 等其它错误原样上抛，避免被误判为"不存在"
                    try {
                        await fs.access(absPath);
                        return toolFailure(fsT().createAlreadyExists(args.path));
                    } catch (e: any) {
                        if (e?.code !== "ENOENT") throw e;
                    }

                    const content = args.content ?? "";

                    // 💡 原子写入防御（Atomic Write）：先写同目录 .tmp 再 rename 瞬间落地，
                    //   避免写中途被中断/熔断导致文件变空或受损
                    assertWithinWorkspace(absPath); // ★ TOCTOU 二次围栏复检（rename 前夕再 realpath）
                    // 与 write_file 对齐：自动创建多层父目录，避免父目录缺失时原子写 tmp 抛 ENOENT。
                    await fs.mkdir(path.dirname(absPath), { recursive: true });
                    tmpPath = makeTmpPath(absPath);
                    await fs.writeFile(tmpPath, content, "utf-8");
                    await renameWithRetry(tmpPath, absPath); // 操作系统层面的原子覆盖（EPERM 瞬时锁重试）

                    return fsT().createOk(args.path, content.length);
                } catch (error: any) {
                    return toolFailure(fsT().opFail(error.message));
                } finally {
                    // ★ 残留 tmp 清理（rename 跨卷失败 / 被中断时兜底，与 write_file 对称）
                    if (tmpPath) {
                        try { await fs.unlink(tmpPath); } catch { /* 已被 rename 或本就不存在 */ }
                    }
                }
            }

        }
    },
    {
        type: "function",
        function: {
            name: "delete_path",
            triggersUndo: 'delete',
            autoApproval: 'file',
            primaryArg: 'path',
            // ★ P1-6 声明化收权：递归删除不进子 agent（爆炸半径最大原语之一，SUBAGENT_DENYLIST 兜底同判）与挂机批处理
            subagentAllowed: false,
            batchAllowed: false,
            description: "从本地磁盘内永久删除一个指定的文件或者一整个文件夹目录。如果是目录，工具会自动执行深度递归强行销毁。此操作不可逆，请万分小心。",
            parameters: {
                type: "object",
                properties: {
                    path: { type: "string", description: "准备永久销毁的文件或文件夹目录的相对路径" }
                },
                required: ["path"]
            },
            safetyLevel: ToolSafetyLevel.DANGER,
            isSync: true,
            requireApproval: async (args: { path: string }) => {
                // 💡 优化 2：在审批拦截阶段就进行极其严格的路径边界检查，防止欺骗
                const cleanPath = (args.path || "").trim();
                if (!cleanPath || cleanPath === "." || cleanPath === "./" || cleanPath === "/") {
                    return fsT().dangerRootPathWarn(args.path);
                }
                // 基于 resolveSafePath 后的规范化 rel 判定根/src（堵住 ./src 等变形绕过；与 execute 对称）
                let rel = "";
                try { rel = path.relative(getActiveWorkspaceRoot(), resolveSafePath(cleanPath)); } catch { /* 路径非法 */ }
                if (rel === "" || rel === "src") {
                    return fsT().dangerWorkspaceRootWarn(args.path);
                }

                let label = fsT().labelFileOrDir;
                try {
                    const stat = await fs.stat(resolveSafePath(cleanPath));
                    label = stat.isDirectory() ? fsT().labelDirectory : fsT().labelFile;
                } catch { /* 目标不存在时用通用标签 */ }
                return fsT().approvalDelete(cleanPath, label);
            },
            async execute(args: { path: string }) { // 💡 显式声明返回值，保证类型安全
                try {
                    const cleanPath = (args.path || "").trim();

                    // 💡 优化 3：空路径直接拒；根目录 / src 源码根的判定放到 resolveSafePath 之后用规范化 rel，
                    //   以堵住 "./src"、"src/"、"src/sub/.." 等字面量变形绕过（resolveSafePath + path.relative 会规整它们）
                    if (!cleanPath || cleanPath === "." || cleanPath === "./" || cleanPath === "/") {
                        return toolFailure(fsT().deleteRootDenied);
                    }

                    const absPath = resolveSafePath(cleanPath);

                    // 💡 优化 4：【路径穿越 + 根/src 保护二次核验】用 path.relative 得到规范化 rel（不依赖字符串前缀，规避 Windows 盘符大小写）：
                    //   rel === "" → 工作区根；rel === "src" → 源码根；rel 以 ".." 开头或为绝对路径 → 越界
                    const rel = path.relative(getActiveWorkspaceRoot(), absPath);
                    if (!rel || rel === "" || rel === "src" || rel.startsWith("..") || path.isAbsolute(rel)) {
                        return toolFailure(fsT().deleteBoundaryDenied(cleanPath));
                    }

                    let stat: Stats;
                    try {
                        stat = await fs.stat(absPath);
                    } catch {
                        return toolFailure(fsT().deleteNotFound(cleanPath));
                    }

                    const isDirectory = stat.isDirectory();
                    // ★ TOCTOU 二次围栏复检（与 edit_file/create_file/write_file 对称）：
                    //   resolveSafePath 检查与 fs.rm 之间存在窗口——攻击者/被诱导子进程可把目标替换为
                    //   指向宿主敏感目录的软链接，fs.rm({recursive,force}) 会顺链路递归销毁。
                    //   delete_path 爆炸半径最大却唯独缺此复检，现补齐。
                    assertWithinWorkspace(absPath);
                    if (isDirectory) {
                        await fs.rm(absPath, { recursive: true, force: true });
                    } else {
                        await fs.unlink(absPath);
                    }

                    const targetTypeLabel = isDirectory ? fsT().labelDirectory : fsT().labelFile;
                    return fsT().deleteOk(targetTypeLabel, cleanPath);
                } catch (error: any) {
                    return toolFailure(fsT().opFail(error.message));
                }
            }
        }
    },
    {
        type: "function",
        function: {
            name: "write_file",
            triggersUndo: 'overwrite',
            autoApproval: 'file',
            primaryArg: 'path',
            description: "将完整内容全量写入指定文件（覆盖）。文件不存在则新建（含父目录）；已存在则整体覆盖。★ 仅用于【新建文件】或【彻底重写整个文件】；修改既有文件一律改用 edit_file（局部精准替换、最小 diff）。",
            parameters: {
                type: "object",
                properties: {
                    path: { type: "string", description: "目标文件相对路径" },
                    content: { type: "string", description: "要写入的完整文件内容" },
                },
                required: ["path", "content"],
            },
            safetyLevel: ToolSafetyLevel.MUTATION,
            isSync: true,
            requireApproval: (args: { path: string; content: string }) =>
                fsT().approvalWrite(args.path, args.content.length),
            async execute(args: { path: string; content: string }) { // 💡 显式声明返回值，确保类型安全
                // 建立一个需要手动清理的临时路径变量
                let tmpPath: string | null = null;
                try {
                    const absPath = resolveSafePath(args.path);
                    assertWithinWorkspace(absPath); // ★ TOCTOU 二次围栏复检（写前夕再 realpath）

                    // 自动创建多层父目录
                    await fs.mkdir(path.dirname(absPath), { recursive: true });

                    // 💡 优化 1：生成一个带有随机时戳或标识的临时文件路径
                    tmpPath = makeTmpPath(absPath);

                    // 💡 优化 2：全量写入临时文件（即使这里断电或被超时强杀，也不会污染和破坏原文件）
                    await fs.writeFile(tmpPath, args.content, "utf-8");

                    // 💡 优化 3：【核心原子替换】写入成功后，瞬间重命名覆盖原文件
                    // 这一步在绝大多数现代操作系统中都是原子操作（Atomic Operation）
                    await renameWithRetry(tmpPath, absPath); // EPERM 瞬时锁重试

                    return fsT().writeOk(args.path, args.content.length);
                } catch (error: any) {
                    // 💡 优化 4：异常兜底，如果临时文件写到一半报错，立刻将其从磁盘上抹去，防止留下垃圾文件
                    if (tmpPath) {
                        try {
                            await fs.unlink(tmpPath);
                        } catch { /* 忽略删除失败 */ }
                    }
                    return toolFailure(fsT().opFail(error.message));
                }
            }
        },
    },
    {
        type: "function",
        function: {
            name: "view_symbol_outline",
            planAllowed: true,
            description: "通过抽象语法树(AST)快速提取指定 TS/JS 源文件中的符号大纲（类、接口、函数名、导出项、入参签名等）。适合在不读取几千行具体代码的前提下，宏观了解文件架构。仅支持 .ts/.tsx/.js/.jsx/.mjs/.cjs；其他类型文件（.java/.vue/.py 等）直接拒绝，请改用 read_file。★ 只读安全，可与其它只读工具在同一条消息里并行调用。",
            parameters: {
                type: "object",
                properties: {
                    path: { type: "string", description: "准备分析的文件相对路径（如 'src/services/user.ts'）" }
                },
                required: ["path"]
            },
            safetyLevel: ToolSafetyLevel.SAFE,
            isSync: true,
            privacyMaskingRules: maskSecretsInContent,
            async execute(args: { path: string }) {
                try {
                    const absPath = resolveReadablePath(args.path);
                    // ★ 读保护闸（与 read_file 对称）：敏感凭证文件拒读。跨界读同 read_file（resolveReadablePath 不围栏）。
                    const readBlock = await assertReadable(absPath, args.path);
                    if (readBlock) return readBlock;
                    // ★ 扩展名闸门：createSourceFile 对任意文本硬按 TS 语法解析且无视 parseDiagnostics，
                    //   非 TS/JS 文件（.java 等）会静默产出残缺伪大纲误导模型——白名单外诚实拒绝。
                    const extBlock = checkSupportedSourceExt(args.path);
                    if (extBlock) return extBlock;
                    // ★ 体积熔断（防 OOM）：超大 JS/TS 文件全量 readFile + AST 全量驻留会吃内存，
                    //   read_file 已分片，本工具补同口径防护（1MB 上限）。
                    const statForSize = await fs.stat(absPath);
                    if (statForSize.size > 1024 * 1024) {
                        return fsT().outlineTooLarge(args.path, Math.round(statForSize.size / 1024));
                    }
                    const fileContent = await fs.readFile(absPath, "utf-8");

                    // P0-1：typescript 惰性加载（CLI 发布版未内联 typescript）。缺失则降级提示，不阻塞模块加载。
                    const TS = await getTs();
                    if (!TS) {
                        return fsT().outlineTsMissing;
                    }

                    // 1. 创建内存中的 TypeScript 虚拟源文件
                    const sourceFile = TS.createSourceFile(
                        absPath,
                        fileContent,
                        TS.ScriptTarget.Latest,
                        true // 保持位置信息
                    );

                    const outlineLines: string[] = [];

                    // 2. 递归遍历 AST 节点的函数（node: ts.Node 是类型注解，由上方 type-only import 提供）
                    const visit = (node: ts.Node, depth = 0) => {
                        const indent = "  ".repeat(depth);
                        const modifiers = TS.canHaveModifiers(node) ? TS.getModifiers(node) : undefined;
                        const isExported = modifiers?.some(m => m.kind === TS.SyntaxKind.ExportKeyword) ? "export " : "";

                        // 提取接口 (Interface)
                        if (TS.isInterfaceDeclaration(node)) {
                            outlineLines.push(`${indent}├── [Interface] ${isExported}${node.name.text}`);
                        }
                        // 提取类 (Class)
                        else if (TS.isClassDeclaration(node)) {
                            const className = node.name ? node.name.text : "AnonymousClass";
                            outlineLines.push(`${indent}├── [Class] ${isExported}${className}`);
                            // 深入一层的类成员（方法、构造函数）
                            node.members.forEach(member => {
                                const memberModifiers = TS.canHaveModifiers(member) ? TS.getModifiers(member) : undefined;
                                const isPrivate = memberModifiers?.some(m => m.kind === TS.SyntaxKind.PrivateKeyword) ? "private " : "";

                                if (TS.isMethodDeclaration(member) && member.name) {
                                    const params = member.parameters.map(p => `${p.name.getText()}: ${p.type ? p.type.getText() : "any"}`).join(", ");
                                    outlineLines.push(`${indent}│   ├── [Method] ${isPrivate}${member.name.getText()}(${params})`);
                                } else if (TS.isConstructorDeclaration(member)) {
                                    outlineLines.push(`${indent}│   ├── [Constructor] constructor()`);
                                }
                            });
                        }
                        // 提取独立函数 (Function)
                        else if (TS.isFunctionDeclaration(node) && node.name) {
                            const params = node.parameters.map(p => `${p.name.getText()}: ${p.type ? p.type.getText() : "any"}`).join(", ");
                            outlineLines.push(`${indent}├── [Function] ${isExported}${node.name.text}(${params})`);
                        }
                        // 提取导出的常量变量声明（如导出的箭头函数等）
                        else if (TS.isVariableStatement(node) && isExported) {
                            node.declarationList.declarations.forEach(decl => {
                                if (decl.name && TS.isIdentifier(decl.name)) {
                                    outlineLines.push(`${indent}├── [Variable/Export] ${isExported}${decl.name.text}`);
                                }
                            });
                        }

                        // 继续遍历子节点
                        TS.forEachChild(node, (child) => visit(child, depth + 1));
                    };

                    // 3. 启动遍历
                    visit(sourceFile);

                    if (outlineLines.length === 0) {
                        return fsT().outlineEmpty(args.path);
                    }

                    return `[File Symbol Outline: ${args.path}]\n` + outlineLines.join("\n");
                } catch (error: any) {
                    return toolFailure(fsT().outlineFail(args.path, error.message));
                }
            }
        }
    },
    {
        type: "function",
        function: {
            // F-3：补齐 move/rename 能力，模型不再需退回 DANGER 级 run_command（mv/rename）来做重命名。
            // 语义：源不存在→失败；目标已存在→拒绝（防误覆盖，覆盖请先 delete_path）；同卷 fs.rename 原子。
            // 注：move 涉及双路径（source+destination），超出当前 Undo 单路径 schema，暂不纳入写前备份（不可回退），
            //   已在描述中明示；后续若扩展 UndoRecord 双路径字段可再接入。
            name: "move_file",
            // ★ #8a 策略声明：双路径都受保护路径硬规则检查（P0-3 洞的声明化收口；特判已退役）。
            //   刻意不声明 triggersUndo：move 语义可手动移回，维持「不在 Undo 回退范围」现状。
            // ★ 第 17 项补丁（2026-10-21）：主参数名原写 'src'，与本工具实际参数 source/destination 不符
            //   → args['src'] 恒 undefined → buildScopedAllowRule 返回 null → 恒降级 allow-once，
            //   用户点「总是允许」对 move_file 从不生效（安全侧 fail-closed 无风险，纯功能打折）。
            //   改为 'source' 后走 buildScopedAllowRule 末尾的【精确值】兜底分支（规则 = move_file(<精确源路径>)），
            //   刻意不并入 path 的顶层目录作用域（argKey === 'path' 分支）：move 无 undo 兜底（见上条），
            //   作用域宁可窄——代价是该源路径逐次授权，move_file 非高频操作，可接受。
            primaryArg: 'source',
            autoApproval: 'file',
            pathArgs: ['source', 'destination'],
            description: "移动或重命名文件/目录（同卷原子操作）。源不存在则失败；目标已存在则拒绝（防误覆盖，如需覆盖请先 delete_path 再 move_file）。自动创建目标父目录。⚠️ 本操作暂不在 Undo 回退范围内（不可撤销）。",
            parameters: {
                type: "object",
                properties: {
                    source: { type: "string", description: "源文件/目录的相对路径" },
                    destination: { type: "string", description: "目标相对路径（新位置或新名称）" },
                },
                required: ["source", "destination"],
            },
            safetyLevel: ToolSafetyLevel.MUTATION,
            isSync: true,
            requireApproval: (args: { source: string; destination: string }) =>
                fsT().approvalMove(args.source, args.destination),
            async execute(args: { source: string; destination: string }) {
                try {
                    const srcAbs = resolveSafePath(args.source);
                    const dstAbs = resolveSafePath(args.destination);
                    // 源必须存在
                    try { await fs.access(srcAbs); } catch { return toolFailure(fsT().moveSrcMissing(args.source)); }
                    // 目标已存在则拒绝（防误覆盖）
                    try { await fs.access(dstAbs); return toolFailure(fsT().moveDstExists(args.destination)); } catch { /* 不存在，继续 */ }
                    // TOCTOU 二次围栏复检（与 write/create 对称）+ 建父目录 + 原子 rename
                    assertWithinWorkspace(srcAbs);
                    assertWithinWorkspace(dstAbs);
                    await fs.mkdir(path.dirname(dstAbs), { recursive: true });
                    await renameWithRetry(srcAbs, dstAbs); // EPERM 瞬时锁重试
                    return fsT().moveOk(args.source, args.destination);
                } catch (error: any) {
                    return toolFailure(fsT().opFail(error.message));
                }
            }
        }
    },
    {
        type: "function",
        function: {
            name: "read_image",
            // ★ #8a 策略声明：计划模式可用（只读）；权限规则作用域主参数
            planAllowed: true,
            primaryArg: 'path',
            description: "读取指定【图片】文件并把图像内容提供给模型做视觉分析（png/jpg/jpeg/gif/webp/bmp，≤8MB）。适用：截图调试、UI 对照还原、查看图片素材。图像以视觉附件注入对话（随后的一条消息），不计入本工具的文本输出；当前模型不支持视觉时会明确提示。文本文件请用 read_file。",
            parameters: {
                type: "object",
                properties: {
                    path: { type: "string", description: "图片路径：相对活动工作区根（支持 ../ 跨兄弟项目）、或绝对路径" },
                },
                required: ["path"],
            },
            safetyLevel: ToolSafetyLevel.SAFE,
            isSync: true,
            async execute(args: { path: string }, ctx: ToolContext) {
                try {
                    // 与 read_file 同一读入口：跨界读放行、敏感凭证文件硬拒（防把 .env 伪装成图片读出）
                    const absPath = resolveReadablePath(args.path);
                    const readBlock = await assertReadable(absPath, args.path);
                    if (readBlock) return readBlock;

                    const mime = IMAGE_MIME_BY_EXT[path.extname(absPath).toLowerCase()];
                    if (!mime) return toolFailure(fsT().imageUnsupported(args.path));

                    const st = await fs.stat(absPath).catch(() => null);
                    if (!st || !st.isFile()) return toolFailure(fsT().imageNotFound(args.path));
                    if (st.size > MAX_IMAGE_BYTES) {
                        return toolFailure(fsT().imageTooLarge((st.size / 1024 / 1024).toFixed(1), Math.round(MAX_IMAGE_BYTES / 1024 / 1024)));
                    }

                    // vision 关闭时不发无谓的 400 探底：能力闸先拦 → #27 借眼睛：不再直接拒，
                    //   自动借眼睛转述成文字（成功=content 返回转述文本、不带 images；失败=两新键带原因）。
                    //   开关关（DEEP_SEEK_VISION_RELAY=0）保持现状行为逐字节不变（imageNoVision 拒）。
                    if (!isVisionEnabled()) {
                        const bufFail = await fs.readFile(absPath).catch(() => null);
                        const dataUrlFail = bufFail ? `data:${mime};base64,${bufFail.toString("base64")}` : null;
                        if (isVisionRelayEnabled() && dataUrlFail && !isSessionRelayBlocked(ctx.sessionId)) {
                            const eye = resolveVisionRelayModel(ctx.model);
                            if (eye) {
                                void emitTrace({ sessionId: ctx.sessionId, eventType: 'llm.visionRelay', metadata: { depth: ctx.depth, ok: true, eye, relayN: 1, model: ctx.model } }).catch(() => { });
                                const r = await relayImage(eye, dataUrlFail, { signal: ctx.abortSignal, onAuxUsage: ctx.onAuxUsage });
                                if (r.ok) {
                                    noteRelaySuccess(ctx.sessionId);
                                    return { content: visionT().imageRelayedOk(args.path, eye) + r.text, status: 'success' };
                                }
                                noteRelayFailure(ctx.sessionId, r.failKind);
                                return toolFailure(visionT().imageRelayFail(args.path, r.reason));
                            }
                            noteRelayFailure(ctx.sessionId, 'config');
                            return toolFailure(visionT().imageRelayFail(args.path, "no relay-capable model"));
                        }
                        return toolFailure(fsT().imageNoVision(args.path));
                    }

                    const buf = await fs.readFile(absPath);
                    // ★ base64 只进 images 字段（调度层转独立 user 附件消息），content 文本绝不内联
                    return {
                        content: fsT().imageOk(args.path, mime, st.size),
                        status: 'success',
                        images: [{ name: path.basename(absPath), mime, base64: buf.toString("base64") }],
                    };
                } catch (error: any) {
                    return toolFailure(fsT().imageReadFail(args.path, error.message));
                }
            },
        }
    }
];
