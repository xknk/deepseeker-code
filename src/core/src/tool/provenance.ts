/**
 * @file tool/provenance.ts
 * @description P0-A provenance 追踪（评审修复批 2026-11-19）：记录「本回合是否消费过外部内容」。
 *
 *  外部内容 = 声明 externalContent 的工具的【成功输出】（web_fetch / web_search / run_command /
 *  run_in_background——网页、搜索结果、命令 stdout，均可能携带不可信的提示词注入文本）。
 *
 *  威胁模型（评审 §P0-A）：被注入的工具结果可诱导模型把外部文本经 memory_save 写进跨会话记忆，
 *  写入内容将进入之后所有会话的系统提示词（跨会话持久提示词注入）。provenance 命中后：
 *    - memory_save project 源 → 硬拒（随 git 扩散给所有克隆者，绝不允许外部来源触发）；
 *    - memory_save global 源 → 降权待确认（既有 allow 规则本次失效，强制人工过目一次）。
 *  消费方：toolExecution.runSecurityGates（provenanceGate 门）+ memory_save.execute（第二道硬拒）。
 *
 *  粒度：★ #28 卡 3（2026-12-31）：根会话级、主 run（一次用户输入的回合）生命周期——键统一取
 *  根会话号（__sub__ 子代理后缀剥掉，嵌套子会话同形），父标记子可见、子命中父可见（双向共享
 *  同一根键）；本回合内任何工具命中即 mark。宽松方向安全（宁多确认一次、不漏一次）。
 *  清理（opensFreshTurn）：只有「用户发来的新消息」才开新回合、才清标记——子 run（depth>0）不清；
 *  系统续跑（子代理完成唤醒 run，首条 user 消息以 ⟦DSC:AGENT-DONE⟧ 开头）不算新回合、不清
 *  （否则子代理跑过命令后唤醒父会话存记忆，门被唤醒悄悄洗掉）；用户发来的新消息照常清。
 */
const markedSessions = new Set<string>();

/** 标记集合容量上限（★ 终审 P2，2026-11-19）：长驻宿主下「跑过且不再用」的会话 ID 无清理钩子
 *  会永久驻留（每个只是一个短字符串，量级极小，但不是有界的）。取 500 后按插入顺序丢最旧——
 *  被丢的恰好是「最久没开新回合」的会话，而下一回合主 run 启动本就会 reset，语义无损。 */
const MARKED_SESSIONS_MAX = 500;

/** AGENT-DONE 唤醒哨兵前缀：与 agentWake.AGENT_DONE_SENTINEL 的前缀一致，由测试钉死防漂移。
 *  刻意用字面量而非 import agentWake——本模块保持零依赖叶子，防模块环。 */
const AGENT_DONE_PREFIX = "⟦DSC:AGENT-DONE⟧";

/** 根会话号：剥掉 __sub__ 子代理后缀（嵌套子会话 split 首段即最根）。 */
const rootKeyOf = (sessionId: string): string => sessionId.split("__sub__")[0];

/** 系统续跑判定：唤醒 run 的首条 user 消息以 ⟦DSC:AGENT-DONE⟧ 哨兵开头（子代理完成/后台任务回报）。 */
export const isSystemContinuation = (text: string): boolean =>
    !!text && text.startsWith(AGENT_DONE_PREFIX);

/** 该 run 是否开启新回合（只有用户发来的新消息才算）：子 run（depth>0）不算；空触发文本不算；
 *  AGENT-DONE 哨兵开头的系统续跑不算；其余（用户输入的普通消息）算。 */
export const opensFreshTurn = (depth: number, triggerText: string): boolean =>
    !(depth > 0 || !triggerText || isSystemContinuation(triggerText));

/** 清空某会话（按根会话号）的外部内容标记——runAgent 主 run 启动且 opensFreshTurn 为真时调用。 */
export const resetExternalContent = (sessionId: string): void => {
    if (sessionId) markedSessions.delete(rootKeyOf(sessionId));
};

/** 标记某会话本回合已消费外部内容（externalContent 声明工具成功执行后由执行层调用；
 *  子代理会话号按根键落账，父回合的 provenanceGate 门照常生效）。 */
export const markExternalContent = (sessionId: string): void => {
    if (!sessionId) return;
    const key = rootKeyOf(sessionId);
    if (!markedSessions.has(key)) {
        markedSessions.add(key);
        while (markedSessions.size > MARKED_SESSIONS_MAX) {
            const oldest = markedSessions.values().next().value;
            if (oldest === undefined) break;
            markedSessions.delete(oldest);
        }
    }
};

/** 查询某会话本回合是否消费过外部内容（provenanceGate 门与 memory_save 硬拒的判定源；
 *  按根会话号查——子代理会话与父回合共享同一标记）。 */
export const hasExternalContent = (sessionId?: string): boolean =>
    !!sessionId && markedSessions.has(rootKeyOf(sessionId));
