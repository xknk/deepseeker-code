/**
 * @file tests/stall-detector.test.ts
 * @description 空转判定层（StallDetector）守门测试：判定面自 cli batch-watchdog 迁移（交互空转
 *  影子方案 §9）——规则级断言保持原文口径，消费面从政策层动作（aux 调用/nudge/kill）换成
 *  StallEvaluation 结构断言（detector 只出「面」不出「动作」，动作归政策层）。
 *
 *  计时敏感用例全走可注入假时钟（opts.now）+ 手动 tick 驱动，禁真 sleep——全量并发下计时敏感
 *  用例会 flake（.ai-docs/后续路线.md 次生效应备忘）。调度器注入 no-op（生产缺省 setInterval，
 *  测试不依赖它）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { StallEvaluation } from "@/agent/stallDetector.ts";

const { StallDetector, parseNumstatNet } = await import("@/agent/stallDetector.ts");

const MIN = 60_000;

// ============ 测试具构：假时钟 + no-op 调度器 + 假 diff 采样 ============

interface Harness {
    det: InstanceType<typeof StallDetector>;
    evals: StallEvaluation[];
    nowMs: () => number;
    advance: (min: number) => void;
    net: { value: number; newFiles: string[] };
}

const makeDetector = (over: Partial<ConstructorParameters<typeof StallDetector>[0]> = {}): Harness => {
    let cur = 1_000_000_000_000; // 假时钟起点（epoch ms）
    const evals: StallEvaluation[] = [];
    const net = { value: 100, newFiles: [] as string[] };
    const det = new StallDetector({
        worktreePath: "D:/nonexistent-worktree",
        targetText: "修复日期解析的边界 bug，跑 npm test 确认", // 无路径线索 → R5 整条关（结构测试只看规则面）
        budgetYuan: 1,
        getCost: async () => ({ costYuan: 0.01, rounds: 3 }),
        sampleDiff: async () => ({ net: net.value, newFiles: net.newFiles }),
        onEvaluation: (e) => { evals.push(e); },
        now: () => cur,
        schedule: () => () => {}, // no-op：测试手动驱动 tick，不依赖真 interval
        ...over,
    });
    det.start();
    return {
        det,
        evals,
        nowMs: () => cur,
        advance: (min: number) => { cur += min * MIN; },
        net,
    };
};

/** 标准事件形状：R1 强信号（同参 edit_file ×4 跨 3 轮；spun 面阈值 R1_SPUN_MIN_HITS=4）在当前假时刻喂入。 */
const feedR1 = (h: Harness, args: any = { path: "src/a.ts", old_str: "x", new_str: "y" }): void => {
    h.det.feed({ type: "round.start", round: 1 });
    h.det.feed({ type: "tool.start", toolCallId: "c1", toolName: "edit_file", args });
    h.det.feed({ type: "tool.start", toolCallId: "c2", toolName: "edit_file", args });
    h.det.feed({ type: "round.start", round: 2 });
    h.det.feed({ type: "tool.start", toolCallId: "c3", toolName: "edit_file", args });
    h.det.feed({ type: "round.start", round: 3 });
    h.det.feed({ type: "tool.start", toolCallId: "c4", toolName: "edit_file", args });
};

/** 心跳事件：只刷新 lastEventAt（R3 面不触发），不产生工具/轮次记录。 */
const beat = (h: Harness): void => h.det.feed({ type: "text.delta", text: "…" });

// ============ R1 重复（强信号） ============

test("R1 重复：同 tool+args ×3 跨轮 → 强命中 R1，证据子句带窗口/次数/轮数", async () => {
    const h = makeDetector();
    h.advance(6); // 过起步宽限
    feedR1(h);   // 先推进再喂：feed 刷新 lastEventAt，R3 面不抢跑
    await h.det.tick();
    assert.equal(h.evals.length, 1);
    const e = h.evals[0];
    assert.equal(e.skipped, null);
    assert.equal(e.silenceMin, null);
    assert.equal(e.health, null);
    assert.deepEqual(e.strong.map((r) => r.rule), ["R1"]);
    assert.match(e.strong[0].evidence, /近 10 分钟 edit_file 同参数调用 4 次（跨 3 轮，重复之间无其他改动）/);
    assert.deepEqual(e.weak, []);
});

// ============ R1 态查询豁免（2026-11-20 误报修正：edit 后同参 diff 复查 ≠ 空转） ============

test("R1 态查询豁免：窗口内有 edit 时，同参 get_git_diff ×3 跨 3 轮不计入 R1（11-20 误报复现）", async () => {
    const h = makeDetector();
    h.advance(6);
    // 11-20 真实形态：edit → 同参 diff 复查跨 3 轮（args 相同、worktree 状态在变）
    h.det.feed({ type: "round.start", round: 23 });
    h.det.feed({ type: "tool.start", toolCallId: "d1", toolName: "get_git_diff", args: { path: "src/a.ts" } });
    h.det.feed({ type: "tool.start", toolCallId: "e1", toolName: "edit_file", args: { path: "src/a.ts" } });
    h.det.feed({ type: "round.start", round: 24 });
    h.det.feed({ type: "tool.start", toolCallId: "e2", toolName: "edit_file", args: { path: "src/a.ts" } });
    h.det.feed({ type: "round.start", round: 25 });
    h.det.feed({ type: "tool.start", toolCallId: "d2", toolName: "get_git_diff", args: { path: "src/a.ts" } });
    h.det.feed({ type: "round.start", round: 26 });
    h.det.feed({ type: "tool.start", toolCallId: "d3", toolName: "get_git_diff", args: { path: "src/a.ts" } });
    await h.det.tick();
    const e = h.evals[0];
    assert.deepEqual(e.strong, [], "edit 进行中的同参 diff 复查是验证动作，不得判空转（当时 20 秒后即成功 commit）");
    assert.deepEqual(e.weak, [], "edit 在场也不构成 R2（全只读条件不成立）");
});

test("R1 态查询反面：窗口内零 edit 时同参 get_git_diff ×3 仍判 R1（豁免不得制造漏报）", async () => {
    const h = makeDetector();
    h.advance(6);
    for (const [id, r] of [["d1", 1], ["d2", 2], ["d3", 3], ["d4", 4]] as const) {
        h.det.feed({ type: "round.start", round: r });
        h.det.feed({ type: "tool.start", toolCallId: id, toolName: "get_git_diff", args: { path: "src/a.ts" } });
    }
    await h.det.tick();
    assert.deepEqual(h.evals[0].strong.map((r) => r.rule), ["R1"], "无 edit 的同参 diff 重复仍算空转");
});

test("R1 豁免不外溢：窗口内有 edit 时同参 read_file ×3 仍判 R1（豁免只限态查询类）", async () => {
    const h = makeDetector();
    h.advance(6);
    h.det.feed({ type: "round.start", round: 1 });
    h.det.feed({ type: "tool.start", toolCallId: "r1", toolName: "read_file", args: { path: "src/a.ts" } });
    h.det.feed({ type: "tool.start", toolCallId: "e1", toolName: "edit_file", args: { path: "src/b.ts" } });
    h.det.feed({ type: "round.start", round: 2 });
    h.det.feed({ type: "tool.start", toolCallId: "r2", toolName: "read_file", args: { path: "src/a.ts" } });
    h.det.feed({ type: "round.start", round: 3 });
    h.det.feed({ type: "tool.start", toolCallId: "r3", toolName: "read_file", args: { path: "src/a.ts" } });
    h.det.feed({ type: "round.start", round: 4 });
    h.det.feed({ type: "tool.start", toolCallId: "r4", toolName: "read_file", args: { path: "src/a.ts" } });
    await h.det.tick();
    assert.deepEqual(h.evals[0].strong.map((r) => r.rule), ["R1"], "同参复读同一文件与 edit 无关，照判");
});

// ============ R1 健康迭代豁免（12-03 回放评估主修：公开语料 249 条上误报 28%→个位数） ============

test("R1 健康迭代豁免：改一版→跑一次脚本（重复之间有落地改动、结果在变）不判 R1", async () => {
    const h = makeDetector();
    h.advance(6);
    h.det.feed({ type: "round.start", round: 1 });
    h.det.feed({ type: "tool.start", toolCallId: "e1", toolName: "edit_file", args: { path: "src/a.ts", old_str: "x1", new_str: "y1" } });
    h.det.feed({ type: "tool.end", toolCallId: "e1", toolName: "edit_file", result: "ok", ok: true });
    h.det.feed({ type: "tool.start", toolCallId: "r1", toolName: "run_command", args: { command: "python reproduce.py" } });
    h.det.feed({ type: "tool.end", toolCallId: "r1", toolName: "run_command", result: "AssertionError: case A", ok: false });
    h.det.feed({ type: "round.start", round: 2 });
    h.det.feed({ type: "tool.start", toolCallId: "e2", toolName: "edit_file", args: { path: "src/a.ts", old_str: "x2", new_str: "y2" } });
    h.det.feed({ type: "tool.end", toolCallId: "e2", toolName: "edit_file", result: "ok", ok: true });
    h.det.feed({ type: "tool.start", toolCallId: "r2", toolName: "run_command", args: { command: "python reproduce.py" } });
    h.det.feed({ type: "tool.end", toolCallId: "r2", toolName: "run_command", result: "AssertionError: case B", ok: false });
    h.det.feed({ type: "round.start", round: 3 });
    h.det.feed({ type: "tool.start", toolCallId: "r3", toolName: "run_command", args: { command: "python reproduce.py" } });
    h.det.feed({ type: "tool.end", toolCallId: "r3", toolName: "run_command", result: "3 passed in 0.01s", ok: true });
    await h.det.tick();
    assert.deepEqual(h.evals[0].strong, [], "「改一版跑一次」的健康调试循环不算空转");
    assert.deepEqual(h.evals[0].weak, [], "edit 在场也不构成 R2（全只读不成立）");
});

test("R1 结果一致面：改动落地但每次输出逐字节一致 → 仍判 R1（改了没用照判）", async () => {
    const h = makeDetector();
    h.advance(6);
    h.det.feed({ type: "round.start", round: 1 });
    h.det.feed({ type: "tool.start", toolCallId: "e1", toolName: "edit_file", args: { path: "src/a.ts", old_str: "x", new_str: "y" } });
    h.det.feed({ type: "tool.end", toolCallId: "e1", toolName: "edit_file", result: "ok", ok: true });
    h.det.feed({ type: "tool.start", toolCallId: "r1", toolName: "run_command", args: { command: "python reproduce.py" } });
    h.det.feed({ type: "tool.end", toolCallId: "r1", toolName: "run_command", result: "ModuleNotFoundError: No module named 'cfg'", ok: false });
    h.det.feed({ type: "round.start", round: 2 });
    h.det.feed({ type: "tool.start", toolCallId: "e2", toolName: "edit_file", args: { path: "src/b.ts", old_str: "p", new_str: "q" } });
    h.det.feed({ type: "tool.end", toolCallId: "e2", toolName: "edit_file", result: "ok", ok: true });
    h.det.feed({ type: "tool.start", toolCallId: "r2", toolName: "run_command", args: { command: "python reproduce.py" } });
    h.det.feed({ type: "tool.end", toolCallId: "r2", toolName: "run_command", result: "ModuleNotFoundError: No module named 'cfg'", ok: false });
    h.det.feed({ type: "round.start", round: 3 });
    h.det.feed({ type: "tool.start", toolCallId: "r3", toolName: "run_command", args: { command: "python reproduce.py" } });
    h.det.feed({ type: "tool.end", toolCallId: "r3", toolName: "run_command", result: "ModuleNotFoundError: No module named 'cfg'", ok: false });
    await h.det.tick();
    const e = h.evals[0];
    assert.deepEqual(e.strong.map((r) => r.rule), ["R1"]);
    assert.match(e.strong[0].evidence, /（跨 3 轮，结果完全相同）/, "改动落地但结果一致=改了没用");
});

// ============ R1 spun 面结果发散反证（2026-12-07 外部复刻：Jackson Ly 案例 1——轮询等待误报） ============

test("R1 spun 面发散反证：同参轮询 ×4 之间无动作、但结果逐次不同（session 数在涨）→ 不判 R1（夹具 A）", async () => {
    const h = makeDetector();
    h.advance(6);
    // Jackson 案例 1 形状：until 循环同参查后台任务状态，之间零其他调用，输出里的 session count 1→9
    for (const [id, r, out] of [["p1", 1, "sessions: 1"], ["p2", 2, "sessions: 4"], ["p3", 3, "sessions: 7"], ["p4", 4, "sessions: 9"]] as const) {
        h.det.feed({ type: "round.start", round: r });
        h.det.feed({ type: "tool.start", toolCallId: id, toolName: "run_command", args: { command: "bg status --wait" } });
        h.det.feed({ type: "tool.end", toolCallId: id, toolName: "run_command", result: out, ok: true });
    }
    await h.det.tick();
    assert.deepEqual(h.evals[0].strong, [], "结果在变=世界在动，重复是重新测量不是原地打转");
    assert.deepEqual(h.evals[0].weak, [], "run_command 非只读，R2 也不响");
});

test("R1 spun 面保护：同参 ×4 之间无动作、结果全同 → 仍判 R1（防修丢；夹具 B）", async () => {
    const h = makeDetector();
    h.advance(6);
    for (const [id, r] of [["p1", 1], ["p2", 2], ["p3", 3], ["p4", 4]] as const) {
        h.det.feed({ type: "round.start", round: r });
        h.det.feed({ type: "tool.start", toolCallId: id, toolName: "run_command", args: { command: "python repro.py" } });
        h.det.feed({ type: "tool.end", toolCallId: id, toolName: "run_command", result: "AssertionError: boom", ok: false });
    }
    await h.det.tick();
    assert.deepEqual(h.evals[0].strong.map((x) => x.rule), ["R1"], "之间无动作+结果纹丝不动：①②任一面接住，豁免不得扩大到全同形态");
});

test("R1 spun 面反证限非只读：只读工具同参 ×4 之间无动作、结果逐次不同（scroll 游走）→ 仍判 R1（夹具 D）", async () => {
    const h = makeDetector();
    h.advance(6);
    // 249 条语料 3 条 burn 真打转形态：open/scroll 反复读同一文件，每次看到的片段不同——
    // 只读类结果变化是观察游走不是世界在动，不享发散反证
    for (const [id, r, out] of [["s1", 1, "line 300-350: def foo..."], ["s2", 2, "line 350-400: def bar..."], ["s3", 3, "line 400-450: class Baz..."], ["s4", 4, "line 450-500: def qux..."]] as const) {
        h.det.feed({ type: "round.start", round: r });
        h.det.feed({ type: "tool.start", toolCallId: id, toolName: "read_file", args: { path: "src/big.ts" } });
        h.det.feed({ type: "tool.end", toolCallId: id, toolName: "read_file", result: out, ok: true });
    }
    await h.det.tick();
    assert.deepEqual(h.evals[0].strong.map((x) => x.rule), ["R1"], "视线在游走≠世界在动：只读观察游走照判（语料实测 3 条 burn 形态回归）");
});

test("R1 spun 面退化路径：不喂 tool.end（resultKey 全空）→ 发散反证不生效，仍按 spun 面判 R1（夹具 C）", async () => {
    const h = makeDetector();
    h.advance(6);
    for (const [id, r] of [["p1", 1], ["p2", 2], ["p3", 3], ["p4", 4]] as const) {
        h.det.feed({ type: "round.start", round: r });
        h.det.feed({ type: "tool.start", toolCallId: id, toolName: "run_command", args: { command: "bg status --wait" } });
    }
    await h.det.tick();
    const e = h.evals[0];
    assert.deepEqual(e.strong.map((x) => x.rule), ["R1"], "空指纹不参与发散判断（filter(Boolean)），宿主未喂 tool.end 时退化旧口径");
    assert.match(e.strong[0].evidence, /重复之间无其他改动/);
});

test("R1 无参豁免：argsKey 为 {} 的调用 ×3 跨轮不判 R1（无同一性）", async () => {
    const h = makeDetector();
    h.advance(6);
    for (const [id, r] of [["m1", 1], ["m2", 2], ["m3", 3]] as const) {
        h.det.feed({ type: "round.start", round: r });
        h.det.feed({ type: "tool.start", toolCallId: id, toolName: "some_action", args: {} });
    }
    await h.det.tick();
    assert.deepEqual(h.evals[0].strong, [], "无参调用天然同形，没有「同一性」可言");
});

// ============ R7 错误复发（强；12-03 网格预览 ∪ 后召回 +7~10，阈值=unwedge code_errors=4 跨数据集验证） ============

const feedFail = (h: Harness, id: string, round: number, args: any, result: string): void => {
    h.det.feed({ type: "round.start", round });
    h.det.feed({ type: "tool.start", toolCallId: id, toolName: "run_command", args });
    h.det.feed({ type: "tool.end", toolCallId: id, toolName: "run_command", result, ok: false });
};

test("R7 错误复发：参数各不相同、同一异常行第 5 次出现 → 强命中 R7（R1 盲区的「换着法子试还是同一个错」）", async () => {
    const h = makeDetector();
    h.advance(6);
    const err = "Traceback (most recent call last):\n  File \"t.py\", line 3\nModuleNotFoundError: No module named 'cfg'";
    for (let i = 1; i <= 5; i++) feedFail(h, `f${i}`, i, { command: `python attempt_${i}.py` }, err);
    beat(h);
    await h.det.tick();
    const e = h.evals[0];
    assert.deepEqual(e.strong.map((r) => r.rule), ["R7"], "参数全不同 → R1 不响；同一异常行 ×5 → R7 接住");
    assert.match(e.strong[0].evidence, /同一错误已第 5 次出现：.*ModuleNotFoundError/);
});

test("R7 反面：失败 5 次但每次错误都不同 → 不命中", async () => {
    const h = makeDetector();
    h.advance(6);
    const errs = ["ValueError: bad A", "TypeError: bad B", "KeyError: 'C'", "OSError: D denied", "RuntimeError: E"];
    for (let i = 1; i <= 5; i++) feedFail(h, `f${i}`, i, { command: `python attempt_${i}.py` }, errs[i - 1] as string);
    beat(h);
    await h.det.tick();
    assert.deepEqual(h.evals[0].strong, [], "错误签名各不相同，不构成复发");
});

test("R7 成功结果不产生签名：多次成功不经 R7 误报", async () => {
    const h = makeDetector();
    h.advance(6);
    for (let i = 1; i <= 5; i++) {
        h.det.feed({ type: "round.start", round: i });
        h.det.feed({ type: "tool.start", toolCallId: `p${i}`, toolName: "run_command", args: { command: `python check_${i}.py` } });
        h.det.feed({ type: "tool.end", toolCallId: `p${i}`, toolName: "run_command", result: "5 passed in 0.01s", ok: true });
    }
    beat(h);
    await h.det.tick();
    assert.deepEqual(h.evals[0].strong, [], "签名只认失败；参数各异 → R1 也不响");
});

// ============ R2 只读空转（弱信号） ============

test("R2 弱信号：strong 为空、weak 仅 R2——弱信号不单独触发动作（政策层职责）", async () => {
    const h = makeDetector();
    h.advance(6);
    // 同目录同形 read_file ×4（sig 归一后同形）→ R2 命中，但无强信号
    for (const [id, off] of [["r1", 1], ["r2", 5], ["r3", 9], ["r4", 13]] as const) {
        h.det.feed({ type: "tool.start", toolCallId: id, toolName: "read_file", args: { path: "src/a.ts", offset: off, limit: 50 } });
    }
    await h.det.tick();
    const e = h.evals[0];
    assert.deepEqual(e.strong, [], "弱信号不得进 strong（不得触发二层）");
    assert.deepEqual(e.weak.map((r) => r.rule), ["R2"]);
    assert.match(e.weak[0].evidence, /近 15 分钟 4 次调用全为只读且同形/);
});

test("R2 防误伤：只读但 args 持续变化（不同目录/搜索词）→ 不命中", async () => {
    const h = makeDetector();
    h.advance(6);
    const reads = [
        { path: "src/utils/date.ts" },
        { path: "src/http/client.ts" },
        { pattern: "parseDate", path: "src" },
        { pattern: "strftime", path: "docs" },
    ];
    reads.forEach((args, i) => h.det.feed({ type: "tool.start", toolCallId: `r${i}`, toolName: i < 2 ? "read_file" : "search_grep", args }));
    await h.det.tick();
    assert.equal(h.evals[0].weak.length, 0, "args 在变=正当调研，不算相似度高");
});

// ============ R6 净进展停滞（强信号）+ 健康短路 ============

test("R6 净进展停滞：diff 两窗口 ±3 内 + edit 调用 >0 → 强命中 R6", async () => {
    const h = makeDetector();
    h.advance(6); beat(h);
    await h.det.tick(); // 采样 #1（净 100）
    h.advance(1); beat(h);
    await h.det.tick(); // 采样 #2（净 100）
    h.det.feed({ type: "tool.start", toolCallId: "e1", toolName: "edit_file", args: { path: "src/a.ts" } }); // 窗口内有 edit
    h.advance(1); beat(h);
    await h.det.tick(); // 采样 #3 → 连续 2 窗口 ±3 内 + 同期 edit >0 → R6
    assert.equal(h.evals.length, 3);
    const e = h.evals[2];
    assert.deepEqual(e.strong.map((r) => r.rule), ["R6"]);
    assert.match(e.strong[0].evidence, /净变更 100→100→100 行（连续 2 窗口 ±3 内）期间 1 次 edit/);
});

test("健康短路（增长面）：diff 增长 >20 行 → health 文案、strong/weak 恒空", async () => {
    const h = makeDetector();
    h.advance(6); beat(h);
    await h.det.tick(); // 采样 #1（净 100）
    h.net.value = 200; // 窗口净增 100 行
    h.advance(1); beat(h);
    await h.det.tick(); // 采样 #2 → 健康短路
    const e = h.evals[1];
    assert.match(e.health ?? "", /净变更增长 \+100 行（> 20）/, "R2/R4 的反证：正在产出的慢任务");
    assert.deepEqual(e.strong, []);
    assert.deepEqual(e.weak, []);
    assert.equal(e.silenceMin, null);
});

test("健康短路（新文件面）：新文件出现 → health 文案", async () => {
    const h = makeDetector();
    h.advance(6); beat(h);
    await h.det.tick();
    h.net.newFiles = ["src/new-module.ts"];
    h.advance(1); beat(h);
    await h.det.tick();
    assert.match(h.evals[1].health ?? "", /新文件出现：src\/new-module\.ts/);
});

test("R6 基线/排除：lockfile 不计入净变更；基线后采样不足两窗口不触发", async () => {
    const numstat = [
        "10\t5\tsrc/a.ts",
        "2\t0\tpackage-lock.json",
        "5\t1\tpnpm-lock.yaml",
        "1\t0\tsub/dir/yarn.lock",
        "-\t-\tassets/logo.png",
        "",
    ].join("\n");
    assert.equal(parseNumstatNet(numstat), 15, "lockfile 与二进制行不计入");
    assert.equal(parseNumstatNet("3\t2\tpackage-lock.json\n"), 0);

    const h = makeDetector();
    h.det.feed({ type: "tool.start", toolCallId: "e1", toolName: "edit_file", args: { path: "src/a.ts" } });
    h.advance(6); beat(h);
    await h.det.tick(); // 基线后仅 1 个采样窗口 → 序列不足 3
    assert.deepEqual(h.evals[0].strong, [], "序列不足 3，R6 不触发");
    assert.equal(h.evals[0].silenceMin, null, "并非断流（事件流活跃）");
});

// ============ 宽限期 ============

test("宽限期：起步 5 分钟内不判定（skipped=grace-start），宽限过后同批事件仍可判定", async () => {
    const h = makeDetector();
    feedR1(h); // 事件在 t0 喂入（同批事件留待宽限后判定）
    h.advance(4); beat(h); // beat 只为压住 R3 断流时钟；宽限检查仍拦在判定之前
    await h.det.tick();
    assert.equal(h.evals.length, 1);
    assert.equal(h.evals[0].skipped, "grace-start", "起步读码阶段天然无产出，不判定");
    assert.deepEqual(h.evals[0].strong, []);
    h.advance(2);
    await h.det.tick();
    assert.equal(h.evals[1].skipped, null);
    assert.deepEqual(h.evals[1].strong.map((r) => r.rule), ["R1"], "宽限过后同批事件仍可判定");
});

// ============ 抑制窗（政策层 setSuppressUntil：batch nudge 宽限 / 影子强命中去重） ============

test("抑制窗：suppressUntil 内 skipped=suppressed 零判定；过期恢复", async () => {
    const h = makeDetector();
    h.advance(6);
    feedR1(h);
    h.det.setSuppressUntil(h.nowMs() + 5 * MIN);
    await h.det.tick();
    assert.equal(h.evals[0].skipped, "suppressed", "抑制窗内不判定（也不采样）");
    assert.deepEqual(h.evals[0].strong, []);
    h.advance(6); // 过抑制窗
    feedR1(h);   // 刷新事件时钟，R3 面不抢跑
    await h.det.tick();
    assert.equal(h.evals[1].skipped, null);
    assert.deepEqual(h.evals[1].strong.map((r) => r.rule), ["R1"], "抑制窗过期恢复判定");
});

// ============ R3 断流面（判定层只出 silenceMin，动作归政策层） ============

test("R3 断流面：零事件 ≥5 分钟 → silenceMin 非 null、strong/weak 恒空", async () => {
    const h = makeDetector();
    h.advance(6); // 过起步宽限且距构造时 lastEventAt ≥5 分钟
    await h.det.tick();
    const e = h.evals[0];
    assert.equal(e.skipped, null);
    assert.ok(e.silenceMin !== null && e.silenceMin >= 5, `silenceMin=${e.silenceMin}`);
    assert.deepEqual(e.strong, []);
    assert.deepEqual(e.weak, []);
    assert.equal(e.health, null);
});

test("R3 反面：事件流活跃（text.delta 心跳）→ silenceMin 恒 null", async () => {
    const h = makeDetector();
    h.advance(6); beat(h);
    await h.det.tick();
    assert.equal(h.evals[0].silenceMin, null);
});

// ============ 暂停豁免（交互审批/提问挂起与 batch setup/accept 同语义） ============

test("PAUSED 豁免：暂停期 tick 零求值零采样；解除后宽限与断流时钟重置", async () => {
    const h = makeDetector();
    h.det.setPaused(true); // setup/审批挂起
    h.advance(10);
    await h.det.tick();
    assert.equal(h.evals.length, 0, "暂停期 tick 直接返回，零求值");
    h.det.setPaused(false); // 解除
    h.advance(3);
    await h.det.tick();
    assert.equal(h.evals[0].skipped, "grace-start", "解除后起步宽限重置");
    h.advance(6);
    await h.det.tick();
    assert.ok(h.evals[1].silenceMin !== null, "豁免结束后断流时钟从解除时刻起算");
});

// ============ 结构化输出与生命周期 ============

test("evaluate 结构化输出：StallEvaluation 字段齐备且各面互斥", async () => {
    const h = makeDetector();
    h.advance(6);
    feedR1(h);
    await h.det.tick();
    const e = h.evals[0];
    assert.deepEqual(Object.keys(e).sort(), ["health", "silenceMin", "skipped", "strong", "t", "weak"]);
    assert.equal(typeof e.t, "number");
    assert.ok(Array.isArray(e.strong) && Array.isArray(e.weak));
    for (const r of [...e.strong, ...e.weak]) {
        assert.deepEqual(Object.keys(r).sort(), ["evidence", "rule"]);
    }
    // 各面互斥：silence 面与 health 面产出时 strong+weak 恒空
    const silent = makeDetector();
    silent.advance(6);
    await silent.det.tick();
    assert.ok(silent.evals[0].silenceMin !== null);
    assert.deepEqual(silent.evals[0].strong, []);
    assert.deepEqual(silent.evals[0].weak, []);
    assert.equal(silent.evals[0].health, null);
});

test("stop 后 tick 静默：零求值零采样（run 收尾路径）", async () => {
    const h = makeDetector();
    h.det.stop();
    h.advance(6);
    feedR1(h);
    await h.det.tick();
    assert.equal(h.evals.length, 0);
});
