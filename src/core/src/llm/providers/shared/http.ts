/**
 * @file llm/providers/shared/http.ts
 * @description 厂商共享 HTTP 层（自 deepseek/client.ts 抽取，2026-12-18 智谱接入方案 §3.2）：
 *  LLM 请求专用 dispatcher + fetch 包装 + 测试桩口。
 *
 *  ★ 桩口单点收拢（硬约束）：__setLlmFetchForTest 的 override 存放在本模块的唯一变量上，
 *    deepseek 与 zhipu 两家 client 都经 llmFetch 包装出站——桩注入一次即同时生效两家。
 *    若各家自持 override 变量，zhipu 单测漏注桩就会打真网（付费 API）。deepseek 原路径
 *    client.ts re-export 本模块导出（既有测试 `import { __setLlmFetchForTest } from ".../deepseek/client.ts"`
 *    的绑定不变）。
 */
import { EnvHttpProxyAgent, fetch as undiciFetch, type Dispatcher } from "undici";

/**
 * LLM 请求专用 dispatcher（根治「切代理必挂 agent」，2026-12-14）。
 *
 * ★ 为什么必须显式传：VSCode 扩展宿主进程启动时会把 undici 的【全局 dispatcher】替换成
 *   @vscode/proxy-agent 包装的 ProxyAgent（跟随 Windows 系统代理）——堆栈见
 *   microsoft/vscode#276454：`new ProxyAgent(...) ← @vscode/proxy-agent/out/index.js ← extensionHostProcess.js`。
 *   本 agent 的 LLM 请求正跑在该进程里，于是**隐式走 127.0.0.1:7897**。用户一关代理，
 *   端口即刻不可达，请求 11~18ms 就 ECONNREFUSED（比 DNS 失败还快，包根本没出本机），
 *   长任务整轮死掉。显式带 dispatcher 调 undici fetch 可完全绕开那次全局替换
 *   （已实测：全局 dispatcher 指向死代理时，显式 Agent 仍能直连成功）。
 *   ★ Claude Code 不受影响正是因为它不依赖该全局 dispatcher，此处对齐。
 *
 * ★ 为何用 EnvHttpProxyAgent 而非裸 Agent：既绕开 VSCode 的隐式注入，又保留
 *   「显式设了 HTTP_PROXY/HTTPS_PROXY 环境变量就走代理」的用户意图（含 NO_PROXY 旁路）。
 *   国内直连 api.deepseek.com 可达（实测 0.2~0.4s），无环境变量即直连。
 *   需要强制走代理时：设 HTTPS_PROXY 环境变量后重启会话即可。
 */
let _llmDispatcher: Dispatcher | undefined;
export const getLlmDispatcher = (): Dispatcher => (_llmDispatcher ??= new EnvHttpProxyAgent());

/** 包一层只为注入 dispatcher：openai SDK 的 fetch 选项是标准的 (input, init) => Response。
 *  ★ 断言里必须经 unknown：undici 的 Response 与 lib.dom 的 Response 在 Symbol.dispose 等
 *    细节上类型不完全互通（与 web.ts 里 ReadableStream 泛型冲突同源），直接断言会 TS2352。 */
const defaultLlmFetch = (input: any, init?: any) =>
    undiciFetch(input, { ...init, dispatcher: getLlmDispatcher() });

/**
 * 测试专用：注入出站 fetch 桩（生产代码不得调用）。
 *
 * ★ 为何需要这个口子：SDK 只认构造时传入的 `fetch`，一旦它被硬编成 undici 版本，
 *   仓库里普遍采用的「先替换 globalThis.fetch 再 import client」式桩全部失效——
 *   reasoning-strip / retry-unify / vision-capability 三组用例曾因此真的把请求发向
 *   网络（并隔着「连接类 2 分钟重试预算」硬等，致全量测试从 75s 飙到撞 300s 超时）。
 *   保留注入口后：生产走自带 dispatcher 的 undici fetch（绕开 VSCode 全局代理注入），
 *   测试仍可精确接管出站请求。
 * ★ 智谱接入（2026-12-18）：本桩口升为 shared 单点——deepseek/zhipu 两家 client 的
 *   fetch 包装都从这里走，桩注入一次即同时生效两家。
 */
let _fetchOverride: typeof globalThis.fetch | undefined;
export const __setLlmFetchForTest = (f?: typeof globalThis.fetch): void => {
    _fetchOverride = f;
};

export const llmFetch = ((input: any, init?: any) =>
    (_fetchOverride ?? defaultLlmFetch)(input, init)) as unknown as typeof globalThis.fetch;
