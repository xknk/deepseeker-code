/**
 * @file tests/plan-converge-prompt.test.ts
 * @description #30（2026-12-31）计划模式调研收敛——提示词层源码扫描钉（措辞即行为契约）。
 *  背景：真机 1a06dbc1 计划模式 49 轮 0 次写方案文件、0 次 exit_plan_mode（「边查边写」静态指令无状态
 *  反馈，模型一路「全查完再写」永不收敛）。钉三处：系统提示词【计划模式】段的硬节奏与查实口径；
 *  VSCode host / CLI useChatState 两份入口提示追加句逐字一致（双宿主同步）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

describe("计划模式收敛提示（#30，2026-12-31）", () => {
    it("系统提示词【计划模式】段：边查边写硬节奏 + 完成判据 + 查实口径", async () => {
        const src = await fs.readFile(path.join(ROOT, "src/core/src/agent/systemPrompt.ts"), "utf8");
        for (const kw of [
            "边查边写是硬节奏（重要）",
            "调研完成的判据 = 方案文件每一节都有内容（没查清的写进「待确认」一节），不是把一切查清",
            "读点名的行段（前后各多带十来行）即算查实，不展开读全文",
            "规格没点名的文件不要为了求全去读",
        ]) {
            assert.ok(src.includes(kw), `系统提示词应含「${kw.slice(0, 24)}…」`);
        }
    });

    it("双宿主入口提示同步追加收敛句（host.ts 与 useChatState.ts 逐字一致）", async () => {
        const kw = "调研完成的判据是方案文件每一节都非空：边查边写，查完一部分就写进方案文件一部分，不要攒到最后一起写；任务书/规格已给行号的改动点，读点名行段即算查实，不展开读全文、不读未点名文件。";
        const host = await fs.readFile(path.join(ROOT, "src/vscode/src/host.ts"), "utf8");
        const cli = await fs.readFile(path.join(ROOT, "src/cli/src/useChatState.ts"), "utf8");
        assert.ok(host.includes(kw), "host.ts 应含追加句");
        assert.ok(cli.includes(kw), "useChatState.ts 应含追加句");
    });

    it("PLAN_WRAP 空文件命令式文案在调度器源码在位（机制层与提示词层同契约）", async () => {
        const src = await fs.readFile(path.join(ROOT, "src/core/src/agent/agentNudges.ts"), "utf8");
        for (const kw of [
            "方案文件至今还是空的",
            "每查完一部分就写一部分",
            "没有可提交的方案",
        ]) {
            assert.ok(src.includes(kw), `agentNudges 应含「${kw}」`);
        }
    });
});
