/**
 * @file tool/registry/strings/todoStrings.ts
 * @description todo_write（todo.ts）的用户可见结果串双语词表（#15，2026-12-03）。
 *  范围与形态公约见 strings/fsStrings.ts 头注。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const TODO_STRINGS = {
    zh: {
        noSession: `[todo_write 失败]：缺少会话上下文（sessionId），无法持久化任务清单。`,
        tooMany: (n: number, max: number) => `[todo_write 失败]：任务条数 ${n} 超过上限 ${max}，请合理拆分。`,
        emptyContent: (n: number) => `[todo_write 失败]：有 ${n} 条任务缺少 content，请补全后再提交。`,
        updated: (total: number, inProgress: number, completed: number) => `✅ [todo_write] 任务清单已更新：共 ${total} 项 | 进行中 ${inProgress} | 已完成 ${completed}`,
    },
    en: {
        noSession: `[todo_write failed]: missing session context (sessionId); cannot persist the task list.`,
        tooMany: (n: number, max: number) => `[todo_write failed]: ${n} tasks exceed the cap of ${max}; split them up.`,
        emptyContent: (n: number) => `[todo_write failed]: ${n} task(s) are missing content; fill them in and resubmit.`,
        updated: (total: number, inProgress: number, completed: number) => `✅ [todo_write] Task list updated: ${total} total | in progress ${inProgress} | completed ${completed}`,
    },
} satisfies LocaleTable;

export const todoT = () => pickTable(TODO_STRINGS);
