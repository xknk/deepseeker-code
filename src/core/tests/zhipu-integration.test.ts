/**
 * @file tests/zhipu-integration.test.ts
 * @description 智谱 GLM 第二笔（泄漏收口 + 计价/窗口接线，2026-12-21）守门测试——桩 fetch 不打真 API。
 *
 *  ★ 本文件 DEEP_SEEK_PROVIDER=zhipu 进程（模块加载期解析 activeProvider；先设 env 再 import）。
 *
 *  断言矩阵 ↔ 方案 §7 单测 3/4：
 *   3) 三字段消费接线：源码扫描钉死 §1 收口五条（防回退）+ runLedger 辅助计价行为级断言
 *      （auxCost 按 activeProvider.auxModel=glm-5.3-flash 折算，误接 deepseek-flash 价会数值区分）；
 *   4) 价格四件：glm 计价命中 + 峰谷同值（平价制）/ MODEL_WINDOWS 命中（1M 档 250K、免费档 100K
 *      ——100000≠MAX_HISTORY_TOKENS 是「命中表」而非「回退」的判据）/ 默认路径拿到 glm id
 *      （resolveModelWindow(activeProvider.fallbackModel) 即 glm 键）/ PRICE_* 门控见
 *      zhipu-prices-env.test.ts（env 快照模块加载时定格，须独立进程）。
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fsSync from "fs";
import { fileURLToPath } from "url";

const SANDBOX = await fs.mkdtemp(path.join(os.tmpdir(), "dsc-zhipu-integration-"));
process.env.DEEPSEEKER_CODE_DATA_DIR = SANDBOX;
process.env.DEEP_SEEK_API_KEY ??= "test-key";
process.env.DEEP_SEEK_API_URL = "http://127.0.0.1:9";
process.env.DEEP_SEEK_PROVIDER = "zhipu";
process.env.ZHIPU_API_KEY = "test-zhipu-key";
process.env.ZHIPU_API_URL = "http://127.0.0.1:9";
// 价格表断言要求无 env 干扰（ENV_OVERRIDE 模块加载时定格）
delete process.env.DEEP_SEEK_PRICE_INPUT;
delete process.env.DEEP_SEEK_PRICE_OUTPUT;
delete process.env.DEEP_SEEK_PRICE_CACHEHIT;

after(() => {
    for (const k of ["DEEPSEEKER_CODE_DATA_DIR", "DEEP_SEEK_PROVIDER", "ZHIPU_API_KEY", "ZHIPU_API_URL", "DEEP_SEEK_API_URL", "DEEP_SEEK_API_KEY"]) delete process.env[k];
});

const { activeProvider } = await import("@/llm/model.ts");
const { resolveModelWindow, MODEL_WINDOWS, appConfig } = await import("@/config/index.ts");
const { priceFor, calcCostYuan } = await import("@/config/prices.ts");
const { createRunLedger, roundYuan6 } = await import("@/agent/runLedger.ts");

const CORE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readRepo = (rel: string): string => fsSync.readFileSync(path.join(CORE_ROOT, rel), "utf-8");

describe("§1 收口：MODEL_NAME 泄漏点全量换 provider 字段（源码扫描防回退）", () => {
    it("chatProcessing：effectiveModel 末层 provider 兜底 + sessionModel 保持会话模型语义（不吞 plan_override）", () => {
        const s = readRepo("src/serve/chatProcessing.ts");
        assert.match(s, /\(opts\?\.planMode && planModel \? planModel : opts\?\.model\?\.trim\(\)\) \|\| activeProvider\.fallbackModel/,
            "effectiveModel 单点兜底（MODEL_WINDOWS/vision 命中前提）");
        assert.match(s, /const sessionModel = opts\?\.model\?\.trim\(\) \|\| activeProvider\.fallbackModel;/,
            "sessionModel 刻意不复用 effectiveModel（planMode 命中时其值=planModel，比较恒等会吞 plan_override 事件）");
        assert.doesNotMatch(s, /sessionModel = opts\?\.model\?\.trim\(\) \|\| MODEL_NAME/, "旧 MODEL_NAME 兜底已移除");
    });

    it("runAgent：effectiveModel 兜底 provider 字段 + :685 复用同一值（去掉重复兜底）", () => {
        const s = readRepo("src/agent/runAgent.ts");
        // ★ 卡 7（2026-12-31）：effectiveModel 改 let——计划期模型运行期退化时经 onPlanFallback 同步
        assert.match(s, /let effectiveModel = options\.model\?\.trim\(\) \|\| activeProvider\.fallbackModel;/);
        assert.match(s, /model: effectiveModel,/, "usageLog.model 复用已算好的 effectiveModel");
        assert.doesNotMatch(s, /options\.model\?\.trim\(\) \|\| MODEL_NAME/, "重复兜底已移除");
    });

    it("truncate / streamInference / contentParts：三处兜底换 provider 字段", () => {
        const tr = readRepo("src/agent/truncate.ts");
        assert.match(tr, /getCalibration\(opts\.sessionId, activeProvider\.fallbackModel\)/);
        assert.match(tr, /modelWindow: resolveModelWindow\(activeProvider\.fallbackModel\)/);
        const si = readRepo("src/agent/streamInference.ts");
        // ★ #17 跨厂路由（2026-12-23）：span 兜底口径跟 routed（同厂解析=activeProvider 本体，值不变）
        assert.match(si, /model: model\?\.trim\(\) \|\| routed\.fallbackModel, round,/);
        // ★ 卡 7（2026-12-31）：effModel 改函数——退化切模型后全部消费点实时取当前值
        assert.match(si, /const effModel = \(\): string => \(typeof model === "string" && model\.trim\(\)\) \? model\.trim\(\) : activeProvider\.fallbackModel;/);
        const cp = readRepo("src/session/contentParts.ts");
        assert.match(cp, /\? modelId\.trim\(\) : activeProvider\.fallbackModel;/);
    });

    it("inspect：打印 fallback/aux + provider/selectable 行；runLedger：辅助计价取 auxModel", () => {
        const ins = readRepo("src/observability/inspect.ts");
        assert.match(ins, /t\("dbgModels"\)\(activeProvider\.fallbackModel, activeProvider\.auxModel \?\? t\("dbgAuxNone"\)\)/);
        assert.match(ins, /provider: \$\{activeProvider\.id\}/);
        const rl = readRepo("src/agent/runLedger.ts");
        // ★ #27 借眼睛（2027-01-01）：第三参 model 可覆盖计价键（vision 转述按眼睛模型跨厂计价）；
        //   缺省回退 activeProvider.auxModel 原语义——扫描锚点随之放宽为 `model ?? activeProvider.auxModel`。
        assert.match(rl, /calcCostYuan\(model \?\? activeProvider\.auxModel, /);
        assert.doesNotMatch(rl, /calcCostYuan\(AUX_MODEL_NAME, /, "AUX_MODEL_NAME 计价已移除（zhipu 下按 deepseek 价记账的旧路径）");
    });

    it("候选源：CLI picker / VSCode 快照同源读取跨厂并集 helper（#17 §4，2026-12-23）", () => {
        const uc = readRepo("../../src/cli/src/useChatState.ts");
        // #16-③（2026-12-22）并集口径升级（#17 跨厂路由 §4 / S8）：内置源 = core
        // crossProviderSelectableModels（默认厂 ∪ 对方家族按 key 在场过滤）——双 key 下
        // /switch 与 /plan-model 列得出对方家族 id；两 picker 与 VSCode 快照同源，勿两处各写一份。
        assert.match(uc, /\[modelRef\.current, \.\.\.crossProviderSelectableModels\(\)\]/, "/model picker 跨厂并集候选");
        assert.match(uc, /\[followLabel, \.\.\.\(configuredP\.length > 0/, "/plan-model picker models 接管分支（2026-12-24 一切以 models 为主）");
        assert.match(uc, /planModelRef\.current, \.\.\.crossProviderSelectableModels\(\)/, "/plan-model picker 跨厂并集兜底分支保留");
        assert.match(uc, /crossProviderSelectableModels\(\)\]/);
        const pr = readRepo("src/llm/providerRoute.ts");
        assert.match(pr, /export const crossProviderSelectableModels/);
        assert.match(pr, /process\.env\.ZHIPU_API_KEY/, "对方 key 在场过滤（deepseek 默认厂面）");
        assert.match(pr, /process\.env\.DEEP_SEEK_API_KEY/, "对方 key 在场过滤（zhipu 默认厂面）");
        const ex = readRepo("../../src/vscode/src/extension.ts");
        assert.match(ex, /selectableModels = crossProviderSelectableModels\(\);/, "VSCode activate 快照同源");
        assert.doesNotMatch(ex, /selectableModels = activeProvider\.selectableModels;/, "快照不得残留单厂直读");
        assert.match(ex, /modelName = activeProvider\.fallbackModel;/);
        const app = readRepo("../../src/cli/src/App.tsx");
        assert.match(app, /useState\(activeProvider\.fallbackModel\)/);
    });
});

describe("MODEL_WINDOWS（§3.5 建议值落地）与默认路径 glm id", () => {
    it("zhipu 默认路径：resolveModelWindow(activeProvider.fallbackModel) 命中 1M 档条目 250K", () => {
        assert.equal(activeProvider.fallbackModel, "glm-5.4");
        assert.equal(resolveModelWindow(activeProvider.fallbackModel), 250_000);
        assert.ok(MODEL_WINDOWS["glm-5.4"] === 250_000, "表条目存在（命中而非 250K 回退）");
    });

    it("免费档 glm-4.7-flash → 100K（≠250K 回退值——表命中判据）；deepseek 表外仍回退 MAX_HISTORY_TOKENS", () => {
        assert.equal(resolveModelWindow("glm-4.7-flash"), 100_000);
        assert.equal(resolveModelWindow("deepseek-flash"), appConfig.MAX_HISTORY_TOKENS, "deepseek 刻意不填表（甜点区口径）");
        assert.equal(resolveModelWindow(undefined), appConfig.MAX_HISTORY_TOKENS, "undefined 回退（收口前默认路径的旧行为）");
    });
});

describe("glm 计价（prices 表内平价条目）", () => {
    it("priceFor/calcCostYuan 命中 glm 条目且峰谷同值（平价制）", () => {
        // 北京时间高峰（周三 10:00 北京 = UTC 02:00）与低谷（周日）两档同值
        const peakTs = new Date("2026-12-23T02:00:00Z");   // 周三 10:00 北京
        const idleTs = new Date("2026-12-27T06:00:00Z");   // 周日 14:00 北京
        assert.deepEqual(priceFor("glm-5.4", peakTs), { input: 8, output: 28, cacheHit: 2 });
        assert.deepEqual(priceFor("glm-5.4", idleTs), { input: 8, output: 28, cacheHit: 2 }, "平价制：峰谷同值");
        assert.deepEqual(priceFor("glm-5.3-flash", peakTs), { input: 0.8, output: 2.8, cacheHit: 0.23 });
        // 10 万输入（含 2 万缓存命中）+ 1 万输出，glm-5.3-flash 折算：(80_000×0.8 + 20_000×0.23 + 10_000×2.8)/1e6
        const cost = calcCostYuan("glm-5.3-flash", { promptTokens: 100_000, completionTokens: 10_000, cachedTokens: 20_000 }, peakTs);
        assert.equal(cost, roundYuan6((80_000 * 0.8 + 20_000 * 0.23 + 10_000 * 2.8) / 1e6));
    });

    it("免费档 glm-4.7-flash 折算 0 元（非 null——不进「无价只显 token」分支）", () => {
        assert.deepEqual(priceFor("glm-4.7-flash"), { input: 0, output: 0, cacheHit: 0 });
        assert.equal(calcCostYuan("glm-4.7-flash", { promptTokens: 50_000, completionTokens: 5_000, cachedTokens: 0 }), 0);
    });

    it("runLedger 辅助计价走 activeProvider.auxModel（glm-5.3-flash）——误接 deepseek 价会数值区分", () => {
        const l = createRunLedger({ model: activeProvider.fallbackModel });
        const u = { prompt_tokens: 100_000, completion_tokens: 0, total_tokens: 100_000, cached_tokens: 0 };
        l.reportAuxUsage(u as any, "compact");
        // glm-5.3-flash：100_000 × 0.8 / 1e6 = 0.08；若误用 AUX_MODEL_NAME(deepseek-flash 1 元/M) → 0.1
        const expect = calcCostYuan("glm-5.3-flash", { promptTokens: 100_000, completionTokens: 0, cachedTokens: 0 });
        assert.ok(expect != null && expect > 0);
        assert.equal(l.usageLogFields().auxCostYuan, roundYuan6(expect));
        assert.equal(l.usageLogFields().auxCostYuan, 0.08);
    });
});
