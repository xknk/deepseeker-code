/**
 * @file tests/auto-mode-plan-scan.test.ts
 * @description 卡 4（计划模式对齐 Claude Code 2026-12-30，拍板点①=自动批准并执行）CLI 宿主守门：
 *  approveAndImplement 顶部 autoMode 分流——不等用户点、走「批准 + 自动执行」同一条路、发不打断提示
 *  （含方案文件路径）；autoMode 关着时方案审批模态路径原样保留。useChatState 是 React hook（Ink TUI），
 *  无法直 import 渲染——源码结构守门（approval-deny-note-scan 同范式）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string): string => fs.readFileSync(path.join(PKG_ROOT, rel), "utf8").replace(/\r\n/g, "\n");

describe("卡 4 CLI 宿主：自动模式方案自动批准并执行（源码结构守门）", () => {
    const ucs = read("src/useChatState.ts");

    it("approveAndImplement 顶部 autoMode 分流：不弹审批模态、走批准+自动执行同一条路", () => {
        const fn = ucs.slice(ucs.indexOf("const approveAndImplement = useCallback"));
        const head = fn.slice(0, fn.indexOf("const res = await setPlan(plan)"));
        assert.match(head, /if \(autoModeRef\.current\) \{/, "分流在 setPlan（弹模态）之前");
        assert.match(head, /autoPlanApproved\(planFile\)/, "发不打断的提示（含方案文件路径）");
        assert.match(head, /planFilePath\(sid\)/, "提示带方案文件路径（core 单一实现）");
        assert.match(head, /请严格按方案开始实现/, "实现轮 prompt 与人工批准同款前缀（形态红线）");
        assert.match(head, /runOnce\(sid, [\s\S]{0,80}, false, true\)/, "autoApprove=true（免审批实现轮，等价 autoExecute）");
        assert.doesNotMatch(head, /setPlan\(/, "autoMode 下不弹方案审批模态");
    });

    it("autoMode 关闭的原路径保留：setPlan 弹模态 + 等用户决策不变", () => {
        const fn = ucs.slice(ucs.indexOf("const approveAndImplement = useCallback"));
        assert.match(fn, /await setPlan\(plan\)/, "原审批模态路径保留");
        assert.match(fn, /planModeRef\.current = true; \/\/ 留在计划模式/, "拒绝=继续规划语义不变");
    });

    it("i18n：autoPlanApproved 双语键齐全（zh/en 各一条）", () => {
        const s = read("src/strings.ts");
        assert.match(s, /autoPlanApproved: \(planFile: string\) => string/, "StringDict 类型声明");
        assert.equal(s.match(/autoPlanApproved: \(planFile: string\) => `/g)?.length, 2, "zh 与 en 实现各一条（模板串形态）");
    });
});
