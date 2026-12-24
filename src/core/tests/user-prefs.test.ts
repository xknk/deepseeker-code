/**
 * @file tests/user-prefs.test.ts
 * @description 跨重启偏好单源（prefs.json，2026-12-24）守门：
 *  1) userPrefs 叶子行为：缺失/坏 JSON → {}；update 保留兄弟字段；dataDir 重定向。
 *  2) 双宿主单源接线（源码扫描）：CLI prefs.ts 委托叶子（不再自带文件路径/原子写）；VSCode extension.ts
 *     三恢复点（locale/model/planModel）均 workspaceState 迁移回退 > prefs 缓存、三保存点双写。
 *  3) 「换抽屉」端到端：模拟未命名工作区窗口重启（workspaceState 全新为空）→ 偏好仍从 prefs.json 恢复。
 * 沙盒惯例：dataDir 指向临时目录；@/ 同源 specifier 动态导入。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SANDBOX = await fs.mkdtemp(path.join(os.tmpdir(), "dsc-user-prefs-"));
process.env.DEEPSEEKER_CODE_DATA_DIR = SANDBOX;

const { readUserPrefs, updateUserPrefs } = await import("@/config/userPrefs.ts");

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

describe("userPrefs 叶子行为", () => {
    it("文件缺失 → {}；update 后往返、保留兄弟字段", async () => {
        assert.deepEqual(readUserPrefs(), {}, "缺失容错");
        await updateUserPrefs({ model: "glm-5.3-flash" });
        await updateUserPrefs({ planModel: "glm-5.3" }); // 第二次写不得抹掉 model
        assert.deepEqual(readUserPrefs(), { model: "glm-5.3-flash", planModel: "glm-5.3" }, "read-modify-write 保留兄弟键");
    });

    it("undefined 值=移除键（/plan-model off 语义）；坏 JSON → {} 不抛", async () => {
        await updateUserPrefs({ planModel: undefined });
        assert.equal(readUserPrefs().planModel, undefined, "undefined 移除键");
        assert.equal(readUserPrefs().model, "glm-5.3-flash", "兄弟键不受影响");
        await fs.writeFile(path.join(SANDBOX, "prefs.json"), "{broken", "utf8");
        assert.deepEqual(readUserPrefs(), {}, "坏 JSON 容错");
    });
});

describe("双宿主单源接线（源码扫描）", () => {
    it("CLI prefs.ts 委托叶子，不再自带实现", async () => {
        const src = await fs.readFile(path.join(REPO_ROOT, "src", "cli", "src", "prefs.ts"), "utf8");
        assert.match(src, /from "@\/config\/userPrefs\.ts"/, "委托 core 叶子");
        assert.ok(!src.includes("atomicWriteJSON"), "原子写实现上收到叶子（防双实现漂移）");
        assert.ok(!src.includes("PREFS_FILE"), "文件路径常量上收（防两处路径口径分叉）");
    });

    it("VSCode 三恢复点（迁移回退 > prefs）+ 三保存点双写 + 红线（入口无 core 静态 import）", async () => {
        const src = await fs.readFile(path.join(REPO_ROOT, "src", "vscode", "src", "extension.ts"), "utf8");
        assert.match(src, /workspaceState\?\.get<string>\("deepseekerCode\.locale"\)\s*\n?\s*\?\?[^;]*userPrefsCache\.locale/, "locale 恢复：workspaceState 回退 > prefs");
        assert.match(src, /workspaceState\?\.get<string>\("deepseekerCode\.model"\)\s*\n?\s*\?\?[^;]*userPrefsCache\.model/, "model 恢复：同款");
        assert.match(src, /workspaceState\?\.get<string>\("deepseekerCode\.planModel"\)\s*\n?\s*\?\?[^;]*userPrefsCache\.planModel/, "planModel 恢复：同款");
        assert.equal((src.match(/userPrefsUpdate\?\.\(/g) ?? []).length, 3, "三保存点双写 prefs.json");
        assert.match(src, /await import\("@\/config\/userPrefs\.ts"\)/, "叶子经动态 import（chdir 前安全）");
        assert.ok(!/^import .@\//m.test(src), "红线：扩展入口无 core 静态 import");
    });
});

describe("「换抽屉」端到端（未命名工作区窗口重启模拟）", () => {
    it("workspaceState 全新为空（新窗口 storage 身份）→ 偏好仍从 prefs.json 恢复", async () => {
        // 上一 describe 已写坏 prefs.json——重写为合法内容模拟「上个窗口保存过的偏好」
        await fs.writeFile(path.join(SANDBOX, "prefs.json"), JSON.stringify({
            locale: "zh", model: "glm-5.3-flash", planModel: "glm-5.3",
        }), "utf8");
        // 模拟新窗口 activate：重读缓存（extension step 2 同款）+ workspaceState 空（?? 链同 adoptPanel）
        const cache = readUserPrefs();
        const wsGet = (_k: string) => undefined; // 未命名工作区新 hash：任何键都取不到
        const restoredModel = wsGet("deepseekerCode.model") ?? (typeof cache.model === "string" && cache.model ? cache.model : undefined);
        const restoredPlan = wsGet("deepseekerCode.planModel") ?? (typeof cache.planModel === "string" && cache.planModel ? cache.planModel : undefined);
        const restoredLocale = wsGet("deepseekerCode.locale") ?? (typeof cache.locale === "string" ? cache.locale : undefined);
        assert.equal(restoredModel, "glm-5.3-flash", "model 跨「换抽屉」恢复");
        assert.equal(restoredPlan, "glm-5.3", "planModel 跨「换抽屉」恢复（用户 12-24 报障点）");
        assert.equal(restoredLocale, "zh", "locale 跨「换抽屉」恢复");
    });
});
