/**
 * @file scripts/repeat-breaker-replay.ts
 * @description 卡 A v2 离线回放器（复核空转治理 §七 验收 1/2 用；照 nudge-stats.ts 惯例手动跑，不进 CI）。
 *  把一份 trace JSONL 的 tool.execute.start 事件序列按轮喂给【真实】createNudgeScheduler（判定逻辑与
 *  生产同源零复制——§12.6-3 单点 helper 红线），输出：
 *   - REPEAT_STRONG / REPEAT_FORCE would_fire 时间点（dry 档语义，边界轮号 + 事件时间戳）；
 *   - NOOP_CD / EVIDENCE_SCOPE / REVIEW_CHECKLIST / POSTCOMPACT / REPEAT advisory 等 pickNudge 消费口径的
 *     fence 时间点（回放里 pickNudge 按轮调用，等价生产注入时刻）；
 *   - 三指标终值：连续零新信息轮峰值 / 滑窗发现率（前半程 vs 后半程）/ v1 字面撞键累计。
 *  供 §九-1 预注册规则影子期回测定 K1/K2（健康语料零 STRONG 一票否决）。
 *
 *  用法：
 *   npx tsx --tsconfig src/core/tsconfig.json scripts/repeat-breaker-replay.ts <trace.jsonl> [--run <runId前8位>] [--cwd <工作区根>]
 *  不带 --run 时回放文件内全部 depth=0 的 run（按 runId 分组逐个输出）。
 *
 *  口径备注（诚实记录近似）：回放按 tool.execute.start 重建轮内 tool_calls——被审批拒绝/未执行的工具不产
 *  start 事件，不计入（与生产 noteToolCall 的「请求口径」有差：被拒的重复检索在回放里看不见）；压缩事件
 *  不回放（BARREN 链路不在本器验收范围）。round 边界时间戳取该轮最后一条 tool.execute.start 的 ts。
 */
import { readFileSync } from "fs";

type TraceEvent = {
    eventType: string;
    timestamp: string;
    payload?: { input?: string; output?: string };
    metadata?: { depth?: number; round?: number; runId?: string; toolName?: string };
};

// —— 参数 ——
const args = process.argv.slice(2);
const tracePath = args[0];
if (!tracePath) {
    console.error("用法：npx tsx --tsconfig src/core/tsconfig.json scripts/repeat-breaker-replay.ts <trace.jsonl> [--run <runId前8位>] [--cwd <工作区根>]");
    process.exit(1);
}
const runFilter = (() => { const i = args.indexOf("--run"); return i >= 0 ? args[i + 1] : null; })();
const cwdArg = (() => { const i = args.indexOf("--cwd"); return i >= 0 ? args[i + 1] : undefined; })();

// —— 装载真实调度器（与生产同源；appConfig.repeatBreaker 默认 dry，正好是 would_fire 语义）——
const { createNudgeScheduler, nudgeFenceOf } = await import("@/agent/agentNudges.ts");

const events: TraceEvent[] = readFileSync(tracePath, "utf-8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => { try { return JSON.parse(l) as TraceEvent; } catch { return null as never; } })
    .filter(Boolean);

// —— 按 runId 分组重建轮次结构 ——
type RunData = {
    runId: string;
    userText: string;
    rounds: Map<number, Array<{ name: string; args: any }>>;
    roundTs: Map<number, string>;   // 该轮最后一条 tool.execute.start 的 ts（轮边界近似）
    startTs: string;
};
const runs = new Map<string, RunData>();
for (const e of events) {
    const m = e.metadata ?? {};
    if ((m.depth ?? 0) !== 0 || !m.runId) continue;
    const rid = m.runId;
    if (e.eventType === "llm.request") {
        const r = runs.get(rid) ?? { runId: rid, userText: "", rounds: new Map(), roundTs: new Map(), startTs: e.timestamp };
        if (!r.userText) r.userText = String(e.payload?.input ?? "");
        runs.set(rid, r);
        continue;
    }
    if (e.eventType === "tool.execute.start" && m.toolName && typeof m.round === "number") {
        const r = runs.get(rid) ?? { runId: rid, userText: "", rounds: new Map(), roundTs: new Map(), startTs: e.timestamp };
        const calls = r.rounds.get(m.round) ?? [];
        let args: any = {};
        try { args = JSON.parse(e.payload?.output ?? "{}"); } catch { /* 坏行按空参 */ }
        calls.push({ name: m.toolName, args });
        r.rounds.set(m.round, calls);
        r.roundTs.set(m.round, e.timestamp);   // 同轮多工具按文件序覆盖 = 取最后一条
        runs.set(rid, r);
    }
}

const roundList = (r: RunData): number[] => [...r.rounds.keys()].sort((a, b) => a - b);

for (const r of runs.values()) {
    if (runFilter && !r.runId.startsWith(runFilter)) continue;
    const rounds = roundList(r);
    if (rounds.length === 0) continue;
    // ★ 与生产一致的调度器实例（dry 档 + 主循环 depth=0 口径；cwd 供相对路径归一进已见集合）
    const nudges = createNudgeScheduler({ firstPrompt: r.userText, cwd: cwdArg });
    const fired: Array<{ ts: string; round: number; fence: string; kind: string }> = [];
    for (const round of rounds) {
        // pickNudge（等价生产「下一轮消费 pending」的注入时刻）
        const consumed = nudges.pickNudge(round);
        if (consumed) {
            const ts = r.roundTs.get(round) ?? r.startTs;
            fired.push({ ts, round, fence: nudgeFenceOf(consumed.content), kind: "picked" });
        }
        // 轮内 tool_calls 回放（第三参=本轮用户输入，点名豁免同生产语义）
        const calls = r.rounds.get(round)!;
        nudges.noteToolCall(round, calls.map((c) => ({ function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } })), r.userText);
        // 轮边界判定（等价 runAgent barrenForceDue 之后的接线点）
        const ts = r.roundTs.get(round) ?? r.startTs;
        if (nudges.repeatStrongDue(round)) fired.push({ ts, round, fence: "REPEAT_STRONG", kind: "would_fire" });
        if (nudges.repeatForceDue(round)) fired.push({ ts, round, fence: "REPEAT_FORCE", kind: "would_fire" });
    }
    // 三指标可观测面：终值 streak + v1 撞键累计随输出（滑窗发现率臂已在 would_fire 判定内生效，
    // fired 列表即其观测结果；逐轮轨迹如需细看，临时改本脚本即可——回放器是一次性验收/回测工具）
    console.log(JSON.stringify({
        trace: tracePath.split(/[\\/]/).pop(),
        runId: r.runId.slice(0, 8),
        userPrompt: (r.userText || "").slice(0, 60),
        rounds: rounds.length,
        zeroInfoStreakAtEnd: nudges.repeatZeroInfoStreak(),
        v1Collisions: nudges.repeatV1Collisions(),
        fired,
    }, null, 0));
}
