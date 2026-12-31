/**
 * @file vscode/src/host.ts
 * @description VS Code 插件侧宿主：复用 core 的 handleUnifiedChat 驱动 runAgent，
 *  把事件流转发给 webview（sink），并把 webview 的审批/提问/方案决策接回 core。
 *
 *  编排逻辑与 cli/src/useChatState.ts 一一对应（非 React 版）：
 *  - 审批：走 core 为异步 UI 宿主设计的 createWebRequestApproval（发 approval_request 事件
 *    给前端）→ 前端点按钮 → resolveUserApprovalLock 解锁（approvalGate 模块级锁表，同实例生效）。
 *  - 提问（ask_question）：host 用 promise-map 挂起，前端回传选项后 resolve。
 *  - 计划两阶段：plan.proposed 存方案 → runOnce 返回后弹方案条 → accept 后带最终方案重跑实现轮。
 */
import { handleUnifiedChat, type HostOptions } from "@/serve/chatProcessing.ts";
import { setDefaultLocale } from "@/common/locale.ts";   // ★ #15 屏显串双语（2026-12-03）
import type { InboundImageAttachment } from "@/channels/unifiedMessage.ts";
import { msgText, imageUrlsOf } from "@/session/contentParts.ts";
import { pushSessionInbox } from "@/agent/inbox.ts";
import { registerWakeDriver, AGENT_DONE_SENTINEL } from "@/agent/agentWake.ts";
import { ShadowWatchdog, shadowEnabled } from "@/agent/shadowWatchdog.ts";
import { runBashDirect, formatBashEntry, recordBashEntry } from "@/commands/bashDirect.ts";
import { getActiveWorkspaceRoot } from "@/tool/guard.ts";
import { planFilePath } from "@/agent/planMode.ts";   // ★ 卡 4（2026-12-30）：自动模式提示里的方案文件路径（core 单一实现）
import { getOrCreateSessionId, readStore, renameSession as persistRenameSession, deleteSession as persistDeleteSession, setSessionArchived as persistSetSessionArchived, setSessionStarred as persistSetSessionStarred, listSessionIndex, countSessionMessages, sessionExists, getTranscriptPath, type SessionIndexItem } from "@/session/store.ts";
import { clearSessionPermissionRules } from "@/tool/permissions.ts";
import { readTranscriptLines, isEventLine } from "@/session/transcript.ts";
import { conversationToMarkdown, suggestExportFileName } from "@/session/exportMarkdown.ts";
import { forkSession, listForkAnchors as deriveForkAnchors, type ForkAnchor } from "@/session/fork.ts";
import { recordCheckpoint, listCheckpoints as listCheckpointsCore, rewindToCheckpoint as rewindToCheckpointCore, collectRewindFiles, restoreFilesForRewind, checkpointIdByUserLine, type Checkpoint, type RewindFilePlan } from "@/session/rewind.ts";
import { compactSessionNow } from "@/agent/truncate.ts";
import { createWebRequestApproval } from "@/host/webHost.ts";
import { resolveUserApprovalLock } from "@/tool/approvalGate.ts";
import type { ApprovalDecision, ApprovalOutcome, QuestionRequest, QuestionAnswer, IdeActionRequest, IdeActionResult } from "@/host/type.ts";
import { MODEL_THINKING_ENABLED, MODEL_REASONING_EFFORT } from "@/llm/createModel.ts";
import type { ThinkingLevel } from "@/agent/type.ts";
import { makeT } from "./i18n";
import { appendSelectionBlock, parseSelectionBlock, withLabel, type EditorSelectionRef } from "./selection.ts";
import * as fs from "fs";
import * as path from "path";

/** UI 回调（由 panel 实现：转发到 webview）。 */
export interface ChatHostCallbacks {
  /** 事件转发：AgentEvent + UIEvent（text.delta / tool.start / plan.proposed / approval_request …）。 */
  sink: (evt: Record<string, unknown>) => void;
  /** busy 变化（生成中/空闲），驱动状态条与发送按钮。 */
  onBusy: (busy: boolean) => void;
  /** 结构化提问（ask_question 工具）→ UI 弹选项。 */
  onQuestion: (req: QuestionRequest) => void;
  /** IDE 桥（ide_* 三工具）→ 执行打开文件/读诊断/跑任务并回传结构化结果（extension 注入，vscode API 集中在 ideBridge）。 */
  onIdeAction: (req: IdeActionRequest) => Promise<IdeActionResult>;
  /** 计划方案待审批 → UI 弹方案条。 */
  onPlan: (plan: string) => void;
  /** 会话重置（新会话/切换历史）→ UI 清屏。 */
  onSessionReset: () => void;
  /** 持久化活动会话 id（workspaceState）：重载后恢复，杜绝重载新建碎片 session。 */
  getPersistedSessionId?: () => string | undefined;
  setPersistedSessionId?: (id: string | null) => void;
  /** 引擎就绪闸门：extension 后台跑 initEngine（MCP/skills/commands），首次提交前等待注入完成。
   *  缺省立即返回（引擎同步初始化的旧形态/测试场景）。 */
  waitEngineReady?: () => Promise<void>;
}

/** 计划审批决策（与 CLI PlanResolution 同构）。 */
export type PlanResolution =
  | { action: "accept"; plan?: string; autoExecute?: boolean }
  | { action: "reject" };

/** 自动执行审批钩子：全部 allow-once 放行（安全边界仍由 core 的 deny 规则/环境断言兜底）。 */
const autoRequestApproval = async (): Promise<ApprovalDecision> => "allow-once";

/** 模型自主进入计划模式后，重跑计划阶段发给模型的引导语（用户原文已入 transcript）。
 *  ★ 卡 1（2026-12-30 计划模式对齐 Claude Code）：入口句改口径——调研以「够出方案」为准，不再要求把一切查实：
 *  旧「方案必须自足」（12-29 加）把模型往逐项查实推，是调研爬行（66/46/81 轮）的推手之一；现在交接保留会把
 *  方案点了名的文件原文带进实现阶段，实现阶段自己会按需读（各模型首写第 2～4 轮）。新句要求：做什么 / 文件清单
 *  （带目录路径）/ 已查实的关键事实 / 取舍与风险 / 需要用户决定的问题（单独列一节、每条带建议——卡 4 自动模式
 *  按建议继续）；没查实的细节列「待确认」不去核实，影响做法的用 ask_question 问用户。
 *  与 src/cli/src/useChatState.ts 同名常量逐字相同（core 测试钉住）。 */
const ENTER_PLAN_RESEARCH_PROMPT = "（已进入计划模式。请以只读方式完成调研，然后调用 exit_plan_mode 提交完整实现方案。）\n\n"
  + "目标是尽快给用户一份可以拍板的方案，不是把一切查实；方案边查边写进方案文件。方案必须有：做什么；新建或修改哪些文件（写出带目录的路径）；已查实的关键事实（接口的请求/响应字段名与类型、表格的行列结构这类，直接写）；取舍与风险；"
  + "需要用户决定的问题（单独列一节，每条写出你的建议——没人回答时按建议继续）。不必写实现级细节：要参照的既有代码写出带目录的路径即可，原文会带进实现阶段；没查实的细节不要去核实——列进「待确认」，会影响做法的先用 ask_question 问用户。"
  + "不要把新文件的完整实现代码写进方案，全文控制在 5000 字以内。调研完成的判据是方案文件每一节都非空：边查边写，查完一部分就写进方案文件一部分，不要攒到最后一起写；任务书/规格已给行号的改动点，读点名行段即算查实，不展开读全文、不读未点名文件。";

const tryParseArgs = (raw: unknown): unknown => {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
};

// —— 会话消息数缓存（历史列表懒加载明细）：key=sessionId，stamp=transcript 的 size + mtime ——
//   消息数必须读完整 transcript 逐行数；列表每次打开都会为可见行重新请求，有缓存时「反复开列表」
//   只在会话真有新消息（文件变化）时才重读全文。
const messageCountCache = new Map<string, { stamp: string; messageCount: number }>();
/** 缓存条数上限：会话数天然有界，上限只防长驻进程异常增长，超出整体清空（下次打开列表重数）。 */
const MESSAGE_COUNT_CACHE_MAX = 5000;
/** 消息数批量读取的并发度（与 listSessionIndex 的 16 路同量级：磁盘并发读、不抢主线程）。 */
const MESSAGE_COUNT_CONCURRENCY = 8;
const transcriptStamp = async (sessionId: string): Promise<string> => {
  try {
    const st = await fs.promises.stat(getTranscriptPath(sessionId));
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return ""; // 无 transcript（空会话 / 非法 id）：计数恒 0，照常走一次读取后缓存
  }
};

/**
 * 轻量历史回放：把 transcript messages 转成 UI 行事件（type:"row" / type:"rowUpdate"）。
 * 与 cli/src/replay.ts 的 buildReplayRows 语义一致，但直接以事件流形式送出。
 * t（宿主侧文案查表）：附件名兜底等用户可见文本按当前 locale 出。
 * cpByLine（行 id → 检查点 id，checkpointIdByUserLine 产物）：user 行贴 cpId，供逐消息 ↺ 撤回。
 */
function emitReplay(msgs: Array<Record<string, unknown>>, sink: (evt: Record<string, unknown>) => void, t: (key: string) => any, cpByLine?: Map<string, string>): void {
  const pending = new Map<string, string>(); // toolCallId -> row key
  let seq = 0;
  const nextKey = () => `replay-${++seq}`;
  for (const m of msgs) {
    const role = m?.role;
    if (role === "user") {
      // ★ 多模态：贴图轮 content 是 parts 数组——文本视图照常展示，image part 抽为缩略图（dataURL，CSP 已放行）
      const rawText = msgText(m.content);
      // ★ 选区注入回放反解：标签块还原为用户原文，选区以 sel 字段走折叠块（与实时行同构）；
      //   非注入消息原样通过（parseSelectionBlock 对普通消息返回 null）
      const parsed = parseSelectionBlock(rawText);
      const text = parsed ? parsed.text : rawText;
      const urls = imageUrlsOf(m.content);
      const attachments = urls.map((url, i) => ({ name: urls.length > 1 ? t("imgFallbackName")(i) : t("imgFallbackNameSingle"), dataUrl: url }));
      if (text.trim() || attachments.length) {
        const cpId = cpByLine?.get(String(m.id ?? ""));
        sink({
          type: "row",
          kind: "user",
          text,
          attachments,
          key: nextKey(),
          ...(parsed ? { sel: withLabel(parsed.sel) } : {}),
          ...(m.ts ? { ts: String(m.ts) } : {}),
          ...(cpId ? { cpId } : {}),
        });
      }
    } else if (role === "assistant") {
      if (typeof m.reasoning_content === "string" && m.reasoning_content.trim()) {
        sink({ type: "row", kind: "thinking", text: m.reasoning_content, expanded: false, key: nextKey() });
      }
      if (typeof m.content === "string" && m.content.trim()) {
        sink({ type: "row", kind: "assistant", text: m.content, key: nextKey() });
      }
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls as Array<Record<string, unknown>>) {
          const tcId = typeof tc?.id === "string" ? tc.id : "";
          const key = nextKey();
          sink({
            type: "row",
            kind: "tool",
            toolName: (tc?.function as Record<string, unknown>)?.name ?? "(tool)",
            args: tryParseArgs((tc?.function as Record<string, unknown>)?.arguments),
            status: "running",
            key,
          });
          if (tcId) pending.set(tcId, key);
        }
      }
    } else if (role === "tool") {
      const tcId = typeof m?.tool_call_id === "string" ? m.tool_call_id : "";
      const key = tcId ? pending.get(tcId) : undefined;
      if (key) {
        sink({
          type: "rowUpdate",
          key,
          patch: { result: typeof m?.content === "string" ? m.content : "", ok: true, status: "done" },
        });
        pending.delete(tcId);
      }
    }
  }
  for (const key of pending.values()) {
    sink({ type: "rowUpdate", key, patch: { result: "", ok: false, status: "done" } });
  }
}

/** VS Code 插件宿主：一次会话（可续接/切换历史），复用 core 引擎。 */
export class ChatHost {
  sessionId: string | null = null;

  /** 回放代次：每次 loadSession / newSession 自增。读盘 await 期间若被新会话接手，本次回放结果
   *  整个作废（不发 replayStart / 行 / replayDone）——否则两条回放的缓冲会交叉，A 的 replayDone
   *  还会去 finish B 的半截缓冲（快连点两个会话 / 回放中途按新会话可复现）。 */
  private replaySeq = 0;

  private planMode = false;
  private autoMode = false;
  private model = "";
  /** 计划期模型覆盖（/plan-model，CC 多模型对齐方案 A，2026-12-18）。""=未设（跟随会话模型）。
   *  仅 planMode=true 的 run 经 runOnce 透传 opts.planModel 生效，优先级 命令层 > env 层。 */
  private planModel = "";
  private thinkingLevel: ThinkingLevel =
    !MODEL_THINKING_ENABLED ? "off" : MODEL_REASONING_EFFORT === "max" ? "max" : "high";
  private locale: "zh" | "en" = "zh";
  /** 宿主侧文案查表（i18n.ts）：闭包按访问时 this.locale 分发，/lang 切换后即时生效。 */
  private t = makeT(() => this.locale);
  private outputStyle: string | undefined = undefined;
  /** 本主 run 花费预算上限（元，成本信任链第二环 E1，/budget 设置）。undefined=不限。 */
  private budgetYuan: number | undefined = undefined;
  /** 最近一次完成 run 的花费（元，run.receipt 经 sink 记账，/budget 查看用；无价 run 为 undefined）。 */
  private lastRunCostYuan: number | undefined = undefined;

  private currentAc: AbortController | null = null;
  private busy = false;
  // ★ inbox steering：busy 期间已排队、尚未在回合边界送达的补充输入条数（送达/收尾时递减，驱动提示）。
  private queuedUnclaimed = 0;
  private proposedPlan: string | null = null;
  private enterPlanReason: string | null = null;
  private pendingQuestion: { resolve: (a: QuestionAnswer) => void } | null = null;
  private pendingPlan: { resolve: (r: PlanResolution) => void } | null = null;
  // ★ 挂起交互暂存（panel 重建后重广播，杜绝关 tab 后审批/提问/方案死锁与丢失）：
  //   「挂起」= 对应 pending resolve 仍存在（用户尚未决策）；resolve 时清空，避免重播已解决的历史交互。
  private lastApprovalEvt: Record<string, unknown> | null = null;
  private lastQuestionReq: QuestionRequest | null = null;
  private lastPlanText: string | null = null;

  // —— 文件修改快照（「打开左右对比」用）——
  // edit_file/create_file/write_file 开跑前的盘上旧内容（toolCallId → {path, old}）。
  // ★ 不依赖 git：修改前内容 = 工具执行前本类快照；快照同步读（readFileSync）保证先于工具写盘完成。
  //   限当前工作区内、单文件 ≤8MB、最多留 50 条（长会话防无限增长）。仅存活于本 host 实例，
  //   历史会话回放/窗口重载后无快照——webview 按标记隐藏按钮，聊天内嵌 diff 仍可用（走 args）。
  private diffSnapshots = new Map<string, { path: string; old: string }>();

  // —— 交互空转影子看门狗（二期·影子先行）：只写 watchdog-shadow.jsonl，零干预零 API 成本 ——
  // 生命周期 = run 生命周期（runOnce 创建 start、finally stop）；审批/提问挂起 setPaused 豁免。
  private shadow: ShadowWatchdog | null = null;

  constructor(private callbacks: ChatHostCallbacks) {
    // ★ 重载恢复：从 workspaceState 取回上次活动会话 id，避免重载后新建碎片 session；
    //   会话回放改由 replayCurrentSession 在 webview ready 时统一驱动（sessionId 非空即重放）。
    const persisted = callbacks.getPersistedSessionId?.();
    if (persisted) this.sessionId = persisted;
  }

  get isBusy(): boolean {
    return this.busy;
  }
  get currentPlanMode(): boolean {
    return this.planMode;
  }
  get currentAutoMode(): boolean {
    return this.autoMode;
  }
  /** 活动会话 id（extension 的 /usage /debug 等观测命令读 trace 用）。 */
  get activeSessionId(): string | null {
    return this.sessionId;
  }
  /** 当前 UI 语言（extension 状态快照下发 webview / 宿主侧文案 t() 同源）。 */
  get currentLocale(): "zh" | "en" {
    return this.locale;
  }

  /** 事件 sink：先截获 plan 两阶段所需信号 + 挂起交互（approval/question/plan）暂存，再原样转发给 UI。
   *  暂存的挂起交互供 collectPendingUI 在 panel 重建后重广播，杜绝关 tab 后审批死锁。 */
  private sink = (evt: Record<string, unknown>): void => {
    const type = evt?.type as string;
    // ★ 文件修改快照：必须在工具写盘之前读（tool.start 先于 execute 下发）。
    //   同步读保证此刻完成——异步 readFile 与工具自身的读写存在竞态，读到的可能是改后内容。
    //   ready 事件压后到 tool.start 转发之后再发：webview 需先登记 toolCallId→行，才能亮出按钮。
    let diffReadyEvt: Record<string, unknown> | null = null;
    if (type === "tool.start") {
      diffReadyEvt = this.captureDiffSnapshot(evt);
    }
    if (type === "plan.proposed") {
      this.proposedPlan = (evt.plan as string) ?? "";
      this.lastPlanText = this.proposedPlan;
    } else if (type === "plan.enterRequested") {
      this.enterPlanReason = (evt.reason as string) ?? "";
    } else if (type === "approval_request") {
      this.lastApprovalEvt = { ...evt };
      this.shadow?.setPaused(true); // 审批挂起期豁免判定（交互端静默常态，影子方案 §7）
    } else if (type === "run.receipt") {
      // ★ 结算单记账（成本信任链第二环）：最近完成 run 的花费供 /budget 查看「上个 run 已花」。
      //   token 花费 + 辅助模型花费（P0-2：压缩摘要+风险分类器）并入——预算口径与 runAgent 预算累计器一致（并账）。
      const cost = typeof evt.costYuan === "number" ? evt.costYuan : null;
      const aux = typeof evt.auxCostYuan === "number" ? evt.auxCostYuan : 0;
      this.lastRunCostYuan = cost != null ? cost + aux : (aux > 0 ? aux : undefined);
    } else if (type === "inbox.claimed") {
      // ★ inbox steering：排队文本已在 submit 时渲染过 user 行，此处仅转成 info 提示送达
      //   （勿重复渲染文本；webview 无此事件 case，转换后转发保持零新协议感知）。
      const n = Array.isArray(evt.texts) ? (evt.texts as string[]).length : 0;
      if (n > 0) {
        this.queuedUnclaimed = Math.max(0, this.queuedUnclaimed - n);
        this.callbacks.sink({ type: "info", text: this.t("inboxDelivered")(n) });
      }
      return;
    }
    this.callbacks.sink(evt);
    if (diffReadyEvt) this.callbacks.sink(diffReadyEvt);
    this.shadow?.feed(evt); // 影子看门狗：只认五类白名单事件，其余（含挂起交互）静默忽略
  };

  private takeProposedPlan(): string | null {
    const p = this.proposedPlan;
    this.proposedPlan = null;
    return p;
  }

  private takeEnterPlanRequest(): string | null {
    const r = this.enterPlanReason;
    this.enterPlanReason = null;
    return r;
  }

  /** tool.start 拦截：文件修改类工具开跑前同步快照盘上旧内容，返回待发的 fileDiff.ready 事件
   *  （由 sink 在 tool.start 转发后发出）。快照失败（越界路径/超限）返回 null 静默跳过；
   *  新建文件 ENOENT → old=""（对比呈现为全新增），仍值得快照。 */
  private captureDiffSnapshot(evt: Record<string, unknown>): Record<string, unknown> | null {
    const toolName = String(evt.toolName ?? "");
    if (toolName !== "edit_file" && toolName !== "create_file" && toolName !== "write_file") return null;
    const toolCallId = String(evt.toolCallId ?? "");
    const args = evt.args as { path?: unknown } | undefined;
    const p = typeof args?.path === "string" ? args.path : "";
    if (!toolCallId || !p) return null;
    const abs = path.isAbsolute(p) ? p : path.resolve(process.cwd(), p);
    // 快照仅用于 UI 对比：限制在当前工作区内（process.cwd()=主根，extension.ts activate 时 chdir），
    // 逃逸路径不快照，避免借对比按钮读工作区外文件。
    const rel = path.relative(process.cwd(), abs);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
    try {
      // 超大文件跳过（防同步读卡住扩展宿主）
      if (fs.statSync(abs).size > 8 * 1024 * 1024) return null;
    } catch {
      /* 不存在 = 新建，走 old="" */
    }
    let old = "";
    try { old = fs.readFileSync(abs, "utf-8"); } catch { old = ""; }
    // 上限 50 条：超出丢最旧（Map 保插入序）
    if (this.diffSnapshots.size >= 50) {
      const oldest = this.diffSnapshots.keys().next().value;
      if (oldest != null) this.diffSnapshots.delete(oldest);
    }
    this.diffSnapshots.set(toolCallId, { path: abs, old });
    return { type: "fileDiff.ready", toolCallId };
  }

  /** 取某次文件修改的「修改前」快照（extension 打开原生 vscode.diff 用）；无快照返回 null。 */
  getDiffSnapshot(toolCallId: string): { path: string; old: string } | null {
    return this.diffSnapshots.get(toolCallId) ?? null;
  }

  /** 附件 → UI 行缩略图（dataURL）。仅供 webview 显示，不参与模型上下文。 */
  private attachmentThumbs(attachments?: InboundImageAttachment[]): Array<{ name: string; dataUrl: string }> {
    return (attachments ?? []).map((a, i) => ({
      name: a.name || this.t("imgFallbackName")(i),
      dataUrl: `data:${a.mime};base64,${a.base64}`,
    }));
  }

  /** 单轮 runAgent（经 handleUnifiedChat）。planMode=true=只读调研；autoApprove=true=本轮免审批。
   *  ★ 多模态：attachments 非空时随消息进入 core（vision 开启→image_url parts；关闭→core 自动降级文本）。 */
  private async runOnce(body: string, planMode: boolean, autoApprove = false, attachments?: InboundImageAttachment[]): Promise<void> {
    // ★ 引擎就绪闸门：activate 已改为后台 initEngine（UI 先行治启动顿挫），MCP 工具/自定义命令
    //   注入完成前不跑 agent（否则首轮缺 mcp__* 工具）。闸门 promise 永不 reject（失败也已放行）。
    await this.callbacks.waitEngineReady?.();
    const ac = new AbortController();
    this.currentAc = ac;
    this.setBusy(true);
    // ★ 影子看门狗（影子方案 §7）：run 生命周期 = detector 生命周期；开关关（DEEP_SEEK_WATCHDOG_SHADOW=0）
    //   不创建实例，零行为零文件。短问答 run 全程在起步宽限期内，零求值零采样。
    this.shadow?.stop();
    this.shadow = shadowEnabled() ? new ShadowWatchdog({ sessionId: this.sessionId ?? "" }) : null;
    this.shadow?.start();
    const opts: HostOptions = {
      // ★ 异步宿主审批：core 发 approval_request 事件给前端，前端按钮 → resolveApproval() 解锁
      // （onUIEvent 形参为 core 具体事件类型，显式标注 any 以兼容宽松 sink）
      // ★ I-6：in-process postMessage 可承受大文本 → 附带截断前全文（webview「查看完整 diff」overlay 用）
      requestApproval: autoApprove ? autoRequestApproval : createWebRequestApproval((evt: any) => this.sink(evt), ac.signal, { includeFullDetail: true }),
      requestQuestion: (req) => this.askQuestion(req),
      ideAction: (req) => this.callbacks.onIdeAction(req),
      onUIEvent: (evt: any) => this.sink(evt),
      planMode,
      permissionMode: !autoApprove && this.autoMode ? "auto" : undefined,
      model: this.model || undefined,
      planModel: this.planModel || undefined, // ★ 计划期模型覆盖（方案 A）：""=未设不传，core 双层解析
      thinkingLevel: this.thinkingLevel,
      locale: this.locale,
      outputStyle: this.outputStyle,
      budgetYuan: this.budgetYuan, // ★ 预算制运行（成本信任链第二环 E1）：超限 soft nudge + 120% 硬截断
    };
    // ★ 子代理完成唤醒（agentWake）：每轮注册本会话的唤醒驱动（覆盖式刷新，闭包持有本轮 opts——
    //   审批通道/预算/模型随最新一轮）。驱动被 core 唤醒泵在主 run idle 时调用；已切走会话则跳过
    //   （汇报留 inbox，用户回来后下轮 claim 自然消化）。runOnce 自带 busy 生命周期，唤醒轮复用之。
    const regSid = this.sessionId ?? "";
    registerWakeDriver(regSid, async () => {
      if (this.sessionId !== regSid) return;
      this.sink({ type: "info", text: "🤖 子代理完成，自动唤醒主会话继续…" });
      // ★ 唤醒轮跟随当前计划模式态 + 结束后消费计划信号（2026-12-24 真机发现：旧代码硬编码 false 且
      //   不消费 enter/exit_plan_mode——评估循环中唤醒轮调 enter_plan_mode 信号被丢，host 没切计划模式，
      //   修订在普通轮裸跑、/plan-model 计划期模型失效；与 submit 同构，详见 drainPlanSignals）。
      await this.runOnce(AGENT_DONE_SENTINEL, this.planMode);
      await this.drainPlanSignals();
    });
    try {
      await handleUnifiedChat(
        { sessionId: this.sessionId ?? "", content: body, attachments },
        async () => {
          /* 走 sink，非 SSE 回退不触发 */
        },
        (evt: any) => this.sink(evt),
        ac.signal,
        opts,
      );
    } catch (e) {
      this.sink({ type: "error", message: e instanceof Error ? e.message : String(e) });
    } finally {
      this.shadow?.stop();
      this.shadow = null;
      // ★ 代际守卫（子代理异步化）：唤醒轮经 pump 在本轮 handleUnifiedChat 的 finally 内重入启动——
      //   若无条件复位，旧轮收尾会把唤醒轮的 currentAc 清掉（UI 无法中止唤醒轮）并提前解锁 busy。
      //   仅当仍是本轮 ac 时清理；被唤醒轮接管时由唤醒轮自己的 finally 收尾。
      if (this.currentAc === ac) {
        this.currentAc = null;
        this.setBusy(false);
        // ★ inbox steering 收尾：run 结束仍未在回合边界送达的补充输入已被 runAgent finally
        //   flush 落盘（此刻已完成），如实提示下轮自动带入。
        if (this.queuedUnclaimed > 0) {
          this.sink({ type: "info", text: this.t("inboxCarryover")(this.queuedUnclaimed) });
          this.queuedUnclaimed = 0;
        }
      }
    }
  }

  /** 取已捕获方案 → 弹方案条 → accept 则带最终方案重跑实现轮（planMode=false）。
   *  runPlanStage（计划模式调研后）与普通轮模型直接 exit_plan_mode（系统提示词鼓励）共用本尾段。
   *  ★ 拒绝 = 继续规划（对齐 Claude Code「No, keep planning」）：留在计划模式，下轮输入即修订反馈。
   *  返回 true=已接受执行 / false=拒绝（或未产出方案）。 */
  private async presentPlanAndImplement(plan: string): Promise<boolean> {
    // ★ 卡 4（2026-12-30 计划模式对齐 Claude Code，拍板点①=自动批准并执行）：自动模式不等人——方案提交后
    //   不等用户点，走与「批准 + 自动执行」同一条路（等价决策 { action:"accept", autoExecute:true }），
    //   界面只给一条不打断的提示（含方案文件路径：用户事后可看可改可中止）。自动模式关着时照旧弹方案条
    //   （下方原逻辑逐字节不变）。
    if (this.autoMode) {
      const planFile = planFilePath(this.sessionId ?? "");
      this.planMode = false;
      this.sink({ type: "mode.change", planMode: false });
      this.sink({ type: "info", text: this.t("autoPlanApproved")(planFile) });
      await this.runOnce(`（用户已批准以下方案，请严格按方案开始实现）：\n\n${plan}`, false, true);
      return true;
    }
    const res = await new Promise<PlanResolution>((resolve) => {
      this.pendingPlan = { resolve };
      this.callbacks.onPlan(plan);
    });
    if (res.action === "accept") {
      // ★ 批准瞬间即退出计划模式（宿主字段 + webview 同步，2026-12-25 真机实证 lg-wms-admin）：旧代码在
      //   调用点等实现轮跑完才复位——实现期间胶囊常亮（调研/审批/实现全程 plan mode on）、且实现期的
      //   子代理唤醒轮按 this.planMode=true 跑会误带 planModel（9b358c1 唤醒修复的镜像面）。
      this.planMode = false;
      this.sink({ type: "mode.change", planMode: false });
      // 编辑后方案不在 transcript，必须把最终方案全文塞进实现轮 prompt。
      const finalPlan = res.plan ?? plan;
      if (res.autoExecute) this.sink({ type: "info", text: this.t("autoExecuteOn") });
      await this.runOnce(`（用户已批准以下方案，请严格按方案开始实现）：\n\n${finalPlan}`, false, res.autoExecute);
      return true;
    }
    this.planMode = true; // 留在计划模式（模型直提方案路径借此处补开）
    this.sink({ type: "mode.change", planMode: true });
    this.sink({ type: "info", text: this.t("planStayed") });
    return false;
  }

  /** 计划模式一轮：只读调研 → 取方案 → 弹方案条 → accept 则带最终方案重跑实现轮。
   *  返回 true=已接受执行 / false=拒绝（留在计划模式）或未产出方案。 */
  private async runPlanStage(researchPrompt: string): Promise<boolean> {
    await this.runOnce(researchPrompt, true);
    const plan = this.takeProposedPlan();
    if (plan == null) return false;
    return await this.presentPlanAndImplement(plan);
  }

  /** `!` shell 直执行（对齐 CLI runBangCommand）：不经模型/审批，本机 shell 跑完回显；
   *  输出以 user 消息落 transcript（下轮模型可见）。首轮即可用（不依赖引擎闸门，只需 sessionId 落盘）。 */
  private async runBangCommand(raw: string): Promise<void> {
    const cmd = raw.slice(1).trim();
    if (!cmd) {
      this.sink({ type: "info", text: this.t("bangUsage") });
      return;
    }
    if (this.sessionId == null) {
      this.setSessionId(await getOrCreateSessionId(undefined));
    }
    // ★ C1：bang 输出也以 user 消息落 transcript——同样先记检查点（保证任意 user 落盘点前有边界）；
    //   cpId 贴行：该行 ↺ 撤回按钮直达此边界（逐消息撤回，对标 CC）
    const bangCpId = await recordCheckpoint(this.sessionId!, cmd);
    this.sink({ type: "row", kind: "user", text: raw, key: `u-${Date.now()}`, ...(bangCpId ? { cpId: bangCpId } : {}) });
    const r = await runBashDirect(cmd, getActiveWorkspaceRoot());
    this.sink({ type: "info", text: `${this.t("bangHead")(r)} · ${Math.round(r.durationMs / 100) / 10}s\n${r.output.trim() || this.t("bangNoOutput")}` });
    await recordBashEntry(this.sessionId!, formatBashEntry(cmd, r));
  }

  /** 提交一轮对话（UI 输入框 Enter 触发）。★ 多模态：attachments 为本次贴图（vision 开启时随消息进 core）。
   *  ★ 选区注入（对标 CC ide_selection）：selection 为活动编辑器选区快照——标签块只拼进模型可见正文
   *    （wireText），UI 行回显用户原文 + sel 字段走折叠块；`!` 直执行轮与 busy 排队轮不带选区。 */
  async submit(content: string, attachments?: InboundImageAttachment[], selection?: EditorSelectionRef): Promise<void> {
    const text = content.trim();
    const hasAtt = Array.isArray(attachments) && attachments.length > 0;
    if (!text && !hasAtt) return;
    // ★ `!` shell 直执行：不经模型/审批，本机 shell 跑完回显；输出以 user 消息落 transcript（下轮模型可见）。
    //   必须先于 busy 检查：生成中敲 `!git status` 应本地直跑，而非落入 inbox 排队把字面文本送给模型
    //   （原顺序 busy 在前，bang 会被当普通输入排队——与 CLI App.onSubmit 的「bang 先于 busy」顺序分叉）。
    if (text.startsWith("!")) {
      await this.runBangCommand(text);
      return;
    }
    // ★ inbox steering：busy 期间排队补充输入，runAgent 回合边界送达模型。替代旧「静默 return」
    //   ——webview 在调用前已清空输入框，静默等于丢字。排队失败（开关关/队满）至少提示用户未发送。
    if (this.busy) {
      const sid = this.sessionId;
      // inbox 协议是纯文本：附件无法随排队消息进上下文，如实告知（不静默丢图）；选区同理（不静默丢）
      if (hasAtt) this.sink({ type: "info", text: this.t("imgQueuedBusy") });
      if (selection) this.sink({ type: "info", text: this.t("selQueuedBusy") });
      if (sid && pushSessionInbox(sid, text)) {
        this.sink({ type: "row", kind: "user", text, key: `u-${Date.now()}` });
        this.sink({ type: "info", text: this.t("queuedAck") });
        this.queuedUnclaimed++;
      } else {
        this.sink({ type: "info", text: this.t("busyBlocked") });
      }
      return;
    }
    if (this.sessionId == null) {
      this.setSessionId(await getOrCreateSessionId(undefined));
    }
    // ★ 选区注入：标签块只进模型可见正文；检查点预览/行回显保持用户原文（回放时经 parseSelectionBlock 还原同构）
    const wireText = selection ? appendSelectionBlock(text, selection) : text;
    // ★ C1 Checkpoints：每轮用户消息发送【前】记检查点（transcript 当前边界 + 将发文本预览）。
    //   位置在 busy/inbox 分支之后：排队轮不记（回合边界送达时 runAgent 侧本轮已在上一检查点界内）。
    //   cpId 贴行：该行 ↺ 撤回按钮直达此边界（逐消息撤回，对标 CC 的消息级 rewind）。
    const cpId = await recordCheckpoint(this.sessionId!, text || (hasAtt ? this.t("imgMsgLabel") : ""));
    // user 行回显带缩略图（dataURL），与回放视图同构
    this.sink({
      type: "row",
      kind: "user",
      text,
      key: `u-${Date.now()}`,
      attachments: this.attachmentThumbs(attachments),
      ...(selection ? { sel: withLabel(selection) } : {}),
      ...(cpId ? { cpId } : {}),
    });
    if (this.planMode) {
      // 计划模式轮走只读调研管线（提示词由 host 拼装），附件无载体——如实告知，建议实现阶段再贴图
      if (hasAtt) this.sink({ type: "info", text: this.t("planNoImage") });
      const kept = await this.runPlanStage(wireText);
      // ★ 对齐 Claude Code：接受方案（已执行实现）→ 退出计划模式；拒绝/未产出 → 留在计划模式。
      if (kept) {
        this.planMode = false;
        this.sink({ type: "mode.change", planMode: false });
      }
    } else {
      await this.runOnce(wireText, false, false, attachments);
      await this.drainPlanSignals();
    }
  }

  /** 普通轮结束后的计划信号消费（2026-12-24 从 submit 抽出——唤醒轮共用）：exit_plan_mode 直提方案
   *  → 方案审批条；enter_plan_mode → 切计划模式补调研轮（走 /plan-model 计划期模型）。
   *  ★ 真机实证（用户评估循环测试）：旧代码只在 submit 消费信号——子代理完成后的唤醒轮调
   *    enter_plan_mode 时信号被丢，host 没切计划模式，修订在普通轮裸跑、计划期模型失效
   *    （usageLog 实证修订轮走会话模型而非 planModel）。唤醒轮与 submit 同构消费，两端（VSCode/CLI）同修。 */
  private async drainPlanSignals(): Promise<void> {
    const proposed = this.takeProposedPlan();
    if (proposed != null) {
      await this.presentPlanAndImplement(proposed);
      return;
    }
    const enterReason = this.takeEnterPlanRequest();
    if (enterReason != null) {
      this.sink({ type: "info", text: this.t("planEnterSwitched")(enterReason) });
      this.planMode = true;
      const kept = await this.runPlanStage(ENTER_PLAN_RESEARCH_PROMPT);
      // 仅「已接受执行」恢复原模式；拒绝（继续规划）保持计划模式开启（对齐 Claude Code）。
      if (kept) {
        this.planMode = false;
        this.sink({ type: "mode.change", planMode: false });
      }
    }
  }

  /** 中止当前轮。 */
  abort(): void {
    this.currentAc?.abort();
  }

  /** 新会话：id 置空 + UI 清屏（下次 submit 生成新会话）。
   *  ★ busy 时也允许：死循环/卡死时这是用户唯一的出路——先 abort 中止当前轮，再开新会话。
   *    abort 触发 runAgent 走 aborted 出口收尾；final 事件仅 closeStreaming 不 appendRow，不污染新屏。 */
  async newSession(): Promise<void> {
    if (this.busy) this.abort();
    this.replaySeq += 1; // 作废在途回放（见 loadSession 的代次检查）
    this.setSessionId(null);
    this.callbacks.onSessionReset();
  }

  /** 载入历史会话续接：切换 id + 回放 transcript（user 行贴检查点 id，逐消息 ↺ 撤回用）。
   *  ★ 代次保护：读盘是异步窗口，期间可被另一次 loadSession / newSession 接手——届时本次结果
   *    整体丢弃（不 emit 任何回放事件），否则两路缓冲交叉成「A 的内容 + B 的内容」叠加。 */
  async loadSession(id: string): Promise<void> {
    const seq = ++this.replaySeq;
    this.setSessionId(id);
    this.callbacks.onSessionReset();
    try {
      // 单次读盘同时喂回放与检查点配对（checkpointIdByUserLine 纯函数；同一 transcript 不读两遍）
      const lines = await readTranscriptLines(id);
      const cps = await listCheckpointsCore(id);
      if (seq !== this.replaySeq) return; // 已被新一次载入/新会话接手：丢弃本次回放
      const cpByLine = checkpointIdByUserLine(lines, cps);
      const msgs = lines.filter((l) => !isEventLine(l)) as unknown as Array<Record<string, unknown>>;
      // ★ 回放开始信号：前端进回放态并建缓冲——回放行不逐条入 DOM，replayDone 时一次成型（只挂尾段并落底）。
      //   与 replayDone 成对经 sink 发出（handler 在 webview handleEvent）：四条回放路（窗口重载/复活、
      //   历史面板切会话、分叉、回滚）都由本函数驱动，回放态的起止就此收口在 host 一处。
      this.callbacks.sink({ type: "replayStart" });
      emitReplay(msgs, this.callbacks.sink, this.t, cpByLine);
    } catch {
      /* 无历史或读取失败 → 空回放，不阻塞 */
    }
    if (seq !== this.replaySeq) return;
    this.sink({ type: "info", text: this.t("sessionLoaded") });
    // ★ 回放结束信号：缓冲行一次成型——尾段落底展示最新对话，更早的行留 backlog 往上滚再补。
    this.callbacks.sink({ type: "replayDone" });
  }

  /** 更新活动会话 id 并持久化（重载后可恢复，杜绝碎片化新会话）。
   *  ★ I-4 第四批：单一切换咽喉——切出即清旧会话的 allow-session 规则桶（会话结束等价路径，
   *  「会话结束自动失效」承诺在多会话宿主成立；同 id 重入幂等无感）。 */
  private setSessionId(id: string | null): void {
    const prev = this.sessionId;
    if (prev && prev !== id) clearSessionPermissionRules(prev);
    this.sessionId = id;
    this.callbacks.setPersistedSessionId?.(id);
  }

  /** webview ready 后调用：若存在活动会话则回放历史（panel 重建 / 重载恢复都走此路径，无缝续接）。
   *  去除原 needsReplay 一次性限制——ready 仅在 webview 首次加载触发一次，不会重复重放。 */
  async replayCurrentSession(): Promise<void> {
    if (this.sessionId) await this.loadSession(this.sessionId);
  }

  /** 收集当前挂起、需在 panel 重建后重广播的交互消息（approval/question/plan）。
   *  仅当对应 pending resolve 仍存在（用户尚未决策）时才返回，避免重播已解决的历史交互。 */
  collectPendingUI(): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    if (this.lastApprovalEvt) out.push({ type: "evt", evt: this.lastApprovalEvt });
    if (this.pendingQuestion && this.lastQuestionReq) out.push({ type: "question", req: this.lastQuestionReq });
    if (this.pendingPlan && this.lastPlanText != null) out.push({ type: "plan", plan: this.lastPlanText });
    return out;
  }

  /** 枚举本工作区历史会话索引（供 UI 历史抽屉）：标题/预览/时间，不含消息数——消息数见 countMessages。 */
  async listSessionIndex(): Promise<SessionIndexItem[]> {
    return listSessionIndex();
  }

  /** 批量取会话消息数（历史列表懒加载明细）：读完整 transcript，按文件 size + mtime 缓存。
   *  ★ 并发池（8 路）：首屏 50 个 / 上限 200 个会话逐个串行 await 时，单个十几 MB 的 transcript
   *    会把这一批拖到秒级；池化后与 listSessionIndex 的 16 路并发同一量级，顺序按入参回填。 */
  async countMessages(ids: string[]): Promise<Array<{ sessionId: string; messageCount: number }>> {
    const results: Array<{ sessionId: string; messageCount: number }> = new Array(ids.length);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < ids.length) {
        const i = next++;
        const sessionId = ids[i];
        const stamp = await transcriptStamp(sessionId);
        const hit = messageCountCache.get(sessionId);
        if (hit && hit.stamp === stamp) {
          results[i] = { sessionId, messageCount: hit.messageCount };
          continue;
        }
        const messageCount = await countSessionMessages(sessionId);
        if (messageCountCache.size >= MESSAGE_COUNT_CACHE_MAX) messageCountCache.clear();
        messageCountCache.set(sessionId, { stamp, messageCount });
        results[i] = { sessionId, messageCount };
      }
    };
    const width = Math.min(MESSAGE_COUNT_CONCURRENCY, ids.length);
    await Promise.all(Array.from({ length: width }, () => worker()));
    return results.filter(Boolean);
  }

  /** 会话是否仍在盘上（页签复活前校验序列化态里的会话 id：已删除的会话不复活成幽灵续接）。 */
  async hasSession(sessionId: string): Promise<boolean> {
    return sessionExists(sessionId);
  }

  /** 枚举当前会话可分叉锚点（各轮 assistant 检查点；无活动会话/读失败 → 空表）。 */
  async listForkAnchors(): Promise<ForkAnchor[]> {
    const sid = this.sessionId;
    if (!sid) return [];
    try {
      return deriveForkAnchors(await readTranscriptLines(sid));
    } catch {
      return [];
    }
  }

  /** 从锚点分叉当前会话：forkSession 派生新会话（源不动）→ 载入续接。 */
  async forkFrom(lineId: string): Promise<void> {
    const sid = this.sessionId;
    if (!sid) throw new Error(this.t("noSessionFork"));
    const r = await forkSession(sid, lineId);
    await this.loadSession(r.sessionId);
    this.sink({ type: "info", text: this.t("forked") });
  }

  /** C1：枚举当前会话检查点（回滚面板；无活动会话 → 空表）。 */
  async listCheckpoints(): Promise<Checkpoint[]> {
    const sid = this.sessionId;
    if (!sid) return [];
    return listCheckpointsCore(sid);
  }

  /** C2 预检：回滚到某检查点会波及哪些文件（extension 层 modal 确认清单用；不落盘）。 */
  async planRewind(checkpointId: string): Promise<RewindFilePlan[]> {
    const sid = this.sessionId;
    if (!sid) return [];
    const cp = (await listCheckpointsCore(sid)).find((c) => c.id === checkpointId);
    if (!cp) return [];
    return collectRewindFiles(sid, cp.ts);
  }

  /** C1+C2：回滚到检查点——原地截断 transcript + 压缩态回落 + 重放截断后历史（UI 就地回到发送前）。
   *  busy 拒绝：生成中截断会产生撕裂转录（runAgent 正按旧消息序追加/读取）。
   *  restoreFiles=true 时先恢复该时点后的文件改动（modal 已确认），再截断对话——时序红线：先文件、
   *  再截断，避免"文件已回、对话还在"的半途状态；文件恢复结果明细并入 info 行回显。 */
  async rewindToCheckpoint(checkpointId: string, restoreFiles = false): Promise<void> {
    if (this.busy) throw new Error(this.t("rewindBusy"));
    const sid = this.sessionId;
    if (!sid) throw new Error(this.t("noSessionRewind"));
    const cp = (await listCheckpointsCore(sid)).find((c) => c.id === checkpointId);
    if (!cp) throw new Error(this.t("checkpointMissing")(checkpointId));
    const fileLines = restoreFiles ? await restoreFilesForRewind(sid, cp.ts) : [];
    const r = await rewindToCheckpointCore(sid, checkpointId);
    const fileNote = fileLines.length ? `\n${fileLines.join("\n")}` : "";
    this.sink({ type: "info", text: this.t("rewound")(r.removedLines, fileNote) });
    await this.loadSession(sid);
  }

  /** 手动压缩（成本信任链第三环 H1：水位环点击 / /compact，对齐 CC「Click to compact now」）。
   *  busy 拒绝（压缩与生成共写 transcript/state）；compact.progress/compact.done 经 sink 直达 webview
   *  （进度行→压缩行照常，水位环由 compact.done 消费处按释放量自调）；无压缩事实（空会话/本就健康）
   *  时 info 行如实回显，绝不假装压过。 */
  async compactNow(): Promise<void> {
    if (this.busy) {
      this.sink({ type: "info", text: this.t("compactBusy") });
      return;
    }
    const sid = this.sessionId;
    if (!sid) {
      this.sink({ type: "info", text: this.t("compactNoSession") });
      return;
    }
    try {
      const r = await compactSessionNow({ sessionId: sid, onUIEvent: (evt: any) => this.sink(evt) });
      if (r.empty) this.sink({ type: "info", text: this.t("compactNothing") });
      else if (!r.compacted) this.sink({ type: "info", text: this.t("compactHealthy") });
    } catch (e) {
      this.sink({ type: "info", text: this.t("compactFail")(e instanceof Error ? e.message : String(e)) });
    }
  }

  /** 重命名会话：写 state.title（不动 sessionId/文件夹，transcript 路径稳定）。 */
  async renameSession(id: string, title: string): Promise<void> {
    await persistRenameSession(id, title);
  }

  /** 归档 / 取消归档会话：标记写 state.archived（历史抽屉折叠段分组用）。
   *  归档当前活动会话不清屏不清 id——会话照常可续聊，只是列表里收进折叠段；刷新由调用方 sendSessions 推送。 */
  async archiveSession(id: string, archived: boolean): Promise<void> {
    await persistSetSessionArchived(id, archived);
  }

  /** 收藏 / 取消收藏会话：标记写 state.starred（历史抽屉活跃段置顶分组用）。
   *  收藏当前活动会话不清屏不清 id——会话照常可续聊；刷新由调用方 sendSessions 推送。 */
  async starSession(id: string, starred: boolean): Promise<void> {
    await persistSetSessionStarred(id, starred);
  }

  /** 删除会话：递归删文件夹；若删的正是当前活动会话则置空 + 清屏，避免下次 submit 复活同 id 空会话。
   *  ★ I-4 第四批：删除即会话终点，顺手清其 allow-session 桶（setSessionId 只覆盖「切出」路径）。 */
  async deleteSession(id: string): Promise<void> {
    await persistDeleteSession(id);
    clearSessionPermissionRules(id);
    if (this.sessionId === id) {
      this.setSessionId(null);
      this.callbacks.onSessionReset();
    }
  }

  /** 导出当前会话为 Markdown（extension 弹 showSaveDialog 落盘；格式化在 core session/exportMarkdown）。
   *  无活动会话返回 null（webview 提示先发消息建会话）；title 读 state.json（缺失不阻塞）。 */
  async exportConversation(): Promise<{ fileName: string; markdown: string } | null> {
    const sid = this.sessionId;
    if (!sid) return null;
    const [lines, store] = await Promise.all([
      readTranscriptLines(sid),
      readStore(sid).catch(() => ({}) as Record<string, unknown>), // 元信息缺失不阻塞导出
    ]);
    const title = typeof store.title === "string" ? store.title : undefined;
    return {
      fileName: suggestExportFileName(sid, title),
      markdown: conversationToMarkdown(lines, { sessionId: sid, title }),
    };
  }

  // —— 决策回传（panel → host） ——

  /** 审批决策：core approvalGate 按 toolsId 定位挂起的审批锁并解锁。
   *  ★ #18 拒绝附指令：decision 放宽为 ApprovalOutcome（deny 可携带用户原话对象形态）。 */
  resolveApproval(sessionId: string, toolsId: string, decision: ApprovalOutcome): void {
    this.lastApprovalEvt = null; // 已决策，不再重广播
    this.shadow?.setPaused(false); // 审批解锁，恢复判定
    resolveUserApprovalLock(sessionId, toolsId, decision);
  }

  /** 方案决策回传（接受/编辑后接受/拒绝）。 */
  resolvePlan(r: PlanResolution): void {
    const p = this.pendingPlan;
    this.pendingPlan = null;
    this.lastPlanText = null; // 已决策，不再重广播
    p?.resolve(r);
  }

  /** 提问回传：前端选项 → resolve 挂起的 ask_question。 */
  resolveQuestion(answer: QuestionAnswer): void {
    const p = this.pendingQuestion;
    this.pendingQuestion = null;
    this.lastQuestionReq = null; // 已决策，不再重广播
    this.shadow?.setPaused(false); // 提问已答，恢复判定
    p?.resolve(answer);
  }

  // —— 提问（ask_question 工具 → UI 弹选项） ——

  private askQuestion(req: QuestionRequest): Promise<QuestionAnswer> {
    return new Promise<QuestionAnswer>((resolve) => {
      this.pendingQuestion = { resolve };
      this.lastQuestionReq = req; // 暂存供 panel 重建后重广播
      this.shadow?.setPaused(true); // 提问挂起期豁免判定（同审批，影子方案 §7）
      this.callbacks.onQuestion(req);
    });
  }

  // —— 模式/模型开关（工具栏 → host） ——

  setModel(m: string): void {
    this.model = m;
  }
  /** 当前模型覆盖（""=未覆盖，走 env DEEP_SEEK_MODEL 默认）；模型组选择器/状态快照用。 */
  get currentModel(): string {
    return this.model;
  }
  /** 计划期模型覆盖（/plan-model，方案 A）：undefined/空串=清除（回落 env 层，未设则跟随会话模型）。 */
  setPlanModel(m: string | undefined): void {
    this.planModel = m?.trim() ?? "";
  }
  get currentPlanModel(): string {
    return this.planModel;
  }
  setPlanMode(on: boolean): void {
    this.planMode = on;
  }
  setAutoMode(on: boolean): void {
    this.autoMode = on;
  }
  setThinkingLevel(lvl: ThinkingLevel): void {
    this.thinkingLevel = lvl;
  }
  setLocale(l: "zh" | "en"): void {
    this.locale = l;
    // ★ #15（2026-12-03）：同步 core 的 defaultLocale 兜底档（run 内 ALS 优先，见 common/locale.ts）。
    setDefaultLocale(l);
  }
  /** 输出风格（/output-style 命令用）：undefined=清除（默认 persona）。 */
  setOutputStyle(name: string | undefined): void {
    this.outputStyle = name;
  }
  get currentOutputStyle(): string | undefined {
    return this.outputStyle;
  }
  /** 预算（/budget 命令用，成本信任链第二环 E1）：undefined=不限。 */
  setBudgetYuan(v: number | undefined): void {
    this.budgetYuan = v;
  }
  get currentBudgetYuan(): number | undefined {
    return this.budgetYuan;
  }
  get lastRunCost(): number | undefined {
    return this.lastRunCostYuan;
  }

  private setBusy(b: boolean): void {
    this.busy = b;
    this.callbacks.onBusy(b);
  }
}
