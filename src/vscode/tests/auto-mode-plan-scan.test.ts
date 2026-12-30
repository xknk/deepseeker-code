/**
 * @file tests/auto-mode-plan-scan.test.ts
 * @description 卡 4（计划模式对齐 Claude Code 2026-12-30，拍板点①=自动批准并执行）VSCode 宿主守门：
 *  presentPlanAndImplement 顶部 autoMode 分流——不等用户点、走「批准 + 自动执行」同一条路、发不打断提示
 *  （含方案文件路径）；autoMode 关着时方案条路径原样保留。界面部分（真实 VS Code 窗口点验）按规格 §六 人手做。
 *  host.ts 依赖 vscode API 无法直 import——源码结构守门（stick-pause-scan / thinking-stream-no-flicker-scan 同范式）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const EXT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string): string => fs.readFileSync(path.join(EXT_ROOT, rel), "utf8").replace(/\r\n/g, "\n");

describe("卡 4 VSCode 宿主：自动模式方案自动批准并执行（源码结构守门）", () => {
    const host = read("src/host.ts");

    it("presentPlanAndImplement 顶部 autoMode 分流：不弹方案条、走批准+自动执行同一条路", () => {
        const fn = host.slice(host.indexOf("private async presentPlanAndImplement"));
        const head = fn.slice(0, fn.indexOf("const res = await new Promise<PlanResolution>"));
        assert.match(head, /if \(this\.autoMode\) \{/, "分流在弹方案条之前（autoMode 关着才走原逻辑）");
        assert.match(head, /autoPlanApproved/, "发不打断的提示（含方案文件路径）");
        assert.match(head, /planFilePath\(this\.sessionId \?\? ""\)/, "提示带方案文件路径（core 单一实现）");
        assert.match(head, /请严格按方案开始实现/, "实现轮 prompt 与人工批准同款前缀（形态红线）");
        assert.match(head, /this\.runOnce\([\s\S]{0,80}, false, true\)/, "autoApprove=true（免审批实现轮，等价 autoExecute）");
        assert.doesNotMatch(head, /onPlan\(/, "autoMode 下不弹方案条");
    });

    it("autoMode 关闭的原路径保留：弹方案条 + 等用户决策逐字节不变", () => {
        const fn = host.slice(host.indexOf("private async presentPlanAndImplement"));
        assert.match(fn, /this\.callbacks\.onPlan\(plan\)/, "原方案条回调保留");
        assert.match(fn, /new Promise<PlanResolution>/, "仍等 PlanResolution（非 auto 行为不变）");
    });

    it("i18n：autoPlanApproved 双语键齐全（zh/en 键集一致）", () => {
        const i18n = read("src/i18n.ts");
        assert.match(i18n, /autoPlanApproved: \(planFile: string\)/, "双语键（两表各一，函数形态）");
        assert.equal(i18n.match(/autoPlanApproved:/g)?.length, 2, "zh 与 en 各一条");
    });
});
