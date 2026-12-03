/**
 * @file memory/strings.ts
 * @description memory 域用户可见文案（#15 屏显串英文输出化，2026-12-03）：loader.ts 诊断/接入横幅。
 *  形态公约见 registry/strings/fsStrings.ts；键集一致性由 tests/i18n-parity.test.ts 钉死。
 *  注意：loader.ts 的 `[外部:${label}] ${title}` 索引行格式为模型面（进记忆索引注入），不进词表。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const MEMORY_STRINGS = {
    zh: {
        frontmatterInvalid: (file: string) => `⚠️ [memory] frontmatter 格式无效（${file}），已跳过`,
        missingNameOrDesc: (file: string) => `⚠️ [memory] 缺少 name 或 description（${file}），已跳过`,
        nameInvalid: (name: string, file: string) => `⚠️ [memory] name "${name}" 不合法（仅允许小写字母/数字/连字符，${file}），已跳过`,
        bodyEmpty: (file: string) => `⚠️ [memory] 正文为空（${file}），已跳过`,
        typeInvalid: (type: string, file: string) => `⚠️ [memory] type "${type}" 非法（须 user/feedback/project/reference，${file}），已跳过`,
        extNameDeriveFail: (file: string) => `⚠️ [memory] 外部文件名主干无法生成合法记忆名（${file}），已跳过`,
        extBodyTruncated: (max: number, file: string) => `⚠️ [memory] 外部文件超 ${max} 字节已截断（${file}）`,
        extSoftLimitDropped: (max: number, dropped: string[]) => `⚠️ [memory] 外部条目超软上限 ${max}，按 mtime 丢弃最旧 ${dropped.length} 条：${dropped.join("、")}`,
        extBudgetExceeded: (maxCount: number, maxIndexBytes: number, skipped: string[]) => `⚠️ [memory] 外部条目超共享预算（MEMORY_LIMITS：${maxCount} 条/${maxIndexBytes} 字节），拒载：${skipped.join("、")}`,
        extEnabledBanner: "🌐 [memory] 外部记忆已接入（只读）：来源文件内容将随请求发送给 DeepSeek API。关闭：settings.json engine.memoryExternal=false",
        loadedLog: (n: number) => `🧠 [memory] 已加载 ${n} 条记忆`,
        loadFail: (msg: string) => `⚠️ [memory] 加载失败（已跳过）: ${msg}`,
    },
    en: {
        frontmatterInvalid: (file: string) => `⚠️ [memory] Invalid frontmatter (${file}); skipped`,
        missingNameOrDesc: (file: string) => `⚠️ [memory] Missing name or description (${file}); skipped`,
        nameInvalid: (name: string, file: string) => `⚠️ [memory] Invalid name "${name}" (lowercase letters/digits/hyphens only, ${file}); skipped`,
        bodyEmpty: (file: string) => `⚠️ [memory] Empty body (${file}); skipped`,
        typeInvalid: (type: string, file: string) => `⚠️ [memory] Invalid type "${type}" (must be user/feedback/project/reference, ${file}); skipped`,
        extNameDeriveFail: (file: string) => `⚠️ [memory] External file basename cannot yield a valid memory name (${file}); skipped`,
        extBodyTruncated: (max: number, file: string) => `⚠️ [memory] External file exceeded ${max} bytes and was truncated (${file})`,
        extSoftLimitDropped: (max: number, dropped: string[]) => `⚠️ [memory] External items over soft cap ${max}; dropped ${dropped.length} oldest by mtime: ${dropped.join(", ")}`,
        extBudgetExceeded: (maxCount: number, maxIndexBytes: number, skipped: string[]) => `⚠️ [memory] External items exceed the shared budget (MEMORY_LIMITS: ${maxCount} items/${maxIndexBytes} bytes); not loaded: ${skipped.join(", ")}`,
        extEnabledBanner: "🌐 [memory] External memory enabled (read-only): source file contents will be sent to the DeepSeek API with requests. Disable via settings.json engine.memoryExternal=false",
        loadedLog: (n: number) => `🧠 [memory] Loaded ${n} memories`,
        loadFail: (msg: string) => `⚠️ [memory] Failed to load (skipped): ${msg}`,
    },
} satisfies LocaleTable;

export const memoryT = () => pickTable(MEMORY_STRINGS);
