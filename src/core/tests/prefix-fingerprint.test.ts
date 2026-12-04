/**
 * @file tests/prefix-fingerprint.test.ts
 * @description 前缀分段指纹（P0 缓存诊断）定义钉死（缓存塌方治理 M1 首步，2026-11-04）：
 *  - sumHash = sha1short(message[1].content)——【摘要槽内容 hash】。这是 2026-11-04 r53/r54 回算
 *    口径疑云的根源结论：全天恒 da39a3ee5e = 摘要槽从未被写过（排除「压缩槽改写」候选根因），
 *    分歧点必在 message[2]+ 的活动历史。本文件把定义钉进测试，防止未来重排消息/换槽位时定义漂移。
 *  - sysHash = sha1short(message[0].content)；toolsHash = sha1short(JSON.stringify(cleanedToolSchemas))
 *    （带 WeakMap 缓存）；msgCount = message.length。
 *
 *  纯函数单测，无落盘依赖——但 streamInference 模块加载链含 config（读 dataDir），
 *  故仍走「env 沙盒先于动态 import」惯例，与其他测试文件一致。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// —— 沙盒先于一切动态 import（config 模块加载期即读 dataDir）——
const SANDBOX = await fs.mkdtemp(path.join(os.tmpdir(), "dsc-prefix-fp-"));
process.env.DEEPSEEKER_CODE_DATA_DIR = SANDBOX;
process.env.WORKSPACE_ROOT = SANDBOX;

const { buildPrefixFingerprint, splitSystemSegments } = await import("@/agent/streamInference.ts");

/** sha1('') 前 10 位十六进制（空摘要槽的 sumHash 恒值——2026-11-04 全天 trace 实证值）。 */
const EMPTY_SHA1 = "da39a3ee5e";

describe("buildPrefixFingerprint：前缀分段指纹定义钉死（缓存塌方治理 M1）", () => {
    it("sumHash = sha1short(摘要槽 content)：空槽 → da39a3ee5e", () => {
        const message: any[] = [
            { role: "system", content: "SYS-CONTENT" },
            { role: "system", content: "" }, // 摘要槽（空，未压缩过的会话常态）
            { role: "user", content: "hello" },
        ];
        const fp = buildPrefixFingerprint(message, []);
        assert.equal(fp.sumHash, EMPTY_SHA1, "sumHash 定义 = message[1].content 的 sha1 短哈希；空槽恒 da39a3ee5e");
    });

    it("摘要槽改写 → sumHash 变、sysHash 不变（前缀击穿从 message[1] 起的可判依据）", () => {
        const mk = (slot: string): any[] => [
            { role: "system", content: "SYS-CONTENT" },
            { role: "system", content: slot },
            { role: "user", content: "hello" },
        ];
        const before = buildPrefixFingerprint(mk(""), []);
        const after = buildPrefixFingerprint(mk("⟦DSC:ARCHIVE-INDEX⟧\n- src/a.ts\n⟦DSC:ARCHIVE-NOTES⟧\n压缩叙述"), []);
        assert.notEqual(before.sumHash, after.sumHash, "槽内容变了 sumHash 必变");
        assert.equal(before.sysHash, after.sysHash, "message[0] 未动 → sysHash 稳定（压缩只改槽不碰 system 段）");
        assert.notEqual(after.sumHash, EMPTY_SHA1, "非空槽不再是空哈希");
    });

    it("toolsHash：同 schema 对象重复调用走 WeakMap 缓存同值；不同 schema → 不同值", () => {
        const schemas = [{ name: "read_file", description: "read a file" }];
        const message: any[] = [
            { role: "system", content: "SYS" },
            { role: "user", content: "go" },
        ];
        const a = buildPrefixFingerprint(message, schemas);
        const b = buildPrefixFingerprint(message, schemas); // 同一对象引用 → 缓存命中
        assert.equal(a.toolsHash, b.toolsHash, "同对象同值（WeakMap 缓存）");
        const c = buildPrefixFingerprint(message, [{ name: "read_file", description: "read a file" }]);
        assert.equal(c.toolsHash, a.toolsHash, "同内容不同引用 → JSON 序列化同值");
        const d = buildPrefixFingerprint(message, [{ name: "other_tool" }]);
        assert.notEqual(d.toolsHash, a.toolsHash, "不同 schema → 不同 toolsHash（工具表分歧可判）");
    });

    it("msgCount = message.length；sysHash 随 message[0] 内容变化", () => {
        const base: any[] = [
            { role: "system", content: "SYS-A" },
            { role: "system", content: "" },
            { role: "user", content: "x" },
        ];
        const fp1 = buildPrefixFingerprint(base, []);
        const fp2 = buildPrefixFingerprint([...base, { role: "assistant", content: "done" }], []);
        assert.equal(fp1.msgCount, 3);
        assert.equal(fp2.msgCount, 4);
        assert.notEqual(fp1.sysHash, buildPrefixFingerprint([{ role: "system", content: "SYS-B" }, ...base.slice(1)], []).sysHash,
            "message[0] 内容变 → sysHash 变（注入漂移可判）");
    });
});

describe("T1 分段增字段（sysSegs / toolsCount，2026-12-04）：sysHash 一漂可定位到段", () => {
    const fpOf = (sys: string, schemas: any[] = []) =>
        buildPrefixFingerprint([{ role: "system", content: sys }, { role: "user", content: "go" }] as any[], schemas);

    it("无 fence → 只有 tpl 一段，且 tpl 的哈希等于 sysHash", () => {
        const fp = fpOf("PLAIN TEMPLATE HEAD");
        assert.deepEqual(fp.sysSegs.map(([n]) => n), ["tpl"]);
        assert.equal(fp.sysSegs[0][1], fp.sysHash, "唯一段覆盖全文 → 段哈希 == sysHash");
    });

    it("3 个 fence → 4 段，顺序、段名正确；非注入形态的 ⟦DSC:…⟧ 字样不切", () => {
        const sys = "TPL\n\n⟦DSC:LOCALE⟧\nlocale body\n\n⟦DSC:MEMORY⟧\nmemory body\n\n⟦DSC:SKILL_CATALOG⟧\nskills body";
        const fp = fpOf(sys);
        assert.deepEqual(fp.sysSegs.map(([n]) => n), ["tpl", "LOCALE", "MEMORY", "SKILL_CATALOG"], "段名按 fence 顺序，首段恒 tpl");
        // 正文里引用 fence 字样（缺 \n\n 前缀或 \n 后缀）不构成注入边界
        const quoted = "head\n\n⟦DSC:LOCALE⟧\nbody citing ⟦DSC:MEMORY⟧ inline and\n⟦DSC:OTHER⟧\ttail";
        assert.deepEqual(fpOf(quoted).sysSegs.map(([n]) => n), ["tpl", "LOCALE"],
            "行中引用/形态不合（\\n 后缀缺失、制表符）不切——与注入器同一假设：fence 是罕用串");
    });

    it("只改一个 fence 的正文 → 只有那一段哈希变、其余不变；sysHash 变", () => {
        const mk = (memoryBody: string): string =>
            `TPL\n\n⟦DSC:LOCALE⟧\nlocale body\n\n⟦DSC:MEMORY⟧\n${memoryBody}`;
        const before = fpOf(mk("mem v1"));
        const after = fpOf(mk("mem v2"));
        const names = ["tpl", "LOCALE", "MEMORY"];
        for (const n of names) {
            const h1 = before.sysSegs.find(([nm]) => nm === n)![1];
            const h2 = after.sysSegs.find(([nm]) => nm === n)![1];
            if (n === "MEMORY") assert.notEqual(h1, h2, `段 ${n} 正文变 → 该段哈希必变`);
            else assert.equal(h1, h2, `段 ${n} 未动 → 哈希不变（分段隔离，v1=${h1} v2=${h2}）`);
        }
        assert.notEqual(before.sysHash, after.sysHash, "任一段变 → sysHash 必变（sysHash 是全文哈希）");
    });

    it("两个 fence 互换顺序 → sysSegs 顺序随之变（段哈希值不变，位置敏感）", () => {
        const mk = (a: string, b: string): string => `TPL\n\n⟦DSC:${a}⟧\nA body\n\n⟦DSC:${b}⟧\nB body`;
        const fp = fpOf(mk("LOCALE", "MEMORY"));
        const swapped = fpOf(mk("MEMORY", "LOCALE"));
        assert.deepEqual(fp.sysSegs.map(([n]) => n), ["tpl", "LOCALE", "MEMORY"]);
        assert.deepEqual(swapped.sysSegs.map(([n]) => n), ["tpl", "MEMORY", "LOCALE"], "顺序互换 → sysSegs 顺序随之变");
        assert.notEqual(fp.sysHash, swapped.sysHash, "全文哈希区分顺序");
    });

    it("无损：切出的各段拼回等于原文（含边界形态各位置的样本）", () => {
        const samples = [
            "PLAIN",
            "",
            "HEAD\n\n⟦DSC:LOCALE⟧\nbody",
            "HEAD\n\n⟦DSC:LOCALE⟧\nbody\n\n⟦DSC:MEMORY⟧\ntail",
            "\n\n⟦DSC:LOCALE⟧\nno-template-head",
            "HEAD\n\n⟦DSC:LOCALE⟧\nbody ends with newline\n\n⟦DSC:MEMORY⟧\ntail",
            "HEAD\n\n⟦DSC:MEMORY⟧\nquoted ⟦DSC:LOCALE⟧ stays inside segment",
        ];
        for (const s of samples) {
            const segs = splitSystemSegments(s);
            assert.equal(segs.map(([, t]) => t).join(""), s, `拼回恒等：${JSON.stringify(s)}`);
        }
    });

    it("toolsCount = 传入 schema 数组长度；sysSegs 哈希公式 = sha1short（与空串恒值互证）", () => {
        const schemas = [{ name: "a" }, { name: "b" }, { name: "c" }];
        const fp = fpOf("TPL", schemas);
        assert.equal(fp.toolsCount, 3);
        assert.equal(buildPrefixFingerprint([{ role: "system", content: "" }, { role: "user", content: "x" }] as any[], []).sysSegs[0][1],
            EMPTY_SHA1, "空 content → tpl 段哈希 = sha1('') 前 10 位（与 sumHash 空槽恒值同公式）");
    });
});
