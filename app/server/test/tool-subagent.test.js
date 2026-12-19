/**
 * subagent 单测：schema、参数校验、事件转发、返回值/ui 组装、render 与失败语义。
 *
 * core `runSubagent` 全部由 fake 注入：不调真实 LLM、不跑子循环；
 * 事件既用来验证 SSE 转发，也用来验证「core 返回值缺字段时从事件补全」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { AppError } from '../errors.js';
import { createRegistry } from '../services/chat/registry.js';
import { tool, renderSubagent, PRESETS } from '../services/chat/tools/subagent.js';

function fakeRun({ events = [], result } = {}) {
  const calls = [];
  const fn = async (opts) => {
    calls.push(opts);
    for (const ev of events) opts.onEvent(ev);
    return result === undefined
      ? {
          id: 'sub_1',
          text: '结论 A',
          usage: { inputTokens: 11, outputTokens: 7 },
          toolCalls: [{ name: 'lit_read', args: { assetId: 1 }, ok: true, ms: 9 }],
          ms: 42,
          preset: opts.preset,
        }
      : result;
  };
  return { fn, calls };
}

function makeCtx(runSubagent, extra = {}) {
  const events = [];
  return {
    events,
    ctx: {
      chatId: 1,
      signal: { aborted: false },
      deps: { subagent: { runSubagent } },
      emit(name, payload) {
        events.push({ name, payload });
      },
      ...extra,
    },
  };
}

test('schema：description/prompt 必填，preset 是三选一', () => {
  assert.equal(tool.name, 'subagent');
  const fn = tool.schema.function;
  assert.deepEqual(fn.parameters.required, ['description', 'prompt']);
  assert.deepEqual(fn.parameters.properties.preset.enum, PRESETS);
  assert.equal(fn.parameters.additionalProperties, false);
  assert.deepEqual(PRESETS, ['researcher', 'critic', 'summarizer']);
});

test('成功：返回值、ui 形状、传给 core 的参数与事件转发', async () => {
  const { fn, calls } = fakeRun();
  const { ctx, events } = makeCtx(fn);

  const value = await tool.execute(
    { description: '  核对 4.13 数值 ', prompt: ' 在 4.13 中找出 KV cache 命中率 ' },
    ctx,
  );

  // core 收到的参数：trim 后、默认 preset=researcher、附带 ctx/signal
  assert.equal(calls.length, 1);
  assert.equal(calls[0].description, '核对 4.13 数值');
  assert.equal(calls[0].prompt, '在 4.13 中找出 KV cache 命中率');
  assert.equal(calls[0].preset, 'researcher');
  assert.equal(calls[0].ctx, ctx);
  assert.equal(calls[0].signal, ctx.signal);
  assert.equal(typeof calls[0].onEvent, 'function');

  assert.equal(value.text, '结论 A');
  assert.equal(value.toolCallCount, 1);
  assert.deepEqual(value.toolCalls, [
    { name: 'lit_read', args: { assetId: 1 }, ok: true, ms: 9 },
  ]);
  assert.deepEqual(value.usage, { inputTokens: 11, outputTokens: 7 });
  assert.equal(value.ms, 42);
  assert.equal(value.preset, 'researcher');
  assert.equal(value.id, 'sub_1');
  assert.equal(value.status, 'ok');
  assert.equal(value.ok, true);

  assert.deepEqual(value.ui, {
    kind: 'subagent',
    id: 'sub_1',
    description: '核对 4.13 数值',
    preset: 'researcher',
    prompt: '在 4.13 中找出 KV cache 命中率',
    status: 'ok',
    ok: true,
    ms: 42,
    usage: { inputTokens: 11, outputTokens: 7 },
    toolCalls: [{ name: 'lit_read', args: { assetId: 1 }, ok: true, ms: 9 }],
    text: '结论 A',
    error: null,
  });

  // fake 没有 emit 事件 → 工具不应自己造事件
  assert.deepEqual(events, []);
});

test('事件转发：start/tool/end 都转成 ctx.emit("subagent", payload)', async () => {
  const payloads = [
    { phase: 'start', id: 's9', description: '对比', preset: 'critic', prompt: 'p' },
    { phase: 'tool', id: 's9', name: 'lit_search', args: { q: 'kv' }, ok: true, ms: 5 },
    { phase: 'end', id: 's9', ok: true, ms: 77, usage: { total: 3 }, toolCalls: [], text: '完' },
  ];
  const { fn } = fakeRun({ events: payloads, result: { text: '完' } });
  const { ctx, events } = makeCtx(fn);

  const value = await tool.execute({ description: '对比', prompt: 'p', preset: 'critic' }, ctx);

  assert.deepEqual(
    events.map((e) => e.name),
    ['subagent', 'subagent', 'subagent'],
  );
  assert.deepEqual(
    events.map((e) => e.payload),
    payloads,
  );
  // core 返回值缺 id/ms/usage，工具从 end 事件补全
  assert.equal(value.id, 's9');
  assert.equal(value.ms, 77);
  assert.deepEqual(value.usage, { total: 3 });
  assert.equal(value.text, '完');
  assert.equal(value.preset, 'critic');
});

test('参数校验：description 空/过长、prompt 空、preset 非法', async () => {
  const { fn } = fakeRun();
  const { ctx } = makeCtx(fn);

  await assert.rejects(tool.execute({ prompt: 'p' }, ctx), /缺少 description/);
  await assert.rejects(tool.execute({ description: '   ', prompt: 'p' }, ctx), /缺少 description/);
  await assert.rejects(
    tool.execute({ description: 'x'.repeat(61), prompt: 'p' }, ctx),
    /description 太长/,
  );
  await assert.rejects(tool.execute({ description: 'd' }, ctx), /缺少 prompt/);
  await assert.rejects(tool.execute({ description: 'd', prompt: 'p', preset: 'coder' }, ctx), /preset 不合法/);
});

test('失败语义：core 返回 ok:false/error 时工具抛错', async () => {
  const failed = fakeRun({ result: { ok: false, error: '预算超了' } });
  await assert.rejects(
    tool.execute({ description: 'd', prompt: 'p' }, makeCtx(failed.fn).ctx),
    /子代理执行失败：预算超了/,
  );

  const partial = fakeRun({ result: { text: '', error: '半路失败' } });
  await assert.rejects(
    tool.execute({ description: 'd', prompt: 'p' }, makeCtx(partial.fn).ctx),
    /子代理执行失败：半路失败/,
  );

  const empty = fakeRun({ result: null });
  await assert.rejects(
    tool.execute({ description: 'd', prompt: 'p' }, makeCtx(empty.fn).ctx),
    /子代理没有返回结果/,
  );
});

test('失败语义：core 抛 AppError 保留原文，其它异常包成 E_UPSTREAM', async () => {
  const appErr = async () => {
    throw new AppError('E_BAD_REQUEST', '提示词过长');
  };
  await assert.rejects(
    tool.execute({ description: 'd', prompt: 'p' }, makeCtx(appErr).ctx),
    (e) => {
      assert.equal(e.code, 'E_BAD_REQUEST');
      assert.equal(e.message, '提示词过长');
      return true;
    },
  );

  const boom = async () => {
    throw new Error('boom');
  };
  await assert.rejects(
    tool.execute({ description: 'd', prompt: 'p' }, makeCtx(boom).ctx),
    /子代理执行失败：boom/,
  );
});

test('core 依赖缺 runSubagent 时报可读错误', async () => {
  const ctx = { deps: { subagent: {} }, emit() {} };
  await assert.rejects(tool.execute({ description: 'd', prompt: 'p' }, ctx), /runSubagent/);
});

test('render：[subagent: 标题] status · ms · n tool calls + 文本', () => {
  assert.equal(
    renderSubagent(
      {},
      { description: '核对数值', status: 'ok', ms: 123, toolCalls: [{}, {}], text: '结论' },
    ),
    '[subagent: 核对数值] ok · 123ms · 2 tool calls\n结论',
  );
  assert.equal(
    renderSubagent({}, { description: '失败', status: 'error', ms: 0, toolCalls: [], text: '' }),
    '[subagent: 失败] error · 0ms · 0 tool calls\n',
  );
});

test('registry 集成：execute→render 走通，text 与 ui 一致', async () => {
  const { fn } = fakeRun();
  const reg = createRegistry([tool], { maxCalls: 2 });
  const res = await reg.run('subagent', { description: '核对', prompt: '查 4.13' }, makeCtx(fn).ctx);

  assert.equal(res.ok, true);
  assert.equal(res.text, '[subagent: 核对] ok · 42ms · 1 tool calls\n结论 A');
  assert.equal(res.value.ui.kind, 'subagent');
  assert.equal(res.value.ui.ok, true);
});
