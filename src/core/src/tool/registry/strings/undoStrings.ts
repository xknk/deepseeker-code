/**
 * @file tool/registry/strings/undoStrings.ts
 * @description undo_list / undo_restore（undo.ts）的用户可见结果串双语词表（#15，2026-12-03）。
 *  范围与形态公约见 strings/fsStrings.ts 头注；undo/restore.ts 的恢复结果串在父任务 tool 域词表（tool/strings.ts）。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const UNDO_STRINGS = {
    zh: {
        listNoSession: `[undo_list 失败]：缺少会话上下文。`,
        listEmpty: `（当前会话没有可回退的变更。）`,
        listHeader: (n: number) => `[可回退项 ${n} 条，按时间倒序]`,
        listFooter: `\n\n用 undo_restore(undoId=...) 精确回退，或 undo_restore(restore_last=true) 回退最近一项。`,
        approvalRestoreLast: `申请回退最近一次文件变更（restore_last）。该操作会改写磁盘文件。`,
        approvalRestoreById: (id: string) => `申请回退文件变更（undoId=${id}）。该操作会改写磁盘文件。`,
        restoreNoSession: `[undo_restore 失败]：缺少会话上下文。`,
        restoreNeedArg: `[undo_restore 失败]：需提供 undoId，或设 restore_last=true。`,
        restoreNotFound: (id: string) => `[undo_restore 失败]：找不到 undoId 前缀 "${id}" 对应的记录，请用 undo_list 核对。`,
        restoreFail: (msg: string) => `[undo_restore 失败]：${msg}`,
    },
    en: {
        listNoSession: `[undo_list failed]: missing session context.`,
        listEmpty: `(No revertible changes in this session.)`,
        listHeader: (n: number) => `[${n} revertible items, newest first]`,
        listFooter: `\n\nUse undo_restore(undoId=...) to restore a specific item, or undo_restore(restore_last=true) for the most recent one.`,
        approvalRestoreLast: `Request to revert the most recent file change (restore_last). This rewrites files on disk.`,
        approvalRestoreById: (id: string) => `Request to revert a file change (undoId=${id}). This rewrites files on disk.`,
        restoreNoSession: `[undo_restore failed]: missing session context.`,
        restoreNeedArg: `[undo_restore failed]: provide an undoId, or set restore_last=true.`,
        restoreNotFound: (id: string) => `[undo_restore failed]: no record matches the undoId prefix "${id}" — verify with undo_list.`,
        restoreFail: (msg: string) => `[undo_restore failed]: ${msg}`,
    },
} satisfies LocaleTable;

export const undoT = () => pickTable(UNDO_STRINGS);
