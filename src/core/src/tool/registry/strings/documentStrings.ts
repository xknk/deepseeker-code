/**
 * @file tool/registry/strings/documentStrings.ts
 * @description read_docx / read_pdf（document.ts）的用户可见结果串双语词表（#15，2026-12-03）。
 *  范围与形态公约见 strings/fsStrings.ts 头注。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const DOCUMENT_STRINGS = {
    zh: {
        docxNotSupported: (p: string) => `[格式不支持]：[${p}] 不是 .docx。read_docx 仅解析 Word 文档（.doc 老格式请先另存为 .docx）；其它文件用 read_file。`,
        docxEmpty: (p: string) => `[${p}] 文档正文为空（可能是纯图片/扫描页，mammoth 提取不到文字层）。`,
        docxHeader: (p: string, start: number, end: number, total: number) => `[File: ${p} | 字符: ${start}-${end} / 共 ${total}]`,
        pagerChars: (remain: number, next: number) => `\n[... 后面还有 ${remain} 字符，可把 start_char 设为 ${next} 继续翻页。]`,
        docxReadFail: (p: string, msg: string) => `读取 Word 文档失败 [${p}]: ${msg}`,
        pdfNotSupported: (p: string) => `[格式不支持]：[${p}] 不是 .pdf。read_pdf 仅解析 PDF 文档；其它文件用 read_file。`,
        pdfNoText: (p: string, pages: number) => `[${p}] PDF 未提取到文字（疑似扫描件/图片型 PDF，无文字层，需 OCR）。总页数：${pages}。`,
        pdfHeader: (p: string, pages: number, start: number, end: number, total: number) => `[File: ${p} | 页数: ${pages} | 字符: ${start}-${end} / 共 ${total}]`,
        pdfReadFail: (p: string, msg: string) => `读取 PDF 失败 [${p}]: ${msg}`,
    },
    en: {
        docxNotSupported: (p: string) => `[Unsupported format]: [${p}] is not a .docx. read_docx parses Word documents only (save legacy .doc as .docx first); use read_file for other files.`,
        docxEmpty: (p: string) => `[${p}] document body is empty (possibly image-only/scanned pages — mammoth found no text layer).`,
        docxHeader: (p: string, start: number, end: number, total: number) => `[File: ${p} | chars: ${start}-${end} / ${total} total]`,
        pagerChars: (remain: number, next: number) => `\n[... ${remain} more chars follow; set start_char to ${next} to continue paging.]`,
        docxReadFail: (p: string, msg: string) => `Failed to read Word document [${p}]: ${msg}`,
        pdfNotSupported: (p: string) => `[Unsupported format]: [${p}] is not a .pdf. read_pdf parses PDF documents only; use read_file for other files.`,
        pdfNoText: (p: string, pages: number) => `[${p}] no text extracted (likely a scanned/image-only PDF without a text layer; OCR required). Total pages: ${pages}.`,
        pdfHeader: (p: string, pages: number, start: number, end: number, total: number) => `[File: ${p} | pages: ${pages} | chars: ${start}-${end} / ${total} total]`,
        pdfReadFail: (p: string, msg: string) => `Failed to read PDF [${p}]: ${msg}`,
    },
} satisfies LocaleTable;

export const documentT = () => pickTable(DOCUMENT_STRINGS);
