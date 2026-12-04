/**
 * @file session/exportStrings.ts
 * @description 会话导出（exportMarkdown.ts）用户可见文案（#15 屏显串英文输出化，2026-12-03）：
 *  导出 md 的标题/区块标签/空会话提示。形态公约见 registry/strings/fsStrings.ts；键集一致性由
 *  tests/i18n-parity.test.ts 钉死。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const EXPORT_STRINGS = {
    zh: {
        truncSuffix: (len: number) => `\n…（已截断，原文 ${len} 字符）`,
        sectionArgs: "**参数**",
        sectionResult: "**结果**",
        imgAttachmentNote: (n: number) => `（含 ${n} 张图片附件）\n`,
        userHeading: (time: string) => `## 🧑 用户 · ${time}`,
        thinkingSummary: "💭 思考过程",
        assistantHeading: (time: string) => `## 🤖 助手 · ${time}`,
        unpairedToolSummary: "🛠（未配对的工具结果）",
        unpairedToolHeading: (time: string) => `## 🛠 工具结果 · ${time}`,
        exportTitle: "# DeepSeeker-Code 会话导出",
        metaSessionId: (id: string) => `- 会话 ID：\`${id}\``,
        metaTitle: (title: string) => `- 标题：${title}`,
        metaExportTime: (time: string) => `- 导出时间：${time}`,
        metaMessageCount: (n: number) => `- 消息：${n} 条`,
        emptySession: "（空会话）\n",
    },
    en: {
        truncSuffix: (len: number) => `\n… (truncated; original ${len} chars)`,
        sectionArgs: "**Args**",
        sectionResult: "**Result**",
        imgAttachmentNote: (n: number) => `(${n} image attachments included)\n`,
        userHeading: (time: string) => `## 🧑 User · ${time}`,
        thinkingSummary: "💭 Thinking process",
        assistantHeading: (time: string) => `## 🤖 Assistant · ${time}`,
        unpairedToolSummary: "🛠 (unpaired tool result)",
        unpairedToolHeading: (time: string) => `## 🛠 Tool result · ${time}`,
        exportTitle: "# DeepSeeker-Code Session Export",
        metaSessionId: (id: string) => `- Session ID: \`${id}\``,
        metaTitle: (title: string) => `- Title: ${title}`,
        metaExportTime: (time: string) => `- Exported at: ${time}`,
        metaMessageCount: (n: number) => `- Messages: ${n}`,
        emptySession: "(empty session)\n",
    },
} satisfies LocaleTable;

export const exportT = () => pickTable(EXPORT_STRINGS);
