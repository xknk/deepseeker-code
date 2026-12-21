/**
 * @file tests/provider-parse.test.ts
 * @description resolveInitialProvider 启动期解析守门（智谱接入方案 §3.4，2026-12-18）——非法值 fail-fast。
 *
 *  ★ 本文件独立进程（node --test 文件隔离）：DEEP_SEEK_PROVIDER 由 model.ts 的
 *    resolveInitialProvider 读取，非法值场景必须与合法值场景分文件（模块缓存 + 进程 env 固化）。
 *    单独进程设非法值后 import model.ts 并首次读取 activeProvider 属性，断言抛出（fail-fast：
 *    宁启动失败，不静默走错厂商——对齐 replay 哲学）。
 *    ★ 惰性初始化（2026-12-21 TDZ 修复）：activeProvider 改为 Proxy，首次属性读取才解析——
 *    因此 fail-fast 时机是「首次访问」而非模块求值本身（首访问发生在启动期，等效启动失败）。
 *    此前 `!== "replay"` 一律 DeepSeek 的隐式宽容行为已随白名单收紧而移除（行为变更，方案 §3.4 有意为之，
 *    已核对现有测试均为 delete process.env.DEEP_SEEK_PROVIDER，无冲突）。
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const SANDBOX = await fs.mkdtemp(path.join(os.tmpdir(), "dsc-provider-parse-"));
process.env.DEEPSEEKER_CODE_DATA_DIR = SANDBOX;
process.env.DEEP_SEEK_API_KEY ??= "test-key";
process.env.DEEP_SEEK_API_URL = "http://127.0.0.1:9";
process.env.DEEP_SEEK_PROVIDER = "bogus-vendor";

after(() => {
    delete process.env.DEEPSEEKER_CODE_DATA_DIR;
    delete process.env.DEEP_SEEK_PROVIDER;
    delete process.env.DEEP_SEEK_API_URL;
    delete process.env.DEEP_SEEK_API_KEY;
});

describe("resolveInitialProvider 启动期白名单", () => {
    it("非法 DEEP_SEEK_PROVIDER 值 → 首次读取 activeProvider 即 fail-fast（含合法值清单文案）", async () => {
        // ★ 惰性初始化：import 本身不解析（TDZ 修复），首次属性读取触发 resolveInitialProvider 抛错。
        const mod = await import("@/llm/model.ts");
        assert.throws(
            () => mod.activeProvider.id,
            (e: any) => /未知 DEEP_SEEK_PROVIDER=bogus-vendor（合法值：deepseek \/ replay \/ zhipu）/.test(String(e?.message ?? e)),
        );
    });
});
