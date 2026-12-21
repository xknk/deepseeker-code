/*
 * @Author: fanqianliang 2438756801@qq.com
 * @Date: 2026-08-10 00:00:00
 * @FilePath: \deepSeekCode\src\core\src\agent\agentNudges.ts
 * @Description: agent 主循环的 ephemeral nudge 调度器 —— 四类「机制性提示」文案 + 触发/预算/调度集中于此，
 *   runAgent 主循环只保留薄调用（pickNudge / interceptFinal / noteToolCall），控制流与提示词解耦。
 *
 *   四类 nudge 均走 ephemeral 尾部副本（推理时附加，不进 message 数组/transcript/压缩 → 保 message[0] 前缀稳定，
 *   DeepSeek 隐式缓存跨轮命中）：
 *   - VERIFY_UNPROVEN（T1，2026-11-13）：「改过代码 + 无成功验证 + 未交代」判据，默认 dry 档只记账不推轮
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
 */

import { appConfig } from "@/config/index.ts";

/** ephemeral nudge 消息（role=system，作为推理时尾部副本追加，不落盘）。
 *  disposition（T1 计量，2026-11-13）：仅 VERIFY_UNPROVEN pending 携带 'fired'，pickNudge 消费透传到
 *  nudge.injected 事件 metadata——否则 Gate 在 on 档只能看到 fired 一个值（§2.2⑤）。其余 fence 不带。 */
export type NudgeMsg = { role: 'system'; content: string; disposition?: string };

/** interceptFinal 命中结果（T1 返回类型改造，2026-11-13）：原来是 boolean（true=已注入应 continue），
 *  现在带 fence 名与注入事实，供 runAgent 的 interceptFinal 出口发 nudge.injected 计量事件。
 *  injected:true → runAgent continue（pending 下一轮经 pickNudge 消费、pickNudge 内记账 injected:true）；
 *  injected:false → dry-run / 武装后被解除，runAgent 放行收尾并在 interceptFinal 出口记账（不 continue）。
 *  ★ disposition 仅 VERIFY_UNPROVEN 有 verified/disclaimed 两种解除语义，其余 fence 恒 'fired'。 */
export type NudgeFinalHit = { fence: string; injected: boolean; disposition: 'fired' | 'verified' | 'disclaimed' };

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

// —— todo 完成度守卫（TODO_INCOMPLETE）——
//   final 时任务清单仍有未完成项 → 推一轮核对（更新清单或继续推进）。清单状态直接取模型本 run 最后一次
//   todo_write 的 args（进程内、零 IO，比 looksComplete 关键词判定可靠）；与 EARLY_FINAL 互补——
//   那个只管 ≤2 轮的草率收尾，这个管全程（第 N 轮收尾时清单没勾完同样拦）。按信号武装：仅本 run
//   发生过 todo_write 才拦（没建过清单的任务无从核对，不误伤）。预算 1 次/run（防模型有意弃单时拉扯）。
const TODO_INCOMPLETE_FENCE = "⟦DSC:TODO_INCOMPLETE⟧";
const TODO_INCOMPLETE_MAX = 1;       // 整个 run 最多推 1 次（与 EARLY_FINAL 同级死循环保险）

// —— 「改过代码但未验证」判据（VERIFY_UNPROVEN，T1 dry-run，施工单 2026-11-13 §2.2②）——
//   语义最弱的第 5 类 interceptFinal 判定：本 run 改过代码文件（ok===true 的写工具、代码扩展名），
//   收尾时既没有成功的验证命令、文案也没交代验证情况 → 记一次 hit。默认 dry 档只记账不推轮
//   （would_fire 数据收一周后由 Gate 决策矩阵裁定是否切 on）；off 档完全不判定。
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

// —— 文案（集中于此，调措辞不动控制流）——
const PHANTOM_TEXT = "你的上一条回复没有任何内容、也没有调用任何工具，但任务尚未完成。请继续推进（调用工具或给出实质回答）；若确实受阻、需要用户决策，用 ask_question 说明具体阻塞点。不要返回空回复。";
const EARLY_FINAL_TEXT = (round: number): string =>
    `你仅 ${round} 轮就准备收尾，且回答中没有明确的完成声明。请自检：若用户输入本就无需工具（寒暄/闲聊/纯问答）、或你在等用户澄清决策，直接正常回应即可，忽略本自检、不要输出任何自检说明；若确有任务未落地（所需信息未获取齐 / 该改的文件未改完 / 未验证），立即继续调用工具推进，不要草率总结收尾；若确已全部完成，请明确回复「已完成」并用简短自然的总结交代成果（结论一句 + 改动与验证要点），勿写长篇报告。`;
const TOOL_DIGEST_TEXT = "你刚执行完工具拿到结果，却未基于该结果给出实质回应就准备收尾。请结合工具返回结果继续推进；若结果表明任务尚未完成（如仍在编译/运行、需继续轮询），立即采取下一步行动，不要空手收尾。若确已全部完成，请明确回复「已完成」并用简短自然的总结交代成果（结论一句 + 改动与验证要点），勿写长篇报告。";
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
const PLAN_FIRST_TEXT = `系统判断你本次任务疑似「非平凡实现任务」（涉及多文件改动 / 架构决策 / 不确定路径 / 多步骤）。建议你**先调用 enter_plan_mode 进入计划模式**：以只读方式调研现状与改造点，再用 exit_plan_mode 提交完整实现方案（要改哪些文件、怎么改、为何这么做、有何风险），经用户审批后再动手实现——避免方向跑偏与返工。若你判断任务其实简单（单文件、明确小调整），可直接动手实现，无需进入计划模式。`;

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
    `你已第 ${n} 次检索「${q}」——之前的结果你已拥有。请改用 read_file 读完整目标文件理解上下文，或缩小/调整检索范围，不要重复同一检索。`;
/** todo 完成度守卫文案：openItems 为清单里未完成项的内容（最多取 3 条做提示）。 */
const TODO_INCOMPLETE_TEXT = (openItems: string[]): string =>
    `你的任务清单仍有 ${openItems.length} 项未完成${openItems.length ? `（如：${openItems.slice(0, 3).join("；")}）` : ""}。请核对：若这些子目标确已落地，先调 todo_write 把对应项置 completed 再收尾；若确未完成，继续推进，不要拿着未勾完的清单草率总结；若任务已被用户取消或变更，也用 todo_write 更新清单以反映最新计划。`;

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
} = {}): {
    pickNudge: (round: number) => NudgeMsg | null;
    interceptFinal: (finalText: string, round: number) => NudgeFinalHit | null;
    noteToolCall: (round: number, toolCalls?: any[]) => void;
    /** T1 VERIFY_UNPROVEN 武装/解除信号：写工具成功且 path 命中代码扩展名 → 武装（新 arm 周期）；
     *  武装后 run_command 成功且命中验证命令 → 解除（verified）。 */
    noteToolOutcome: (name: string, args: any, ok: boolean) => void;
    /** P1-7 计划拒绝熔断：runAgent 在写工具被拒后回传累计次数；达 NUDGE_AT 设转向 nudge（下一轮消费）。 */
    notePlanWriteRejected: (total: number) => void;
    /** P1-7 已知的累计被拒次数（runAgent 据此对照 FORCE_AT 决定强制收尾）。 */
    planWriteRejections: () => number;
    /** 卡 C 只读空转熔断：ensureFitsWindow 压缩成功后（compact.done）调用，零进展区间内压缩计数 +1。 */
    noteCompaction: () => void;
    /** 卡 C 只读空转熔断：强提醒发出后 BARREN_FORCE_AFTER 轮仍零进展 → true（runAgent 轮边界强制交还）。 */
    barrenForceDue: (round: number) => boolean;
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

    return {
        pickNudge(round) {
            // 最优先：计划写工具被拒的转向 nudge（P1-7）——模型正卡在被拒循环里，转向提示先于一切常规调度
            if (planRejectPending) { const m = planRejectPending; planRejectPending = null; return m; }
            // ★ 卡 C 只读空转熔断：零进展区间内第 BARREN_COMPACT_AT 次成功压缩 → 强提醒（只发一次，
            //   记下轮号供 barrenForceDue 的观察窗计时）。排在计划拒绝之后——计划模式空转有更硬的熔断。
            if (barrenActive && barrenFirmRound === 0 && barrenCompactions >= BARREN_COMPACT_AT) {
                barrenFirmRound = round;
                return { role: 'system', content: `${BARREN_FENCE}\n${BARREN_TEXT(BARREN_FORCE_AFTER)}` };
            }
            // 最高优先级：首轮对疑似非平凡实现任务引导「先规划」（仅一次，仅非计划模式）
            if (!planFirstSent && round === 1 && !planMode && looksComplex(firstPrompt)) {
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
            // TOOL_DIGEST：刚执行完工具（消化期内）却「空手收尾」——finalText 空/极短且无完成声明。
            //   ★ 必须限长（< TOOL_DIGEST_TEXT_MAX_LEN）：只拦「拿到结果一句话不说/只蹦几个字就走」，
            //   绝不能拦「实质总结」。否则总结轮被 continue，每轮正文各落一条 assistant 消息 →
            //   出现「连续多个 final、中间无 user」的"没有结尾"症状（2026-08-11 复现于长轮询会话：
            //   looksComplete 漏判"已简化完成/都已就位/核对完毕"等合法收尾，误拦后连发 2~3 个总结）。
            //   looksComplete 关键词太窄不可靠，故以「文本长度」为准判定是否给了实质回应。
            if (lastToolCallRound > 0 && round - lastToolCallRound <= TOOL_DIGEST_WINDOW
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
            if (!noEarlyFinal && (lastToolCallRound > 0 || looksComplex(firstPrompt)) && text !== ""
                && round <= EARLY_FINAL_TURN_THRESHOLD
                && earlyFinalNudges < EARLY_FINAL_MAX && !looksComplete(finalText)) {
                earlyFinalNudges++;
                earlyFinalPending = { role: 'system', content: `${EARLY_FINAL_FENCE}\n${EARLY_FINAL_TEXT(round)}` };
                return { fence: 'EARLY_FINAL', injected: true, disposition: 'fired' };
            }
            // TODO_INCOMPLETE：本 run 建过/更新过任务清单，final 时清单仍有未完成项 → 推一轮核对。
            //   与 EARLY_FINAL 互补：那个只管 ≤2 轮的草率收尾，这个管全程（任何轮次收尾都核对清单）。
            //   清单状态取模型最后一次 todo_write 的 args 快照（进程内零 IO）；预算 1 次，放行后不拦。
            if (todosTouchedThisRun && todoNudges < TODO_INCOMPLETE_MAX) {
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
                // ③ fired：dry 只记账（injected:false，runAgent interceptFinal 出口发事件后放行）；on 设 pending 真推一轮
                verifyReported = true;
                if (verifyMode === 'on') {
                    verifyPending = { role: 'system', content: `${VERIFY_FENCE}\n${VERIFY_UNPROVEN_TEXT}`, disposition: 'fired' };
                    return { fence: 'VERIFY_UNPROVEN', injected: true, disposition: 'fired' };
                }
                return { fence: 'VERIFY_UNPROVEN', injected: false, disposition: 'fired' };
            }
            return null;
        },
        noteToolCall(round, toolCalls) {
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
            for (const tc of toolCalls) {
                const { name, args } = parseToolCall(tc);
                // ★ TODO_INCOMPLETE 武装：记录本 run 的 todo_write 快照（进程内零 IO），final 时核对完成度。
                if (name === "todo_write") {
                    todosTouchedThisRun = true;
                    lastTodos = Array.isArray(args?.todos) ? args.todos : [];
                    continue;
                }
                if (name === "edit_file" || name === "write_file" || name === "create_file") {
                    const p = normPath(args?.path);
                    if (p) { editedPaths.add(p); readCounts.set(p, 0); nudgedReads.delete(p); }
                    continue;
                }
                if (name === "read_file") {
                    const p = normPath(args?.path);
                    if (!p) continue;
                    const n = (readCounts.get(p) ?? 0) + 1;
                    readCounts.set(p, n);
                    if (n >= READ_REPEAT_THRESHOLD && !nudgedReads.has(p)
                        && repeatNudges < REPEAT_NUDGE_MAX && !repeatRetrievalPending) {
                        nudgedReads.add(p);
                        repeatNudges++;
                        repeatRetrievalPending = { role: "system", content: `${REPEAT_FENCE}\n${REPEAT_READ_TEXT(p, n)}` };
                    }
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
                    if (n >= GREP_REPEAT_THRESHOLD && !nudgedGreps.has(key)
                        && repeatNudges < REPEAT_NUDGE_MAX && !repeatRetrievalPending) {
                        nudgedGreps.add(key);
                        repeatNudges++;
                        repeatRetrievalPending = { role: "system", content: `${REPEAT_FENCE}\n${REPEAT_GREP_TEXT(scope ? `${q}（${scope}）` : q, n)}` };
                    }
                    continue;
                }
            }
        },
        noteToolOutcome(name, args, ok) {
            // ★ 卡 C 进展复位（必须早于下方 VERIFY 的 off/!ok 早退——否则 VERIFY 关闭时复位永远走不到，
            //   barren 计数永不清零、熔断重新武装失败）：自家写工具 / 委派类成功回执 = 有实质进展，
            //   压缩计数与强提醒轮号清零（重新武装——下次再空转满两个窗口才再触发）。
            if (ok && PROGRESS_TOOLS.has(name)) { barrenCompactions = 0; barrenFirmRound = 0; }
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
                planRejectPending = { role: 'system', content: `${PLAN_REJECT_FENCE}\n${PLAN_REJECT_TEXT(planRejectCount)}` };
            }
        },
        planWriteRejections() {
            return planRejectCount;
        },
        noteCompaction() {
            // 卡 C：零进展区间内成功压缩计数 +1（达 BARREN_COMPACT_AT 时 pickNudge 发强提醒）。
            if (barrenActive) barrenCompactions++;
        },
        barrenForceDue(round) {
            // 卡 C：强提醒发出后 BARREN_FORCE_AFTER 轮仍无进展 → 强制交还。
            return barrenFirmRound > 0 && round - barrenFirmRound >= BARREN_FORCE_AFTER;
        },
    };
};
