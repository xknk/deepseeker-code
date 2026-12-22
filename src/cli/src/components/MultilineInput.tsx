/**
 * @file cli/src/components/MultilineInput.tsx
 * @description 多行输入（完全受控）：Enter 提交、Shift+Enter 换行、←→↑↓ 移动、Backspace/Delete、光标块。
 *  value+cursor 由 App 持有（onChange 回传 newValue/newCursor），便于斜杠 Tab 补全同步光标到末尾。
 *  active=false 时（模态打开）忽略编辑键；斜杠菜单时 active=true 配合 suppressSubmit
 *  （字符/Backspace 仍可输入以过滤命令、补全后输参数，仅 Enter 交 App 执行选中命令）。
 */
import React, { useRef } from "react";
import { Box, Text, useInput } from "ink";
import { THEME } from "../theme.ts";

type Props = {
    value: string;
    cursor: number;
    onChange: (value: string, cursor: number) => void;
    onSubmit: () => void;
    active: boolean;
    /** 斜杠菜单激活时置 true：禁用 Enter 提交（交由 App 执行选中命令），但仍接受字符输入以过滤/补全/输参数。 */
    suppressSubmit?: boolean;
    placeholder?: string;
};

// ———— Windows Terminal Backspace 修复（2026-12-17 用户反馈「字没法删除了」） ————
// Windows Terminal/PowerShell 的 Backspace 键发 \x7f，Ink 5 的 parse-keypress 把 \x7f 硬编码成
// key.name='delete'（与 Delete 键 \x1b[3~ 同名，useInput 里 ch 均为空串，无法区分）——Backspace
// 落进向前删分支，光标在行尾时即空操作=删不了字。修法：模块加载期给 stdin 挂 'data' tap
// （import 时注册，早于 Ink useInput 渲染期注册的监听，同字节先于 Ink 处理）：拦到 \x7f 直接做
// 向后删（可组合连删）+ 打抑制标；key.delete 分支见标跳过那次误派发。真 Delete 键（\x1b[3~）
// 无 \x7f 字节不受影响；旧终端发 \b 的走 key.backspace 原路。
type EditSnapshot = { value: string; cursor: number; onChange: Props["onChange"]; active: boolean };
let latestEdit: EditSnapshot | null = null;
let suppressForwardDeleteUntil = 0;

/** 连删 n 次的复合结果（行中/跨行都按字符退一格；cursor=0 不再删）。 */
export const backspaceComposite = (value: string, cursor: number, count: number): [string, number] => {
    let v = value;
    let c = cursor;
    for (let i = 0; i < count && c > 0; i++) {
        v = v.slice(0, c - 1) + v.slice(c);
        c--;
    }
    return [v, c];
};

/** stdin chunk 处理（tap 主体）：数 \x7f 字节 → 抑制标 + 就地复合向后删。 */
export const handleStdinChunk = (s: string): void => {
    const count = s.split("\x7f").length - 1;
    if (count === 0) return;
    suppressForwardDeleteUntil = Date.now() + 150;
    const p = latestEdit;
    if (!p || !p.active || p.cursor <= 0) return;
    const [value, cursor] = backspaceComposite(p.value, p.cursor, count);
    latestEdit = { ...p, value, cursor }; // 同 chunk 连删就地复合，防 App 态未及重渲时用旧快照互相覆盖
    p.onChange(value, cursor);
};

// 仅 TTY 挂 tap：data 监听会把 stdin 切 flowing 模式（node:test 里 stdin 永不 EOF → 事件循环排不干挂死，
// 2026-12-17 首版实锤），真实交互终端才有键入字节，管道/测试环境天然跳过。
if (process.stdin.isTTY) process.stdin.on("data", handleStdinChunk);

/** 测试钩子：注入编辑快照驱动 stdin tap（tap 挂在真 process.stdin 上，测试经 emit('data') 驱动）。 */
export const __setEditSnapshotForTest = (snap: EditSnapshot | null): void => { latestEdit = snap; };
/** 测试钩子：读抑制窗剩余状态（key.delete 分支消费位）。 */
export const __isForwardDeleteSuppressed = (): boolean => Date.now() < suppressForwardDeleteUntil;
/** 测试钩子：清抑制窗（模块级时间窗，跨用例防串扰）。 */
export const __resetForTest = (): void => { suppressForwardDeleteUntil = 0; };

/** 字符偏移 → (行号, 列号)。 */
const lineColOf = (value: string, offset: number): [number, number] => {
    const before = value.slice(0, offset);
    const lines = before.split("\n");
    return [lines.length - 1, lines[lines.length - 1].length];
};

/** (行号, 列号) → 字符偏移。 */
const offsetOf = (value: string, lineIdx: number, col: number): number => {
    const lines = value.split("\n");
    let off = 0;
    for (let i = 0; i < lineIdx && i < lines.length; i++) off += lines[i].length + 1;
    return off + Math.min(col, lines[Math.min(lineIdx, lines.length - 1)]?.length ?? 0);
};

export const MultilineInput = ({ value, cursor, onChange, onSubmit, active, suppressSubmit, placeholder }: Props): React.ReactElement => {
    // ★ stdin tap 快照占槽（#18-B3 修，2026-12-22）：模块级单槽原先是「后渲染者赢」——模态内嵌输入
    //   （审批备注 / QuestionModal Other / PlanEditor）在前、composer 在后，模态编辑态下 composer 的
    //   inactive 快照覆盖 active 快照 → Windows Terminal 的 \x7f Backspace（走 tap 复合删）在模态输入框里失灵。
    //   改为：active 才占槽；本实例失活且仍占槽才让位（防失活残影吃键）。
    const selfSnapRef = useRef<EditSnapshot | null>(null);
    selfSnapRef.current = { value, cursor, onChange, active };
    if (active) latestEdit = selfSnapRef.current;
    else if (latestEdit === selfSnapRef.current) latestEdit = null;
    useInput((ch, key) => {
        if (!active) return;
        // 提交（无 Shift）。suppressSubmit 时交由 App 处理（斜杠菜单执行选中命令），本组件不提交。
        if (key.return && !key.shift && !suppressSubmit) {
            onSubmit();
            return;
        }
        // 换行（Shift+Enter，或某些终端把 Shift+Enter 报为 return+shift）
        if (key.return && key.shift) {
            onChange(value.slice(0, cursor) + "\n" + value.slice(cursor), cursor + 1);
            return;
        }
        if (key.backspace || (key.ctrl && ch === "h")) {
            if (cursor > 0) onChange(value.slice(0, cursor - 1) + value.slice(cursor), cursor - 1);
            return;
        }
        if (key.delete) {
            if (Date.now() < suppressForwardDeleteUntil) return; // \x7f（Backspace）已由 stdin tap 向后删，吞掉 Ink 的误派发
            if (cursor < value.length) onChange(value.slice(0, cursor) + value.slice(cursor + 1), cursor);
            return;
        }
        if (key.leftArrow) {
            if (cursor > 0) onChange(value, cursor - 1);
            return;
        }
        if (key.rightArrow) {
            if (cursor < value.length) onChange(value, cursor + 1);
            return;
        }
        const [lineIdx, col] = lineColOf(value, cursor);
        const lines = value.split("\n");
        if (key.upArrow) {
            if (lineIdx > 0) onChange(value, offsetOf(value, lineIdx - 1, col));
            return;
        }
        if (key.downArrow) {
            if (lineIdx < lines.length - 1) onChange(value, offsetOf(value, lineIdx + 1, col));
            return;
        }
        // 可打印字符（含中文）：Ink 逐字符回调，直接插入
        if (ch && !key.ctrl && !key.meta && ch !== "\r" && ch !== "\n" && ch !== "\t") {
            onChange(value.slice(0, cursor) + ch + value.slice(cursor), cursor + ch.length);
        }
    });

    const [curLine, curCol] = lineColOf(value, cursor);
    const lines = value.length ? value.split("\n") : [""];

    /** 渲染单行：非当前行直接输出；当前行在光标处插入醒目块光标。 */
    const renderLine = (line: string, i: number, isActive: boolean): React.ReactElement => {
        if (!isActive) return <Text key={i} color={THEME.white}>{line || " "}</Text>;
        const before = line.slice(0, curCol);
        const at = curCol < line.length ? line[curCol] : "";
        const after = curCol < line.length ? line.slice(curCol + 1) : "";
        return (
            <Text key={i}>
                <Text color={THEME.white}>{before}</Text>
                {at ? (
                    <Text inverse color={THEME.white}>{at}</Text>
                ) : (
                    <Text color={THEME.coralBright}>█</Text>
                )}
                <Text color={THEME.white}>{after}</Text>
            </Text>
        );
    };

    return (
        <Box flexDirection="row" flexShrink={0}>
            <Text bold color={THEME.coralBright}>{"> "}</Text>
            <Box flexGrow={1} minWidth={0}>
                {value === "" && placeholder ? (
                    <Text>
                        <Text color={THEME.coralBright}>█</Text>
                        <Text color={THEME.grayDim}> {placeholder}</Text>
                    </Text>
                ) : (
                    <Box flexDirection="column">
                        {lines.map((line, i) => renderLine(line, i, i === curLine))}
                    </Box>
                )}
            </Box>
        </Box>
    );
};
