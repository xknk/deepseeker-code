/**
 * Sentry Agent Tracing 集成契约测试（2026-12 挑战赛集成）。
 *
 * 钉死「默认关闭 = 零行为变化」：不设 DEEPSEEKER_CODE_SENTRY_DSN 时——
 *  1. agentTracingEnabled() 为 false，且仅认非空 DSN（空白串视同关闭）；
 *  2. withAgentTraceScope 纯透传（handle 为 undefined，fn 返回值原样带回）；
 *  3. withToolTraceSpan 纯透传（meta 对象原样传给 fn，fn 内置位对调用方可见）；
 *  4. captureAgentError 静默不抛（模块未加载路径）。
 * 启用路径（真实 DSN）需要外网 + 真实项目，不进 CI——由手动真机验收覆盖（挑战赛 demo 会话）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentTracingEnabled, withAgentTraceScope, withToolTraceSpan, captureAgentError, toolSpanAttributes } from '@/observability/sentryTrace.ts';

test('agentTracingEnabled: no DSN / blank DSN => false', () => {
    const prev = process.env.DEEPSEEKER_CODE_SENTRY_DSN;
    try {
        delete process.env.DEEPSEEKER_CODE_SENTRY_DSN;
        assert.equal(agentTracingEnabled(), false);
        process.env.DEEPSEEKER_CODE_SENTRY_DSN = '   ';
        assert.equal(agentTracingEnabled(), false);
        process.env.DEEPSEEKER_CODE_SENTRY_DSN = 'https://k@example.ingest.sentry.io/1';
        assert.equal(agentTracingEnabled(), true);
    } finally {
        if (prev === undefined) delete process.env.DEEPSEEKER_CODE_SENTRY_DSN;
        else process.env.DEEPSEEKER_CODE_SENTRY_DSN = prev;
    }
});

test('withAgentTraceScope: disabled => pass-through, handle undefined', async () => {
    const prev = process.env.DEEPSEEKER_CODE_SENTRY_DSN;
    delete process.env.DEEPSEEKER_CODE_SENTRY_DSN;
    try {
        let seenHandle: unknown = 'unset';
        const ret = await withAgentTraceScope('sess-1', async (handle) => {
            seenHandle = handle;
            return 42;
        });
        assert.equal(ret, 42);
        assert.equal(seenHandle, undefined);
    } finally {
        if (prev !== undefined) process.env.DEEPSEEKER_CODE_SENTRY_DSN = prev;
    }
});

test('withToolTraceSpan: disabled => meta object flows to fn and back', async () => {
    const prev = process.env.DEEPSEEKER_CODE_SENTRY_DSN;
    delete process.env.DEEPSEEKER_CODE_SENTRY_DSN;
    try {
        const metaOut: { ok?: boolean; errorCategory?: string } = {};
        await withToolTraceSpan('read_file', { path: 'a.ts' }, 'call_1', async (meta) => {
            assert.equal(typeof meta, 'object');
            meta.ok = false;
            meta.errorCategory = 'runtime';
            Object.assign(metaOut, meta);
        });
        assert.deepEqual(metaOut, { ok: false, errorCategory: 'runtime' });
    } finally {
        if (prev !== undefined) process.env.DEEPSEEKER_CODE_SENTRY_DSN = prev;
    }
});

test('captureAgentError: disabled => silent no-throw', () => {
    const prev = process.env.DEEPSEEKER_CODE_SENTRY_DSN;
    delete process.env.DEEPSEEKER_CODE_SENTRY_DSN;
    try {
        assert.doesNotThrow(() => captureAgentError(new Error('boom'), { stage: 'llm', round: 3 }));
    } finally {
        if (prev !== undefined) process.env.DEEPSEEKER_CODE_SENTRY_DSN = prev;
    }
});

// ★ gen_ai.tool.input 内容开关门控（2026-12-15 评估修复守门）：工具入参即会话内容（write_file 的
//   文件正文 / edit_file 的 old_str·new_str / memory_save 的 body）——DISABLE_CONTENT=1 时不得进
//   span 属性（修前全模块唯一未过闸的内容型属性，「一键关内容」承诺被击穿）。两态直测。
test('toolSpanAttributes: DISABLE_CONTENT=1 => tool.input absent; unset => present (capped)', () => {
    const prevContent = process.env.DEEPSEEKER_CODE_SENTRY_DISABLE_CONTENT;
    try {
        const sensitiveArgs = { path: 'a.ts', content: 'CLIENT PROPRIETARY CODE'.repeat(600) }; // >8K 触发截断
        // 关态：只剩计量/元数据属性，内容型 tool.input 不在
        process.env.DEEPSEEKER_CODE_SENTRY_DISABLE_CONTENT = '1';
        const offAttrs = toolSpanAttributes('write_file', sensitiveArgs, 'call_9');
        assert.equal('gen_ai.tool.input' in offAttrs, false);
        assert.equal(offAttrs['gen_ai.tool.name'], 'write_file');
        assert.equal(offAttrs['agent.tool.call_id'], 'call_9');
        // 开态（缺省）：tool.input 在，且超长截断守恒（capText 打尾标）
        delete process.env.DEEPSEEKER_CODE_SENTRY_DISABLE_CONTENT;
        const onAttrs = toolSpanAttributes('write_file', sensitiveArgs, 'call_9');
        const input = onAttrs['gen_ai.tool.input'];
        assert.equal(typeof input, 'string');
        assert.ok((input as string).length < sensitiveArgs.content.length);
        assert.match(input as string, /\[capped \d+\]$/);
        // 关态顺带不执行序列化：循环引用入参在关态不抛（开态仍会抛——生产入参来自 LLM JSON，无环）
        process.env.DEEPSEEKER_CODE_SENTRY_DISABLE_CONTENT = '1';
        const cyclic: any = {}; cyclic.self = cyclic;
        assert.doesNotThrow(() => toolSpanAttributes('write_file', cyclic, 'call_x'));
    } finally {
        if (prevContent === undefined) delete process.env.DEEPSEEKER_CODE_SENTRY_DISABLE_CONTENT;
        else process.env.DEEPSEEKER_CODE_SENTRY_DISABLE_CONTENT = prevContent;
    }
});
