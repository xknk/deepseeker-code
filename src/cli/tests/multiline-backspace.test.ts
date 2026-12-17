/**
 * @file tests/multiline-backspace.test.ts
 * @description Windows Terminal Backspace 修复守门（2026-12-17「字没法删除了」）：
 *  ① backspaceComposite 纯函数（单删/连删复合/行首不动/退格并行/超长钳零）；
 *  ② handleStdinChunk 端到端：\x7f 触发向后删 + 同 chunk 连删复合 + 抑制标置位（key.delete
 *     误派发被吞）、光标行首/编辑器非激活零误删、Delete 键转义序列（\x1b[3~）零触发；
 *  ③ 源码扫描钉死 isTTY 门——stdin tap 只许在 isTTY 时挂（data 监听切 flowing 模式，
 *     测试进程 stdin 永不 EOF 会挂死全量测试）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";

const { backspaceComposite, handleStdinChunk, __setEditSnapshotForTest, __isForwardDeleteSuppressed, __resetForTest } = await import(
    "../src/components/MultilineInput.tsx"
);

test("backspaceComposite：单删/连删复合/行首不动/退格并行/超长钳零", () => {
    assert.deepEqual(backspaceComposite("abc", 3, 1), ["ab", 2]);
    assert.deepEqual(backspaceComposite("hello", 5, 2), ["hel", 3]);
    assert.deepEqual(backspaceComposite("abc", 3, 5), ["", 0]); // count 超长：钳在串首不再删
    assert.deepEqual(backspaceComposite("abc", 0, 1), ["abc", 0]); // 行首不动
    assert.deepEqual(backspaceComposite("ab\ncd", 4, 1), ["ab\nd", 3]); // 行中退格
    assert.deepEqual(backspaceComposite("ab\ncd", 3, 1), ["abcd", 2]); // 退掉换行 = 两行并行
});

test("handleStdinChunk：\\x7f 向后删 + 同 chunk 连删复合 + 抑制标置位", () => {
    __resetForTest();
    const calls: Array<{ value: string; cursor: number }> = [];
    __setEditSnapshotForTest({
        value: "hello",
        cursor: 5,
        onChange: (v, c) => calls.push({ value: v, cursor: c }),
        active: true,
    });
    try {
        handleStdinChunk("o\x7f\x7f"); // 尾部杂字符 + 两次退格 → "hel"
        assert.equal(calls.length, 1); // 同 chunk 复合成一次 onChange
        assert.deepEqual(calls[0], { value: "hel", cursor: 3 });
        assert.equal(__isForwardDeleteSuppressed(), true); // Ink 的 key.delete 误派发将被吞
    } finally {
        __setEditSnapshotForTest(null);
    }
});

test("handleStdinChunk：光标在行首 / 编辑器非激活 → 零误删（抑制标仍置位）", () => {
    __resetForTest();
    const calls: Array<{ value: string; cursor: number }> = [];
    __setEditSnapshotForTest({
        value: "hi",
        cursor: 0,
        onChange: (v, c) => calls.push({ value: v, cursor: c }),
        active: true,
    });
    handleStdinChunk("\x7f");
    __setEditSnapshotForTest({
        value: "hi",
        cursor: 2,
        onChange: (v, c) => calls.push({ value: v, cursor: c }),
        active: false,
    });
    handleStdinChunk("\x7f");
    assert.equal(calls.length, 0); // 两种场景都不产生删除
    assert.equal(__isForwardDeleteSuppressed(), true);
    __setEditSnapshotForTest(null);
});

test("handleStdinChunk：Delete 键转义序列 \\x1b[3~ 无 \\x7f 字节 → 零触发", () => {
    __resetForTest();
    const calls: Array<{ value: string; cursor: number }> = [];
    __setEditSnapshotForTest({
        value: "abc",
        cursor: 1,
        onChange: (v, c) => calls.push({ value: v, cursor: c }),
        active: true,
    });
    try {
        handleStdinChunk("\x1b[3~");
        assert.equal(calls.length, 0);
        assert.equal(__isForwardDeleteSuppressed(), false); // 真 Delete 键不吃抑制标（向前删照常）
    } finally {
        __setEditSnapshotForTest(null);
    }
});

test("源码扫描：stdin tap 必须在 isTTY 门内挂载（防 flowing 模式挂死测试进程）", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const src = await readFile(path.join(here, "../src/components/MultilineInput.tsx"), "utf8");
    assert.match(src, /if \(process\.stdin\.isTTY\) process\.stdin\.on\("data", handleStdinChunk\)/);
});
