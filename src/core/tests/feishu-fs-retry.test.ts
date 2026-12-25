/**
 * @file tests/feishu-fs-retry.test.ts
 * @description renameWithRetry 函数级契约守门（2026-11-19 CI EPERM 假超时事故的修复件）。
 *
 *  覆盖：瞬时锁码（EPERM/EACCES/EBUSY）按退避重试直至成功 / 重试耗尽抛最后错误 /
 *  非瞬时码（ENOENT）立即抛出不拖延 / 默认参数走真 fs（真实 tmp+rename 冒烟）/
 *  fallbackWrite 就地写兜底（2026-12-25 CI 三轮复发：目标被同进程读句柄持续持有时
 *  rename 恒 EPERM、重试预算治不了持续持有者——耗尽后兜底落地 + tmp 清走 +
 *  兜底自身也吃瞬时锁重试 + 兜底也失败照抛给调用方留痕）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs/promises";
import os from "os";
import path from "path";
const { renameWithRetry } = await import("@/common/fsRetry.ts");

const instantSleep = async (): Promise<void> => { };

test("瞬时锁码 EPERM 重试后成功（调用次数 = 失败次数 + 1）", async () => {
    let calls = 0;
    const fakeRename = async (): Promise<void> => {
        calls += 1;
        if (calls <= 2) {
            const e = new Error("EPERM mock") as NodeJS.ErrnoException;
            e.code = "EPERM";
            throw e;
        }
    };
    await renameWithRetry("a", "b", { sleep: instantSleep, rename: fakeRename });
    assert.equal(calls, 3);
});

test("三类瞬时锁码都会触发重试（EACCES/EBUSY）", async () => {
    for (const code of ["EACCES", "EBUSY"]) {
        let calls = 0;
        const fakeRename = async (): Promise<void> => {
            calls += 1;
            if (calls === 1) {
                const e = new Error(`${code} mock`) as NodeJS.ErrnoException;
                e.code = code;
                throw e;
            }
        };
        await renameWithRetry("a", "b", { sleep: instantSleep, rename: fakeRename });
        assert.equal(calls, 2, `${code} 应重试一次后成功`);
    }
});

test("重试耗尽抛最后一次的瞬时锁错误", async () => {
    const fakeRename = async (): Promise<void> => {
        const e = new Error("EPERM persist") as NodeJS.ErrnoException;
        e.code = "EPERM";
        throw e;
    };
    await assert.rejects(
        () => renameWithRetry("a", "b", { tries: 3, sleep: instantSleep, rename: fakeRename }),
        /EPERM persist/,
    );
});

test("结构性错误（ENOENT）立即抛出，不重试", async () => {
    let calls = 0;
    const fakeRename = async (): Promise<void> => {
        calls += 1;
        const e = new Error("ENOENT mock") as NodeJS.ErrnoException;
        e.code = "ENOENT";
        throw e;
    };
    await assert.rejects(() => renameWithRetry("a", "b", { sleep: instantSleep, rename: fakeRename }), /ENOENT/);
    assert.equal(calls, 1, "非瞬时码只调一次");
});

test("默认参数走真 fs：真实 tmp+rename 冒烟", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dsc-fs-retry-test-"));
    try {
        const tmp = path.join(dir, "x.json.tmp-1");
        const target = path.join(dir, "x.json");
        await fs.writeFile(tmp, '{"ok":true}', "utf-8");
        await renameWithRetry(tmp, target);
        assert.equal(await fs.readFile(target, "utf-8"), '{"ok":true}');
        await assert.rejects(() => fs.readFile(tmp, "utf-8")); // tmp 已搬走
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

// ============ fallbackWrite 就地写兜底（2026-12-25 CI 第三轮复发修复件） ============

test("真 fs：目标被读句柄持有 → rename 恒 EPERM → 耗尽后 fallbackWrite 落地 + tmp 清走", async () => {
    // 确定性复现 12-25 CI 机制（无时序竞态）：同进程读句柄持有目标文件时 rename-replace
    // 恒 EPERM（Windows 实测钉死，FILE_SHARE_DELETE 也不放行）——这正是 B3 探针连续读
    // feishu-msg-map.json 时 recordMsgMap 登记丢失的形态。
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dsc-fs-retry-test-"));
    const fh = await fs.open(path.join(dir, "m.json"), "wx");
    try {
        await fh.writeFile('{"v":1}', "utf-8");
        const tmp = path.join(dir, "m.json.tmp-1");
        await fs.writeFile(tmp, '{"v":2}', "utf-8");
        await renameWithRetry(tmp, path.join(dir, "m.json"), {
            tries: 3, sleep: instantSleep,
            fallbackWrite: async () => { await fs.writeFile(path.join(dir, "m.json"), '{"v":2}', "utf-8"); },
        });
        assert.equal(await fs.readFile(path.join(dir, "m.json"), "utf-8"), '{"v":2}', "兜底就地写已落地");
        await assert.rejects(() => fs.readFile(tmp, "utf-8"), "tmp 已清走（防残留泄漏）");
    } finally {
        await fh.close();
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test("无 fallbackWrite 时耗尽照旧抛错（既有语义不变）", async () => {
    let calls = 0;
    const fakeRename = async (): Promise<void> => {
        calls += 1;
        const e = new Error("EPERM persist") as NodeJS.ErrnoException;
        e.code = "EPERM";
        throw e;
    };
    await assert.rejects(
        () => renameWithRetry("a", "b", { tries: 2, sleep: instantSleep, rename: fakeRename }),
        /EPERM persist/,
    );
    assert.equal(calls, 2, "没有兜底路径的额外调用");
});

test("兜底自身也吃瞬时锁重试（前两次 EPERM 第三次成功）", async () => {
    let renames = 0;
    let writes = 0;
    const fakeRename = async (): Promise<void> => {
        renames += 1;
        const e = new Error("EPERM rename") as NodeJS.ErrnoException;
        e.code = "EPERM";
        throw e;
    };
    const fakeWrite = async (): Promise<void> => {
        writes += 1;
        if (writes <= 2) {
            const e = new Error("EPERM write") as NodeJS.ErrnoException;
            e.code = "EPERM";
            throw e;
        }
    };
    // tries 同时约束 rename 与兜底两段（同一 opts）：rename 3 次全 EPERM → 兜底第 3 次成功。
    await renameWithRetry("a", "b", { tries: 3, sleep: instantSleep, rename: fakeRename, fallbackWrite: fakeWrite });
    assert.equal(renames, 3, "rename 预算耗尽后进兜底");
    assert.equal(writes, 3, "兜底按同一预算重试直至成功");
});

test("兜底也失败 → 上抛兜底的错误给调用方留痕（tmp 不清走）", async () => {
    const fakeRename = async (): Promise<void> => {
        const e = new Error("EPERM rename") as NodeJS.ErrnoException;
        e.code = "EPERM";
        throw e;
    };
    const fakeWrite = async (): Promise<void> => {
        const e = new Error("ENOSPC write") as NodeJS.ErrnoException;
        (e as NodeJS.ErrnoException).code = "ENOSPC";
        throw e;
    };
    await assert.rejects(
        () => renameWithRetry("a", "b", { tries: 2, sleep: instantSleep, rename: fakeRename, fallbackWrite: fakeWrite }),
        /ENOSPC/,
    );
});
