/**
 * @file tests/plan-auto-mode.test.ts
 * @description 卡 4（计划模式对齐 Claude Code 2026-12-30）：自动模式出方案、不等人。
 *  - ask_question 在 permissionMode==='auto' 下不弹阻塞模态——自动选第一个选项（模型的建议），
 *    回执告知按建议继续并把问题补进方案文件（两处拍板点②：用户 12-30 确认「自动按建议继续」）；
 *  - 非自动模式行为逐字节不变（有提问通道照常作答、无通道回「不支持」——批处理无人值守形态）；
 *  - 批处理保险（结构守门）：batchRunner 不接 requestQuestion / planMode——工单正文就是方案，
 *    ask_question 回「不支持」模型回退、enter_plan_mode 终结本轮自然收尾，均不卡。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ★ 走 "@/" 别名导入：与 core 内部代码同 specifier → 同一模块实例（tsx 双实例坑）。
const { askTools } = await import("@/tool/registry/ask.ts");

const askExecute = (askTools[0] as any).function.execute as (args: any, ctx?: any) => Promise<any>;
/** execute 返回：成功路径是 string、失败路径是结构化 ToolExecuteResult（content 字段）——统一成文本断言。 */
const textOf = (out: any): string => (typeof out === "string" ? out : String(out?.content ?? JSON.stringify(out)));
const OPTS = [
    { label: "按建议继续", description: "模型的建议" },
    { label: "另选一条路" },
];

describe("卡 4：自动模式 ask_question 不等人（拍板点②=自动按建议继续）", () => {
    it("auto：不弹模态、自动选第一个选项，回执含建议项与「补进方案文件」引导", async () => {
        let asked = 0;
        const out = textOf(await askExecute({ question: "缓存选 Redis 还是内存？", options: OPTS }, { permissionMode: "auto", requestQuestion: async () => { asked++; return { selected: ["另选一条路"] }; } }));
        assert.equal(asked, 0, "auto 下不得挂起提问模态（requestQuestion 不被调）");
        assert.ok(out.includes("自动模式"), `回执标注自动模式：${out}`);
        assert.ok(out.includes("按建议继续"), "选中的是第一个选项（模型的建议）");
        assert.ok(!out.includes("另选一条路"), "不是用户所选（用户根本没答）");
        assert.ok(out.includes("需要用户决定的问题"), "引导补记进方案文件");
    });

    it("非 auto + 无 requestQuestion（批处理/无人值守形态）→ 回「不支持」，模型回退纯文本（现状不变）", async () => {
        const out = textOf(await askExecute({ question: "q", options: OPTS }, { permissionMode: undefined }));
        assert.ok(out.includes("不支持") || out.toLowerCase().includes("not supported"), `现状回执：${out}`);
    });

    it("非 auto + 有提问通道 → 照常等作答（回执形态逐字节不变）", async () => {
        let asked = 0;
        const out = textOf(await askExecute({ question: "q", options: OPTS }, { permissionMode: undefined, requestQuestion: async () => { asked++; return { selected: ["另选一条路"] }; } }));
        assert.equal(asked, 1, "挂起提问一次");
        assert.ok(out.includes("另选一条路"), "用户所选原样回执");
        assert.ok(!out.includes("自动模式"), "非 auto 回执不带自动模式标注");
    });

    it("批处理保险（结构守门）：batchRunner 不接 requestQuestion 与 planMode——两路现状均不卡", () => {
        // batchRunner 的 handleUnifiedChat opts 只接 requestApproval/onUIEvent/budgetYuan/toolSchemas：
        // 不接 requestQuestion → ask_question 回「不支持」、模型回退（上方用例已钉）；
        // 不传 planMode → 缺省 false，模型调 enter_plan_mode 只发终结信号、本轮自然收尾（无人消费也不挂起）。
        const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
        const br = fs.readFileSync(path.join(repoRoot, "src", "cli", "src", "batchRunner.ts"), "utf8").replace(/\r\n/g, "\n");
        assert.doesNotMatch(br, /requestQuestion/, "批处理不接提问通道（接了反而会挂起等人）");
        assert.doesNotMatch(br, /planMode:\s*true/, "批处理不进计划模式（工单正文就是方案）");
    });
});
