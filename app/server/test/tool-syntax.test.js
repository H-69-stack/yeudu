/**
 * 2026-11-10 事故（chat 8：DSML 泄漏、任务卡在 0/8）的回归测试。
 *
 * 覆盖四层修复：
 *   ① parseToolSyntax / stripToolSyntax：全角/半角、DSML/DSLM、外层 wrapper、裸 invoke、半截块；
 *   ② createToolSyntaxGate：正文以标记开头时按住、确认后丢弃，不让原始语法闪进 UI；
 *   ③ runToolLoop：收尾轮也带 tools；模型仍吐文本调用时解析后继续执行；正文不残留标记；
 *   ④ lit_read：no 传成页码（"1"）时回退当前文献并给出提示，真编号查不到仍报错。
 *
 * 约定同 chat-core.test.js：node --test 每个文件独立进程，import config 之前先改 env。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlit-toolsyntax-'));
process.env.AGENTLIT_DB = path.join(tmp, 'app.db');
process.env.AGENTLIT_DOWNLOAD_DIR = path.join(tmp, 'pdfs');

const { loadConfig, ensureDirs, applyDbSettings } = await import('../config.js');
const db = await import('../db.js');
const { migrate } = await import('../migrate.js');
const { parseToolSyntax, stripToolSyntax, createToolSyntaxGate } = await import(
  '../services/chat/tool-syntax.js'
);
const { runToolLoop } = await import('../services/chat/loop.js');
const { defineTool, createRegistry } = await import('../services/chat/registry.js');
const { tool: litRead } = await import('../services/chat/tools/lit-read.js');

loadConfig();
ensureDirs();
db.openDb(process.env.AGENTLIT_DB);
migrate();
applyDbSettings(db.all);

/** 现场原样（msg 156）：全角竖线 + 外层 calls + 前后正文 */
const FULL_WIDTH =
  '我先读一下原文。\n\n'
  + '<｜｜DSML｜｜ calls>\n'
  + '<｜｜DSML｜｜ invoke name="lit_read">\n'
  + '<｜｜DSML｜｜ parameter name="no" string="true">4.4</｜｜DSML｜｜ parameter>\n'
  + '<｜｜DSML｜｜ parameter name="from" string="false">3</｜｜DSML｜｜ parameter>\n'
  + '<｜｜DSML｜｜ parameter name="maxChars" string="false">9000</｜｜DSML｜｜ parameter>\n'
  + '</｜｜DSML｜｜ invoke>\n'
  + '</｜｜DSML｜｜ calls>';

/* ───────────────────── 解析 / 清理 ───────────────────── */

test('parseToolSyntax：全角标记 + 外层 calls + 前后正文，参数按 string 属性还原类型', () => {
  const parsed = parseToolSyntax(FULL_WIDTH);
  assert.ok(parsed, '应识别出调用');
  assert.equal(parsed.calls.length, 1);
  assert.equal(parsed.calls[0].name, 'lit_read');
  assert.deepEqual(parsed.calls[0].arguments, { no: '4.4', from: 3, maxChars: 9000 });
  assert.equal(parsed.cleanText, '我先读一下原文。');
});

test('parseToolSyntax：半角 + DSLM 变体 + 多个 invoke', () => {
  const text =
    '<||DSLM|| calls>\n'
    + '<||DSLM|| invoke name="lit_search"><||DSLM|| parameter name="q" string="true">kv cache</||DSLM|| parameter></||DSLM|| invoke>\n'
    + '<||DSLM|| invoke name="lit_read"><||DSLM|| parameter name="from" string="false">2</||DSLM|| parameter></||DSLM|| invoke>\n'
    + '</||DSLM|| calls>';
  const parsed = parseToolSyntax(text);
  assert.equal(parsed.calls.length, 2);
  assert.deepEqual(parsed.calls[0], { name: 'lit_search', arguments: { q: 'kv cache' } });
  assert.deepEqual(parsed.calls[1], { name: 'lit_read', arguments: { from: 2 } });
  assert.equal(parsed.cleanText, '');
});

test('parseToolSyntax：省略外层 wrapper 的裸 invoke 也能还原', () => {
  const text = '<|DSML| invoke name="todo_write"><|DSML| parameter name="items" string="false">[{"text":"读方法"}]</|DSML| parameter></|DSML| invoke>';
  const parsed = parseToolSyntax(text);
  assert.equal(parsed.calls.length, 1);
  assert.deepEqual(parsed.calls[0].arguments.items, [{ text: '读方法' }]);
});

test('parseToolSyntax：普通正文不误伤', () => {
  assert.equal(parseToolSyntax('这段讲的是键值缓存，与工具无关。'), null);
  assert.equal(parseToolSyntax(''), null);
});

test('stripToolSyntax：完整块、裸 invoke、被流式截断的半截块都能清掉', () => {
  assert.equal(stripToolSyntax(FULL_WIDTH), '我先读一下原文。');
  assert.equal(
    stripToolSyntax('<|DSML| invoke name="lit_read"><|DSML| parameter name="no" string="true">4.4</|DSML| parameter></|DSML| invoke>'),
    '',
  );
  const cut = '正文开头。\n<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="lit_read">\n<｜｜DSML｜｜ parameter name="no" string="true">4.4';
  assert.equal(stripToolSyntax(cut), '正文开头。');
  assert.equal(stripToolSyntax('正常段落，没有标记。'), '正常段落，没有标记。');
});

/* ───────────────────── 流式闸门 ───────────────────── */

test('gate：疑似标记先按住，确认是调用后 drop，不污染 UI', () => {
  const seen = [];
  const gate = createToolSyntaxGate((s) => seen.push(s));
  gate.push('正常回答');
  assert.equal(seen.join(''), '正常回答');

  gate.push('<｜｜DS');
  gate.push('ML｜｜ calls>\n<｜｜DSML｜｜ invoke name="lit_read">');
  assert.equal(seen.join(''), '正常回答', '按住期间不应输出');

  gate.drop();
  gate.push('后面的正文');
  assert.equal(seen.join(''), '正常回答', 'drop 之后本轮不再输出');
});

test('gate：只是以 < 开头的普通文本，判定后原样放行', () => {
  const seen = [];
  const gate = createToolSyntaxGate((s) => seen.push(s));
  gate.push('<');
  gate.push('b>粗体</b>');
  assert.equal(seen.join(''), '<b>粗体</b>');
});

/* ───────────────────── 工具循环 ───────────────────── */

test('runToolLoop：收尾轮也带 tools；正文吐 DSML 时解析执行，最终正文不含标记', async () => {
  let executed = 0;
  const echo = defineTool({
    name: 't_echo',
    description: '回显',
    parameters: { q: { type: 'string', required: true } },
    outputSchema: { type: 'object', properties: { q: { type: 'string' } } },
    execute: (args) => {
      executed += 1;
      return { q: args.q };
    },
    render: (_a, v) => `echo:${v.q}`,
  });
  const registry = createRegistry([echo]);
  const seen = [];
  const sent = [];

  const chatStream = async (opts) => {
    sent.push(opts);
    assert.ok(Array.isArray(opts.tools) && opts.tools.length === 1, '每一轮请求都必须带 tools');
    if (sent.length === 1) {
      const text = FULL_WIDTH
        .replace('lit_read', 't_echo')
        .replace('name="no" string="true">4.4', 'name="q" string="true">abc');
      opts.onDelta(text);
      return { text, toolCalls: [], promptTokens: 10, completionTokens: 5, latencyMs: 3 };
    }
    opts.onDelta('读到了 abc。');
    return { text: '读到了 abc。', toolCalls: [], promptTokens: 12, completionTokens: 6, latencyMs: 2 };
  };

  const res = await runToolLoop({
    provider: 'mock',
    model: 'mock',
    messages: [{ role: 'user', content: '读第 1 页' }],
    registry,
    chatStream,
    maxRounds: 3,
    graceRounds: 0,
    onDelta: (s) => seen.push(s),
  });

  assert.equal(executed, 1, '文本形态的调用应被执行');
  assert.equal(res.toolCalls.length, 1);
  assert.equal(res.toolCalls[0].ok, true);
  assert.ok(!seen.join('').includes('DSML'), '标记不能出现在 UI 流里');
  assert.match(seen.join(''), /读到了 abc。$/);
  assert.equal(res.text, '我先读一下原文。读到了 abc。');
  assert.ok(!res.text.includes('DSML'));
});

test('runToolLoop：finish_reason=length 透传给调用方（用于标注「被截断」）', async () => {
  const chatStream = async (opts) => {
    opts.onDelta('写了一半');
    return {
      text: '写了一半',
      toolCalls: [],
      promptTokens: 10,
      completionTokens: 8000,
      latencyMs: 5,
      finishReason: 'length',
    };
  };
  const res = await runToolLoop({
    provider: 'mock',
    model: 'mock',
    messages: [{ role: 'user', content: '写一篇长文' }],
    registry: createRegistry([]),
    chatStream,
    maxRounds: 2,
    graceRounds: 0,
    maxContinuations: 0,
    onDelta: () => {},
  });
  assert.equal(res.finishReason, 'length');
  assert.equal(res.truncated, true);
  assert.equal(res.text, '写了一半');
});

test('runToolLoop：被截断时自动续写，前后两段拼接、不再标截断', async () => {
  const calls = [];
  const chatStream = async (opts) => {
    calls.push(opts);
    if (calls.length === 1) {
      opts.onDelta('第一段');
      return { text: '第一段', toolCalls: [], promptTokens: 10, completionTokens: 5, latencyMs: 2, finishReason: 'length' };
    }
    opts.onDelta('第二段');
    return { text: '第二段', toolCalls: [], promptTokens: 20, completionTokens: 4, latencyMs: 2, finishReason: 'stop' };
  };
  const res = await runToolLoop({
    provider: 'mock',
    model: 'mock',
    messages: [{ role: 'user', content: '写一篇长文' }],
    registry: createRegistry([]),
    chatStream,
    maxRounds: 3,
    graceRounds: 0,
    maxContinuations: 2,
    onDelta: () => {},
  });
  assert.equal(calls.length, 2, '被截断后应再请求一次续写');
  assert.equal(res.text, '第一段第二段');
  assert.equal(res.finishReason, 'stop');
  assert.equal(res.continuations, 1);
  assert.ok(!res.truncated);
  const msgs = calls[1].messages;
  assert.equal(msgs.at(-2).role, 'assistant');
  assert.equal(msgs.at(-2).content, '第一段');
  assert.equal(msgs.at(-1).role, 'user');
  assert.match(msgs.at(-1).content, /接着写/);
});

test('runToolLoop：轮数用尽 → 收尾提示带 tools，最终把提示与上限说明交给用户', async () => {
  const tool = defineTool({
    name: 't_noop',
    description: '无操作',
    parameters: {},
    execute: () => ({}),
    render: () => 'ok',
  });
  const registry = createRegistry([tool]);
  const sent = [];
  const chatStream = async (opts) => {
    sent.push(opts);
    assert.ok(Array.isArray(opts.tools), '收尾轮也必须带 tools（根因修复）');
    const text = '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="t_noop">\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>';
    opts.onDelta(text);
    return { text, toolCalls: [], promptTokens: 1, completionTokens: 1, latencyMs: 1 };
  };

  const res = await runToolLoop({
    provider: 'mock',
    model: 'mock',
    messages: [{ role: 'user', content: '开始' }],
    registry,
    chatStream,
    maxRounds: 1,
    graceRounds: 1,
    onDelta: () => {},
  });

  assert.equal(sent.length, 2, '主循环 1 轮 + 收尾 1 轮');
  const wrapUp = sent[1].messages.at(-1);
  assert.equal(wrapUp.role, 'user');
  assert.match(wrapUp.content, /不要再调用任何工具|直接作答/);
  assert.match(res.text, /本轮工具调用已达上限/);
  assert.ok(!res.text.includes('DSML'));
  assert.equal(res.roundsExhausted, true);
});

/* ───────────────────── lit_read 回退 ───────────────────── */

test('lit_read：no 传成页码时回退当前文献并提示；真编号查不到仍报错', () => {
  const now = Date.now();
  const workId = Number(
    db.run(
      `INSERT INTO works(no, section_no, section, authors, title, venue, type, note, origin, fields_locked, retired, created_at, updated_at)
       VALUES('4.4', 4, '4 测试', '', '回退测试论文', '', '期刊', '', 'import', '[]', 0, ?, ?)`,
      [now, now],
    ).lastInsertRowid,
  );
  const assetId = Number(
    db.run(
      `INSERT INTO assets(work_id, kind, page_count, file_state, extract_status, extract_version, created_at, updated_at)
       VALUES(?, 'pdf', 5, 'present', 'ready', 1, ?, ?)`,
      [workId, now, now],
    ).lastInsertRowid,
  );
  db.run(
    `INSERT INTO segments(asset_id, page_no, ord, text, char_len, is_math, is_label, is_heading, extract_version)
     VALUES(?, 1, 0, '第一页第一段', 6, 0, 0, 0, 1)`,
    [assetId],
  );

  // 模型把「第 1-2 页」当成文献编号：回退到当前论文 4.4
  const v = litRead.execute({ no: '1', from: 1, to: 2 }, { workNo: '4.4' });
  assert.equal(v.no, '4.4');
  assert.match(v.note, /未找到编号 "1"/);
  assert.match(v.note, /不是页码/);
  assert.equal(v.segments.length, 1);
  assert.equal(v.segments[0].text, '第一页第一段');

  // 省略 no：直接读当前论文，不应有提示
  const cur = litRead.execute({}, { workNo: '4.4' });
  assert.equal(cur.no, '4.4');
  assert.equal(cur.note, null);

  // 真编号（形如 9.9）查不到：必须报错，不能悄悄换成当前文献
  assert.throws(() => litRead.execute({ no: '9.9' }, { workNo: '4.4' }), /没有编号为 9\.9/);
});
