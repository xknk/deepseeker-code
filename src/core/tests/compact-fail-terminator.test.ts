/**
 * @file tests/compact-fail-terminator.test.ts
 * @description #16-① 压缩残留守门（2026-12-22）：ensureFitsWindow 的 compact.progress 必配终结事件——
 *  compact.done 只在确有尺寸释放时发，失败/中止路径必须补发 compact.fail（payload 带失败原因），
 *  否则进度行永挂（手动压缩失败时无活跃 run，UI 侧 final/error 兜底等不到——2026-12-21 用户实测
 *  「18/25 批 429 失败 → 正在压缩…」残留实锤）。
 *
 *  四态钉死：①批间失败 catch-break → fail（去重恰一次）；②连败熔断 throw → fail 先于异常；
 *  ③abort → fail('已中止')；④成功压缩 → 只发 done 零 fail（done/fail 互斥不变量）。
 *  ⑤多轮部分成功（复核补，2026-12-22）：前几轮压缩成功释放、末轮失败——旧实现 post-loop done 块
 *  只看 preCompactSize-afterSize>0，会跟在 fail 后再补一条 done（部分释放>0）；互斥门（!compactFailSent）
 *  后必须只 fail 零 done（每次压缩恰好一个终结事件，「已压缩」行只在完整成功时出现）。
 *
 *  沙盒惯例：DEEPSEEKER_CODE_DATA_DIR 先于动态 import；import 一律 @/ 别名（同 specifier 同实例）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const SANDBOX = await fs.mkdtemp(path.join(os.tmpdir(), "dsc-compact-fail-"));
process.env.DEEPSEEKER_CODE_DATA_DIR = SANDBOX;
process.env.WORKSPACE_ROOT = SANDBOX;

const { ensureFitsWindow } = await import("@/agent/truncate.ts");
const { setRollingState } = await import("@/session/store.ts");
const { setActiveProvider, resetActiveProvider } = await import("@/llm/model.ts");

/** est ≈10K token 的历史（40K ASCII ÷4）：forceCompact 直通压缩循环（判定阈值无关紧要）。 */
const buildHistory = (): any[] => [
    { role: "system", content: "SYS" },
    { role: "system", content: "" },   // 摘要槽
    { role: "user", content: "读大日志并总结要点" },
    {
        role: "assistant", content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "run_command", arguments: '{"command":"cat huge.log"}' } }],
    },
    { role: "tool", tool_call_id: "call_1", content: "A".repeat(40_000) },
    { role: "assistant", content: "已读取完毕，开始整理" },
    { role: "user", content: "继续" },
];

/** 假 provider 骨架（summarize 按用例注入行为）。 */
const makeProvider = (summarize: any): any => ({
    id: "fake", displayName: "Fake", modelLabel: "Fake",
    streamChat: async function* () { yield { kind: "text", text: "ok" }; },
    isContextLengthError: () => false,
    isTransientError: () => false,
    isImageUnsupportedError: () => false,
    classifyRisk: async () => "risky",
    summarize,
    buildAssistantMessage: (p: any) => ({ role: "assistant", content: p.content ?? "" }) as any,
});

/** 多轮压缩史（⑤ 用）：旧工具单元（首轮可压）+ 巨型末位用户消息（keep 保护 → 次轮 keep-- 后才可压），
 *  窗口/阈值取值保证首轮压完仍超阈值、循环进入第二轮。 */
const buildMultiRoundHistory = (): any[] => [
    { role: "system", content: "SYS" },
    { role: "system", content: "" },   // 摘要槽
    { role: "user", content: "读大日志并总结要点" },
    {
        role: "assistant", content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "run_command", arguments: '{"command":"cat huge.log"}' } }],
    },
    { role: "tool", tool_call_id: "call_1", content: "A".repeat(40_000) },
    { role: "assistant", content: "已读取完毕，开始整理" },
    { role: "user", content: "B".repeat(240_000) },   // ≈60K token（correctionRatio=1 口径）：首轮受 keep=1 保护，次轮才归档
];

const runCompact = async (opts: { sessionId: string; summarize: any; signal?: AbortSignal; ui: any[]; history?: any[]; window?: number; correctionRatio?: number }): Promise<void> => {
    setActiveProvider(makeProvider(opts.summarize));
    try {
        await ensureFitsWindow({
            sessionId: opts.sessionId,
            depth: 0,
            messageArr: opts.history ?? buildHistory(),
            modelWindow: opts.window ?? 30_000,
            correctionRatio: opts.correctionRatio,
            keepRecentUnits: 1,
            compactRatio: 0.5,
            forceCompact: true,   // 手动语义：健康会话也至少跑一遍（判定阈值不构成入口障碍）
            compactTrigger: "manual",
            events: (e: any) => { /* trace 旁路，本测试不消费 */ },
            onUIEvent: (evt: any) => { opts.ui.push(evt); },
            signal: opts.signal,
        } as any);
    } finally {
        resetActiveProvider();
    }
};

describe("compact.fail 终结事件（#16-① 压缩残留守门）", () => {
    it("① 批间失败 catch-break → 恰一次 compact.fail（带原因），无 compact.done", async () => {
        const ui: any[] = [];
        await runCompact({
            sessionId: "cfail-break",
            summarize: async () => { throw new Error("429 Too Many Requests"); },
            ui,
        });
        const fails = ui.filter((e) => e.type === "compact.fail");
        const dones = ui.filter((e) => e.type === "compact.done");
        assert.equal(dones.length, 0, "零释放失败路径不得发 done");
        assert.equal(fails.length, 1, `恰一次 fail（去重旗标）：${JSON.stringify(ui.map((e) => e.type))}`);
        assert.match(String(fails[0].reason), /429/, "reason 带失败原因");
    });

    it("② 连败熔断 throw → fail 先于异常抛出（reason 含熔断）", async () => {
        await setRollingState("cfail-breaker", { archivedMessageCount: 0, rollingSummary: "", consecutiveFailures: 2 } as any);
        const ui: any[] = [];
        await assert.rejects(
            () => runCompact({
                sessionId: "cfail-breaker",
                summarize: async () => { throw new Error("boom"); },
                ui,
            }),
            /压缩熔断/,
            "连败 3 次应物理熔断抛出",
        );
        const fails = ui.filter((e) => e.type === "compact.fail");
        assert.equal(fails.length, 1, `熔断前恰发一次 fail：${JSON.stringify(ui.map((e) => e.type))}`);
        assert.match(String(fails[0].reason), /熔断/, "reason 标明熔断");
    });

    it("③ abort → fail('已中止')，无 done", async () => {
        const ui: any[] = [];
        await runCompact({
            sessionId: "cfail-abort",
            summarize: async () => { throw new Error("不该走到：loop 首检即中止"); },
            signal: AbortSignal.abort(),
            ui,
        });
        const fails = ui.filter((e) => e.type === "compact.fail");
        const dones = ui.filter((e) => e.type === "compact.done");
        assert.equal(dones.length, 0);
        assert.equal(fails.length, 1, `中止路径恰一次 fail：${JSON.stringify(ui.map((e) => e.type))}`);
        assert.match(String(fails[0].reason), /中止/, "reason 标明中止");
    });

    it("⑤ 多轮部分成功后失败 → 只 fail 零 done（互斥门：部分释放不得补 done）", async () => {
        const ui: any[] = [];
        let calls = 0;
        await runCompact({
            sessionId: "cfail-multiround",
            history: buildMultiRoundHistory(),
            window: 100_000,        // 硬限兜底（0.63×window=63K）容得下失败后残留（≈60K）——本用例只测事件互斥，不测窗口抛错
            correctionRatio: 1,     // 关掉 1.4 校准放大，史体量按裸 ÷4 口径可控
            summarize: async () => {
                calls++;
                if (calls >= 2) throw new Error("429 Too Many Requests");   // 首轮成功、次轮失败
                return { choices: [{ message: { content: "检查点：已归档日志读取任务" } }] } as any;
            },
            ui,
        });
        const fails = ui.filter((e) => e.type === "compact.fail");
        const dones = ui.filter((e) => e.type === "compact.done");
        assert.ok(calls >= 2, `必须真实跑进第二轮（summarize 调用 ${calls} 次）——否则本用例没踩到互斥门路径`);
        assert.equal(fails.length, 1, `末轮失败恰一次 fail：${JSON.stringify(ui.map((e) => e.type))}`);
        assert.equal(dones.length, 0, `部分释放（首轮成功）不得再补 done（done/fail 互斥）：${JSON.stringify(ui.map((e) => e.type))}`);
    });

    it("④ 成功压缩 → 只发 compact.done 零 fail（done/fail 互斥不变量）", async () => {
        const ui: any[] = [];
        await runCompact({
            sessionId: "cfail-ok",
            summarize: async () => ({ choices: [{ message: { content: "检查点：已归档日志读取任务" } }] } as any),
            ui,
        });
        const fails = ui.filter((e) => e.type === "compact.fail");
        const dones = ui.filter((e) => e.type === "compact.done");
        assert.equal(fails.length, 0, `成功路径零 fail：${JSON.stringify(ui.map((e) => e.type))}`);
        assert.equal(dones.length, 1, "成功路径恰一次 done");
    });
});
