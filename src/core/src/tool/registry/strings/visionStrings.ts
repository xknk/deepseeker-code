/**
 * @file tool/registry/strings/visionStrings.ts
 * @description 借眼睛（#27）用户可见结果串双语词表（#27，2027-01-01）。
 *  范围公约：只收「结果/错误」这类上屏串；转述请求 prompt / 模型占位是模型面提示词工程串，
 *  保持中文不进词表（visionRelay.ts 内中文残留属预期）。
 *  键分两组：
 *   - UI 5 键（visionRelay*）：主链路（streamInference/chatProcessing）经 UIEvent 发给 CLI/webview，
 *     两宿主词表（cli/src/strings.ts、webview/strings.js）用同名键同文案——本表是 core 侧单一事实源；
 *   - read_image 键：fs.ts 工具结果直出（imageRelayedOk / imageRelayFail）。
 *  键集一致性由 tests/i18n-parity.test.ts 钉死（本表进 parity 钉表）。
 */
import { pickTable, type LocaleTable } from "@/common/locale.ts";

export const VISION_STRINGS = {
    zh: {
        // —— UI 5 键（与 cli/strings.ts、webview/strings.js 同名同文案）——
        visionRelayReading: (eye: string, n: number) => `🔍 正在借 ${eye} 读图（${n} 张）…`,
        visionRelayNoEye: (model: string, auxPart: string) => `⚠️ 图片内容没送进去——当前没有能看图的模型（${model} 不收图${auxPart}），换个能看图的模型或设 DEEP_SEEK_VISION_MODEL`,
        visionRelayCallFailed: (reason: string) => `⚠️ 读图失败（${reason}），图片内容没送进去；下轮自动重试一次，连败 3 次后本会话不再自动读图`,
        visionRelayNoEyeAux: (aux: string) => `，辅助模型 ${aux} 也不收图`,
        visionRelayNoEyeNoAux: () => `，也未配置辅助模型`,
        // —— read_image（fs.ts 结果串）——
        imageRelayedOk: (p: string, eye: string) => `🖼 [read_image] 图片 ${p} 已由 ${eye} 转述为文字（模型不支持直接看图；原图仍在工作区，可切换 vision 模型后重读看原件）。转述内容如下：\n`,
        imageRelayFail: (p: string, msg: string) => `[read_image] 图片读取失败：当前模型不支持图片输入，自动借眼睛转述也失败（${msg}）。图片未读取：${p}`,
    },
    en: {
        // —— UI 5 keys (mirrored verbatim in cli/strings.ts & webview/strings.js) ——
        visionRelayReading: (eye: string, n: number) => `🔍 Reading ${n} image(s) via ${eye}…`,
        visionRelayNoEye: (model: string, auxPart: string) => `⚠️ Image content was NOT delivered — no vision-capable model available (${model} rejects images${auxPart}). Switch to a vision model or set DEEP_SEEK_VISION_MODEL`,
        visionRelayCallFailed: (reason: string) => `⚠️ Image reading failed (${reason}); content NOT delivered. Auto-retry once next round; after 3 consecutive failures this session stops auto-reading`,
        visionRelayNoEyeAux: (aux: string) => `, aux model ${aux} rejects images too`,
        visionRelayNoEyeNoAux: () => `, no aux model configured`,
        // —— read_image (fs.ts result strings) ——
        imageRelayedOk: (p: string, eye: string) => `🖼 [read_image] Image ${p} was relayed to text via ${eye} (this model can't take image input; the original file stays in the workspace — switch to a vision model and re-read to see it). Transcript follows:\n`,
        imageRelayFail: (p: string, msg: string) => `[read_image] Failed to read image: this model rejects image input and the auto vision-relay also failed (${msg}). Image not read: ${p}`,
    },
} satisfies LocaleTable;

export const visionT = () => pickTable(VISION_STRINGS);
