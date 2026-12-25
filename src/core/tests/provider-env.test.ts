/**
 * @file tests/provider-env.test.ts
 * @description providers 动态配置组守门（2026-12-24「一次改好」）：core 归一语义（VSCode 覆盖式）+
 *  CLI preload-config 回填语义（env 逃生通道）+ 两宿主接线源码扫描 + 兼容红线（未知厂静默、空串不动 env）。
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyProvidersConfig, applyGlobalProvidersConfig, readGlobalConfigModels, PROVIDER_ENV_MAP, entryField } from "@/llm/providerEnv.ts";

const CORE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(CORE_ROOT, "..", "..");

/** 测试期 env 快照/恢复（applyProvidersConfig 会写真 env）。 */
const KEYS = [
    "DEEP_SEEK_PROVIDER", "DEEP_SEEK_API_KEY", "DEEP_SEEK_API_URL", "DEEP_SEEK_MODEL", "DEEP_SEEK_AUX_MODEL",
    "ZHIPU_API_KEY", "ZHIPU_API_URL", "ZHIPU_MODEL", "ZHIPU_AUX_MODEL", "DEEPSEEKER_CODE_DATA_DIR",
];
const saved: Record<string, string | undefined> = {};
for (const k of KEYS) saved[k] = process.env[k];
after(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

describe("providers 配置组：core 归一（VSCode 覆盖语义）", () => {
    it("真值逐字段覆盖 env；空串/缺省不动（兼容红线）", () => {
        process.env.ZHIPU_API_URL = "https://env-kept.example";
        const applied = applyProvidersConfig({
            zhipu: { apiKey: "  sk-test  ", apiUrl: "", model: "   " },   // apiUrl 空串→保留 env；model 全空白→不动
        });
        assert.equal(process.env.ZHIPU_API_KEY, "sk-test");                 // trim 后写入
        assert.equal(process.env.ZHIPU_API_URL, "https://env-kept.example"); // 空串不覆盖（兼容既有 env）
        assert.equal(process.env.ZHIPU_MODEL, undefined);                   // 未触碰
        assert.ok(applied.some((l) => l.startsWith("ZHIPU_API_KEY<=")));
        assert.ok(!applied.some((l) => l.startsWith("ZHIPU_API_URL<=")));
    });

    it("deepseek 条目映射到 DEEP_SEEK_* 族；defaultProvider 写 DEEP_SEEK_PROVIDER", () => {
        const applied = applyProvidersConfig(
            { deepseek: { apiKey: "sk-ds", model: "deepseek-v4.1-flash-1214" } },
            { defaultProvider: "zhipu" },
        );
        assert.equal(process.env.DEEP_SEEK_API_KEY, "sk-ds");
        assert.equal(process.env.DEEP_SEEK_MODEL, "deepseek-v4.1-flash-1214");
        assert.equal(process.env.DEEP_SEEK_PROVIDER, "zhipu");
        assert.ok(applied.includes("DEEP_SEEK_PROVIDER<=provider:zhipu"));
    });

    it("未知厂 id / 非对象条目静默忽略（前瞻兼容：配置先行、代码后到不报错）", () => {
        const applied = applyProvidersConfig({ minimax: { apiKey: "sk-x" }, broken: "not-an-object" });
        assert.equal(applied.length, 0);
        assert.equal(process.env.MINIMAX_API_KEY, undefined);
    });

    it("映射表形状：两厂 × 四字段，与 env 命名族对齐（#18 加厂=加一行）", () => {
        assert.deepEqual(Object.keys(PROVIDER_ENV_MAP).sort(), ["deepseek", "zhipu"]);
        for (const m of Object.values(PROVIDER_ENV_MAP)) {
            assert.deepEqual(Object.keys(m).sort(), ["apiKey", "apiUrl", "auxModel", "model"]);
        }
        assert.equal(entryField({ apiKey: " v " }, "apiKey"), "v");
        assert.equal(entryField({ apiKey: "  " }, "apiKey"), undefined);
        assert.equal(entryField("junk", "apiKey"), undefined);
    });
});

describe("providers 配置组：两宿主接线源码扫描（防回退）", () => {
    it("VSCode extension：设置组 > 旧扁平合并后经 applyProvidersConfig 归一（组字段覆盖扁平）", async () => {
        const src = await fs.readFile(path.join(REPO_ROOT, "src", "vscode", "src", "extension.ts"), "utf-8");
        assert.match(src, /applyProvidersConfig\(merged, \{ defaultProvider: cfg\.get<string>\("provider"\) \}\)/);
        assert.match(src, /deepseek: \{ \.\.\.flat, \.\.\.\(typeof group\.deepseek === "object"/, "组覆盖扁平（兼容：扁平独有字段仍在）");
        assert.match(src, /await import\("@\/llm\/providerEnv\.ts"\)/, "providerEnv 动态 import（node 内建叶子，chdir 前安全）");
    });

    it("CLI preload-config：config.json providers/provider 键按 env 未设才回填（逃生通道惯例）", async () => {
        const src = await fs.readFile(path.join(REPO_ROOT, "src", "cli", "src", "preload-config.ts"), "utf-8");
        assert.match(src, /from "@\/llm\/providerEnv\.ts"/, "映射表同源 core（勿在宿主复制）");
        assert.match(src, /setEnv\("DEEP_SEEK_PROVIDER", cfg\.provider\)/);
        assert.match(src, /PROVIDER_ENV_MAP\[id\]/, "组条目经同源映射表回填");
        const main = await fs.readFile(path.join(REPO_ROOT, "src", "cli", "src", "main.tsx"), "utf-8");
        assert.match(main, /import "\.\/preload-config\.ts";\s*\/\/ ★ 必须第一/, "preload 仍是 main 首条 import（求值序红线）");
    });

    it("VSCode 设置声明：providers/provider 进 contributes.configuration + 双语 nls", async () => {
        const pkg = JSON.parse(await fs.readFile(path.join(REPO_ROOT, "src", "vscode", "package.json"), "utf-8"));
        const props = pkg.contributes.configuration.properties;
        assert.ok(props["deepseekerCode.providers"], "providers 组已声明");
        assert.equal(props["deepseekerCode.provider"].type, "string");
        const entry = props["deepseekerCode.providers"].additionalProperties.properties;
        assert.deepEqual(Object.keys(entry).sort(), ["apiKey", "apiUrl", "auxModel", "model"], "条目四字段（格式一次定稳）");
        for (const f of ["package.nls.json", "package.nls.zh-cn.json"]) {
            const nls = JSON.parse(await fs.readFile(path.join(REPO_ROOT, "src", "vscode", f), "utf-8"));
            assert.ok(nls["config.providers"], `${f} 有 providers 描述`);
            assert.ok(nls["config.provider"], `${f} 有 provider 描述`);
        }
    });
});

describe("models 单源接管（config.json models 键，两宿主同源，2026-12-24「一切以 models 为主」）", () => {
    it("readGlobalConfigModels：清单读回 + 脏条目剔除 + 坏文件静默空", async () => {
        const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t17-models-"));
        process.env.DEEPSEEKER_CODE_DATA_DIR = tmp;
        await fs.writeFile(path.join(tmp, "config.json"), JSON.stringify({
            models: ["glm-5.4", " glm-5.3 ", "deepseek-flash", '["pasted-json"]', 42, "glm-5.4"],
        }), "utf-8");
        assert.deepEqual(readGlobalConfigModels(), ["glm-5.4", "glm-5.3", "deepseek-flash"], "trim/去重/剔脏/剔非串");
        await fs.writeFile(path.join(tmp, "config.json"), "{broken", "utf-8");
        assert.deepEqual(readGlobalConfigModels(), [], "坏 JSON 静默回落空（=自动并集）");
        await fs.rm(tmp, { recursive: true, force: true });
    });

    it("VSCode modelCandidates 接管链扫描：设置 models > config.json models > 自动并集", async () => {
        const src = await fs.readFile(path.join(REPO_ROOT, "src", "vscode", "src", "extension.ts"), "utf-8");
        assert.match(src, /configured\.length > 0 \? configured : globalModels/, "设置优先于 config.json（同键压制）");
        assert.match(src, /configured\.length === 0 && globalModels\.length === 0/, "两层都没配才并自动并集");
        assert.match(src, /readGlobalConfigModelsForPicker = readGlobalConfigModels/, "activate 期挂 core 读取器");
    });

    it("CLI 两 picker 接管分支（getGlobalModels 非空=全权候选，并集留兜底）", async () => {
        const uc = await fs.readFile(path.join(REPO_ROOT, "src", "cli", "src", "useChatState.ts"), "utf-8");
        assert.match(uc, /configuredP?\.length > 0[\s\S]{0,200}getGlobalModels|getGlobalModels[\s\S]{0,400}configuredP?\.length > 0/, "接管分支存在");
        assert.match(uc, /modelRef\.current, \.\.\.crossProviderSelectableModels\(\)/, "/switch 并集兜底保留");
        assert.match(uc, /planModelRef\.current, \.\.\.crossProviderSelectableModels\(\)/, "/plan-model 并集兜底保留");
    });
});

describe("providers 单源回退：applyGlobalProvidersConfig（VSCode 宿主吃 config.json）", () => {
    it("onlyIfUnset（参数语义，已非 VSCode 现行路径）：env 已设不被覆盖，未设字段从 config.json 回填", async () => {
        const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t17-cfg-"));
        process.env.DEEPSEEKER_CODE_DATA_DIR = tmp;
        await fs.writeFile(path.join(tmp, "config.json"), JSON.stringify({
            provider: "deepseek",
            providers: {
                deepseek: { apiKey: "sk-ds-cfg", apiUrl: "https://cfg.example" },
                zhipu: { apiKey: "sk-zp-cfg" },
            },
        }), "utf-8");
        // 模拟 VSCode 设置已应用：zhipu key 已在 env（设置组值）；deepseek 全空
        process.env.ZHIPU_API_KEY = "sk-zp-settings";
        delete process.env.DEEP_SEEK_API_KEY; delete process.env.DEEP_SEEK_API_URL; delete process.env.DEEP_SEEK_PROVIDER;
        const applied = applyGlobalProvidersConfig({ onlyIfUnset: true });
        assert.equal(process.env.ZHIPU_API_KEY, "sk-zp-settings", "已设不被 config.json 覆盖（设置 > config.json）");
        assert.equal(process.env.DEEP_SEEK_API_KEY, "sk-ds-cfg", "未设从 config.json 回填");
        assert.equal(process.env.DEEP_SEEK_API_URL, "https://cfg.example");
        assert.equal(process.env.DEEP_SEEK_PROVIDER, "deepseek");
        assert.ok(applied.some((l) => l.startsWith("DEEP_SEEK_API_KEY<=config.json")));
        // 坏 JSON 容错：不抛、返回空
        await fs.writeFile(path.join(tmp, "config.json"), "{broken", "utf-8");
        assert.deepEqual(applyGlobalProvidersConfig({ onlyIfUnset: true }), []);
        await fs.rm(tmp, { recursive: true, force: true });
    });

    it("运行时字段单源回填：searchProvider 等从 config.json 补、布尔反向仅 false 写 0", async () => {
        const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t17-rt-"));
        process.env.DEEPSEEKER_CODE_DATA_DIR = tmp;
        await fs.writeFile(path.join(tmp, "config.json"), JSON.stringify({
            searchProvider: "bing", workflowConcurrency: 6, thinking: false, parallelSafeTools: true,
        }), "utf-8");
        for (const k of ["SEARCH_PROVIDER", "DEEP_SEEK_WORKFLOW_CONCURRENCY", "DEEP_SEEK_THINKING", "DEEP_SEEK_PARALLEL_SAFE_TOOLS"]) delete process.env[k];
        const applied = applyGlobalProvidersConfig({ onlyIfUnset: true });
        assert.equal(process.env.SEARCH_PROVIDER, "bing");
        assert.equal(process.env.DEEP_SEEK_WORKFLOW_CONCURRENCY, "6");
        assert.equal(process.env.DEEP_SEEK_THINKING, "0", "thinking:false → 0");
        assert.equal(process.env.DEEP_SEEK_PARALLEL_SAFE_TOOLS, undefined, "true 不干预（默认开）");
        assert.ok(applied.includes("SEARCH_PROVIDER<=config.json"));
        await fs.rm(tmp, { recursive: true, force: true });
    });

    it("VSCode 接线源码扫描：config.json 先落（覆盖、压陈旧 env）、设置后压（单源=config.json）", async () => {
        const src = await fs.readFile(path.join(REPO_ROOT, "src", "vscode", "src", "extension.ts"), "utf-8");
        const cfgIdx = src.indexOf("applyGlobalProvidersConfig();");
        assert.ok(cfgIdx > 0, "activate 期先落 config.json（无参=覆盖语义）");
        assert.ok(src.indexOf("applyProvidersConfig(merged") > cfgIdx, "设置应用在 config.json 之后（设置 > config.json）");
    });

    it("陈旧 env 事故回归（12-24 蚂蚁 key 401）：新归一顺序下 config.json 压掉残留 env 旧值、设置仍压过 config.json", async () => {
        const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t17-stale-"));
        process.env.DEEPSEEKER_CODE_DATA_DIR = tmp;
        await fs.writeFile(path.join(tmp, "config.json"), JSON.stringify({
            provider: "deepseek",
            providers: { deepseek: { apiKey: "sk-ant-real", apiUrl: "https://maas.example/v1" } },
        }), "utf-8");
        // 模拟宿主进程启动期快照：已废弃的官方 key/URL 仍在 env（注册表已删、explorer 未广播刷新）
        process.env.DEEP_SEEK_API_KEY = "sk-old-official-3c4c";
        process.env.DEEP_SEEK_API_URL = "https://api.deepseek.com";
        process.env.DEEP_SEEK_PROVIDER = "deepseek";
        // 旧顺序（事故形态）：onlyIfUnset → 陈旧值原样存活
        applyGlobalProvidersConfig({ onlyIfUnset: true });
        assert.equal(process.env.DEEP_SEEK_API_KEY, "sk-old-official-3c4c", "复现：旧 onlyIfUnset 下陈旧 key 存活");
        // 新顺序（VSCode activate 现行）：config.json 覆盖 → 陈旧值被压掉
        applyGlobalProvidersConfig();
        assert.equal(process.env.DEEP_SEEK_API_KEY, "sk-ant-real", "陈旧 key 被 config.json 压掉");
        assert.equal(process.env.DEEP_SEEK_API_URL, "https://maas.example/v1", "陈旧 URL 被 config.json 压掉");
        // 设置（组）后落：显式配置的字段压过 config.json，未配字段保留 config.json 值
        applyProvidersConfig({ deepseek: { apiKey: "sk-from-settings" } });
        assert.equal(process.env.DEEP_SEEK_API_KEY, "sk-from-settings", "设置 > config.json");
        assert.equal(process.env.DEEP_SEEK_API_URL, "https://maas.example/v1", "设置未配字段保留 config.json 值");
        for (const k of ["DEEP_SEEK_API_KEY", "DEEP_SEEK_API_URL", "DEEP_SEEK_PROVIDER", "DEEPSEEKER_CODE_DATA_DIR"]) delete process.env[k];
        await fs.rm(tmp, { recursive: true, force: true });
    });
});

describe("providers 配置组：CLI 回填语义（applyConfigToEnv 纯函数，env 逃生通道）", () => {
    it("组字段仅在 env 未设时回填；env 已设不覆盖；未知厂忽略", async () => {
        const { applyConfigToEnv } = await import("../../cli/src/preload-config.ts");
        const env: NodeJS.ProcessEnv = {
            ZHIPU_API_URL: "https://env-wins.example",           // env 已设：逃生通道，组不覆盖
        };
        applyConfigToEnv({
            provider: "zhipu",
            providers: {
                zhipu: { apiKey: "sk-zp", apiUrl: "https://group.example", model: "glm-5.4" },
                minimax: { apiKey: "sk-unknown" },
            },
        }, env);
        assert.equal(env.ZHIPU_API_KEY, "sk-zp");                  // 未设 → 回填
        assert.equal(env.ZHIPU_API_URL, "https://env-wins.example"); // 已设 → env 胜（CLI 惯例）
        assert.equal(env.ZHIPU_MODEL, "glm-5.4");
        assert.equal(env.DEEP_SEEK_PROVIDER, "zhipu");
        assert.equal(env.MINIMAX_API_KEY, undefined);              // 未知厂静默忽略
    });
});

describe("计划模式批准即退出（2026-12-25 真机实证 lg-wms-admin：胶囊常亮 + 实现期唤醒轮误带 planModel）", () => {
    it("双宿主 accept 分支在实现轮 runOnce 之前复位 planMode（防实现期间字段/胶囊仍亮）", async () => {
        const host = await fs.readFile(path.join(REPO_ROOT, "src", "vscode", "src", "host.ts"), "utf8");
        const acc = host.indexOf('res.action === "accept"');
        const reset = host.indexOf("this.planMode = false;", acc);
        const impl = host.indexOf("（用户已批准以下方案，请严格按方案开始实现）", acc);
        assert.ok(acc > 0 && reset > acc && impl > reset, "VSCode host：accept → planMode=false → 实现轮，顺序不得倒");

        const cli = await fs.readFile(path.join(REPO_ROOT, "src", "cli", "src", "useChatState.ts"), "utf8");
        const accC = cli.indexOf("res.action === 'accept'");
        const resetC = cli.indexOf("planModeRef.current = false;", accC);
        const implC = cli.indexOf("（用户已批准以下方案，请严格按方案开始实现）", accC);
        assert.ok(accC > 0 && resetC > accC && implC > resetC, "CLI useChatState：同款顺序");
    });
});
