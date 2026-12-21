/**
 * @file cli/src/main.tsx
 * @description CLI 入口：argv 解析 → 校验模型密钥（deepseek: DEEP_SEEK_API_KEY；zhipu: ZHIPU_API_KEY）→ 语言/信任启动询问 → initEngine → render(<App/>)。
 *  运行：npx tsx --tsconfig src/cli/tsconfig.json src/cli/src/main.tsx [--resume <id>] [--continue] [--plan]
 *
 *  ★ 核心/Agent 模块用动态 import：createModel.ts 在模块加载期即构造 OpenAI client，
 *    无 key 时会在静态 import 求值阶段抛错（早于 main 体）。延迟到 key 校验之后再加载，
 *    使缺失密钥时给出干净提示而非裸 OpenAI 栈。
 *
 *  ★ 启动期询问（语言/信任）用 node:readline/promises，在 render 前 rl.close()，随后 Ink 接管 stdin。
 */
import "./preload-config.ts"; // ★ 必须第一：在任何 core 模块求值前把 ~/.deepseeker-code/config.json 回填到 env（env 仍可覆盖）
import React from "react";
import { render } from "ink";
import os from "os";
import path from "path";
import { emitKeypressEvents } from "node:readline";
import { S, setLocale } from "./strings.ts";
import { readLocale, writeLocale } from "./prefs.ts";
import { readLocalVersion } from "./updateCheck.ts";
import { isTrustedDir, trustDir } from "@/trust/index.ts";
import type { Locale } from "@/common/index.ts";

/** 极简 argv 解析（不引第三方）：--resume/-r <id>、--plan/-p、--continue/-c、--trust、--version/-v。 */
const parseArgs = (argv: string[]): { resume?: string; plan?: boolean; auto?: boolean; continue?: boolean; trust?: boolean; noUpdateCheck?: boolean; version?: boolean } => {
    const out: { resume?: string; plan?: boolean; auto?: boolean; continue?: boolean; trust?: boolean; noUpdateCheck?: boolean; version?: boolean } = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === "--resume" || a === "-r") out.resume = argv[++i];
        else if (a === "--plan" || a === "-p") out.plan = true;
        else if (a === "--auto" || a === "-a") out.auto = true;
        else if (a === "--continue" || a === "-c") out.continue = true;
        else if (a === "--trust") out.trust = true; // 非 TTY 显式信任（CI/脚本启用项目级配置）
        else if (a === "--no-update-check") out.noUpdateCheck = true; // 关闭启动期更新检查
        else if (a === "--version" || a === "-v") out.version = true; // 打印版本即退（装完验证用）
    }
    return out;
};

/**
 * 启动期单选询问（render 前）：↑↓ 移动、Enter 确认、Esc 取消(=fallback)、Ctrl+C 退出。
 * 用 raw mode + keypress 捕获方向键；非 TTY（管道/CI）直接返回 fallbackKey，不阻塞。
 * ★ 须在 render() 前完成且 cleanup 复位 raw mode，随后 Ink 才能接管 stdin。
 */
const askChoice = async (
    prompt: string,
    options: { key: string; label: string }[],
    fallbackKey: string,
): Promise<string> => {
    if (process.stdin.isTTY !== true) return fallbackKey;
    const n = options.length;
    let selected = 0;

    process.stdout.write(prompt + "\n");

    const stdin = process.stdin;
    emitKeypressEvents(stdin);
    if (typeof stdin.setRawMode === "function") stdin.setRawMode(true);

    const buildLines = (): string[] => options.map((o, i) => `${i === selected ? "❯ " : "  "}${o.label}`);
    /** 重绘选项块（光标须在块顶行首）；绘完光标回到块顶。 */
    const draw = (): void => {
        const ls = buildLines();
        for (let i = 0; i < n; i++) {
            process.stdout.write(`\r\x1B[K${ls[i]}`);
            if (i < n - 1) process.stdout.write("\n");
        }
        if (n > 1) process.stdout.write(`\x1B[${n - 1}A`); // 回块顶
    };

    draw(); // 首次绘制

    return new Promise<string>((resolve) => {
        const cleanup = (): void => {
            stdin.removeListener("keypress", onKey);
            if (typeof stdin.setRawMode === "function") stdin.setRawMode(false);
        };
        const onKey = (_s: string, key: any): void => {
            if (!key) return;
            if (key.name === "up" && selected > 0) { selected--; draw(); }
            else if (key.name === "down" && selected < n - 1) { selected++; draw(); }
            else if (key.name === "return") {
                cleanup();
                process.stdout.write(`\x1B[${n - 1}B\n\r`); // 光标移到块底→换行→归列
                resolve(options[selected].key);
            }
            else if (key.name === "escape") {
                cleanup();
                process.stdout.write(`\x1B[${n - 1}B\n\r`);
                resolve(fallbackKey);
            }
            else if (key.ctrl && key.name === "c") {
                cleanup();
                process.exit(0);
            }
        };
        stdin.on("keypress", onKey);
    });
};

const main = async (): Promise<void> => {
    // ★ 静默 core 层 console.log/warn/info/debug：Ink 靠「自己写到 stdout 的内容」追踪光标行数，决定下一帧
    //   擦除几行。core（runAgent 的 🤖/🔄、guard 的审批、各 loader 的 warn 等）在渲染期间把 console.* 写进
    //   stdout → 打乱 Ink 行数追踪 → 工具行叠影、输入框/状态条错位、日志污染画面。
    //   CLI 模式把它们重定向为 no-op，让 Ink 独占 stdout（启动横幅用 process.stdout.write 不受影响；
    //   console.error 仍进 stderr，罕见且不致乱）。需要调试时注释掉本段即可恢复日志。
    const silence = (): void => {};
    console.log = silence;
    console.info = silence;
    console.debug = silence;
    console.warn = silence;

    const args = parseArgs(process.argv.slice(2));

    // ★ --version：装完即验（npm i -g deepseeker-code && deepseeker-code --version 核对）。
    //    先于密钥校验/语言询问/信任闸门——无 key、非 TTY、任意目录都要能打印。
    if (args.version) {
        process.stdout.write(`deepseeker-code v${readLocalVersion()}\n`);
        process.exit(0);
    }

    // ★ 挂机批处理（成本信任链第四环 F1）：batch 子命令在 key 校验【前】派发——add/list/clean 是
    //   纯文件操作（无交互、不触 LLM，无 key 也能投递/查看/清理队列）；run 在下方信任闸门+引擎
    //   就绪后接续。输出走 batchAdmin 的 process.stdout.write——上方 console 静默只劫持 console.*。
    const { parseBatchArgv } = await import("./batchAdmin.ts");
    const batchArgv = parseBatchArgv(process.argv.slice(2));
    if (batchArgv && batchArgv.sub !== "run") {
        await import("./batchAdmin.ts").then((m) => m.handleBatchAdmin(batchArgv));
        // ★ 退出码必须透传（sync --check / 配置错 / 未知参数都会设 process.exitCode）：
        //   硬编码 exit(0) 会让定时器与 CI 永远看不到失败（§5.3「有 ✗ 退出码 1，定时器可感知」）。
        process.exit(process.exitCode ?? 0);
    }
    // ★ run 参数 fail-closed（M6 总量硬闸）：未知 flag / 非法值在 key 校验前直接拒绝——
    //   挂机脚本拼错参数不能静默全量跑批，更不该为此要求 API key。
    if (batchArgv?.sub === "run" && batchArgv.unknownFlag) {
        const savedLoc = await readLocale();
        if (savedLoc) setLocale(savedLoc);
        const { batchT } = await import("./batchStrings.ts");
        const T = batchT((savedLoc ?? "zh") as Locale);
        process.stdout.write(`${T.runBadFlag(batchArgv.unknownFlag)}\n${T.runUsage}\n`);
        process.exitCode = 2;
        return;
    }

    // ★ 模型密钥前置校验（核心 OpenAI client 经 DEEP_SEEK_API_KEY 配置）。
    //    必须在动态 import 核心/Agent 之前——否则 createModel 加载期即抛错。
    //    ★ 智谱接入（2026-12-21）：DEEP_SEEK_PROVIDER=zhipu 时改查 ZHIPU_API_KEY——只配智谱 key 的
    //    机器不该被 DeepSeek key 校验拦在门外（zhipu client 的缺 key 报错也延迟到首次调用才抛）。
    const isZhipuProvider = (process.env.DEEP_SEEK_PROVIDER || "").trim() === "zhipu";
    const hasModelKey = isZhipuProvider
        ? !!process.env.ZHIPU_API_KEY
        : !!process.env.DEEP_SEEK_API_KEY;
    if (!hasModelKey) {
        console.error(S.noApiKey(isZhipuProvider ? "ZHIPU_API_KEY" : "DEEP_SEEK_API_KEY"));
        process.exit(1);
    }

    // ★ 语言（最早询问）：首次启动未设 → 选中文/English；之后从 prefs 持久化复用。
    //   询问本身双语展示，不依赖已选 locale。
    const savedLocale = await readLocale();
    if (savedLocale) {
        setLocale(savedLocale);
    } else {
        const picked = await askChoice(
            "请选择界面语言 / Select interface language",
            [{ key: "zh", label: "中文" }, { key: "en", label: "English" }],
            "zh",
        ) as Locale;
        setLocale(picked);
        await writeLocale(picked);
    }

    const cwd = process.cwd();
    // ★ 信任文件夹闸门：未信任目录不加载项目级配置（hooks 会 spawn 执行命令 / CLAUDE.md 注入 system prompt /
    //   permissions 可自动放行）。includeProject 由 isTrustedDir 驱动，复用各 loader 已就绪的裁剪路径。
    let includeProject = await isTrustedDir(cwd);
    if (process.stdin.isTTY === true) {
        // TTY：交互式确认（保留 askChoice 流程）。
        if (!includeProject) {
            const choice = await askChoice(
                S.askTrust(cwd),
                [{ key: "trust", label: S.optTrust }, { key: "exit", label: S.optExit }],
                "trust",
            );
            if (choice === "exit") process.exit(0);
            await trustDir(cwd);
            includeProject = true;
        }
    } else if (args.trust && !includeProject) {
        // ★ 非 TTY（CI/脚本/管道）显式信任：--trust 持久化信任并启用项目级配置。
        //   默认（无 --trust）不加载项目级配置、不写入信任列表——安全默认，堵住「克隆即中招」。
        await trustDir(cwd);
        includeProject = true;
    }

    // 延迟加载核心与 App（避免无 key 时 createModel 在静态 import 期抛错）。
    const [{ initEngine }, { agentTools }, { App }, { appConfig }] = await Promise.all([
        import("@/bootstrap.ts"),
        import("@/tool/index.ts"),
        import("./App.tsx"),
        import("@/config/index.ts"),
    ]);

    // ★ batch run（挂机执行器，成本信任链第四环 F2）：引擎【前台】await 注入完成（无交互 UI 闸门可借，
    //   首个任务前 MCP/skills/agents 工具必须已在表），然后串行跑队列；每任务 worktree 产物保留、
    //   报告落 done/。finally dispose 引擎（MCP 子进程 / 后台任务）；运行锁防并发 runner。
    if (batchArgv?.sub === "run") {
        const dispose = await initEngine(agentTools, { includeProject });
        const { runBatchQueue } = await import("./batchRunner.ts");
        try {
            await runBatchQueue({ waitWindow: batchArgv.waitWindow, maxTotalYuan: batchArgv.maxTotalYuan });
        } finally {
            dispose();
        }
        process.exit(process.exitCode ?? 0); // 同理：waitWindow 非法/锁被占必须让外层脚本看得见
    }

    // ★ 引擎后台初始化（不 await）：MCP spawn+握手通常最慢（秒级），此前 await 后才清屏渲染，
    //   用户盯着 PowerShell 残留画面干等——启动顿挫主因。改 UI 先行：立即清屏+横幅+渲染可交互界面，
    //   引擎就绪前首次提交/斜杠命令在 App 内 gate（await engineReady），自定义命令目录也就绪后再列。
    //   includeProject 由信任闸门决定：已信任/已确认 → 加载项目级配置；未信任 → 跳过（安全默认）。
    const engineReady = initEngine(agentTools, { includeProject });
    const onExit = (): void => { void engineReady.then((dispose) => dispose()); };
    process.on("SIGINT", () => { onExit(); process.exit(0); });
    process.on("SIGTERM", () => { onExit(); process.exit(0); });

    // ★ 清屏（含滚动缓冲）+ 光标归位：擦去 PowerShell 横幅与 initEngine 的加载日志，启动即纯净全屏。
    process.stdout.write("\x1B[2J\x1B[3J\x1B[1;1H");

    // ★ 启动横幅：cwd 落在家目录时转黄色警告（工具以家目录为项目根，风险高）。
    const cwdIsHome = (): boolean => {
        try {
            return path.resolve(cwd).toLowerCase() === path.resolve(os.homedir()).toLowerCase();
        } catch {
            return false;
        }
    };
    process.stdout.write(S.startupBanner(cwd, appConfig.userWorkspaceDir, cwdIsHome()));

    // ★ 启动期更新检查（对标 Claude Code 的 "new version available"）：走 banner（process.stdout.write），
    //   不进 Ink 动态区——规避 log-update 全量擦写闪屏。同步基于缓存显示，异步 fire-and-forget 刷新缓存
    //   （6h TTL，供下次启动）。--no-update-check 关闭。提示随对话滚走，零常驻开销。
    if (!args.noUpdateCheck) {
        const { readLocalVersion, getCachedLatestIfNewer, refreshUpdateCache } = await import("./updateCheck.ts");
        const current = readLocalVersion();
        const latest = getCachedLatestIfNewer(current);
        if (latest) process.stdout.write(S.updateAvailable(latest, current));
        refreshUpdateCache();
    }

    // ★ --continue/-c：无显式 --resume 时，自动续接本工作区最近一次会话（对标 cc -c）。
    //   取 sessions 目录里 updatedAt 最新的主会话 id；无历史则回落到全新会话（resumeId 留空）。
    let resumeId = args.resume;
    if (!resumeId && args.continue) {
        const { getMostRecentSessionId } = await import("@/session/store.ts");
        resumeId = (await getMostRecentSessionId()) ?? undefined;
    }

    const { waitUntilExit } = render(
        <App resumeSessionId={resumeId} initialPlanMode={args.plan} initialAutoMode={args.auto} initialIncludeProject={includeProject} engineReady={engineReady} />,
        // exitOnCtrlC:false：Ctrl+C 交由 App useInput 处理（统一退出/中止语义）；
        // patchConsole:false：避免 console 劫持与全屏重绘叠加闪屏。
        { exitOnCtrlC: false, patchConsole: false },
    );
    await waitUntilExit();
    onExit();
};

main().catch((err) => {
    console.error("CLI 启动失败：", err);
    process.exit(1);
});
