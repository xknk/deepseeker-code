/**
 * @file tool/registry/strings/ideStrings.ts
 * @description ide_open_file / ide_diagnostics / ide_run_task（ide.ts）的用户可见结果串双语词表（#15，2026-12-03）。
 *  范围公约与形态公约见 strings/fsStrings.ts 头注；schema description 保持模型面中文不进词表。
 *  ★ 注意：原模块级常量 IDE_UNAVAILABLE 是加载期快照——词表取值必须在调用期（ideT()），禁止加载期取串。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const IDE_STRINGS = {
    zh: {
        unavailable: "[IDE 桥不可用]：当前宿主未接入 IDE。诊断请改用 run_command 跑对应工具链（tsc/vue-tsc/mvn compile 等）；打开文件请在回复中直接给出 文件路径:行号。本工具仅在 VSCode 宿主可用。",
        diagHead: (err: number, warn: number, info: number) => `[IDE 诊断] error×${err} warning×${warn} info×${info}`,
        diagSources: (s: string) => `（来源: ${s}）`,
        diagTruncated: (n: number) => `；另有 ${n} 条未显示`,
        diagEmptyHint: "\n（诊断为空：若目标文件可能未在 IDE 中加载，先 ide_open_file 打开再取一次）",
        diagFixHint: "\n修复后可再次调用确认清零。.vue 等诊断来自 IDE 语言服务器（如 Volar），与 run_command 跑 vue-tsc 的口径一致。",
        actionFail: (msg: string) => `[IDE 动作失败]：${msg}`,
        openPathRequired: "[打开失败]：path 不能为空。",
        ideException: (msg: string) => `[IDE 异常]：${msg}`,
        approvalTaskRun: (name: string) => `在 IDE 中触发任务「${name}」？任务将在 VSCode 终端面板执行。`,
        approvalTaskList: "读取 IDE 可用任务列表？",
    },
    en: {
        unavailable: "[IDE bridge unavailable]: the current host has no IDE attached. For diagnostics, run the toolchain via run_command instead (tsc/vue-tsc/mvn compile etc.); to open a file, give file path:line directly in your reply. This tool is only available in the VSCode host.",
        diagHead: (err: number, warn: number, info: number) => `[IDE diagnostics] error×${err} warning×${warn} info×${info}`,
        diagSources: (s: string) => ` (sources: ${s})`,
        diagTruncated: (n: number) => `; ${n} more not shown`,
        diagEmptyHint: "\n(No diagnostics: if the target file may not be loaded in the IDE, open it with ide_open_file first, then fetch again)",
        diagFixHint: "\nCall again after fixing to confirm the count reaches zero. Diagnostics for .vue etc. come from the IDE language server (e.g. Volar) — same source of truth as running vue-tsc via run_command.",
        actionFail: (msg: string) => `[IDE action failed]: ${msg}`,
        openPathRequired: "[Open failed]: path must not be empty.",
        ideException: (msg: string) => `[IDE error]: ${msg}`,
        approvalTaskRun: (name: string) => `Trigger task "${name}" in the IDE? It will run in the VSCode terminal panel.`,
        approvalTaskList: "List available IDE tasks?",
    },
} satisfies LocaleTable;

export const ideT = () => pickTable(IDE_STRINGS);
