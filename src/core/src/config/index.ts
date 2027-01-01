/**
 * @file config/index.ts
 * @description 全局应用配置 appConfig：数据目录、模型上下文窗口 / 压缩阈值 / 保留单元数、
 *  工具结果上限、工作区目录（由 cwd 推导并规范化盘符大小写）、trace 保留天数等。
 */
import path from "path";
import os from "os";
import { readFileSync } from "fs";
import { createHash } from "crypto";
import { createUUID } from "@/common/index.ts";

/** 用户数据目录：环境变量 DEEPSEEKER_CODE_DATA_DIR 优先（解决 Windows C 盘空间不足等场景），缺省 ~/.deepseeker-code。
 *  ★ 走 env 而非 settings.json：settings.json 本身位于 dataDir 内（鸡生蛋），dataDir 必须在读 settings.json 之前定。 */
const _DataDir = process.env.DEEPSEEKER_CODE_DATA_DIR
    ? path.resolve(process.env.DEEPSEEKER_CODE_DATA_DIR)
    : path.join(os.homedir(), ".deepseeker-code");
/**
 * 工作区隔离键推导：<父目录>-<目录>-<sha256(规范化绝对路径)前8位>。
 * ★ 抽成纯函数导出（2026-10-21）：VSCode 运行期切换主根（selectProjectRoot）时必须重导
 *   appConfig.userWorkspaceDir，否则会话/trace/undo/worktree/用量的按项目分桶仍落在
 *   「core 模块加载时那个根」的桶里——多根工作区切根后历史列表跨项目串显的根因。
 * 规范化：反斜杠→正斜杠 + 盘符大写 + resolve 折叠（防碰撞哈希以规范化路径为基准，同项目不同写法同键）。
 */
export const deriveWorkspaceKey = (dir: string): string => {
    let cwd = path.resolve(dir).replace(/\\/g, '/');
    if (/^[a-z]:/i.test(cwd)) {
        cwd = cwd.charAt(0).toUpperCase() + cwd.slice(1); // 盘符首字母顶格大写（如 C:/）
    }
    const currentFolder = path.basename(cwd);
    const parentFolder = path.basename(path.dirname(cwd));
    const hash = createHash('sha256').update(cwd).digest('hex').slice(0, 8);
    return `${parentFolder}-${currentFolder}-${hash}`;
};

/** 全局应用配置单例（详见各字段行内注释）。 */
export const appConfig = {
    dataDir: _DataDir,
    maxReasoningRounds: 3,
    // DeepSeek-V4 标称上下文窗口 1M，但实测编码甜点区在 150K–250K（300K+ 精度明显衰减）。
    // 取 250K 作为历史 token 上限。切勿贪心调到 1M——那会越过甜点区，精度与延迟双劣化。
    MAX_HISTORY_TOKENS: 250000,
    // ★ 压缩触发比例：上下文 token 超过 modelWindow × COMPACT_RATIO 时开始压缩。
    //   取 0.72 而非 0.85：本地 estimateTokens（CJK 1:1、代码/JSON ÷4、散文 ÷4.8）仍是近似，
    //   对结构化内容有残余低估。用更低的阈值给估算偏差预留 buffer，让真实 token 在到达窗口前触发，
    //   回归"宁早压缩不贪长文"原意——避免主路径漏判后靠 API 400 兜底（每次漏判是一次完整失败的付费请求）。
    //   副作用是单会话摘要调用略增，可接受（用摘要调用换 400 失败请求）。
    COMPACT_RATIO: 0.72,
    KEEP_RECENT_UNITS: 5,
    MAX_TOOL_RESULT_CHARS: 16000,
    /** ★ 跨 run 历史工具结果衰减阈值（字符）：buildContextMessages 重建上下文时，保留最近 KEEP_RECENT_UNITS 个
     *  对话单元的 tool 结果全文，更早的（跨 run 旧 tool）content 截断到此长度 + 折叠提示。旧 tool 的结论早已被
     *  后续 assistant 消化进文本/方案，原文无需跨 run 完整保留——砍掉跨 run 重复背负的只读检索体积，零 LLM 开销。 */
    BOUNDARY_TOOL_KEEP_CHARS: 500,
    /** 后台工具（isSync:false）兜底超时（ms）：超时强制收尾释放互斥锁，防 generator 卡死导致锁永久泄漏。
     *  abort 仍是主取消通道，此值仅作最后防线；默认 30min 远超合理后台任务时长，正常任务不受影响。 */
    MAX_BACKGROUND_TOOL_MS: 30 * 60 * 1000,
    /** ★ run_command 运行时看门狗（自动转后台阈值 ms）：前台流式超过此时长仍未退出 → 进程自动收编进
     *  后台任务注册表并返回 task_id（get_background_output / stop_background_task 接管），不再阻塞主循环、
     *  也不杀进程。与内部空闲看门狗（RUN_COMMAND_IDLE_TIMEOUT_MS，默认 60s）共用降级路径。
     *  env RUN_COMMAND_AUTO_BG_MS 覆盖。勿把 IDLE 调到高于 DEEP_SEEK_STREAM_IDLE_TIMEOUT_MS
     *  （空闲分支到期会产出降级消息喂流，不会饿死 collectToolResult 的 idle 熔断）。 */
    runCommandAutoBgMs: Number(process.env.RUN_COMMAND_AUTO_BG_MS) || 120_000,
    userWorkspaceDir: deriveWorkspaceKey(process.cwd()),
    traceRetentionDays: 7,
    /** Undo（文件回退）总开关：false 时跳过所有写前备份，紧急降级用。 */
    undoEnabled: true,
    /** Undo 备份保留天数（与 traceRetentionDays 同构的双闸清理）。 */
    undoRetentionDays: 7,
    /** Undo 全局容量大闸：超过则触发过期清理 + 容量硬驱逐。 */
    undoMaxFolderBytes: 50 * 1024 * 1024,
    /** 单次备份体积上限：超过则阻断写入（防 GB 级目录拖垮磁盘），可按需调大。 */
    undoMaxBytesPerOp: 100 * 1024 * 1024,
    /**
     * 敏感文件（.env/私钥/凭证等）的备份策略：
     *  - 'skip'（默认）：不备份但允许写入（该次变更不可回退）；
     *  - 'deny'：拒绝备份并阻断写入；
     *  - 'allow'：照常明文备份（隐私差，谨慎使用）。
     */
    undoBackupSensitive: 'skip' as 'skip' | 'deny' | 'allow',
    /** web_search 搜索后端：环境变量 SEARCH_PROVIDER 可强制 "deepseek"|"tavily"|"bing"|"ddg"；不设则自动——有 DEEP_SEEK_API_KEY 用 DeepSeek 自家搜索（¥0.005/次进结算单），否则有 TAVILY_API_KEY 用 Tavily，否则用 Bing（免注册，中国/全球可达）。 */
    searchProvider: process.env.SEARCH_PROVIDER || "",
    /** Tavily 搜索 API 密钥（可选升级后端）。从环境变量 TAVILY_API_KEY 读取；未配置时 web_search 自动回退到免注册的 DuckDuckGo。 */
    tavilyApiKey: process.env.TAVILY_API_KEY || "",
    /**
     * web_fetch 是否允许访问内网/回环地址（本地开发/自动化测试场景）。
     * 默认 false（SSRF 安全：拦截 127.0.0.1/localhost/内网/链路本地）；
     * 设 WEB_FETCH_ALLOW_PRIVATE=1 全局放行；也可由 web_fetch 的 allow_private 参数按次覆盖。
     * 注意：即便放行，云元数据端点（169.254.169.254 等）仍硬拦防凭证窃取。
     */
    webFetchAllowPrivate: process.env.WEB_FETCH_ALLOW_PRIVATE === "1",
    /** P0-1 并行工具执行开关：默认开启——同一轮多个 SAFE 只读工具并发执行
     *  （写工具 / 审批 / 终结类 / 后台工具仍串行，appendMessage 落盘始终串行）。设 DEEP_SEEK_PARALLEL_SAFE_TOOLS=0 回退完全串行。
     *  ★ 反向语义（默认开，与 MODEL_THINKING_ENABLED 同构）：仅显式 "0" 关闭，其余值/未设均为开。
     *    可经 config.json 的 parallelSafeTools:false / VSCode 设置项 / env=0 关闭（env 优先级最高）。 */
    parallelSafeTools: process.env.DEEP_SEEK_PARALLEL_SAFE_TOOLS !== "0",
    /** P0-3 多 subagent 并行编排（run_workflow）默认并发上限：限制同时在飞的子 agent 数，
     *  防止模型一次性派生十几个子 agent 打爆 DeepSeek API 速率 / 计费。env DEEP_SEEK_WORKFLOW_CONCURRENCY 可覆盖。 */
    workflowConcurrency: Number(process.env.DEEP_SEEK_WORKFLOW_CONCURRENCY) || 4,
    /** P0-3 run_workflow 单次允许的最多步骤数（并行扇出 / 流水线阶段总数上限）。防失控派生烧 token。 */
    workflowMaxSteps: Number(process.env.DEEP_SEEK_WORKFLOW_MAX_STEPS) || 8,
    /** P0-3 run_workflow 单个子 agent 结果的字符预算：超出按头尾截断，避免单个巨型结果挤占聚合输出。
     *  最终聚合再受工具 maxOutputCharacters 兜底。 */
    workflowPerStepChars: 6000,
    // ★ 卡 3（评审修复 2026-11-24）：计划期强制档位与 MCP 暴露模式两个回退开关及背后的旧路径已删——
    //   计划期强制只有执行层 gate 一条路径，MCP 只剩 dispatcher 档。
    /** ★ 事件日志化：transcript 追加 turn/step 边界事件行（run.start/round.end/run.end/compaction/
     *  run.abandoned，带 dscEvent 标记，readMessages 自动过滤）——崩溃恢复从盲扫启发式升级为事件确认，
     *  compaction 事件携带归档计数+摘要文本使 transcript 自包含（分叉/审计不再押 state.json 单点）。
     *  关闭时 appendEvent 全 no-op、恢复走纯内存启发式（= 改造前行为）。env DEEP_SEEK_TRANSCRIPT_EVENTS=0 回退。 */
    transcriptEvents: process.env.DEEP_SEEK_TRANSCRIPT_EVENTS !== "0",
    /** ★ inbox steering（第二梯队 #2）：agent 运行中用户补充输入进 per-session 队列，runAgent 回合边界
     *  claim 注入上下文并落盘 transcript（长任务中途补指示不再只能中止重跑）。
     *  关闭时全链路 no-op：端点 501 / CLI 回退 busy 提示 / VSCode 不排队。env DEEP_SEEK_INBOX=0 回退。 */
    inboxSteering: process.env.DEEP_SEEK_INBOX !== "0",
    /** ★ hooks 改写型拦截点（第二梯队 #3）：PreToolUse 可改 args（argsOverride，前置到全部安全门禁
     *  之前生效——门禁/审批评估的是改写后参数）、PostToolUse 可改 resultForModel（仅模型视图，
     *  用户视图 resultForUser 不变）。关闭时 PreToolUse 回退旧位（审批后、仅 deny），改写字段全忽略，
     *  行为与改造前一致。env DEEP_SEEK_HOOK_REWRITE=0 回退。 */
    hookRewrite: process.env.DEEP_SEEK_HOOK_REWRITE !== "0",
    /** ★ 外部记忆桥接开关（External Memory Bridge，2026-11-02）：true 时 loader 在 bootstrap 把其他 agent 的
     *  规则/指令文件（~/.claude/CLAUDE.md、~/.codex/AGENTS.md、~/.gemini/GEMINI.md、<cwd>/CLAUDE.md、AGENTS.md、
     *  GEMINI.md、.cursor/rules/*.md、.github/copilot-instructions.md，清单硬编码）以只读 ext- 前缀条目纳入记忆索引。
     *  默认 false——关闭时记忆行为与未引入本功能逐字节一致。开启即意味着同意把这些文件内容随请求发给
     *  DeepSeek API（loader 首次接入时 console 提示一次）。外部条目只读：memory_save/delete 拒 ext- 前缀。 */
    memoryExternal: false,
    /** VERIFY_UNPROVEN 三档（T1 nudge 计量配套，2026-11-13）：off=不判定 / dry=只记录 would_fire（不推轮）/
     *  on=真拦（final 时推一轮）。默认 on（2027-01-01 Gate 裁决转正——样本期自 11-19 装机起算，32 条事件：
     *  fired 16 / verified 16 / disclaimed 0，would_fire 率 50.0% ≥10% 且免责 0.0% <50%，照 §5 决策矩阵切 on；
     *  裁决记录见 .ai-docs/机制台账.md VERIFY 行）。env 显式 dry/off 仍可退回观察/关闭档。 */
    verifyFenceMode: (process.env.DEEP_SEEK_VERIFY_FENCE === 'off' ? 'off'
        : process.env.DEEP_SEEK_VERIFY_FENCE === 'dry' ? 'dry' : 'on') as 'off' | 'dry' | 'on',
    /** ★ 只读空转熔断（2026-12-21「压缩后丢任务→只读空转」事故治理，卡 C）：零进展（无自家写工具/委派类
     *  成功回执）区间内第 2 次成功压缩 → 强提醒（核对任务锚 + 限期收尾）；强提醒后 10 轮仍无进展 →
     *  轮边界强制交还（stopReason='limit'）。仅主循环（depth=0）、非计划模式生效。
     *  反向语义（默认开）：设 DEEP_SEEK_BARREN_BREAKER=0 关闭。 */
    barrenBreaker: process.env.DEEP_SEEK_BARREN_BREAKER !== "0",
    /** ★ 交接保留总开关（2026-12-29 方案→实现交接保留；2026-12-30 扩到两个触发面）：跨 run 重建上下文时，「接着干」
     *  的 run 把上一个 run 读过的文件原文带过来不折叠——任务仍是执行已批准方案，或上一个 run 是纯调研、本次是简短跟进。
     *  反向语义（默认开）：设 DEEP_SEEK_HANDOFF_KEEP=0 关闭——所有 run 的跨 run 衰减回到改造前（出问题的一键回退）。 */
    handoffKeep: process.env.DEEP_SEEK_HANDOFF_KEEP !== "0",
    /** ★ 卡 A v2 REPEAT 升级梯四态（复核空转治理 §二/§11.3-3，2026-12-22；照 verifyFenceMode 解析范式扩展）：
     *  off=不判定 / dry=只记 would_fire（不动作，影子期数据）/ strong=STRONG 强提醒生效、FORCE 仍只记 /
     *  on=STRONG + FORCE 轮边界强制交还全生效。默认 dry（影子期），K1/K2 影子期后按 §九-1 预注册规则定值。
     *  仅主循环（depth=0）、非计划模式生效（与 BARREN 一致；计划模式空转归 PLAN_REJECT）。 */
    repeatBreaker: (process.env.DEEP_SEEK_REPEAT_BREAKER === 'off' ? 'off'
        : process.env.DEEP_SEEK_REPEAT_BREAKER === 'strong' ? 'strong'
        : process.env.DEEP_SEEK_REPEAT_BREAKER === 'on' ? 'on' : 'dry') as 'off' | 'dry' | 'strong' | 'on',
    /** ★ 卡 4 长思考×只读 dry 记录器（2026-12-29 蚂蚁 DS 漂移治理，后续路线 #23）：单轮 completion_tokens
     *  ≥ thinkSpinRoundTokens 且本轮无写工具成功回执 = 一个「长思考只读轮」；run 内累计 ≥ thinkSpinAt →
     *  would_fire 事件（每 run 一次，只记账不动作）。off=不判定 / dry=只记；**不实现 strong/on、不注入提示**。
     *  仅主循环（depth=0）、非计划模式（照 EVIDENCE_SCOPE 的 nudgeArmed 口径）。信号刻意与工具面无关
     *  （卡 A 教训：只认读文件/搜索类目标会把 MCP/git/测试/子代理等待全算成零新信息——影子期健康 run
     *  误报 13 个），只看输出 token 数与写工具成功两样。12-28 同形态 4 个漂移 run 有 9-17 个长思考只读轮，
     *  健康 run 最多 5 个——探针值 5000/7 按此分界预注册。 */
    thinkSpin: (process.env.DEEP_SEEK_THINK_SPIN === 'off' ? 'off' : 'dry') as 'off' | 'dry',
    thinkSpinAt: (() => { const n = Number(process.env.DEEP_SEEK_THINK_SPIN_AT); return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 7; })(),
    thinkSpinRoundTokens: (() => { const n = Number(process.env.DEEP_SEEK_THINK_SPIN_ROUND_TOKENS); return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 5000; })(),
    /** ★ 卡 3 调研停滞暂停读取（2026-12-30 计划模式对齐 Claude Code）：计划模式主循环调研「又长又没进展」
     *  （滑窗新目标占比连续走低且轮数 ≥ PLAN_STALL_MIN_ROUNDS）→ 暂停读取，让用户决定继续还是先出方案
     *  （ask_question / exit_plan_mode 照常可用）；无人应答被拒满 PLAN_RESEARCH_FORCE_AT 次后轮边界强制收尾。
     *  复杂任务只要还在读新文件就不打断（判据是「没进展」，不是轮数封盘）。仅 planMode 且 depth===0。
     *  反向语义（默认开）：设 DEEP_SEEK_PLAN_STALL_BREAKER=0 关闭。 */
    planStallBreaker: process.env.DEEP_SEEK_PLAN_STALL_BREAKER !== "0",
};

// —— P1-4 按模型的上下文窗口（内核审查报告第二批） ——

/**
 * 各模型的**工作窗口**（token，压缩判定用）。内核审查报告 P1-4：MAX_HISTORY_TOKENS 是全局常量，
 * 不随 /model 变化——切到小窗口模型时压缩偏晚（靠 API 400 兜底，一次失败请求 + 强制压缩），
 * 切到大窗口模型时过早压缩（白击穿前缀缓存）。本表按模型 id 给出差异化工作窗口。
 *
 *  - 缺省（表外模型）保守回退 appConfig.MAX_HISTORY_TOKENS（= 现状行为，零回归）；
 *  - 当前三款在售模型（SELECTABLE_MODELS；2026-12-16 起两款——vision-exp 已被 API 拒收，见 createModel.ts）刻意**不填表**：MAX_HISTORY_TOKENS=250K 本就是针对
 *    DeepSeek-V4（标称 1M）按编码甜点区裁定的产品决策（见上方 MAX_HISTORY_TOKENS 注释），
 *    不是「未感知模型差异」——臆造差异化数字反而推翻已调好的甜点区；
 *  - 日后接入窗口不同的模型（如 32K 轻量档），在此填 `"<modelId>": <tokens>` 即全局生效
 *    （chatProcessing 主链路 / compactSessionNow 手动压缩 / 子 agent manifest.model 三处同源消费）。
 *
 * ★ 智谱 GLM 条目（智谱接入方案 §3.5，2026-12-21）：标称窗口 × DeepSeek 既有甜点口径折算——
 *   glm-5.4/5.3/5.3-flash/5.2 标称 1M → 250K（同 DeepSeek-V4 的 1M→250K 口径）；glm-4.7-flash
 *   标称 200K → 100K（免费档保守取半）。生效前提：chatProcessing effectiveModel 的 provider
 *   兜底（方案 §1 收口 1）——否则默认路径 model id 为 undefined，表条目永远查不到（250K 回退掩盖）。
 */
export const MODEL_WINDOWS: Record<string, number> = {
    "glm-5.4": 250_000,
    "glm-5.3": 250_000,
    "glm-5.3-flash": 250_000,
    "glm-5.2": 250_000,
    "glm-4.7-flash": 100_000,
};

/** 解析指定模型的工作窗口：MODEL_WINDOWS 命中优先，未命中/未传模型回退全局 MAX_HISTORY_TOKENS。 */
export const resolveModelWindow = (model?: string): number => {
    const id = model?.trim();
    const hit = id ? MODEL_WINDOWS[id] : undefined;
    return typeof hit === "number" && hit > 0 ? hit : appConfig.MAX_HISTORY_TOKENS;
};

// —— 配置来源标注（第二梯队 #5 dump-config） ——

/** 每个「值由环境变量参与决定」的 appConfig 字段 → 变量名（dump-config 来源标注 + 文档校对用）。
 *  仅登记真实参与取值的变量；engine 白名单字段无 env 源（settings.json 专属），两者无交集。 */
export const ENV_SOURCES: Record<string, string> = {
    dataDir: "DEEPSEEKER_CODE_DATA_DIR",
    searchProvider: "SEARCH_PROVIDER",
    tavilyApiKey: "TAVILY_API_KEY",
    webFetchAllowPrivate: "WEB_FETCH_ALLOW_PRIVATE",
    parallelSafeTools: "DEEP_SEEK_PARALLEL_SAFE_TOOLS",
    workflowConcurrency: "DEEP_SEEK_WORKFLOW_CONCURRENCY",
    workflowMaxSteps: "DEEP_SEEK_WORKFLOW_MAX_STEPS",
    runCommandAutoBgMs: "RUN_COMMAND_AUTO_BG_MS",
    transcriptEvents: "DEEP_SEEK_TRANSCRIPT_EVENTS",
    inboxSteering: "DEEP_SEEK_INBOX",
    hookRewrite: "DEEP_SEEK_HOOK_REWRITE",
    verifyFenceMode: "DEEP_SEEK_VERIFY_FENCE",
    barrenBreaker: "DEEP_SEEK_BARREN_BREAKER",
    handoffKeep: "DEEP_SEEK_HANDOFF_KEEP",
    repeatBreaker: "DEEP_SEEK_REPEAT_BREAKER",
    thinkSpin: "DEEP_SEEK_THINK_SPIN",
    thinkSpinAt: "DEEP_SEEK_THINK_SPIN_AT",
    thinkSpinRoundTokens: "DEEP_SEEK_THINK_SPIN_ROUND_TOKENS",
    planStallBreaker: "DEEP_SEEK_PLAN_STALL_BREAKER",
};

/** 配置值来源标签：内置默认 / 环境变量 / 全局 settings.json / 项目 settings.json（后者覆盖前者）。 */
export type ConfigSource = "default" | "env" | "settings.global" | "settings.project";

/** 字段 → 生效值来源（模块加载期随 env 判定 + engine 合并过程记录；dump-config 输出用）。未记录 = default。 */
export const configSources: Record<string, ConfigSource> = {};

// env 源标注：变量已设且非空即记 env。反向语义开关设非 "0" 值时结果虽与默认相同，仍是 env 决定的——如实标注。
for (const [key, envName] of Object.entries(ENV_SOURCES)) {
    const v = process.env[envName];
    if (v !== undefined && v !== "") configSources[key] = "env";
}

// —— 用户可配置覆盖（settings.json 的 engine 段，白名单合并进 appConfig） ——

/**
 * settings.json 的 engine 段可覆盖的 appConfig 字段白名单 + 校验器。
 *  ★ 刻意只放「用户偏好类、低风险」字段；精调过的引擎参数（MAX_HISTORY_TOKENS / COMPACT_RATIO /
 *    maxReasoningRounds / KEEP_RECENT_UNITS / workflowPerStepChars）不在此列——暴露它们只会让用户越过
 *    已针对 DeepSeek-V4 调好的甜点区，造成可归因到产品的精度/延迟劣化。如需调整那些，改源码重编。
 *  ★ 白名单字段均为「行为偏好」（Undo 开关 / 隐私策略 / 保留天数 / 工具结果截断长度），无任意命令执行或
 *    自动放行能力，故 applyEngineOverrides 不经 includeProject 信任闸门——项目级 engine 段可直接生效
 *    （与 hooks/permissions 不同：后者涉及命令执行 / 权限放行，故必须 trust-gated）。
 *  校验器返回非 undefined 即采纳（含 boolean false），undefined 即非法（warn 后忽略）。
 */
const ENGINE_OVERRIDE_VALIDATORS: Record<string, (v: unknown) => unknown> = {
    undoEnabled: (v) => (typeof v === "boolean" ? v : undefined),
    undoBackupSensitive: (v) => (v === "skip" || v === "deny" || v === "allow" ? v : undefined),
    undoRetentionDays: (v) => (typeof v === "number" && v > 0 && Number.isFinite(v) ? v : undefined),
    traceRetentionDays: (v) => (typeof v === "number" && v > 0 && Number.isFinite(v) ? v : undefined),
    MAX_TOOL_RESULT_CHARS: (v) => (typeof v === "number" && v > 0 && Number.isFinite(v) ? Math.floor(v) : undefined),
    memoryExternal: (v) => (typeof v === "boolean" ? v : undefined), // 外部记忆桥接（只读接入其他 agent 规则文件；默认 false）
};
/** engine 段可覆盖的字段名（导出供可观测 / 文档校对）。 */
export const ENGINE_OVERRIDE_KEYS = Object.keys(ENGINE_OVERRIDE_VALIDATORS);

/**
 * 同步读取 settings.json 的 engine 段，把白名单字段合并进 appConfig（项目级覆盖全局）。
 *  ★ 在 config/index.ts 模块加载期执行——早于任何 import appConfig 的模块，故所有消费方拿到的都是合并后的值。
 *  容错：文件缺失静默跳过；解析 / 校验失败仅 warn，绝不抛（config 是最底层模块，抛了会全局崩）。
 */
const applyEngineOverrides = (cfg: typeof appConfig): void => {
    // scope 标签随合并过程写入 configSources（dump-config 来源标注）；项目级后应用 → 标注自然覆盖全局（最终赢家）。
    const paths = [
        { scope: "settings.global" as ConfigSource, configPath: path.join(cfg.dataDir, "settings.json") }, // 全局用户级
        { scope: "settings.project" as ConfigSource, configPath: path.join(process.cwd(), ".deepseeker-code", "settings.json") }, // 项目级（覆盖全局）
    ];
    for (const { scope, configPath } of paths) {
        let raw: string;
        try {
            raw = readFileSync(configPath, "utf-8");
        } catch {
            continue; // 文件不存在 → 静默跳过
        }
        let parsed: any;
        try {
            parsed = JSON.parse(raw);
        } catch (e: any) {
            console.warn(`⚠️ [engine] 配置解析失败（${configPath}）: ${e?.message ?? e}`);
            continue;
        }
        const engine = parsed?.engine;
        if (!engine || typeof engine !== "object") continue;
        for (const [key, validate] of Object.entries(ENGINE_OVERRIDE_VALIDATORS)) {
            if (!(key in engine)) continue;
            const valid = validate((engine as Record<string, unknown>)[key]);
            if (valid === undefined) {
                console.warn(`⚠️ [engine] ${key} 的值非法（${configPath}），已忽略`);
                continue;
            }
            (cfg as Record<string, unknown>)[key] = valid;
            configSources[key] = scope; // 值采纳即记来源（含值与默认相同的合法覆盖）
        }
    }
};

applyEngineOverrides(appConfig);