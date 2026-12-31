/**
 * @file llm/providerEnv.ts
 * @description providers 动态配置组（用户 2026-12-24 拍板「一次改好」；#18 多厂接入的配置面前置）。
 *
 *  形态：一个厂一条目，键=厂 id，值四字段均可选——后续加厂（MiniMax/Qwen/Gemini…）只往组里添条目，
 *  **格式不再变**：
 *    "providers": { "zhipu": { "apiKey": "…", "apiUrl": "…", "model": "…", "auxModel": "…" } }
 *    "provider": "zhipu"        ← 默认厂（可选，等价 DEEP_SEEK_PROVIDER）
 *
 *  ★ 设计立场（#18 岔路的配置半边，2026-12-24 定案）：本组只承载「凭证/端点/模型名单」这类可声明面；
 *    错误分类器、思考语义、wire 怪癖仍在各厂目录代码里（配置化=猜谜，重试风暴风险）。
 *    env 仍是 core 的唯一事实源——本模块只提供「配置→env」的映射与归一，provider 实现零改动。
 *
 *  两个宿主接线点（都在「core 模块求值前」——llm 模块加载期读 env 拍定值），优先级各守各的既有惯例：
 *    - VSCode activate step2：deepseekerCode.providers / .provider 设置组 → applyProvidersConfig
 *      （真值覆盖=「设置项 > env」宿主惯例；组 > 旧扁平四项（deepseek，兼容保留）> env）
 *    - CLI preload-config.ts：~/.deepseeker-code/config.json 的 providers / provider 键 →
 *      env 未设才回填（「env 逃生通道」宿主惯例，与本文件其余字段一致）
 *  serve/index.ts 顶层静态 import core、无预导入期——继续走裸 env（文档口径，勿在此扩）。
 *
 *  未知厂 id 静默忽略（前瞻兼容：配置先写了 minimax、代码后到——#18 落地即生效，不报错）。
 *  ★ 本模块刻意只依赖 node 内建（零 core import）——CLI preload-config 可安全引用（不拖 config/index.ts
 *    求值图，见该文件的求值序说明）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** 一个厂的配置条目（四字段均可选）。语义随宿主：真值覆盖（VSCode 设置）/ env 未设才回填（CLI/全局 config.json）。 */
export interface ProviderConfigEntry {
    apiKey?: string;
    apiUrl?: string;
    model?: string;
    auxModel?: string;
}

const ENTRY_FIELDS = ["apiKey", "apiUrl", "model", "auxModel"] as const;

/** config.json 运行时字段 → env（VSCode 单源回退用，2026-12-24 用户拍板「清空 VSCode 设置、一切以 config 为主」）。
 *  布尔反向字段（thinking/parallelSafeTools 默认开）仅 false 写 "0"——与 CLI preload applyConfigToEnv 同语义。 */
const RUNTIME_ENV_KEYS: Record<string, string> = {
    searchProvider: "SEARCH_PROVIDER",
    reasoningEffort: "DEEP_SEEK_REASONING_EFFORT",
    streamIdleTimeoutMs: "DEEP_SEEK_STREAM_IDLE_TIMEOUT_MS",
    workflowConcurrency: "DEEP_SEEK_WORKFLOW_CONCURRENCY",
    workflowMaxSteps: "DEEP_SEEK_WORKFLOW_MAX_STEPS",
};

/** 厂 id → env 变量族映射（#18 加厂 = 加一行 + 厂目录；两宿主同源读取，勿在宿主侧复制）。 */
export const PROVIDER_ENV_MAP: Record<string, Record<(typeof ENTRY_FIELDS)[number], string>> = {
    deepseek: { apiKey: "DEEP_SEEK_API_KEY", apiUrl: "DEEP_SEEK_API_URL", model: "DEEP_SEEK_MODEL", auxModel: "DEEP_SEEK_AUX_MODEL" },
    zhipu: { apiKey: "ZHIPU_API_KEY", apiUrl: "ZHIPU_API_URL", model: "ZHIPU_MODEL", auxModel: "ZHIPU_AUX_MODEL" },
};

/** 厂 id → key 环境变量名（#28 卡 7，2026-12-31 计划期模型退化预检用）：PROVIDER_ENV_MAP 的 apiKey 槽是
 *  "[MASKED_SECRET]" 掩码占位、不承载真实 env 名（防日志泄漏的刻意设计），本表是 key env 名的单一事实源。
 *  消费点仅 planModelFallback 的 keyPresenceCheck（读 env 判在 absence）——与 applyProvidersConfig 的写入同源。 */
export const PROVIDER_KEY_ENV: Record<string, string> = {
    deepseek: "DEEP_SEEK_API_KEY",
    zhipu: "ZHIPU_API_KEY",
};

/** 条目字段收窄为真值字符串（空串/缺省/非字符串 → undefined）。 */
export const entryField = (entry: unknown, k: (typeof ENTRY_FIELDS)[number]): string | undefined => {
    if (typeof entry !== "object" || entry === null) return undefined;
    const v = (entry as Record<string, unknown>)[k];
    if (typeof v !== "string") return undefined;
    const s = v.trim();
    return s || undefined;
};

/**
 * 应用 providers 配置组 → env（VSCode 宿主语义：逐字段**真值覆盖**——「设置项 > env」惯例）。
 * 返回写入日志行（调用方可选打印/忽略）。未知厂 id / 非对象条目静默跳过（前瞻兼容）。
 * CLI 侧勿用本函数（它是覆盖语义）——preload-config.ts 按「env 未设才回填」自行消费 PROVIDER_ENV_MAP。
 */
export const applyProvidersConfig = (
    group: Record<string, unknown> | undefined | null,
    opts?: { defaultProvider?: string },
): string[] => {
    const applied: string[] = [];
    const dp = opts?.defaultProvider?.trim();
    if (dp) {
        process.env.DEEP_SEEK_PROVIDER = dp;
        applied.push(`DEEP_SEEK_PROVIDER<=provider:${dp}`);
    }
    for (const [id, raw] of Object.entries(group ?? {})) {
        const envMap = PROVIDER_ENV_MAP[id];
        if (!envMap) continue;
        for (const k of ENTRY_FIELDS) {
            const v = entryField(raw, k);
            if (v) {
                process.env[envMap[k]] = v;
                applied.push(`${envMap[k]}<=providers.${id}.${k}`);
            }
        }
    }
    return applied;
};

/**
 * 读全局 config.json（~/.deepseeker-code/config.json）的 providers/provider 并应用——「配置合并到
 * 一处」的单源回退（2026-12-24 用户拍板：只维护 config.json 一份，两宿主同源）。
 * 默认**覆盖语义**：VSCode activate 先调本函数（无参）再应用设置——宿主进程 env 里残留的陈旧值
 * （如注册表项已删但 explorer 未广播刷新、启动期快照携带的旧 key/URL）在此被 config.json 压掉
 * （12-24 事故：onlyIfUnset 让旧官方 key 反压蚂蚁 key → 恒 401）；终态优先级 VSCode 设置 >
 * config.json > 裸 env。CLI 不经此路（preload-config.ts 启动期自行消费 config.json，env 逃生通道）。
 * @param opts.onlyIfUnset true=逐字段仅在 env 未设时回填——参数保留供测试/兼容，VSCode 现行路径
 *        已不再用（正是上述事故的根因形态）。
 * 文件缺失/坏 JSON 静默回落（配置是增益不是依赖）；dataDir 口径与 config/index.ts 一致
 * （DEEPSEEKER_CODE_DATA_DIR > ~/.deepseeker-code）。项目级不读（凭证属用户级，仓库携带 key 有外泄面）。
 * ★ 本函数含文件 IO——CLI preload-config 勿调用它（preload 只消费上方纯映射常量，保持求值图干净）。
 */
export const applyGlobalProvidersConfig = (opts?: { onlyIfUnset?: boolean }): string[] => {
    const applied: string[] = [];
    const onlyIfUnset = opts?.onlyIfUnset === true;
    const setEnv = (envKey: string, v: string | undefined): void => {
        if (!v) return;
        const cur = process.env[envKey];
        if (onlyIfUnset && cur !== undefined && cur !== "") return;
        process.env[envKey] = v;
        applied.push(`${envKey}<=config.json`);
    };
    try {
        const envDir = process.env.DEEPSEEKER_CODE_DATA_DIR;
        const dataDir = envDir ? path.resolve(envDir) : path.join(os.homedir(), ".deepseeker-code");
        const file = path.join(dataDir, "config.json");
        if (!fs.existsSync(file)) return [];
        const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
        if (typeof parsed.provider === "string") setEnv("DEEP_SEEK_PROVIDER", parsed.provider.trim() || undefined);
        for (const [id, raw] of Object.entries((parsed.providers ?? {}) as Record<string, unknown>)) {
            const envMap = PROVIDER_ENV_MAP[id];
            if (!envMap) continue;
            for (const k of ENTRY_FIELDS) setEnv(envMap[k], entryField(raw, k));
        }
        // ★ 运行时字段单源回填（2026-12-24）：字符串/数字直传（core 侧各自容错），布尔反向仅 false 写 "0"
        for (const [field, envKey] of Object.entries(RUNTIME_ENV_KEYS)) {
            const v = (parsed as Record<string, unknown>)[field];
            if (v === undefined || v === null || v === "") continue;
            setEnv(envKey, String(v));
        }
        if (parsed.thinking === false) setEnv("DEEP_SEEK_THINKING", "0");
        if (parsed.parallelSafeTools === false) setEnv("DEEP_SEEK_PARALLEL_SAFE_TOOLS", "0");
        return applied;
    } catch {
        return [];   // 坏 JSON / 读失败：静默回落（VSCode 设置或裸 env 兜底）
    }
};

/**
 * 读全局 config.json 的 `models` 候选清单（2026-12-24 用户拍板「一切以 models 为主 + 两宿主统一 config.json」）：
 * **非空 = 全权接管选择器候选**（配什么弹什么，仅由宿主补当前生效模型防「当前」标记丢失）；空/缺省/文件坏 =
 * 各宿主回落自动并集。两宿主共用此源：VSCode 经 extension 回退读取，CLI 经 preload-config 读取——
 * VSCode `deepseekerCode.models` 设置若非空则优先于本值（设置 > config.json > 自动并集）。
 * 剔脏条目（含 [ ] " , 的粘贴串，与 VSCode modelCandidates 同防护）。
 */
export const readGlobalConfigModels = (): string[] => {
    try {

        const envDir = process.env.DEEPSEEKER_CODE_DATA_DIR;
        const dataDir = envDir ? path.resolve(envDir) : path.join(os.homedir(), ".deepseeker-code");
        const file = path.join(dataDir, "config.json");
        if (!fs.existsSync(file)) return [];
        const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
        if (!Array.isArray(parsed.models)) return [];
        const out: string[] = [];
        for (const m of parsed.models) {
            if (typeof m !== "string") continue;
            const t = m.trim();
            if (t && !/[[\]",]/.test(t) && !out.includes(t)) out.push(t);
        }
        return out;
    } catch {
        return [];
    }
};
