/**
 * @file cli/src/components/StatusStrip.tsx
 * @description 底部状态条：模型 / 计划模式 / 状态(生成中·就绪·中止中) / 会话 / 命令提示。
 *  P2-16：若宿主传入 customLine（用户 statusLine.command 的 stdout 首行），则用其替代内置段位行
 *   （对标 Claude Code statusLine）；否则维持内置段位。
 *  ★ 后台任务胶囊（2026-12-11 对标 CC "N tasks"）：运行中后台任务 >0 时加一段「● 后台任务 N」
 *   （绿色圆点 + 计数；终端无点击语义，详情走对话内 get_background_output，交互版在 VSCode 状态栏）。
 */
import React from "react";
import { Box, Text } from "ink";
import { THEME } from "../theme.ts";
import { S } from "../strings.ts";

type Props = {
    model: string;
    busy: boolean;
    aborting: boolean;
    planMode: boolean;
    autoMode: boolean;
    /** ★ computer-use 会话授权中（P1 可见性：「computer 操作中」全程可见，方案 §3.3 第二层）。 */
    computerOn: boolean;
    sessionShort: string;
    cols: number;
    /** P2-16 自定义状态栏文本（statusLine.command 产出）；非空则替代内置段位行。 */
    customLine?: string;
    /** 运行中的后台任务数（run_in_background 注册表 running 计数）；>0 才渲染胶囊段。 */
    bgTasks?: number;
};

export const StatusStrip = ({ model, busy, aborting, planMode, autoMode, computerOn, sessionShort, customLine, bgTasks }: Props): React.ReactElement => {
    const stateText = aborting ? S.statusAborting : busy ? S.statusStreaming : S.statusIdle;
    const stateColor = busy ? THEME.coralBright : THEME.gray;
    const bits = [
        model ? `model: ${model}` : "",
        planMode ? S.statusPlan : "",
        autoMode ? S.statusAuto : "",
        computerOn ? S.statusComputer : "",
        `state: ${stateText}`,
        (bgTasks ?? 0) > 0 ? `● ${S.bgTasksRunning(bgTasks!)}` : "",
        sessionShort ? `session: ${sessionShort}` : "",
    ].filter(Boolean);
    return (
        <Box flexDirection="column" flexShrink={0}>
            <Text color={THEME.coralMuted}>{customLine && customLine.trim() ? customLine : bits.join("   ·   ")}</Text>
            <Text color={stateColor}>{""}</Text>
            <Text color={THEME.grayDim}>{S.cmdHint}</Text>
        </Box>
    );
};
