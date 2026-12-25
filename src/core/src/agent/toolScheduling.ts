/**
 * @file agent/toolScheduling.ts
 * @description 分波工具调度（async generator）。
 *  开启 parallelSafeTools 时，连续的 SAFE 只读工具并发执行（Promise.all）；写工具/ask/deny/后台/终结类/
 *  parseFailed/unknown 一律串行（= 现状，零回归）。
 *
 *  从 runAgent 工具执行段抽出。yield tool.start/tool.end/plan.proposed/plan.enterRequested；
 *  return ScheduleResult（completed/aborted/terminal）——final 永远由主循环 yield，本模块绝不 yield final。
 *  消费方用 `yield*` 委托本 generator，ScheduleResult（return value）自动带出（★ 评审修复 B5：
 *  原「须手动 .next() 迭代取 return value」的说法已过期——runAgent 主循环实为 `yield*` 委托，
 *  for-await 取不到 return value 的坑不存在于该形态），
 *  并对 ScheduleResult.kind 做穷尽 switch（漏 kind 即行为缺失）。
 *  异常不在此处理：上抛到主循环外层 catch(toolErr) 兜底 yield final（与原内联实现一致）。
 */
import type OpenAI from "openai";
import { AgentEvent } from "./type.ts";
import { agentT } from "./strings.ts";
import { processToolCall, ToolCallContext, ToolCallOutcome } from "./toolExecution.ts";
import { appendMessage, appendMessages } from "@/session/transcript.ts";
import { buildImageFollowUpParts } from "@/session/contentParts.ts";
import { estimateTokens } from "@/session/contextCore.ts";
import { appConfig } from "@/config/index.ts";
import { ToolSafetyLevel } from "@/tool/index.ts";
import { checkPermission } from "@/tool/permissions.ts";
import { getActiveWorkspaceRoot } from "@/tool/guard.ts";

/** 调度结果（判别联合）：
 *  - completed —— 本轮工具全部执行完，主循环继续下一轮推理；
 *  - aborted   —— 中途有工具被中止（signal.aborted），剩余已补占位，主循环 yield final(已中止) + return；
 *  - terminal  —— 命中终结类工具（exit/enter_plan_mode），主循环 yield final(terminalText) + return。
 *  ★ D5 四轮：degraded —— 本波落盘降级的组件名（去重）。工具结果/占位落盘失败此前完全静默（
 *    appendMessage/appendMessages 内层吞错只 warn，调度层拿不到），而工具结果丢失 = 上下文永久
 *    残缺（恢复时补占位、原始结果不可逆）。主循环消费后并入 run 级 degraded（receipt 用户可见）。 */
export type ScheduleResult =
    | { kind: 'completed'; degraded?: string[] }
    | { kind: 'aborted'; degraded?: string[] }
    | { kind: 'terminal'; terminalText: string; degraded?: string[] };

/**
 * P3-6 同轮重复 tool_call 去重（纯函数，供单测）：并行批内 name+arguments 完全一致（原始字符串逐字节
 * 相等，不做归一化——参数本就应由模型确定性生成）的调用只执行首个，其余复用首个的结果。
 * 同轮完全重复 = 模型抽风/循环前兆，重复执行纯浪费；SAFE 只读限定下复用无副作用歧义。
 * @returns plan 请求序全量（dupOf 指向首个同签名 tc，flush 时照发 start/end 防前端卡片滞留 running）；
 *          batch 去重后待执行的首个集合（保持请求序）。
 */
export const dedupeSameRoundCalls = (tcs: any[]): { batch: any[]; plan: Array<{ tc: any; dupOf?: any }> } => {
    const batch: any[] = [];
    const plan: Array<{ tc: any; dupOf?: any }> = [];
    const firstBySig = new Map<string, any>();
    for (const tc of tcs) {
        const sig = `${tc?.function?.name ?? ""}::${tc?.function?.arguments ?? ""}`;
        const first = firstBySig.get(sig);
        if (first) plan.push({ tc, dupOf: first });
        else { firstBySig.set(sig, tc); batch.push(tc); plan.push({ tc }); }
    }
    return { batch, plan };
};

// ==================== A 批：并行批批级上下文预算（方案 §1.2） ====================
/** 批级输出字符保底下限：窗口将满时仍给的预算（不把结果压成碎片——此场景压缩本就该触发，只止损）。 */
export const BATCH_MIN_CHARS = 12_000;
/** 批级预算占「距压缩阈值剩余窗口」的比例：0.5 打折，给 CHAR_PER_TOKEN 的系数误差留余量（R1）。 */
export const BATCH_WINDOW_SHARE = 0.5;
/** token→字符换算系数（1 token ≈ 4 字符）。
 *  ★ 方向说明（v1.1 修正）：本系数是「每 token 能装多少字符」的**乐观上界**，不是保守下界。
 *    - 代码 / JSON / 英文：实测 3–4 字符/token → 预算 2×剩余token 字符，实际注入 ≈ 剩余窗口的
 *      0.5–0.67 倍，**偏紧，安全**；
 *    - CJK 密集内容（中文注释/markdown/日志）：仅 1–1.5 字符/token → 同样字符数耗 2.7–4 倍 token，
 *      实际注入可达剩余窗口的 1.3–2 倍，**偏松，是危险侧**。
 *    故本预算**不是硬保证**，必须靠 fill 缩放（scaleTruncBudget）叠加兜底，并用 tool.batch.budget
 *    埋点（§1.4-6）以真实分布校准本系数。read_file 主输出是代码/路径（代码场景成立），但 command 类
 *    工具的中文日志会落在偏松侧。
 *  ★ 首次挖样（2026-10-27，trace 全量检索）：真实工具结果（代码/路径/中文日志混合）密度
 *    2.67–3.55 chars/token（聚合 2.90，n=4 可用批）——落在偏松侧预期内。远低于 §1.4-6 的
 *    ≥50 批门槛，**不足以校准**，维持 4 不动；继续随使用量累积，达标后再回调。
 *  ★ 二次挖样（2026-12-25，trace 全量检索）：n=494 批（≥50 门槛达标）——密度 mean 2.77 /
 *    P50 2.87 / P90 3.34 chars/token，分布与首挖吻合（真实主场景=代码/路径占主导）。
 *    §1.4-6 判据「P90 < 2 才下调」不触发 → 维持 4 不动，校准挂账就此闭环；
 *    复挖条件：内容形态显著变化（如中文日志类工具结果占比大增）再重挖。 */
export const CHAR_PER_TOKEN = 4;

/**
 * A 批批级预算（纯函数，供单测）：占「距压缩阈值的剩余窗口」的一半，最低 BATCH_MIN_CHARS，
 * 按去重后的执行数分摊。仅并行批且批内工具数 ≥ 2 时由调度层调用；单工具 / 串行路径不设
 * （batchBudgetChars=undefined），截断行为与改前逐字节一致（R2）。
 * 目标边界（勿读成保证）：降频非消灭——CJK 密集批内容仍可能越阈，由 ensureFitsWindow / 超长降级兜底。
 */
export const computeBatchBudget = (
    modelWindow: number,
    compactRatio: number,
    contextTokensEst: number | undefined,
    batchSize: number,
): { batchCapChars: number; perToolCapChars: number } => {
    const budgetTokensLeft = Math.max(0, modelWindow * compactRatio - (contextTokensEst ?? 0));
    const batchCapChars = Math.max(BATCH_MIN_CHARS, Math.floor(budgetTokensLeft * CHAR_PER_TOKEN * BATCH_WINDOW_SHARE));
    return { batchCapChars, perToolCapChars: Math.floor(batchCapChars / batchSize) };
};

/**
 * 分波调度工具调用。yield 工具流程事件，return ScheduleResult。
 * @param assistantMessage 本轮推理产出的 assistant 消息（含 tool_calls）
 * @param message          会话消息数组（原地 push tool result，供下一轮推理）
 * @param ctx              工具调用上下文（复用 ToolCallContext：既是调度依赖也是 processToolCall 入参；
 *                         逐字段比对避免漏传 onUIEvent/requestApproval/requestQuestion/permissionMode，
 *                         subagent 透传给子 agent toolCtx，漏传则审批死锁）
 */
export const scheduleToolCalls = async function* (
    assistantMessage: any,
    message: OpenAI.Chat.ChatCompletionMessageParam[],
    ctx: ToolCallContext,
): AsyncGenerator<AgentEvent, ScheduleResult> {
    const { sessionId, signal, rawTools } = ctx;
    let abortedDuringTools = false;
    // ★ D5 四轮：本波落盘降级收集器。调度层共 6 个落盘点（终结补占位/中止补占位/并行批/终结工具/
    //   串行工具/图片跟随），此前全部丢弃 appendMessage(s) 返回值。经 ScheduleResult.degraded 回传主循环。
    const degraded: string[] = [];
    const markDegraded = (name: string): void => { if (!degraded.includes(name)) degraded.push(name); };
    const noteWrite = (ok: boolean, name: string): void => { if (!ok) markDegraded(name); };
    /** 逐个返回点附带的 degraded 字段（空集省略，保持既有返回形状不变） */
    const degradedField = (): { degraded?: string[] } => degraded.length > 0 ? { degraded: [...degraded] } : {};
    // ★ read_image 图像收集：本波全部工具 flush 完后统一注入一条 user 附件消息。不能在工具 result
    //   flush 时立刻插——OpenAI 兼容端点要求 tool 结果紧随 assistant(tool_calls)，中间夹 user 消息会 400；
    //   注入点必须在 while 循环外（所有 tool 消息落定之后）。
    const pendingImages: NonNullable<ToolCallOutcome['imageAttachments']> = [];
    // ★ 终结类工具（声明 terminal：plan_enter/plan_exit/generic）拦截返回前，为本条 assistant 消息中【其后】的并行 tool_call
    //   补占位 tool result，避免留下孤儿 tool_call_id——否则会话恢复重建上下文时 API 因配对缺失返回 400。
    //   （修复前依赖「终结工具必单独调用/排在末位」这一模型未保证的前提。）
    const fillRestPlaceholders = async (fromIdx: number) => {
        const tcs = assistantMessage.tool_calls!;
        for (let j = fromIdx + 1; j < tcs.length; j++) {
            const ph = agentT().skippedAfterTerminal;
            message.push({ role: 'tool', tool_call_id: tcs[j].id, content: ph });
            noteWrite(await appendMessage({ sessionId, role: 'tool', tool_call_id: tcs[j].id, content: ph }), 'appendMessage(placeholder)');
        }
    };
    // ★ P0-1 分波调度：开启 parallelSafeTools 时，连续的 SAFE 只读工具并发执行（Promise.all）；
    //   写工具 / ask / deny / 后台 / 终结类 / parseFailed / unknown 一律串行（= 现状，零回归）。
    //   屏障：写工具走串行（其前并发批次已 await 完成 → undo 备份读到未改原文件）；appendMessage 始终
    //   串行 flush（JSONL append 非并发安全）；tool.end / message.push 按请求序，使模型行为确定。
    const parallelSafeToolsEnabled = appConfig.parallelSafeTools;
    const parseTc = (tc: any): { name: string; args: any; parseFailed: boolean } => {
        if (tc.type !== 'function') return { name: "", args: {}, parseFailed: true };
        let args: any = {}; let parseFailed = false;
        try { args = JSON.parse(tc.function.arguments || "{}"); } catch { parseFailed = true; }
        return { name: tc.function.name, args, parseFailed };
    };
    const canParallelize = (name: string, args: any, parseFailed: boolean): boolean => {
        if (!parallelSafeToolsEnabled || parseFailed || signal?.aborted) return false;
        const matched = rawTools.find((t: any) => t.function.name === name);
        if (!matched) return false;
        // ★ P1-6 声明化：终结类（terminal 声明，调用即终结本轮）与显式 parallelizable:false（如 ask_question
        //   阻塞等用户作答，并发会乱序）强制串行——原 exit/enter_plan_mode/ask_question 按名名单退役，改读声明。
        if (matched.function.terminal) return false;
        if (matched.function.parallelizable === false) return false;
        // ★ #8a 声明化：写工具（声明 triggersUndo）强制串行——屏障保证 undo 备份读到未改原文件
        //   （原 isUndoTrigger/MUTATION_TOOLS 名单退役，改读声明）
        if (matched.function.triggersUndo) return false;
        if (matched.function.safetyLevel !== ToolSafetyLevel.SAFE) return false;
        if (matched.function.isSync === false) return false;
        try {
            // ★ I-4 第四批：尾参传 sessionId——会话桶 ask/deny 与全局规则同口径参与并行化判定
            // ★ 评审修复 A3：尾参传工作区根（与 toolExecution 的 toolCtx.cwd 同源 getActiveWorkspaceRoot）
            //   ——路径型 allow 规则按归一化相对路径匹配，deny/ask 归一化覆盖 .. 变体
            const perm = checkPermission(name, args, matched.function.primaryArg, sessionId, getActiveWorkspaceRoot());
            if (perm === 'ask' || perm === 'deny') return false;
        } catch { return false; }
        return true;
    };
    const tcs = assistantMessage.tool_calls!;
    let idx = 0;
    while (idx < tcs.length) {
        // 上一工具已中止 → 剩余全部补占位并退出（终结类不受影响：其 processToolCall 终结判定先于 abort）
        if (abortedDuringTools) {
            for (let j = idx; j < tcs.length; j++) {
                const ph = agentT().abortedNotExecuted;
                message.push({ role: 'tool', tool_call_id: tcs[j].id, content: ph });
                noteWrite(await appendMessage({ sessionId, role: 'tool', tool_call_id: tcs[j].id, content: ph }), 'appendMessage(placeholder)');
            }
            break;
        }
        const tc = tcs[idx];
        const { name: pname, args: pargs, parseFailed: pparseFailed } = parseTc(tc);
        if (canParallelize(pname, pargs, pparseFailed)) {
            // 收集连续可并发段 + P3-6 同轮重复去重（name+arguments 逐字节一致只执行首个，flush 仍按请求序）
            const seg: any[] = [];
            while (idx < tcs.length) {
                const btc = tcs[idx];
                const bp = parseTc(btc);
                if (!canParallelize(bp.name, bp.args, bp.parseFailed)) break;
                seg.push(btc);
                idx++;
            }
            const { batch, plan } = dedupeSameRoundCalls(seg);
            // 先发所有 tool.start（请求序，重复项照发——前端按 toolCallId 开卡片，缺 end 会滞留 running）
            for (const p of plan) {
                const bp = parseTc(p.tc);
                yield { type: 'tool.start', toolCallId: p.tc.id, toolName: bp.name, args: bp.args };
            }
            // ★ A 批批级预算：仅并行批且去重后批内工具数 ≥ 2 时启用（§1.2）——单工具 / 串行路径不设
            //   （undefined），截断行为与改前逐字节一致（R2 硬约束）。
            const budget = batch.length >= 2
                ? computeBatchBudget(ctx.modelWindow, ctx.compactRatio, ctx.contextTokensEst, batch.length)
                : undefined;
            // 校准埋点基线（§1.4-6）：批前原始 estimateTokens（密度=Δtoken/Δchar 须用未乘 calibRatio 的
            // 原始口径；contextTokensEst 已校准，只用于预算计算）。仅批级预算启用时多扫这一次。
            const tokensBefore = budget ? estimateTokens(message) : 0;
            // ★ R4：并发批共享同一个 ctx——浅拷贝下发批级预算，禁止改原对象。
            const batchCtx: ToolCallContext = budget ? { ...ctx, batchBudgetChars: budget.perToolCapChars } : ctx;
            // 并发执行（仅去重后的首个集合）
            const outcomes = await Promise.all(batch.map((btc) => processToolCall(btc, batchCtx)));
            const outcomeByTc = new Map<any, ToolCallOutcome>();
            batch.forEach((btc, i) => outcomeByTc.set(btc, outcomes[i]));
            // 串行 flush（请求序；重复项复用首个结果并前缀标注，不重复执行）。P2-2：transcript 攒批一次落盘
            //   （open 一次多写，省 Windows/杀软下逐条 open 成本）；message.push 仍逐条按请求序，语义不变。
            const batchEntries: any[] = [];
            const dupSeq = new Map<any, number>(); // 首个 tc → 已复用次数（标注 #N 用）
            for (const p of plan) {
                let oc: ToolCallOutcome;
                if (p.dupOf) {
                    const firstOc = outcomeByTc.get(p.dupOf)!;
                    const n = (dupSeq.get(p.dupOf) ?? 1) + 1;
                    dupSeq.set(p.dupOf, n);
                    const note = agentT().repeatReuseNote(n);
                    oc = { ...firstOc, toolCallId: p.tc.id, resultForModel: note + firstOc.resultForModel, resultForUser: note + firstOc.resultForUser, imageAttachments: undefined };
                } else {
                    oc = outcomeByTc.get(p.tc)!;
                }
                yield { type: 'tool.end', toolCallId: oc.toolCallId, toolName: oc.calledName, result: oc.resultForUser, ok: oc.ok };
                message.push({ role: 'tool', tool_call_id: oc.toolCallId, content: oc.resultForModel });
                batchEntries.push({ sessionId, role: 'tool', tool_call_id: oc.toolCallId, content: oc.resultForModel });
                if (oc.imageAttachments?.length) pendingImages.push(...oc.imageAttachments);
                if (oc.aborted) abortedDuringTools = true;
            }
            const batchWrite = await appendMessages(sessionId, batchEntries);
            if (batchWrite.failed > 0) markDegraded('appendMessages(tool-results)'); // ★ D5 四轮：批内失败如实上报
            // ★ A 批校准埋点（§1.4-6）：真实「字符→token」密度分布的唯一数据源——§9 据此反算密度校准
            //   CHAR_PER_TOKEN / BATCH_WINDOW_SHARE（样本 ≥50 批；无此闭环系数只是拍脑袋常数）。
            //   各工具实际注入字符数 = 截断后 resultForModel.length（去重首集合口径，重复项复用不计）。
            //   旁路埋点：自身异常绝不击垮调度。
            if (budget) {
                try {
                    const tokensAfter = estimateTokens(message);
                    ctx.events({
                        sessionId,
                        eventType: 'tool.batch.budget',
                        metadata: {
                            depth: ctx.depth, decisionSource: ctx.llmDecisionSource, ok: true,
                            durationMs: performance.now() - ctx.startTime, round: ctx.round,
                            batchSize: batch.length,
                            batchCapChars: budget.batchCapChars,
                            perToolCapChars: budget.perToolCapChars,
                        },
                        payload: {
                            output: JSON.stringify({
                                injectedChars: batch.map((btc) => outcomeByTc.get(btc)?.resultForModel.length ?? 0),
                                tokensBefore, tokensAfter, tokensDelta: tokensAfter - tokensBefore,
                            }),
                        },
                    });
                } catch { /* 埋点失败不影响调度 */ }
            }
        } else {
            // 串行分支（屏障工具 / 开关关 / 终结类 / 后台 / parseFailed / unknown / ask / deny）
            yield { type: 'tool.start', toolCallId: tc.id, toolName: pname, args: pargs };
            const oc = await processToolCall(tc, ctx);
            if (oc.terminal) {
                // 终结类：push 本条 result + 补其后占位 + yield tool.end + yield plan.* + return terminal
                message.push({ role: 'tool', tool_call_id: oc.toolCallId, content: oc.resultForModel });
                noteWrite(await appendMessage({ sessionId, role: 'tool', tool_call_id: oc.toolCallId, content: oc.resultForModel }), 'appendMessage(tool-result)');
                await fillRestPlaceholders(idx);
                // ★ 补 tool.end：终结类上方已 yield tool.start，但原逻辑直接跳 plan.*/final 未 yield tool.end，
                //   导致 CLI 的 ToolCard 永远停在「运行中…」（status 恒 running、滞留动态区），表现为 enter_plan_mode 卡死。
                //   工具实际已成功完成（用户已看到方案/进入请求），补发 tool.end 让前端把卡片标记 done 并移出动态区。
                yield { type: 'tool.end', toolCallId: oc.toolCallId, toolName: oc.calledName, result: oc.resultForUser, ok: oc.ok };
                if (oc.terminal.kind === 'exit_plan_mode') {
                    yield { type: 'plan.proposed', plan: oc.terminal.plan || '' };
                    return { kind: 'terminal', terminalText: oc.terminal.plan || oc.resultForUser, ...degradedField() };
                } else if (oc.terminal.kind === 'enter_plan_mode') {
                    yield { type: 'plan.enterRequested', reason: oc.terminal.reason || '' };
                    return { kind: 'terminal', terminalText: oc.terminal.reason ? agentT().planEnterTerminal(oc.terminal.reason) : oc.resultForUser, ...degradedField() };
                } else {
                    // ★ P1-6 generic 终结（terminal:true 声明）：结果只给用户，不再回喂模型续推（本轮到此为止）
                    return { kind: 'terminal', terminalText: oc.resultForUser, ...degradedField() };
                }
            }
            yield { type: 'tool.end', toolCallId: oc.toolCallId, toolName: oc.calledName, result: oc.resultForUser, ok: oc.ok };
            message.push({ role: 'tool', tool_call_id: oc.toolCallId, content: oc.resultForModel });
            noteWrite(await appendMessage({ sessionId, role: 'tool', tool_call_id: oc.toolCallId, content: oc.resultForModel }), 'appendMessage(tool-result)');
            if (oc.imageAttachments?.length) pendingImages.push(...oc.imageAttachments);
            if (oc.aborted) abortedDuringTools = true;
            idx++;
        }
    }
    // ★ read_image 跟随消息注入：本波工具全部落定后追加（含落盘 transcript，跨 run/压缩/重建视图全兼容——
    //   vision 关闸折叠、衰减折叠、按张计价等既有闸门按 parts 数组通用处理）。中止时跳过（主循环即将收尾）。
    if (!abortedDuringTools && pendingImages.length > 0) {
        const parts = buildImageFollowUpParts(pendingImages) as any;
            message.push({ role: 'user', content: parts });
            noteWrite(await appendMessage({ sessionId, role: 'user', content: parts }), 'appendMessage(image-followup)');
        }
        // 主动停止：剩余已补占位，主循环据此 yield final(已中止)；否则本轮完成，继续下一轮推理
        if (abortedDuringTools) return { kind: 'aborted', ...degradedField() };
        return { kind: 'completed', ...degradedField() };
};
