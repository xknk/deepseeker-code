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
const MAX_SCHEMA_BYTES = 45_000;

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
