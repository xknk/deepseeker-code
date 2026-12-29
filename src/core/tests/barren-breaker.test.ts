/**
 * @file tests/barren-breaker.test.ts
 * @description 卡 C 只读空转熔断守门（2026-12-21「压缩后丢任务→只读空转」事故治理）：
 *  零进展（无自家写工具/委派类成功回执）区间内第 2 次成功压缩 → 强提醒（⟦DSC:BARREN⟧，核对任务锚 +
 *  限期收尾，只发一次）；强提醒后 10 轮仍无进展 → runAgent 轮边界强制交还（stopReason='limit'）。
 *  三层：调度器单测（零 IO）/ 结构扫描（runAgent 接线点 + 复位早于 VERIFY 早退的顺序钉）/
 *  runAgent 端到端（真压缩驱动：连发只读调用 → 两次压缩 → 强提醒 → 强制交还；开关关闭对照）。
 *  沙盒：DEEPSEEKER_CODE_DATA_DIR 在动态 import 前就位；import 一律 @/ 别名（仓库惯例）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "dsc-barren-"));
process.env.DEEPSEEKER_CODE_DATA_DIR = SANDBOX;
process.env.WORKSPACE_ROOT = SANDBOX;

const { createNudgeScheduler, BARREN_COMPACT_AT, BARREN_FORCE_AFTER } = await import("@/agent/agentNudges.ts");
const { appConfig } = await import("@/config/index.ts");
const { estimateTokens } = await import("@/session/contextCore.ts");
const { runAgent } = await import("@/agent/runAgent.ts");
const { setActiveProvider, resetActiveProvider } = await import("@/llm/model.ts");

const BARREN_FENCE = "⟦DSC:BARREN⟧";

// ==================== 调度器单测（零 IO） ====================

describe("BARREN 调度语义", () => {
    it("零进展下压缩 1 次 → 不提醒；第 2 次 → 下一次 pickNudge 返回 ⟦DSC:BARREN⟧，且只发一次", () => {
        const s = createNudgeScheduler({});
        s.noteCompaction();
        assert.equal(s.pickNudge(2), null, "1 次压缩未达阈值");
        assert.equal(s.pickNudge(3), null);
        s.noteCompaction();
        const m = s.pickNudge(4);
        assert.ok(m?.content.startsWith(BARREN_FENCE), `应发强提醒：${m?.content?.slice(0, 60)}`);
        assert.equal(s.pickNudge(5), null, "强提醒只发一次");
        assert.equal(s.pickNudge(6), null);
    });

    it("阈值常量：COMPACT_AT=2 / FORCE_AFTER=10（阶梯契约钉）", () => {
        assert.equal(BARREN_COMPACT_AT, 2);
        assert.equal(BARREN_FORCE_AFTER, 10);
    });

    it("强提醒后第 9 轮 barrenForceDue 为 false，第 10 轮为 true", () => {
        const s = createNudgeScheduler({});
        s.noteCompaction();
        s.noteCompaction();
        const firmRound = 5;
        const m = s.pickNudge(firmRound);
        assert.ok(m?.content.startsWith(BARREN_FENCE), "先发出强提醒");
        assert.equal(s.barrenForceDue(firmRound), false, "当轮不交还");
        assert.equal(s.barrenForceDue(firmRound + BARREN_FORCE_AFTER - 1), false, "第 9 轮仍在观察窗内");
        assert.equal(s.barrenForceDue(firmRound + BARREN_FORCE_AFTER), true, "第 10 轮到期");
    });

    it("进展复位：edit_file 成功 → 计数清零、barrenForceDue 恒 false；再压缩 2 次会重新提醒", () => {
        const s = createNudgeScheduler({});
        s.noteCompaction();
        s.noteCompaction();
        s.pickNudge(5);
        s.noteToolOutcome("edit_file", {}, true);
        assert.equal(s.barrenForceDue(100), false, "复位后观察窗作废");
        assert.equal(s.pickNudge(6), null);
        s.noteCompaction();
        assert.equal(s.pickNudge(7), null, "复位后 1 次压缩不提醒");
        s.noteCompaction();
        assert.ok(s.pickNudge(8)?.content.startsWith(BARREN_FENCE), "重新武装后再压缩 2 次会重新提醒");
    });

    it("失败不算进展（ok=false 不复位）；read_file / run_command / todo_write 成功也不复位", () => {
        const s1 = createNudgeScheduler({});
        s1.noteCompaction();
        s1.noteCompaction();
        s1.noteToolOutcome("edit_file", {}, false);
        s1.noteToolOutcome("write_file", {}, false);
        assert.ok(s1.pickNudge(2)?.content.startsWith(BARREN_FENCE), "失败回执不复位，仍触发");

        const s2 = createNudgeScheduler({});
        s2.noteCompaction();
        s2.noteCompaction();
        s2.noteToolOutcome("read_file", {}, true);
        s2.noteToolOutcome("run_command", {}, true);
        s2.noteToolOutcome("todo_write", {}, true);
        assert.ok(s2.pickNudge(2)?.content.startsWith(BARREN_FENCE), "只读/命令/清单工具成功都不是进展");
    });

    it("spawn_agent / run_in_background 成功算进展（委派/后台启动类复位）", () => {
        const s = createNudgeScheduler({});
        s.noteCompaction();
        s.noteCompaction();
        s.noteToolOutcome("spawn_agent", {}, true);
        assert.equal(s.pickNudge(2), null, "委派成功复位");
        s.noteCompaction();
        assert.equal(s.pickNudge(3), null, "复位后 1 次不触发");
        s.noteToolOutcome("run_in_background", {}, true);
        s.noteCompaction();
        assert.equal(s.pickNudge(4), null);
        s.noteCompaction();
        assert.ok(s.pickNudge(5)?.content.startsWith(BARREN_FENCE), "再次空转满 2 次重新提醒");
    });

    it("不启用：planMode / depth=1 / barrenBreaker=false 时压缩再多次也不提醒", () => {
        const saturate = (opts: any) => {
            const s = createNudgeScheduler(opts);
            for (let i = 0; i < 6; i++) s.noteCompaction();
            return s;
        };
        assert.equal(saturate({ planMode: true }).pickNudge(2), null, "计划模式空转归 PLAN_REJECT 管");
        assert.equal(saturate({ depth: 1 }).pickNudge(2), null, "子 agent 不生效");
        assert.equal(saturate({ barrenBreaker: false }).pickNudge(2), null, "开关关闭");
    });

    it("verifyFenceMode=off 时进展复位仍生效（早退陷阱回归钉）", () => {
        const s = createNudgeScheduler({ verifyFenceMode: "off" });
        s.noteCompaction();
        s.noteCompaction();
        s.noteToolOutcome("edit_file", {}, true);
        s.noteCompaction();
        assert.equal(s.pickNudge(2), null, "VERIFY off 早退不得吞掉 barren 复位");
        s.noteCompaction();
        assert.ok(s.pickNudge(3)?.content.startsWith(BARREN_FENCE), "复位生效：再 2 次才重新提醒");
    });

    it("强提醒文案含 ⟦DSC:TASK⟧（指到任务锚）与「最多 10 轮」（观察窗）", () => {
        const s = createNudgeScheduler({});
        s.noteCompaction();
        s.noteCompaction();
        const m = s.pickNudge(2)!;
        assert.ok(m.content.includes("⟦DSC:TASK⟧"));
        assert.ok(m.content.includes(`最多 ${BARREN_FORCE_AFTER} 轮`));
    });
});

// ==================== 结构扫描（runAgent / agentNudges 接线点） ====================

const CORE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readRepo = (rel: string): string => fs.readFileSync(path.join(CORE_ROOT, rel), "utf-8").replace(/\r\n/g, "\n");

describe("BARREN 结构扫描（照 kernel-audit P1-7 写法）", () => {
    it("runAgent.ts：compact.done 分支调用 noteCompaction；轮边界 barrenForceDue → stopReason=limit + barrenForceFinal", () => {
        const ra = readRepo("src/agent/runAgent.ts");
        // 卡 B（2026-12-22）：noteCompaction 带轮号（post-compact「恰好下一轮消费」计时）。
        //   ★ 2026-12-29 撤清单快照：todo 预取闭包已删（影子期快照陈旧 2/4、清单跟进 0/4），
        //     反向断言预取不再回归；POSTCOMPACT 通用句注入经 postCompactArmed 武装。
        assert.match(ra, /runCompactCount\+\+; nudges\.noteCompaction\(round\)/,
            "compact.done 分支须同步回报调度器（零进展压缩计数，卡 B 起带轮号）");
        assert.doesNotMatch(ra, /prefetchPostCompactTodos/, "卡 B 清单快照预取必须已撤（2026-12-29）");
        assert.match(ra, /postCompactArmed: true/, "POSTCOMPACT 通用句注入须显式武装");
        assert.match(ra, /nudges\.barrenForceDue\(round\)/, "轮边界须有强制交还判定");
        assert.match(ra, /barrenForceDue\(round\)\) \{[\s\S]{0,200}stopReason = 'limit';[\s\S]{0,200}barrenForceFinal/,
            "强制交还走 stopReason='limit' 且文案带任务锚");
    });

    it("agentNudges.ts：进展复位行位于 VERIFY 早退之前（off 档复位可达）", () => {
        const an = readRepo("src/agent/agentNudges.ts");
        const resetIdx = an.indexOf("if (ok && PROGRESS_TOOLS.has(name))");
        const earlyExitIdx = an.indexOf("if (verifyMode === 'off' || !ok) return;");
        assert.ok(resetIdx !== -1, "复位行存在");
        assert.ok(earlyExitIdx !== -1, "VERIFY 早退行存在");
        assert.ok(resetIdx < earlyExitIdx, "复位必须早于早退——否则 VERIFY 关闭时复位永远走不到");
    });
});

// ==================== runAgent 端到端（真压缩驱动） ====================

/** 假只读工具：带参数 n（逐轮换参避开重复调用熔断），返回 ~6K token 的 CJK 结果撑窗口。 */
const fakeReadTool = {
    type: "function",
    function: {
        name: "fake_read_tool",
        description: "fake read-only tool for barren breaker e2e",
        parameters: { type: "object", properties: { n: { type: "number" } }, required: ["n"] },
        safetyLevel: "safe",
        isSync: true,
        execute: async (_args: any) => "错".repeat(6000),
    },
} as any;

type Step = { content?: string; toolCalls?: Array<{ name: string; args: any }> };

/** 桩 provider：按步回放；usage.prompt_tokens = estimateTokens(请求消息) + 2000（贴近真实口径，
 *  照抄范例的常数 10 会把校准系数拉垮、永远不触发压缩）；summarize 返回一句固定检查点。 */
const makeBarrenProvider = (script: Step[]) => {
    let n = 0;
    const stats = { calls: 0 };
    const provider: any = {
        id: "barren-stub",
        modelLabel: "barren-stub",
        streamChat: async function* (messages: any[]) {
            stats.calls++;
            const step = script[n++] ?? { content: "已完成。" };
            if (step.content) yield { kind: "text", text: step.content };
            const tcs = step.toolCalls ?? [];
            for (let i = 0; i < tcs.length; i++) {
                const tc = tcs[i]!;
                yield { kind: "tool_call_delta", index: i, id: `call_${n}_${i}`, type: "function", nameDelta: tc.name };
                yield { kind: "tool_call_delta", index: i, argumentsDelta: JSON.stringify(tc.args ?? {}) };
            }
            yield { kind: "usage", usage: { prompt_tokens: estimateTokens(messages) + 2000, completion_tokens: 5, total_tokens: estimateTokens(messages) + 2005 } };
        },
        summarize: async () => ({ id: "s", object: "chat.completion", created: 0, model: "stub",
            choices: [{ index: 0, message: { role: "assistant", content: "（测试检查点：正在反复检索已归档的线索。）", refusal: null }, finish_reason: "stop", logprobs: null }],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }),
        classifyRisk: async () => "safe" as const,
        buildAssistantMessage: (parts: any) => {
            const m: any = { role: "assistant", content: parts.content };
            if (parts.reasoning) m.reasoning_content = parts.reasoning;
            if (parts.toolCalls?.length) m.tool_calls = parts.toolCalls;
            return m;
        },
        isContextLengthError: () => false,
        isTransientError: () => false,
        isImageUnsupportedError: () => false,
    };
    return { provider, stats };
};

/** 40 步只读脚本：每轮换参数 n（同签名连续 3 次会触发重复调用熔断，必须避开）。 */
const readOnlyScript = (steps: number): Step[] =>
    Array.from({ length: steps }, (_, i) => ({ toolCalls: [{ name: "fake_read_tool", args: { n: i } }] }));

/** 驱动 runAgent（照 nudge-metering.test.ts drive 同款：真实压缩、事件旁路全捕获）。 */
const driveBarren = async (provider: any, userPrompt: string) => {
    setActiveProvider(provider);
    const captured: any[] = [];
    const uiEvents: any[] = [];
    const yielded: any[] = [];
    try {
        const options: any = {
            sessionId: `barren-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            cwd: SANDBOX,
            toolSchemas: [fakeReadTool],
            modelWindow: 80000,
            keepRecentUnits: 2,
            compactRatio: 0.72,
            parentSystemPrompt: "【测试规范】仅用于守门回归。",
            events: async (b: any) => { captured.push(b); },
            onUIEvent: (e: any) => { uiEvents.push(e); },
            requestApproval: async () => "allow-once",
            depth: 0,
        };
        for await (const e of runAgent([{ role: "system", content: "s" }, { role: "user", content: userPrompt }], options)) {
            yielded.push(e);
        }
        return { captured, uiEvents, yielded };
    } finally {
        resetActiveProvider();
    }
};

describe("BARREN 端到端（runAgent 真压缩驱动）", () => {
    it("连发 40 轮只读调用 → ≥2 次压缩、恰 1 条 BARREN nudge、轮边界强制交还（final 含 ⏸️）、提前收尾", { timeout: 120000 }, async () => {
        const { provider, stats } = makeBarrenProvider(readOnlyScript(40));
        const { captured, uiEvents, yielded } = await driveBarren(provider, "查一下这个报错");

        const compacts = uiEvents.filter((e) => e?.type === "compact.done");
        assert.ok(compacts.length >= 2, `零进展下应至少压缩 2 次（实压 ${compacts.length} 次）`);
        // ★ 卡 B（2026-12-22）起新增 POSTCOMPACT_TODO nudge（每次压缩下一轮一条）——本用例改按 fence 过滤
        //   断言 BARREN 恰 1 条；POSTCOMPACT 的注入时机/退化分支归 nudge-scheduler.test.ts 专测。
        const nudgeEvts = captured.filter((e) => e?.eventType === "nudge.injected");
        const barrenEvts = nudgeEvts.filter((e) => e?.metadata?.fence === "BARREN");
        assert.equal(barrenEvts.length, 1, `BARREN 强提醒应恰发 1 条，实际 ${barrenEvts.length}`);
        assert.equal(barrenEvts[0]!.metadata.injected, true);
        assert.ok(nudgeEvts.every((e) => e?.metadata?.fence === "BARREN" || e?.metadata?.fence === "POSTCOMPACT_TODO"),
            `本场景只应出现 BARREN/POSTCOMPACT 两类 fence，实际：${nudgeEvts.map((e) => e?.metadata?.fence).join(",")}`);
        const final = yielded.filter((e) => e?.type === "final").pop();
        assert.ok(final, "应有 final");
        assert.ok(String(final.text).includes("⏸️"), `强制交还文案应含 ⏸️：${String(final.text).slice(0, 120)}`);
        assert.ok(stats.calls < 40, `桩 provider 被调用 ${stats.calls} 次，应明显少于 40（提前交还）`);
    });

    it("关闭开关（appConfig.barrenBreaker=false）→ 全程无 BARREN，按脚本正常收尾", { timeout: 180000 }, async () => {
        const prev = appConfig.barrenBreaker;
        appConfig.barrenBreaker = false;
        try {
            const { provider, stats } = makeBarrenProvider(readOnlyScript(40));
            const { captured, uiEvents, yielded } = await driveBarren(provider, "查一下这个报错");
            const barrenNudges = captured.filter((e) => e?.eventType === "nudge.injected" && e?.metadata?.fence === "BARREN");
            assert.equal(barrenNudges.length, 0, "开关关闭不得发 BARREN");
            const final = yielded.filter((e) => e?.type === "final").pop();
            assert.ok(final, "应有 final（脚本耗尽后兜底文本收尾）");
            assert.ok(!String(final.text).includes("⏸️"), "不得走强制交还");
            assert.ok(stats.calls >= 40, `开关关闭应跑满脚本（实际 ${stats.calls} 次调用）`);
        } finally {
            appConfig.barrenBreaker = prev;
        }
    });
});
