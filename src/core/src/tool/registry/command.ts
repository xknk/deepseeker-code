/*
 * @Author: fanqianliang 2438756801@qq.com
 * @Date: 2026-07-16 10:30:00
 * @FilePath: \deepSeekCode\src\core\src\tool\registry\command.ts
 * @Description: 命令执行工具 (run_command) —— spawn shell 命令，流式吐 stdout/stderr + 退出码
 */
import { spawn } from "child_process";
import { toolFailure, CustomTool, ToolSafetyLevel, ToolExecutionResultStatus, ToolContext } from "../type.ts";
import { getActiveWorkspaceRoot, resolveSafePath, scrubCommandEnvEx, envDropHint } from "../guard.ts";
import { maskSecretsInContent } from "../privacyMask.ts";
import { adoptRunningProcess, killTree, resolveShell, makeTaskExitNotifier, StreamCodec } from "./background.ts";
import { appConfig } from "@/config/index.ts";
import { commandT } from "./strings/commandStrings.ts";   // ★ #15 屏显串双语（2026-12-03）

/**
 * 退出码哨兵：用罕用数学括号 ⟦⟧ 界定 + 私有前缀 DSC_EXIT，避免被 stdout 中的字面量 "[exit: 0]"
 * 伪造而击穿防幻觉护城河。真正的退出码恒为 execute 在末尾追加的【最后一个】哨兵，
 * verifyResult 据此取真值；stdout 里即便出现伪造文本也只会排在真值之前。
 */
const EXIT_SENTINEL = (code: number) => `\n⟦DSC_EXIT:${code}⟧`;
const EXIT_SENTINEL_RE = /⟦DSC_EXIT:(-?\d+)⟧/g;

/** 自动转后台哨兵（单一真相源）：degrade 分支的提示语与 verifyResult 的「仍在运行」识别共用，
 *  防两处文案漂移后 verifyResult 误判。
 *  ★ 防伪造（与 EXIT_SENTINEL 同强度思路）：罕用数学括号 ⟦⟧ 界定 + 私有前缀，且 degrade yield 时
 *  追加在输出【末尾】，verifyResult 只认尾部——正文出现字面量（如 `cat command.ts` 回显源码、
 *  模型 echo 伪装）不会命中：其后必有 EXIT 哨兵或其他输出。旧自由文本 "[自动转后台]" 是
 *  includes 子串判定，本仓库源码被打印时恰可伪造「仍在运行」→ 复活成功幻觉（2026-09-11 收口）。 */
const AUTO_BG_NOTICE = "⟦DSC_BG⟧";
const AUTO_BG_SENTINEL_RE = /⟦DSC_BG⟧\s*$/;

/** run_command 输出字符上限（maxOutputCharacters 字段与 execute 内 maxChars 的单一真相源，避免两处漂移） */
const RUN_COMMAND_MAX_CHARS = 20000;

/**
 * @file tool/registry/command.ts
 * @description 命令执行类工具集。run_command：spawn shell 执行命令，
 *  流式返回 stdout/stderr 并附带退出码；属于 DANGER 级高危操作，每次执行都需用户审批。
 */

/** 命令执行类工具集（详见上方 @file 说明）。 */
export const commandTools: CustomTool[] = [
    {
        type: "function",
        function: {
            name: "run_command",
            primaryArg: 'command',
            autoApproval: 'command',
            // ★ P1-6 声明化：命令语义（灾难命令闸门/script-runner 供应链拦截/只读免审按此识别）
            argKind: 'command',
            // ★ P1-6 声明化收权：shell 执行不进子 agent（爆炸半径最大原语，SUBAGENT_DENYLIST 兜底同判）与挂机批处理
            subagentAllowed: false,
            batchAllowed: false,
            description: "在工作区执行 shell 命令（短平快的测试 / 构建 / git 等），流式返回 stdout/stderr 并附带退出码。属于高危操作，每次执行都需要用户审批。预计运行数分钟以上的长任务（全量测试 / 大构建 / 大体积安装）请改用 run_in_background 后台执行；若本工具执行过久仍未结束，系统会自动把进程转入后台并返回 task_id（用 get_background_output 查结果、stop_background_task 终止）。查文件在不在、搜代码里的文字，用 glob / search_grep 工具，不要用 shell 的 ls、find、grep 去探查——那类命令『没找到』时会以非零退出码结束。",
            parameters: {
                type: "object",
                properties: {
                    command: { type: "string", description: "完整的 shell 命令（如 'npm test'、'git status'、'pnpm build'）" },
                    cwd: { type: "string", description: "工作目录的相对路径（可选，默认工作区根）" },
                },
                required: ["command"],
            },
            safetyLevel: ToolSafetyLevel.DANGER,
            // ★ P0-A provenance：命令 stdout 属外部内容（仓库脚本/网络命令均可产出注入文本），成功后同回合 memory_save 降权
            externalContent: true,
            isSync: true,
            requireApproval: (args: { command: string; cwd?: string }) =>
                commandT().approvalCommand(args.cwd || commandT().cwdWorkspaceRoot, args.command),
            maxOutputCharacters: RUN_COMMAND_MAX_CHARS, // 💡 我们将在 execute 内部真正落地这个长度限制
            // ★ 卡 4（评审修复 2026-11-24）：命令输出常带凭证（git remote -v / 连接串 / echo 误用）——
            //   与读类工具同一脱敏管线：finalizeOutcome 先脱敏后截断，模型视图/用户视图/transcript 三处同时打码。
            privacyMaskingRules: maskSecretsInContent,
            verifyResult: (rawOutput: string) => {
                // ★ 防伪造：取最后一个哨兵匹配（真正的退出码由 execute 在末尾追加）。
                //   旧的 [exit: N] 嗅探会被 stdout 里的字面量骗过，已废弃。
                const matches = [...rawOutput.matchAll(EXIT_SENTINEL_RE)];
                const last = matches[matches.length - 1];
                const code = last ? parseInt(last[1], 10) : null;
                if (code === 0) return { status: ToolExecutionResultStatus.SUCCESS };
                if (code === null) {
                    // ★ 无哨兵分两类（原缺省按 0 判 SUCCESS，恰在失败高发区喂「成功幻觉」，已改）：
                    //   - 自动转后台（AUTO_BG_NOTICE 标记）：进程仍在运行、退出码未知，「仍在运行」语义由
                    //     消息文本承载 → 不判失败（get_background_output 后续按真实退出码呈现）；
                    //   - 其余（generator 被 idle 熔断提前 return、进程被外力杀死未走 close 收尾、输出中断）：
                    //     结果不完整不可信 → 按 FAILED 呈现，逼模型正视「未验证成功」，不要乐观假设。
                    if (AUTO_BG_SENTINEL_RE.test(rawOutput.trimEnd())) return { status: ToolExecutionResultStatus.SUCCESS };
                    return { status: ToolExecutionResultStatus.FAILED, summary: commandT().missingExitSentinel };
                }
                // 退出码语义提示：帮模型/用户定位（255 常为 Unix 命令在非 POSIX shell 缺失、或 exit(-1/255)）
                const t = commandT();
                const hint =
                    code === 9009 ? t.exitHint9009
                    : code === 127 ? t.exitHint127
                    : code === 255 ? t.exitHint255
                    : (code === 4294967295 || code === -1) ? t.exitHintNeg1
                    : "";
                // ★ #28 卡 6b（2026-12-31，已拍板①）：非零退出只报事实——plain=true 让执行层不打「执行失败」横幅
                //   不加训诫；成败状态、✗、失败事件都不动。summary = 退出码 + hint + 「非零 ≠ 失败」大白话。
                //   例外：-1 是本工具的中止/杀灭归一码（onAbort / error 事件 / close null），属「结果不可信」类，
                //   仍带横幅（拍板①两类之一）；其余真实非零退出码走 plain。
                return code === -1
                    ? { status: ToolExecutionResultStatus.FAILED, summary: t.exitNonZero(code, hint) }
                    : { status: ToolExecutionResultStatus.FAILED, summary: `${t.exitNonZero(code, hint)}${t.plainExitNote()}`, plain: true };
            },
            // ★ outputFilter：长构建/测试日志分流——用户看全文，模型只看头尾摘要（省 token，保留 EXIT 哨兵与首尾报错）。
            //   verifyResult 在此之前执行（用完整 raw），退出码判定不受影响；写入 message 后不变，不破坏 DeepSeek 前缀缓存。
            outputFilter: (rawOutput: string) => {
                const lines = rawOutput.split("\n");
                const HEAD = 20, TAIL = 40;
                if (lines.length <= HEAD + TAIL) return { toModel: rawOutput, toUser: rawOutput };
                const head = lines.slice(0, HEAD).join("\n");
                const tail = lines.slice(-TAIL).join("\n");
                const omitted = lines.length - HEAD - TAIL;
                return {
                    toModel: `${head}\n\n${commandT().elidedForModel(omitted, HEAD, TAIL)}\n\n${tail}`,
                    toUser: rawOutput,
                };
            },
            async *execute(args: { command: string; cwd?: string }, ctx?: ToolContext) {
                // ★ 已移除「高危词黑名单」：它可被空格/大小写/变量/管道轻易变形绕过，反而制造「已拦截」的
                //   虚假安全感，还会误杀合法命令（如 git commit -m "remove unused format"）。
                //   唯一可靠防线是 DANGER 级强制用户审批（现叠加 token 鉴权 + 审批绑定 sessionId + 127.0.0.1 监听）。

                const cwd = args.cwd ? resolveSafePath(args.cwd) : getActiveWorkspaceRoot();
                const maxChars = RUN_COMMAND_MAX_CHARS; // 对应配置的 maxOutputCharacters（单一来源）
                let totalYieldedChars = 0;
                // ★ 自动转后台（auto-degrade）状态：fullOutput 累积已 drain 产出（降级时整体 seed 进后台环形缓冲，
                //   ≤ maxChars+单块，有界）；degraded 标记让末尾绝不追加 EXIT 哨兵（退出码未知，不伪造 0/-1）
                let fullOutput = "";
                let degraded = false;
                let degradeDue = false; // 运行时看门狗到期标志
                let degradeReason: "runtime" | "idle" | null = null;

                // 💡 优化 2：非 Windows 下开启 detached 属性，以便后续能以进程组（Process Group）形式彻底剿灭子进程树
                const isWin = process.platform === "win32";
                // ★ 若进入工具时 signal 已 aborted，spawn 会同步抛 ERR_ABORTED；前置兜底避免击穿 generator
                if (ctx?.abortSignal?.aborted) {
                    // ★ #8b：流式 generator 协议保持纯 string（toolFailure().content 取 ❌ 文本），
                    //   失败语义由末尾 EXIT 失败哨兵 → verifyResult 判 FAILED 结构化表达
                    yield toolFailure(commandT().aborted(args.command)).content;
                    yield EXIT_SENTINEL(-1); // ★ H-2：中止也追加失败哨兵，避免 verifyResult 无哨兵时默认判 SUCCESS
                    return;
                }
                let proc: any;
                // ★ 卡 4（评审修复 2026-11-24）：三层凭证剔除 + 提示行——剔除结果以输出首行告知模型/用户
                //   （只露变量名不露值；确需传入走 DEEPSEEKER_COMMAND_ENV_PASSTHRU 全局名单）。
                //   ★ #28 卡 6c：resolveShell(带缓存) + spawn 同步抛 ENOENT 时清缓存重探测换 shell 重试一次。
                const scrubbed = scrubCommandEnvEx();
                const envHint = envDropHint(scrubbed.dropped);
                if (envHint) yield `${envHint}\n`;
                try {
                    proc = spawn(args.command, {
                        shell: isWin ? (resolveShell() ?? true) : true, // ★ Win 优先 Git Bash（POSIX）：cmd.exe 缺 head/tail 等，管道缺失命令会退 255
                        cwd,
                        detached: !isWin, // 非 Win 下支持整个进程组独立
                        env: scrubbed.env, // ★ 剔除 agent 自身凭证（LLM key / 服务端 token / 搜索 key），防 LLM 经 env/printenv 读取外泄
                        // ★ 中止唯一出口 = 下方 onAbort→killTree（2026-10-27 修「■ 终止无效」）：
                        //   勿把 signal 交给 spawn——Node 内部 abort 监听先于 onAbort 触发，TerminateProcess
                        //   只杀最外层进程；随后 killTree 的 taskkill /T 对已死根「找不到进程」直接失败，
                        //   孙进程（tsx 的 esbuild、node --test 的每文件子进程）存活并持有继承的 stdout 管道，
                        //   close 永不触发 → 工具永不结束（多层进程树命令下点终止永远转圈）。
                        //   根存活时 taskkill /T 才能整树剿灭；进入工具时已 aborted 由上方前置检查拦截，
                        //   pre-check 与 addEventListener 之间全同步无 await，无竞态窗口。
                    });
                } catch (e: any) {
                    // ★ #28 卡 6c（2026-12-31）自愈：spawn 同步抛 ENOENT 的常见根因是缓存里的 shell 路径失效
                    //   （装/升 Git 挪目录后旧缓存指空）——清缓存重探测一次，找到就换它重起并说明；重试仍抛
                    //   （大概率 cwd 不存在）→ 按原 root cause 给人话文案。
                    const msg = String(e?.message ?? e);
                    if (/ENOENT/i.test(msg) && isWin) {
                        const healed = resolveShell(true);
                        if (healed) {
                            try {
                                proc = spawn(args.command, { shell: healed, cwd, detached: !isWin, env: scrubbed.env });
                                yield commandT().spawnShellHealed(healed) + "\n";
                            } catch (e2: any) {
                                // 重试仍抛：cwd 不存在的典型形态——按原错误给人话分支
                                yield toolFailure(commandT().spawnFailGeneric(String(e2?.message ?? e2))).content;
                                yield EXIT_SENTINEL(-1);
                                return;
                            }
                        } else {
                            // 系统里真没有 Git Bash：说人话并给三条出路，不再只甩原始报错
                            yield toolFailure(commandT().spawnShellMiss(msg)).content;
                            yield EXIT_SENTINEL(-1);
                            return;
                        }
                    } else {
                        yield toolFailure(commandT().spawnFailGeneric(msg)).content;
                        yield EXIT_SENTINEL(-1); // ★ H-2：启动失败追加失败哨兵，避免 verifyResult 默认判 SUCCESS
                        return;
                    }
                }

                // 💡 优化 3：【核心升级】引入异步延迟队列桥接器，彻底消灭 16ms 忙轮询
                const queue: string[] = [];
                let settled = false;
                let exitCode: number | null = null;
                // ★ 中止归一标记：onAbort 先置位再杀树，close 凭它把杀灭退出码归一为 -1（killTree 的
                //   taskkill 回传码非确定、常为 1，不归一则「用户中止」与「命令自己失败退出 1」混淆）
                let abortedByUser = false;
                
                // 专门负责唤醒 await 的控制器
                let resolveWaiter: (() => void) | null = null;
                let idleTimer: NodeJS.Timeout | null = null; // 空闲看门狗计时器：有新数据/退出时清理
                const notifyNewData = () => {
                    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
                    if (resolveWaiter) {
                        resolveWaiter();
                        resolveWaiter = null;
                    }
                };

                // ★ 编码处理（修 Windows stdout 乱码）：命令常以系统 OEM 代码页输出（中文 Windows=cp936/GBK），
                //   原 d.toString()（默认 utf-8）会对 GBK 字节产生 U+FFFD（菱形替代符）；且逐块 toString 会截断跨块
                //   的多字节序列。改用 TextDecoder + stream 模式同时解决两点：
                //   1) 延迟定型：直到出现含高位字节(>=0x80)的块才决定编码（纯 ASCII 在 UTF-8/GBK 下解码一致，先用
                //      utf-8 占位），避免「首块 ASCII 前缀、后续才 GBK 中文」（如 ping 先英文后中文）被误判为 utf-8；
                //   2) UTF-8 探测出现 U+FFFD（非合法 UTF-8）即回退 GBK（Node 内置 full-icu 支持；精简构建无 gbk 时
                //      try/catch 退回 utf-8，至少不崩）。
                let pendingUtf8 = new TextDecoder("utf-8");
                let decoder: TextDecoder | null = null; // 编码定型后非空；null=尚未遇到高位字节块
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
                // ★ codec：把 decodeChunk 闭包 + 双解码器 flush 包装成 StreamCodec，供自动转后台收编时
                //   延续 stream 解码状态（换新解码器会因跨块尾字节丢失而乱码，GBK 中文截断典型）
                const codec: StreamCodec = {
                    decode: decodeChunk,
                    flush: () => {
                        let s = "";
                        if (decoder) s += decoder.decode();
                        s += pendingUtf8.decode();
                        return s;
                    },
                };

                proc.stdout?.on("data", (d: Buffer) => {
                    queue.push(decodeChunk(d));
                    notifyNewData();
                });
                proc.stderr?.on("data", (d: Buffer) => {
                    queue.push(decodeChunk(d));
                    notifyNewData();
                });
                proc.on("error", (e: Error) => {
                    // ★ #28 卡 6c：异步 ENOENT（error 事件非 throw）——shell 命令或 cwd 不存在；文案说人话，
                    //   不再只给 [spawn error: …] 一行原始报错。自愈重试仅覆盖同步抛出路径（异步路径进程
                    //   已半启动，重 spawn 有副作用风险，保持单次语义）。
                    queue.push(commandT().asyncError(e?.message ?? String(e)));
                    exitCode = -1;
                    settled = true;
                    notifyNewData();
                });
                proc.on("close", (code: number | null) => {
                    // ★ H-1 修复：用 ??= 保留 error 事件已写入的 -1；code=null（被信号杀死/spawn 失败）按 -1 处理。
                    //   旧实现 exitCode = code ?? 0 无条件覆盖，会把 spawn ENOENT（error 置 -1 → close 置 null）误判为成功退出 0。
                    //   ★ 中止归一（2026-10-27）：killTree 杀灭的 close 码非确定（Win taskkill 常回传 1），
                    //     abortedByUser 恒映射 -1，verifyResult 的 -1 专用提示（进程被杀）随之生效。
                    exitCode ??= abortedByUser ? -1 : (code == null ? -1 : code);
                    // flush 编码解码器末尾残留的多字节序列（GBK/UTF-8 stream 模式可能留尾字节，不 flush 会丢最后一个字符）
                    if (decoder) queue.push(decoder.decode());
                    queue.push(pendingUtf8.decode());
                    settled = true;
                    notifyNewData();
                });

                // 💡 优化 4：【强力杀死防御】防止长连接子服务脱离控制变成孤儿后台
                // ★ 跨平台进程树终止（复用 background.ts 的 killTree）：
                //   Win 走 taskkill /T /F 连孙进程一并杀，非 Win 向负 PID 发信号杀整个进程组
                const onAbort = () => { abortedByUser = true; void killTree(proc); };
                ctx?.abortSignal?.addEventListener("abort", onAbort);

                // ★ 空闲看门狗阈值：60s 内既无新输出也未退出 → 判定常驻/挂起，转后台。env 可调（测试用）。
                //   勿调到高于 DEEP_SEEK_STREAM_IDLE_TIMEOUT_MS：空闲到期会产出降级消息喂流，不饿死外层 idle 熔断的前提。
                const IDLE_TIMEOUT_MS = Number(process.env.RUN_COMMAND_IDLE_TIMEOUT_MS) || 60_000;
                // ★ 运行时看门狗：前台流式持续超过 runCommandAutoBgMs 仍未退出 → 自动转后台（不杀进程）。
                //   到期置标志并 notifyNewData 唤醒可能的空转等待；unref 防止定时器拖住进程退出。
                const autoBgMs = Math.max(1, appConfig.runCommandAutoBgMs); // execute 内读单例 → 测试可按次覆盖
                const runtimeTimer: NodeJS.Timeout = setTimeout(() => { degradeDue = true; notifyNewData(); }, autoBgMs);
                runtimeTimer.unref?.();

                let overLimit = false;
                // ★ #28 卡 6a（2026-12-31）：超限后继续排空进尾部缓冲（不再杀进程），close 后一次性补
                //   说明行 + 尾部 + 真实退出码哨兵（旧实现 yield 截断警告后 taskkill 杀进程 + 伪造 -1）。
                const TAIL_CHARS = 8000;   // 滚动尾部窗口（卡 6a：进程跑到自然结束，尾部的报错高发区必须保得住）
                let tailBuffer = "";       // 超限后滚动窗口（近似 TAIL_CHARS，行边界裁剪）
                try {
                    // 基于条件唤醒的高级流式循环（degraded 命中后彻底退出两层循环，避免逐 chunk 重复吐警告 / 反复 onAbort）
                    //   ★ 卡 6a：overLimit 不再是循环出口——超限后继续排空（只不 yield），等进程自然结束拿真实退出码
                    while ((!settled || queue.length > 0) && !degraded) {
                        // ① 排空期间运行时看门狗到期（持续吐日志的 chatty 构建永远进不了空闲分支，靠这里+④兜住）
                        if (degradeDue && !settled) { degraded = true; degradeReason = "runtime"; break; }
                        if (queue.length === 0) {
                            let timedOut = false;
                            await new Promise<void>((r) => {
                                resolveWaiter = r;
                                idleTimer = setTimeout(() => { timedOut = true; r(); }, IDLE_TIMEOUT_MS);
                            });
                            // ② 空转等待被运行时定时器唤醒（notifyNewData 解除阻塞）
                            if (degradeDue && !settled) { degraded = true; degradeReason = "runtime"; break; }
                            // ③ 空闲看门狗：既无新输出也未退出 → 转后台（旧行为是杀进程——静默 install/dev server
                            //    正是后台候选，杀掉会打断 mid-install；挂起命令退化为注册表僵尸，可 stop/宿主退出清理）
                            if (timedOut && !settled && queue.length === 0) { degraded = true; degradeReason = "idle"; break; }
                        }

                        while (queue.length > 0) {
                            // ④ 降级优先于字符上限：到期即转，时序正确
                            if (degradeDue && !settled) { degraded = true; degradeReason = "runtime"; break; }
                            const chunk = queue.shift() as string;
                            fullOutput += chunk;

                            // 💡 优化 5 + ★ 卡 6a：超限后不杀进程——停止转发新内容，改为滚动尾部缓冲，
                            //    进程照常跑到自然结束（close 后补说明行 + 尾部 + 真实退出码）。
                            //    降级 seed 语义不变：fullOutput（≤ 转发上限 + 全部尾缓冲）+ 队列，有界。
                            if (totalYieldedChars > maxChars) {
                                if (!overLimit) { yield commandT().outputCapHit(maxChars); overLimit = true; }
                                tailBuffer += chunk;
                                if (tailBuffer.length > TAIL_CHARS + 2000) tailBuffer = tailBuffer.slice(-TAIL_CHARS);
                            } else {
                                totalYieldedChars += chunk.length;
                                yield chunk;
                            }
                        }
                    }
                    if (degraded) {
                        // ★ 自动转后台收编：seed = 已 drain 全文 + 未 drain 队列（模型不丢任何字节，get_background_output
                        //   可见全史，环形缓冲自动封顶）。收编后进程由后台注册表接管（get/stop/宿主退出清理）。
                        //   注意：run 中止仍会杀掉收编进程（与原生 run_in_background 的跨 run 存活语义不同，v1
                        //   取舍）——击杀经 lifecycle 自注册的 onAbort→killTree（signal 仍随 opts 传入），
                        //   不再依赖 spawn 的 signal 绑定（其只杀最外层、留孤儿攥管道，见 spawn 处注释）。
                        const taskId = adoptRunningProcess(
                            proc,
                            { command: args.command, cwd, sessionId: ctx?.sessionId, signal: ctx?.abortSignal, onExit: makeTaskExitNotifier(ctx) },
                            fullOutput + queue.join(""),
                            codec,
                        );
                        const why = degradeReason === "idle"
                            ? commandT().degradeIdle(Math.round(IDLE_TIMEOUT_MS / 1000))
                            : commandT().degradeLongRun(Math.round(autoBgMs / 1000));
                        // ★ 不 yield EXIT 哨兵：进程仍在运行，退出码未知（伪造 0/-1 都会误导 verifyResult）；
                        //   verifyResult 凭尾部 AUTO_BG_NOTICE 哨兵识别「仍在运行」语义不判失败，语义由本消息文本承载
                        yield commandT().autoBgNotice(args.command, why, taskId) + `${AUTO_BG_NOTICE}\n`;
                    } else if (overLimit) {
                        // ★ 卡 6a：进程未被中断、已运行到自然结束——补说明行 + 滚动尾部 + 真实退出码哨兵。
                        //   旧实现在此 yield 伪造 -1；真实码在末尾，verifyResult 取最后一个哨兵即真值。
                        if (tailBuffer) yield tailBuffer + "\n";
                        yield commandT().capTailNote(maxChars, Math.max(0, fullOutput.length - totalYieldedChars));
                        yield "\n";
                        yield EXIT_SENTINEL(exitCode ?? -1);
                    } else if (exitCode !== null) {
                        yield EXIT_SENTINEL(exitCode);
                    }
                } finally {
                    if (idleTimer) clearTimeout(idleTimer);
                    clearTimeout(runtimeTimer);
                    ctx?.abortSignal?.removeEventListener("abort", onAbort);
                    // ★ 兜底：generator 被外部提前 return()（collectToolResult 的 idle 熔断路径）且进程
                    //   未结束也未收编 → 主动杀树——否则进程带着写向死队列的监听器永久存活（预存漏洞，顺手关闭）。
                    //   degraded 时进程已归注册表管理，不能杀。
                    if (!settled && !degraded) void killTree(proc);
                }
            },
        },
    },
];

