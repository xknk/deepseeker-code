/**
 * @file tests/zhipu-prices-env.test.ts
 * @description DEEP_SEEP_PRICE_* env 覆盖门控守门（智谱接入方案 §3.5，2026-12-21）——
 *  独立进程：ENV_OVERRIDE 在 prices.ts 模块加载时定格，门控三态必须与「无 env」场景分文件。
 *
 *  矩阵：
 *   ① 表内 deepseek 模型 → env 逐字段覆盖（prices.test.ts 既有语义保持）；
 *   ② 表内 glm 模型 → env **不**覆盖（用户 deepseek 中转场景设过的三键不得污染 zhipu 表内价）；
 *   ③ 表外模型（无表价条目）→ 三键全设 = 用户声明完整价格（既有语义保持）。
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";

// env 先于 import（ENV_OVERRIDE 模块加载时定格）；取不在表内的数值便于区分来源
process.env.DEEP_SEEK_PRICE_INPUT = "0.11";
process.env.DEEP_SEEK_PRICE_OUTPUT = "0.22";
process.env.DEEP_SEEK_PRICE_CACHEHIT = "0.033";

after(() => {
    delete process.env.DEEP_SEEK_PRICE_INPUT;
    delete process.env.DEEP_SEEK_PRICE_OUTPUT;
    delete process.env.DEEP_SEEK_PRICE_CACHEHIT;
});

const { priceFor } = await import("@/config/prices.ts");

describe("DEEP_SEEP_PRICE_* 门控（env 覆盖仅 deepseek / 表外，不污染 glm 表内价）", () => {
    it("表内 deepseek → env 逐字段覆盖（既有语义保持）", () => {
        assert.deepEqual(priceFor("deepseek-flash"), { input: 0.11, output: 0.22, cacheHit: 0.033 });
    });

    it("表内 glm → 不被 env 覆盖（表价原样）", () => {
        assert.deepEqual(priceFor("glm-5.4"), { input: 8, output: 28, cacheHit: 2 });
        assert.deepEqual(priceFor("glm-5.3-flash"), { input: 0.8, output: 2.8, cacheHit: 0.23 });
        assert.deepEqual(priceFor("glm-4.7-flash"), { input: 0, output: 0, cacheHit: 0 });
    });

    it("表外模型 → 三键全设 = 用户声明完整价格（既有语义保持）", () => {
        assert.deepEqual(priceFor("some-unlisted-model"), { input: 0.11, output: 0.22, cacheHit: 0.033 });
    });
});
