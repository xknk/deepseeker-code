/**
 * @file cli/tests/approval-deny-note-scan.test.ts
 * @description 守门（#18 审批第二批 B3，2026-12-22，纯源码扫描——Ink 交互不做真机自动化）：
 *  CLI 拒绝附指令链路的关键不变量钉死在源码文本上：
 *   1. App.tsx 审批分支：denyNoteFocus 编辑态只认 Esc（清空失焦回导航）；导航态 Esc=纯拒绝一键
 *      （现状不变红线——resolveApproval('deny') 不带 note 参数）；
 *   2. Enter 在拒绝项上进入备注编辑态（不得直提，否则附指令永远输不进去）；
 *      提交分流：有内容→{decision:'deny', message} 对象形态、空→裸 'deny'；
 *   3. 类型链放宽三处（useChatState PendingApproval.resolve / resolveApproval / cliHost askApproval
 *      为 ApprovalOutcome）——回归窄化立即编不过本扫描（防手滑改回，spec §2.1 ◆）。
 *
 *  运行：cd src/cli && node --import tsx --import ../core/tests/ascii-stdout.mjs --test tests/approval-deny-note-scan.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const HERE = dirname(fileURLToPath(import.meta.url));
const appSrc = readFileSync(join(HERE, "..", "src", "App.tsx"), "utf-8");
const useChatStateSrc = readFileSync(join(HERE, "..", "src", "useChatState.ts"), "utf-8");
const cliHostSrc = readFileSync(join(HERE, "..", "src", "cliHost.ts"), "utf-8");
const approvalModalSrc = readFileSync(join(HERE, "..", "src", "components", "ApprovalModal.tsx"), "utf-8");

test("守门：审批编辑态 Esc=清空失焦、导航态 Esc=纯拒绝一键（#18-B3）", () => {
    const approvalBranch = appSrc.slice(appSrc.indexOf("if (state.pendingApproval)"), appSrc.indexOf("if (state.pendingQuestion)"));
    assert.ok(
        /denyNoteFocusRef\.current/.test(approvalBranch),
        "审批分支须有 denyNoteFocus 编辑态分流（denyNoteFocusRef）",
    );
    assert.ok(
        /setApprovalNote\(""\)/.test(approvalBranch),
        "编辑态 Esc 须清空备注草稿（清空失焦回导航态）",
    );
    // 导航态 Esc：纯拒绝一键（裸 'deny'，不带 note 参数——现状不变红线）
    assert.ok(
        /key\.escape \|\| \(key\.ctrl && ch === "g"\)\) state\.resolveApproval\('deny'\);/.test(approvalBranch),
        "导航态 Esc 须为纯拒绝一键 resolveApproval('deny')（现状不变红线）",
    );
});

test("守门：Enter 拒绝项进入编辑态 + 提交分流 note/裸 deny（#18-B3）", () => {
    const approvalBranch = appSrc.slice(appSrc.indexOf("if (state.pendingApproval)"), appSrc.indexOf("if (state.pendingQuestion)"));
    assert.ok(
        /d === 'deny'\) \{ setApprovalEditing\(true\); \}/.test(approvalBranch),
        "导航态 Enter 在拒绝项上须进入备注编辑态（直提会让附指令永远输不进去）",
    );
    const confirmFn = appSrc.slice(appSrc.indexOf("const confirmApprovalNote"), appSrc.indexOf("confirmApprovalNote", appSrc.indexOf("const confirmApprovalNote") + 30));
    assert.ok(
        /decision:\s*'deny',\s*message:\s*note/.test(confirmFn),
        "提交须带用户原话对象形态 {decision:'deny', message}",
    );
    assert.ok(
        /:\s*'deny'\)/.test(confirmFn),
        "空备注提交须回落裸 'deny'（纯拒绝路径逐字节不变）",
    );
});

test("守门：MultilineInput 内嵌审批模态（QuestionModal 同款、禁新依赖）(#18-B3)", () => {
    assert.ok(
        approvalModalSrc.includes('from "./MultilineInput.tsx"'),
        "ApprovalModal 须内嵌自研 MultilineInput（禁引 TextInput 新依赖）",
    );
    assert.ok(
        /selectedIndex === denyIdx/.test(approvalModalSrc),
        "备注输入框须以 denyIdx（拒绝项选中，随 optionGroupFor 组内取）为渲染门",
    );
    assert.ok(
        /active=\{noteEditing\}/.test(approvalModalSrc),
        "MultilineInput active 须绑定 noteEditing（未编辑态不按键）",
    );
});

test("守门：类型链放宽为 ApprovalOutcome（#18-B3，防窄化回归）", () => {
    assert.ok(
        useChatStateSrc.includes("ApprovalOutcome") && !useChatStateSrc.includes("ApprovalDecision"),
        "useChatState.ts 审批类型须全量 ApprovalOutcome（残留 ApprovalDecision = 窄化回归）",
    );
    assert.ok(
        /resolve:\s*\(v:\s*ApprovalOutcome\)/.test(useChatStateSrc),
        "PendingApproval.resolve 须为 ApprovalOutcome",
    );
    assert.ok(
        /Promise<ApprovalOutcome>/.test(cliHostSrc),
        "cliHost createCliRequestApproval 的 askApproval 返回类型须为 ApprovalOutcome",
    );
});

test("守门：选项组同源 optionGroupFor——导航+渲染共用、窄组收窄（#18-A1）", () => {
    assert.ok(approvalModalSrc.includes("export const optionGroupFor"), "ApprovalModal 须导出 optionGroupFor（导航/渲染同源）");
    assert.ok(
        approvalModalSrc.includes('toolName === "read_mcp_resource"') && approvalModalSrc.includes('"get_mcp_prompt"'),
        "CLI 窄组须含 read_mcp_resource / get_mcp_prompt 收窄（假按钮，已拍板）",
    );
    const appApproval = appSrc.slice(appSrc.indexOf("if (state.pendingApproval)"), appSrc.indexOf("if (state.pendingQuestion)"));
    assert.ok(
        appApproval.includes("optionGroupFor(state.pendingApproval.toolName, state.pendingApproval.cause)"),
        "App 键盘导航须取 optionGroupFor 同源组（防选到隐藏项/下标错位；2026-12-25 起 cause 一并同源——sensitive-file 窄组）",
    );
    assert.ok(
        !/APPROVAL_DECISIONS\s*=\s*\['allow-once'/.test(appApproval),
        "App 局部静态四态表须退役（防两份清单分叉）",
    );
    assert.ok(
        /const group = optionGroupFor\(toolName, cause\)/.test(approvalModalSrc),
        "ApprovalModal 渲染须取 optionGroupFor 同源组（2026-12-25 起 cause 一并同源——sensitive-file 窄组）",
    );
});
