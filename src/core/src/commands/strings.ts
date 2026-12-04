/**
 * @file commands/strings.ts
 * @description commands 域用户可见文案（#15 屏显串英文输出化，2026-12-03）：`!` bash 直跑的回显标记。
 *  调用时机在宿主 submit 层（run ALS 作用域之外）——locale 取 currentLocale() 的 defaultLocale 兜底档，
 *  宿主 activate/提交时 setDefaultLocale 即生效。loader 警告词表在 commands/loaderStrings.ts（fork 施工）。
 *  形态公约见 tool/registry/strings/fsStrings.ts 头注。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const BASH_STRINGS = {
    zh: {
        bashMidOmitted: (n: number) => `…（中段省略 ${n} 字符）…`,
        bashTimeout: (s: number) => `[超时中止（>${s}s）]\n`,
        bashExitCode: (code: number) => `[退出码 ${code}]\n`,
        bashNoOutput: "(无输出)",
    },
    en: {
        bashMidOmitted: (n: number) => `… (${n} chars omitted in the middle) …`,
        bashTimeout: (s: number) => `[timed out and aborted (> ${s}s)]\n`,
        bashExitCode: (code: number) => `[exit code ${code}]\n`,
        bashNoOutput: "(no output)",
    },
} satisfies LocaleTable;

export const bashT = () => pickTable(BASH_STRINGS);
