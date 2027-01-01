/**
 * @file tests/run-command-cap.test.ts
 * @description #28 卡 6（2026-12-31）run_command 四处修复的单测：
 *  ① 6a 超限不杀进程：输出超 maxChars 后进程照常跑到自然结束，尾部补滚动窗口 + 说明行 + 真实退出码哨兵
 *     （旧实现 taskkill 杀进程 + 伪造 -1）；进程未被中断（能自然退出 + 真实码出现在哨兵里即证据）。
 *  ② 6b 非零退出只报事实（已拍板①）：verifyResult 返回 plain=true，toolExecution 前缀分流——
 *     plain → 第一行就是「命令退出码非零：N」+ 大白话说明，无「【系统判定：执行失败】」横幅无训诫；
 *     缺哨兵 / 进程被杀（-1）两类仍带横幅（plain 缺省）。成败状态不变：仍 FAILED、tool.failed 事件照发。
 *  ③ 6c shell 起不来：同步 ENOENT → 清缓存重探测换 shell 重试一次（spawnShellHealed）；
 *     系统无 shell → spawnShellMiss 说人话；异步 error 事件 → asyncError 人话行（不再裸 [spawn error:]）。
 *  ④ 6d 描述引导句（已拍板②③口径）：工具 description 含「用 glob / search_grep 工具」引导与
 *     「非零退出码」解释，不含「; true」教唆（防模型泛化把真失败洗成 0）。
 * ★ generator 必须手动驱动（drain 循环 next()）——background-degrade.test.ts 已知坑，同款复用。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { commandTools } from "@/tool/registry/command.ts";
import { resolveShell } from "@/tool/registry/background.ts";
import { appConfig } from "@/config/index.ts";
import { ToolContext, ToolExecutionResultStatus } from "@/tool/type.ts";

const runCommand = commandTools.find((t: any) => t.function.name === "run_command")!;
const verifyResult = runCommand.function.verifyResult!;
const makeCtx = (sessionId = "run-cmd-cap-test"): ToolContext => ({ sessionId }) as unknown as ToolContext;

/** 手动驱动 generator 至完成（只取首个 yield 不会注册 close 监听——已知坑） */
const drain = async (gen: AsyncGenerator<string>): Promise<string> => {
    let s = "";
    while (true) {
        const r = await gen.next();
        if (r.done) break;
        s += r.value;
    }
    return s;
};

const withAutoBg = async (ms: number, fn: () => Promise<void>): Promise<void> => {
    const orig = appConfig.runCommandAutoBgMs;
    appConfig.runCommandAutoBgMs = ms;
    try { await fn(); } finally { appConfig.runCommandAutoBgMs = orig; }
};

/** win32 无 Git Bash 时跳过（POSIX 循环/seq 依赖 bash）；非 Win 恒跑 */
const needShell = (name: string, fn: () => Promise<void>): void => {
    const noBash = process.platform === "win32" && !resolveShell();
    it(name, { skip: noBash ? "win32 无 Git Bash（POSIX 循环不可用），跳过" : false }, fn);
};

describe("#28 卡 6a：run_command 超限不杀进程（尾部滚动 + 真实退出码）", () => {
    needShell("超限后进程跑到自然结束：真实退出码出现在末尾哨兵、头尾都在、说明行在场", async () => {
        await withAutoBg(600_000, async () => {
            // 产出 ~6000 行 × 26 字节 ≈ 156KB >> 20000 上限；末行带失败标记验证尾部保真
            const cmd = `for i in $(seq 1 6000); do echo "capline-$i-xxxxxxxxxxxxxxxx"; done; echo "TAIL-MARKER-最后一行"; exit 7`;
            const out = await drain(runCommand.function.execute({ command: cmd }, makeCtx()) as AsyncGenerator<string>);
            assert.match(out, /capline-1-/, "头部（已转发部分）保留");
            assert.match(out, /TAIL-MARKER-最后一行/, "尾部滚动窗口保留（含末尾报错高发区）");
            assert.match(out, /输出超过 \d+ 字符上限/, "超限说明行在场");
            assert.match(out, /进程未被中断/, "说明行明确「进程未被中断」");
            // 真实退出码 7 在末尾哨兵——若像旧实现那样中途杀进程 + 伪造 -1，这里就是 ⟦DSC_EXIT:-1⟧
            const matches = [...out.matchAll(/⟦DSC_EXIT:(-?\d+)⟧/g)];
            assert.equal(matches.length, 1, "恰好一个退出码哨兵（超限路径不再伪造 -1）");
            assert.equal(matches[0][1], "7", "哨兵是命令的真实退出码（进程跑到了自然结束）");
            const verdict = verifyResult(out, makeCtx());
            assert.equal(verdict.status, ToolExecutionResultStatus.FAILED);
            assert.equal((verdict as any).plain, true, "非零退出走 plain（6b）");
        });
    });
});

describe("#28 卡 6b：非零退出只报事实（横幅分流）", () => {
    it("verifyResult：非零退出 → plain=true，summary 含退出码与非零≠失败说明", () => {
        const verdict = verifyResult("some output\n⟦DSC_EXIT:3⟧", makeCtx()) as any;
        assert.equal(verdict.status, ToolExecutionResultStatus.FAILED, "成败状态不变：仍 FAILED");
        assert.equal(verdict.plain, true);
        assert.match(verdict.summary, /命令退出码非零：3/);
        assert.match(verdict.summary, /不等于执行失败|仅报告事实/, "带大白话说明");
    });

    it("verifyResult：缺哨兵 / 被杀（-1）仍带横幅（plain 缺省）", () => {
        const missing = verifyResult("partial output no sentinel", makeCtx()) as any;
        assert.equal(missing.status, ToolExecutionResultStatus.FAILED);
        assert.notEqual(missing.plain, true, "缺哨兵不 plain");

        const killed = verifyResult("some output\n⟦DSC_EXIT:-1⟧", makeCtx()) as any;
        assert.equal(killed.status, ToolExecutionResultStatus.FAILED);
        assert.notEqual(killed.plain, true, "-1（被杀/中止）不 plain");
    });

    it("processToolCall 前缀分流：plain → 首行即退出码事实，无「执行失败」横幅；非 plain → 横幅保留", async () => {
        const { processToolCall } = await import("@/agent/toolExecution.ts");
        const tc = (id: string, name: string): any =>
            ({ id, type: "function", function: { name, arguments: "{}" } });
        const makeFullCtx = (tools: any[]): any => ({
            sessionId: `cap-prefix-${Date.now()}-${Math.random().toString(36).slice(2)}`,
            cwd: process.cwd(), depth: 0, round: 1, startTime: performance.now(),
            llmDecisionSource: "llm", signal: undefined, rawTools: tools, events: async () => { },
            permissionMode: undefined, planMode: false,
            onUIEvent: undefined, requestApproval: undefined, requestQuestion: undefined, ideAction: undefined,
            keepRecentUnits: 5, compactRatio: 0.72, modelWindow: 250000, parentSystemPrompt: "",
            contextTokensEst: undefined, readTracker: undefined, reportCost: undefined, toolCostSink: undefined,
            onAuxUsage: undefined, planWriteRejections: undefined, budgetCheck: undefined, batchBudgetChars: undefined,
            onToolOutcome: undefined,
        });
        const plainTool = {
            type: "function",
            function: {
                name: "plain_fail", description: "", parameters: { type: "object", properties: {} },
                safetyLevel: "safe", isSync: true,
                execute: async () => "boom detail\n⟦DSC_EXIT:2⟧",
                verifyResult: (raw: string) => ({
                    status: ToolExecutionResultStatus.FAILED,
                    summary: "命令退出码非零：2",
                    plain: true,
                }),
            },
        };
        const bannerTool = {
            type: "function",
            function: {
                name: "banner_fail", description: "", parameters: { type: "object", properties: {} },
                safetyLevel: "safe", isSync: true,
                execute: async () => "broken output",
                verifyResult: () => ({ status: ToolExecutionResultStatus.FAILED, summary: "缺少退出码哨兵——结果不可信" }),
            },
        };
        const outPlain = await processToolCall(tc("c1", "plain_fail"), makeFullCtx([plainTool]));
        assert.equal(outPlain.ok, false, "成败不变：仍失败");
        assert.match(outPlain.resultForModel, /^命令退出码非零：2/, "首行即事实结论（无横幅前缀）");
        assert.ok(!outPlain.resultForModel.includes("【系统判定：执行失败】"), "plain 不打横幅");
        assert.ok(!outPlain.resultForModel.includes("不要乐观假设成功"), "plain 不加训诫");
        assert.match(outPlain.resultForModel, /boom detail/, "原始输出保留");

        const outBanner = await processToolCall(tc("c2", "banner_fail"), makeFullCtx([bannerTool]));
        assert.equal(outBanner.ok, false);
        assert.match(outBanner.resultForModel, /【系统判定：执行失败】/, "非 plain（缺哨兵类）横幅保留");
        assert.match(outBanner.resultForModel, /不要乐观假设成功/, "训诫保留");
    });
});

describe("#28 卡 6c：shell 起不来时说人话并自愈", () => {
    it("异步 error 事件：ENOENT → asyncError 人话行，不再裸 [spawn error:]", async () => {
        // win 下 Git Bash 存在时：不存在的外部命令走 shell 内 127，不触发 spawn ENOENT——
        // 用不存在的 cwd 强制 spawn 报 ENOENT（cwd 不存在是异步 error 事件的可靠触发器）。
        const out = await drain(runCommand.function.execute(
            { command: "echo hi", cwd: "definitely/not/exist/cap-test" }, makeCtx()) as AsyncGenerator<string>);
        assert.match(out, /启动失败/, "异步 ENOENT 文案说人话（含「启动失败」字样）");
        assert.ok(!out.includes("[spawn error:"), "不再裸吐 [spawn error:] 原始行");
        assert.match(out, /⟦DSC_EXIT:-1⟧/, "失败哨兵照旧（FAILED 呈现）");
    });
});

describe("#28 卡 6d：run_command 描述引导句（已拍板②③口径）", () => {
    const desc = (runCommand.function as any).description ?? "";
    it("description 含「用 glob / search_grep 工具」引导与「非零退出码」解释", () => {
        assert.match(desc, /glob \/ search_grep/, "引导句在 description 里");
        assert.match(desc, /不要用 shell 的 ls、find、grep/, "点名不要用 shell 探查");
        assert.match(desc, /非零退出码/, "解释为什么（没找到 → 非零退出）");
    });
    it("description 不含「; true」教唆（防模型泛化到测试/构建命令把真失败洗成 0）", () => {
        assert.ok(!desc.includes("; true"), "拍板②：绝不教 ; true");
        assert.ok(!/`;true`/.test(desc));
    });
});
