/**
 * @file vscode/tests/engine-hang-guard.test.ts
 * @description 守门（2026-12-25 引擎悬挂批，纯源码扫描——VSCode 无 DOM 台架）：
 *  lg-wms-admin 真机三类「静默悬挂」症状（/context 选中零回显、压缩 15/16 白跑、引擎加载态永挂）
 *  治理后的关键不变量钉死在源码文本上，防止后续改动悄悄断链：
 *   1. localObs 观测命令硬超时：inspect* 挂起 10s 必回显一句超时 info（宿主侧静默 = 丢反馈红线）；
 *   2. 引擎初始化看门狗：engineReadyPromise 永不 settle 时 120s 强制降级结算（转圈不停的天花板）；
 *   3. core bootstrap 逐 loader [init] 计时日志：悬挂点可从输出面板取证（不再是整块黑盒）；
 *   4. 词表 obsTimeout / engineInitWatchdog 在 zh/en 两表各存在（键集相等由 core i18n-parity 钉）。
 *
 *  运行：cd src/vscode && node --import tsx --import ../core/tests/ascii-stdout.mjs --test tests/engine-hang-guard.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const HERE = dirname(fileURLToPath(import.meta.url));
const extensionSrc = readFileSync(join(HERE, "..", "src", "extension.ts"), "utf-8");
const i18nSrc = readFileSync(join(HERE, "..", "src", "i18n.ts"), "utf-8");
const bootstrapSrc = readFileSync(join(HERE, "..", "..", "core", "src", "bootstrap.ts"), "utf-8");

test("守门：localObs 硬超时——挂起必回显，不再静默（/context 零回显治理）", () => {
    const obsCase = extensionSrc.slice(extensionSrc.indexOf('case "localObs"'), extensionSrc.indexOf('case "forkAnchors"') > 0 ? extensionSrc.indexOf('case "forkAnchors"') : extensionSrc.indexOf('case "exportConversation"'));
    assert.ok(obsCase.includes("Promise.race"), "localObs 须以 Promise.race 包住 inspect* 调用（硬超时）");
    assert.ok(/OBS_TIMEOUT_MS = 10_000/.test(obsCase), "超时上限须为 10s（观测查询正常毫秒级）");
    assert.ok(obsCase.includes("obsTimeout"), "超时分支须回 t(\"obsTimeout\") 文案（显式失败可见）");
    // 回显必须在 race 之外：无论超时/失败/成功，deliverTo info 恰发一次
    const deliverIdx = obsCase.lastIndexOf("deliverTo(tab, { type: \"info\", text });");
    assert.ok(deliverIdx > obsCase.indexOf("Promise.race"), "deliverTo 回显须在 race 之后（挂起也被回显兜住）");
});

test("守门：引擎初始化看门狗——永不 settle 时强制降级结算（转圈不停治理）", () => {
    assert.ok(/ENGINE_INIT_WATCHDOG_MS = 120_000/.test(extensionSrc), "看门狗上限须为 120s（MCP 握手 30s×多 server 的裕量）");
    const watchdogIdx = extensionSrc.indexOf("engineWatchdog");
    assert.ok(watchdogIdx > 0, "须存在 engineWatchdog 定时器");
    // 看门狗回调：engineSettled 幂等门 + engineSettle 降级结算
    const watchdogBody = extensionSrc.slice(watchdogIdx, watchdogIdx + 1200);
    assert.ok(/if \(engineSettled\) return;/.test(watchdogBody), "看门狗须带 engineSettled 幂等门（正常结算后不得误触发）");
    assert.ok(watchdogBody.includes("engineSettle()"), "看门狗触发须走 engineSettle（resolveEngine + 命令目录推送）");
    // 正常路径 finally：clearTimeout + 同一 engineSettle（结算语义单点）
    const finallyBody = extensionSrc.slice(extensionSrc.indexOf("clearTimeout(engineWatchdog)") - 200, extensionSrc.indexOf("clearTimeout(engineWatchdog)") + 200);
    assert.ok(finallyBody.includes("engineSettle()"), "initEngine 完成路径须走同一 engineSettle（finally）");
    assert.ok(finallyBody.includes("clearTimeout(engineWatchdog)"), "完成路径须清看门狗定时器");
});

test("守门：bootstrap 逐 loader [init] 计时日志——悬挂点可取证", () => {
    assert.ok(bootstrapSrc.includes("timedLoader"), "bootstrap 并行组须经 timedLoader 包裹（名字+耗时）");
    for (const name of ["mcp", "hooks", "permissions", "project-guide", "commands", "output-styles", "memories"]) {
        assert.ok(new RegExp(`timedLoader\\("${name}"`).test(bootstrapSrc), `loader ${name} 须有 [init] 计时埋点`);
    }
    assert.ok(bootstrapSrc.includes("[init]"), "日志前缀 [init] 须存在（输出面板检索锚点）");
});

test("守门：词表 obsTimeout / engineInitWatchdog 中英两表各存在", () => {
    const zh = i18nSrc.slice(0, i18nSrc.indexOf("  en: {"));
    const en = i18nSrc.slice(i18nSrc.indexOf("  en: {"));
    assert.ok(zh.includes("obsTimeout") && en.includes("obsTimeout"), "obsTimeout 须 zh/en 各一");
    assert.ok(zh.includes("engineInitWatchdog") && en.includes("engineInitWatchdog"), "engineInitWatchdog 须 zh/en 各一");
});
