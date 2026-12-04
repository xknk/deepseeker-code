/**
 * @file tool/registry/strings/askStrings.ts
 * @description ask_question（ask.ts）的用户可见结果串双语词表（#15，2026-12-03）。
 *  范围与形态公约见 strings/fsStrings.ts 头注；description 数组（zh）是模型面引导，保持中文不进词表。
 *  ★ en 结果里「Other 补充输入」语义与 zh 的「补充输入」字样提示对应——zh description 引用的
 *  「补充输入」字样仅在 zh locale 结果中字面出现，en 下语义由结果文本自明。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const ASK_STRINGS = {
    zh: {
        questionRequired: "[提问失败]：question 不能为空。",
        optionsRange: "[提问失败]：options 须为 2-4 个非空选项。",
        notSupported: "[提问不支持]：当前宿主不支持结构化提问（多为非交互环境）。请改用纯文本直接向用户列出选项并提问。",
        askException: (msg: string) => `[提问异常]：${msg}。请改用纯文本向用户提问。`,
        freeTextOnly: (free: string) => `用户经「Other」补充输入：「${free}」`,
        cancelled: "（用户取消了本次提问，未作选择。可按默认继续，或重新组织问题再次询问。）",
        selectedWithFree: (selPart: string, free: string) => `用户选择了 ${selPart}，并经「Other」补充输入：「${free}」`,
        selectedMulti: (n: number, selPart: string) => `用户选择了 ${n} 项：${selPart}`,
        selectedOne: (sel: string) => `用户选择：「${sel}」`,
        quote: (s: string) => `「${s}」`,
        joinMark: "、",
    },
    en: {
        questionRequired: "[Ask failed]: question must not be empty.",
        optionsRange: "[Ask failed]: options must be 2-4 non-empty choices.",
        notSupported: "[Ask not supported]: the current host does not support structured questions (usually a non-interactive environment). Ask the user in plain text instead, listing the options directly.",
        askException: (msg: string) => `[Ask error]: ${msg}. Fall back to asking the user in plain text.`,
        freeTextOnly: (free: string) => `The user typed via "Other": "${free}"`,
        cancelled: "(The user cancelled this question without choosing. Proceed with a default, or rephrase and ask again.)",
        selectedWithFree: (selPart: string, free: string) => `The user chose ${selPart}, and added via "Other": "${free}"`,
        selectedMulti: (n: number, selPart: string) => `The user chose ${n} options: ${selPart}`,
        selectedOne: (sel: string) => `The user chose: "${sel}"`,
        quote: (s: string) => `"${s}"`,
        joinMark: ", ",
    },
} satisfies LocaleTable;

export const askT = () => pickTable(ASK_STRINGS);
