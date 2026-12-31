/**
 * @file tests/zhipu-user-turn.test.ts
 * @description #30（2026-12-31 真机 bea19dd2）压缩后 400 根因修复守门：智谱端点要求 messages 至少含
 *  一条 user 角色。压缩把 user 消息折进摘要槽后，保留区只剩 assistant/tool 轮 → 零 user 请求被端点
 *  400/1214「messages 参数非法」拒（离线确定性矩阵实测：无 user 恒 400、同形态插 user 恒 200；
 *  runAgent 12-25 的「恢复重试一次/run」绷带在第二次压缩后耗尽 → 90 轮实现 run 即死）。
 *  钉 ensureUserTurn 纯函数：无 user 插入（system 块之后）、有 user 原样、全 system 追加末尾。
 *  真机 wire 矩阵由离线探针承担（compact400-bisect*.mjs，不入 CI）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ensureUserTurn } from "@/llm/providers/zhipu/stream.ts";
import { Msg } from "@/session/contextCore.ts";

const sys = (c: string): Msg => ({ role: "system", content: c } as Msg);
const user = (c: string): Msg => ({ role: "user", content: c } as Msg);
const asstTc = (): Msg => ({ role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } }] } as Msg);
const tool = (): Msg => ({ role: "tool", tool_call_id: "c1", content: "x" } as Msg);

describe("ensureUserTurn — 智谱 user 角色契约（#30）", () => {
    it("无 user（压缩后形态：sys+sys+assistant+tool）→ 在 system 块后插入一条 user", () => {
        const msgs = [sys("A"), sys("B"), asstTc(), tool()];
        const out = ensureUserTurn(msgs);
        assert.equal(out.length, 5);
        assert.equal(out[0].role, "system");
        assert.equal(out[1].role, "system");
        assert.equal(out[2].role, "user", "插入位=system 块之后、首个 assistant 之前");
        assert.equal(out[3].role, "assistant");
        assert.equal(out[4].role, "tool");
        // 原数组不被改写（纯函数）
        assert.equal(msgs.length, 4);
    });

    it("已有 user → 原样返回（含引用不变语义）", () => {
        const msgs = [sys("A"), user("任务"), asstTc(), tool()];
        const out = ensureUserTurn(msgs);
        assert.equal(out, msgs, "有 user 时零改动（同引用）");
    });

    it("全 system → 追加到末尾（无 assistant 可插位）", () => {
        const out = ensureUserTurn([sys("A"), sys("B")]);
        assert.equal(out.length, 3);
        assert.equal(out[2].role, "user");
    });

    it("空数组 → 插入一条 user（防端点最简非法形态）", () => {
        const out = ensureUserTurn([]);
        assert.equal(out.length, 1);
        assert.equal(out[0].role, "user");
    });

    it("user 在中间（正常轮形态）→ 零改动", () => {
        const msgs = [sys("A"), user("task"), asstTc(), tool(), user("继续")];
        assert.equal(ensureUserTurn(msgs), msgs);
    });
});
