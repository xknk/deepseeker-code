/**
 * @file tests/background-task-indicator.test.ts
 * @description 后台任务指示器数据源守门（2026-12-11 对标 CC "N tasks" 胶囊）：
 *  listBackgroundTaskSummaries 瘦快照（不含 outputBuffer）+ running 排序在前 +
 *  getBackgroundTaskOutput 现取 + 生命周期状态流转（running → exited/killed）。
 *
 *  用 stub EventEmitter 进程经 adoptRunningProcess 注册（零真实 spawn、全确定性）：
 *  收编路径与 run_in_background 共用 createBgTask + attachTaskLifecycle，注册表行为同源。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

process.env.DEEPSEEK_CODE_DATA_DIR = process.env.DEEPSEEKER_CODE_DATA_DIR ?? process.env.TEMP ?? "/tmp";
process.env.WORKSPACE_ROOT = process.env.WORKSPACE_ROOT ?? process.cwd();

const { adoptRunningProcess, listBackgroundTaskSummaries, getBackgroundTaskOutput } = await import("@/tool/registry/background.ts");

const stubCodec = { decode: () => "", flush: () => "" };
const mkStubProc = (): any => {
    const proc: any = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.pid = 49999; // 假 PID：本测试不触发 kill 路径，永不真实使用
    return proc;
};
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

describe("后台任务指示器数据源", () => {
    it("注册即 running 且瘦快照不含输出缓冲", () => {
        const proc = mkStubProc();
        const taskId = adoptRunningProcess(proc, { command: "npm run watch", cwd: "/w", sessionId: "s1" }, "seed 输出", stubCodec);
        const all = listBackgroundTaskSummaries();
        const t = all.find((x) => x.taskId === taskId);
        assert.ok(t, "瘦快照应含新任务");
        assert.equal(t.status, "running");
        assert.equal(t.command, "npm run watch");
        assert.equal(t.sessionId, "s1");
        assert.equal("outputBuffer" in t, false, "瘦快照不得携带 outputBuffer（轮询面）");
        // 输出缓冲经 getBackgroundTaskOutput 现取（seed 已入）
        assert.match(getBackgroundTaskOutput(taskId) ?? "", /seed 输出/);
        proc.emit("close", 0);
    });

    it("close(0) → exited + exitCode 0，排序让 running 在前", async () => {
        const dead = mkStubProc();
        const deadId = adoptRunningProcess(dead, { command: "echo done", cwd: "/w", sessionId: "s1" }, "", stubCodec);
        dead.emit("close", 0);
        await settle();
        const alive = mkStubProc();
        const aliveId = adoptRunningProcess(alive, { command: "ping -t localhost", cwd: "/w", sessionId: "s1" }, "", stubCodec);
        const all = listBackgroundTaskSummaries();
        const d = all.find((x) => x.taskId === deadId)!;
        const a = all.find((x) => x.taskId === aliveId)!;
        assert.equal(d.status, "exited");
        assert.equal(d.exitCode, 0);
        assert.equal(a.status, "running");
        assert.ok(all.findIndex((x) => x.taskId === aliveId) < all.findIndex((x) => x.taskId === deadId), "running 任务排在前");
        assert.match(getBackgroundTaskOutput(deadId) ?? "", /0/ , "退出标记已入缓冲");
        alive.emit("close", 0);
    });

    it("未知 taskId 的输出查询返回 null（保留窗外）", () => {
        assert.equal(getBackgroundTaskOutput("nonexistent-task-id"), null);
    });
});
