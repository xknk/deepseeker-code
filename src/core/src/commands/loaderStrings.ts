/**
 * @file commands/loaderStrings.ts
 * @description commands 域用户可见文案（#15 屏显串英文输出化，2026-12-03）：loader.ts 诊断/正文截断提示。
 *  形态公约见 registry/strings/fsStrings.ts；键集一致性由 tests/i18n-parity.test.ts 钉死。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const LOADER_STRINGS = {
    zh: {
        frontmatterInvalid: (file: string) => `⚠️ [commands] frontmatter 格式无效（${file}），已跳过`,
        missingDescription: (file: string) => `⚠️ [commands] 缺少 description（${file}），已跳过`,
        nameInvalid: (name: string, file: string) => `⚠️ [commands] name "${name}" 不合法（仅允许小写字母/数字/连字符，${file}），已跳过`,
        bodyTruncated: (max: number) => `\n\n…[命令正文超 ${max} 字节，已截断]`,
        loadedLog: (n: number) => `⌘ [commands] 已加载 ${n} 个斜杠命令`,
        loadFail: (msg: string) => `⚠️ [commands] 加载失败（已跳过）: ${msg}`,
    },
    en: {
        frontmatterInvalid: (file: string) => `⚠️ [commands] Invalid frontmatter (${file}); skipped`,
        missingDescription: (file: string) => `⚠️ [commands] Missing description (${file}); skipped`,
        nameInvalid: (name: string, file: string) => `⚠️ [commands] Invalid name "${name}" (lowercase letters/digits/hyphens only, ${file}); skipped`,
        bodyTruncated: (max: number) => `\n\n…[Command body exceeds ${max} bytes; truncated]`,
        loadedLog: (n: number) => `⌘ [commands] Loaded ${n} slash commands`,
        loadFail: (msg: string) => `⚠️ [commands] Failed to load (skipped): ${msg}`,
    },
} satisfies LocaleTable;

export const loaderT = () => pickTable(LOADER_STRINGS);
