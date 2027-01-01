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
        plainExitNote: () => `（系统仅报告事实：非零退出码不等于执行失败，也可能是「没找到/没匹配/被测代码按设计拒绝」——请结合输出自行判断下一步。）`,
        elidedForModel: (omitted: number, head: number, tail: number) => `…(为模型精简：已省略中间约 ${omitted} 行，保留首 ${head} 行 + 末 ${tail} 行含退出码与报错)…`,
        aborted: (command: string) => `[已中止]：命令 [${command}] 未执行（用户已中断）。`,
        capTailNote: (maxChars: number, omitted: number) => `\n…[输出超过 ${maxChars} 字符上限：进程未被中断，已运行到自然结束；中间约 ${omitted} 字符未转发，上方为开头、下方为结尾。]`,
        asyncError: (msg: string) => `\n[启动失败: ${msg}]`,
        spawnShellMiss: (msg: string) => `[启动失败]：找不到可用的 Git Bash（清缓存重探测后仍无）。请检查 Git for Windows 是否装好，或设 DSC_SHELL 指向 bash.exe；也可设 DSC_SHELL=cmd 暂时退回 cmd。（原始报错：${msg}）`,
        spawnShellHealed: (shell: string) => `[自愈]：原 shell 已失效，已自动切换到 ${shell} 重试。`,
        spawnCwdMiss: (cwd: string) => `[启动失败]：工作目录不存在：${cwd}。请先确认路径（或去掉 cwd 参数改用工作区根）。`,
        spawnFailGeneric: (msg: string) => `[启动失败]：spawn 抛出异常：${msg}`,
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
        plainExitNote: () => `(system reports facts only: a non-zero exit code does not by itself mean failure — it may be "not found / no match / code under test rejecting by design"; decide the next step from the output.)`,
        elidedForModel: (omitted: number, head: number, tail: number) => `…(elided for the model: ~${omitted} middle lines omitted, keeping first ${head} + last ${tail} lines with the exit code and errors)…`,
        aborted: (command: string) => `[Aborted]: command [${command}] was not executed (user interrupted).`,
        capTailNote: (maxChars: number, omitted: number) => `\n…[Output exceeded the ${maxChars}-character cap: the process was NOT interrupted and ran to natural completion; ~${omitted} middle characters were not forwarded — the beginning is above, the end below.]`,
        asyncError: (msg: string) => `\n[start failed: ${msg}]`,
        spawnShellMiss: (msg: string) => `[Start failed]: no usable Git Bash found (re-probe after cache reset still found none). Check that Git for Windows is installed, set DSC_SHELL to bash.exe, or set DSC_SHELL=cmd to temporarily fall back to cmd. (original error: ${msg})`,
        spawnShellHealed: (shell: string) => `[Self-healed]: the configured shell is gone; automatically switched to ${shell} and retried.`,
        spawnCwdMiss: (cwd: string) => `[Start failed]: the working directory does not exist: ${cwd}. Check the path (or drop the cwd argument to use the workspace root).`,
        spawnFailGeneric: (msg: string) => `[Start failed]: spawn threw: ${msg}`,
        outputCapHit: (maxChars: number) => `\n\n⚠️ [Warning]: output reached the ${maxChars}-character cap; to protect the model context, the remaining stream was cut off.\n`,
        degradeIdle: (sec: number) => `no output for ${sec}s and still running`,
        degradeLongRun: (sec: number) => `running for over ${sec}s`,
        autoBgNotice: (command: string, why: string, taskId: string) => `\n\n⏳ [Auto-backgrounded]: command [${command}] ${why}; it was moved to a background task (the foreground stream ended; undrained output was merged into the background buffer).\ntask_id: ${taskId}\n⚠️ The process is still running and the exit code is unknown (neither success nor failure is claimed) — use get_background_output(task_id="${taskId}", wait_seconds=…) to wait for / view the result; if it is no longer needed, stop it with stop_background_task(task_id="${taskId}").\n`,
    },
} satisfies LocaleTable;

export const commandT = () => pickTable(COMMAND_STRINGS);
