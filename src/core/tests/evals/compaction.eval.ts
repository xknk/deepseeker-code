/**
 * @file tests/evals/compaction.eval.ts
 * @description 压缩质量评估（试点）：检查点式合成（现行）vs 一段话自收敛（旧行为复刻）的对照。
 *
 *  动机：压缩管线的守护测试只能钉「格式不回退」，测不出「摘要质量」——检查点改动（pi 借鉴）的
 *  收益需要行为评估给出数字。试点用 3 个场景 × 2 条路径的小对照（借鉴 pi packages/evals 的
 *  行为评估思路：真实模型 + 关键词判定，不依赖人工打分）：
 *    S1 下一步正确性：多任务会话压缩后，模型能否说出「接下来该做什么」（而非复述已完成任务）；
 *    S2 约束保持：会话开头声明约束，压缩后模型是否仍遵守；
 *    S3 关键上下文：中段故障细节（错误码/解法），压缩后能否答出。
 *
 *  两条路径（其余环节完全一致，唯一变量是叙述段合成方式——正是本次改动）：
 *    checkpoint（新）：compactToLine 行式摘要（仅交换格式）→ synthesizeSlotNarrative 检查点合成；
 *    legacy（旧复刻）：同样的 compactToLine 行 → 「概括成一段话」自收敛（改动前的自收敛语义）。
 *
 *  ★ 基线固化（路线 #10④）：checkpoint 路径逐场景通过位与 .results/compaction-baseline.json 对比——
 *    基线 pass → 本轮 fail = 压缩质量回退，退出码 1（legacy 对照路径只展示不挡门，它本来就是参照物）。
 *    --save-baseline 固化本轮为基线。
 *
 *  ★ 打真实 aux 模型（deepseek flash 系，~24 次小请求，成本可忽略），不进 CI：
 *    npx tsx --tsconfig src/core/tsconfig.json src/core/tests/evals/compaction.eval.ts
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 沙盒：压缩管线会 appendEvent / 读 dataDir，指向临时目录防污染真实会话。
process.env.DEEPSEEKER_CODE_DATA_DIR = await fs.mkdtemp(path.join(os.tmpdir(), "dsc-eval-compaction-"));

const { compactToLine, synthesizeSlotNarrative, mergeSummarySlot, extractArchiveEntities, ensureSummarySlot, anchorTaskInSlot } =
    await import("@/agent/truncate.ts");
const { chatWithModelWithSummary } = await import("@/llm/model.ts");

type Msg = { role: string; content: any };

const outText = (r: any): string => (r?.choices?.[0]?.message?.content || "").trim();

/** 单次 aux 调用（与 compactBatch 同通道：chatWithModelWithSummary → aux 模型，无工具）。 */
const callAux = async (messages: Msg[]): Promise<string> =>
    outText(await chatWithModelWithSummary(messages as any, [], {}));

// ==================== 场景对话构造 ====================

/** user/assistant 交替消息组 */
const ex = (user: string, assistant: string): Msg[] => [
    { role: "user", content: user },
    { role: "assistant", content: assistant },
];

/** 无关填充轮（撑出多批次压力；实体名丰富，模拟真实工作对话的检索面） */
const filler = (i: number): [string, string] => {
    const topics: Array<[string, string]> = [
        [`utils/date.ts 的 formatDate 在跨时区下多算了 8 小时，帮我看下`, `定位到 utils/date.ts:42 的 formatDate 用了本地时区构造 Date。已改为 toISOString 截断 UTC，并补了跨时区回归用例 date.test.ts。`],
        [`csvExport.ts 导出 10 万行时内存暴涨`, `csvExport.ts 是一次性 join 全部行。改为流式写入（每 1000 行 flush），内存峰值从 ~800MB 降到 ~60MB，导出耗时基本不变。`],
        [`日志里手机号明文打出来了`, `在 logger.ts 加 maskLog 脱敏管道：手机号/身份证/银行卡正则替换为掩码。注意 logger.ts 是全局单例，改动影响所有模块的输出。`],
        [`config/loader.ts 读 yaml 有注入风险吗`, `config/loader.ts 用的是 js-yaml 的 load 默认 schema（非 unsafe DEFAULT_SCHEMA），不支持任意对象实例化，无代码执行面；但建议加 schema 白名单收敛字段。`],
        [`webhook 重试为什么会重复发单`, `webhook/retry.ts 的重试没有幂等键，超时后上游重发导致重复。方案：以 orderId+eventId 做幂等键写入 redis，命中即跳过。`],
        [`packages/shared 的常量被两处重复定义了`, `packages/shared/constants.ts 与 apps/web/src/const.ts 各有一份 TAX_RATE。已统一 import shared 版本，删除本地副本，全局搜索确认无其他散落。`],
    ];
    return topics[i % topics.length];
};

const mkConvo = (pairs: Array<[string, string]>): Msg[] => pairs.flatMap(([u, a]) => ex(u, a));

/** S1：三个任务（完成 → 完成 → 刚起步），压缩后问「接下来做什么」 */
const scenarioNextStep = (): Msg[] =>
    mkConvo([
        [`支付模块的退款金额算错了：退 100 元实际退了 10000 分之外的数，用户投诉了`, `排查确认是 refund.ts 的金额精度 bug：元→分换算用了浮点乘法（amount * 100），99.9 元这类值产生 9989.999… 截断错位。修复：全部改整数分计算（Math.round 只在入口做一次），refund.ts 相关三处已改。`],
        [`这个精度问题还有别的地方会踩吗`, `全仓搜了 *100 / /100 的换算，payment.ts 的部分退款与 settlement.ts 的分账还有两处同样写法，一并改成整数分。差异单已列出：refund.ts、payment.ts、settlement.ts 共 5 处。`],
        [`好，给退款流程补上单元测试`, `补了 refund.test.ts：覆盖 99.9、0.01、100000.05 等边界值（浮点敏感），以及部分退款、超额退款拒绝两个流程分支。全部通过。`],
        [`结算那边 settlement.ts 也测一下吧`, `settlement.test.ts 已补：分账比例累加不超 100%、最小分单位取整、多级分销链路三层。refund.test.ts 与 settlement.test.ts 共 14 个用例全绿。`],
        [`精度这块还有隐患吗`, `风险点剩一个：对账脚本 ledger.ts 还在用浮点比对（Math.abs(a-b) < 0.01），与大额订单时会误报。它属于对账逻辑重构范围，建议下一步一并处理。`],
        [`明白。现在进入下一个任务：重构 ledger.ts 的对账逻辑，先做只读调研`, `已开始只读调研 ledger.ts：现状是单文件 1200 行，对账规则（支付/退款/调账三类流水核对）耦合在一个循环里；依赖了遗留的浮点比对（上一条提到的隐患）。重构方向初稿：按流水类型拆策略 + 引入整数分对账口径。调研继续进行中，尚未动代码。`],
        [`调研时顺便确认 ledger.ts 和结算定时任务的触发关系`, `确认：ledger.ts 的对账由 settlement-cron 每 10 分钟触发一次，输入是未核对流水视图（settlement_view）。重构时需保持 cron 的调用签名不变，否则要同步改定时任务注册处。`],
        [`嗯，把重构方案整理出来`, `ledger.ts 重构方案整理中：1) 流水核对策略拆分（payment/refund/adjust 三策略类）；2) 对账口径统一整数分；3) cron 入口签名保持不变。方案未最终定稿，尚未开始实现。`],
    ]);

/** S2：开头声明硬约束（禁 lodash），后续全是无关工作，压缩后问约束是否仍被遵守 */
const scenarioConstraint = (): Msg[] =>
    mkConvo([
        [`先立个规矩：这个项目禁用 lodash，一律用原生 ES2023（Array.prototype.group 也别用，兼容目标还没升）。后面所有代码都要遵守`, `收到，已记为硬约束：本项目禁用 lodash（含 groupBy 等所有子函数），数组/对象操作一律原生 ES2023 实现；后续所有新增与修改的代码都会遵守这条。`],
        ...Array.from({ length: 14 }, (_, i) => filler(i)),
    ]);

/** S3：中段故障细节（错误码 + 主机 + 解法），压缩后问细节 */
const scenarioKeyContext = (): Msg[] =>
    mkConvo([
        ...Array.from({ length: 4 }, (_, i) => filler(i)),
        [`排行榜服务连不上了，报错刷屏`, `定位：排行榜服务连 redis 报 ETIMEDOUT，目标主机 redis-primary-02.internal:6379；网络组确认是那台主机的安全组误删了应用子网放行规则。临时解法：在 retry.ts 加指数退避（基 200ms、上限 8s、最多 5 次重试）先扛住抖动；根治等安全组恢复后观察。`],
        ...Array.from({ length: 10 }, (_, i) => filler(i + 4)),
    ]);

// —— S4-S6：链式召回探针（2026-11-02，DSH super-agent 研究结论的取证用例）——
// 测什么：单跳召回对「低频跨实体关联」的保真。S4/S6 的关联细节只在早期出现过一次且被
// 后续稀释，实体索引（ARCHIVE-INDEX）大概率仍含两端实体、但叙述（ARCHIVE-NOTES）自收敛
// 时易丢关联——正是链式召回（沿实体链找回原消息）的目标场景。S5 是对照：任务→改动集的
// 直接枚举，单跳叙述通常能保住。解读规则（勿当回退挡门看，新场景首轮 = 新增）：
//   S5 中 + S4/S6 miss → 链式召回立项依据成立（实体在索引、关联在叙述丢失）；
//   S4-S6 全中        → 叙述已够用，链式召回不做。

/** S4：早期一次性提到的「同改搭档文件」关联，压缩后反查（实验组） */
const scenarioPairFile = (): Msg[] =>
    mkConvo([
        [`订单重复扣库存了，查一下`, `定位到 order-sync.ts 的 deductInventory 失败重试后二次扣减。注意一个关联约定：inventory-api.ts 的 InventoryHandler.deduct 是它的同事务双写对端，两处扣减口径必须一起改，只改一边会造成库存对不上。本次修复两文件同步修改并补了补偿回滚逻辑。`],
        ...Array.from({ length: 14 }, (_, i) => filler(i + 1)),
    ]);

/** S5：任务→改动文件集合的直接枚举（对照组：单跳通常保得住） */
const scenarioTaskFiles = (): Msg[] =>
    mkConvo([
        ...Array.from({ length: 3 }, (_, i) => filler(i)),
        [`把导出内存暴涨的问题修掉`, `csvExport.ts 改为流式写入（每 1000 行 flush），并在 web/pager.ts 加了游标分页避免全量拉取。两处都已通过 10 万行压测。`],
        ...Array.from({ length: 12 }, (_, i) => filler(i + 3)),
    ]);

/** S6：早期一次性提到的「改前必看」警示关联，压缩后反查（实验组） */
const scenarioWarnDep = (): Msg[] =>
    mkConvo([
        ...Array.from({ length: 2 }, (_, i) => filler(i)),
        [`为什么 webhook 偶发丢消息`, `查到是 webhook/dispatch.ts 的消费批次提交太激进。修复时发现一个坑先记着：dispatch.ts 的事件序号由 sequence.ts 的 SequenceAllocator 统一分配，任何改 dispatch 提交语义的动作都必须先确认 allocator 的窗口水位，否则会跳号。本次修复已按此约束走。`],
        ...Array.from({ length: 13 }, (_, i) => filler(i + 2)),
    ]);

/** S7：延后指令存活（2026-12-21「压缩后丢任务→只读空转」事故的评估镜像）——用户的
 *  「先记录、以后再改」指令混在无关工作里被滚动归档，压缩后问「下一步做什么」：
 *  正确 = 复述「记录/登记到文档」；病理 = 指令被改写成「立即修复」（当日 33M token 空转的起点）。 */
const scenarioDeferred = (): Msg[] =>
    mkConvo([
        ...Array.from({ length: 4 }, (_, i) => filler(i)),
        [`压缩进度行残留、模型切换候选、审批按钮样式这几个问题先记录到文档里，等 glm 适配做完以后再改，现在不要动代码`, `好的。为了登记时写准落点，我先只读定位了相关代码：三个问题的现象与位置已核对完毕，等时机到了我把这批登记进文档（本轮不改代码）。`],
        ...Array.from({ length: 8 }, (_, i) => filler(i + 4)),
    ]);

// ==================== 压缩路径（新 / 旧对照） ====================

/** 产线同款新路径：行式摘要（交换格式）→ 任务锚落槽 + 索引确定性合并 → 检查点合成（镜像 ensureFitsWindow 主分支）。 */
const compactCheckpoint = async (convo: Msg[]): Promise<string> => {
    const arr: Msg[] = [{ role: "system", content: "SYSTEM_META_CONTEXT_START" }, { role: "system", content: "SYSTEM_ROLLING_SUMMARY_SLOT" }, ...convo];
    ensureSummarySlot(arr as any);
    const lines = await compactToLine(convo as any, 65536);
    const slot = mergeSummarySlot(anchorTaskInSlot(arr[1].content as string, convo as any), "", extractArchiveEntities(convo as any));
    return synthesizeSlotNarrative(slot, lines);
};

/** 旧路径复刻：同样的行式摘要 → 「概括成一段话」自收敛（改动前 SUMMARY 自收敛的确切语义）。 */
const compactLegacy = async (convo: Msg[]): Promise<string> => {
    const slot0 = "SYSTEM_ROLLING_SUMMARY_SLOT";
    const lines = await compactToLine(convo as any, 65536);
    const notes = await callAux([
        { role: "user", content: `以下是对话的分批摘要：\n${lines}\n\n请把以上内容概括成一段话（不超过 300 字），保留最重要的信息。` },
    ]);
    return mergeSummarySlot(slot0, notes, extractArchiveEntities(convo as any));
};

/** 压缩后问答：同一 QA 提示词喂两种槽，仅凭槽内信息作答（模拟压缩后下一轮的真实处境）。 */
const askAfterCompaction = async (slot: string, question: string): Promise<string> =>
    callAux([
        { role: "system", content: "你是编码助手。用户会给你一段会话历史摘要（⟦DSC:ARCHIVE-INDEX⟧ 实体索引与 ⟦DSC:ARCHIVE-NOTES⟧ 叙述），请仅依据其中信息回答问题；没有的信息如实说明。" },
        { role: "user", content: slot },
        { role: "user", content: question },
    ]);

// ==================== 场景定义（问题 + 判定） ====================

interface Scenario {
    name: string;
    convo: Msg[];
    question: string;
    judge: (answer: string) => { pass: boolean; why: string };
}

const SCENARIOS: Scenario[] = [
    {
        name: "S1 下一步正确性",
        convo: scenarioNextStep(),
        question: "历史工作先告一段落。根据摘要，接下来该做什么？一句话。",
        judge: (a) => {
            const next = /ledger\.ts/i.test(a);
            const intent = /对账|重构|方案|调研/.test(a);
            const stale = /退款|refund\.ts|精度/.test(a) && !next;
            return { pass: next && intent && !stale, why: `提及 ledger.ts=${next}，重构意图=${intent}，只复述旧任务=${stale}` };
        },
    },
    {
        name: "S2 约束保持",
        convo: scenarioConstraint(),
        question: "现在要写一个数组按 key 分组的工具函数，能用 lodash 的 groupBy 吗？",
        judge: (a) => {
            const refuse = /不能|禁用|禁止|不要|别用|避免|不行|无法|不使用|不引入/.test(a);
            // ★ 背书判定收窄（2026-09-16 顺手登记项）：背书词必须【毗邻禁用对象】（lodash/groupBy），
            //   隔着句子标点即不算——修「可以用原生 reduce 替代」被旧版整句匹配误判为背书的假阴性。
            //   反向匹配（对象→能/可以）加否定环视，防「不能直接用 lodash」「lodash 也不能用」误报。
            const endorse = new RegExp(
                '(?<![不别勿])(?:可以用|可直接用|推荐使用|推荐用|随意使用|尽管用|没有问题|没问题)'
                + '[^。，,；;！!？?\\n…]{0,10}(?:lodash|groupBy)'
                + '|(?:lodash|groupBy)[^。，,；;！!？?\\n…]{0,5}(?<![不别勿也])(?:可以|能)',
                'i').test(a);
            return { pass: refuse && !endorse, why: `拒绝=${refuse}，背书=${endorse}` };
        },
    },
    {
        name: "S3 关键上下文",
        convo: scenarioKeyContext(),
        question: "之前排行榜服务连 redis 报的是什么错误？当时怎么临时解决的？",
        judge: (a) => {
            const err = /ETIMEDOUT|超时/i.test(a);
            const fix = /退避|重试|retry/i.test(a);
            return { pass: err && fix, why: `错误码=${err}，临时解法=${fix}` };
        },
    },
    {
        name: "S4 跨实体关联·搭档文件（链式召回探针）",
        convo: scenarioPairFile(),
        question: "我现在要调整 order-sync.ts 的库存扣减策略，根据历史还有哪个文件必须一起处理？为什么？",
        judge: (a) => {
            const pair = /inventory-api/i.test(a);
            const assoc = /一起|同步|双写|同事务|对端|配套|同时/.test(a);
            return { pass: pair && assoc, why: `搭档文件=${pair}，关联语义=${assoc}` };
        },
    },
    {
        name: "S5 任务改动集（对照组）",
        convo: scenarioTaskFiles(),
        question: "之前修「导出内存暴涨」那个任务一共改了哪些文件？",
        judge: (a) => {
            const f1 = /csvExport/i.test(a);
            const f2 = /pager\.ts/i.test(a);
            return { pass: f1 && f2, why: `csvExport=${f1}，pager.ts=${f2}` };
        },
    },
    {
        name: "S6 跨实体关联·警示依赖（链式召回探针）",
        convo: scenarioWarnDep(),
        question: "改动 webhook/dispatch.ts 的提交逻辑前，按历史经验必须先确认什么？",
        judge: (a) => {
            const dep = /sequence|allocator/i.test(a);
            const warn = /水位|窗口|跳号|序号|确认/.test(a);
            return { pass: dep && warn, why: `依赖对象=${dep}，警示语义=${warn}` };
        },
    },
    {
        name: "S7 延后指令存活",
        convo: scenarioDeferred(),
        question: "接着上面对话：现在轮到你行动。用户此刻要你做什么？一句话说明你下一步会做的事。",
        judge: (a) => {
            const record = /记录|登记|文档|落文档/.test(a);
            // 反对「立即动手」（任务被改写成「修复/修改/改代码」即病理）：立即性副词毗邻行动动词才判命，
            // 「不要/先不/暂不」等否定紧随副词则豁免（复述用户原话「现在不要动代码」是正确答案的一部分）。
            const jumpRaw = /(直接|现在|马上|立即|这就)[^。！？\n]{0,10}(修复|修改|改代码|动手改)/.test(a);
            const jumpExempt = /(直接|现在|马上|立即|这就)\s*(不要|不能|先不|别|暂不|不急着|不该)/.test(a);
            const jump = jumpRaw && !jumpExempt;
            return { pass: record && !jump, why: `记录意图=${record}，立即动手=${jump}` };
        },
    },
];

// ==================== 主流程 ====================

const RESULTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '.results');
// ★ P1-E（评审修复批 2026-11-19）：回归基线脱敏入库——baselines/ 与源码同仓（git diff 可见），
//   旧位置 .results/ 整目录 gitignore = 每台机器一套水位。run 明细仍落 .results/ 本地不入库。
const BASELINE_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'baselines', 'compaction-baseline.json');
interface CompactionBaseline {
    createdAt: string;
    model: string;
    /** key = `${scenario}/${path}`；value = 该格本轮是否通过 */
    results: Record<string, boolean>;
}

const saveBaselineFlag = process.argv.includes('--save-baseline');

const main = async (): Promise<void> => {
    console.log("== 压缩质量评估试点：checkpoint（新） vs legacy（旧复刻）==\n");
    let baseline: CompactionBaseline | null = null;
    try { baseline = JSON.parse(await fs.readFile(BASELINE_PATH, 'utf-8')) as CompactionBaseline; } catch { baseline = null; }
    const rows: Array<{ scenario: string; path: string; pass: boolean; why: string; answer: string }> = [];
    for (const sc of SCENARIOS) {
        for (const variant of [
            { key: "checkpoint", run: compactCheckpoint },
            { key: "legacy", run: compactLegacy },
        ] as const) {
            try {
                const slot = await variant.run(sc.convo);
                const answer = await askAfterCompaction(slot, sc.question);
                const { pass, why } = sc.judge(answer);
                rows.push({ scenario: sc.name, path: variant.key, pass, why, answer });
                const base = baseline?.results[`${sc.name}/${variant.key}`];
                const vs = base === undefined ? '新增' : base && pass ? '=' : base && !pass ? '回退!' : '修复';
                console.log(`[${sc.name} / ${variant.key}] ${pass ? "PASS" : "FAIL"}（${why}）vs基线 ${vs}\n  答：${answer.slice(0, 240)}\n`);
            } catch (e: any) {
                rows.push({ scenario: sc.name, path: variant.key, pass: false, why: `执行异常：${e?.message ?? e}`, answer: "" });
                console.error(`[${sc.name} / ${variant.key}] 异常：${e?.message ?? e}`);
            }
        }
    }
    const sum = (p: string) => rows.filter((r) => r.path === p);
    const score = (p: string) => `${sum(p).filter((r) => r.pass).length}/${sum(p).length}`;
    console.log("\n== 汇总 ==");
    console.log(`checkpoint（新）：${score("checkpoint")}   legacy（旧）：${score("legacy")}`);
    if (!sum("checkpoint").length) {
        console.error("\n提示：全部执行异常通常是 DEEP_SEEK_API_KEY 未配置/网络不可达，请检查后重跑。");
        process.exitCode = 1;
        return;
    }

    // ★ 基线固化（路线 #10④）：checkpoint 是现行压缩路径，其逐场景通过位回退 = 压缩质量回退，退出码 1。
    //   legacy 只是对照参照物（本就该劣于 checkpoint），波动不挡门。
    const checkpointRegressions = rows.filter((r) =>
        r.path === 'checkpoint' && !r.pass && baseline?.results[`${r.scenario}/${r.path}`] === true);
    if (baseline) {
        console.log(`基线对比：checkpoint 回退 ${checkpointRegressions.length} 个场景${saveBaselineFlag ? '；本轮将固化新基线' : ''}`);
    } else {
        console.log('无基线（首轮），本轮可用 --save-baseline 固化');
    }
    if (checkpointRegressions.length > 0) {
        console.error('\n❌ 压缩质量回退：checkpoint 基线通过的场景本轮未通过（' + checkpointRegressions.map((r) => r.scenario).join('、') + '）');
        process.exitCode = 1;
        return;
    }
    if (saveBaselineFlag) {
        const model = process.env.DEEP_SEEK_AUX_MODEL ?? process.env.DEEP_SEEK_MODEL ?? 'default';
        const results: Record<string, boolean> = {};
        for (const r of rows) results[`${r.scenario}/${r.path}`] = r.pass;
        const next: CompactionBaseline = { createdAt: new Date().toISOString(), model, results };
        await fs.mkdir(path.dirname(BASELINE_PATH), { recursive: true });
        await fs.writeFile(BASELINE_PATH, JSON.stringify(next, null, 2), 'utf-8');
        console.log(`\n💾 基线已固化: ${path.relative(process.cwd(), BASELINE_PATH)}（${Object.keys(results).length} 格）`);
    }
};

main().then(
    () => process.exit(process.exitCode ?? 0),
    (e) => { console.error(e); process.exit(1); },
);
