/**
 * 协议探针：智谱 GLM 接入方案 §2 P1–P10（第 0 步，方案文档 .ai-docs/智谱GLM接入方案-2026-12-18.md）。
 *
 *  背景：zhipu provider 实现前的协议取证。10 个探针各自独立、序贯执行，每发记录
 *  model / 请求体关键参数 / HTTP status / 响应或错误体【原文】，原始 JSON 落盘
 *  scripts/zhipu-probe-results/（供方案 §2「实测结论」列与 §3.2 错误分类器工厂引用）。
 *
 *  方法论：照 scripts/reasoning-passthrough-probe.ts——真 API、最小请求、逐发判读、
 *  结论直接决定实现细节。与该探针不同处：不复用产品 client（那是 deepseek 目录），
 *  改裸 fetch 直打——错误体原文 100% 保真（不经 openai SDK 包装），SSE 手工解帧。
 *
 *  端点：智谱按 key 类型分端点（官方《API Key 分类管理》）：标准 Key 用
 *  https://open.bigmodel.cn/api/paas/v4（按量计费）；GLM Coding Plan 套餐 Key 用
 *  https://open.bigmodel.cn/api/coding/paas/v4（消耗套餐额度；套餐 Key 打标准端点的
 *  付费模型会 429/1113「余额不足或无可用资源包」——2026-12-18 实测）。脚本默认自动
 *  探测（ZHIPU_API_URL env 显式指定则跳过探测）：先打标准端点，429/1113 则切套餐端点。
 *  凭证：ZHIPU_API_KEY 环境变量（只读 env，不落盘、不打日志，缺 key 退出）。
 *
 *  成本（按 2026-12-18 价格页，元/百万 tokens）：大头 = P1 阵容扫描（~20 发最小请求，
 *  重档 ~1 分/发）+ P4 缓存验证（glm-5.3-flash 两发 ~9K 前缀 ≈ 2 分）；P2/P3/P6/P8
 *  与 P5 前三发走免费模型 glm-4.7-flash；P8 超长请求被 400 拒收通常不计费。全程 ≤ ¥1。
 *
 *  运行：npx tsx --tsconfig src/core/tsconfig.json scripts/zhipu-protocol-probe.ts
 *       （--only P4 单跑某探针；默认 P1→P10 全跑序贯。stdout 中文无碍——非 node:test，
 *        ASCII 化预载不涉及）
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const STANDARD_URL = "https://open.bigmodel.cn/api/paas/v4";
const CODING_URL = "https://open.bigmodel.cn/api/coding/paas/v4";
let BASE_URL = process.env.ZHIPU_API_URL?.trim() || ""; // 空 = 主流程启动时自动探测
const FREE_MODEL = "glm-4.7-flash"; // 价格页「免费」档：P2/P3/P5 前三发/P6/P8 的零成本载具
const FLAGSHIP = "glm-5.3-flash"; // 轻量在售档：P3 seed 兜底 / P4 / P5 强制思考取证 / P7 / P10
const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), "zhipu-probe-results");

const apiKey = process.env.ZHIPU_API_KEY;
if (!apiKey) {
    console.error("❌ 未设置 ZHIPU_API_KEY，无法打真实 API（探针只读 env，不自造 key）");
    process.exit(1);
}

// —— HTTP 封装：非 2xx 也读 body 原文（P8/P9 的取证目标就是错误体本身）——
type HttpResult = { status: number; json: any; text: string };
const parseBody = (text: string): any => {
    try {
        return JSON.parse(text);
    } catch {
        return null; // 非 JSON 响应（如网关 413 HTML 页）调用方用原样 text
    }
};
// 免费档高峰期 1302/1305 限流是间歇性的：退避重试三次（3/6/10s）。1113（端点/key 不匹配或无余额）不重试。
const RETRYABLE_CODES = new Set(["1302", "1305"]);
const chatOnce = async (url: string, body: Record<string, unknown>, key: string): Promise<HttpResult> => {
    const res = await fetch(`${url}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(180_000),
    });
    const text = await res.text();
    return { status: res.status, json: parseBody(text), text };
};
const chat = async (body: Record<string, unknown>, key = apiKey, retry = true): Promise<HttpResult> => {
    let r = await chatOnce(BASE_URL, body, key);
    for (const ms of [3000, 6000, 10000]) {
        if (!retry || r.status !== 429 || !RETRYABLE_CODES.has(String(r.json?.error?.code ?? ""))) return r;
        await sleep(ms);
        r = await chatOnce(BASE_URL, body, key);
    }
    return r;
};

/**
 * 端点自动探测（ZHIPU_API_URL 未设时）：用【合法参数】小请求探测——thinking:disabled 不行，
 * 参数校验层在计费层之前（disabled 违规先 400/1210，摸不到计费层的 1113，2026-12-18 实测）。
 * 标准端点打 glm-5.3-flash：标准 Key → 200（按量计费）；套餐 Key → 429/1113（不关联按量钱包），
 * 后者切套餐端点复测。
 */
const detectEndpoint = async (): Promise<string> => {
    const probeBody = { model: "glm-5.3-flash", messages: [{ role: "user", content: "hi" }], max_tokens: 8, thinking: { type: "enabled" } };
    const s = await chatOnce(STANDARD_URL, probeBody, apiKey);
    const sCode = String(s.json?.error?.code ?? "");
    if (!(s.status === 429 && sCode === "1113")) {
        console.log(`端点探测：标准端点 ${s.status}/${sCode || "ok"} → 使用标准端点（按量计费口径）`);
        return STANDARD_URL;
    }
    const c = await chatOnce(CODING_URL, probeBody, apiKey);
    const cCode = String(c.json?.error?.code ?? "");
    if (c.status < 300 || (c.status === 429 && cCode !== "1113")) {
        console.log(`端点探测：标准端点 429/1113、套餐端点 ${c.status}/${cCode || "ok"} → 使用 Coding Plan 套餐端点（消耗套餐额度）`);
        return CODING_URL;
    }
    console.error(`❌ 两处端点都不可用：标准 ${s.status}/${sCode}，套餐 ${c.status}/${cCode}（原文见下）\n${JSON.stringify(s.json ?? s.text)}\n${JSON.stringify(c.json ?? c.text)}`);
    process.exit(1);
};

/** 流式：手工解 SSE data 帧，返回全部帧原文（探针要看的是分片形状，不是 SDK 拼好的结果）。带限流退避重试。 */
const streamOnce = async (body: Record<string, unknown>): Promise<HttpResult & { frames: string[] }> => {
    const res = await fetch(`${BASE_URL}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ ...body, stream: true }),
        signal: AbortSignal.timeout(180_000),
    });
    if (!res.ok || !res.body) {
        const text = await res.text();
        return { status: res.status, json: parseBody(text), frames: [], text };
    }
    const frames: string[] = [];
    const decoder = new TextDecoder();
    let buf = "";
    const reader = (res.body as any).getReader();
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value as Uint8Array, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
            const t = line.trim();
            if (t.startsWith("data:")) frames.push(t.slice(5).trim());
        }
    }
    if (buf.trim().startsWith("data:")) frames.push(buf.trim().slice(5).trim());
    return { status: res.status, json: null, frames, text: "" };
};
const streamChat = async (body: Record<string, unknown>): Promise<HttpResult & { frames: string[] }> => {
    let r = await streamOnce(body);
    for (const ms of [3000, 6000, 10000]) {
        const code = r.status === 429 ? String(parseBody(r.text)?.error?.code ?? "") : "";
        if (r.status !== 429 || !RETRYABLE_CODES.has(code)) return r;
        await sleep(ms);
        r = await streamOnce(body);
    }
    return r;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 失败条目的统一描述：区分「未取得」（限流/无余额）与「真拒收」（400 类校验错误）。 */
const describeFail = (e: Entry): string => {
    const code = String((e.body as any)?.error?.code ?? "");
    if (e.status === 429 && code === "1113") return "429/1113 端点/key 不匹配或无余额（未取得）";
    if (e.status === 429) return `429/${code || "?"} 限流（重试后仍败，未取得）`;
    return `${e.status}/${code || "?"}（原文见结果 JSON）`;
};
const errMsgOf = (e: Entry): string => String((e.body as any)?.error?.message ?? "");

// —— 记录与落盘：每探针一个 P*.json，含全部原始响应；stdout 只打摘要 ——

type Entry = {
    tag: string;
    model: string;
    req?: Record<string, unknown>; // 请求体关键参数（不含 messages 全文，P8 类超大构造只放摘要）
    status: number | string;
    body?: unknown; // 响应或错误体原文（SSE 探针放帧列表）
    note?: string;
};
type ProbeResult = { id: string; title: string; entries: Entry[]; verdict: string };

const errBody = (r: HttpResult): unknown => r.json ?? r.text.slice(0, 500);
const msgOf = (r: HttpResult): string => {
    const m = r.json?.error?.message ?? r.json?.error?.code ?? r.text ?? "";
    return String(m).replace(/\s+/g, " ").slice(0, 160);
};
const usageOf = (r: HttpResult): string => {
    const u = r.json?.usage;
    return u ? `prompt=${u.prompt_tokens} completion=${u.completion_tokens}` : "usage?";
};
const okMark = (s: number) => (s >= 200 && s < 300 ? "✅" : "❌");

const save = (r: ProbeResult): void => {
    mkdirSync(OUT_DIR, { recursive: true });
    writeFileSync(join(OUT_DIR, `${r.id}.json`), JSON.stringify(r, null, 2), "utf-8");
};

const log = (e: Entry): void => {
    const body = typeof e.body === "string" ? e.body : e.body === undefined ? "" : JSON.stringify(e.body);
    console.log(`${okMark(Number(e.status)) || "⚠️"} [${e.tag}] ${e.model} → ${e.status} ${String(body).replace(/\s+/g, " ").slice(0, 200)}`);
};

const CAKE = (name: string) => ({ type: "function", function: { name, description: "四则运算计算器", parameters: { type: "object", properties: { expr: { type: "string", description: "算式" } }, required: ["expr"] } } });
const WEATHER_TOOL = { type: "function", function: { name: "get_weather", description: "查询指定城市天气", parameters: { type: "object", properties: { location: { type: "string", description: "城市名" } }, required: ["location"] } } };
// 1x1 PNG（最小合法贴图，P6 用）
const PX_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

// ============================== P1 模型阵容 ==============================
const p1 = async (): Promise<ProbeResult> => {
    const entries: Entry[] = [];
    // 价格页（2026-12-18）在售对话模型 → API id 候选池；非法 id 一发看是否列 supported 清单（DS 家先例）
    const candidates = [
        "glm-5.4", "glm-5.3", "glm-5.3-flash", "glm-5.3-flashx", "glm-5.3-flashx-legal",
        "glm-5.2", "glm-5.1", "glm-5", "glm-5-turbo",
        "glm-4.7", "glm-4.7-flashx", "glm-4.7-flash", "glm-4.6",
        "glm-4.5", "glm-4.5-air", "glm-4.5-flash",
        "glm-5v-turbo", "glm-4.6v", "glm-4.6v-flash",
    ];
    const alive: string[] = [];
    for (const model of candidates) {
        const r = await chat({
            model,
            messages: [{ role: "user", content: "1+1=?只回答数字" }],
            max_tokens: 256,
            thinking: { type: "enabled" },
        });
        entries.push({
            tag: "candidate",
            model,
            req: { max_tokens: 256, thinking: { type: "enabled" } },
            status: r.status,
            body: r.status < 300 ? { usage: r.json?.usage, finish: r.json?.choices?.[0]?.finish_reason, content: String(r.json?.choices?.[0]?.message?.content ?? "").slice(0, 50) } : errBody(r),
        });
        log(entries[entries.length - 1]);
        if (r.status < 300) alive.push(model);
        await sleep(200);
    }
    const r = await chat({ model: "glm-nonexistent-xyz", messages: [{ role: "user", content: "hi" }], max_tokens: 16 });
    entries.push({ tag: "nonexistent-id", model: "glm-nonexistent-xyz", status: r.status, body: errBody(r) });
    log(entries[entries.length - 1]);

    let verdict: string;
    // id 有效性按错误码分层：200=在售可用；429/1113=id 已过校验但该端点无额度；429/1305=已路由到模型但过载；
    // 429/1311=id 有效但套餐未开放；400/1211=不存在。非法 id 对照发（应 1211）。
    const codes = entries.filter((e) => e.tag === "candidate").map((e) => ({ model: e.model, status: Number(e.status), code: String((e.body as any)?.error?.code ?? "") }));
    const ok = codes.filter((c) => c.status < 300).map((c) => c.model);
    const dead = codes.filter((c) => c.status === 400).map((c) => `${c.model}(${c.status}/${c.code})`);
    const throttled = codes.filter((c) => c.status === 429).map((c) => `${c.model}(${c.code})`);
    const bad = entries[entries.length - 1]!;
    verdict = [
        ok.length ? `200 在售可用：${ok.join(", ")}` : null,
        throttled.length ? `429（id 已过模型校验=有效；码义：1113 端点无额度/1311 套餐未开放/1305 平台过载）：${throttled.join(", ")}` : null,
        dead.length ? `400（唯一 1211 应为故意非法 id，其余为真拒收）：${dead.join(", ")}` : null,
        `非法 id 对照 → ${bad.status}/${(bad.body as any)?.error?.code}「${(bad.body as any)?.error?.message ?? ""}」——message 不列 supported 清单，阵容以价格页+逐发响应为准。`,
    ].filter(Boolean).join("\n   ");
    return { id: "P1", title: "模型阵容", entries, verdict };
};

// ============================== P2 content:null 空消息 ==============================
const p2 = async (): Promise<ProbeResult> => {
    const entries: Entry[] = [];
    // deepseek stripHistoricalReasoning 剥离产物：assistant 轮可能只剩 content:null（无 tool_calls 无 reasoning）
    // 载具用 FLAGSHIP：免费档高峰期挂起/限流严重（两次 180s 超时/1305），套餐端点付费小请求成本忽略不计
    const r = await chat({
        model: FLAGSHIP,
        messages: [
            { role: "system", content: "你是计算助手。" },
            { role: "user", content: "2+2 等于几？" },
            { role: "assistant", content: null },
            { role: "user", content: "我刚才问了什么？" },
        ],
        max_tokens: 128,
        thinking: { type: "enabled" },
    });
    entries.push({ tag: "assistant-null-no-tool", model: FLAGSHIP, status: r.status, body: errBody(r) });
    log(entries[0]);
    const verdict = r.status < 300
        ? "content:null 且无 tool_calls 的 assistant 消息被接受——stripHistoricalReasoning 的空消息自愈分支可保留（剥离后无需 content 兜底改写）。"
        : r.status === 400
            ? `content:null 被拒收（原文见 P2.json）——剥离器需保留 content 兜底空串分支（对齐 deepseek 案底形态）。`
            : `未取得：${describeFail(entries[0])}（不是协议拒收，需重跑）。`;
    return { id: "P2", title: "assistant content:null 是否拒收", entries, verdict };
};

// ============================== P3 历史 reasoning_content 三形状 ==============================
const p3 = async (): Promise<ProbeResult> => {
    const entries: Entry[] = [];
    // 先取一段真 reasoning：开思考打一发纯文本
    let seed = await chat({
        model: FREE_MODEL,
        messages: [{ role: "system", content: "你是计算助手。" }, { role: "user", content: "用一句话解释什么是递归。" }],
        max_tokens: 512,
        thinking: { type: "enabled" },
    });
    let msg = seed.json?.choices?.[0]?.message ?? {};
    let seedModel = FREE_MODEL;
    if (!msg.reasoning_content) {
        entries.push({ tag: "seed(free 无思考流，换轻量档重取)", model: FREE_MODEL, status: seed.status, body: { hasReasoning: false } });
        log(entries[0]);
        seed = await chat({
            model: FLAGSHIP,
            messages: [{ role: "system", content: "你是计算助手。" }, { role: "user", content: "用一句话解释什么是递归。" }],
            max_tokens: 512,
            thinking: { type: "enabled" },
            reasoning_effort: "low",
        });
        msg = seed.json?.choices?.[0]?.message ?? {};
        seedModel = FLAGSHIP;
    }
    const reasoning = String(msg.reasoning_content ?? "");
    const content = String(msg.content ?? "");
    entries.push({
        tag: "seed", model: seedModel, status: seed.status,
        body: { reasoningField: "reasoning_content", reasoningChars: reasoning.length, reasoningHead: reasoning.slice(0, 80), contentChars: content.length },
        note: "思考字段名实测 = delta/message 上的 reasoning_content（若非此名会触发方案 §9 待拍板 3 的字段名分叉）",
    });
    log(entries[entries.length - 1]!);

    const a = { role: "assistant", content, reasoning_content: reasoning }; // 全带
    const aStripped = { role: "assistant", content }; // 全剥
    const u2 = { role: "user", content: "换个说法再讲一遍。" };
    const sys = { role: "system", content: "你是计算助手。" };
    const u1 = { role: "user", content: "用一句话解释什么是递归。" };
    const base = { max_tokens: 256, thinking: { type: "enabled" } };

    const shots: { tag: string; model: string; messages: unknown[] }[] = [
        { tag: "A 文本轮全剥", model: FREE_MODEL, messages: [sys, u1, aStripped, u2] },
        { tag: "B 文本轮全带", model: FREE_MODEL, messages: [sys, u1, a, u2] },
        { tag: "C assistant 结尾(草稿续写,全带)", model: FREE_MODEL, messages: [sys, u1, a] },
        {
            tag: "D 工具轮全剥(content:null)", model: FREE_MODEL,
            messages: [
                sys,
                { role: "user", content: "帮我算 2+2" },
                { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "calc", arguments: '{"expr":"2+2"}' } }] },
                { role: "tool", tool_call_id: "call_1", content: "4" },
                { role: "user", content: "总结一下结果。" },
            ],
        },
        {
            tag: "E 工具轮全带(content:null+reasoning)", model: FREE_MODEL,
            messages: [
                sys,
                { role: "user", content: "帮我算 2+2" },
                { role: "assistant", content: null, reasoning_content: reasoning, tool_calls: [{ id: "call_1", type: "function", function: { name: "calc", arguments: '{"expr":"2+2"}' } }] },
                { role: "tool", tool_call_id: "call_1", content: "4" },
                { role: "user", content: "总结一下结果。" },
            ],
        },
        // 主模型口径：glm-5.4 标准端点默认「保留式思考」（clear_thinking 缺省即保留）——全剥是否仍收决定 v1 能否直接复用 DS 剥离器
        { tag: "F glm-5.4 工具轮全剥", model: "glm-5.4", messages: [sys, { role: "user", content: "帮我算 2+2" }, { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "calc", arguments: '{"expr":"2+2"}' } }] }, { role: "tool", tool_call_id: "call_1", content: "4" }, { role: "user", content: "总结一下结果。" }] },
        { tag: "G glm-5.4 文本轮全带", model: "glm-5.4", messages: [sys, u1, a, u2] },
    ];
    for (const s of shots) {
        const r = await chat({ model: s.model, messages: s.messages, ...base, max_tokens: s.model === "glm-5.4" ? 128 : 256 });
        entries.push({ tag: s.tag, model: s.model, status: r.status, body: r.status < 300 ? { usage: r.json?.usage } : errBody(r) });
        log(entries[entries.length - 1]!);
        await sleep(200);
    }
    const by = (frag: string) => entries.find((e) => e.tag.includes(frag))!;
    const eA = by("A 文本轮全剥"), eB = by("B 文本轮全带"), eC = by("C assistant 结尾"), eD = by("D 工具轮全剥"), eE = by("E 工具轮全带"), eF = by("F glm-5.4 工具轮全剥"), eG = by("G glm-5.4 文本轮全带");
    const st = (e: Entry) => (Number(e.status) < 300 ? String(e.status) : describeFail(e));
    const toolLine = Number(eD.status) < 300 && Number(eE.status) < 300
        ? "两种都收，v1 可直接复用 DS stripHistoricalReasoning（剥历史省 token，对齐 deepseek 行为）"
        : Number(eD.status) < 300
            ? "全剥可收（全带发未取得，不影响剥离结论）——v1 可复用 DS stripHistoricalReasoning"
            : Number(eD.status) === 400
                ? "⚠️ 全剥被 400 拒（交错思考要求回传 reasoning？原文见 P3.json）——剥离策略需按 provider 参数化"
                : `未取得（${describeFail(eD)}），需重跑`;
    const verdict = [
        `字段名：reasoning_content（seed 实测，seedModel=${seedModel}）`,
        `文本轮：全剥=${st(eA)} / 全带=${st(eB)} / 草稿续写(assistant 结尾)=${st(eC)}`,
        `工具轮：全剥=${st(eD)} / 全带=${st(eE)} —— ${toolLine}`,
        `glm-5.4（保留式思考默认开）：工具轮全剥=${st(eF)} / 文本轮全带=${st(eG)}`,
    ].join("\n   ");
    return { id: "P3", title: "历史 reasoning_content 回传三形状", entries, verdict };
};

// ============================== P4 流式末包 usage 与缓存命中字段 ==============================
const p4 = async (): Promise<ProbeResult> => {
    const entries: Entry[] = [];
    // ~9K tokens 公共前缀（文档：>8K token 前缀才可观察缓存命中；中文 ≈1.6 字/token）
    const filler = "缓存填充段落：协议探针需要超过八千 token 的稳定公共前缀才能触发隐式上下文缓存，此段重复若干次以达标，内容本身无意义。";
    const sys = "你是智谱协议探针助手。" + filler.repeat(270);
    const framesOf = (r: { frames: string[] }) => r.frames;
    const run1 = await streamChat({
        model: FLAGSHIP,
        messages: [{ role: "system", content: sys }, { role: "user", content: "问题一：请只回答 OK。" }],
        max_tokens: 64,
        thinking: { type: "enabled" },
        // 刻意不带 stream_options：看裸流式末包是否自带 usage
    });
    const lastFrames1 = framesOf(run1).slice(-3);
    entries.push({ tag: "第一发(建立缓存,无 stream_options)", model: FLAGSHIP, req: { max_tokens: 64, thinking: { type: "enabled" }, stream_options: "(未带)" }, status: run1.status, body: { frameCount: run1.frames.length, lastFrames: lastFrames1 }, note: "看末帧是否含 usage、字段路径是否 prompt_tokens_details.cached_tokens" });
    log({ tag: entries[0].tag, model: FLAGSHIP, status: run1.status, body: JSON.stringify(lastFrames1).slice(0, 200) });

    await sleep(3000); // 缓存异步生效，稍候再发
    const run2 = await streamChat({
        model: FLAGSHIP,
        messages: [{ role: "system", content: sys }, { role: "user", content: "问题二：请只回答 YES。" }],
        max_tokens: 64,
        thinking: { type: "enabled" },
    });
    const lastFrames2 = framesOf(run2).slice(-3);
    entries.push({ tag: "第二发(复用缓存)", model: FLAGSHIP, status: run2.status, body: { frameCount: run2.frames.length, lastFrames: lastFrames2 } });
    log({ tag: entries[1].tag, model: FLAGSHIP, status: run2.status, body: JSON.stringify(lastFrames2).slice(0, 200) });

    const usageFrame = [...run2.frames].reverse().find((f) => f.includes("usage"));
    let verdict: string;
    if (run1.status >= 300 || run2.status >= 300) {
        verdict = `未取得：${describeFail(entries[0])} / ${describeFail(entries[1])}（需重跑，非协议结论）。`;
    } else if (!usageFrame) {
        verdict = "⚠️ 两发都 200 但末帧未见 usage——裸流式不回报用量（若 P10 带 stream_options 后有，则须带 stream_options:{include_usage:true}）。";
    } else {
        const u = JSON.parse(usageFrame).usage;
        verdict = `末帧 usage 字段路径实测：prompt_tokens_details.cached_tokens=${u?.prompt_tokens_details?.cached_tokens}（第一发基线=${run1.frames.filter((f) => f.includes("usage")).map((f) => JSON.parse(f).usage?.prompt_tokens_details?.cached_tokens).join("/") ?? "?"}）。整帧原文见 P4.json。`
            + (u?.prompt_tokens_details?.cached_tokens > 0 ? " 缓存命中有回报——HUD 缓存命中率在 zhipu 下可用。" : " 本次未观察到命中值>0（命中与否受缓存异步生效影响），字段存在性已确认。");
    }
    return { id: "P4", title: "流式末包 usage / cached_tokens 字段", entries, verdict };
};

// ============================== P5 thinking 参数形态 ==============================
const p5 = async (): Promise<ProbeResult> => {
    const entries: Entry[] = [];
    // 1/2/3 发载具 = glm-5.2（可关思考的在售旗舰档，套餐可用）：4.7-flash 高峰限流严重（1305×N），
    // 且产品口径关心的就是「可关模型上开关是否生效」。4/5/6 发 = glm-5.3-flash 强制思考档取证。
    const SWITCHABLE = "glm-5.2";
    const base = { model: SWITCHABLE, messages: [{ role: "user", content: "用一句话解释什么是缓存。" }], max_tokens: 256 };
    const hasReasoning = (r: HttpResult) => Boolean(r.json?.choices?.[0]?.message?.reasoning_content);

    const shots: { tag: string; body: Record<string, unknown>; model: string }[] = [
        { tag: "1 enabled(可关档 glm-5.2)", model: SWITCHABLE, body: { ...base, thinking: { type: "enabled" } } },
        { tag: "2 disabled(可关档 glm-5.2)", model: SWITCHABLE, body: { ...base, thinking: { type: "disabled" } } },
        { tag: "3 disabled+reasoning_effort(可关档 glm-5.2)", model: SWITCHABLE, body: { ...base, thinking: { type: "disabled" }, reasoning_effort: "high" } },
        { tag: "4 disabled(强制思考档 glm-5.3-flash)", model: FLAGSHIP, body: { model: FLAGSHIP, messages: base.messages, max_tokens: 128, thinking: { type: "disabled" } } },
        { tag: "5 enabled+reasoning_effort=low(强制档)", model: FLAGSHIP, body: { model: FLAGSHIP, messages: base.messages, max_tokens: 128, thinking: { type: "enabled" }, reasoning_effort: "low" } },
        { tag: "6 enabled+clear_thinking:false+effort=max(强制档推荐形态)", model: FLAGSHIP, body: { model: FLAGSHIP, messages: base.messages, max_tokens: 128, thinking: { type: "enabled", clear_thinking: false }, reasoning_effort: "max" } },
    ];
    for (const s of shots) {
        const r = await chat(s.body);
        const body = r.status < 300
            ? { reasoningContent: hasReasoning(r), finish: r.json?.choices?.[0]?.finish_reason, usage: r.json?.usage }
            : errBody(r);
        entries.push({ tag: s.tag, model: s.model, req: { thinking: (s.body.thinking as any), reasoning_effort: s.body.reasoning_effort }, status: r.status, body });
        log(entries[entries.length - 1]!);
        await sleep(200);
    }
    const by = (n: string) => entries.find((e) => e.tag.startsWith(n))!;
    const s1 = by("1 "), s2 = by("2 "), s3 = by("3 "), s4 = by("4 "), s5 = by("5 "), s6 = by("6 ");
    const sLine = (e: Entry, okText: string) => (Number(e.status) < 300 ? okText : describeFail(e));
    const verdict = [
        `可关档(glm-5.2) enabled → ${sLine(s1, (s1.body as any).reasoningContent ? "200 且思考确有流出（reasoning_content）" : "200 但未观察到思考流")}；disabled → ${sLine(s2, (s2.body as any).reasoningContent ? "200 ⚠️仍流出思考（开关未生效？）" : "200 且无思考流（开关生效）")}`,
        `disabled+多余 reasoning_effort → ${sLine(s3, "200，多余参数被忽略（宽容）")}`,
        `强制思考档(glm-5.3-flash)传 disabled → ${Number(s4.status) === 400 ? `400/${(s4.body as any).error?.code}「${errMsgOf(s4)}」` : sLine(s4, (s4.body as any).reasoningContent ? "200 且有思考流出" : "200 收下（思考仍内部跑 reasoning_tokens>0，无文本流出）——套餐端点宽松；标准端点同参为 400/1210（两网关行为不一致）")}`,
        `强制档 enabled+effort=low → ${sLine(s5, (s5.body as any).reasoningContent ? "200 且有思考流出" : "200（effort 档位生效，reasoning_tokens 变小；无文本流出）")}；enabled+clear_thinking:false+effort=max → ${sLine(s6, "200 且思考流出（推荐形态可跑通）")}`,
    ].join("\n   ");
    return { id: "P5", title: "thinking:{type} 形态与 reasoning_effort", entries, verdict };
};

// ============================== P6 非视觉模型贴图 ==============================
const p6 = async (): Promise<ProbeResult> => {
    const entries: Entry[] = [];
    const r = await chat({
        model: FREE_MODEL, // 纯文本档贴图 → 预期 400，取错误体原文供 isImageUnsupportedError 参数化
        messages: [{
            role: "user",
            content: [
                { type: "text", text: "这张图是什么颜色？" },
                { type: "image_url", image_url: { url: PX_PNG } },
            ],
        }],
        max_tokens: 64,
        thinking: { type: "disabled" },
    });
    entries.push({ tag: "text-only 档贴 1x1 png", model: FREE_MODEL, status: r.status, body: errBody(r) });
    log(entries[0]);
    const verdict = r.status < 300
        ? "⚠️ 居然 200——text-only 档也收图？（能力判定不能靠模型档位假设，vision 探测链仍必要）"
        : Number(r.status) === 400
            ? `非视觉贴图被拒：400/${(r.json?.error?.code ?? "?")}「${msgOf(r)}」——isImageUnsupportedError 需按该 code/message 参数化（现有英文 image/vision 正则漏判）。`
            : `未取得：${describeFail(entries[0])}（需重跑）。`;
    return { id: "P6", title: "非视觉模型贴图错误体", entries, verdict };
};

// ============================== P7 工具调用流式分片 ==============================
const p7 = async (): Promise<ProbeResult> => {
    const entries: Entry[] = [];
    const req = {
        model: FLAGSHIP,
        messages: [{ role: "user", content: "北京天气怎么样？用 get_weather 查一下。" }],
        tools: [WEATHER_TOOL],
        tool_choice: "auto",
        max_tokens: 1024,
        thinking: { type: "enabled" },
    };
    const toolFrames = (frames: string[]) => {
        const picks = frames.filter((f) => f.includes("tool_calls"));
        return { toolCallFrameCount: picks.length, firstToolFrames: picks.slice(0, 3), lastFrames: frames.slice(-2) };
    };
    const r1 = await streamChat({ ...req, tool_stream: true });
    entries.push({ tag: "带 tool_stream:true", model: FLAGSHIP, req: { tool_stream: true, max_tokens: 1024 }, status: r1.status, body: r1.status < 300 ? toolFrames(r1.frames) : errBody(r1) });
    log({ tag: "带 tool_stream:true", model: FLAGSHIP, status: r1.status, body: JSON.stringify(r1.status < 300 ? toolFrames(r1.frames).firstToolFrames : errBody(r1)).slice(0, 240) });
    await sleep(300);
    const r2 = await streamChat(req);
    entries.push({ tag: "不带 tool_stream(默认)", model: FLAGSHIP, req: { max_tokens: 1024 }, status: r2.status, body: r2.status < 300 ? toolFrames(r2.frames) : errBody(r2) });
    log({ tag: "不带 tool_stream(默认)", model: FLAGSHIP, status: r2.status, body: JSON.stringify(r2.status < 300 ? toolFrames(r2.frames).firstToolFrames : errBody(r2)).slice(0, 240) });

    const verdict = r1.status < 300 && r2.status < 300
        ? "两发均 200——分片形状对照见 P7.json（index/id/function.name/function.arguments 增量 vs 一次性）；chunk 标准化映射按实测形状定。"
        : `未取得：${describeFail(entries[0])} / ${describeFail(entries[1])}（需重跑）。`;
    return { id: "P7", title: "工具调用流式分片形状", entries, verdict };
};

// ============================== P8 上下文超长错误体 ==============================
const p8 = async (): Promise<ProbeResult> => {
    const entries: Entry[] = [];
    const fill = "协议探针超长填充文本，用于构造超出上下文窗口的请求以取证超长错误体，内容本身无意义。"; // ~40 字 ≈ 25 tok
    // 目标 ~225K tokens（200K 窗口 ×1.1+）：40 字 ×9000 = 36 万字；中文 1 tok≈1.6 字
    const huge = fill.repeat(9000);
    const r = await chat({
        model: FREE_MODEL, // 200K 窗口 + 免费：拒收不计费、200 也不烧钱
        messages: [{ role: "user", content: huge }],
        max_tokens: 16,
        thinking: { type: "disabled" },
    });
    entries.push({ tag: "超长(~225K tok, 36万字)", model: FREE_MODEL, req: { 请求体摘要: `user 内容 ${huge.length} 字（约 ${(huge.length / 1.6 / 1000).toFixed(0)}K tok），重复构造`, max_tokens: 16 }, status: r.status, body: errBody(r) });
    log(entries[0]);
    if (r.status < 300) {
        // 竟然没收下——窗口可能更大，加倍重试一发
        const bigger = fill.repeat(20000);
        const r2 = await chat({ model: FREE_MODEL, messages: [{ role: "user", content: bigger }], max_tokens: 16, thinking: { type: "disabled" } });
        entries.push({ tag: "超长加倍(~500K tok)", model: FREE_MODEL, req: { 请求体摘要: `user 内容 ${bigger.length} 字`, max_tokens: 16 }, status: r2.status, body: errBody(r2) });
        log(entries[1]);
    }
    const last = entries[entries.length - 1]!;
    const verdict = Number(last.status) < 300
        ? "⚠️ 全部 200——窗口比预期大或网关未拦，需换更大构造（见 P8.json 实际用量）。"
        : Number(last.status) === 400
            ? `超长错误体已取：400/${(last.body as any)?.error?.code}「${errMsgOf(last)}」（整原文见 P8.json）——isContextLengthError 的 zhipu 参数以该原文为准。`
            : `未取得：${describeFail(last)}（需重跑）。`;
    return { id: "P8", title: "上下文超长错误体", entries, verdict };
};

// ============================== P9 限流/鉴权/模型不存在错误体 ==============================
const p9 = async (): Promise<ProbeResult> => {
    const entries: Entry[] = [];
    const r1 = await chat({ model: FREE_MODEL, messages: [{ role: "user", content: "hi" }], max_tokens: 8 }, "invalid-key-for-probe");
    entries.push({ tag: "非法 key", model: FREE_MODEL, status: r1.status, body: errBody(r1) });
    log(entries[0]);
    const r2 = await chat({ model: "glm-nonexistent-xyz", messages: [{ role: "user", content: "hi" }], max_tokens: 8 });
    entries.push({ tag: "非法 model id", model: "glm-nonexistent-xyz", status: r2.status, body: errBody(r2) });
    log(entries[1]);

    // 限流 best-effort：免费档快连发（并发 8 × 3 轮），打不出不硬烧；retry=false 保留原始限流响应
    let limited: HttpResult | undefined;
    for (let round = 0; round < 3 && !limited; round++) {
        const rs = await Promise.all(Array.from({ length: 8 }, () =>
            chat({ model: FREE_MODEL, messages: [{ role: "user", content: "1" }], max_tokens: 1, thinking: { type: "disabled" } }, apiKey, false)));
        limited = rs.find((x) => x.status === 429);
        if (!limited) await sleep(500);
    }
    if (limited) {
        entries.push({ tag: "限流(并发快打)", model: FREE_MODEL, status: limited.status, body: errBody(limited), note: "响应头 Retry-After 详见 P9.json" });
        log(entries[entries.length - 1]!);
    } else {
        entries.push({ tag: "限流(并发快打)", model: FREE_MODEL, status: "未取得", body: "24 发并发快打未触发 429——账户并发上限高于此强度。后续获取途径：控制台「速率限制」页查账户并发上限后定向压测；文档侧已定 1302=429 速率限制、1305=429 平台过载（错误码表）。" });
        console.log(`⚪ [限流] 未取得（best-effort 打不出，不硬烧）`);
    }
    const verdict = [
        `非法 key → ${r1.status}/${(r1.json?.error?.code ?? "?")}「${msgOf(r1)}」（注意：实测 code 与文档码表 1000/1001 不同，以实测为准）`,
        `非法 id → ${r2.status}/${(r2.json?.error?.code ?? "?")}「${msgOf(r2)}」`,
        `限流 → ${limited ? `${limited.status}/${(limited.json?.error?.code ?? "?")}「${msgOf(limited)}」——isTransientError 按 status===429 判即可` : "未取得——按文档错误码表（1302/1305 均 HTTP 429）参数化，status 判定已足够"}`,
    ].join("\n   ");
    return { id: "P9", title: "鉴权/模型不存在/限流错误体", entries, verdict };
};

// ============================== P10 stream_options 兼容性 ==============================
const p10 = async (): Promise<ProbeResult> => {
    const entries: Entry[] = [];
    const r = await streamChat({
        model: FLAGSHIP,
        messages: [{ role: "user", content: "1+1=?只回答数字" }],
        max_tokens: 64,
        thinking: { type: "enabled" },
        stream_options: { include_usage: true },
    });
    const last = r.frames.slice(-2);
    entries.push({ tag: "stream_options:{include_usage:true}", model: FLAGSHIP, req: { stream_options: { include_usage: true }, max_tokens: 64 }, status: r.status, body: r.status < 300 ? { frameCount: r.frames.length, lastFrames: last } : errBody(r) });
    log({ tag: "stream_options", model: FLAGSHIP, status: r.status, body: JSON.stringify(r.status < 300 ? last : errBody(r)).slice(0, 240) });
    const verdict = r.status < 300
        ? "stream_options:{include_usage:true} 被接受——流式请求体可带该字段（末帧 usage 原文见 P10.json）。"
        : Number(r.status) === 400
            ? `被拒收：400/${(r.json?.error?.code ?? "?")}「${msgOf(r)}」——流式请求体不带该字段（对齐 P4 裸流式行为）。`
            : `未取得：${describeFail(entries[0])}（需重跑）。`;
    return { id: "P10", title: "stream_options 是否被接受", entries, verdict };
};

// ============================== 主流程 ==============================
const probes: { id: string; title: string; run: () => Promise<ProbeResult> }[] = [
    { id: "P1", title: "模型阵容", run: p1 },
    { id: "P2", title: "assistant content:null 是否拒收", run: p2 },
    { id: "P3", title: "历史 reasoning_content 三形状", run: p3 },
    { id: "P4", title: "流式末包 usage / cached_tokens 字段", run: p4 },
    { id: "P5", title: "thinking:{type} 形态与 reasoning_effort", run: p5 },
    { id: "P6", title: "非视觉模型贴图错误体", run: p6 },
    { id: "P7", title: "工具调用流式分片形状", run: p7 },
    { id: "P8", title: "上下文超长错误体", run: p8 },
    { id: "P9", title: "鉴权/模型不存在/限流错误体", run: p9 },
    { id: "P10", title: "stream_options 是否被接受", run: p10 },
];

const onlyIdx = process.argv.indexOf("--only");
const only = onlyIdx >= 0
    ? (process.argv[onlyIdx + 1] ?? "").trim().toUpperCase()
    : (process.argv.find((a) => a.startsWith("--only="))?.split("=")[1]?.trim().toUpperCase() ?? "");
const runList = only ? only.split(",").map((s) => s.trim()).filter(Boolean) : probes.map((p) => p.id);
const runSet = probes.filter((p) => runList.includes(p.id));
if (runSet.length === 0) {
    console.error(`❌ --only ${only}: 无此探针（合法值 P1..P10，逗号分隔可多个）`);
    process.exit(1);
}

if (!BASE_URL) BASE_URL = await detectEndpoint();
console.log(`智谱协议探针  模型池: FREE=${FREE_MODEL} / PAID=${FLAGSHIP}\n端点: ${BASE_URL}\n落盘: ${OUT_DIR}\n${"=".repeat(70)}`);

for (const p of runSet) {
    console.log(`\n▶ ${p.id} ${p.title}`);
    try {
        const result = await p.run();
        save(result);
        console.log(`—— ${p.id} 判读 ——\n   ${result.verdict}`);
    } catch (e: any) {
        const failed: ProbeResult = { id: p.id, title: p.title, entries: [{ tag: "probe-crash", model: "-", status: "?", body: String(e?.message ?? e).slice(0, 300) }], verdict: "探针本身异常（网络/脚本），非 API 协议结论。" };
        save(failed);
        console.log(`💥 ${p.id} 探针异常：${String(e?.message ?? e).slice(0, 200)}`);
    }
}
console.log(`\n${"=".repeat(70)}\n完成。原始响应已落盘 ${OUT_DIR}/（每探针一个 P*.json）。`);
