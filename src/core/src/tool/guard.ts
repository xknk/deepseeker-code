/**
 * @file tool/guard.ts
 * @description 安全卫士防线核心中心：物理沙箱逃逸穿透防御（resolveSafePath）+
 *  多层级 Gitignore 递归解析判定（initializeWorkspaceIgnore / checkIsPathIgnored）+
 *  执行层统一审批网关（requestApproval）。
 */
import fs from "fs/promises";
import fsSync from "fs";
import os from "os";
import path from "path";
import ignore from "ignore"; // 需要安装: npm install ignore
import { AsyncLocalStorage } from "node:async_hooks";
import { ToolContext, ToolSafetyLevel } from "./type.ts";
import type { ApprovalMeta, ApprovalOutcome } from "@/host/type.ts";
import { truncateApprovalDetail } from "@/agent/truncate.ts";
import { sliceHeadNoSplit } from "@/session/content.ts";   // note 截断防劈代理对（2026-11-13 事故类）
import { toolT } from "./strings.ts";   // ★ #15 屏显串双语（2026-12-03）
import { addPermissionRule, addSessionPermissionRule, buildScopedAllowRule, buildBareAllowRule, widenMcpSessionRule, getExtraRoots, addExtraRoot } from "./permissions.ts";
import { dispatch } from "./hooks.ts";
import { getSessionWorktreeRoot } from "./worktree/sessionRegistry.ts";
import { appConfig } from "@/config/index.ts";

/** 工作区根目录（全局默认）：优先取环境变量 WORKSPACE_ROOT，否则回退到进程当前目录。
 *  ★ 此常量在模块加载期冻结，仅供「目标天然是激活期主仓」的消费者用（worktree manager / projectGuide loader）。
 *    文件沙箱围栏（getActiveWorkspaceRoot / isProtectedWrite）已改为实时读 process.env.WORKSPACE_ROOT，
 *    以支持 VS Code 多根工作区下宿主运行期重定向项目根——勿再为此处冻结值门控文件访问。 */
export const WORKSPACE_ROOT = process.env.WORKSPACE_ROOT || process.cwd();

// ============ AsyncLocalStorage：按 agent 上下文切换「活动工作区根」============
/**
 * 工作区根的异步上下文存储。store 可携带两种键（互不依赖）：
 *  - workspaceRoot：显式覆盖活动根（run_workflow 的 worktree 隔离用 runWithWorkspaceRoot 设置；【替换】store）。
 *  - sessionId：外裹 session 上下文（runWithSessionContext），供 getActiveWorkspaceRoot/getActiveCwd
 *    经 per-session 注册表查「该 session 激活的 worktree」（独立 enter_worktree 工具用）。
 *
 * 子 agent 内所有 async 链（runAgent 流式消费 / processToolCall / Promise.all 并发 / undo 备份）自动继承 store；
 * resolveSafePath / assertWithinWorkspace / ignore 引擎据此读「活动根」。无 store → 回退 WORKSPACE_ROOT。
 *
 * ★ 禁区：ALS 不得用于 abort 监听器 / 原生事件发射器回调内（这类回调在注册方上下文之外同步触发，
 *   如 background.ts/command.ts 的 signal.addEventListener('abort')）。当前这类回调不做路径解析，安全。
 */
const workspaceAls = new AsyncLocalStorage<{ sessionId?: string; workspaceRoot?: string }>();

/**
 * 当前活动工作区根。优先级：
 *  1. ALS.workspaceRoot（显式覆盖——run_workflow 子 agent 用自己的 wt.path）
 *  2. session 注册表（ALS.sessionId 命中——enter_worktree 激活的 session worktree）
 *  3. 全局 WORKSPACE_ROOT（默认主工作区，向后兼容）
 * 即 workflow 子 agent 用 wt.path；主 agent 用 session worktree（若 enter 过）；其余回退全局。
 */
export const getActiveWorkspaceRoot = (): string => {
    const store = workspaceAls.getStore();
    if (store?.workspaceRoot) return store.workspaceRoot;
    if (store?.sessionId) {
        const wtRoot = getSessionWorktreeRoot(store.sessionId);
        if (wtRoot) return wtRoot;
    }
    // ★ 实时读 env（而非模块加载期冻结的 WORKSPACE_ROOT 常量）：
    //   VS Code 多根工作区下，宿主按「活动编辑器所属文件夹」运行期重定向（openChat/newSession 时
    //   重设 process.env.WORKSPACE_ROOT + chdir），此处实时读可让文件沙箱围栏立即跟随新根，无需重载窗口。
    return process.env.WORKSPACE_ROOT || process.cwd();
};

/**
 * 当前活动 worktree 根（P0-B 围栏精确取源，评审修复批 2026-11-19）：只读两档安全源——
 *  ① ALS.workspaceRoot（run_workflow 的 worktree 隔离，runWithWorkspaceRoot 设置）
 *  ② session 注册表（ALS.sessionId 命中——enter_worktree 激活的 session worktree）
 * 都未命中返回 undefined。刻意【不回退】env WORKSPACE_ROOT / process.cwd（与 getActiveWorkspaceRoot
 * 的第三档兜底不同）：本值用于【扩】围栏根集（allowedBoundaryRoots 的 union），兜底档会把与
 * worktree 无关的目录（可能是用户 home）永久写进白名单——多根工作区下等价于静默放宽围栏。
 * 放行面最小化：仅真实的 worktree 激活态（两入口 run_workflow / enter_worktree）才并入围栏。
 */
export const getActiveWorktreeRoot = (): string | undefined => {
    const store = workspaceAls.getStore();
    if (store?.workspaceRoot) return store.workspaceRoot;
    if (store?.sessionId) {
        const wtRoot = getSessionWorktreeRoot(store.sessionId);
        if (wtRoot) return wtRoot;
    }
    return undefined;
};

/** 显式覆盖活动根（run_workflow 的 worktree 隔离用；替换 store，不合并 sessionId——保 workflow 子 agent 用 wt.path）。 */
export const runWithWorkspaceRoot = <T>(root: string, fn: () => T): T =>
    workspaceAls.run({ workspaceRoot: root }, fn);

/**
 * 外裹 session 上下文（携带 sessionId）。chatProcessing 在消费 runAgent 的 for-await 外裹本函数，
 * 使整个 turn 内所有 async 链（工具调用 / 路径解析 / hook 派发）都能经 sessionId 查到 session worktree。
 */
export const runWithSessionContext = <T>(sessionId: string, fn: () => T): T =>
    workspaceAls.run({ sessionId }, fn);

/**
 * 当前活动 cwd：session worktree 激活时返回 worktree 路径，否则返回 fallback（零回归）。
 * runAgent 据此构造 toolCtx.cwd（替代原先冻结的 options.cwd）——使 run_command / isProtectedWrite
 * 等读 ctx.cwd 的逻辑在 enter_worktree 后也跟随到 worktree。
 * ★ 无 session worktree 时返回 fallback（= 原 options.cwd），行为与既有完全一致。
 */
export const getActiveCwd = (fallback: string): string => {
    const store = workspaceAls.getStore();
    if (store?.sessionId) {
        const wtRoot = getSessionWorktreeRoot(store.sessionId);
        if (wtRoot) return wtRoot;
    }
    return fallback;
};

// ============ ignore 引擎：按 base 多实例（替代原单例）============
/**
 * 每 base 一份 ignore 引擎 + 并发构建去重。主工作区与各 worktree 各持一份（worktree 有独立检出的 .gitignore）。
 * - ignoreCache：同步读缓存（checkIsPathIgnored 用），构建完成后落位。
 * - ignoreBuilding：同 base 并发构建去重（首个 caller 建 Promise，余者 await 同一份）。
 * key 用 base 原始字符串（WORKSPACE_ROOT 常量 / 我们设置的 worktreePath，表达一致）。
 */
const BUILTIN_IGNORE_RULES = [
    ".git", "node_modules", "vendor",
    "__pycache__", ".venv", ".pytest_cache",
    ".gradle", "build", "target", ".settings",
    ".vs", "Debug", "Release", "out",
    ".DerivedData", "Pods",
    ".idea", ".vscode", "*.log", ".env",
    "*.tmp",  // ★ 原子写临时文件(makeTmpPath 产物):正常被 rename 消费、抛错被 unlink,仅硬中断泄漏;
              //   纳入忽略让 list_dir/read_file/git 不再曝光(泄漏残体的实盘清扫见 fs.ts 的 sweepStaleAtomicTmp)
];
const ignoreCache = new Map<string, ReturnType<typeof ignore>>();
const ignoreBuilding = new Map<string, Promise<ReturnType<typeof ignore>>>();

/**
 * 🛡️ 多根工作区允许根集合：VS Code 多根工作区下，宿主把「所有工作区文件夹」注册进来，
 *  resolveSafePath 据此判定——绝对路径落在【任一】文件夹内即放行（相对路径仍解析到活动根），
 *  仅拦截逃出整个工作区的路径。realpath 在 set 时一次性解析并缓存，避免每条路径重复磁盘读。
 *  空集合 → 回退单根（getActiveWorkspaceRoot 的 realpath），向后兼容 CLI 单目录场景。
 */
let allowedRootsReal: string[] = [];
export const setAllowedWorkspaceRoots = (roots: string[]): void => {
    const real: string[] = [];
    for (const r of roots) {
        if (!r) continue;
        try { real.push(fsSync.realpathSync(r)); } catch { real.push(path.resolve(r)); }
    }
    allowedRootsReal = Array.from(new Set(real));
};
/** 取已注册的允许根（realpath 后）。空 = 未注册多根（CLI 单目录场景），由调用方回退 cwd。 */
export const getAllowedWorkspaceRoots = (): string[] => [...allowedRootsReal];

/**
 * 给定绝对路径，返回它【所属】的允许根（多根工作区下落在某文件夹内即返回该文件夹；不在任一根内回退活动根）。
 * 用于「需要按文件所属根算相对路径 / 取对应 gitignore 引擎」的场景（read_file / view_symbol_outline 的忽略判定）。
 * ★ 不用本函数、直接拿活动根算相对路径时，跨根文件会得到 `../兄弟项目/...`，
 *   ① 触发 ignore 包 `.ignores()` 对含 `..` 路径抛 RangeError（"path should be a path.relative()d string"）；
 *   ② 即便不抛，也是用活动根的 gitignore 引擎去判兄弟根文件——引擎用错。
 * 取最长（最具体）匹配根，处理一个根嵌套在另一个根内的边界情况。
 */
/** native realpath（解析 8.3 短名与磁盘精确大小写）；失败退原值。Windows 下 env 形式路径（如 TEMP 里的
 *  C:\Users\RUNNER~1）与 native 形式（...\runneradmin）字符串不等——包含判定/相对路径计算前必须统一形式。 */
const realpathNativeSync = (p: string): string => {
    try { return fsSync.realpathSync.native(p); } catch { return p; }
};

export const getContainingRoot = (absPath: string): string => {
    // 根与目标统一 native realpath 后再比：CI runner 的 TEMP 环境变量是 8.3 短名形式，而查询目标经
    // realpathSync.native 已是长名——不统一则 path.relative 误判"根外"，引用输出的显示路径退化为末三段截断
    // （2026-09-15 CI find_references 用例实证）。返回值同样取 native 形式，消费方（toDisplayPath 等）才能算对相对路径。
    const target = realpathNativeSync(absPath);
    let best: string | undefined;
    for (const r of allowedBoundaryRoots()) {
        const rReal = realpathNativeSync(r);
        const rel = path.relative(rReal, target);
        if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
            if (!best || rReal.length > best.length) best = rReal;
        }
    }
    return best ?? realpathNativeSync(getActiveWorkspaceRoot());
};
/**
 * 围栏判定用的根集合：注册集 ∪ 活动 worktree 根（P0-B，评审修复批 2026-11-19）∪ scratch 根（2026-12-01）。
 *  ★ 根因修复：旧实现「有注册集就不再回退活动根」在 VSCode 多根工作区 + enter_worktree /
 *    run_workflow 场景【完全屏蔽】worktree 根——wt 落在 os.tmpdir() 下、不在任何注册文件夹内，
 *    写工具（resolveSafePath / assertWithinWorkspace）必现 SECURITY ALERT（读得到写不进）。
 *  union 的取源经 getActiveWorktreeRoot 精确限定两档安全源、【无 env/cwd 兜底】——非 worktree
 *  场景该值为 undefined，union 是真 no-op，围栏语义与旧实现逐字节一致（fail-closed 方向不弱化）。
 *  无注册集分支不动：CLI 单目录场景活动根本就含 worktree（getActiveWorkspaceRoot 命中同两档）。
 *  ★ scratch 根（getScratchRoot，2026-12-11 起选址跟随工作区盘，见其注释）恒并入：一次性产物的
 *    预授权写区（对标 CC 把临时目录列为自动授权的额外工作目录）——undo 备份/回滚链（backup.ts /
 *    restore.ts 全走 resolveSafePath + assertWithinWorkspace）经同一 union 自动获得兼容，无需独立改动。
 *  ★ 用户批准根（2026-12-11 围栏外写入审批制，对标 CC additional working directories）：围栏外写入
 *    经人工批准后，allow-once 的精确路径 / allow-session 的目录进运行期集（addRuntimeApprovedRoot），
 *    allow-always 的目录另经 permissions.addExtraRoot 持久化（getExtraRoots 装载）——同 union 并入，
 *    undo 链同样自动兼容；批准前路径不在集合内 → execute 期围栏照拦（fail-closed 不变）。
 */
const allowedBoundaryRoots = (): string[] => {
    const scratch = getScratchRoot();
    const approved = [...runtimeApprovedRoots, ...getExtraRoots()];
    if (allowedRootsReal.length > 0) {
        const wt = getActiveWorktreeRoot();
        if (!wt) return [...allowedRootsReal, scratch, ...approved];
        try { return [...allowedRootsReal, fsSync.realpathSync(wt), scratch, ...approved]; } catch { return [...allowedRootsReal, wt, scratch, ...approved]; }
    }
    const r = getActiveWorkspaceRoot();
    try { return [fsSync.realpathSync(r), scratch, ...approved]; } catch { return [r, scratch, ...approved]; }
};

// ============ 围栏外写入的用户批准根（2026-12-11 对标 CC additional working directories）============
/**
 * 运行期批准根：allow-once（精确文件路径）与 allow-session（目录）落本内存集；allow-always 的目录
 * 经 permissions.addExtraRoot 持久化后由 getExtraRoots 并入。本集与 allowedRootsReal（多根注册集）
 * 同为进程级——围栏判定链（resolveSafePath / assertWithinWorkspace / getContainingRoot）无 sessionId
 * 上下文，跟注册集走同一口径；单人本地产品形态下进程≈会话（CLI/VSCode 每窗口一进程），serve 常驻
 * 多会话时批准面跨会话可见——与持久 extraRoots 的全局性一致，接受并存案。
 * 规范化纪律：入集前经 normalizeForFence（存在→realpath.native；不存在→父目录 realpath.native +
 * basename），与围栏判定对 truePhysicalPath 的推导完全同源——盘符大小写 / 8.3 短名不齐会导致
 * path.relative 误判越界（批准了仍拦）。
 */
const runtimeApprovedRoots = new Set<string>();

/** 围栏同源规范化：与 resolveSafePath/assertWithinWorkspace 的 truePhysicalPath 推导逐字对齐
 *  （普通 realpathSync、非 .native——CI runner 的 TEMP 是 8.3 短名形式，普通版保留短名与围栏
 *   根部同形式；混用 .native 会长短名不齐 → path.relative 全量误判越界，2026-12-11 CI 实锤）。 */
const normalizeForFence = (absPath: string): string => {
    try {
        if (fsSync.existsSync(absPath)) return fsSync.realpathSync(absPath);
        const parent = path.dirname(absPath);
        if (fsSync.existsSync(parent)) return path.join(fsSync.realpathSync(parent), path.basename(absPath));
    } catch { /* 解析失败退原值：围栏按字符串包含判定，失败方向是「拦」不是「放」 */ }
    return absPath;
};

/**
 * 运行期批准一个围栏外根（精确文件路径或目录），立即生效并入围栏 union。
 * 调用方：requestApproval 的围栏外分支（allow-once 传精确路径、session/always 传目录）。
 */
export const addRuntimeApprovedRoot = (absPathOrDir: string): void => {
    if (!absPathOrDir) return;
    runtimeApprovedRoots.add(normalizeForFence(path.resolve(absPathOrDir)));
};

/**
 * 路径是否落在全部围栏根之外（不抛错版）。门禁层（toolExecution 安全链）用它把围栏外写入
 * 转人工审批；execute 期围栏（resolveSafePath）仍是权威判定——本函数漏判时围栏照拦（fail-closed）。
 */
export const isOutsideBoundaryRoots = (absPath: string): boolean => {
    const target = normalizeForFence(path.resolve(absPath));
    return allowedBoundaryRoots().every(r => {
        const rel = path.relative(r, target);
        return rel.startsWith("..") || path.isAbsolute(rel);
    });
};

/**
 * 🛡️ 物理沙箱防护锁：通过操作系统磁盘扇区原形解析，彻底掐断软链接（Symlink）跨界逃逸攻击
 */
export const resolveSafePath = (rel: string, base?: string): string => {
    // ★ base 优先级：显式传入（单测）> ALS 活动根（worktree 隔离）> 全局 WORKSPACE_ROOT（现状）
    const root = base ?? getActiveWorkspaceRoot();
    const candidateAbsPath = path.resolve(root, rel);
    let truePhysicalPath = candidateAbsPath;

    try {
        if (fsSync.existsSync(candidateAbsPath)) {
            truePhysicalPath = fsSync.realpathSync(candidateAbsPath); // 解析真实物理路径，防止软链接跨界逃逸
        } else {
            const parentDir = path.dirname(candidateAbsPath);
            if (fsSync.existsSync(parentDir)) {
                const trueParentDir = fsSync.realpathSync(parentDir);
                truePhysicalPath = path.join(trueParentDir, path.basename(candidateAbsPath));
            }
        }
    } catch (e: any) {
        throw new Error(toolT().pathPreResolveFail(e.message));
    }

    // ★ 围栏判定：base 显式传入（单测）→ 仅查该根；否则查「允许根集合」——多根工作区下绝对路径
    //   落在任一文件夹内即放行，相对路径仍解析到活动根；只有逃出整个工作区才拦截。安全无损。
    const boundaryRoots = base ? (() => { try { return [fsSync.realpathSync(root)]; } catch { return [root]; } })() : allowedBoundaryRoots();
    const escaped = boundaryRoots.every(r => {
        const rel0 = path.relative(r, truePhysicalPath);
        return rel0.startsWith("..") || path.isAbsolute(rel0);
    });

    if (escaped) {
        throw new Error(toolT().pathEscapeDenied(rel));
    }

    return truePhysicalPath;
};

/**
 * 📖 只读路径解析：供 read_file / view_symbol_outline / read_docx / read_pdf / read_xlsx /
 *  get_diagnostics / goto_definition / search_grep / glob 等 SAFE 只读工具使用。
 *
 * 与 resolveSafePath 的区别——【不施加工作区围栏】：允许 `..` 与绝对路径解析到本机任意位置。
 * 动因：单人本地 AI coding 定位下，agent 常需读活动根之外的兄弟项目 / 上层配置（如活动根为
 *   pms-front 时读 ../tms-front 的文件）。旧围栏在单根场景对 `..` 一律 SECURITY 拦截，迫使 agent
 *   改走绝对路径——而绝对路径同样逃出唯一注册根也被拦，陷入「指明了文件却读不到」的死局。
 * 安全不降级：密钥外泄防线收敛到 fs.ts 的 isSensitiveReadTarget（.env / 私钥 / credentials 等硬拒），
 *   read 系工具另带 maskSecretsInContent 内容脱敏。写/删/移动/notebook 工具仍走 resolveSafePath（围栏不动）。
 *
 * 仍以 ALS 活动根为相对锚（worktree 隔离 / 多根活动根切换语义一致）；不 realpath——read 非破坏，
 *   symlink 跟随即是「读任意位置」的既定契约，无 TOCTOU 风险（那是写路径专属）。
 */
export const resolveReadablePath = (rel: string): string => {
    const root = getActiveWorkspaceRoot();
    const absPath = path.resolve(root, rel);
    // ★ 路径容错：模型常误把「活动根目录名」当前缀重复带上（如根=pms-front，传 pms-front/src/...），
    //   拼出 pms-front/pms-front/... → ENOENT。主路径不存在时，若 rel 首段恰为根名，去掉重试。
    //   仅 ENOENT 触发、只匹配根 basename——不误伤 ../跨界读、兄弟目录（tms-front/）或绝对路径。
    if (!fsSync.existsSync(absPath)) {
        const rootName = path.basename(root);
        const firstSeg = rel.split(/[\\/]/)[0];
        if (rootName && firstSeg === rootName) {
            const alt = path.resolve(root, rel.slice(firstSeg.length + 1));
            if (fsSync.existsSync(alt)) return alt;
        }
    }
    return absPath;
};

/**
 * 🛡️ 写操作前夕二次围栏复检（TOCTOU 收紧）：
 *  resolveSafePath 入口已 realpath + 围栏判定，但「检查」与「写」之间存在竞争窗口——
 *  软链接可在两步间被替换为指向工作区外的目标（如 rm foo; ln -s /etc/passwd foo）。
 *  本函数在 destructive fs 操作前再次 realpath 并复检围栏，把窗口收窄到「检查后立即操作」。
 *  注：完全闭环需 O_NOFOLLOW 打开（Node 无直接 API），作为残留风险；工作区根围栏已兜底最严重后果。
 */
export const assertWithinWorkspace = (absPath: string, base?: string): void => {
    const root = base ?? getActiveWorkspaceRoot();
    let truePhysicalPath = absPath;
    try {
        if (fsSync.existsSync(absPath)) {
            truePhysicalPath = fsSync.realpathSync(absPath);
        } else {
            const parentDir = path.dirname(absPath);
            if (fsSync.existsSync(parentDir)) {
                truePhysicalPath = path.join(fsSync.realpathSync(parentDir), path.basename(absPath));
            }
        }
    } catch (e: any) {
        throw new Error(toolT().pathReResolveFail(e.message));
    }
    // ★ 围栏判定：base 显式入参（单测/worktree 隔离）→ 仅查该根；否则查「允许根集合」——与 resolveSafePath
    //   完全对齐：多根工作区下路径落在【任一】注册文件夹内即放行，仅拦截逃出整个工作区的路径。
    //   （原实现仅对比单个活动根，多根场景下落在 folder[1] 的跨项目写会被误判越界 → undo 备份安全熔断误触发。）
    const boundaryRoots = base ? (() => { try { return [fsSync.realpathSync(root)]; } catch { return [root]; } })() : allowedBoundaryRoots();
    const escaped = boundaryRoots.every(r => {
        const rel0 = path.relative(r, truePhysicalPath);
        return rel0.startsWith("..") || path.isAbsolute(rel0);
    });
    if (escaped) {
        throw new Error(toolT().pathRecheckEscape(absPath));
    }
};

/**
 * 🛡️ P1-7 受保护目录清单：写/删工具无论授权与否一律禁碰，防 VCS（.git/.hg/.svn）、凭证（.ssh/.aws）、
 * 项目配置（.deepseeker-code：hooks/permissions/skills/agents，防 agent 自我篡改提权）被改。
 * 仅作用于声明了受检路径参数的工具（#8a 声明化：pathArgs 缺省为 triggersUndo 工具的 ['path']；
 * move_file 声明双路径）；读不受限（模型可读 .git/.env 调试）。
 * 注：单个敏感文件（.env 等）不在此列——由 auto deny 清单（auto 模式）/ 人工审批（默认模式）处理，避免阻碍常规编辑。
 */
export const PROTECTED_WRITE_DIRS = ['.git', '.hg', '.svn', '.ssh', '.aws', '.deepseeker-code'];

// ============ 一次性产物 scratch 根（2026-12-01 对标 CC 的临时目录预授权；2026-12-11 选址重做）============
/**
 * 用户未指定去向的一次性产物（预览页 HTML、报告、图表、调试脚本等）的默认落点。写围栏
 * （allowedBoundaryRoots）恒并入此根，提示词（systemPrompt.ts 工具使用准则）引导模型把这类
 * 产物写到这里而非项目目录——git status 不再被未跟踪垃圾污染（实锤：手抄报会话把整套产物
 * 建进了仓库根）。单一真相：提示词侧与围栏侧共用本函数。
 *
 * ★ 选址（2026-12-11，动机：固定 C 盘 Temp 对主盘占用过大）优先级：
 *   1. DEEPSEEKER_SCRATCH_ROOT 环境变量（绝对路径才认）；
 *   2. 全局 ~/.deepseeker-code/settings.json 的 scratchRoot 键（绝对路径才认）；
 *   3. 默认 <活动工作区父目录>/.deepseeker-scratch——跟随工作区所在盘（D 盘干活落 D 盘），
 *      且永不在盘根/文件系统根建目录（测试沙盒在 tmpdir 下 → scratch 也落在 tmpdir 内）；
 *   4. 工作区根解析失败才退 <os.tmpdir()>/deepseeker-code-scratch（旧址兜底）。
 * 刻意只放行这一个专用子目录、不开整个临时区：worktree 根 union 的收紧纪律（P0-B）同样适用。
 * 目录懒创建 + realpath 缓存（Windows TEMP 环境变量可能是 8.3 短名形式，包含判定前必须统一
 * native 形式，与 allowedRootsReal 同套纪律）；创建/解析失败退未解析形式——围栏按字符串包含
 * 判定，失败方向是「拦」不是「放」。缓存=进程首次取值定锚：serve 多会话跨盘时后续会话共用
 * 首会话的盘（围栏与提示词同值，写入仍成立；单人本地可接受，注释存案）。
 */
let scratchRootReal: string | null = null;

/** 纯选址（不建目录、不缓存）：独立导出供单测直接钉优先级行为。 */
export const resolveScratchBase = (): string => {
    const env = process.env.DEEPSEEKER_SCRATCH_ROOT;
    if (env && env.trim() && path.isAbsolute(env.trim())) return env.trim();
    try {
        const parsed = JSON.parse(fsSync.readFileSync(path.join(appConfig.dataDir, "settings.json"), "utf-8"));
        const v = parsed?.scratchRoot;
        if (typeof v === "string" && v.trim() && path.isAbsolute(v.trim())) return v.trim();
    } catch { /* 无配置/读失败 → 走默认选址 */ }
    try {
        const root = path.resolve(getActiveWorkspaceRoot());
        const parent = path.dirname(root);
        if (parent && parent !== root) return path.join(parent, ".deepseeker-scratch");
    } catch { /* 解析失败 → tmpdir 兜底 */ }
    return path.join(os.tmpdir(), "deepseeker-code-scratch");
};

export const getScratchRoot = (): string => {
    if (scratchRootReal) return scratchRootReal;
    const base = resolveScratchBase();
    try {
        fsSync.mkdirSync(base, { recursive: true });
        // ★ 普通 realpathSync（非 .native，2026-12-11 CI 实锤修正）：围栏目标侧（resolveSafePath/
        //   assertWithinWorkspace 的 truePhysicalPath）用普通版——CI runner 的 TEMP 是 8.3 短名形式，
        //   普通版保留短名；根部混用 .native 会变长名，长短不齐 → path.relative 误判越界（写 scratch
        //   必现 SECURITY ALERT）。根与目标同用普通版 = 同形式，这是包含判定的硬前提。
        scratchRootReal = fsSync.realpathSync(base);
    } catch {
        scratchRootReal = base;
    }
    return scratchRootReal;
};

/**
 * 命令执行子进程的凭证剔除：run_command / run_in_background 的 spawn env 剔除敏感变量，防 LLM 经
 * `env` / `printenv` / `/proc/self/environ` 读取后外泄到云端模型。两道防线：
 *  1) 硬编码 denylist：agent 自身基础设施密钥（必剔）。
 *  2) 敏感模式匹配：key 名含 KEY/TOKEN/SECRET/PASSWORD/PASSPHRASE/CREDENTIAL/PRIVATE/AUTH 的变量一律剔除
 *     （S-1：覆盖 GITHUB_TOKEN / NPM_TOKEN / AWS_SECRET_ACCESS_KEY 等第三方凭证——旧版只剔 3 个 agent 密钥，
 *      其余宿主凭证全量透传，可被 prompt injection 经 printenv 外泄）。
 * 保留 PATH/HOME/USER/SHELL/LANG/TERM 等基础变量——部署/构建命令仍可用其自有 PATH。
 */
const COMMAND_ENV_DENYLIST = ["DEEP_SEEK_API_KEY", "DEEPSEEKER_CODE_TOKEN", "TAVILY_API_KEY"];
const SENSITIVE_ENV_PATTERN = /(KEY|TOKEN|SECRET|PASSWORD|PASSPHRASE|CREDENTIAL|PRIVATE|AUTH)/i;

// ★ 卡 4 第 2 层（评审修复施工单 2026-11-24）：词元级口令变量名——DB_PASS / db_pass / MYSQL_PWD。
//   旧敏感名模式不含裸 PASS/PWD 词元，这类名字此前全量透传。两个设计约束：
//   必须带前缀词元（(^|_)(PASS|PWD)($|_) 会把 shell 自带的 PWD 也剔掉）；必须带 i 标志
//   （POSIX 上常见的 db_pass 小写名，不带 i 会漏剔）。
const PASS_PWD_NAME_RE = /^(?:[A-Z0-9]+_)+(PASS|PWD)(?:_|$)/i;
// ★ 卡 4 第 3 层：连接串【值】整体匹配才剔——postgres://user:pass@host/db、redis://:pass@host:6379。
//   ssh://git@host（无密码）、postgres://user:@host（空密码）、http://127.0.0.1:7897（host:port）都不碰。
const CONN_STRING_VALUE_RE = /^[a-z][a-z0-9+.-]*:\/\/[^\s\/@?#]*:(?:[^\s\/@?#]+@)*[^\s\/@?#]+@(?=[^\s\/@:?#])(?:[^\s]*)$/i;

/**
 * 全局放行名单（卡 4 决策点，2026-11-24 定稿）：DEEPSEEKER_COMMAND_ENV_PASSTHRU=DATABASE_URL,REDIS_URL
 * （逗号分隔）。名单内的变量跳过全部启发式剔除（既有敏感名模式 + 新两层），但硬 denylist
 * （agent 自身基础设施密钥）不解放。★ 只认全局进程 env，调用时读取——刻意不进
 * ENGINE_OVERRIDE_VALIDATORS：项目级 engine 段不受信任闸门管，恶意仓库一行配置就能关掉全部凭证剔除。
 */
const envPassthruSet = (): Set<string> =>
    new Set((process.env.DEEPSEEKER_COMMAND_ENV_PASSTHRU ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean));

/** 工具结果提示行（卡 4）：只露变量名、不露值。dropped 为空返回空串（调用方按真值拼接）。
 *  落在 run_command / run_in_background / `!` 直跑三个入口；状态栏与挂机验收命令静默。
 *  不能只 console.warn——VSCode 宿主里用户看不到 console。 */
export const envDropHint = (dropped: string[]): string =>
    dropped.length === 0
        ? ""
        : toolT().envCredDropped(dropped);

/** scrubCommandEnvEx 的返回契约：剔除后的 env + 新两层规则（词元口令名 / 连接串值）剔除的变量名。 */
export interface ScrubbedCommandEnv {
    env: NodeJS.ProcessEnv;
    /** 被新两层规则剔除的变量名（既有名模式/denylist 的剔除刻意不入列——每条命令都提示会刷屏）。 */
    dropped: string[];
}

/**
 * 复制 env 并剔除敏感凭证（可观测版）：默认基于 process.env，供 run_command / run_in_background /
 * `!` 直跑共用——调用方消费 dropped 拼提示行。三层防线：
 *  1) 硬编码 denylist：agent 自身基础设施密钥（必剔，放行名单不解放）。
 *  2) 敏感模式匹配：key 名含 KEY/TOKEN/SECRET/PASSWORD/PASSPHRASE/CREDENTIAL/PRIVATE/AUTH（既有，静默剔除）
 *     + 词元级口令名 PASS_PWD_NAME_RE 与连接串值 CONN_STRING_VALUE_RE（新两层，剔除记入 dropped）。
 *  3) 全局放行名单 DEEPSEEKER_COMMAND_ENV_PASSTHRU：名单内变量跳过全部启发式剔除。
 * 保留 PATH/HOME/USER/SHELL/LANG/TERM 等基础变量——部署/构建命令仍可用其自有 PATH。
 */
export const scrubCommandEnvEx = (env: NodeJS.ProcessEnv = process.env): ScrubbedCommandEnv => {
    const next: NodeJS.ProcessEnv = {};
    const dropped: string[] = [];
    // GIT_CONFIG_COUNT/KEY_n/VALUE_n 是 git 的「环境变量注入配置」一族，git 要求成套（COUNT≥1 则必须存在
    // 每个 KEY_n/VALUE_n）。KEY_n 名字含 "KEY" 会被敏感模式剔除而 COUNT 残留时，git 会直接报
    // "missing config key GIT_CONFIG_KEY_0"（宿主常注入 safe.bareRepository 等即踩中）→ 任一成员命中
    // 剔除规则时整族（COUNT+全部 KEY_n/VALUE_n）同步剔除，让 git 回退读磁盘 gitconfig。
    const GIT_CONFIG_MEMBER = /^GIT_CONFIG_(KEY|VALUE)_\d+$/;
    const gitConfigFamilyHit = Object.keys(env).some(
        k => GIT_CONFIG_MEMBER.test(k) && (COMMAND_ENV_DENYLIST.includes(k) || SENSITIVE_ENV_PATTERN.test(k)),
    );
    const passthru = envPassthruSet();
    for (const [k, v] of Object.entries(env)) {
        if (COMMAND_ENV_DENYLIST.includes(k)) continue;     // 显式 denylist（放行名单不解放）
        if (passthru.has(k)) {                              // 全局放行名单：显式用户决定，跳过全部启发式
            next[k] = v;
            continue;
        }
        if (SENSITIVE_ENV_PATTERN.test(k)) continue;        // 敏感模式匹配（第三方凭证；既有行为，静默不入提示）
        if (PASS_PWD_NAME_RE.test(k) || (typeof v === "string" && CONN_STRING_VALUE_RE.test(v))) {
            dropped.push(k);                                // 新两层：剔除并记入提示（提示只露名不露值）
            continue;
        }
        if (gitConfigFamilyHit && (k === "GIT_CONFIG_COUNT" || GIT_CONFIG_MEMBER.test(k))) continue;
        next[k] = v;
    }
    return { env: next, dropped };
};

/** 复制 env 并剔除敏感凭证；默认基于 process.env。供 statusLine / 挂机验收命令等静默入口共用
 *  （需要「剔了谁」的三个命令入口请改用 scrubCommandEnvEx）。 */
export const scrubCommandEnv = (env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv =>
    scrubCommandEnvEx(env).env;

/**
 * 路径是否落入受保护目录（含其子路径）。解析为绝对路径后按路径段匹配（小写归一），避免误判文件名巧合。
 * 异常/空路径 → false（不阻断，交由既有 resolveSafePath 围栏 + 审批）。
 */
export const isProtectedWrite = (relOrAbs: string, cwd?: string): boolean => {
    if (!relOrAbs) return false;
    try {
        const base = cwd || process.env.WORKSPACE_ROOT || process.cwd();
        const abs = path.isAbsolute(relOrAbs) ? relOrAbs : path.resolve(base, relOrAbs);
        const lower = abs.replace(/\\/g, '/').toLowerCase();
        return PROTECTED_WRITE_DIRS.some(d => {
            const seg = ('/' + d).toLowerCase();
            return lower.endsWith(seg) || lower.includes(seg + '/');
        });
    } catch { return false; }
};

/**
 * 构建期下降剪枝目录：这些目录名已被 BUILTIN_IGNORE_RULES 整体忽略——其内部不存在「引擎可见路径」，
 * 里面的 .gitignore/.agentignore 对判定无贡献（被忽略目录内的规则只作用于同样被忽略的子路径）。
 * 递归扫描时不再下降，免去在大型构建产物树（build/out/target/vendor…）里逐层找 ignore 文件的纯浪费。
 * 仅收录字面量目录名（*.log/.env/*.tmp 是文件模式，不在此列）；"dist"/".next" 不在 BUILTIN 清单
 * （rg 层另有 --glob 排除），引擎不忽略它们 → 不剪枝，保持规则收集完整。
 */
const SCAN_PRUNE_DIRS = new Set([
    "node_modules", ".git", "vendor", "__pycache__", ".venv", ".pytest_cache",
    ".gradle", "build", "target", ".settings", ".vs", "Debug", "Release",
    "out", ".DerivedData", "Pods", ".idea", ".vscode",
]);

/**
 * 递归扫描全盘内部私有闭包函数，支持 Monorepo 级多层子目录 ignore 动态联动。
 * ★ base 相对化：relDir 以传入 base（非全局 WORKSPACE_ROOT）为锚，使每个 worktree 各持正确前缀的规则集。
 * @param engine 本 base 的 ignore 引擎实例（规则加入此 engine，不碰全局）
 */
const scanIgnoreFilesRecursive = async (dirPath: string, base: string, engine: ReturnType<typeof ignore>): Promise<void> => {
    try {
        const entries = await fs.readdir(dirPath, { withFileTypes: true });

        for (const entry of entries) {
            if (entry.isFile() && (entry.name === ".gitignore" || entry.name === ".agentignore")) {
                const fullPath = path.join(dirPath, entry.name);
                const content = await fs.readFile(fullPath, "utf-8");
                const relDir = path.relative(base, dirPath).replace(/\\/g, "/");

                const rules = content.split(/\r?\n/).map(line => {
                    const trimmed = line.trim();
                    if (!trimmed || trimmed.startsWith("#")) return "";
                    return relDir ? `${relDir}/${trimmed}` : trimmed;
                }).filter(Boolean);

                if (rules.length > 0) engine.add(rules);
            }
        }

        for (const entry of entries) {
            if (entry.isDirectory() && !SCAN_PRUNE_DIRS.has(entry.name)) {
                await scanIgnoreFilesRecursive(path.join(dirPath, entry.name), base, engine);
            }
        }
    } catch { }
};

/**
 * 为指定 base 构建一份 ignore 引擎：通用黑名单 + 递归扫描该 base 的 .gitignore/.agentignore。
 * 主工作区与各 worktree 各调一次（worktree 有独立检出的 .gitignore）。
 */
const buildIgnoreEngine = async (base: string): Promise<ReturnType<typeof ignore>> => {
    const engine = ignore();
    engine.add(BUILTIN_IGNORE_RULES);
    await scanIgnoreFilesRecursive(base, base, engine);
    return engine;
};

/**
 * 取（必要时构建）某 base 的 ignore 引擎，并发同 base 去重（首个 caller 建 Promise，余者 await 同一份）。
 * 构建完成后落 ignoreCache（供 checkIsPathIgnored 同步读）。
 */
const getIgnoreForBase = (base: string): Promise<ReturnType<typeof ignore>> => {
    let p = ignoreBuilding.get(base);
    if (!p) {
        p = buildIgnoreEngine(base).then(engine => {
            ignoreCache.set(base, engine);
            ignoreBuilding.delete(base);
            return engine;
        }).catch(e => {
            // 构建失败：清出 building 表，抛出由调用方处理（不污染缓存）
            ignoreBuilding.delete(base);
            throw e;
        });
        ignoreBuilding.set(base, p);
    }
    return p;
};

/**
 * 💡 初始化（幂等）：为「活动工作区根」构建 ignore 引擎。
 *  base 优先级：显式传入 > ALS 活动根 > 全局 WORKSPACE_ROOT。已构建则即时返回（拦截二次扫描，消灭磁盘 I/O）。
 */
export const initializeWorkspaceIgnore = async (base?: string): Promise<void> => {
    const root = base ?? getActiveWorkspaceRoot();
    await getIgnoreForBase(root);
};

/**
 * 💡 对外导出的裁判纯函数（同步）：读 base 的已构建引擎判定忽略。
 *  ★ 须先 await initializeWorkspaceIgnore(base) 才有缓存；未构建则 fail-open 返回 false（不误判忽略）。
 *  base 优先级同 initializeWorkspaceIgnore。
 */
export const checkIsPathIgnored = (checkPath: string, base?: string): boolean => {
    const root = base ?? getActiveWorkspaceRoot();
    const engine = ignoreCache.get(root);
    if (!engine) return false;
    // ★ 防性 fail-open：ignore 包对含 `..` / 绝对路径的入参会抛 RangeError。文档承诺「未构建则不误判忽略」，
    //   此处把抛错也归一为 false（放行），与 fail-open 契约一致，杜绝上游误传跨根路径时整个工具崩。
    //   read 系工具已改走 resolveReadablePath（允许跨界读），不再依 getContainingRoot 算相对路径；
    //   本 catch 仅作 list_dir / glob 等扫描工具的兜底（它们用 path.relative 算 rel，偶现跨根 `..`）。
    try { return engine.ignores(checkPath); } catch { return false; }
};

/**
 * 💡 意识层高危行为数据化单向拦截网关
 */
/**
 * ★ #18 拒绝附指令（2026-12-22）：guard 审批结果三态——true=放行；false=纯拒绝（旧语义，调用方
 *  `gate === true` 判负后落旧文案，逐字节不变）；{denied:true, note}=拒绝且附用户指示
 *  （toolExecution 把 note 拼进拒绝文案回灌模型，模型下一轮按指示改法重试）。
 */
export type ApprovalGateResult = boolean | { denied: true; note?: string };

/**
 * 🛂 执行层统一审批网关：在调度工具前由 runAgent 调用。
 * 工具自身不再调用此函数，只通过 CustomTool.function.requireApproval 声明风险。
 * 返回 true=放行；false=纯拒绝；{denied:true, note}=拒绝附用户指示（见 ApprovalGateResult）。
 *
 * ★ 三态审批（对标 CC）：宿主回传 'allow-once' | 'allow-always' | 'deny'（#18 起可回对象形态
 *   {decision:'deny', message} 携带拒绝附指令，见 ApprovalOutcome）。
 *   - allow-always：放行 + 调 addPermissionRule 写持久 allow 规则（按工具名），下次 checkPermission 命中免审；
 *   - 项目级未信任时 addPermissionRule 内部降级（不落盘，仅本次生效），不产生无效规则。
 * 旧的 sessionApproved 会话记忆已被持久规则取代（跨会话、更干净）。
 */
export const requestApproval = async (
    toolName: string,
    toolCallId: string,
    detail: string,
    ctx: ToolContext,
    safetyLevel?: ToolSafetyLevel,
    // 本次调用的参数：仅供构造精确值作用域的 allow 规则（宿主审批通道不感知）。
    args?: any,
        // 工具声明的主参数名（CustomTool.function.primaryArg，#8a 声明化透传）：allow-always 持久化作用域用；
        //   缺省 = 无法安全作用域 → 不持久化，降级 allow-once（宁窄勿宽现状语义）。
        primaryArg?: string,
        // ★ P1-B（终审，2026-11-19）：审批触发原因——透传进 ApprovalMeta.cause，供宿主区分「常规安全级」
        //   与「provenance 不可信来源」（batch 无人值守对后者一律拒绝，不因白名单而自动放行）。
        cause?: ApprovalMeta['cause'],
        // ★ 围栏外写入审批（2026-12-11）：门禁层（toolExecution 安全链）检测到 pathArgs 落在全部围栏根
        //   之外时随审批携带——批准后的记忆不走权限规则（路径型 allow 规则按相对工作区归一化，围栏外
        //   串恒 'escape' 不命中），改走围栏根注册：once=精确路径 / session=目录（运行期集）、
        //   always=目录（+ permissions.addExtraRoot 持久化）。非围栏外审批缺省 undefined，行为不变。
        fenceApproval?: { outsidePaths: string[]; rememberDirs: string[] },
    ): Promise<ApprovalGateResult> => {
    // 🔒 审批详情瘦身闸：大 diff（如上千行 edit_file 的 old_str/new_str）仅保留头尾，
    //   防止单条 SSE 帧过大与前端渲染卡顿；完整改动可经工具参数或 read_file 核对。
    const safeDetail = truncateApprovalDetail(detail);

    // ★ 宿主注入审批（前端无关）：核心不再硬编码 HTTP approvalGate，改由各宿主决定审批通道：
    //   Web→SSE+/api/approve；CLI→Ink 模态；VSCode（预留）→IDE 弹窗。
    //   未注入钩子时安全默认拒绝，防核心被裸调时高危工具无审批直放行。
    if (!ctx.requestApproval) {
        ctx.onUIEvent?.({ type: "tool.denied", toolsId: toolCallId, toolName });
        return false;
    }

    console.log(toolT().approvalPending(toolName, ctx.sessionId, toolCallId));

    // ★ P1-8 PermissionRequest：审批请求发出前，观察事件（审计/记录）。best-effort，不阻断审批流
    await dispatch('PermissionRequest', { sessionId: ctx.sessionId, cwd: ctx.cwd, toolName, toolCallId, detail: safeDetail, safetyLevel, args }).catch(() => { });

    // ★ 四态决策（I-4 扩会话级）：allow-once 仅本次 / allow-session 本会话内存规则 / allow-always 写持久规则 / deny 拒绝
    //   ★ I-6：meta 附截断前全文（fullDetail）——宿主「查看完整 diff」入口用；SSE 宿主可不透传。
    //   ★ #18 拒绝附指令（2026-12-22）：宿主可回对象形态 {decision:'deny', message}——B 双点其一：
    //     旧写法 `outcome !== 'deny'` 对对象形态判真 = 用户点了拒绝工具照跑（最高危）。归一判 deny；
    //     !!outcome 防 typeof null === 'object'。note 只对 deny 有意义；截断 500 字符防大帧
    //     （对齐 truncateApprovalDetail 口径，sliceHeadNoSplit 防劈代理对）；空白 note 视同纯拒绝。
    const outcome: ApprovalOutcome = await ctx.requestApproval(safeDetail, { toolName, toolCallId, sessionId: ctx.sessionId, fullDetail: detail, cause });
    const isDeny = outcome === 'deny' || (!!outcome && typeof outcome === 'object' && outcome.decision === 'deny');
    const denyNote = (typeof outcome === 'object' && !!outcome && outcome.decision === 'deny')
        ? (sliceHeadNoSplit(outcome.message?.trim() ?? '', 500) || undefined)
        : undefined;
    const approved = !isDeny;

    if (!approved) {
        ctx.onUIEvent?.({ type: "tool.denied", toolsId: toolCallId, toolName });
        // 拒绝返回值分流：有 note → 对象形态供 toolExecution 拼文案；裸 'deny'/空白 note → 恒 false（旧路径逐字节不变）
        return denyNote ? { denied: true, note: denyNote } : false;
    } else if (fenceApproval) {
        // ★ 围栏外写入的记忆语义（2026-12-11）：批准 = 把目标并入围栏，本轮 execute 的
        //   resolveSafePath/assertWithinWorkspace 立即放行。与下方权限规则分支互斥（cause='outside-fence'
        //   的审批记忆是「根」不是「规则」）。
        if (outcome === 'allow-once') {
            // 精确路径：仅本次目标可写（同路径后续调用同会话内也免再问——写类工具一次写入内部有
            //   多次围栏复查（resolveSafePath + TOCTOU assert），逐次消耗式放行会自锁，故取路径级集）。
            for (const p of fenceApproval.outsidePaths) addRuntimeApprovedRoot(p);
            console.log(toolT().fenceRootOnce(fenceApproval.outsidePaths.join("、")));
        } else {
            // 目录级（session=运行期集 / always=运行期集+持久化）：对标 CC「记住此目录」。
            for (const d of fenceApproval.rememberDirs) addRuntimeApprovedRoot(d);
            if (outcome === 'allow-session') {
                console.log(toolT().fenceRootSessionRemembered(fenceApproval.rememberDirs.join("、")));
            } else {
                for (const d of fenceApproval.rememberDirs) {
                    const persisted = await addExtraRoot('project', d).catch(() => false);
                    console.log(persisted ? toolT().fenceRootPersisted(d) : toolT().fenceRootNoPersist(d));
                }
            }
        }
    } else if (cause === 'sensitive-file') {
        // ★ 敏感文件批准=仅本次（2026-12-25 拍板「默认模式降为人工审批」）：会话/持久记忆豁免刻意不落——
        //   toolExecution 的 sensitivePinned 闩锁会顶掉任何 allow 规则，落规则只会制造「已记住却不生效」
        //   的误导（拒绝必须可见反馈的同族纪律：记忆语义降级必须说出口）。无人值守档在此前已硬拒，
        //   走不到本分支。
        console.log(toolT().sensitiveFileOnceOnly(toolName));
    } else if (outcome === 'allow-session') {
        // ★ I-4（内核审查报告第三批，2026-10-20；第四批 2026-10-21 真会话级）：会话级记忆——与 allow-always
        //   同一套保守作用域（buildScopedAllowRule），区别只在存储层：纯内存（addSessionPermissionRule
        //   入 ctx.sessionId 专属桶）不落盘，会话切换/进程退出即失效，且进程内其它会话不可见。
        //   无法安全作用域时降级 allow-once（与持久路径同纪律）。
        //   ★ 审批记忆白名单例外（2026-12-01 对齐 CC）：MCP 合成名 / git_commit / worktree 进出 / undo_restore
        //   经 buildBareAllowRule 落裸名规则——此前无主参数 → null → 降级 allow-once，「本会话内不再问」
        //   对这批工具同样失效（见 buildBareAllowRule 白名单注释）。
        let ruleStr = buildScopedAllowRule(toolName, args, primaryArg) ?? buildBareAllowRule(toolName);
        // ★ MCP 会话记忆升格服务器级（2026-12-25 用户真机报障「mcp 审批弹窗太多」）：playwright 验证流
        //   一轮 navigate/snapshot/type/click 十余子工具各为独立审批身份，逐工具会话记忆挡不住轮番弹卡
        //   （lg-wms-admin 真机 49 次 mcp_call）。mcp__<server>__<tool> 的 allow-session 改落
        //   mcp__<server>__* 通配（裸名通配语法既有）——会话结束即失效、爆炸半径有界；allow-always
        //   持久化维持 per-tool 精确口径不放松（buildBareAllowRule 白名单注释的刻意窄不受影响）。
        if (ruleStr) ruleStr = widenMcpSessionRule(ruleStr);
        if (ruleStr && addSessionPermissionRule(ruleStr, 'allow', ctx.sessionId)) {
            console.log(toolT().approvalSessionRemembered(ruleStr));
        } else {
            console.log(toolT().approvalAllowedNoMemo(toolName, safetyLevel ?? ""));
        }
    } else if (outcome === 'allow-always') {
        // ★ 持久化 allow 规则（M5 加固）：buildScopedAllowRule 返回保守作用域——命令类落精确串（run_command(npm test)）、
        //   路径类落顶层目录（edit_file(src/*)）；无法安全作用域（无主参数映射 / 缺值）时返回 null → 不持久化，
        //   降级为 allow-once（旧版回退裸工具名会把该工具所有后续调用静默放行）。
        //   项目级未信任目录时 addPermissionRule 内部降级（不落盘，仅本次生效）。
        //   ★ 审批记忆白名单例外（2026-12-01 对齐 CC）：MCP 工具无主参数、buildScopedAllowRule 恒 null——旧版
        //   「总是允许」对 MCP 静默失效、逐次弹审（实锤：playwright 手抄报会话 46 次调用 46 次审批）；
        //   git_commit 同病（message 逐次不同，精确串规则永不复用）。现经 buildBareAllowRule 落裸名规则
        //   进项目 settings.json：仅该工具免审，语义 = 用户手动写同一条规则的一键化（白名单与取舍见其注释）。
        const ruleStr = buildScopedAllowRule(toolName, args, primaryArg) ?? buildBareAllowRule(toolName);
        if (ruleStr) {
            const persisted = await addPermissionRule('project', 'allow', ruleStr).catch(() => false);
            console.log(persisted
                ? toolT().approvalPersisted(ruleStr)
                : toolT().approvalAllowedNoPersist(toolName, safetyLevel ?? ""));
        } else {
            console.log(toolT().approvalAllowedUnsafeScope(toolName, safetyLevel ?? ""));
        }
    }
    return true;
};
