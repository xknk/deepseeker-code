/**
 * @file common/locale.ts
 * @description core 侧运行时 locale（#15 屏显串英文输出化，2026-12-03）：ALS 按次 run 绑定 + 模块级兜底。
 *
 *  背景与边界（区别于既有两处 locale 语义，勿混）：
 *   - HostOptions.locale（serve/chatProcessing）：**回复语言兜底**——喂给 runAgent 做「模型用什么语言回答」的
 *     引导注入；本文件不接管该职责，只复用同一个宿主偏好值作为 **core 屏显串语言** 的来源。
 *   - CLI strings.ts / VSCode i18n.ts：宿主**壳层**文案表（各端自治）；core 产出的串（工具结果/审批文本/
 *     调度包装语）此前不走任何词表、恒中文——issue #5（外部用户切英文后工作消息仍夹中文）即此缺口。
 *
 *  机制：宿主经 handleUnifiedChat 驱动 runAgent（CLI/VSCode 同一收口点），在其 ALS 作用域内整个 turn 的
 *  async 链（调度器/工具执行/审批包装）都能读 currentLocale()。ALS 跨 await 继承（同 workspaceAls 先例，
 *  guard.ts）——选 ALS 而非 RunAgentOptions 逐层透传：async generator 的 next() 按调用方上下文恢复，
 *  参数透传在宿主 for-await 消费链上会丢作用域，ALS 在宿主入口包一次即全覆盖。
 *
 *  双层取值：run 作用域内 ALS 优先（宿主入口包装）；run 作用域外（init 期 loader 警告、bashDirect 回显等
 *  非环内路径）读 defaultLocale——宿主 activate/提交时 setDefaultLocale 同步（/lang 切换即生效）。
 *  多会话混合 locale 进程（serve）下 defaultLocale 不精准，serve 路径一律显式 ALS（后续接入时处理）。
 */
import { AsyncLocalStorage } from "node:async_hooks";

export type CoreLocale = "zh" | "en";

const localeAls = new AsyncLocalStorage<CoreLocale>();
let defaultLocale: CoreLocale = "zh";

/** 宿主在 activate / 每次提交前同步壳层 locale（/lang 切换即时生效）；serve 程序化入口不调（维持 zh 兜底）。 */
export const setDefaultLocale = (locale: CoreLocale): void => {
    defaultLocale = locale;
};

/** 在指定 locale 作用域内执行 fn：整个 async 链（含 await / 并行批 / 嵌套 subagent 消费链）继承该值。 */
export const runWithLocale = <T>(locale: CoreLocale | undefined, fn: () => T): T =>
    localeAls.run(locale ?? defaultLocale, fn);

/** 当前 locale：run 作用域内取 ALS 绑定值；作用域外回退 defaultLocale（最终兜底 zh=既有行为）。 */
export const currentLocale = (): CoreLocale => localeAls.getStore() ?? defaultLocale;

/** 双语词表条目形态：静态串或（模板参数 → 串）工厂，两语言键集必须一致（i18n-parity 闸门）。 */
export type LocaleEntry = string | ((...args: never[]) => string);
export type LocaleTable = Record<CoreLocale, Record<string, LocaleEntry>>;

/** 域词表取值器工厂：`const t = pickTable(R);` → `t().planReject(name)` 按调用时 locale 分发。 */
export const pickTable = <T extends LocaleTable>(table: T): T[CoreLocale] => table[currentLocale()];
