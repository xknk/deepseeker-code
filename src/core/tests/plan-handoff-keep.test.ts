/**
 * @file tests/plan-handoff-keep.test.ts
 * @description 方案→实现交接保留（2026-12-29 调研阶段收敛治理补遗）：当前任务是「执行一份已批准方案」时，跨 run
 *  重建上下文对方案点名的文件各保留调研读到的最长一份工具结果，不折叠。钉死：
 *  - 触发面：本次 user 消息是批准方案 / 摘要槽任务锚里仍是批准方案（实现中途「继续」续跑的形态）；其它形态行为不变；
 *  - 选份：同文件多片只留最长一份；未点名文件照常折叠；会话里被写过的文件不留（内容以磁盘为准）；
 *  - 大文件例外：最长一片超单份帽时不再整个落空——最近读取优先带多片（每文件预算 PLAN_CITED_KEEP_PER_FILE_CHARS、
 *    同区间重复读取去重、与大伙共用总量帽）；最长一片在帽内的文件不因该规则多带；
 *  - 双帽：单份 PLAN_CITED_KEEP_PER_RESULT_CHARS / 总量 PLAN_CITED_KEEP_TOTAL_CHARS，按文件首次出现顺序占帽；
 *  - 点名路径抽取：须带路径分隔符；行号不进路径；markdown 转义括号与反斜杠归一；裸文件名不作依据；
 *  - 端到端 buildContextMessages：批准方案 run 保留、任务换掉后恢复折叠。
 * 沙盒：DEEPSEEKER_CODE_DATA_DIR 在动态 import 前就位（仓库惯例）；import 一律 @/ 别名。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "dsc-plan-keep-"));
process.env.DEEPSEEKER_CODE_DATA_DIR = SANDBOX;

const {
    decayOldToolResults, buildContextMessages, extractCitedPaths, pickHandoffCitedPaths, taskAnchorText,
    isApprovedPlanDirective, PLAN_CITED_KEEP_PER_RESULT_CHARS, PLAN_CITED_KEEP_PER_FILE_CHARS, PLAN_CITED_KEEP_TOTAL_CHARS,
} = await import("@/session/content.ts");
const { appendMessage } = await import("@/session/transcript.ts");
const { setRollingState } = await import("@/session/store.ts");
const { appConfig } = await import("@/config/index.ts");

const APPROVED = "（用户已批准以下方案，请严格按方案开始实现）：\n\n方案正文";

/** 一个对话单元：assistant(tool_calls) + 紧跟的 tool 结果。 */
const call = (id: string, name: string, args: unknown) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
const unit = (id: string, name: string, args: unknown, len: number): any[] => [
    { role: "assistant", content: null, tool_calls: [call(id, name, args)] },
    { role: "tool", tool_call_id: id, content: "x".repeat(len) },
];
/** 让前 N 个单元落在保留区之外：KEEP_RECENT_UNITS 个新单元垫在后面。 */
const withTail = (old: any[][]): any[] => {
    const msgs: any[] = [{ role: "user", content: "调研" }, ...old.flat()];
    for (let i = 0; i < appConfig.KEEP_RECENT_UNITS; i++) msgs.push(...unit(`tail${i}`, "read_file", { path: `docs/tail${i}.md` }, 300));
    return msgs;
};
const toolOf = (out: any[], id: string): any => out.find(m => m.role === "tool" && m.tool_call_id === id);
const isFolded = (m: any): boolean => typeof m?.content === "string" && m.content.includes("历史工具输出已折叠");

describe("decayOldToolResults 的方案点名文件保留", () => {
    const old = [
        ...unit("a1", "read_file", { path: "docs/api.md" }, 9000),      // 点名文件的完整读取（最长）
        ...unit("a2", "read_file", { path: "docs/api.md", start_line: 40 }, 4000),  // 同文件分片
        ...unit("b1", "read_file", { path: "docs/other.md" }, 9000),     // 未点名
        ...unit("c1", "run_command", { command: 'sed -n 300,470p src/router.ts' }, 3000),  // 点名、命令里的唯一文件
        ...unit("d1", "read_file", { path: "src/edited.ts" }, 9000),    // 点名但随后被写
    ];
    const cited = ["docs/api.md", "src/router.ts", "src/edited.ts"];

    it("不传保留参数：行为与改造前一致（全部折叠）", () => {
        const msgs = withTail(old);
        const out = decayOldToolResults(msgs);
        for (const id of ["a1", "a2", "b1", "c1", "d1"]) assert.ok(isFolded(toolOf(out, id)), `${id} 应被折叠`);
        assert.equal(toolOf(out, "a1").content.length, appConfig.BOUNDARY_TOOL_KEEP_CHARS + toolOf(out, "a1").content.slice(appConfig.BOUNDARY_TOOL_KEEP_CHARS).length, "折叠头 = BOUNDARY_TOOL_KEEP_CHARS + 提示");
        assert.equal(toolOf(out, "tail0").content, "x".repeat(300), "保留区不受影响");
    });

    it("点名文件只留最长的一份：完整读取原样保留、同文件分片与未点名文件照常折叠", () => {
        const out = decayOldToolResults(withTail(old), { citedPaths: ["docs/api.md", "src/router.ts"] });
        assert.equal(toolOf(out, "a1").content, "x".repeat(9000), "点名的 docs/api.md 最长一份原样保留");
        assert.ok(isFolded(toolOf(out, "a2")), "同文件的更短分片不保留");
        assert.ok(isFolded(toolOf(out, "b1")), "未点名文件照常折叠");
        assert.equal(toolOf(out, "c1").content, "x".repeat(3000), "run_command 里唯一的点名文件保留");
        assert.ok(isFolded(toolOf(out, "d1")), "未点名的 src/edited.ts（本次未列入）照常折叠");
    });

    it("会话里被写过的文件不留旧读取（内容以磁盘为准）", () => {
        const edited = [...old, [{ role: "assistant", content: null, tool_calls: [call("w1", "edit_file", { path: "src/edited.ts", old_str: "a", new_str: "b" })] }, { role: "tool", tool_call_id: "w1", content: "ok" }]];
        const out = decayOldToolResults(withTail(edited), { citedPaths: cited });
        assert.ok(isFolded(toolOf(out, "d1")), "被 edit_file 写过的 src/edited.ts 不保留旧读取");
        assert.equal(toolOf(out, "a1").content, "x".repeat(9000), "没被写过的点名文件不受影响");
    });

    it("双帽：单份超 PLAN_CITED_KEEP_PER_RESULT_CHARS 不留；总量超 PLAN_CITED_KEEP_TOTAL_CHARS 的后续文件不留（按首次出现顺序占帽）", () => {
        const per = PLAN_CITED_KEEP_PER_RESULT_CHARS, tot = PLAN_CITED_KEEP_TOTAL_CHARS;
        assert.ok(tot >= per * 3, "夹具前提：总量帽至少容得下三份");
        const size = per - 4000;                       // 单份不超帽
        const fit = Math.floor(tot / size);             // 总量帽容得下的份数
        const big: any[][] = [...unit("p1", "read_file", { path: "docs/too-big.md" }, per + 10)];
        const cited = ["docs/too-big.md"];
        for (let i = 1; i <= fit + 1; i++) { big.push(...unit(`f${i}`, "read_file", { path: `docs/f${i}.md` }, size)); cited.push(`docs/f${i}.md`); }
        const out = decayOldToolResults(withTail(big), { citedPaths: cited });
        assert.ok(isFolded(toolOf(out, "p1")), "单份超帽：整份走常规衰减");
        for (let i = 1; i <= fit; i++) assert.equal(toolOf(out, `f${i}`).content.length, size, `第 ${i} 份占帽（累计 ≤ 总量帽）`);
        assert.ok(isFolded(toolOf(out, `f${fit + 1}`)), "帽满后的文件不保留（按首次出现顺序）");
    });

    // —— 大文件例外（2026-12-29 第二次真实复测补）：最长一片超单份帽 → 不再整个落空 ——
    /** 最长一片超单份帽的大文件：夹具取自当次真实转录的形态（原型 html 分片读，方案引用 387-470 与 988-1161 行）。 */
    const bigFile = (): any[][] => [
        ...unit("h1", "read_file", { path: "原型/big.html", start_line: 1, end_line: 470 }, PLAN_CITED_KEEP_PER_RESULT_CHARS + 9000),  // 最长、超单份帽
        ...unit("h2", "read_file", { path: "原型/big.html", start_line: 470, end_line: 700 }, 18000),
        ...unit("h3", "read_file", { path: "原型/big.html", start_line: 385, end_line: 470 }, 4800),
        ...unit("h4", "read_file", { path: "原型/big.html", start_line: 985, end_line: 1168 }, 11000),
        ...unit("h5", "read_file", { path: "原型/big.html", start_line: 400, end_line: 470 }, 4000),
    ];

    it("大文件不落空：最长一片超单份帽时按最近读取优先带多片（每片 ≤ 单份帽、合计 ≤ 每文件预算、装不下即止）", () => {
        assert.ok(4000 + 11000 + 4800 <= PLAN_CITED_KEEP_PER_FILE_CHARS && 4000 + 11000 + 4800 + 18000 > PLAN_CITED_KEEP_PER_FILE_CHARS, "夹具前提：第三片带得下、第四片带不下");
        const out = decayOldToolResults(withTail(bigFile()), { citedPaths: ["原型/big.html"] });
        assert.ok(isFolded(toolOf(out, "h1")), "超单份帽的那一片仍带不进来");
        assert.equal(toolOf(out, "h5").content, "x".repeat(4000), "最近读的一片优先带");
        assert.equal(toolOf(out, "h4").content, "x".repeat(11000), "次近的一片接着带");
        assert.equal(toolOf(out, "h3").content, "x".repeat(4800), "第三片带得下：方案引用的两个行区间都有原文");
        assert.ok(isFolded(toolOf(out, "h2")), "再往前的一片装不下（每文件预算）：到此为止");
    });

    it("大文件只有一片且超帽（或各片都超帽）：无从回退，照常衰减", () => {
        const only: any[][] = [...unit("h1", "read_file", { path: "docs/huge.md" }, PLAN_CITED_KEEP_PER_RESULT_CHARS + 10)];
        const out = decayOldToolResults(withTail(only), { citedPaths: ["docs/huge.md"] });
        assert.ok(isFolded(toolOf(out, "h1")), "没有带得进来的一片");
    });

    it("大文件分片去重：同一行区间重复读取只带一次；无起止行的结果（命令里的唯一文件）照常按最近优先参与", () => {
        const dup: any[][] = [
            ...unit("h1", "read_file", { path: "docs/big.md", start_line: 1, end_line: 900 }, PLAN_CITED_KEEP_PER_RESULT_CHARS + 10),
            ...unit("h2", "read_file", { path: "docs/big.md", start_line: 120, end_line: 280 }, 4500),   // 较早的小区间
            ...unit("h3", "run_command", { command: "grep -n title docs/big.md" }, 2000),
            ...unit("h4", "read_file", { path: "docs/big.md", start_line: 100, end_line: 300 }, 5000),   // 较近、完整覆盖 h2 的区间
        ];
        const out = decayOldToolResults(withTail(dup), { citedPaths: ["docs/big.md"] });
        assert.equal(toolOf(out, "h4").content, "x".repeat(5000), "较近的大区间照带");
        assert.equal(toolOf(out, "h3").content, "x".repeat(2000), "命令结果没有行区间，不参与去重");
        assert.ok(isFolded(toolOf(out, "h2")), "被已选分片完整覆盖的重复读取不重复带");
        assert.ok(isFolded(toolOf(out, "h1")));
    });

    it("大文件分片计入总量帽：占帽后放不下的后续点名文件不留（按首次出现顺序）", () => {
        const tot = PLAN_CITED_KEEP_TOTAL_CHARS;
        const slices = 11000 + 4000;                 // 大文件带得下的两片
        const size = PLAN_CITED_KEEP_PER_RESULT_CHARS - 100;
        const n = Math.floor((tot - slices) / size) + 1;  // 不算大文件分片时全放得下、算了就多一个
        assert.ok(n * size <= tot, "夹具前提：没有大文件分片时这些文件全放得下");
        assert.ok((n - 1) * size + slices <= tot, "夹具前提：算了大文件分片仍放得下 n-1 份");
        const msgs: any[][] = [
            ...unit("h1", "read_file", { path: "docs/big.md", start_line: 1, end_line: 900 }, PLAN_CITED_KEEP_PER_RESULT_CHARS + 10),
            ...unit("h2", "read_file", { path: "docs/big.md", start_line: 985, end_line: 1168 }, 11000),
            ...unit("h3", "read_file", { path: "docs/big.md", start_line: 400, end_line: 470 }, 4000),
        ];
        const cited = ["docs/big.md"];
        for (let i = 1; i <= n; i++) { msgs.push(...unit(`f${i}`, "read_file", { path: `docs/f${i}.md` }, size)); cited.push(`docs/f${i}.md`); }
        const out = decayOldToolResults(withTail(msgs), { citedPaths: cited });
        assert.equal(toolOf(out, "h2").content.length, 11000, "大文件分片照带");
        assert.equal(toolOf(out, "h3").content.length, 4000);
        for (let i = 1; i < n; i++) assert.equal(toolOf(out, `f${i}`).content.length, size, `第 ${i} 份占帽`);
        assert.ok(isFolded(toolOf(out, `f${n}`)), "大文件分片占去的额度不重复发放：最后一份放不下");
    });

    it("最长一片在单份帽内的文件不因大文件规则多带：仍只留最长的一份", () => {
        const out = decayOldToolResults(withTail([
            ...unit("k1", "read_file", { path: "docs/mid.md", start_line: 1, end_line: 300 }, 9000),
            ...unit("k2", "read_file", { path: "docs/mid.md", start_line: 120, end_line: 280 }, 5000),
            ...unit("k3", "read_file", { path: "docs/mid.md", start_line: 400, end_line: 520 }, 6000),
        ]), { citedPaths: ["docs/mid.md"] });
        assert.equal(toolOf(out, "k1").content, "x".repeat(9000), "最长的一份原样保留");
        assert.ok(isFolded(toolOf(out, "k2")) && isFolded(toolOf(out, "k3")), "其余分片不因大文件规则多带");
    });
});

describe("点名路径抽取", () => {
    it("带目录的路径抽出并去重；行号不进路径；转义括号与反斜杠归一", () => {
        const text = [
            "参考 `src/views/a.vue:12-40` 与 `docs/接口文档.md`、`原型/用料申请\\(3\\).html`；",
            "再参考 src/views/a.vue（重复不算），以及 `D:\\code\\x\\y.ts` 和 `./rel/z.ts`。",
        ].join("");
        // Windows 绝对路径：盘符不进识别结果（`:` 不在路径字符集），后缀匹配仍成立
        assert.deepEqual(extractCitedPaths(text), ["src/views/a.vue", "docs/接口文档.md", "原型/用料申请(3).html", "/code/x/y.ts", "rel/z.ts"]);
    });

    it("裸文件名（无路径分隔符）不作依据；markdown 链接语法不混进路径", () => {
        assert.deepEqual(extractCitedPaths("看 index.vue 和 package.json"), [], "裸文件名指向不明");
        assert.deepEqual(extractCitedPaths("见 [说明](docs/guide.md) 与 README.md"), ["docs/guide.md"]);
        assert.deepEqual(extractCitedPaths(""), []);
    });
});

describe("触发面：当前任务是否为「执行一份已批准方案」", () => {
    const slotWithPlan = [
        "⟦DSC:TASK⟧ 用户指令原文（系统原样保留，压缩不改写）：",
        "- 此前一条：帮我加日报",
        "- 最近一条：（用户已批准以下方案，请严格按方案开始实现）：",
        "  方案：字段见 `docs/api.md`，参考 `src/views/a.vue`",
        "⟦DSC:ARCHIVE-INDEX⟧ 精确细节可用 recall 工具检索本会话全量历史；以下为归档实体索引（检索关键词线索）：",
        "docs/api.md",
        "⟦DSC:ARCHIVE-NOTES⟧",
        "## 目标",
    ].join("\n");
    const slotPlain = slotWithPlan.replace("- 最近一条：（用户已批准以下方案，请严格按方案开始实现）：\n  方案：字段见 `docs/api.md`，参考 `src/views/a.vue`", "- 最近一条：修一个 bug");

    it("isApprovedPlanDirective：只认两宿主拼法的批准前缀", () => {
        assert.equal(isApprovedPlanDirective(APPROVED), true);
        assert.equal(isApprovedPlanDirective("继续"), false);
        assert.equal(isApprovedDirectiveHalfWidth(), false, "半角括号不是宿主拼法");
        assert.equal(isApprovedPlanDirective(null), false);
    });
    const isApprovedDirectiveHalfWidth = (): boolean => isApprovedPlanDirective("(用户已批准以下方案，请严格按方案开始实现)：x");

    it("taskAnchorText：取任务锚里「最近一条」起的原文（含续行）", () => {
        const anchor = taskAnchorText(slotWithPlan);
        assert.ok(anchor.startsWith("（用户已批准以下方案，请严格按方案开始实现）："), anchor);
        assert.ok(anchor.includes("docs/api.md") && anchor.includes("src/views/a.vue"), "续行并入");
        assert.equal(taskAnchorText(slotWithPlan).includes("ARCHIVE-INDEX"), false, "到索引标记即止");
        assert.equal(taskAnchorText("SYSTEM_ROLLING_SUMMARY_SLOT"), "");
        assert.equal(taskAnchorText(""), "");
    });

    it("pickHandoffCitedPaths：本次消息是批准方案 / 任务锚里是批准方案（「继续」续跑）→ 取其路径；否则为空", () => {
        const user = (content: string) => ({ role: "user", content }) as any;
        assert.deepEqual(pickHandoffCitedPaths(user(`${APPROVED}：见 \`docs/from-msg.md\``), ""), ["docs/from-msg.md"]);
        assert.deepEqual(pickHandoffCitedPaths(user("继续"), slotWithPlan), ["docs/api.md", "src/views/a.vue"], "续跑形态从任务锚取");
        assert.deepEqual(pickHandoffCitedPaths(null, slotWithPlan), ["docs/api.md", "src/views/a.vue"]);
        assert.deepEqual(pickHandoffCitedPaths(user("修一个 bug"), slotPlain), [], "任务已换：不触发");
        assert.deepEqual(pickHandoffCitedPaths(user("继续"), ""), [], "无锚：不触发");
        assert.deepEqual(pickHandoffCitedPaths(user("继续"), slotPlain), [], "锚是普通指令：不触发");
    });
});

describe("端到端 buildContextMessages", () => {
    let seq = 0;
    const seed = async (): Promise<string> => {
        const s = `plankeep${++seq}`;
        await appendMessage({ sessionId: s, role: "user", content: "调研 X" } as any);
        await appendMessage({ sessionId: s, role: "assistant", content: null, tool_calls: [call("k1", "read_file", { path: "docs/api.md" }), call("k2", "read_file", { path: "docs/other.md" })] } as any);
        await appendMessage({ sessionId: s, role: "tool", tool_call_id: "k1", content: "A".repeat(6000) } as any);
        await appendMessage({ sessionId: s, role: "tool", tool_call_id: "k2", content: "B".repeat(6000) } as any);
        for (let i = 0; i < appConfig.KEEP_RECENT_UNITS; i++) {
            await appendMessage({ sessionId: s, role: "assistant", content: null, tool_calls: [call(`t${i}`, "read_file", { path: `docs/tail${i}.md` })] } as any);
            await appendMessage({ sessionId: s, role: "tool", tool_call_id: `t${i}`, content: "T".repeat(300) } as any);
        }
        await appendMessage({ sessionId: s, role: "assistant", content: "方案已提交" } as any);
        await setRollingState(s, { rollingSummary: "", archivedMessageCount: 0, consecutiveFailures: 0 });
        return s;
    };
    const user = (content: string): any => ({ role: "user", content });

    it("批准方案 run：点名文件的工具结果完整进入上下文，未点名的被折叠", async () => {
        const s = await seed();
        const msgs: any[] = await buildContextMessages(s, user(`${APPROVED}：字段见 \`docs/api.md\``), "SYS");
        assert.equal(msgs[0].role, "system"); assert.equal(msgs[1].role, "system", "摘要槽仍在 message[1]");
        assert.equal(toolOf(msgs, "k1").content, "A".repeat(6000), "点名的 docs/api.md 原样保留");
        assert.ok(isFolded(toolOf(msgs, "k2")), "未点名的 docs/other.md 折叠");
        assert.equal(msgs[msgs.length - 1].content.startsWith("（用户已批准以下方案"), true);
    });

    it("「继续」续跑且任务锚里仍是批准方案：照常保留；任务锚换成普通指令后恢复折叠", async () => {
        const s = await seed();
        const anchor = "⟦DSC:TASK⟧ 用户指令原文（系统原样保留，压缩不改写）：\n- 最近一条：（用户已批准以下方案，请严格按方案开始实现）：\n  方案：字段见 `docs/api.md`\n⟦DSC:ARCHIVE-INDEX⟧ 索引：\n⟦DSC:ARCHIVE-NOTES⟧\n## 目标";
        await setRollingState(s, { rollingSummary: anchor, archivedMessageCount: 0, consecutiveFailures: 0 });
        const kept: any[] = await buildContextMessages(s, user("继续"), "SYS");
        assert.equal(toolOf(kept, "k1").content, "A".repeat(6000), "续跑形态从任务锚取点名路径，保留");
        await setRollingState(s, { rollingSummary: anchor.replace("- 最近一条：（用户已批准以下方案，请严格按方案开始实现）：\n  方案：字段见 `docs/api.md`", "- 最近一条：修一个 bug"), archivedMessageCount: 0, consecutiveFailures: 0 });
        const dropped: any[] = await buildContextMessages(s, user("继续"), "SYS");
        assert.ok(isFolded(toolOf(dropped, "k1")), "任务已换：恢复折叠");
    });

    it("非批准方案的普通 run：与改造前一致（全部折叠）", async () => {
        const s = await seed();
        const msgs: any[] = await buildContextMessages(s, user("继续实现"), "SYS");
        assert.ok(isFolded(toolOf(msgs, "k1")) && isFolded(toolOf(msgs, "k2")));
    });
});
