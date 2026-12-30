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
        // ★ 卡 4（2026-12-30）：自动模式不等人——自动选第一项（模型的建议）继续；这条结果同时是界面提示
        autoSuggested: (q: string, label: string) => `（自动模式 · 按建议继续）问：「${q}」→ 已自动选第一项「${label}」（你的建议）。请把这个问题与所选项补进方案文件「需要用户决定的问题」一节，用户事后可查、随时插话。`,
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
        // ★ Card 4 (2026-12-30): auto mode never waits — first option (the model's suggestion) chosen automatically
        autoSuggested: (q: string, label: string) => `(auto mode · proceeding with the suggestion) Question: "${q}" → first option "${label}" (your suggestion) chosen automatically. Add this question and the chosen option to the "questions for the user" section of the plan file; the user can review it later and interject anytime.`,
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
