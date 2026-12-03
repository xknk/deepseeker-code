/**
 * @file tool/registry/strings/globStrings.ts
 * @description glob（glob.ts）的用户可见结果串双语词表（#15，2026-12-03）。
 *  范围与形态公约见 strings/fsStrings.ts 头注。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const GLOB_STRINGS = {
    zh: {
        patternRequired: "[Glob失败]：传入的检索 pattern 不能为空。",
        noMatches: (pattern: string) => `未匹配到任何文件（模式: ${pattern}）`,
        scanLimitPrefix: (max: number) => `⚠️ [已达到项目安全扫描上限 ${max} 节点] `,
        hitsTruncated: (pattern: string, n: number) => `[Glob: ${pattern} | 共 ${n} 个匹配，已截断]`,
        hitsHiddenTail: (n: number) => `\n\n[... 匹配项过多，已隐藏剩余 ${n} 个结果，请缩小搜索起始目录 path ...]`,
        hitsHead: (pattern: string, n: number) => `[Glob: ${pattern} | ${n} 个匹配]`,
        scanFail: (msg: string) => `glob 检索失败: ${msg}`,
    },
    en: {
        patternRequired: "[Glob failed]: the search pattern must not be empty.",
        noMatches: (pattern: string) => `No files matched (pattern: ${pattern})`,
        scanLimitPrefix: (max: number) => `⚠️ [Project safe-scan cap of ${max} nodes reached] `,
        hitsTruncated: (pattern: string, n: number) => `[Glob: ${pattern} | ${n} matches, truncated]`,
        hitsHiddenTail: (n: number) => `\n\n[... Too many matches; ${n} remaining results hidden — narrow the search root path ...]`,
        hitsHead: (pattern: string, n: number) => `[Glob: ${pattern} | ${n} matches]`,
        scanFail: (msg: string) => `glob search failed: ${msg}`,
    },
} satisfies LocaleTable;

export const globT = () => pickTable(GLOB_STRINGS);
