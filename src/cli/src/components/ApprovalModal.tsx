/**
 * @file cli/src/components/ApprovalModal.tsx
 * @description 工具审批模态（纯展示）：展示 detail + toolName + 允许/拒绝两项。
 *  按键导航（↑↓/Enter/Esc）由 App 层 useInput 统一处理，调用 resolveApproval。
 *  ★ edit_file 的 detail 含【减少】/【增加】结构：解析成红绿 diff 展示（- 删 / + 增，
 *    上下文折叠），其余工具维持纯文本 wrapText。
 *  ★ I-6 第四批「查看完整内容」：core guard 经 meta 附带截断前全文（fullDetail），按 f 展开时
 *    以同一套红绿渲染基建显示未截断内容（展开态不设折叠行数封顶，仅绝对上限防糊屏）。
 */
import React from "react";
import { Box, Text } from "ink";
import { THEME } from "../theme.ts";
import { S } from "../strings.ts";
import { truncateMiddle, wrapText } from "../util.ts";
import { parseApprovalDiff, pairsToDisplayRows } from "../diffView.ts";
import { MultilineInput } from "./MultilineInput.tsx";
import type { ApprovalDecision, ApprovalMeta } from "@/host/type.ts";

type Props = {
    toolName: string; detail: string; fullDetail?: string; cause?: ApprovalMeta["cause"]; expanded: boolean; selectedIndex: number; wrapW: number;
    /** ★ #18 拒绝附指令：备注输入（选中拒绝项时渲染；editing=true 时 MultilineInput 接管打字）。 */
    noteEditing: boolean;
    noteDraft: string;
    noteDraftCursor: number;
    onNoteChange: (value: string, cursor: number) => void;
    onNoteSubmit: () => void;
};

type ApprovalOption = { label: string; value: ApprovalDecision; color: string };
const OPTIONS: ApprovalOption[] = [
    { label: S.approvalAllow, value: 'allow-once', color: THEME.ok },
    // ★ I-4：会话级记忆（对标 CC「本会话不再询问」）——纯内存，会话结束失效
    { label: S.approvalAllowSession, value: 'allow-session', color: THEME.ok },
    { label: S.approvalAllowAlways, value: 'allow-always', color: THEME.warn },
    { label: S.approvalDeny, value: 'deny', color: THEME.danger },
];

/**
 * ★ A1 场景化选项组（#18，2026-12-22，前端静态映射——协议不发 decisions 数组）：
 *  - read_mcp_resource / get_mcp_prompt：session/always 两档是「点了也不记忆」的假按钮
 *    （core permissions.ts 审批记忆白名单 buildBareAllowRule 注释原文「刻意不收录」——外部内容注入面
 *    逐次审批是对的设计）→ 收窄至
 *    「允许本次 / 拒绝」（用户 12-22 已拍板）；
 *  - cause='sensitive-file'（2026-12-25 分档）：敏感文件批准仅本次（core 侧 sensitivePinned 顶掉
 *    allow 规则 + guard 不落豁免规则）→ session/always 同为假按钮 → 收窄「允许本次 / 拒绝」；
 *  - MCP 外部工具（mcp__ 前缀）：A0 拍板不裁（per-tool 裸名规则与用户手写等价、无越权放大）→ 全四项；
 *  - 其余工具全四项。
 *  导航（App useInput）与渲染（本组件）共用同一结果，防「键盘选到隐藏项 / 下标错位」。
 */
export const optionGroupFor = (toolName: string, cause?: string): ApprovalOption[] =>
    ((toolName === "read_mcp_resource" || toolName === "get_mcp_prompt") || cause === "sensitive-file")
        ? [OPTIONS[0], OPTIONS[3]]
        : OPTIONS;

/** 审批 diff 展示行数封顶（每处修改独立折叠上下文，总量再截断防超长 old_str 糊满屏）。 */
const MAX_DIFF_LINES = 18;
/** 展开完整内容时的绝对上限（截断前全文可能是上千行 diff；仍有界，只是宽绰得多）。 */
const MAX_FULL_LINES = 400;

export const ApprovalModal = ({ toolName, detail, fullDetail, cause, expanded, selectedIndex, wrapW, noteEditing, noteDraft, noteDraftCursor, onNoteChange, onNoteSubmit }: Props): React.ReactElement => {
    const contentW = Math.max(16, wrapW);
    // ★ A1：渲染与导航同源——选项组按 toolName+cause 场景化（拒绝项下标也随组取，防收窄组下标错位）
    const group = optionGroupFor(toolName, cause);
    const denyIdx = group.findIndex((o) => o.value === 'deny');
    // ★ I-6 展开态优先：有 fullDetail 且按 f 展开时渲染截断前全文（同一套解析/红绿管线，仅封顶不同）
    const showFull = expanded && !!fullDetail;
    const sourceText = showFull ? fullDetail! : detail;
    // edit_file：detail 解析为 header + 各处 old/new → 红绿 diff；解析失败回退纯文本
    const parsed = parseApprovalDiff(sourceText, toolName);
    const diffRows = parsed ? pairsToDisplayRows(parsed.sections) : null;
    const cap = showFull ? MAX_FULL_LINES : MAX_DIFF_LINES;

    return (
        <Box flexDirection="column" borderStyle="round" borderColor={THEME.warn} paddingX={1} paddingY={1} marginTop={1}>
            <Text color={THEME.warn} bold>{S.approvalTitle} · {toolName}</Text>
            <Box flexDirection="column" marginTop={0.5} marginBottom={0.5}>
                {parsed && diffRows ? (
                    <>
                        {wrapText(parsed.header, contentW).map((line, j) => (
                            <Text key={`h-${j}`} color={THEME.white}>{line}</Text>
                        ))}
                        {diffRows.slice(0, cap).map((r, i) => (
                            <Text key={`d-${i}`} color={
                                r.t === "del" ? THEME.danger : r.t === "add" ? THEME.ok : THEME.grayDim
                            }>
                                {r.t === "ellip"
                                    ? (r.n > 0 ? `  ⋯ ${r.n} 行未变` : "  ⋯")
                                    : `${r.t === "del" ? "- " : r.t === "add" ? "+ " : "  "}${truncateMiddle(r.s, Math.max(20, contentW - 2))}`}
                            </Text>
                        ))}
                        {diffRows.length > cap ? (
                            <Text color={THEME.grayDim}>{`  …（另有 ${diffRows.length - cap} 行未显示${showFull ? "" : "，按 f 查看完整内容"}）`}</Text>
                        ) : null}
                    </>
                ) : (
                    wrapText(sourceText || "(无说明)", contentW).map((line, j) => (
                        <Text key={j} color={THEME.white}>{line}</Text>
                    ))
                )}
            </Box>
            {fullDetail ? <Text color={THEME.grayDim}>{S.approvalFullHint}</Text> : null}
            <Text color={THEME.grayDim}>{S.approvalPrompt}</Text>
            {group.map((opt, i) => {
                const active = i === selectedIndex;
                return (
                    <Box key={opt.label} flexDirection="row">
                        <Text color={active ? THEME.coralBright : undefined} bold>{active ? "› " : "  "}</Text>
                        {/* #16-④（2026-12-22）：语义色上四选项（allow 绿调/always 黄调/deny 红调）——主次分明；
                            选中态仍白字加粗高亮（焦点可读性优先于语义色） */}
                        <Text color={active ? THEME.white : opt.color} bold={active}>{opt.label}</Text>
                    </Box>
                );
            })}
            {/* ★ #18 拒绝附指令（2026-12-22，对标 CC「Tell Claude what to do instead」）：选中拒绝项时
                渲染备注输入框（自研 MultilineInput，QuestionModal Other 自由输入同款）。
                editing=false 仅占位示意（active=false 不按键）；App 层 Enter 进入编辑态。 */}
            {selectedIndex === denyIdx ? (
                <Box flexDirection="row" marginLeft={2} marginTop={0.5}>
                    <MultilineInput
                        value={noteDraft}
                        cursor={noteDraftCursor}
                        onChange={onNoteChange}
                        onSubmit={onNoteSubmit}
                        active={noteEditing}
                        placeholder={S.approvalDenyNotePh}
                    />
                </Box>
            ) : null}
        </Box>
    );
};
