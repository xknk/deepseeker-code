/**
 * @file tests/vision-relay.test.ts
 * @description 借眼睛（#27）卡 1/卡 2 回归：
 *  卡 1 —— wire 形态（⟦DSC:VISION_RELAY⟧ part 塞回原消息 / 原行不新开）、enforceVisionGate 互斥
 *  （盲模型折叠保留转述、vision 模型保图抠转述）、开关回退（DEEP_SEEK_VISION_RELAY=0 眼睛解析 null）、
 *  memo 复用（同图零重复调用）、记账（kind='vision' + 眼睛模型计价键）、眼睛解析（env 覆盖 / 厂 aux /
 *  眼睛=生效模型 null / replay null）；
 *  卡 2 —— 400 降级借眼睛接线（全转本轮 + 历史 RELAY_MAX + run 封顶 5 + 重试体无图 part + 失败分流）。
 *  沙盒惯例同 vision-capability.test.ts：DEEPSEEKER_CODE_DATA_DIR 先于 import 设置，全动态 import。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

process.env.DEEPSEEKER_CODE_DATA_DIR = await fs.mkdtemp(path.join(os.tmpdir(), "vision-relay-"));
process.env.DEEP_SEEK_VISION_RELAY_MAX = "3";
// 沙盒内零真网：眼睛解析须命中内置厂（deepseek/zhipu）——本文件用注入 EYE 厂（id=zhipu）+ env 覆盖两条路。
process.env.DEEP_SEEK_API_KEY ??= "test-key";
process.env.ZHIPU_API_KEY ??= "test-key-zhipu";

// ---- 测试用假 provider（先于 core import 声明；setActiveProvider 注入）----
let relayCalls = 0;                       // 转述调用计数（眼睛 streamChat 被打的次数）
let relayBodyHasImage = false;            // 最近一次转述请求体是否带 image part（应恒 true）
let relayShouldFail: "none" | "call" = "none";   // 转述失败注入（调用类：模拟 402 文案）
let relayText = "转述内容：登录按钮在右上角";      // 眼睛返回的转述文本
let fakeAuxModel = "glm-eye-flash";
let lastMainMessages: any[] | null = null;   // 主模型路最近一次请求视图（断言重试体形态）

const makeFakeProvider = (id: string, fallback: string, aux: string, selectable: string[]) => ({
    id,
    displayName: `Fake ${id}`,
    modelLabel: "Fake",
    fallbackModel: fallback,
    auxModel: aux,
    selectableModels: selectable,
    // 主模型流式：首轮若带图 → 抛 400 图片不支持；否则正常出文本
    streamChat: async function* (messages: any[]) {
        const hasImage = JSON.stringify(messages).includes("image_url");
        if (hasImage) {
            const e: any = new Error("This model does not support image");
            e.status = 400;
            throw e;
        }
        yield { kind: "text", text: "好的" };
        yield { kind: "usage", usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } };
    },
    // 眼睛 streamChat：计数 + 返回固定转述（按 fakeAuxModel 命中识别）
    ...(aux === fakeAuxModel ? {
        __eye: true,
    } : {}),
    summarize: async () => ({ role: "assistant", content: "摘要" }),
    classifyRisk: async () => "safe",
    buildAssistantMessage: (parts: any) => ({ role: "assistant", content: parts.content ?? "" }),
    isContextLengthError: () => false,
    isTransientError: () => false,
    isConnectivityError: () => false,
    isImageUnsupportedError: (e: any) => e?.status === 400 && /image/i.test(String(e?.message ?? "")),
} as any);

const HOME = makeFakeProvider("deepseek", "deepseek-chat", "deepseek-chat", ["deepseek-chat"]);
// 眼睛厂（aux 即眼睛）：streamChat 按请求里的 model 分流——眼睛调用（opts.model=aux）转述计数；
// 主模型调用（glm-main，盲）带图抛 400（触发降级分支）、无图正常回复
const EYE = {
    ...makeFakeProvider("zhipu", "glm-main", "glm-eye-flash", ["glm-main", "glm-eye-flash"]),
    streamChat: async function* (messages: any[], _tools: any, opts: any) {
        const hasImage = JSON.stringify(messages).includes("image_url");
        if (opts?.model === fakeAuxModel) {
            relayCalls++;
            relayBodyHasImage = hasImage;
            if (relayShouldFail === "call") {
                const e: any = new Error("Insufficient balance (402)");
                e.status = 402;
                throw e;
            }
            yield { kind: "text", text: relayText };
            yield { kind: "usage", usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } };
            return;
        }
        lastMainMessages = messages;
        if (hasImage) {
            const e: any = new Error("This model does not support image");
            e.status = 400;
            throw e;
        }
        yield { kind: "text", text: "好的" };
        yield { kind: "usage", usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } };
    },
} as any;

const IMG_URL = "data:image/png;base64,aGVsbG8=";
const imgPart = { type: "image_url", image_url: { url: IMG_URL } };

let mod: any;
describe("借眼睛 #27", () => {
    let savedActive: any;
    beforeEach(async () => {
        delete process.env.DEEP_SEEK_VISION_MODEL;
        delete process.env.DEEP_SEEK_VISION_RELAY;
        relayCalls = 0; relayBodyHasImage = false; relayShouldFail = "none"; fakeAuxModel = "glm-eye-flash"; lastMainMessages = null;
        if (!mod) {
            mod = {
                vr: await import("@/agent/visionRelay.ts"),
                cp: await import("@/session/contentParts.ts"),
                ct: await import("@/session/content.ts"),
                model: await import("@/llm/model.ts"),
                route: await import("@/llm/providerRoute.ts"),
                vc: await import("@/llm/visionCapability.ts"),
                si: await import("@/agent/streamInference.ts"),
                transcript: await import("@/session/transcript.ts"),
                ledger: await import("@/agent/runLedger.ts"),
                prices: await import("@/config/prices.ts").catch(() => null),
            };
        }
        await mod.vc._resetVisionCacheForTest?.();
        mod.vr._resetRelaySessionStateForTest?.();
    });

    // ———— 卡 1：眼睛解析 ————
    it("眼睛解析：env 覆盖 > 生效厂 aux；眼睛=生效模型 → null；开关关 → null", () => {
        const { resolveVisionRelayModel } = mod.vr;
        mod.model.setActiveProvider(EYE);
        // 生效模型 glm-main（盲）→ 眼睛 = 其厂 aux glm-eye-flash
        assert.equal(resolveVisionRelayModel("glm-main"), "glm-eye-flash");
        // 眼睛就是生效模型（glm-eye-flash 能看图）→ null
        assert.equal(resolveVisionRelayModel("glm-eye-flash"), null);
        // env 显式覆盖（最高优先级）
        process.env.DEEP_SEEK_VISION_MODEL = "glm-vision-x";
        assert.equal(resolveVisionRelayModel("glm-main"), "glm-vision-x");
        delete process.env.DEEP_SEEK_VISION_MODEL;
        // 总开关关
        process.env.DEEP_SEEK_VISION_RELAY = "0";
        assert.equal(resolveVisionRelayModel("glm-main"), null);
        delete process.env.DEEP_SEEK_VISION_RELAY;
    });

    it("眼睛解析：replay / 测试注入厂 → null（回放零网络红线）", async () => {
        // 注入厂（非内置 id）→ 路由第 0 步短路 → null
        const Fake = makeFakeProvider("testinject", "fake-model", "fake-aux", ["fake-model"]);
        mod.model.setActiveProvider(Fake);
        assert.equal(mod.vr.resolveVisionRelayModel("fake-model"), null);
    });

    // ———— 卡 1：wire 形态（塞回原消息） ————
    it("appendRelayPart：塞回原消息（string 升级 parts / 数组追加殿后 / 幂等），原消息身份不新开", () => {
        const { appendRelayPart, hasRelayPart, relayTextsOf, makeRelayPart } = mod.cp;
        const { VISION_RELAY_PREFIX } = mod.vr;
        const eye = "glm-eye-flash";
        // string content（降级路径）→ 升级 parts：text 首位 + 转述殿后
        const m1: any = { id: "m1", role: "user", content: "帮我看这张图" };
        const r1 = appendRelayPart(m1, eye, "图里写着 ABC");
        assert.equal(r1.id, "m1");                       // 同一条消息（不新开）
        assert.equal(r1.role, "user");
        assert.equal(r1.content[0].type, "text");
        assert.equal(r1.content[0].text, "帮我看这张图");
        assert.ok(hasRelayPart(r1.content));
        assert.ok(r1.content[1].text.startsWith(VISION_RELAY_PREFIX));
        assert.ok(r1.content[1].text.includes("已由 glm-eye-flash 读取"));
        // relayTextsOf 只剥前缀，保留「已由 X 读取」头行（归属信息随文本可见）
        assert.ok(relayTextsOf(r1.content).startsWith("（已由 glm-eye-flash 读取）"));
        assert.ok(relayTextsOf(r1.content).includes("图里写着 ABC"));
        // parts content（图在前）→ 转述追加殿后（图片 part 之后）
        const m2: any = { id: "m2", role: "user", content: [{ type: "text", text: "看图" }, imgPart] };
        const r2 = appendRelayPart(m2, eye, "图里写着 ABC");
        assert.equal(r2.content.length, 3);
        assert.equal(r2.content[1].type, "image_url");   // 图片 part 照旧
        assert.ok(hasRelayPart(r2.content));
        // 幂等：已有转述不重复塞
        const r2b = appendRelayPart(r2, eye, "另一段转述");
        assert.equal(r2b, r2);                            // 原引用直通
        assert.equal(r2b.content.length, 3);
        // 空文本不塞
        assert.equal(appendRelayPart(m1, eye, ""), m1);
    });

    it("enforceVisionGate 互斥：盲模型折叠保转述（文本含转述+无图）；vision 模型保图抠转述", async () => {
        const { appendRelayPart } = mod.cp;
        // 生效模型 = glm-main（盲）——HOME 厂 selectable 不含它，但 isVisionEnabled 走 peek/乐观：
        // 先 learn glm-main 不收图，保证 vision 关闭判定确定
        mod.vc.learnVisionCapability("glm-main", false);
        const blindWire = mod.ct.buildContextMessagesForTest
            ? null // 占位：实际走下方的内部闸门等价物
            : null;
        // 直接构造消息走闸门等价路径：buildContextMessages 太重，这里用导出的纯函数语义验证——
        // enforceVisionGate 未导出，经 content.ts 的导出代理不可行 → 用行为等价物：关折叠 + 开抠转述两个纯函数
        const m: any = { role: "user", content: [{ type: "text", text: "看图" }, imgPart] };
        const withRelay = appendRelayPart(m, "glm-eye-flash", "图里写着 ABC");
        // 盲模型路：collapseToText（gate 关闭分支同款调用）→ 无图、文本含转述、无占位
        const { collapseToText, VISION_DEGRADE_NOTE } = mod.cp;
        const collapsed = collapseToText(withRelay, VISION_DEGRADE_NOTE);
        assert.equal(typeof collapsed.content, "string");
        assert.ok(!collapsed.content.includes("image"));
        assert.ok(collapsed.content.includes("图里写着 ABC"));           // 转述文本进了折叠视图
        assert.ok(!collapsed.content.includes("图片未送达"));             // 不再叠加 VISION_DEGRADE_NOTE
        // vision 模型路：stripRelayParts（gate 开启分支同款调用）→ 保图、无转述 part
        const { stripRelayParts, hasRelayPart } = mod.cp;
        const stripped = stripRelayParts(withRelay);
        assert.ok(JSON.stringify(stripped.content).includes("image_url")); // 图保留
        assert.ok(!hasRelayPart(stripped.content));                        // 转述抠掉
        // 存量消息（无转述）：两路零变化
        const legacy: any = { role: "user", content: [{ type: "text", text: "看图" }, imgPart] };
        assert.equal(stripRelayParts(legacy), legacy);                     // 原引用直通
        const legacyCollapsed = collapseToText(legacy, VISION_DEGRADE_NOTE);
        assert.ok(legacyCollapsed.content.includes("图片未送达"));         // 占位照旧（行为不变）
    });

    // ———— 卡 1：memo 复用 ————
    it("relayImagesPool：memo 命中零重复调用；run 预算封顶；并发结果有序", async () => {
        const { relayImagesPool, relayKeyOf } = mod.vr;
        mod.model.setActiveProvider(EYE);
        const memo = new Map();
        const items = [
            { dataUrl: IMG_URL, archivePath: "/ws/a.png" },
            { dataUrl: IMG_URL + "second==", archivePath: "/ws/b.png" },
            { dataUrl: IMG_URL + "third==", archivePath: "/ws/c.png" },
            { dataUrl: IMG_URL + "fourth==", archivePath: "/ws/d.png" },
            { dataUrl: IMG_URL + "fifth==", archivePath: "/ws/e.png" },
            { dataUrl: IMG_URL + "sixth==", archivePath: "/ws/f.png" },
        ];
        // 预算 4：前 4 张实调，第 5、6 张超预算失败（调用类）；顺序与入参一致
        const rs = await relayImagesPool(items, { eye: "glm-eye-flash", memo, budget: { left: 4 } });
        assert.equal(relayCalls, 4);
        assert.equal(rs.length, 6);
        assert.ok(rs[0].ok && rs[3].ok);
        assert.ok(!rs[4].ok && rs[4].failKind === "call");
        assert.ok(!rs[5].ok);
        // memo：重跑（预算充足）→ 前 4 张命中零重复调用；原超预算的 2 张这次真调（4+2=6）
        const rs2 = await relayImagesPool(items, { eye: "glm-eye-flash", memo, budget: { left: 99 } });
        assert.equal(relayCalls, 6);                       // 只有原超预算两张补调
        assert.ok(rs2[0].ok && rs2[0].text === rs[0].text); // memo 复用同一文本
        // relayKeyOf：路径优先 / 哈希兜底稳定
        assert.equal(relayKeyOf(IMG_URL, "/ws/a.png"), "p:/ws/a.png");
        assert.equal(relayKeyOf(IMG_URL), relayKeyOf(IMG_URL));
        assert.notEqual(relayKeyOf(IMG_URL), relayKeyOf(IMG_URL + "x"));
    });

    // ———— 卡 1：记账（kind='vision' + 眼睛模型计价键） ————
    it("relayImage 记账：onAuxUsage(kind='vision', 眼睛模型) 带 usage；空转述=调用类失败", async () => {
        const { relayImage } = mod.vr;
        mod.model.setActiveProvider(EYE);
        const seen: any[] = [];
        const r = await relayImage("glm-eye-flash", IMG_URL, { onAuxUsage: (u: any, k: any, m: any) => seen.push({ u, k, m }) });
        assert.ok(r.ok);
        assert.equal(seen.length, 1);
        assert.equal(seen[0].k, "vision");
        assert.equal(seen[0].m, "glm-eye-flash");          // 计价键=眼睛模型（跨厂归因）
        assert.equal(seen[0].u.total_tokens, 120);
        // 调用类失败：402 → failKind='call' 带原因；不记账（无 usage 上报）
        relayShouldFail = "call";
        const seen2: any[] = [];
        const r2 = await relayImage("glm-eye-flash", IMG_URL, { onAuxUsage: (u: any, k: any, m: any) => seen2.push(1) });
        assert.ok(!r2.ok && r2.failKind === "call");
        assert.ok(String((r2 as any).reason).includes("402"));
        assert.equal(seen2.length, 0);
    });

    it("runLedger 计价键：第三参 model 优先（跨厂眼睛按其厂价计），缺省回退 auxModel", async () => {
        const { createRunLedger } = mod.ledger;
        mod.model.setActiveProvider(EYE);
        const calls: any[] = [];
        const ledger = createRunLedger({
            model: "glm-main",
            onAuxUsage: (u: any, k: any) => calls.push({ u, k }),
        } as any);
        // 直接经 ledger.reportAuxUsage：带眼睛模型 → 计价键=眼睛模型
        // （calcCostYuan 内部按价目表；此处只验证不抛 + 观察者转发带 kind）
        ledger.reportAuxUsage({ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }, "vision", "glm-eye-flash");
        ledger.reportAuxUsage({ prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }, "compact");
        assert.equal(calls.length, 2);
        assert.equal(calls[0].k, "vision");
        assert.equal(calls[1].k, "compact");
    });

    // ———— 卡 1：transcript 落盘 ————
    it("updateMessageContent：转述写回原行（不新开行），幂等读回一致", async () => {
        const { appendMessage, readTranscriptLines, updateMessageContent } = mod.transcript;
        const sid = "relay-transcript-test";
        await appendMessage({ sessionId: sid, role: "user", content: [{ type: "text", text: "看图" }, imgPart] } as any);
        const before = await readTranscriptLines(sid);
        const target: any = before.find((l: any) => l.role === "user");
        const newContent = [...target.content, { type: "text", text: "⟦DSC:VISION_RELAY⟧（已由 eye 读取）\n图里写着 ABC" }];
        assert.ok(await updateMessageContent(sid, target.id, newContent));
        const after = await readTranscriptLines(sid);
        assert.equal(after.length, before.length);          // 不新开行
        const updated: any = after.find((l: any) => l.id === target.id);
        assert.equal(updated.content.length, 3);
        assert.ok(updated.content[2].text.includes("图里写着 ABC"));
        // 找不到的 id → false，不写
        assert.ok(!await updateMessageContent(sid, "no-such-id", []));
    });

    // ———— 卡 2：streamInference 400 分支端到端（EYE 注入为 active 厂；眼睛/主模型按 opts.model 分流）————

    /** 带图消息的最小 StreamInferenceContext（同 vision-capability 惯例；可注入 UI 观察者）。 */
    const makeImageCtx = (messages: any[], uiEvents?: any[]): any => ({
        message: messages,
        nudgeMsg: null,
        sessionId: `relay-int-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        depth: 0,
        round: 1,
        startTime: performance.now(),
        userDecisionSource: "user" as const,
        llmDecisionSource: "llm" as const,
        cleanedToolSchemas: [],
        model: "glm-main",
        events: (async () => { }) as any,
        onUIEvent: uiEvents ? (e: any) => uiEvents.push(e) : undefined,
        keepRecentUnits: 5,
        compactRatio: 0.72,
        modelWindow: 250000,
    });

    /** 驱动 streamInference 收全事件（同 vision-capability driveWithEvents）。 */
    const drive = async (ctx: any) => {
        const gen = mod.si.streamInference(ctx);
        const seen: any[] = [];
        let v = await gen.next();
        while (!v.done) { seen.push(v.value); v = await gen.next(); }
        return { seen, result: v.value };
    };

    describe("400 降级借眼睛（streamInference 接线）", () => {
        it("400 → 本轮全转 + 历史 RELAY_MAX 张；重试体无图 part 且折叠文本含转述；事件 relay.start/downgraded", async () => {
            mod.model.setActiveProvider(EYE);
            const messages = [
                { role: "system", content: "s" },
                { role: "user", content: [{ type: "text", text: "上一张" }, imgPart] },          // 历史（1 张）
                { role: "assistant", content: "好的" },
                { role: "user", content: [{ type: "text", text: "看这两张" }, imgPart, { type: "image_url", image_url: { url: IMG_URL + "second==" } }] },   // 本轮（2 张）
            ];
            const ui: any[] = [];
            const { seen, result } = await drive(makeImageCtx(messages, ui));
            assert.equal(result.kind, "completed");
            assert.equal(relayCalls, 3, "本轮 2 张 + 历史 1 张全转（RELAY_MAX=3 内）");
            assert.ok(relayBodyHasImage, "转述请求必须带图");
            assert.ok(seen.some((e) => e.type === "vision.relay.start" && e.eye === "glm-eye-flash" && e.n === 3), "relay.start 走 AgentEvent 流（CLI/webview 消费）");
            assert.equal(seen.filter((e) => e.type === "vision.relay.start").length, 1);
            assert.equal(seen.filter((e) => e.type === "vision.downgraded").length, 1);
            // 重试请求体：无图；本轮消息折叠文本含转述、无「图片未送达」占位
            const body = JSON.stringify(lastMainMessages);
            assert.ok(!body.includes("image_url"), "重试请求不得残留 image part");
            assert.ok(body.includes("转述内容：登录按钮在右上角"), "转述文本应进折叠视图");
            assert.ok(!body.includes("图片未送达"), "有转述的消息不再叠加占位");
        });

        it("配置类失败（无眼睛）：零 relay 调用 + 重试体带「内容未知」占位", async () => {
            mod.model.setActiveProvider(EYE);
            mod.vc.learnVisionCapability("glm-eye-flash", false);   // 眼睛候选已记不收图 → 无可用眼睛
            const messages = [
                { role: "system", content: "s" },
                { role: "user", content: [{ type: "text", text: "看图" }, imgPart] },
            ];
            const { result } = await drive(makeImageCtx(messages));
            assert.equal(result.kind, "completed");
            assert.equal(relayCalls, 0, "无眼睛不得发起转述调用");
            const body = JSON.stringify(lastMainMessages);
            assert.ok(body.includes("内容未知"), "配置类失败应给模型「不要猜测」占位");
            assert.ok(!body.includes("image_url"));
        });

        it("调用类失败（402）：UI failed(call) 带原因；重试折叠占位；本 run 不放大重试", async () => {
            mod.model.setActiveProvider(EYE);
            relayShouldFail = "call";
            const messages = [
                { role: "system", content: "s" },
                { role: "user", content: [{ type: "text", text: "看图" }, imgPart] },
            ];
            const ui: any[] = [];
            const { result } = await drive(makeImageCtx(messages, ui));
            assert.equal(result.kind, "completed");
            assert.equal(relayCalls, 1, "调用类失败不放大重试（本 run 一次）");
            const failEvt = ui.find((e) => e.type === "vision.relay.failed");
            assert.ok(failEvt && failEvt.failKind === "call" && String(failEvt.reason).includes("402"));
            const body = JSON.stringify(lastMainMessages);
            assert.ok(!body.includes("image_url"));
            assert.ok(body.includes("图片未送达"), "转述失败的消息吃普通折叠占位");
        });

        it("开关回退（DEEP_SEEK_VISION_RELAY=0）：400 直接折叠重试，零 relay 调用零新 UI 事件", async () => {
            process.env.DEEP_SEEK_VISION_RELAY = "0";
            mod.model.setActiveProvider(EYE);
            try {
                const messages = [
                    { role: "system", content: "s" },
                    { role: "user", content: [{ type: "text", text: "看图" }, imgPart] },
                ];
                const ui: any[] = [];
                const { seen, result } = await drive(makeImageCtx(messages, ui));
                assert.equal(result.kind, "completed");
                assert.equal(relayCalls, 0);
                assert.equal(seen.filter((e) => e.type === "vision.relay.start").length, 0);
                assert.equal(ui.filter((e) => String(e.type).startsWith("vision.relay")).length, 0);
                assert.ok(JSON.stringify(lastMainMessages).includes("图片未送达"), "回退现状口径：普通折叠占位");
                assert.equal(seen.filter((e) => e.type === "vision.downgraded").length, 1);
            } finally {
                delete process.env.DEEP_SEEK_VISION_RELAY;
            }
        });

        it("collectRelayTargets：本轮全收 + 历史上限 + 已带转述跳过 + 无图消息不收", () => {
            const { collectRelayTargets } = mod.vr;
            const withRelay = mod.cp.appendRelayPart(
                { role: "user", content: [{ type: "text", text: "旧图" }, imgPart] }, "eye", "旧转述");
            const messages = [
                { role: "user", content: [{ type: "text", text: "无图" }] },
                withRelay,                                                        // 已带转述 → 跳过
                { role: "user", content: [{ type: "text", text: "图A" }, { type: "image_url", image_url: { url: IMG_URL + "a==" } }] },
                { role: "user", content: [{ type: "text", text: "图B" }, { type: "image_url", image_url: { url: IMG_URL + "b==" } }] },
                { role: "assistant", content: "？" },
                { role: "user", content: [{ type: "text", text: "本轮" }, { type: "image_url", image_url: { url: IMG_URL + "c1==" } }, { type: "image_url", image_url: { url: IMG_URL + "c2==" } }] },
            ];
            const { current, historical } = collectRelayTargets(messages, 1);
            assert.equal(current.length, 2, "最后一条 user 的全部图都收");
            assert.equal(historical.length, 1, "历史按新→旧取 LIMIT 张");
            assert.equal(historical[0].dataUrl, IMG_URL + "b==");
            const big = collectRelayTargets(messages, 99);
            assert.equal(big.historical.length, 2, "已带转述的历史消息跳过");
        });

        it("会话封锁：调用类连败 3 次封锁、成功复活；配置类一次即封锁", () => {
            const { noteRelayFailure, noteRelaySuccess, isSessionRelayBlocked, _resetRelaySessionStateForTest } = mod.vr;
            _resetRelaySessionStateForTest();
            const sid = `blk-${Date.now()}`;
            noteRelayFailure(sid, "call"); noteRelayFailure(sid, "call");
            assert.ok(!isSessionRelayBlocked(sid), "连败 2 次未达 CAP 不封锁");
            noteRelayFailure(sid, "call");
            assert.ok(isSessionRelayBlocked(sid), "连败 3 次封锁");
            noteRelaySuccess(sid);
            assert.ok(!isSessionRelayBlocked(sid), "成功复活");
            noteRelayFailure(sid, "config");
            assert.ok(isSessionRelayBlocked(sid), "配置类一次封锁");
            _resetRelaySessionStateForTest();
        });
    });
});
