/**
 * @file tests/provider-route-env-override.test.ts
 * @description #17 跨厂路由「显式面不含 fallbackModel / env 覆盖名」（方案 §2 评估补）守门测试。
 *
 *  ★ 须独立进程：DEEP_SEEK_MODEL / ZHIPU_MODEL 在 client.ts 模块加载期定格（node --test 每文件
 *    独立进程，env 互不污染）。主矩阵见 provider-route.test.ts（缺省 env 面）；本文件模拟
 *    「VSCode 设置项 deepseekerCode.model=glm-5.4 → DEEP_SEEK_MODEL→DS fallbackModel」的错归属场景：
 *    若路由显式面错误并入各厂 fallbackModel，glm-5.4 会判回 deepseek（错），前缀必须赢。
 *
 *  用例 ↔ 方案 §2 评估补 ②：
 *   ① DS fallbackModel=glm-5.4（env 覆盖）时：显式传 glm-5.4 → zhipu（前缀定归属，fallbackModel 挂名不夺）；
 *   ② 未传模型 → 回落 activeProvider（deepseek 本体）——resolver 不查 fallbackModel（若查会错判 zhipu）；
 *   ③ 对称：ZHIPU_MODEL=deepseek-flash 时显式传 deepseek-flash → deepseek（不因 zhipu fallbackModel 改判）。
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const SANDBOX = await fs.mkdtemp(path.join(os.tmpdir(), "dsc-route-envovr-"));
process.env.DEEPSEEKER_CODE_DATA_DIR = SANDBOX;
process.env.WORKSPACE_ROOT = SANDBOX;
process.env.DEEP_SEEK_API_KEY ??= "test-key";
process.env.DEEP_SEEK_API_URL = "http://127.0.0.1:9";
process.env.ZHIPU_API_KEY = "test-zhipu-key";
process.env.ZHIPU_API_URL = "http://127.0.0.1:10";
delete process.env.DEEP_SEEK_PROVIDER;
// ★ 场景注入（先于 import——client.ts 模块加载期读取）：VSCode 设置项 model 写进 DEEP_SEEK_MODEL；
//   ZHIPU_MODEL 覆盖为对方家族 id 构造对称场景
process.env.DEEP_SEEK_MODEL = "glm-5.4";
process.env.ZHIPU_MODEL = "deepseek-flash";

const TEARDOWN_ENV_KEYS = [
    "DEEPSEEKER_CODE_DATA_DIR", "WORKSPACE_ROOT", "DEEP_SEEK_PROVIDER", "DEEP_SEEK_MODEL", "ZHIPU_MODEL",
    "ZHIPU_API_KEY", "ZHIPU_API_URL", "DEEP_SEEK_API_URL", "DEEP_SEEK_API_KEY",
];
after(() => {
    for (const k of TEARDOWN_ENV_KEYS) delete process.env[k];
});

const { activeProvider } = await import("@/llm/model.ts");
const { resolveProviderForModel } = await import("@/llm/providerRoute.ts");
const { deepseekProvider } = await import("@/llm/providers/deepseek/index.ts");
const { zhipuProvider } = await import("@/llm/providers/zhipu/index.ts");

describe("显式面不含 fallbackModel / env 覆盖名（env 覆盖名识别矩阵）", () => {
    it("DS fallbackModel=glm-5.4（DEEP_SEEK_MODEL 覆盖）：显式传 glm-5.4 → zhipu（前缀赢，不判回 deepseek）", () => {
        assert.equal(deepseekProvider.fallbackModel, "glm-5.4", "场景自检：env 覆盖已进 DS fallbackModel");
        assert.equal(resolveProviderForModel("glm-5.4"), zhipuProvider, "若显式面并入 fallbackModel 此处错判 deepseek（本测试的判别性断言）");
        assert.equal(resolveProviderForModel("glm-5.3"), zhipuProvider, "静态面命中不受 fallbackModel 干扰");
    });

    it("未传模型 → 回落 activeProvider 本体（deepseek）：resolver 不查 fallbackModel 归属", () => {
        assert.equal(activeProvider.fallbackModel, "glm-5.4");
        assert.equal(resolveProviderForModel(undefined), activeProvider, "若 resolver 查 fallbackModel，glm-5.4 会错判 zhipu——未传恒回落默认厂");
        assert.equal(resolveProviderForModel(""), activeProvider);
        assert.equal(resolveProviderForModel("my-custom-model"), activeProvider, "非前缀 unknown 同款回落");
    });

    it("对称：ZHIPU_MODEL=deepseek-flash（zhipu fallbackModel 挂 DS 家族名）：显式传 deepseek-flash → deepseek", () => {
        assert.equal(zhipuProvider.fallbackModel, "deepseek-flash", "场景自检：对称覆盖已进 zhipu fallbackModel");
        assert.equal(resolveProviderForModel("deepseek-flash"), activeProvider, "静态面命中 deepseek——不因 zhipu fallbackModel 同名改判 zhipu");
        assert.notEqual(resolveProviderForModel("deepseek-flash"), zhipuProvider);
    });
});
