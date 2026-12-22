/**
 * @file vscode/tests/extension-import-guard.test.ts
 * @description 守门：extension.ts 禁止非 `import type` 的 `@/` 静态导入（纯源码扫描，零依赖）。
 *
 *  根因（2026-12-22 #16-② 模型冻结事故，勿再考古）：extension.ts 顶层静态 import
 *  `@/session/contentParts.ts` → llm/model.ts → deepseek/client.ts，在扩展模块加载期
 *  （activate 注入 DEEP_SEEK_MODEL / DEEP_SEEK_AUX_MODEL **之前**）把 client.ts 的
 *  MODEL_NAME / AUX_MODEL_NAME 冻结为 "deepseek-flash"——auxModel 设置在 VSCode 从未生效
 *  （压缩摘要 / 风险分类器 / 直答恒打 flash）。与 2026-11-03 工作区键错桶同向量
 *  （静态链钉死模块期状态），此处为第二受害者，本测试防第三受害者。
 *
 *  修法范式：activate 第 4 步动态 import + 模块级访问器赋值（同 inspectUsage 等既有范式）。
 *  host.ts 等**动态加载**的模块不在本守门面（activate 内 import() 在 env 注入后求值，链路合法）。
 *
 *  运行：cd src/vscode && node --import tsx --test tests/extension-import-guard.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const HERE = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(HERE, "..", "src", "extension.ts"), "utf-8");

test("守门：extension.ts 零非 type 的 @/ 静态导入（防模型常量在 env 注入前冻结——#16-②）", () => {
    // 摘掉 `import type …` 整语句（TS 擦除、无运行时链）后再扫：
    // 任何残留 `from "@/…"` 或副作用 `import "@/…"` 都会在模块加载期（env 注入前）拉起 core 静态链。
    // 混合形态 `import { type X, y } from "@/…"` 不以 import type 开头、不被摘除，照扫（正确：有运行时链）。
    const stripped = src.replace(/^import\s+type\s[^;]*?;\s*$/gm, "");
    const staticCoreImport =
        /from\s+["']@\//.test(stripped) || /^import\s+["']@\//m.test(stripped);
    assert.ok(
        !staticCoreImport,
        "extension.ts 出现 @/ 静态值导入：会在 activate 注入 env 前冻结 client.ts 的 " +
        "MODEL_NAME/AUX_MODEL_NAME（复现 auxModel 设置永不生效）。改用 activate 内动态 import + " +
        "模块级访问器赋值（同 inspectUsage 范式）。",
    );
});
