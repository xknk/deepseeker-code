/**
 * @file tests/cn-screen-strings-scope.test.ts
 * @description #15 回潮闸门（2026-12-03）：P0 屏显面文件（core 产出、经 tool.end/审批/回显上屏）的
 *  「非注释、非 description 的中文字符串字面量」行数必须 ≤ 白名单——白名单=施工终态快照
 *  （schema description 是模型面提示词工程串，有意保留中文；测试/词表文件不在扫描范围）。
 *  口径与 .ai-docs/core屏显串英文输出化方案-2026-12-03.md §二 一致：**是否要改=串是否上屏给人看**。
 *  新增屏显中文串必须：入词表（i18n-core-tables.test.ts 钉 parity/纯度）或显式改白名单并注明理由。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const CN = /[一-鿿]/;
/** 行内「引号包裹且含中文」的近似判定（模板串多行值只算首行——与施工期扫描器同口径）。 */
const STR_LIT = /(['"`])[^'"`\n]*[一-鿿][^'"`\n]*\1/;

/**
 * 白名单：文件 → 允许的残留行数（施工终态快照）。
 * 残留构成：schema description 续行（description: 键匹配行已被排除，多行拼接的后续行在此计入）+
 * 模型面提示词串（§二「不动」清单）。超限=新增了屏显中文串，必须入词表或改白名单说明。
 */
const WHITELIST: Record<string, number> = {
    // —— agent 域（模型面提示词串为残留主体：truncate/systemPrompt/agentNudges/subagent/recall 等整文件不动）——
    "src/core/src/agent/runAgent.ts": 2,   // 残留 2 行=模块头注释式字符串表（模型面）+ 压缩后 400 恢复 console.warn 诊断行（2026-12-25，仅终端/输出面板，非上屏文案），已核
    "src/core/src/agent/toolExecution.ts": 1,   // 卡 2（2026-12-30）+1：plan-file 方案写回失败的 console.warn 诊断行（仅终端/输出面板，非上屏文案，与 streamInference 同性质）
    "src/core/src/agent/toolScheduling.ts": 0,
    "src/core/src/agent/backgroundTool.ts": 0,
    "src/core/src/agent/agentWake.ts": 5,
    "src/core/src/agent/subagent.ts": 15,  // 残留=续跑说明/身份/汇报要求等模型面提示词块（§二不动）
    "src/core/src/agent/truncate.ts": 59,   // 卡 A 任务锚（2026-12-21）：HEAD 基线实测 38（旧白名单 40 过时）+ 新增 4 行模型面串（TASK_HEADER / TASK_LABELS / directiveTextOf 标签防护正则行 / clipDirective recall 尾注）− mergeSummarySlot 手拼改走 assembleSlot 删 1 行索引头串 = 41；#16-①（2026-12-22）compact.fail payload 诊断串 +4（'已中止'×2 / 熔断计数模板 / '压缩未产生尺寸释放'——fail reason 仅诊断用，UI 消费端静默清行不显示，人话失败文案走既有 info/final 中文通道）= 45；单批降级保全（2026-12-25）+2（salvageLine 降级标记行——进叙述合成请求的模型面串，非 UI；批失败 console.warn 诊断行——仅终端/输出面板）= 47；卡 2 写入账本（2026-12-29）+2：batchSummaryPrompt 与 checkpointRules（checkpointPrompt/checkpointDirectPrompt 共用）各 1 行「已完成」项以 ⟦DSC:LEDGER⟧ 为准的规则句——均为摘要请求的模型面提示词串（非 UI），沿用 nudge/摘要提示词内联中文惯例 = 49；卡 3 计划模式事实清单（2026-12-29 调研阶段收敛治理）+10：CHECKPOINT_FACTS_HEADING 声明 + CHECKPOINT_FORMAT_PLAN 五个 bullet + batchSummaryPrompt planMode 变体 + checkpointRules planMode 分支拆行（实体名/6000 字预算三元/直接输出各自成行净 +3）——均为计划模式摘要/合成请求的模型面提示词串（非 UI），同批惯例 = 59
    "src/core/src/agent/systemPrompt.ts": 8,
    "src/core/src/agent/agentNudges.ts": 34,   // 33→34（2026-12-31 #30）：READ_ESCALATE_TEXT 一行（读侧升级重提醒文案，模型面，同 BARREN_TEXT 先例）   // 30→31（2026-12-31 #29 追加卡）：READ_ONLY_CAP_TEXT 一行（普通模式只读长跑熔断强提醒文案，模型面提示词，同 BARREN_TEXT 先例）；29→30（2026-12-30 卡 2 第 8 条，第七版）：withPlanFilePath 一行（收敛提醒 / 被拒转向提醒末尾带方案文件路径，模型面）；28→29（2026-12-30 卡 2 计划模式对齐 CC）：PLAN_FILE_TEXT 一行（方案文件路径与用法提醒，模型面）；26→28（2026-12-30）：PLAN_WRAP 轮数线两条文案（模型面）   // 13→14（2026-12-21 卡 C 只读空转熔断）：BARREN_TEXT 强提醒文案 1 行（模型面提示词，指到 ⟦DSC:TASK⟧ 任务锚）；14→22（2026-12-22 复核空转治理批）：新增 8 行 nudge 模型面文案——REVIEW_CHECKLIST_TEXT（卡 C 首轮复核引导）/ POSTCOMPACT_TODOS_TEXT 构造器 + POSTCOMPACT_FALLBACK_TEXT（卡 B 压缩后清单快照与退化分支）/ NOOP_CD_TEXT（卡 E 裸 cd）/ EVIDENCE_ARCHIVE_TEXT + EVIDENCE_ARCHIVE_STRONG_TEXT + EVIDENCE_FRAGMENT_TEXT（§十二 EVIDENCE_SCOPE 两形态三档）/ REPEAT_STRONG_TEXT（卡 A v2 强提醒），均为 nudge 内联中文惯例（同 BARREN_TEXT 先例）；REPEAT_GREP_TEXT 同行替换不增量；22→23（2026-12-29 调研阶段收敛治理卡 2）：PLAN_WRAP_SOFT_TEXT 1 行（计划模式调研收敛软提醒文案，nudge 内联中文惯例；PLAN_WRAP_FIRM_TEXT 一行与 REPEAT_STRONG_TEXT 同形态同行不增量）；24→26（2026-12-30 交接保留通用化）：PLAN_WRITE_SOFT_TEXT / PLAN_WRITE_FIRM_TEXT 两行（已批准方案实现 run 只读未写提醒，模型面）
    "src/core/src/agent/streamInference.ts": 14,   // 13→14（2027-01-01 #27 卡 2 借眼睛）：新增「正在借 X 读图」console.warn 进度诊断行（仅终端/输出面板，非上屏文案，与同行既有同性质）   // 11→13（2026-12-31 卡 7）：计划期模型退化两处 console.warn 诊断行（预检退化 1 行 + 运行期退化 1 行——仅终端/输出面板，非上屏文案，与同行既有 11 处同性质）   // 9→11（2026-12-14 连接类重试分流）：新增 1 处连接类退避日志（累计等待 x/120s）+ attemptLabel 变量从 console.warn 行拆出，均为 console.warn 终端日志（非上屏文本，与同行既有 9 处同性质）
    "src/core/src/serve/chatProcessing.ts": 9,   // 8→9（2027-01-01 #27 卡 2 借眼睛）：入站转述 wire 拼接头「（图 N，已由 X 读取）」1 行——模型面串（进模型上下文，同 nudge 内联中文惯例），非 UI 屏显
    "src/core/src/serve/createServer.ts": 1,   // 残留 1 行=行尾注释里的引号文本（非字符串字面量）
    "src/core/src/serve/auth.ts": 0,
    // —— tool 域 ——
    "src/core/src/tool/guard.ts": 0,
    "src/core/src/tool/permissions.ts": 0,
    "src/core/src/tool/strings.ts": 999, // 词表本体（zh 侧中文=应然），不计较
    "src/core/src/tool/undo/restore.ts": 0,
    "src/core/src/tool/worktree/manager.ts": 0,
    "src/core/src/tool/mcp/loader.ts": 0,
    "src/core/src/tool/mcp/client.ts": 0,
    // —— registry 工具文件（残留=schema description）——
    "src/core/src/tool/registry/fs.ts": 30,
    "src/core/src/tool/registry/web.ts": 8,
    "src/core/src/tool/registry/workflow.ts": 6,
    "src/core/src/tool/registry/workflowHelpers.ts": 4,
    "src/core/src/tool/registry/http.ts": 8,
    "src/core/src/tool/registry/typescript.ts": 9,   // description 多行拼接续行（首行带键已排除）
    "src/core/src/tool/registry/git.ts": 0,
    "src/core/src/tool/registry/ide.ts": 10,   // description 多行拼接续行
    "src/core/src/tool/registry/background.ts": 4,
    "src/core/src/tool/registry/notebook.ts": 6,
    "src/core/src/tool/registry/worktree.ts": 6,
    "src/core/src/tool/registry/ask.ts": 4,   // description 多行拼接续行
    "src/core/src/tool/registry/document.ts": 6,
    "src/core/src/tool/registry/spreadsheet.ts": 6,
    "src/core/src/tool/registry/undo.ts": 4,
    "src/core/src/tool/registry/glob.ts": 6,
    "src/core/src/tool/registry/search.ts": 6,
    "src/core/src/tool/registry/todo.ts": 4,
    "src/core/src/tool/registry/command.ts": 6,
    "src/core/src/tool/registry/agent.ts": 8,
    "src/core/src/tool/registry/memory.ts": 41, // 召回/保存引导=模型面（§二不动）；40→41（#28 卡 4b）：memory_delete 新增 scope 参数的 schema description 行（scope: 键开头不匹配 description: 排除规则，模型面提示词串）
    "src/core/src/tool/registry/recall.ts": 25, // 召回引导=模型面（§二不动）
    // —— commands / hooks / memory / session ——
    "src/core/src/commands/bashDirect.ts": 0,
    "src/core/src/commands/loader.ts": 0,
    "src/core/src/hooks/loader.ts": 6,
    "src/core/src/memory/loader.ts": 3,
    "src/core/src/session/exportMarkdown.ts": 0,
};

const countCnStringLines = (relPath: string): { count: number; samples: string[] } => {
    const abs = path.join(ROOT, relPath);
    if (!fs.existsSync(abs)) return { count: -1, samples: [] };   // 文件不存在：后续单独报
    const lines = fs.readFileSync(abs, "utf-8").split(/\r?\n/);
    const samples: string[] = [];
    let count = 0;
    lines.forEach((ln, i) => {
        const t = ln.trim();
        if (!CN.test(ln) || !STR_LIT.test(ln)) return;
        if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
        if (/description\s*:/.test(t)) return;   // schema description 键行（模型面）不计数
        count++;
        if (samples.length < 5) samples.push(`${i + 1}: ${t.slice(0, 120)}`);
    });
    return { count, samples };
};

describe("cn screen strings scope — #15 屏显面中文回潮闸门", () => {
    it("P0 屏显面文件残留中文串 ≤ 白名单（超限=新中文串未入词表）", () => {
        const violations: string[] = [];
        const missing: string[] = [];
        for (const [rel, cap] of Object.entries(WHITELIST)) {
            const { count, samples } = countCnStringLines(rel);
            if (count === -1) { missing.push(rel); continue; }
            if (count > cap) {
                violations.push(`${rel}: ${count} > ${cap}\n    ${samples.join("\n    ")}`);
            }
        }
        assert.ok(missing.length === 0, `白名单里的文件不存在（被挪/被删？更新 WHITELIST）：${missing.join(", ")}`);
        assert.ok(violations.length === 0,
            `屏显面新增中文串（必须入双语词表，见 tests/i18n-core-tables.test.ts 与方案文档 §三）：\n${violations.join("\n")}`);
    });
});
