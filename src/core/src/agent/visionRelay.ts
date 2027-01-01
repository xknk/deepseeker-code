/**
 * @file agent/visionRelay.ts
 * @description 借眼睛（#27）：看不了图的模型自动把图交给能看图的「眼睛」模型转述成文字。
 *
 *  甲方口径（路线 #27 用户原话）：「不支持时应该调用 mcp 啊」——本模块与之同构：框架层每次必走，
 *  不靠模型自己想起来调。规格：.ai-docs/借眼睛-2027-01-01.md（三拍板）。
 *
 *  职责与取舍（全部落在本文件，三处丢图点只做接线）：
 *  - 眼睛选择 resolveVisionRelayModel：env DEEP_SEEK_VISION_MODEL（用户覆盖权最高）>
 *    生效模型所属厂的辅助模型（经 resolveProviderForModel 六步——**不能取 activeProvider.auxModel**，
 *    默认厂与生效模型可能不同厂、默认厂也可能不通）> 视为没有可用眼睛。
 *    眼睛===生效模型（自己看自己，转述无意义）或眼睛已记「不收图」→ null。
 *    ★ 哪个模型当眼睛：优先 auxModel（跨厂路由按模型 id 走），缺 aux 时回退主模型（本文件任务书口径，
 *      回退体现在 resolveProviderForModel 对厂条目的解析，配置注释写在此处，不新增配置项）。
 *  - relayImage：复用眼睛厂 streamChat（无独立非流式接口；流式拉满当非流式用）——首条 text part
 *    携带 dataURL 图片（与入站同构），要求逐字转写图中文字、说明版面与控件；末包 usage 经
 *    onAuxUsage(kind='vision', 眼睛模型) 归因（不混主循环）。
 *  - 开关 DEEP_SEEK_VISION_RELAY=0：全短路（三处丢图点回退现状行为，红线：单测反向钉）。
 *  - replay 厂：路由第 1 步恒回 activeProvider=replay（红线 S7：回放不发网络）→ 眼睛=null。
 *  - 复用 memo：同一张图（存档路径优先，无路径按内容 sha256 前 16 位）本 run 内不重复花钱；
 *    跨重启按「消息已带转述 part」判复用（不落盘哈希表）。
 */
import { createHash } from "node:crypto";
import { Msg } from "@/session/contextCore.ts";
import { WirePart } from "@/session/contentParts.ts";
import { resolveProviderForModel } from "@/llm/providerRoute.ts";
import { activeProvider } from "@/llm/model.ts";
import { peekVisionCapability } from "@/llm/visionCapability.ts";
import type { ProviderStreamChunk, ProviderUsage } from "@/llm/provider.ts";
import type { AuxUsageReporter } from "./type.ts";

/** 转述 part 前缀（wire 形态标记，卡 B）：前端画法/折叠/互斥取舍都按它识别。 */
export const VISION_RELAY_PREFIX = "⟦DSC:VISION_RELAY⟧";

/** 每 run 总转述调用封顶（写死不设 env——防误配放大花费，规格 §八.5）。 */
export const VISION_RELAY_RUN_BUDGET = 5;
/** 单批并行转述并发上限（规格 §八.7；flash 限频未知，保守起步）。 */
export const VISION_RELAY_POOL = 3;
/** 会话级调用类连败上限：连败 N 次后本会话不再自动读图（防雪崩烧钱，卡 D）。 */
export const VISION_RELAY_SESSION_FAIL_CAP = 3;

/** 借眼睛总开关（默认开；=0 关——三处丢图点回退现状，逐字节零变化承诺的反向验证项）。 */
export const isVisionRelayEnabled = (): boolean => process.env.DEEP_SEEK_VISION_RELAY !== "0";

/**
 * 眼睛解析（乐观试判定链，卡 A；配置注释落点——哪个模型当眼睛：优先 auxModel、缺 aux 回退主模型）。
 * @param effectiveModelId 本轮生效模型 id（undefined 回退默认厂 fallbackModel 口径）。
 * @returns 眼睛模型 id；null = 没有可用眼睛（含 env 关 / replay 厂 / 眼睛=生效模型 / 眼睛已记不收图）。
 */
export const resolveVisionRelayModel = (effectiveModelId?: string): string | null => {
    if (!isVisionRelayEnabled()) return null;
    const activeId = activeProvider.id;
    if (activeId !== "deepseek" && activeId !== "zhipu") return null; // replay / 测试注入厂：路由整体关闭，回放零网络
    const eff = typeof effectiveModelId === "string" && effectiveModelId.trim() ? effectiveModelId.trim() : activeProvider.fallbackModel;
    // 1) 用户显式指定（覆盖权最高；不看是否等于生效模型——用户点名谁就是谁）
    const envModel = process.env.DEEP_SEEK_VISION_MODEL?.trim();
    if (envModel) return peekVisionCapability(envModel) === false ? null : envModel;
    // 2) 生效模型所属厂的辅助模型（跨厂路由按模型 id 走；缺 aux 的厂——如 deepseek 缺省未配——回退主模型）
    const home = resolveProviderForModel(eff);
    const eye = home.auxModel?.trim() || home.fallbackModel;
    // 3) 眼睛就是生效模型（自己看自己）或眼睛已记「不收图」→ 没有可用眼睛
    if (eye === eff) return null;
    if (peekVisionCapability(eye) === false) return null;
    return eye;
};

/** 判定错误形态：配置类（结构性没有眼睛）vs 调用类（运行时失败，卡 D 分流口径）。 */
export const isVisionRelayConfigError = (e: unknown): boolean => {
    const anyE = e as any;
    // provider 缺 key（openai SDK configuration 阶段抛出，无 HTTP status）
    return anyE?.status === undefined && typeof anyE?.message === "string" && /api key/i.test(anyE.message);
};

/** 转述单张图的结果。 */
export type RelayResult =
    | { ok: true; text: string }
    | { ok: false; failKind: "config" | "call"; reason: string };

/** 转述请求 prompt（模型面工程串，中文写死不进词表——照 VISION_DEGRADE_NOTE 惯例）。 */
const RELAY_PROMPT =
    "（系统注入）请逐字转写这张图片中的全部文字内容，并说明版面布局与界面控件（按钮/输入框/菜单等）。只描述图片中真实存在的内容，不要猜测或补充图外信息。";

/**
 * 转述单张图（非流式语义 = streamChat 拉满）：图走首条 text part 的 dataURL（与入站同构），
 * usage 末包经 onAuxUsage(kind='vision') 归因（带眼睛模型——runLedger 跨厂计价键）。
 * 失败归类：无 key/配置断裂 → 'config'；超时/限流/报错 → 'call'。
 */
export const relayImage = async (
    eyeModel: string,
    dataUrl: string,
    opts: { signal?: AbortSignal; onAuxUsage?: AuxUsageReporter } = {},
): Promise<RelayResult> => {
    const messages: Msg[] = [{
        role: "user",
        content: [
            { type: "text", text: RELAY_PROMPT },
            { type: "image_url", image_url: { url: dataUrl } },
        ] as WirePart[],
    }];
    const provider = resolveProviderForModel(eyeModel);
    let text = "";
    let usage: ProviderUsage | undefined;
    try {
        for await (const chunk of provider.streamChat(messages, undefined, { model: eyeModel, signal: opts.signal })) {
            if (chunk.kind === "text") text += chunk.text;
            else if (chunk.kind === "usage") usage = chunk.usage;
        }
    } catch (e) {
        if ((e as any)?.name === "AbortError" || opts.signal?.aborted) {
            return { ok: false, failKind: "call", reason: "已中止" };
        }
        if (isVisionRelayConfigError(e)) {
            return { ok: false, failKind: "config", reason: String((e as any)?.message ?? e).slice(0, 200) };
        }
        return { ok: false, failKind: "call", reason: String((e as any)?.message ?? e).slice(0, 200) };
    }
    if (opts.onAuxUsage) opts.onAuxUsage(usage, "vision", eyeModel);
    const trimmed = text.trim();
    if (!trimmed) return { ok: false, failKind: "call", reason: "眼睛模型返回空转述" };
    return { ok: true, text: trimmed };
};

/** run 级复用 memo：图标识（存档路径 | sha256 前 16 位）→ 转述文本（会话内存态，不落盘）。 */
export type VisionRelayMemo = Map<string, string>;

/** 图标识：存档路径优先，无路径按 base64 内容哈希（规格 §八.6）。 */
export const relayKeyOf = (dataUrl: string, archivePath?: string): string => {
    if (archivePath) return `p:${archivePath}`;
    const b64 = dataUrl.includes(",") ? dataUrl.slice(dataUrl.indexOf(",") + 1) : dataUrl;
    return `h:${createHash("sha256").update(b64).digest("hex").slice(0, 16)}`;
};

/**
 * 并行转述一批图（并发 ≤3，卡 A）：带 memo 复用（命中零调用零花费）、run 预算封顶（超出预算的图
 * 返回调用类失败「超出本轮转述预算」——与真实调用失败同一占位出口）。结果顺序与入参一一对应。
 */
export const relayImagesPool = async (
    items: { dataUrl: string; archivePath?: string }[],
    opts: { eye: string; memo?: VisionRelayMemo; budgetLeft?: number; signal?: AbortSignal; onAuxUsage?: AuxUsageReporter },
): Promise<RelayResult[]> => {
    const memo = opts.memo;
    let budget = opts.budgetLeft ?? VISION_RELAY_RUN_BUDGET;
    const results: RelayResult[] = new Array(items.length);
    let cursor = 0;
    const worker = async (): Promise<void> => {
        while (cursor < items.length) {
            const i = cursor++;
            const { dataUrl, archivePath } = items[i];
            const key = relayKeyOf(dataUrl, archivePath);
            const hit = memo?.get(key);
            if (hit !== undefined) { results[i] = { ok: true, text: hit }; continue; }
            if (budget <= 0) { results[i] = { ok: false, failKind: "call", reason: "超出本轮转述预算" }; continue; }
            budget--;
            const r = await relayImage(opts.eye, dataUrl, { signal: opts.signal, onAuxUsage: opts.onAuxUsage });
            if (r.ok && memo) memo.set(key, r.text);
            results[i] = r;
        }
    };
    await Promise.all(Array.from({ length: Math.min(VISION_RELAY_POOL, Math.max(1, items.length)) }, worker));
    return results;
};
