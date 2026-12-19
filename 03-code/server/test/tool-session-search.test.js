/**
 * session_search 单测：schema、query/scope/limit 校验、scope 上下文要求、
 * core 调用参数透传、结果归一化、render 文本、value.ui 形状。
 *
 * core `searchSessions` 用 fake 注入：不连数据库、不跑 FTS。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../config.js';
import { createRegistry } from '../services/chat/registry.js';
import {
  tool,
  formatSessionSearch,
  SCOPES,
} from '../services/chat/tools/session-search.js';

function fakeSearch(result) {
  const calls = [];
  return {
    calls,
    async searchSessions(opts) {
      calls.push(opts);
      return result;
    },
  };
}

function makeCtx(searchSessions, extra = {}) {
  const events = [];
  return {
    events,
    ctx: {
      chatId: 5,
      workNo: 2,
      deps: { sessionSearch: { searchSessions } },
      emit(name, payload) {
        events.push({ name, payload });
      },
      ...extra,
    },
  };
}

const RESULT = {
  query: 'KV cache',
  scope: 'all',
  total: 1,
  degraded: false,
  results: [
    {
      chatId: 5,
      title: '旧会话标题',
      workNo: 2,
      workTitle: '4.13',
      messageId: 9,
      role: 'assistant',
      createdAt: '2026-01-02T03:04:05.000Z',
      snippet: 'KV cache 命中率',
      score: -1.2,
    },
  ],
};

test('schema：query 必填、scope 三选一、limit 是数字', () => {
  assert.equal(tool.name, 'session_search');
  const fn = tool.schema.function;
  assert.deepEqual(fn.parameters.required, ['query']);
  assert.deepEqual(fn.parameters.properties.scope.enum, SCOPES);
  assert.equal(fn.parameters.properties.limit.type, 'number');
  assert.equal(fn.parameters.additionalProperties, false);
});

test('成功：query trim、limit 默认取 config、ui/render 与 core 参数透传', async () => {
  const core = fakeSearch(RESULT);
  const { ctx, events } = makeCtx(core.searchSessions);

  const value = await tool.execute({ query: '  KV cache  ', scope: 'all' }, ctx);

  const cfg = config.chat.sessionSearch || {};
  assert.equal(core.calls.length, 1);
  assert.deepEqual(core.calls[0], {
    query: 'KV cache',
    scope: 'all',
    chatId: 5,
    workNo: 2,
    limit: Number.isFinite(Number(cfg.limit)) ? Number(cfg.limit) : 8,
    includeArchived: cfg.includeArchived === true,
  });

  assert.equal(value.query, 'KV cache');
  assert.equal(value.scope, 'all');
  assert.equal(value.total, 1);
  assert.equal(value.degraded, false);
  assert.deepEqual(value.results, RESULT.results);
  assert.deepEqual(value.ui, {
    kind: 'session_search',
    query: 'KV cache',
    scope: 'all',
    total: 1,
    degraded: false,
    results: RESULT.results,
  });
  assert.deepEqual(events, [], 'session_search 只返回数据，工具自身不发事件');

  assert.equal(
    formatSessionSearch(value),
    [
      'Session search results (1):',
      '1. Session 5 — 旧会话标题',
      'Created: 2026-01-02T03:04:05.000Z',
      'Best match: message 9 | assistant | 2026-01-02T03:04:05.000Z',
      'Snippet: KV cache 命中率',
    ].join('\n'),
  );
});

test('scope=chat/work 的上下文校验', async () => {
  const core = fakeSearch({ total: 0, degraded: false, results: [] });

  await assert.rejects(
    tool.execute({ query: 'kv', scope: 'chat' }, makeCtx(core.searchSessions, { chatId: null }).ctx),
    /没有会话上下文/,
  );
  await assert.rejects(
    tool.execute({ query: 'kv', scope: 'work' }, makeCtx(core.searchSessions, { workNo: null }).ctx),
    /没有文献上下文/,
  );

  const chatCtx = makeCtx(core.searchSessions).ctx;
  await tool.execute({ query: 'kv', scope: 'chat' }, chatCtx);
  assert.equal(core.calls.at(-1).scope, 'chat');
  assert.equal(core.calls.at(-1).chatId, 5);

  const workCtx = makeCtx(core.searchSessions).ctx;
  await tool.execute({ query: 'kv', scope: 'work' }, workCtx);
  assert.equal(core.calls.at(-1).scope, 'work');
  assert.equal(core.calls.at(-1).workNo, 2);
});

test('参数校验：空 query/超长/非法 scope/非法 limit', async () => {
  const core = fakeSearch({ total: 0, degraded: false, results: [] });
  const { ctx } = makeCtx(core.searchSessions);

  await assert.rejects(tool.execute({}, ctx), /缺少 query/);
  await assert.rejects(tool.execute({ query: '   ' }, ctx), /缺少 query/);
  await assert.rejects(tool.execute({ query: 'x'.repeat(201) }, ctx), /query 太长/);
  await assert.rejects(tool.execute({ query: 'kv', scope: 'recent' }, ctx), /scope 不合法/);
  await assert.rejects(tool.execute({ query: 'kv', limit: 0 }, ctx), /limit 必须在 1–20/);
  await assert.rejects(tool.execute({ query: 'kv', limit: 21 }, ctx), /limit 必须在 1–20/);
  await assert.rejects(tool.execute({ query: 'kv', limit: 'x' }, ctx), /limit 必须在 1–20/);
});

test('结果归一化：缺字段补空、snippet 单行化并截断、score 非数→null', async () => {
  const max = Number.isFinite(Number(config.chat.sessionSearch?.maxSnippetChars))
    ? Number(config.chat.sessionSearch.maxSnippetChars)
    : 240;
  const core = fakeSearch({
    total: 3,
    degraded: true,
    results: [
      { messageId: 1 },
      { chatId: 2, title: null, snippet: 'a\n\nb\tc', score: 'oops' },
      { chatId: 3, title: 'T', snippet: 'x'.repeat(max + 50), score: 0.5 },
    ],
  });
  const { ctx } = makeCtx(core.searchSessions);

  const value = await tool.execute({ query: 'kv', limit: 20 }, ctx);

  assert.equal(value.total, 3);
  assert.equal(value.degraded, true);
  const [miss, messy, long] = value.results;
  assert.equal(miss.chatId, undefined);
  assert.equal(miss.title, '');
  assert.equal(miss.workTitle, '');
  assert.equal(miss.role, '');
  assert.equal(miss.createdAt, '');
  assert.equal(miss.snippet, '');
  assert.equal(miss.score, null);
  assert.equal(messy.snippet, 'a b c');
  assert.equal(messy.score, null);
  assert.equal(long.snippet.length, max);
  assert.equal(long.score, 0.5);
});

test('core 返回空/形状不对时抛可读错误', async () => {
  await assert.rejects(
    tool.execute({ query: 'kv' }, makeCtx(fakeSearch(null).searchSessions).ctx),
    /没有返回结果/,
  );
});

test('core 依赖缺 searchSessions 时报可读错误', async () => {
  const ctx = { deps: { sessionSearch: {} }, emit() {} };
  await assert.rejects(tool.execute({ query: 'kv' }, ctx), /searchSessions/);
});

test('render：无结果固定文案；多条结果严格 4 行/条', () => {
  assert.equal(formatSessionSearch({ results: [] }), 'No prior session matches found.');
  assert.equal(formatSessionSearch(undefined), 'No prior session matches found.');

  const text = formatSessionSearch({
    results: [
      { chatId: 1, title: 'A', createdAt: 't1', messageId: 11, role: 'user', snippet: 's1' },
      { chatId: 2, title: 'B', createdAt: 't2', messageId: 22, role: 'assistant', snippet: 's2' },
    ],
  });
  assert.equal(
    text,
    [
      'Session search results (2):',
      '1. Session 1 — A',
      'Created: t1',
      'Best match: message 11 | user | t1',
      'Snippet: s1',
      '2. Session 2 — B',
      'Created: t2',
      'Best match: message 22 | assistant | t2',
      'Snippet: s2',
    ].join('\n'),
  );
});

test('registry 集成：text 为搜索结果格式，value.ui.kind=session_search', async () => {
  const core = fakeSearch(RESULT);
  const reg = createRegistry([tool], { maxCalls: 2 });
  const res = await reg.run('session_search', { query: 'KV cache' }, makeCtx(core.searchSessions).ctx);

  assert.equal(res.ok, true);
  assert.match(res.text, /^Session search results \(1\):/);
  assert.equal(res.value.ui.kind, 'session_search');
});
