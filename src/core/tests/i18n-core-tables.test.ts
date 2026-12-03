/**
 * @file tests/i18n-core-tables.test.ts
 * @description #15 core 屏显串双语词表闸门（2026-12-03）：core 侧新增词表（zh/en）三重钉死——
 *   ① zh/en 键集双向相等（同 tests/i18n-parity.test.ts 的口径；缺键在 en 界面静默渲染中文，无报错无日志）；
 *   ② en 侧纯度：en 值（静态串或函数模板源码）不得含 CJK——钉死「抄 zh 进 en 槽」的施工失误；
 *   ③ 自检 fixture：构造坏表证明两项检查真的会红（防提取空转/断言写反的假绿）。
 *  覆盖面：tool/registry/strings/ 目录动态枚举（一词表一源文件，fork 增文件自动纳入）+
 *  散装域词表显式清单（agent/tool/serve/mcp/hooks/memory/commands/session）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** 仓库根（tests → core → src → 根）。 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const CORE_SRC = path.join(ROOT, "src", "core", "src");

const CJK = /[一-鿿]/;

type LocaleTableLike = { zh: Record<string, unknown>; en: Record<string, unknown> };

/** 从模块命名空间里收出所有 *_STRINGS 导出（一词表文件恒一表，收出多个也逐个验）。 */
const collectTables = (ns: Record<string, unknown>, label: string): Array<[string, LocaleTableLike]> => {
    const out: Array<[string, LocaleTableLike]> = [];
    for (const [k, v] of Object.entries(ns)) {
        if (!k.endsWith("_STRINGS") || typeof v !== "object" || v === null) continue;
        const t = v as Record<string, unknown>;
        assert.ok(typeof t.zh === "object" && t.zh !== null && typeof t.en === "object" && t.en !== null,
            `${label}.${k}：缺 zh/en 两侧之一（表结构破坏）`);
        out.push([`${label}.${k}`, t as unknown as LocaleTableLike]);
    }
    assert.ok(out.length >= 1, `${label}：未找到任何 *_STRINGS 导出（词表命名公约被破坏或提取失配）`);
    return out;
};

/** 键集双向相等 + 非空下限。 */
const assertParity = (label: string, t: LocaleTableLike, minKeys: number): void => {
    const zh = Object.keys(t.zh);
    const en = Object.keys(t.en);
    assert.ok(zh.length >= minKeys, `${label}：zh 键数 ${zh.length} < 下限 ${minKeys}（提取失配或表被清空）`);
    const missingInEn = zh.filter(k => !(k in t.en)).sort();
    const missingInZh = en.filter(k => !(k in t.zh)).sort();
    assert.ok(missingInEn.length === 0 && missingInZh.length === 0,
        `${label} zh/en 键集不一致：en 缺 [${missingInEn.join(", ")}]；zh 缺 [${missingInZh.join(", ")}]`);
};

/**
 * en 纯度白名单：**有意**跨语言保留 CJK 字形的键（均为解析契约锚点，非翻译遗漏）——
 *  fsStrings anchorRemoved/anchorAdded：CLI diffView.parseApprovalDiff 按 `【减少】:`/`【增加】:` 字面量
 *  切分审批 detail（固定格式契约，见 fsStrings.ts 头注）。新增有意保留项须在此登记并注明契约方。
 */
const EN_CJK_ALLOWED: Record<string, Set<string>> = {
    "fsStrings.ts.FS_STRINGS": new Set(["anchorRemoved", "anchorAdded"]),
};

/** en 纯度：静态串本体、函数模板源码（toString 保留模板字面量内容）都不得含 CJK（白名单键除外）。 */
const assertEnPure = (label: string, t: LocaleTableLike): void => {
    const offenders: string[] = [];
    const tableLabel = label.includes("/") ? label.split("/").pop()! : label;   // 「fsStrings.ts.FS_STRINGS」形（剥目录前缀，保文件名防跨文件同名表误伤）
    const allowed = EN_CJK_ALLOWED[tableLabel] ?? new Set<string>();
    for (const [k, v] of Object.entries(t.en)) {
        if (allowed.has(k)) continue;
        const text = typeof v === "string" ? v : typeof v === "function" ? v.toString() : "";
        if (CJK.test(text)) offenders.push(k);
    }
    assert.ok(offenders.length === 0, `${label}.en 含 CJK 的键（zh 文案误抄进 en 槽）：${offenders.join(", ")}`);
};

/** 显式清单（散装域词表）：相对 CORE_SRC 的路径 + 最少键数下限（低于即疑提取失配）。 */
const SCATTERED: Array<[string, number]> = [
    ["agent/strings.ts", 30],
    ["tool/strings.ts", 30],
    ["serve/strings.ts", 1],
    ["commands/strings.ts", 3],
    ["tool/mcp/strings.ts", 10],
    ["hooks/strings.ts", 10],
    ["memory/strings.ts", 3],
    ["commands/loaderStrings.ts", 3],
    ["session/exportStrings.ts", 3],
    ["agent/bgToolStrings.ts", 3],
];

describe("i18n core tables — #15 词表闸门（键集 parity + en 纯度）", () => {
    it("tool/registry/strings/ 目录全量词表（动态枚举，新增文件自动纳入）", async () => {
        const dir = path.join(CORE_SRC, "tool", "registry", "strings");
        const files = fs.readdirSync(dir).filter(f => f.endsWith(".ts") && !f.endsWith(".test.ts"));
        assert.ok(files.length >= 10, `registry/strings/ 词表文件数异常（${files.length}）——施工未完成或目录被挪`);
        for (const f of files) {
            const mod = await import(pathToFileURL(path.join(dir, f)).href) as Record<string, unknown>;
            for (const [label, t] of collectTables(mod, `registry/strings/${f}`)) {
                assertParity(label, t, 1);
                assertEnPure(label, t);
            }
        }
    });

    it("散装域词表（agent/tool/serve/commands/mcp/hooks/memory/session）", async () => {
        for (const [rel, minKeys] of SCATTERED) {
            const p = path.join(CORE_SRC, rel);
            if (!fs.existsSync(p)) continue;   // 未施工的域词表暂不红（最终验收以全量扫描测试钉死）
            const mod = await import(pathToFileURL(p).href) as Record<string, unknown>;
            for (const [label, t] of collectTables(mod, rel)) {
                assertParity(label, t, minKeys);
                assertEnPure(label, t);
            }
        }
    });

    it("自检：en 抄了 zh 必红、缺键必红（防断言写反/空转假绿）", async () => {
        const BAD = {
            zh: { ok: "正常", only: "仅中文" },
            en: { ok: "误抄中文", missing: "x" },
        };
        assert.throws(() => assertParity("fixture", BAD as unknown as LocaleTableLike, 1),
            (e: unknown) => /键集不一致/.test((e as Error).message));
        assert.throws(() => assertEnPure("fixture", BAD as unknown as LocaleTableLike),
            (e: unknown) => /含 CJK/.test((e as Error).message) && /\bok\b/.test((e as Error).message));
        assert.throws(() => assertParity("fixture", { zh: {}, en: {} } as unknown as LocaleTableLike, 1),
            (e: unknown) => /下限/.test((e as Error).message));
    });
});
