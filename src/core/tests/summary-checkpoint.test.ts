/**
 * @file tests/summary-checkpoint.test.ts
 * @description 检查点式摘要（agent/truncate.ts，借 pi 的 checkpoint/SUMMARIZATION+UPDATE 语义）契约测试：
 *  - batchSummaryPrompt 状态序（完成了什么→正在做什么→下一步/受阻）+ 贴尾框定（为保留区补背景）；
 *  - checkpointPrompt 双语义（生成/更新）各自的固定格式骨架与规则（缺段会静默劣化续接质量）；
 *  - extractArchiveEntities 版本号形态过滤（UA 碎片不再挤占实体索引名额）；
 *  - parseSummarySlot 对检查点式叙述（"## " 分节）的宽容解析（格式漂移不炸槽结构）；
 *  - mergeSummarySlot 空行合并（索引先行落位、叙述原样）——检查点路线的合并点契约。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// 沙盒惯例：dataDir 指向临时目录，防模块初始化读真实 ~/.deepseeker-code。
const SANDBOX = await fs.mkdtemp(path.join(os.tmpdir(), "dsc-summary-checkpoint-"));
process.env.DEEPSEEKER_CODE_DATA_DIR = SANDBOX;

const {
    batchSummaryPrompt, checkpointPrompt, mergeSummarySlot,
    extractArchiveEntities, parseSummarySlot,
} = await import("@/agent/truncate.ts");

describe("batchSummaryPrompt（批次摘要指令）", () => {
    it("基础版：状态序 + 实体保留 + 不臆测三要素齐全", () => {
        const p = batchSummaryPrompt(false);
        assert.ok(p.includes("完成了什么"), "应有「完成了什么」状态序起点");
        assert.ok(p.includes("下一步"), "应含「下一步」——行式摘要的检查点语义来源");
        assert.ok(p.includes("报错关键词"), "应保留实体名要求（recall 查询词来源）");
        assert.ok(p.includes("(细节已归档)"), "不确定感显式化要求不得丢");
    });

    it("贴尾版：附加「为保留区补背景」框定；非贴尾版不含（防框定滥加）", () => {
        const tail = batchSummaryPrompt(true);
        const base = batchSummaryPrompt(false);
        assert.ok(tail.includes("保留区"), "贴尾版应点明保留区");
        assert.ok(!base.includes("保留区"), "非贴尾版不得混入框定（框定只属于末批）");
        assert.ok(tail.length > base.length, "贴尾版是基础版的超集");
    });
});

describe("checkpointPrompt（检查点合成指令 · 生成/更新双语义）", () => {
    const SECTIONS = ["## 目标", "## 约束与偏好", "## 进度", "### 已完成", "### 进行中", "### 受阻", "## 关键决策", "## 下一步", "## 关键上下文"];

    it("两个变体都带完整格式骨架（缺段即静默丢类信息，须钉死）", () => {
        for (const p of [checkpointPrompt(false), checkpointPrompt(true)]) {
            for (const section of SECTIONS) {
                assert.ok(p.includes(section), `缺少分节：${section}`);
            }
            assert.ok(p.includes("实体名"), "应要求原样保留实体名（recall 查询词来源）");
            assert.ok(p.includes("recall"), "应告知细节可经 recall 检索");
            assert.ok(/不超过 \d+ 字/.test(p), "应有输出字数预算（防合成结果膨胀吃窗口）");
        }
    });

    it("更新语义（有旧检查点）：含双段标记与合并规则；不含生成期专属措辞", () => {
        const p = checkpointPrompt(true);
        assert.ok(p.includes("⟦DSC:ARCHIVE-INDEX⟧") && p.includes("⟦DSC:ARCHIVE-NOTES⟧"), "应向合成模型说明双段结构（索引段勿动）");
        assert.ok(p.includes("既有检查点"), "应指明在旧检查点基础上合并改写");
        assert.ok(p.includes("刷新到最新状态"), "应含进度状态迁移规则（In Progress→Done 的检查点语义）");
        assert.ok(p.includes("过期细节可删除"), "应允许丢弃被取代的过期信息（分级保留的关键）");
        assert.ok(!p.includes("(细节已归档)"), "更新语义不应混入生成期措辞");
    });

    it("生成语义（首轮）：从归档行直接整理；不含更新期专属措辞", () => {
        const p = checkpointPrompt(false);
        assert.ok(p.includes("(细节已归档)"), "不确定感显式化要求不得丢");
        assert.ok(!p.includes("既有检查点"), "生成语义不应引用不存在的旧检查点");
    });

    it("★ 卡 2：双语义 + batchSummaryPrompt 三路都带写入账本规则句（检查点已完成项以 ⟦DSC:LEDGER⟧ 为准）", () => {
        for (const [name, p] of [["checkpointPrompt(false)", checkpointPrompt(false)], ["checkpointPrompt(true)", checkpointPrompt(true)]] as const) {
            assert.ok(p.includes("⟦DSC:LEDGER⟧"), `${name} 应含 LEDGER 规则句`);
            assert.ok(p.includes("账本为 0 时不得写任何此类项"), `${name} 应含零账本禁写规则`);
        }
        // 分批路线看不到原始工具调用（compactBatches → compactToLine），这句尤其要带到
        const b = batchSummaryPrompt(false);
        assert.ok(b.includes("⟦DSC:LEDGER⟧") && b.includes("账本为 0 时不得写任何此类项"), "batchSummaryPrompt 应含同款规则句");
    });
});

describe("mergeSummarySlot 空行合并（检查点路线的索引先行落位）", () => {
    it("noteLine 为空：仅合并实体索引，叙述原样保留、无尾随换行", () => {
        const old = [
            "⟦DSC:ARCHIVE-INDEX⟧ 提示行：",
            "old.ts | fn1",
            "⟦DSC:ARCHIVE-NOTES⟧",
            "## 目标",
            "保持不变",
        ].join("\n");
        const merged = mergeSummarySlot(old, "", ["new.ts", "old.ts", "fn1"]);
        const { index, notes } = parseSummarySlot(merged);
        assert.deepEqual(index, ["new.ts", "old.ts", "fn1"], "新实体优先、去重合并");
        assert.ok(notes.includes("## 目标") && notes.includes("保持不变"), "叙述段（检查点）不得被空行合并改动");
        assert.ok(!notes.endsWith("\n"), "空 noteLine 不留尾随换行");
    });
});

describe("extractArchiveEntities 版本号形态过滤", () => {
    const extractFrom = (text: string) => extractArchiveEntities([{ role: "assistant", content: text } as any]);

    it("UA 碎片（末段纯数字/点）不再混入索引", () => {
        const ents = extractFrom(
            "请求头 User-Agent: Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML) Chrome/152.0.0.0 Safari/537.36",
        );
        const bad = ents.filter((e: string) => /^[\d.]+$/.test(e.split(/[\\/]/).pop() ?? ""));
        assert.equal(bad.length, 0, `不应有版本号形态实体，实际：${bad.join(" | ")}`);
        assert.equal(ents.some((e: string) => e.includes("537.36")), false, "AppleWebKit/537.36 应被过滤");
        assert.equal(ents.some((e: string) => e.includes("152.0.0.0")), false, "Chrome/152.0.0.0 应被过滤");
    });

    it("真实文件路径与反引号强调词不受影响", () => {
        const ents = extractFrom("读取 src/agent/truncate.ts 并检查 `compactSlotNarrative` 的行为");
        assert.ok(ents.includes("src/agent/truncate.ts"), "带扩展名的真实路径必须保留");
        assert.ok(ents.includes("compactSlotNarrative"), "反引号强调词必须保留");
    });
});

describe("extractArchiveEntities 中文会话召回增强（路线 #10①）", () => {
    const extractFrom = (text: string) => extractArchiveEntities([{ role: "assistant", content: text } as any]);

    it("中文连续实体串入索引（未加任何引号的散文实体，≤14 字整段收录）", () => {
        const ents = extractFrom("上游网关连接超时，检查负载均衡配置后重试即可恢复");
        assert.ok(ents.includes("上游网关连接超时"), `中文实体应入索引：${ents.join(" | ")}`);
    });

    it("超长中文句段（>14 字）不做实体（散文切片是噪声）", () => {
        const ents = extractFrom("这一段是很长的中文散文叙述不应该被切进实体索引里面去因为它们不是名词性检索词");
        const long = ents.filter((e: string) => e.length > 14);
        assert.equal(long.length, 0, `不应有超长实体：${long.join(" | ")}`);
    });

    it("中文文件路径入索引（路径段含 CJK）", () => {
        const ents = extractFrom("修改了 src/工具/解析器.ts 的实现");
        assert.ok(ents.includes("src/工具/解析器.ts"), `中文路径应入索引：${ents.join(" | ")}`);
    });

    it("双引号报错原文入索引；中文引号「」同样收", () => {
        const ents = extractFrom('接口返回 "Internal server error: db pool exhausted"，前端提示「加载失败」');
        assert.ok(ents.includes("Internal server error: db pool exhausted"), `双引号报错原文应入索引：${ents.join(" | ")}`);
        assert.ok(ents.includes("加载失败"), "中文引号实体应入索引");
    });

    it("单引号无空白错误码入索引；带空白的撇号散文误报不收", () => {
        const ents = extractFrom("请求失败 'ECONNRESET'，先查重试配置；另外英文缩写 don't 之类的撇号串不算 t 恰好这不是实体 break");
        assert.ok(ents.includes("ECONNRESET"), `错误码应入索引：${ents.join(" | ")}`);
        assert.equal(ents.some((e: string) => e.includes(" ")), false, "带空白的单引号串（撇号散文误报）不应入索引");
    });

    it("URL 入索引（截到空白/中文标点止）", () => {
        const ents = extractFrom("接口文档见 https://example.com/docs/api-guide?v=2#auth ，按第 3 节改");
        assert.ok(ents.includes("https://example.com/docs/api-guide?v=2#auth"), `URL 应入索引：${ents.join(" | ")}`);
    });

    it("大小写归一去重：README.md 与 readme.md 只占一个名额（recall 检索本身大小写不敏感）", () => {
        const ents = extractFrom("改 docs/README.md 时同步检查 docs/readme.md 的链接");
        const hits = ents.filter((e: string) => e.toLowerCase().endsWith("readme.md"));
        assert.equal(hits.length, 1, `大小写变体应合并为一个名额：${hits.join(" | ")}`);
        assert.ok(ents.includes("docs/README.md"), "保留首个原始写法");
    });

    it("含竖线的候选拒收（不破坏索引的 | 分隔格式）", () => {
        const ents = extractFrom('表格行 "a | b" 这类内容不能进索引');
        assert.equal(ents.some((e: string) => e.includes("|")), false, `含 | 的实体应拒收：${ents.join(" | ")}`);
    });

    it("argsText 只扫高置信三类：JSON 双引号键名与中文片段不灌索引，路径照收", () => {
        const ents = extractArchiveEntities([
            {
                role: "assistant", content: "",
                tool_calls: [{
                    id: "c1", type: "function",
                    function: { name: "edit_file", arguments: '{"path":"src/注释文件.ts","old_str":"旧的实现说明","new_str":"新的实现说明附更详细注释"}' },
                }],
            } as any,
        ]);
        assert.ok(!ents.some((e: string) => e === "path" || e === "old_str" || e === "new_str"), `JSON 键名不得入索引：${ents.join(" | ")}`);
        assert.ok(!ents.includes("旧的实现说明"), "args 中文片段不入索引（edit 中文注释场景防泛滥）");
        assert.ok(ents.includes("src/注释文件.ts"), "args 里的文件路径仍要入索引");
    });

    it("mergeSummarySlot 跨轮合并同口径大小写归一（README.md 与 readme.md 不再累积双份）", () => {
        const old = "⟦DSC:ARCHIVE-INDEX⟧ 指引行\nREADME.md | src/a.ts\n⟦DSC:ARCHIVE-NOTES⟧\n- 笔记";
        const merged = mergeSummarySlot(old, "", ["readme.md", "new.ts"]);
        const { index } = parseSummarySlot(merged);
        const hits = index.filter((e) => e.toLowerCase() === "readme.md");
        assert.equal(hits.length, 1, `跨轮合并应大小写归一：${index.join(" | ")}`);
    });
});

describe("decayOldToolResults 衰减折叠提示指向 recall（路线 #10②）", () => {
    it("折叠提示包含 recall 指引与确切 with_full=tool_call_id，不再只说重新调用工具", async () => {
        const { decayOldToolResults } = await import("@/session/content.ts");
        const longText = "x".repeat(800); // > BOUNDARY_TOOL_KEEP_CHARS(500) 才触发折叠
        const msgs: any[] = [];
        for (let i = 0; i < 8; i++) {
            msgs.push({ role: "user", content: `u${i}` });
            msgs.push({ role: "assistant", content: "", tool_calls: [{ id: `call_${i}`, type: "function", function: { name: "search_grep", arguments: "{}" } }] });
            msgs.push({ role: "tool", tool_call_id: `call_${i}`, content: longText });
        }
        const out = decayOldToolResults(msgs);
        const decayed = out.filter((m: any) => m.role === "tool" && String(m.content).includes("已折叠"));
        assert.ok(decayed.length > 0, "超出保留区的旧工具结果应被折叠");
        for (const m of decayed) {
            const c = String(m.content);
            assert.ok(c.includes("recall"), "折叠提示应指向 recall 工具");
            assert.match(c, new RegExp(`with_full="${(m as any).tool_call_id}"`), "应给出 with_full 与该结果确切的 tool_call_id");
            assert.ok(c.length < 1500, "折叠视图应有界（保留头 + 提示）");
        }
        // 保留区最近单元不折叠
        assert.equal(out.some((m: any) => m.role === "tool" && m.tool_call_id === "call_7" && m.content === longText), true, "最近单元全文保留");
    });

    it("★ 2026-11-13 事故回归：折叠切点不得劈开代理对（孤立高代理 → DeepSeek 400 parse error，会话必死）", async () => {
        const { decayOldToolResults } = await import("@/session/content.ts");
        // 构造：500 恰好落在 emoji 代理对中间（499=高代理 U+D83D、500=低代理）——实测事故形态
        const emoji = "📋"; // 📌 完整代理对
        const prefix = "x".repeat(499);
        const longText = prefix + emoji + "y".repeat(300); // 长度 499+2+300 > 500，切点 499/500 劈在代理对中间
        const msgs: any[] = [];
        for (let i = 0; i < 8; i++) {
            msgs.push({ role: "user", content: `u${i}` });
            msgs.push({ role: "assistant", content: "", tool_calls: [{ id: `call_${i}`, type: "function", function: { name: "search_grep", arguments: "{}" } }] });
            msgs.push({ role: "tool", tool_call_id: `call_${i}`, content: longText });
        }
        const out = decayOldToolResults(msgs);
        const hasLone = out.some((m: any) => {
            if (m.role !== "tool" || typeof m.content !== "string") return false;
            const c = m.content;
            for (let j = 0; j < c.length; j++) {
                const code = c.charCodeAt(j);
                if (code >= 0xd800 && code <= 0xdbff && !(c.charCodeAt(j + 1) >= 0xdc00 && c.charCodeAt(j + 1) <= 0xdfff)) return true;
                if (code >= 0xdc00 && code <= 0xdfff && !(c.charCodeAt(j - 1) >= 0xd800 && c.charCodeAt(j - 1) <= 0xdbff)) return true;
            }
            return false;
        });
        assert.ok(!hasLone, "折叠后的 tool 内容不得含孤立代理（JSON.stringify 成 \\udXXX 会被 DeepSeek 解析器拒收）");
        // 上面这条逐码元 hasLone 扫描才是真守卫（劈对必现孤立代理，必被它抓住）。
        const decayed = out.find((m: any) => m.role === "tool" && String(m.content).includes("已折叠")) as any;
        assert.ok(decayed, "应存在折叠消息");
        // （2026-11-13 删原「emoji 不被劈半」断言：!includes("📋") 前半在劈对形态下也为真 → 短路永真，
        //   带 bug 与不带 bug 都通过，护不了任何东西——劈对检出已由 hasLone 全覆盖。）
    });
});

describe("parseSummarySlot 对检查点式叙述的宽容解析", () => {
    it("「## 」分节叙述不破坏槽结构：索引与叙述各自完整取回", () => {
        const slot = [
            "⟦DSC:ARCHIVE-INDEX⟧ 精确细节可用 recall 工具检索本会话全量历史；以下为归档实体索引（检索关键词线索）：",
            "src/agent/truncate.ts | compactSlotNarrative",
            "⟦DSC:ARCHIVE-NOTES⟧",
            "## 目标",
            "修复压缩自收敛的信息丢失问题",
            "## 进度",
            "### 已完成",
            "- [x] 改走检查点重渲染",
            "## 下一步",
            "1. 跑守护测试",
        ].join("\n");
        const { index, notes } = parseSummarySlot(slot);
        assert.deepEqual(index, ["src/agent/truncate.ts", "compactSlotNarrative"], "索引段按 | 切分无损");
        assert.ok(notes.includes("## 目标") && notes.includes("- [x] 改走检查点重渲染"), "检查点式叙述原样保留在叙述段");
        assert.ok(!notes.includes("ARCHIVE-INDEX"), "叙述段不得混入索引标记");
    });
});

// ==================== 卡 2（2026-12-29）：写入账本渲染与自收敛保段 ====================

const writeLedger = await import("@/session/writeLedger.ts");

describe("renderLedgerText（写入账本渲染 · 卡 2）", () => {
    it("零写入：显式「累计成功写入 0 次」文案（零写入会话最容易被虚构「已完成」）", async () => {
        const text = await writeLedger.renderLedgerText("ledger-empty-sid");
        assert.ok(text.includes("累计成功写入 0 次"), `应有零写入文案：${text}`);
        assert.ok(text.includes("尚未创建或修改任何文件"), "应含「尚未创建或修改任何文件」");
        assert.ok(text.includes("非模型自述"), "应含「代码记录、非模型自述」语义");
    });

    it("聚合渲染：同路径次数累加、最近写入在前、cwd 前缀剥为相对路径、头部语义三点齐全", async () => {
        const sid = "ledger-agg-sid";
        const cwd = "D:/work/proj";
        const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms)); // ISO 时间戳毫秒级——写入间留间隔，「最近写入在前」才可判定
        writeLedger.appendWriteLedger(sid, "D:/work/proj/src/a.ts", 0);
        await tick();
        writeLedger.appendWriteLedger(sid, "D:/work/proj/src/b.ts", 0);
        await tick();
        writeLedger.appendWriteLedger(sid, "D:/work/proj/src/a.ts", 0); // 同路径第二次 → ×2
        const text = await writeLedger.renderLedgerText(sid, cwd);
        assert.ok(text.includes("累计成功写入 3 次"), `总次数应聚合：${text}`);
        assert.ok(text.includes("涉及 2 个文件"), "应列去重后文件数");
        assert.ok(text.includes("- src/a.ts ×2"), "同路径次数应累加且剥 cwd 前缀");
        assert.ok(text.includes("- src/b.ts ×1"));
        // 排序键 = 各条目的【最后写入时刻】降序：a 的末笔（第 3 次）比 b（第 2 次）晚 → a 在前
        assert.ok(text.indexOf("- src/a.ts") < text.indexOf("- src/b.ts"), "最近写入在前（按最后写入时刻降序：a 末笔最晚）");
        assert.ok(text.includes("非模型自述") && text.includes("以此为准") && text.includes("截至本次压缩"), "三点语义（代码记录/检查点以此为准/口径）不得少");
    });

    it("40 上限：超过 LEDGER_MAX_FILES 只列最近 40 个并注明另有几个", async () => {
        const sid = "ledger-cap-sid";
        const tick = () => new Promise((r) => setTimeout(r, 2)); // 时间戳严格递增，挤出顺序才确定
        for (let i = 0; i < 45; i++) { writeLedger.appendWriteLedger(sid, `src/f${i}.ts`, 0); await tick(); }
        const text = await writeLedger.renderLedgerText(sid);
        const listed = (text.match(/^- /gm) ?? []).length;
        assert.equal(listed, writeLedger.LEDGER_MAX_FILES, `应只列 40 个条目：${listed}`);
        assert.ok(text.includes("另有 5 个更早的文件未列出"), "应注明未列出条数");
        assert.ok(text.includes("累计成功写入 45 次"), "总次数仍按全量计");
        assert.ok(!text.includes("- src/f0.ts"), "最旧的条目应被挤出");
    });

    it("子代理收编：主 sid 渲染含子 sidecar 条目并标「（子代理）」；子 sid 自渲染只看自己", async () => {
        const main = "ledger-sub-main";
        const sub = `${main}__sub__${"u".repeat(8)}`;
        writeLedger.appendWriteLedger(main, "src/main-file.ts", 0);
        writeLedger.appendWriteLedger(sub, "src/sub-file.ts", 1);
        const mainText = await writeLedger.renderLedgerText(main);
        assert.ok(mainText.includes("- src/main-file.ts ×1"), "主条目照常");
        assert.ok(mainText.includes("- src/sub-file.ts ×1（子代理）"), `子代理条目应收编并标注来源：${mainText}`);
        const subText = await writeLedger.renderLedgerText(sub);
        assert.ok(subText.includes("- src/sub-file.ts ×1"), "子自渲染看自己");
        assert.ok(!subText.includes("main-file"), "子自渲染不收主 sid 条目");
    });

    it("synthesizedSlot 叙述自收敛后账本段不丢（compactSlotNarrative 假 provider）", async () => {
        const { compactSlotNarrative, LEDGER_MARK: MARK } = await import("@/agent/truncate.ts");
        const { setActiveProvider, resetActiveProvider } = await import("@/llm/model.ts");
        const ledgerBody = "账本正文。\n- src/keep.ts ×1";
        const slot = [
            "⟦DSC:ARCHIVE-INDEX⟧ 提示行：",
            "a.ts",
            "⟦DSC:ARCHIVE-NOTES⟧",
            "旧叙述",
            "⟦DSC:CONSTRAINTS⟧",
            "- 只接 API",
            MARK,
            ledgerBody,
        ].join("\n");
        const provider: any = {
            id: "fake-ledger-selfcompact", displayName: "Fake", modelLabel: "Fake",
            streamChat: async function* () { },
            classifyRisk: async () => "risky",
            buildAssistantMessage: (p: any) => ({ role: "assistant", content: p.content ?? "" }) as any,
            isContextLengthError: () => false,
            isTransientError: () => false,
            isImageUnsupportedError: () => false,
            summarize: async () => ({ choices: [{ message: { content: "## 目标\n- 改写后的叙述（应更短）" } }] } as any),
        };
        setActiveProvider(provider);
        let out = "";
        try {
            out = await compactSlotNarrative(slot, 30000);
        } finally {
            resetActiveProvider();
        }
        const p = parseSummarySlot(out);
        assert.equal(p.ledger, ledgerBody, "自收敛后账本段必须原样保留");
        assert.ok(p.notes.includes("改写后的叙述"), "叙述段是合成产物");
        assert.deepEqual(p.constraints, ["- 只接 API"], "约束段照常");
    });
});

// ==================== 卡 3（2026-12-29 调研阶段收敛治理）：计划模式压缩保住调研事实 ====================

describe("checkpointPrompt / batchSummaryPrompt 计划模式变体（卡 3）", () => {
    it("计划模式：格式骨架追加「已查实事实」节 + 6000 字预算；800 字预算不再出现", () => {
        for (const [name, p] of [["checkpointPrompt(false, true)", checkpointPrompt(false, true)], ["checkpointPrompt(true, true)", checkpointPrompt(true, true)]] as const) {
            assert.ok(p.includes("## 已查实事实（供方案使用，原词保留，不要概括）"), `${name} 应含事实清单节`);
            assert.ok(p.includes("接口：路径、方法、入参与出参字段名及类型、必填与校验"), `${name} 事实节应列接口要素`);
            assert.ok(p.includes("原型与表格结构：行列、分组、合计、单位"), `${name} 事实节应列表格要素`);
            assert.ok(p.includes("文件路径:行号 + 关键签名或片段"), `${name} 事实节应列代码位置要素`);
            assert.ok(p.includes("仍未查明项"), `${name} 事实节应列未查明项`);
            assert.ok(p.includes("只列对话里有原文依据的内容并标明出处，不臆测"), `${name} 应含不臆测规则`);
            assert.ok(p.includes("全文不超过 6000 字"), `${name} 应用 6000 字预算`);
            assert.ok(!p.includes("全文不超过 800 字"), `${name} 不应再用 800 字预算`);
        }
    });

    it("普通模式：提示词与改前逐字节相同（零回归钉——改前全文写死在本用例内）", () => {
        const LEGACY_CP_FALSE =
            '用户消息是本会话本轮归档出的摘要行。请把它们整理为一份结构化检查点，供后续模型续接工作（实体索引、任务锚与约束保护位由系统另行确定性维护，无需你输出；但「约束与偏好」段请如实整理本轮可见的用户约束）。'
            + '严格按以下格式输出：\n\n'
            + '## 目标\n[用户要完成什么；多任务分段列出。用户对范围/时限的限定须原词保留——原话是「先记录、以后再改」就只能写「登记待办（用户原话「记录一下，后面改」→ 本轮不改代码）」，不得写成「修复」，更不得凭空标「已修」]\n'
            + '## 约束与偏好\n- [用户明示的约束、偏好与技术要求；无则写"(无)"]\n'
            + '  （用户明确撤销/取消某条旧约束时，写 `- [撤销] <该约束原文>`；这类行不进保护位，仅用于剔除）\n'
            + '## 进度\n### 已完成\n- [x] [已完成的事项；只收有工具结果或提交佐证的，仅讨论过/打算过的不算]\n### 进行中\n- [ ] [进行中的事项及其最新状态]\n### 受阻\n- [卡点；无则写"(无)"]\n'
            + '## 关键决策\n- **[决策]**: [简要理由]\n'
            + '## 下一步\n1. [按顺序列出接下来该做什么]\n'
            + '## 关键上下文\n- [续接所需的数据、结论与参照；无则写"(无)"]\n\n'
            + '规则：对记不准的细节不要臆测，标注"(细节已归档)"即可（细节可经 recall 检索）；「已完成」里的建/改文件项必须出现在 ⟦DSC:LEDGER⟧（系统写入账本）里，账本为 0 时不得写任何此类项；原样保留文件路径、函数/类名、报错关键词等实体名；全文不超过 800 字；直接输出检查点，不要任何解释。';
        const LEGACY_CP_TRUE =
            '以上是本会话的归档档案：⟦DSC:ARCHIVE-INDEX⟧ 实体索引（检索线索，不要改动其内容）、⟦DSC:TASK⟧ 最近用户指令原文（系统维护，无需你输出；「目标/下一步」须与它一致）、⟦DSC:CONSTRAINTS⟧ 约束保护位（系统维护，无需你输出）与 ⟦DSC:ARCHIVE-NOTES⟧ 既有检查点。请把既有检查点与用户消息中的本轮新归档摘要行合并改写为一份新的结构化检查点，供后续模型续接工作。'
            + '严格按以下格式输出：\n\n'
            + '## 目标\n[用户要完成什么；多任务分段列出。用户对范围/时限的限定须原词保留——原话是「先记录、以后再改」就只能写「登记待办（用户原话「记录一下，后面改」→ 本轮不改代码）」，不得写成「修复」，更不得凭空标「已修」]\n'
            + '## 约束与偏好\n- [用户明示的约束、偏好与技术要求；无则写"(无)"]\n'
            + '  （用户明确撤销/取消某条旧约束时，写 `- [撤销] <该约束原文>`；这类行不进保护位，仅用于剔除）\n'
            + '## 进度\n### 已完成\n- [x] [已完成的事项；只收有工具结果或提交佐证的，仅讨论过/打算过的不算]\n### 进行中\n- [ ] [进行中的事项及其最新状态]\n### 受阻\n- [卡点；无则写"(无)"]\n'
            + '## 关键决策\n- **[决策]**: [简要理由]\n'
            + '## 下一步\n1. [按顺序列出接下来该做什么]\n'
            + '## 关键上下文\n- [续接所需的数据、结论与参照；无则写"(无)"]\n\n'
            + '规则：保留既有检查点与新归档行中的全部有效信息，只整理、不改写事实；已完成事项移入"已完成"，进行中事项刷新到最新状态；被取代的过期细节可删除（细节可经 recall 检索，无需恋战）；「已完成」里的建/改文件项必须出现在 ⟦DSC:LEDGER⟧（系统写入账本）里，账本为 0 时不得写任何此类项；原样保留文件路径、函数/类名、报错关键词等实体名；全文不超过 800 字；直接输出检查点，不要任何解释。';
        assert.equal(checkpointPrompt(false), LEGACY_CP_FALSE, "checkpointPrompt(false) 逐字节不变");
        assert.equal(checkpointPrompt(true), LEGACY_CP_TRUE, "checkpointPrompt(true) 逐字节不变");
    });

    it("batchSummaryPrompt：普通模式逐字节不变；计划模式含「原词保留具体事实」变体", () => {
        const LEGACY_BASE =
            '概括以上对话与工具调用，按「完成了什么 → 正在做什么 → 下一步/受阻」的顺序写成一段。'
            + '必须原样保留关键实体名（文件路径、函数/类名、报错关键词）以便后续检索；'
            + '「已完成」里的建/改文件项必须出现在 ⟦DSC:LEDGER⟧（系统写入账本）里，账本为 0 时不得写任何此类项；'
            + '对记不准的细节不要臆测，标注"(细节已归档)"即可。不要调用工具。';
        assert.equal(batchSummaryPrompt(false), LEGACY_BASE, "batchSummaryPrompt(false) 逐字节不变");
        assert.equal(batchSummaryPrompt(false, true).includes("接口字段名与类型、表格结构与行列、代码位置等供方案使用的具体事实"), true,
            "计划模式变体应要求原词保留具体事实");
        assert.equal(batchSummaryPrompt(false, true).includes("不要概括成「讨论了某接口」式的流水账"), true, "计划模式变体应禁流水账概括");
    });
});

// 卡 3 端到端用的模块（node:test 的 describe 回调是同步的，await import 须在顶层）
const { ensureFitsWindow } = await import("@/agent/truncate.ts");
const { setActiveProvider, resetActiveProvider } = await import("@/llm/model.ts");

describe("ensureFitsWindow planMode 透传（卡 3 端到端）", () => {

    /** est ≈10K token 的历史（40K ASCII ÷4）：单批直通合成（批内 ≈10K < 16K 预算）。 */
    const buildHistory = (): any[] => [
        { role: "system", content: "SYS" },
        { role: "system", content: "" },   // 摘要槽
        { role: "user", content: "读接口文档并整理表格结构" },
        {
            role: "assistant", content: null,
            tool_calls: [{ id: "call_1", type: "function", function: { name: "run_command", arguments: '{"command":"cat huge.log"}' } }],
        },
        { role: "tool", tool_call_id: "call_1", content: "A".repeat(40_000) },
        { role: "assistant", content: "已读取完毕，开始整理" },
        { role: "user", content: "继续" },
    ];

    const runCompact = async (opts: { sessionId: string; summarize: any; planMode?: boolean; window?: number }): Promise<void> => {
        setActiveProvider({
            id: "fake-planmode", displayName: "Fake", modelLabel: "Fake",
            streamChat: async function* () { },
            isContextLengthError: () => false,
            isTransientError: () => false,
            isImageUnsupportedError: () => false,
            classifyRisk: async () => "risky",
            summarize: opts.summarize,
            buildAssistantMessage: (p: any) => ({ role: "assistant", content: p.content ?? "" }) as any,
        } as any);
        try {
            await ensureFitsWindow({
                sessionId: opts.sessionId,
                depth: 0,
                messageArr: buildHistory(),
                modelWindow: opts.window ?? 30_000,
                keepRecentUnits: 1,
                compactRatio: 0.5,
                forceCompact: true,
                compactTrigger: "manual",
                events: () => { },
                planMode: opts.planMode,
            } as any);
        } finally {
            resetActiveProvider();
        }
    };

    it("计划模式：合成请求带「已查实事实」节、6000 字预算与 maxOutputTokens=8192", async () => {
        const captured: Array<{ text: string; maxOutputTokens: unknown }> = [];
        await runCompact({
            sessionId: "planmode-compact-e2e",
            planMode: true,
            summarize: async (messages: any[], _tools: any, o: any) => {
                const last = String(messages[messages.length - 1]?.content ?? "");
                captured.push({ text: last, maxOutputTokens: o?.maxOutputTokens });
                return { choices: [{ message: { content: "## 目标\n写方案" } }] } as any;
            },
        });
        assert.equal(captured.length, 1, `单批直通恰一次合成调用：${captured.length}`);
        assert.ok(captured[0].text.includes("## 已查实事实（供方案使用，原词保留，不要概括）"), "直通合成指令带事实清单节");
        assert.ok(captured[0].text.includes("全文不超过 6000 字"), "带 6000 字预算");
        assert.equal(captured[0].maxOutputTokens, 8192, "aux 输出上限按计划模式拉到 8192");
    });

    it("普通模式：合成请求不含新节、maxOutputTokens 缺省（undefined）——行为逐字节不变", async () => {
        const captured: Array<{ text: string; maxOutputTokens: unknown }> = [];
        await runCompact({
            sessionId: "planmode-compact-normal",
            summarize: async (messages: any[], _tools: any, o: any) => {
                captured.push({ text: String(messages[messages.length - 1]?.content ?? ""), maxOutputTokens: o?.maxOutputTokens });
                return { choices: [{ message: { content: "## 目标\n普通压缩" } }] } as any;
            },
        });
        assert.equal(captured.length, 1, "单批直通恰一次合成调用");
        assert.ok(!captured[0].text.includes("已查实事实"), "不带事实清单节");
        assert.ok(captured[0].text.includes("全文不超过 800 字"), "维持 800 字预算");
        assert.equal(captured[0].maxOutputTokens, undefined, "不传 maxOutputTokens（provider 请求体不带 max_tokens 键）");
    });

    it("自收敛阈值：3000 字叙述（CJK 1:1 ≈3004 token）计划模式不触发自收敛、普通模式触发", async () => {
        // 3000 字中文叙述按 CJK 1:1 ≈3004 token：普通阈值 2000 触发（→ summarize 调 2 次），
        // 计划阈值 8000 不触发（1 次）——6000 字预算内的产物不被自收敛立刻压回去。
        const longNotes = "查".repeat(3_000);
        const runWithLongOutput = async (sessionId: string, planMode?: boolean): Promise<number> => {
            let calls = 0;
            await runCompact({
                sessionId,
                planMode,
                summarize: async () => {
                    calls++;
                    return { choices: [{ message: { content: longNotes } }] } as any;
                },
            });
            return calls;
        };
        const planCalls = await runWithLongOutput("planmode-selfcompact-plan", true);
        assert.equal(planCalls, 1, `计划模式 3000 字叙述在 8000 阈值内，不应自收敛（实际 ${planCalls} 次）`);
        const normalCalls = await runWithLongOutput("planmode-selfcompact-normal", false);
        assert.ok(normalCalls >= 2, `普通模式同长度叙述超 2000 阈值，应触发自收敛（实际 ${normalCalls} 次）`);
    });
});
