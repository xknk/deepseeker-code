/**
 * @file tool/registry/strings/backgroundStrings.ts
 * @description run_background_command / get_background_output / stop_background_task（background.ts）的
 *  用户可见结果串双语词表（#15，2026-12-03）。范围与形态公约见 strings/fsStrings.ts 头注。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const BACKGROUND_STRINGS = {
    zh: {
        userAborted: "\n[用户中止，进程树已终止]",
        procExited: (code: string) => `\n[进程结束 exit=${code}]`,
        unknownExit: "未知",
        bgFailInbox: (exit: string, brief: string, taskId: string) => `⚠️ 后台任务失败（exit=${exit}）：${brief}\n（后台命令非零退出。请用 get_background_output(task_id="${taskId}") 查看日志，并决定是否修复重跑。）`,
        cwdWorkspaceRoot: "（工作区根）",
        approvalBgCommand: (cwd: string, command: string) => `⚠️【后台命令审批】\n目录: ${cwd}\n命令: ${command}\n（将启动常驻后台进程，持续占用资源直至手动停止；同命令互斥）`,
        bgStartFail: (msg: string) => `[后台启动失败]：${msg}`,
        bgStarted: (taskId: string, command: string) => `✅ [后台任务已启动]\ntask_id: ${taskId}\n命令: ${command}\n用 get_background_output(task_id="${taskId}") 查日志，stop_background_task(task_id="${taskId}") 终止。`,
        queryNotFound: (taskId: string) => `[查询失败]：未找到 task_id=${taskId}（可能已随服务重启丢失，或不属于当前会话）。`,
        outputHeader: (taskId: string) => `[后台任务 ${taskId}]`,
        outputCommand: (cmd: string) => `命令: ${cmd}`,
        outputStatus: (status: string, exitPart: string, startedAt: string) => `状态: ${status}${exitPart} | 启动于 ${startedAt}`,
        outputTailHeader: (n: number) => `--- 最近 ${n} 行 ---`,
        outputNoOutput: "(暂无输出)",
        approvalStop: (taskId: string) => `申请终止后台任务 ${taskId}（及其子进程树）`,
        stopNotFound: (taskId: string) => `[终止失败]：未找到 task_id=${taskId}（或不属于当前会话）。`,
        stopNotRunning: (taskId: string, status: string) => `ℹ️ [stop]：任务 ${taskId} 当前状态为 ${status}（已不在运行），无需终止。`,
        stopOk: (taskId: string, command: string) => `✅ [已终止]：后台任务 ${taskId}（命令: ${command}）及其进程树已停止。`,
    },
    en: {
        userAborted: "\n[aborted by user; process tree terminated]",
        procExited: (code: string) => `\n[process exited exit=${code}]`,
        unknownExit: "unknown",
        bgFailInbox: (exit: string, brief: string, taskId: string) => `⚠️ Background task failed (exit=${exit}): ${brief}\n(The background command exited non-zero. Use get_background_output(task_id="${taskId}") to view the log and decide whether to fix and rerun.)`,
        cwdWorkspaceRoot: "(workspace root)",
        approvalBgCommand: (cwd: string, command: string) => `⚠️ [Background command approval]\nDirectory: ${cwd}\nCommand: ${command}\n(Starts a long-running background process that keeps consuming resources until stopped manually; identical commands are mutually exclusive)`,
        bgStartFail: (msg: string) => `[Background start failed]: ${msg}`,
        bgStarted: (taskId: string, command: string) => `✅ [Background task started]\ntask_id: ${taskId}\nCommand: ${command}\nUse get_background_output(task_id="${taskId}") for logs; stop_background_task(task_id="${taskId}") to stop it.`,
        queryNotFound: (taskId: string) => `[Query failed]: task_id=${taskId} not found (possibly lost across a service restart, or it belongs to another session).`,
        outputHeader: (taskId: string) => `[Background task ${taskId}]`,
        outputCommand: (cmd: string) => `Command: ${cmd}`,
        outputStatus: (status: string, exitPart: string, startedAt: string) => `Status: ${status}${exitPart} | started at ${startedAt}`,
        outputTailHeader: (n: number) => `--- last ${n} lines ---`,
        outputNoOutput: "(no output yet)",
        approvalStop: (taskId: string) => `Request to stop background task ${taskId} (and its child process tree)`,
        stopNotFound: (taskId: string) => `[Stop failed]: task_id=${taskId} not found (or belongs to another session).`,
        stopNotRunning: (taskId: string, status: string) => `ℹ️ [stop]: task ${taskId} is currently ${status} (no longer running); nothing to stop.`,
        stopOk: (taskId: string, command: string) => `✅ [Stopped]: background task ${taskId} (command: ${command}) and its process tree have been terminated.`,
    },
} satisfies LocaleTable;

export const backgroundT = () => pickTable(BACKGROUND_STRINGS);
