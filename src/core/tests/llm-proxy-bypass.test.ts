/**
 * @file tests/llm-proxy-bypass.test.ts
 * @description 根治守门（2026-12-14）：LLM 请求必须绕开 VSCode 扩展宿主注入的全局 ProxyAgent。
 *
 * 生产实证：VSCode 启动时把 undici 全局 dispatcher 换成 @vscode/proxy-agent 包装的 ProxyAgent
 * （跟随 Windows 系统代理，堆栈见 microsoft/vscode#276454）。本 agent 的 LLM 请求跑在该进程里
 * → 隐式走 127.0.0.1:7897；用户一关代理，端口即刻不可达，请求 11~18ms 就 ECONNREFUSED、
 * 长任务整轮死掉。修法：OpenAI client 显式带自有 dispatcher（EnvHttpProxyAgent），绕开全局替换。
 *
 * 本测试用【本地 HTTP server + 指向死端口的 ProxyAgent】精确复现该场景，不依赖外网：
 *   1. 全局 dispatcher 被换成死代理时，全局 fetch 必然失败（证明模拟有效）；
 *   2. 同一时刻 LLM 的 dispatcher 仍能直连成功（证明绕开生效）；
 *   3. OpenAI client 确实挂的是自定义 fetch，而非全局 fetch。
 * 沙盒：DEEPSEEKER_CODE_DATA_DIR 须在 import core 之前设置 → 全动态 import（仓库惯例）。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import http from "node:http";

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "dsc-proxy-bypass-"));
process.env.DEEPSEEKER_CODE_DATA_DIR = SANDBOX;
process.env.WORKSPACE_ROOT = SANDBOX;
process.env.DEEP_SEEK_API_KEY = "sk-test-dummy-not-used";
// 保证 EnvHttpProxyAgent 构造时读到的是「无代理配置」环境：真实用户若有 HTTPS_PROXY 属
// 显式意图（该 agent 会照用），但本测试断言的是「绕开 VSCode 注入」，故须清空干扰项。
for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"]) {
    delete process.env[k];
}

const { getLlmDispatcher, getModel } = await import("@/llm/providers/deepseek/client.ts");
const { setGlobalDispatcher, getGlobalDispatcher, ProxyAgent, fetch: undiciFetch } = await import("undici");

/** 必然拒绝连接的端口（1 号端口无监听且无权限绑定）。 */
const DEAD_PROXY = "http://127.0.0.1:1";

describe("LLM 请求绕开 VSCode 全局代理注入", () => {
    let server: http.Server;
    let port = 0;

    before(async () => {
        server = http.createServer((_req, res) => {
            res.writeHead(200, { "content-type": "text/plain" });
            res.end("ok");
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        port = (server.address() as any).port;
    });

    after(async () => {
        // ★ 必须手动销毁连接池，否则用例结束时 undici 的 keep-alive 套接字仍在事件循环里，
        //   子进程永不退出 → node --test 卡到超时（2026-12-14 实际踩坑：单个文件 3/3 通过，
        //   但全量跑从 75s 飙到 378s 且有 10 例挂掉）。同时强制断开所有活跃连接，
        //   否则 server.close() 也会等 keep-alive 自然结束。
        getLlmDispatcher().destroy?.();
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it("全局 dispatcher 被换成死代理时：全局 fetch 失败，LLM dispatcher 仍直连成功", async () => {
        const original = getGlobalDispatcher();
        setGlobalDispatcher(new ProxyAgent(DEAD_PROXY));
        try {
            // ① 模拟有效：全局 fetch 此刻必然被死代理拦死
            await assert.rejects(
                () => fetch(`http://127.0.0.1:${port}/`),
                "全局 fetch 应因死代理失败（否则本用例的模拟前提不成立）",
            );
            // ② 根治生效：LLM 自有 dispatcher 不受影响，正常直连
            const res = await undiciFetch(`http://127.0.0.1:${port}/`, { dispatcher: getLlmDispatcher() });
            assert.equal(res.status, 200);
            assert.equal(await res.text(), "ok");
        } finally {
            setGlobalDispatcher(original);
        }
    });

    it("OpenAI client 挂的是自定义 fetch（非全局 fetch）", () => {
        const clientFetch = (getModel() as any).fetch;
        assert.equal(typeof clientFetch, "function");
        assert.notEqual(clientFetch, globalThis.fetch, "client 必须使用自带 dispatcher 的 fetch");
    });

    it("dispatcher 是单例（复用连接池，不每次重建）", () => {
        assert.equal(getLlmDispatcher(), getLlmDispatcher());
    });
});
