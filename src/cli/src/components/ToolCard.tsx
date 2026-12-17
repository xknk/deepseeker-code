/**
 * @file cli/src/components/ToolCard.tsx
 * @description 工具调用渲染（2026-12-17 对齐 VSCode 端「方案 A · 一体化终端卡」）：
 *   头行：⏺(按安全等级着色) toolName(加粗)  <主参数暗色>  <状态：✓ 3.2s / ✗，运行中省略>
 *   卡体：框线字符绘制（纯前景色，无背景——Ink Static 迁移带底色会留错位残影）：
 *     ┌─ IN ───────────
 *     │ <调用原文：命令全文 / 路径+处数 / 关键参数逐行>
 *     ├─ OUT ──────────
 *     │ <结果多行 / 运行中进度末行>
 *     └────────────────
 *   IN/OUT 各自钳行数，超出以「⋯ 还有 N 行」示意（完整内容在 transcript）。
 *   卡内零动画（逐帧 tick 会叠帧，见 git 历史）：进度由 OUT 段静态表达。
 */
import React from "react";
import { Box, Text } from "ink";
import { THEME } from "../theme.ts";
import { argHint, resultPreview, findTool, strWidth, truncateMiddle, wrapText } from "../util.ts";
import { EDIT_TOOL_NAMES, extractEditPairs, pairsToDisplayRows } from "../diffView.ts";

type Props = {
    toolName: string;
    args?: unknown;
    result?: string;
    ok?: boolean;
    status: "running" | "done";
    /** 运行中实时进度（tool.progress，如 run_command 的 stdout）；done 后不展示。 */
    progress?: string;
    wrapW: number;
    /** 执行耗时（tool.end 落值）：头行「✓ 3.2s」；回放行缺省只显 ✓。 */
    durationMs?: number;
};

/** 调用原文（IN 段）：命令类=命令全文；编辑类=路径+处数（内容看下方 diff，不重复）；
 *  其余=关键参数逐行 `k: v`（常用键优先，超长值截断）。与 VSCode 端 rows.js formatInvocation 同构。 */
const INV_KEYS = ["command", "cmd", "path", "file_path", "filePath", "pattern", "query", "url", "name"];
const safeJson = (v: unknown): string => { try { return JSON.stringify(v); } catch { return String(v); } };
const formatInvocation = (toolName: string, args: unknown): string => {
    if (args == null || args === "") return "";
    if (typeof args !== "object") return String(args);
    const o = args as Record<string, unknown>;
    if ((EDIT_TOOL_NAMES as readonly string[]).includes(toolName)) {
        const p = String(o.path ?? o.file_path ?? o.filePath ?? "");
        const n = Array.isArray(o.edits) ? o.edits.length : o.old_str ? 1 : 0;
        return [p, n > 1 ? `edits: ${n}` : ""].filter(Boolean).join("\n");
    }
    const cmd = o.command ?? o.cmd;
    if (typeof cmd === "string" && cmd) return cmd;
    const lines: string[] = [];
    const push = (k: string, v: unknown): void => {
        if (v == null || v === "") return;
        lines.push(`${k}: ${truncateMiddle(typeof v === "string" ? v : safeJson(v), 160)}`);
    };
    for (const k of INV_KEYS) push(k, o[k]);
    for (const k of Object.keys(o).sort()) if (!INV_KEYS.includes(k)) push(k, o[k]);
    return lines.join("\n");
};

/** 耗时格式化：≥10s 取整秒，其余一位小数（与 VSCode 端 fmtSecs 同构）。 */
const fmtSecs = (ms: number): string => {
    const s = Math.max(0, ms / 1000);
    return s >= 10 ? `${Math.round(s)}s` : `${Math.round(s * 10) / 10}s`;
};

const IN_MAX_LINES = 8;
const OUT_MAX_LINES = 10;

export const ToolCard = ({ toolName, args, result, ok, status, progress, wrapW, durationMs }: Props): React.ReactElement => {
    const tool = findTool(toolName);
    const level = (tool?.function as { safetyLevel?: string } | undefined)?.safetyLevel;
    // ⏺ 标记色随安全等级（替代文字徽标）：只读=蓝 / 写入=橙 / 危险=红
    const markerColor = level === "danger" ? THEME.danger : level === "mutation" ? THEME.warn : THEME.blue;

    // 状态：完成「✓ 3.2s」/ 失败「✗」；运行中省略（进度交给 OUT 段 + 底部状态条）
    const statusIcon = status === "running" ? "" : ok ? "✓" : "✗";
    const statusColor = ok ? THEME.ok : THEME.danger;
    const durText = status === "done" && durationMs != null ? ` ${fmtSecs(durationMs)}` : "";

    // 主参数：先按 60 字符取预览，再按可用宽度收紧（给工具名 + 状态留位）
    const hint = truncateMiddle(argHint(args, 60), Math.max(8, wrapW - strWidth(toolName) - 12));

    // 卡宽与内容宽（"│ " 前缀占 2 列）；框线段「┌─ IN 」占 6 列
    const W = Math.max(24, Math.min(wrapW, 120));
    const inner = Math.max(12, W - 2);
    const dash = (label: string, corner: string): string =>
        `${corner}─ ${label} ${"─".repeat(Math.max(4, W - 6 - label.length))}`;
    const topBorder = dash("IN", "┌");
    const midBorder = dash("OUT", "├");
    const bottomBorder = `└${"─".repeat(Math.max(4, W - 1))}`;

    // IN 段：调用原文，钳行
    const inAll = wrapText(formatInvocation(toolName, args), inner).map((l) => l.trimEnd());
    const inShown = inAll.slice(0, IN_MAX_LINES);
    const inMore = inAll.length - inShown.length;

    // OUT 段：done=结果多行（钳行）/ running=进度末行或「运行中…」
    const outColor = status === "running" ? THEME.gray : ok ? THEME.gray : THEME.danger;
    const outAll = (() => {
        if (status === "running") {
            const last = progress ? progress.replace(/\r/g, "").split("\n").map((s) => s.trim()).filter(Boolean).pop() ?? "" : "";
            return wrapText(last || "运行中…", inner);
        }
        if (!result || !String(result).trim()) return [] as string[];
        return wrapText(resultPreview(result, 4000), inner);
    })();
    const outShown = outAll.slice(0, OUT_MAX_LINES);
    const outMore = outAll.length - outShown.length;
    const hasCard = inShown.length > 0 || outShown.length > 0;

    // ★ 编辑类工具红绿 diff（对齐 Claude Code）：纯 UI 层从 args 计算，不进工具结果字符串。
    const MAX_DIFF_LINES = 14;
    const diffAll = (() => {
        if (status !== "done" || !ok) return null;
        if (!(EDIT_TOOL_NAMES as readonly string[]).includes(toolName)) return null;
        const pairs = extractEditPairs(toolName, args);
        return pairs ? pairsToDisplayRows(pairs) : null;
    })();
    const diffRows = diffAll ? diffAll.slice(0, MAX_DIFF_LINES) : null;
    const diffHidden = diffAll ? Math.max(0, diffAll.length - MAX_DIFF_LINES) : 0;

    return (
        <Box flexDirection="column" marginTop={0.3} marginBottom={0.3}>
            {/* 头行：⏺(安全色) + 工具名(加粗白) + 主参数(暗) + 状态；无背景色、无动画 */}
            <Box flexDirection="row" flexShrink={0}>
                <Text color={markerColor} bold>{"⏺ "}</Text>
                <Text color={THEME.white} bold>{toolName}</Text>
                {hint ? <Text color={THEME.grayDim}>{`  ${hint}`}</Text> : null}
                {statusIcon ? <Text color={statusColor}>{`  ${statusIcon}${durText}`}</Text> : null}
            </Box>
            {/* 一体化终端卡：IN/OUT 框线段（纯前景色），超行以「⋯ 还有 N 行」示意 */}
            {hasCard ? (
                <Box flexDirection="column" flexShrink={0} marginTop={0.3}>
                    <Text color={THEME.grayDim}>{topBorder}</Text>
                    {inShown.map((line, i) => (
                        <Text key={`in-${i}`} color={THEME.grayDim}>{"│ "}<Text color={THEME.white}>{line}</Text></Text>
                    ))}
                    {inMore > 0 ? <Text color={THEME.grayDim}>{`│ ⋯ 还有 ${inMore} 行`}</Text> : null}
                    {outShown.length > 0 ? <Text color={THEME.grayDim}>{midBorder}</Text> : null}
                    {outShown.map((line, i) => (
                        <Text key={`out-${i}`} color={THEME.grayDim}>{"│ "}<Text color={outColor}>{line}</Text></Text>
                    ))}
                    {outMore > 0 ? <Text color={THEME.grayDim}>{`│ ⋯ 还有 ${outMore} 行`}</Text> : null}
                    <Text color={THEME.grayDim}>{bottomBorder}</Text>
                </Box>
            ) : null}
            {/* 编辑类工具的红绿 diff（- 红 / + 绿 / 省略行暗灰）；前景色无背景（Ink Static 擦写约束） */}
            {diffRows && diffRows.length > 0 ? diffRows.map((r, i) => (
                <Box key={`diff-${i}`} flexDirection="row" flexShrink={0}>
                    <Text color={THEME.grayDim}>{"  "}</Text>
                    {r.t === "ellip" ? (
                        <Text color={THEME.grayDim}>{r.n > 0 ? `⋯ ${r.n} 行未变` : "⋯"}</Text>
                    ) : (
                        <Text color={r.t === "del" ? THEME.danger : r.t === "add" ? THEME.ok : THEME.grayDim}>
                            {`${r.t === "del" ? "- " : r.t === "add" ? "+ " : "  "}${truncateMiddle(r.s, Math.max(20, wrapW - 8))}`}
                        </Text>
                    )}
                </Box>
            )) : null}
            {diffHidden > 0 ? (
                <Box flexDirection="row" flexShrink={0}>
                    <Text color={THEME.grayDim}>{"  "}</Text>
                    <Text color={THEME.grayDim}>{`…（另有 ${diffHidden} 行改动未显示）`}</Text>
                </Box>
            ) : null}
        </Box>
    );
};
