/**
 * DSH 式对话 UI 的静态 / 纯函数测试（不引 jsdom、不起浏览器）。
 *
 * 覆盖：
 * 1. chat-cards.js 的纯数据转换（todo / subagent / workflow / session_search）；
 * 2. 前端契约：chat.js 的新 SSE 事件分支、历史回放、todo 栏重建；
 * 3. DOM 锚点：reader.html 的 #chatTodo 与 reader.css 的卡片样式选择器。
 *
 * 卡片工厂本身依赖 document，故意不在 Node 里调用；只断言导出存在。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  applySubagentEvent,
  applyWorkflowEvent,
  cardKindForTool,
  createCardForDetails,
  detailsKind,
  formatMs,
  genericToolCard,
  groupWorkflowAgents,
  mergeCardPatch,
  normalizeSessionSearchDetails,
  normalizeStatus,
  normalizeSubagentDetails,
  normalizeTodoCounts,
  normalizeTodoDetails,
  normalizeTodoDiff,
  normalizeWorkflowDetails,
  parseDetails,
  placeholderCard,
  previewText,
  renderSubagentMeta,
  renderTodoSummary,
  renderWorkflowMeta,
  sessionSearchCard,
  skillCard,
  statusClass,
  subagentCard,
  todoCard,
  workflowCard,
} from '../../web/assets/chat-cards.js';

const readWeb = (name) => readFileSync(new URL(`../../web/${name}`, import.meta.url), 'utf8');
const chatJs = readWeb('assets/chat.js');
const cardsJs = readWeb('assets/chat-cards.js');
const readerHtml = readWeb('reader.html');
const readerCss = readWeb('assets/reader.css');

/* ── todo ─────────────────────────────────────────────────── */

test('renderTodoSummary: 进行中项进入卡头摘要', () => {
  const d = {
    todos: [
      { content: '读 4.13 的 method', status: 'in_progress' },
      { content: '写复现', status: 'pending' },
    ],
    counts: { total: 2, completed: 0 },
  };
  assert.equal(renderTodoSummary(d), '0/2 已完成 · 进行中：读 4.13 的 method');
});

test('renderTodoSummary: 全部完成 / 空清单', () => {
  assert.equal(renderTodoSummary({
    todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'completed' }],
  }), '2/2 已完成');
  assert.equal(renderTodoSummary({ todos: [] }), '暂无任务');
});

test('renderTodoSummary: 明细截断时信任服务端 counts', () => {
  const d = normalizeTodoDetails({ todos: [], counts: { total: 5, completed: 2 } });
  assert.equal(d.counts.total, 5);
  assert.equal(d.counts.completed, 2);
  assert.equal(renderTodoSummary(d), '2/5 已完成 · 待办 3');
  assert.equal(renderTodoSummary({ todos: [], truncated: true }), '任务清单已更新（明细已截断）');
});

test('todo: counts / diff 兼容计数与数组两种形状', () => {
  assert.deepEqual(normalizeTodoCounts({ done: 1, active: 2 }), {
    pending: 0, in_progress: 2, completed: 1, total: 3,
  });
  assert.deepEqual(normalizeTodoDiff({ added: ['a', 'b'], removed: ['c'] }), {
    added: 2, updated: 0, removed: 1, moved: 0,
  });
  const d = normalizeTodoDetails({
    todos: [{ text: 'x', status: 'in-progress' }, 'y'],
    diff: { added: 1 },
  });
  assert.equal(d.todos[0].status, 'in_progress');
  assert.equal(d.todos[1].status, 'pending');
  assert.equal(d.diff.added, 1);
});

/* ── 状态与格式化 ─────────────────────────────────────────── */

test('normalizeStatus / statusClass: 别名与 CSS 类', () => {
  assert.equal(normalizeStatus('started'), 'running');
  assert.equal(normalizeStatus('fail', true), 'error');
  assert.equal(normalizeStatus(undefined, true), 'ok');
  assert.equal(normalizeStatus('cancelled'), 'canceled');
  assert.equal(statusClass('running'), 'run');
  assert.equal(statusClass('error'), 'fail');
  assert.equal(statusClass('ok'), 'ok');
  assert.equal(statusClass('weird'), 'idle');
});

test('formatMs: 毫秒 / 秒 / 十秒阈值', () => {
  assert.equal(formatMs(840), '840ms');
  assert.equal(formatMs(1200), '1.2s');
  assert.equal(formatMs(12000), '12s');
  assert.equal(formatMs(0), '');
});

test('parseDetails / detailsKind / mergeCardPatch: 字符串 details 容错', () => {
  assert.deepEqual(parseDetails('{"kind":"todo","todos":[]}'), { kind: 'todo', todos: [] });
  assert.equal(parseDetails('{bad json'), null);
  assert.equal(detailsKind(null), null);
  assert.equal(detailsKind({ kind: 'workflow' }), 'workflow');
  assert.deepEqual(mergeCardPatch({ ok: true, details: { kind: 'skill', name: 'pdf', chars: 9 } }), {
    ok: true, kind: 'skill', name: 'pdf', chars: 9,
  });
});

/* ── subagent ─────────────────────────────────────────────── */

test('subagent: start → tool → end 状态机', () => {
  let s = normalizeSubagentDetails({ id: 7, description: '找方法', preset: 'researcher' });
  assert.equal(s.status, 'running');
  s = applySubagentEvent(s, { phase: 'start', description: '找方法', prompt: '读 4.13' });
  s = applySubagentEvent(s, { phase: 'tool', name: 'lit_read', args: { no: 'W1' }, ok: true, ms: 120 });
  s = applySubagentEvent(s, {
    phase: 'end',
    ok: true,
    ms: 1200,
    usage: { prompt_tokens: 100, completion_tokens: 50 },
    text: '结论',
  });
  assert.equal(s.id, '7');
  assert.equal(s.status, 'ok');
  assert.equal(s.toolCalls.length, 1);
  assert.equal(s.toolCalls[0].name, 'lit_read');
  assert.equal(s.usage.total, 150);
  assert.match(renderSubagentMeta(s), /完成/);
  assert.match(renderSubagentMeta(s), /1.2s/);
  assert.match(renderSubagentMeta(s), /150 tokens/);
  assert.match(renderSubagentMeta(s), /1 tools/);
});

test('subagent: end 失败不被 undefined 字段清空', () => {
  const s = applySubagentEvent(
    { id: 'a1', status: 'running', ms: 900, text: '部分结果' },
    { phase: 'end', ok: false, error: '超时' },
  );
  assert.equal(s.status, 'error');
  assert.equal(s.ms, 900);
  assert.equal(s.text, '部分结果');
  assert.equal(s.error, '超时');
});

/* ── workflow ─────────────────────────────────────────────── */

test('workflow: run-start / phase / agent / log / run-end 聚合', () => {
  let w = { kind: 'workflow', name: '调研', phases: [] };
  w = applyWorkflowEvent(w, { phase: 'run-start', id: 'w1', name: '调研', phases: ['检索', '综合'] });
  w = applyWorkflowEvent(w, { phase: 'phase', title: '检索' });
  w = applyWorkflowEvent(w, { phase: 'agent-start', agentId: 'a1', description: '查文献', phase: '检索' });
  w = applyWorkflowEvent(w, { phase: 'agent-end', agentId: 'a1', ok: true, ms: 1200, preview: '找到 3 篇' });
  w = applyWorkflowEvent(w, { phase: 'log', message: '开始综合' });
  w = applyWorkflowEvent(w, { phase: 'run-end', ok: true, ms: 1200, agentsStarted: 1, valuePreview: 'done' });

  assert.equal(w.id, 'w1');
  assert.equal(w.status, 'ok');
  assert.equal(w.agents.length, 1);
  assert.equal(w.agents[0].status, 'ok');
  assert.equal(w.agents[0].preview, '找到 3 篇');
  assert.deepEqual(w.logs, [{ message: '开始综合' }]);
  assert.equal(w.valuePreview, 'done');
  assert.match(renderWorkflowMeta(w), /完成/);
  assert.match(renderWorkflowMeta(w), /1 agents/);
  assert.match(renderWorkflowMeta(w), /1.2s/);
});

test('workflow: 进入新阶段会收尾上一阶段，run-end 收尾所有进行中阶段', () => {
  let w = normalizeWorkflowDetails({ phases: ['检索', '综合'] });
  w = applyWorkflowEvent(w, { phase: 'run-start', phases: ['检索', '综合'] });
  w = applyWorkflowEvent(w, { phase: 'phase', title: '检索' });
  w = applyWorkflowEvent(w, { phase: 'phase', title: '综合' });
  assert.equal(w.phases.find((p) => p.title === '检索').status, 'ok');
  assert.equal(w.phases.find((p) => p.title === '综合').status, 'running');
  w = applyWorkflowEvent(w, { phase: 'run-end', ok: true, ms: 10 });
  assert.equal(w.phases.find((p) => p.title === '综合').status, 'ok');
});

test('workflow: groupWorkflowAgents 按 phase 分组，未声明阶段追加', () => {
  const w = normalizeWorkflowDetails({
    phases: [{ title: '检索', status: 'ok' }, '综合'],
    agents: [
      { agentId: 'a1', description: '查文献', phase: '检索', status: 'ok' },
      { agentId: 'a2', description: '写总结', phase: '综合', status: 'running' },
      { agentId: 'a3', description: '临时任务' },
    ],
  });
  const groups = groupWorkflowAgents(w);
  assert.deepEqual(groups.map((g) => g.title), ['检索', '综合', '未分阶段']);
  assert.deepEqual(groups.map((g) => g.agents.length), [1, 1, 1]);
  assert.equal(groups[0].agents[0].agentId, 'a1');
  assert.equal(groups[2].agents[0].agentId, 'a3');
});

/* ── session_search ───────────────────────────────────────── */

test('session_search: details 归一化与默认值', () => {
  const d = normalizeSessionSearchDetails({
    query: '复现',
    results: [{
      chatId: 12, title: '方法讨论', workNo: 'W42', workTitle: '论文 A',
      messageId: 88, role: 'assistant', createdAt: '2026-11-04T10:00:00Z', snippet: '先读 4.13', score: 0.8,
    }],
    degraded: true,
  });
  assert.equal(d.kind, 'session_search');
  assert.equal(d.query, '复现');
  assert.equal(d.total, 1);
  assert.equal(d.degraded, true);
  assert.equal(d.results[0].chatId, '12');
  assert.equal(d.results[0].workNo, 'W42');
  assert.equal(d.results[0].messageId, '88');
});

/* ── 分派与其它纯函数 ─────────────────────────────────────── */

test('cardKindForTool: 工具名 → 卡片类型；未知工具回落 generic', () => {
  assert.equal(cardKindForTool('todo_write'), 'todo');
  assert.equal(cardKindForTool('skill'), 'skill');
  assert.equal(cardKindForTool('subagent'), 'subagent');
  assert.equal(cardKindForTool('workflow'), 'workflow');
  assert.equal(cardKindForTool('session_search'), 'session_search');
  assert.equal(cardKindForTool('lit_read'), 'generic');
});

test('previewText: 字符串截断 / 对象 JSON / 空值', () => {
  assert.equal(previewText('abc'), 'abc');
  assert.equal(previewText({ a: 1 }), '{"a":1}');
  assert.equal(previewText(null), '');
  assert.equal(previewText('x'.repeat(12), 10), `${'x'.repeat(10)}…`);
});

/* ── 前端契约（静态断言） ─────────────────────────────────── */

test('chat-cards.js: 卡片工厂与纯函数均已导出', () => {
  for (const [name, fn] of Object.entries({
    todoCard, subagentCard, workflowCard, skillCard, sessionSearchCard,
    genericToolCard, placeholderCard, createCardForDetails, renderTodoSummary,
  })) {
    assert.equal(typeof fn, 'function', `${name} 应为函数`);
  }
  assert.match(cardsJs, /export function todoCard/);
  assert.match(cardsJs, /export function workflowCard/);
});

test('chat.js: 新 SSE 事件均有独立分支', () => {
  for (const ev of ['todo', 'skill', 'subagent', 'workflow', 'compaction']) {
    assert.ok(chatJs.includes(`ev === '${ev}'`), `缺少 ${ev} 事件分支`);
  }
  assert.match(chatJs, /this\.handleToolEvent\(/);
  assert.match(chatJs, /this\.handleToolResult\(/);
  assert.match(chatJs, /this\.handleTodo\(/);
  assert.match(chatJs, /this\.handleSubagent\(/);
  assert.match(chatJs, /this\.handleWorkflow\(/);
  assert.match(chatJs, /this\.handleCompaction\(/);
});

test('chat.js: tool_result 按 details 分派、历史回放、todo 栏重建', () => {
  assert.match(chatJs, /detailsKind\(payload\.details\)/);
  assert.match(chatJs, /createCardForDetails\(src\.details/);
  assert.match(chatJs, /restoreTodoBar\(out\.messages\)/);
  assert.match(chatJs, /getElementById\('chatTodo'\)/);
  assert.match(chatJs, /data-message-id/);
  assert.match(chatJs, /finalizeLiveCards\(/);
  assert.ok(!chatJs.includes('makeToolCard'), '旧的 makeToolCard 应已删除');
});

test('chat.js: 子代理内部工具事件与无 id 的 workflow 事件路由到活跃卡', () => {
  // 后端 subagent 'tool' 事件的 id 是内部工具调用 id，不是子代理 id；workflow 的
  // phase/agent-*/log/run-end 事件不带 run id。两者都必须复用当前活跃卡，否则会
  // 每次事件都新建一张卡。
  assert.match(chatJs, /this\._activeSubagent/);
  assert.match(chatJs, /this\._activeWorkflow/);
  assert.match(chatJs, /phase === 'tool'/);
  assert.match(chatJs, /phase !== 'run-start' && live\(this\._activeWorkflow\)/);
  assert.match(chatJs, /phase === 'end' \|\| !phase/);
});

test('chat.js: Ctrl+V 剪贴板文件走附件上传', () => {
  assert.match(chatJs, /addEventListener\('paste', \(e\) => this\.onPaste\(e\)\)/);
  assert.match(chatJs, /dt\.files/);
  assert.match(chatJs, /item\.getAsFile\(\)/);
  assert.match(chatJs, /this\.onFilesPicked\(named\)/);
  assert.match(chatJs, /e\.preventDefault\(\)/);
});

test('reader.html: #chatTodo 位于 toolbar 与消息区之间', () => {
  const toolbar = readerHtml.indexOf('class="chat-toolbar"');
  const todo = readerHtml.indexOf('id="chatTodo"');
  const msgs = readerHtml.indexOf('id="chatMsgs"');
  assert.ok(toolbar > 0 && todo > toolbar && msgs > todo, 'chatTodo 必须夹在 toolbar 与 chatMsgs 之间');
  assert.match(readerHtml, /<div id="chatTodo" class="chat-todo" hidden><\/div>/);
});

test('reader rail: 全屏会话导航的 DOM / JS / CSS 均在位', () => {
  assert.match(readerHtml, /id="chatRail"/);
  assert.match(readerHtml, /id="railChats"/);
  assert.match(chatJs, /renderRail\(/);
  assert.match(chatJs, /railChats/);
  assert.match(readerCss, /body\.chat-full\s+\.chat-drawer/);
});

test('reader.css: DSH 卡片 / todo 栏 / 跳转高亮样式齐全', () => {
  for (const sel of ['.dsh-card', '.dsh-card-head', '.dsh-dot.run', '.dsh-meta', '.todo-row', '.sub-tool', '.wf-phase', '.ss-row', '.chat-todo', '.compaction-note', '.msg-hit']) {
    assert.ok(readerCss.includes(sel), `缺少样式 ${sel}`);
  }
  assert.match(readerCss, /font-variant-numeric:\s*tabular-nums/);
});
