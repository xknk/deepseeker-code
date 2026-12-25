import fs from "fs/promises";

/**
 * 瞬时锁重试（tmp+rename 原子写盘的 Windows 自愈层，通用版）。
 *
 * 为什么存在：Windows 上 Defender 实时扫描 / 搜索索引器会对「刚写完的 tmp」短暂持锁，
 * 裸 fs.rename 偶发 EPERM。2026-11-19 CI 连挂两轮实锤：飞书 msg-map 登记撞 EPERM → 留痕降级
 * → 回执 id 永久缺席映射表 → 「反馈闭环全链」测试 until 空转到 60s 预算假超时；
 * 同一 commit 六天前 CI 绿 = runner 镜像漂移放大了旧脆弱点（代码零变化、失败率突变）。
 * 同日 attempt 2 里 da-sessions 同款 EPERM 被留痕降级吞掉未挂测试——证明重试即可自愈。
 *
 * 语义（withLockRetry）：只重试瞬时锁类错误码（EPERM/EACCES/EBUSY），退避 25ms 起指数递增、
 * 800ms 封顶（默认 16 次，名义预算 ≤8.4s；全量并行饱和负载下 CPU 饥饿会拉长定时器、实际预算更大——
 * 2026-11-19 本机全量复现实锤 5 次/375ms 不够：Defender 在饱和负载下锁文件可超秒级）。
 * ★ 2026-12-11 复发二轮实锤再放大 8→16：新 runner 镜像（同 ripgrep postinstall 崩的那批漂移）
 *   下飞书 da-session/msg-map 登记两次撞 EPERM 耗尽 8 次预算 → 留痕降级 → until 空转 60s 假超时，
 *   两轮随机落在不同用例（B3 建票映射 / C1 会话映射）= 负载型而非代码型；同代码 dev run 全绿。
 *   绿路径零成本（首试即中不 sleep），预算只花在竞争路径上。
 * 结构性错误（ENOENT 等）立即抛出不拖延。调用方的 catch/留痕语义不变——重试只是把
 * 「偶发失败」修成「偶发多等几秒」。renameWithRetry 是它的 rename 薄封装；
 * 同族瞬时锁（fs.rm 兜底等）直接用 withLockRetry 包任意异步操作。
 *
 * ★ 2026-12-25 第三轮复发定根因（16 次/8.4s 预算仍耗尽）：持有者可以是**同进程的持续循环**——
 *   全量并发下测试探针每 4ms 连续读目标文件，线程池饱和把每次 readFile 的「打开→关闭」窗口
 *   拉长到 ≥ 轮询间隔 = 目标被近连续持有，rename-replace 恒 EPERM（Windows 实测钉死：持有方
 *   grants FILE_SHARE_DELETE 也不放行 rename）。持续持有者面前重试预算永远打不赢——
 *   8→16→更大都一样。治法 = fallbackWrite 就地写兜底：rename 耗尽后直接 writeFile 目标，
 *   写打开者只要求 share-write（持有方 grants，实测可写），绕开 rename 的替换语义。
 *   撕裂读窗口由调用方读侧容忍（映射类 loadMsgMap catch→{} 自愈；「登记丢失」不可自愈所以
 *   只有映射类登记启用兜底——游标/通知类保持纯原子换，撕裂代价更高）。
 */

const TRANSIENT_LOCK_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

export interface LockRetryOpts {
    tries?: number;                            // 总尝试次数（含首次），默认 16
    sleep?: (ms: number) => Promise<void>;     // 测试注入免真等
}

/** 瞬时锁重试通用形态：fn 抛 EPERM/EACCES/EBUSY 时按退避重试，其它错误码立即上抛。 */
export const withLockRetry = async <T>(fn: () => Promise<T>, opts: LockRetryOpts = {}): Promise<T> => {
    const tries = opts.tries ?? 16;
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)));
    let lastErr: unknown;
    for (let attempt = 1; attempt <= tries; attempt++) {
        try {
            return await fn();
        } catch (e) {
            const code = (e as NodeJS.ErrnoException | null)?.code;
            if (!code || !TRANSIENT_LOCK_CODES.has(code)) throw e;
            lastErr = e;
            if (attempt < tries) await sleep(Math.min(25 * 2 ** (attempt - 1), 800)); // 25/50/100/200/400/800/800ms
        }
    }
    throw lastErr;
};

export interface RenameRetryOpts extends LockRetryOpts {
    rename?: (from: string, to: string) => Promise<void>;  // 测试注入假 fs
    /**
     * 重试耗尽后的就地写兜底（可选，opt-in）。仅用于「登记不可丢、撕裂读可容忍」的映射类文件：
     * 目标被**持续**持锁（同进程探针连续读 / 杀软扫描积压）时 rename 恒 EPERM，重试预算治不了；
     * 就地 writeFile 只要求 share-write（node 读写方都 grants，实测持有态下可写）。
     * 兜底也吃瞬时锁重试；成功后清走 tmp（防残留泄漏）。未传时耗尽照旧抛错（既有语义不变）。
     */
    fallbackWrite?: () => Promise<void>;
}

/** rename 专用薄封装：tmp+rename 原子写盘路径统一走它，勿再裸调 fs.rename。 */
export const renameWithRetry = async (from: string, to: string, opts: RenameRetryOpts = {}): Promise<void> => {
    const rename = opts.rename ?? fs.rename.bind(fs);
    try {
        await withLockRetry(() => rename(from, to), opts);
    } catch (e) {
        if (!opts.fallbackWrite) throw e;
        // 就地写兜底：绕开 rename 的替换语义（持有读句柄/杀软扫描句柄挡替换、不挡写）。
        await withLockRetry(opts.fallbackWrite, opts);
        await fs.rm(from, { force: true }).catch(() => { }); // 兜底成功后 tmp 已无用，清走防泄漏
    }
};
