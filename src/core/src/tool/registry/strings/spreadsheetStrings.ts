/**
 * @file tool/registry/strings/spreadsheetStrings.ts
 * @description read_xlsx（spreadsheet.ts）的用户可见结果串双语词表（#15，2026-12-03）。
 *  范围与形态公约见 strings/fsStrings.ts 头注。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const SPREADSHEET_STRINGS = {
    zh: {
        xlsxNotSupported: (p: string) => `[格式不支持]：[${p}] 的内容不是 xlsx 工作簿。read_xlsx 按文件内容识别（扩展名不是 .xlsx 但内容是 xlsx 的文件，如导出后被改名成 .csv 的表格，可以直接读）；.xls 请先另存为 .xlsx；其它文件请用 read_file。`,
        xlsNeedsSaveAs: (p: string) => `[格式不支持]：[${p}] 是老版 .xls 二进制格式（OLE2），read_xlsx 仅解析 .xlsx。请先把它另存为 .xlsx 再读。`,
        workbookNoSheet: (p: string) => `[格式不支持]：[${p}] 是 ZIP 容器但不是 xlsx 工作簿（里面没有工作表）——可能是压缩包或其它文件，read_xlsx 读不了，不需要重试。`,
        sheetNotFound: (p: string, name: string, available: string) => `⚠️ [${p}] 未找到 sheet「${name}」。可用：${available}。`,
        sheetEmpty: (p: string, name: string) => `[${p} | sheet: ${name}] 该 sheet 为空。`,
        sheetHeader: (p: string, name: string, start: number, end: number, total: number, colN: number, colExtra: string) => `[File: ${p} | sheet: ${name} | 行: ${start}-${end} / 共 ${total} | 列: ${colN}${colExtra}]`,
        colTruncated: (real: number, max: number) => ` (实际 ${real}，已截到 ${max})`,
        noDataRows: "（该区间无数据行）",
        pagerRows: (remain: number, next: number) => `\n[... 后面还有 ${remain} 行，可把 start_row 设为 ${next} 继续翻页。]`,
        readFail: (p: string, msg: string) => `读取 Excel 失败 [${p}]: ${msg}`,
    },
    en: {
        xlsxNotSupported: (p: string) => `[Unsupported format]: [${p}] is not an xlsx workbook. read_xlsx detects by file content (files whose extension is not .xlsx but whose content is xlsx — e.g. tables renamed to .csv after export — can be read directly); save legacy .xls as .xlsx first; use read_file for other files.`,
        xlsNeedsSaveAs: (p: string) => `[Unsupported format]: [${p}] is a legacy .xls binary (OLE2); read_xlsx parses .xlsx only. Save it as .xlsx first.`,
        workbookNoSheet: (p: string) => `[Unsupported format]: [${p}] is a ZIP container but not an xlsx workbook (no worksheets inside) — it may be an archive or another file type. read_xlsx cannot read it; no need to retry.`,
        sheetNotFound: (p: string, name: string, available: string) => `⚠️ [${p}] sheet "${name}" not found. Available: ${available}.`,
        sheetEmpty: (p: string, name: string) => `[${p} | sheet: ${name}] this sheet is empty.`,
        sheetHeader: (p: string, name: string, start: number, end: number, total: number, colN: number, colExtra: string) => `[File: ${p} | sheet: ${name} | rows: ${start}-${end} / ${total} total | cols: ${colN}${colExtra}]`,
        colTruncated: (real: number, max: number) => ` (${real} actual, cut to ${max})`,
        noDataRows: "(no data rows in this range)",
        pagerRows: (remain: number, next: number) => `\n[... ${remain} more rows follow; set start_row to ${next} to continue paging.]`,
        readFail: (p: string, msg: string) => `Failed to read Excel [${p}]: ${msg}`,
    },
} satisfies LocaleTable;

export const spreadsheetT = () => pickTable(SPREADSHEET_STRINGS);
