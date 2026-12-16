/**
 * @file llm/createModel.ts
 * @description 兼容门面：DeepSeek 的 OpenAI SDK 客户端单例 + 模型参数已迁至
 *  llm/providers/deepseek/client.ts（单一数据源）。本文件仅作 re-export，保持 cli / vscode 包对
 *  "@/llm/createModel" 路径的既有导入不变（零改动迁移）。
 *
 *  迁移背景：原 createModel.ts 的 client 构造 + DEEP_SEEK_* env 解析是厂商耦合，按 provider 抽象
 *  收敛进 llm/providers/deepseek/ 后，通用层不再直接 import client 细节。外部包（cli/vscode 读模型名、
 *  思考开关用于展示与初始化）保留旧路径即可，无需感知 provider 重构。
 */
export {
    getModel,
    MODEL_NAME,
    AUX_MODEL_NAME,
    MODEL_REASONING_EFFORT,
    MODEL_THINKING_ENABLED,
} from "./providers/deepseek/client.ts";

/** /model 选择器的内置候选清单（对标 Claude Code /model 的固定选项列表）。
 *  与 DeepSeek 官方当前在售模型同步（2026-12-16 核对：API 400 实测仅认 deepseek-flash / deepseek-v4-pro；
 *  V4.1-Flash 起原生多模态收编进 deepseek-flash，旧实验名 deepseek-flash-vision-exp 已拒收——真机复现见
 *  .ai-docs/computer-use-P0验收工单-2026-12-16.md §九发现 1）。
 *  仅作快捷选择展示，不构成白名单——任意模型 id 仍可 `/model <id>` 直输。 */
export const SELECTABLE_MODELS = ["deepseek-flash", "deepseek-v4-pro"];
