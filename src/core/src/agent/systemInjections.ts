/**
 * @file agent/systemInjections.ts
 * @description runAgent setup 期纯函数 prepareToolsAndInjections：
 *  工具过滤（planMode/env）+ schema 清洗 + 摘要槽预留 + 系统 prompt fence 注入（locale/outputStyle/
 *  skills/agents/projectGuide/memory）。
 *
 *  从 runAgent 抽出（原 setup 内联逻辑）。validationCtx 在此内部构造（其字段全来自 options + events wrapper，
 *  主循环不再需要为 setup 单独构造）。纯数据契约：无 yield；保留 fence 注入原地改 message 的副作用
 *  （幂等、不动 message 下标、不破坏 DeepSeek 隐式前缀缓存）。返回 { rawTools, cleanedToolSchemas, toolsTokens }
 *  供主循环推理（cleanedToolSchemas）、工具执行（rawTools）与 token 口径修正（toolsTokens）复用。
 */
import type OpenAI from "openai";
import { RunAgentOptions, RunAgentEvents } from "./type.ts";
import { ToolContext } from "@/tool/index.ts";
import { appendPlanControlTools } from "./planMode.ts";
import { filterByEnvironment } from "./toolFilter.ts";
import { ensureSummarySlot } from "./truncate.ts";
import { injectSkillCatalog } from "@/skills/inject.ts";
import { injectAgentCatalog } from "@/agents/inject.ts";
import { injectProjectGuide } from "@/projectGuide/inject.ts";
import { injectOutputStyle } from "@/outputStyles/inject.ts";
import { injectMemory } from "@/memory/inject.ts";
import { injectComputerGuidance, isComputerUseEnabledForSession } from "@/tool/computerSession.ts";
import { injectMarkedBlock, detectTextLocale, type Locale } from "@/common/index.ts";

// ★ 工具 schema 清洗 + token 粗估的逐工具 memo（2026-09-15）：原实现每次 runAgent setup 都对全部
//   工具 map 重建 cleaned 对象 + JSON.stringify(~40KB) 算 toolsTokens；spawn_agent / run_workflow 扇出
//   时按子 agent 数线性放大。缓存键 = raw 工具对象引用——注册表工具是模块级单例、MCP 工具发现后
//   稳定，重复 run 直接复用；工具对象换新（MCP 重新发现）自动 miss 重算，永不陈旧。
//   ★ 逐字节一致（硬约束：toolsTokens 进压缩阈值与校准分母，漂移即改压缩时机→击穿前缀缓存节奏）：
//     cleaned 对象字段固定（type/function{name,description,parameters}）且逐次构造相同；
//     toolsTokens 用恒等式 JSON.stringify(arr).length = Σlen(JSON.stringify(元素)) + (n-1) 个逗号 + 2 个
//     方括号（n≥1 时 = Σ+ n + 1；空数组 "[]" = 2）——逐元素与整体走同一序列化器，求和恒等。
//     前提（与原实现相同）：schema 对象注册后视为不可变（registry/MCP 均整体换新、无原地改写）。
const cleanedSchemaCache = new WeakMap<object, { cleaned: any; fragment: string }>();
const cleanToolSchema = (t: any): { cleaned: any; fragment: string } => {
    let entry = cleanedSchemaCache.get(t);
    if (!entry) {
        const cleaned = {
            type: t.type,
            function: { name: t.function.name, description: t.function.description, parameters: t.function.parameters }
        };
        entry = { cleaned, fragment: JSON.stringify(cleaned) };
        cleanedSchemaCache.set(t, entry);
    }
    return entry;
};

/**
 * setup 期：工具表裁剪 + schema 清洗 + 摘要槽 + fence 注入。
 * @param message  会话消息数组（原地修改：ensureSummarySlot 预留 message[1]、各 inject 追加到 message[0]）
 * @param options  runAgent 运行配置（取 toolSchemas/locale/outputStyle 及 validationCtx 所需字段）
 * @param events   安全包装后的埋点回调（主循环已 try/catch 包裹，透传给 validationCtx 供 filterByEnvironment 用）
 * @returns { rawTools, cleanedToolSchemas, toolsTokens } —— rawTools 含内部字段（safetyLevel/审批/锁等）供工具执行；
 *          cleanedToolSchemas 仅留 OpenAI 协议所需字段供模型推理；toolsTokens 为 schema 常数项 token 粗估（P2 口径）。
 */
export const prepareToolsAndInjections = async (
    message: OpenAI.Chat.ChatCompletionMessageParam[],
    options: RunAgentOptions,
    events: RunAgentEvents,
): Promise<{ rawTools: any[]; cleanedToolSchemas: any[]; toolsTokens: number }> => {
    const { toolSchemas, locale, outputStyle } = options;
    // ★ P0-A 计划模式工具表策略：两态统一走 appendPlanControlTools——工具表全会话
    //   恒定，保 DeepSeek 前缀缓存（tools 序列化在请求头部，裁表翻转 = 全历史 re-prefill 两次）；
    //   计划期写工具改由 processToolCall 执行层按工具声明 planAllowed 拒绝。
    //   （★ 卡 3，2026-11-24：schema 档回退旧裁表路径已删。）
    //   非计划模式：注入 enter_plan_mode + exit_plan_mode 供模型自主进入计划/提交方案（见 agent/planMode.ts）。
    const rawToolsPreEnv = appendPlanControlTools(toolSchemas ?? []);
    // ★ validateEnvironment：喂给模型前剔除环境不满足的工具（如无 API key 的 web_search 自动隐藏）
    const validationCtx: ToolContext = {
        sessionId: options.sessionId,
        cwd: options.cwd ?? process.cwd(),
        abortSignal: options.abortSignal,
        depth: options.depth ?? 0,
        keepRecentUnits: options.keepRecentUnits,
        compactRatio: options.compactRatio,
        modelWindow: options.modelWindow,
        parentSystemPrompt: options.parentSystemPrompt,
        events,
        onUIEvent: options.onUIEvent,
        requestApproval: options.requestApproval,
        requestQuestion: options.requestQuestion,
        ideAction: options.ideAction, // ★ ide_* 三工具 validateEnvironment 据此判定自隐藏（CLI/HTTP 宿主无钩子 → 不暴露）
    };
    const rawTools = await filterByEnvironment(rawToolsPreEnv, validationCtx);
    // 格式化工具消息（剔除 safetyLevel/审批/锁等内部字段，只留 OpenAI 协议所需：type/function{name,description,parameters}）。
    //   逐工具 memo（cleanToolSchema，见文件头缓存说明）：命中返回同一 cleaned 引用（调用方只读），miss 才重建。
    const cleanedEntries = rawTools.map((t: any) => cleanToolSchema(t));
    const cleanedToolSchemas = cleanedEntries.map(e => e.cleaned);
    // ★ P2 口径：工具 schema 常数项（token 粗估，ASCII JSON ≈ 4 字节/token）。真实 prompt_tokens 含这段
    //   而 estimateTokens(messages) 不含——供 runAgent 校准分母与 ensureFitsWindow 压缩阈值显式计入。
    //   fragment 求和替代整体 stringify（恒等式见 cleanToolSchema 缓存说明），数值与原实现逐位一致。
    const schemaJsonLen = cleanedEntries.length === 0
        ? 2 // JSON.stringify([]) === "[]"
        : cleanedEntries.reduce((sum, e) => sum + e.fragment.length, 0) + cleanedEntries.length + 1;
    const toolsTokens = Math.round(schemaJsonLen / 4);
    // 预留系统提示词和摘要存放区域（message[1] 槽，被 ensureFitsWindow/ensureSummarySlot 强依赖——勿改前两个下标）
    ensureSummarySlot(message);
    // ★ P0-4 前缀稳定性：计划模式约束已静态化进 SYSTEM_PROMPT，不再随 planMode 状态改写 message[0]
    //   （改写会破坏 DeepSeek 隐式前缀缓存）。模式强制：由 processToolCall 执行层按
    //   工具声明 planAllowed 拒绝写工具（工具表恒定）。
    // 回复语言：按「本轮 user 消息语言自动推断 ?? 显式 locale」注入强引导（fence 机制）。
    //   检测优先：用户切英文提问即得英文回复，无需记 /lang；/lang 降级为无信号轮（纯代码/符号输入）
    //   的兜底，并继续控制 CLI 界面文案。message[0] 每轮由 buildContextMessages 全新重建、fence 重注入，
    //   故语言翻转不撞会话首锁；代价是 hint 字节变化 → 前缀缓存破一次（语言切换的合理代价，罕见）。
    //   hint 明确覆盖全部用户可见产出（正文/中间叙述/todo 项/计划方案/代码注释/提交信息），并要求
    //   「不受工具结果与系统指令语言影响」——否则占压倒多数的中文上下文会把英文输出拖回混排。
    const LOCALE_HINTS: Record<Locale, string> = {
        zh: "始终用中文输出所有面向用户的内容：你的回复、中间叙述、todo 任务项标题、通过 exit_plan_mode 提交的方案文本、代码注释与提交信息。代码标识符保持原样；工具结果与系统指令可能夹杂其他语言——必要时照引原文，但你自己的叙述与解释一律用中文。",
        en: "Always produce ALL user-facing output in English: your replies, interim narration, todo item titles, the plan text you submit via exit_plan_mode, code comments, and commit messages. Keep code identifiers as-is; tool results and system instructions may arrive in Chinese — quote them verbatim where needed, but your own narration and explanations must stay in English.",
    };
    const lastUserText = (() => {
        // 剔除 harness 合成行（🖼 图片标签/降级尾注）——不是用户语言信号：纯贴图无文字轮次只剩标签行，
        // 混入会把无信号轮误判成 en；标签里的路径噪声另由 detectTextLocale 剥离（双保险、各管一层）。
        const dropSyntheticLines = (t: string) =>
            t.split("\n").filter((l) => !l.trimStart().startsWith("🖼")).join("\n").trim();
        for (let i = message.length - 1; i >= 0; i--) {
            const m: any = message[i];
            if (m?.role !== "user") continue;
            const c = m.content;
            if (typeof c === "string") return dropSyntheticLines(c);
            if (Array.isArray(c)) return dropSyntheticLines(c.filter((p: any) => typeof p?.text === "string").map((p: any) => p.text).join(" "));
            return "";
        }
        return "";
    })();
    const effLocale = detectTextLocale(lastUserText) ?? locale;
    if (effLocale) injectMarkedBlock(message, "⟦DSC:LOCALE⟧", LOCALE_HINTS[effLocale]);
    // ★ P2-16 输出风格：按 outputStyle 幂等注入 persona 正文（fence 机制，run 内锁定零漂移；
    //   跨 run 源不变则重建逐字节复现 → 不破坏前缀缓存）
    injectOutputStyle(message, outputStyle);
    // ★ Skills：把【可用技能目录】幂等注入系统提示词（fence 机制，不动 message 下标）
    injectSkillCatalog(message);
    injectAgentCatalog(message);
    injectProjectGuide(message);
    // ★ 持久记忆：把【记忆索引】幂等注入系统提示词（仅一行/条，省 token；需要全文时模型调 memory_read）。
    //   fence 机制，不动 message 下标；带 sessionId 启用 M2 会话级快照冻结——会话中途写记忆不再改写
    //   message[0]（前缀缓存不被击穿），新记忆下一会话生效。
    injectMemory(message, options.sessionId);
    // ★ computer-use 使用守则（feat/computer-use P2）：工具面开启的会话注入一次——fence 幂等 +
    //   开关按 sessionId 冻结 → 跨 run 字节恒定，不破前缀缓存。承载方案 §4 P2 提示词面（grounding
    //   自检/截图节流/失败换路径，工单 §九发现 3 效率对策）；非 win32 或开关关 = 不注入（零影响）。
    if (process.platform === "win32" && await isComputerUseEnabledForSession(options.sessionId)) {
        injectComputerGuidance(message);
    }
    return { rawTools, cleanedToolSchemas, toolsTokens };
};
