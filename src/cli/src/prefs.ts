/**
 * @file cli/src/prefs.ts
 * @description 用户界面偏好持久化（locale + 模型覆盖）——实现委托 core 叶子 `@/config/userPrefs.ts`
 *  （2026-12-24 双宿主单源：VSCode 同源读写 ~/.deepseeker-code/prefs.json，此前 VSCode 存 workspaceState
 *  在未命名工作区窗口存不住跨重启偏好）。与 settings.json 分离：settings.json 是 engine 声明式配置
 *  （engine/hooks/permissions/statusLine/modelGroups），prefs 是 UI 偏好。
 */
import { readUserPrefs, updateUserPrefs } from "@/config/userPrefs.ts";
import type { Locale } from "@/common/index.ts";

interface Prefs {
    locale?: Locale;
    /** /model（或模型组 picker）最近一次选择的模型 id；启动时恢复到 modelRef。 */
    model?: string;
    /** /plan-model 最近一次设置的计划期模型 id（仅 planMode=true 的 run 生效）；启动时恢复到 planModelRef。
     *  键缺失=未设（跟随会话模型）；/plan-model off 与「跟随会话模型」首项都会移除此键。 */
    planModel?: string;
}

/** 读取偏好；文件缺失/损坏返回空对象，绝不抛错阻断启动。 */
export const readPrefs = async (): Promise<Prefs> => readUserPrefs() as Prefs;

/** 原子写偏好（read-modify-write 保留其它字段 + 目录兜底）。 */
export const writePrefs = async (patch: Partial<Prefs>): Promise<void> => {
    await updateUserPrefs(patch);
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

/** 持久化 locale（writePrefs 的便捷封装）。 */
export const writeLocale = async (locale: Locale): Promise<void> => {
    await writePrefs({ locale });
};
