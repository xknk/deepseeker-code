/**
 * @file cli/src/prefs.ts
 * @description 用户界面偏好持久化（locale + 模型覆盖）。存 ~/.deepseeker-code/prefs.json，复用 core 的 readJSONFile/atomicWriteJSON。
 *  与 settings.json 分离：settings.json 是 engine 声明式配置（engine/hooks/permissions/statusLine/modelGroups），prefs 是 UI 偏好。
 */
import path from "path";
import fs from "fs/promises";
import { appConfig } from "@/config/index.ts";
import { readJSONFile, atomicWriteJSON, type Locale } from "@/common/index.ts";

const PREFS_FILE = path.join(appConfig.dataDir, "prefs.json");

interface Prefs {
    locale?: Locale;
    /** /model（或模型组 picker）最近一次选择的模型 id；启动时恢复到 modelRef。 */
    model?: string;
    /** /plan-model 最近一次设置的计划期模型 id（仅 planMode=true 的 run 生效）；启动时恢复到 planModelRef。
     *  键缺失=未设（跟随会话模型）；/plan-model off 与「跟随会话模型」首项都会移除此键。 */
    planModel?: string;
}

/** 读取偏好；文件缺失/损坏返回空对象，绝不抛错阻断启动。 */
export const readPrefs = async (): Promise<Prefs> => {
    const p = await readJSONFile<Prefs>(PREFS_FILE);
    return p && typeof p === "object" ? p : {};
};

/** 读取已存的模型覆盖（未设/非法返回 null）。 */
export const readModelPref = async (): Promise<string | null> => {
    const { model } = await readPrefs();
    return typeof model === "string" && model.trim() ? model.trim() : null;
};

/** 读取已存的计划期模型覆盖（/plan-model；未设/非法返回 null）。 */
export const readPlanModelPref = async (): Promise<string | null> => {
    const { planModel } = await readPrefs();
    return typeof planModel === "string" && planModel.trim() ? planModel.trim() : null;
};

/** 读取已存的 locale（未设/非法返回 null）。 */
export const readLocale = async (): Promise<Locale | null> => {
    const { locale } = await readPrefs();
    return locale === "zh" || locale === "en" ? locale : null;
};

/** 原子写偏好（read-modify-write 保留其它字段 + 目录兜底）。 */
export const writePrefs = async (patch: Partial<Prefs>): Promise<void> => {
    const cur = await readPrefs();
    await fs.mkdir(appConfig.dataDir, { recursive: true });
    await atomicWriteJSON(PREFS_FILE, { ...cur, ...patch });
};

/** 持久化 locale（writePrefs 的便捷封装）。 */
export const writeLocale = async (locale: Locale): Promise<void> => {
    await writePrefs({ locale });
};
