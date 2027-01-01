/*
 * @Author: fanqianliang 2438756801@qq.com
 * @Date: 2026-08-10 00:00:00
 * @FilePath: \deepSeekCode\src\core\src\agent\agentNudges.ts
 * @Description: agent 主循环的 ephemeral nudge 调度器 —— 四类「机制性提示」文案 + 触发/预算/调度集中于此，
 *   runAgent 主循环只保留薄调用（pickNudge / interceptFinal / noteToolCall），控制流与提示词解耦。
 *
 *   四类 nudge 均走 ephemeral 尾部副本（推理时附加，不进 message 数组/transcript/压缩 → 保 message[0] 前缀稳定，
 *   DeepSeek 隐式缓存跨轮命中）：
 *   - VERIFY_UNPROVEN（T1，2026-11-13）：「改过代码 + 无成功验证 + 未交代」判据，默认 on 档真拦推轮
 *     （2027-01-01 Gate 裁决转正，此前 dry 档只记账不推轮）
 *     （DEEP_SEEK_VERIFY_FENCE=on 真拦 / off 全关）；走执行后 outcome 回调武装（noteToolOutcome），详见下方常量区。
 *   - PLAN_FIRST：首轮规划引导——顶层非计划模式下，用户首条 prompt 疑似非平凡实现任务时，引导先调 enter_plan_mode 规划（仅首轮一次）。
 *   - PHANTOM：空 content 守护（空包/纯崩溃）——既无实质文本又无 tool_calls 时注入重试（上限 PHANTOM_RETRY_MAX）。
 *   - EARLY_FINAL：早收尾守护——有实质文本、但轮次极少且无明确完成声明时推一轮让其自检（上限 EARLY_FINAL_MAX）。
 *     ★ 按信号武装：仅当本 run 已发生过工具调用、或首条 prompt 疑似非平凡实现任务（looksComplex）时才拦；
 *     纯寒暄/闲聊/问答不拦（2026-09-11「你好」被逼写结题报告事故）。
 *   - NUDGE：长任务周期自评——每 NUDGE_EVERY 轮提醒模型自决收尾（对标 CC：靠模型自收敛 + 用户中止，不硬停）。
 *
 *   死循环保险：EARLY_FINAL 预算全局计次、不随工具调用重置，推满上限后无论如何收尾都放行；PHANTOM 只计连续空包，
 *   有 tool_calls 即重置。两者互斥（空 content 走 PHANTOM，非空走 EARLY_FINAL）。
 *
 *   2026-12-22 复核空转治理批（.ai-docs/复核空转治理-2026-12-22.md，全走 ephemeral 尾部副本，不进 message 数组/
 *   transcript/压缩）：REVIEW_CHECKLIST（卡 C 复核任务先建清单）/ POSTCOMPACT_TODO（卡 B 压缩后清单快照）/
 *   NOOP_CD（卡 E 裸 cd 计数）/ EVIDENCE_SCOPE（§十二 越界取证，档案面+碎步两形态）/ REPEAT_STRONG（卡 A v2
 *   升级梯强提醒，DEEP_SEEK_REPEAT_BREAKER strong/on 档才真注入，默认 dry 只记 would_fire）。
 *   三卡共用的「有效新信息」判定是本文件的单点 helper（§12.6-3，禁止复制判定逻辑），语义见其注释块。
 *   2026-12-29 调研阶段收敛治理（.ai-docs/调研阶段收敛治理-2026-12-29.md）：PLAN_WRAP（卡 2，计划模式
 *   调研收敛提醒——窗口占比 56%/61% 两档各一次，仅 planMode 且 depth===0，提醒提交方案不做强制交还）。
 *
 *   ★ #28 卡 1（2026-12-31）STOP_HELD 闸：模型「正当停下」时不推「继续推进」类提醒。三类机制信号
 *   （① 本 run 有工具被闸门/审批拒且之后无成功的非只读工具；② ask_question 没拿到回答且之后无被回答
 *   的提问；③ 本 run 派出的子代理/后台任务还在飞——isAsyncPending 闭包由 runAgent 注入，本模块不
 *   import agentWake/background 防模块环）任一成立 → interceptFinal 最前面返回 STOP_HELD 记账
 *   （injected:false + reason，预算不消耗，放行收尾）；空回复不走这闸（照旧 PHANTOM）。信号源：
 *   runAgent 的 onToolOutcome 第 4 参 meta（toolExecution 组装 denied/readOnly/awaitingUser/autoBg）。
 */

import os from "os";
import { appConfig } from "@/config/index.ts";
import { isReadonlyParseCommand } from "@/tool/autoPermission.ts";
import { isApprovedPlanDirective } from "./truncate.ts";

/** ephemeral nudge 消息（role=system，作为推理时尾部副本追加，不落盘）。
 *  disposition（T1 计量，2026-11-13）：仅 VERIFY_UNPROVEN pending 携带 'fired'，pickNudge 消费透传到
 *  nudge.injected 事件 metadata——否则 Gate 在 on 档只能看到 fired 一个值（§2.2⑤）。其余 fence 不带。 */
export type NudgeMsg = { role: 'system'; content: string; disposition?: string };

/** interceptFinal 命中结果（T1 返回类型改造，2026-11-13）：原来是 boolean（true=已注入应 continue），
 *  现在带 fence 名与注入事实，供 runAgent 的 interceptFinal 出口发 nudge.injected 计量事件。
 *  injected:true → runAgent continue（pending 下一轮经 pickNudge 消费、pickNudge 内记账 injected:true）；
 *  injected:false → dry-run / 武装后被解除，runAgent 放行收尾并在 interceptFinal 出口记账（不 continue）。
 *  ★ disposition 仅 VERIFY_UNPROVEN 有 verified/disclaimed 两种解除语义，其余 fence 恒 'fired'。 */
export type NudgeFinalHit = { fence: string; injected: boolean; disposition: 'fired' | 'verified' | 'disclaimed' | 'held'; reason?: string };

/** 从 nudge 文案首行提取 fence 标识（⟦DSC:XXX⟧ 内的 XXX）：nudge.injected 计量事件的 fence 字段来源。
 *  所有 nudge 文案的首行都是 fence 行（构造惯例：`${FENCE}\n${TEXT}`），无命中返回 'UNKNOWN'（不应出现，出现即文案构造惯例被破坏）。 */
export const nudgeFenceOf = (content: string): string => {
    const firstLine = (content || '').split('\n')[0] || '';
    const m = /⟦DSC:([A-Z_]+)⟧/.exec(firstLine);
    return m ? m[1] : 'UNKNOWN';
};

// —— 阈值 / fence ——
const NUDGE_EVERY = 40;                  // 每 N 轮注入一次周期自评
const NUDGE_FENCE = "⟦DSC:NUDGE⟧";
const PHANTOM_FENCE = "⟦DSC:PHANTOM⟧";
const PHANTOM_RETRY_MAX = 2;             // 空响应最多重试次数
const EARLY_FINAL_FENCE = "⟦DSC:EARLY_FINAL⟧";
const EARLY_FINAL_TURN_THRESHOLD = 2;    // round ≤ 此值且无完成声明、且守护已武装（开过工/实现型任务）→ 视为过早收尾
const EARLY_FINAL_MAX = 1;               // 整个 run 最多推 1 次（硬死循环保险）
const TOOL_DIGEST_FENCE = "⟦DSC:TOOL_DIGEST⟧";
const TOOL_DIGEST_MAX = 2;               // 「工具消化收尾」守护：刚执行完工具就草草收尾时最多推 2 次
const TOOL_DIGEST_WINDOW = 2;            // 距上次工具调用 ≤ 此轮数才视为「工具消化期内」
const TOOL_DIGEST_TEXT_MAX_LEN = 30;     // ★ 只拦「空手收尾」：finalText 去空白后短于此才视为没给实质回应；长总结绝不拦（防「连续 final、中间无 user」）
const PLAN_FIRST_FENCE = "⟦DSC:PLAN_FIRST⟧";
// —— 重复检索检测（REPEAT_RETRIEVAL）——
//   一次中等需求烧 800w token 的主要病态循环：同一文件被反复 read（trace 实测 Table.vue 10×、PaymentPlanDetail.vue 8×）、
//   同一意图被反复 grep。此处运行时计数，命中阈值即注入一次 ephemeral nudge，与 systemPrompt 的「反碎步」引导互补：
//   提示词管「检索风格」，nudge 拦「已发生的重复循环」。预算全局计次（REPEAT_NUDGE_MAX），防模型无视 nudge 仍重复时无限堆积。
const REPEAT_FENCE = "⟦DSC:REPEAT_RETRIEVAL⟧";
const READ_REPEAT_THRESHOLD = 3;     // 同一路径第 3 次读取 → nudge（前两次可能是先浏览后细读，属正常）
const GREP_REPEAT_THRESHOLD = 2;     // 同一检索（同词+同路径）第 2 次即 nudge（grep 重复几乎必为浪费；跨目录扩围不算）
const REPEAT_NUDGE_MAX = 3;          // 整个 run 最多推 3 次重复检索 nudge（推满即停，避免与无效模型无限拉扯）
// ★ #30 真机 bea19dd2 审计（2026-12-31）：读侧 once-per-path 欠 firing——同文件读到 8 次全程只提醒 1 次
//   （检索侧有 3 次预算+升级梯，读侧第 2 次后永久沉默）。两级修：①已提醒路径每多读 READ_ESCALATE_EVERY
//   次升级重提醒一次（文案升级为「信息已足够，立即产出」，独立小预算 2 次/run）；②noteCompaction 重置
//   读/检索计数与预算——压缩后上下文重建，模型重读是合法的（硬缓存会饿死模型），旧计数不该继承。
//   env DEEP_SEEK_READ_ESCALATE_EVERY=0 关升级（保留压缩重置）。
export const READ_ESCALATE_EVERY = (() => {
    const v = Number(process.env.DEEP_SEEK_READ_ESCALATE_EVERY);
    return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 4;
})();
const READ_ESCALATE_MAX = 2;         // 升级重提醒每 run 上限（独立于 REPEAT_NUDGE_MAX，防读侧吃光检索预算）
const READ_ESCALATE_TEXT = (p: string, n: number): string =>
    `「${p}」你已第 ${n} 次读取——此前提醒后仍在重复读它。该文件已到手的信息足够动手了：立即基于已有内容产出（修改 / 结论 / 方案的下一步），不要再发对它的读取。确因上下文压缩丢失原文而需要回看，用 recall 工具检索取回需要的段落，不要整文件顺序重读。`;

// —— todo 完成度守卫（TODO_INCOMPLETE）——
//   final 时任务清单仍有未完成项 → 推一轮核对（更新清单或继续推进）。清单状态直接取模型本 run 最后一次
//   todo_write 的 args（进程内、零 IO，比 looksComplete 关键词判定可靠）；与 EARLY_FINAL 互补——
//   那个只管 ≤2 轮的草率收尾，这个管全程（第 N 轮收尾时清单没勾完同样拦）。按信号武装：仅本 run
//   发生过 todo_write 才拦（没建过清单的任务无从核对，不误伤）。预算 1 次/run（防模型有意弃单时拉扯）。
const TODO_INCOMPLETE_FENCE = "⟦DSC:TODO_INCOMPLETE⟧";
const TODO_INCOMPLETE_MAX = 1;       // 整个 run 最多推 1 次（与 EARLY_FINAL 同级死循环保险）

// —— 「改过代码但未验证」判据（VERIFY_UNPROVEN，T1 dry-run，施工单 2026-11-13 §2.2②）——
//   语义最弱的第 5 类 interceptFinal 判定：本 run 改过代码文件（ok===true 的写工具、代码扩展名），
//   收尾时既没有成功的验证命令、文案也没交代验证情况 → 记一次 hit。默认 on 档真拦推轮
//   （2027-01-01 Gate 裁决转正：would_fire 率 50.0%、免责 0.0%，照 §5 决策矩阵切；dry 档保留可 env 显式回退）；off 档完全不判定。
//   ★ 已知漏洞故意留着（§2.3 原文）：isVerifyCommand 对 `echo "test"` 这类假命令同样放行——
//     方向是「宁多认、少拦」（与降噪目标一致，代价是多放过一些应拦场景），不是 bug，勿顺手收紧。
const VERIFY_FENCE = "⟦DSC:VERIFY_UNPROVEN⟧";
/** 代码扩展名（§2.3 照抄）：改文档/配置不该武装（.md/.json/.yaml 一律不武装）。 */
const CODE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|vue|py|go|rs|java|kt|rb|php|cs|c|cc|cpp|h|hpp|sh|ps1)$/i;
/** 验证命令识别（§2.3 照抄）：宁多认（少拦），但排掉 git 只读子命令。 */
const isVerifyCommand = (cmd: string): boolean => {
    const c = String(cmd || '').trim();
    if (/^git\s+(checkout|check-ignore|check-attr|status|diff|log)\b/i.test(c)) return false;
    return /\b(test|tests|typecheck|tsc|build|lint|check|spec|vitest|jest|pytest)\b/i.test(c);
};
/** 免责预检（先于拦截，§2.2② 照抄）：finalText 已交代验证情况 → 不推轮，仍记账（disposition:'disclaimed'）。 */
const VERIFY_DISCLAIM_RE = /未验证|未测试|未跑|没跑|无法验证|not\s+(yet\s+)?(run|tested|verified|validated)/i;
/** VERIFY 文案：三条出路（跑验证 / 说明不适用 / 声明未验证说清风险）+「已重读确认」出口——
 *  systemPrompt 认可重读属于验证手段，本 fence 只认命令，不给出口模型找不到自己的处境（§2.2② ★）。 */
const VERIFY_UNPROVEN_TEXT = `你本任务修改过代码文件，但期间没有执行过成功的验证命令，回复中也没交代验证情况。请选择其一收尾：① 运行验证命令（如 npm test / tsc / 构建 / lint）确认改动无回归；② 说明为何验证不适用（如用户明确要求不要运行）；③ 明确声明「未验证」并说清风险与建议的验证方式；④ 若你已重读全部改动确认无误（重读属于认可的验证手段），请明确写出「已重读确认」。不要不作交代就收尾。`;

// —— 预算 soft 提醒（BUDGET，成本信任链第二环 E2）——
//   主 run 花费触顶时的经济熔断提醒（硬截断在 runAgent 轮边界，此处只管文案投递）。
//   惰性闭包取花费快照（O(1) 读数，照 getContextUsage 同构）；每 run 至多一次——反复念经不省钱，
//   收敛责任交给 runAgent 的 120% 硬截断兜底。
const BUDGET_FENCE = "⟦DSC:BUDGET⟧";
/** 预算 soft 文案（方案原文）：提醒收敛，不硬停——给模型一段体面收尾的余地。 */
const BUDGET_SOFT_TEXT = (spent: number, budget: number): string => {
    const pct = budget > 0 ? Math.round((spent / budget) * 100) : 100;
    return `已花费 ¥${spent.toFixed(3)} / 预算 ¥${budget.toFixed(3)}（${pct}%）：请收敛收尾，不再展开新探索；若确需继续，用一段说明剩余工作后即止。`;
};

// —— 计划拒绝熔断（PLAN_REJECT，内核审查报告 P1-7）——
//   病理：计划模式下写工具一律被声明拒绝（planAllowed=false），模型若不转向而反复重试写操作，
//   只会空转烧到轮数上限。按「连续非 SAFE 写类工具被拒次数」熔断：NUDGE_AT 次注入转向 nudge
//   （读工具继续调研 / 提交方案），FORCE_AT 次 → runAgent 轮边界强制收尾（模型未能产出方案，
//   交回用户决策，不陪空转）。计数器在 runAgent（processToolCall 拒绝分支增量回传），本文件管文案与调度。
const PLAN_REJECT_FENCE = "⟦DSC:PLAN_REJECT⟧";
/** 连续被拒达此次数 → 注入一次转向 nudge（提示模型计划期不可写、给出出路）。 */
export const PLAN_REJECT_NUDGE_AT = 2;
/** 连续被拒达此次数 → runAgent 轮边界强制收尾（stopReason='limit'）。 */
export const PLAN_REJECT_FORCE_AT = 4;
const PLAN_REJECT_TEXT = (n: number): string =>
    `计划模式下你调用写类工具已被拒绝 ${n} 次：计划模式只允许只读调研，写类操作须待方案经用户批准后才能执行，继续重试只会被再次拒绝。请停止写操作，改用只读工具（read_file / search_grep / web_fetch 等）继续完善调研，或整理已有发现，用 exit_plan_mode 提交实现方案。`;
/** 强制收尾文案（runAgent 轮边界直接作为 final 输出，非 nudge——模型已无自决空间）。 */
export const PLAN_REJECT_FORCE_FINAL_TEXT = (n: number): string =>
    `已中止：计划模式下连续 ${n} 次写类工具调用被拒绝，模型未能产出实现方案。计划阶段到此为止，已查明的事实与调研记录保留在上下文中——你可以：①补充说明需求或放宽约束后重试；②让 agent 跳过计划模式直接实现（需自行确认风险）；③人工接手完成剩余调研。`;

// —— 计划模式收敛提醒（PLAN_WRAP，2026-12-29 调研阶段收敛治理，卡 2 / 病灶 1）——
//   病理：真实复测（蚂蚁网关 12-29）调研把窗口读到 16 万 token 才出方案（55 轮），压缩点正好落在
//   「该写方案」之前——压缩后已读原文全被归档、只剩检查点，模型没有「该收了」的信号（29 次读文件
//   21 次重读）。本 nudge 在窗口占比达档位时提醒提交方案：软档 0.56 / 强档 0.61（压缩阈值最低是
//   0.72 × 0.9 = 64.8%，调研后期每轮涨 1%～4%，两档各留 2～4 轮余量），目标是让方案在压缩之前、
//   原文还在上下文里的时候写出来。仅 planMode 且 depth===0（子 agent 与 runAgent 同口径），每档每
//   run 一次。只提醒、不做强制交还——计划模式已有 PLAN_REJECT 熔断管写工具死循环，强停的误判风险
//   见复核空转治理 §十五的教训。env DEEP_SEEK_PLAN_WRAP_SOFT / DEEP_SEEK_PLAN_WRAP_FIRM 可覆盖。
//   ★ 2026-12-30：软档文案末尾重申入口句里的篇幅要求（全文 5000 字以内、要参照的既有代码写路径与行区间即可）——
//   真实任务复测三次方案是 7840 / 11115 / 9952 字：入口句在调研开头说，到写方案时早被忘了；这条提醒恰好到在动笔那一刻。
const PLAN_WRAP_FENCE = "⟦DSC:PLAN_WRAP⟧";
// —— 方案文件提醒（PLAN_FILE，2026-12-30 计划模式对齐 Claude Code，卡 2）——
//   计划模式主循环首轮一次性注入：方案文件路径 + 用法。走提醒而不只写在入口句（两宿主 ENTER_PLAN_RESEARCH_PROMPT）
//   里，是因为用户手动开启计划模式的 run 没有入口句。路径来自 runAgent 传入的 planFilePath(sessionId)
//   （<scratch 根>/plans/<sid>.plan.md，写豁免/exit_plan_mode 读文件同源此路径）。
const PLAN_FILE_FENCE = "⟦DSC:PLAN_FILE⟧";
const PLAN_FILE_TEXT = (p: string): string => `（方案文件：${p}）这是计划模式下你唯一能写的文件，也是用户审批时看到的内容。查实一段就写进去（新建用 create_file 或 write_file、补充用 edit_file），写时路径必须逐字照抄上面给的，不要等全部查完再一次性写；需要用户决定的问题单独列一节，每条带你的建议；会影响做法的拿不准，先用 ask_question 问用户，不要为了消除不确定去读更多文件；方案写好后调用 exit_plan_mode，它会读取这个文件——提交时 plan 参数留空，以文件为准。`;
/** 卡 2 第 8 条（第七版 2026-12-30）：收敛提醒（PLAN_WRAP 两档）与被拒转向提醒（PLAN_REJECT）末尾带上方案文件路径。
 *  为什么：模型是在第 16～30 轮动笔的，那时离首轮的 PLAN_FILE 提醒已隔十几二十轮；glm-5.3 第三跑与 glm-5.3-flash
 *  臂两次实测，模型第一次写方案文件都没照抄路径（前者自己起了文件名，后者写到项目里的 .deepseeker-code/plan.md、
 *  被拒后不再试文件直接带 plan 参数提交）。没传路径（调度器独立用法）时原样返回。 */
const withPlanFilePath = (text: string, planFile?: string): string =>
    planFile ? `${text}\n（方案文件：${planFile}，路径逐字照抄；提交时 plan 参数留空）` : text;
/** 软档触发占比（窗口比例）。导出供测试钉（阈值契约）。 */
export const PLAN_WRAP_SOFT_RATIO = Number(process.env.DEEP_SEEK_PLAN_WRAP_SOFT) || 0.56;
/** 强档触发占比（窗口比例）。导出供测试钉（阈值契约）。 */
export const PLAN_WRAP_FIRM_RATIO = Number(process.env.DEEP_SEEK_PLAN_WRAP_FIRM) || 0.61;
/** 软档 / 强档的「轮数线」（2026-12-30 卡 1 提前：30/45 → **15/25**）：调研已完成的轮数达到它也触发，与上下文
 *  占比线取先到者、各档仍只一次。为什么光看占比不够：真实任务里健康的调研是 19～35 轮；爬行的是 55、66 轮。
 *  爬行的病根是「这一轮决定收了、下一轮又忘了」（思考不跨轮累积），和上下文多大无关；而每轮读得少的爬行上下文
 *  涨得慢，glm-5.3 调研 66 轮时占比才 48%，占比线永远够不着。
 *  ★ 15/25 是初值（卡 1，计划模式对齐 Claude Code 2026-12-30）：旧口径下健康调研 17～35 轮，新口径（调研以
 *  「够出方案」为准、方案边查边写进文件）要的更少。真机复测后若正常任务被提醒得太早/太晚，按数据校准一次。
 *  env DEEP_SEEK_PLAN_WRAP_SOFT_ROUNDS / DEEP_SEEK_PLAN_WRAP_FIRM_ROUNDS 可覆盖。 */
export const PLAN_WRAP_SOFT_ROUNDS = Number(process.env.DEEP_SEEK_PLAN_WRAP_SOFT_ROUNDS) || 15;
export const PLAN_WRAP_FIRM_ROUNDS = Number(process.env.DEEP_SEEK_PLAN_WRAP_FIRM_ROUNDS) || 25;
// —— #30（2026-12-31 真机 1a06dbc1 修正）：方案文件实况感知 ——
//   事故：49 轮调研 0 次写方案文件、0 次 exit_plan_mode——「边查边写」在系统提示词与入口提示里都有，但都是
//   静态指令、无状态反馈，模型一路「全查完再写」永不收敛（对照：同模型同文件的非方案摘要任务 14 轮即交付）。
//   治法 = 收敛提醒带方案文件实况：文件空 → 当场命令「先写已查明的」（exit_plan_mode 读的就是方案文件，
//   空文件根本无方案可提交）。闭包注入保持调度器零 IO（runAgent 读 statSync，单测注假）。
/** 方案文件「视为空」的字节门槛（标题/占位符不算开写）。 */
export const PLAN_FILE_MIN_BYTES = 200;
const PLAN_WRAP_SOFT_TEXT = (pct: number): string =>
    `调研已用掉上下文窗口的约 ${pct}%。请开始收敛：方案文件里已有的内容够交就提交（exit_plan_mode）；会影响做法的拿不准，先用 ask_question 问用户，不要为了消除不确定去读更多文件；还有零散事实没查清的，写进方案的「待确认」项，留到实现阶段补查，不要继续扩大检索。再读下去会触发压缩，已读的原文会被归档。方案全文控制在 5000 字以内：要参照的既有代码写出带目录的文件路径即可，不必把原文抄进方案。`;
const PLAN_WRAP_FIRM_TEXT = (pct: number): string =>
    `（再次提醒）调研已用掉约 ${pct}%，请立即提交方案；未查明项列入「待确认」。`;
const PLAN_WRAP_SOFT_ROUNDS_TEXT = (n: number): string =>
    `调研已经进行了 ${n} 轮。请开始收敛：方案文件里已有的内容够交就提交（exit_plan_mode）；要用户定的事用 ask_question 问；还有零散事实没查清的，写进方案的「待确认」，不要继续扩大检索。方案全文控制在 5000 字以内。`;
const PLAN_WRAP_FIRM_ROUNDS_TEXT = (n: number): string =>
    `（再次提醒）调研已进行 ${n} 轮，请立即提交方案；未查明项列入「待确认」。`;

// —— 已批准方案的实现 run「只读未写」提醒（PLAN_WRITE，2026-12-30 调研阶段收敛治理通用化）——
//   病理（真实任务复测三次）：方案批准后，模型开工前逐项核对用法，首写落在第 14～19 轮。开工首轮的 PLAN_START 软提醒
//   三次都没管住——模型每轮都说这回开始写了，又去查下一个用法。对照 PLAN_WRAP：在它该转向的那一刻提醒，三次都当轮
//   照做。所以这里用同一个办法：已批准方案的实现 run 里，连续若干轮只读、零写入 → 当场提醒动笔，两档各一次。
//   时序同 PLAN_WRAP（pickNudge 在本轮推理前调用，此刻已完成 round-1 轮）；有过写工具成功回执（首写轮已记）即不再
//   提醒。只提醒不强制：方案确实要先读才能动笔的，模型可以照旧。env DEEP_SEEK_PLAN_WRITE_SOFT_AT / _FIRM_AT 可覆盖。
const PLAN_WRITE_FENCE = "⟦DSC:PLAN_WRITE⟧";
/** 软档：已完成的连续只读零写入轮数达到它时提醒一次。导出供测试钉。 */
export const PLAN_WRITE_SOFT_AT = Number(process.env.DEEP_SEEK_PLAN_WRITE_SOFT_AT) || 5;
/** 强档：同上，再提醒一次。导出供测试钉。 */
export const PLAN_WRITE_FIRM_AT = Number(process.env.DEEP_SEEK_PLAN_WRITE_FIRM_AT) || 11;
const PLAN_WRITE_SOFT_TEXT = (n: number): string =>
    `方案已批准，开工后已连续 ${n} 轮只读核对、还没有写任何文件。请现在就写出第一个文件——方案文件清单里不依赖这些核对结果的那一个（接口封装、类型、常量之类）；没查完的，写到需要它的地方再查。`;
const PLAN_WRITE_FIRM_TEXT = (n: number): string =>
    `（再次提醒）已连续 ${n} 轮只读、零写入。请立即创建方案清单里的第一个文件；确有必须先查清才能动笔的，先用一句话说明在查什么、还差什么。`;

// —— 调研停滞暂停读取（planResearchClosed，2026-12-30 计划模式对齐 Claude Code，卡 3）——
//   病理：glm-5.3 计划模式只读调研收不住（同一真实任务 66 / 46 / 81 轮），轮数提醒与提示词都压不住
//   （强提醒后多数轮思考 0 字）。判据是「又长又没进展」而非轮数封盘——复杂任务只要还在读新文件，
//   没有任何机制打断它；「瞎转」（重读旧文件）才触发，且触发后是**让用户决定**（暂停读取 + 两条出路），
//   不是替用户掐断。
//   判据（调度器内，仅计划模式主循环）：目标 = 读取/搜索/列目录类调用的 path（归一；无 path 的搜索取检索词
//   兜底、run_command 取命令串——与离线回放口径一致），目标在本 run 首次出现记「新」；滑窗 = 最近
//   PLAN_STALL_WINDOW(15) 个有目标调用的轮，窗内调用数 ≥ PLAN_STALL_MIN_CALLS(8) 才算，新目标占比 <
//   PLAN_STALL_LOW(0.40) 记一次「停滞」，连续 PLAN_STALL_STREAK(2) 轮才成立；暂停读取成立 = 已完成轮数 ≥
//   PLAN_STALL_MIN_ROUNDS(45) 且停滞成立（锁存）。成立后计划门禁拒绝读取/搜索/命令类工具（planToolAllowed
//   放行面里除 ask_question / todo_write / recall 之外都拒），方案文件写、exit_plan_mode、ask_question 照常
//   可用；独立拒绝计数（runAgent 侧，不碰 PLAN_REJECT），达 PLAN_RESEARCH_FORCE_AT(4) 仍没交方案也没问 →
//   轮边界强制收尾（stopReason='limit'）。ask_question 成功回执 → 解除暂停、清空滑窗重计，每 run 最多
//   PLAN_RESEARCH_REOPEN_MAX(2) 次。
//   离线回放（D:/tmp/drift-exp-1229/plan-stall-replay.mjs，规格 §六）：应触发 glm53-new 第 51 轮 /
//   glm53-prompt 第 61 轮（规格预期约 50 / 55~60，±2 内）；不应触发的 6 条复测转录 + 9 条真实计划调研
//   全部零停滞轮（含 MIN=30 更严口径）。env DEEP_SEEK_PLAN_STALL_WINDOW / _MIN_CALLS / _LOW / _STREAK /
//   _MIN_ROUNDS 可覆盖；开关 appConfig.planStallBreaker（opts.planStallBreaker 单测覆盖，env
//   DEEP_SEEK_PLAN_STALL_BREAKER=0 关）。
export const PLAN_STALL_WINDOW = Number(process.env.DEEP_SEEK_PLAN_STALL_WINDOW) || 15;
export const PLAN_STALL_MIN_CALLS = Number(process.env.DEEP_SEEK_PLAN_STALL_MIN_CALLS) || 8;
export const PLAN_STALL_LOW = Number(process.env.DEEP_SEEK_PLAN_STALL_LOW) || 0.40;
export const PLAN_STALL_STREAK = Number(process.env.DEEP_SEEK_PLAN_STALL_STREAK) || 2;
export const PLAN_STALL_MIN_ROUNDS = Number(process.env.DEEP_SEEK_PLAN_STALL_MIN_ROUNDS) || 45;
/** ask_question 解除暂停的重开上限（每 run）。导出供测试钉。 */
export const PLAN_RESEARCH_REOPEN_MAX = 2;
/** 暂停期内被拒达此次数仍没交方案也没问 → runAgent 轮边界强制收尾。导出供测试钉。 */
export const PLAN_RESEARCH_FORCE_AT = 4;
/** 卡 3 停滞判据的目标提取：**台账只收读取 / 搜索 / 列目录 / 命令类调用**——写方案文件的 write_file /
 *  edit_file 等写类调用不进台账（它们的目标永远是同一个方案文件，算进去只会把新目标率拉低、把边查边写
 *  的健康调研误判成停滞；验收注入实验实锤：每轮写一次方案文件的健康节奏会被 6704c9c 口径在 46 轮误暂停）。
 *  读取/搜索/列目录类取 path（归一；无 path 的搜索取检索词兜底——与离线回放 progress-signal.mjs 口径一致），
 *  run_command 取命令串；提取不到目标的调用（web_fetch 等）不进窗口。 */
const STALL_EXCLUDED_TOOLS = new Set(["write_file", "edit_file", "create_file", "notebook_edit", "delete_path", "move_file"]);
const stallTargetOf = (name: string, args: any): string => {
    if (STALL_EXCLUDED_TOOLS.has(name)) return "";
    const p = normPath(args?.path);
    if (p) return p;
    if (name === "run_command") return normQuery(args?.command);
    return normQuery(args?.query ?? args?.pattern);
};

// —— 只读空转熔断（BARREN，2026-12-21「压缩后丢任务→只读空转」事故治理，卡 C）——
//   病理：任务锚之外的第二道兜底——模型每轮重新找「我该干什么」，只读检索撑满窗口就压缩，压缩后
//   仍无进展、继续找，循环（当日两次实锤：150+ 轮零正文，33M prompt token）。例行提醒（NUDGE）只是
//   劝告、可被无视；本熔断给硬出口。
//   判据：自上次进展以来零写入的前提下，上下文又被成功压缩了第 BARREN_COMPACT_AT 次（= 已读满两个
//   上下文窗口却颗粒无收）→ 注入一次强提醒（核对 ⟦DSC:TASK⟧ 任务锚 + 限期收尾）；强提醒后
//   BARREN_FORCE_AFTER 轮仍无进展 → runAgent 轮边界强制交还（stopReason='limit'）。
//   ★ 进展只认自家写工具 / 委派类工具的成功回执（noteToolOutcome，ok===true）——刻意不解析 shell 命令：
//     run_command 的「成功」只代表进程退出码为 0，读脚本/跑 grep 也是 0，认它 = 熔断永不触发（两次
//     事故里命令全在「成功」执行）。委派类（spawn_agent/run_workflow/run_in_background）算进展——
//     派生是实质动作，子代理回执由父级自行消化。
//   适用范围：仅主循环（depth 为 0）、非计划模式（计划模式的空转由 PLAN_REJECT 熔断管，不重复兜底）。
//   env DEEP_SEEK_BARREN_BREAKER=0 关闭（appConfig.barrenBreaker；opts.barrenBreaker 供单测覆盖）。
//   阶梯：压缩第 2 次 → 强提醒（一次）→ 10 轮观察窗 → 强制交还。
const BARREN_FENCE = "⟦DSC:BARREN⟧";
/** 零进展区间内第 N 次成功压缩 → 强提醒。 */
export const BARREN_COMPACT_AT = 2;
/** 强提醒后 N 轮仍无进展 → 强制交还。 */
export const BARREN_FORCE_AFTER = 10;
const BARREN_TEXT = (limit: number): string => `本轮自开始（或上次写入文件）以来没有任何写入，期间上下文已被压缩 ${BARREN_COMPACT_AT} 次——即已读满两个上下文窗口却颗粒无收，多半是在重复查找已丢失的任务线索。请立即核对摘要槽 ⟦DSC:TASK⟧ 段里的用户指令原文，并在接下来最多 ${limit} 轮内收尾：用最终回复向用户交代——最近一条指令是什么、已查明什么、卡在哪里、建议下一步；若需要用户决策（确认任务范围 / 落点 / 是否继续），现在就问。不要再做新的检索。`;
/** 进展工具：自家写工具 + 委派 / 后台启动类。只认成功回执（失败 / 被拒不算）。 */
const PROGRESS_TOOLS = new Set(["edit_file", "write_file", "create_file", "move_file", "notebook_edit", "spawn_agent", "run_workflow", "run_in_background"]);

// —— 普通模式只读长跑熔断（READ_ONLY_CAP，2026-12-31 #29 追加卡）——
//   事故 4926c804：普通模式 185 轮全只读、零产物烧 ¥53——BARREN 按成功压缩次数武装，该会话压缩全程
//   402 失败（衰减锯齿不计数）→ 永不武装；MAX_AGENT_ROUNDS=500 兜底太远。本闸按轮数兜底：
//   非计划模式（卡 3 停滞闸主治，不重复武装）、depth 0、从未有写/委派类成功回执（firstWriteRound===0）
//   且已跑满 READ_ONLY_CAP_AT 轮 → 强提醒一次 → 仍零写入再过 READ_ONLY_CAP_FORCE 轮 → runAgent 强制交还。
//   env DEEP_SEEK_READ_ONLY_CAP_AT=0 关（opts.readOnlyCapAt 供单测覆盖）。
const READ_ONLY_CAP_FENCE = "⟦DSC:READ_ONLY_CAP⟧";
export const READ_ONLY_CAP_AT = (() => {
    const v = Number(process.env.DEEP_SEEK_READ_ONLY_CAP_AT);
    return Number.isFinite(v) && v >= 0 ? Math.floor(v) : 45;
})();
/** 强提醒后 N 轮仍零写入 → 强制交还。 */
export const READ_ONLY_CAP_FORCE = 8;
const READ_ONLY_CAP_TEXT = (rounds: number, limit: number): string => `本 run 已进行 ${rounds} 轮，至今没有任何写入或交付物落地（不是计划模式——计划模式的停滞治理不适用）。继续只读下去成本会失控：请在接下来最多 ${limit} 轮内收尾——用最终回复向用户交代任务目标、已查明什么、还差什么、建议下一步；需要用户决策（范围 / 落点 / 是否继续 / 预算）就现在用 ask_question 提出。不要再发起新的检索或读取；确需更多信息，先说明为什么已有信息不够。`;

// ============ 2026-12-22 复核空转治理批（.ai-docs/复核空转治理-2026-12-22.md）============

// —— 卡 C：复核任务先建清单 + 默认范围=diff（REVIEW_CHECKLIST，§四 终版 B+ 措辞）——
//   首轮启发式：firstPrompt 命中复核意图（非锚定——「看下」在句尾，QUERY_LEAD 的 ^ 锚定学不得）→ 注入一次引导。
//   与 PLAN_FIRST 真撞时 PLAN_FIRST 先出（现有顺序），REVIEW 让位不再补（§四）。
const REVIEW_FENCE = "⟦DSC:REVIEW_CHECKLIST⟧";
const REVIEW_LEAD_RE = /(评估|验收|复核|复查|检查|看看|看下|验证|审阅|review)/i;
const REVIEW_CHECKLIST_TEXT = `本次任务像是复核/验收类工作。开始核查前：①先调 todo_write 把要核的点写成清单（从规格锚点/用户指定范围提取）；②默认先核本次改动的 diff 涉及点——这是优先级引导不是硬边界，确需广搜（如跟随数据流找接线点）仍可做，但先列清单再动；③超出 diff 的核查列入清单并注明理由，核心项完成后若要继续超范围部分，先问用户要不要继续；④逐项核完即收尾，已核项不重查。`;

// —— 卡 B：post-compact 注入（POSTCOMPACT_TODO，§三）——
//   ★ 2026-12-29 撤清单快照（影子期裁决，复核空转治理 §十五）：POSTCOMPACT_TODO 注入 4 次、快照非空
//   2/4 且都是陈旧清单、压缩后 5 轮内清单跟进 0/4——快照注入已撤，保留通用句（fence 名不改，trace 统计
//   连续）。注入时机语义原样：noteCompaction 置位后下一轮消费；runAgent 创建的调度器经 opts.postCompactArmed
//   武装，调度器独立单测缺省不武装。优先级插在 REPEAT pending 之前（§三）。
const POSTCOMPACT_FENCE = "⟦DSC:POSTCOMPACT_TODO⟧";
const POSTCOMPACT_FALLBACK_TEXT = "压缩刚发生：已完成的检索结论保留在摘要里，勿重跑相同检索；需要原文用 recall。";

// —— 卡 E：裸 cd 计数（NOOP_CD，§五½）——
//   run_command 每次新 shell、cwd 不持久，裸 cd（无 &&/; 后续动作）是纯 no-op；同目录反复 cd 十几遍的
//   标本 99de735f 现有防线全空。累计 ≥3 → 一次性定向 nudge。探索族命令目标（cd/ls/cat/dir）经共享 helper
//   并入已见集合（§五½），探索打转由卡 A v2 的指标统一兜底，本卡只补「看得见」。
const NOOP_CD_FENCE = "⟦DSC:NOOP_CD⟧";
/** 裸 cd 累计达此次数 → 注入一次（每 run 一次性）。导出供测试钉。 */
export const NOOP_CD_AT = 3;
const NOOP_CD_TEXT = `cwd 在命令间不持久：run_command 每次都在新 shell 里执行，单独 cd 不会影响后续命令。请改用复合命令（cd 目标目录 && 实际命令）或直接用绝对路径，不要再发裸 cd。`;

// —— 卡 4：长思考×只读 dry 记录器（THINK_SPIN，2026-12-29 蚂蚁 DS 漂移治理，后续路线 #23）——
//   一个「长思考只读轮」= 本轮 completion_tokens ≥ THINK_SPIN_ROUND_TOKENS（探针 5000）且本轮没有任何
//   写工具成功回执（写工具白名单同卡 2 账本）。只统计发了工具调用的轮（noteToolCall/noteRoundOutput
//   仅在推理产出 tool_calls 的轮被调，纯文本收尾轮天然不计）。run 内累计 ≥ thinkSpinAt（探针 7，
//   env DEEP_SEEK_THINK_SPIN_AT 覆盖）→ would_fire 事件一次（每 run 一次）。**只记账不动作**：
//   不实现 strong/on、不注入任何提示——影子期先看信号质量（12-28 同形态 4 个漂移 run 9-17 个、
//   健康 run 最多 5 个）。信号刻意与工具面无关（卡 A 教训：目标型判据把 MCP/git/测试/子代理等待
//   全算成零新信息，健康 run 误报 13 个）——只看输出 token 数与写工具成功两样。
const THINK_SPIN_FENCE = 'THINK_SPIN';
/** 长思考只读轮的单轮输出 token 门槛（探针值；env DEEP_SEEK_THINK_SPIN_ROUND_TOKENS 可覆盖，默认见 config）。 */
const THINK_SPIN_WRITE_TOOLS = new Set(["edit_file", "write_file", "create_file", "notebook_edit"]);

// —— §十二：越界取证提醒（EVIDENCE_SCOPE，信号触发不按任务预设、不按 provider 分叉）——
//   信号 1 档案面访问 / 信号 2 碎步只读解析命令，两形态文案独立、预算各 2（首提 + 一次强化后静默，§12.5-④）。
//   排除项按修订语义（§12.5-④/§12.6）：点名到具体对象仅豁免该对象（裸类名仍触发）；写文件=复位连续计数、
//   不回补提醒预算（非永久豁免）；git status/log/diff 不算越界；planMode/depth>0 不触发。
//   覆盖声明（§12.5-⑥）：本卡不覆盖仓库内同域打转（卡 A v2 域）与外网/跨项目读取（未来可选第三信号）。
const EVIDENCE_FENCE = "⟦DSC:EVIDENCE_SCOPE⟧";
/** 每形态预算：首提 + 一次强化后静默。导出供测试钉（预算不回补契约）。 */
export const EVIDENCE_BUDGET = 2;
/** 连续 ≥3 条只读解析 run_command → 碎步 strike。导出供测试钉。 */
export const FRAGMENT_PARSE_AT = 3;
const EVIDENCE_ARCHIVE_TEXT = `检测到取证访问了点名对象之外的会话档案 / 环境变量 / 全局配置——请确认它是否为回答结论所必需；不必要就回到用户点名的对象本身，必要时在最终答复里说明为何需要；只取能验证关键论断的最小数据，不要全量扫描。`;
const EVIDENCE_ARCHIVE_STRONG_TEXT = `（再次提醒）仍在访问会话档案 / 环境变量 / 全局配置。请把取证范围收敛到验证关键论断所需的最小数据：回到用户点名的对象本身，停止翻阅其余档案；确属必需的，在最终答复里用一句话说明理由后即止，不要再扩大扫描面。`;
const EVIDENCE_FRAGMENT_TEXT = `连续只读解析命令过多——请合并成少数几条，并先明确要验证哪几个数字，避免逐个脚本试探。`;

// —— 卡 A v2：REPEAT 升级梯（REPEAT_STRONG / REPEAT_FORCE，§二 进度型判据）——
//   v1「字面撞键」判据被双重证伪作废（§十 10.3 / §十一 11.1），v2 改进度型：连续零新信息轮（主候选）+
//   滑动窗发现率（自相对口径）双臂 AND 门（§九-1 终裁），v1 字面撞键仅 dry 对照记录不触发。
//   阶梯动作不变：未达 K1 现有 advisory；≥K1 一次性强提醒（BARREN_TEXT 同力度）；≥K2 runAgent 轮边界强制交还。
//   env DEEP_SEEK_REPEAT_BREAKER=off|dry|strong|on 四态、默认 dry（config/index.ts 照 verifyFenceMode 范式）——
//   dry 只记 would_fire 不动作；strong 仅 STRONG 生效（FORCE 不武装）；on 全生效。接线在 runAgent 轮边界
//   （barrenForceDue 分支之后），本文件管判定与文案。仅主循环 depth=0、非 planMode（与 BARREN 一致）。
const REPEAT_STRONG_FENCE = "⟦DSC:REPEAT_STRONG⟧";
/** 滑动窗最小样本：前后半各 ≥4 工具轮，不足不出判定（§六 测试 2 窗口边界）。导出供测试钉。 */
export const REPEAT_DISCOVERY_MIN_ROUNDS = 8;
/** 影子期探针阈值——非 K1/K2 终值！K1/K2 按 §九-1 预注册规则（健康语料零 STRONG 一票否决 + AND 门 +
 *  自相对发现率臂）影子期回测后定值；此处仅 dry 档 would_fire 数据生成与回放对照用。取值依据 §二-25 回放
 *  基线（run 4 病灶最长连续 7 / run 1 健康最长 5），env DEEP_SEEK_REPEAT_STREAK_K1/K2 可临时覆盖做回放。
 *  导出供测试钉（阈值契约）。 */
export const REPEAT_STREAK_K1 = Number(process.env.DEEP_SEEK_REPEAT_STREAK_K1) || 7;
export const REPEAT_STREAK_K2 = Number(process.env.DEEP_SEEK_REPEAT_STREAK_K2) || REPEAT_STREAK_K1 + 2;
const REPEAT_STRONG_TEXT = `最后一次提醒：你已连续多轮没有产生任何新信息（反复读取/检索已看过的内容）。请立即停止新检索，基于已有信息收尾——用最终回复交代已查明什么、卡在哪里、建议下一步；确需用户决策就现在问。若确有必须补充的检索，只做一次最小范围的，然后立即收尾。`;

// ============ §12 共享 helper：单点「有效新信息」判定（2026-12-22 终版语义）============
// ★ 三处共用（卡 A v2 零新信息计数 / EVIDENCE_SCOPE 越界取证 / 卡 E 探索族计数），禁止复制判定逻辑
//   （§12.6-3，防口径漂移）。语义（§12.5 ★ + §12.6 收敛终版）：
//  - 档案面/环境面目标一律不算有效新信息、不进已见集合，只记独立 strike 台账（§12.5 ★：否则「每轮换读
//    一个新 trace 文件」的爬行同时绕过卡 A v2 与 EVIDENCE_SCOPE 两道防线）；
//  - 探索族命令（cd/ls/cat/dir）目标归一化后并入已见集合（§五½）：新目标=合法新信息（清零连续计数），
//    重复目标=旧（喂零新信息指标）；探索命令本身不是进展动作（不在 PROGRESS_TOOLS）；
//  - 本轮用户输入点名到具体对象（会话 id/文件名/路径前缀）→ 豁免：视为合法新信息、不触发 EVIDENCE_SCOPE
//    （§12.6-1）；裸类名（只说「trace」一词）不豁免（§12.5-④）。点名只取本轮输入，不扫历史消息。

/** 档案桶段：任意位置的 .deepseeker-code/{trace,sessions,usage}（项目级/用户级一视同仁，§12.2 信号 1）。 */
const ARCHIVE_BUCKET_RE = /(^|\/)\.deepseeker-code\/(trace|sessions|usage)(\/|$)/i;
/** 用户主目录档案面文件：配置/记忆/状态（settings.json、prefs.json、memory 等，§12.2 信号 1）。 */
const HOME_ARCHIVE_FILES = new Set(["settings.json", "prefs.json", "model-capabilities.json"]);
const isArchiveFacePath = (p: unknown): boolean => {
    let n = normPath(p);
    if (!n) return false;
    if (n === "~" || n.startsWith("~/")) n = normPath(os.homedir()) + n.slice(1);   // ~ 展开（bash 形态）
    n = n.toLowerCase();
    if (ARCHIVE_BUCKET_RE.test(n)) return true;
    const homeRoot = normPath(appConfig.dataDir).toLowerCase();   // dataDir=主目录档案根（DEEPSEEKER_CODE_DATA_DIR 覆盖同源）
    if (homeRoot && n.startsWith(homeRoot + "/")) {
        if (n.includes("/memory")) return true;
        const base = n.split("/").pop() ?? "";
        if (HOME_ARCHIVE_FILES.has(base)) return true;
    }
    return false;
};
/** 环境变量导出命令（§12.2 信号 1 第三形态）：printenv / 裸 env（含管道过滤）/ Get-ChildItem Env:。 */
const ENV_EXPORT_RE = /^(printenv\b|env\s*(\||$)|get-childitem\s+env:|gci\s+env:)/i;
const isEnvFaceCommand = (cmd: string): boolean => ENV_EXPORT_RE.test(String(cmd || "").trim());
/** 类名级裸词：只出现这些词不构成点名豁免（§12.5-④ 收紧——「看下 trace」只授权那一份，不授权翻全部档案）。 */
const ARCHIVE_CLASS_WORDS = new Set(["trace", "sessions", "usage", "settings", "settings.json", "prefs.json", "memory", "model-capabilities.json", "env", "printenv"]);
/** 本轮用户输入点名到具体档案对象（会话 id / 文件名 / 路径前缀段）→ 豁免（§12.6-1）。
 *  判据：目标路径里档案类段之后的段（≥4 字符、非类名词）被用户文本逐字包含。裸类名不豁免。 */
const isNamedArchiveObject = (userText: string, target: string): boolean => {
    const text = String(userText || "").toLowerCase();
    if (!text.trim() || !target) return false;
    const segs = normPath(target).toLowerCase().split("/");
    const idx = segs.indexOf(".deepseeker-code");
    const tail = idx >= 0 ? segs.slice(idx + 1) : segs;
    for (const seg of tail) {
        if (!seg || seg.length < 4 || ARCHIVE_CLASS_WORDS.has(seg)) continue;
        if (text.includes(seg)) return true;
    }
    return false;
};
/** 相对路径按 cwd 补全（runAgent 传 toolCtx.cwd 同源），让 read_file 相对/绝对两种写法落同一已见键。 */
const absish = (p: string, cwd?: string): string => {
    const n = normPath(p);
    if (!n || /^(?:[a-z]:\/|\/|\\\\)/i.test(n)) return n;
    return cwd ? `${normPath(cwd)}/${n}` : n;
};
/** 探索族命令头（§五½/批 2 语义：cd/ls/cat/dir 的目标进已见集合）。 */
const EXPLORE_HEAD_RE = /^(ls|dir|cat|cd)\b/i;
/** 裸 cd 判定（卡 E）：cd 开头且无 &&/;/| 后续动作——run_command 每次新 shell，cwd 不持久，纯 no-op。 */
const isBareCd = (cmd: string): boolean => {
    const c = cmd.trim();
    return /^cd(?:\s|$)/.test(c) && !/[;|&]/.test(c);
};
/** run_command 探测（单点分类，§12 信号 1/2 + 卡 E 三形态共用）：环境面 / 档案面 token / 探索族目标 /
 *  裸 cd / 碎步只读解析。全部是静态字符串判定，零 IO。 */
const classifyRunCommand = (cmd: string, cwd?: string): {
    envFace: boolean; bareCd: boolean; readonlyParse: boolean; exploreTargets: string[]; archiveTargets: string[];
} => {
    const out = { envFace: false, bareCd: false, readonlyParse: false, exploreTargets: [] as string[], archiveTargets: [] as string[] };
    const c = String(cmd || "").trim();
    if (!c) return out;
    out.bareCd = isBareCd(c);
    out.readonlyParse = isReadonlyParseCommand(c, cwd);
    if (isEnvFaceCommand(c)) { out.envFace = true; return out; }
    // 探索族目标：逐段取 cd/ls/cat/dir 头后的非 flag token（引号剥离）
    for (const seg of c.split(/&&|\|\||;|\|/)) {
        const s = seg.trim().replace(/^["']|["']$/g, "");
        if (!EXPLORE_HEAD_RE.test(s)) continue;
        const rest = s.replace(EXPLORE_HEAD_RE, "").trim();
        for (const tok of rest.split(/\s+/)) {
            const t = tok.replace(/^["']+|["']+$/g, "");
            if (!t || t.startsWith("-")) continue;
            const n = absish(t, cwd);
            if (n && !out.exploreTargets.includes(n)) out.exploreTargets.push(n);
        }
    }
    // 档案面 token 扫描（覆盖解释器/非探索命令的路径参数，如 node x.js trace/x.jsonl）
    for (const tok of c.split(/\s+/)) {
        const t = tok.replace(/^["']+|["']+$/g, "");
        if (t.length < 4 || t.startsWith("-")) continue;
        if (isArchiveFacePath(t) && !out.archiveTargets.includes(t)) out.archiveTargets.push(t);
    }
    return out;
};

// —— 文案（集中于此，调措辞不动控制流）——
const PHANTOM_TEXT = "你的上一条回复没有任何内容、也没有调用任何工具，但任务尚未完成。请继续推进（调用工具或给出实质回答）；若确实受阻、需要用户决策，用 ask_question 说明具体阻塞点。不要返回空回复。";
const EARLY_FINAL_TEXT = (round: number): string =>
    `你仅 ${round} 轮就准备收尾，且回答中没有明确的完成声明。请自检：若用户输入本就无需工具（寒暄/闲聊/纯问答）、或你在等用户澄清决策，直接正常回应即可，忽略本自检、不要输出任何自检说明；若确有任务未落地（所需信息未获取齐 / 该改的文件未改完 / 未验证），立即继续调用工具推进，不要草率总结收尾；若确已全部完成，请明确回复「已完成」并用简短自然的总结交代成果（结论一句 + 改动与验证要点），勿写长篇报告。本提醒是系统的收尾检查，不是用户发来的新消息。`;
const TOOL_DIGEST_TEXT = "你刚执行完工具拿到结果，却未基于该结果给出实质回应就准备收尾。请结合工具返回结果继续推进；若结果表明任务尚未完成（如仍在编译/运行、需继续轮询），立即采取下一步行动，不要空手收尾。若确已全部完成，请明确回复「已完成」并用简短自然的总结交代成果（结论一句 + 改动与验证要点），勿写长篇报告。本提醒是系统的收尾检查，不是用户发来的新消息。";
/** 上下文用量快照（P1-2）：估算口径（estimateTokens × calibRatio + toolsTokens），非 API 真实值。 */
type ContextUsage = { usedTokens: number; windowTokens: number };
/** 用量提示句（P1-2 让模型感知窗口余量）：数字必须标「估算」——calibRatio 是 EMA 口径、与 ensureFitsWindow
 *  的 estReal 同公式，与 API 真实 prompt_tokens 存在口径差；标估算防模型把数字当精确账本。 */
const usageNoteText = (usage: ContextUsage): string => {
    const pct = usage.windowTokens > 0 ? Math.min(100, Math.max(0, Math.round((usage.usedTokens / usage.windowTokens) * 100))) : 0;
    return `当前上下文已用约 ${pct}%（估算 ≈${usage.usedTokens}/${usage.windowTokens} token）。若占比已高（>70%）：优先收敛收尾、减小单次读取量（search_grep 定位后局部读取），避免触发强制压缩。`;
};
const NUDGE_TEXT = (round: number, usage?: ContextUsage | null): string =>
    `你已执行约 ${round} 轮工具调用。请自评：若任务已可完成，立即给出最终答案、不再调用工具；若确需更多步骤，继续，但确保每步都在实质推进任务、不重复检索。${usage ? usageNoteText(usage) : ""}`;

// —— 首轮 PLAN_FIRST 启发式（判断用户首条 prompt 是否疑似非平凡实现任务）——
//   ★ 中英双语词表（2026-09-11）：原纯中文词表对英文 prompt 永不命中（detectTextLocale 已按支持英文用户
//   设计，启发式却中文偏科）。英文动词刻意不收 add/write/change 等泛词（误命中率高），只收强实现动词。
const COMPLEX_VERBS = /实现|新增|添加|重构|改造|迁移|重写|拆分|升级|开发|编写|构建|集成|支持|完善|implement|refactor|migrate|rewrite|rebuild|restructure|split|upgrade|integrate|develop/i;
const COMPLEX_OBJECTS = /功能|模块|系统|架构|流程|机制|组件|服务|页面|接口|能力|特性|面板|feature|module|system|architecture|pipeline|component|service|page|api\b|interface|panel|workflow|endpoint/i;
const COMPLEX_MARKERS = /多个文件|多文件|整体|全套|端到端|从零|重新设计|一整套|跨[^，。\s]{1,6}|multiple files|multi-file|end-to-end|from scratch|across\s+\S+/i;
const QUERY_LEAD = /^(请)?\s*(解释|说明|查(一下|询)?|搜索|搜一下|怎么看|如何(用|使用|配置|启动)|怎么用|为什么|是什么|帮我看看|分析一下|检查|review|对比|评价)/i;
/** 首条 prompt 疑似非平凡实现任务 → 命中即在首轮注入「先规划」nudge（仅引导，模型可自决；误判代价低）。 */
const looksComplex = (text: string): boolean => {
    const t = (text || "").trim();
    if (t.length < 20) return false;            // 太短，多半是简单指令
    if (QUERY_LEAD.test(t)) return false;        // 以查询/解释开头，多半是问答而非实现
    if (COMPLEX_MARKERS.test(t)) return true;    // 显式多文件/整体/从零 → 非平凡
    return COMPLEX_VERBS.test(t) && COMPLEX_OBJECTS.test(t); // 动词 + 对象共现（如"实现登录功能"）
};
// —— 批准方案开工引导（PLAN_START，2026-12-29 调研阶段收敛治理补遗）——
//   病理（真实任务复测）：方案批准进入实现 run 后，模型先把要用的 API / 写法逐个核对一遍再落第一笔（首写前
//   17 轮、14 轮，全是定向读取、零长思考）——「等所有核对做完再动笔」。其中多数是首次读取，交接保留带不掉，
//   只有改变顺序才管用：先落不需要再查资料的那部分，之后边写边查。
//   实现 run 首轮一次、仅非计划模式、仅首条指令是已批准方案时注入；软提醒不强制（确需先读的任务模型可自决）。
//   与 PLAN_WRAP（计划模式收敛）同一族：都是「信息够了就往下走」的转向提醒，不做强制交还。
const PLAN_START_FENCE = "⟦DSC:PLAN_START⟧";
const PLAN_START_TEXT = "方案已经批准，里面的事实足够开工。第一轮就直接落第一笔产出——通常是写出方案里不需要再查资料就能写的那部分（类型定义、常量、配置、工具函数之类），不要等所有核对做完再动笔；之后边写边查：需要既有代码的写法时只读用到的那几行（给起止行），接口字段、表格结构等以方案里列出的为准。方案点了名（带路径）的文件，调研时读到的原文就在上下文里，不必重读。";

const PLAN_FIRST_TEXT = `系统判断你本次任务疑似「非平凡实现任务」（涉及多文件改动 / 架构决策 / 不确定路径 / 多步骤）。建议你**先调用 enter_plan_mode 进入计划模式，调研在计划模式里做**——不要先在计划模式之外把文件读一轮：进入计划模式是另起一段，那些读取会被折叠成几百字，等于白读。进了计划模式再以只读方式调研现状与改造点，用 exit_plan_mode 提交完整实现方案（要改哪些文件、怎么改、为何这么做、有何风险），经用户审批后再动手实现——避免方向跑偏与返工。若你判断任务其实简单（单文件、明确小调整），可直接动手实现，无需进入计划模式。`;

/** finalText 含明确「完成/收尾」声明 → 视为真完成（命中即不推 EARLY_FINAL，放行收尾）。 */
const looksComplete = (text: string): boolean =>
    /已完成|已修改|已创建|已删除|已重构|已实现|已修复|已替换|已更新|已配置|已验证|已提交|已全部|全部完成|改造完成|修改完成|实现完成|测试通过|总结(一下)?|以上就是|done|finished|completed/i.test(text || "");

// —— 重复检索检测：工具调用解析 + 归一化 + nudge 文案 ——
/** 安全解析一个 tool_call 的 name 与 arguments（arguments 是 JSON 字符串）。 */
const parseToolCall = (tc: any): { name: string; args: any } => {
    const fn = tc?.function;
    if (!fn) return { name: "", args: {} };
    const name = String(fn.name || "");
    let args: any = {};
    try { args = typeof fn.arguments === "string" ? JSON.parse(fn.arguments) : (fn.arguments || {}); } catch { /* arguments 非法 JSON：忽略，按空参 */ }
    return { name, args };
};
/** 路径归一：斜杠统一、去尾斜杠、盘符大小写归一（D:/foo 与 d:/foo 视为同文件）。 */
const normPath = (p: unknown): string => {
    let s = String(p ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (/^[a-z]:\//i.test(s)) s = s.charAt(0).toUpperCase() + s.slice(1);
    return s;
};
/** 检索词归一：trim + 小写 + 折叠空白（"Foo  bar" 与 "foo bar" 视为同一检索）。 */
const normQuery = (q: unknown): string => String(q ?? "").trim().toLowerCase().replace(/\s+/g, " ");
const REPEAT_READ_TEXT = (p: string, n: number): string =>
    `你已第 ${n} 次读取「${p}」——该文件内容你早已拥有，无需整文件重读。如需某处细节请回看之前的工具结果（早前读取可能已被归档，可用 recall 工具检索取回原文）；若该文件刚被改动、确需确认，只读改动附近几行即可，不要整文件重读。`;
const REPEAT_GREP_TEXT = (q: string, n: number): string =>
    `你已第 ${n} 次检索「${q}」——之前的结果你已拥有。请用 recall 取回早前检索结果，或基于已有结果推进；确需新信息才换检索词或范围，不要重复同一检索。`;   // ★ 卡 D（2026-12-22）：原「改用 read_file 读完整目标文件」把模型往读更多文件推，改为引导 recall/基于已有结果
/** todo 完成度守卫文案：openItems 为清单里未完成项的内容（最多取 3 条做提示）。 */
const TODO_INCOMPLETE_TEXT = (openItems: string[]): string =>
    `你的任务清单仍有 ${openItems.length} 项未完成${openItems.length ? `（如：${openItems.slice(0, 3).join("；")}）` : ""}。请核对：若这些子目标确已落地，先调 todo_write 把对应项置 completed 再收尾；若确未完成，继续推进，不要拿着未勾完的清单草率总结；若任务已被用户取消或变更，也用 todo_write 更新清单以反映最新计划；若其中有项因为需要用户决定、或被安全闸拦下而做不了，不要再推进，按现状收尾即可。本提醒是系统的收尾检查，不是用户发来的新消息，也不算新的回合。`;

/**
 * 创建一个 nudge 调度器（持有跨轮可变状态）。runAgent 每次 run 创建一个实例。
 *
 * 四方法对应主循环决策点：
 * - pickNudge(round)：每轮推理前调用，返回本轮要注入的尾部 nudge（消费上轮设的 pending，或周期触发），无则 null。
 * - interceptFinal(finalText, round)：收尾分支（无 tool_calls）调用；命中返回 {fence, injected, disposition}——
 *   injected=true 表示已设 pending、应 continue 推进（下一轮 pickNudge 消费）；injected=false 是 dry-run /
 *   武装后被解除的记账 hit，放行真实收尾；null 表示放行（主循环 yield final）。
 * - noteToolCall()：本轮有 tool_calls（实质推进）时调用，重置空响应预算。
 * - noteToolOutcome(name, args, ok)（T1，2026-11-13）：工具执行【后】回传结局——VERIFY_UNPROVEN 判据的
 *   武装/解除信号源。刻意不复用 noteToolCall 的 editedPaths：那是执行前从 tool_calls 参数收集的，
 *   失败/被拒/校验不过的编辑同样会武装（施工单 §2.2③ 终审 Q1 修正）。只认「成功」——失败的编辑
 *   不算改过，失败的命令不算验证。
 */
export const createNudgeScheduler = (opts: {
    firstPrompt?: string;
    planMode?: boolean;
    noEarlyFinal?: boolean;
    /** 子 agent 嵌套深度（T1 VERIFY_UNPROVEN 不武装条件之一：depth>0 直接不判定）。 */
    depth?: number;
    /** VERIFY_UNPROVEN 三档覆盖（单测用）；缺省读 appConfig.verifyFenceMode（env DEEP_SEEK_VERIFY_FENCE）。 */
    verifyFenceMode?: 'off' | 'dry' | 'on';
    /** P1-2 上下文用量快照闭包（惰性）：estimateTokens(message) 是全量扫描，而 pickNudge 每轮都调，
     *  故闭包只在真正要返回 NUDGE / REPEAT_RETRIEVAL nudge 的分支内调用，其余轮零调用。 */
    getContextUsage?: () => ContextUsage | null;
    /** 预算状态闭包（成本信任链第二环 E2，照 getContextUsage 同构）：spent>=budget 时 pickNudge 在
     *  todo 之后、repeatRetrieval 之前的槽位发一次 soft 提醒。未设预算/子 agent → 调用方传 null。 */
    getBudgetStatus?: () => { spent: number; budget: number } | null;
    /** 卡 C 只读空转熔断开关覆盖（单测用）；缺省读 appConfig.barrenBreaker（env DEEP_SEEK_BARREN_BREAKER）。 */
    barrenBreaker?: boolean;
    /** ★ 卡 A v2 REPEAT 升级梯四态覆盖（单测用）；缺省读 appConfig.repeatBreaker（env DEEP_SEEK_REPEAT_BREAKER）。 */
    repeatBreaker?: 'off' | 'dry' | 'strong' | 'on';
    /** ★ 卡 4 THINK_SPIN 档位覆盖（单测用）；缺省读 appConfig.thinkSpin（env DEEP_SEEK_THINK_SPIN）。 */
    thinkSpin?: 'off' | 'dry';
    /** ★ 卡 4 触发阈值覆盖（单测用）；缺省读 appConfig.thinkSpinAt（env DEEP_SEEK_THINK_SPIN_AT，探针 7）。 */
    thinkSpinAt?: number;
    /** §12 共享 helper 工作目录基准（相对路径归一为绝对进已见集合）：runAgent 传 toolCtx.cwd 同源。缺省不解析。 */
    cwd?: string;
    /** ★ 卡 B post-compact 注入的显式武装开关（2026-12-29 撤清单快照后换制）：runAgent 创建的调度器传
     *  true 武装；缺省 false = 调度器独立用法（单测）不武装。 */
    postCompactArmed?: boolean;
    /** ★ 卡 2（2026-12-30）本会话方案文件路径（planFilePath(sessionId)）：计划模式主循环首轮注入 PLAN_FILE
     *  提醒用。缺省（undefined，调度器独立单测）不注入。 */
    planFilePath?: string;
    /** ★ #30（2026-12-31）方案文件实况闭包（惰性，仅 PLAN_WRAP 触发轮调用一次）：返回 null = 不判（行为同旧）。
     *  runAgent 用 statSync 实现；调度器保持零 IO，单测注假。 */
    getPlanFileState?: () => { exists: boolean; bytes: number } | null;
    /** ★ 卡 3（2026-12-30）调研停滞暂停读取开关覆盖（单测用）；缺省读 appConfig.planStallBreaker
     *  （env DEEP_SEEK_PLAN_STALL_BREAKER=0 关）。 */
    planStallBreaker?: boolean;
    /** ★ #29 追加卡（2026-12-31）普通模式只读长跑熔断阈值覆盖（单测用）；缺省 READ_ONLY_CAP_AT
     *  （env DEEP_SEEK_READ_ONLY_CAP_AT，0=关）。 */
    readOnlyCapAt?: number;
    /** ★ #28 卡 1（2026-12-31）收尾提醒闸 ③ 信号：本会话是否有在飞的子代理/后台任务。runAgent 用
     *  闭包注入（agentWake.hasInFlightSubagents + listBackgroundTasks 过滤），刻意不让本模块直接
     *  import agentWake/background（防模块环）。缺省 undefined = 调度器独立单测不判 ③。 */
    isAsyncPending?: () => boolean;
} = {}): {
    pickNudge: (round: number) => NudgeMsg | null;
    interceptFinal: (finalText: string, round: number) => NudgeFinalHit | null;
    /** ★ 2026-12-22 治理批：第三参为本轮用户输入（点名豁免判定用，§12.6-1 只取本轮不扫历史；
     *  runAgent 传 resolveFirstPrompt(message, options)——即 firstPrompt/currentUserText 同源）。 */
    noteToolCall: (round: number, toolCalls?: any[], currentUserText?: string) => void;
    /** T1 VERIFY_UNPROVEN 武装/解除信号：写工具成功且 path 命中代码扩展名 → 武装（新 arm 周期）；
     *  武装后 run_command 成功且命中验证命令 → 解除（verified）。 */
    noteToolOutcome: (name: string, args: any, ok: boolean, meta?: { denied?: boolean; readOnly?: boolean; awaitingUser?: boolean; autoBg?: boolean }) => void;
    /** P1-7 计划拒绝熔断：runAgent 在写工具被拒后回传累计次数；达 NUDGE_AT 设转向 nudge（下一轮消费）。 */
    notePlanWriteRejected: (total: number) => void;
    /** P1-7 已知的累计被拒次数（runAgent 据此对照 FORCE_AT 决定强制收尾）。 */
    planWriteRejections: () => number;
    /** 卡 C 只读空转熔断 + 卡 B post-compact 置位：ensureFitsWindow 压缩成功后（compact.done）调用。
     *  round = 压缩发生轮号（卡 B 下一轮消费的计时基准；缺省 = 任意下一轮可消费，调度器独立单测兼容）。 */
    noteCompaction: (round?: number) => void;
    /** 卡 C 只读空转熔断：强提醒发出后 BARREN_FORCE_AFTER 轮仍零进展 → true（runAgent 轮边界强制交还）。 */
    barrenForceDue: (round: number) => boolean;
    /** ★ 卡 A v2：STRONG 条件（连续零新信息 ≥K1 且 滑窗发现率臂）本轮边界新近成立 → true（episode 内一次性）。
     *  strong/on 档副作用 = 设 REPEAT_STRONG pending（经 pickNudge 消费口记账 injected:true）；
     *  dry 档无副作用（runAgent 据返回值发 would_fire 事件）；off 档恒 false。 */
    repeatStrongDue: (round: number) => boolean;
    /** ★ 卡 A v2：FORCE 条件（连续零新信息 ≥K2 且 滑窗发现率臂）本轮边界新近成立 → true（episode 内一次性）。
     *  on 档 runAgent 轮边界强制交还（stopReason='limit'）；dry/strong 档 runAgent 只记 would_fire 事件。 */
    repeatForceDue: (round: number) => boolean;
    /** ★ 卡 A v2 生效档位（opts 覆盖 ?? appConfig.repeatBreaker 的单点解析），runAgent 据此选 would_fire/交还。 */
    repeatBreakerMode: () => 'off' | 'dry' | 'strong' | 'on';
    /** ★ 卡 A v2 当前连续零新信息轮数（REPEAT_FORCE final 文案取「连续 N 轮」用）。 */
    repeatZeroInfoStreak: () => number;
    /** ★ 卡 A v2 对照指标：v1 字面撞键累计（仅记录不触发，would_fire 事件随附供影子期回测）。 */
    repeatV1Collisions: () => number;
    /** ★ 卡 4 THINK_SPIN：记本轮推理输出 token（runAgent 在 noteToolCall 同处调用；仅 completed 轮有值，
     *  缺省/undefined 不计——该轮不进长思考判定）。 */
    noteRoundOutput: (round: number, completionTokens?: number) => void;
    /** ★ 卡 4 THINK_SPIN：轮边界结算本轮（长思考只读判定 + 累计），累计达阈值时返回 true（每 run 一次）。
     *  runAgent 据返回值发 would_fire 事件（off 档恒 false；dry 是唯一生效档——不实现 strong/on）。 */
    thinkSpinDue: (round: number) => boolean;
    /** ★ 卡 4 THINK_SPIN：would_fire metadata（longReadOnlyRounds / firstWriteRound / 首写前长思考只读轮数 /
     *  触发轮输出 token）。runAgent 在 thinkSpinDue 命中后取。 */
    thinkSpinMeta: () => Record<string, number>;
    /** ★ 卡 4 THINK_SPIN：本 run 长思考只读轮累计（usageLog 收尾记账用）。 */
    thinkSpinRounds: () => number;
    /** ★ 卡 3（2026-12-30）：调研停滞暂停读取是否生效（锁存；ask_question 成功回执解除，上限 2 次）。
     *  runAgent 每轮构造 toolCallCtx 时读，计划门禁据此拒绝读取/搜索/命令类工具。 */
    planResearchPaused: () => boolean;
    /** ★ 卡 3：暂停成立时的已完成轮数（拒绝文案「调研已 N 轮」用）。 */
    planResearchPausedAtRounds: () => number;
    /** ★ #29 追加卡（2026-12-31）：普通模式只读长跑熔断——强提醒发出后 READ_ONLY_CAP_FORCE 轮仍零写入
     *  → true（runAgent 轮边界强制交还，stopReason='limit'）。 */
    readOnlyForceDue: (round: number) => boolean;
} => {
    const firstPrompt = opts.firstPrompt ?? "";
    const planMode = !!opts.planMode;
    // ★ 子 agent 关闭 EARLY_FINAL（noEarlyFinal）：其 final 是交付父级的汇报（一锤子买卖后由父审阅），
    //   「轮次少且无完成声明词」在微观任务上是常态而非病理——误推一轮 = 白烧一次全上下文调用。
    //   纠错责任上移：父级觉得汇报草率可经 spawn_agent 续跑追问（比每次派生交税便宜）。
    //   TOOL_DIGEST / PHANTOM 不受此开关影响（空手/空回复是正确性问题，仍拦）。
    const noEarlyFinal = !!opts.noEarlyFinal;
    let phantomRetries = 0;
    let phantomPending: NudgeMsg | null = null;
    let earlyFinalNudges = 0;
    let earlyFinalPending: NudgeMsg | null = null;
    let toolDigestNudges = 0;
    let toolDigestPending: NudgeMsg | null = null;
    let lastToolCallRound = 0;
    let planFirstSent = false;
    // —— 重复检索检测跨轮状态（per-run，createNudgeScheduler 每 run 一实例）——
    const readCounts = new Map<string, number>();    // normPath -> 本 run 读取次数
    const grepCounts = new Map<string, number>();    // normQuery+"\n"+normPath -> 本 run 检索次数（search_grep/glob，键带路径）
    const editedPaths = new Set<string>();           // 本 run 改过的路径：改后一次性重读合法，计数重置
    const nudgedReads = new Set<string>();           // 已 nudge 过的读路径（同一路径不重复 nudge，除非其间被改动重置）
    const nudgedGreps = new Set<string>();           // 已 nudge 过的检索键（词+路径）
    let repeatNudges = 0;                            // 本 run 已注入的重复检索 nudge 次数（受 REPEAT_NUDGE_MAX 约束）
    let readEscalations = 0;                         // ★ #30：读侧升级重提醒已发次数（独立预算 READ_ESCALATE_MAX）
    let repeatRetrievalPending: NudgeMsg | null = null;
    // —— todo 完成度守卫状态（per-run）——
    let todosTouchedThisRun = false;                 // 本 run 是否发生过 todo_write（守卫武装信号）
    let lastTodos: Array<{ content: string; status: string }> = []; // 模型最后一次 todo_write 的清单快照
    let todoNudges = 0;                              // 本 run 已注入的 todo nudge 次数（受 TODO_INCOMPLETE_MAX 约束）
    let todoPending: NudgeMsg | null = null;
    // —— 预算 soft 提醒状态（per-run，成本信任链第二环）——
    let budgetSoftSent = false;                      // 本 run 是否已发过预算 soft（每 run 至多一次）
    // —— 计划拒绝熔断状态（per-run，P1-7）——
    let planRejectCount = 0;                         // 累计被拒次数（runAgent 增量后回传的累计值）
    let planRejectNudged = false;                    // 转向 nudge 是否已发（每 run 一次，FORCE 之前给过机会）
    let planRejectPending: NudgeMsg | null = null;
    // —— VERIFY_UNPROVEN 状态（per-run，T1）——
    //   ★ 每次 arm 周期只报一次（verifyReported）：发过 fired/verified/disclaimed 任一即置位，后续 final
    //   不再重复报（否则一个 run 里每轮 final 都会再发一条，Gate 分母自己又被污染）；下一次代码编辑
    //   重新武装时清零（arm 周期重置——否则一轮只算一次，测不到「改完又改」的真实路径）。
    const verifyMode = opts.verifyFenceMode ?? appConfig.verifyFenceMode;
    const verifyDepth = opts.depth ?? 0;
    let verifyArmed = false;                         // 已武装：本 run 发生过 ok===true 的代码文件写工具
    let verifyDone = false;                          // 武装后出现过 ok===true 的验证命令（解除）
    let verifyReported = false;                      // 本 arm 周期已报过 hit（每周期恰好一条记账）
    let verifyPending: NudgeMsg | null = null;       // on 档 fired 的待消费 nudge（下一轮 pickNudge 推给模型）
    // —— 只读空转熔断状态（per-run，卡 C）——
    const barrenEnabled = opts.barrenBreaker ?? appConfig.barrenBreaker;
    const barrenActive = barrenEnabled && !planMode && verifyDepth === 0;  // 仅主循环、非计划模式生效
    let barrenCompactions = 0;                       // 自上次进展以来的成功压缩数（noteCompaction 增量）
    let barrenFirmRound = 0;                         // 强提醒发出的轮号（0 = 未发；只发一次）
    // —— #29 追加卡（2026-12-31）：普通模式只读长跑熔断状态（per-run）——
    const readOnlyCapAt = opts.readOnlyCapAt ?? READ_ONLY_CAP_AT;
    let readOnlyCapFiredRound = 0;                   // READ_ONLY_CAP 强提醒发出的轮号（0 = 未发；只发一次）
    // —— 2026-12-22 复核空转治理批状态（per-run）——
    // §12 共享判定数据面：已见集合只记「有效新信息」目标（仓库文件/目录/检索 scope）；档案面/环境面目标
    // 记独立台账仅用于 strike 与诊断（§12.6-3，两集合刻意分开——档案目标永不复位零新信息计数）。
    const seenTargets = new Set<string>();
    const archiveLedger = new Set<string>();
    // 卡 A v2 三指标状态
    let zeroInfoStreak = 0;                          // 指标 1：连续零新信息工具轮
    const roundDiscoveries: number[] = [];           // 指标 2 原料：每工具轮有效新目标数（滑窗发现率）
    let v1Collisions = 0;                            // 指标 3（仅 dry 对照记录，不触发，§二-27）
    let epStrongReported = false;                    // STRONG 本 episode 已表态（一次性；新信息清零 episode）
    let epForceReported = false;                     // FORCE 本 episode 已表态
    let strongPending: NudgeMsg | null = null;       // strong/on 档 STRONG 真注入 pending（dry 档不设）
    const repeatMode = opts.repeatBreaker ?? appConfig.repeatBreaker;
    const repeatActive = repeatMode !== 'off' && !planMode && verifyDepth === 0;  // 仅主循环、非计划模式（与 BARREN 一致）
    // —— 卡 4 THINK_SPIN 状态（per-run）——
    const thinkSpinMode = opts.thinkSpin ?? appConfig.thinkSpin;
    const thinkSpinAt = opts.thinkSpinAt ?? appConfig.thinkSpinAt;
    const thinkSpinActive = thinkSpinMode !== 'off' && !planMode && verifyDepth === 0;  // 照 EVIDENCE_SCOPE 的 nudgeArmed 口径
    let longReadOnlyRounds = 0;                      // run 内长思考只读轮累计
    let firstWriteRound = 0;                         // 本 run 首个写工具成功所在轮（0=未见首写）
    let preWriteSpinRounds = 0;                      // 首写之前的长思考只读轮数（首写时定格；未首写 = 当前累计）
    let roundOutputTokens: number | null = null;     // 本轮 completion_tokens（noteRoundOutput 记入；结算后清空）
    let roundWrote = false;                          // 本轮是否已有写工具成功回执
    let lastRoundOutputTokens: number | null = null; // 触发轮的输出 token 数（would_fire metadata 用）
    let thinkSpinFired = false;                      // 每 run 至多一次
    // EVIDENCE_SCOPE 两形态（§12.5-④：共用 strike 记录、文案独立、预算各 2，耗尽不回补 §12.6-2）
    let archiveStrikes = 0;
    let archiveNudged = 0;                           // 已注入次数（0→首提文案，1→强化文案，2→静默）
    let evidencePending: NudgeMsg | null = null;
    let parseStreak = 0;                             // 碎步连续只读解析 run_command 计数（写成功/非解析命令断窗）
    let fragNudged = 0;
    let fragPending: NudgeMsg | null = null;
    // 卡 E 裸 cd（一次性）
    let bareCdCount = 0;
    let noopCdSent = false;
    let noopCdPending: NudgeMsg | null = null;
    // 卡 C REVIEW_LEAD（首轮一次；PLAN_FIRST 撞车让位不再补）
    let reviewLeadSent = false;
    // 卡 B post-compact（显式开关武装：runAgent 创建传 true；调度器独立单测缺省 false 不武装）
    const postCompactArmed = !!opts.postCompactArmed;
    let postCompactAtRound: number | null = null;    // 压缩发生轮号；pickNudge 在 round > 该值时消费
    // §12.2 守卫口径：EVIDENCE_SCOPE / NOOP_CD 仅主循环、非计划模式触发（planMode / depth>0 不武装）
    const nudgeArmed = !planMode && verifyDepth === 0;
    // —— PLAN_WRAP 状态（per-run，卡 2）：仅计划模式主循环武装（planMode 且 depth===0）；两档各一次。
    const planWrapActive = planMode && verifyDepth === 0;
    let planWrapSoftSent = false;
    let planWrapFirmSent = false;
    // ★ #30：方案文件实况（null=闭包缺省不判，行为同旧；true=文件缺省/小于门槛字节数=「还没开写」）
    const planFileEmptyNow = (): boolean | null => {
        const st = opts.getPlanFileState?.() ?? null;
        if (!st) return null;
        return !st.exists || st.bytes < PLAN_FILE_MIN_BYTES;
    };
    // —— PLAN_FILE 状态（per-run，2026-12-30 卡 2）：同 planWrapActive 口径，首轮一次。
    let planFileSent = false;
    // —— 卡 3 调研停滞状态（per-run，2026-12-30）：仅计划模式主循环武装。台账刻意独立于 §12 seenTargets
    //    （那里是「有效新信息」语义：档案面豁免/点名豁免；这里是纯路径首现，与离线回放同口径）。
    const planStallEnabled = opts.planStallBreaker ?? appConfig.planStallBreaker;
    const planStallActive = planStallEnabled && planMode && verifyDepth === 0;
    const stallSeen = new Set<string>();
    const stallRounds: Array<{ calls: number; newT: number }> = [];
    let stallStreak = 0;
    let planResearchClosed = false;
    let planResearchClosedAt = 0;
    let planReopenCount = 0;
    // —— ★ #28 卡 1（2026-12-31）收尾提醒闸三状态位（per-run）——
    //   模型「正当停下」的三个机制信号：① 被拦（本 run 有工具被闸门/审批拒，之后无成功的非只读工具）；
    //   ② 没拿到回答（ask_question 以 awaitingUser 结束，之后无被回答的提问）；③ 在等后台（本 run 派出
    //   子代理/后台任务且现在还在飞——③ 由 asyncStartedThisRun × opts.isAsyncPending 联合判定）。
    //   任一成立 → interceptFinal 对「继续推进」类提醒返回 STOP_HELD（不推、预算不消耗）。
    let blockedSinceDeny = false;
    let awaitingAnswer = false;
    let asyncStartedThisRun = false;
    // —— PLAN_WRITE 状态（per-run，2026-12-30）：仅「首条指令是已批准方案」的主循环、非计划模式武装；首写后不再提醒。
    const planWriteActive = !planMode && verifyDepth === 0 && isApprovedPlanDirective(firstPrompt);
    let planWriteSoftSent = false;
    let planWriteFirmSent = false;
    // EVIDENCE_SCOPE / NOOP_CD 的单点 strike 落账（档案面命中统一走这里：点名豁免=合法新信息，否则 strike）
    const applyArchiveHit = (target: string, currentUserText: string): 'new' | 'seen' | 'strike' => {
        if (target && isNamedArchiveObject(currentUserText, target)) {
            // §12.6-1：点名对象=合法新信息（进已见集合、清零连续计数），永不 strike（已见=旧，也豁免）
            if (!seenTargets.has(target)) { seenTargets.add(target); return 'new'; }
            return 'seen';
        }
        archiveLedger.add(target || "(env)");
        return 'strike';
    };
    const evidenceArchiveStrike = (): void => {
        if (!nudgeArmed) return;   // planMode / depth>0 不触发（§12.2 排除项）
        archiveStrikes++;
        if (archiveNudged < EVIDENCE_BUDGET && !evidencePending) {
            evidencePending = { role: 'system', content: `${EVIDENCE_FENCE}\n${archiveNudged === 0 ? EVIDENCE_ARCHIVE_TEXT : EVIDENCE_ARCHIVE_STRONG_TEXT}` };
            archiveNudged++;
        }
    };
    // 卡 A v2 滑动窗发现率臂（自相对口径 §二-26：本 run 后半程发现率 < 前半程的 50%；样本不足不出判定）
    const discoveryArmDue = (): boolean => {
        const n = roundDiscoveries.length;
        if (n < REPEAT_DISCOVERY_MIN_ROUNDS) return false;
        const half = Math.floor(n / 2);
        const first = roundDiscoveries.slice(0, half);
        const second = roundDiscoveries.slice(half);
        const r1 = first.reduce((a, b) => a + b, 0) / Math.max(1, first.length);
        const r2 = second.reduce((a, b) => a + b, 0) / Math.max(1, second.length);
        return r1 > 0 && r2 < r1 * 0.5;
    };

    return {
        pickNudge(round) {
            // 最优先：计划写工具被拒的转向 nudge（P1-7）——模型正卡在被拒循环里，转向提示先于一切常规调度
            if (planRejectPending) { const m = planRejectPending; planRejectPending = null; return m; }
            // ★ 卡 3：调研停滞 → 锁存暂停读取（在本轮推理前判定，门禁随本轮工具调用生效）。时序与离线回放
            //   一致：第 F 轮开头判定用第 F-1 轮末的 streak（noteToolCall 轮末推进）与 done = round-1。
            if (planStallActive && !planResearchClosed) {
                const done = round - 1;
                if (done >= PLAN_STALL_MIN_ROUNDS && stallStreak >= PLAN_STALL_STREAK) {
                    planResearchClosed = true;
                    planResearchClosedAt = done;
                }
            }
            // ★ 卡 2（2026-12-30 计划模式对齐 Claude Code）PLAN_FILE：计划模式主循环首轮注入方案文件路径与
            //   用法（一次性）。走提醒而非只写入口句：用户手动开启计划模式的 run 没有入口句。排位在 PLAN_WRAP
            //   之前（首轮 PLAN_WRAP 不可能触发——done=0 远低于两档线）。
            if (planWrapActive && round === 1 && !planFileSent && opts.planFilePath) {
                planFileSent = true;
                return { role: 'system', content: `${PLAN_FILE_FENCE}\n${PLAN_FILE_TEXT(opts.planFilePath)}` };
            }
            // ★ 卡 2（调研阶段收敛治理 2026-12-29）PLAN_WRAP：计划模式调研收敛提醒——窗口占比达软档
            //   （0.56）/ 强档（0.61）各注入一次，让方案赶在压缩阈值（最低 64.8%）之前、原文还在上下文里
            //   时写出来。排位在 PLAN_REJECT 之后（同轮转向优先，pending 在顶部已消费）、REVIEW/PLAN_FIRST
            //   之前（计划模式里它是最相关的一句；BARREN/REVIEW/PLAN_FIRST 均非计划模式路径，无冲突）。
            //   判据本身就是用量档位、无便宜代理——惰性口径让步：仅 planWrapActive 每轮探测用量，非计划
            //   模式零调用。直达强档（跳过软档区间）时软档不再补。只提醒，不强制交还（见常量区）。
            //   ★ 2026-12-30 加轮数线：占比线与轮数线取先到者（文案按实际触发的那条线说）。占比未知（闭包缺省）时
            //   只剩轮数线。直达强档（跳过软档区间）时软档不再补。
            if (planWrapActive) {
                const usage = opts.getContextUsage?.() ?? null;
                const ratio = usage && usage.windowTokens > 0 ? usage.usedTokens / usage.windowTokens : 0;
                const pct = Math.min(100, Math.max(0, Math.round(ratio * 100)));
                const done = round - 1;   // 本轮推理前：已完成 round-1 轮
                const firmByRounds = done >= PLAN_WRAP_FIRM_ROUNDS, softByRounds = done >= PLAN_WRAP_SOFT_ROUNDS;
                if (!planWrapFirmSent && (ratio >= PLAN_WRAP_FIRM_RATIO || firmByRounds)) {
                    planWrapFirmSent = true;
                    planWrapSoftSent = true;   // 已越过软档区间，不再补软提醒
                    // ★ #30（2026-12-31 真机 1a06dbc1：49 轮 0 次写方案文件）：提醒带方案文件实况——
                    //   文件仍空时「提交方案」是做不到的动作（exit_plan_mode 读的就是它），先命令写再谈收敛。
                    const emptyFirm = planFileEmptyNow();
                    const body = emptyFirm === true
                        ? `（再次提醒）你的方案文件至今还是空的——没有可提交的方案。立即把已查明的部分写进方案文件（write_file），没查清的列入「待确认」，写完即调 exit_plan_mode 提交。`
                        : (ratio >= PLAN_WRAP_FIRM_RATIO ? PLAN_WRAP_FIRM_TEXT(pct) : PLAN_WRAP_FIRM_ROUNDS_TEXT(done));
                    return { role: 'system', content: `${PLAN_WRAP_FENCE}\n${withPlanFilePath(body, opts.planFilePath)}` };
                }
                if (!planWrapSoftSent && (ratio >= PLAN_WRAP_SOFT_RATIO || softByRounds)) {
                    planWrapSoftSent = true;
                    // ★ #30：软档同样带实况——空文件把「边查边写」从静态指令升级为当场命令（治调研不收敛的根：只读不写）。
                    const emptySoft = planFileEmptyNow();
                    const body = emptySoft === true
                        ? `⚠️ 你的方案文件至今还是空的——这正是调研停不下来的原因。现在立即把已查明的部分写进方案文件（write_file，哪怕只有第一部分），之后每查完一部分就写一部分；调研完成的判据是方案文件各节都非空，不是把一切查清。`
                        : (ratio >= PLAN_WRAP_SOFT_RATIO ? PLAN_WRAP_SOFT_TEXT(pct) : PLAN_WRAP_SOFT_ROUNDS_TEXT(done));
                    return { role: 'system', content: `${PLAN_WRAP_FENCE}\n${withPlanFilePath(body, opts.planFilePath)}` };
                }
            }
            // ★ PLAN_WRITE（2026-12-30，见常量区）：已批准方案的实现 run 连续多轮只读、零写入 → 当场提醒动笔（两档各一次）。
            //   排位紧随 PLAN_WRAP（同为「此刻该转向」的提醒）；有过写工具成功回执（首写轮已记）即不再提醒。
            if (planWriteActive && firstWriteRound === 0) {
                const done = round - 1;   // 本轮推理前：已完成 round-1 轮
                if (!planWriteFirmSent && done >= PLAN_WRITE_FIRM_AT) {
                    planWriteFirmSent = true;
                    planWriteSoftSent = true;   // 已越过软档，不再补
                    return { role: 'system', content: `${PLAN_WRITE_FENCE}\n${PLAN_WRITE_FIRM_TEXT(done)}` };
                }
                if (!planWriteSoftSent && done >= PLAN_WRITE_SOFT_AT) {
                    planWriteSoftSent = true;
                    return { role: 'system', content: `${PLAN_WRITE_FENCE}\n${PLAN_WRITE_SOFT_TEXT(done)}` };
                }
            }
            // ★ 卡 C 只读空转熔断：零进展区间内第 BARREN_COMPACT_AT 次成功压缩 → 强提醒（只发一次，
            //   记下轮号供 barrenForceDue 的观察窗计时）。排在计划拒绝之后——计划模式空转有更硬的熔断。
            if (barrenActive && barrenFirmRound === 0 && barrenCompactions >= BARREN_COMPACT_AT) {
                barrenFirmRound = round;
                return { role: 'system', content: `${BARREN_FENCE}\n${BARREN_TEXT(BARREN_FORCE_AFTER)}` };
            }
            // ★ #29 追加卡（2026-12-31）普通模式只读长跑熔断：BARREN 的轮数兜底——按压缩计数武装在
            //   压缩失败/衰减锯齿下永不触发（4926c804 实锤：185 轮全只读、压缩全程 402）。
            //   判据全部来自机制信号：非计划模式、depth 0、开过工、从未有写/委派成功回执、轮数到线。
            //   排位紧随 BARREN（同为烧钱失控保护，先于 pending 消费口，不被饿死）。
            if (!planMode && (opts.depth ?? 0) === 0 && readOnlyCapAt > 0 && readOnlyCapFiredRound === 0
                && firstWriteRound === 0 && lastToolCallRound > 0 && round >= readOnlyCapAt) {
                readOnlyCapFiredRound = round;
                return { role: 'system', content: `${READ_ONLY_CAP_FENCE}\n${READ_ONLY_CAP_TEXT(round, READ_ONLY_CAP_FORCE)}` };
            }
            // ★ 卡 C（复核空转治理 §四，2026-12-22）：复核/验收类任务首轮引导——先建清单、默认先核 diff、
            //   超范围先问用户。非锚定匹配（「看下」在句尾，QUERY_LEAD 的 ^ 锚定学不得）；仅首轮一次、仅非计划模式。
            //   与 PLAN_FIRST 真撞时 PLAN_FIRST 先出（现有顺序），REVIEW 让位本轮跳过不再补（§四）。
            //   ★ 卡 1c（2026-12-29）：首条指令是已批准方案 → 实现 run 不引导（复核/先规划都无谓——方案已批）。
            if (round === 1 && !planMode && !reviewLeadSent && !isApprovedPlanDirective(firstPrompt) && REVIEW_LEAD_RE.test(firstPrompt)) {
                reviewLeadSent = true;
                if (!planFirstSent && !isApprovedPlanDirective(firstPrompt) && looksComplex(firstPrompt)) {
                    planFirstSent = true;   // 撞车：PLAN_FIRST 先出
                    return { role: 'system', content: `${PLAN_FIRST_FENCE}\n${PLAN_FIRST_TEXT}` };
                }
                return { role: 'system', content: `${REVIEW_FENCE}\n${REVIEW_CHECKLIST_TEXT}` };
            }
            // ★ 批准方案开工引导（见常量区 PLAN_START）：实现 run 首轮一次——首写前不再通读参考页面。
            //   首条指令是已批准方案时下面的 PLAN_FIRST / REVIEW 引导本就不注入（卡 1c），此处补上对症的那一句。
            if (round === 1 && !planMode && isApprovedPlanDirective(firstPrompt)) {
                return { role: 'system', content: `${PLAN_START_FENCE}\n${PLAN_START_TEXT}` };
            }
            // 最高优先级：首轮对疑似非平凡实现任务引导「先规划」（仅一次，仅非计划模式）
            //   ★ 卡 1c（2026-12-29 蚂蚁 DS 漂移治理）：首条指令是已批准方案时不注入——方案已经用户批准，
            //   再引导「先规划」会把实现 run 拉回计划循环（12-28 取证：批准后实现 run 首轮又收 PLAN_FIRST）。
            if (!planFirstSent && round === 1 && !planMode && !isApprovedPlanDirective(firstPrompt) && looksComplex(firstPrompt)) {
                planFirstSent = true;
                return { role: 'system', content: `${PLAN_FIRST_FENCE}\n${PLAN_FIRST_TEXT}` };
            }
            // 优先级：tool_digest（工具消化收尾）> phantom（空回复）> early_final（早收尾）> todo 未完成核对
            //   > 周期 nudge；前四者一次性消费
            if (toolDigestPending) { const m = toolDigestPending; toolDigestPending = null; return m; }
            if (phantomPending) { const m = phantomPending; phantomPending = null; return m; }
            if (earlyFinalPending) { const m = earlyFinalPending; earlyFinalPending = null; return m; }
            if (todoPending) { const m = todoPending; todoPending = null; return m; }
            // ★ 预算 soft（成本信任链第二环 E2）：优先级插在 todo 之后、repeatRetrieval 之前——
            //   经济熔断低于正确性兜底（空回复/早收尾/工具消化/清单核对），高于效率提醒（重复检索/周期自评）。
            //   状态快照为 O(1) 读数，每轮探测无惰性负担；触顶即发、每 run 一次，120% 硬截断由 runAgent 兜底。
            if (!budgetSoftSent) {
                const st = opts.getBudgetStatus?.() ?? null;
                if (st && st.budget > 0 && st.spent >= st.budget) {
                    budgetSoftSent = true;
                    return { role: 'system', content: `${BUDGET_FENCE}\n${BUDGET_SOFT_TEXT(st.spent, st.budget)}` };
                }
            }
            // ★ 卡 B（post-compact 注入，§三）：noteCompaction 置位后下一轮消费（round > 捕获轮号）。
            //   ★ 2026-12-29 撤清单快照（影子期数据：快照非空 2/4 且都是陈旧清单、5 轮内清单跟进 0/4）——
            //   恒返回通用句；优先级插在 REPEAT pending 之前（§三），低于全部正确性兜底。
            if (postCompactArmed && postCompactAtRound !== null && round > postCompactAtRound) {
                postCompactAtRound = null;
                return { role: 'system', content: `${POSTCOMPACT_FENCE}\n${POSTCOMPACT_FALLBACK_TEXT}` };
            }
            // ★ §十二 EVIDENCE_SCOPE / 卡 E NOOP_CD pending（软取证范围提醒，预算见常量区；排位在效率类
            //   REPEAT 之前、正确性兜底之后）：档案面首提/强化 → 碎步 → 裸 cd → REPEAT_STRONG → REPEAT。
            if (evidencePending) { const m = evidencePending; evidencePending = null; return m; }
            if (fragPending) { const m = fragPending; fragPending = null; return m; }
            if (noopCdPending) { const m = noopCdPending; noopCdPending = null; return m; }
            // ★ 卡 A v2 STRONG pending（strong/on 档真注入；dry 档不设 pending、would_fire 事件由 runAgent 发，
            //   防双计数）。一次性消费；disposition 不带（VERIFY 专有的记账透传字段）。
            if (strongPending) { const m = strongPending; strongPending = null; return m; }
            // 重复检索 nudge：工具轮 noteToolCall 命中阈值时设入，下一轮推理前消费。优先级低于收尾守护
            //   （空回复/早收尾/工具消化属正确性兜底，先于效率类 nudge），高于周期 NUDGE。
            //   消费时附带上下文用量（P1-2）：重复读大文件正是撑爆窗口的典型路径，此处提醒最对症。
            if (repeatRetrievalPending) {
                const m = repeatRetrievalPending; repeatRetrievalPending = null;
                const usage = opts.getContextUsage?.() ?? null;
                return usage ? { ...m, content: `${m.content}${usageNoteText(usage)}` } : m;
            }
            // VERIFY_UNPROVEN pending（T1，on 档 fired 才会设入）：语义最弱、优先级最低（施工单 §2.2②）——
            //   排在全部 pending 之后、周期 NUDGE 之前；disposition 随 NudgeMsg 透传到 pickNudge 记账（§2.2⑤）。
            if (verifyPending) { const m = verifyPending; verifyPending = null; return m; }
            if (round > 1 && round % NUDGE_EVERY === 1) {
                // ★ P1-2 惰性调用点：只在真正返回周期 NUDGE 的这一轮才全量扫描估算用量（闭包缺省/返回 null → 文案不带用量，行为不变）
                const usage = opts.getContextUsage?.() ?? null;
                return { role: 'system', content: `${NUDGE_FENCE}\n${NUDGE_TEXT(round, usage)}` };
            }
            return null;
        },
        interceptFinal(finalText, round) {
            const text = (finalText || "").trim();
            // ★ #28 卡 1（2026-12-31）STOP_HELD 闸（旗标模式）：模型「正当停下」时——
            //   ① 本 run 有工具被闸门/审批拒（之后无成功的非只读工具）② 提问没拿到回答且此后无被回答的提问
            //   ③ 本 run 派出的子代理/后台任务还在飞——「继续推进」类提醒（TOOL_DIGEST / EARLY_FINAL /
            //   TODO_INCOMPLETE）一律不推：命中旗标时三分支入口直接跳过（各档预算不消耗），全部未命中才返回
            //   STOP_HELD 记账（injected:false + reason，runAgent 发事件后放行收尾）。
            //   ★ 红线：VERIFY_UNPROVEN 不受闸管——dry 档记账照常走（Gate 分母不丢）；on 档真推在 ③ fired
            //   处降级为记账（不设 pending，仍记 fired——一条 final 仍只发一个事件，防双计数）。
            //   空回复不走闸（text==="" 时 heldReason 恒 null，落到 PHANTOM 照旧）。reason 按 blocked →
            //   question → async 序取第一个成立的。
            const heldReason = text !== "" ? (blockedSinceDeny ? "blocked"
                : awaitingAnswer ? "question"
                : (asyncStartedThisRun && opts.isAsyncPending?.()) ? "async"
                : null) : null;
            // TOOL_DIGEST：刚执行完工具（消化期内）却「空手收尾」——finalText 空/极短且无完成声明。
            //   ★ 必须限长（< TOOL_DIGEST_TEXT_MAX_LEN）：只拦「拿到结果一句话不说/只蹦几个字就走」，
            //   绝不能拦「实质总结」。否则总结轮被 continue，每轮正文各落一条 assistant 消息 →
            //   出现「连续多个 final、中间无 user」的"没有结尾"症状（2026-08-11 复现于长轮询会话：
            //   looksComplete 漏判"已简化完成/都已就位/核对完毕"等合法收尾，误拦后连发 2~3 个总结）。
            //   looksComplete 关键词太窄不可靠，故以「文本长度」为准判定是否给了实质回应。
            if (!heldReason && lastToolCallRound > 0 && round - lastToolCallRound <= TOOL_DIGEST_WINDOW
                && toolDigestNudges < TOOL_DIGEST_MAX
                && text.length < TOOL_DIGEST_TEXT_MAX_LEN && !looksComplete(finalText)) {
                toolDigestNudges++;
                toolDigestPending = { role: 'system', content: `${TOOL_DIGEST_FENCE}\n${TOOL_DIGEST_TEXT}` };
                return { fence: 'TOOL_DIGEST', injected: true, disposition: 'fired' };
            }
            // PHANTOM：空 content（空包/纯崩溃）
            if (text === "" && phantomRetries < PHANTOM_RETRY_MAX) {
                phantomRetries++;
                phantomPending = { role: 'system', content: `${PHANTOM_FENCE}\n${PHANTOM_TEXT}` };
                return { fence: 'PHANTOM', injected: true, disposition: 'fired' };
            }
            // EARLY_FINAL：有 content 但轮次极少且无完成声明（疑似拿部分结果草率收尾）
            //   ★ 按信号武装（2026-09-11 重构，替代寒暄白名单——非任务型输入枚举不完，白名单是打地鼠）：
            //   仅当 ①本 run 已开过工（发生过工具调用，此时草率收尾才可疑）或 ②首条 prompt 疑似非平凡
            //   实现任务（复用 looksComplex，文本-only = 逃避干活）时拦。纯寒暄/闲聊/问答/含糊短句
            //   没有「子目标」可言，硬推自检只会逼出对空话的结题报告（「你好」被写检讨事故），一律放行。
            if (!heldReason && !noEarlyFinal && (lastToolCallRound > 0 || looksComplex(firstPrompt)) && text !== ""
                && round <= EARLY_FINAL_TURN_THRESHOLD
                && earlyFinalNudges < EARLY_FINAL_MAX && !looksComplete(finalText)) {
                earlyFinalNudges++;
                earlyFinalPending = { role: 'system', content: `${EARLY_FINAL_FENCE}\n${EARLY_FINAL_TEXT(round)}` };
                return { fence: 'EARLY_FINAL', injected: true, disposition: 'fired' };
            }
            // TODO_INCOMPLETE：本 run 建过/更新过任务清单，final 时清单仍有未完成项 → 推一轮核对。
            //   与 EARLY_FINAL 互补：那个只管 ≤2 轮的草率收尾，这个管全程（任何轮次收尾都核对清单）。
            //   清单状态取模型最后一次 todo_write 的 args 快照（进程内零 IO）；预算 1 次，放行后不拦。
            if (!heldReason && todosTouchedThisRun && todoNudges < TODO_INCOMPLETE_MAX) {
                const open = lastTodos.filter((t) => t && t.status !== "completed" && t.content).map((t) => t.content);
                if (open.length > 0) {
                    todoNudges++;
                    todoPending = { role: 'system', content: `${TODO_INCOMPLETE_FENCE}\n${TODO_INCOMPLETE_TEXT(open)}` };
                    return { fence: 'TODO_INCOMPLETE', injected: true, disposition: 'fired' };
                }
            }
            // VERIFY_UNPROVEN（T1，语义最弱、优先级最低——排 TODO_INCOMPLETE 之后）：改过代码 + 无成功
            //   验证 + 文案未交代 → 记一次 hit。三档：off 不判定 / dry 全部 injected:false（只记账不推轮）/
            //   on 的 fired injected:true（设 pending 推一轮）。每次 arm 周期只报一条（verifyReported 门）。
            //   不武装：planMode（写操作本就被拒）/ depth>0（子 agent）/ 从未改过代码（纯问答/只读任务）。
            if (verifyMode !== 'off' && !planMode && verifyDepth === 0 && verifyArmed && !verifyReported) {
                // ① 解除-已验证：武装后出现过 ok===true 的验证命令（事实核查优先于文案预检）
                if (verifyDone) {
                    verifyReported = true;
                    return { fence: 'VERIFY_UNPROVEN', injected: false, disposition: 'verified' };
                }
                // ② 免责预检（先于拦截）：文案已交代验证情况 → 不推轮，仍记账（Gate 分母的一半）
                if (VERIFY_DISCLAIM_RE.test(finalText)) {
                    verifyReported = true;
                    return { fence: 'VERIFY_UNPROVEN', injected: false, disposition: 'disclaimed' };
                }
                // ③ fired：dry 只记账（injected:false，runAgent interceptFinal 出口发事件后放行）；on 设 pending 真推一轮。
                //   ★ 卡 1 闸：heldReason 成立时 on 档真推降级为记账（不设 pending，仍记 fired）——正当停下时
                //   连 VERIFY 也不该推，但 Gate 分母不能丢；一条 final 仍只发一个事件（防双计数）。
                verifyReported = true;
                if (verifyMode === 'on' && !heldReason) {
                    verifyPending = { role: 'system', content: `${VERIFY_FENCE}\n${VERIFY_UNPROVEN_TEXT}`, disposition: 'fired' };
                    return { fence: 'VERIFY_UNPROVEN', injected: true, disposition: 'fired' };
                }
                return { fence: 'VERIFY_UNPROVEN', injected: false, disposition: 'fired' };
            }
            // STOP_HELD：heldReason 成立且本条 final 没有落入任何记账分支（VERIFY 已记/未武装等均在此之前
            //   return 或被旗标跳过）→ held 记账（runAgent 发事件后放行收尾，预算不消耗）。
            if (heldReason) return { fence: 'STOP_HELD', injected: false, disposition: 'held', reason: heldReason };
            return null;
        },
        noteToolCall(round, toolCalls, currentUserText) {
            // 有 tool_calls = 实质推进 → 重置空响应预算（只计连续空包）+ 工具消化预算（下次消化又给新鲜预算）
            //   + 记录本轮号供 TOOL_DIGEST 判定「消化期内」
            phantomRetries = 0;
            toolDigestNudges = 0;
            lastToolCallRound = round;
            // ★ 重复检索检测：遍历本轮 tool_calls，对 read_file 计路径、对 search_grep/glob 计检索词+路径，
            //   命中阈值且未达预算/无待消费 nudge 时设入 repeatRetrievalPending（下一轮 pickNudge 消费）。
            //   edit_file/write_file/create_file 标记「刚改过」并重置该路径读计数——改后一次性重读是合法核验，不判重复。
            //   统计始终更新（即便已超预算/有待消费 nudge），保持 editedPaths 边界与计数随轮推进，避免漏判后续重复。
            if (!Array.isArray(toolCalls)) return;
            // ★ 2026-12-22 治理批（§12 单点判定 + 卡 E + 卡 A v2 轮末汇总）：本 closure 内只做目标登记，
            //   零新信息判定所需的全部口径集中在 §12 共享 helper（文件头语义块）。
            const curUserText = String(currentUserText ?? "");
            const cwdBase = opts.cwd;
            let roundNewTargets = 0;
            let stallCalls = 0;   // 卡 3：本轮有目标调用数 / 其中新目标数（停滞台账原料）
            let stallNew = 0;
            const probeTarget = (t: string): void => {
                if (!t) return;
                if (isArchiveFacePath(t)) {
                    const v = applyArchiveHit(t, curUserText);
                    if (v === 'new') roundNewTargets++;          // 点名豁免对象=合法新信息（§12.6-1）
                    else if (v === 'strike') evidenceArchiveStrike();
                    return;
                }
                if (!seenTargets.has(t)) { seenTargets.add(t); roundNewTargets++; }
            };
            for (const tc of toolCalls) {
                const { name, args } = parseToolCall(tc);
                // ★ 卡 3 停滞台账：本轮目标统计（独立于 §12 已见集合——纯路径首现，与离线回放同口径）
                if (planStallActive) {
                    const t = stallTargetOf(name, args);
                    if (t) {
                        stallCalls++;
                        if (!stallSeen.has(t)) { stallSeen.add(t); stallNew++; }
                    }
                }
                // ★ TODO_INCOMPLETE 武装：记录本 run 的 todo_write 快照（进程内零 IO），final 时核对完成度。
                if (name === "todo_write") {
                    todosTouchedThisRun = true;
                    lastTodos = Array.isArray(args?.todos) ? args.todos : [];
                    continue;
                }
                if (name === "edit_file" || name === "write_file" || name === "create_file") {
                    const p = normPath(args?.path);
                    if (p) {
                        editedPaths.add(p); readCounts.set(p, 0); nudgedReads.delete(p);
                        // §12：写目标进已见集合（后续重读=旧）；连续计数的复位走 noteToolOutcome 成功回执
                        // （§12.6-2——失败/被拒的编辑不算进展），本处不算「发现新目标」。
                        const t = absish(p, cwdBase);
                        if (t && !isArchiveFacePath(t)) seenTargets.add(t);
                    }
                    continue;
                }
                if (name === "read_file") {
                    const p = normPath(args?.path);
                    if (!p) continue;
                    const n = (readCounts.get(p) ?? 0) + 1;
                    readCounts.set(p, n);
                    if (n >= READ_REPEAT_THRESHOLD) v1Collisions++;   // 卡 A v2 指标 3（仅对照记录，不触发）
                    if (n >= READ_REPEAT_THRESHOLD && !nudgedReads.has(p)
                        && repeatNudges < REPEAT_NUDGE_MAX && !repeatRetrievalPending) {
                        nudgedReads.add(p);
                        repeatNudges++;
                        repeatRetrievalPending = { role: "system", content: `${REPEAT_FENCE}\n${REPEAT_READ_TEXT(p, n)}` };
                    } else if (nudgedReads.has(p) && READ_ESCALATE_EVERY > 0 && readEscalations < READ_ESCALATE_MAX
                        && n > READ_REPEAT_THRESHOLD && (n - READ_REPEAT_THRESHOLD) % READ_ESCALATE_EVERY === 0
                        && !repeatRetrievalPending) {
                        // ★ #30 升级重提醒：已提醒路径每多读 EVERY 次再提醒一次，文案升级为「信息已足够，立即产出」
                        readEscalations++;
                        repeatRetrievalPending = { role: "system", content: `${REPEAT_FENCE}\n${READ_ESCALATE_TEXT(p, n)}` };
                    }
                    probeTarget(absish(p, cwdBase));
                    continue;
                }
                if (name === "search_grep" || name === "glob") {
                    const q = normQuery(args?.query ?? args?.pattern);
                    if (!q) continue;
                    // ★ 归一键带 path（2026-12-02 trace 轻推审计修）：同词先搜窄目录、未中再扩宽目录是合法扩围，
                    //   只看检索词会把第 2 次扩围误判成重复（12 会话 37 次真注入中 3~4 例实锤）；
                    //   键=词+路径后，跨目录扩围各计各的，真重复（同词同路径第 2 次）仍照推。
                    const scope = normPath(args?.path);
                    const key = `${q}\n${scope}`;
                    const n = (grepCounts.get(key) ?? 0) + 1;
                    grepCounts.set(key, n);
                    if (n >= GREP_REPEAT_THRESHOLD) v1Collisions++;   // 卡 A v2 指标 3（仅对照记录，不触发）
                    if (n >= GREP_REPEAT_THRESHOLD && !nudgedGreps.has(key)
                        && repeatNudges < REPEAT_NUDGE_MAX && !repeatRetrievalPending) {
                        nudgedGreps.add(key);
                        repeatNudges++;
                        repeatRetrievalPending = { role: "system", content: `${REPEAT_FENCE}\n${REPEAT_GREP_TEXT(scope ? `${q}（${scope}）` : q, n)}` };
                    }
                    // §12：检索 scope 即目标（同 scope 换词=同义换形，正是 v2 要逮的形态，键刻意不带词）
                    if (scope) probeTarget(absish(scope, cwdBase));
                    continue;
                }
                if (name === "run_command") {
                    // ★ §12 信号 1/2 + 卡 E（run_command 探测单点在 classifyRunCommand）
                    const cmd = String(args?.command ?? "");
                    const hit = classifyRunCommand(cmd, cwdBase);
                    const hasArchiveTarget = hit.exploreTargets.some((t) => isArchiveFacePath(t)) || hit.archiveTargets.length > 0;
                    if (hit.envFace || hasArchiveTarget) {
                        // 档案面/环境面命中：单次调用至多 1 个 strike（多目标合并记台账，防一轮多计）
                        let strikePending = hit.envFace;
                        for (const t of hit.exploreTargets) {
                            if (!isArchiveFacePath(t)) continue;
                            const v = applyArchiveHit(t, curUserText);
                            if (v === 'new') roundNewTargets++; else if (v === 'strike') strikePending = true;
                        }
                        for (const t of hit.archiveTargets) {
                            const v = applyArchiveHit(t, curUserText);
                            if (v === 'new') roundNewTargets++; else if (v === 'strike') strikePending = true;
                        }
                        if (strikePending) evidenceArchiveStrike();
                        parseStreak = 0;   // 档案面命中的命令不进碎步窗（两形态独立计数，§12.4-4 防双计）
                    } else {
                        for (const t of hit.exploreTargets) {
                            if (!seenTargets.has(t)) { seenTargets.add(t); roundNewTargets++; }   // 探索族目标进已见集合（§五½）
                        }
                        if (hit.readonlyParse && !hit.bareCd) {
                            parseStreak++;   // 裸 cd 只归卡 E 计数，不进碎步窗（纯 no-op 不是解析脚本）
                            if (nudgeArmed && parseStreak >= FRAGMENT_PARSE_AT && fragNudged < EVIDENCE_BUDGET && !fragPending) {
                                parseStreak = 0;
                                fragNudged++;
                                fragPending = { role: 'system', content: `${EVIDENCE_FENCE}\n${EVIDENCE_FRAGMENT_TEXT}` };
                            }
                        } else if (!hit.readonlyParse) {
                            parseStreak = 0;   // 非只读解析命令断窗（含 git status——§12.3 测试 5）
                        }
                    }
                    if (hit.bareCd) {
                        bareCdCount++;
                        if (nudgeArmed && bareCdCount >= NOOP_CD_AT && !noopCdSent && !noopCdPending) {
                            noopCdSent = true;
                            noopCdPending = { role: 'system', content: `${NOOP_CD_FENCE}\n${NOOP_CD_TEXT}` };
                        }
                    }
                    continue;
                }
            }
            // ★ 卡 3 轮末结算：有目标调用的轮进台账，滑窗（最近 WINDOW 个）调用数 ≥ MIN_CALLS 且新目标
            //   占比 < LOW → 本轮记「停滞」（连续 STREAK 轮成立；pickNudge 在下一轮开头结合轮数线锁存暂停）。
            if (planStallActive && stallCalls > 0) {
                stallRounds.push({ calls: stallCalls, newT: stallNew });
                const win = stallRounds.slice(-PLAN_STALL_WINDOW);
                const c = win.reduce((x, y) => x + y.calls, 0);
                if (c >= PLAN_STALL_MIN_CALLS && (win.reduce((x, y) => x + y.newT, 0) / c) < PLAN_STALL_LOW) stallStreak++;
                else stallStreak = 0;
            }
            // ★ 卡 A v2 轮末汇总：本轮有有效新目标 = 合法进展 → 清零连续计数 + 新 episode（STRONG/FORCE
            //   可重新表态）；否则连续零新信息 +1，并记滑窗发现率原料（§二 判据 v2）。
            roundDiscoveries.push(roundNewTargets);
            if (roundNewTargets > 0) {
                zeroInfoStreak = 0;
                epStrongReported = false;
                epForceReported = false;
            } else {
                zeroInfoStreak++;
            }
        },
        noteToolOutcome(name, args, ok, meta) {
            // ★ #28 卡 1（2026-12-31）收尾提醒闸三状态位维护（必须先于下方 verifyMode off 早退——
            //   否则 off 档时信号源失效）：按 meta 快照更新，无 meta 的调用（旧签名兼容）不动状态位。
            if (meta) {
                // ① 被拦：本 call 被拒 → 置真；之后任何 ok && !readOnly 的结局 = 已绕开（成功的非只读工具）→ 清假。
                //   参数校验失败（errorCategory syntax）不算——那是调用写错了，不是被拦（toolExecution 组装时已排除）。
                if (meta.denied) blockedSinceDeny = true;
                else if (ok && !meta.readOnly) blockedSinceDeny = false;
                // ② 没拿到回答：本次提问没等到答案 → 置真；之后被回答的 ask_question（ok 且非 awaitingUser）→ 清假。
                if (meta.awaitingUser) awaitingAnswer = true;
                else if (ok && name === "ask_question") awaitingAnswer = false;
                // ③ 在等后台：本 run 成功派出子代理/后台任务，或命令被自动转后台（autoBg）→ 置真（运行时是否仍在飞由 isAsyncPending 判）。
                if ((ok && (name === "spawn_agent" || name === "run_workflow" || name === "run_in_background")) || meta.autoBg) asyncStartedThisRun = true;
            }
            // ★ 卡 3：ask_question 成功回执 → 解除暂停、清空滑窗重计（重开上限内）。上限用尽后不再解除
            //   （ask_question 仍被门禁放行——模型仍能问，但暂停保持，强制收尾是唯一出路）。
            if (planStallActive && ok && name === "ask_question" && planResearchClosed && planReopenCount < PLAN_RESEARCH_REOPEN_MAX) {
                planResearchClosed = false;
                planReopenCount++;
                stallRounds.length = 0;
                stallStreak = 0;
            }
            // ★ 卡 C 进展复位（必须早于下方 VERIFY 的 off/!ok 早退——否则 VERIFY 关闭时复位永远走不到，
            //   barren 计数永不清零、熔断重新武装失败）：自家写工具 / 委派类成功回执 = 有实质进展，
            //   压缩计数与强提醒轮号清零（重新武装——下次再空转满两个窗口才再触发）。
            // ★ §12.6-2 + 卡 A 复位（与上方 barren 复位同点接线）：PROGRESS_TOOLS 成功同步复位卡 A v2
            //   连续零新信息计数（编辑后重检索合法）+ 开新 episode。★ 刻意不回补 EVIDENCE_SCOPE / NOOP_CD
            //   提醒预算（archiveNudged/fragNudged/noopCdSent 不动——防「写一次→读一次档案」无限刷提醒）。
            if (ok && PROGRESS_TOOLS.has(name)) {
                barrenCompactions = 0; barrenFirmRound = 0;
                zeroInfoStreak = 0; epStrongReported = false; epForceReported = false;
            }
            // ★ §12.2 信号 2 窗口语义（§12.5-2 修订）：文件写入成功断「碎步只读解析」连续窗（期间没有文件
            //   写入），预算不动（§12.6-2 不回补）。
            if (ok && (name === "edit_file" || name === "write_file" || name === "create_file" || name === "notebook_edit")) parseStreak = 0;
            // ★ 卡 4 THINK_SPIN：写工具成功回执（白名单同卡 2 账本）→ 本轮不算「只读」，并记首写轮
            //   （firstWriteRound / 首写前长思考只读轮数定格）。noteRoundOutput 已记本轮输出 token。
            if (ok && THINK_SPIN_WRITE_TOOLS.has(name)) {
                roundWrote = true;
                if (firstWriteRound === 0) {
                    firstWriteRound = Math.max(1, lastToolCallRound);
                    preWriteSpinRounds = longReadOnlyRounds;
                }
            }
            // T1 VERIFY_UNPROVEN 信号源（施工单 §2.2②）：只认「成功」——失败的编辑不算改过，失败的命令不算验证。
            //   off 档零判定（连武装都不做，interceptFinal 的 off 分支天然短路，这里省掉无谓的状态翻转）。
            if (verifyMode === 'off' || !ok) return;
            if (name === "edit_file" || name === "write_file" || name === "create_file") {
                // 武装：写工具成功且是代码文件（.md/.json/.yaml 等文档/配置不武装，CODE_EXT 红线照抄 §2.3）
                const p = normPath(args?.path);
                if (p && CODE_EXT.test(p)) {
                    verifyArmed = true;
                    verifyDone = false;
                    verifyReported = false;   // 新 arm 周期：清报告门（verified/disclaimed/fired 都可再报一次）
                }
                return;
            }
            if (name === "run_command") {
                // 解除：武装后出现成功验证命令（git 只读子命令不算，isVerifyCommand 排除表 §2.3）
                if (verifyArmed && isVerifyCommand(String(args?.command ?? ''))) verifyDone = true;
            }
        },
        notePlanWriteRejected(total) {
            planRejectCount = Math.max(planRejectCount, Math.floor(total) || 0);
            if (!planRejectNudged && planRejectCount >= PLAN_REJECT_NUDGE_AT) {
                planRejectNudged = true;
                planRejectPending = { role: 'system', content: `${PLAN_REJECT_FENCE}\n${withPlanFilePath(PLAN_REJECT_TEXT(planRejectCount), opts.planFilePath)}` };
            }
        },
        planWriteRejections() {
            return planRejectCount;
        },
        noteCompaction(round) {
            // 卡 C：零进展区间内成功压缩计数 +1（达 BARREN_COMPACT_AT 时 pickNudge 发强提醒）。
            if (barrenActive) barrenCompactions++;
            // ★ 卡 B：post-compact 置位——pickNudge 在 round > 捕获轮号时消费（给 runAgent 的异步预取留时间）；
            //   round 缺省 = -1（任意下一轮可消费，调度器独立单测兼容）。
            if (postCompactArmed) postCompactAtRound = (typeof round === "number" && round > 0) ? round : -1;
            // ★ #30（2026-12-31）：压缩重武装——压缩后上下文重建，模型重读/重检索是合法的（旧读取已被归档），
            //   旧计数不该继承；读/检索计数与提醒预算全部清零（重读从第 1 次重新数，提醒预算重新给 3 次）。
            readCounts.clear(); nudgedReads.clear(); grepCounts.clear(); nudgedGreps.clear();
            repeatNudges = 0; readEscalations = 0;
        },
        barrenForceDue(round) {
            // 卡 C：强提醒发出后 BARREN_FORCE_AFTER 轮仍无进展 → 强制交还。
            return barrenFirmRound > 0 && round - barrenFirmRound >= BARREN_FORCE_AFTER;
        },
        repeatStrongDue(_round) {
            // ★ 卡 A v2 STRONG 判定（§二 终版）：AND 门 = 连续零新信息臂 ≥K1 且 滑窗发现率臂（自相对）。
            //   episode 内一次性（新信息清零 episode 后可重新表态）；strong/on 档设 pending 真注入，
            //   dry 档仅返回 true 供 runAgent 发 would_fire 事件；off 档 repeatActive 已挡。
            if (!repeatActive || epStrongReported) return false;
            if (zeroInfoStreak < REPEAT_STREAK_K1 || !discoveryArmDue()) return false;
            epStrongReported = true;
            if (repeatMode === 'strong' || repeatMode === 'on') {
                strongPending = { role: 'system', content: `${REPEAT_STRONG_FENCE}\n${REPEAT_STRONG_TEXT}` };
            }
            return true;
        },
        repeatForceDue(_round) {
            // ★ 卡 A v2 FORCE 判定：连续零新信息 ≥K2（=K1+观察窗，强提醒后只对不合规者生效）且发现率臂。
            //   on 档 runAgent 轮边界强制交还（stopReason='limit'）；dry/strong 档 runAgent 只记 would_fire。
            if (!repeatActive || epForceReported) return false;
            if (zeroInfoStreak < REPEAT_STREAK_K2 || !discoveryArmDue()) return false;
            epForceReported = true;
            return true;
        },
        repeatBreakerMode() {
            return repeatMode;
        },
        repeatZeroInfoStreak() {
            return zeroInfoStreak;
        },
        repeatV1Collisions() {
            return v1Collisions;
        },
        // —— 卡 4 THINK_SPIN（2026-12-29）——
        noteRoundOutput(round, completionTokens) {
            lastToolCallRound = Math.max(lastToolCallRound, round);   // 写工具回执的轮归属基准（首写轮记录用）
            roundOutputTokens = (typeof completionTokens === "number" && Number.isFinite(completionTokens))
                ? completionTokens : null;
            roundWrote = false;   // 新一轮的写工具标记复位
        },
        thinkSpinDue(round) {
            // 结算本轮：只统计发了工具调用且带 usage 的轮（roundOutputTokens 非 null）；无 usage 保守不计。
            // 写工具成功与否由 noteToolOutcome 在本轮工具执行期间标记（本函数在轮边界被调，时序在其后）。
            if (roundOutputTokens !== null) {
                if (roundOutputTokens >= appConfig.thinkSpinRoundTokens && !roundWrote) {
                    longReadOnlyRounds++;
                    if (firstWriteRound === 0) preWriteSpinRounds = longReadOnlyRounds;   // 未首写：首写前 = 全部累计
                }
                lastRoundOutputTokens = roundOutputTokens;
                roundOutputTokens = null;
                roundWrote = false;
            }
            if (!thinkSpinActive || thinkSpinFired) return false;
            if (longReadOnlyRounds < thinkSpinAt) return false;
            thinkSpinFired = true;   // 每 run 一次；dry 是唯一生效档——只记账，不设 pending、不注入
            void round;
            return true;
        },
        thinkSpinMeta() {
            return {
                longReadOnlyRounds,
                firstWriteRound,
                preWriteSpinRounds: firstWriteRound === 0 ? longReadOnlyRounds : preWriteSpinRounds,
                roundTokensAtFire: lastRoundOutputTokens ?? 0,
            };
        },
        thinkSpinRounds() {
            return longReadOnlyRounds;
        },
        // —— 卡 3 调研停滞（2026-12-30）——
        planResearchPaused() {
            return planResearchClosed;
        },
        planResearchPausedAtRounds() {
            return planResearchClosedAt;
        },
        readOnlyForceDue(round) {
            return readOnlyCapFiredRound > 0 && firstWriteRound === 0 && round - readOnlyCapFiredRound >= READ_ONLY_CAP_FORCE;
        },
    };
};
