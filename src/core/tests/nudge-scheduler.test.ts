/**
 * @file tests/nudge-scheduler.test.ts
 * @description agentNudges 调度器表驱动行为锁（P1-4 characterization test：只锁现状、不改机制）。
 *  覆盖六类 nudge 的触发 / 预算 / 优先级 + 两次事故回归钉：
 *  - 2026-09-11「你好」事故：纯寒暄的 final 绝不被 EARLY_FINAL 拦截（按信号武装）；
 *  - 2026-08-11「连续 final」事故：实质长总结绝不被 TOOL_DIGEST 拦截（限长保护）。
 *  agentNudges 为零依赖纯模块：本文件不触网、不需要任何 env。
 *  断言锚点用各 nudge 的 fence + 动态片段（轮次/路径/检索词）——文案整段改动会红，
 *  这正是目的：措辞调整必须 conscious 地更新本文件。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
    createNudgeScheduler,
    REPEAT_STREAK_K1,
    REPEAT_STREAK_K2,
    REPEAT_DISCOVERY_MIN_ROUNDS,
    FRAGMENT_PARSE_AT,
    EVIDENCE_BUDGET,
    NOOP_CD_AT,
    PLAN_WRITE_SOFT_AT, PLAN_WRITE_FIRM_AT, PLAN_WRAP_SOFT_ROUNDS, PLAN_WRAP_FIRM_ROUNDS,
} from "@/agent/agentNudges.ts";

const FENCE = {
    PLAN_FIRST: "⟦DSC:PLAN_FIRST⟧",
    PLAN_START: "⟦DSC:PLAN_START⟧",
    PHANTOM: "⟦DSC:PHANTOM⟧",
    EARLY_FINAL: "⟦DSC:EARLY_FINAL⟧",
    TOOL_DIGEST: "⟦DSC:TOOL_DIGEST⟧",
    NUDGE: "⟦DSC:NUDGE⟧",
    REPEAT: "⟦DSC:REPEAT_RETRIEVAL⟧",
    TODO_INCOMPLETE: "⟦DSC:TODO_INCOMPLETE⟧",
    BUDGET: "⟦DSC:BUDGET⟧",
    REVIEW_CHECKLIST: "⟦DSC:REVIEW_CHECKLIST⟧",
    POSTCOMPACT_TODO: "⟦DSC:POSTCOMPACT_TODO⟧",
    NOOP_CD: "⟦DSC:NOOP_CD⟧",
    EVIDENCE_SCOPE: "⟦DSC:EVIDENCE_SCOPE⟧",
    REPEAT_STRONG: "⟦DSC:REPEAT_STRONG⟧",
    PLAN_WRITE: "⟦DSC:PLAN_WRITE⟧",
} as const;

const readCall = (path: string) => ({ function: { name: "read_file", arguments: JSON.stringify({ path }) } });
const grepCall = (query: string, path?: string) => ({ function: { name: "search_grep", arguments: JSON.stringify(path ? { query, path } : { query }) } });
const globCall = (pattern: string, path?: string) => ({ function: { name: "glob", arguments: JSON.stringify(path ? { pattern, path } : { pattern }) } });
const editCall = (path: string) => ({ function: { name: "edit_file", arguments: JSON.stringify({ path }) } });
const todoCall = (todos: Array<{ content: string; status: string }>) =>
    ({ function: { name: "todo_write", arguments: JSON.stringify({ todos }) } });
const cmdCall = (command: string) => ({ function: { name: "run_command", arguments: JSON.stringify({ command }) } });

/** ≥20 字、含「多个文件」标记（looksComplex 命中）且非 QUERY_LEAD 开头的首条 prompt 样例。 */
const COMPLEX_PROMPT = "请帮我实现一个完整的用户登录功能模块，涉及多个文件的组织与鉴权流程";
/** ≥30 字、不含任何 looksComplete 完成词的 final 样例（EARLY_FINAL 命中 / TOOL_DIGEST 限长放行共用）。 */
const LONG_INCOMPLETE = "接口返回了 500 错误，堆栈显示数据库连接失败，初步判断是配置文件里的连接串写错了导致的，还在排查";

describe("PLAN_FIRST（首轮规划引导）", () => {
    it("非平凡实现任务 → 第 1 轮注入，且仅一次", () => {
        const s = createNudgeScheduler({ firstPrompt: COMPLEX_PROMPT });
        const m = s.pickNudge(1)!;
        assert.ok(m.content.startsWith(FENCE.PLAN_FIRST));
        assert.equal(s.pickNudge(1), null, "仅一次（planFirstSent 后不再发）");
    });

    it("计划模式不引导", () => {
        const s = createNudgeScheduler({ firstPrompt: COMPLEX_PROMPT, planMode: true });
        assert.equal(s.pickNudge(1), null);
    });

    it("寒暄 / 短句 / 问句不引导（<20 字或 QUERY_LEAD 开头）", () => {
        // ★ 样本不含复核词（评估/验收/检查/看看/验证…）：卡 C REVIEW_LEAD（2026-12-22）非锚定匹配，
        //   原「帮我看看这个文件」样本会在首轮返回 REVIEW_CHECKLIST（该行为归 REVIEW_LEAD 专测）。
        for (const p of ["你好", "解释一下 React useEffect 依赖数组机制与最佳实践", "帮我把这个文件里的超时时间调大一点"]) {
            assert.equal(createNudgeScheduler({ firstPrompt: p }).pickNudge(1), null, p);
        }
    });

    it("优先级最高：第 1 轮压过已设好的 REPEAT pending", () => {
        const s = createNudgeScheduler({ firstPrompt: COMPLEX_PROMPT });
        s.noteToolCall(1, [readCall("a.ts"), readCall("a.ts"), readCall("a.ts")]);
        assert.ok(s.pickNudge(1)!.content.startsWith(FENCE.PLAN_FIRST));
        assert.ok(s.pickNudge(2)!.content.startsWith(FENCE.REPEAT), "pending 顺延到下一轮消费");
    });

    it("★ 卡 1c：首条指令是已批准方案 → 第 1 轮不出 PLAN_FIRST，改出 PLAN_START 开工引导且仅一次（实现 run 不被拉回计划循环）", () => {
        // 两宿主实现轮 prompt 同款拼法（provider-env.test.ts 钉前缀原文）；方案体量足以命中 looksComplex
        const approved = "（用户已批准以下方案，请严格按方案开始实现）：\n\n## 方案\n重构整个认证模块，涉及多个文件的改造与端到端流程";
        const m = createNudgeScheduler({ firstPrompt: approved }).pickNudge(1)!;
        assert.ok(m.content.startsWith(FENCE.PLAN_START), "已批准方案首轮给的是开工引导");
        assert.ok(!m.content.includes(FENCE.PLAN_FIRST), "不得混入 PLAN_FIRST");
        assert.equal(createNudgeScheduler({ firstPrompt: approved }).pickNudge(2), null, "仅首轮一次");
        assert.equal(createNudgeScheduler({ firstPrompt: approved, planMode: true }).pickNudge(1), null, "计划模式不注入");
        assert.equal(createNudgeScheduler({ firstPrompt: "继续" }).pickNudge(1), null, "非批准方案的续跑词不注入");
    });

    it("★ PLAN_WRITE（2026-12-30）：已批准方案的实现 run 连续只读零写入 → 第 6 轮提醒一次、第 12 轮再提醒一次，其余轮不重复", () => {
        const approved = "（用户已批准以下方案，请严格按方案开始实现）：\n\n## 方案\n新增三个页面与接口封装，涉及多个文件";
        const s = createNudgeScheduler({ firstPrompt: approved });
        assert.ok(s.pickNudge(1)!.content.startsWith(FENCE.PLAN_START), "首轮仍是开工引导");
        for (let r = 2; r <= PLAN_WRITE_SOFT_AT; r++) assert.equal(s.pickNudge(r), null, `未满软档（已完成 ${r - 1} 轮）不提醒`);
        const soft = s.pickNudge(PLAN_WRITE_SOFT_AT + 1)!;
        assert.ok(soft.content.startsWith(FENCE.PLAN_WRITE) && soft.content.includes(`连续 ${PLAN_WRITE_SOFT_AT} 轮`), "软档：已完成轮数达到阈值的那一轮开头提醒");
        assert.ok(!soft.content.includes("再次提醒"));
        for (let r = PLAN_WRITE_SOFT_AT + 2; r <= PLAN_WRITE_FIRM_AT; r++) assert.equal(s.pickNudge(r), null, `软档只提醒一次（第 ${r} 轮）`);
        const firm = s.pickNudge(PLAN_WRITE_FIRM_AT + 1)!;
        assert.ok(firm.content.startsWith(FENCE.PLAN_WRITE) && firm.content.includes("再次提醒") && firm.content.includes(`连续 ${PLAN_WRITE_FIRM_AT} 轮`), "强档");
        assert.equal(s.pickNudge(PLAN_WRITE_FIRM_AT + 2), null, "强档之后不再提醒");
        assert.equal(PLAN_WRITE_SOFT_AT >= 1 && PLAN_WRITE_FIRM_AT > PLAN_WRITE_SOFT_AT, true, "两档阈值有序");
    });

    it("★ PLAN_WRITE：有过写工具成功回执（首写）之后不再提醒；写失败不算", () => {
        const approved = "（用户已批准以下方案，请严格按方案开始实现）：\n\n## 方案\n新增三个页面与接口封装，涉及多个文件";
        const s = createNudgeScheduler({ firstPrompt: approved });
        s.pickNudge(1);
        s.noteToolCall(2, [readCall("src/a.ts")]); s.noteToolOutcome("read_file", { path: "src/a.ts" }, true);
        s.noteToolCall(3, [editCall("src/a.ts")]); s.noteToolOutcome("edit_file", { path: "src/a.ts" }, false);   // 写失败：仍算未写
        assert.equal(s.pickNudge(3), null); assert.equal(s.pickNudge(4), null);
        for (let r = 5; r <= PLAN_WRITE_SOFT_AT; r++) { s.noteToolCall(r, [readCall(`src/b${r}.ts`)]); assert.equal(s.pickNudge(r), null); }
        s.noteToolCall(PLAN_WRITE_SOFT_AT + 1, [editCall("src/a.ts")]); s.noteToolOutcome("edit_file", { path: "src/a.ts" }, true);
        assert.equal(s.pickNudge(PLAN_WRITE_SOFT_AT + 1), null, "第 6 轮开头本该提醒，但本轮已有写成功回执 → 不提醒");
        for (let r = PLAN_WRITE_SOFT_AT + 2; r <= PLAN_WRITE_FIRM_AT + 3; r++) { s.noteToolCall(r, [readCall(`src/c${r}.ts`)]); assert.equal(s.pickNudge(r), null, `首写之后永远不提醒（第 ${r} 轮）`); }
    });

    it("★ PLAN_WRITE 只管「首条指令是已批准方案」的主循环：普通任务、计划模式、子代理、续跑词都不提醒", () => {
        for (const opts of [{ firstPrompt: COMPLEX_PROMPT }, { firstPrompt: "继续" }, { firstPrompt: COMPLEX_PROMPT, planMode: true }, { firstPrompt: "（用户已批准以下方案，请严格按方案开始实现）：\n\n## 方案\n涉及多个文件的改造", planMode: true }]) {
            const s = createNudgeScheduler(opts as any);
            for (let r = 1; r <= PLAN_WRITE_FIRM_AT + 2; r++) { s.noteToolCall(r, [readCall(`src/x${r}.ts`)]); assert.ok(!s.pickNudge(r)?.content.startsWith(FENCE.PLAN_WRITE), `不该出 PLAN_WRITE：${JSON.stringify(opts).slice(0, 40)} / 第 ${r} 轮`); }
        }
        const sub = createNudgeScheduler({ firstPrompt: "（用户已批准以下方案，请严格按方案开始实现）：\n\n## 方案\n涉及多个文件的改造", depth: 1 });
        for (let r = 1; r <= PLAN_WRITE_FIRM_AT + 2; r++) { sub.noteToolCall(r, [readCall(`src/y${r}.ts`)]); assert.ok(!sub.pickNudge(r)?.content.startsWith(FENCE.PLAN_WRITE), "子代理不提醒"); }
    });

    it("★ 卡 1c：普通实现型 prompt 仍出 PLAN_FIRST（判定只认批准前缀）", () => {
        const s = createNudgeScheduler({ firstPrompt: COMPLEX_PROMPT });
        assert.ok(s.pickNudge(1)!.content.startsWith(FENCE.PLAN_FIRST));
    });
});

describe("TOOL_DIGEST（工具消化收尾守护）", () => {
    it("消化期内空手收尾（空文本）→ 拦，且优先于 PHANTOM", () => {
        const s = createNudgeScheduler();
        s.noteToolCall(1, [readCall("a.ts")]);
        assert.ok(s.interceptFinal("", 2));
        assert.ok(s.pickNudge(2)!.content.startsWith(FENCE.TOOL_DIGEST));
    });

    it("消化期内短文本无完成声明 → 拦", () => {
        const s = createNudgeScheduler();
        s.noteToolCall(1, [readCall("a.ts")]);
        assert.ok(s.interceptFinal("好的", 2));
        assert.ok(s.pickNudge(3)!.content.startsWith(FENCE.TOOL_DIGEST));
    });

    it("实质长总结（≥30 字）放行 —— 2026-08-11 连续 final 事故回归钉", () => {
        const s = createNudgeScheduler();
        s.noteToolCall(1, [readCall("a.ts")]);
        assert.equal(s.interceptFinal(LONG_INCOMPLETE, 3), null);
    });

    it("含完成声明的短文本放行（looksComplete 豁免）", () => {
        const s = createNudgeScheduler();
        s.noteToolCall(1, [readCall("a.ts")]);
        assert.equal(s.interceptFinal("已全部完成", 2), null);
    });

    it("消化窗外（距上次工具 >2 轮）不拦", () => {
        const s = createNudgeScheduler();
        s.noteToolCall(1, [readCall("a.ts")]);
        assert.equal(s.interceptFinal("好的", 4), null);
    });

    it("消化窗内最多拦 2 次，出窗即放行", () => {
        const s = createNudgeScheduler();
        s.noteToolCall(1, [readCall("a.ts")]);
        assert.ok(s.interceptFinal("嗯", 2));
        assert.ok(s.interceptFinal("嗯", 3));
        assert.equal(s.interceptFinal("嗯", 4), null, "第 3 次已出消化窗（4-1>2）");
    });
});

describe("PHANTOM（空回复守护）", () => {
    it("空 content 无工具史 → 拦", () => {
        const s = createNudgeScheduler();
        assert.ok(s.interceptFinal("", 1));
        assert.ok(s.pickNudge(2)!.content.startsWith(FENCE.PHANTOM));
    });

    it("连续空包最多拦 2 次，第 3 次放行", () => {
        const s = createNudgeScheduler();
        assert.ok(s.interceptFinal("", 1));
        assert.ok(s.interceptFinal("", 2));
        assert.equal(s.interceptFinal("", 3), null);
    });

    it("工具调用后预算重置；重置后空包落进消化窗 → 由 TOOL_DIGEST 接管", () => {
        const s = createNudgeScheduler();
        assert.ok(s.interceptFinal("", 1));
        s.noteToolCall(2, [readCall("a.ts")]);
        assert.ok(s.interceptFinal("", 3));
        assert.ok(s.pickNudge(4)!.content.startsWith(FENCE.TOOL_DIGEST), "消化窗内空包归 TOOL_DIGEST 管");
    });
});

describe("EARLY_FINAL（早收尾守护）", () => {
    it("开工后 2 轮内的长文本无完成声明 → 拦（带轮次号）", () => {
        const s = createNudgeScheduler();
        s.noteToolCall(1, [readCall("a.ts")]);
        assert.ok(s.interceptFinal(LONG_INCOMPLETE, 2));
        const m = s.pickNudge(2)!;
        assert.ok(m.content.startsWith(FENCE.EARLY_FINAL));
        assert.ok(m.content.includes("仅 2 轮"));
    });

    it("整个 run 最多拦 1 次（死循环保险，不随工具调用重置）", () => {
        const s = createNudgeScheduler();
        s.noteToolCall(1, [readCall("a.ts")]);
        assert.ok(s.interceptFinal(LONG_INCOMPLETE, 2));
        assert.equal(s.interceptFinal(LONG_INCOMPLETE, 2), null, "预算已用尽");
    });

    it("纯寒暄无工具史不拦 —— 2026-09-11「你好」事故回归钉", () => {
        const s = createNudgeScheduler({ firstPrompt: "你好" });
        assert.equal(s.interceptFinal("你好呀！很高兴见到你，有什么我可以帮你的吗？", 1), null);
    });

    it("复杂任务未开工也拦（文本-only 逃避干活）", () => {
        const s = createNudgeScheduler({ firstPrompt: COMPLEX_PROMPT });
        assert.ok(s.interceptFinal("好的明白了", 1));
        assert.ok(s.pickNudge(2)!.content.startsWith(FENCE.EARLY_FINAL));
    });

    it("子代理 noEarlyFinal 不拦 EARLY，但短文本仍被 TOOL_DIGEST 接管（开关只关 EARLY）", () => {
        const s = createNudgeScheduler({ noEarlyFinal: true });
        s.noteToolCall(1, [readCall("a.ts")]);
        assert.ok(s.interceptFinal("先这样", 2));
        assert.ok(s.pickNudge(2)!.content.startsWith(FENCE.TOOL_DIGEST));
    });
});

describe("TODO_INCOMPLETE（todo 完成度守卫，2026-09-16）", () => {
    it("本 run 未碰过 todo_write → 永不拦（武装条件）", () => {
        const s = createNudgeScheduler();
        assert.equal(s.interceptFinal(LONG_INCOMPLETE, 5), null, "无 todo 史不拦");
    });

    it("todo_write 后 final 仍有未完成项 → 拦一次，文案带未完成项与前 3 项列举", () => {
        const s = createNudgeScheduler();
        s.noteToolCall(1, [todoCall([
            { content: "实现登录接口", status: "completed" },
            { content: "补齐鉴权中间件", status: "in_progress" },
            { content: "写集成测试", status: "pending" },
        ])]);
        // LONG_INCOMPLETE（≥30 字）在 round 3 已出 EARLY_FINAL 窗、超 TOOL_DIGEST 限长 → 落到 TODO 守卫
        assert.ok(s.interceptFinal(LONG_INCOMPLETE, 3));
        const m = s.pickNudge(3)!;
        assert.ok(m.content.startsWith(FENCE.TODO_INCOMPLETE));
        assert.ok(m.content.includes("2 项未完成"));
        assert.ok(m.content.includes("补齐鉴权中间件") && m.content.includes("写集成测试"), "应列举未完成项");
        assert.ok(!m.content.includes("实现登录接口"), "已完成项不进列举");
    });

    it("清单全部 completed → 放行（不拦真实收尾）", () => {
        const s = createNudgeScheduler();
        s.noteToolCall(1, [todoCall([
            { content: "任务A", status: "completed" },
            { content: "任务B", status: "completed" },
        ])]);
        assert.equal(s.interceptFinal("已全部完成，总结如下。", 3), null);
    });

    it("预算 1 次：拦截消费后第二次 final 放行（死循环保险）", () => {
        const s = createNudgeScheduler();
        s.noteToolCall(1, [todoCall([{ content: "未竟之事", status: "pending" }])]);
        assert.ok(s.interceptFinal("已全部完成", 2));
        assert.ok(s.pickNudge(2)!.content.startsWith(FENCE.TODO_INCOMPLETE));
        assert.equal(s.interceptFinal("已全部完成", 3), null, "预算已用尽");
    });

    it("中途 todo_write 全勾 → 快照以最后一次为准，放行", () => {
        const s = createNudgeScheduler();
        s.noteToolCall(1, [todoCall([{ content: "未竟之事", status: "pending" }])]);
        s.noteToolCall(2, [todoCall([{ content: "未竟之事", status: "completed" }])]);
        assert.equal(s.interceptFinal("已全部完成", 4), null);
    });

    it("优先级：TODO pending 高于 REPEAT（同轮双命中时先消费 TODO）", () => {
        const s = createNudgeScheduler();
        s.noteToolCall(1, [
            todoCall([{ content: "未竟之事", status: "pending" }]),
            readCall("a.ts"), readCall("a.ts"), readCall("a.ts"),
        ]);
        assert.ok(s.interceptFinal("已全部完成", 2));
        assert.ok(s.pickNudge(2)!.content.startsWith(FENCE.TODO_INCOMPLETE));
        assert.ok(s.pickNudge(3)!.content.startsWith(FENCE.REPEAT), "REPEAT pending 顺延消费");
    });
});

describe("pickNudge —— 周期自评与 pending 优先级", () => {
    it("第 41 / 81 轮周期 nudge（含轮次号），其余轮无", () => {
        const s = createNudgeScheduler();
        assert.equal(s.pickNudge(40), null);
        const m = s.pickNudge(41)!;
        assert.ok(m.content.startsWith(FENCE.NUDGE));
        assert.ok(m.content.includes("约 41 轮"));
        assert.equal(s.pickNudge(42), null);
        assert.ok(s.pickNudge(81)!.content.startsWith(FENCE.NUDGE));
    });

    it("pending 优先级：TOOL_DIGEST > REPEAT_RETRIEVAL > 周期", () => {
        const s = createNudgeScheduler();
        s.noteToolCall(1, [readCall("a.ts"), readCall("a.ts"), readCall("a.ts")]);
        assert.ok(s.interceptFinal("", 1));
        assert.ok(s.pickNudge(2)!.content.startsWith(FENCE.TOOL_DIGEST));
        assert.ok(s.pickNudge(3)!.content.startsWith(FENCE.REPEAT));
        assert.equal(s.pickNudge(4), null);
    });
});

describe("P1-2 上下文用量注入（惰性闭包）", () => {
    it("周期 NUDGE 文案附用量百分比（标「估算」），闭包仅在该轮被调用一次", () => {
        let calls = 0;
        const s = createNudgeScheduler({ getContextUsage: () => { calls++; return { usedTokens: 90000, windowTokens: 128000 }; } });
        assert.equal(s.pickNudge(40), null);
        assert.equal(calls, 0, "非 nudge 轮闭包零调用（惰性：pickNudge 每轮都调，不能每轮全量扫描）");
        const m = s.pickNudge(41)!;
        assert.ok(m.content.startsWith(FENCE.NUDGE));
        assert.ok(m.content.includes("约 70%"), `应含百分比：${m.content}`);
        assert.ok(m.content.includes("估算"), "数字必须标「估算」（EMA 口径，非 API 真实值）");
        assert.ok(m.content.includes("90000/128000"));
        assert.equal(calls, 1, "闭包只在真正返回 nudge 的分支调用");
    });

    it("闭包返回 null → 不附用量；未注入闭包 → 行为逐字节不变", () => {
        const s1 = createNudgeScheduler({ getContextUsage: () => null });
        assert.ok(!s1.pickNudge(41)!.content.includes("估算"), "null 快照 → 不附用量");
        const s2 = createNudgeScheduler();
        const m2 = s2.pickNudge(41)!;
        assert.ok(m2.content.startsWith(FENCE.NUDGE));
        assert.ok(m2.content.includes("约 41 轮"));
        assert.ok(!m2.content.includes("估算"), "未注入闭包 → 与 P1-2 之前行为一致");
    });

    it("REPEAT pending 消费时同样附用量（重复读大文件正是撑爆窗口的典型路径）", () => {
        const s = createNudgeScheduler({ getContextUsage: () => ({ usedTokens: 64000, windowTokens: 128000 }) });
        s.noteToolCall(1, [readCall("a.ts"), readCall("a.ts"), readCall("a.ts")]);
        const m = s.pickNudge(2)!;
        assert.ok(m.content.startsWith(FENCE.REPEAT));
        assert.ok(m.content.includes("约 50%"), `REPEAT 文案应附用量：${m.content}`);
        assert.ok(m.content.includes("估算"));

        const s2 = createNudgeScheduler({ getContextUsage: () => null });
        s2.noteToolCall(1, [readCall("b.ts"), readCall("b.ts"), readCall("b.ts")]);
        assert.ok(!s2.pickNudge(2)!.content.includes("估算"), "null 快照 → REPEAT 文案不变");
    });
});

describe("预算 soft 提醒（成本信任链第二环 E2）", () => {
    it("spent>=budget → 触顶发一次 soft（文案带金额与百分比），每 run 至多一次", () => {
        let calls = 0;
        const s = createNudgeScheduler({ getBudgetStatus: () => { calls++; return { spent: 1.0, budget: 0.8 }; } });
        const m = s.pickNudge(2)!;
        assert.ok(m.content.startsWith(FENCE.BUDGET), `应带预算 fence：${m.content}`);
        assert.ok(m.content.includes("¥1.000") && m.content.includes("¥0.800"), `应带金额：${m.content}`);
        assert.ok(m.content.includes("125%"), `应带百分比：${m.content}`);
        assert.equal(s.pickNudge(3), null, "budgetSoftSent 后同 run 不再发");
        assert.ok(calls > 0, "触顶轮闭包被调用");
    });

    it("未触顶不发；闭包返回 null / 未注入 → 行为不变", () => {
        assert.equal(createNudgeScheduler({ getBudgetStatus: () => ({ spent: 0.5, budget: 0.8 }) }).pickNudge(2), null);
        assert.equal(createNudgeScheduler({ getBudgetStatus: () => null }).pickNudge(2), null, "null 快照不触发");
        assert.equal(createNudgeScheduler().pickNudge(1), null, "未注入闭包 → 与 E2 之前行为一致");
    });

    it("优先级：todo 核对 > 预算 soft > REPEAT（经济熔断低于正确性兜底、高于效率提醒）", () => {
        const s = createNudgeScheduler({ getBudgetStatus: () => ({ spent: 1.0, budget: 0.8 }) });
        s.noteToolCall(1, [
            todoCall([{ content: "未竟之事", status: "pending" }]),
            readCall("a.ts"), readCall("a.ts"), readCall("a.ts"),
        ]);
        assert.ok(s.interceptFinal("已全部完成", 2));
        assert.ok(s.pickNudge(2)!.content.startsWith(FENCE.TODO_INCOMPLETE), "todo 先消费");
        assert.ok(s.pickNudge(3)!.content.startsWith(FENCE.BUDGET), "预算 soft 居中");
        assert.ok(s.pickNudge(4)!.content.startsWith(FENCE.REPEAT), "REPEAT 顺延消费");
    });
});

describe("REPEAT_RETRIEVAL（重复检索检测）", () => {
    it("同路径第 3 次读取才触发（前两次属正常浏览）", () => {
        const s = createNudgeScheduler();
        s.noteToolCall(1, [readCall("a.ts")]);
        s.noteToolCall(2, [readCall("a.ts")]);
        assert.equal(s.pickNudge(3), null);
        s.noteToolCall(3, [readCall("a.ts")]);
        const m = s.pickNudge(4)!;
        assert.ok(m.content.startsWith(FENCE.REPEAT));
        assert.ok(m.content.includes("a.ts") && m.content.includes("第 3 次"));
    });

    it("改后重读合法：edit_file 重置该路径计数与 nudge 记录", () => {
        const s = createNudgeScheduler();
        s.noteToolCall(1, [readCall("a.ts")]);
        s.noteToolCall(2, [readCall("a.ts")]);
        s.noteToolCall(3, [editCall("a.ts")]);
        s.noteToolCall(4, [readCall("a.ts")]);
        s.noteToolCall(5, [readCall("a.ts")]);
        assert.equal(s.pickNudge(6), null, "重置后 2 次不触发");
        s.noteToolCall(6, [readCall("a.ts")]);
        assert.ok(s.pickNudge(7)!.content.startsWith(FENCE.REPEAT));
    });

    it("grep 同词第 2 次即触发；检索词归一（大小写 / 连续空白）", () => {
        const s = createNudgeScheduler();
        s.noteToolCall(1, [grepCall("Foo Bar")]);
        assert.equal(s.pickNudge(2), null);
        s.noteToolCall(2, [grepCall("foo  bar")]);
        const m = s.pickNudge(3)!;
        assert.ok(m.content.startsWith(FENCE.REPEAT));
        assert.ok(m.content.includes("foo bar"));
    });

    it("grep 同词不同路径不算重复（未中扩围合法，2026-12-02 trace 审计修）", () => {
        const s = createNudgeScheduler();
        s.noteToolCall(1, [grepCall("buildReplayRows", "src/cli")]);
        s.noteToolCall(2, [grepCall("buildReplayRows", "src/vscode")]);
        assert.equal(s.pickNudge(3), null, "扩到另一目录搜同一词：合法扩围，不推");
        s.noteToolCall(3, [grepCall("buildReplayRows", "src/cli/")]);   // 尾斜杠归一后与 r1 同键 → 第 2 次即推
        const m = s.pickNudge(4)!;
        assert.ok(m.content.startsWith(FENCE.REPEAT));
        assert.ok(m.content.includes("src/cli"), "文案带路径定位重复范围");
    });

    it("glob 同 pattern 不同路径不算重复（目录枚举扫描同根修）", () => {
        const s = createNudgeScheduler();
        s.noteToolCall(1, [globCall("*.test.ts", "src/core")]);
        s.noteToolCall(2, [globCall("*.test.ts", "src/cli")]);
        s.noteToolCall(3, [globCall("*.test.ts", "src/vscode")]);
        assert.equal(s.pickNudge(4), null);
        s.noteToolCall(4, [globCall("*.test.ts", "src/core")]);
        assert.ok(s.pickNudge(5)!.content.startsWith(FENCE.REPEAT));
    });

    it("同一路径整个 run 只 nudge 一次", () => {
        const s = createNudgeScheduler();
        s.noteToolCall(1, [readCall("a.ts"), readCall("a.ts"), readCall("a.ts")]);
        assert.ok(s.pickNudge(2));
        s.noteToolCall(2, [readCall("a.ts"), readCall("a.ts"), readCall("a.ts")]);
        assert.equal(s.pickNudge(3), null, "已 nudge 过的路径不再重复");
    });

    it("单槽：待消费期间新命中不覆盖，消费后下次读取可再触发", () => {
        const s = createNudgeScheduler();
        s.noteToolCall(1, [readCall("a.ts"), readCall("a.ts"), readCall("a.ts")]);
        s.noteToolCall(2, [readCall("b.ts"), readCall("b.ts"), readCall("b.ts")]);
        assert.ok(s.pickNudge(3)!.content.includes("a.ts"), "仍是先到的 a.ts");
        s.noteToolCall(4, [readCall("b.ts")]);
        assert.ok(s.pickNudge(5)!.content.includes("b.ts"), "b.ts 第 4 次读取再触发");
    });

    it("REPEAT_NUDGE_MAX=3：推满 3 次后不再推", () => {
        const s = createNudgeScheduler();
        s.noteToolCall(1, [readCall("a.ts"), readCall("a.ts"), readCall("a.ts")]);
        assert.ok(s.pickNudge(2));
        s.noteToolCall(3, [readCall("b.ts"), readCall("b.ts"), readCall("b.ts")]);
        assert.ok(s.pickNudge(4));
        s.noteToolCall(5, [readCall("c.ts"), readCall("c.ts"), readCall("c.ts")]);
        assert.ok(s.pickNudge(6));
        s.noteToolCall(7, [readCall("d.ts"), readCall("d.ts"), readCall("d.ts")]);
        assert.equal(s.pickNudge(8), null, "预算 3 次已用尽");
    });

    it("路径归一：盘符大小写与反斜杠视为同一文件", () => {
        const s = createNudgeScheduler();
        s.noteToolCall(1, [readCall("d:\\src\\Foo.ts")]);
        s.noteToolCall(2, [readCall("D:/src/Foo.ts")]);
        assert.equal(s.pickNudge(3), null);
        s.noteToolCall(3, [readCall("D:\\src\\Foo.ts")]);
        const m = s.pickNudge(4)!;
        assert.ok(m.content.includes("D:/src/Foo.ts"));
    });
});

// ==================== 2026-12-22 复核空转治理批（.ai-docs/复核空转治理-2026-12-22.md）====================

describe("卡 C REVIEW_LEAD（复核任务首轮引导，B+ 终版措辞 §四）", () => {
    it("句尾「看下」命中（非锚定）→ 首轮注入一次，文案含建清单/diff 优先级/超范围先问/已核不重查", () => {
        const s = createNudgeScheduler({ firstPrompt: "代码改完了，看下" });
        const m = s.pickNudge(1)!;
        assert.ok(m.content.startsWith(FENCE.REVIEW_CHECKLIST));
        assert.ok(m.content.includes("todo_write") && m.content.includes("diff"), "先建清单 + diff 优先级框架");
        assert.ok(m.content.includes("先问用户"), "超范围先问闸（GLM 坚持项）");
        assert.ok(m.content.includes("已核项不重查"));
        assert.equal(s.pickNudge(2), null, "仅一次");
    });

    it("实现型 prompt 不命中（PLAN_FIRST 语义不变）", () => {
        const s = createNudgeScheduler({ firstPrompt: COMPLEX_PROMPT });
        assert.ok(s.pickNudge(1)!.content.startsWith(FENCE.PLAN_FIRST));
    });

    it("与 PLAN_FIRST 撞车：PLAN_FIRST 先出，REVIEW 让位本轮跳过不再补（§四）", () => {
        const s = createNudgeScheduler({ firstPrompt: "重构整个认证模块，涉及多个文件的改造与端到端流程，改完复查一遍" });
        assert.ok(s.pickNudge(1)!.content.startsWith(FENCE.PLAN_FIRST));
        assert.equal(s.pickNudge(2), null, "REVIEW 不再补");
    });

    it("计划模式不引导", () => {
        const s = createNudgeScheduler({ firstPrompt: "代码改完了，看下", planMode: true });
        assert.equal(s.pickNudge(1), null);
    });
});

describe("卡 B POSTCOMPACT_TODO（压缩后注入；2026-12-29 撤清单快照、保留通用句）", () => {
    // ★ 撤快照（影子期裁决，复核空转治理 §十五）：POSTCOMPACT_TODO 注入 4 次、快照非空 2/4 且都是陈旧
    //   清单、压缩后 5 轮内清单跟进 0/4 → 清单快照已撤，恒通用句。注入时机/多次注入/BARREN 顺延语义不变。

    it("noteCompaction(3) 后第 3 轮不消费、第 4 轮消费（恰好下一轮），内容恒为通用句", () => {
        const s = createNudgeScheduler({ postCompactArmed: true });
        s.noteCompaction(3);
        assert.equal(s.pickNudge(3), null, "压缩当轮不消费");
        const m = s.pickNudge(4)!;
        assert.ok(m.content.startsWith(FENCE.POSTCOMPACT_TODO));
        assert.ok(m.content.includes("勿重跑相同检索") && m.content.includes("recall"), "通用句语义");
        assert.ok(!m.content.includes("✅") && !m.content.includes("🔄") && !m.content.includes("⏳"), "不得再带清单快照（快照已撤）");
        assert.equal(s.pickNudge(5), null, "一次性消费");
    });

    it("缺省（未传 postCompactArmed）不武装——调度器独立用法零改动", () => {
        const s = createNudgeScheduler({});
        s.noteCompaction();
        assert.equal(s.pickNudge(2), null);
    });

    it("优先级插在 REPEAT pending 之前（压缩刚发生时的定向提醒优先于通用重复提醒，§三）", () => {
        const s = createNudgeScheduler({ postCompactArmed: true });
        s.noteToolCall(1, [readCall("a.ts"), readCall("a.ts"), readCall("a.ts")]);
        s.noteCompaction(1);
        assert.ok(s.pickNudge(2)!.content.startsWith(FENCE.POSTCOMPACT_TODO), "POSTCOMPACT 先消费");
        assert.ok(s.pickNudge(3)!.content.startsWith(FENCE.REPEAT), "REPEAT 顺延消费");
    });

    it("多次压缩可多次注入（每 run 跟随压缩事件；第 2 次压缩同时达 BARREN 阈值 → 强提醒先出、POSTCOMPACT 顺延）", () => {
        const s = createNudgeScheduler({ postCompactArmed: true });
        s.noteCompaction(1);
        assert.ok(s.pickNudge(2)!.content.startsWith(FENCE.POSTCOMPACT_TODO));
        s.noteCompaction(5);
        assert.ok(s.pickNudge(5), "第 2 次压缩当轮 BARREN 强提醒（更高优先级，零进展判据）");
        assert.ok(s.pickNudge(6)?.content.startsWith(FENCE.POSTCOMPACT_TODO), "POSTCOMPACT 顺延到下一轮消费");
    });
});

describe("卡 4 THINK_SPIN（长思考×只读 dry 记录器，2026-12-29）", () => {
    /** 一轮「长思考只读」标准驱动：noteRoundOutput(≥5000) → 轮边界结算。 */
    const spinRound = (s: ReturnType<typeof createNudgeScheduler>, round: number, tokens = 6000) => {
        s.noteRoundOutput(round, tokens);
        return s.thinkSpinDue(round);
    };

    it("计数规则：长思考只读轮累计；写工具成功当轮不计；无 usage 轮不计", () => {
        const s = createNudgeScheduler({ thinkSpinAt: 99, thinkSpin: "dry" });
        for (let r = 1; r <= 3; r++) spinRound(s, r);
        // 第 4 轮：≥5000 token 但写工具成功 → 不计长思考只读
        s.noteRoundOutput(4, 6000);
        s.noteToolOutcome("edit_file", { path: "src/a.ts" }, true);
        assert.equal(s.thinkSpinDue(4), false);
        // 第 5 轮：无 usage（undefined）→ 保守不计
        s.noteRoundOutput(5, undefined);
        assert.equal(s.thinkSpinDue(5), false);
        // 累计读数 = 3（第 4/5 轮都不进）
        assert.equal(s.thinkSpinRounds(), 3);
    });

    it("阈值：默认 7 达标触发；6 轮不触发；普通 token（<5000）轮不计", () => {
        const s = createNudgeScheduler({});   // 默认 dry + 探针阈值 7
        for (let r = 1; r <= 4; r++) spinRound(s, r);
        s.noteRoundOutput(5, 4000); assert.equal(s.thinkSpinDue(5), false, "低于 5000 不计");
        spinRound(s, 6);
        assert.equal(s.thinkSpinRounds(), 5);
        spinRound(s, 7);
        assert.equal(s.thinkSpinRounds(), 6);
        assert.ok(spinRound(s, 8), "第 8 个 spin 轮结算后累计 7 → 触发（轮 5 因 token 低于门槛不计）");
        assert.equal(s.thinkSpinRounds(), 7);
    });

    it("每 run 至多一次；metadata 带 round 外的全量口径（longReadOnlyRounds/firstWriteRound/preWriteSpinRounds/roundTokensAtFire）", () => {
        const s = createNudgeScheduler({ thinkSpinAt: 2 });
        spinRound(s, 1, 7000);
        s.noteRoundOutput(2, 9000);
        assert.ok(s.thinkSpinDue(2), "累计 2 达阈值 → true");
        const meta = s.thinkSpinMeta();
        assert.equal(meta.longReadOnlyRounds, 2);
        assert.equal(meta.firstWriteRound, 0, "未首写");
        assert.equal(meta.preWriteSpinRounds, 2, "未首写：首写前 = 全部累计");
        assert.equal(meta.roundTokensAtFire, 9000, "触发轮输出 token");
        assert.equal(s.thinkSpinDue(3), false, "每 run 至多一次");
        spinRound(s, 4);
        assert.equal(s.thinkSpinDue(4), false, "触发后再达阈值不再发");
    });

    it("首写轮记录：首写前的长思考只读轮数定格，不随后续累计增长", () => {
        const s = createNudgeScheduler({ thinkSpinAt: 99 });
        spinRound(s, 1); spinRound(s, 2);          // 首写前 2 个长思考只读轮
        // 真实时序：noteRoundOutput（推理后）→ 工具执行 noteToolOutcome（第 3 轮内写工具成功）→ 轮边界结算
        s.noteRoundOutput(3, 6000);
        s.noteToolOutcome("edit_file", { path: "src/a.ts" }, true);
        s.thinkSpinDue(3);
        spinRound(s, 4);                            // 首写后的长思考只读轮
        const meta = s.thinkSpinMeta();
        assert.equal(meta.firstWriteRound, 3, "首写轮 = 写工具成功所在轮");
        assert.equal(meta.preWriteSpinRounds, 2, "首写前定格 2（不随后续累计增长）");
        assert.equal(meta.longReadOnlyRounds, 3, "run 内累计继续（首写轮本身不算，第 4 轮算）");
    });

    it("off 档恒不触发；planMode 与 depth>0 不武装", () => {
        const off = createNudgeScheduler({ thinkSpin: "off", thinkSpinAt: 1 });
        assert.equal(spinRound(off, 1), false);
        const plan = createNudgeScheduler({ thinkSpinAt: 1, planMode: true });
        assert.equal(spinRound(plan, 1), false);
        const sub = createNudgeScheduler({ thinkSpinAt: 1, depth: 1 });
        assert.equal(spinRound(sub, 1), false);
    });
});

describe("卡 E NOOP_CD（裸 cd 计数，§五½）", () => {
    it("裸 cd 累计 ≥3 → 一次性注入；复合命令不计（无 &&/;/| 后续动作才算裸）", () => {
        const s = createNudgeScheduler();
        s.noteToolCall(1, [cmdCall("cd src")]);
        s.noteToolCall(2, [cmdCall("cd src && ls")]);   // 复合命令：非裸 cd
        assert.equal(s.pickNudge(3), null);
        s.noteToolCall(3, [cmdCall("cd /d/other")]);
        assert.equal(s.pickNudge(4), null, "累计 2 次（复合不计）未达阈值");
        s.noteToolCall(4, [cmdCall("cd")]);               // 无参裸 cd 也算
        const m = s.pickNudge(5)!;
        assert.ok(m.content.startsWith(FENCE.NOOP_CD));
        assert.ok(m.content.includes("cwd 在命令间不持久"));
        s.noteToolCall(5, [cmdCall("cd src")]);
        assert.equal(s.pickNudge(6), null, "一次性：不重复注入");
    });
});

describe("§12 EVIDENCE_SCOPE（越界取证提醒，信号触发不按任务预设）", () => {
    const traceRead = (f: string) => readCall(`D:/ws/.deepseeker-code/trace/${f}`);

    it("回归钉（官网 key 正常场景）：评估任务只读点名文档 + 少量项目内检索 → 零 nudge", () => {
        const s = createNudgeScheduler({ firstPrompt: "评估一下 approval 这块的实现是否符合规格，看 doc/spec.md" });
        s.noteToolCall(1, [readCall("doc/spec.md")]);
        s.noteToolCall(2, [grepCall("ApprovalOutcome", "src/core")]);
        assert.equal(s.pickNudge(3), null);
    });

    it("读 trace 档案 → 下一轮 EVIDENCE_SCOPE；预算内第 2 次强化、第 3 次静默（§12.3-2）", () => {
        const s = createNudgeScheduler({});
        s.noteToolCall(1, [traceRead("a.jsonl")]);
        const m1 = s.pickNudge(2)!;
        assert.ok(m1.content.startsWith(FENCE.EVIDENCE_SCOPE));
        assert.ok(m1.content.includes("点名对象之外"), "首提文案");
        s.noteToolCall(2, [traceRead("b.jsonl")]);
        const m2 = s.pickNudge(3)!;
        assert.ok(m2.content.startsWith(FENCE.EVIDENCE_SCOPE));
        assert.ok(m2.content.includes("再次提醒"), "强化文案");
        s.noteToolCall(3, [traceRead("c.jsonl")]);
        assert.equal(s.pickNudge(4), null, `预算 ${EVIDENCE_BUDGET} 次耗尽 → 静默`);
    });

    it("printenv → 下一轮 EVIDENCE_SCOPE（环境面同信号，§12.2 信号 1）", () => {
        const s = createNudgeScheduler({});
        s.noteToolCall(1, [cmdCall("printenv")]);
        assert.ok(s.pickNudge(2)!.content.startsWith(FENCE.EVIDENCE_SCOPE));
    });

    it("点名具体对象豁免：本轮输入含会话 id → 该对象不触发且算合法新信息；其余对象照触发（§12.5-④/§12.6-1）", () => {
        const s = createNudgeScheduler({});
        const userText = "分析下 trace 里的 de5d7c58 这个会话";
        s.noteToolCall(1, [readCall("D:/ws/.deepseeker-code/trace/de5d7c58/a.jsonl")], userText);
        assert.equal(s.pickNudge(2), null, "点名会话 id → 豁免");
        assert.equal(s.repeatZeroInfoStreak(), 0, "点名对象=合法新信息（§12.6-1）");
        s.noteToolCall(2, [readCall("D:/ws/.deepseeker-code/trace/aaaaaaaa/b.jsonl")], userText);
        assert.ok(s.pickNudge(3)!.content.startsWith(FENCE.EVIDENCE_SCOPE), "其余档案对象照触发");
    });

    it("裸类名不豁免：只说「trace」一词仍触发（粒度收紧，§12.5-④）", () => {
        const s = createNudgeScheduler({});
        s.noteToolCall(1, [traceRead("de5d7c58/a.jsonl")], "看下 trace");
        assert.ok(s.pickNudge(2)!.content.startsWith(FENCE.EVIDENCE_SCOPE), "类名级匹配不豁免");
    });

    it("git status/log/diff 不算越界：不触发档案面、不算碎步（§12.2 排除项）", () => {
        const s = createNudgeScheduler({});
        for (let r = 1; r <= 4; r++) s.noteToolCall(r, [cmdCall("git status"), cmdCall("git log --oneline -5")]);
        assert.equal(s.pickNudge(5), null);
    });

    it("碎步：连续 ≥3 条只读解析 run_command → 碎步文案；git 只读命令断窗（§12.3-5）", () => {
        const s = createNudgeScheduler({});
        s.noteToolCall(1, [cmdCall(`python -c "import json"`)]);
        s.noteToolCall(2, [cmdCall(`node -e "console.log(1)"`)]);
        assert.equal(s.pickNudge(3), null);
        s.noteToolCall(3, [cmdCall("jq . foo.jsonl")]);
        const m = s.pickNudge(4)!;
        assert.ok(m.content.startsWith(FENCE.EVIDENCE_SCOPE));
        assert.ok(m.content.includes("逐个脚本试探"), "碎步文案（与档案面文案独立）");
        // 断窗：git 只读不算碎步也不继承窗口
        s.noteToolCall(5, [cmdCall("git diff")]);
        s.noteToolCall(6, [cmdCall("jq . bar.jsonl")]);
        s.noteToolCall(7, [cmdCall("jq . baz.jsonl")]);
        assert.equal(s.pickNudge(8), null, "断窗后 2 条不触发");
    });

    it("写文件复位连续计数但仍触发（预算未耗尽）；预算耗尽后写文件不回补（§12.3-4/§12.6-2）", () => {
        const s = createNudgeScheduler({});
        s.noteToolCall(1, [cmdCall("printenv")]);
        assert.ok(s.pickNudge(2)!.content.startsWith(FENCE.EVIDENCE_SCOPE), "首提");
        s.noteToolOutcome("write_file", { path: "a.ts" }, true);   // 写成功：复位连续计数，预算不动
        assert.equal(s.repeatZeroInfoStreak(), 0, "复位连续计数");
        s.noteToolCall(3, [cmdCall("printenv")]);
        const m = s.pickNudge(4)!;
        assert.ok(m.content.startsWith(FENCE.EVIDENCE_SCOPE) && m.content.includes("再次提醒"), "复位≠豁免：仍触发（强化档）");
        s.noteToolOutcome("edit_file", { path: "b.ts" }, true);
        s.noteToolCall(5, [cmdCall("printenv")]);
        assert.equal(s.pickNudge(6), null, "预算耗尽后写文件不回补 → 静默");
    });

    it("planMode / depth>0 不武装（沿用现有守卫口径，§12.2）", () => {
        for (const opts of [{ planMode: true }, { depth: 1 }]) {
            const s = createNudgeScheduler(opts);
            s.noteToolCall(1, [traceRead("a.jsonl")]);
            s.noteToolCall(2, [cmdCall("printenv")]);
            assert.equal(s.pickNudge(3), null, JSON.stringify(opts));
        }
    });
});

describe("卡 A v2 REPEAT 升级梯（dry 记录器，判据 v2 §二）", () => {
    const DRY = { repeatBreaker: "dry" as const };
    /** 驱动轮次：前 fresh 轮各读一个新仓库文件（发现期），之后 crawl 轮反复读 fresh0（零新信息爬行）。
     *  返回最后使用的轮号（due 谓词的入参）。 */
    const driveCrawl = (s: ReturnType<typeof createNudgeScheduler>, fresh: number, crawl: number): number => {
        let r = 0;
        for (let i = 0; i < fresh; i++) s.noteToolCall(++r, [readCall(`src/fresh${i}.ts`)]);
        for (let i = 0; i < crawl; i++) s.noteToolCall(++r, [readCall("src/fresh0.ts")]);
        return r;
    };

    it("阈值契约钉：K1=7 / K2=K1+2 / 滑窗最小 8 轮 / 碎步 3 / 预算 2 / 裸 cd 3（影子期探针值）", () => {
        assert.equal(REPEAT_STREAK_K1, 7);
        assert.equal(REPEAT_STREAK_K2, REPEAT_STREAK_K1 + 2);
        assert.equal(REPEAT_DISCOVERY_MIN_ROUNDS, 8);
        assert.equal(FRAGMENT_PARSE_AT, 3);
        assert.equal(EVIDENCE_BUDGET, 2);
        assert.equal(NOOP_CD_AT, 3);
    });

    it("零新信息轮计数：新目标清零连续计数、同轮批内多目标、重复目标累计（§六-1）", () => {
        const s = createNudgeScheduler(DRY);
        s.noteToolCall(1, [readCall("a.ts")]);
        assert.equal(s.repeatZeroInfoStreak(), 0);
        s.noteToolCall(2, [readCall("a.ts")]);
        assert.equal(s.repeatZeroInfoStreak(), 1, "重复目标=零新信息");
        s.noteToolCall(3, [readCall("b.ts")]);
        assert.equal(s.repeatZeroInfoStreak(), 0, "新目标出现清零连续计数");
        s.noteToolCall(4, [cmdCall("cd src"), readCall("a.ts")]);
        assert.equal(s.repeatZeroInfoStreak(), 0, "同轮批内多目标：有新目标即清零");
    });

    it("探索族目标进已见集合（§五½）：首 cd=新信息复位，重复 cd 同目录=零新信息", () => {
        const s = createNudgeScheduler(DRY);
        s.noteToolCall(1, [cmdCall("cd src/core")]);
        assert.equal(s.repeatZeroInfoStreak(), 0, "首次 cd 新目录=新信息");
        s.noteToolCall(2, [cmdCall("cd src/core")]);
        assert.equal(s.repeatZeroInfoStreak(), 1, "重复 cd 同目录=零新信息（99de735f 病灶）");
        s.noteToolCall(3, [cmdCall("cd src/cli")]);
        assert.equal(s.repeatZeroInfoStreak(), 0);
    });

    it("同义换形：同 scope 换检索词=零新信息（v2 键刻意不带词，§二-23 根因）", () => {
        const s = createNudgeScheduler(DRY);
        s.noteToolCall(1, [grepCall("requestApproval", "guard.ts")]);
        assert.equal(s.repeatZeroInfoStreak(), 0);
        s.noteToolCall(2, [grepCall("requestApproval\\(", "guard.ts")]);
        assert.equal(s.repeatZeroInfoStreak(), 1, "同 scope 换词形=旧目标（v1 字面键漏掉的形态）");
    });

    it("档案面目标不重置零新信息（§12.5 ★ 语义钉）：每轮换读一个新 trace 文件的爬行持续累计", () => {
        const s = createNudgeScheduler(DRY);
        for (let r = 1; r <= 9; r++) s.noteToolCall(r, [readCall(`D:/ws/.deepseeker-code/trace/f${r}.jsonl`)]);
        assert.equal(s.repeatZeroInfoStreak(), 9, "档案目标不计新信息 → 连续计数不复位");
    });

    it("滑窗发现率臂：样本不足（<8 工具轮）不出判定；AND 门=连续臂且发现率臂同命中", () => {
        const s1 = createNudgeScheduler(DRY);
        driveCrawl(s1, 0, 6);
        assert.equal(s1.repeatStrongDue(7), false, "轮数不足 W 时不出判定（§六-2 窗口边界）");
        const s2 = createNudgeScheduler(DRY);
        const r2 = driveCrawl(s2, 4, 4);   // 4 发现 + 4 爬行：臂 true，但 streak=4 < K1
        assert.equal(s2.repeatStrongDue(r2), false, "发现率臂 true 但连续臂不足");
        const s3 = createNudgeScheduler(DRY);
        const r3 = driveCrawl(s3, 4, 8);   // 4 发现 + 8 爬行：streak=8 ≥ K1 且臂 true
        assert.equal(s3.repeatStrongDue(r3), true, "AND 门双臂同命中 → STRONG");
        assert.equal(s3.repeatStrongDue(r3), false, "episode 内一次性");
        assert.equal(s3.repeatForceDue(r3), false, "streak 8 < K2");
    });

    it("FORCE 语义：streak 达 K2 → repeatForceDue=true（stopReason='limit' 与交还映射在 runAgent 轮边界）；新信息后 episode 重开", () => {
        const s = createNudgeScheduler(DRY);
        const r = driveCrawl(s, 4, 10);   // streak 10 ≥ K2=9 且臂 true
        assert.equal(s.repeatForceDue(r), true);
        s.noteToolCall(r + 1, [readCall("src/newafter.ts")]);   // 新信息 → 新 episode
        assert.equal(s.repeatZeroInfoStreak(), 0);
        assert.equal(s.repeatStrongDue(r + 2), false, "新 episode 需重新累计到 K1");
    });

    it("dry 档只记账：不设 REPEAT_STRONG pending（事件由 runAgent 发，§二-48）", () => {
        const s = createNudgeScheduler(DRY);
        const r = driveCrawl(s, 4, 8);
        assert.equal(s.repeatStrongDue(r), true);
        const m = s.pickNudge(r + 1);
        assert.ok(!m || !m.content.startsWith(FENCE.REPEAT_STRONG), "dry 档不注入 REPEAT_STRONG nudge");
    });

    it("strong 档：STRONG 真注入（BARREN_TEXT 同力度）、FORCE 仍只记不交还（§二-44）", () => {
        const s = createNudgeScheduler({ repeatBreaker: "strong" });
        const r = driveCrawl(s, 4, 8);
        assert.equal(s.repeatStrongDue(r), true);
        const m = s.pickNudge(r + 1)!;
        assert.ok(m.content.startsWith(FENCE.REPEAT_STRONG));
        assert.ok(m.content.includes("最后一次提醒"), "BARREN_TEXT 同力度");
        assert.equal(s.repeatForceDue(r), false, "streak 8 < K2：FORCE 未到期（strong 档本就不交还）");
    });

    it("on 档 FORCE 到期：repeatForceDue=true（runAgent 轮边界映射 stopReason='limit' 强制交还，§二-38）", () => {
        const s = createNudgeScheduler({ repeatBreaker: "on" });
        const r = driveCrawl(s, 4, 8);
        assert.equal(s.repeatStrongDue(r), true);
        const m = s.pickNudge(r + 1)!;
        assert.ok(m.content.startsWith(FENCE.REPEAT_STRONG), "on 档 STRONG 先真注入");
        s.noteToolCall(r + 1, [readCall("src/fresh0.ts")]);   // streak 9 ≥ K2
        assert.equal(s.repeatForceDue(r + 1), true, "FORCE 到期 → runAgent 交还");
    });

    it("PROGRESS_TOOLS 成功复位连续计数、失败不复位（写后重检索合法，§二-29/§六-5）", () => {
        const s = createNudgeScheduler(DRY);
        s.noteToolCall(1, [readCall("a.ts")]);
        s.noteToolCall(2, [readCall("a.ts")]);
        assert.equal(s.repeatZeroInfoStreak(), 1);
        s.noteToolOutcome("edit_file", { path: "a.ts" }, false);
        assert.equal(s.repeatZeroInfoStreak(), 1, "失败不复位");
        s.noteToolOutcome("write_file", { path: "b.ts" }, true);
        assert.equal(s.repeatZeroInfoStreak(), 0, "成功复位");
        s.noteToolOutcome("spawn_agent", {}, true);
        assert.equal(s.repeatZeroInfoStreak(), 0, "委派类也算进展");
    });

    it("depth>0 / planMode / off 档不武装（§六-8）", () => {
        for (const opts of [{ repeatBreaker: "dry" as const, depth: 1 }, { repeatBreaker: "dry" as const, planMode: true }, { repeatBreaker: "off" as const }]) {
            const s = createNudgeScheduler(opts);
            driveCrawl(s, 4, 8);
            assert.equal(s.repeatStrongDue(13), false, JSON.stringify(opts));
            assert.equal(s.repeatForceDue(13), false, JSON.stringify(opts));
        }
    });

    it("v1 字面撞键仅对照记录、不触发 STRONG（判据反转教训 §十 10.3：健康 run 也有字面重复）", () => {
        const s = createNudgeScheduler(DRY);
        s.noteToolCall(1, [readCall("a.ts")]);
        s.noteToolCall(2, [readCall("a.ts")]);
        s.noteToolCall(3, [readCall("a.ts")]);
        assert.equal(s.repeatStrongDue(4), false, "字面重复不触发（v1 作废）");
        assert.ok(s.repeatV1Collisions() >= 1, "撞键已记录（对照指标）");
    });
});

describe("PLAN_FILE（方案文件首轮提醒，2026-12-30 卡 2）", () => {
    it("计划模式主循环首轮注入一次，文案含方案文件路径与用法要点", () => {
        const s = createNudgeScheduler({ planMode: true, depth: 0, planFilePath: "D:/scratch/plans/s1.plan.md" });
        const m = s.pickNudge(1)!;
        assert.ok(m.content.startsWith("⟦DSC:PLAN_FILE⟧"), "fence 在首行");
        assert.ok(m.content.includes("D:/scratch/plans/s1.plan.md"), "带路径");
        assert.ok(m.content.includes("唯一能写") && m.content.includes("exit_plan_mode"), "用法：唯一可写 + 提交方式");
        // ★ 卡 2 第 7 条（第六版）：新建工具含 create_file，路径要求逐字照抄
        assert.ok(m.content.includes("create_file 或 write_file") && m.content.includes("逐字照抄"), "新建工具两可 + 路径照抄");
        assert.ok(m.content.includes("每条带你的建议"), "需要用户决定的问题每条带建议（卡 1 口径）");
        assert.equal(s.pickNudge(2), null, "仅首轮一次");
    });

    it("非计划模式 / 子代理 / 未传 planFilePath 都不注入", () => {
        assert.equal(createNudgeScheduler({ depth: 0, planFilePath: "D:/s/plan.md" }).pickNudge(1), null, "非 planMode 不注入");
        assert.equal(createNudgeScheduler({ planMode: true, depth: 1, planFilePath: "D:/s/plan.md" }).pickNudge(1), null, "子代理不注入");
        assert.equal(createNudgeScheduler({ planMode: true, depth: 0 }).pickNudge(1), null, "未传路径（调度器独立用法）不注入");
    });
});

describe("PLAN_WRAP（计划模式调研收敛提醒，2026-12-29 卡 2）", () => {
    const usageOf = (ratio: number) => ({ usedTokens: Math.round(ratio * 100_000), windowTokens: 100_000 });

    it("达软档注入软文案一次；用量续涨再达强档注入强文案一次；各自不重复", () => {
        let ratio = 0.57;
        const s = createNudgeScheduler({ planMode: true, depth: 0, getContextUsage: () => usageOf(ratio) });
        const m1 = s.pickNudge(2)!;
        assert.ok(m1.content.startsWith("⟦DSC:PLAN_WRAP⟧"), "fence 在首行");
        assert.ok(m1.content.includes("请开始收敛"), "软文案（引导提交方案）");
        assert.ok(m1.content.includes("57%"), "带用量百分比");
        assert.ok(m1.content.includes("方案全文控制在 5000 字以内") && m1.content.includes("写出带目录的文件路径即可"), "软档在动笔那一刻重申入口句的篇幅要求（2026-12-30）");
        assert.equal(s.pickNudge(3), null, "软档已发，同区间不重复");
        ratio = 0.62;
        const m2 = s.pickNudge(4)!;
        assert.ok(m2.content.startsWith("⟦DSC:PLAN_WRAP⟧"), "强档仍走 PLAN_WRAP fence");
        assert.ok(m2.content.includes("请立即提交方案"), "强文案");
        assert.equal(s.pickNudge(5), null, "强档不重复");
    });

    it("首轮即达强档 → 直发强文案，软档不再补", () => {
        const s = createNudgeScheduler({ planMode: true, depth: 0, getContextUsage: () => usageOf(0.70) });
        const m = s.pickNudge(2)!;
        assert.ok(m.content.includes("请立即提交方案"), "直达强档发强文案");
        assert.equal(s.pickNudge(3), null, "软档不补发");
    });

    it("非计划模式同用量不注入", () => {
        const s = createNudgeScheduler({ depth: 0, getContextUsage: () => usageOf(0.70) });
        assert.equal(s.pickNudge(2), null, "非 planMode 不武装");
    });

    it("depth>0（子 agent）不注入", () => {
        const s = createNudgeScheduler({ planMode: true, depth: 1, getContextUsage: () => usageOf(0.70) });
        assert.equal(s.pickNudge(2), null, "子 agent 不武装");
    });

    it("用量不足（低于软档）不注入", () => {
        const s = createNudgeScheduler({ planMode: true, depth: 0, getContextUsage: () => usageOf(0.50) });
        assert.equal(s.pickNudge(2), null, "未达软档");
    });

    it("★ 轮数线（2026-12-30）：上下文不大、但调研轮数到了也提醒——满软档轮数提醒一次，满强档轮数再提醒一次", () => {
        // glm-5.3 真机：调研 66 轮时上下文占比才 48%，占比线够不着；病根是「决定收了、下一轮又忘了」，与上下文无关
        const s = createNudgeScheduler({ planMode: true, depth: 0, getContextUsage: () => usageOf(0.2) });
        const noWrap = (r: number, why: string): void => assert.ok(!s.pickNudge(r)?.content.startsWith("⟦DSC:PLAN_WRAP⟧"), why);   // 周期性的例行提醒照常可能出，这里只看有没有收敛提醒
        for (let r = 1; r <= PLAN_WRAP_SOFT_ROUNDS; r++) noWrap(r, `未满软档轮数（已完成 ${r - 1} 轮）不提醒`);
        const soft = s.pickNudge(PLAN_WRAP_SOFT_ROUNDS + 1)!;
        assert.ok(soft.content.startsWith("⟦DSC:PLAN_WRAP⟧") && soft.content.includes(`调研已经进行了 ${PLAN_WRAP_SOFT_ROUNDS} 轮`), "软档按轮数触发，文案说轮数");
        assert.ok(!soft.content.includes("%"), "不是占比线触发的，不带百分比");
        // ★ 卡 1（2026-12-30）：轮数线软档文案对齐新口径——指向方案文件与 ask_question（与入口句同向）
        assert.ok(soft.content.includes("方案文件") && soft.content.includes("ask_question"), "软档文案含方案文件与 ask_question 出路");
        for (let r = PLAN_WRAP_SOFT_ROUNDS + 2; r <= PLAN_WRAP_FIRM_ROUNDS; r++) noWrap(r, `软档只提醒一次（第 ${r} 轮）`);
        const firm = s.pickNudge(PLAN_WRAP_FIRM_ROUNDS + 1)!;
        assert.ok(firm.content.includes("再次提醒") && firm.content.includes(`调研已进行 ${PLAN_WRAP_FIRM_ROUNDS} 轮`), "强档按轮数触发");
        noWrap(PLAN_WRAP_FIRM_ROUNDS + 2, "强档之后不再提醒");
        assert.ok(PLAN_WRAP_SOFT_ROUNDS >= 1 && PLAN_WRAP_FIRM_ROUNDS > PLAN_WRAP_SOFT_ROUNDS, "两档轮数有序");
    });

    it("★ 轮数线与占比线取先到者：轮数线先触发了软档，之后占比到强档线仍提醒一次；占比先到的文案不变；没有用量闭包时只剩轮数线", () => {
        let ratio = 0.2;
        const s = createNudgeScheduler({ planMode: true, depth: 0, getContextUsage: () => usageOf(ratio) });
        for (let r = 1; r <= PLAN_WRAP_SOFT_ROUNDS; r++) s.pickNudge(r);
        assert.ok(s.pickNudge(PLAN_WRAP_SOFT_ROUNDS + 1)!.content.includes("调研已经进行了"), "轮数线先到：软档");
        ratio = 0.62;
        assert.ok(s.pickNudge(PLAN_WRAP_SOFT_ROUNDS + 2)!.content.includes("62%"), "之后占比到强档线：仍提醒一次，文案说占比");
        const ctxFirst = createNudgeScheduler({ planMode: true, depth: 0, getContextUsage: () => usageOf(0.57) });
        assert.ok(ctxFirst.pickNudge(2)!.content.includes("57%"), "占比先到：文案照旧说占比");
        const bare = createNudgeScheduler({ planMode: true, depth: 0 });   // 没有用量闭包：只剩轮数线
        for (let r = 1; r <= PLAN_WRAP_SOFT_ROUNDS; r++) assert.ok(!bare.pickNudge(r)?.content.startsWith("⟦DSC:PLAN_WRAP⟧"));
        assert.ok(bare.pickNudge(PLAN_WRAP_SOFT_ROUNDS + 1)!.content.includes(`调研已经进行了 ${PLAN_WRAP_SOFT_ROUNDS} 轮`));
    });

    it("★ 轮数线只在计划模式主循环武装：普通实现 run 再久也不出 PLAN_WRAP", () => {
        const s = createNudgeScheduler({ firstPrompt: COMPLEX_PROMPT, getContextUsage: () => usageOf(0.2) });
        for (let r = 1; r <= PLAN_WRAP_FIRM_ROUNDS + 2; r++) { s.noteToolCall(r, [readCall(`src/z${r}.ts`)]); assert.ok(!s.pickNudge(r)?.content.startsWith("⟦DSC:PLAN_WRAP⟧"), `第 ${r} 轮`); }
    });

    it("getContextUsage 缺省 / windowTokens 0 → 不炸、不注入", () => {
        assert.equal(createNudgeScheduler({ planMode: true, depth: 0 }).pickNudge(2), null, "闭包缺省安全");
        const s = createNudgeScheduler({ planMode: true, depth: 0, getContextUsage: () => ({ usedTokens: 50_000, windowTokens: 0 }) });
        assert.equal(s.pickNudge(2), null, "窗口为 0 时除零保护");
    });

    it("与 PLAN_REJECT 同轮时 PLAN_REJECT 先出（转向优先），pending 消费后 PLAN_WRAP 才出", () => {
        const s = createNudgeScheduler({ planMode: true, depth: 0, getContextUsage: () => usageOf(0.70) });
        s.notePlanWriteRejected(2);   // 达 PLAN_REJECT_NUDGE_AT → 设转向 pending
        const m1 = s.pickNudge(2)!;
        assert.ok(m1.content.startsWith("⟦DSC:PLAN_REJECT⟧"), "PLAN_REJECT 先出");
        const m2 = s.pickNudge(3)!;
        assert.ok(m2.content.startsWith("⟦DSC:PLAN_WRAP⟧"), "下一轮 PLAN_WRAP 才出");
    });

    it("★ 卡 2 第 8 条（第七版 2026-12-30）：收敛提醒两档与被拒转向提醒末尾带方案文件路径；没传路径时原样", () => {
        // 两个模型两次实测，模型第一次写方案文件都没照抄路径（glm-5.3 自己起文件名；flash 写到项目里的
        // .deepseeker-code/plan.md，被拒后不再试文件、直接带 plan 参数提交）——动笔与被拒的那一刻把正确路径给它。
        const P = "D:/scratch/plans/s8.plan.md";
        const soft = createNudgeScheduler({ planMode: true, depth: 0, planFilePath: P, getContextUsage: () => usageOf(0.2) });
        const m = soft.pickNudge(PLAN_WRAP_SOFT_ROUNDS + 1)!;
        assert.ok(m.content.startsWith("⟦DSC:PLAN_WRAP⟧"), "仍是 PLAN_WRAP");
        assert.ok(m.content.includes(`方案文件：${P}`) && m.content.includes("逐字照抄") && m.content.includes("plan 参数留空"), "软档末尾带方案文件路径");
        const firm = createNudgeScheduler({ planMode: true, depth: 0, planFilePath: P, getContextUsage: () => usageOf(0.70) });
        assert.ok(firm.pickNudge(2)!.content.includes(`方案文件：${P}`), "强档带路径");
        const rej = createNudgeScheduler({ planMode: true, depth: 0, planFilePath: P });
        rej.notePlanWriteRejected(2);   // 达 PLAN_REJECT_NUDGE_AT → 设转向 pending
        assert.ok(rej.pickNudge(2)!.content.includes(`方案文件：${P}`), "被拒转向提醒带路径");
        const bare = createNudgeScheduler({ planMode: true, depth: 0, getContextUsage: () => usageOf(0.2) });
        assert.ok(!bare.pickNudge(PLAN_WRAP_SOFT_ROUNDS + 1)!.content.includes("方案文件："), "没传路径（调度器独立用法）不带这一行");
    });
});

/**
 * 判定词表钉（2026-09-15，后续路线 #2 顺手项）：looksComplete / looksComplex 的词表是
 * 「文案即协议」软契约——注释自己承认关键词覆盖不可靠（TOOL_DIGEST 已因漏判改长度阈值）。
 * 改词表 = 改守护触发行为，必须 conscious 更新本镜像；此处逐字钉源码声明行，任何增删词都红。
 */
describe("判定词表钉（防静默漂移）", () => {
    // 行尾归一化（源文件 CRLF / 镜像 LF）：比较只关心词表内容，不关心行尾
    const source = fs.readFileSync(
        path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/agent/agentNudges.ts"),
        "utf8",
    ).replace(/\r\n/g, "\n");

    const PINNED_DECLARATIONS: Array<[string, string]> = [
        ["COMPLEX_VERBS（looksComplex 动词表）", "const COMPLEX_VERBS = /实现|新增|添加|重构|改造|迁移|重写|拆分|升级|开发|编写|构建|集成|支持|完善|implement|refactor|migrate|rewrite|rebuild|restructure|split|upgrade|integrate|develop/i;"],
        ["COMPLEX_OBJECTS（looksComplex 对象表）", "const COMPLEX_OBJECTS = /功能|模块|系统|架构|流程|机制|组件|服务|页面|接口|能力|特性|面板|feature|module|system|architecture|pipeline|component|service|page|api\\b|interface|panel|workflow|endpoint/i;"],
        ["COMPLEX_MARKERS（looksComplex 显式标记表）", "const COMPLEX_MARKERS = /多个文件|多文件|整体|全套|端到端|从零|重新设计|一整套|跨[^，。\\s]{1,6}|multiple files|multi-file|end-to-end|from scratch|across\\s+\\S+/i;"],
        ["QUERY_LEAD（问答开头豁免表）", "const QUERY_LEAD = /^(请)?\\s*(解释|说明|查(一下|询)?|搜索|搜一下|怎么看|如何(用|使用|配置|启动)|怎么用|为什么|是什么|帮我看看|分析一下|检查|review|对比|评价)/i;"],
        ["looksComplete（完成声明词表）", "const looksComplete = (text: string): boolean =>\n    /已完成|已修改|已创建|已删除|已重构|已实现|已修复|已替换|已更新|已配置|已验证|已提交|已全部|全部完成|改造完成|修改完成|实现完成|测试通过|总结(一下)?|以上就是|done|finished|completed/i.test(text || \"\");"],
    ];

    for (const [name, pinned] of PINNED_DECLARATIONS) {
        it(`${name} 逐字一致（改动须 conscious 更新此镜像）`, () => {
            assert.ok(source.includes(pinned), `词表已漂移：${name}\n期望逐字包含：\n${pinned}`);
        });
    }
});

describe("READ_ONLY_CAP（普通模式只读长跑熔断，2026-12-31 #29 追加卡）", () => {
    const FENCE_ROC = "⟦DSC:READ_ONLY_CAP⟧";
    /** 逐轮只读推进（每轮换新路径，避开 REPEAT 检测的干扰） */
    const driveReadOnly = (s: ReturnType<typeof createNudgeScheduler>, upto: number, pick = true): string[] => {
        const fired: string[] = [];
        for (let r = 1; r <= upto; r++) {
            if (pick) { const m = s.pickNudge(r); if (m && String(m.content).startsWith(FENCE_ROC)) fired.push(`r${r}`); }
            s.noteToolCall(r, [readCall(`src/uniq-${r}.ts`)], "核对任务");
            s.noteToolOutcome("read_file", { path: `src/uniq-${r}.ts` }, true);
        }
        return fired;
    };

    it("普通模式、零写入、到线触发一次（先于 pending 消费口，不被饿死）", () => {
        const s = createNudgeScheduler({ firstPrompt: "调研核对四个改动点并产出清单", readOnlyCapAt: 5 });
        const fired = driveReadOnly(s, 8);
        assert.deepEqual(fired, ["r5"], "恰在第 5 轮触发一次");
        const m = s.pickNudge(9);
        assert.ok(!(m && String(m.content).startsWith(FENCE_ROC)), "之后不再重复触发");
    });

    it("有过写工具成功回执 → 永不触发（实现期任务不受此闸管）", () => {
        const s = createNudgeScheduler({ firstPrompt: "调研并修改四个文件", readOnlyCapAt: 5 });
        driveReadOnly(s, 3, false);
        s.noteToolCall(4, [editCall("src/a.ts")], "改");
        s.noteToolOutcome("edit_file", { path: "src/a.ts" }, true);
        const fired = driveReadOnly(s, 10);
        assert.deepEqual(fired, [], "写成功后不触发");
    });

    it("计划模式不武装（卡 3 停滞闸主治，不重复）", () => {
        const s = createNudgeScheduler({ firstPrompt: "调研并出方案", planMode: true, readOnlyCapAt: 5 });
        const fired = driveReadOnly(s, 8);
        assert.deepEqual(fired, []);
    });

    it("子代理（depth>0）不武装", () => {
        const s = createNudgeScheduler({ firstPrompt: "查一个点", depth: 1, readOnlyCapAt: 5 });
        const fired = driveReadOnly(s, 8);
        assert.deepEqual(fired, []);
    });

    it("阈值 0 = 关（逃生通道口径与 opts 覆盖缝一致）", () => {
        const s = createNudgeScheduler({ firstPrompt: "调研", readOnlyCapAt: 0 });
        const fired = driveReadOnly(s, 60);
        assert.deepEqual(fired, []);
    });

    it("readOnlyForceDue：触发后 +READ_ONLY_CAP_FORCE 轮仍零写入 → true；期间写入 → false", () => {
        const s = createNudgeScheduler({ firstPrompt: "调研", readOnlyCapAt: 5 });
        driveReadOnly(s, 5);
        assert.equal(s.readOnlyForceDue(12), false, "观察窗内不交还");
        assert.equal(s.readOnlyForceDue(13), true, "5+8=13 轮到线交还");
        const s2 = createNudgeScheduler({ firstPrompt: "调研", readOnlyCapAt: 5 });
        driveReadOnly(s2, 5);
        s2.noteToolCall(7, [editCall("src/b.ts")], "补一笔");
        s2.noteToolOutcome("edit_file", { path: "src/b.ts" }, true);
        assert.equal(s2.readOnlyForceDue(20), false, "写入后永不交还");
    });

    it("从未开过工（零工具调用）不触发——纯问答不受此闸管", () => {
        const s = createNudgeScheduler({ firstPrompt: "你好", readOnlyCapAt: 3 });
        for (let r = 1; r <= 5; r++) { const m = s.pickNudge(r); assert.ok(!m || !String(m.content).startsWith(FENCE_ROC)); }
        assert.equal(s.readOnlyForceDue(20), false);
    });
});

describe("PLAN_WRAP 方案文件实况感知（#30，2026-12-31 真机 1a06dbc1：49 轮 0 次写方案文件）", () => {
    const drive = (s: ReturnType<typeof createNudgeScheduler>, upto: number): void => {
        for (let r = 1; r <= upto; r++) {
            s.pickNudge(r);
            s.noteToolCall(r, [readCall(`src/uniq-${r}.ts`)], "调研任务");
        }
    };

    it("方案文件空（<门槛字节）→ 软档升级为命令式「先写已查明的」", () => {
        const s = createNudgeScheduler({
            planMode: true, firstPrompt: "调研并出方案", planFilePath: "X/plan.md",
            getPlanFileState: () => ({ exists: true, bytes: 50 }),
        });
        drive(s, PLAN_WRAP_SOFT_ROUNDS);
        const m = s.pickNudge(PLAN_WRAP_SOFT_ROUNDS + 1);
        assert.ok(m && String(m.content).includes("方案文件至今还是空的"), "空文件 → 命令式先写");
        assert.ok(m && String(m.content).includes("每查完一部分就写一部分"), "边查边写硬节奏句在位");
    });

    it("方案文件不存在 → 同样按空处理", () => {
        const s = createNudgeScheduler({
            planMode: true, firstPrompt: "调研", planFilePath: "X/plan.md",
            getPlanFileState: () => ({ exists: false, bytes: 0 }),
        });
        drive(s, PLAN_WRAP_SOFT_ROUNDS);
        const m = s.pickNudge(PLAN_WRAP_SOFT_ROUNDS + 1);
        assert.ok(m && String(m.content).includes("方案文件至今还是空的"));
    });

    it("方案文件已有内容（≥门槛字节）→ 维持原软档文案（不加空文件段）", () => {
        const s = createNudgeScheduler({
            planMode: true, firstPrompt: "调研", planFilePath: "X/plan.md",
            getPlanFileState: () => ({ exists: true, bytes: 5000 }),
        });
        drive(s, PLAN_WRAP_SOFT_ROUNDS);
        const m = s.pickNudge(PLAN_WRAP_SOFT_ROUNDS + 1);
        assert.ok(m && String(m.content).includes("请开始收敛"), "原软档文案在位");
        assert.ok(!String(m?.content ?? "").includes("方案文件至今还是空的"), "非空不加空文件段");
    });

    it("闭包缺省（调度器独立用法）→ 行为同旧（不判空）", () => {
        const s = createNudgeScheduler({ planMode: true, firstPrompt: "调研" });
        drive(s, PLAN_WRAP_SOFT_ROUNDS);
        const m = s.pickNudge(PLAN_WRAP_SOFT_ROUNDS + 1);
        assert.ok(m && String(m.content).includes("请开始收敛"));
        assert.ok(!String(m?.content ?? "").includes("方案文件至今还是空的"));
    });

    it("强档 + 文件仍空 → 「没有可提交的方案，先写」", () => {
        const s = createNudgeScheduler({
            planMode: true, firstPrompt: "调研", planFilePath: "X/plan.md",
            getPlanFileState: () => ({ exists: true, bytes: 30 }),
        });
        drive(s, PLAN_WRAP_FIRM_ROUNDS);
        const m = s.pickNudge(PLAN_WRAP_FIRM_ROUNDS + 1);
        assert.ok(m && String(m.content).includes("没有可提交的方案"), "强档空文件 → 先写再提交");
    });
});

// ═════════════════════════════════════════════════════════════════════
// ★ #28 卡 1（2026-12-31）STOP_HELD 闸：模型「正当停下」时不推「继续推进」类提醒。
//   三类信号（blocked/question/async）成立时三分支入口被旗标跳过（预算不消耗），
//   全部未命中时返回 STOP_HELD 记账（injected:false + reason）；VERIFY dry 记账
//   不受闸管；空回复不走闸（照旧 PHANTOM）。
// ═════════════════════════════════════════════════════════════════════

describe("STOP_HELD 闸（#28 卡 1，2026-12-31）", () => {
    // 共用：走若干轮「有工具、正文实质」的推进轮（避开 EARLY_FINAL 早期窗口与 PHANTOM 空包）；
    //   每轮 read 路径唯一（防 REPEAT 计数）。
    const drive = (s: ReturnType<typeof createNudgeScheduler>, upto: number): void => {
        for (let r = 1; r <= upto; r++) {
            s.pickNudge(r);
            s.noteToolCall(r, [readCall(`src/x-${r}.ts`)], COMPLEX_PROMPT);
        }
    };

    it("① 被拒后收尾：出 STOP_HELD 记账（reason=blocked，injected:false 不真推）", () => {
        const s = createNudgeScheduler({ firstPrompt: COMPLEX_PROMPT });
        drive(s, 3);
        s.noteToolOutcome("edit_file", { path: "src/a.ts" }, false, { denied: true });
        const hit = s.interceptFinal(LONG_INCOMPLETE, 4);
        assert.ok(hit, "有信号 → 有 hit");
        assert.equal(hit!.fence, "STOP_HELD");
        assert.equal(hit!.disposition, "held");
        assert.equal(hit!.reason, "blocked");
        assert.equal(hit!.injected, false, "不真推（放行收尾）");
    });

    it("② 提问没拿到回答 → STOP_HELD（reason=question）", () => {
        const s = createNudgeScheduler({ firstPrompt: COMPLEX_PROMPT });
        drive(s, 3);
        s.noteToolOutcome("ask_question", { question: "用哪种方案" }, true, { awaitingUser: true });
        const hit = s.interceptFinal(LONG_INCOMPLETE, 4);
        assert.ok(hit && hit.fence === "STOP_HELD" && hit.reason === "question", JSON.stringify(hit));
    });

    it("③ 子代理还在飞（isAsyncPending 闭包注入 true）→ STOP_HELD（reason=async）", () => {
        const s = createNudgeScheduler({ firstPrompt: COMPLEX_PROMPT, isAsyncPending: () => true });
        drive(s, 3);
        s.noteToolOutcome("spawn_agent", { task: "x" }, true, {});
        const hit = s.interceptFinal(LONG_INCOMPLETE, 4);
        assert.ok(hit && hit.fence === "STOP_HELD" && hit.reason === "async", JSON.stringify(hit));
    });

    it("① 被拒后成功非只读工具 → 清位不再 held（正当停下信号解除）", () => {
        const s = createNudgeScheduler({ firstPrompt: COMPLEX_PROMPT });
        drive(s, 3);
        s.noteToolOutcome("edit_file", { path: "src/a.ts" }, false, { denied: true });
        assert.ok(s.interceptFinal(LONG_INCOMPLETE, 4)?.fence === "STOP_HELD", "先确认 held 在位");
        // 用 spawn_agent ok 清位（刻意不用 edit_file ok——那会武装 VERIFY，干扰本例断言焦点）
        s.noteToolOutcome("spawn_agent", { task: "后续推进" }, true, { readOnly: false });
        assert.equal(s.interceptFinal(LONG_INCOMPLETE, 5), null, "信号已解除 → 无闸无提醒");
    });

    it("① 被拒后只有只读成功 → 不清位，仍 held", () => {
        const s = createNudgeScheduler({ firstPrompt: COMPLEX_PROMPT });
        drive(s, 3);
        s.noteToolOutcome("edit_file", { path: "src/a.ts" }, false, { denied: true });
        s.noteToolOutcome("read_file", { path: "src/b.ts" }, true, { readOnly: true });
        const hit = s.interceptFinal(LONG_INCOMPLETE, 5);
        assert.ok(hit && hit.fence === "STOP_HELD" && hit.reason === "blocked");
    });

    it("② 提问后被回答 → 清位不再 held", () => {
        const s = createNudgeScheduler({ firstPrompt: COMPLEX_PROMPT });
        drive(s, 3);
        s.noteToolOutcome("ask_question", { question: "用哪种方案" }, true, { awaitingUser: true });
        s.noteToolOutcome("ask_question", { question: "用哪种方案" }, true, {});
        assert.equal(s.interceptFinal(LONG_INCOMPLETE, 5), null, "已拿到回答 → 不闸");
    });

    it("③ 后台已结束（isAsyncPending=false）→ 不 held", () => {
        const s = createNudgeScheduler({ firstPrompt: COMPLEX_PROMPT, isAsyncPending: () => false });
        drive(s, 3);
        s.noteToolOutcome("run_in_background", { command: "npm test" }, true, {});
        assert.equal(s.interceptFinal(LONG_INCOMPLETE, 5), null);
    });

    it("③ isAsyncPending 缺省（undefined）→ ③ 永不成立（调度器独立用法不判 async）", () => {
        const s = createNudgeScheduler({ firstPrompt: COMPLEX_PROMPT });
        drive(s, 3);
        s.noteToolOutcome("spawn_agent", { task: "x" }, true, {});
        assert.equal(s.interceptFinal(LONG_INCOMPLETE, 5), null);
    });

    it("held 时 TODO_INCOMPLETE 预算不消耗：清位后同一清单仍能拦（预算还在）", () => {
        const s = createNudgeScheduler({ firstPrompt: COMPLEX_PROMPT });
        s.noteToolCall(1, [todoCall([{ content: "未竟之事", status: "pending" }])]);
        s.noteToolOutcome("edit_file", { path: "src/a.ts" }, false, { denied: true });
        const held = s.interceptFinal("已全部完成", 2);
        assert.ok(held && held.fence === "STOP_HELD" && held.reason === "blocked", "有信号 → 压住 TODO，出 held");
        s.noteToolOutcome("edit_file", { path: "src/a.ts" }, true, { readOnly: false });
        const hit2 = s.interceptFinal("已全部完成", 3);
        assert.ok(hit2 && hit2.fence === "TODO_INCOMPLETE" && hit2.injected === true, "清位后 TODO 照常拦（预算未被 held 消耗）");
    });

    it("reason 优先序：blocked > question > async，各取第一个成立的", () => {
        const s = createNudgeScheduler({ firstPrompt: COMPLEX_PROMPT });
        drive(s, 3);
        s.noteToolOutcome("run_command", { command: "npm test" }, false, { denied: true });
        assert.equal(s.interceptFinal(LONG_INCOMPLETE, 4)?.reason, "blocked");
        // spawn ok 清 blocked（不用 edit_file ok——会武装 VERIFY 抢先记账，干扰本例焦点）
        s.noteToolOutcome("spawn_agent", { task: "x" }, true, { readOnly: false });
        s.noteToolOutcome("ask_question", { question: "选哪种" }, true, { awaitingUser: true });
        const h5 = s.interceptFinal(LONG_INCOMPLETE, 5);
        assert.ok(h5?.fence === "STOP_HELD" && h5?.reason === "question", `实际 ${JSON.stringify(h5)}`);
        s.noteToolOutcome("ask_question", { question: "选哪种" }, true, {});
        assert.equal(s.interceptFinal(LONG_INCOMPLETE, 6), null, "信号全解除 → 正常放行（缺省闭包下 async 不成立）");
    });

    it("空回复不走闸（照旧 PHANTOM）", () => {
        const s = createNudgeScheduler({ firstPrompt: COMPLEX_PROMPT });
        drive(s, 3);
        s.noteToolOutcome("edit_file", { path: "src/a.ts" }, false, { denied: true });
        // final 挪到消化窗口外（TOOL_DIGEST_WINDOW=2，隔 5 轮）——否则空文本会先被 TOOL_DIGEST 拦（它管的是
        // 「刚干完活空手收尾」，与空回复 PHANTOM 是两个机制），本例焦点是「闸不拦空回复」。
        const hit = s.interceptFinal("", 8);
        assert.ok(hit && hit.fence === "PHANTOM", `空回复应走 PHANTOM，实际 ${hit?.fence}`);
    });

    it("VERIFY dry 记账不受闸管：held 成立时 VERIFY 仍照常记账（Gate 分母不丢）", () => {
        const s = createNudgeScheduler({ firstPrompt: COMPLEX_PROMPT, verifyFenceMode: "dry" });
        s.noteToolCall(1, [editCall("src/a.ts")]);
        s.noteToolOutcome("edit_file", { path: "src/a.ts" }, true, { readOnly: false });
        s.noteToolOutcome("run_command", { command: "git status" }, false, { denied: true });
        const hit = s.interceptFinal(LONG_INCOMPLETE, 4);
        assert.ok(hit && hit.fence === "VERIFY_UNPROVEN" && hit.disposition === "fired" && hit.injected === false,
            `VERIFY dry 记账应照常，实际 ${JSON.stringify(hit)}`);
    });

    it("无任何信号 → 不出闸（正常收尾无 STOP_HELD 事件）", () => {
        const s = createNudgeScheduler({ firstPrompt: COMPLEX_PROMPT });
        drive(s, 4);
        assert.equal(s.interceptFinal(LONG_INCOMPLETE, 5), null);
    });
});

describe("读侧升级重提醒 + 压缩重武装（#30，2026-12-31 bea19dd2 审计：同文件 8 读仅 1 提醒）", () => {
    const driveReads = (s: ReturnType<typeof createNudgeScheduler>, path: string, times: number, startRound = 1): string[] => {
        const fired: string[] = [];
        for (let i = 0; i < times; i++) {
            const r = startRound + i;
            const m = s.pickNudge(r);
            if (m && String(m.content).includes(path)) fired.push(`r${r}:${String(m.content)}`);
            s.noteToolCall(r, [readCall(path)], "任务");
        }
        return fired;
    };

    it("同路径第 3 次读首提醒、第 7 次升级提醒（信息已足够，立即产出）", () => {
        const s = createNudgeScheduler({ firstPrompt: "调研并修改" });
        const fired = driveReads(s, "src/a.ts", 8);
        assert.equal(fired.length, 2, "恰好两次：首提醒 + 一次升级（8 读内）");
        assert.ok(fired[1].includes("立即基于已有内容产出") || fired[1].includes("足够"), "第二次为升级文案");
    });

    it("升级重提醒独立预算：最多 2 次/run（第 7、11 次），不挤占检索预算", () => {
        const s = createNudgeScheduler({ firstPrompt: "调研" });
        const fired = driveReads(s, "src/a.ts", 12);
        assert.equal(fired.length, 3, "3 提醒 + 2 升级");
    });

    it("noteCompaction 重武装：压缩后同路径重读重新计数（第 3 次重新首提醒）", () => {
        const s = createNudgeScheduler({ firstPrompt: "调研" });
        driveReads(s, "src/a.ts", 5);   // 首提醒@3 已发
        s.noteCompaction(5);
        const fired = driveReads(s, "src/a.ts", 4, 6);   // 压缩后再读：第 3 次重新首提醒（r8 置 pending、r9 消费）
        assert.equal(fired.length, 1, "压缩后重新计数，第 3 次重新提醒");
    });

    it("压缩重置升级预算与检索预算（新一轮照常工作）", () => {
        const s = createNudgeScheduler({ firstPrompt: "调研" });
        driveReads(s, "src/a.ts", 12);  // 升级 2 次已用满
        s.noteCompaction(12);
        const fired = driveReads(s, "src/b.ts", 4, 13);
        assert.equal(fired.length, 1, "压缩后预算重置，b.ts 第 3 次照常首提醒");
    });
});
