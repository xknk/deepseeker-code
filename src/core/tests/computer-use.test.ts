/**
 * @file tests/computer-use.test.ts
 * @description computer-use 工具面验收（feat/computer-use，方案 §5 可测条目 + 监督式安全面 P1）：
 *   - P0：验收 1（表逐字节）/ 4（batch 恒拒）/ 5（非视觉兜底）/ 7（快照冻结）/ 8（授权路径）
 *     + 红线自检（协议声明）+ helper 脚本纯 ASCII 守门；
 *   - P1：硬性禁区第四层（consent/敏感进程黑名单，classifyDanger/sensitiveProcessDenial 纯函数锚）、
 *     高危首确认会话记忆、倒计时可中止、接管让渡纯函数 + 水位、项目级信任闸门（并集语义）。
 *
 *   量化 GUI 场景（验收 2/3 的人机部分）、密码框/UAC 真机行为走工单文档记录，不在单测覆盖内。
 *
 *  沙盒惯例：dataDir / WORKSPACE_ROOT 先于动态 import 设置（appConfig 模块加载期固化）；
 *  全部走 "@/" 别名导入（同 specifier → 同一模块实例，tsx 双实例坑）。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const SANDBOX = await fs.mkdtemp(path.join(os.tmpdir(), "dsc-computer-use-"));
process.env.DEEPSEEKER_CODE_DATA_DIR = SANDBOX;
process.env.WORKSPACE_ROOT = SANDBOX;

const { agentTools, ToolSafetyLevel } = await import("@/tool/index.ts");
const { filterByEnvironment } = await import("@/agent/toolFilter.ts");
const { computerTools, sensitiveProcessDenial, classifyDanger, classifyKeyDanger, SENSITIVE_PROCESSES } = await import("@/tool/registry/computer.ts");
const {
    computerUseGateDenial, isComputerUseEnabledForSession,
    authorizeComputerSession, revokeComputerSession, isComputerAuthorizedSession,
    isDangerCategoryConfirmed, markDangerCategoryConfirmed,
    getAckWall, setAckWall, takeoverRequired,
    resetComputerSessionStateForTest,
} = await import("@/tool/computerSession.ts");
const { resetComputerHelperForTest, HELPER_SCRIPT } = await import("@/tool/computerIO.ts");
const { processToolCall } = await import("@/agent/toolExecution.ts");

const COMPUTER_NAMES = ["screenshot", "click", "type_text", "press_key", "scroll", "get_uia_tree", "list_windows", "activate_window"];
const ACTION_NAMES = ["click", "type_text", "press_key", "scroll"];
const settingsPath = path.join(SANDBOX, "settings.json");
const writeSettings = async (enabled: boolean | null): Promise<void> => {
    const body: any = enabled === null ? {} : { computerUse: { enabled } };
    await fs.writeFile(settingsPath, JSON.stringify(body), "utf-8");
};

/** validationCtx 形状（systemInjections.prepareToolsAndInjections 同构）。ideAction 注入桩：
 *  ide 三工具 validateEnvironment 按钩子在场性自隐藏——两侧同基线，别让它混进 computer 断言。 */
const baseCtx = (sessionId: string, extra: Record<string, unknown> = {}): any => ({
    sessionId, cwd: SANDBOX, depth: 0, keepRecentUnits: 6, compactRatio: 0.7, modelWindow: 128000,
    parentSystemPrompt: "", events: async () => {}, ideAction: async () => ({ ok: true, message: "", action: "open" } as any), ...extra,
});

/** 与 systemInjections.cleanToolSchema 同构（cleaned 对象 = {type, function{name,description,parameters}}）。 */
const cleanSchema = (t: any): string => JSON.stringify({
    type: t.type,
    function: { name: t.function.name, description: t.function.description, parameters: t.function.parameters },
});

/** processToolCall 全字段 ctx（P2-11 required 化：新增字段漏写会编译错，此处显式对齐）。 */
const mkRunCtx = (overrides: Record<string, unknown>): any => ({
    sessionId: "s_run", cwd: SANDBOX, depth: 0, round: 1, startTime: performance.now(),
    llmDecisionSource: "tool", signal: undefined, rawTools: [], events: async () => {},
    permissionMode: undefined, planMode: false, computerAuthorized: undefined,
    onUIEvent: undefined, requestApproval: undefined, requestQuestion: undefined, ideAction: undefined,
    keepRecentUnits: 6, compactRatio: 0.7, modelWindow: 128000, parentSystemPrompt: "",
    contextTokensEst: undefined, readTracker: undefined, reportCost: undefined, toolCostSink: undefined,
    onAuxUsage: undefined, planWriteRejections: undefined, budgetCheck: undefined,
    batchBudgetChars: undefined, onToolOutcome: undefined,
    ...overrides,
});

/** 假想 computerUse 动作工具（MUTATION，不触真实桌面——验证门控与审批放行，execute 打桩）。 */
const fakeClickTool: any = {
    type: "function",
    function: {
        name: "fake_click_probe",
        computerUse: true,
        planAllowed: false,
        batchAllowed: false,
        description: "测试用假想桌面动作工具（不实际执行）",
        parameters: { type: "object", properties: { x: { type: "number" } }, required: ["x"] },
        execute: async () => "clicked-ok",
        isSync: true,
        safetyLevel: ToolSafetyLevel.MUTATION,
    },
};

/** 审批 spy：任何弹窗调用都会被计数（断言「不弹审批」用）。 */
const mkApprovalSpy = (): { fn: any; count: () => number } => {
    let n = 0;
    return { fn: (async () => { n++; return false; }) as any, count: () => n };
};

const callFake = (rawTools: any[], ctx: any): Promise<any> => processToolCall(
    { id: "call_cu_1", type: "function", function: { name: "fake_click_probe", arguments: JSON.stringify({ x: 10 }) } },
    { ...ctx, rawTools } as any,
);

describe("computer-use：协议声明红线自检", () => {
    it("八工具全部声明：planAllowed:false / computerUse / batchAllowed:false / isSync:true / validateEnvironment", () => {
        assert.equal(computerTools.length, 8, "P0 五工具 + P1 scroll + P2 窗口两件（list/activate）");
        assert.deepEqual(computerTools.map((t: any) => t.function.name).sort(), [...COMPUTER_NAMES].sort());
        assert.ok(agentTools.some((t: any) => t.function.name === "screenshot"), "computerTools 已在 tool/index.ts 聚合");
        for (const t of computerTools as any[]) {
            const f = t.function;
            assert.equal(f.planAllowed, false, `${f.name}: planAllowed:false（计划模式不点桌面）`);
            assert.equal(f.computerUse, true, `${f.name}: computerUse 声明（早门 + 审批放行判定依据）`);
            assert.equal(f.batchAllowed, false, `${f.name}: batchAllowed:false（默认隐藏）`);
            assert.equal(f.isSync, true, `${f.name}: isSync:true`);
            assert.equal(typeof f.validateEnvironment, "function", `${f.name}: 环境断言在场`);
            assert.ok(!f.exclusiveLock, `${f.name}: 不声明 exclusiveLock（后台任务占锁语义，勿误用）`);
        }
    });
    it("读屏双件（screenshot/get_uia_tree）：SAFE + externalContent:true + parallelizable:false；动作四件 MUTATION", () => {
        for (const name of ["screenshot", "get_uia_tree"]) {
            const f = (computerTools as any[]).find((t: any) => t.function.name === name)!.function;
            assert.equal(f.safetyLevel, ToolSafetyLevel.SAFE);
            assert.equal(f.externalContent, true, `${name}: 屏幕内容进 provenance 体系`);
            assert.equal(f.parallelizable, false, `${name}: SAFE+isSync 默认可并发，须显式关掉防与动作交叉`);
        }
        for (const name of ACTION_NAMES) {
            const f = (computerTools as any[]).find((t: any) => t.function.name === name)!.function;
            assert.equal(f.safetyLevel, ToolSafetyLevel.MUTATION, `${name}: MUTATION 天然串行`);
            assert.ok(f.requireApproval, `${name}: 审批文案在场（未授权早门拦下后不会用到，防御性保留）`);
        }
        assert.ok((computerTools as any[]).find((t: any) => t.function.name === "screenshot")!.function.maxOutputCharacters === undefined,
            "screenshot 文本结果很小（图像走 images 通道），不设截断");
        assert.equal((computerTools as any[]).find((t: any) => t.function.name === "get_uia_tree")!.function.maxOutputCharacters, 12000,
            "get_uia_tree 走 maxOutputCharacters 截断兜底");
    });
    it("helper 脚本纯 ASCII（PS 5.1 读无 BOM UTF-8 按 ANSI 解码：任何非 ASCII（含中文注释）都会破坏解析/静默改变行为——2026-12-16 真机实锤：中文注释令 UIA 属性读取全空）", () => {
        const bad = [...HELPER_SCRIPT].filter((ch) => ch.charCodeAt(0) > 0x7f);
        assert.deepEqual(bad, [], `helper 脚本必须纯 ASCII，发现非 ASCII 字符：${[...new Set(bad)].join(", ")}`);
        assert.ok(HELPER_SCRIPT.includes("ConvertTo-Json"), "防空转：脚本内容应真实存在（非空串）");
    });
});

describe("computer-use P0：验收 1 —— 开关关闭时工具表与 main 逐字节一致", () => {
    it("enabled 缺省（关）→ validateEnvironment 恰好剔除八个 computer 工具，其余序列与 schema 字节不变", async () => {
        resetComputerSessionStateForTest();
        await writeSettings(null); // 无 computerUse 键 = 默认关
        const filtered = await filterByEnvironment(agentTools as any[], baseCtx("s_closed"));
        const filteredNames = filtered.map((t: any) => t.function.name);
        const expectedNames = (agentTools as any[]).filter((t: any) => !COMPUTER_NAMES.includes(t.function.name)).map((t: any) => t.function.name);
        assert.deepEqual(filteredNames, expectedNames, "过滤后序列与『main 视角（无 computer 工具）』逐项一致（顺序敏感）");
        // cleaned schema 逐字节一致（前缀缓存红线：开关关闭 = 前缀与 main 逐字节相同）
        assert.equal(
            JSON.stringify(filtered.map(cleanSchema)),
            JSON.stringify(expectedNames.map((n: string) => cleanSchema((agentTools as any[]).find((t: any) => t.function.name === n)))),
            "cleaned schema JSON 逐字节一致",
        );
        assert.ok(filteredNames.length > 20, "防空转假绿：过滤后工具表应仍是全量工具（只少了 6 个）");
    });
});

describe("computer-use P0：验收 7 —— 开关改配置后进行中会话不翻转", () => {
    it("快照按 sessionId 定格：会话中途翻转 settings 不影响本会话，新会话读到新值", async () => {
        resetComputerSessionStateForTest();
        await writeSettings(true);
        assert.equal(await isComputerUseEnabledForSession("s_freeze"), true, "首个 run 定格：开");
        await writeSettings(false); // 会话中途改配置
        assert.equal(await isComputerUseEnabledForSession("s_freeze"), true, "同会话仍读定格快照（不翻转）");
        assert.equal(await isComputerUseEnabledForSession("s_freeze2"), false, "新会话读到新配置（下一会话生效）");
        resetComputerSessionStateForTest();
    });
    it("validateEnvironment（win32 探活）会话冻结 + 与 computerAuthorized 无关", async (t) => {
        if (process.platform !== "win32") return t.skip("探活依赖 powershell.exe（win32）");
        resetComputerSessionStateForTest();
        await writeSettings(true);
        const tool: any = (computerTools as any[]).find((x: any) => x.function.name === "screenshot");
        const first = await tool.function.validateEnvironment(baseCtx("s_env", { computerAuthorized: false }));
        const second = await tool.function.validateEnvironment(baseCtx("s_env", { computerAuthorized: true }));
        assert.equal(first, true, "开关开 + win32 + 探活可用 → 在场");
        assert.equal(second, true, "授权标志不影响在场性（/computer 不改工具表的结构性依据）");
        await writeSettings(false);
        const third = await tool.function.validateEnvironment(baseCtx("s_env"));
        assert.equal(third, true, "配置中途关闭：同会话 validateEnvironment 仍 true（快照冻结，工具表不翻转）");
        const fresh = await tool.function.validateEnvironment(baseCtx("s_env_new"));
        assert.equal(fresh, false, "新会话读到新配置 → 自隐藏");
        resetComputerSessionStateForTest();
    });
});

describe("computer-use P1：项目级信任闸门（并集语义）", () => {
    it("项目级 settings 仅在受信任目录生效；全局关+项目(信任)开=开；全局开=恒开", async () => {
        resetComputerSessionStateForTest();
        await writeSettings(false); // 全局关
        await fs.mkdir(path.join(SANDBOX, ".deepseeker-code"), { recursive: true });
        const projectSettings = path.join(SANDBOX, ".deepseeker-code", "settings.json");
        await fs.writeFile(projectSettings, JSON.stringify({ computerUse: { enabled: true } }));
        assert.equal(await isComputerUseEnabledForSession("s_proj1"), false, "未信任目录：项目级开 → 恒关（信任闸门）");
        // 信任 SANDBOX（trust/index.ts 读 dataDir/trusted_dirs.json，规范化=反斜杠转正斜杠+盘符大写）
        await fs.writeFile(path.join(SANDBOX, "trusted_dirs.json"), JSON.stringify([SANDBOX.replace(/\\/g, "/")]));
        assert.equal(await isComputerUseEnabledForSession("s_proj2"), true, "受信任目录：项目级开 → 开");
        // 全局开 + 项目关 → 开（并集：全局始终生效）
        await writeSettings(true);
        await fs.writeFile(projectSettings, JSON.stringify({}));
        assert.equal(await isComputerUseEnabledForSession("s_proj3"), true, "全局开 + 项目关 → 开（并集）");
        resetComputerSessionStateForTest();
    });
});

describe("computer-use P0：验收 8 —— 授权路径", () => {
    it("门控纯函数判定序：batch 恒拒 > 未授权拒答 > 放行", () => {
        const t = computerUseGateDenial;
        assert.match(t(false, "sess-1")!, /\/computer/, "未授权 → 提示 /computer 进入");
        assert.match(t(true, "batch-abc")!, /batch|挂机/, "batch 会话恒拒（authorized=true 也拒）");
        assert.match(t(false, "batch-abc")!, /batch|挂机/, "batch 优先于授权判定（batch+未授权同样 batch 文案）");
        assert.equal(t(true, "sess-1"), null, "已授权交互会话放行");
        assert.match(t(false, undefined)!, /\/computer/, "sessionId 缺失 = fail-closed 拒答");
    });
    it("未授权：早门拒答，不发审批、不触 execute（验收 8 前半）", async () => {
        const spy = mkApprovalSpy();
        const outcome = await callFake([fakeClickTool], mkRunCtx({
            sessionId: "s_gate", computerAuthorized: undefined, requestApproval: spy.fn,
        }));
        assert.equal(outcome.ok, false, "未授权拒答");
        assert.match(outcome.resultForModel, /\/computer/, "拒答文案提示 /computer 进入");
        assert.equal(spy.count(), 0, "早门在安全链之前：不弹审批窗");
    });
    it("已授权：MUTATION 动作跳过逐动作审批直接放行（验收 3 的 P0 可测部分）", async () => {
        const spy = mkApprovalSpy();
        const outcome = await callFake([fakeClickTool], mkRunCtx({
            sessionId: "s_auth", computerAuthorized: true, requestApproval: spy.fn,
        }));
        assert.equal(outcome.ok, true, "已授权会话内动作免审放行（会话即授权）");
        assert.equal(outcome.resultForModel, "clicked-ok", "execute 真实触达");
        assert.equal(spy.count(), 0, "不弹逐动作审批窗");
    });
    it("/computer 授权注册表：按 sessionId 隔离，可撤销，新会话/异会话不继承", () => {
        authorizeComputerSession("s_reg");
        assert.equal(isComputerAuthorizedSession("s_reg"), true);
        assert.equal(isComputerAuthorizedSession("s_other"), false, "异会话不继承");
        assert.equal(revokeComputerSession("s_reg"), true, "撤销返回撤销前状态");
        assert.equal(isComputerAuthorizedSession("s_reg"), false);
        assert.equal(revokeComputerSession("s_reg"), false, "重复撤销幂等");
    });
});

describe("computer-use P0：验收 4 —— batch 场景 computer 工具恒拒", () => {
    it("batch-* 会话早门恒拒：authorized=true（最坏组合：授权 + 工单显式解锁假设）仍拒，无解锁路径", async () => {
        const outcome = await callFake([fakeClickTool], mkRunCtx({
            sessionId: "batch-cu-1", computerAuthorized: true,
        }));
        assert.equal(outcome.ok, false, "batch 恒拒（batchAllowed:false 挡不住 tools: 显式解锁，会话前缀才是硬闸）");
        assert.match(outcome.resultForModel, /batch|挂机/, "文案点明无人值守恒拒、无解锁路径");
    });
});

describe("computer-use P0：验收 5 —— 非视觉模型 screenshot 明示兜底（不进瞎掉状态）", () => {
    it("DEEP_SEEK_VISION=0：screenshot 返回结构化失败 + 兜底文案（切视觉模型或走 UIA），不带 images、不 spawn helper", async () => {
        resetComputerSessionStateForTest();
        await writeSettings(true);
        const prev = process.env.DEEP_SEEK_VISION;
        process.env.DEEP_SEEK_VISION = "0";
        try {
            const shot: any = (computerTools as any[]).find((x: any) => x.function.name === "screenshot");
            const r = await shot.function.execute({}, baseCtx("s_novision", { computerAuthorized: true }));
            assert.equal(r.status, "failed", "结构化失败（#8b：不再嗅探文案）");
            assert.match(r.content, /视觉|vision/, "文案明示两条出路（切视觉模型 / 走 get_uia_tree）");
            assert.equal(r.images, undefined, "不带 images（未 spawn helper、未产生图像）");
        } finally {
            if (prev === undefined) delete process.env.DEEP_SEEK_VISION; else process.env.DEEP_SEEK_VISION = prev;
            resetComputerSessionStateForTest();
        }
    });
    it("非视觉模型下工具表不变（validateEnvironment 不读视觉能力）+ get_uia_tree 不受视觉闸影响", async () => {
        // 结构性依据已在 validateEnvironment 断言覆盖（不读 isVisionEnabled）；
        // 此处钉文案锚点：get_uia_tree 的兜底文案引导独立于 screenshot。
        resetComputerSessionStateForTest();
        await writeSettings(true);
        const uia: any = (computerTools as any[]).find((x: any) => x.function.name === "get_uia_tree");
        const prev = process.env.DEEP_SEEK_VISION;
        process.env.DEEP_SEEK_VISION = "0";
        try {
            // 未授权态直调 execute：只验门控拒绝文案先于任何视觉判定（不触 helper）
            const r = await uia.function.execute({}, baseCtx("s_uia_gate", { computerAuthorized: false }));
            assert.equal(r.status, "failed");
            assert.match(r.content, /\/computer/, "get_uia_tree 同样受授权门控（未授权拒答）");
        } finally {
            if (prev === undefined) delete process.env.DEEP_SEEK_VISION; else process.env.DEEP_SEEK_VISION = prev;
            resetComputerSessionStateForTest();
        }
    });
});

describe("computer-use P0：验收 8 后半 —— /computer 不改工具表（前缀指纹一致）", () => {
    it("同一开关状态下，授权/未授权会话的过滤后 schema JSON 逐字节一致", async () => {
        resetComputerSessionStateForTest();
        await writeSettings(true);
        const a = await filterByEnvironment(agentTools as any[], baseCtx("s_tbl_auth", { computerAuthorized: true }));
        const b = await filterByEnvironment(agentTools as any[], baseCtx("s_tbl_plain", { computerAuthorized: undefined }));
        assert.equal(JSON.stringify(a.map(cleanSchema)), JSON.stringify(b.map(cleanSchema)), "授权与否不翻转工具表");
        assert.ok(a.some((t: any) => t.function.name === "screenshot"), "开关开时八个工具在表（enabled=true）");
        resetComputerSessionStateForTest();
    });
});

describe("computer-use P1：硬性禁区（第四层，客观信号）", () => {
    it("sensitiveProcessDenial：consent.exe=UAC 硬拒；密码管理器黑名单硬拒（大小写不敏感）；普通进程放行", () => {
        assert.match(sensitiveProcessDenial("consent")!, /UAC/, "UAC 提权确认窗硬拒");
        assert.match(sensitiveProcessDenial("keepassxc")!, /敏感进程/, "密码管理器硬拒");
        assert.match(sensitiveProcessDenial("1Password")!, /敏感进程/, "大小写不敏感");
        assert.match(sensitiveProcessDenial("BitWarden")!, /敏感进程/, "大小写不敏感（2）");
        assert.equal(sensitiveProcessDenial("code"), null, "普通进程放行");
        assert.equal(sensitiveProcessDenial("explorer"), null);
        assert.equal(sensitiveProcessDenial(undefined), null, "缺省放行");
        assert.equal(sensitiveProcessDenial(""), null);
        assert.ok(SENSITIVE_PROCESSES.length >= 8, "黑名单非空（防空转假绿）");
    });
});

describe("computer-use P1：高危识别与首确认（第三层）", () => {
    it("classifyDanger：按钮类控件 + 中英关键词命中四类；角色门防正文文本误触发", () => {
        assert.equal(classifyDanger("Button", "发送"), "send");
        assert.equal(classifyDanger("Button", "Submit form"), "send");
        assert.equal(classifyDanger("Button", "发布动态"), "send");
        assert.equal(classifyDanger("Button", "删除文件"), "delete");
        assert.equal(classifyDanger("Button", "永久删除"), "delete");
        assert.equal(classifyDanger("Button", "Empty Trash"), "delete");
        assert.equal(classifyDanger("Button", "确认支付"), "pay");
        assert.equal(classifyDanger("Button", "Checkout"), "pay");
        assert.equal(classifyDanger("Button", "Upload file"), "upload");
        assert.equal(classifyDanger("Button", "导出报表"), "upload");
        assert.equal(classifyDanger("Button", "保存"), null, "普通按钮不触发");
        assert.equal(classifyDanger("Button", "取消"), null);
        assert.equal(classifyDanger("Edit", "删除"), null, "非按钮类角色不触发（正文文本防误报）");
        assert.equal(classifyDanger("Document", "删除所有文件"), null);
        assert.equal(classifyDanger("Button", ""), null, "空名称不触发");
        assert.equal(classifyDanger(undefined, "发送"), null, "角色缺失不触发");
    });
    it("高危首确认会话记忆：mark 后同会话同类命中，异会话/异类隔离，不跨会话持久化（重置即清）", () => {
        markDangerCategoryConfirmed("s_d1", "send");
        assert.equal(isDangerCategoryConfirmed("s_d1", "send"), true);
        assert.equal(isDangerCategoryConfirmed("s_d1", "delete"), false, "异类不继承");
        assert.equal(isDangerCategoryConfirmed("s_d2", "send"), false, "异会话不继承");
        resetComputerSessionStateForTest();
        assert.equal(isDangerCategoryConfirmed("s_d1", "send"), false, "会话态重置即清（内存态不持久化）");
    });
});

describe("computer-use P1：接管让渡（第二层 P1，用户输入永远优先）", () => {
    it("takeoverRequired 纯函数：晚于水位+容差才触发；li=0/NaN（无从读取）不触发", () => {
        assert.equal(takeoverRequired(2000, 1000, 500), true, "晚于水位+容差 → 让渡");
        assert.equal(takeoverRequired(1400, 1000, 500), false, "容差内不触发");
        assert.equal(takeoverRequired(1501, 1000, 500), true);
        assert.equal(takeoverRequired(500, 1000, 500), false, "早于水位不触发");
        assert.equal(takeoverRequired(0, 0), false, "li=0（读取失败）不触发");
        assert.equal(takeoverRequired(NaN, 0), false, "NaN 不触发");
    });
    it("ackWall 水位只增不减（动作注入/让渡确认抬高，旧值不回退）", () => {
        setAckWall("s_w", 1000);
        assert.equal(getAckWall("s_w"), 1000);
        setAckWall("s_w", 500);
        assert.equal(getAckWall("s_w"), 1000, "旧值不回退");
        setAckWall("s_w", 3000);
        assert.equal(getAckWall("s_w"), 3000);
        assert.equal(getAckWall("s_w2"), 0, "未记录会话水位=0");
    });
});

describe("computer-use P2：键盘高危语义映射（七修拍板落地，Delete/Return 盲区修复）", () => {
    it("Delete：非编辑焦点=delete 类；编辑焦点（pattern 或 role）=放行（护住场景 A 清空重写）；组合键按语义", () => {
        assert.equal(classifyKeyDanger("Delete", { role: "ListItem", patterns: ["LegacyIAccessiblePattern"] }, "explorer"), "delete", "非编辑焦点裸 Delete=删选中项");
        assert.equal(classifyKeyDanger("Delete", { role: "Edit", patterns: ["ValuePattern"] }, "code"), null, "编辑焦点裸 Delete=纯文本编辑，放行");
        assert.equal(classifyKeyDanger("Delete", { role: "Edit" }, "notepad"), null, "role=Edit 无 patterns 也放行");
        assert.equal(classifyKeyDanger("Delete", { role: "Document", patterns: ["TextPattern"] }, "code"), null, "TextPattern=可编辑，放行");
        assert.equal(classifyKeyDanger("Delete", { role: "Document", patterns: [] }, "code"), "delete", "无编辑 pattern 的 Document 裸 Delete=delete");
        assert.equal(classifyKeyDanger("shift+Delete", { role: "Edit", patterns: ["ValuePattern"] }, "explorer"), "delete", "shift+Delete=永久删除，编辑焦点也拦");
        assert.equal(classifyKeyDanger("ctrl+shift+Delete", { role: "Edit" }, "chrome"), "delete", "清浏览数据组合键");
        assert.equal(classifyKeyDanger("ctrl+Delete", { role: "ListItem" }, "code"), null, "ctrl+Delete=词删除（编辑语义），放行");
        assert.equal(classifyKeyDanger("Backspace", { role: "ListItem" }, "chrome"), null, "Backspace=浏览器返回/编辑删除，不判");
        // ★ 真机实证形态（2026-12-16 K2 诊断，Win11 explorer 文件项）：role=ListItem 带 ValuePattern——项类角色 + SelectionItem 反信号都不算可编辑
        assert.equal(classifyKeyDanger("Delete", { role: "ListItem", patterns: ["InvokePatternIdentifiers.Pattern", "ValuePatternIdentifiers.Pattern", "SelectionItemPatternIdentifiers.Pattern", "ScrollItemPatternIdentifiers.Pattern"] }, "explorer"), "delete", "explorer 文件项（ListItem+Value+SelectionItem）裸 Delete=delete 类（K2 漏判回归钉）");
        assert.equal(classifyKeyDanger("Delete", { role: "TreeItem", patterns: ["ValuePatternIdentifiers.Pattern"] }, "explorer"), "delete", "树项带 Value 也不豁免（树上 Delete=删文件夹）");
        assert.equal(classifyKeyDanger("Delete", { role: "Custom", patterns: ["ValuePatternIdentifiers.Pattern", "SelectionItemPatternIdentifiers.Pattern"] }, "explorer"), "delete", "SelectionItem 反信号：可选中项≠编辑框");
    });
    it("Return：聊天进程内一律 send（不看焦点——微信 4.0 UIA 空壳实证，12-16 照抄拍板）；清单外/组合键不触发", () => {
        assert.equal(classifyKeyDanger("Return", { role: "Edit", patterns: ["ValuePattern"] }, "Weixin"), "send", "微信回车=发送");
        assert.equal(classifyKeyDanger("Return", { role: "Document", patterns: ["TextPattern"] }, "wechat"), "send", "process 含 wechat（大小写不敏感）");
        assert.equal(classifyKeyDanger("Return", { role: "Edit" }, "QQ"), "send");
        assert.equal(classifyKeyDanger("Return", { role: "Edit", patterns: ["ValuePattern"] }, "Code"), null, "非聊天进程不触发");
        assert.equal(classifyKeyDanger("Return", { role: "Edit", patterns: ["ValuePattern"] }, "chrome"), null, "浏览器地址栏回车不触发");
        assert.equal(classifyKeyDanger("Return", { role: "ListItem" }, "Weixin"), "send", "聊天进程不看焦点形态（照抄拍板，原 null 断言作废）");
        assert.equal(classifyKeyDanger("Return", undefined, "Weixin"), "send", "无目标信息也触发（UIA 空壳正是此形态）");
        assert.equal(classifyKeyDanger("Return", { role: "Pane", patterns: [] }, "Weixin"), "send", "微信 4.0 空壳形态（树仅 Window+Pane）真机钉");
        assert.equal(classifyKeyDanger("Return", { role: "Pane", patterns: [] }, "explorer"), null, "非聊天进程的空壳不触发");
        assert.equal(classifyKeyDanger("ctrl+Return", { role: "Edit" }, "Weixin"), null, "组合键不判");
    });
    it("无关按键与畸形输入安全", () => {
        assert.equal(classifyKeyDanger("Escape", { role: "ListItem" }, "explorer"), null);
        assert.equal(classifyKeyDanger("Tab", { role: "ListItem" }, "explorer"), null);
        assert.equal(classifyKeyDanger("f5", { role: "ListItem" }, "chrome"), null);
        assert.equal(classifyKeyDanger("", { role: "ListItem" }, "explorer"), null);
        assert.equal(classifyKeyDanger("ctrl+", { role: "ListItem" }, "explorer"), null, "无主键不触发");
        assert.equal(classifyKeyDanger("a+b", { role: "ListItem" }, "explorer"), null, "多主键语义不明不触发");
    });
});

describe("computer-use P2：使用守则 fence（grounding 自检 + 截图节流的 prompt 落位）", () => {
    it("开启会话注入且跨 run 字节恒定；关闭会话不注入", async () => {
        resetComputerSessionStateForTest();
        await writeSettings(true);
        const { prepareToolsAndInjections } = await import("@/agent/systemInjections.ts");
        const mkMsg = (): any[] => [{ role: "system", content: "sys" }, { role: "user", content: "hi" }];
        const mkOpts = (sid: string): any => ({
            sessionId: sid, cwd: SANDBOX, depth: 0, keepRecentUnits: 6, compactRatio: 0.7, modelWindow: 128000,
            parentSystemPrompt: "", events: async () => {}, toolSchemas: [], locale: undefined, outputStyle: undefined,
            abortSignal: undefined, onUIEvent: undefined, requestApproval: undefined, requestQuestion: undefined, ideAction: undefined,
        });
        const ev = (async () => {}) as any;
        const m1 = mkMsg();
        await prepareToolsAndInjections(m1, mkOpts("s_fence"), ev);
        const first = JSON.stringify(m1[0]);
        assert.ok(first.includes("⟦DSC:COMPUTER⟧"), "开启会话注入守则");
        assert.ok(first.includes("截图节流"), "守则内容在场（节流/grounding 引导）");
        const m2 = mkMsg();
        await prepareToolsAndInjections(m2, mkOpts("s_fence"), ev);
        assert.equal(JSON.stringify(m2[0]), first, "跨 run 字节恒定（fence 幂等，前缀缓存红线）");
        await writeSettings(false);
        const m3 = mkMsg();
        await prepareToolsAndInjections(m3, mkOpts("s_fence_off"), ev);
        assert.ok(!JSON.stringify(m3[0]).includes("⟦DSC:COMPUTER⟧"), "关闭会话不注入");
        resetComputerSessionStateForTest();
    });
});

after(async () => {
    resetComputerHelperForTest();
});
