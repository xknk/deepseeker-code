/**
 * @file tests/stop-held-wiring.test.ts
 * @description #28 卡 1（2026-12-31）收尾提醒闸 STOP_HELD 的源码锚点扫描测试。
 *  调度器行为已有 nudge-scheduler.test.ts STOP_HELD 闸 describe 钉死（13 例）；本文件钉「接线」：
 *  1. toolExecution.ts —— processToolCall 包装层把 denied/readOnly/awaitingUser/autoBg 组装进 meta 并透传；
 *  2. ask.ts —— 三出口（notSupported/askException/cancelled）带 awaitingUser:true；autoSuggested 不带；
 *  3. runAgent.ts —— isAsyncPending 闭包注入（agentWake.hasInFlightSubagents + listBackgroundTasks 过滤）；
 *  4. agentNudges.ts —— meta 状态位更新在 verifyMode off 早退**之前**（off 档信号源失效红线，行为测试难钉，源码钉）。
 *  行为锁 + 源码锁双保险：行为测试改文案/改顺序会红，源码测试改接线会红。
 *
 *  ★ CI windows runner 的工作副本是 CRLF（本仓已知坑）：所有锚点断言先 .replace(/\r\n/g, "\n") 归一化。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import { fileURLToPath } from "url";
import path from "path";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");   // = <repo>/src/core
const readSrc = (rel: string): string =>
    fs.readFileSync(path.join(repoRoot, rel), "utf8").replace(/\r\n/g, "\n");

// —— 锚点源码路径（相对 src/core 包根；repoRoot = <repo>/src/core）——
const SRC = {
    toolExecution: "src/agent/toolExecution.ts",
    ask: "src/tool/registry/ask.ts",
    runAgent: "src/agent/runAgent.ts",
    agentNudges: "src/agent/agentNudges.ts",
} as const;

describe("STOP_HELD 接线源码扫描（#28 卡 1，2026-12-31）", () => {
    it("toolExecution：包装层 outcome 组装 denied/readOnly/awaitingUser/autoBg + 单点透传第 4 参", () => {
        const src = readSrc(SRC.toolExecution);
        // ① ToolCallOutcome 信号快照字段在位
        assert.match(src, /denied\?: boolean;\s*\n\s*readOnly\?: boolean;\s*\n\s*awaitingUser\?: boolean;\s*\n\s*autoBg\?: boolean;/, "ToolCallOutcome 四信号字段");
        // ② 包装层单点透传（try-catch 吞异常、四字段齐全）
        assert.match(src, /onToolOutcome\?\.\(outcome\.calledName, outcome\.calledArgs, outcome\.ok, \{ denied: outcome\.denied, readOnly: outcome\.readOnly, awaitingUser: outcome\.awaitingUser, autoBg: outcome\.autoBg \}\)/, "包装层透传四信号");
        // ③ denied 排除参数校验失败（errorCategory syntax 不算被拦）
        assert.match(src, /denied: state\.denied && state\.errorCategory !== 'syntax' \? true : undefined/, "denied 排除 syntax");
        // ④ readOnly 按 SAFE 判定
        assert.match(src, /readOnly: matchedTool\?\.function\?\.safetyLevel === ToolSafetyLevel\.SAFE \? true : undefined/, "readOnly=SAFE");
        // ⑤ autoBg 哨兵判定（命令自动转后台）
        assert.match(src, /autoBg: state\.result\?\.includes\(AUTO_BG_SENTINEL_SOURCE\) \? true : undefined/, "autoBg 哨兵");
        // ⑥ execute 层把结构化 awaitingUser 抄到 state（不靠文案嗅探）
        assert.match(src, /state\.awaitingUser = collected\.awaitingUser === true \? true : undefined/, "awaitingUser 经 executeTool 抄到 state");
    });

    it("ask.ts：三出口带 awaitingUser:true；autoSuggested（已获答案）不带", () => {
        const src = readSrc(SRC.ask);
        assert.match(src, /return \{ \.\.\.toolFailure\(askT\(\)\.notSupported\), awaitingUser: true \}/, "notSupported 出口");
        assert.match(src, /return \{ \.\.\.toolFailure\(askT\(\)\.askException\(/, "askException 出口");
        assert.match(src, /return \{ content: t\.cancelled, status: "success" as const, awaitingUser: true \}/, "cancelled 结构化 success + awaitingUser");
        // autoSuggested 不带 awaitingUser（已拿到答案）
        assert.doesNotMatch(src, /autoSuggested\(question, picked\.label\), awaitingUser/, "autoSuggested 不带标记");
    });

    it("runAgent：isAsyncPending 闭包注入（hasInFlightSubagents + listBackgroundTasks 过滤 running）", () => {
        const src = readSrc(SRC.runAgent);
        assert.match(src, /import \{ hasInFlightSubagents \} from "\.\/agentWake\.ts"/, "hasInFlightSubagents 导入");
        assert.match(src, /import \{ listBackgroundTasks \} from "@\/tool\/registry\/background\.ts"/, "listBackgroundTasks 导入");
        assert.match(src, /isAsyncPending: \(\) => hasInFlightSubagents\(sessionId\)\s*\n\s*\|\| listBackgroundTasks\(\)\.some\(\(t: any\) => t\.sessionId === sessionId && t\.status === "running"\)/, "闭包双源判定");
    });

    it("agentNudges：三状态位维护在 verifyMode off 早退**之前**（off 档信号源失效红线）", () => {
        const src = readSrc(SRC.agentNudges);
        // meta 块在前、off 早退在后，且中间隔着 ask 解除/卡C 复位等既有块
        const metaIdx = src.indexOf("noteToolOutcome(name, args, ok, meta)");
        const offIdx = src.indexOf("if (verifyMode === 'off' || !ok) return;");
        assert.ok(metaIdx >= 0, "meta 块锚点在位");
        assert.ok(offIdx >= 0, "verifyMode off 早退锚点在位");
        assert.ok(metaIdx < offIdx, `三状态位 meta 块位置 ${metaIdx} 必须早于 verifyMode off 早退位置 ${offIdx}`);
    });
});
