/**
 * @file session/contentParts.ts
 * @description 多模态 content 助手模块：
 *  统一收拢「消息 content 可能是 string 或 OpenAI parts 数组」的读写假设，替代散落各处的 typeof 判断。
 *  设计红线：
 *  - 无附件时 toWireUserContent 返回原 string —— 「今天行为零变化」承诺的唯一实现点；
 *  - base64 绝不能进入 token 估算的 stringify 分支 / 归档索引正则扫描面 / 辅助模型摘要批，
 *    消费方一律先经本模块提取文本或降级占位符。
 */

import OpenAI from "openai";
import { activeProvider } from "@/llm/model.ts";
import { peekVisionCapability } from "@/llm/visionCapability.ts";

/** 转述 part 前缀（wire 形态标记，卡 B）：真源在此（visionRelay.ts 从本文件导入，避免循环依赖）。 */
export const VISION_RELAY_PREFIX = "⟦DSC:VISION_RELAY⟧";

/** 入站图片附件（webview/HTTP 随 UnifiedInboundMessage.attachments 携带）。 */
export interface InboundAttachment {
    /** 展示用文件名（可缺省，兜底 "image"）。 */
    name?: string;
    /** MIME 类型，必须是 image/* 才会被接受为 image_url part。 */
    mime: string;
    /** 纯 base64 数据（不含 dataURL 前缀）。 */
    base64: string;
    /** 已落盘的工作区绝对路径（webview vision 关闭时经 uploadImage 存档回填）；有值时非 vision wire 尾注携带，供图像识别 MCP 读图。 */
    path?: string;
}

/** OpenAI 协议单条 content part（直接复用 SDK 官方联合类型——与 Msg 的 content 字段天然兼容）。 */
export type WirePart = OpenAI.Chat.ChatCompletionContentPart;

/** 单张图片原始体积上限（字节），与 webview 上传通道既有阈值一致（base64 约 1.33 倍膨胀另计）。 */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/**
 * 提取消息 content 的纯文本视图：
 * - string 原样返回；
 * - parts 数组拼接全部 text part（空格 join，参照 systemInjections lastUserText 的既有做法）；
 * - 其它形态返回 ""。
 * 用于：locale 检测、firstPrompt、preview 文案、trace 埋点等一切只关心文本的消费点。
 */
export const msgText = (content: unknown): string => {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
        return content
            .filter((p: any) => typeof p?.text === "string")
            .map((p: any) => p.text)
            .join(" ");
    }
    return "";
};

/** 提取 content 里全部 image_url part 的 url（dataURL 形态）。 */
export const imageUrlsOf = (content: unknown): string[] => {
    if (!Array.isArray(content)) return [];
    return (content as any[])
        .filter((p: any) => p?.type === "image_url" && typeof p?.image_url?.url === "string")
        .map((p: any) => p.image_url.url);
};

/** 判定消息 content 是否携带图片 part。 */
export const hasImagePart = (content: unknown): boolean => imageUrlsOf(content).length > 0;

/**
 * 视觉降级占位文案（全局唯一，多处共用）：
 * - streamInference 的「400 自学习降级」重试分支（乐观直发被端点拒绝后折叠 image part）；
 * - content.ts enforceVisionGate 的历史重建折叠。
 * 「图片未送达」前缀为测试断言锚点，勿改。
 * ★ #27 借眼睛后：消息若已带转述 part，折叠文本用转述全文替代本占位（collapseToText）。
 */
export const VISION_DEGRADE_NOTE =
    "[图片未送达：当前模型不支持图片输入，系统已自动改用文本方式；原图仍在会话归档中，如需分析图片内容可配置图像识别工具读取存档路径，或由用户重新提供]";

/**
 * 视觉能力开关（判定优先级）——零配置多模态：默认乐观直发，能力靠端点实测自学习：
 * 1. env DEEP_SEEK_VISION 显式设置强开/强关（'1'/'true' 开，'0'/'false' 关）——用户覆盖权最高（逃生门）；
 * 2. 能力缓存有该模型记录（历史 400 自学习的产物，visionCapability.ts）→ 用缓存值；
 * 3. 缺省 → true（乐观直发）。名字启发式已退役：对"原生多模态但 id 无 vision/vlm 标记"的模型
 *    （deepseek-v4.1-flash 类）必然误判，而乐观误判的代价（不支持图的模型首次贴图吃一次 400）
 *    已由 streamInference 的自动降级重试兜住且之后永久记住。
 * ★ 调用时读取（非模块加载期缓存）：运行期 /model 切换、改 env、learn 写缓存均立即生效。
 */
export const isVisionEnabled = (modelId?: string): boolean => {
    const v = process.env.DEEP_SEEK_VISION;
    if (v === "1" || v === "true") return true;
    if (v === "0" || v === "false") return false;
    const effective = typeof modelId === "string" && modelId.trim() ? modelId.trim() : activeProvider.fallbackModel;
    return peekVisionCapability(effective) ?? true;
};

/** 单张图片折算 token 数（压缩判定 / EMA 校准口径）；env DEEP_SEEK_IMAGE_TOKENS 可覆盖，默认 1500。 */
export const estimateImageTokens = (): number => {
    const n = Number(process.env.DEEP_SEEK_IMAGE_TOKENS);
    // 容错：非法配置回落默认；下限 100 防 0/负数把图片计成免费
    return Number.isFinite(n) && n >= 100 ? Math.floor(n) : 1500;
};

/**
 * 构造 user 消息的 wire content——【无附件返回原 string】是多模态改造「今天行为零变化」的字节级实现点。
 *
 * 有附件时构造 OpenAI 兼容 parts（text part 在首位、图片随后）：
 * - 合法图片 → `{type:'image_url', image_url:{url:'data:<mime>;base64,<b64>'}}`；
 * - 单个附件无效（超限 / 非 image/* / 空数据）→ 跳过该图并把原因追加进文本尾注，不抛错中断整轮
 *   （宽容可见原则：一张坏图不应杀死整轮请求）；
 * - 全部图片均无效 → 退回含尾注的纯 text part 之外的整体降级 string（保持 string 形态最稳）。
 * 另：合法图片在 text 尾部附 `[图片: <name>]` 标签行，让纯文本视图（预览/归档/日志）可读。
 */
export const toWireUserContent = (text: string, attachments?: InboundAttachment[]): string | WirePart[] => {
    if (!Array.isArray(attachments) || attachments.length === 0) return text;
    const accepted: { name: string; url: string; path?: string }[] = [];
    const skipped: string[] = [];
    for (const a of attachments as InboundAttachment[]) {
        const name = typeof a?.name === "string" && a.name.trim() ? a.name : "image";
        const b64 = typeof a?.base64 === "string" ? a.base64 : "";
        if (!b64) { skipped.push(`🖼 图片 ${name} 已忽略：空数据`); continue; }
        if (!/^image\//.test(a?.mime || "")) { skipped.push(`🖼 图片 ${name} 已忽略：非图片类型`); continue; }
        if ((b64.length * 3) / 4 > MAX_IMAGE_BYTES) {
            skipped.push(`🖼 图片 ${name} 已忽略：超过 ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)}MB 上限`);
            continue;
        }
        accepted.push({ name, url: `data:${a.mime};base64,${b64}`, path: a.path });
    }
    // 被接受的图片统一在文本尾部留标签行（纯文本视图可读）；带落盘 path 时一并留档——
    // 乐观直发成功时模型可经工具复读原图，降级重试折叠后路径线索仍存活于 text part（MCP 中转不丢）
    const labels = accepted.map((p) => `🖼 [图片: ${p.name}${p.path ? ` | 存档: ${p.path}` : ""}]`);
    const footer = [...skipped, ...labels];
    const finalText = footer.length ? `${text}\n\n${footer.join("\n")}` : text;
    if (accepted.length === 0) return finalText;   // 全部无效：降级为含原因的 string
    const parts: WirePart[] = [
        { type: "text", text: finalText },
        ...accepted.map((p): WirePart => ({ type: "image_url", image_url: { url: p.url } })),
    ];
    return parts;
};

/** 报出 content 首个 image part 对应的存档路径（toWireUserContent 标签行的「存档: <path>」）。
 *  多图共用首图路径（多图单消息罕见，路径线索用于 memo 复用与 400 收集，误配无害）。 */
export const archivePathOf = (content: unknown): string | undefined => {
    if (!Array.isArray(content)) return undefined;
    for (const p of content as any[]) {
        if (p?.type === "text" && typeof p.text === "string") {
            const m = /存档: ([^\]｜\n]+)/.exec(p.text);
            if (m) return m[1].trim();
        }
    }
    return undefined;
};

/**
 * 入站 ingest 的双视图构造：同一条 user 消息拆出「模型所见（wire）」与「会话归档（archive）」。
 * - archive = toWireUserContent(text, attachments) —— 入站原件（含 image parts），落 transcript：
 *   供历史回放还原缩略图 / 会话列表预览 / 日后换 vision 模型复见；坏图的跳过原因也留在原件文本里。
 * - wire = 模型所见，喂 buildContextMessages：vision 开启时与 archive 同引用（行为与单轨制一致）；
 *   vision 关闭时降级为纯 string——原文 + 指引性尾注（当前模型无视觉；框架层会自动借眼睛转述，
 *   转述文本随后按 ⟦DSC:VISION_RELAY⟧ part 塞回本消息——#27 借眼睛），绝不给非 vision 端点发 parts。
 *   ★ #27：尾注不再引导「可配置图像识别 MCP」（本机通常没有；转述已由框架层自动接手）。
 * - modelId：生效模型名（调用方传 per-agent/会话覆盖，缺省回退全局 MODEL_NAME），供 vision 自动判定。
 * 无附件时两者均为原 string 引用（「今天行为零变化」的延续点）。
 */
export const toIngestContents = (
    text: string,
    attachments?: InboundAttachment[],
    modelId?: string,
): { wire: string | WirePart[]; archive: string | WirePart[] } => {
    const archive = toWireUserContent(text, attachments);
    if (!Array.isArray(attachments) || attachments.length === 0) return { wire: archive, archive };
    if (isVisionEnabled(modelId)) return { wire: archive, archive };
    const names = (attachments as InboundAttachment[]).map((a) => a?.name || "image").join("、");
    // 已落盘路径随 wire 尾注给模型（MCP 中转读图的线索）——只进模型视图，不回灌用户输入框
    const paths = (attachments as InboundAttachment[])
        .map((a) => (typeof a?.path === "string" && a.path ? `  ${a?.name || "image"} → ${a.path}` : ""))
        .filter(Boolean);
    const relay = paths.length
        ? `图片已存工作区：\n${paths.join("\n")}\n系统将自动借视觉模型把图片转述为文字（无需人工配置）。`
        : "系统将自动借视觉模型把图片转述为文字（无需人工配置）。";
    return {
        wire: `${text}\n\n🖼 收到图片附件（${names}）：当前模型不支持图片输入（视觉能力已按端点实测自动判定；可切换 vision 模型或设 DEEP_SEEK_VISION=1 强开）；${relay}`,
        archive,
    };
};

// ———— ⟦DSC:VISION_RELAY⟧ 转述 part 读写（#27 卡 B wire 形态；纯函数，不含网络） ————

/** 判定 text part 是否转述 part（唯一判据=前缀；与其余消费者共享同一识别口径）。 */
export const isRelayPart = (p: any): boolean => p?.type === "text" && typeof p?.text === "string" && p.text.startsWith(VISION_RELAY_PREFIX);

/** 消息 content 是否已携带转述 part（string content 恒 false）。 */
export const hasRelayPart = (content: unknown): boolean => Array.isArray(content) && content.some(isRelayPart);

/**
 * 报出消息 content 里全部转述 part 的文本（剥前缀；无则 ""）。
 * 折叠/摘要消费方用它把图的内容带进纯文本视图——转述本身就是消息文本的一部分。
 */
export const relayTextsOf = (content: unknown): string => {
    if (!Array.isArray(content)) return "";
    return (content as any[]).filter(isRelayPart).map((p) => p.text.slice(VISION_RELAY_PREFIX.length).replace(/^\s*/, "")).join("\n");
};

/** 报出全部转述 part（浅拷贝新数组；无转述返回原引用零开销——发送侧「vision 模型抠转述」用）。 */
export const stripRelayParts = (m: any): any => {
    if (!m || !Array.isArray(m.content) || !hasRelayPart(m.content)) return m;
    return { ...m, content: m.content.filter((p: any) => !isRelayPart(p)) };
};

/**
 * 转述文本构造成带标记的 text part：`⟦DSC:VISION_RELAY⟧（已由 <eye> 读取）\n<全文>`。
 * 纯数据（不写 transcript、不发网络）；落盘与内存注入由调用方（400 分支 / 入站点）做。
 */
export const makeRelayPart = (eye: string, text: string): WirePart => ({
    type: "text",
    text: `${VISION_RELAY_PREFIX}（已由 ${eye} 读取）\n${text}`,
});

/**
 * 把转述 part 追加进既有消息（塞回原消息，卡 B 拍板①——不新开消息）：
 * - string content → 升级 parts 数组（text part 在首位、转述殿后——无图降级路径的落盘形态）；
 * - parts content → 转述追加在末尾（图片 part 之后）；
 * - 已带同款转述（幂等保护）或转述空文本 → 原引用直通。
 */
export const appendRelayPart = (m: any, eye: string, text: string): any => {
    if (!m || !text) return m;
    if (Array.isArray(m.content) && hasRelayPart(m.content)) return m; // 幂等：已有转述不重复塞
    if (Array.isArray(m.content)) return { ...m, content: [...m.content, makeRelayPart(eye, text)] };
    return { ...m, content: [{ type: "text", text: String(m.content ?? "") }, makeRelayPart(eye, text)] };
};

/**
 * 把消息里的 image_url part 替换为文本占位符（浅拷贝新消息，原对象不动）：
 * - 已是占位结果（无图）时返回原引用，零开销直通；
 * - 供两处使用：辅助模型摘要批降级（degradeImagesForAux）、decay 旧单元折叠（占位文案不同）。
 */
export const replaceImageParts = (m: any, note: string): any => {
    if (!m || !Array.isArray(m.content)) return m;
    let touched = false;
    const parts = m.content.map((p: any): any => {
        if (p?.type === "image_url") { touched = true; return { type: "text", text: note }; }
        return p;
    });
    if (!touched) return m;
    return { ...m, content: parts };
};

/**
 * 把数组 content 折叠回纯 string（text part 依序拼接，含图时追加占位尾注）：
 * - 非数组 content 原引用直通（零开销）；无图数组仅拼接文本；
 * - 供两类 text-only 消费面使用：辅助模型摘要批（degradeImagesForAux）、vision 关闭时的
 *   主模型重建视图（content.ts 兜底闸门）。
 * ★ 动机：数组形态（哪怕纯 text parts）对非多模态端点是未验证表面——摘要批一旦被拒，
 *   压缩路径三连败触发物理熔断；续跑贴图会话则每轮 400。string 是零风险且更省 token 的形态。
 */
export const collapseToText = (m: any, imageNote?: string): any => {
    if (!m || !Array.isArray(m.content)) return m;
    const text = msgText(m.content);
    // ★ #27：已带转述 part 时图片内容已在 msgText 拼接结果里——不再追加 imageNote 占位（转述优先）
    if (imageNote && hasImagePart(m.content) && !hasRelayPart(m.content)) {
        return { ...m, content: text ? `${text} ${imageNote}` : imageNote };
    }
    return { ...m, content: text };
};

/** 摘要批专用：送辅助模型（text-only）前折叠为纯 string（图片降为归档占位尾注）。 */
export const degradeImagesForAux = (m: any): any => collapseToText(m, "[图片已归档]");

/**
 * read_image 跟随消息构造器（纯函数）：把工具结果附带的 images 组装成一条独立 user 消息的
 * parts 数组（text part 在首位、图片随后，与入站贴图同构）。
 * ★ 为什么不塞进 tool 消息：OpenAI 兼容端点不接受 tool role 携带 image part（直发即 400）——
 *   由调度层在本波工具全部 flush 完之后统一注入（assistant → tool… → user(图) 顺序合法）。
 *   下游既有闸门全兼容：vision 关闭折叠 / 跨 run 衰减折叠 / 估算按张计价，均按 parts 数组通用处理。
 */
export const buildImageFollowUpParts = (
    images: NonNullable<import("@/tool/type.ts").ToolExecuteResult["images"]>,
): WirePart[] => {
    const labels = images
        .map((img, i) => `  ${i + 1}. ${img.name || "image"}（${img.mime}）`)
        .join("\n");
    return [
        {
            type: "text",
            text: `（系统注入：上一条工具结果读取了 ${images.length} 张图片，附于本消息供视觉分析。若看不清或无法读取，请告知用户当前模型可能不支持图片输入。）\n${labels}`,
        },
        ...images.map((img) => ({
            type: "image_url" as const,
            image_url: { url: `data:${img.mime};base64,${img.base64}` },
        })),
    ];
};
