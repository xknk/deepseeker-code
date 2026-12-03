/**
 * @file tool/registry/strings/fsStrings.ts
 * @description read_file/list_dir/edit_file/create_file/delete_path/write_file/read_image（fs.ts）的
 *  用户可见结果串双语词表（#15，2026-12-03）。
 *  范围公约：只收「结果/错误/审批 detail」这类上屏串；工具与参数的 schema description 是模型面提示词
 *  工程串，**保持中文不进词表**（fs.ts 内残留中文属预期，扫描闸门白名单已登记）。
 *  ★ 锚点红线：审批 detail 的 `【减少】:` / `【增加】:` 两个字形是 CLI diffView.parseApprovalDiff 的
 *  解析锚点（固定格式契约），**两语言都原样保留**（ANCHOR_REMOVED/ANCHOR_ADDED）。
 *  形态公约见 strings.ts 头注；键集一致性由 tests/i18n-parity.test.ts 钉死。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const FS_STRINGS = {
    zh: {
        // —— read_file ——
        sensitiveReadBlocked: (p: string) => `🔒 [安全拦截]：[${p}] 属于敏感凭证文件（.env / 私钥 / 密钥库 / 凭证），已拒绝读取以防机密外泄。如确需查看请人工处理。`,
        imageUseReadImage: (p: string) => `🖼 [${p}] 是图片文件，read_file 读不出有用内容。请改用 read_image 读取（图像会以视觉附件直接提供给模型分析）。`,
        xlsxUseReadXlsx: (p: string) => `⚠️ [${p}] 是 Excel 二进制文件，read_file 读不了（UTF-8 解码满屏乱码）。请改用 read_xlsx（支持 sheet 选择 / 翻页 / Markdown 表格输出）。`,
        docxUseReadDocx: (p: string) => `⚠️ [${p}] 是 Word 二进制文档，read_file 读不了。请改用 read_docx 提取正文文本。`,
        pdfUseReadPdf: (p: string) => `⚠️ [${p}] 是 PDF 二进制文档，read_file 读不了。请改用 read_pdf 提取文字层。`,
        emptyLineRange: (p: string, start: number, end: number, total: number) => `[File: ${p}] 请求的行区间 ${start}-${end} 无内容（文件总行数约 ${total}）。`,
        readStamp: (count: number, changed: boolean) => `[第 ${count} 次读取（本 run）· 内容自上次读取${changed ? "已变更" : "未变更"}]\n`,
        readHasMore: "\n\n[... 后面还有代码已被隐藏，你可以调整 start_line 继续分片读取。]",
        readFail: (p: string, msg: string) => `读取文件失败 [${p}]: ${msg}`,
        // —— edit_file 匹配诊断/容错 ——
        oldStrLineMiss: (i: number, preview: string) => `诊断：old_str 第 ${i + 1} 行「${preview}」在文件中找不到逐字匹配（缩进 Tab/空格、尾空白、或字符本身可能不一致）。`,
        tolerateEdgeBlank: "（已容错首尾空行）",
        tolerateLineNumPrefix: "（已剥离 read_file 行号前缀）",
        tagTrailingWs: "逐行尾空白容错",
        tagFullTrim: "逐行全空白容错（前导 Tab/空格）",
        editOkSummary: (replaceAll: boolean, count: number, tag: string) => replaceAll ? `已批量替换全部 ${count} 处匹配（${tag}）。` : `已成功完成局部重构（${tag}）。`,
        editNotUniqueTagged: (tag: string, count: number) => `[代码修补失败]：代码冲突！old_str（${tag}归一后）在全文中不唯一（共 ${count} 处）。请多包裹几行上下文，或显式设 replace_all=true 批量替换。`,
        editNotFound: (diag: string) => `[代码修补失败]：未能在文件中找到指定的 old_str 旧代码块。${diag}常见原因：① 误带了 read_file 的「<行号>: 」前缀；② 缩进（Tab/空格）不一致；③ 行尾多余空格；④ 文件已被改动/old_str 非连续整段。请用 read_file 重新核对该处片段（去掉「<行号>: 」前缀、保留原始 Tab/空格缩进）后重试。⚠️ 严禁改用 run_command 调用 python/node/sed/awk 等脚本绕过本工具修改文件。`,
        editNotUnique: (count: number) => `[代码修补失败]：代码冲突！old_str 在全文中不唯一（共发现了 ${count} 处）。请向上或向下多包裹几行上下文再提请修改，或显式设 replace_all=true 批量替换。`,
        editOkPlain: (replaceAll: boolean, count: number, note: string) => replaceAll ? `已批量替换全部 ${count} 处匹配。${note}` : `已成功完成唯一性局部重构。${note}`,
        // —— list_dir ——
        dirNotFound: (root: string) => `目录不存在或不是目录: ${root}`,
        scanLimitReached: (max: number) => `└── …（已达扫描上限 ${max} 条目，已停止扫描更深层）`,
        treeEmpty: (root: string) => `目录扫描完成，未发现可用源码文件（${root}）。`,
        treeScanFail: (msg: string) => `项目树扫描失败: ${msg}`,
        // —— edit_file 审批 detail（★ 锚点字形两语言保留）——
        anchorRemoved: "【减少】:",
        anchorAdded: "【增加】:",
        editPatchHeader: (i: number, replaceAll: boolean) => `—— 第 ${i + 1} 处${replaceAll ? "（🔥 批量替换全部匹配处）" : ""} ——`,
        approvalEdit: (p: string, n: number) => `申请修改文件 [${p}]（共 ${n} 处修改，任一处失败将整体不写入）`,
        editsArrayRequired: `[参数缺失]：请传入 edits 数组（每条含 old_str/new_str）一次完成多处修改，或顶层 old_str + new_str 修改单处。old_str 不能为空。`,
        editApplyMiss: (i: number, total: number) => `[代码修补失败]：edits 第 ${i + 1}/${total} 条未命中，已整体放弃（文件未做任何改动，可修正该条后整组重试）。`,
        editOkOne: (p: string, summary: string) => `✅ [代码修补成功]：文件 [${p}] ${summary}`,
        editOkMany: (p: string, n: number, summaries: string) => `✅ [代码修补成功]：文件 [${p}] 已按序完成 ${n} 处修改（单次原子写入）：\n${summaries}`,
        // —— create_file / delete_path / write_file ——
        approvalCreate: (p: string, len: number) => `申请新建文件 [${p}]，初始长度: ${len} 字符`,
        createAlreadyExists: (p: string) => `[创建失败]：文件 [${p}] 已存在。create_file 仅用于新建文件；如需修改请用 edit_file，如需覆盖请用 write_file。`,
        createOk: (p: string, len: number) => `✅ [创建成功]：新文件 [${p}] 已创建，写入 ${len} 字符。`,
        dangerRootPathWarn: (p: string) => `🚨【高危路径警告】传入的是敏感根路径 [${p}]，execute 将拒绝执行。请指定更具体的子路径后再审批。`,
        dangerWorkspaceRootWarn: (p: string) => `🚨【高危路径警告】[${p}] 规整后指向工作区根目录 / src 源码根，execute 将拒绝执行。请指定更具体的子路径后再审批。`,
        labelFileOrDir: "文件或目录",
        labelDirectory: "一整个文件夹目录",
        labelFile: "纯物理文件",
        approvalDelete: (p: string, label: string) => `⚠️【最高安全警报】申请永久销毁 [${p}]（目标物理属性为：${label}）。该操作完全不可逆！`,
        deleteRootDenied: `[安全熔断]：禁止通过本工具直接摧毁项目根目录或传入空路径！`,
        deleteBoundaryDenied: (p: string) => `[安全熔断]：拒绝销毁工作区根目录 / src 源码根 / 越界路径 [${p}]！`,
        deleteNotFound: (p: string) => `[销毁失败]：在工作区内未找到指定的路径 [${p}]。`,
        deleteOk: (label: string, p: string) => `✅ [路径销毁成功]：已成功永久销毁${label} [${p}]。`,
        approvalWrite: (p: string, len: number) => `申请全量写入文件 [${p}]（${len} 字符，若已存在将被整体覆盖）`,
        writeOk: (p: string, len: number) => `✅ [文件写入成功]：已全量写入 [${p}]（${len} 字符）。`,
        // —— outline（符号大纲）——
        outlineTooLarge: (p: string, kb: number) => `⚠️ [文件过大]：[${p}] 约 ${kb}KB，超过符号大纲分析的 1MB 上限（防全量 readFile + AST 驻留吃内存）。请改用 read_file 分片查看，或缩小目标文件。`,
        outlineTsMissing: `⚠️ [符号大纲不可用]：typescript 模块未安装（CLI 发布版未内联）。请改用 read_file 查看文件内容。`,
        outlineEmpty: (p: string) => `[Outline: ${p}]\n文件内未检测到清晰的类、接口、或函数符号导出大纲。如果是纯文本或配置文件，建议改用 read_file。`,
        outlineFail: (p: string, msg: string) => `符号大纲分析失败 [${p}]: ${msg}`,
        // —— move_file ——
        approvalMove: (src: string, dst: string) => `申请移动/重命名 [${src}] → [${dst}]`,
        moveSrcMissing: (src: string) => `[移动失败]：源路径 [${src}] 不存在。`,
        moveDstExists: (dst: string) => `[移动失败]：目标 [${dst}] 已存在。如需覆盖请先 delete_path 再 move_file。`,
        moveOk: (src: string, dst: string) => `✅ [移动成功]：[${src}] → [${dst}]。`,
        // —— read_image ——
        imageUnsupported: (p: string) => `[read_image] 不支持的图片格式 [${p}]：仅支持 png/jpg/jpeg/gif/webp/bmp。文本文件请用 read_file。`,
        imageNotFound: (p: string) => `[read_image] 图片不存在或不是文件：${p}`,
        imageTooLarge: (sizeMb: string, capMb: number) => `[read_image] 图片 ${sizeMb}MB 超过 ${capMb}MB 上限：请压缩后重试，或裁剪到需要的区域。`,
        imageNoVision: (p: string) => `[read_image] 当前模型不支持图片输入（视觉能力按端点实测自动判定；可切换 vision 模型或设 DEEP_SEEK_VISION=1 强开后重试）。图片未读取：${p}`,
        imageOk: (p: string, mime: string, size: number) => `🖼 [read_image] 已读取图片 ${p}（${mime}，${size} 字节）。图像内容见随后的附件消息，请直接对图片进行分析/对照。`,
        imageReadFail: (p: string, msg: string) => `读取图片失败 [${p}]: ${msg}`,
        // —— 通用 ——
        opFail: (msg: string) => `操作失败: ${msg}`,
    },
    en: {
        // —— read_file ——
        sensitiveReadBlocked: (p: string) => `🔒 [Blocked]: [${p}] is a sensitive credential file (.env / private key / keystore / credentials); read denied to prevent secret exfiltration. If you truly need it, handle it manually.`,
        imageUseReadImage: (p: string) => `🖼 [${p}] is an image file — read_file cannot extract useful content. Use read_image instead (the image will be provided to the model as a visual attachment).`,
        xlsxUseReadXlsx: (p: string) => `⚠️ [${p}] is an Excel binary file; read_file cannot decode it (UTF-8 garbage). Use read_xlsx instead (sheet selection / paging / Markdown tables).`,
        docxUseReadDocx: (p: string) => `⚠️ [${p}] is a Word binary document; read_file cannot read it. Use read_docx to extract body text.`,
        pdfUseReadPdf: (p: string) => `⚠️ [${p}] is a PDF binary document; read_file cannot read it. Use read_pdf to extract the text layer.`,
        emptyLineRange: (p: string, start: number, end: number, total: number) => `[File: ${p}] Requested line range ${start}-${end} has no content (file has about ${total} lines).`,
        readStamp: (count: number, changed: boolean) => `[Read #${count} in this run · content ${changed ? "CHANGED" : "unchanged"} since last read]\n`,
        readHasMore: "\n\n[... The rest of the code is hidden; adjust start_line to keep reading.]",
        readFail: (p: string, msg: string) => `Failed to read file [${p}]: ${msg}`,
        // —— edit_file match diagnostics / tolerance ——
        oldStrLineMiss: (i: number, preview: string) => `Diagnosis: line ${i + 1} of old_str ("${preview}") has no exact match in the file (indentation Tab/space, trailing whitespace, or character mismatch).`,
        tolerateEdgeBlank: "(tolerated leading/trailing blank lines)",
        tolerateLineNumPrefix: "(stripped read_file line-number prefixes)",
        tagTrailingWs: "trailing-whitespace tolerance",
        tagFullTrim: "per-line full-whitespace tolerance (leading Tab/spaces)",
        editOkSummary: (replaceAll: boolean, count: number, tag: string) => replaceAll ? `Replaced all ${count} matches (${tag}).` : `Local refactor completed (${tag}).`,
        editNotUniqueTagged: (tag: string, count: number) => `[Edit failed]: conflict! old_str (after ${tag} normalization) is not unique in the file (${count} matches). Include more surrounding context, or set replace_all=true for bulk replacement.`,
        editNotFound: (diag: string) => `[Edit failed]: the specified old_str block was not found in the file. ${diag}Common causes: (1) the "<line>: " prefix from read_file was left in; (2) indentation (Tab/space) mismatch; (3) trailing whitespace; (4) the file changed / old_str is not a contiguous block. Re-fetch that fragment with read_file (strip the "<line>: " prefix, keep the original Tab/space indentation) and retry. ⚠️ Never bypass this tool by scripting python/node/sed/awk via run_command to edit the file.`,
        editNotUnique: (count: number) => `[Edit failed]: conflict! old_str is not unique in the file (${count} matches). Include more surrounding context above/below, or set replace_all=true for bulk replacement.`,
        editOkPlain: (replaceAll: boolean, count: number, note: string) => replaceAll ? `Replaced all ${count} matches.${note}` : `Unique local refactor completed.${note}`,
        // —— list_dir ——
        dirNotFound: (root: string) => `Directory does not exist or is not a directory: ${root}`,
        scanLimitReached: (max: number) => `└── … (scan cap of ${max} entries reached; deeper levels skipped)`,
        treeEmpty: (root: string) => `Directory scan finished; no usable source files found (${root}).`,
        treeScanFail: (msg: string) => `Project tree scan failed: ${msg}`,
        // —— edit_file approval detail (★ anchor glyphs kept in both locales) ——
        anchorRemoved: "【减少】:",
        anchorAdded: "【增加】:",
        editPatchHeader: (i: number, replaceAll: boolean) => `—— Patch ${i + 1}${replaceAll ? " (🔥 replace all matches)" : ""} ——`,
        approvalEdit: (p: string, n: number) => `Request to modify file [${p}] (${n} patches; if any fails, nothing is written)`,
        editsArrayRequired: `[Missing arguments]: pass an edits array (each with old_str/new_str) to apply multiple changes at once, or top-level old_str + new_str for a single change. old_str must not be empty.`,
        editApplyMiss: (i: number, total: number) => `[Edit failed]: edits item ${i + 1}/${total} did not match; the whole group was discarded (file unchanged — fix that item and retry the group).`,
        editOkOne: (p: string, summary: string) => `✅ [Edit applied]: file [${p}] ${summary}`,
        editOkMany: (p: string, n: number, summaries: string) => `✅ [Edit applied]: file [${p}] — ${n} patches applied in order (single atomic write):\n${summaries}`,
        // —— create_file / delete_path / write_file ——
        approvalCreate: (p: string, len: number) => `Request to create file [${p}], initial length: ${len} chars`,
        createAlreadyExists: (p: string) => `[Create failed]: file [${p}] already exists. create_file is for new files only; use edit_file to modify, or write_file to overwrite.`,
        createOk: (p: string, len: number) => `✅ [Created]: new file [${p}] created with ${len} chars written.`,
        dangerRootPathWarn: (p: string) => `🚨 [High-risk path warning] The argument is a sensitive root path [${p}]; execute will refuse. Approve only with a more specific subpath.`,
        dangerWorkspaceRootWarn: (p: string) => `🚨 [High-risk path warning] [${p}] resolves to the workspace root / src source root; execute will refuse. Approve only with a more specific subpath.`,
        labelFileOrDir: "file or directory",
        labelDirectory: "an entire directory",
        labelFile: "a plain file",
        approvalDelete: (p: string, label: string) => `⚠️ [Maximum security alert] Request to permanently destroy [${p}] (target is ${label}). This operation is completely irreversible!`,
        deleteRootDenied: `[Circuit breaker]: destroying the project root directly, or an empty path, is forbidden!`,
        deleteBoundaryDenied: (p: string) => `[Circuit breaker]: refusing to destroy the workspace root / src source root / out-of-bounds path [${p}]!`,
        deleteNotFound: (p: string) => `[Delete failed]: path [${p}] not found within the workspace.`,
        deleteOk: (label: string, p: string) => `✅ [Destroyed]: permanently deleted ${label} [${p}].`,
        approvalWrite: (p: string, len: number) => `Request to overwrite file [${p}] with full content (${len} chars; existing content will be replaced)`,
        writeOk: (p: string, len: number) => `✅ [Written]: full content written to [${p}] (${len} chars).`,
        // —— outline ——
        outlineTooLarge: (p: string, kb: number) => `⚠️ [File too large]: [${p}] is about ${kb}KB, over the 1MB symbol-outline cap (guards against full readFile + resident AST memory). Use read_file in slices, or target a smaller file.`,
        outlineTsMissing: `⚠️ [Outline unavailable]: the typescript module is not installed (not inlined in the published CLI). Use read_file to view the content.`,
        outlineEmpty: (p: string) => `[Outline: ${p}]\nNo clear class/interface/function symbol outline detected. For plain text or config files, prefer read_file.`,
        outlineFail: (p: string, msg: string) => `Symbol outline analysis failed [${p}]: ${msg}`,
        // —— move_file ——
        approvalMove: (src: string, dst: string) => `Request to move/rename [${src}] → [${dst}]`,
        moveSrcMissing: (src: string) => `[Move failed]: source path [${src}] does not exist.`,
        moveDstExists: (dst: string) => `[Move failed]: destination [${dst}] already exists. To overwrite, delete_path first, then move_file.`,
        moveOk: (src: string, dst: string) => `✅ [Moved]: [${src}] → [${dst}].`,
        // —— read_image ——
        imageUnsupported: (p: string) => `[read_image] Unsupported image format [${p}]: only png/jpg/jpeg/gif/webp/bmp. For text files use read_file.`,
        imageNotFound: (p: string) => `[read_image] Image does not exist or is not a file: ${p}`,
        imageTooLarge: (sizeMb: string, capMb: number) => `[read_image] Image is ${sizeMb}MB, over the ${capMb}MB cap: compress and retry, or crop to the region you need.`,
        imageNoVision: (p: string) => `[read_image] The current model does not accept image input (vision is probed per endpoint; switch to a vision model or set DEEP_SEEK_VISION=1 and retry). Image not read: ${p}`,
        imageOk: (p: string, mime: string, size: number) => `🖼 [read_image] Image read: ${p} (${mime}, ${size} bytes). The image arrives in the following attachment message — analyze/compare it directly.`,
        imageReadFail: (p: string, msg: string) => `Failed to read image [${p}]: ${msg}`,
        // —— generic ——
        opFail: (msg: string) => `Operation failed: ${msg}`,
    },
} satisfies LocaleTable;

export const fsT = () => pickTable(FS_STRINGS);
