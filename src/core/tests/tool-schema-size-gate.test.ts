/**
 * @file tests/tool-schema-size-gate.test.ts
 * @description T4 工具表体积守门（2026-12-04）：agentTools 全量 schema 总字节数 ≤ 上限。
 *  工具表是固定前缀的大头（一万多 token），message[0] 每漂一次它就全价重付一次（trim pays twice，
 *  Kaya 语）；9 月瘦身 38.0→34.2KB 后两个多月无声回吐到 41.6KB（+22%）。守门只是让增长变成
 *  有意识的动作——不是要求现在专程瘦身。
 *  口径：agentTools 全量（不经环境过滤，口径确定），与 scripts/measure-prefix.ts 同一公式
 *  （每工具 {type, function:{name, description, parameters}} 逐个 JSON.stringify 计 UTF-8 字节求和）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// —— 沙盒先于一切动态 import（config 模块加载期即读 dataDir）——
const SANDBOX = await fs.mkdtemp(path.join(os.tmpdir(), "dsc-tool-size-gate-"));
process.env.DEEPSEEKER_CODE_DATA_DIR = SANDBOX;
process.env.WORKSPACE_ROOT = SANDBOX;

const { agentTools } = await import("@/tool/index.ts");

/** 上限（UTF-8 字节）：45,000（2026-12-04 拍板；当时实测 41.6KB，留 ~3KB 余量）。
 *  有意调高时必须留痕：在本行下方注释写明原因（新增/加长的工具、为何值得全价进固定前缀）与新值。 */
const MAX_SCHEMA_BYTES = 46_200;
// ↑ 45,000 → 45,500（2026-12-16，feat/computer-use P1）：computer-use 工具面新增 scroll（滚轮，
//  方案 §4 P1 行）并为其动作类补监督式安全面文案（硬性禁区/高危确认/让渡指引，模型面必需）。
//  已先做三轮描述收紧（44,429→45,031 被顶破前的 reclaimed ~350B），余 31B 无害差额走守门自身的
//  「有意调高留痕」出路，不继续抠字损引导质量。
// ↑ 45,500 → 46,200（2026-12-16，feat/computer-use P2）：新增窗口管理两工具 list_windows /
//  activate_window（Win32 EnumWindows/SetForegroundWindow 确定性切换，用户真机反馈「每次先搜索
//  而非直切已开窗口」的对症解）。两工具描述已收紧一轮（净增 ~790B→~650B），45,927 顶破旧上限
//  427B 属功能净增非失控；继续抠字会伤「到达优先级」行为引导，不取。

const schemaBytes = (t: any): number =>
    Buffer.byteLength(JSON.stringify({
        type: t.type,
        function: { name: t.function.name, description: t.function.description, parameters: t.function.parameters },
    }), "utf8");

describe("T4 工具表体积守门", () => {
    it(`agentTools 全量 schema 总字节 ≤ ${MAX_SCHEMA_BYTES}（measure-prefix 同公式）`, () => {
        assert.ok(agentTools.length > 0, "工具注册表为空——import 链断了，守门失义，先修 import 再看数字");
        const total = agentTools.reduce((sum: number, t: any) => sum + schemaBytes(t), 0);
        assert.ok(
            total <= MAX_SCHEMA_BYTES,
            `工具 schema 总量 ${total} 字节，越过上限 ${MAX_SCHEMA_BYTES}（超出 ${total - MAX_SCHEMA_BYTES}）。两条出路：\n` +
            `  ① 瘦身：收窄描述措辞 / 砍冗余字段，先用 scripts/measure-prefix.ts 看 Top 大户再动手；\n` +
            `  ② 有意识调高上限：改本文件 MAX_SCHEMA_BYTES 并在注释与 commit message 写明原因（哪个工具、为何值得全价进固定前缀）.`,
        );
    });
});
