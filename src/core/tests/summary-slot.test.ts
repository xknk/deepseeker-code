/**
 * @file tests/summary-slot.test.ts
 * @description 摘要槽不变式守护测试（guardian test）。
 *  硬约定：message[0] = 系统提示词、message[1] = 滚动摘要槽——被 ensureFitsWindow / recall /
 *  前缀指纹（streamInference prefixFingerprint）/ P0-4 前缀缓存策略强依赖，错位会以
 *  「压缩错位、缓存击穿」这类隐蔽方式炸掉而非直接报错。
 *  唯一执行点：truncate.ts 的 ensureSummarySlot（运行时断言 + 自愈）。本测试钉住其契约：
 *  ①空数组建双槽 ②非 system 头部补 system ③占位是「插入」不吞消息 ④幂等不重复。
 *  谁动了前两个下标的约定或 ensureSummarySlot 的自愈语义，本测试立刻红。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// 沙盒惯例：dataDir 指向临时目录，防模块初始化读真实 ~/.deepseeker-code。
// env 必须在 import core 之前设置 → 动态 import（ESM 静态 import 提升会先执行模块初始化，同 checkpoint 测试惯例）。
const SANDBOX = await fs.mkdtemp(path.join(os.tmpdir(), "dsc-summary-slot-"));
process.env.DEEPSEEKER_CODE_DATA_DIR = SANDBOX;

const { ensureSummarySlot, parseSummarySlot, refreshLedgerInSlot, mergeSummarySlot, LEDGER_MARK } = await import("@/agent/truncate.ts");

const msg = (role: string, content: string) => ({ role, content } as any);

describe("ensureSummarySlot 槽位不变式守护（message[0]=system / message[1]=摘要槽）", () => {
    it("空数组：建出双槽（system 占位 + 摘要槽占位）", () => {
        const arr: any[] = [];
        ensureSummarySlot(arr);
        assert.equal(arr.length, 2, "应恰好建出 2 个槽位");
        assert.equal(arr[0].role, "system", "message[0] 必须为 system");
        assert.equal(arr[1].role, "system", "message[1] 必须为 system（摘要槽）");
    });

    it("头部非 system：unshift 补 system，原有消息完整保留、顺序不变", () => {
        const arr = [msg("user", "hello"), msg("assistant", "hi")];
        ensureSummarySlot(arr);
        assert.equal(arr.length, 4, "补 1 个 system + 1 个摘要槽，原 2 条不丢");
        assert.equal(arr[0].role, "system");
        assert.equal(arr[1].role, "system");
        assert.equal(arr[2].content, "hello", "原 user 消息不得丢失");
        assert.equal(arr[3].content, "hi");
    });

    it("message[0]=system 但 message[1] 非 system：摘要槽插入而非覆盖", () => {
        const arr = [msg("system", "SYSTEM_PROMPT"), msg("user", "q1"), msg("assistant", "a1")];
        ensureSummarySlot(arr);
        assert.equal(arr.length, 4, "插入摘要槽，原消息不丢");
        assert.equal(arr[0].role, "system");
        assert.equal(arr[0].content, "SYSTEM_PROMPT", "既有系统提示词不得被占位覆写");
        assert.equal(arr[1].role, "system", "message[1] 必须补成摘要槽");
        assert.equal(arr[2].content, "q1", "原 user 消息后移但保留");
        assert.equal(arr[3].content, "a1");
    });

    it("已合规（双 system 头）：幂等 no-op，不重复插槽", () => {
        const arr = [msg("system", "SYSTEM_PROMPT"), msg("system", "SUMMARY"), msg("user", "q")];
        ensureSummarySlot(arr);
        assert.equal(arr.length, 3, "合规数组不得增删任何消息");
        assert.equal(arr[0].content, "SYSTEM_PROMPT");
        assert.equal(arr[1].content, "SUMMARY", "既有摘要槽内容不得被占位覆写");
    });

    it("幂等性：连续调用两次结果与一次相同（防调用点重排后重复插槽）", () => {
        const arr = [msg("user", "q")];
        ensureSummarySlot(arr);
        ensureSummarySlot(arr);
        assert.equal(arr.length, 3, "1 条原消息 + 双槽，第二次调用应为 no-op");
        assert.equal(arr[0].role, "system");
        assert.equal(arr[1].role, "system");
        assert.equal(arr[2].content, "q", "原 user 消息保留");
        assert.equal(arr.filter((m) => m.role === "system").length, 2, "system 消息恰好 2 条（双槽），不得累积");
    });
});

// ==================== 卡 2（2026-12-29）：⟦DSC:LEDGER⟧ 写入账本段解析与装配 ====================

describe("parseSummarySlot：LEDGER 段解析与装配往返（卡 2）", () => {
    const ledgerBody = "写入账本（测试正文）。\n- src/a.ts ×2\n- src/b.ts ×1（子代理）";
    // 头部行用产线字面量（assembleSlot 装配时按产线常量重拼头部——往返断言才能逐字节比对）
    const fullSlot = [
        "⟦DSC:TASK⟧ 用户指令原文（系统原样保留，压缩不改写）——「目标/下一步」须与它一致，用户对范围与时限的限定（如「先记录、以后再改」「只验证不改代码」）以其原话为准：",
        "- 最近一条：改账本功能",
        "⟦DSC:ARCHIVE-INDEX⟧ 精确细节可用 recall 工具检索本会话全量历史；以下为归档实体索引（检索关键词线索）：",
        "a.ts | b.ts",
        "⟦DSC:ARCHIVE-NOTES⟧",
        "## 目标\n- x",
        "⟦DSC:CONSTRAINTS⟧",
        "- 只接 API",
        LEDGER_MARK,
        ledgerBody,
    ].join("\n");

    it("带账本槽：ledger 取回正文（标记行后全部），其余段不受影响", () => {
        const p = parseSummarySlot(fullSlot);
        assert.equal(p.ledger, ledgerBody, "账本正文 = 标记行之后到槽尾（trim）");
        assert.deepEqual(p.index, ["a.ts", "b.ts"]);
        assert.equal(p.notes, "## 目标\n- x");
        assert.deepEqual(p.constraints, ["- 只接 API"]);
        assert.equal(p.task, "- 最近一条：改账本功能");
    });

    it("约束段解析止于 LEDGER 标记：账本正文里的行不会被误收进约束段", () => {
        const p = parseSummarySlot(fullSlot);
        assert.ok(!p.constraints.some((l) => l.includes("src/a.ts")), "账本条目不得混入约束段");
    });

    it("解析 → 装配往返逐字节稳定（refreshLedgerInSlot 同文替换）", () => {
        const again = refreshLedgerInSlot(fullSlot, ledgerBody);
        assert.equal(again, fullSlot, "同文往返必须逐字节不变");
    });

    it("无账本的旧槽：ledger 为空、逐字节不变（装配零增量）", () => {
        const legacy = [
            "⟦DSC:ARCHIVE-INDEX⟧ 精确细节可用 recall 工具检索本会话全量历史；以下为归档实体索引（检索关键词线索）：",
            "a.ts",
            "⟦DSC:ARCHIVE-NOTES⟧",
            "旧叙述",
            "⟦DSC:CONSTRAINTS⟧",
            "- 只接 API",
        ].join("\n");
        const p = parseSummarySlot(legacy);
        assert.equal(p.ledger, "", "旧槽 ledger 必须为空");
        assert.equal(refreshLedgerInSlot(legacy, ""), legacy, "空账本刷新 = 原样返回（逐字节）");
        const withNew = refreshLedgerInSlot(legacy, "新账本");
        assert.ok(withNew.endsWith(`\n${LEDGER_MARK}\n新账本`), "新账本追加在槽尾");
        const p2 = parseSummarySlot(withNew);
        assert.deepEqual(p2.constraints, ["- 只接 API"], "追加账本不扰动约束段");
        assert.equal(p2.notes, "旧叙述", "追加账本不扰动叙述段");
    });

    // ★ 2026-12-29 真机强制压缩实证回归（arm4）：每个会话的首次压缩 = 「有账本段、无约束段」的槽。
    //   旧实现在此形态下把账本段吞进叙述段（叙述结尾只认约束标记），再装配一份 → 槽尾账本重复两遍。
    //   上方用例的槽全是「约束 + 账本」同在，测不到这个组合。
    const ledgerOnlySlot = [
        "⟦DSC:TASK⟧ 用户指令原文（系统原样保留，压缩不改写）——「目标/下一步」须与它一致，用户对范围与时限的限定（如「先记录、以后再改」「只验证不改代码」）以其原话为准：",
        "- 最近一条：改账本功能",
        "⟦DSC:ARCHIVE-INDEX⟧ 精确细节可用 recall 工具检索本会话全量历史；以下为归档实体索引（检索关键词线索）：",
        "",
        "⟦DSC:ARCHIVE-NOTES⟧",
        "## 目标\n- x",
        LEDGER_MARK,
        ledgerBody,
    ].join("\n");

    it("有账本、无约束段的槽（首次压缩形态）：叙述段止于账本标记，账本不被吞进 notes", () => {
        const p = parseSummarySlot(ledgerOnlySlot);
        assert.equal(p.notes, "## 目标\n- x", "叙述段必须止于账本标记（旧实现切到串尾、把 ⟦DSC:LEDGER⟧ 段吞进叙述）");
        assert.equal(p.ledger, ledgerBody, "账本正文只取标记之后");
        assert.deepEqual(p.constraints, [], "无约束段时约束为空");
    });

    it("同上形态的解析 → 装配往返幂等：账本标记恒为 1 个（旧实现每往返一次多一份）", () => {
        const once = refreshLedgerInSlot(ledgerOnlySlot, ledgerBody);
        assert.equal(once.split(LEDGER_MARK).length - 1, 1, "刷新一次：账本标记 1 个");
        assert.equal(once, ledgerOnlySlot, "同文往返逐字节不变");
        const merged = mergeSummarySlot(once, "", ["c.ts"]);
        assert.equal(merged.split(LEDGER_MARK).length - 1, 1, "索引合并出口：账本标记仍 1 个");
        assert.equal(parseSummarySlot(merged).notes, "## 目标\n- x", "合并后叙述段不含账本");
        assert.equal(parseSummarySlot(merged).ledger, ledgerBody);
    });

    it("无约束、无账本的旧槽：叙述段仍切到串尾且尾随换行原样（零回归钉）", () => {
        const legacyBare = [
            "⟦DSC:ARCHIVE-INDEX⟧ 精确细节可用 recall 工具检索本会话全量历史；以下为归档实体索引（检索关键词线索）：",
            "a.ts",
            "⟦DSC:ARCHIVE-NOTES⟧",
            "旧叙述\n\n",
        ].join("\n");
        assert.equal(parseSummarySlot(legacyBare).notes, "旧叙述\n\n");
        assert.equal(parseSummarySlot(legacyBare).ledger, "");
    });
});

describe("卡 2：三条合成出口对账本段透传（LLM 改写叙述不触及）", () => {
    const LEDGER_BODY = "账本正文（应原样透传）。\n- src/x.ts ×1";
    const makeLedgeredSlot = (): string => [
        "⟦DSC:ARCHIVE-INDEX⟧ 提示行：",
        "old.ts",
        "⟦DSC:ARCHIVE-NOTES⟧",
        "## 目标\n- y",
        "⟦DSC:CONSTRAINTS⟧",
        "- 只接 API",
        LEDGER_MARK,
        LEDGER_BODY,
    ].join("\n");

    it("mergeSummarySlot：索引合并后账本段原样保留", async () => {
        const { mergeSummarySlot } = await import("@/agent/truncate.ts");
        const out = mergeSummarySlot(makeLedgeredSlot(), "", ["new.ts"]);
        const p = parseSummarySlot(out);
        assert.equal(p.ledger, LEDGER_BODY, "账本段必须经 mergeSummarySlot 透传");
        assert.ok(out.includes(LEDGER_MARK), "标记行在槽中");
    });

    it("applyConstraintProtection：约束 union 后账本段原样保留", async () => {
        const { applyConstraintProtection } = await import("@/agent/truncate.ts");
        // 新叙述的约束段缩水（缺旧行）→ 触发 union 回写路径
        const newNotes = "## 目标\n- z\n## 约束与偏好\n- (无)\n## 进度\n- [ ] y";
        const out = applyConstraintProtection(makeLedgeredSlot(), ["old.ts"], newNotes);
        const p = parseSummarySlot(out);
        assert.equal(p.ledger, LEDGER_BODY, "账本段必须经 applyConstraintProtection 透传");
        assert.deepEqual(p.constraints, ["- 只接 API"], "约束 union 照常");
    });

    it("anchorTaskInSlot：锚落槽后账本段原样保留", async () => {
        const { anchorTaskInSlot } = await import("@/agent/truncate.ts");
        const u = (content: any) => ({ role: "user", content }) as any;
        const out = anchorTaskInSlot(makeLedgeredSlot(), [u("新的实质指令：修列表页")]);
        const p = parseSummarySlot(out);
        assert.equal(p.ledger, LEDGER_BODY, "账本段必须经 anchorTaskInSlot 透传");
        assert.ok(p.task.includes("新的实质指令"), "锚照常落槽");
    });
});
