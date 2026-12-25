/**
 * @file tests/compression-pretruncate.test.ts
 * @description 压缩熔断单点治理（路线 #7，2026-09-16）契约测试：
 *  - splitIntoBatches 超预算单元确定性预截断：批预算不变量（进辅助模型的每个请求 ≤ 预算）、
 *    配对完整、原消息零改写（压缩失败可重试全文）、折叠视图带 recall 检索指引、头尾保留；
 *  - ensureFitsWindow 巨型工具结果（超辅助模型窗口）→ 压缩成功、会话可续，不再 3 连败熔断；
 *  - 真连败（辅助模型持续故障）熔断文案指真根因 + 自愈指引（重试复位 / /fork / /new），
 *    不再误导性指向「网络/提供商崩溃」。
 *  辅助模型窗口用假 provider 按请求序列化体积模拟（超窗即 400 context_length_exceeded）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// 沙盒惯例：dataDir 指向临时目录，防模块初始化读真实 ~/.deepseeker-code。
const SANDBOX = await fs.mkdtemp(path.join(os.tmpdir(), "dsc-compression-pretrunc-"));
process.env.DEEPSEEKER_CODE_DATA_DIR = SANDBOX;

// ★ 全部走 "@/" 别名导入：与 core 内部代码同 specifier → 同一模块实例（tsx 双实例坑，见 replay.test.ts 注）。
const { splitIntoBatches, pretruncateOversizedUnit, ensureFitsWindow, MAX_BATCH_TOKENS } =
    await import("@/agent/truncate.ts");
const { estimateTokens } = await import("@/session/contextCore.ts");
const { setActiveProvider, resetActiveProvider } = await import("@/llm/model.ts");
const { getRollingState } = await import("@/session/store.ts");

// ==================== 假 provider：按请求序列化体积模拟辅助模型窗口 ====================

/** 构造「超窗即 400」的假 provider：summarize 记录每次请求体积，超窗抛 context_length_exceeded。 */
const makeWindowedProvider = (auxWindowChars: number, opts?: { alwaysFail?: boolean; failError?: Error }) => {
    const summarizeSizes: number[] = [];
    const provider: any = {
        id: "fake", displayName: "Fake", modelLabel: "Fake",
        streamChat: async function* () { /* e2e 只走 summarize */ },
        classifyRisk: async () => "risky",
        buildAssistantMessage: (p: any) => ({ role: "assistant", content: p.content ?? "" }) as any,
        isContextLengthError: (e: any) => e?.status === 400,
        isTransientError: () => false,
        isImageUnsupportedError: () => false,
        summarize: async (messages: any[]) => {
            const size = JSON.stringify(messages).length;
            summarizeSizes.push(size);
            if (opts?.alwaysFail) throw opts.failError ?? new Error("模拟辅助模型持续故障");
            if (size > auxWindowChars) {
                const err: any = new Error(`This model's maximum context length is ${auxWindowChars} tokens`);
                err.status = 400;
                err.code = "context_length_exceeded";
                throw err;
            }
            return { choices: [{ message: { content: "Fake 摘要：完成了构造超窗口工具结果并验证压缩可续。" } }] } as any;
        },
    };
    return { provider, summarizeSizes };
};

/** 挂载假 provider 执行 fn，结束复位（防泄漏影响其它测试）。 */
const withProvider = async <T>(provider: any, fn: () => Promise<T>): Promise<T> => {
    setActiveProvider(provider);
    try {
        return await fn();
    } finally {
        resetActiveProvider();
    }
};

/** 构造含巨型工具结果的历史：assistant(tool_calls) + tool(超大输出) = 超预算不可分割单元。 */
const buildHistoryWithGiantResult = (giantContent: string): { messageArr: any[]; origToolMsg: any; origAssistantMsg: any } => {
    const origAssistantMsg = {
        role: "assistant", content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "run_command", arguments: '{"command":"cat huge.log"}' } }],
    };
    const origToolMsg = { role: "tool", tool_call_id: "call_1", content: giantContent };
    const messageArr = [
        { role: "system", content: "SYS" },
        { role: "system", content: "" }, // 摘要槽
        { role: "user", content: "任务背景：读大日志并总结要点" },
        origAssistantMsg,
        origToolMsg,
        { role: "assistant", content: "已读取完毕，开始整理" },
        { role: "user", content: "继续" },
    ];
    return { messageArr, origToolMsg, origAssistantMsg };
};

// ==================== 预截断契约（splitIntoBatches / pretruncateOversizedUnit） ====================

describe("splitIntoBatches 超预算单元确定性预截断", () => {
    it("巨型 ASCII 工具结果：批预算不变量成立，配对完整，原消息零改写", () => {
        const giant = "A".repeat(200_000); // ≈50K token（结构化 ÷4 口径），远超 16K 批预算与常见辅助模型窗口
        const { messageArr, origToolMsg } = buildHistoryWithGiantResult(giant);
        const toCompact = messageArr.slice(2, 6); // user + 巨型单元 + assistant（模拟 splitUntils 切出的待压缩区）

        const batches = splitIntoBatches(toCompact);

        // 不变量：进辅助模型的每个批次都在预算内
        for (const b of batches) {
            assert.ok(estimateTokens(b) <= MAX_BATCH_TOKENS, `批次超预算：${estimateTokens(b)} > ${MAX_BATCH_TOKENS}`);
        }
        // 消息一条不丢
        assert.equal(batches.flat().length, toCompact.length);
        // 配对完整：assistant(tool_calls) 与其 tool 结果同批
        const giantBatch = batches.find(b => b.some((m: any) => m.tool_call_id === "call_1"))!;
        const roles = giantBatch.map((m: any) => m.role);
        assert.ok(roles.includes("assistant") && roles.includes("tool"), `配对被拆散：${roles.join(",")}`);
        // 原消息零改写（新对象 + 原文原样）
        const folded: any = giantBatch.find((m: any) => m.role === "tool");
        assert.notEqual(folded, origToolMsg, "折叠视图必须是新对象，不得原地改写活动历史");
        assert.equal(origToolMsg.content, giant, "原消息 content 必须原样保留（压缩失败可重试全文）");
        // 折叠标记带 recall 检索指引，头尾保留
        assert.match(folded.content, /recall/, "折叠视图应指引模型经 recall 检索全文");
        assert.ok(folded.content.length < giant.length / 2, "折叠后体量应显著小于原文");
        assert.ok(folded.content.startsWith("A".repeat(64)), "应保留头部");
        assert.ok(folded.content.endsWith("A".repeat(64)), "应保留尾部");
    });

    it("CJK 重型结果 + 多工具并行单元：迭代折叠至入预算，全部工具结果保留在批内", () => {
        // 3 个并行 read 各回 8000 中文（1:1 折算 8K token/条，单元合计 24K+ > 16K 预算）
        const toolMsg = (id: string) => ({ role: "tool", tool_call_id: id, content: "错".repeat(8_000) });
        const unit: any[] = [
            {
                role: "assistant", content: null,
                tool_calls: ["a", "b", "c"].map(id => ({ id: `call_${id}`, type: "function", function: { name: "read_file", arguments: `{"path":"${id}.txt"}` } })),
            },
            toolMsg("call_a"), toolMsg("call_b"), toolMsg("call_c"),
        ];
        const batches = splitIntoBatches([unit[0], unit[1], unit[2], unit[3]]);
        for (const b of batches) {
            assert.ok(estimateTokens(b) <= MAX_BATCH_TOKENS, `批次超预算：${estimateTokens(b)}`);
        }
        const flat = batches.flat();
        assert.equal(flat.length, 4, "配对消息一条不丢");
        const foldedTools = flat.filter((m: any) => m.role === "tool");
        assert.equal(foldedTools.length, 3, "三条工具结果都应保留（保配对）");
        assert.ok(foldedTools.some((m: any) => m.content.includes("压缩预截断")), "至少最大的一条被折叠");
    });

    it("正常体量单元零改写：不误伤（无预截断标记、消息引用原样）", () => {
        const msgs: any[] = [
            { role: "user", content: "普通消息" },
            { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }] },
            { role: "tool", tool_call_id: "c1", content: "普通输出" },
            { role: "assistant", content: "完成" },
        ];
        const batches = splitIntoBatches(msgs);
        const flat = batches.flat();
        assert.equal(flat.length, msgs.length);
        assert.deepEqual(flat, msgs, "正常体量消息应逐字节原样（无折叠标记、无对象拷贝）");
        for (let i = 0; i < flat.length; i++) assert.equal(flat[i], msgs[i], "引用应保持原消息对象");
    });

    it("数组 content（含贴图）超预算单元：先脱水为 string 再折叠，产出纯文本视图", () => {
        const bigText = "图".repeat(40_000); // CJK 1:1 ≈ 40K token
        const unit: any[] = [
            { role: "user", content: [{ type: "text", text: bigText }] },
        ];
        const out = pretruncateOversizedUnit(unit);
        assert.ok(estimateTokens(out) <= MAX_BATCH_TOKENS, "预截断后应入预算");
        assert.equal(typeof (out[0] as any).content, "string", "数组 content 应折叠为纯 string（text-only 辅助模型口径）");
        assert.match((out[0] as any).content, /压缩预截断/);
        assert.notEqual(out[0], unit[0], "不得改写原消息");
    });
});

// ==================== 端到端：巨型结果不再熔断 / 熔断文案指真根因 ====================

/** ensureFitsWindow 最小入参（校准系数显式给 1，排除估算噪声）。 */
const buildEvent = (sessionId: string, messageArr: any[]) => ({
    sessionId,
    messageArr,
    depth: 0,
    keepRecentUnits: 1,
    compactRatio: 0.5,   // 阈值 = 30000 × 0.5 = 15000 token，巨型单元必触发压缩
    modelWindow: 30000,
    correctionRatio: 1,
    toolsTokens: 0,
    events: (() => { }) as any,
});

describe("ensureFitsWindow 巨型工具结果：压缩成功、会话可续（不再 3 连败熔断）", () => {
    it("超辅助模型窗口的 run_command 输出 → 每次请求都落在窗口内，压缩落盘、失败计数清零", async () => {
        const { provider, summarizeSizes } = makeWindowedProvider(30_000); // 模拟 30K 字符窗的辅助模型
        const giant = "错".repeat(40_000); // CJK 1:1 ≈ 40K token，直接超窗
        const { messageArr, origToolMsg } = buildHistoryWithGiantResult(giant);

        await withProvider(provider, async () => {
            // 旧实现：巨型单元独占一批硬送 → 400 → 失败计数 +1（红）；新实现：预截断后成功（绿）
            await ensureFitsWindow(buildEvent("pretrunc-e2e-ok", messageArr));
        });

        // 每次摘要请求都落在模拟窗口内（从未发出过必然 400 的请求）
        assert.ok(summarizeSizes.length > 0, "应至少发起一次摘要请求");
        for (const s of summarizeSizes) {
            assert.ok(s <= 30_000, `摘要请求超辅助模型窗口：${s} > 30000`);
        }
        // 压缩事实落盘：历史收缩为 [system, 摘要槽, ...保留区]，失败计数清零
        assert.equal(messageArr.length, 3, `压缩后应只剩 system+摘要槽+保留区，实际 ${messageArr.length}`);
        assert.equal((messageArr[1] as any).content.includes("⟦DSC:ARCHIVE-INDEX⟧"), true, "摘要槽应为双段结构");
        const store = await getRollingState("pretrunc-e2e-ok");
        assert.equal(store.consecutiveFailures, 0, "压缩成功应清零失败计数");
        assert.ok(store.rollingSummary.includes("Fake 摘要"), "滚动摘要应包含合成产物");
        // 原消息零改写（活动历史里被归档的消息原文仍完整）
        assert.equal(origToolMsg.content, giant);
    });

    it("辅助模型持续故障 → 3 连败物理熔断，文案指真根因 + 自愈指引（不再误导为提供商崩溃）", async () => {
        const { provider } = makeWindowedProvider(30_000, {
            alwaysFail: true,
            failError: new Error("模拟辅助模型宕机"),
        });
        // ★ 体量取「超压缩阈值、低于兜底线」区间（真实熔断可达区）：17K token 超压缩阈值(15000)
        //   触发压缩，但低于兜底 0.63×30000=18900——否则每轮失败先撞「上下文超窗口」throw，轮不到熔断计数。
        const giant = "错".repeat(17_000);
        const { messageArr } = buildHistoryWithGiantResult(giant);
        const sessionId = "pretrunc-e2e-melt";

        await withProvider(provider, async () => {
            await ensureFitsWindow(buildEvent(sessionId, messageArr)); // 失败 1
            await ensureFitsWindow(buildEvent(sessionId, messageArr)); // 失败 2
            await assert.rejects(
                () => ensureFitsWindow(buildEvent(sessionId, messageArr)), // 失败 3 → 熔断
                (e: any) => {
                    assert.match(e.message, /压缩熔断/, "应保留熔断语义");
                    assert.match(e.message, /DEEP_SEEK_AUX_MODEL|辅助模型/, "应指向真实根因（辅助模型服务）");
                    assert.match(e.message, /\/fork/, "应给出 /fork 自愈指引");
                    assert.match(e.message, /\/new/, "应给出 /new 自愈指引");
                    assert.ok(!e.message.includes("请排查网络或大模型提供商是否崩溃"), "不得保留旧误导文案");
                    return true;
                },
            );
        });

        const store = await getRollingState(sessionId);
        assert.equal(store.consecutiveFailures, 3, "连败计数应落盘累计");
    });
});

// ==================== 压缩进度事件（P1-3 防误中止） ====================

/** 构造两个独立大单元（各 45K ASCII ≈ 11K token，批预算 16K 装不下两个 → 恰 2 批）。
 *  ★ 单元总数恰 5 = 全局 KEEP_RECENT_UNITS → 免费衰减 no-op（cutoff=0），稳定走 LLM 压缩路线。
 *  ★ 辅助模型窗口给 200K 字符：批序列化 ~46K 字符必须落在窗口内（30K 假窗会误 400 干扰本场景）。 */
const buildMultiBatchHistory = (): any[] => [
    { role: "system", content: "SYS" },
    { role: "system", content: "" }, // 摘要槽
    { role: "user", content: "分别读取两个模块的构建日志并定位问题" },
    {
        role: "assistant", content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"m1.log"}' } }],
    },
    { role: "tool", tool_call_id: "call_1", content: "L".repeat(45_000) },
    { role: "assistant", content: "模块 1 日志已定位到问题点" },
    {
        role: "assistant", content: null,
        tool_calls: [{ id: "call_2", type: "function", function: { name: "read_file", arguments: '{"path":"m2.log"}' } }],
    },
    { role: "tool", tool_call_id: "call_2", content: "L".repeat(45_000) },
    { role: "user", content: "汇总一下两个模块的问题" },
];

describe("compact.progress 多批压缩进度（P1-3）", () => {
    it("主 agent 多批压缩：onUIEvent 收到 {done:0,total:N} + 完成序递增 1..N，最后 compact.done 收敛", async () => {
        const { provider, summarizeSizes } = makeWindowedProvider(200_000);
        const messageArr = buildMultiBatchHistory();
        const uiEvents: any[] = [];

        await withProvider(provider, async () => {
            await ensureFitsWindow({
                ...buildEvent("compact-progress-seq", messageArr),
                onUIEvent: (e: any) => uiEvents.push(e),
            });
        });

        assert.ok(summarizeSizes.length >= 2, `应发生多批压缩（摘要请求 ≥2 次），实际 ${summarizeSizes.length}`);
        const prog = uiEvents.filter((e) => e.type === "compact.progress");
        assert.ok(prog.length >= 2, "应发出启动帧 + ≥2 个完成帧");
        assert.equal(prog[0].done, 0, "首帧 done=0（尚未有批完成）");
        const total = prog[0].total;
        assert.ok(total >= 2, `total 应为批数（≥2），实际 ${total}`);
        // 完成帧 done 单调递增且恰为 1..N（并行批按完成序递增，计数器共享）
        assert.deepEqual(prog.map((e) => e.done), Array.from({ length: total + 1 }, (_, i) => i));
        for (const e of prog) assert.equal(e.total, total, "total 全程一致");
        // 完成行照常发（进度行由它收敛替换）
        assert.ok(uiEvents.some((e) => e.type === "compact.done"), "压缩确有释放后应发 compact.done");
    });

    it("子 agent（depth=1）不发进度也不发完成行（门禁与 compact.done 一致）", async () => {
        const { provider } = makeWindowedProvider(200_000);
        const messageArr = buildMultiBatchHistory();
        const uiEvents: any[] = [];

        await withProvider(provider, async () => {
            await ensureFitsWindow({
                ...buildEvent("compact-progress-depth1", messageArr),
                depth: 1,
                onUIEvent: (e: any) => uiEvents.push(e),
            });
        });

        assert.deepEqual(uiEvents.filter((e) => e.type === "compact.progress"), [], "子 agent 不发进度");
        assert.deepEqual(uiEvents.filter((e) => e.type === "compact.done"), [], "子 agent 不发完成行");
    });
});

// ==================== ★ 评审修复 B2（2026-11-23）：压缩失败不改写摘要槽 ====================
//
// 修前：实体索引合并结果先写回 messageArr[1]，LLM 合成才 await——合成失败时槽已被改写而消息数组
// 未重建（本轮请求从 message[1] 起缓存全 miss），catch 分支还会把这份半成品槽落成 rollingSummary
// （失败态固化到盘）。修后：合并/合成/自收敛全走局部变量，全部成功后才一次性赋给槽——失败路径槽
// 逐字节原值、rollingSummary 落旧值、失败计数口径不变。

describe("评审修复 B2：压缩失败不改写摘要槽", () => {
    it("合成失败 → 槽逐字节原值；rollingSummary 落旧值；失败计数照常累计；消息数组未重建", async () => {
        const { provider } = makeWindowedProvider(30_000, {
            alwaysFail: true,
            failError: new Error("模拟合成失败"),
        });
        // 体量镜像熔断测试区间（超压缩阈值 15000、低于兜底——失败后不撞窗口上限 throw）
        const giant = "错".repeat(17_000);
        const { messageArr } = buildHistoryWithGiantResult(giant);
        const originalSlot = "⟦DSC:ARCHIVE-INDEX⟧\n- old/config.ts\n- old/session-store.ts\n⟦DSC:ARCHIVE-NOTES⟧\n旧叙述：此前完成过一次归档。";
        (messageArr[1] as any).content = originalSlot;
        const sessionId = "b2-slot-atomic";

        await withProvider(provider, async () => {
            await ensureFitsWindow(buildEvent(sessionId, messageArr));   // 失败 1（<3，不熔断）
        });

        assert.equal((messageArr[1] as any).content, originalSlot, "摘要槽逐字节保持调用前原值（修前已被索引合并结果改写）");
        const store = await getRollingState(sessionId);
        assert.equal(store.consecutiveFailures, 1, "失败计数口径不变（+1）");
        assert.equal(store.rollingSummary, originalSlot, "rollingSummary 落盘旧值（修前落半成品槽）");
        assert.equal(messageArr.length, 7, "消息数组未重建");
        assert.ok(String(messageArr[4].content).startsWith("错"), "被压缩区原文零改写（可重试全文）");
    });
});

// ==================== 并发闸：压缩批不再全量并发打爆 RPM（2026-12-21） ====================
//
// 当日实锤：蚂蚁网关（maas-api.antdigital.com）RPM ~20/min，肥会话 29 批 Promise.all 同瞬间砸出 →
// "429 rpm rate limit exceeded" 全灭 → 6 连败熔断。修后：辅助模型同时在飞的摘要请求数恒 ≤
// COMPACT_CONCURRENCY（默认 3），进度事件序列与压缩结果不受影响；429 连败的熔断文案分岔为
// 「等窗口恢复」而非「直接重发」（重发=又一波突发砸进未恢复的限流窗口）。

/** 构造 N 个独立大 tool 单元（各 ~11K token：45K ASCII ÷4，两个大单元装不进 16K 批 → 每单元独占一批）。
 *  ★ 单元形状刻意收敛为 [user 背景, N 个 tool 单元, 收尾 user]：总单元数=N+2，其中仅「user 背景」落在
 *    免费衰减的保留窗（全局 KEEP_RECENT_UNITS=5）之外——它不含 tool 结果，衰减 no-op，N 个 45K 原文
 *    得以完整进批（若穿插小 assistant，cutoff 前移会把前面的大 tool 结果折成 500 字符，批就没了）。 */
const buildManyBatchHistory = (unitCount: number): any[] => {
    const msgs: any[] = [
        { role: "system", content: "SYS" },
        { role: "system", content: "" }, // 摘要槽
        { role: "user", content: "逐个读取构建日志并定位问题" },
    ];
    for (let i = 0; i < unitCount; i++) {
        msgs.push(
            { role: "assistant", content: null, tool_calls: [{ id: `call_${i}`, type: "function", function: { name: "read_file", arguments: `{"path":"m${i}.log"}` } }] },
            { role: "tool", tool_call_id: `call_${i}`, content: "L".repeat(45_000) },
        );
    }
    msgs.push({ role: "user", content: "汇总所有模块的问题" });
    return msgs;
};

/** 带并发探针的假 provider：summarize 记录在飞数峰值（15ms 延迟让批次真实交叠——同步桩测不出并发）。 */
const makeConcurrencyProbeProvider = () => {
    let inFlight = 0;
    const stats = { calls: 0, maxInFlight: 0 };
    const provider: any = {
        id: "fake-conc", displayName: "Fake", modelLabel: "Fake",
        streamChat: async function* () { },
        classifyRisk: async () => "risky",
        buildAssistantMessage: (p: any) => ({ role: "assistant", content: p.content ?? "" }) as any,
        isContextLengthError: () => false,
        isTransientError: () => false,
        isImageUnsupportedError: () => false,
        summarize: async () => {
            stats.calls++;
            inFlight++;
            stats.maxInFlight = Math.max(stats.maxInFlight, inFlight);
            await new Promise((r) => setTimeout(r, 15));
            inFlight--;
            return { choices: [{ message: { content: "Fake 摘要：模块问题已定位。" } }] } as any;
        },
    };
    return { provider, stats };
};

describe("compactBatches 并发闸（RPM 限流治理，2026-12-21）", () => {
    it("4 单元多批压缩：在飞峰值 ≤3（闸生效）且 ≥2（未退化串行），进度序列与压缩结果不受影响", async () => {
        // ★ 卡 F：并发路数按端点分档后默认值随端点变化，本用例显式钉 env=3（行为与函数化前一致）。
        const prevConc = process.env.DEEP_SEEK_COMPACT_CONCURRENCY;
        process.env.DEEP_SEEK_COMPACT_CONCURRENCY = "3";
        try {
            const { provider, stats } = makeConcurrencyProbeProvider();
            const messageArr = buildManyBatchHistory(4);
            const uiEvents: any[] = [];

            await withProvider(provider, async () => {
                await ensureFitsWindow({
                    ...buildEvent("compact-concurrency-gate", messageArr),
                    onUIEvent: (e: any) => uiEvents.push(e),
                });
            });

            // 批数校验：4 个大单元各独占一批（另加槽合成 1 次 = 5 次调用）→ 超出并发闸 3，第 4 批确实排过队
            assert.ok(stats.calls > 3, `应产生 >3 次摘要调用（多批 + 槽合成），实际 ${stats.calls}`);
            assert.ok(stats.maxInFlight <= 3, `辅助模型同时在飞峰值应 ≤ 并发闸 3，实际 ${stats.maxInFlight}`);
            assert.ok(stats.maxInFlight >= 2, `在飞峰值应 ≥2（闸允许真实并行，未退化串行），实际 ${stats.maxInFlight}`);
            // 进度事件契约不回归：0..N 单调递增、total 一致、compact.done 收敛
            const prog = uiEvents.filter((e) => e.type === "compact.progress");
            const total = prog[0].total;
            assert.deepEqual(prog.map((e) => e.done), Array.from({ length: total + 1 }, (_, i) => i));
            assert.ok(uiEvents.some((e) => e.type === "compact.done"), "压缩确有释放后应发 compact.done");
            assert.equal(messageArr.length, 3, `压缩后应只剩 system+摘要槽+保留区，实际 ${messageArr.length}`);
        } finally {
            if (prevConc === undefined) delete process.env.DEEP_SEEK_COMPACT_CONCURRENCY;
            else process.env.DEEP_SEEK_COMPACT_CONCURRENCY = prevConc;
        }
    });

    it("连败全为限流（429 rpm）→ 熔断文案指限流根因 + 等待指引（不再劝「直接重发」）", async () => {
        const rateLimitErr: any = new Error("429 rpm rate limit exceeded");
        rateLimitErr.status = 429;
        const { provider } = makeWindowedProvider(30_000, { alwaysFail: true, failError: rateLimitErr });
        const giant = "错".repeat(17_000); // 镜像既有熔断测试区间：超压缩阈值(15000)、低于兜底线
        const { messageArr } = buildHistoryWithGiantResult(giant);
        const sessionId = "pretrunc-e2e-ratelimit";

        await withProvider(provider, async () => {
            await ensureFitsWindow(buildEvent(sessionId, messageArr)); // 失败 1
            await ensureFitsWindow(buildEvent(sessionId, messageArr)); // 失败 2
            await assert.rejects(
                () => ensureFitsWindow(buildEvent(sessionId, messageArr)), // 失败 3 → 熔断（限流分岔）
                (e: any) => {
                    assert.match(e.message, /压缩熔断/, "应保留熔断语义");
                    assert.match(e.message, /限流|RPM/, "应指向限流根因");
                    assert.match(e.message, /DEEP_SEEK_COMPACT_CONCURRENCY/, "应给出并发闸 env 调节指引");
                    assert.match(e.message, /1 分钟/, "应指引等待限流窗口恢复（而非立即重发）");
                    assert.match(e.message, /\/fork/, "应保留 /fork 指引");
                    assert.match(e.message, /\/new/, "应保留 /new 指引");
                    assert.ok(!e.message.includes("直接重发消息即可重试"), "限流分支不得保留「直接重发」反指引");
                    return true;
                },
            );
        });

        const store = await getRollingState(sessionId);
        assert.equal(store.consecutiveFailures, 3, "连败计数应落盘累计");
    });
});

// ==================== 单批失败降级保全（2026-12-25 lg-wms 15/16 连坐事故治理） ====================
//
// 病理：16 批中 1 批 aux 调用失败（429/超时）→ 旧代码 Promise.all 快速失败 → 已完成的 15 份摘要
// 全部丢弃 → 整轮白跑、上下文原样超限（用户视角：进度 15/16 后「直接返回」，水位环仍橙）。
// 修后：失败批落确定性原文摘录行（salvageLine，含工具调用记录），成功批照常保全进合成——
// 部分成果不再陪葬，整轮压缩真实落地。

describe("compactBatches 单批失败降级保全（15/16 连坐治理）", () => {
    it("2 批中 m2 批摘要失败：m1 成果保全、降级摘录行进合成、整轮压缩照常落地（不白跑不熔断）", async () => {
        const synthRequests: any[][] = [];
        const provider: any = {
            id: "fake-salvage", displayName: "Fake", modelLabel: "Fake",
            streamChat: async function* () { },
            classifyRisk: async () => "risky",
            buildAssistantMessage: (p: any) => ({ role: "assistant", content: p.content ?? "" }) as any,
            isContextLengthError: () => false,
            isTransientError: () => false,
            isImageUnsupportedError: () => false,
            summarize: async (messages: any[]) => {
                const body = JSON.stringify(messages);
                // 判别「原始批」请求（含 ≥10K 原文）：m2 原始批 → 模拟 429；m1 原始批与槽合成 → 照常成功。
                // 不可只认 m2.log：合成请求含 m2 的降级摘录行（内嵌 m2.log 线索），只认路径会误杀合成调用。
                const isRawBatch = messages.some((m: any) => typeof m?.content === "string" && m.content.length > 10_000);
                if (isRawBatch && body.includes("m2.log")) throw new Error("429 rpm rate limit exceeded");
                synthRequests.push(messages);
                return { choices: [{ message: { content: "Fake 摘要：模块问题已定位。" } }] } as any;
            },
        };
        const messageArr = buildMultiBatchHistory(); // 恰 2 批（m1 / m2 各 45K）
        const uiEvents: any[] = [];
        const sessionId = "salvage-one-batch";

        await withProvider(provider, async () => {
            await ensureFitsWindow({
                ...buildEvent(sessionId, messageArr),
                onUIEvent: (e: any) => uiEvents.push(e),
            });
        });

        // 整轮压缩真实落地：消息数组重建、compact.done 收敛（旧代码这里整轮 reject、数组原样）
        assert.equal(messageArr.length, 3, `压缩后应只剩 system+摘要槽+保留区，实际 ${messageArr.length}`);
        assert.ok(uiEvents.some((e) => e.type === "compact.done"), "确有释放 → compact.done");
        const prog = uiEvents.filter((e) => e.type === "compact.progress");
        assert.equal(prog[prog.length - 1].done, prog[0].total, "进度应走到满额（失败批计入 done）");
        // 成功批成果保全 + 降级行进合成：合成请求同时含成功批摘要与失败批降级摘录（含原文线索与工具调用）
        const synthBody = JSON.stringify(synthRequests[synthRequests.length - 1] ?? []);
        assert.ok(synthBody.includes("模块问题已定位"), "m1 成功批的摘要行应进合成（不陪葬）");
        assert.ok(synthBody.includes("该批摘要生成失败"), "失败批应落降级摘录行进合成");
        assert.ok(synthBody.includes("m2.log"), "降级行应含失败批的动作记录（tool_calls 参数）");
        // 整轮成功 → 连败计数清零（persistCompaction 单点）
        const store = await getRollingState(sessionId);
        assert.equal(store.consecutiveFailures, 0, "部分失败被降级吸收 → 整轮成功，连败计数清零");
    });
});

// ==================== 卡 F：并发路数按端点分档（2026-12-21） ====================
//
// COMPACT_CONCURRENCY 常量函数化为 compactConcurrency()（调用时读 env，勿模块加载期——TDZ）：env ≥1 的数
// → floor + clamp 1..8；否则官方 DeepSeek 端点默认 8、第三方端点默认 3（蚂蚁网关 RPM 实锤口径）。
// 官方 = DEEP_SEEK_API_URL 未设/为空，或主机名为 deepseek.com 及其子域；非法 URL 保守按第三方。

const { compactConcurrency, isOfficialDeepSeekEndpoint } = await import("@/agent/truncate.ts");

/** env 临时改写 + finally 恢复（undefined = 删除；每个用例自带恢复，防污染同文件其他用例）。 */
const withEnv = async (env: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> => {
    const saved: Record<string, string | undefined> = {};
    for (const k of Object.keys(env)) saved[k] = process.env[k];
    try {
        for (const [k, v] of Object.entries(env)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        await fn();
    } finally {
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
};

describe("compactConcurrency 端点分档（卡 F 取值逻辑，函数级）", () => {
    it("官方端点判定：未设/为空 = 官方；deepseek.com 及子域 = 官方；第三方/非法 URL = 非官方", async () => {
        await withEnv({ DEEP_SEEK_API_URL: undefined }, async () => {
            assert.equal(isOfficialDeepSeekEndpoint(), true, "未设 = 官方默认");
        });
        await withEnv({ DEEP_SEEK_API_URL: "" }, async () => {
            assert.equal(isOfficialDeepSeekEndpoint(), true, "空串 = 官方默认");
        });
        for (const url of ["https://api.deepseek.com/v1", "https://api.deepseek.com", "https://deepseek.com/v1"]) {
            await withEnv({ DEEP_SEEK_API_URL: url }, async () => {
                assert.equal(isOfficialDeepSeekEndpoint(), true, `${url} = 官方（子域）`);
            });
        }
        for (const url of ["https://maas-api.antdigital.com/v4", "https://api.example.com/v1", "https://deepseek.com.evil.io/v1", "not a url"]) {
            await withEnv({ DEEP_SEEK_API_URL: url }, async () => {
                assert.equal(isOfficialDeepSeekEndpoint(), false, `${url} = 非官方（含伪装子域 deepseek.com.evil.io 与非法 URL 保守档）`);
            });
        }
    });

    it("env 显式数：3 → 3；9 → clamp 8；2.7 → 向下取整 2；0/负数/abc → 按端点默认", async () => {
        await withEnv({ DEEP_SEEK_API_URL: undefined, DEEP_SEEK_COMPACT_CONCURRENCY: "3" }, async () => {
            assert.equal(compactConcurrency(), 3);
        });
        await withEnv({ DEEP_SEEK_API_URL: undefined, DEEP_SEEK_COMPACT_CONCURRENCY: "9" }, async () => {
            assert.equal(compactConcurrency(), 8, "env=9 clamp 到上限 8");
        });
        await withEnv({ DEEP_SEEK_API_URL: undefined, DEEP_SEEK_COMPACT_CONCURRENCY: "2.7" }, async () => {
            assert.equal(compactConcurrency(), 2, "向下取整");
        });
        await withEnv({ DEEP_SEEK_API_URL: undefined, DEEP_SEEK_COMPACT_CONCURRENCY: "0" }, async () => {
            assert.equal(compactConcurrency(), 8, "0 不满足 ≥1 → 官方默认 8");
        });
        await withEnv({ DEEP_SEEK_API_URL: undefined, DEEP_SEEK_COMPACT_CONCURRENCY: "-2" }, async () => {
            assert.equal(compactConcurrency(), 8, "负数 → 官方默认 8");
        });
        await withEnv({ DEEP_SEEK_API_URL: undefined, DEEP_SEEK_COMPACT_CONCURRENCY: "abc" }, async () => {
            assert.equal(compactConcurrency(), 8, "非数 → 按端点默认（官方 8）");
        });
        await withEnv({ DEEP_SEEK_API_URL: "https://maas-api.antdigital.com/v4", DEEP_SEEK_COMPACT_CONCURRENCY: "abc" }, async () => {
            assert.equal(compactConcurrency(), 3, "非数 → 按端点默认（第三方 3）");
        });
    });
});

describe("compactConcurrency 端点分档（卡 F，并发探针端到端）", () => {
    it("env 未设 + DEEP_SEEK_API_URL 未设（官方默认）→ 闸 8：4 批全并发（峰值 ≥4 证明非 3）且 ≤8", async () => {
        await withEnv({ DEEP_SEEK_COMPACT_CONCURRENCY: undefined, DEEP_SEEK_API_URL: undefined }, async () => {
            const { provider, stats } = makeConcurrencyProbeProvider();
            const messageArr = buildManyBatchHistory(4);
            await withProvider(provider, async () => {
                await ensureFitsWindow({ ...buildEvent("conc-official-default", messageArr), onUIEvent: () => { } });
            });
            assert.ok(stats.maxInFlight >= 4, `官方默认 8 路，4 批应全并发（峰值 ${stats.maxInFlight}，若误走 3 会是 3）`);
            assert.ok(stats.maxInFlight <= 8, `峰值不得超 8（实际 ${stats.maxInFlight}）`);
        });
    });

    it("env 未设 + DEEP_SEEK_API_URL 指向第三方 → 闸 3：峰值 ≤3 且 ≥2（未退化串行）", async () => {
        await withEnv({ DEEP_SEEK_COMPACT_CONCURRENCY: undefined, DEEP_SEEK_API_URL: "https://maas-api.antdigital.com/v4" }, async () => {
            const { provider, stats } = makeConcurrencyProbeProvider();
            const messageArr = buildManyBatchHistory(4);
            await withProvider(provider, async () => {
                await ensureFitsWindow({ ...buildEvent("conc-thirdparty", messageArr), onUIEvent: () => { } });
            });
            assert.ok(stats.maxInFlight <= 3, `第三方默认 3 路（峰值 ${stats.maxInFlight}）`);
            assert.ok(stats.maxInFlight >= 2, `未退化串行（峰值 ${stats.maxInFlight}）`);
        });
    });

    it("env=3 显式覆盖（官方端点下也生效）→ 峰值 ≤3", async () => {
        await withEnv({ DEEP_SEEK_COMPACT_CONCURRENCY: "3", DEEP_SEEK_API_URL: undefined }, async () => {
            const { provider, stats } = makeConcurrencyProbeProvider();
            const messageArr = buildManyBatchHistory(4);
            await withProvider(provider, async () => {
                await ensureFitsWindow({ ...buildEvent("conc-explicit3", messageArr), onUIEvent: () => { } });
            });
            assert.ok(stats.maxInFlight <= 3, `env=3 显式覆盖（峰值 ${stats.maxInFlight}）`);
        });
    });
});
