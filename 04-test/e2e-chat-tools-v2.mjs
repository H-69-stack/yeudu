/**
 * E2E：在隔离的 17317 实例上跑通 tools 引擎的新工具与 SSE/历史回放。
 *
 * 前置：
 *   node 04-test/llm-stub.mjs                 # 18080
 *   node 04-test/start-test-server.mjs        # 17317（临时 DB）
 *
 * 用法：node 04-test/e2e-chat-tools-v2.mjs
 */
const BASE = process.env.TEST_BASE || 'http://127.0.0.1:17317';

let passed = 0;
let failed = 0;

function ok(name, cond, detail = '') {
  if (cond) {
    passed += 1;
    console.log(`PASS ${name}`);
  } else {
    failed += 1;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function api(path, opts = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...opts,
    headers: {
      Accept: 'application/json',
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.headers || {}),
    },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`${opts.method || 'GET'} ${path} HTTP ${res.status}: ${text.slice(0, 500)}`);
  }
  return res.json();
}

async function firstWorkNo() {
  const list = await api('/api/works?limit=1');
  const first = (list.works || list.items || list)[0];
  return first.workNo || first.work_no || first.no;
}

async function createChat(workNo, title) {
  const c = await api('/api/chats', {
    method: 'POST',
    body: JSON.stringify({ workNo, title }),
  });
  return { ...c, id: c.chatId ?? c.id };
}

/** 读取 SSE，保留 event: 行作为 type；这是服务端事件契约的一部分。 */
async function send(chatId, content) {
  const res = await fetch(`${BASE}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ content }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`send HTTP ${res.status}: ${text.slice(0, 500)}`);
  }
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('text/event-stream')) {
    const text = await res.text();
    throw new Error(`send 未返回 SSE：${ct} ${text.slice(0, 300)}`);
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const events = [];

  const consume = (block) => {
    const lines = block.split('\n');
    const eventLine = lines.find((l) => l.startsWith('event:'));
    const type = eventLine ? eventLine.slice(6).trim() : '';
    const data = lines
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
      .join('\n');
    if (!data || data === '[DONE]') return;
    try {
      const obj = JSON.parse(data);
      events.push(type && !obj.type ? { type, ...obj } : obj);
    } catch {
      events.push({ type: type || '__raw', data });
    }
  };

  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx = buf.indexOf('\n\n');
    while (idx >= 0) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      if (block.trim()) consume(block);
      idx = buf.indexOf('\n\n');
    }
  }
  if (buf.trim()) consume(buf);
  return events;
}

function find(events, type) {
  return events.find((e) => e.type === type);
}

function count(events, type) {
  return events.filter((e) => e.type === type).length;
}

async function history(chatId) {
  const r = await api(`/api/chats/${chatId}/messages`);
  return Array.isArray(r) ? r : r.messages || [];
}

async function scenario(name, content) {
  const workNo = await firstWorkNo();
  const chat = await createChat(workNo, `[stub-test] ${name} ${Date.now()}`);
  const events = await send(chat.id, `[scenario:${name}] ${content}`);
  return { chat, events };
}

function assistantOf(msgs) {
  return [...msgs].reverse().find((m) => m.role === 'assistant');
}

async function main() {
  ok('health', (await api('/api/health')).ok !== false);

  // 1) todo
  {
    const { chat, events } = await scenario('todo', '帮我把这轮任务列成清单');
    const todo = find(events, 'todo');
    const done = find(events, 'done');
    const tr = events.find((e) => e.type === 'tool_result' && e.name === 'todo_write');
    ok('todo 事件', Boolean(todo) && Array.isArray(todo.todos) && todo.todos.length === 3, JSON.stringify(todo?.counts || null));
    ok('todo details', tr?.details?.kind === 'todo');
    ok('todo done', Boolean(done) && done.messageId > 0);
    ok('todo SSE 顺序', count(events, 'tool') >= 1 && count(events, 'tool_result') >= 1);
    const msgs = await history(chat.id);
    const tc = (assistantOf(msgs)?.toolCalls || []).find((x) => x.name === 'todo_write');
    ok('todo 历史回放 details', tc?.details?.kind === 'todo');
  }

  // 2) subagent
  {
    const { chat, events } = await scenario('subagent', '让子代理读 4.13 的方法');
    const starts = events.filter((e) => e.type === 'subagent' && e.phase === 'start');
    const ends = events.filter((e) => e.type === 'subagent' && e.phase === 'end');
    ok('subagent start', starts.length >= 1, JSON.stringify(starts[0] || null));
    ok('subagent end', ends.length >= 1 && ends[0].ok === true, JSON.stringify(ends[0]?.ms || null));
    ok('subagent done', Boolean(find(events, 'done')));
    const msgs = await history(chat.id);
    ok(
      'subagent 历史 details',
      (assistantOf(msgs)?.toolCalls || []).some((x) => x.name === 'subagent' && x.details?.kind === 'subagent'),
    );
  }

  // 3) workflow
  {
    const { chat, events } = await scenario('workflow', '对比 4.13 与 4.14 的方法');
    const runStart = events.filter((e) => e.type === 'workflow' && e.phase === 'run-start');
    const agentStarts = events.filter((e) => e.type === 'workflow' && e.phase === 'agent-start');
    const runEnd = events.filter((e) => e.type === 'workflow' && e.phase === 'run-end');
    ok('workflow run-start', runStart.length >= 1);
    ok('workflow agents', agentStarts.length >= 2, `agentStarts=${agentStarts.length}`);
    ok('workflow run-end', runEnd.length >= 1);
    ok('workflow done', Boolean(find(events, 'done')));
    const msgs = await history(chat.id);
    const tc = (assistantOf(msgs)?.toolCalls || []).find((x) => x.name === 'workflow');
    ok(
      'workflow 历史 details',
      tc?.details?.kind === 'workflow' && Array.isArray(tc.details.agents) && tc.details.agents.length >= 2,
      JSON.stringify(tc?.details?.agents?.length ?? null),
    );
  }

  // 4) session_search
  {
    const { chat, events } = await scenario('session_search', 'KV cache 分块');
    const tr = events.find((e) => e.type === 'tool_result' && e.name === 'session_search');
    ok(
      'session_search tool_result details',
      tr?.details?.kind === 'session_search' && Array.isArray(tr.details.results) && tr.details.results.length >= 1,
      JSON.stringify(tr?.details?.total ?? null),
    );
    ok('session_search done', Boolean(find(events, 'done')));
    const msgs = await history(chat.id);
    ok(
      'session_search 历史 details',
      (assistantOf(msgs)?.toolCalls || []).some((x) => x.name === 'session_search' && x.details?.kind === 'session_search'),
    );
  }

  // 5) multitool：todo_write → lit_search → 文本
  {
    const { events } = await scenario('multitool', '先列清单，再检索 KV cache');
    const results = events.filter((e) => e.type === 'tool_result');
    ok('multitool 至少两次工具结果', results.length >= 2, `toolResults=${results.length}`);
    ok('multitool done', Boolean(find(events, 'done')));
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error('E2E fatal:', e);
  process.exitCode = 1;
});
