/**
 * @file tests/read-xlsx-content-sniff.test.ts
 * @description 卡 1（调研阶段收敛治理 2026-12-29）：read_xlsx / read_file 按文件头识别 xlsx，不再局限扩展名——
 *  导出后被改名成 .csv 的表格能读；.xls（OLE2 头）仍拒并给另存提示；文本文件伪装 .xlsx 被拒；
 *  read_file 读 ZIP 容器（非 .docx/.pdf 扩展名）转介 read_xlsx 而非读出乱码；正常文本文件不受影响。
 *  工作簿用 exceljs 现生成（与被测工具同依赖），改名伪装。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

process.env.DEEPSEEKER_CODE_DATA_DIR = await fs.mkdtemp(path.join(os.tmpdir(), "dsc-xlsxsniff-"));
const { spreadsheetTools } = await import("../src/tool/registry/spreadsheet.ts");
const { fsTools } = await import("../src/tool/registry/fs.ts");

const readXlsx = spreadsheetTools.find((t: any) => t.function.name === "read_xlsx")!.function.execute as (
    args: { path: string; sheet?: string; start_row?: number; max_rows?: number },
) => Promise<string | { content: string; ok?: boolean }>;
const readFile = fsTools.find((t: any) => t.function.name === "read_file")!.function.execute as (
    args: { path: string; start_line?: number; end_line?: number },
) => Promise<string | { content: string; ok?: boolean }>;

const textOf = (r: string | { content: string }): string => typeof r === "string" ? r : r.content;

/** CRC32（表驱动，不依赖 Node 版本）：手工拼 ZIP 时算条目校验值用。 */
const crc32 = (buf: Buffer): number => {
    let c: number;
    const table = crc32.table ??= Array.from({ length: 256 }, (_, n) => {
        let x = n;
        for (let k = 0; k < 8; k++) x = x & 1 ? 0xedb88320 ^ (x >>> 1) : x >>> 1;
        return x >>> 0;
    });
    c = 0xffffffff;
    for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
};
crc32.table = undefined as number[] | undefined;

/** 手工拼一个只含单个文本条目的 ZIP（存储法、无压缩）：是 ZIP 容器但不是 xlsx 工作簿——钉防重复试文案。 */
const makePlainZip = (name: string, data: Buffer): Buffer => {
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12); local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const localBlock = Buffer.concat([local, nameBuf, data]);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0x21, 14); cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28); cd.writeUInt32LE(0, 42);
    const cdBlock = Buffer.concat([cd, nameBuf]);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cdBlock.length, 12); eocd.writeUInt32LE(localBlock.length, 16);
    return Buffer.concat([localBlock, cdBlock, eocd]);
};

// 用 exceljs 生成一个真实工作簿（ZIP+XML 容器），随后各用例复制改名伪装
const makeXlsx = async (target: string): Promise<void> => {
    const mod: any = await import("exceljs");
    const ExcelJS = mod.default ?? mod;
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Sniff");
    ws.addRow(["field", "type", "required"]);
    ws.addRow(["id", "number", true]);
    await wb.xlsx.writeFile(target);
};

// fixture 准备在模块顶层（node:test 的 describe 回调是同步的，await 须在外）
const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dsc-sniff-"));
const realXlsx = path.join(dir, "real.xlsx");
const fakeCsv = path.join(dir, "image-11.csv");       // 复测事故同款：xlsx 内容伪装成 .csv
const fakeXlsxTxt = path.join(dir, "fake.xlsx");      // 文本内容伪装成 .xlsx
const legacyXls = path.join(dir, "legacy.xls");       // OLE2 头（真 .xls 形态）
const plainTxt = path.join(dir, "plain.txt");
const plainZipCsv = path.join(dir, "archive.csv");     // 普通 ZIP（非工作簿）伪装成 .csv——防重复试文案

await makeXlsx(realXlsx);
await fs.copyFile(realXlsx, fakeCsv);
await fs.writeFile(fakeXlsxTxt, "name,qty\napple,3\n", "utf-8");
// OLE2 复合文档签名 D0 CF 11 E0 A1 B1 1A E1 + 占位内容（exceljs 不产 .xls，手造头触发同一判定）
await fs.writeFile(legacyXls, Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00]));
await fs.writeFile(plainTxt, "hello plain text\n", "utf-8");
await fs.writeFile(plainZipCsv, makePlainZip("a.txt", Buffer.from("hello\n", "utf-8")));

describe("read_xlsx / read_file 按文件头识别 xlsx（卡 1）", () => {
    it("真 .xlsx 直接读出单元格（回归钉：扩展名与内容一致路径不变）", async () => {
        const r = textOf(await readXlsx({ path: realXlsx }));
        assert.ok(r.includes("Sniff"), `sheet 名在头部：${r.slice(0, 120)}`);
        assert.ok(r.includes("field"), "表头单元格在输出");
        assert.ok(r.includes("id"), "数据单元格在输出");
    });

    it("xlsx 内容改名 .csv → read_xlsx 仍能解析（按文件头识别，治病灶 2）", async () => {
        const r = textOf(await readXlsx({ path: fakeCsv }));
        assert.ok(r.includes("Sniff"), `sheet 名在头部：${r.slice(0, 120)}`);
        assert.ok(r.includes("field") && r.includes("id"), "单元格内容完整");
        assert.ok(!r.includes("格式不支持"), "不因扩展名被拒");
    });

    it("xlsx 内容改名 .csv → read_file 得到转介提示而非乱码", async () => {
        const r = textOf(await readFile({ path: fakeCsv }));
        assert.ok(r.includes("read_xlsx"), `转介 read_xlsx：${r.slice(0, 160)}`);
        assert.ok(!r.includes("PK\u0003\u0004"), "不输出 ZIP 头乱码");
    });

    it("OLE2 头 .xls → read_xlsx 拒并给另存提示", async () => {
        const r = textOf(await readXlsx({ path: legacyXls }));
        assert.ok(r.includes("另存为 .xlsx"), `另存提示：${r.slice(0, 160)}`);
    });

    it("文本文件伪装 .xlsx → read_xlsx 拒（文件头不是 ZIP）", async () => {
        const r = textOf(await readXlsx({ path: fakeXlsxTxt }));
        assert.ok(r.includes("格式不支持"), `不支持提示：${r.slice(0, 160)}`);
    });

    it("普通 ZIP（非工作簿）伪装 .csv → read_xlsx 明确回报「是 ZIP 容器但不是 xlsx 工作簿」（防重复试）", async () => {
        const r = textOf(await readXlsx({ path: plainZipCsv }));
        assert.ok(r.includes("ZIP 容器但不是 xlsx 工作簿"), `应点明不是工作簿：${r.slice(0, 200)}`);
        assert.ok(!/无任何 sheet/.test(r), "旧文案「工作簿无任何 sheet」会误导模型换 sheet 参数重试，已退役");
    });

    it("普通文本文件两工具行为不变：read_file 正常读、不误转介（回归钉）", async () => {
        const r = textOf(await readFile({ path: plainTxt }));
        assert.ok(r.includes("hello plain text"), "文本照常读出");
        assert.ok(!r.includes("read_xlsx"), "不误转介");
    });
});
