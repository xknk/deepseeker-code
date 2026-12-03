/**
 * @file tool/registry/strings/commandStrings.ts
 * @description run_command（command.ts）的用户可见结果串双语词表（#15，2026-12-03）。
 *  范围与形态公约见 strings/fsStrings.ts 头注。
 *  ★ 解释器供应链闸门（N5）的拒绝文案不在本文件（位于 autoPermission/guard 域），本词表不收。
 *  退出码哨兵/自动转后台哨兵（EXIT_SENTINEL/AUTO_BG_NOTICE）是协议标记非文案，勿动。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const COMMAND_STRINGS = {
    zh: {
        cwdWorkspaceRoot: "（工作区根）",
        approvalCommand: (cwd: string, command: string) => `⚠️【命令执行审批】\n目录: ${cwd}\n命令: ${command}`,
        missingExitSentinel: "输出中缺少退出码哨兵——进程被强制终止或输出不完整，结果不可信，按失败处理。",
        exitHint9009: "（Windows：命令未被识别——命令不存在或 PATH 缺失）",
        exitHint127: "（命令未找到——检查命令名/PATH）",
        exitHint255: "（255 常见于 Unix 命令在非 POSIX shell 下缺失，或进程显式 exit(-1/255)、连接失败）",
        exitHintNeg1: "（进程退出码 -1/未捕获异常被杀）",
        exitNonZero: (code: number, hint: string) => `命令退出码非零：${code}${hint}`,
        elidedForModel: (omitted: number, head: number, tail: number) => `…(为模型精简：已省略中间约 ${omitted} 行，保留首 ${head} 行 + 末 ${tail} 行含退出码与报错)…`,
        aborted: (command: string) => `[已中止]：命令 [${command}] 未执行（用户已中断）。`,
        spawnFail: (msg: string) => `[启动失败]：spawn 抛出异常（signal 已中止或命令非法）: ${msg}`,
        outputCapHit: (maxChars: number) => `\n\n⚠️ [警告]：输出日志字符量已达上限 ${maxChars}，为保护大模型上下文，后续流已被强行截断。\n`,
        degradeIdle: (sec: number) => `连续 ${sec}s 无输出且未退出`,
        degradeLongRun: (sec: number) => `已持续运行超过 ${sec}s`,
        autoBgNotice: (command: string, why: string, taskId: string) => `\n\n⏳ [自动转后台]：命令 [${command}] ${why}，已自动转为后台任务（前台流式结束，未消费的剩余输出已并入后台缓冲）。\ntask_id: ${taskId}\n⚠️ 进程仍在运行，退出码未知（不判定成功/失败）——用 get_background_output(task_id="${taskId}", wait_seconds=…) 等待/查看结果；若确认无需继续，用 stop_background_task(task_id="${taskId}") 终止。\n`,
    },
    en: {
        cwdWorkspaceRoot: "(workspace root)",
        approvalCommand: (cwd: string, command: string) => `⚠️ [Command execution approval]\nDirectory: ${cwd}\nCommand: ${command}`,
        missingExitSentinel: "The exit-code sentinel is missing from the output — the process was force-killed or the output is incomplete; the result is untrustworthy and is treated as a failure.",
        exitHint9009: "(Windows: command not recognized — it does not exist or is missing from PATH)",
        exitHint127: "(command not found — check the command name / PATH)",
        exitHint255: "(255 commonly means a Unix command missing under a non-POSIX shell, an explicit exit(-1/255), or a connection failure)",
        exitHintNeg1: "(process exited with -1 / killed by an uncaught exception)",
        exitNonZero: (code: number, hint: string) => `Command exited non-zero: ${code}${hint}`,
        elidedForModel: (omitted: number, head: number, tail: number) => `…(elided for the model: ~${omitted} middle lines omitted, keeping first ${head} + last ${tail} lines with the exit code and errors)…`,
        aborted: (command: string) => `[Aborted]: command [${command}] was not executed (user interrupted).`,
        spawnFail: (msg: string) => `[Start failed]: spawn threw (signal already aborted, or invalid command): ${msg}`,
        outputCapHit: (maxChars: number) => `\n\n⚠️ [Warning]: output reached the ${maxChars}-character cap; to protect the model context, the remaining stream was cut off.\n`,
        degradeIdle: (sec: number) => `no output for ${sec}s and still running`,
        degradeLongRun: (sec: number) => `running for over ${sec}s`,
        autoBgNotice: (command: string, why: string, taskId: string) => `\n\n⏳ [Auto-backgrounded]: command [${command}] ${why}; it was moved to a background task (the foreground stream ended; undrained output was merged into the background buffer).\ntask_id: ${taskId}\n⚠️ The process is still running and the exit code is unknown (neither success nor failure is claimed) — use get_background_output(task_id="${taskId}", wait_seconds=…) to wait for / view the result; if it is no longer needed, stop it with stop_background_task(task_id="${taskId}").\n`,
    },
} satisfies LocaleTable;

export const commandT = () => pickTable(COMMAND_STRINGS);
