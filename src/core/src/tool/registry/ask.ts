/**
 * @file tool/registry/ask.ts
 * @description P2-12 结构化提问工具：让模型经 ask_question 向用户主动提出多选问题，由用户在交互宿主
 *  （CLI 模态）作答后把选择回灌为工具结果。适用于「方案二选一」「缺关键决策需用户拍板」「澄清歧义」等
 *  本该由用户决定的场景，避免模型自行臆断。
 *
 *  机制：execute 调 ctx.requestQuestion（宿主钩子，与 requestApproval 同构：阻塞至用户作答）。
 *  未注入钩子时（headless / 未支持宿主）优雅降级——返回提示让模型改用纯文本提问，不阻断流程。
 *  不走审批网关（SAFE：提问本身无副作用）；isSync:true（阻塞至作答）。
 *  不参与 P0-1 并行调度（parallelizable:false 声明否决，canParallelize 读声明）——避免与审批模态并发弹窗。
 */
import { toolFailure, CustomTool, ToolContext, ToolSafetyLevel } from "../type.ts";
import { askT } from "./strings/askStrings.ts";   // ★ #15 屏显串双语（2026-12-03）

/** ask_question 工具集（当前仅 ask_question）。 */
export const askTools: CustomTool[] = [
    {
        type: "function",
        function: {
            name: "ask_question",
            // ★ P1-6 声明化：阻塞等用户作答，不参与并行调度（原 canParallelize 按名排除退役为声明否决）
            parallelizable: false,
            // ★ awaitsUser（2026-12-24 真机事故）：execute 内挂模态等用户作答，合法长等——非流式 120s
            //   安全网对本工具豁免（旧形态：用户想久了被熔断，模态还挂着、作答 resolve 了孤儿 promise，
            //   模型收到「工具 hang 超时」自作主张按推荐项走，用户答案蒸发）
            awaitsUser: true,
            description: [
                "向用户提出多选问题并等待作答：技术方案二选一、路径取舍、范围确认等需用户拍板的决策或歧义澄清——勿用于能从代码/上下文自行确定的问题。",
                "2-4 个选项（label + 可选 description）；multiSelect=true 多选（默认单选）。用户取消返回空选择（改用默认或重新提问）。",
                "宿主模态恒有「Other」自由输入档：需要用户提供选项之外的资料（token、路径、链接等）时，把它设计成一个选项即可，用户会经 Other 粘贴文本回传（结果含「补充输入」字样）。",
                "仅交互式环境可用；结果提示「不支持」时改用纯文本提问。",
            ].join("\n"),
            parameters: {
                type: "object",
                properties: {
                    question: { type: "string", description: "问题正文（完整、明确，直接展示给用户）" },
                    options: {
                        type: "array",
                        description: "2-4 个选项",
                        items: {
                            type: "object",
                            properties: {
                                label: { type: "string", description: "选项简短标签（展示 + 回传，建议 ≤12 字）" },
                                description: { type: "string", description: "选项说明（可选，解释该选项的含义/影响/取舍）" },
                            },
                            required: ["label"],
                        },
                        minItems: 2,
                        maxItems: 4,
                    },
                    multiSelect: { type: "boolean", description: "是否多选（默认 false 单选）" },
                },
                required: ["question", "options"],
            },
            safetyLevel: ToolSafetyLevel.SAFE,
            isSync: true,
            async execute(args: { question?: string; options?: { label?: string; description?: string }[]; multiSelect?: boolean }, ctx?: ToolContext) {
                const question = (args?.question ?? "").trim();
                const options = Array.isArray(args?.options) ? args.options : [];
                const cleanOptions = options
                    .map(o => ({ label: String(o?.label ?? "").trim(), description: o?.description ? String(o.description).trim() : undefined }))
                    .filter(o => o.label);
                if (!question) return toolFailure(askT().questionRequired);
                if (cleanOptions.length < 2 || cleanOptions.length > 4) return toolFailure(askT().optionsRange);

                // ★ 卡 4（2026-12-30 计划模式对齐 Claude Code）：自动模式（permissionMode==='auto'）不弹
                //   阻塞模态——自动选第一个选项（约定第一个选项是模型的建议），回执告知模型按建议继续并
                //   把问题补记进方案文件；这条结果同时就是界面上「不打断的提示」（问题 + 所选项随工具结果
                //   行展示），宿主无需改提问模态。分流先于 requestQuestion 检查：无宿主通道（台架/无人值守）
                //   也按建议继续，不卡。非自动模式行为逐字节不变。（schema description 是缓存前缀，本批不动——
                //   自动模式语义由回执文案传达。）
                if (ctx?.permissionMode === "auto") {
                    const picked = cleanOptions[0]!;
                    return askT().autoSuggested(question, picked.label);
                }

                if (!ctx?.requestQuestion) {
                    // 工具未能履职（宿主无结构化提问通道）→ 按失败处理（ok=false），文案引导模型回退纯文本
                    // ★ #28 卡 1：awaitingUser 标记——没拿到回答，收尾提醒闸据此不推「继续推进」类提醒
                    return { ...toolFailure(askT().notSupported), awaitingUser: true };
                }

                let answer: { selected: string[]; freeText?: string };
                try {
                    answer = await ctx.requestQuestion({
                        question,
                        options: cleanOptions,
                        multiSelect: !!args?.multiSelect,
                    });
                } catch (e: any) {
                    // ★ #28 卡 1：提问通道异常同属「没拿到回答」
                    return { ...toolFailure(askT().askException(e?.message ?? String(e))), awaitingUser: true };
                }

                const t = askT();
                if (!answer.selected || answer.selected.length === 0) {
                    // Other 自由输入：selected 为空但 freeText 有值 = 用户经 Other 档键入的原文，不是取消
                    const free = (answer.freeText ?? "").trim();
                    if (free) return t.freeTextOnly(free);
                    // ★ #28 卡 1：用户取消未选 = 没拿到回答（结构化 success + awaitingUser，不靠文案嗅探）
                    return { content: t.cancelled, status: "success" as const, awaitingUser: true };
                }
                const free = (answer.freeText ?? "").trim();
                if (free) {
                    const selPart = answer.selected.map(s => t.quote(s)).join(t.joinMark);
                    return t.selectedWithFree(selPart, free);
                }
                return args?.multiSelect
                    ? t.selectedMulti(answer.selected.length, answer.selected.map(s => t.quote(s)).join(t.joinMark))
                    : t.selectedOne(answer.selected[0]);
            },
        },
    },
];
