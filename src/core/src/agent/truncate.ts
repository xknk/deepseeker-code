/**
 * @file agent/truncate.ts
 * @description 上下文（窗口）治理模块：负责把过长的工具返回与对话历史“削”进模型窗口。
 *
 *  三类能力：
 *  1) 文本微压缩 —— stripAnsi / microcompactTextContent / relativizeWorkspacePathsInText：
 *     去掉 ANSI 转义、HTML 注释、把绝对路径相对化为 ./...，缩短 system/tool 消息 token；
 *  2) 文本头尾截断 —— truncateToolResult（工具返回，回灌模型窗口）/ truncateApprovalDetail（审批详情，推前端 UI）：超过上限时去中间、留头尾；
 *  3) 滚动摘要 —— ensureFitsWindow / compactToLine / compactBatch：
 *     当上下文 token 超过阈值时，把旧消息分批压缩成摘要，写入 messageArr[1] 的“滚动摘要槽”，
 *     并把快照落盘（含连续失败熔断，防止天价账单死循环）。
 *
 *  4) 任务锚（⟦DSC:TASK⟧，2026-12-21「压缩后丢任务→只读空转」事故治理）：最近 2 条有实质内容的
 *     用户指令原文由代码在每次压缩时原样保存在摘要槽槽首——压缩不改写、随槽进入摘要请求、
 *     没有新指令时沿用旧锚（见 anchorTaskInSlot / assembleSlot）；「目标/下一步」等叙述须与锚一致，
 *     用户对范围与时限的限定以其原话为准。锚是无损段：与实体索引同列代码侧回写位。
 *
 *  与 runAgent 的约定：messageArr[0] 为系统提示词、messageArr[1] 为滚动摘要槽、其余为活动消息。
 */
import { appConfig, resolveModelWindow } from "@/config/index.ts";
import { chatWithModelWithSummary } from "@/llm/model.ts";
import { estimateTokens, groupUnits, Msg, splitUntils } from "@/session/contextCore.ts";
import { msgText, degradeImagesForAux, collapseToText } from "@/session/contentParts.ts";
import { decayOldToolResults, buildContextMessages, sliceHeadNoSplit, sliceTailNoSplit } from "@/session/content.ts";
import { buildSystemPrompt } from "@/agent/systemPrompt.ts";
import { activeProvider } from "@/llm/model.ts";
import path from "path";
import { getRollingState, getCalibration, setRollingState } from "@/session/store.ts";
import { renderLedgerText } from "@/session/writeLedger.ts";
import { appendEvent } from "@/session/transcript.ts";
import { ensureOptions, RunAgentEvents, AuxUsageReporter, WindowCheckInfo } from "./type.ts";
import { UIEvent } from "@/observability/type.ts";
import { dispatch } from "@/tool/hooks.ts";

/** ANSI / OSC 转义序列（终端着色等） */
const ANSI_ESCAPE = /\u001b\[[\d;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;
/**
 * @description: 获取除主目录外，所有允许/可能被访问的代码库根目录。
 *  预留多根目录扩展位——当前恒返回空数组，relativizeWorkspacePathsInText 仅对 userWorkspaceDir 相对化。
 *  将来接入额外根目录时，在此填充并保证格式与 userWorkspaceDir 字节级对齐（盘符大写、正斜杠）。
 * @return {string[]} 根目录列表（当前为空数组）
 */
export const getFileAccessRoots = (): string[] => {
    const roots: string[] = [];
    // 整形：确保加进来的外部路径格式与 userWorkspaceDir 字节级对齐（盘符大写、正斜杠）
    return roots.map(r => {
        let norm = r.replace(/\\/g, '/');
        if (/^[a-z]:/i.test(norm)) {
            norm = norm.charAt(0).toUpperCase() + norm.slice(1);
        }
        return norm;
    });
}

/**
 * 将常见绝对路径替换为相对 workspace 的写法，缩短 system/tool 消息 token（optimize §3）
 * @param text 原始文本
 * @return 路径相对化后的文本；若 workspace 根解析失败则仅做 ANSI 剥离
 */
// ★ 根路径正则编译缓存（norm → RegExp）：工作区根进程内基本不变，原实现每次调用（每个工具结果
//   都要过 microcompact）都 new RegExp 重新编译。String.replace 对 /g 正则会自动重置 lastIndex，
//   缓存实例跨调用复用安全。正则 source/flags 逐字不变 → 替换结果与原实现逐字节一致。
const rootPathRegexCache = new Map<string, RegExp>();

export const relativizeWorkspacePathsInText = (text: string): string => {
    if (!text) return text;
    const roots = new Set<string>();
    try {
        roots.add(path.resolve(appConfig.userWorkspaceDir));
        for (const r of getFileAccessRoots()) {
            try {
                roots.add(path.resolve(r));
            } catch {
                /* ignore */
            }
        }
    } catch {
        return stripAnsi(text);
    }
    let out = text;
    for (const root of roots) {
        const norm = root.replace(/\\/g, "/");
        if (norm.length < 3) continue;
        let re = rootPathRegexCache.get(norm);
        if (!re) {
            re = new RegExp(
                norm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(\\/|\\\\|$)",
                "gi",
            );
            rootPathRegexCache.set(norm, re);
        }
        out = out.replace(re, "./$1");
    }
    return out;
}

/** ANSI 转义起始符 ESC(0x1B)：fromCharCode 常量，避免源码嵌不可见控制符。 */
const ANSI_ESC_CHAR = String.fromCharCode(27);

/** 剥离文本中的 ANSI / OSC 转义序列。 */
export function stripAnsi(text: string): string {
    // ★ 快速跳过：ANSI 转义必以 ESC(0x1B) 起头，串中无 ESC 则正则不可能命中——纯代码/日志文本
    //   此短路，省掉全串正则扫描。输出与原实现逐字节一致（replace 无匹配即原串）。
    if (!text || !text.includes(ANSI_ESC_CHAR)) return text;
    return text.replace(ANSI_ESCAPE, "");
}
/**
 * 单条消息内容微压缩：ANSI、多余空行、路径相对化。
 * ★ 刻意不做两类「破坏性压缩」（2026-09-11 缩进压塌修复）：
 *  - `[ \t]{3,}` → " " 空白压缩已摘除：read_file 输出为「padStart(5)行号: 原始行」，行号后那 1 个空格
 *    会与代码自身缩进连成连续空白串一起被压——任意 ≥2 空格缩进在模型视图中塌成 0~1 空格，嵌套层级
 *    信息彻底抹平（Python/YAML 缩进即语义、4 空格后端代码、Vue 模板深层嵌套全受灾）。曾是 edit_file
 *    多级容错层、「顶格」问题、同文件反复 read 的共同根因（自伤而非模型缺陷）。
 *  - `<!--...-->` 注释剥离已摘除：read_file 读 .vue/.html/.md 时模板注释/文档注释会被静默吞掉
 *    （模型看到只剩行号的空行）；web_fetch 已自带 htmlToMarkdown 转换，注释在那里已处理，无需通用剥离。
 * 保留的压缩均不伤代码结构：ANSI 转义（终端噪音）、连续 ≥3 空行折叠（罕见且不影响行号）、
 * 绝对路径相对化（纯省 token，信息无损）。
 * @param raw 原始内容
 * @return 压缩后的干净文本
 */
export function microcompactTextContent(raw: string): string {
    let s = stripAnsi(raw || "");
    s = relativizeWorkspacePathsInText(s);
    s = s.replace(/\n{3,}/g, "\n\n").trim();
    return s;
}
/**
 * @description: 工具返回消息超过最大值时，去除中间留头尾信息（自适应预算分配版）
 * @param {string} result 原始工具返回内容
 * @param {number} maxChars 最大允许字符数（选填，缺省时取 appConfig.MAX_TOOL_RESULT_CHARS）
 * @param {string} sidecarNote 侧车存档提示（选填）：toolExecution 已把截断前全文落盘时传入，
 *   拼进省略标记行，告知模型可用 recall 的 with_full 取回——截断不再是信息单方面丢失。
 * @return {string} 整形后的文本内容
 */
export const truncateToolResult = (result: string, maxChars?: number, sidecarNote?: string): string => {
    // 默认上限取 appConfig.MAX_TOOL_RESULT_CHARS。此前用 (MAX_HISTORY_TOKENS*0.06)*4.5 反推字符，
    // 既绕过了该配置项（使其沦为死配置、与 web 等工具的 16000 口径不一致），
    // 又依赖“1 token≈4.5 字符”的英文经验——对中文（≈1 字符/token）严重失真，已废弃。
    const finalMaxChars = maxChars ?? appConfig.MAX_TOOL_RESULT_CHARS;
    const newResult = microcompactTextContent(result)
    if (!newResult || newResult.length <= finalMaxChars) return newResult;

    const half = Math.floor(finalMaxChars / 2);
    const head = sliceHeadNoSplit(newResult, half);   // ★ 防劈代理对（2026-11-13 事故类）：孤立代理 = DeepSeek 400
    const tail = sliceTailNoSplit(newResult, half);
    const totalLines = newResult.split("\n").length;
    const omitted = Math.max(0, totalLines - head.split("\n").length - tail.split("\n").length);
    const note = sidecarNote ? `；${sidecarNote}` : '';

    return [head, "", `…(已省略中间约 ${omitted} 行，共 ${totalLines} 行${note})…`, "", tail].join("\n");
}


/**
 * @description: 审批详情（requireApproval 返回的 detail）超长时去中间、留头尾，
 *  防止上千行 old_str/new_str 全量经 SSE 推给前端导致单帧过大、渲染卡顿。
 *  与 truncateToolResult 的差异：不做 ANSI/路径微压缩（detail 是给人看的 diff，
 *  微压缩会篡改原文、干扰用户判断），仅按字符阈值头尾截断并标注折叠信息。
 * @param {string} detail 工具 requireApproval 生成的审批说明原文
 * @param {number} maxChars 最大允许字符数（默认 2000）
 * @return {string} 截断后的 detail；未超长则原样返回
 */
export const truncateApprovalDetail = (detail: string, maxChars = 2000): string => {
    if (!detail || detail.length <= maxChars) return detail;

    const half = Math.floor(maxChars / 2);
    const head = sliceHeadNoSplit(detail, half);   // ★ 防劈代理对（2026-11-13 事故类）
    const tail = sliceTailNoSplit(detail, half);
    const omitted = detail.length - maxChars;
    return `${head}\n\n[… 已折叠 ${omitted} 字符，完整改动请用 read_file 或核对工具参数 …]\n\n${tail}`;
}


/**
 * 批次摘要指令构造（纯函数，便于单测钉住契约）。
 *  ★ 状态序「完成了什么 → 正在做什么 → 下一步/受阻」：行式摘要自带检查点语义——这些行将来会被
 *    compactSlotNarrative 改写为结构化检查点，按状态写的行是更好的改写素材（旧版「用一行话」
 *    只压时间线，规划性信息在行内无固定位置）。
 *  ★ tailContext（贴尾框定）：紧邻保留区的最后一批，摘要模型明确知道自己在「为保留区补背景」，
 *    才会写出"改 export_csv 所需：CSV 为 GBK、价格列第 5 列"这种可直接用的背景，而非"讨论了
 *    CSV 编码问题"这种正确但无用的流水账。
 * @param tailContext 本批是否紧邻未压缩的保留区
 * @return 摘要指令文本
 */
export const batchSummaryPrompt = (tailContext?: boolean, planMode = false): string =>
    '概括以上对话与工具调用，按「完成了什么 → 正在做什么 → 下一步/受阻」的顺序写成一段。'
    + '必须原样保留关键实体名（文件路径、函数/类名、报错关键词）以便后续检索；'
    + (planMode
        ? '这是计划模式的调研批：接口字段名与类型、表格结构与行列、代码位置等供方案使用的具体事实，请原词保留在行内，不要概括成「讨论了某接口」式的流水账——后续检查点与实现方案都靠这些原词，不再重读原文；'
        : '')
    + '「已完成」里的建/改文件项必须出现在 ⟦DSC:LEDGER⟧（系统写入账本）里，账本为 0 时不得写任何此类项；'
    + (tailContext
        ? '这批摘要紧邻未压缩的保留区，请额外写明其中对紧随其后的近期工作有用的背景（已确认的约束、数据、结论）。'
        : '')
    + '对记不准的细节不要臆测，标注"(细节已归档)"即可。不要调用工具。';

/**
 * @description: 获取摘要
 * @param {Msg} batch // 需要形成摘要的上下文
 * @param {AbortSignal} signal // 是否停止
 * @param {boolean} tailContext // 是否紧邻保留区（贴尾批次附加「为保留区补背景」框定）
 * @param {boolean} planMode // 卡 3：计划模式分批摘要保事实（原词保留具体事实，不概括成流水账）
 * @return {*}
 */
export const compactBatch = async (batch: Msg[], signal?: AbortSignal, tailContext?: boolean, onAuxUsage?: AuxUsageReporter, planMode = false): Promise<string> => {
    const resp = await chatWithModelWithSummary(
        // ★ 辅助模型是 text-only：送前把 image part 降级为占位符——base64 绝不能进摘要批（烧钱且无意义）
        [...batch.map(degradeImagesForAux), { role: 'user', content: batchSummaryPrompt(tailContext, planMode) }],
        [],
        // ★ P0-2：aux usage 回传 run 级成本账（成本信任链：摘要调用不入账则预算被压缩打穿）
        { signal, onAuxUsage }
    );
    return `- ${resp.choices[0].message.content || ''}`;
}

// ==================== 滚动摘要槽 · 三段结构（实体索引 + 叙述 + 约束保护位） ====================
//
// ★ 设计动机：摘要自收敛（摘要的摘要）几乎必然丢实体名，而实体名恰是 recall 检索的查询词来源——
//   索引系统会在最需要它的超长会话里率先失效。故摘要槽分段分别治理：
//   · ⟦DSC:ARCHIVE-INDEX⟧ 实体索引：代码侧正则从被压缩原文【确定性提取】，只去重合并。索引段会随
//     摘要槽原样进入辅助压缩请求（作为合成档案上下文），但重建时按旧值原样回写、不被 LLM 改写——
//     见 assembleSlot（检索索引无损是硬约束，「无损」指输出侧）；
//   · ⟦DSC:ARCHIVE-NOTES⟧ 叙述：LLM 每轮压缩合成的结构化检查点（整段重写；行式摘要只是中间交换
//     格式，不落槽——见下方「检查点式摘要合成」）；
//   · ⟦DSC:CONSTRAINTS⟧ 约束保护位（P1-B，评审修复批 2026-11-19）：用户明示约束的「只增不删」位——
//     LLM 经检查点「约束与偏好」段发现新约束，代码侧 union 合并回写、压缩改写不触及（见
//     applyConstraintProtection）——「越聊越不听话」的根治位。
//   槽格式（parseSummarySlot 容忍无标记的旧格式——整体当叙述，实体索引/约束为空，向后兼容）：
//     ⟦DSC:ARCHIVE-INDEX⟧ <实体1> | <实体2> | ...
//     ⟦DSC:ARCHIVE-NOTES⟧
//     - 叙述行…
//     ⟦DSC:CONSTRAINTS⟧
//     - 用户明示的约束行…（段可为整段缺省）
//
//  · ⟦DSC:TASK⟧ 任务锚（2026-12-21「压缩后丢任务→只读空转」事故治理）：位于槽首（在 ARCHIVE-INDEX
//    标记之前），代码侧维护、压缩不改写——见下方 TASK_HEADER 与 anchorTaskInSlot。

// ==================== 任务锚 ⟦DSC:TASK⟧（2026-12-21「压缩后丢任务→只读空转」事故治理） ====================
//
// ★ 病理（当日 33M token 两次复现）：用户指令与工具结果同优先级滚动归档，几轮后指令被归档、
//   窗口里只剩「继续」；叙述段 800 字重写区把「记录一下，以后再改」改写成「立即修复+已修」——
//   模型每轮重新找「我该干什么」，读满窗口就压缩、任务又丢，空转循环。治理 = 指令原文由代码保真：
//   · 锚内容 = 最近 TASK_ANCHOR_KEEP 条「有实质内容的用户指令」原文（非 user / 空文本 / 系统注入 /
//     纯续跑词不计），每次压缩时扫描本轮全部活动消息（归档区 + 保留区）合并进槽（anchorTaskInSlot）；
//   · 锚随槽进入摘要请求（叙述合成模型能读到它，「目标/下一步」与它一致），重建时按旧值原样回写
//     （assembleSlot 透传，applyConstraintProtection / mergeSummarySlot 出口共用）——锚无损是硬约束；
//   · 槽结构防护：指令原文里的 ⟦ 与标签冒号入槽前做同长替换（防原文冒充槽标记/条目标签行），
//     超长截断防劈代理对（sliceHeadNoSplit）并标注可 recall 取回。

export const TASK_MARK = '⟦DSC:TASK⟧';
const TASK_HEADER = '⟦DSC:TASK⟧ 用户指令原文（系统原样保留，压缩不改写）——「目标/下一步」须与它一致，用户对范围与时限的限定（如「先记录、以后再改」「只验证不改代码」）以其原话为准：';
const TASK_LABELS = ['- 最近一条：', '- 此前一条：'] as const;
const TASK_ANCHOR_KEEP = 2;
const TASK_ANCHOR_MAX_CHARS = 1500;
/** ★ 卡 1b（2026-12-29 蚂蚁 DS 漂移治理）：已批准方案单独预算。方案经批准后原样成为实现阶段的任务指令
 *  （两宿主实现轮 prompt 前缀「（用户已批准以下方案」），是要执行的任务本身而非转述——1500 字上限会把
 *  字段名/表结构等写代码要用的事实切掉（12-28 取证：2030 字提纲被截断后实现 run 零写入空转）。 */
const TASK_PLAN_MAX_CHARS = 8000;
/** 已批准方案实现轮 prompt 前缀（宿主两处拼法的公共开头；本文件内判定，不从宿主 import）。
 *  provider-env.test.ts 钉住该前缀原文。 */
const APPROVED_PLAN_PREFIX_RE = /^（用户已批准以下方案/;

/** 实体索引去重后的全局上限（超限按 LRU 淘汰：最久未使用的先出——见下方 usage 表；无表退化保新弃旧） */
const ARCHIVE_INDEX_MAX_ENTRIES = 120;
/** 单批次提取的实体数上限（防一个巨型工具结果把索引撑爆） */
const ARCHIVE_INDEX_BATCH_CAP = 60;

/** 实体入索长度下限：ASCII 实体 3 字符起（2 字符误报率高），含 CJK 的 2 字符即可（中文词信息密度高） */
const entityMinLen = (s: string): number => (/[一-鿿]/.test(s) ? 2 : 3);

/** 实体入索长度上限（P1-C）：超过不再整条丢弃，压缩为「前缀 + 哈希尾」。
 *  Windows 深路径常态超 60 字符——旧实现整条丢弃永久掐断 recall 的查询词线索（评审 P1-C）。 */
const ENTITY_MAX_CHARS = 60;
/** 压缩形态保留的前缀长度：44 + `~` + 8 位哈希 = 53 ≤ 上限，前缀仍是原实体的可检索子串 */
const ENTITY_KEEP_CHARS = 44;

/** FNV-1a 32bit → 8 位 hex（确定性、跨重启稳定；仅用于索引去重歧义消除，非安全哈希）。 */
const fnv1aHex = (s: string): string => {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return (h >>> 0).toString(16).padStart(8, '0');
};

/** 超长实体压缩（P1-C）：截前缀 + `~` + 全文哈希尾——前缀保可匹配性（recall 按子串命中原文），
 *  哈希尾保跨轮去重稳定（同一长路径再提取产出同一形态）与同前缀不同路径的歧义消除。 */
const compressLongEntity = (s: string): string =>
    `${sliceHeadNoSplit(s, ENTITY_KEEP_CHARS)}~${fnv1aHex(s)}`;

/**
 * 从待压缩消息中确定性提取检索实体（召回辅助，尽力而为，纯代码零 LLM）：
 *  ① 文件路径（含 CJK 路径段，如 src/工具/解析器.ts）；② 反引号/引号包裹的强调词与报错原文
 *  （中文引号「」『』“” 也收——中文会话报错原文常无反引号）；③ 无空白的单引号串（错误码/token，
 *  如 'ECONNRESET'——带空白的单引号串不收，撇号散文误报太多）；④ URL；⑤ 中文连续实体串（≤14 字，
 *  更长的多为散文句段不宜做检索词）。大小写归一去重（recall 检索本身大小写不敏感，索引同口径）。
 *
 *  扫描面分两层（★ base64 三不进红线延续：只扫 text 视图，不 stringify parts）：
 *  - contentText（消息正文 = assistant/user 叙述 + 工具结果原文）：全部五类候选；
 *  - argsText（tool_calls 的 arguments JSON）：仅路径/反引号/URL 三类高置信候选——双引号在 JSON
 *    里是键值包装符，提取会把 "path"/"old_str" 等键名全灌进索引；中文实体同理（edit 中文注释文件
 *    时 old_str 片段会挤爆名额）。
 */
export const extractArchiveEntities = (batch: Msg[]): string[] => {
    let contentText = '';
    let argsText = '';
    for (const m of batch) {
        // ★ 多模态防泄漏：只扫 text 视图——JSON.stringify 会把 dataURL base64 灌进正则扫描面
        if (m.content) contentText += ` ${msgText(m.content)}`;
        const calls = (m as any).tool_calls;
        if (Array.isArray(calls)) for (const c of calls) argsText += ` ${c?.function?.name ?? ''} ${c?.function?.arguments ?? ''}`;
    }
    const found: string[] = [];
    const seen = new Set<string>(); // 小写归一键（保留首个原始写法；与 recall 大小写不敏感检索同口径）
    const push = (raw: string) => {
        const s0 = raw.trim();
        if (!s0 || s0.length < entityMinLen(s0) || seen.has(s0.toLowerCase()) || s0.includes('|')) return;
        // ★ 版本号形态过滤：末段纯数字/点（如 UA 碎片 AppleWebKit/537.36、Chrome/152.0.0.0）恰似
        //   「路径+数字扩展名」会被路径正则误收，挤占 120 条实体名额（真实索引中曾占 ~10 条）。
        const lastSeg = s0.split(/[\\/]/).pop() ?? '';
        if (/^[\d.]+$/.test(lastSeg)) return;
        // ★ P1-C：超长实体不再整条丢弃——压缩为「前缀~哈希尾」保可匹配性与去重稳定性。
        //   版本号过滤按原文判定（压缩形态末段是哈希，可能恰为纯数字）。
        const s = s0.length > ENTITY_MAX_CHARS ? compressLongEntity(s0) : s0;
        if (seen.has(s.toLowerCase())) return;
        seen.add(s.toLowerCase());
        found.push(s);
    };
    // 扫描面拆分后按置信度从高到低提取（高置信候选优先占满 60/批名额）
    const scanSurfaces = [contentText, argsText];
    for (const text of scanSurfaces) {
        // 文件路径：须含路径分隔符且带扩展名；路径段放行 CJK（中文文件名/目录入索引）
        for (const m of text.match(/(?:[A-Za-z]:)?[\w.\-一-鿿]+(?:[/\\][\w.\-一-鿿]+)+\.[A-Za-z0-9]{1,6}/g) ?? []) push(m);
        // 反引号包裹的强调词（模型自己标注的实体，置信度高）
        for (const m of text.match(/`([^`\n]{2,48})`/g) ?? []) push(m.slice(1, -1));
        // URL（截到空白/引号/常见中文标点止）
        for (const m of text.match(/https?:\/\/[^\s"'<>（）【】，。]+/g) ?? []) push(m);
    }
    // 以下两类只扫正文（argsText 是 JSON，双引号/中文实体噪声见函数头说明）
    const text = contentText;
    // 双引号 + 中文引号包裹的强调词/报错原文（模型与用户标注的实体，中文会话常不加反引号）
    for (const m of text.match(/"([^"\n]{2,48})"/g) ?? []) push(m.slice(1, -1));
    for (const m of text.match(/[「“]([^」”\n]{2,48})[」”]/g) ?? []) push(m.slice(1, -1));
    // 单引号且内容无空白：错误码/枚举/token（'ECONNRESET'）；含空白不收（撇号散文误报如 don't … don't）
    for (const m of text.match(/'([^'\n]{2,48})'/g) ?? []) if (!m.slice(1, -1).includes(' ')) push(m.slice(1, -1));
    // 中文实体：CJK 连续串整段 ≤14 字才收（更长的多为散文句段，截片段也是噪声，不做查询词）
    for (const m of text.match(/[一-鿿][一-鿿0-9A-Za-z_]+/g) ?? []) if (m.length <= 14) push(m);
    return found.slice(0, ARCHIVE_INDEX_BATCH_CAP);
}

// ==================== 写入账本段 ⟦DSC:LEDGER⟧（卡 2，2026-12-29 蚂蚁 DS 漂移治理） ====================
//
// ★ 病理：第二次压缩的检查点凭空写「[x] 新建 craft-item-config/」这类已完成项，而该 run 一次写工具
//   都没执行——进度由摘要模型自述、没有代码侧事实源，模型压缩后满盘找不存在的文件。治理 = 每次成功
//   写工具回执追加进会话目录 sidecar（session/writeLedger.ts），压缩时把最新账本刷进槽的 LEDGER 段：
//   ① 代码生成、LLM 改写叙述不触及（与任务锚/约束段同待遇，assembleSlot 透传）；
//   ② 刷新只发生在压缩路径（合成请求发出前，摘要模型看得到事实）；跨 run 重建（content.ts
//      buildContextMessages）不刷新——message[1] 在 run 边界一旦变化，整段历史缓存前缀作废；
//   ③ 文案口径恒为「截至本次压缩」。零写入显式写「0 次」（零写入会话最容易被虚构「已完成」）。
export const LEDGER_MARK = '⟦DSC:LEDGER⟧';

/** 解析摘要槽为 { index, notes, constraints, task, ledger }。无标记的旧格式（或空槽）→ 全部当叙述，索引/约束/任务锚/账本为空；
 *  任务锚段位于槽首（⟦DSC:TASK⟧ 标记行在 ARCHIVE-INDEX 标记之前），正文 = 头部行之后到索引标记之前。 */
export const parseSummarySlot = (content: string): { index: string[]; notes: string; constraints: string[]; task: string; ledger: string } => {
    const raw = content ?? '';
    const idxMark = raw.indexOf('⟦DSC:ARCHIVE-INDEX⟧');
    const notesMark = raw.indexOf('⟦DSC:ARCHIVE-NOTES⟧');
    const consMark = raw.indexOf('⟦DSC:CONSTRAINTS⟧');
    if (idxMark === -1 || notesMark === -1 || notesMark < idxMark) return { index: [], notes: raw, constraints: [], task: '', ledger: '' };
    // 任务锚段解析（卡 A）：锚正文 = 含 TASK_MARK 的头部行【之后】到索引标记之前，trim——按行切，
    // 头部行措辞可调不破解析。无锚槽 task 为空串。
    const taskMark = raw.indexOf(TASK_MARK);
    let task = '';
    if (taskMark !== -1 && taskMark < idxMark) {
        const lineEnd = raw.indexOf('\n', taskMark);
        task = raw.slice(lineEnd === -1 ? raw.length : lineEnd + 1, idxMark).trim();
    }
    const indexText = raw.slice(idxMark + '⟦DSC:ARCHIVE-INDEX⟧'.length, notesMark);
    // 标记行内嵌使用指引（首行，供模型阅读），实体列表自第二行起按 | 分隔——指引不得混入实体元素
    const entityText = indexText.includes('\n') ? indexText.slice(indexText.indexOf('\n') + 1) : '';
    // ★ 卡 2：账本段（LEDGER）位于槽尾——约束段的解析从此「切到 LEDGER 标记即止」（旧槽无此段，
    //   行为与原「切到串尾」逐字节一致，零回归）。
    const ledgerMark = raw.indexOf(LEDGER_MARK);
    // ★ 修复（2026-12-29 真机强制压缩实证，arm4）：叙述段结尾 = 约束标记 / 账本标记中「位于叙述标记之后」的最早者。
    //   旧写法只认约束标记——槽有账本段而无约束段（每个会话的首次压缩必为此形态：旧槽尚无约束）时，叙述
    //   一路切到串尾、把账本段吞进 notes；随后 mergeSummarySlot / 合成出口再按 parsed.ledger 装配一份，
    //   槽尾账本段重复两遍（压缩事件与 state.json 里 ⟦DSC:LEDGER⟧ 各 2 处）。单测当时只覆盖「约束+账本」
    //   同在的槽，漏了这组合。无约束且无账本的旧槽：两标记皆 -1 → 仍切到串尾，逐字节不变（零回归）。
    const notesEnd = [consMark, ledgerMark].reduce((a, m) => (m > notesMark && (a === -1 || m < a) ? m : a), -1);
    const notesRaw = raw.slice(notesMark + '⟦DSC:ARCHIVE-NOTES⟧'.length, notesEnd !== -1 ? notesEnd : raw.length);
    // 叙述段后有系统段（约束 / 账本）时清理切分残留的尾随换行（其后无系统段的旧格式路径不动，零回归）
    const notes = (notesEnd !== -1 ? notesRaw.replace(/\n+$/, '') : notesRaw).replace(/^\n+/, '');
    // 约束保护位段（P1-B）：标记行独占一行，约束行逐行紧随其后
    const constraints = consMark > notesMark
        ? raw.slice(consMark + '⟦DSC:CONSTRAINTS⟧'.length, ledgerMark > consMark ? ledgerMark : raw.length).split('\n').map(s => s.trim()).filter(Boolean)
        : [];
    const index = entityText.split('|').map(s => s.trim()).filter(Boolean);
    // 账本段正文 = 标记行之后到串尾（trim 首尾空白；无此段 = ''——装配零增量，旧槽逐字节不变）
    const ledger = ledgerMark !== -1
        ? raw.slice(ledgerMark + LEDGER_MARK.length, raw.length).replace(/^\n+/, '').replace(/\n+$/, '').trim()
        : '';
    return { index, notes, constraints, task, ledger };
}

// ==================== 实体索引 LRU 使用频次（P1-C，评审修复批 2026-11-19） ====================
//
// ★ 旧满编策略「保新弃旧」的三宗罪（评审 P1-C）：早期路径满编后永久消失、不会因后续需要被找回；
//   而「被用过」恰是「对当前工作仍有价值」的最强信号。use 事件两来源：
//   ① recall 查询命中（touchArchiveIndexOnQuery——模型按索引线索检索成功 = 该线索仍在服役）；
//   ② 再合并时出现在新归档批次（mergeSummarySlot 内：新实体 tick = 最新）。
// 进程内存活（重启即失）：缺表/无表时按槽内位置赋序（靠前=新入档）重建近似时序，退化行为
// = 保新弃旧（与旧实现等价），不会更差。

/** 每 session 一份：实体小写键 → 最后使用 tick（单调递增计数器）。 */
export type ArchiveIndexUsage = { tick: Map<string, number>; counter: number };

const indexUsageBySession = new Map<string, ArchiveIndexUsage>();

/** 会话级使用表容量上限（★ 终审 P2，2026-11-19）：长驻宿主（VSCode）不重启、且 spawn_agent /
 *  workflow 每次派生新 subSessionId——Map 只增不减会无界增长。取 200（远超单会话并发量级），
 *  超出按插入顺序淘汰最旧会话（Map 天然保序）；被淘汰的会话只是退回「无表 → 保新弃旧」退化行为，
 *  不会更差，且下次合并会惰性重建。 */
const INDEX_USAGE_MAX_SESSIONS = 200;

/** 取（惰性建）某会话的索引使用表——ensureFitsWindow 压缩路径与测试共用。 */
export const getArchiveIndexUsage = (sessionId: string): ArchiveIndexUsage => {
    let u = indexUsageBySession.get(sessionId);
    if (!u) {
        u = { tick: new Map(), counter: 0 };
        indexUsageBySession.set(sessionId, u);
        while (indexUsageBySession.size > INDEX_USAGE_MAX_SESSIONS) {
            const oldest = indexUsageBySession.keys().next().value;
            if (oldest === undefined) break;
            indexUsageBySession.delete(oldest);
        }
    }
    return u;
};

/** recall 查询命中后触达索引实体（双向子串命中即视为「该线索被用过」），LRU 淘汰据此保活。 */
export const touchArchiveIndexOnQuery = (sessionId: string, query: string): void => {
    const q = query.trim().toLowerCase();
    if (!q) return;
    const usage = getArchiveIndexUsage(sessionId);
    for (const entity of usage.tick.keys()) {
        if (entity.includes(q) || q.includes(entity)) usage.tick.set(entity, usage.counter++);
    }
};

/**
 * 合并一轮新归档的实体索引：去重合并（新实体优先）；满编按 LRU 淘汰（usage 表缺失时退化保新弃旧）。
 *  noteLine 为空 → 仅做索引合并，叙述原样保留（检查点路线下叙述由 synthesizeSlotNarrative
 *  整段重写，不再逐行追加；传行只为兼容旧调用形态）。
 */
export const mergeSummarySlot = (oldContent: string, noteLine: string, newEntities: string[], usage?: ArchiveIndexUsage): string => {
    const { index, notes, constraints, task, ledger } = parseSummarySlot(oldContent);
    // tick 登记：旧实体保留既有 tick，缺表者按位置赋序（倒序遍历 → 位置越靠前 tick 越大 = 越新入档）；
    // 新实体 = 本轮归档即最新使用。
    if (usage) {
        for (let i = index.length - 1; i >= 0; i--) {
            const k = index[i].toLowerCase();
            if (!usage.tick.has(k)) usage.tick.set(k, usage.counter++);
        }
        for (const e of newEntities) usage.tick.set(e.toLowerCase(), usage.counter++);
    }
    const merged: string[] = [];
    const seen = new Set<string>(); // 小写归一（与提取端、recall 大小写不敏感检索同口径，README.md/readme.md 不再各占名额）
    for (const e of [...newEntities, ...index]) {
        if (!e || seen.has(e.toLowerCase())) continue;
        seen.add(e.toLowerCase());
        merged.push(e);
    }
    // 满编淘汰：LRU（tick 最小 = 最久未用先出；同时清出使用表防无界增长）。
    // 无 usage 表（旧调用形态/直测）退化为保新弃旧——尾部即最旧，行为与旧实现逐字节一致。
    if (merged.length > ARCHIVE_INDEX_MAX_ENTRIES) {
        const drop = new Set<string>();
        if (usage) {
            const t = (e: string): number => usage.tick.get(e.toLowerCase()) ?? -1;
            for (const e of [...merged].sort((a, b) => t(a) - t(b)).slice(0, merged.length - ARCHIVE_INDEX_MAX_ENTRIES)) {
                drop.add(e.toLowerCase());
            }
        } else {
            for (let i = ARCHIVE_INDEX_MAX_ENTRIES; i < merged.length; i++) drop.add(merged[i].toLowerCase());
        }
        for (const k of drop) usage?.tick.delete(k);
        const kept = merged.filter(e => !drop.has(e.toLowerCase()));
        merged.length = 0;
        merged.push(...kept);
    }
    const newNotes = noteLine ? (notes ? `${notes}\n${noteLine}` : noteLine) : notes;
    // ★ 卡 A：任务锚与 P1-B 约束保护位段一并经 assembleSlot 透传（与手拼 parts 输出逐字节一致——
    //   TASK_HEADER/task 置于槽首；约束段此处不增不改，只保段不丢，union 由合成路径做）；
    //   ★ 卡 2：写入账本段同待遇透传（槽尾原样回写，LLM 不触及）
    return assembleSlot(merged, newNotes, constraints, task, ledger);
}

// ==================== 检查点式摘要合成（借 pi 的 checkpoint / SUMMARIZATION+UPDATE 语义） ====================
//
// ★ 每轮压缩的叙述段产出统一为「结构化检查点」，行式摘要降级为纯中间交换格式、不落槽：
//     旧消息 ──16K 分批(compactToLine)──▶ 状态序行 ──合成──▶ 检查点（槽叙述段唯一形态）
//   合成 = 本轮新行 + 旧检查点（system 档案的 ⟦DSC:ARCHIVE-NOTES⟧ 段）→ 整段重写。
//   首轮无旧检查点走生成语义，后续走更新语义（保留已有、已完成移入"已完成"、刷新下一步、丢过期）——
//   同一 prompt 的两个变体，无分支路径。旧实现（行追加 + 槽超 2000 才自收敛）有两处硬伤：
//   首轮起槽里就是行堆、全局状态靠续接模型自行归纳；自收敛复用「一行话概括对话」任务书压一摞摘要行，
//   ~2000 token 压到百余 token 无差别蒸发。检查点整段重写把信息分级保留（丢过期时间线、留决策框架）。
//   实体索引段随槽进请求、重建时按旧值原样回写（无损红线在输出侧，见 assembleSlot）；2000 token 自收敛阈值保留作安全网。

/** 检查点输出字数预算：防合成结果膨胀吃窗口（中文 1 字≈1 token，约对应 800 token）。 */
const CHECKPOINT_MAX_CHARS = 800;

/**
 * ★ 卡 3（2026-12-29 调研阶段收敛治理）：计划模式检查点字数预算。计划模式的检查点要额外带
 * 「已查实事实」清单（接口字段名与类型、表格结构、代码位置——方案写作的原词素材），800 字装不下；
 * 6000 字清单 ≈ 6000 token，压缩后模型凭清单直接写方案、不再重读归档原文（复测病灶：压缩后 29 次
 * 读文件 21 次重读）。普通模式维持 800 不变。
 */
const CHECKPOINT_PLAN_MAX_CHARS = 6000;
/** 计划模式合成请求的 aux 输出上限：端点默认（DS 4K / GLM 旧 flash 档 1024）装不下 6000 字清单
 *  会被静默掐断（finish_reason=length），8192 = deepseek 系硬上限。仅计划模式传（普通模式不带
 *  max_tokens 键，请求体逐字节不变）。 */
const SUMMARY_PLAN_MAX_OUTPUT_TOKENS = 8192;

// ==================== 约束保护位（P1-B，评审修复批 2026-11-19） ====================
//
// 「越聊越不听话」的根治位：用户明示的约束旧路线下躺在摘要重写区——每次压缩都是一次有损重写，
// 800 字预算 + 「可删除过期细节」授权让「约束与偏好」段单调衰减（"(无)" 是合法输出且无校验），
// 信息单调递减且不可逆。摘要槽加第三段 ⟦DSC:CONSTRAINTS⟧，与 ⟦DSC:ARCHIVE-INDEX⟧ 同构：
//  · LLM 只负责在新归档中发现约束（经检查点「约束与偏好」段表达，无新 LLM 契约）；
//  · 代码侧 union 合并只增不删——段随槽进请求、重建时按代码侧合并结果回写，压缩改写不触及；
//  · 立即缓解同步内置：压缩产物约束段行数缩水 → 旧行 splice 回新检查点（检查点自身不缩水）。

const CONSTRAINTS_HEADING = '## 约束与偏好';
/** 约束保护位条数上限：约束句天然少量（两位数封顶），防极端会话无界侵蚀槽空间；封顶保先（旧约束优先） */
const CONSTRAINTS_MAX_LINES = 40;
/** "(无)" 类占位行（CHECKPOINT_FORMAT 允许的合法输出）不入保护位 */
const CONSTRAINT_PLACEHOLDER_RE = /^[-*]?\s*[「'"]?\(?无\)?[」'"]?$/;
/**
 * ★ P1-C 撤销标记（评审终审 2026-11-19）：`- [撤销] <原约束原文>` → 从保护位剔除该条。
 *
 *  为何必需：「只增不删」使保护位单调膨胀——用户说「现在可以改 UI 了」，旧约束「不要动 UI」
 *  仍会永久留在槽里（封顶保先 = 最旧的优先，方向恰好与用户最新意图相反）。撤销标记是唯一退出通道。
 *
 *  为何不做自动衰减（连续 2 次「(无)」即清空）：LLM 单次漏写约束段就会误将用户红线清掉
 *  （那是本保护位要防的事故本身）；显式标记才能区分「用户真的撤销」与「模型忘了写」。
 */
const CONSTRAINT_REVOKE_RE = /^[-*]\s*\[(?:撤销|失效|取消|作废|revoke|revoked)\]\s*(.+)$/i;

/** 从检查点文本抽取「约束与偏好」段行（保序保原样；遇下一级标题即止；占位行/撤销行不入）。 */
export const extractConstraintLines = (notes: string): string[] => {
    const out: string[] = [];
    let inSection = false;
    for (const l of (notes ?? '').split('\n')) {
        const t = l.trim();
        if (/^#{1,6}\s/.test(t)) { inSection = t.replace(/^#{1,6}\s*/, '').startsWith('约束与偏好'); continue; }
        if (!inSection || !t) continue;
        if (CONSTRAINT_REVOKE_RE.test(t)) continue; // 撤销行不是约束，由 extractConstraintRevokes 消费
        if (!CONSTRAINT_PLACEHOLDER_RE.test(t.replace(/^[-*]\s*/, '').trim())) out.push(t);
    }
    return out;
};

/** 从检查点文本抽取撤销声明（全文扫，不限段——撤销行写在哪里都算数）。 */
export const extractConstraintRevokes = (notes: string): string[] => {
    const out: string[] = [];
    for (const l of (notes ?? '').split('\n')) {
        const m = CONSTRAINT_REVOKE_RE.exec(l.trim());
        if (m && m[1]?.trim()) out.push(m[1].trim());
    }
    return out;
};

/** 约束行归一键（去列表符/空白归一/小写）——union 去重口径（措辞微调视为同条，只保留先入形态） */
const constraintKey = (line: string): string =>
    line.trim().replace(/^[-*]\s*/, '').replace(/\s+/g, ' ').toLowerCase();

/** 约束 union（保序：先入者在前、新条目追加；按归一键去重；封顶保先——旧约束优先于新表述）。
 *  revokes：归一化后的被撤销条键——命中则从输出剔除（含旧槽旧段里的同条）。 */
const unionConstraints = (groups: string[][], revokes: Set<string> = new Set()): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const g of groups) {
        for (const l of g) {
            const k = constraintKey(l);
            if (!k || seen.has(k) || revokes.has(k)) continue;
            seen.add(k);
            out.push(l.trim());
            if (out.length >= CONSTRAINTS_MAX_LINES) return out;
        }
    }
    return out;
};

/** 把约束行回写进检查点文本的「约束与偏好」段：有段则整段替换（缺失旧行即补回），无段则重建
 *  （插在「## 进度」之前；无「## 进度」则插在「## 目标」段后；再无则置顶）。 */
const spliceConstraintSection = (notes: string, sectionLines: string[]): string => {
    if (sectionLines.length === 0) return notes;
    const section = [CONSTRAINTS_HEADING, ...sectionLines];
    const lines = notes.split('\n');
    const startIdx = lines.findIndex(l => /^#{1,6}\s*约束与偏好/.test(l.trim()));
    if (startIdx !== -1) {
        let endIdx = lines.length;
        for (let i = startIdx + 1; i < lines.length; i++) {
            if (/^#{1,6}\s/.test(lines[i].trim())) { endIdx = i; break; }
        }
        lines.splice(startIdx + 1, endIdx - startIdx - 1, ...sectionLines);
        return lines.join('\n');
    }
    const progressIdx = lines.findIndex(l => /^#{1,6}\s*进度/.test(l.trim()));
    if (progressIdx !== -1) { lines.splice(progressIdx, 0, ...section, ''); return lines.join('\n'); }
    const goalIdx = lines.findIndex(l => /^#{1,6}\s*目标/.test(l.trim()));
    if (goalIdx !== -1) {
        let insertAt = goalIdx + 1;
        while (insertAt < lines.length && lines[insertAt].trim() && !/^#{1,6}\s/.test(lines[insertAt].trim())) insertAt++;
        lines.splice(insertAt, 0, '', ...section);
        return lines.join('\n');
    }
    return [...section, '', ...lines].join('\n');
};

/**
 * P1-B 约束保护位合并（三条合成路径共用出口——新归档合成 / 叙述改写 / 自收敛安全网）：
 *  1) union 三源：旧槽 CONSTRAINTS 段（既有保护位，永不被改写）+ 旧检查点「约束与偏好」段
 *     （迁移种子：启用保护位前的存量会话首轮即收编）+ 新检查点「约束与偏好」段（本轮 LLM 发现）；
 *  2) 立即缓解：新检查点约束段行数 < 旧段 → union 整段回写新检查点（旧行缺失即补回，自身不缩水）；
 *  3) 装配时约束段与索引段同为代码侧回写——LLM 改写叙述不触及（只增不删）。
 */
export const applyConstraintProtection = (oldSlotContent: string, index: string[], newNotes: string): string => {
    const parsed = parseSummarySlot(oldSlotContent);
    const oldSection = extractConstraintLines(parsed.notes);
    const newSection = extractConstraintLines(newNotes);
    // 撤销声明（旧/新检查点两处都认）：命中即从 union 剔除，并强制回写——否则旧行会因
    // 「newSection 未缩水」而不触发 splice，撤销形同无效。
    const revokes = new Set(
        [...extractConstraintRevokes(parsed.notes), ...extractConstraintRevokes(newNotes)].map(constraintKey).filter(Boolean),
    );
    const union = unionConstraints([parsed.constraints, oldSection, newSection], revokes);
    const repairedNotes = (newSection.length < oldSection.length || revokes.size > 0)
        ? spliceConstraintSection(newNotes, union)
        : newNotes;
    // ★ 卡 A：任务锚随槽透传（parsed.task 按旧值原样回写，锚无损硬约束）；★ 卡 2：账本段同待遇
    return assembleSlot(index, repairedNotes, union, parsed.task, parsed.ledger);
};

// ==================== 任务锚落槽与取回（卡 A 函数区） ====================

/** 续跑 / 附和词——不构成任务内容；压缩后窗口里只剩这类消息时，任务线索只能靠任务锚。 */
const CONTINUATION_RE = /^(?:\s|请|那|嗯|，|,|。|\.|!|！|~|～)*(?:(?:继续|接着|往下|go\s*on|continue|proceed|keep\s*going|next|ok(?:ay)?|好的|好|嗯+|行|可以|是的?|对|没错|yes|no|[yn])[啊呀吧呢哦啦，,。.!！~～\s]*)+$/i;
/** 系统注入的 user 角色消息（read_image 跟随图等）——不是用户说的。 */
const SYSTEM_INJECTED_RE = /^\s*[（(]\s*系统注入\s*[:：]/;

/** 单条用户消息的指令文本：非 user / 空 / 系统注入 / 纯续跑词 → null。只取 text 视图（base64 三不进红线）。 */
const directiveTextOf = (m: Msg): string | null => {
    if (!m || m.role !== 'user') return null;
    const text = msgText(m.content).trim();
    if (!text || SYSTEM_INJECTED_RE.test(text) || CONTINUATION_RE.test(text)) return null;
    // 槽结构防护：原文里的 fence 起始符 / 条目标签行不得冒充槽标记（换成形近字符，可读性不变）
    return text.replace(/⟦/g, '［').replace(/^(\s*)- (最近一条|此前一条)：/gm, '$1- $2﹕');
};

/** 首条指令是否为「已批准方案」实现轮 prompt（卡 1c：批准后的实现 run 不再被引导先规划/先复核）。
 *  agentNudges.ts 同款判定从此取，不复制正则。 */
export const isApprovedPlanDirective = (text: string): boolean => APPROVED_PLAN_PREFIX_RE.test(String(text ?? ''));

/** 截断到上限（防劈代理对）；超长在尾部标注可 recall 取回。
 *  已批准方案指令给单独预算 TASK_PLAN_MAX_CHARS，普通指令维持 TASK_ANCHOR_MAX_CHARS。 */
const clipDirective = (text: string): string => {
    const max = APPROVED_PLAN_PREFIX_RE.test(text) ? TASK_PLAN_MAX_CHARS : TASK_ANCHOR_MAX_CHARS;
    return text.length <= max ? text
        : `${sliceHeadNoSplit(text, max)}…（后略，完整原文可 recall 检索）`;
};

/** 任务锚段文本 → 指令条目（旧 → 新）；标签行起一条，其余行是上一条的续行。无锚 → 空数组。 */
export const parseTaskAnchors = (task: string): string[] => {
    const out: string[] = [];
    for (const line of String(task ?? '').split('\n')) {
        if (line.startsWith(TASK_LABELS[0])) out.push(line.slice(TASK_LABELS[0].length));
        else if (line.startsWith(TASK_LABELS[1])) out.push(line.slice(TASK_LABELS[1].length));
        else if (out.length) out[out.length - 1] += `\n${line}`;
    }
    return out;
};

/**
 * 任务锚落槽（每次压缩调用一次）：扫描本轮全部活动消息（归档区 + 保留区，旧 → 新）里最新的实质用户指令
 * 原文，与旧锚条目合并（同文去重，保留最近 TASK_ANCHOR_KEEP 条）。本批没有新指令 → 原样返回（逐字节不变，
 * 旧槽无锚时槽格式零增量）。扫描面只取 text 视图——base64 绝不进槽。
 */
export const anchorTaskInSlot = (slotContent: string, msgs: Msg[]): string => {
    const parsed = parseSummarySlot(slotContent);
    const found: string[] = [];
    for (const m of msgs) { const t = directiveTextOf(m); if (t) found.push(clipDirective(t)); }
    if (found.length === 0) return slotContent;
    const merged = [...parseTaskAnchors(parsed.task), ...found]
        .filter((e, i, arr) => arr.lastIndexOf(e) === i).slice(-TASK_ANCHOR_KEEP);
    const task = merged.map((e, i) => `${i === merged.length - 1 ? TASK_LABELS[0] : TASK_LABELS[1]}${e}`).join('\n');
    // ★ 卡 2：账本段随槽透传（锚落槽不改写账本）
    return assembleSlot(parsed.index, parsed.notes, parsed.constraints, task, parsed.ledger);
};

/** 摘要槽 → 最近一条用户指令原文（单行化 + 截断；无锚返回空串）。供强制交还文案带出「它以为在干什么」。 */
export const latestTaskAnchor = (slotContent: unknown, maxChars = 200): string => {
    const entries = parseTaskAnchors(parseSummarySlot(typeof slotContent === 'string' ? slotContent : '').task);
    return sliceHeadNoSplit((entries[entries.length - 1] ?? '').replace(/\s+/g, ' ').trim(), maxChars);
};

/** ensureSummarySlot 塞的占位文本——出现在叙述段位置时不算既有检查点（防被当上下文喂给合成模型）。 */
const SLOT_PLACEHOLDER = 'SYSTEM_ROLLING_SUMMARY_SLOT';

/** 检查点输出格式骨架（行式/直通两路线共享；缺段即静默丢类信息）。 */
const CHECKPOINT_FORMAT =
    '严格按以下格式输出：\n\n'
    + '## 目标\n[用户要完成什么；多任务分段列出。用户对范围/时限的限定须原词保留——原话是「先记录、以后再改」就只能写「登记待办（用户原话「记录一下，后面改」→ 本轮不改代码）」，不得写成「修复」，更不得凭空标「已修」]\n'
    + '## 约束与偏好\n- [用户明示的约束、偏好与技术要求；无则写"(无)"]\n'
    + '  （用户明确撤销/取消某条旧约束时，写 `- [撤销] <该约束原文>`；这类行不进保护位，仅用于剔除）\n'
    + '## 进度\n### 已完成\n- [x] [已完成的事项；只收有工具结果或提交佐证的，仅讨论过/打算过的不算]\n### 进行中\n- [ ] [进行中的事项及其最新状态]\n### 受阻\n- [卡点；无则写"(无)"]\n'
    + '## 关键决策\n- **[决策]**: [简要理由]\n'
    + '## 下一步\n1. [按顺序列出接下来该做什么]\n'
    + '## 关键上下文\n- [续接所需的数据、结论与参照；无则写"(无)"]\n\n';

/** 「已查实事实」节标题（卡 3，计划模式专用）：检查点计划变体在通用骨架后追加此节。 */
const CHECKPOINT_FACTS_HEADING = '## 已查实事实（供方案使用，原词保留，不要概括）';
/** 计划模式格式变体（卡 3）：通用骨架 + 事实清单节——压缩后模型凭原词事实直接写实现方案，
 *  不再重读归档原文（复测病灶：压缩后只剩 800 字进度摘要，模型为写「字段列全」的方案被迫重读）。 */
const CHECKPOINT_FORMAT_PLAN = CHECKPOINT_FORMAT
    + CHECKPOINT_FACTS_HEADING + '\n'
    + '- [接口：路径、方法、入参与出参字段名及类型、必填与校验]\n'
    + '- [原型与表格结构：行列、分组、合计、单位]\n'
    + '- [可复用或需改动的既有代码：文件路径:行号 + 关键签名或片段]\n'
    + '- [已确认的约定与取舍]\n'
    + '- [仍未查明项]\n\n';

/** 合并/整理规则。isRaw=true（直通语义）：新归档物是对话原文而非行式摘要，措辞随之。
 *  ★ planMode=true（卡 3）：字数预算换 6000、追加事实节的列取规则。planMode=false 时输出与旧版逐字节相同（零回归钉）。 */
const checkpointRules = (hasPrevious: boolean, isRaw = false, planMode = false): string =>
    '规则：'
    + (hasPrevious
        ? `保留既有检查点与新归档${isRaw ? '原文' : '行'}中的全部有效信息，只整理、不改写事实；已完成事项移入"已完成"，进行中事项刷新到最新状态；被取代的过期细节可删除（细节可经 recall 检索，无需恋战）；`
        : '对记不准的细节不要臆测，标注"(细节已归档)"即可（细节可经 recall 检索）；')
    + '「已完成」里的建/改文件项必须出现在 ⟦DSC:LEDGER⟧（系统写入账本）里，账本为 0 时不得写任何此类项；'
    + '原样保留文件路径、函数/类名、报错关键词等实体名；'
    + (planMode
        ? '「已查实事实」节只列对话里有原文依据的内容并标明出处，不臆测；全文不超过 ' + CHECKPOINT_PLAN_MAX_CHARS + ' 字；'
        : '全文不超过 ' + CHECKPOINT_MAX_CHARS + ' 字；')
    + '直接输出检查点，不要任何解释。';

/**
 * 检查点合成指令构造（纯函数，便于单测钉住契约）。
 * @param hasPrevious 槽内是否已有有效叙述：true=更新语义（合并旧检查点与新归档行），false=生成语义
 * @param planMode 卡 3：计划模式变体——格式骨架追加「已查实事实」节、字数预算 6000（普通模式逐字节不变）
 */
export const checkpointPrompt = (hasPrevious: boolean, planMode = false): string =>
    (hasPrevious
        ? '以上是本会话的归档档案：⟦DSC:ARCHIVE-INDEX⟧ 实体索引（检索线索，不要改动其内容）、⟦DSC:TASK⟧ 最近用户指令原文（系统维护，无需你输出；「目标/下一步」须与它一致）、⟦DSC:CONSTRAINTS⟧ 约束保护位（系统维护，无需你输出）与 ⟦DSC:ARCHIVE-NOTES⟧ 既有检查点。请把既有检查点与用户消息中的本轮新归档摘要行合并改写为一份新的结构化检查点，供后续模型续接工作。'
        : '用户消息是本会话本轮归档出的摘要行。请把它们整理为一份结构化检查点，供后续模型续接工作（实体索引、任务锚与约束保护位由系统另行确定性维护，无需你输出；但「约束与偏好」段请如实整理本轮可见的用户约束）。')
    + (planMode ? CHECKPOINT_FORMAT_PLAN : CHECKPOINT_FORMAT)
    + checkpointRules(hasPrevious, false, planMode);

/**
 * 单批直通合成指令：归档原文以对话消息形式附在请求中部（未经行式中转），其余语义与 checkpointPrompt 对齐。
 * 单批必然紧邻保留区 → 恒带贴尾框定（对齐 batchSummaryPrompt(true) 的「为保留区补背景」）。
 * planMode（卡 3）：计划模式变体（事实清单节 + 6000 字预算），同 checkpointPrompt。
 */
const checkpointDirectPrompt = (hasPrevious: boolean, planMode = false): string =>
    (hasPrevious
        ? 'system 消息是本会话的归档档案：⟦DSC:ARCHIVE-INDEX⟧ 实体索引（检索线索，不要改动其内容）、⟦DSC:TASK⟧ 最近用户指令原文（系统维护，无需你输出；「目标/下一步」须与它一致）、⟦DSC:CONSTRAINTS⟧ 约束保护位（系统维护，无需你输出）与 ⟦DSC:ARCHIVE-NOTES⟧ 既有检查点；其后的对话消息是本轮新归档的会话原文（未经行式压缩）。请把既有检查点与这些原文合并改写为一份新的结构化检查点，供后续模型续接工作。'
        : '本轮归档出的会话原文以对话消息形式附后（未经行式压缩）。请把它们整理为一份结构化检查点，供后续模型续接工作（实体索引、任务锚与约束保护位由系统另行确定性维护，无需你输出；但「约束与偏好」段请如实整理本轮可见的用户约束）。')
    + '这批原文紧邻未压缩的保留区，请额外写明其中对紧随其后的近期工作有用的背景（已确认的约束、数据、结论）。'
    + (planMode ? CHECKPOINT_FORMAT_PLAN : CHECKPOINT_FORMAT)
    + checkpointRules(hasPrevious, true, planMode);

/**
 * 槽叙述段合成：本轮归档行（可空）+ 旧叙述 → 新检查点，输出只【替换】叙述段——
 *  实体索引段原样保留、约束保护位段代码侧 union（只增不删），均永不被 LLM 改写
 *  （索引无损硬约束 + P1-B 约束保护位；出口统一走 applyConstraintProtection）。
 *  输出不守格式时由 parseSummarySlot 的宽容解析兜底（整体当叙述，不影响槽结构）。
 *  调用时机：每轮压缩末尾（newLines = compactToLine 产出的状态序行）；
 *  自收敛安全网复用同一路径（newLines='' → 纯改写既有叙述）。
 */
/** 槽装配（任务锚段置槽首 + 索引段原样保留 + 新叙述段替换 + 约束保护位段 + 写入账本段）——行式与直通两条合成路线共用
 *  （索引无损硬约束；约束段为空时整段省略，槽格式对旧会话零增量；任务锚为空时槽首无锚段，同样零增量；
 *  ★ 卡 2：账本段置槽尾、LLM 改写不触及——透传链 applyConstraintProtection / anchorTaskInSlot / mergeSummarySlot）。 */
const assembleSlot = (index: string[], newNotes: string, constraints: string[] = [], task: string = '', ledger: string = ''): string => {
    const parts: string[] = task ? [TASK_HEADER, task] : [];
    parts.push(
        '⟦DSC:ARCHIVE-INDEX⟧ 精确细节可用 recall 工具检索本会话全量历史；以下为归档实体索引（检索关键词线索）：',
        index.join(' | '),
        '⟦DSC:ARCHIVE-NOTES⟧',
        newNotes,
    );
    if (constraints.length > 0) parts.push('⟦DSC:CONSTRAINTS⟧', ...constraints);
    if (ledger) parts.push(LEDGER_MARK, ledger);
    return parts.join('\n');
};

/**
 * ★ 卡 2：把最新账本文本刷进槽（替换既有 LEDGER 段正文；旧槽无此段则追加到槽尾）。
 *  仅压缩路径调用（ensureFitsWindow，合成请求发出前——摘要模型看得到代码侧事实）；
 *  跨 run 重建（session/content.ts）【不得】调用——message[1] 在 run 边界变化会击穿整段缓存前缀。
 */
export const refreshLedgerInSlot = (slotContent: string, ledgerText: string): string => {
    const parsed = parseSummarySlot(slotContent);
    return assembleSlot(parsed.index, parsed.notes, parsed.constraints, parsed.task, ledgerText);
};

const parseSlotNarrativeState = (slotContent: string) => {
    const { index, notes } = parseSummarySlot(slotContent);
    const trimmedNotes = notes.trim();
    const hasPrevious = trimmedNotes.length > 0 && trimmedNotes !== SLOT_PLACEHOLDER;
    return { index, hasPrevious };
};

export const synthesizeSlotNarrative = async (slotContent: string, newLines: string, signal?: AbortSignal, onAuxUsage?: AuxUsageReporter, planMode = false): Promise<string> => {
    const { index, hasPrevious } = parseSlotNarrativeState(slotContent);
    const lines = newLines.trim();
    const resp = await chatWithModelWithSummary(
        [
            { role: 'system', content: slotContent } as Msg,
            { role: 'user', content: `${lines ? `本轮新归档的摘要行：\n${lines}\n\n` : ''}${checkpointPrompt(hasPrevious, planMode)}` },
        ],
        [],
        // ★ 卡 3：计划模式合成请求显式拉高 aux 输出上限（6000 字事实清单 > 端点默认 4K，会被静默掐断）
        { signal, onAuxUsage, maxOutputTokens: planMode ? SUMMARY_PLAN_MAX_OUTPUT_TOKENS : undefined }
    );
    const newNotes = (resp.choices[0].message.content || '').trim();
    return applyConstraintProtection(slotContent, index, newNotes);
}

/**
 * 单批直通合成：归档批次原文以对话消息形式直接交检查点合成，跳过行式中转——
 *  省 1 次 LLM 调用与一轮串行延迟，且少一次「原文→行式摘要」的有损转手（行式只是多批并行时的交换格式）。
 *  批次消息按对话单元封批（groupUnits 保证 assistant(tool_calls)+tool 成对完整），插在 system 档案与
 *  user 指令之间 API 序列合法；贴图已降级占位（base64 绝不进摘要批）。
 */
export const synthesizeSlotNarrativeFromBatch = async (slotContent: string, batch: Msg[], signal?: AbortSignal, onAuxUsage?: AuxUsageReporter, planMode = false): Promise<string> => {
    const { index, hasPrevious } = parseSlotNarrativeState(slotContent);
    const resp = await chatWithModelWithSummary(
        [
            { role: 'system', content: slotContent } as Msg,
            ...batch.map(degradeImagesForAux),
            { role: 'user', content: checkpointDirectPrompt(hasPrevious, planMode) },
        ],
        [],
        { signal, onAuxUsage, maxOutputTokens: planMode ? SUMMARY_PLAN_MAX_OUTPUT_TOKENS : undefined }
    );
    const newNotes = (resp.choices[0].message.content || '').trim();
    return applyConstraintProtection(slotContent, index, newNotes);
}

/**
 * 自收敛安全网（仅叙述段）：槽自身超 SUMMARY_SELF_COMPACT_THRESHOLD 时就地再收敛。
 *  检查点路线下正常恒低于阈值，此函数几乎只在异常膨胀时触发；newLines 为空 → 纯改写既有叙述。
 *  planMode（卡 3）：计划模式检查点带 6000 字事实清单，普通阈值（2000 token）会立刻把刚生成的
 *  预算内产物压回去——阈值与提示词按计划模式口径走（传给 synthesizeSlotNarrative 透传）。
 */
export const compactSlotNarrative = async (slotContent: string, _modelWindow: number, signal?: AbortSignal, onAuxUsage?: AuxUsageReporter, planMode = false): Promise<string> =>
    synthesizeSlotNarrative(slotContent, '', signal, onAuxUsage, planMode);

/**
 * 单批 token 预算：单元超预算不可跨批（保配对硬约束），但超预算单元必须先经 pretruncateOversizedUnit
 * 确定性预截断再入批——「进辅助模型的每个请求 ≤ 预算」不变量由此成立。
 */
export const MAX_BATCH_TOKENS = 16000;

/** 预截断地板：单条消息可折叠质量低于此值不再截——再截即毁摘要价值（宁留小尾巴，不毁上下文语义）。 */
const PRETRUNCATE_FLOOR_TOKENS = 512;

/**
 * 消息的「可折叠文本质量」（token 口径）：与 estimateTokens 同源折算（整消息估算 − 每消息固定开销 4），
 * 判定与折叠共用同一口径，避免「按字符截完仍超预算」的二次返工。
 */
const foldableTokensOf = (m: Msg): number => Math.max(0, estimateTokens([m]) - 4);

/**
 * 按目标 token 质量折叠纯文本：头尾保留、去中段（与 truncateToolResult 同款形态）。
 * 保留长度由该消息自身的「字符/token 密度」反推——CJK 1:1 与 ASCII ÷4 两种形态都能一次折叠到位。
 */
const foldTextToTarget = (text: string, curTokens: number, targetTokens: number): string => {
    const density = text.length / Math.max(1, curTokens); // 字符/token
    const keepChars = Math.max(64, Math.floor(targetTokens * density));
    const half = Math.floor(keepChars / 2);
    const headTxt = sliceHeadNoSplit(text, half);   // ★ 防劈代理对（2026-11-13 事故类）
    const tailTxt = sliceTailNoSplit(text, half);
    const totalLines = text.split("\n").length;
    const omitted = Math.max(0, totalLines - headTxt.split("\n").length - tailTxt.split("\n").length);
    return [headTxt, "", `…[压缩预截断：超出单批压缩预算，已去中段约 ${omitted} 行（共 ${totalLines} 行）；完整内容可经 recall 工具检索]…`, "", tailTxt].join("\n");
};

/**
 * 折叠 tool_calls 的 arguments：只折叠超长字符串值（递归遍历、JSON 合法性不破坏）——摘要批仍以对话消息
 * 形态送辅助模型，非法 arguments JSON 会被 API 再拒（换一个 400 根因，白治）。解析失败整体替换为合法 JSON 占位。
 */
const foldArguments = (args: string, maxChars: number): string => {
    if (args.length <= maxChars) return args;
    try {
        const walk = (v: any): any => {
            if (typeof v === "string") return v.length > maxChars ? `…[已折叠 ${v.length} 字符]` : v;
            if (Array.isArray(v)) return v.map(walk);
            if (v && typeof v === "object") {
                for (const k of Object.keys(v)) v[k] = walk(v[k]);
            }
            return v;
        };
        return JSON.stringify(walk(JSON.parse(args)));
    } catch {
        return JSON.stringify(`[工具参数过长已折叠，原 ${args.length} 字符]`);
    }
};

/**
 * 折叠单条消息到目标文本质量（返回【新对象】，原消息零改写——压缩失败时下一轮重试仍拿全文）。
 * tool_calls 消息折 arguments；其余折 string content（数组 content 已在入口折叠为 string）。
 */
const foldMessageTo = (m: Msg, targetTokens: number): Msg => {
    const mm: any = m;
    const keepChars = Math.max(256, targetTokens * 4); // arguments 是结构化 JSON，按 ÷4 折算密度
    if (Array.isArray(mm.tool_calls) && mm.tool_calls.length > 0) {
        let content = mm.content;
        if (typeof content === "string" && content.length > keepChars) {
            content = foldTextToTarget(content, Math.max(1, foldableTokensOf(m)), targetTokens);
        }
        return {
            ...mm,
            content,
            tool_calls: mm.tool_calls.map((c: any) => c?.function?.arguments
                ? { ...c, function: { ...c.function, arguments: foldArguments(String(c.function.arguments), keepChars) } }
                : c),
        } as Msg;
    }
    if (typeof mm.content === "string" && mm.content.length > 0) {
        return { ...mm, content: foldTextToTarget(mm.content, Math.max(1, foldableTokensOf(m)), targetTokens) } as Msg;
    }
    return m;
};

/**
 * 超预算单元的确定性预截断（压缩熔断单点治理，2026-09-16）：
 * 单元（assistant(tool_calls)+tool = 不可分割）自身超批预算时，旧做法「独占一批硬送辅助模型」——
 * 巨型工具结果（超长 run_command 输出 = 高频场景）超辅助模型窗口反复 400 → 连续 3 次失败物理熔断，
 * 长会话被一个坏结果卡死，且报错误导性指向「网络/提供商崩溃」。现改为：配对原样不动、迭代折叠当前
 * 最大的可折叠目标（每轮至少折半 → 几何收敛）直到入预算；折叠视图带 recall 检索指引，全文不丢
 * （入口截断触发过的结果 sidecar 全文在盘，recall with_full 取回；未触发的入库视图也在 transcript）。
 *  ★ 数组 content 先折叠为纯 string（与摘要批 text-only 口径一致），顺带把图片计价脱水成占位文本——
 *    贴图堆积型超预算单元不再按 image part 单价虚占预算。
 *  ★ 产出【新消息对象】：活动历史零改写（压缩失败时下一轮重试仍拿全文，摘要只见折叠视图）。
 */
export const pretruncateOversizedUnit = (unit: Msg[], budgetTokens: number = MAX_BATCH_TOKENS): Msg[] => {
    let out = unit.map(m => (Array.isArray((m as any).content) ? collapseToText(m) as Msg : m));
    let guard = unit.length * 16 + 16; // 每轮目标质量至少折半 → 收敛是几何级，guard 只防理论死循环
    while (estimateTokens(out) > budgetTokens && guard-- > 0) {
        let idx = -1, maxT = 0;
        for (let i = 0; i < out.length; i++) {
            const t = foldableTokensOf(out[i]);
            if (t > maxT) { maxT = t; idx = i; }
        }
        if (idx < 0 || maxT <= PRETRUNCATE_FLOOR_TOKENS) break; // 剩余皆小消息：接受残余超出（病态构成，极端罕见）
        out[idx] = foldMessageTo(out[idx], Math.floor(maxT / 2));
    }
    return out;
};

/**
 * 按对话单元封批（纯函数）：16K token/批上限；assistant(tool_calls)+紧跟的 tool 结果 = 不可分割单元，
 * 复用 splitUntils 同款 groupUnits，保证一个工具调用回合永不跨批（跨批即产生
 * "tool_calls must be followed by tool messages" 类 400 → 多批同失败 → 物理熔断）。
 * ★ 超预算单元先经确定性预截断再入批（pretruncateOversizedUnit）——独占一批的单元不再携带超窗体量，
 *   进辅助模型的每个请求都落在窗口内（压缩熔断单点治理，2026-09-16）。
 */
export const splitIntoBatches = (toCompact: Msg[]): Msg[][] => {
    const units = groupUnits(toCompact);
    const batches: Msg[][] = [];
    let batch: Msg[] = []; // 当前累积的待压缩批次
    let batchTokens = 0;
    for (let unit of units) {
        let size = estimateTokens(unit);
        // ★ 超预算单元：先确定性预截断（保配对、去中段；产出新对象，原消息零改写）再入批。
        if (size > MAX_BATCH_TOKENS) {
            unit = pretruncateOversizedUnit(unit);
            size = estimateTokens(unit);
        }
        // 当前批放不下该单元且已非空 → 先封批
        if (batchTokens + size > MAX_BATCH_TOKENS && batch.length > 0) {
            batches.push(batch); // 封批
            batch = [];
            batchTokens = 0;
        }
        batch.push(...unit);
        batchTokens += size;
    }
    if (batch.length > 0) batches.push(batch);
    return batches;
}

/** 压缩批并发上限（限流闸，2026-12-21；卡 F 2026-12-21 改按端点分档）：compactBatches 历来 Promise.all
 *  全量并发——批数少（设计假设 2~5 批）时无害，肥会话（当日实锤 29 批）同瞬间把 29 个摘要请求砸向
 *  辅助模型，端点 RPM 限额被打爆 → 429 全灭 → 连败熔断。取值（每次调用时求值，勿在模块加载期读 env
 *  ——activeProvider 惰性解析，加载期碰它会 TDZ）：
 *  · env DEEP_SEEK_COMPACT_CONCURRENCY 是 ≥1 的数 → 用它（向下取整，clamp 1..8；沿用 DEEP_SEEK_* app
 *    配置族名跨 provider 生效——镜像 DEEP_SEEK_THINKING 先例）；
 *  · 否则按端点默认：官方 DeepSeek 端点（DEEP_SEEK_API_URL 未设/为空，或主机名为 deepseek.com 及其
 *    子域）→ 8（官方端点无第三方网关的 RPM 紧限额，旧统一 3 对肥会话压缩偏慢）；其他端点（第三方网关、
 *    其他 provider）→ 3（单批摘要秒级至数十秒，折算 ~10-26 req/min，落在常见限额内；残余 429 由 SDK
 *    内建退避重试吸收）。
 *  ★ 官方判定独立成小函数（isOfficialDeepSeekEndpoint）+ 取值函数导出：供测试直测取值分档
 *  （端到端探针构造 >8 批会被免费衰减折叠，函数级断言更稳）。非法 URL 保守按第三方。 */
export const isOfficialDeepSeekEndpoint = (): boolean => {
    const raw = (process.env.DEEP_SEEK_API_URL ?? "").trim();
    if (!raw) return true;   // 未设/为空 = 走 provider 默认官方端点
    try {
        const host = new URL(raw).hostname.toLowerCase();
        return host === "deepseek.com" || host.endsWith(".deepseek.com");
    } catch {
        return false;   // 非法 URL：保守按第三方网关处理
    }
};

export const compactConcurrency = (): number => {
    const n = Number(process.env.DEEP_SEEK_COMPACT_CONCURRENCY);
    if (Number.isFinite(n) && n >= 1) return Math.min(8, Math.max(1, Math.floor(n)));
    return isOfficialDeepSeekEndpoint() ? 8 : 3;
};

/** 限流形态识别（熔断文案分岔用，2026-12-21）：status 429 或 message 含 429 / rate limit / RPM。
 *  宽匹配是有意的——各网关错误体格式不一（蚂蚁网关实测 message 即 "429 rpm rate limit exceeded"）；
 *  误伤面仅文案措辞（分岔只影响自愈指引，不参与任何控制流判定）。 */
const isRateLimitFailure = (e: unknown): boolean => {
    const status = (e as { status?: unknown })?.status;
    return status === 429 || /\b429\b|rate[ _-]?limit|\brpm\b/i.test(String((e as Error)?.message ?? ""));
};

/**
 * 各批次并行行式压缩（交换格式，不落槽）：map 保序 + Promise.all 保序 → join 顺序确定。
 * compactBatch → chatWithModelWithSummary 每次独立请求、无共享状态，并行安全；abort 经 signal
 * 传入每个子请求。★ 单批失败降级保全不连坐（2026-12-25 lg-wms 15/16 实证，见循环内 catch 注）：
 * 失败批落确定性原文摘录行、成功批照常保全；abort 仍冒泡走调用方中止路径。
 * 末批（紧邻保留区）传 tailContext 框定：摘要模型知道自己在「为保留区补背景」，写出的背景才可
 * 直接被续接模型使用（否则只是正确但无用的流水账）。
 * ★ 并发闸（2026-12-21）：并行 ≠ 全量并发——超出首批 compactConcurrency() 路的批次排队等空位（信号量
 *   空位移交），防 RPM 限额端点被压缩突发打爆（当日 6 连败熔断实锤；卡 F 起路数按端点分档，见其注）。
 *   abort 链自然传播：在飞批被 signal 中止抛错 → finally 还空位 → 排队批立即发起又立即被同一 signal 拒
 *   → Promise.all 快速收敛，无需专门的 abort 通道。
 * ★ onUIEvent（P1-3 防误中止）：多批压缩可至数十次辅助调用、每次秒级至数十秒，期间 UI 静默会被当成卡死
 *   而中止
 * （整轮压缩白做 + 上下文原样超限）。启动前发 {done:0,total:N}，各批完成时按完成序递增（并行批完成序
 * 与请求序无关）；完成后由 compact.done 收敛替换（前端删瞬态进度行）。门禁在调用方（仅 depth=0 且有出口）。
 */
const compactBatches = async (batches: Msg[][], signal?: AbortSignal, onUIEvent?: (evt: UIEvent) => void, onAuxUsage?: AuxUsageReporter, planMode = false): Promise<string> => {
    if (onUIEvent && batches.length > 0) onUIEvent({ type: 'compact.progress', done: 0, total: batches.length });
    let done = 0;
    // 信号量（每次调用独立实例，零跨轮状态）：acquire 占坑（满则排队）/ finally 还坑——有排队者时空位
    // 直接移交（active 不减，醒来者视为已持坑），杜绝「还坑与醒来之间被新 acquire 插队」的计数漂移。
    let active = 0;
    const waiters: (() => void)[] = [];
    const acquire = async (): Promise<void> => {
        if (active >= compactConcurrency()) await new Promise<void>((resolve) => waiters.push(resolve));
        else active++;
    };
    const release = (): void => {
        const next = waiters.shift();
        if (next) { next(); return; }   // 空位移交：醒来者已持坑（其 acquire 不走 active++ 分支）
        active--;
    };
    const lines = await Promise.all(batches.map(async (b, i) => {
        await acquire();
        try {
            const line = await compactBatch(b, signal, i === batches.length - 1, onAuxUsage, planMode);
            done++;
            onUIEvent?.({ type: 'compact.progress', done, total: batches.length });
            return line;
        } catch (e) {
            // ★ 单批失败不再连坐整轮（2026-12-25 lg-wms 真机 15/16 实证）：16 批中 1 批 aux 调用失败
            //   （429/超时）→ 旧代码 Promise.all 快速失败 → 已完成的 15 份摘要【全部丢弃】→ 整轮白跑、
            //   上下文原样超限（用户视角：进度走到 15/16 然后「直接返回」，水位环仍橙）。现改为降级保全：
            //   失败批落确定性原文摘录行（见 salvageLine），成功批的成果照常进合成——15 份摘要不再陪葬。
            //   abort 照旧冒泡：中止语义（调用方 emitCompactFail('已中止') 收敛）不变。
            //   实体索引不受降级影响：索引由代码从待压缩原文确定性提取（调用方 extractArchiveEntities），
            //   行只是叙述合成的交换格式——降级行缺摘要有损仅叙述段，索引无损硬约束不破。
            if (signal?.aborted) throw e;
            const line = salvageLine(b, e);
            console.warn(`⚠️ 压缩批 ${i + 1}/${batches.length} 摘要失败，已降级为原文摘录: ${e instanceof Error ? e.message : String(e)}`);
            done++;
            onUIEvent?.({ type: 'compact.progress', done, total: batches.length });
            return line;
        } finally {
            release();
        }
    }));
    return lines.join("\n");
}

/**
 * 单批摘要失败的确定性降级行（2026-12-25 lg-wms 15/16 连坐事故治理）：批内消息原文短摘录
 * （role 前缀 + 空白折叠 + 头部截断防劈代理对），仍走「- 」行式交换格式交叙述合成模型折叠。
 * 有意有损：降级行只保叙事线索（干过什么），全文不丢——被归档原文经 recall 工具可检索取回。
 */
const salvageLine = (batch: Msg[], err: unknown): string => {
    const excerpt = batch.slice(0, 8).map((m) => {
        const calls = Array.isArray((m as any).tool_calls)
            ? ` [工具调用 ${(m as any).tool_calls.map((c: any) =>
                `${c?.function?.name ?? '?'}(${sliceHeadNoSplit(String(c?.function?.arguments ?? ''), 80)})`).join('; ')}]`
            : '';
        const text = String((collapseToText(m) as any)?.content ?? '').replace(/\s+/g, ' ').trim();
        return `${m.role}: ${sliceHeadNoSplit(text, 200)}${calls}`;
    }).join(' ⋯ ');
    const reason = err instanceof Error ? err.message : String(err);
    return `- （该批摘要生成失败，已降级为原文摘录——全文可 recall 取回: ${sliceHeadNoSplit(reason, 120)}）${sliceHeadNoSplit(excerpt, 600)}`;
}

/**
 * @description: 根据上下文的token数量，来计算是否生成摘要
 * @param {Msg} toCompact
 * @param {number} modelWindow
 * @param {AbortSignal} signal
 * @return {*}
 */
export const compactToLine = async (toCompact: Msg[], _modelWindow: number, signal?: AbortSignal, onAuxUsage?: AuxUsageReporter, planMode = false): Promise<string> =>
    compactBatches(splitIntoBatches(toCompact), signal, undefined, onAuxUsage, planMode);
/**
 * @description: 预留系统提示词和摘要区域
 *  约定：messageArr[0] = 系统提示词、messageArr[1] = 滚动摘要槽。
 *  若对应位置不是 system 消息，则原地插入占位，保证后续压缩逻辑的下标稳定。
 * @param {Msg} messageArr
 * @return {*}
 */
export const ensureSummarySlot = (messageArr: Msg[]): void => {
    if (messageArr.length === 0 || (messageArr[0] as any)?.role !== 'system') {
        messageArr.unshift({ role: 'system', content: 'SYSTEM_META_CONTEXT_START' } as any); // 向上下文中添加系统提示词
    }
    if (messageArr.length < 2 || (messageArr[1] as any)?.role !== 'system') {
        messageArr.splice(1, 0, { role: 'system', content: SLOT_PLACEHOLDER } as any);
    }
}

/** 摘要自收敛阈值（token）：摘要自身超此值就在本轮压缩后就地再压一次，防长会话摘要区侵蚀窗口。 */
const SUMMARY_SELF_COMPACT_THRESHOLD = 2000;
/** ★ 卡 3：计划模式自收敛阈值——6000 字事实清单 ≈ 6000 token（散文口径折算略低），普通阈值 2000 会
 *  把刚生成的预算内产物立刻压回去（白花一次 aux 调用还丢事实）。8000 给 6000 字清单留余量。 */
const SUMMARY_SELF_COMPACT_PLAN_THRESHOLD = 8000;

/**
 * 压缩落盘单点：先 setRollingState 成功、再 appendEvent——「顺序铁律」由本函数结构化保证（P1-3 去重：
 * 原先归档分支与摘要自收敛分支两份近乎逐字复制的实现，改一处忘一处即静默劣化）。
 * 铁律依据：崩溃夹缝只会出现「state 有计数、transcript 无事件」的单向 desync，recovery 的交叉校验
 * 按此方向判定自愈；反过来写会留下双向矛盾，恢复层无法裁决。
 * 失败分支（catch）只回写 state、刻意不走此函数——失败无压缩事实，不写 compaction 事件。
 */
const persistCompaction = async (sessionId: string, archivedMessageCount: number, summary: string): Promise<void> => {
    await setRollingState(sessionId, {
        archivedMessageCount,
        rollingSummary: summary,
        consecutiveFailures: 0,
        updatedAt: new Date().toISOString()
    });
    // 携带归档计数 + 摘要全文 → transcript 自包含，fork/审计不再押 state.json 单点。
    await appendEvent(sessionId, {
        dscEvent: 'compaction',
        archivedMessageCount,
        summary,
    });
};

/**
 * @description: 压缩全量上下文
 *  当 token 超过 modelWindow * compactRatio 时，循环把”可压缩区”分批压成摘要，
 *  写入 messageArr[1] 的滚动摘要槽，仅保留最近 keepRecentUnits 条活动消息。
 *  每轮压缩后落盘（rollingSummary 快照）；连续失败 3 次触发物理熔断，保护账单。
 * @param {ensureOptions} event // 含全量上下文、阈值与回调的压缩入参（messageArr 原地修改）
 * @return {*}
 */
export const ensureFitsWindow = async (event: ensureOptions): Promise<void> => {
    // ★ 真实口径校准：estimateTokens 对代码/JSON/CJK 系统性低估（实测约 31%），用 runAgent 维护的
    //   correctionRatio（真实 prompt_tokens / 本地估算 的 EMA）修正，使压缩判定落在「真实 token」维度。
    //   避免长任务真实逼近窗口、估算仍以为安全 → 漏压缩 → 靠 API 400 兜底（每次漏判是一次完整失败的付费请求）。
    //   缺省 1.4：首轮/无反馈时的保守偏高值（偏早压缩，安全侧）。
    const correctionRatio = event.correctionRatio ?? 1.4;
    // ★ P2 口径修正：工具 schema 是 messageArr 之外的恒定段（44 工具实测约 9-10K token），API 真实
    //   prompt_tokens 含它、estimateTokens 不含。压缩判定显式加常数项后，correctionRatio 的 EMA 只需
    //   修正角色折算误差（收敛 ≈1.0-1.5），不再把 schema 常数吸收成乘数——旧行为下该乘数随对话增长
    //   系统性虚高，导致提前压缩、无谓击穿前缀缓存（缓存命中率越高击穿越亏，见下方 cacheFactor）。
    const toolsTokens = event.toolsTokens ?? 0;
    const estReal = (arr: Msg[]) => estimateTokens(arr) * correctionRatio + toolsTokens;
    // ★ 缓存感知阈值：DS 前缀缓存命中时，压缩会改写 message[1] 摘要槽 → 从 message[1] 往后的缓存全部击穿
    //   （message[0] 系统提示词段保住，P0-4 前缀稳定性不受影响）。故命中率越高，压缩的击穿机会成本越高，越倾向推迟；
    //   命中率越低（已在 miss 区），压缩越接近纯赚，越早压。
    //   幅度克制（cacheFactor ∈ [0.9, 1.1]），并用 0.82 硬上限封顶 effectiveRatio，绝不贴窗口。
    //   无真实 usage 数据（首轮）时 cacheFactor = 1.0（中性），仅靠 correctionRatio 校准。
    const hitRate = (event.lastRealPromptTokens && event.lastCachedTokens != null && event.lastRealPromptTokens > 0)
        ? event.lastCachedTokens / event.lastRealPromptTokens : null;
    const cacheFactor = hitRate == null ? 1.0 : Math.min(1.1, Math.max(0.9, 0.9 + hitRate * 0.2));
    const effectiveRatio = Math.min(event.compactRatio * cacheFactor, 0.82);
    const thresholdAtCheck = Math.round(event.modelWindow * effectiveRatio);
    // ★ M1 判定快照出口（缓存塌方治理，2026-11-04）：含 noop 每轮必报——runAgent 存为 lastWindowCheck
    //   随本轮 llm.request 落 trace 三值（estReal/thresholdAtSend/correctionRatioUsed），口径出入当场可判。
    //   estReal 取【调用时刻】值：compact 决策在循环后上报，即压缩后快照（描述本轮实际发送的上下文）。
    const reportCheck = (decision: WindowCheckInfo['decision'], decayed?: boolean): void => {
        event.onWindowCheck?.({
            estReal: Math.round(estReal(event.messageArr)),
            threshold: thresholdAtCheck,
            correctionRatio,
            toolsTokens,
            hitRate,
            cacheFactor,
            decision,
            ...(decayed === undefined ? {} : { decayed }),
        });
    };
    // trace 事件（context.check）仅 decision≠noop 时发（控体积）；metadata 带触发时刻口径
    // （estRealAtTrigger = 判定前快照，回答「当时为什么触发」，与回调里的发送时刻口径互补）。
    const estRealAtTrigger = Math.round(estReal(event.messageArr));
    const emitCheckEvent = (decision: WindowCheckInfo['decision']): void => {
        event.events({
            sessionId: event.sessionId,
            eventType: 'context.check',
            metadata: {
                depth: event.depth,
                decisionSource: 'summary',
                ok: true,
                estReal: estRealAtTrigger,
                thresholdAtSend: thresholdAtCheck,
                correctionRatioUsed: correctionRatio,
                hitRateAtCheck: hitRate,
                cacheFactorAtCheck: cacheFactor,
                windowDecision: decision,
            },
        });
    };
    if (!event.forceCompact && estReal(event.messageArr) <= event.modelWindow * effectiveRatio) {
        reportCheck('noop');
        return;
    }
    // ★ 压缩前免费衰减（2026-09-15 引入）：超阈值先做零 LLM 成本的旧工具结果折叠（与跨 run 重建同款
    //   decayOldToolResults：保留最近 KEEP_RECENT_UNITS 个对话单元全文，更早单元的超长 tool content
    //   截头+折叠提示、老图占位）。旧 tool 结论早已被后续 assistant 消化，折叠信息损失有界；
    //   M3-1 后衰减不再有「降回阈值内即早退」分支——它只作为压缩的预处理步骤（待压缩批体积更小、
    //   合成更便宜），与 LLM 压缩合并为同一次调用里的唯一一次历史改写。
    //   ★ 缓存口径：仅在本就超阈值（= 原本必触发压缩、message[1] 必被改写）时才动历史字节，首个
    //     分歧点深于 message[1]，击穿范围严格小于压缩路径；estReal 数值口径不变（衰减是内容操作）。
    //   幂等：已折叠内容（头 keep 字符+固定尾注）重衰减收敛到同一固定点，不逐次加深。
    const preDecaySize = estReal(event.messageArr);
    const decayedArr = decayOldToolResults(event.messageArr);
    const decayed = decayedArr !== event.messageArr;
    if (decayed) {
        event.messageArr.length = 0;
        event.messageArr.push(...decayedArr);
        // ★ M1：衰减生效落 trace（此前只有 console.log，trace/UI 双盲——2026-11-04 r53「73K 断点 + 计费缩水」
        //   即无观测衰减的实锤，事后无法从 trace 判定发生过什么）。
        event.events({
            sessionId: event.sessionId,
            eventType: 'context.decay',
            metadata: {
                depth: event.depth,
                decisionSource: 'summary',
                ok: true,
                decayTokensBefore: Math.round(preDecaySize),
                decayTokensAfter: Math.round(estReal(event.messageArr)),
            },
        });
    }
    // ★ M3-1 单次破规则（缓存塌方治理，2026-11-04）：此处不再「衰减降回阈值内就早退」——decay 一旦
    //   改写历史，前缀已破（首个分歧点在 message[2+]），早退只会留下「decay 破一次 → 下轮压缩再破一次」
    //   的双破形态（r53(decay)→r54(再破) 实锤）。衰减后无条件续走下方 LLM 压缩，一次破解决问题：
    //   上下文一步压到位，后续轮在小前缀上重建缓存，压缩红利当次兑现。
    // ★ P1-8 PreCompact：压缩已确定触发（超阈值、尚未摘要），观察事件（审计/计量）
    const tokensThreshold = Math.round(event.modelWindow * effectiveRatio);
    // ★ D3 Pre/Post 配对（审查报告 2026-11-03）：PreCompact 已发出后，后续所有退出路径（循环首检 abort
    //   return / catch 内 abort return / 熔断 throw）都必须有 PostCompact 收尾——标志位 + try/finally
    //   保证配对（声明式 hook 的「Pre 开 Post 关」记账契约，如压缩耗时统计/临时换模型/加锁）。
    //   ★ 包裹起点刻意在 PreCompact dispatch 之后：入口 noop 早退（未超阈值直接 return）没发过
    //   PreCompact，flag 守卫保证不会给它补发 PostCompact（少发→错发比不配对更糟）。
    let preCompactSent = false;
    await dispatch('PreCompact', { sessionId: event.sessionId, depth: event.depth, tokensBefore: Math.round(estReal(event.messageArr)), tokensThreshold });
    preCompactSent = true;
    // ★ #16-①（2026-12-22）：compact.progress 必配终结——compact.done 只在确有尺寸释放时发，
    //   失败/中止路径（catch-break / abort / 熔断 throw）此前零终结事件，前端进度行永挂
    //   （手动压缩失败时无活跃 run，UI 侧 final/error 兜底也等不到）。三路退出统一经本助手补发
    //   compact.fail（reason=短因，详因走既有 info/final 通道）；门禁与 progress 同口径
    //   （depth 0 + 有出口 + PreCompact 已发——没发过 Pre 的入口 noop 早退无进度行可清）。
    let compactFailSent = false;
    const emitCompactFail = (reason: string): void => {
        if (compactFailSent) return; // 去重：done 块兜底与循环内三路同跑一次压缩只发一次 fail
        if (event.onUIEvent && event.depth === 0 && preCompactSent) {
            compactFailSent = true;
            event.onUIEvent({ type: 'compact.fail', reason: String(reason).slice(0, 200) });
        }
    };
    const systemMsg = event.messageArr[0]; // 获取系统提示词
    const summaryMsg: any = event.messageArr[1]; // 获取摘要信息
    let keep = event.keepRecentUnits;
    let lastSize = estReal(event.messageArr); // 校准后的真实口径 token 总量
    const preCompactSize = Math.round(lastSize); // 压缩前快照（compact.done 的 tokensBefore；lastSize 循环内会滚动更新）
    const startTime = performance.now();
    let round = 0
    // ★ M1：压缩判定动作记录——循环实际做了什么，循环后在统一出口上报（onWindowCheck + context.check）。
    let compactDecision: 'compact' | 'selfCompact' | 'noop' = 'noop';
    // ★ 手动压缩：至少强制跑一遍压缩循环（健康会话 lastSize 本就低于阈值，普通条件一轮都不进 = 点了没反应）
    // ★ M3-1（缓存塌方治理）：衰减生效同样强制跑一遍——历史已被 decay 改写（前缀已破），若放任循环
    //   条件不成立（衰减后已低于阈值），压缩体一轮都不进 → compactDecision 停在 noop → 前缀破了一次
    //   却没拿到压缩红利，下轮再超阈值时二次破前缀（正是 r53(decay)→r54(再破) 的双破形态）。
    let forcedPass = event.forceCompact === true || decayed;
    // 条件复用 lastSize 而非每轮重算 estimateTokens：lastSize 初值=全量估算，每轮末 newSize 同步更新；
    //   唯一的 continue 分支（keep--）不修改 messageArr，故 lastSize 始终与实际 token 量一致。省一次全量扫描/轮。
    try {
        while (forcedPass || lastSize > event.modelWindow * effectiveRatio) {
            forcedPass = false;
            if (event.signal?.aborted) {
                emitCompactFail('已中止'); // #16-①：中止也是退出路径，进度行必配终结
                return
            }; // 是否停止
            const active = event.messageArr.slice(2); // 截取系统提示词和摘要
            const { toCompact, keepRecent } = splitUntils(active, keep);   // ← 用共享的 splitUnits
            try {
                if (toCompact.length > 0) {
                    // ★ 评审修复 B2（2026-11-23）：压缩成功前不改写摘要槽——全部产物走局部变量，
                    //   合并 → 合成 → 自收敛全部成功后才一次性赋给 summaryMsg.content。
                    //   修前：索引合并结果先写回槽（即合并产物直接赋给 summaryMsg.content 那一步），LLM 合成才 await——合成失败时槽已被改写
                    //   而 messageArr 未重建，本轮请求从 message[1] 起 miss；catch 分支还会把这份半成品
                    //   槽落成 rollingSummary（失败态固化到盘）。修后失败路径槽保持逐字节原值。
                    // ★ 实体索引先行【计算】：确定性合并（代码从被压缩原文提取、新实体优先）。索引段随槽进入
                    //   辅助压缩请求，但合成产物重建时按旧值原样回写、不被改写——见 assembleSlot——与叙述合成解耦；
                    //   noteLine 传空 = 仅索引合并（叙述不再逐行追加）。
                    // ★ 卡 A：任务锚先落槽——扫描归档区 + 保留区（旧 → 新）里最新的实质用户指令原文，
                    //   合并进槽副本（不改写 summaryMsg.content，B2「压缩成功前不改写槽」红线不破）；
                    //   锚随槽进摘要请求（合成模型读到它，「目标/下一步」与它一致）并经 applyConstraintProtection 回写。
                    const anchoredSlot = anchorTaskInSlot(summaryMsg?.content || '', [...toCompact, ...keepRecent]);
                    // ★ 卡 2：写入账本刷新——合成请求发出前把最新账本刷进槽（摘要模型看得到代码侧事实源，
                    //   检查点「已完成」的建/改文件项以此为准，进度不再由摘要模型自述）。刷新只走压缩路径；
                    //   跨 run 重建（content.ts）不刷新——message[1] 在 run 边界变化会击穿整段缓存前缀。
                    const ledgeredSlot = refreshLedgerInSlot(anchoredSlot, await renderLedgerText(event.sessionId, event.cwd));
                    const mergedContent = mergeSummarySlot(ledgeredSlot, '', extractArchiveEntities(toCompact), getArchiveIndexUsage(event.sessionId));
                    // ★ 检查点合成（首轮生成语义、后续更新语义），整段替换叙述段。行是批量归档的交换格式、不落槽——
                    //   槽叙述段恒为检查点形态，全局状态无需续接模型自行归纳。
                    //   ★ 单批直通：常见形态（1–3 批中的单批）批次原文直接交合成，跳过行式中转——
                    //   省 1 次 LLM 调用与一轮串行延迟，少一次「原文→行」有损转手；多批保持并行行式路线。
                    const batches = splitIntoBatches(toCompact);
                    // ★ 卡 3：planMode 透传全合成链——检查点带「已查实事实」节（6000 字预算）、
                    //   分批摘要保原词事实、aux 输出上限按计划模式拉高。
                    let synthesizedContent = batches.length === 1
                        ? await synthesizeSlotNarrativeFromBatch(mergedContent, batches[0], event.signal, event.onAuxUsage, event.planMode)
                        : await synthesizeSlotNarrative(mergedContent, await compactBatches(batches, event.signal, event.depth === 0 ? event.onUIEvent : undefined, event.onAuxUsage, event.planMode), event.signal, event.onAuxUsage, event.planMode);
                    // ★ P2 摘要自收敛（安全网，保留）：合成输出异常膨胀时就地再收敛——检查点路线下正常恒低于
                    //   阈值，几乎不触发。实体索引段原样保留（索引无损硬约束）。★ B2：判据与产物都读局部变量。
                    //   ★ D2 判据对齐（审查报告 2026-11-03）：自收敛动作只重写叙述段（assembleSlot 原样回写
                    //   索引段），判据也只量叙述段——索引段有 120 条硬顶自治（ARCHIVE_INDEX_MAX_ENTRIES），
                    //   接近满编时旧「整槽口径」会让每轮压缩都白付一次不可能有收益的 aux 调用（索引 ~1500
                    //   token + 极短叙述即可越过 2000 阈值）。system 角色 → estimateTokens 走 ÷4.8（散文口径）。
                    const slotNotes = parseSummarySlot(typeof synthesizedContent === 'string' ? synthesizedContent : '').notes;
                    // ★ 卡 3：计划模式用放宽阈值（6000 字事实清单在预算内不该被自收敛立刻压回去）
                    const selfCompactThreshold = event.planMode ? SUMMARY_SELF_COMPACT_PLAN_THRESHOLD : SUMMARY_SELF_COMPACT_THRESHOLD;
                    if (estimateTokens([{ role: summaryMsg?.role ?? 'system', content: slotNotes } as Msg]) > selfCompactThreshold) {
                        synthesizedContent = await compactSlotNarrative(synthesizedContent, event.modelWindow, event.signal, event.onAuxUsage, event.planMode);
                    }
                    summaryMsg.content = synthesizedContent;   // ← 全部成功后才改写槽（B2 原子提交点）
                    const endTime = performance.now();

                    event.messageArr.length = 0;
                    event.messageArr.push(systemMsg, summaryMsg, ...keepRecent); // 重构整个上下文
                    event.events({
                        sessionId: event.sessionId,
                        eventType: 'session.summary',
                        metadata: {
                            depth: event.depth,
                            decisionSource: 'summary',
                            ok: true,
                            durationMs: endTime - startTime,
                            round: round++
                        },
                        usage: {
                            prompt_tokens: lastSize,
                            compress_tokens: estReal(event.messageArr),
                        }
                    })
                    // 【核心大厂级落盘动作】：强行把这个最新滚好的快照，作为一个新节点，写入本地数据库/JSONL中
                    // 注意：此时我们要捕获这批被压缩的废料中，最后一条消息的真实持久化唯一 ID (如 uuid)
                    const store = await getRollingState(event.sessionId);
                    store.archivedMessageCount = (store.archivedMessageCount || 0) + toCompact.length;
                    // ★ 压缩边界事件行经 persistCompaction 单点落盘（先 state 后 event 的顺序铁律在其内保证）。
                    await persistCompaction(event.sessionId, store.archivedMessageCount, summaryMsg.content);
                    compactDecision = 'compact';
                } else if (keep > 1) { // 如果保留的条数还是大于最大token，则继续减少保留数据
                    keep--;
                    continue;
                } else if (summaryMsg?.content) { // 如果只剩下摘要信息还是大于最大值token，那么继续使用摘要生成摘要
                    // 同样走仅叙述段自收敛（实体索引保留）；planMode 透传（卡 3：阈值/提示词/输出上限按计划模式口径）
                    summaryMsg.content = await compactSlotNarrative(summaryMsg.content, event.modelWindow, event.signal, event.onAuxUsage, event.planMode);
                    compactDecision = 'selfCompact';
                    event.messageArr.length = 0;
                    event.messageArr.push(systemMsg, summaryMsg, ...keepRecent);
                    const store = await getRollingState(event.sessionId);
                    // 注：本分支 toCompact 为空（无新归档消息），仅对既有摘要做再压缩——归档计数不变，
                    //   仅需把新的 summary 内容落盘。原先 `+ toCompact.length`(=0) 是误导死代码，已移除。
                    //   fork 派生"该时点的摘要文本"依赖此处的 compaction 事件，与归档分支同经 persistCompaction 单点。
                    await persistCompaction(event.sessionId, store.archivedMessageCount, summaryMsg.content);
                } else {
                    break
                }

            } catch (error) {
                if (event.signal?.aborted) { emitCompactFail('已中止'); return; } // #16-①：中止退出必配终结
                const err = error instanceof Error ? error : new Error(String(error));
                console.warn('⚠️ 本轮压缩失败，跳过:', err.message);
                // ==================== 🛠️ 核心熔断安全升级区 ====================
                // 1. 去硬盘里捞出上一次的状态
                const store = await getRollingState(event.sessionId);
                // 2. 失败计数默默加 1
                const nextFailures = (store.consecutiveFailures || 0) + 1;
                // 3. 一脚强行回写落盘，锁死连续失败的物理记忆（刻意不走 persistCompaction：失败无压缩事实，不写事件）
                await setRollingState(event.sessionId, {
                    archivedMessageCount: store.archivedMessageCount || 0,
                    // ★ B2 后续（2026-11-23）：summaryMsg 缺失时不能落空串——那会把盘上已有的
                    //   滚动摘要抹成 ""（失败态固化，恢复后上下文直接失忆）。落盘旧值。
                    //   用 ?? 而非 ||：槽存在但内容为空串是有效态（真·空摘要），不应被旧值覆盖。
                    rollingSummary: summaryMsg?.content ?? store.rollingSummary,
                    consecutiveFailures: nextFailures // 👈 同步落盘
                });
                const endTime = performance.now();
                event.events({
                    sessionId: event.sessionId,
                    parentId: event.depth > 0 ? event.sessionId : '',
                    eventType: 'session.summary',
                    metadata: {
                        depth: event.depth,
                        messageId: summaryMsg?.id ?? '(rolling-summary-slot)',
                        decisionSource: 'summary',
                        ok: false,
                        durationMs: endTime - startTime,
                        attempt: nextFailures
                    },
                    usage: {
                        prompt_tokens: lastSize,
                        compress_tokens: estimateTokens(event.messageArr),
                    },
                    payload: {
                        output: err.message,
                    }
                })
                // 4. 【终极物理断流闸门】：触线报警，保护钱包！
                if (nextFailures >= 3) {
                    emitCompactFail(`熔断：连续 ${nextFailures} 次压缩失败`); // #16-①：熔断 throw 前先终结进度行（详因经 throw→info 通道）
                    // ★ 熔断文案指真根因 + 自愈指引（压缩熔断单点治理，2026-09-16）：超长单元已由分批前
                    //   确定性预截断兜住（见 pretruncateOversizedUnit），仍连败多为辅助模型服务/网络异常；
                    //   旧文案误导性指向「网络/提供商崩溃」且无自愈指引，把可恢复问题演成会话死刑。
                    // ★ 限流分岔（2026-12-21 蚂蚁网关 429 rpm 实锤）：429 连败时「直接重发消息重试」是
                    //   反指引——重发=又一波压缩请求砸进尚未恢复的 RPM 窗口（当日 6 连败即如此烧出），
                    //   该分支改为等窗口恢复 + 指向并发闸 env。
                    throw new Error(
                        `❌ [压缩熔断] 上下文压缩连续 ${nextFailures} 次失败，为防天价账单死循环已暂停自动压缩。`
                        + (isRateLimitFailure(err)
                            ? `本次根因：限流（429）——压缩批并发打爆了接口每分钟请求数（RPM）限额。`
                              + `自愈：等约 1 分钟让限流窗口恢复后再重发消息重试（成功压缩一次计数即清零；批并发已受限流闸约束为 ${compactConcurrency()} 路，仍频繁 429 可设 env DEEP_SEEK_COMPACT_CONCURRENCY=1 进一步放慢）；或 /fork 分叉续接、/new 开新会话。`
                            : `常见根因：摘要辅助模型服务异常或网络不通（可查 DEEP_SEEK_AUX_MODEL 服务可用性；超长工具结果已由系统自动预截断，一般不再是主因）。`
                              + `自愈：直接重发消息即可重试（成功压缩一次计数即清零）；或 /fork 分叉续接、/new 开新会话。`)
                    );
                }
                // =============================================================
                emitCompactFail(err.message); // #16-①：批间失败 break 退出必配终结（此前此处零终结→进度行永挂，当日 429 实锤）
                break;
            }
            const newSize = estReal(event.messageArr);
            if (newSize >= lastSize) break;
            lastSize = newSize;
        }
    } finally {
        // ★ D3：PostCompact 移入 finally——循环首检 abort / catch 内 abort / 熔断 throw 三条退出路径
        //   都补发收尾，Pre/Post 配对语义完整（正常路径行为不变）。best-effort：dispatch 内部已容错，
        //   再兜一层不阻断退出。abort/熔断时 tokensBefore/After 为当时快照（非压缩完成值）。
        if (preCompactSent) {
            await dispatch('PostCompact', { sessionId: event.sessionId, depth: event.depth, tokensBefore: Math.round(lastSize), tokensAfter: Math.round(estReal(event.messageArr)) }).catch(() => { });
        }
    }

    // ★ M1 压缩判定统一出口：回调（随本轮 llm.request 三值）恒发；trace 事件仅确有动作时发。
    //   abort/熔断提前 return/throw 的路径不经过此处（本轮请求不会发出，无需快照）。
    reportCheck(compactDecision, decayed);
    if (compactDecision !== 'noop') emitCheckEvent(compactDecision);

    // ★ 压缩显示（对标 CC「Compacted chat」行）：主 agent 且确有释放时发 UI 事件（免费衰减早退路径不动
    //   摘要槽、走不到这里）。子 agent（depth>0）不发——其压缩是父上下文治理的内部细节，不进用户消息流。
    if (event.onUIEvent && event.depth === 0) {
        const afterSize = Math.round(estReal(event.messageArr));
        // ★ #16-① 复核补（2026-12-22）：!compactFailSent 互斥门——多轮压缩「前几轮成功、末轮失败」时
        //   部分释放 >0 但本 episode 已以 fail 终结（catch-break 发过），不得再补 done（done/fail 必须互斥：
        //   每次压缩恰好一个终结事件，前端「已压缩」行只在完整成功时出现）。注意免费衰减的释放不在此口径
        //   （preCompactSize 快照于衰减之后），触发面只有「LLM 轮部分成功后失败」。
        if (preCompactSize - afterSize > 0 && !compactFailSent) {
            // 归档叙述（⟦DSC:ARCHIVE-NOTES⟧ 段）随事件下发，供前端「查看摘要」展开（对标 CC Show more）；
            // 截断封顶防巨 payload（完整版在模型侧摘要槽， recall/续接语义不受影响）。
            let summary: string | undefined;
            try {
                const slotRaw = event.messageArr[1]?.content;
                summary = sliceHeadNoSplit(parseSummarySlot(typeof slotRaw === "string" ? slotRaw : "").notes, 6000) || undefined;
            } catch { /* 摘要提取失败不影响压缩完成通知 */ }
            event.onUIEvent({
                type: 'compact.done',
                tokensBefore: preCompactSize,
                tokensAfter: afterSize,
                durationMs: Math.round(performance.now() - startTime),
                trigger: event.compactTrigger ?? 'auto',
                summary,
            });
        } else {
            // ★ #16-① 不变量兜底：良性退出（无可压/零收缩 break）走到这里=无 done 也未走过循环内三路
            //   fail——补发终结防「成功但零收缩」边缘残留进度行；失败 episode 落到本分支时已被
            //   compactFailSent 去重（done/fail 互斥，见上方互斥门注释）。
            emitCompactFail('压缩未产生尺寸释放');
        }
    }

    // ★ 兜底阈值派生自 compactRatio：原硬编码 0.9 与可配 compactRatio 耦合——compactRatio 调高时
    //   兜底反而比压缩目标还低、反向更早抛错。现取 compactRatio + 0.13 并封顶 0.95，保证兜底始终
    //   高于压缩目标（0.72→0.85；0.8→0.93；0.9→0.95），且不越过安全区。
    const hardLimitRatio = Math.min(event.compactRatio + 0.13, 0.95);
    const finalTokens = estReal(event.messageArr);
    if (finalTokens > event.modelWindow * hardLimitRatio) {
        throw new Error(`上下文超出模型窗口上限（校准约 ${Math.round(finalTokens)} / ${event.modelWindow} token，兜底 ${hardLimitRatio}×window），即使全量压缩仍无法容纳。任务过大，请拆分任务、减小单次读取量，或增大 modelWindow。`);
    }
}

/**
 * 手动压缩（成本信任链第三环 H1：水位环点击立即压缩；CLI /compact 同源可复用）：
 * 复用 ensureFitsWindow 全套机器（免费衰减 → PreCompact → 批量摘要 → persistCompaction 落盘），
 * 仅三处不同——① forceCompact：健康会话也至少压一遍（显式指令优先于自动治理的「不超不压」）；
 * ② compactTrigger:'manual'：compact.done 标记手动，前端压缩行显示「手动」；
 * ③ 不附加新消息（buildContextMessages 传 null）。系统提示词仅参与内存态 token 估算、不落盘
 * （压缩持久化事实只有 rollingSummary + archivedMessageCount），故用裸 buildSystemPrompt 即可。
 * compact.progress / compact.done 经 onUIEvent 原样下发（webview 进度行/压缩行/水位环照常消费）。
 * @returns compacted=true=确有压缩（compact.done 已发）；empty=true=无活动消息可压（仅 system+摘要槽）。
 * @throws 压缩熔断（连败 3 次）等——与 ensureFitsWindow 同源抛出，调用方 catch 后 info 行回显。
 */
export const compactSessionNow = async (opts: {
    sessionId: string;
    onUIEvent?: (evt: UIEvent) => void;
    signal?: AbortSignal;
    events?: RunAgentEvents;
}): Promise<{ compacted: boolean; empty: boolean }> => {
    const sysPrompt = buildSystemPrompt(activeProvider);
    const msgs = await buildContextMessages(opts.sessionId, null, sysPrompt);
    if (msgs.length <= 2) return { compacted: false, empty: true }; // 仅 system+摘要槽，无活动消息
    let compacted = false;
    const wrappedUI = (evt: UIEvent): void => {
        if (evt.type === 'compact.done') compacted = true;
        opts.onUIEvent?.(evt);
    };
    // 校准系数用持久化 EMA（与 runAgent 启动同源），无历史回落 1.4；不入请求故 schema 常数不参与判定。
    // ★ P1-4：校准按模型维度取（getCalibration，与 runAgent 同键）；窗口按模型解析（MODEL_WINDOWS 表/全局回退）。
    //   手动压缩无 run 上下文，模型取 activeProvider.fallbackModel（智谱接入方案 §1 收口 3，2026-12-21——
    //   与全局 /model 缺省语义一致，zhipu 模式下取 glm id 而非 deepseek 的键）。
    const calib = await getCalibration(opts.sessionId, activeProvider.fallbackModel);
    await ensureFitsWindow({
        sessionId: opts.sessionId,
        depth: 0,
        messageArr: msgs,
        modelWindow: resolveModelWindow(activeProvider.fallbackModel),
        keepRecentUnits: appConfig.KEEP_RECENT_UNITS,
        compactRatio: appConfig.COMPACT_RATIO, // 兜底硬限照常派生；「必压」语义由 forceCompact 承担
        correctionRatio: calib.calibRatio ?? 1.4,
        forceCompact: true,
        compactTrigger: 'manual',
        events: opts.events ?? (async () => {}),
        onUIEvent: wrappedUI,
        signal: opts.signal,
    });
    return { compacted, empty: false };
};

