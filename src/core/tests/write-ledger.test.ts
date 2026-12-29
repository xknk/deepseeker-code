/**
 * @file tests/write-ledger.test.ts
 * @description 写入账本 ⟦DSC:LEDGER⟧ 端到端（卡 2，2026-12-29 蚂蚁 DS 漂移治理）：
 *  走 ensureFitsWindow 真压缩循环（假 provider 记录 summarize 请求，离线不打真实 API）：
 *  - sidecar 有 3 条成功写入 → 压缩后 message[1] 含 ⟦DSC:LEDGER⟧ 且列出这 3 个路径，摘要请求的
 *    system 消息（槽）同含账本——合成模型看得到代码侧事实源；
 *  - sidecar 为空 → 槽含「累计成功写入 0 次」（零写入显式化，进度不再由摘要模型自述）。
 *  打桩方式照 task-anchor.test.ts 的 makeRecordingProvider / compression-pretruncate.test.ts buildEvent。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// 沙盒惯例：dataDir 指向临时目录，防模块初始化读真实 ~/.deepseeker-code。
const SANDBOX = await fs.mkdtemp(path.join(os.tmpdir(), "dsc-write-ledger-"));
process.env.DEEPSEEKER_CODE_DATA_DIR = SANDBOX;

const { ensureFitsWindow, parseSummarySlot, LEDGER_MARK } = await import("@/agent/truncate.ts");
const { appendWriteLedger } = await import("@/session/writeLedger.ts");
const { setActiveProvider, resetActiveProvider } = await import("@/llm/model.ts");

/** 假 provider：summarize 记录每次请求的 system 消息（槽），返回固定检查点。 */
const makeRecordingProvider = () => {
    const summarizeSystemMsgs: string[] = [];
    const provider: any = {
        id: "fake-ledger-e2e", displayName: "Fake", modelLabel: "Fake",
        streamChat: async function* () { /* e2e 只走 summarize */ },
        classifyRisk: async () => "risky",
        buildAssistantMessage: (p: any) => ({ role: "assistant", content: p.content ?? "" }) as any,
        isContextLengthError: (e: any) => e?.status === 400,
        isTransientError: () => false,
        isImageUnsupportedError: () => false,
        summarize: async (messages: any[]) => {
            const sys = messages.find((m) => m.role === "system");
            if (sys) summarizeSystemMsgs.push(String(sys.content));
            return { choices: [{ message: { content: "Fake 检查点：## 目标\n- 账本 e2e 场景\n## 进度\n- [ ] x" } }] } as any;
        },
    };
    return { provider, summarizeSystemMsgs };
};

/** 端到端最小入参（照 compression-pretruncate.test.ts：校准显式 1，排除估算噪声）。 */
const buildEvent = (sessionId: string, messageArr: any[], extra: Record<string, unknown> = {}) => ({
    sessionId,
    messageArr,
    depth: 0,
    keepRecentUnits: 1,
    compactRatio: 0.5,
    modelWindow: 30000,
    correctionRatio: 1,
    toolsTokens: 0,
    events: (() => { }) as any,
    ...extra,
});

/** 压缩循环最小消息集：1 个大工具结果必超阈值触发压缩。 */
const makeMessages = (): any[] => [
    { role: "system", content: "SYS" },
    { role: "system", content: "" }, // 摘要槽
    { role: "user", content: "把账本功能实现一下" },
    { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"big.log"}' } }] },
    { role: "tool", tool_call_id: "call_1", content: "大".repeat(17_000) },
    { role: "user", content: "继续" },
];

describe("写入账本 ⟦DSC:LEDGER⟧ 端到端（ensureFitsWindow · 卡 2）", () => {
    it("sidecar 3 条成功写入 → 压缩后槽含账本段且列出 3 个路径；摘要请求的 system 消息同含账本", async () => {
        const sid = "ledger-e2e-writes";
        // 3 次成功写入（edit_file ×2 同路径 + write_file ×1）——照 runAgent onToolOutcome 的调用形态
        appendWriteLedger(sid, "src/calculator.ts", 0);
        appendWriteLedger(sid, "src/calculator.ts", 0);
        appendWriteLedger(sid, "src/ledger-view.tsx", 0);

        const { provider, summarizeSystemMsgs } = makeRecordingProvider();
        const messageArr = makeMessages();
        setActiveProvider(provider);
        try {
            await ensureFitsWindow(buildEvent(sid, messageArr, { cwd: path.join(SANDBOX, "proj") }));
        } finally {
            resetActiveProvider();
        }

        const slot = String(messageArr[1].content);
        assert.ok(slot.includes(LEDGER_MARK), `压缩后摘要槽应含 ⟦DSC:LEDGER⟧ 段：${slot.slice(0, 400)}`);
        assert.ok(slot.includes("累计成功写入 3 次"), "应聚合 3 次写入");
        assert.ok(slot.includes("- src/calculator.ts ×2"), "同路径次数聚合");
        assert.ok(slot.includes("- src/ledger-view.tsx ×1"), "两个路径都在账本中");
        assert.ok(summarizeSystemMsgs.length > 0, "应至少发起一次摘要请求");
        assert.ok(summarizeSystemMsgs.some((m) => m.includes(LEDGER_MARK)), "摘要请求的 system 消息（槽）应含账本段——合成模型看得到事实源");
        const parsed = parseSummarySlot(slot);
        assert.ok(parsed.ledger.includes("src/calculator.ts"), "解析侧 ledger 字段可取回账本");
    });

    it("sidecar 为空 → 槽含「累计成功写入 0 次」（零写入显式化）", async () => {
        const sid = "ledger-e2e-empty";
        const { provider } = makeRecordingProvider();
        const messageArr = makeMessages();
        setActiveProvider(provider);
        try {
            await ensureFitsWindow(buildEvent(sid, messageArr));
        } finally {
            resetActiveProvider();
        }
        const slot = String(messageArr[1].content);
        assert.ok(slot.includes(LEDGER_MARK), "空 sidecar 也应渲染零写入账本段");
        assert.ok(slot.includes("累计成功写入 0 次"), `应含零写入文案：${slot.slice(slot.indexOf(LEDGER_MARK), slot.indexOf(LEDGER_MARK) + 300)}`);
        assert.ok(slot.includes("尚未创建或修改任何文件"), "应含「尚未创建或修改任何文件」");
    });
});
