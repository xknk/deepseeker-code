/**
 * @file config/userPrefs.ts
 * @description 用户 UI 偏好单源存储（prefs.json）——双宿主共用（VSCode 扩展 + CLI）。
 *  键：locale / model / planModel（12-24 统一；此前 CLI 存 prefs.json、VSCode 存 workspaceState——
 *  未命名工作区窗口每次重启换 storage 身份，workspaceState 存不住跨重启偏好，用户每次开窗都要重设）。
 *  ★ 零 core import 叶子（同 providerEnv.ts 纪律）：只依赖 node 内建（fsRetry 亦然，不拉 core 求值图）
 *  ——VSCode activate 在 chdir 前动态 import 安全。dataDir 口径与 providerEnv/config 一致：
 *  DEEPSEEKER_CODE_DATA_DIR > ~/.deepseeker-code。读写双侧容错：文件缺失/坏 JSON → {}；写失败静默
 *  （偏好持久化是增益不是依赖）。
 */
import fs from "fs";
import os from "os";
import path from "path";
import { renameWithRetry } from "@/common/fsRetry.ts";

export interface UserPrefs {
    locale?: string;
    model?: string;
    planModel?: string;
    [k: string]: unknown;
}

const dataDir = (): string => {
    const envDir = process.env.DEEPSEEKER_CODE_DATA_DIR; // ★ tsx 双读坑：中间变量一次，勿在三元里二次点号访问
    return envDir ? path.resolve(envDir) : path.join(os.homedir(), ".deepseeker-code");
};

const prefsPath = (): string => path.join(dataDir(), "prefs.json");

/** 同步读（VSCode adoptPanel 是同步路径，activate 期读一次缓存）；缺失/坏 JSON → {}。 */
export const readUserPrefs = (): UserPrefs => {
    try {
        const raw = JSON.parse(fs.readFileSync(prefsPath(), "utf8")) as unknown;
        return typeof raw === "object" && raw !== null ? (raw as UserPrefs) : {};
    } catch {
        return {};
    }
};

/** 异步原子写（read-modify-write 保留其它字段；rename 走统一重试层——裸 rename 禁令，Windows 瞬时锁自愈）。 */
export const updateUserPrefs = async (patch: Partial<UserPrefs>): Promise<void> => {
    try {
        fs.mkdirSync(dataDir(), { recursive: true });
        const tmp = `${prefsPath()}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify({ ...readUserPrefs(), ...patch }, null, 2), "utf8");
        await renameWithRetry(tmp, prefsPath());
    } catch {
        // 静默：偏好持久化是增益不是依赖
    }
};
