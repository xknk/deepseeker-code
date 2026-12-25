/**
 * @file vscode/tests/approval-deny-note-scan.test.ts
 * @description 守门（#18 审批第二批 B2，2026-12-22，纯源码扫描——VSCode 无 DOM 台架）：
 *  拒绝附指令链路的关键不变量钉死在源码文本上，防止后续改动悄悄断链：
 *   1. extension.ts "approval" 帧组装：deny 且 msg.message 非空字符串 → 对象形态 {decision:'deny',message}；
 *      缺失/空白 → 原决策字符串（旧 webview 兼容）；
 *   2. modals.js bindApprovalKeydown 对备注输入框早退（e.target.id === DENY_NOTE_ID），
 *      输入框内 Enter=带 note 提交、框外 Esc=纯拒绝一键（现状行为不变）；
 *   3. 草稿生命周期：存 state.approvalNote、重建后 value 回填、提交即清空；
 *   4. 词表串 mdDenyNotePh 在 zh/en 两表各存在（键集相等由 core tests/i18n-parity.test.ts 钉）。
 *
 *  运行：cd src/vscode && node --import tsx --import ../core/tests/ascii-stdout.mjs --test tests/approval-deny-note-scan.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const HERE = dirname(fileURLToPath(import.meta.url));
const extensionSrc = readFileSync(join(HERE, "..", "src", "extension.ts"), "utf-8");
const modalsSrc = readFileSync(join(HERE, "..", "src", "webview", "modals.js"), "utf-8");
const eventsSrc = readFileSync(join(HERE, "..", "src", "webview", "events.js"), "utf-8");
const stringsSrc = readFileSync(join(HERE, "..", "src", "webview", "strings.js"), "utf-8");

test("守门：approval 帧组装 msg.message → 对象形态（#18-B2）", () => {
    const approvalCase = extensionSrc.slice(extensionSrc.indexOf('case "approval"'), extensionSrc.indexOf('case "plan"'));
    assert.ok(approvalCase.includes("msg.message"), "extension.ts 审批帧须读 msg.message（webview 带回的用户原话）");
    assert.ok(
        /typeof msg\.message === "string"/.test(approvalCase),
        "message 须校验为 string（旧 webview / 恶意帧不带该字段时回落纯字符串决策）",
    );
    assert.ok(
        /decision:\s*"deny",\s*message:\s*note/.test(approvalCase),
        "deny 且 note 非空 → 组装 {decision:'deny', message} 对象形态交 host.resolveApproval",
    );
});

test("守门：bindApprovalKeydown 对备注输入框早退 + Enter/Esc 分流（#18-B2）", () => {
    assert.ok(
        /e\.target\.id === DENY_NOTE_ID/.test(modalsSrc),
        "键盘路由须对备注输入框（DENY_NOTE_ID）早退——输入框内按键不得驱动 ↑↓/Enter/Esc 选项",
    );
    // 输入框内：Enter=提交 deny+note（e.target.value 为活值）；Esc=清空失焦
    assert.ok(
        /sendApproval\("deny",\s*e\.target\.value\)/.test(modalsSrc),
        "输入框内 Enter 须带 e.target.value 提交 deny+note",
    );
    // 框外：Esc=纯拒绝一键（不带 note 参数——现状行为，草稿有内容也不带）
    assert.ok(
        /e\.key === "Escape"\) \{\s*e\.preventDefault\(\);\s*sendApproval\("deny"\); \/\/ 纯拒绝一键/.test(modalsSrc),
        "框外 Esc 须为纯拒绝一键 sendApproval(\"deny\")（现状不变红线）",
    );
});

test("守门：草稿存 state.approvalNote 且重建回填、提交清空（#18-B2）", () => {
    assert.ok(
        /value="\$\{escapeHtml\(state\.approvalNote\)\}"/.test(modalsSrc),
        "renderApproval 每次重建 innerHTML——输入框 value 须回填 state.approvalNote 草稿，否则打字后任何重渲染丢稿",
    );
    assert.ok(
        /input[^]*?addEventListener\("input",\s*\(\)\s*=>\s*\{\s*state\.approvalNote\s*=\s*noteInput\.value/.test(modalsSrc),
        "输入框须把实时内容存回 state.approvalNote（草稿随存随写）",
    );
    const sendApprovalBody = modalsSrc.slice(modalsSrc.indexOf("function sendApproval"), modalsSrc.indexOf("function renderApproval"));
        assert.ok(
            sendApprovalBody.includes('state.approvalNote = ""'),
            "sendApproval 提交即清草稿（决策提交/取消清空点）",
        );
        // 非提交路径关审批条（abort/新会话/下一张审批卡）也须清草稿，防残留带进下一次审批
        const reqCase = eventsSrc.slice(eventsSrc.indexOf('case "approval_request"'), eventsSrc.indexOf('case "vision.downgraded"'));
        assert.ok(
            /state\.approvalNote = ""/.test(reqCase),
            "approval_request 事件须清上轮草稿（防非提交路径残留）",
        );
        const closeFn = modalsSrc.slice(modalsSrc.indexOf("function closeAllModals"), modalsSrc.indexOf("export {"));
        assert.ok(
            /state\.approvalNote = ""/.test(closeFn),
            "closeAllModals 须清拒绝备注草稿（清屏同时清草稿）",
        );
    });

test("守门：mdDenyNotePh 词表串 zh/en 两表各存在（#18-B2）", () => {
    const zhIdx = stringsSrc.indexOf("const ZH = {");
    const enIdx = stringsSrc.indexOf("const EN = {");
    assert.ok(zhIdx >= 0 && enIdx > zhIdx, "strings.js 结构异常（ZH/EN 表缺失）");
    const zhTable = stringsSrc.slice(zhIdx, enIdx);
    const enTable = stringsSrc.slice(enIdx);
    assert.ok(zhTable.includes("mdDenyNotePh:"), "zh 表缺 mdDenyNotePh");
    assert.ok(enTable.includes("mdDenyNotePh:"), "en 表缺 mdDenyNotePh");
});

test("守门：选项组同源 optionGroupFor——导航+渲染共用、窄组收窄（#18-A1）", () => {
    assert.ok(/const optionGroupFor = \(toolName, cause\)/.test(modalsSrc), "modals.js 须定义 optionGroupFor（A1 场景化选项组；2026-12-25 起 cause 同源——sensitive-file 窄组）");
    assert.ok(
        /toolName === "read_mcp_resource" \|\| toolName === "get_mcp_prompt"/.test(modalsSrc),
        "read_mcp_resource/get_mcp_prompt 须收窄至 允许本次/拒绝（假按钮，已拍板）",
    );
    const navFn = modalsSrc.slice(modalsSrc.indexOf("function bindApprovalKeydown"), modalsSrc.indexOf("function sendApproval"));
    assert.ok(
        navFn.includes("optionGroupFor(state.pendingApproval.toolName, state.pendingApproval.cause)"),
        "键盘导航须取 optionGroupFor 同源组（防选到隐藏项/下标错位）",
    );
    const renderFn = modalsSrc.slice(modalsSrc.indexOf("function renderApproval"), modalsSrc.indexOf("// ———————— 提问条"));
    assert.ok(renderFn.includes("optionGroupFor(p.toolName, p.cause)"), "renderApproval 渲染须取 optionGroupFor 同源组");
    assert.ok(!/const APPROVAL_DECISIONS = \[/.test(modalsSrc), "旧静态 APPROVAL_DECISIONS 全表须退役（防两份清单分叉）");
});
