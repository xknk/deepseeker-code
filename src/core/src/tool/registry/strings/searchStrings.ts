/**
 * @file tool/registry/strings/searchStrings.ts
 * @description search_grep（search.ts）的用户可见结果串双语词表（#15，2026-12-03）。
 *  范围与形态公约见 strings/fsStrings.ts 头注。
 *  ★ get_project_guide 的兜底骨架文案（含「系统提示/自动生成骨架」两行与 baselineTemplate）是
 *  模型面引导（喂给模型的项目认知脚手架），保持中文不进词表。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const SEARCH_STRINGS = {
    zh: {
        queryRequired: "[检索失败]：传入的检索关键词不能为空。",
        noMatches: (query: string) => `未找到与 "${query}" 相关的任何代码匹配项。`,
        hitsHiddenTail: (n: number) => `\n\n[... 匹配项过多，已隐藏剩余的 ${n} 条结果，建议更换更精准的关键词，或用 path 参数限定到具体目录/项目后重试 ...]`,
        timeout: `⏳ [检索超时]：30s 内未完成（疑似命中巨型/异常文件）。建议缩小关键词或限定目录后重试。`,
        scanFail: (msg: string) => `检索失败: ${msg}`,
    },
    en: {
        queryRequired: "[Search failed]: the search keyword must not be empty.",
        noMatches: (query: string) => `No code matches found for "${query}".`,
        hitsHiddenTail: (n: number) => `\n\n[... Too many matches; ${n} remaining results hidden — try a more precise keyword, or narrow the scope with the path argument (directory/project) and retry ...]`,
        timeout: `⏳ [Search timeout]: did not finish within 30s (likely hit a huge/abnormal file). Narrow the keyword or limit the directory and retry.`,
        scanFail: (msg: string) => `Search failed: ${msg}`,
    },
} satisfies LocaleTable;

export const searchT = () => pickTable(SEARCH_STRINGS);
