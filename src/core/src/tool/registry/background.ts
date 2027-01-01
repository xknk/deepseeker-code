/**
 * @file tool/registry/background.ts
 * @description 后台任务工具集（自管理进程注册表）：
 *  - run_in_background（DANGER，spawn detached 常驻进程，立即返回 task_id 不阻塞）
 *  - get_background_output（SAFE，读取最近日志 + 运行状态/退出码，wait_seconds 阻塞等待退出）
 *  - stop_background_task（MUTATION，按 task_id 跨平台终止进程树）
 *  - adoptRunningProcess（框架 API，非工具）：run_command 前台超时自动转后台时收编在跑进程，
 *    无锁、不占 isSync:false 通道——降级任务的退出码语义由消息文本承载（不伪造哨兵）。
 *
 *  设计要点：
 *  1) run_in_background 为 isSync:false——execute 返回 AsyncGenerator，首个 yield 立即返回
 *     task_id，generator 挂起承载进程生命周期（结束/中止 → attachTaskLifecycle 收尾 → 释放互斥锁）。
 *  2) 注册表为模块级 Map（内存态）：进程本身 detached+unref 随宿主存活，但句柄不跨进程重启
 *     持久化——服务重启后旧任务无法再用工具管理（v1 已知限制）。
 *  3) 输出走环形缓冲（每任务上限 MAX_BUFFER_CHARS），防止 dev server 长连接日志吃爆内存。
 *  4) 任务生命周期（close/error/abort → 幂等 finish）由 attachTaskLifecycle 统一挂接：
 *     run_in_background await 它（generator 挂起 = 任务存活），收编路径 fire-and-forget。
 */
import { spawn, execFileSync } from "child_process";
import fsSync from "fs";
import path from "path";
import { toolFailure, CustomTool, ToolSafetyLevel, ToolContext } from "../type.ts";
import { getActiveWorkspaceRoot, resolveSafePath, scrubCommandEnvEx, envDropHint } from "../guard.ts";
import { maskSecretsInContent } from "../privacyMask.ts";
import { createUUID, execFileSmart } from "@/common/index.ts";
import { pushSessionInbox } from "../../agent/inbox.ts";
import { backgroundT } from "./strings/backgroundStrings.ts";   // ★ #15 屏显串双语（2026-12-03）

/**
 * Windows 下解析 POSIX shell（Git Bash）路径，供 run_command / run_in_background 共用。模型生成的命令以 POSIX 为主
 * （head/tail/grep/管道/`$VAR`…），而 spawn({shell:true}) 默认走 cmd.exe——用户环境常无 Git 的 usr/bin 于 PATH，
 * 这些命令「不是内部或外部命令」，且管道里缺失命令时 cmd 退 255（反常于单独缺失命令的 1）。改用 Git Bash 后 Unix 工具与语法一律可用。
 * 检测顺序：DSC_SHELL 环境变量（值=cmd 显式禁用 bash 回退 cmd）> 由 where git 推导（必为 Git Bash，非 WSL）>
 *           where bash（排除 System32/WSL 入口，优先含 \Git\）> 常见安装路径。
 * 找不到返回 null（回退 cmd.exe，保持原行为）。结果缓存，仅 win32 生效。
 */
let _winShellCache: string | null | undefined;
export const resolveWinShell = (): string | null => {
    if (process.platform !== "win32") return null;
    if (_winShellCache !== undefined) return _winShellCache;
    const exists = (p: string): boolean => { try { return !!p && fsSync.existsSync(p); } catch { return false; } };
    const whereLines = (name: string): string[] => {
        try {
            return execFileSync("where", [name], { encoding: "utf-8", windowsHide: true })
                .split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        } catch { return []; }
    };
    const candidates: string[] = [];
    const envShell = (process.env.DSC_SHELL ?? "").trim();
    if (envShell && envShell.toLowerCase() !== "cmd") candidates.push(envShell); // "cmd"=显式禁用 bash
    // ① 由 git 安装根推导 bash.exe（git.exe 多在 <root>/cmd | <root>/bin | <root>/mingw64/bin）
    const gitExe = whereLines("git")[0];
    if (gitExe) {
        const dir = path.dirname(gitExe);
        const root = path.dirname(dir);
        candidates.push(path.join(root, "bin", "bash.exe"), path.join(dir, "bash.exe"), path.join(path.dirname(root), "bin", "bash.exe"));
    }
    // ② where bash：排除 System32（WSL 入口），优先含 \Git\ 的
    const bashHits = whereLines("bash")
        .filter(p => !/\\System32\\/i.test(p))
        .sort((a, b) => Number(/\\Git\\/i.test(b)) - Number(/\\Git\\/i.test(a)));
    candidates.push(...bashHits);
    // ③ 常见安装路径兜底
    candidates.push("C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files (x86)\\Git\\bin\\bash.exe");
    _winShellCache = candidates.find(exists) ?? null;
    return _winShellCache;
};

/** ★ #28 卡 6c（2026-12-31）：shell 起不来自愈的复用口——优先缓存（热路径零开销），传 force 清缓存重探测。
 *  run_in_background 的 spawn（上方 execute）与 run_command 同步复用：缓存里的 shell 被卸载/娜走后
 *  无需重启进程。 */
export const resolveShell = (force = false): string | null => {
    if (force && process.platform === "win32") _winShellCache = undefined;
    return resolveWinShell();
};

interface BgTask {
    taskId: string;
    command: string;
    cwd: string;
    sessionId: string; // ★ 归属会话：跨会话隔离查询/终止，防越权读取其他会话的后台输出
    proc: any;
    startedAt: string;
    status: "running" | "exited" | "killed";
    exitCode: number | null;
    outputBuffer: string;
}

const MAX_BUFFER_CHARS = 100_000; // 每任务输出环形缓冲上限
const registry = new Map<string, BgTask>();

/** 后台任务退出通知的载荷（attachTaskLifecycle finish 收敛点构造，经 makeTaskExitNotifier 发往 UI/inbox）。 */
export interface BgExitInfo {
    taskId: string;
    command: string;
    sessionId: string;
    status: "exited" | "killed";
    exitCode: number | null;
    /** exited 且 exitCode===0 才算成功；killed（用户中止/手动停止）恒 false。 */
    ok: boolean;
}

/** 追加输出并维持环形缓冲（超出上限从头部丢弃，保留最新日志） */
function appendOutput(task: BgTask, chunk: string): void {
    task.outputBuffer += chunk;
    if (task.outputBuffer.length > MAX_BUFFER_CHARS) {
        task.outputBuffer = task.outputBuffer.slice(-MAX_BUFFER_CHARS);
    }
}

/** 跨平台终止进程树：Win 用 taskkill /T /F，非 Win 向负 PID 发 SIGKILL 杀整个进程组 */
export async function killTree(proc: any): Promise<void> {
    const pid = proc?.pid;
    if (!pid) return;
    const isWin = process.platform === "win32";
    try {
        if (isWin) {
            // ★ execFile 加 5s 超时兜底：taskkill 极罕见挂起时不让整个 killTree 永久 pending
            //   （shellExecutor 的 void killTree 是 fire-and-forget，超时分支不会回头兜底）。
            await execFileSmart("taskkill", ["/PID", String(pid), "/T", "/F"], { timeout: 5000, windowsHide: true });
        } else {
            process.kill(-pid, "SIGKILL");
        }
    } catch { /* 进程可能已自然退出 */ }
    try { proc.kill(); } catch { /* 兜底 */ }
};

/** 流式解码器接口：decode 延续 stream 模式状态（跨块多字节尾字节）；flush 收尾残留（close 时必须调用一次）。 */
export interface StreamCodec {
    decode(buf: Buffer): string;
    flush(): string;
}

/** 构造并注册一个后台任务条目（run_in_background 与 adoptRunningProcess 共用的注册工厂）。 */
const createBgTask = (proc: any, command: string, cwd: string, sessionId: string | undefined): BgTask => {
    const task: BgTask = {
        taskId: createUUID(), command, cwd, sessionId: sessionId ?? "", proc,
        startedAt: new Date().toISOString(),
        status: "running", exitCode: null, outputBuffer: "",
    };
    registry.set(task.taskId, task);
    return task;
};

/**
 * 挂接任务生命周期（close/error/abort → 幂等 finish：标记状态、60s 延迟 registry.delete、
 * 摘除 signal 监听与 proc 全部监听、resolve）。
 * @returns 完成 Promise（永不 reject）。需要挂起语义的调用方 await 它（run_in_background：
 *   generator 挂起 = 后台任务存活，结束才释放互斥锁）；收编路径 fire-and-forget（void）——
 *   进程寿命超过 run_command 前台阶段，完成事件无人等待。
 */
const attachTaskLifecycle = (
    task: BgTask,
    proc: any,
    opts: { signal?: AbortSignal; codec?: StreamCodec; onExit?: (info: BgExitInfo) => void } = {},
): Promise<void> => {
    return new Promise<void>((resolve) => {
        let finished = false; // 守卫：abort 与 close 可能先后触发 finish，仅首次生效（防 exitCode 被覆盖 / 日志双写）
        const finish = (apply: () => void): void => {
            if (finished) return;
            finished = true;
            apply();
            // ★ 退出主动通知（对标 CC「Background command failed」）：状态/退出码定形后回调一次，异常不击垮收尾
            try {
                opts.onExit?.({
                    taskId: task.taskId, command: task.command, sessionId: task.sessionId,
                    status: task.status === "killed" ? "killed" : "exited",
                    exitCode: task.exitCode, ok: task.status === "exited" && task.exitCode === 0,
                });
            } catch { /* 通知失败不影响任务收尾 */ }
            // 退出后延迟清理注册表（留 60s 供查询退出码），避免长期累积死任务
            setTimeout(() => registry.delete(task.taskId), 60_000);
            opts.signal?.removeEventListener("abort", onAbort);
            // 清理 proc 上的 listener，打破 listener→task→proc 循环引用（否则 60s 持有窗口内累积）
            try { proc?.stdout?.removeAllListeners?.(); } catch { /* */ }
            try { proc?.stderr?.removeAllListeners?.(); } catch { /* */ }
            try { proc?.removeAllListeners?.(); } catch { /* */ }
            resolve();
        };
        // 用户主动中断：杀进程树并标记 killed（确保 generator 完成 → 释放 exclusiveLock，杜绝死锁）
        const onAbort = (): void => {
            killTree(proc).finally(() => {
                finish(() => {
                    if (task.status === "running") task.status = "killed";
                    task.exitCode = task.exitCode ?? -1;
                    appendOutput(task, backgroundT().userAborted);
                });
            });
        };
        opts.signal?.addEventListener("abort", onAbort, { once: true });
        proc.on("close", (code: number | null) => {
            finish(() => {
                // flush 解码器末尾残留的多字节序列（stream 模式尾字节，不 flush 丢最后一个字符）
                if (opts.codec) { try { appendOutput(task, opts.codec.flush()); } catch { /* decoder 已失效 */ } }
                task.status = task.status === "killed" ? "killed" : "exited";
                task.exitCode ??= code ?? 0; // 已被 abort 设为 -1 时不覆盖，保持 killed 语义
                appendOutput(task, backgroundT().procExited(String(code)));
            });
        });
        proc.on("error", (e: Error) => {
            // spawn 失败等场景：更新状态避免永远卡 running
            finish(() => {
                if (task.status === "running") task.status = "exited";
                task.exitCode = task.exitCode ?? -1;
                appendOutput(task, `\n[spawn error: ${e.message}]`);
            });
        });
    });
};

/**
 * 构造后台任务退出通知器（attachTaskLifecycle 的 onExit 回调工厂）：
 *  - 一律发 task.exit UIEvent（成功淡一笔、失败醒目；对标 CC「Background command failed」斜体通知）；
 *  - 仅「非零退出的自然失败」额外 pushSessionInbox——模型下一轮即可见，不再蒙在鼓里
 *    （killed=用户主动停止、成功=无需打断，均不进 inbox）。
 * 全程 best-effort：UIEvent/inbox 异常都吞掉，不影响任务收尾与宿主。
 */
export const makeTaskExitNotifier = (ctx?: ToolContext) => (info: BgExitInfo): void => {
    const brief = info.command.length > 80 ? `${info.command.slice(0, 80)}…` : info.command;
    try {
        ctx?.onUIEvent?.({ type: "task.exit", taskId: info.taskId, command: brief, status: info.status, exitCode: info.exitCode, ok: info.ok });
    } catch { /* 通知失败不影响主流程 */ }
    if (!info.ok && info.status === "exited" && info.sessionId) {
        try {
            pushSessionInbox(info.sessionId, backgroundT().bgFailInbox(String(info.exitCode ?? backgroundT().unknownExit), brief, info.taskId));
        } catch { /* inbox 满写失败忽略 */ }
    }
};

/**
 * 收编一个已 spawn、仍在运行的前台进程（run_command 超时自动转后台）进注册表。
 * ★ 从注册到换绑监听全程同步（无 await）→ 零丢块/零重放：换绑前到达的块由调用方并入
 *   seedOutput，换绑后的块直达环形缓冲；JS 单线程保证同步块内不会插入 data 事件。
 * ★ codec 必须传入调用方的原 decodeChunk 闭包：流式 TextDecoder 持有跨块尾字节状态，
 *   换新解码器会乱码（GBK 中文截断典型）。旧 data 监听必须摘除——它们会向已废弃的
 *   前台延迟队列无限推送（活进程下内存泄漏）；旧 close/error 监听会双 flush 解码器。
 * ★ 无锁：exclusiveLock 仅 isSync:false 工具参与（toolExecution 只对 isSync:false 算锁），
 *   收编任务不占锁（同命令重复进程理论可能，v1 取舍）。
 * @returns taskId（调用方 yield 给模型作句柄）
 */
export const adoptRunningProcess = (
    proc: any,
    meta: { command: string; cwd: string; sessionId?: string; signal?: AbortSignal; onExit?: (info: BgExitInfo) => void },
    seedOutput: string,
    codec: StreamCodec,
): string => {
    const task = createBgTask(proc, meta.command, meta.cwd, meta.sessionId);
    if (seedOutput) appendOutput(task, seedOutput); // 环形封顶：超限自动保最新
    // —— 原子换绑（同步块）——
    try { proc?.stdout?.removeAllListeners?.("data"); } catch { /* */ }
    try { proc?.stderr?.removeAllListeners?.("data"); } catch { /* */ }
    try { proc?.removeAllListeners?.("close"); } catch { /* */ }
    try { proc?.removeAllListeners?.("error"); } catch { /* */ }
    const onData = (d: Buffer) => appendOutput(task, codec.decode(d));
    proc.stdout?.on("data", onData);
    proc.stderr?.on("data", onData);
    void attachTaskLifecycle(task, proc, { signal: meta.signal, codec, onExit: meta.onExit });
    return task.taskId;
};

/** get_background_output 的 wait_seconds 钳制上限（90s）：必须留在调度层工具熔断（toolResultCollect
 *  默认 120s）之下——旧上限 120s 与熔断同时钟响，wait 调用的真实结果必被超时文案吞掉，模型见
 *  「可能 hang」后原样重试再熔断（2026-10-27 会话历史 7 连挂实锤；wait=90 的调用 4/4 正常返回）。 */
export const BG_WAIT_SECONDS_CAP = 90;
export const clampWaitSeconds = (v: number | undefined): number =>
    Math.min(Math.max(0, Math.floor(v ?? 0)), BG_WAIT_SECONDS_CAP);

export const backgroundTools: CustomTool[] = [
    {
        type: "function",
        function: {
            name: "run_in_background",
            primaryArg: 'command',
            autoApproval: 'command',
            // ★ P1-6 声明化：命令语义（灾难命令闸门/script-runner 供应链拦截按此识别；isSync:false 使其
            //   不享受只读免审）；后台挂起不进子 agent（父收尾成孤儿）与挂机批处理（无人盯守）
            argKind: 'command',
            subagentAllowed: false,
            batchAllowed: false,
            description: "在后台启动一个长时 shell 命令并立即返回 task_id，不阻塞后续推理。适用两类场景：① 长连接/常驻进程（dev server、watch、tail -f）——先起服务再继续干别的活；② 预计运行数分钟以上、无需实时盯看的有限长任务（全量测试 / 大构建 / 大体积安装——跑完用 get_background_output 带 wait_seconds 等结果，不要用前台 run_command 干等）。用 get_background_output 查日志与状态，stop_background_task 终止。",
            parameters: {
                type: "object",
                properties: {
                    command: { type: "string", description: "完整的 shell 命令（如 'npm run dev'、'pnpm watch'）" },
                    cwd: { type: "string", description: "工作目录相对路径（可选，默认工作区根）" }
                },
                required: ["command"]
            },
            safetyLevel: ToolSafetyLevel.DANGER,
            // ★ P0-A provenance：后台命令输出同属外部内容（与 run_command 同类），成功后同回合 memory_save 降权
            externalContent: true,
            isSync: false, // 后台任务：首个 yield 立即返回 task_id，进程生命周期由 generator 挂起承载，结束自动释放 exclusiveLock
            // 锁 key 归一化：命令压缩多空格 + 拼 cwd，避免 'npm run dev' / 'npm  run dev' 漏判、
            //   不同 cwd 下同命令误共享锁
            exclusiveLock: (args: { command: string; cwd?: string }) => {
                // cwd 归一化：反斜杠→正斜杠 + 去尾斜杠；仅在不区分大小写的 FS（Win/Mac 默认）上 lowercase，
                //   避免 Linux（区分大小写）把 /repo/Foo 与 /repo/foo 误合并为同锁
                const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
                const normCwd = (args.cwd || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
                return `bg:${(args.command || "").trim().replace(/\s+/g, " ")}@${caseInsensitive ? normCwd.toLowerCase() : normCwd}`;
            },
            requireApproval: (args: { command: string; cwd?: string }) =>
                backgroundT().approvalBgCommand(args.cwd || backgroundT().cwdWorkspaceRoot, args.command),
            async *execute(args: { command: string; cwd?: string }, ctx?: ToolContext) {
                const cwd = args.cwd ? resolveSafePath(args.cwd) : getActiveWorkspaceRoot();
                const isWin = process.platform === "win32";

                // ★ 编码处理（与 command.ts 对齐）：Windows 下命令常以系统 OEM 代码页（中文=cp936/GBK）输出，
                //   d.toString() 默认 utf-8 会对 GBK 字节产生 U+FFFD 菱形问号。改用 TextDecoder + stream 模式：
                //   首个含高位字节块才定型（纯 ASCII 在两编码下一致），UTF-8 解出 U+FFFD 即回退 GBK（无 gbk 时退回 utf-8）。
                const pendingUtf8 = new TextDecoder("utf-8");
                let decoder: TextDecoder | null = null;
                const decodeChunk = (buf: Buffer): string => {
                    if (!decoder) {
                        const hasHighByte = buf.some((b: number) => b >= 0x80);
                        if (hasHighByte) {
                            const isGbk = buf.toString("utf8").includes("�");
                            try { decoder = new TextDecoder(isGbk ? "gbk" : "utf-8"); }
                            catch { decoder = pendingUtf8; } // 精简 ICU 无 gbk → 退回 utf-8
                        }
                    }
                    return (decoder ?? pendingUtf8).decode(buf, { stream: true });
                };

                let proc: any;
                // ★ 卡 4（评审修复 2026-11-24）：三层凭证剔除——提示行并入首个 yield（runBackgroundTool
                //   只取首个 yield 作工具结果，不能单独提前 yield，否则 task_id 提取被顶掉）。
                //   ★ #28 卡 6c：resolveShell(带缓存) + spawn ENOENT 时 force 重探测自愈（与 command.ts 同法）。
                const scrubbed = scrubCommandEnvEx();
                const envHint = envDropHint(scrubbed.dropped);
                const envHintHead = envHint ? `${envHint}\n` : "";
                try {
                    proc = spawn(args.command, { shell: isWin ? (resolveShell() ?? true) : true, cwd, detached: !isWin, env: scrubbed.env });
                    proc.unref?.(); // 父进程（agent）不必等待它退出
                } catch (e: any) {
                    // ★ #28 卡 6c：与 command.ts 同法自愈——spawn 同步抛 ENOENT 且 win 时清缓存重探测换 shell 重试一次；
                    //   重试仍抛（大概率 cwd 不存在）或非 ENOENT → 原样结构化失败。
                    const msg = String(e?.message ?? e);
                    if (!/ENOENT/i.test(msg) || !isWin) { yield toolFailure(backgroundT().bgStartFail(e.message)); return; }
                    const healed = resolveShell(true);
                    try {
                        proc = spawn(args.command, { shell: healed ?? true, cwd, detached: !isWin, env: scrubbed.env });
                        proc.unref?.();
                    } catch (e2: any) {
                        yield toolFailure(backgroundT().bgStartFail(e2?.message ?? String(e2)));
                        return;
                    }
                }

                const codec: StreamCodec = {
                    decode: decodeChunk,
                    // flush：close 时收尾两个 stream 解码器的尾字节（GBK/UTF-8 残留，不 flush 丢最后一个字符）
                    flush: () => {
                        let s = "";
                        if (decoder) s += decoder.decode();
                        s += pendingUtf8.decode();
                        return s;
                    },
                };
                const task = createBgTask(proc, args.command, cwd, ctx?.sessionId);
                const taskId = task.taskId;

                proc.stdout?.on("data", (d: Buffer) => appendOutput(task, codec.decode(d)));
                proc.stderr?.on("data", (d: Buffer) => appendOutput(task, codec.decode(d)));
                // ★ spawn error 由 attachTaskLifecycle 内监听统一处理（删除此处重复监听，防日志双写）

                // ★ 首个 yield：即时返回 task_id（runBackgroundTool 取此为结果，agent 不阻塞、继续下一轮）
                yield `${envHintHead}${backgroundT().bgStarted(taskId, args.command)}`;

                // ★ 后台挂起：等任务生命周期结束（proc 退出 / 被 stop_background_task 杀掉 / 用户 abort）。
                //   generator 挂起期间 = 后台任务存活；attachTaskLifecycle resolve → generator 完成 → 自动释放 exclusiveLock
                await attachTaskLifecycle(task, proc, { signal: ctx?.abortSignal, codec, onExit: makeTaskExitNotifier(ctx) });
            }
        }
    },
    {
        type: "function",
        function: {
            name: "get_background_output",
            description: "查看指定后台任务的最近输出日志与运行状态（running/exited/killed + 退出码）。纯读，免审批。用于确认 dev server 是否启动成功、查看报错等。等长任务（构建/测试）跑完：带 wait_seconds 阻塞等待任务退出后再返回（仍在跑则等满 wait_seconds 返回当前快照）——用它等，不要不带 wait 反复轮询查询。",
            parameters: {
                type: "object",
                properties: {
                    task_id: { type: "string", description: "后台任务的 task_id（run_in_background 返回，或 run_command 超时自动转后台返回）" },
                    tail_lines: { type: "number", description: "只返回最后 N 行日志（默认 50，避免一次灌入过多）" },
                    wait_seconds: { type: "number", description: "阻塞等待任务退出（或到达此时长）后再返回，上限 90 秒——须低于调度层 120s 工具熔断线，更长的 wait 会被熔断、真实结果被丢弃换成超时文案。预计更久就传 90，返回仍 running 就再调一次接着等；只看当前日志就省略此参数" }
                },
                required: ["task_id"]
            },
            safetyLevel: ToolSafetyLevel.SAFE,
            isSync: true,
            // ★ 卡 4（评审修复 2026-11-24）：后台日志与命令输出同属凭证泄漏面（连接串/remote -v 落在环形缓冲）——
            //   与 run_command 同款脱敏管线（finalizeOutcome 先脱敏后截断，三视图同时打码）。
            privacyMaskingRules: maskSecretsInContent,
            async execute(args: { task_id: string; tail_lines?: number; wait_seconds?: number }, ctx?: ToolContext) {
                const task = registry.get(args.task_id);
                if (!task || task.sessionId !== ctx?.sessionId) {
                    // 跨会话不可见：统一返回未找到，不泄露 task 是否存在
                    return toolFailure(backgroundT().queryNotFound(args.task_id));
                }
                // ★ 阻塞等待（长任务正解，替代忙轮询）：直至任务退出 / 超时 / 用户中止。
                //   唤醒条件只看「退出」不看「有新输出」——chatty 构建/常驻 server 持续吐日志，按新输出
                //   唤醒会把长等待打散成秒级返回、退化回忙轮询；要看中途日志直接不带 wait 查快照。
                //   500ms 步进查内存 status，零开销；repeatBreaker 对带 wait 的调用豁免重复检测（见 agent/repeatBreaker.ts）。
                const waitMs = clampWaitSeconds(args.wait_seconds) * 1000;
                if (waitMs > 0 && task.status === "running") {
                    const deadline = Date.now() + waitMs;
                    while (task.status === "running" && Date.now() < deadline && !ctx?.abortSignal?.aborted) {
                        await new Promise(r => setTimeout(r, 500));
                    }
                }
                const tail = Math.max(1, args.tail_lines ?? 50);
                const allLines = task.outputBuffer.split("\n");
                const tailText = allLines.slice(-tail).join("\n").trim();
                const t = backgroundT();
                return [
                    t.outputHeader(task.taskId),
                    t.outputCommand(task.command),
                    t.outputStatus(task.status, task.exitCode !== null ? ` (exit=${task.exitCode})` : "", task.startedAt),
                    t.outputTailHeader(Math.min(tail, allLines.length)),
                    tailText || t.outputNoOutput
                ].join("\n");
            }
        }
    },
    {
        type: "function",
        function: {
            name: "stop_background_task",
            description: "终止指定的后台任务（连同其子进程树）。用于停掉 dev server / watch 等常驻进程。",
            parameters: {
                type: "object",
                properties: {
                    task_id: { type: "string", description: "后台任务的 task_id（run_in_background 返回，或 run_command 超时自动转后台返回）" }
                },
                required: ["task_id"]
            },
            // ★ SAFE 免审（2026-11-09 审批降噪重放补口）：终止是「已获审批启动」的后台任务的对称收尾操作，
            //   且 execute 内硬闸 task.sessionId !== ctx.sessionId 一票拒——只能停本会话自己起的任务，
            //   无越权面、可恢复（重启即可）。周五 trace 实证 4 次点击全是此类无信息量询问。
            safetyLevel: ToolSafetyLevel.SAFE,
            // ★ 评审修复 A5（2026-11-23，V9）：显式排除计划期——SAFE 默认放行新默认下须显式声明 false
            //   （杀进程树有外部副作用，非计划期只读调研动作）。
            planAllowed: false,
            isSync: true,
            requireApproval: (args: { task_id: string }) => backgroundT().approvalStop(args.task_id),
            async execute(args: { task_id: string }, ctx?: ToolContext) {
                const task = registry.get(args.task_id);
                if (!task || task.sessionId !== ctx?.sessionId) {
                    return toolFailure(backgroundT().stopNotFound(args.task_id));
                }
                if (task.status !== "running") {
                    return backgroundT().stopNotRunning(args.task_id, task.status);
                }
                // ★ 与 abort 路径对齐：预置失败码，防 close 的 code??0 把被杀进程误显为成功退出 0
                task.exitCode = task.exitCode ?? -1;
                await killTree(task.proc);
                task.status = "killed";
                return backgroundT().stopOk(args.task_id, task.command);
            }
        }
    }
];

/** 暴露注册表快照（供可观测/调试/未来 CLI 面板渲染使用，不含 proc 句柄） */
export function listBackgroundTasks(): Omit<BgTask, "proc">[] {
    return Array.from(registry.values()).map(({ proc, ...rest }) => rest);
}

// ============ 后台任务指示器数据源（2026-12-11 对标 CC "N tasks" 胶囊）============
/**
 * 瘦快照：状态栏轮询用（每 2s 一次），刻意不含 outputBuffer（每任务上限 100K 字符——
 * 轮询拖缓冲纯属浪费）。详情视图按 taskId 经 getBackgroundTaskOutput 现取现用。
 * running 在前、退出任务（60s 保留窗内）在后——指示器只数 running，列表展示两者。
 */
export interface BgTaskSummary {
    taskId: string;
    command: string;
    cwd: string;
    sessionId: string;
    startedAt: string;
    status: "running" | "exited" | "killed";
    exitCode: number | null;
}

export function listBackgroundTaskSummaries(): BgTaskSummary[] {
    return Array.from(registry.values())
        .map(({ proc: _proc, outputBuffer: _buf, ...rest }) => rest)
        .sort((a, b) => (a.status === "running" ? 0 : 1) - (b.status === "running" ? 0 : 1));
}

/** 单任务输出缓冲当前内容（详情视图用）；taskId 不在注册表（未建/已过 60s 保留窗）返回 null。 */
export function getBackgroundTaskOutput(taskId: string): string | null {
    return registry.get(taskId)?.outputBuffer ?? null;
}

/**
 * 终止所有 cwd 落在 dirPath 之下（含等于）的运行中后台任务（连同进程树）。
 * worktree 移除前调用：避免 dev server 等常驻进程的 cwd 指向已被 git worktree remove 的目录。
 * @returns 被终止的任务数
 */
export async function killBackgroundTasksUnder(dirPath: string): Promise<number> {
    const norm = (p: string) => path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    const target = norm(dirPath);
    let killed = 0;
    for (const task of registry.values()) {
        if (task.status !== "running") continue;
        const taskCwd = norm(task.cwd);
        // taskCwd === target（cwd 正是该 worktree）或 taskCwd 以 target/ 开头（在 worktree 子目录）
        if (taskCwd === target || taskCwd.startsWith(target + "/")) {
            task.exitCode = task.exitCode ?? -1;
            await killTree(task.proc).catch(() => { /* 进程可能已退出 */ });
            task.status = "killed";
            killed++;
        }
    }
    return killed;
}

/**
 * 终止所有运行中的后台任务（连同进程树）。宿主退出时调用——run_in_background 的 proc 经 unref/detached
 * 独立于父进程存活，不显式终止会在宿主退出后成为孤儿常驻进程（dev server / watch 等）。
 * best-effort：单个 killTree 失败不阻断其余；与 disposeAllSessionWorktrees 同为退出期 fire-and-forget 清理。
 * killTree 内部 spawn taskkill / process.kill 是同步发起，即便宿主随后退出，已发出的 kill 仍生效。
 * @returns 被终止的任务数
 */
export const killAllBackgroundTasks = async (): Promise<number> => {
    let killed = 0;
    for (const task of registry.values()) {
        if (task.status !== "running") continue;
        task.exitCode = task.exitCode ?? -1;
        await killTree(task.proc).catch(() => { /* 进程可能已退出 */ });
        task.status = "killed";
        killed++;
    }
    return killed;
};
