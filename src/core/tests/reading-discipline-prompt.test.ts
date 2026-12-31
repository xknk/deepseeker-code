/**
 * @file tests/reading-discipline-prompt.test.ts
 * @description #29 卡 2（2026-12-31）：调研读取纪律提示词源码扫描钉（措辞即行为契约，照
 *  plan-mode-command.test / plan-prompt.test 的扫描钉写法）。
 *  背景：12-31 会话 4926c804 调研 185 轮 / 129 次 read_file / 台账 ¥53.15 零产物：中位读取跨度
 *  101 行（工具默认上限其实是 2000 行——窄范围是模型自己传的），runAgent.ts 回头补读 17 次；
 *  含 read_file 的消息 90/113 只发一个调用。既有「并行打包」「按段读」规则因无可照抄示例、
 *  无成本归因不被 glm-5.3 采纳（对照：规则没示例=模型现场自由发挥）。钉三组新措辞在位。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CORE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("调研读取纪律 — systemPrompt 措辞扫描钉（#29 卡 2，2026-12-31）", () => {
    it("一次读够：按段读不等于每次几十行地回头补读", async () => {
        const src = await fs.readFile(path.join(CORE_ROOT, "src", "agent", "systemPrompt.ts"), "utf8");
        for (const kw of [
            "把要用的范围**一次读够**",
            "目标行号前后各多带些上下文",
            "确要修改的文件整读或大段读（read_file 单次可读 2000 行）",
            "不要一个文件分十来次、每次几十行地回头补读",
        ]) {
            assert.ok(src.includes(kw), `系统提示词应含「${kw}」`);
        }
    });

    it("并行打包带可照抄示例（四个调用同一条消息）", async () => {
        const src = await fs.readFile(path.join(CORE_ROOT, "src", "agent", "systemPrompt.ts"), "utf8");
        for (const kw of [
            "示例——同一条消息连发四个调用：read_file（config.ts 全文）、read_file（runAgent.ts 的 600-760 行）、search_grep（查 denied 一词，限定 src/core）、glob（列 tests 下全部 .test.ts）",
        ]) {
            assert.ok(src.includes(kw), `系统提示词应含「${kw.slice(0, 30)}…」`);
        }
    });

    it("成本归因一句在位（按轮数重复计费 = 最大 token 浪费源）", async () => {
        const src = await fs.readFile(path.join(CORE_ROOT, "src", "agent", "systemPrompt.ts"), "utf8");
        for (const kw of [
            "**每轮请求都会携带全部历史上下文**",
            "把整段历史按轮数重复计费——这是最大的 token 浪费源，也是调研任务轮数失控的主因",
        ]) {
            assert.ok(src.includes(kw), `系统提示词应含「${kw.slice(0, 30)}…」`);
        }
    });

    it("追加不破既有句：反碎步边界原关键词仍在（plan-prompt 钉的补集，防措辞回退）", async () => {
        const src = await fs.readFile(path.join(CORE_ROOT, "src", "agent", "systemPrompt.ts"), "utf8");
        // 2026-12-30 边界句必须原样保留（新增从句只插在其后），此处抽两句最易被改写的
        assert.ok(src.includes("找到后就去读它所在的文件（大文件读相关的那一段）"));
        assert.ok(src.includes("多个互不依赖的只读调用（读多个文件、多个检索、多个定义查询）应在同一条消息里一次性全部发出"));
    });
});

describe("CC 式每轮纪律两条（2026-12-31 晚补，用户拍板直接加完）", () => {
    it("信息够就行动 + 不重新推导已确认事实（回答准则段）", async () => {
        const src = await fs.readFile(path.join(CORE_ROOT, "src", "agent", "systemPrompt.ts"), "utf8");
        for (const kw of [
            "信息够就行动，不重新推导已确认的事实（每轮自检）",
            "不再为消除不确定多读一个文件",
            "不重读、不重跑、不重新推导",
        ]) {
            assert.ok(src.includes(kw), `系统提示词应含「${kw.slice(0, 20)}…」`);
        }
    });

    it("拿不准就现场验证（工具使用准则段，含可照抄命令形态）", async () => {
        const src = await fs.readFile(path.join(CORE_ROOT, "src", "agent", "systemPrompt.ts"), "utf8");
        for (const kw of [
            "拿不准就现场验证，不要凭猜（重要）",
            "node -e 或 python -c 跑一行",
            "计划模式里只读命令免审可直接跑",
        ]) {
            assert.ok(src.includes(kw), `系统提示词应含「${kw.slice(0, 20)}…」`);
        }
    });
});
