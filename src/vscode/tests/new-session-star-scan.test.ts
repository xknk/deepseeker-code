/**
 * @file vscode/tests/new-session-star-scan.test.ts
 * @description 守门（2026-12-31 三项改动，纯源码扫描——VSCode 无 DOM 台架）：
 *   1. 新会话恒开新页签：extension.ts startNewSession 无 isTabDirty 分支（空白页签也开新页签），
 *      isTabDirty 判定整体退役；
 *   2. 新会话按钮图标：toolbar.js #btn-new 用 codicon-new-file（不与 composer 附加文件的
 *      codicon-add 撞），style.css 给 #btn-new 比顶栏邻居亮一档；
 *   3. 会话收藏（star* 命名，UI 文案「收藏」，与收藏 prompt 的 Bookmarks 严格区分）：
 *      core setSessionStarred（写锁、不动 updatedAt、取消删字段）→ 两份索引都带 starred 字段 →
 *      host starSession → extension case "starSession" → panels.js 星标行内操作 + 活跃段置顶分组 →
 *      strings.js zh/en 双表 pnStar/pnUnstar + i18n.ts 双表 starFail。
 *
 *  运行：cd src/vscode && node --import tsx --import ../core/tests/ascii-stdout.mjs --test tests/new-session-star-scan.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const HERE = dirname(fileURLToPath(import.meta.url));
const readRepo = (rel: string): string =>
    // ★ CI windows runner 工作副本是 CRLF、本地是 LF：先归一化再跑正则/子串断言，两端同判
    readFileSync(join(HERE, rel), "utf-8").replace(/\r\n/g, "\n");

const extensionSrc = readRepo("../src/extension.ts");
const hostSrc = readRepo("../src/host.ts");
const toolbarSrc = readRepo("../src/webview/toolbar.js");
const panelsSrc = readRepo("../src/webview/panels.js");
const styleSrc = readRepo("../src/webview/style.css");
const stringsSrc = readRepo("../src/webview/strings.js");
const i18nSrc = readRepo("../src/i18n.ts");
const storeSrc = readRepo("../../core/src/session/store.ts");

test("守门：新会话恒开新页签——isTabDirty 退役，startNewSession 无原地清屏分支", () => {
    assert.ok(!extensionSrc.includes("isTabDirty"), "isTabDirty 判定须整体删除（含定义与调用，不留死代码）");
    const fn = extensionSrc.slice(
        extensionSrc.indexOf("const startNewSession"),
        extensionSrc.indexOf("// —— webview → host ——"),
    );
    assert.ok(fn.includes("createTab(context"), "startNewSession 须开新页签（createTab）");
    assert.ok(!/await tab\.host\.newSession\(\)/.test(fn), "不得保留原地清屏复用分支（tab.host.newSession）——用户拍板：空白页签也开新页签");
});

test("守门：#btn-new 图标 codicon-new-file（不与附加文件 codicon-add 撞）+ 不做专属配色（与其他顶栏按钮同款）", () => {
    const btnNew = toolbarSrc.slice(toolbarSrc.indexOf('id="btn-new"'), toolbarSrc.indexOf('id="btn-sessions"'));
    assert.ok(btnNew.includes("codicon-new-file"), "#btn-new 须用 codicon-new-file（对话气泡辨识度低）");
    assert.ok(!btnNew.includes("codicon-comment-discussion"), "旧 codicon-comment-discussion 须退役");
    assert.ok(!/btn-new[^]*?codicon-add/.test(toolbarSrc), "#btn-new 不得用 codicon-add（composer 附加文件在用）");
    // 用户拍板（2026-12-31）：不要常态高亮——#btn-new 不设专属颜色覆盖，常态/hover 完全走 .icon-btn 基类
    assert.ok(!/#btn-new\s*\{/.test(styleSrc), "#btn-new 不得有专属颜色覆盖（常态保持基类 --fg-faint）");
    assert.ok(!/#btn-new:hover/.test(styleSrc), "#btn-new hover 也不特殊化（保持基类 --fg）");
});

test("守门：core setSessionStarred——写锁、不动 updatedAt、取消删字段、两份索引带 starred", () => {
    assert.match(storeSrc, /export const setSessionStarred/, "收藏标记写入入口存在");
    const fn = storeSrc.slice(storeSrc.indexOf("export const setSessionStarred"));
    assert.match(fn, /withStoreLock\(sessionId/, "收藏写须走会话写锁（与摘要/todo 串行，防互相覆盖）");
    assert.ok(!fn.includes("store.updatedAt = new Date()"), "收藏不得改 updatedAt——否则会话跳到「最近修改」位，干扰时间序");
    assert.match(fn, /delete store\.starred;/, "取消收藏删字段而非写 false（state.json 保持最小，缺省即未收藏）");
    assert.match(fn, /if \(starred\) store\.starred = true;/, "收藏写 true 标记");
    // 两份列表（全量 listSessions + VSCode 面板 listSessionIndex）都须带回 starred 字段
    assert.equal(storeSrc.match(/starred: state\?\.starred === true/g)?.length, 2, "listSessions 与 listSessionIndex 都须带回 starred 字段");
    assert.match(storeSrc, /\*\* 收藏标记（state\.starred === true/, "SessionSummary 类型须声明 starred 字段");
});

test("守门：host/extension 路由——starSession 消息 → host 方法 → sendSessions 刷新", () => {
    assert.match(hostSrc, /async starSession\(id: string, starred: boolean\)/, "host 须有 starSession 方法");
    assert.match(hostSrc, /setSessionStarred as persistSetSessionStarred/, "host 须经写锁入口落盘");
    assert.match(extensionSrc, /case "starSession":/, "extension 须路由 starSession 消息");
    const starCase = extensionSrc.slice(extensionSrc.indexOf('case "starSession"'), extensionSrc.indexOf('case "deleteSession"'));
    assert.match(starCase, /h\.starSession\(String\(msg\.id \?\? ""\), msg\.starred === true\)/, "extension 须透传 starred 布尔");
    assert.match(starCase, /finally \{ sendSessions\(tab\); \}/, "收藏后须 sendSessions 刷新列表");
    assert.match(starCase, /t\("starFail"\)/, "失败提示须走 starFail（不复用 renameFail 语义）");
});

test("守门：webview 星标行内操作——hover 工具组 + 置顶分组 + 不用 bookmark 命名", () => {
    assert.ok(!panelsSrc.includes("bookmark"), "panels.js 不得出现 bookmark*（那是收藏 prompt 的功能，会话收藏一律 star*）");
    const row = panelsSrc.slice(panelsSrc.indexOf("function renderSessionRow"), panelsSrc.indexOf("const sessionCountText"));
    assert.match(row, /codicon-star-full session-star starred/, "已收藏行须显 star-full 实星");
    assert.match(row, /codicon-star session-star"/, "未收藏行须显 star 空星");
    assert.match(row, /title="\$\{S\.pnStar\}"/, "星标 title 须走 pnStar 文案");
    assert.match(row, /title="\$\{S\.pnUnstar\}"/, "已收藏星标 title 须走 pnUnstar 文案");
    // 点击分流：发 starSession 帧、取反当前标记
    const click = panelsSrc.slice(panelsSrc.indexOf("function onSessionRowClick"), panelsSrc.indexOf("function bindRenameInput"));
    assert.match(click, /closest\("\.session-rename, \.session-star/, "行内事件委托须含 .session-star");
    assert.match(click, /type: "starSession", id: s\.sessionId, starred: s\.starred !== true/, "点击星标须发 starSession 帧（取反当前态）");
    // 分组：收藏置顶活跃段（同段内仍按原时间序——stable filter 保序）；归档会话即使 starred 也不置顶
    const groups = panelsSrc.slice(panelsSrc.indexOf("function sessionGroups"), panelsSrc.indexOf("function sessionList"));
    assert.match(groups, /starred: all\.filter\(\(s\) => s\.starred === true && s\.archived !== true\)/, "收藏分组：仅活跃会话置顶");
    assert.match(groups, /active: all\.filter\(\(s\) => s\.starred !== true && s\.archived !== true\)/, "普通活跃分组须排除已收藏（防双段重复）");
    const render = panelsSrc.slice(panelsSrc.indexOf("function renderSessionsPanel"), panelsSrc.indexOf("/** 归档折叠头"));
    assert.match(render, /const activeAll = \[\.\.\.starred, \.\.\.active\];/, "渲染须先拼收藏置顶段");
});

test("守门：文案 zh/en 双表——strings.js pnStar/pnUnstar + i18n.ts starFail，UI 用「收藏」不用「书签」", () => {
    const zhIdx = stringsSrc.indexOf("const ZH = {");
    const enIdx = stringsSrc.indexOf("const EN = {");
    assert.ok(zhIdx >= 0 && enIdx > zhIdx, "strings.js 结构异常（ZH/EN 表缺失）");
    const zhTable = stringsSrc.slice(zhIdx, enIdx);
    const enTable = stringsSrc.slice(enIdx);
    assert.ok(zhTable.includes("pnStar:"), "zh 表缺 pnStar");
    assert.ok(enTable.includes("pnStar:"), "en 表缺 pnStar");
    assert.ok(zhTable.includes("pnUnstar:"), "zh 表缺 pnUnstar");
    assert.ok(enTable.includes("pnUnstar:"), "en 表缺 pnUnstar");
    assert.match(zhTable, /pnStar: "收藏/, "zh 文案须用「收藏」（不用「书签」——那是 prompt 收藏）");
    assert.match(enTable, /pnStar: "Star/, "en 文案须用 Star");
    const zhI18n = i18nSrc.slice(i18nSrc.indexOf("zh: {"), i18nSrc.indexOf("en: {"));
    const enI18n = i18nSrc.slice(i18nSrc.indexOf("en: {"));
    assert.match(zhI18n, /starFail: \(msg: string\) => `收藏失败/, "i18n.ts zh 表缺 starFail");
    assert.match(enI18n, /starFail: \(msg: string\) => `Star failed/, "i18n.ts en 表缺 starFail");
});
