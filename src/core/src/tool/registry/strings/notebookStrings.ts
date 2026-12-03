/**
 * @file tool/registry/strings/notebookStrings.ts
 * @description notebook_edit（notebook.ts）的用户可见结果串双语词表（#15，2026-12-03）。
 *  范围与形态公约见 strings/fsStrings.ts 头注。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const NOTEBOOK_STRINGS = {
    zh: {
        cellNotFound: (id: string) => `未找到 cell_id="${id}"`,
        deleteNeedLocator: "delete 需 cell_id 或有效 cell_index",
        insertNeedSource: "insert 需 new_source",
        replaceNeedLocator: "replace 需 cell_id 或有效 cell_index",
        deletedCell: (idx: number, type: string) => `已删除 cell @${idx}（${type}）`,
        insertedCell: (type: string, idx: number) => `已插入 ${type} cell @${idx}`,
        replacedWithType: (idx: number, oldType: string, newType: string) => `已替换 cell @${idx} 内容并转类型 ${oldType}→${newType}`,
        replacedCell: (idx: number, type: string) => `已替换 cell @${idx} 内容（${type}）`,
        approvalNotebook: (path: string, mode: string, locator: string, typePart: string, sourcePart: string) => `⚠️【Notebook 编辑审批】\n文件：${path}\n模式：${mode}${locator}${typePart}${sourcePart}`,
        locatorCellId: (id: string) => ` / cell_id=${id}`,
        locatorCellIndex: (i: number) => ` / cell_index=${i}`,
        locatorType: (t: string) => ` / 类型=${t}`,
        sourcePreview: (src: string) => `\n新内容：\n${src}`,
        missingPath: "[notebook_edit] 缺少参数 path。",
        notIpynb: (p: string) => `[notebook_edit] 仅支持 .ipynb 文件：${p}`,
        resolveFail: (msg: string) => `[notebook_edit] 路径解析失败：${msg}`,
        readFail: (msg: string) => `[notebook_edit] 读取失败：${msg}`,
        jsonParseFail: (msg: string) => `[notebook_edit] JSON 解析失败（非合法 .ipynb）：${msg}`,
        invalidNotebook: "[notebook_edit] 非合法 notebook（缺 cells 数组）。",
        refenceCheckFail: (msg: string) => `[notebook_edit] 二次围栏复检失败：${msg}`,
        writeFail: (msg: string) => `[notebook_edit] 写入失败：${msg}`,
    },
    en: {
        cellNotFound: (id: string) => `cell_id="${id}" not found`,
        deleteNeedLocator: "delete requires cell_id or a valid cell_index",
        insertNeedSource: "insert requires new_source",
        replaceNeedLocator: "replace requires cell_id or a valid cell_index",
        deletedCell: (idx: number, type: string) => `Deleted cell @${idx} (${type})`,
        insertedCell: (type: string, idx: number) => `Inserted ${type} cell @${idx}`,
        replacedWithType: (idx: number, oldType: string, newType: string) => `Replaced cell @${idx} content and converted type ${oldType}→${newType}`,
        replacedCell: (idx: number, type: string) => `Replaced cell @${idx} content (${type})`,
        approvalNotebook: (path: string, mode: string, locator: string, typePart: string, sourcePart: string) => `⚠️ [Notebook edit approval]\nFile: ${path}\nMode: ${mode}${locator}${typePart}${sourcePart}`,
        locatorCellId: (id: string) => ` / cell_id=${id}`,
        locatorCellIndex: (i: number) => ` / cell_index=${i}`,
        locatorType: (t: string) => ` / type=${t}`,
        sourcePreview: (src: string) => `\nNew content:\n${src}`,
        missingPath: "[notebook_edit] missing argument path.",
        notIpynb: (p: string) => `[notebook_edit] only .ipynb files are supported: ${p}`,
        resolveFail: (msg: string) => `[notebook_edit] path resolution failed: ${msg}`,
        readFail: (msg: string) => `[notebook_edit] read failed: ${msg}`,
        jsonParseFail: (msg: string) => `[notebook_edit] JSON parse failed (not a valid .ipynb): ${msg}`,
        invalidNotebook: "[notebook_edit] not a valid notebook (missing cells array).",
        refenceCheckFail: (msg: string) => `[notebook_edit] second fence recheck failed: ${msg}`,
        writeFail: (msg: string) => `[notebook_edit] write failed: ${msg}`,
    },
} satisfies LocaleTable;

export const notebookT = () => pickTable(NOTEBOOK_STRINGS);
