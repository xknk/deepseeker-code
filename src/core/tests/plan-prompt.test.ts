/**
 * @file tests/plan-prompt.test.ts
 * @description 卡 1（2026-12-29 蚂蚁 DS 漂移治理）守门：
 *  - 两宿主 ENTER_PLAN_RESEARCH_PROMPT 逐字相同且含「方案必须自足」段（计划模式入口提示，宿主各一份，
 *    漂移即静默失效——照 provider-env.test.ts 读宿主源码的办法扫描）；
 *  - truncate.ts 已批准方案前缀正则能匹配两宿主实现轮 prompt 前缀（任务锚对已批准方案有单独预算的判定源）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isApprovedPlanDirective } from "@/agent/truncate.ts";

const CORE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(CORE_ROOT, "..", "..");

/** 从宿主源码里抠出 ENTER_PLAN_RESEARCH_PROMPT 的初始化表达式并求值（两宿主拼接风格可不同，值必须相同）。 */
const extractPromptLiteral = async (relParts: string[]): Promise<string> => {
    const src = await fs.readFile(path.join(REPO_ROOT, ...relParts), "utf8");
    const key = "ENTER_PLAN_RESEARCH_PROMPT = ";
    const start = src.indexOf(key);
    assert.ok(start > 0, `${path.join(...relParts)} 应定义 ENTER_PLAN_RESEARCH_PROMPT`);
    // 表达式 = 首个 `;` 前的整段（常量为字符串拼接，串内无分号；若未来换成模板串含分号需同步本扫描）
    const exprStart = start + key.length;
    const exprEnd = src.indexOf(";", exprStart);
    assert.ok(exprEnd > exprStart, "常量初始化表达式应可整段截取");
    const expr = src.slice(exprStart, exprEnd);
    // 只放行字符串拼接表达式（防误执行任意代码）：允许 "..." / '...' / `...` 与 +
    assert.ok(/^[\s"'+`]*(?:[\s\S]*)[\s"'+`]*$/.test(expr) && !expr.includes("process.") && !expr.includes("await"),
        "表达式应为纯字符串拼接");
    return new Function(`return (${expr});`)() as string;
};

describe("卡 1a：计划模式入口提示「方案必须自足」", () => {
    it("两宿主常量逐字相同，且含自足要求的全部语义点", async () => {
        const cli = await extractPromptLiteral(["src", "cli", "src", "useChatState.ts"]);
        const vscode = await extractPromptLiteral(["src", "vscode", "src", "host.ts"]);
        assert.equal(cli, vscode, "两宿主常量必须逐字相同");
        for (const kw of [
            "方案必须自足",                          // 主旨
            "原文会随之带进实现阶段",                   // 2026-12-30：core 交接保留——点了名的文件原文带得过去
            "都写出带目录的文件路径即可，不必把原文整段抄进方案",   // 所以方案写路径即可，不必抄原文
            "也不必为了写准行号去核对框架内部实现",           // 框架内部行为拿不准的列「待确认」，不在调研期逐个核实
            "历史工具输出会被折叠",                    // 没点名的文件才会被折叠
            "逐个列出要新建或修改的文件",              // 要求 1：文件清单
            "请求/响应字段名与类型",                   // 要求 2：接口事实
            "原型表格的行列结构",                      // 要求 3：表格事实
            "既有代码（写出文件路径；行号可写可不写）",       // 要求 4：复用代码事实（2026-12-30 起不强求行号：为写准行号去核对框架内部实现会把调研拖长）
            "已定的取舍",                             // 要求 5：取舍
            "不要只写「新增 X」这类提纲",               // 反例
            // ▲ 12-29 真机收紧（arm5/arm7 实测：无此约束时模型把新文件完整代码写进方案，3800 字涨到 7284～13544 字，
            //   写方案 72s→123s，且超任务锚 8000 字预算——压缩后锚只剩前 59%）
            "不要把新文件的完整实现代码写进方案",         // 上界：方案≠实现
            "全文控制在 5000 字以内",                   // 上界：方案是给人审的，不是实现代码本身
            "在方案里点名文件与位置",                   // 现读内容的兜底
        ]) {
            assert.ok(cli.includes(kw), `提示应含「${kw}」`);
        }
    });

    it("追加段在原句之后（原句不删——重跑计划阶段的引导语义保留）", async () => {
        const cli = await extractPromptLiteral(["src", "cli", "src", "useChatState.ts"]);
        const orig = "（已进入计划模式。请以只读方式完成调研，然后调用 exit_plan_mode 提交完整实现方案。）";
        assert.ok(cli.startsWith(orig), "原句开头保留");
        assert.ok(cli.indexOf("方案必须自足") > orig.length, "自足段追加在原句之后");
    });
});

describe("系统提示词「先读全再动手」的边界（2026-12-30）", () => {
    it("治的是碎步试探，不是求全：读够要改的文件就动手，大文件读相关那一段，无关文件不必去读", async () => {
        // 真实任务里 glm-5.3 调研 66 轮、43 次读文件几乎都是整份读：旧文案「找到后立即读完整文件理解上下文」被模型理解成
        // 「相关文件都读完才写方案」。反碎步的本意（别靠搜索一个字段一个字段地试探、批量改一次成型）原样保留。
        const src = await fs.readFile(path.join(CORE_ROOT, "src", "agent", "systemPrompt.ts"), "utf8");
        for (const kw of ["先读全再动手，别把搜索当字典查（反碎步·重要）", "不要靠 search_grep 一个字段、一个用法地试探", "读够了就动手", "大文件读相关的那一段", "不必为了求全再去读", "批量规划改动，一次成型（反碎步·重要）", "先读全（要改的那些文件）→ 规划 → 批量改 → 最后统一验证"]) {
            assert.ok(src.includes(kw), `系统提示词应含「${kw}」`);
        }
        assert.ok(!src.includes("找到后立即读完整文件"), "不再要求定位后一律读完整文件");
    });
});

describe("卡 1b：已批准方案前缀判定（truncate.ts）", () => {
    it("两宿主实现轮 prompt 前缀「（用户已批准以下方案，请严格按方案开始实现）」命中", () => {
        const plan = "## 方案\n- 改 a.ts";
        const prompt = `（用户已批准以下方案，请严格按方案开始实现）：\n\n${plan}`;
        assert.ok(isApprovedPlanDirective(prompt), "CLI/VSCode 同款前缀应命中");
    });

    it("普通指令 / 方案正文（无批准前缀）不命中", () => {
        for (const t of [
            "修复登录超时的 bug",
            "## 方案\n- 改 a.ts（正文里提到「用户已批准以下方案」字样不算——非开头）",
            "（系统注入：用户上传了一张图片）",
            "",
        ]) {
            assert.equal(isApprovedPlanDirective(t), false, t.slice(0, 30));
        }
    });
});
