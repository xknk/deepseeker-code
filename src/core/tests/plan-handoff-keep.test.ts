/**
 * @file tests/plan-handoff-keep.test.ts
 * @description 交接保留（session/content.ts「方案→实现交接保留」）守门。按通用规则钉边界，不绑具体任务：
 *  - 触发面一（任务仍是「执行一份已批准方案」）：本次消息是批准方案 / 方案之后只有简短跟进 / 活动消息都归档后任务锚里
 *    仍是它；之后来了成段的新指令才算任务换了；
 *  - 触发面二（不走计划模式的「先调研后放行」）：上一个 run 纯调研 + 本次是简短跟进，只带上一个 run 读过的文件；
 *  - 两个触发面都不成立、或总开关（appConfig.handoffKeep）关闭：衰减与改造前逐字节一致；
 *  - 带什么：触发面一只带方案点名的文件——留最完整的一份，大文件按片带（方案给了行区间的，覆盖这些区间的片优先，
 *    否则最近读过的优先）；触发面二只带上一个 run 读过的文件内容，最近读过的优先；读在写之前的旧内容不留；
 *    搜索 / 目录 / 命令结果不参与；
 *  - 带多少：随窗口走——总量 ≤ 窗口 token 数 ÷ 2 字符且 ≤ 绝对上限，单份 / 每文件 ≤ 总量 ÷ 4；放不下的跳过、不挡后面的；
 *  - 方案点名解析：路径须带分隔符；行区间的几种写法都认，归属最近的路径，句末即止；
 *  - 端到端 buildContextMessages：两个触发面、窗口参数、不触发的普通 run、总开关。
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
    decayOldToolResults, buildContextMessages, extractCitedPaths, extractPlanCitations, pickHandoffKeep, pickHandoffCitedPaths, taskAnchorText, taskAnchorTexts,
    isApprovedPlanDirective, planKeepBudget, FOLLOWUP_MAX_CHARS, INVESTIGATION_MIN_FILES,
    PLAN_CITED_KEEP_PER_RESULT_CHARS, PLAN_CITED_KEEP_PER_FILE_CHARS, PLAN_CITED_KEEP_TOTAL_CHARS, PLAN_RECENT_KEEP_TOTAL_CHARS,
} = await import("@/session/content.ts");
const { appendMessage, appendEvent } = await import("@/session/transcript.ts");
const { setRollingState } = await import("@/session/store.ts");
const { appConfig } = await import("@/config/index.ts");

const APPROVED = "（用户已批准以下方案，请严格按方案开始实现）：\n\n方案正文";
const PER = PLAN_CITED_KEEP_PER_RESULT_CHARS;

/** 一个对话单元：assistant(tool_calls) + 紧跟的 tool 结果。 */
const call = (id: string, name: string, args: unknown) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
const unit = (id: string, name: string, args: unknown, len: number): any[] => [
    { role: "assistant", content: null, tool_calls: [call(id, name, args)] },
    { role: "tool", tool_call_id: id, content: "x".repeat(len) },
];
/** 让前面的单元落在保留区之外：KEEP_RECENT_UNITS 个新单元垫在后面。 */
const withTail = (old: any[][]): any[] => {
    const msgs: any[] = [{ role: "user", content: "调研" }, ...old.flat()];
    for (let i = 0; i < appConfig.KEEP_RECENT_UNITS; i++) msgs.push(...unit(`tail${i}`, "read_file", { path: `docs/tail${i}.md` }, 300));
    return msgs;
};
const toolOf = (out: any[], id: string): any => out.find(m => m.role === "tool" && m.tool_call_id === id);
const isFolded = (m: any): boolean => typeof m?.content === "string" && m.content.includes("历史工具输出已折叠");
const user = (content: string): any => ({ role: "user", content });
/** 成段的新指令（达到「不算简短跟进」的长度）。 */
const NEW_TASK = "现在做另一件事，细节如下：" + "这一步要改哪里、为什么这么改。".repeat(12);

describe("额度随窗口走（planKeepBudget）", () => {
    it("总量 ≤ 窗口 token 数 ÷ 2 且 ≤ 绝对上限；单份 / 每文件 ≤ 总量 ÷ 4；未点名额度 ≤ 总量", () => {
        const huge = planKeepBudget(10_000_000);
        assert.deepEqual(huge, { total: PLAN_CITED_KEEP_TOTAL_CHARS, perFile: PLAN_CITED_KEEP_PER_FILE_CHARS, recent: PLAN_RECENT_KEEP_TOTAL_CHARS }, "窗口再大也不超过绝对上限");
        assert.deepEqual(planKeepBudget(250_000), { total: 125_000, perFile: 24_000, recent: 40_000 });
        assert.deepEqual(planKeepBudget(100_000), { total: 50_000, perFile: 12_500, recent: 40_000 }, "窗口减半：总量跟着减半");
        assert.deepEqual(planKeepBudget(64_000), { total: 32_000, perFile: 8_000, recent: 32_000 }, "很小的窗口：未点名额度也被总量压住");
    });

    it("窗口未知（未传 / 0 / 负数 / NaN）按全局缺省窗口算", () => {
        const fallback = planKeepBudget(appConfig.MAX_HISTORY_TOKENS);
        for (const w of [undefined, 0, -5, Number.NaN]) assert.deepEqual(planKeepBudget(w), fallback, `window=${String(w)}`);
        assert.ok(fallback.total > 0 && fallback.perFile > 0 && fallback.recent > 0);
    });

    it("同一批点名文件：窗口越小带得越少（总量额度决定份数，单份额度决定单片带不带得进来）", () => {
        const msgs: any[][] = ["a", "b", "c", "d", "e"].flatMap((n) => unit(n, "read_file", { path: `docs/${n}.md` }, 9000));
        const citedPaths = ["docs/a.md", "docs/b.md", "docs/c.md", "docs/d.md", "docs/e.md"];
        const wide = decayOldToolResults(withTail(msgs), { citedPaths, keepTotalChars: planKeepBudget(250_000).total });
        for (const n of ["a", "b", "c", "d", "e"]) assert.equal(toolOf(wide, n).content.length, 9000, `${n} 全带上`);
        const narrow = decayOldToolResults(withTail(msgs), { citedPaths, keepTotalChars: planKeepBudget(72_000).total });   // 总量 36000：恰好四份
        for (const n of ["a", "b", "c", "d"]) assert.equal(toolOf(narrow, n).content.length, 9000, `${n} 占帽`);
        assert.ok(isFolded(toolOf(narrow, "e")), "总量额度用完：第五份照常衰减");
        const tiny = decayOldToolResults(withTail(msgs), { citedPaths, keepTotalChars: planKeepBudget(64_000).total });      // 单份 8000：9000 的结果带不进来
        for (const n of ["a", "b", "c", "d", "e"]) assert.ok(isFolded(toolOf(tiny, n)), `${n} 超过小窗口的单份额度`);
    });
});

describe("方案点名解析（extractCitedPaths / extractPlanCitations）", () => {
    it("带目录的路径抽出并去重；行号不进路径；markdown 转义括号与反斜杠归一", () => {
        const text = [
            "参考 `src/views/a.vue:12-40` 与 `docs/接口文档.md`、`原型/用料申请\\(3\\).html`；",
            "再参考 src/views/a.vue（重复不算），以及 `D:\\code\\x\\y.ts` 和 `./rel/z.ts`。",
        ].join("");
        // Windows 绝对路径：盘符不进识别结果（`:` 不在路径字符集），后缀匹配仍成立
        assert.deepEqual(extractCitedPaths(text), ["src/views/a.vue", "docs/接口文档.md", "原型/用料申请(3).html", "/code/x/y.ts", "rel/z.ts"]);
        assert.deepEqual(extractPlanCitations(text).ranges, { "src/views/a.vue": [[12, 40]] }, "路径后紧跟的行号记为这个文件的行区间");
    });

    it("裸文件名（无路径分隔符）不作依据；markdown 链接语法不混进路径", () => {
        assert.deepEqual(extractCitedPaths("看 index.vue 和 package.json"), [], "裸文件名指向不明");
        assert.deepEqual(extractCitedPaths("见 [说明](docs/guide.md) 与 README.md"), ["docs/guide.md"]);
        assert.deepEqual(extractCitedPaths(""), []);
    });

    it("行区间的几种写法都认：L53-61 / L53 / lines 10 - 20 / 第 387-470 行 / 988-1161 行 / 紧跟路径的 :53-61", () => {
        const plan = [
            "改 `src/router/routes/sso.ts` L53-61 的拦截；`原型/big.html` 第 387-470 行（交互代码 988-1161 行）。",
            "参照 `src/api/pages/user.ts`:53-61，以及 `src/utils/day.ts` L53 与 `docs/a.md` lines 10 - 20 的说明",
        ].join("\n");
        const c = extractPlanCitations(plan);
        assert.deepEqual(c.paths, ["src/router/routes/sso.ts", "原型/big.html", "src/api/pages/user.ts", "src/utils/day.ts", "docs/a.md"]);
        assert.deepEqual(c.ranges, {
            "src/router/routes/sso.ts": [[53, 61]],
            "原型/big.html": [[387, 470], [988, 1161]],
            "src/api/pages/user.ts": [[53, 61]],
            "src/utils/day.ts": [[53, 53]],
            "docs/a.md": [[10, 20]],
        });
    });

    it("行区间只归它前面最近的路径；句末（。；换行）之后的数字不算；非法区间丢弃", () => {
        const c = extractPlanCitations([
            "`src/a.ts` 的写法。另一段里 2019-2024 年的数据另说",
            "`src/b.ts` 相关；第 100-200 行属于下一句",
            "`src/c.ts` L61-53、L0-10、L1-60000、第 3 项",
        ].join("\n"));
        assert.deepEqual(c.paths, ["src/a.ts", "src/b.ts", "src/c.ts"]);
        assert.deepEqual(c.ranges, { "src/c.ts": [[3, 3]] }, "a / b 的句末之后或之前没有自己的区间；终点小于起点、起点为 0、跨度离谱的都丢弃");
    });
});

    it("路径之后出现了别的文件名（不带目录的也算）：后面的行区间不再归前一个路径", () => {
        const c = extractPlanCitations("权限按 menuCode 过滤（`src/store/modules/permission.ts` L121-152）——先例：`sso.ts` L430-435 的注释。");
        assert.deepEqual(c.paths, ["src/store/modules/permission.ts"], "裸文件名仍不作保留依据");
        assert.deepEqual(c.ranges, { "src/store/modules/permission.ts": [[121, 152]] }, "430-435 是 sso.ts 的，不记到前一个路径头上");
    });

describe("decayOldToolResults：点名文件保留", () => {
    const old = [
        ...unit("a1", "read_file", { path: "docs/api.md" }, 9000),      // 点名文件的完整读取（最长）
        ...unit("a2", "read_file", { path: "docs/api.md", start_line: 40 }, 4000),  // 同文件分片
        ...unit("c1", "run_command", { command: 'sed -n 300,470p src/router.ts' }, 3000),  // 点名、命令里的唯一文件
        ...unit("d1", "read_file", { path: "src/edited.ts" }, 9000),    // 随后被写
    ];

    it("不传保留参数：行为与改造前一致（全部折叠）", () => {
        const out = decayOldToolResults(withTail(old));
        for (const id of ["a1", "a2", "c1", "d1"]) assert.ok(isFolded(toolOf(out, id)), `${id} 应被折叠`);
        assert.equal(toolOf(out, "a1").content.length, appConfig.BOUNDARY_TOOL_KEEP_CHARS + toolOf(out, "a1").content.slice(appConfig.BOUNDARY_TOOL_KEEP_CHARS).length, "折叠头 = BOUNDARY_TOOL_KEEP_CHARS + 提示");
        assert.equal(toolOf(out, "tail0").content, "x".repeat(300), "保留区不受影响");
    });

    it("点名文件只留最长的一份：完整读取原样保留、同文件分片照常折叠；点名路径与读取路径互为后缀即算命中", () => {
        const out = decayOldToolResults(withTail(old), { citedPaths: ["docs/api.md", "src/router.ts"] });
        assert.equal(toolOf(out, "a1").content, "x".repeat(9000), "点名的 docs/api.md 最长一份原样保留");
        assert.ok(isFolded(toolOf(out, "a2")), "同文件的更短分片不保留");
        assert.equal(toolOf(out, "c1").content, "x".repeat(3000), "run_command 里唯一的点名文件保留");
        const short = decayOldToolResults(withTail(old), { citedPaths: ["api.md", "router.ts"] });
        assert.equal(toolOf(short, "a1").content, "x".repeat(9000), "方案写了省掉目录的短路径：后缀命中");
    });

    it("会话里被写过的文件不留旧读取（内容以磁盘为准）", () => {
        const edited = [...old, [{ role: "assistant", content: null, tool_calls: [call("w1", "edit_file", { path: "src/edited.ts", old_str: "a", new_str: "b" })] }, { role: "tool", tool_call_id: "w1", content: "ok" }]];
        const out = decayOldToolResults(withTail(edited), { citedPaths: ["docs/api.md", "src/edited.ts"] });
        assert.ok(isFolded(toolOf(out, "d1")), "被 edit_file 写过的 src/edited.ts 不保留旧读取");
        assert.equal(toolOf(out, "a1").content, "x".repeat(9000), "没被写过的点名文件不受影响");
    });

    it("单份上限与总量额度：超单份上限的整份不留；总量额度用完后的后续文件不留（按文件首次出现顺序）", () => {
        const tot = 100_000;                         // 显式给额度，不依赖缺省窗口
        const size = PER - 4000;                      // 单份不超上限
        const fit = Math.floor(tot / size);           // 总额度容得下的份数
        const msgs: any[][] = [...unit("p1", "read_file", { path: "docs/too-big.md" }, PER + 10)];
        const citedPaths = ["docs/too-big.md"];
        for (let i = 1; i <= fit + 1; i++) { msgs.push(...unit(`f${i}`, "read_file", { path: `docs/f${i}.md` }, size)); citedPaths.push(`docs/f${i}.md`); }
        const out = decayOldToolResults(withTail(msgs), { citedPaths, keepTotalChars: tot });
        assert.ok(isFolded(toolOf(out, "p1")), "单份超上限：整份走常规衰减");
        for (let i = 1; i <= fit; i++) assert.equal(toolOf(out, `f${i}`).content.length, size, `第 ${i} 份占额度`);
        assert.ok(isFolded(toolOf(out, `f${fit + 1}`)), "额度用完后的文件不保留");
    });
});

describe("大文件按片带（最长的一片都超过单份上限）", () => {
    /** 一个只能分片读的大文件：h1 整读（超上限）、h2 较早读的区间片、h3 较晚读的大区间片、h4/h5 最近读的两片。 */
    const bigFile = (): any[][] => [
        ...unit("h1", "read_file", { path: "原型/big.html", start_line: 1, end_line: 900 }, PER + 10),
        ...unit("h2", "read_file", { path: "原型/big.html", start_line: 985, end_line: 1168 }, 11000),
        ...unit("h3", "read_file", { path: "原型/big.html", start_line: 470, end_line: 700 }, 18000),
        ...unit("h4", "read_file", { path: "原型/big.html", start_line: 385, end_line: 470 }, 4800),
        ...unit("h5", "read_file", { path: "原型/big.html", start_line: 400, end_line: 470 }, 4000),
    ];

    it("方案没给行区间：最近读过的片段优先（被别的片段完整包含的重读不单独占位），带够每文件预算为止；不再整个落空", () => {
        // 夹具里 h5 [400,470] 被 h4 [385,470] 完整包含：由 h4 代表；余量按最近优先补 h3（4800 + 18000 ≤ 每文件预算）
        const out = decayOldToolResults(withTail(bigFile()), { citedPaths: ["原型/big.html"] });
        assert.ok(isFolded(toolOf(out, "h1")), "超单份上限的那一片仍带不进来");
        assert.equal(toolOf(out, "h4").content, "x".repeat(4800), "最近读的片段先带");
        assert.equal(toolOf(out, "h3").content, "x".repeat(18000), "余量接着带次近的片段");
        assert.ok(isFolded(toolOf(out, "h5")) && isFolded(toolOf(out, "h2")), "被 h4 包含的重读不单独占位；预算装不下的片段不带");
    });

    it("方案给了行区间：覆盖这些区间的片优先（哪怕读得早）；没有任何读取覆盖时退回最近优先", () => {
        const tot = planKeepBudget(100_000).total;                         // 每文件预算 12500：带了一片就带不下第二片
        const opts = (citedRanges?: Record<string, [number, number][]>): any => ({ citedPaths: ["原型/big.html"], keepTotalChars: tot, citedRanges });
        const plain = decayOldToolResults(withTail(bigFile()), opts());
        assert.equal(toolOf(plain, "h4").content, "x".repeat(4800), "没给区间：最近读的片段先带（h5 被 h4 包含，不单独占位）");
        assert.ok(isFolded(toolOf(plain, "h2")) && isFolded(toolOf(plain, "h5")), "没给区间：较早读的片段轮不到");
        const ranged = decayOldToolResults(withTail(bigFile()), opts({ "原型/big.html": [[988, 1161]] }));
        assert.equal(toolOf(ranged, "h2").content, "x".repeat(11000), "覆盖方案点名区间的片先带（读得早也先带）");
        assert.ok(isFolded(toolOf(ranged, "h4")) && isFolded(toolOf(ranged, "h5")), "额度被点名区间的片占去：其余的不带");
        const uncovered = decayOldToolResults(withTail(bigFile()), opts({ "原型/big.html": [[2000, 2100]] }));
        for (const id of ["h1", "h2", "h3", "h4", "h5"]) assert.equal(toolOf(uncovered, id).content, toolOf(plain, id).content, `${id}：与没给区间时一致`);
    });

    it("小窗口：每文件预算跟着总量收紧，带不进来的片不带", () => {
        const out = decayOldToolResults(withTail(bigFile()), { citedPaths: ["原型/big.html"], citedRanges: { "原型/big.html": [[988, 1161]] }, keepTotalChars: planKeepBudget(100_000).total });
        assert.equal(toolOf(out, "h2").content.length, 11000, "单份额度 12500：11000 的片带得进来");
        assert.ok(isFolded(toolOf(out, "h3")) && isFolded(toolOf(out, "h4")) && isFolded(toolOf(out, "h5")), "额度不够其余的不带");
    });

    it("只有一片且超上限（或各片都超上限）：无从回退，照常衰减", () => {
        const only: any[][] = [...unit("h1", "read_file", { path: "docs/huge.md" }, PER + 10)];
        assert.ok(isFolded(toolOf(decayOldToolResults(withTail(only), { citedPaths: ["docs/huge.md"] }), "h1")));
    });

    it("同一行区间重复读取只带一次；无起止行的结果（命令里的唯一文件）照常按最近优先参与", () => {
        const dup: any[][] = [
            ...unit("h1", "read_file", { path: "docs/big.md", start_line: 1, end_line: 900 }, PER + 10),
            ...unit("h2", "read_file", { path: "docs/big.md", start_line: 120, end_line: 280 }, 4500),   // 较早的小区间
            ...unit("h3", "run_command", { command: "grep -n title docs/big.md" }, 2000),
            ...unit("h4", "read_file", { path: "docs/big.md", start_line: 100, end_line: 300 }, 5000),   // 较近、完整覆盖 h2 的区间
        ];
        const out = decayOldToolResults(withTail(dup), { citedPaths: ["docs/big.md"] });
        assert.equal(toolOf(out, "h4").content, "x".repeat(5000), "较近的大区间照带");
        assert.equal(toolOf(out, "h3").content, "x".repeat(2000), "命令结果没有行区间，不参与去重");
        assert.ok(isFolded(toolOf(out, "h2")), "被已选分片完整覆盖的重复读取不重复带");
    });

    it("大文件的片计入总量额度：占额度后放不下的后续点名文件不留", () => {
        const tot = 100_000, slices = 11000 + 4000, size = PER - 100;
        const n = Math.floor((tot - slices) / size) + 1;   // 不算大文件的片时全放得下、算了就多一个
        assert.ok(n * size <= tot && (n - 1) * size + slices <= tot, "夹具前提");
        const msgs: any[][] = [
            ...unit("h1", "read_file", { path: "docs/big.md", start_line: 1, end_line: 900 }, PER + 10),
            ...unit("h2", "read_file", { path: "docs/big.md", start_line: 985, end_line: 1168 }, 11000),
            ...unit("h3", "read_file", { path: "docs/big.md", start_line: 400, end_line: 470 }, 4000),
        ];
        const citedPaths = ["docs/big.md"];
        for (let i = 1; i <= n; i++) { msgs.push(...unit(`f${i}`, "read_file", { path: `docs/f${i}.md` }, size)); citedPaths.push(`docs/f${i}.md`); }
        const out = decayOldToolResults(withTail(msgs), { citedPaths, keepTotalChars: tot });
        assert.equal(toolOf(out, "h2").content.length, 11000); assert.equal(toolOf(out, "h3").content.length, 4000);
        for (let i = 1; i < n; i++) assert.equal(toolOf(out, `f${i}`).content.length, size, `第 ${i} 份占额度`);
        assert.ok(isFolded(toolOf(out, `f${n}`)), "大文件的片占去的额度不重复发放");
    });

    it("整份读过的文件带最近一次整份；同文件其余读取（更早的整份、分片）照常衰减", () => {
        const out = decayOldToolResults(withTail([
            ...unit("w1", "read_file", { path: "docs/api.md" }, 9000),
            ...unit("s1", "read_file", { path: "docs/api.md", start_line: 120, end_line: 280 }, 5000),
            ...unit("w2", "read_file", { path: "docs/api.md" }, 9500),
        ]), { citedPaths: ["docs/api.md"] });
        assert.equal(toolOf(out, "w2").content, "x".repeat(9500), "最近一次整份");
        assert.ok(isFolded(toolOf(out, "w1")) && isFolded(toolOf(out, "s1")));
    });

    it("只读过片段的文件（从没整份读过）：各片段都带；被另一片段完整包含的重复读取不单独占位；预算不够时最近读过的优先", () => {
        const frags = [
            ...unit("k1", "read_file", { path: "docs/mid.md", start_line: 1, end_line: 300 }, 9000),
            ...unit("k2", "read_file", { path: "docs/mid.md", start_line: 120, end_line: 280 }, 5000),     // 被 k1 完整包含
            ...unit("k3", "read_file", { path: "docs/mid.md", start_line: 400, end_line: 520 }, 6000),
            ...unit("k4", "read_file", { path: "docs/mid.md", start_line: 600, end_line: 720 }, 8000),
        ];
        const out = decayOldToolResults(withTail(frags), { citedPaths: ["docs/mid.md"] });
        for (const [id, len] of [["k1", 9000], ["k3", 6000], ["k4", 8000]] as [string, number][]) assert.equal(toolOf(out, id).content.length, len, `${id} 带上（合计 23000 ≤ 每文件预算 24000）`);
        assert.ok(isFolded(toolOf(out, "k2")), "被另一片段完整包含的重复读取不单独占位");
        const tight = decayOldToolResults(withTail(frags), { citedPaths: ["docs/mid.md"], keepTotalChars: 40_000 });   // 每文件预算 10000
        assert.equal(toolOf(tight, "k4").content.length, 8000, "预算不够：最近读过的片段优先");
        assert.ok(isFolded(toolOf(tight, "k1")) && isFolded(toolOf(tight, "k2")) && isFolded(toolOf(tight, "k3")), "其余片段带不下");
    });

    it("用 shell 命令分片读的文件（结果没有行区间）：方案给了行区间也按片带，不只带最长的一片", () => {
        const sed = (id: string, lines: string, len: number): any[] => unit(id, "run_command", { command: `sed -n ${lines}p 原型/big.html` }, len);
        // 读取先后：c3（最早）→ c1 → c2（最近）。只带最长一片的话带的是 c3，方案引用的两个区间都落空
        const msgs: any[][] = [...sed("c3", "470,700", 18000), ...sed("c1", "387,470", 4800), ...sed("c2", "988,1161", 11000)];
        const out = decayOldToolResults(withTail(msgs), { citedPaths: ["原型/big.html"], citedRanges: { "原型/big.html": [[387, 470], [988, 1161]] } });
        assert.equal(toolOf(out, "c2").content.length, 11000, "最近读的片段先带");
        assert.equal(toolOf(out, "c1").content.length, 4800, "方案引用的另一段也带上");
        assert.ok(isFolded(toolOf(out, "c3")), "每文件预算装不下的大片段不带");
    });
});

    /** 一份带行号的整份读取结果：首行文件头 + 每行「行号: 内容」。 */
    const numbered = (lines: number, width = 60): string => ["[File: D:\\proj\\原型\\big.html | Lines 1-" + lines + "]",
        ...Array.from({ length: lines }, (_, i) => String(i + 1).padStart(6) + ": " + "y".repeat(width))].join("\n");

    it("整份读取超过单份上限、方案给了行区间：从那次整份读取里按行区间截摘录带过去（不读磁盘，就是模型当时看到的内容）", () => {
        assert.ok(numbered(2000).length > PER, "夹具前提：整份超过单份上限");
        const msgs: any[][] = [[{ role: "assistant", content: null, tool_calls: [call("w1", "read_file", { path: "D:\\proj\\原型\\big.html" })] }, { role: "tool", tool_call_id: "w1", content: numbered(2000) }]];
        const out = decayOldToolResults(withTail(msgs), { citedPaths: ["原型/big.html"], citedRanges: { "原型/big.html": [[1500, 1510], [1990, 2000]] } });
        const kept = toolOf(out, "w1").content;
        assert.ok(!isFolded(toolOf(out, "w1")) && kept.length < PER, "换成摘录：远小于整份");
        assert.ok(kept.startsWith("[File: D:\\proj\\原型\\big.html | Lines 1-2000]"), "保留文件头");
        assert.ok(kept.includes("系统摘录：方案点名的行区间 1500-1510、1990-2000，共 22 行"), "注明是摘录与范围（两个闭区间各 11 行）");
        for (const n of [1500, 1510, 1990, 2000]) assert.ok(kept.includes("\n" + String(n).padStart(6) + ": "), `第 ${n} 行在`);
        for (const n of [1, 1499, 1511, 1989]) assert.ok(!kept.includes("\n" + String(n).padStart(6) + ": "), `第 ${n} 行不在`);
    });

    it("整份太大但方案没给行区间、或结果不是带行号的格式：无从截摘录，照常衰减", () => {
        const plain: any[][] = [[{ role: "assistant", content: null, tool_calls: [call("w1", "read_file", { path: "docs/big.md" })] }, { role: "tool", tool_call_id: "w1", content: numbered(2000) }]];
        assert.ok(isFolded(toolOf(decayOldToolResults(withTail(plain), { citedPaths: ["docs/big.md"] }), "w1")), "没给行区间");
        const unnumbered: any[][] = [[{ role: "assistant", content: null, tool_calls: [call("w2", "read_file", { path: "docs/raw.md" })] }, { role: "tool", tool_call_id: "w2", content: "z".repeat(PER + 10) }]];
        assert.ok(isFolded(toolOf(decayOldToolResults(withTail(unnumbered), { citedPaths: ["docs/raw.md"], citedRanges: { "docs/raw.md": [[1, 10]] } }), "w2")), "截不出行号");
    });

    it("同一文件的几种路径写法（绝对 / 相对）按方案里的写法归并：共用一份每文件预算", () => {
        const out = decayOldToolResults(withTail([
            ...unit("p1", "read_file", { path: "D:\\proj\\docs\\api.md", start_line: 1, end_line: 100 }, 9000),
            ...unit("p2", "read_file", { path: "docs/api.md", start_line: 200, end_line: 300 }, 9000),
            ...unit("p3", "read_file", { path: "docs/api.md", start_line: 400, end_line: 500 }, 9000),
        ]), { citedPaths: ["docs/api.md"] });
        assert.equal(toolOf(out, "p3").content.length, 9000); assert.equal(toolOf(out, "p2").content.length, 9000, "最近的两片先占额度");
        assert.ok(isFolded(toolOf(out, "p1")), "换了一种路径写法也是同一个文件：第三片超出每文件预算，不带");
    });

    it("读在写之前就算过期，写入与读取的路径写法不同也算", () => {
        const out = decayOldToolResults(withTail([
            ...unit("r1", "read_file", { path: "D:\\proj\\src\\a.ts" }, 9000),
            [{ role: "assistant", content: null, tool_calls: [call("w1", "edit_file", { path: "src/a.ts", old_str: "a", new_str: "b" })] }, { role: "tool", tool_call_id: "w1", content: "ok" }],
        ]), { citedPaths: ["src/a.ts"] });
        assert.ok(isFolded(toolOf(out, "r1")), "用绝对路径读、用相对路径写：那次读取已过期");
    });

describe("触发面二带什么：上一个 run 读过的文件内容", () => {
    const allIds = (msgs: any[][]): Set<string> => new Set(msgs.flat().filter((m) => m.role === "tool").map((m) => m.tool_call_id));

    it("最近读过的文件优先，受触发面二额度约束；不超过折叠阈值的短结果不占额度", () => {
        const n = Math.floor(PLAN_RECENT_KEEP_TOTAL_CHARS / 9000) + 1;   // 恰好放得下 n-1 个 9000 字的文件
        assert.ok((n - 1) * 9000 <= PLAN_RECENT_KEEP_TOTAL_CHARS && n * 9000 > PLAN_RECENT_KEEP_TOTAL_CHARS, "夹具前提");
        const msgs: any[][] = [...unit("tiny", "read_file", { path: "src/tiny.ts" }, 300)];
        for (let i = 1; i <= n; i++) msgs.push(...unit(`r${i}`, "read_file", { path: `src/m${i}.ts` }, 9000));
        const out = decayOldToolResults(withTail(msgs), { restrictTo: allIds(msgs), keepTotalChars: planKeepBudget(250_000).total });
        assert.equal(toolOf(out, "tiny").content, "x".repeat(300), "不超过折叠阈值的短结果本就不折叠");
        for (let i = 2; i <= n; i++) assert.equal(toolOf(out, `r${i}`).content, "x".repeat(9000), `最近读过的第 ${i} 个文件保留`);
        assert.ok(isFolded(toolOf(out, "r1")), "额度用完后最早的读取不保留");
    });

    it("只认文件内容读取：搜索 / 目录 / 命令结果不参与；读在写之前的旧内容不留", () => {
        const msgs: any[][] = [
            ...unit("s1", "search_grep", { path: "src/uncited.ts", query: "foo" }, 9000),
            ...unit("g1", "glob", { pattern: "src/**/*.ts" }, 9000),
            ...unit("c1", "run_command", { command: "cat src/uncited.ts" }, 9000),
            ...unit("w0", "read_file", { path: "src/edited.ts" }, 9000),
            [{ role: "assistant", content: null, tool_calls: [call("w1", "edit_file", { path: "src/edited.ts", old_str: "a", new_str: "b" })] }, { role: "tool", tool_call_id: "w1", content: "ok" }],
        ];
        const out = decayOldToolResults(withTail(msgs), { restrictTo: allIds(msgs) });
        for (const id of ["s1", "g1", "c1", "w0"]) assert.ok(isFolded(toolOf(out, id)), `${id} 不参与`);
    });

    it("只带上一个 run 的读取（restrictTo）：更早 run 读过的文件不带", () => {
        const msgs: any[][] = [
            ...unit("old1", "read_file", { path: "src/old.ts" }, 9000),
            ...unit("prev1", "read_file", { path: "src/prev.ts" }, 9000),
            ...unit("prev2", "read_file", { path: "src/prev2.ts" }, 9000),
        ];
        const out = decayOldToolResults(withTail(msgs), { restrictTo: new Set(["prev1", "prev2"]) });
        assert.equal(toolOf(out, "prev1").content.length, 9000); assert.equal(toolOf(out, "prev2").content.length, 9000);
        assert.ok(isFolded(toolOf(out, "old1")), "不在上一个 run 里的读取照常折叠");
    });

    it("触发面一不带方案没点名的文件：只认方案点名", () => {
        const msgs: any[][] = [...unit("a1", "read_file", { path: "docs/api.md" }, 9000), ...unit("b1", "read_file", { path: "docs/other.md" }, 9000)];
        const out = decayOldToolResults(withTail(msgs), { citedPaths: ["docs/api.md"] });
        assert.equal(toolOf(out, "a1").content.length, 9000);
        assert.ok(isFolded(toolOf(out, "b1")), "方案没点名的文件照常折叠");
        const empty = decayOldToolResults(withTail(msgs), { planFace: true });
        assert.ok(isFolded(toolOf(empty, "a1")) && isFolded(toolOf(empty, "b1")), "方案没点名任何路径：什么都不带");
    });

    it("读在写之前的内容不留（以磁盘为准）；写完之后重读到的现行内容可以带", () => {
        const edit = [{ role: "assistant", content: null, tool_calls: [call("w1", "edit_file", { path: "src/x.ts", old_str: "a", new_str: "b" })] }, { role: "tool", tool_call_id: "w1", content: "ok" }];
        const msgs: any[][] = [...unit("x1", "read_file", { path: "src/x.ts" }, 9000), ...edit, ...unit("x2", "read_file", { path: "src/x.ts" }, 9500)];
        const out = decayOldToolResults(withTail(msgs), { citedPaths: ["src/x.ts"] });
        assert.ok(isFolded(toolOf(out, "x1")), "写之前的读取已过期");
        assert.equal(toolOf(out, "x2").content.length, 9500, "写之后的重读是现行内容");
        const onlyOld = decayOldToolResults(withTail([...unit("y1", "read_file", { path: "src/y.ts" }, 9000), ...edit.map((m) => ({ ...m, tool_calls: m.tool_calls?.map((c) => ({ ...c, function: { ...c.function, arguments: JSON.stringify({ path: "src/y.ts", old_str: "a", new_str: "b" }) } })) }))]), { citedPaths: ["src/y.ts"] });
        assert.ok(isFolded(toolOf(onlyOld, "y1")), "文件之后被写过：它写之前的唯一一次读取不留");
    });

    it("放不下的大文件不挡后面的：跳过它继续按顺序占额度", () => {
        const msgs: any[][] = [...unit("big", "read_file", { path: "docs/big.md" }, 20000), ...unit("s1", "read_file", { path: "docs/s1.md" }, 6000), ...unit("s2", "read_file", { path: "docs/s2.md" }, 6000)];
        const citedPaths = ["docs/big.md", "docs/s1.md", "docs/s2.md"];
        const out = decayOldToolResults(withTail(msgs), { citedPaths, keepTotalChars: 30_000 });   // 单份额度 7500：20000 的带不进来
        assert.ok(isFolded(toolOf(out, "big")));
        assert.equal(toolOf(out, "s1").content.length, 6000); assert.equal(toolOf(out, "s2").content.length, 6000);
    });

    it("总开关关闭：两个触发面都不保留，衰减回到改造前", () => {
        const saved = appConfig.handoffKeep;
        appConfig.handoffKeep = false;
        try {
            const msgs: any[][] = [...unit("a1", "read_file", { path: "docs/api.md" }, 9000), ...unit("b1", "read_file", { path: "docs/other.md" }, 9000)];
            const out = decayOldToolResults(withTail(msgs), { citedPaths: ["docs/api.md"] });
            assert.ok(isFolded(toolOf(out, "a1")) && isFolded(toolOf(out, "b1")));
            assert.ok(isFolded(toolOf(decayOldToolResults(withTail(msgs), { restrictTo: allIds(msgs) }), "a1")));
        } finally { appConfig.handoffKeep = saved; }
    });
});

describe("触发面一：任务仍是「执行一份已批准方案」", () => {
    const planMsg = user(`${APPROVED}：字段见 \`docs/api.md\``);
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
        assert.equal(isApprovedPlanDirective("(用户已批准以下方案，请严格按方案开始实现)：x"), false, "半角括号不是宿主拼法");
        assert.equal(isApprovedPlanDirective(null), false);
    });

    it("taskAnchorText：取任务锚里「最近一条」起的原文（含续行）", () => {
        const anchor = taskAnchorText(slotWithPlan);
        assert.ok(anchor.startsWith("（用户已批准以下方案，请严格按方案开始实现）："), anchor);
        assert.ok(anchor.includes("docs/api.md") && anchor.includes("src/views/a.vue"), "续行并入");
        assert.equal(anchor.includes("ARCHIVE-INDEX"), false, "到索引标记即止");
        assert.equal(taskAnchorText("SYSTEM_ROLLING_SUMMARY_SLOT"), "");
        assert.equal(taskAnchorText(""), "");
    });

    it("taskAnchorTexts：条目按新 → 旧给出，续行并入所属条目", () => {
        const texts = taskAnchorTexts(slotWithPlan);
        assert.equal(texts.length, 2);
        assert.ok(texts[0].startsWith("（用户已批准以下方案") && texts[0].includes("src/views/a.vue"), "最近一条在前、续行并入");
        assert.equal(texts[1].trim(), "帮我加日报");
        assert.deepEqual(taskAnchorTexts(""), []); assert.deepEqual(taskAnchorTexts("SYSTEM_ROLLING_SUMMARY_SLOT"), []);
    });

    it("本次消息是批准方案 / 活动消息都归档后任务锚里仍是它：取方案点名的路径", () => {
        assert.deepEqual(pickHandoffCitedPaths(user(`${APPROVED}：见 \`docs/from-msg.md\``), ""), ["docs/from-msg.md"]);
        assert.deepEqual(pickHandoffCitedPaths(user("继续"), slotWithPlan), ["docs/api.md", "src/views/a.vue"], "续跑形态从任务锚取");
        assert.deepEqual(pickHandoffCitedPaths(null, slotWithPlan), ["docs/api.md", "src/views/a.vue"]);
    });

    it("方案之后只有简短跟进（继续 / 干完了？ / 小改动）：任务框架没换，从活动历史里找回方案", () => {
        for (const follow of ["继续", "继续啊", "干完了？", "第 3 步先别做，先把前两步做完"]) {
            assert.deepEqual(pickHandoffCitedPaths(user(follow), "", [user("看看怎么加报表"), planMsg, user("继续啊")]), ["docs/api.md"], follow);
        }
        assert.deepEqual(pickHandoffCitedPaths(user("继续"), "", [planMsg, user("（系统注入：用户上传了一张图片）")]), ["docs/api.md"], "系统注入的 user 消息不算指令");
        const slotNudged = slotWithPlan.replace("- 最近一条：（用户已批准以下方案，请严格按方案开始实现）：\n  方案：字段见 `docs/api.md`，参考 `src/views/a.vue`", "- 最近一条：干完了？\n- 此前一条：（用户已批准以下方案，请严格按方案开始实现）：\n  方案：字段见 `docs/api.md`");
        assert.deepEqual(pickHandoffCitedPaths(user("继续"), slotNudged, []), ["docs/api.md"], "任务锚里方案之后是一条简短跟进：仍认定是执行这份方案");
    });

    it("方案之后来了成段的新指令：任务已换，不再保留（活动历史里的新指令优先于任务锚里的旧方案）", () => {
        assert.ok(NEW_TASK.length >= FOLLOWUP_MAX_CHARS, "夹具前提：算成段的新指令");
        assert.deepEqual(pickHandoffCitedPaths(user("继续"), "", [planMsg, user(NEW_TASK)]), []);
        assert.deepEqual(pickHandoffCitedPaths(user("继续"), slotWithPlan, [planMsg, user(NEW_TASK)]), []);
        const slotChanged = ["⟦DSC:TASK⟧ 用户指令原文：", "- 此前一条：（用户已批准以下方案，请严格按方案开始实现）：", "  方案：字段见 `docs/api.md`", `- 最近一条：${NEW_TASK}`, "⟦DSC:ARCHIVE-INDEX⟧"].join("\n");
        assert.deepEqual(pickHandoffCitedPaths(user("继续"), slotChanged, []), [], "任务锚里方案之后是成段的新指令：不触发");
    });

    it("任务锚是普通指令、或根本没有方案：不触发", () => {
        assert.deepEqual(pickHandoffCitedPaths(user("修一个 bug"), slotPlain), []);
        assert.deepEqual(pickHandoffCitedPaths(user("继续"), ""), []);
        assert.deepEqual(pickHandoffCitedPaths(user("继续"), slotPlain), []);
        assert.deepEqual(pickHandoffCitedPaths(user("那就按你说的改吧"), "", [user("看看怎么改")]), [], "与计划无关的会话不因触发面一保留");
    });
});

describe("触发面二：不走计划模式的「先调研后放行」", () => {
    const reads = (n: number, prefix = "r"): any[] => Array.from({ length: n }, (_, i) => ({ role: "assistant", content: null, tool_calls: [call(`${prefix}${i}`, "read_file", { path: `src/${prefix}${i}.ts` })] }));

    it("上一个 run 纯调研（零写入、读过的文件够多）+ 本次是简短跟进 → 只带上一个 run 的读取", () => {
        const keep = pickHandoffKeep(user("那就按你说的改吧"), "", [user("看看怎么改")], reads(INVESTIGATION_MIN_FILES));
        assert.ok(keep);
        assert.equal(keep!.planFace, false);
        assert.deepEqual(keep!.citedPaths, []);
        assert.deepEqual([...keep!.restrictTo!].sort(), Array.from({ length: INVESTIGATION_MIN_FILES }, (_, i) => `r${i}`).sort());
    });

    it("不触发：上一个 run 有写入 / 读过的文件不够 / 本次是成段的新指令 / 本次是系统注入 / 没有上一个 run", () => {
        assert.equal(pickHandoffKeep(user("改吧"), "", [], reads(INVESTIGATION_MIN_FILES - 1)), null, "读过的文件不够");
        assert.equal(pickHandoffKeep(user("改吧"), "", [], [...reads(INVESTIGATION_MIN_FILES), { role: "assistant", content: null, tool_calls: [call("w", "edit_file", { path: "src/a.ts" })] }]), null, "上一个 run 有写入");
        assert.equal(pickHandoffKeep(user(NEW_TASK), "", [], reads(INVESTIGATION_MIN_FILES)), null, "成段的新指令");
        assert.equal(pickHandoffKeep(user("（系统注入：用户上传了一张图片）"), "", [], reads(INVESTIGATION_MIN_FILES)), null, "系统注入");
        assert.equal(pickHandoffKeep(user("改吧"), "", [], []), null, "没有上一个 run（旧会话 / 事件关闭）");
        assert.equal(pickHandoffKeep(null, "", [], reads(INVESTIGATION_MIN_FILES)), null, "手动压缩（没有本次消息）");
    });

    it("触发面一优先：任务仍是执行已批准方案时按方案点名带", () => {
        const planMsg = user(`${APPROVED}：字段见 \`docs/api.md\``);
        const keep = pickHandoffKeep(user("继续"), "", [planMsg], reads(INVESTIGATION_MIN_FILES));
        assert.equal(keep!.planFace, true);
        assert.deepEqual(keep!.citedPaths, ["docs/api.md"]);
        assert.equal(keep!.restrictTo, null);
    });
});

describe("端到端 buildContextMessages", () => {
    let seq = 0;
    /** 调研里读了点名文件 docs/api.md 与未点名的 docs/other.md，后面垫满保留区。 */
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
    const flush = async (s: string): Promise<void> => { await setRollingState(s, { rollingSummary: "", archivedMessageCount: 0, consecutiveFailures: 0 }); };

    it("批准方案 run：布局不变（message[0] system / message[1] 摘要槽 / 末位是本次 user）；点名文件完整进入上下文，没点名的照常折叠", async () => {
        const s = await seed();
        const msgs: any[] = await buildContextMessages(s, user(`${APPROVED}：字段见 \`docs/api.md\``), "SYS");
        assert.equal(msgs[0].role, "system"); assert.equal(msgs[1].role, "system", "摘要槽仍在 message[1]");
        assert.equal(toolOf(msgs, "k1").content, "A".repeat(6000), "点名的 docs/api.md 原样保留");
        assert.ok(isFolded(toolOf(msgs, "k2")), "方案没点名的 docs/other.md 照常折叠");
        assert.ok(msgs[msgs.length - 1].content.startsWith("（用户已批准以下方案"));
    });

    it("方案之后用户催一句（简短跟进）：任务仍是执行这份方案，照常保留；中间来了成段的新指令则恢复折叠", async () => {
        const s = await seed();
        await appendMessage({ sessionId: s, role: "user", content: `${APPROVED}：字段见 \`docs/api.md\`` } as any);
        const nudged: any[] = await buildContextMessages(s, user("干完了？"), "SYS");
        assert.equal(toolOf(nudged, "k1").content, "A".repeat(6000), "简短跟进不改任务框架");
        await appendMessage({ sessionId: s, role: "user", content: NEW_TASK } as any);
        await flush(s);
        const changed: any[] = await buildContextMessages(s, user("继续"), "SYS");
        assert.ok(isFolded(toolOf(changed, "k1")) && isFolded(toolOf(changed, "k2")), "任务已换：恢复折叠");
    });

    it("活动消息都归档、任务锚里仍是方案：「继续」续跑照常保留；任务锚换成普通指令后恢复折叠", async () => {
        const s = await seed();
        const anchor = "⟦DSC:TASK⟧ 用户指令原文（系统原样保留，压缩不改写）：\n- 最近一条：（用户已批准以下方案，请严格按方案开始实现）：\n  方案：字段见 `docs/api.md`\n⟦DSC:ARCHIVE-INDEX⟧";
        await setRollingState(s, { rollingSummary: anchor, archivedMessageCount: 0, consecutiveFailures: 0 });
        const kept: any[] = await buildContextMessages(s, user("继续"), "SYS");
        assert.equal(toolOf(kept, "k1").content, "A".repeat(6000));
        await setRollingState(s, { rollingSummary: anchor.replace("- 最近一条：（用户已批准以下方案，请严格按方案开始实现）：\n  方案：字段见 `docs/api.md`", "- 最近一条：修一个 bug"), archivedMessageCount: 0, consecutiveFailures: 0 });
        const dropped: any[] = await buildContextMessages(s, user("继续"), "SYS");
        assert.ok(isFolded(toolOf(dropped, "k1")) && isFolded(toolOf(dropped, "k2")));
    });

    it("窗口参数：小窗口下单份额度收紧，带不进来的照常折叠", async () => {
        const s = await seed();
        const wide: any[] = await buildContextMessages(s, user(`${APPROVED}：字段见 \`docs/api.md\``), "SYS", undefined, 250_000);
        assert.equal(toolOf(wide, "k1").content, "A".repeat(6000));
        const narrow: any[] = await buildContextMessages(s, user(`${APPROVED}：字段见 \`docs/api.md\``), "SYS", undefined, 40_000);   // 单份额度 5000
        assert.ok(isFolded(toolOf(narrow, "k1")) && isFolded(toolOf(narrow, "k2")));
    });

    it("触发面二：上一个 run 纯调研后「那就按你说的改吧」——带上一个 run 读过的文件，更早 run 的不带；成段的新指令不触发", async () => {
        const s = `planinv${++seq}`;
        await appendMessage({ sessionId: s, role: "user", content: "第一个问题" } as any);
        await appendMessage({ sessionId: s, role: "assistant", content: null, tool_calls: [call("old1", "read_file", { path: "src/old.ts" })] } as any);
        await appendMessage({ sessionId: s, role: "tool", tool_call_id: "old1", content: "O".repeat(6000) } as any);
        await appendMessage({ sessionId: s, role: "assistant", content: "第一个问题答完了" } as any);
        await appendMessage({ sessionId: s, role: "user", content: "看看登录超时怎么回事" } as any);
        await appendEvent(s, { dscEvent: 'run.start', runId: 'inv-1', depth: 0 } as any);
        for (let i = 0; i < appConfig.KEEP_RECENT_UNITS + 2; i++) {
            await appendMessage({ sessionId: s, role: "assistant", content: null, tool_calls: [call(`i${i}`, "read_file", { path: `src/inv${i}.ts` })] } as any);
            await appendMessage({ sessionId: s, role: "tool", tool_call_id: `i${i}`, content: "I".repeat(6000) } as any);
        }
        await appendEvent(s, { dscEvent: 'run.end', runId: 'inv-1', stopReason: 'normal', rounds: appConfig.KEEP_RECENT_UNITS + 2 } as any);
        await flush(s);
        const msgs: any[] = await buildContextMessages(s, user("那就按你说的改吧"), "SYS");
        assert.ok(isFolded(toolOf(msgs, "old1")), "更早 run 的读取不属于上一个 run：照常折叠");
        assert.equal(toolOf(msgs, "i0").content, "I".repeat(6000)); assert.equal(toolOf(msgs, "i1").content, "I".repeat(6000));
        const fresh: any[] = await buildContextMessages(s, user(NEW_TASK), "SYS");
        assert.ok(isFolded(toolOf(fresh, "i0")) && isFolded(toolOf(fresh, "i1")), "成段的新指令不触发");
    });

    it("非「接着干」的普通 run：与改造前一致（全部折叠）", async () => {
        const s = await seed();
        const msgs: any[] = await buildContextMessages(s, user("继续实现"), "SYS");
        assert.ok(isFolded(toolOf(msgs, "k1")) && isFolded(toolOf(msgs, "k2")));
    });

    it("总开关关闭：批准方案 run 也回到改造前", async () => {
        const s = await seed();
        const saved = appConfig.handoffKeep;
        appConfig.handoffKeep = false;
        try {
            const msgs: any[] = await buildContextMessages(s, user(`${APPROVED}：字段见 \`docs/api.md\``), "SYS");
            assert.ok(isFolded(toolOf(msgs, "k1")) && isFolded(toolOf(msgs, "k2")));
        } finally { appConfig.handoffKeep = saved; }
    });
});
