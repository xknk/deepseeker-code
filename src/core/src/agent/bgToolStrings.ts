/**
 * @file agent/bgToolStrings.ts
 * @description agent 域后台工具/唤醒泵的用户可见文案（#15 屏显串英文输出化，2026-12-03）：
 *  backgroundTool.ts 结果/锁文案 + agentWake.ts 诊断警告。
 *  形态公约见 registry/strings/fsStrings.ts；键集一致性由 tests/i18n-parity.test.ts 钉死。
 *  注意：agentWake 的唤醒哨兵（⟦DSC:AGENT-DONE⟧…）与子代理完成汇报块（🤖 [子代理完成]…）为模型面
 *  （注入父 run 消费），不进词表。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const BG_TOOL_STRINGS = {
    zh: {
        // —— backgroundTool.ts ——
        bgGeneratorCloseFail: (msg: string) => `⚠️ 关闭未消费的后台 generator 失败: ${msg}`,
        bgMutexBlocked: (lockKey: string, toolName: string) => `🔒 [互斥锁阻塞]：锁 [${lockKey}] 已被占用，[${toolName}] 未启动。`,
        bgAbortedNotStarted: (toolName: string) => `[已中止]：[${toolName}] 后台任务未启动（用户已中断）。`,
        bgStartFail: (msg: string) => `[后台启动失败]：${msg}`,
        bgNoImmediateResult: "(后台任务未产出即时结果，已直接结束)",
        bgTimeoutWarn: (toolName: string, ms: number, lockKey: string) => `⏰ [后台任务 ${toolName}] 超过兜底上限 ${ms}ms 未结束，强制释放锁 ${lockKey}`,
        bgFinishedLog: (toolName: string, how: string, lockKey: string) => `🔓 [后台任务 ${toolName}] ${how}，锁 ${lockKey} 已释放`,
        bgFinishedNormal: "正常结束",
        bgFinishedAborted: "已中止",
        bgNoLock: "(无)",
        bgErrorWarn: (toolName: string, msg: string) => `⚠️ [后台任务 ${toolName}] 异常退出（锁已释放）: ${msg}`,
        // —— agentWake.ts（仅诊断 stderr 行；哨兵/汇报块为模型面不进词表）——
        wakeRunError: (msg: string) => `⚠️ [agentWake] 唤醒 run 异常（已忽略，链路继续收敛）: ${msg}`,
        wakeReportTranscriptFail: (sessionId: string) => `⚠️ [agentWake] 完成汇报直落 transcript 失败（唤醒照常，但本条汇报未落盘、恢复后不可见）：会话=${sessionId}`,
    },
    en: {
        // —— backgroundTool.ts ——
        bgGeneratorCloseFail: (msg: string) => `⚠️ Failed to close an unconsumed background generator: ${msg}`,
        bgMutexBlocked: (lockKey: string, toolName: string) => `🔒 [Mutex blocked]: lock [${lockKey}] is held; [${toolName}] was not started.`,
        bgAbortedNotStarted: (toolName: string) => `[Aborted]: [${toolName}] background task not started (user interrupted).`,
        bgStartFail: (msg: string) => `[Background start failed]: ${msg}`,
        bgNoImmediateResult: "(background task produced no immediate result and has ended)",
        bgTimeoutWarn: (toolName: string, ms: number, lockKey: string) => `⏰ [Background task ${toolName}] exceeded the hard cap of ${ms}ms; forcibly releasing lock ${lockKey}`,
        bgFinishedLog: (toolName: string, how: string, lockKey: string) => `🔓 [Background task ${toolName}] ${how}; lock ${lockKey} released`,
        bgFinishedNormal: "finished normally",
        bgFinishedAborted: "aborted",
        bgNoLock: "(none)",
        bgErrorWarn: (toolName: string, msg: string) => `⚠️ [Background task ${toolName}] exited with an error (lock released): ${msg}`,
        // —— agentWake.ts ——
        wakeRunError: (msg: string) => `⚠️ [agentWake] Wake run errored (ignored; the chain keeps converging): ${msg}`,
        wakeReportTranscriptFail: (sessionId: string) => `⚠️ [agentWake] Failed to append the completion report to the transcript (wake proceeds, but this report is not persisted and will be invisible after restore): session=${sessionId}`,
    },
} satisfies LocaleTable;

export const bgToolT = () => pickTable(BG_TOOL_STRINGS);
