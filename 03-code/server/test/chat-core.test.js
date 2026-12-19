/**
 * 内核（子代理 A）单测：全部不碰网络与真实模型。
 *   message-index / compaction / skills / todo-store / session-search / subagent / workflow / pipeline
 *
 * 约定：每个文件由 node --test 在独立进程里跑，所以可以在 import config 之前改 env。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlit-core-'));
process.env.AGENTLIT_DB = path.join(tmp, 'app.db');
process.env.AGENTLIT_DOWNLOAD_DIR = path.join(tmp, 'pdfs');

const { loadConfig, ensureDirs, applyDbSettings } = await import('../config.js');
const db = await import('../db.js');
const { migrate } = await import('../migrate.js');
const messageIndex = await import('../services/chat/message-index.js');
const compaction = await import('../services/chat/compaction.js');
const skills = await import('../services/chat/skills.js');
const todoStore = await import('../services/chat/todo-store.js');
const sessionSearch = await import('../services/chat/session-search.js');
const { runSubagent } = await import('../services/chat/subagent.js');
const { runWorkflow, validateWorkflowMeta, createWorkflowSandbox } = await import('../services/chat/workflow.js');
const session = await import('../services/chat/session.js');
const pipeline = await import('../services/chat/pipeline.js');

loadConfig();
ensureDirs();
db.openDb(process.env.AGENTLIT_DB);
migrate();
applyDbSettings(db.all);

const now = Date.now();
const workId = Number(
  db.run(
    `INSERT INTO works(no, section_no, section, authors, title, venue, type, note, origin, fields_locked, retired, created_at, updated_at)
     VALUES('9.01', 9, '9 内核测试', '张三', '内核测试文献', '测试期刊', '期刊', '', 'import', '[]', 0, ?, ?)`,
    [now, now],
  ).lastInsertRowid,
);

let chatSeq = 0;
function makeChat(title = '') {
  chatSeq += 1;
  return Number(
    db.run(
      `INSERT INTO chats(work_id, asset_id, title, provider, model, archived, summary, summary_upto, created_at, updated_at)
       VALUES(?, NULL, ?, 'mock', 'mock-v1', 0, '', 0, ?, ?)`,
      [workId, title || `c${chatSeq}`, now, now],
    ).lastInsertRowid,
  );
}

function addMsg(chatId, role, content) {
  return Number(
    db.run(
      `INSERT INTO messages(chat_id, role, content, citations, context_meta, provider, model, truncated, created_at)
       VALUES(?,?,?,'[]','{}','mock','mock-v1',0,?)`,
      [chatId, role, content, now],
    ).lastInsertRowid,
  );
}

function getChat(chatId) {
  return db.get('SELECT * FROM chats WHERE id = ?', [chatId]);
}

/* ───────────────────────── message-index ───────────────────────── */

test('message-index：重建、单条增删、按会话清理，行数与 content 非空行一致', () => {
  const chatId = makeChat('索引');
  const m1 = addMsg(chatId, 'user', 'alpha cache optimization');
  const m2 = addMsg(chatId, 'assistant', 'beta gamma answer');
  addMsg(chatId, 'user', ''); // 空内容不建索引

  const stats = messageIndex.rebuildMessageIndex();
  assert.equal(stats.expected, 2);
  assert.equal(stats.indexed, 2);
  assert.equal(messageIndex.messageIndexCount(), 2);

  const hit = db.all(`SELECT rowid AS id FROM messages_fts WHERE messages_fts MATCH 'alpha'`, []);
  assert.equal(hit.length, 1);
  assert.equal(Number(hit[0].id), m1);

  const m4 = addMsg(chatId, 'user', 'delta epsilon');
  assert.equal(messageIndex.indexMessage(m4, 'delta epsilon'), true);
  assert.equal(messageIndex.messageIndexCount(), 3);
  assert.equal(db.all(`SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'delta'`, []).length, 1);

  assert.equal(messageIndex.deleteMessageIndex(m4), true);
  assert.equal(messageIndex.messageIndexCount(), 2);

  messageIndex.deleteChatMessageIndex(chatId);
  assert.equal(messageIndex.messageIndexCount(), 0);
  // 会话内其它表不受影响
  assert.equal(db.get('SELECT count(*) AS n FROM messages WHERE chat_id = ?', [chatId]).n, 4);

  // 空内容 / 非法 id 不抛
  assert.equal(messageIndex.indexMessage(null, 'x'), false);
  assert.equal(messageIndex.indexMessage(m2, ''), false);
});

test('session：写消息即建索引，deleteChat 连带清索引', () => {
  const chatId = makeChat('会话索引');
  const chat = getChat(chatId);
  const before = messageIndex.messageIndexCount();

  const uid = session.insertUserMessage(chat, 'epsilon 唯一词');
  const aid = session.insertAssistantMessage(chat, { content: 'zeta 回答词', citations: [], latencyMs: 1 });
  assert.equal(messageIndex.messageIndexCount(), before + 2);
  assert.equal(db.all(`SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'epsilon'`, []).length, 1);
  assert.equal(Number(uid) > 0 && Number(aid) > 0, true);

  session.deleteChat(chatId);
  assert.equal(db.get('SELECT count(*) AS n FROM chats WHERE id = ?', [chatId]).n, 0);
  assert.equal(messageIndex.messageIndexCount(), before);
});

test('session.compactToolCalls：details 超过 16KB 只留摘要', () => {
  assert.equal(session.MAX_TOOL_DETAIL_CHARS, 16000);
  const small = [{ name: 'todo_write', details: { kind: 'todo', todos: [] } }];
  assert.deepEqual(session.compactToolCalls(small), small);
  assert.deepEqual(session.compactToolCalls(null), []);

  const big = [{ name: 'workflow', details: { kind: 'workflow', payload: 'x'.repeat(20000) } }];
  const out = session.compactToolCalls(big);
  assert.equal(out.length, 1);
  assert.equal(out[0].details.truncated, true);
  assert.equal(out[0].details.kind, 'workflow');
  assert.equal(out[0].details.chars > 16000, true);
  assert.equal(JSON.stringify(out).length < 16000, true);
});

/* ───────────────────────── compaction ───────────────────────── */

test('compaction：estimateChars / selectCompactable / prompt 八节 / normalizeSummary', () => {
  assert.equal(
    compaction.estimateChars([{ content: '1234' }, { content: [{ type: 'text', text: '12' }, { type: 'image' }] }]),
    4 + 2 + 256,
  );

  const rows = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, role: i % 2 ? 'assistant' : 'user', content: 'x' }));
  assert.deepEqual(
    compaction.selectCompactable(rows, { keepTurns: 4 }).map((r) => r.id),
    [1, 2, 3, 4],
  );
  assert.deepEqual(
    compaction.selectCompactable(rows, { keepTurns: 4, summaryUpto: 2 }).map((r) => r.id),
    [3, 4],
  );
  assert.deepEqual(compaction.selectCompactable(rows.slice(0, 8), { keepTurns: 4 }), []);

  const prompt = compaction.buildCompactionPrompt({ previousSummary: '旧摘要', transcript: '#1 user: 你好' });
  assert.equal(prompt.length, 2);
  assert.equal(prompt[0].role, 'system');
  for (const title of compaction.SUMMARY_SECTIONS) assert.match(prompt[0].content, new RegExp(title));
  assert.match(prompt[1].content, /旧摘要/);
  assert.match(prompt[1].content, /你好/);

  const summary = compaction.normalizeSummary('```markdown\n# 摘要\n\n\n正文\n```', { maxChars: 20 });
  assert.equal(summary.includes('```'), false);
  assert.equal(summary.length <= 20, true);
});

test('compaction.maybeCompact：force 走 stub 模型并落库；length 失败不覆盖旧摘要；无摘要时 digest 兜底', async () => {
  const chatA = makeChat('压缩A');
  for (let i = 0; i < 12; i += 1) addMsg(chatA, i % 2 ? 'assistant' : 'user', `第${i}条消息，内容足够长`.repeat(3));
  const idsA = db.all('SELECT id FROM messages WHERE chat_id = ? ORDER BY id ASC', [chatA]).map((r) => r.id);

  const calls = [];
  const ok = await compaction.maybeCompact({
    chatId: chatA,
    force: true,
    model: 'stub-model',
    chatFn: async (p) => {
      calls.push(p);
      return { text: '## Primary Request and Intent\n用户要压缩', usage: { promptTokens: 5, completionTokens: 6 }, finishReason: 'stop' };
    },
  });
  assert.equal(ok.compacted, true);
  assert.equal(ok.upto, idsA[3]);
  assert.match(ok.summary, /Primary Request and Intent/);
  assert.equal(ok.model, 'stub-model');
  assert.equal(calls[0].temperature, 0.2);
  assert.equal(calls[0].maxTokens, 1200);
  const rowA = getChat(chatA);
  assert.match(rowA.summary, /Primary Request/);
  assert.equal(rowA.summary_upto, idsA[3]);

  // 低于阈值：非 force 不调模型（未压过的会话，仍有可压候选）
  const chatE = makeChat('压缩E');
  for (let i = 0; i < 12; i += 1) addMsg(chatE, i % 2 ? 'assistant' : 'user', `E${i} 内容`.repeat(10));
  let called = false;
  const below = await compaction.maybeCompact({ chatId: chatE, chatFn: async () => { called = true; } });
  assert.equal(below.compacted, false);
  assert.equal(below.reason, 'below_threshold');
  assert.equal(called, false);

  // finish_reason=length → 失败，且既有摘要不被覆盖
  const chatB = makeChat('压缩B');
  for (let i = 0; i < 12; i += 1) addMsg(chatB, i % 2 ? 'assistant' : 'user', `B${i}`.repeat(20));
  db.run(`UPDATE chats SET summary = '既有摘要', summary_upto = 0 WHERE id = ?`, [chatB]);
  const truncated = await compaction.maybeCompact({
    chatId: chatB,
    force: true,
    chatFn: async () => ({ text: '半截', finishReason: 'length', usage: {} }),
  });
  assert.equal(truncated.compacted, false);
  assert.match(truncated.error, /截断|length/);
  assert.equal(getChat(chatB).summary, '既有摘要');

  // 无摘要 + 模型抛错 → digest 兜底（≤400，不抛）
  const chatC = makeChat('压缩C');
  for (let i = 0; i < 12; i += 1) addMsg(chatC, i % 2 ? 'assistant' : 'user', `C${i}`.repeat(20));
  const failed = await compaction.maybeCompact({
    chatId: chatC,
    force: true,
    chatFn: async () => {
      throw new Error('boom');
    },
  });
  assert.equal(failed.compacted, false);
  assert.equal(failed.fallback, true);
  const summaryC = getChat(chatC).summary;
  assert.equal(summaryC.length > 0 && summaryC.length <= 400, true);
  assert.match(summaryC, /问：|答：/);

  // 没有候选消息
  const chatD = makeChat('压缩D');
  addMsg(chatD, 'user', '只有一条');
  const none = await compaction.maybeCompact({ chatId: chatD, force: true });
  assert.equal(none.compacted, false);
  assert.equal(none.reason, 'nothing_to_compact');
});

/* ───────────────────────── skills ───────────────────────── */

test('skills：frontmatter 解析、目录扫描、读取与 catalog 形状', () => {
  const parsed = skills.parseSkillSource('---\nname: demo-skill\ndescription: "一个演示技能"\n---\n# 正文\n细节');
  assert.equal(parsed.hasFrontmatter, true);
  assert.equal(parsed.meta.name, 'demo-skill');
  assert.equal(parsed.meta.description, '一个演示技能');
  assert.match(parsed.body, /# 正文/);

  const list = skills.listSkills();
  assert.equal(Array.isArray(list), true);
  const names = list.map((s) => s.name);
  assert.deepEqual(names, [...names].sort());
  for (const s of list) {
    assert.match(s.name, skills.SKILL_NAME_RE);
    assert.equal(s.description.length > 0 && s.description.length <= skills.MAX_DESCRIPTION_CHARS, true);
    assert.equal(s.content.length > 0, true);
  }

  if (names.length) {
    const one = skills.getSkill(names[0]);
    assert.equal(one.name, names[0]);
    assert.equal(one.content.length > 0, true);
    const catalog = skills.buildSkillCatalog();
    assert.match(catalog, /## 可用技能/);
    assert.match(catalog, new RegExp(names[0]));
  }
  assert.equal(skills.getSkill('NO-SUCH-SKILL'), null);
  assert.equal(skills.getSkill('../etc/passwd'), null);
  assert.equal(skills.skillSection([]), '');
});

/* ───────────────────────── todo-store ───────────────────────── */

test('todo-store：规整与校验、allowParallel、diff、readTodo 回读、writeTodo 不落表', () => {
  const { todos, counts } = todoStore.normalizeTodos([
    { content: ' A ', status: 'completed' },
    { content: 'B', status: 'in_progress' },
    { content: 'C' },
  ]);
  assert.deepEqual(todos, [
    { content: 'A', status: 'completed' },
    { content: 'B', status: 'in_progress' },
    { content: 'C', status: 'pending' },
  ]);
  assert.deepEqual(counts, { pending: 1, in_progress: 1, completed: 1, total: 3 });

  assert.throws(() => todoStore.normalizeTodos('x'), /数组/);
  assert.throws(() => todoStore.normalizeTodos([{ content: 'A' }, { content: 'A' }]), /重复/);
  assert.throws(() => todoStore.normalizeTodos([{ content: '' }]), /不能为空/);
  assert.throws(() => todoStore.normalizeTodos([{ content: 'A', status: 'done' }]), /status/);
  assert.throws(
    () => todoStore.normalizeTodos([{ content: 'A', status: 'in_progress' }, { content: 'B', status: 'in_progress' }]),
    /in_progress/,
  );
  const parallel = todoStore.normalizeTodos(
    [{ content: 'A', status: 'in_progress' }, { content: 'B', status: 'in_progress' }],
    { allowParallel: true },
  );
  assert.equal(parallel.counts.in_progress, 2);
  assert.throws(() => todoStore.normalizeTodos(Array.from({ length: 3 }, (_, i) => ({ content: `t${i}` })), { maxItems: 2 }), /最多 2 项/);

  assert.deepEqual(todoStore.diffTodos(
    [{ content: 'A', status: 'pending' }, { content: 'B', status: 'pending' }, { content: 'C', status: 'pending' }],
    [{ content: 'A', status: 'completed' }, { content: 'C', status: 'pending' }, { content: 'D', status: 'pending' }],
  ), { added: ['D'], updated: ['A'], removed: ['B'], moved: ['C'] });
  assert.deepEqual(todoStore.diffTodos(undefined, []), { added: [], updated: [], removed: [], moved: [] });

  const chatId = makeChat('todo');
  assert.deepEqual(todoStore.readTodo(chatId), []);
  const calls = JSON.stringify([
    {
      id: 'call_1',
      name: 'todo_write',
      args: { todos: [] },
      ok: true,
      ms: 3,
      chars: 10,
      details: { kind: 'todo', todos: [{ content: '写提纲', status: 'in_progress' }, { content: '查证据', status: 'pending' }] },
    },
  ]);
  db.run(
    `INSERT INTO messages(chat_id, role, content, citations, context_meta, provider, model, truncated, tool_calls, created_at)
     VALUES(?, 'assistant', 'todo', '[]', '{}', 'mock', 'mock-v1', 0, ?, ?)`,
    [chatId, calls, now],
  );
  assert.deepEqual(todoStore.readTodo(chatId), [
    { content: '写提纲', status: 'in_progress' },
    { content: '查证据', status: 'pending' },
  ]);
  assert.deepEqual(todoStore.readTodo('bad'), []);

  const written = todoStore.writeTodo(chatId, [{ content: 'X', status: 'pending' }]);
  assert.equal(written.persisted, false);
  assert.equal(written.counts.total, 1);
});

/* ───────────────────────── session-search ───────────────────────── */

test('session-search：跨会话命中、scope 过滤、snippet 与 render', () => {
  const chatE = makeChat('KV 讨论');
  messageIndex.indexMessage(addMsg(chatE, 'user', '我们把 kv cache optimization 的结论记一下：分层缓存有效。'), '我们把 kv cache optimization 的结论记一下：分层缓存有效。');
  messageIndex.indexMessage(addMsg(chatE, 'assistant', '同意，kv cache 分层后显存下降。'), '同意，kv cache 分层后显存下降。');
  const chatF = makeChat('另一会话');
  messageIndex.indexMessage(addMsg(chatF, 'user', 'kv cache 在另一篇文献里也有讨论。'), 'kv cache 在另一篇文献里也有讨论。');

  const all = sessionSearch.searchSessions({ query: 'kv cache' });
  assert.equal(all.degraded, false);
  assert.equal(all.total >= 2, true);
  assert.equal(all.results.length >= 2, true);
  for (const r of all.results) {
    assert.match(r.snippet, /kv cache/i);
    assert.equal(typeof r.chatId, 'number');
  }
  const chatIds = all.results.map((r) => r.chatId);
  assert.equal(new Set(chatIds).size, chatIds.length, '同一会话只留最强一条');

  const scoped = sessionSearch.searchSessions({ query: 'kv cache', scope: 'chat', chatId: chatF });
  assert.equal(scoped.results.length, 1);
  assert.equal(scoped.results[0].chatId, chatF);

  const byWork = sessionSearch.searchSessions({ query: 'kv cache', scope: 'work', workNo: '9.01' });
  assert.equal(byWork.results.length >= 2, true);

  assert.throws(() => sessionSearch.searchSessions({ query: '' }), /query/);
  assert.throws(() => sessionSearch.searchSessions({ query: 'x'.repeat(201) }), /200/);
  assert.throws(() => sessionSearch.searchSessions({ query: 'x', scope: 'nope' }), /scope/);
  assert.throws(() => sessionSearch.searchSessions({ query: 'x', scope: 'chat' }), /chatId/);

  const rendered = sessionSearch.formatSessionSearch(scoped);
  assert.match(rendered, /^Session search results \(1\):/);
  assert.match(rendered, /Session \d+ — /);
  assert.match(rendered, /Best match: message \d+ \| user \| /);
  assert.match(rendered, /Snippet: /);
  assert.equal(sessionSearch.formatSessionSearch({ results: [] }), 'No prior session matches found.');

  const long = `${'前'.repeat(80)}NEEDLE${'后'.repeat(80)}`;
  const snip = sessionSearch.makeSnippet(long, 'needle', { maxChars: 240 });
  assert.match(snip, /NEEDLE/);
  assert.equal(snip.startsWith('…'), true);
});

/* ───────────────────────── subagent ───────────────────────── */

test('subagent：独立消息列表、只读工具白名单、start/tool/end 事件、stub loop', async () => {
  const events = [];
  const captured = {};
  const deps = {
    buildTools(names) {
      captured.names = names;
      return { tools: names.map((n) => ({ name: n })), unknown: [] };
    },
    createRegistry(tools, opts) {
      captured.maxCalls = opts.maxCalls;
      return { names: () => tools.map((t) => t.name) };
    },
    async runToolLoop(p) {
      captured.loop = p;
      p.onToolResult({ id: 'call_1', name: 'lit_read', args: { pageNo: 1 }, ok: true, ms: 7 });
      return { text: '结论：分层缓存有效 [p1#2]', usage: { promptTokens: 11, completionTokens: 22 }, toolCalls: [{ name: 'lit_read' }] };
    },
  };
  const r = await runSubagent({
    description: '查证据',
    prompt: '找出 KV cache 分层的原文证据',
    preset: 'researcher',
    ctx: {
      work: { title: '内核测试文献', authors: '张三' },
      summary: '父会话摘要',
      provider: 'mock',
      model: 'mock-v1',
      chatId: 42,
      emit: () => true,
    },
    onEvent: (e) => events.push(e),
    deps,
  });

  assert.equal(r.preset, 'researcher');
  assert.match(r.text, /p1#2/);
  assert.deepEqual(r.usage, { promptTokens: 11, completionTokens: 22 });
  assert.deepEqual(events.map((e) => e.phase), ['start', 'tool', 'end']);
  assert.equal(events[1].name, 'lit_read');
  assert.equal(events[2].ok, true);

  // 工具白名单：只读三件套（+ session_search），绝不含递归工具
  assert.deepEqual(captured.names.slice(0, 3), ['lit_search', 'lit_read', 'lit_translation']);
  for (const banned of ['subagent', 'workflow', 'todo_write', 'lit_update_note', 'lit_page_image']) {
    assert.equal(captured.names.includes(banned), false, `禁止递归/越权工具：${banned}`);
  }
  assert.equal(captured.maxCalls, 4);

  const loop = captured.loop;
  assert.equal(loop.messages.length, 2);
  assert.equal(loop.messages[1].role, 'user');
  assert.match(loop.messages[0].content, /【文献元数据】/);
  assert.match(loop.messages[0].content, /父会话摘要/);
  assert.equal(loop.maxRounds, 3);
  assert.equal(loop.maxTokens, 1400);
  assert.equal(loop.temperature, 0.2);
  assert.equal(loop.toolCtx.selection, null);
  // 子循环必须能拿到主会话上下文：session_search scope=chat 依赖 chatId，emit 供工具推 SSE
  assert.equal(loop.toolCtx.chatId, 42);
  assert.equal(typeof loop.toolCtx.emit, 'function');

  // preset=critic 会改 system
  const critic = await runSubagent({
    prompt: '审查这条论断',
    preset: 'critic',
    deps: { ...deps, async runToolLoop(p) { captured.criticSystem = p.messages[0].content; return { text: 'ok', usage: {} }; } },
  });
  assert.equal(critic.preset, 'critic');
  assert.match(captured.criticSystem, /证据审查/);

  await assert.rejects(() => runSubagent({ prompt: '   ', deps }), /prompt/);

  const ctl = new AbortController();
  ctl.abort();
  await assert.rejects(() => runSubagent({ prompt: 'x', signal: ctl.signal, deps }), (e) => e.code === 'E_CANCELED');
});

/* ───────────────────────── workflow ───────────────────────── */

test('workflow：validateWorkflowMeta 归一化、vm 沙箱隔离、agent/pipeline/parallel 语义', async () => {
  const meta = validateWorkflowMeta({ name: '测试流', description: 'd', phases: ['收集', '收集', '写作'] });
  assert.equal(meta.name, '测试流');
  assert.deepEqual(meta.phases.map((p) => p.title), ['收集', '写作']);
  assert.throws(() => validateWorkflowMeta({}), /name/);
  assert.throws(() => validateWorkflowMeta({ name: 'x', phases: ['x'.repeat(121)] }), /阶段标题/);

  const events = [];
  const state = { runId: 'wf_test', agentsStarted: 0, agents: [], logs: [], phases: meta.phases.slice(), phaseTitle: null, ctx: {} };
  const sandbox = createWorkflowSandbox({
    meta,
    args: { topic: 'kv' },
    onEvent: (e) => events.push(e),
    state,
    limits: { maxAgents: 1 },
    signal: new AbortController().signal,
    async runAgent(p) {
      return { text: `echo:${p.prompt}:${p.ctx ? 'ctx' : 'noctx'}`, usage: {}, toolCalls: [], ms: 1, id: 'a1' };
    },
  });
  assert.deepEqual(Object.keys(sandbox).sort(), ['agent', 'args', 'log', 'parallel', 'phase', 'pipeline']);
  assert.equal(sandbox.process, undefined);
  assert.equal(sandbox.require, undefined);
  assert.deepEqual(sandbox.args, { topic: 'kv' });

  assert.equal(await sandbox.agent('one'), 'echo:one:ctx');
  await assert.rejects(() => sandbox.agent('two'), (e) => e.code === 'E_WORKFLOW_LIMIT');

  assert.deepEqual(await sandbox.pipeline([1, 2, 3], (prev, item) => item * 2), [2, 4, 6]);
  assert.deepEqual(await sandbox.pipeline([1, 2], () => { throw new Error('bad'); }), [null, null]);
  assert.deepEqual(await sandbox.parallel([async () => 1, async () => { throw new Error('x'); }]), [1, null]);
  sandbox.phase('写作');
  sandbox.log('hello');
  assert.equal(events.some((e) => e.phase === 'agent-start'), true);
  assert.equal(events.some((e) => e.phase === 'agent-end'), true);
  assert.equal(events.some((e) => e.phase === 'log' && e.message === 'hello'), true);
});

test('workflow.runWorkflow：脚本返回值、schema 校验失败返回 null、预算与语法错误', async () => {
  const events = [];
  const meta = { name: '检索流', description: '并行检索', phases: ['检索'] };
  const r = await runWorkflow({
    script: `
      const a = await agent('任务一');
      phase('检索');
      const list = await pipeline([1, 2], (prev, item) => item + 1);
      const par = await parallel([async () => 'x', async () => { throw new Error('boom'); }]);
      log('done');
      return { a, list, par };
    `,
    meta,
    deps: { async runAgent() { return { text: '子结果', usage: { promptTokens: 1 }, toolCalls: [], ms: 2, id: 'a' }; } },
    onEvent: (e) => events.push(e),
  });
  assert.equal(r.name, '检索流');
  assert.equal(['completed', 'end'].includes(r.stopReason), true);
  assert.deepEqual(r.value, { a: '子结果', list: [2, 3], par: ['x', null] });
  assert.equal(r.agentsStarted, 1);
  assert.equal(events[0].phase, 'run-start');
  assert.equal(events.at(-1).phase, 'run-end');
  assert.equal(events.at(-1).ok, true);

  const badSchema = await runWorkflow({
    script: `return await agent('q', { schema: { type: 'object', required: ['x'], properties: { x: { type: 'number' } } } });`,
    meta: { name: 'schema' },
    deps: { async runAgent() { return { text: '不是 JSON', usage: {}, toolCalls: [], ms: 1 }; } },
  });
  assert.equal(badSchema.value, null);

  const goodSchema = await runWorkflow({
    script: `return await agent('q', { schema: { type: 'object', required: ['x'], properties: { x: { type: 'number' } } } });`,
    meta: { name: 'schema-ok' },
    deps: { async runAgent() { return { text: '```json\n{"x": 7}\n```', usage: {}, toolCalls: [], ms: 1 }; } },
  });
  assert.deepEqual(goodSchema.value, { x: 7 });

  await assert.rejects(
    () => runWorkflow({ script: 'return 1', meta: { name: 'x'.repeat(20001) } }),
    (e) => e.code === 'E_BAD_REQUEST',
  );
  await assert.rejects(
    () => runWorkflow({ script: 'x'.repeat(20001), meta: { name: 'too-long' } }),
    (e) => e.code === 'E_WORKFLOW_LIMIT',
  );
  await assert.rejects(
    () => runWorkflow({ script: 'return (', meta: { name: 'syntax' } }),
    (e) => e.code === 'E_BAD_REQUEST' && /语法/.test(e.message),
  );
});

/* ───────────────────────── pipeline 集成 ───────────────────────── */

test('pipeline：/技能名 解析；summary + skill catalog 注入 system', () => {
  assert.deepEqual(pipeline.parseSlashSkill('/literature-review 帮我做综述'), {
    name: 'literature-review',
    rest: '帮我做综述',
  });
  assert.deepEqual(pipeline.parseSlashSkill('/paper-deep-read'), { name: 'paper-deep-read', rest: '' });
  assert.equal(pipeline.parseSlashSkill('/Bad-Name x'), null);
  assert.equal(pipeline.parseSlashSkill('普通消息 /skill'), null);

  const built = pipeline.buildToolMessages({
    work: { title: '内核测试文献', authors: '张三', year: 2024, venue: '测试期刊', note: '' },
    history: [],
    content: '继续',
    summary: 'S'.repeat(3000),
    summaryMaxChars: 1600,
    skillCatalog: '## 可用技能\n- literature-review: 综述',
    compactionEnabled: true,
  });
  const system = built.messages[0].content;
  assert.match(system, /【更早对话摘要】/);
  assert.match(system, /## 技能（skill）/);
  assert.match(system, /## 更早对话摘要/);
  assert.equal((system.match(/S/g) || []).length <= 1600, true);
  assert.equal(built.messages.at(-1).role, 'user');

  const plain = pipeline.buildToolMessages({ work: { title: 'T' }, history: [], content: 'hi' });
  assert.equal(plain.messages[0].content.includes('【更早对话摘要】'), false);
  assert.equal(plain.messages[0].content.includes('## 技能（skill）'), false);
});
