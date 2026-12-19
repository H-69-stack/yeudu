/**
 * 内容简介（§27）测试：Prompt 构造 / 摘要解析 / 清理规则 / 写库边界。
 *
 * 全部注入假 fetch 与假 chat：测试不访问外网、不消耗 token。
 * 重点不是「文笔」，而是：
 *   · 题录、备注、摘要都会进 prompt；空字段不产生空行；
 *   · 模型输出会被清理成单段、有结尾标点、不超长；
 *   · 只写 intro 三列，已有简介默认跳过；dryRun 不写库；
 *   · 单条失败只记 error，不影响批量其余条目。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDb, closeDb, exec, get, run } from '../db.js';
import {
  buildIntroPrompt,
  cleanIntro,
  doiOf,
  parseArxivSummaries,
  stripMarkup,
  fetchArxivAbstracts,
  fetchCrossrefAbstract,
  generateOne,
  scanBatch,
  countPendingIntro,
  introStats,
} from '../services/intro.js';

const SCHEMA = fs.readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');

async function withTempDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlit-intro-'));
  openDb(path.join(dir, 'test.db'));
  exec(SCHEMA);
  try {
    return await fn(dir);
  } finally {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function insertWork({
  no = 'ML-1.1',
  title = 'Attention Is All You Need',
  authors = 'Vaswani, A.',
  year = 2017,
  venue = 'NeurIPS',
  note = '提出 Transformer，完全以自注意力替代循环结构',
  arxiv = '1706.03762',
  doi = '',
} = {}) {
  run(
    `INSERT INTO works(no, library_key, display_no, section_no, section, sort_no, authors, title, year, venue, type, note,
                        arxiv_id, doi, origin, fields_locked, retired, created_at, updated_at)
     VALUES(?, 'ml', ?, 1, '1 测试', 1, ?, ?, ?, ?, '会议', ?, ?, ?, 'import', '[]', 0, 0, 0)`,
    [no, no.replace(/^ML-/, ''), authors, title, year, venue, note, arxiv, doi],
  );
}

/** 假 chat：返回固定文本，记录收到的 messages */
function stubChat(text = '该文提出 Transformer 架构，用自注意力替代循环网络，并在机器翻译上取得更好的质量与并行效率。') {
  const calls = [];
  const impl = async (p) => {
    calls.push(p);
    return { text, promptTokens: 100, completionTokens: 40, finishReason: 'stop', latencyMs: 5 };
  };
  impl.calls = calls;
  return impl;
}

/** 假 fetch：Crossref 摘要 / arXiv Atom */
function stubFetch({ crossrefAbstract = null, arxivXml = '' } = {}) {
  return async (url) => {
    if (String(url).includes('api.crossref.org')) {
      return {
        ok: crossrefAbstract !== null,
        status: crossrefAbstract !== null ? 200 : 404,
        json: async () => ({ message: { abstract: crossrefAbstract } }),
        text: async () => '',
      };
    }
    return { ok: true, status: 200, text: async () => arxivXml, json: async () => ({}) };
  };
}

test('stripMarkup：JATS 标签与实体', () => {
  assert.equal(stripMarkup('<jats:p>Hello &amp; <b>world</b></jats:p>'), 'Hello & world');
  assert.equal(stripMarkup(null), '');
});

test('doiOf：直接 DOI 与 doi.org 链接都归一为小写', () => {
  assert.equal(doiOf({ doi: '10.1000/ABC' }), '10.1000/abc');
  assert.equal(doiOf({ link: 'https://doi.org/10.1000/XyZ' }), '10.1000/xyz');
  assert.equal(doiOf({}), '');
});

test('buildIntroPrompt：包含题录与备注；空字段不产生空行', () => {
  const p = buildIntroPrompt({
    title: 'Attention Is All You Need',
    title_zh: '注意力就是你所需要的一切',
    authors: 'Vaswani, A.',
    year: 2017,
    venue: 'NeurIPS',
    type: '会议',
    note: '提出 Transformer',
    library_key: 'ml',
  });
  assert.match(p, /Attention Is All You Need/);
  assert.match(p, /注意力就是你所需要的一切/);
  assert.match(p, /提出 Transformer/);
  assert.match(p, /摘要：无/);
  assert.equal(p.split('\n').some((l) => l.startsWith('作者：') && l.trim() === '作者：'), false);
});

test('buildIntroPrompt：摘要会被截断到上限内', () => {
  const p = buildIntroPrompt({ title: 'T', library_key: 'ml' }, { abstract: 'x'.repeat(5000) });
  assert.equal(p.includes('x'.repeat(1500)), false);
  assert.match(p, /x{1300}/);
});

test('cleanIntro：去前缀/引号/Markdown，补句号', () => {
  assert.equal(cleanIntro('简介：**该文**提出一种方法'), '该文提出一种方法。');
  assert.equal(cleanIntro('“该方法在三个基准上更优”'), '该方法在三个基准上更优。');
  assert.equal(cleanIntro('第一句。\n\n第二句。'), '第一句。 第二句。');
});

test('cleanIntro：超长时在句末截断', () => {
  const s = `${'甲'.repeat(400)}。${'乙'.repeat(400)}。`;
  const out = cleanIntro(s);
  assert.ok(out.length <= 640);
  assert.ok(out.endsWith('。'));
});

test('parseArxivSummaries：解析 id/summary，去版本号', () => {
  const xml = `<feed>
    <entry><id>http://arxiv.org/abs/1706.03762v5</id><summary>We propose the Transformer.</summary></entry>
    <entry><id>http://arxiv.org/abs/1810.04805v2</id><summary>We introduce BERT.</summary></entry>
  </feed>`;
  const map = parseArxivSummaries(xml);
  assert.equal(map.get('1706.03762'), 'We propose the Transformer.');
  assert.equal(map.get('1810.04805'), 'We introduce BERT.');
});

test('fetchArxivAbstracts：stub fetch 按 id 返回摘要', async () => {
  const xml = '<feed><entry><id>http://arxiv.org/abs/1706.03762v5</id><summary>Transformer.</summary></entry></feed>';
  const map = await fetchArxivAbstracts(['1706.03762'], { fetchImpl: stubFetch({ arxivXml: xml }) });
  assert.equal(map.get('1706.03762'), 'Transformer.');
});

test('fetchCrossrefAbstract：404 返回 null，200 去标签', async () => {
  assert.equal(await fetchCrossrefAbstract('10.1/x', { fetchImpl: stubFetch({ crossrefAbstract: null }) }), null);
  const got = await fetchCrossrefAbstract('10.1/x', { fetchImpl: stubFetch({ crossrefAbstract: '<jats:p>Hello</jats:p>' }) });
  assert.equal(got, 'Hello');
});

test('generateOne：写 intro 三列，不动 updated_at', async () => {
  await withTempDb(async () => {
    insertWork({ no: 'ML-1.1' });
    const chat = stubChat();
    const out = await generateOne('ML-1.1', { chat, fetchImpl: stubFetch() });
    assert.equal(out.ok, true);
    assert.match(out.intro, /Transformer/);
    const row = get('SELECT intro_zh, intro_at, intro_model, updated_at FROM works WHERE no = ?', ['ML-1.1']);
    assert.equal(row.intro_zh, out.intro);
    assert.ok(row.intro_at > 0);
    assert.ok(row.intro_model);
    assert.equal(row.updated_at, 0, '生成简介不应刷新 updated_at');
  });
});

test('generateOne：已有简介默认跳过；force 才重写', async () => {
  await withTempDb(async () => {
    insertWork({ no: 'ML-1.1' });
    run("UPDATE works SET intro_zh = '旧简介。' WHERE no = 'ML-1.1'");
    const chat = stubChat('新简介。');
    const skip = await generateOne('ML-1.1', { chat });
    assert.equal(skip.skipped, true);
    assert.equal(chat.calls.length, 0);
    const forced = await generateOne('ML-1.1', { chat, force: true });
    assert.equal(forced.intro, '新简介。');
    assert.equal(chat.calls.length > 0, true);
  });
});

test('generateOne：dryRun 不写库', async () => {
  await withTempDb(async () => {
    insertWork({ no: 'ML-1.1' });
    const out = await generateOne('ML-1.1', { chat: stubChat(), dryRun: true });
    assert.equal(out.dryRun, true);
    assert.equal(get('SELECT intro_zh FROM works WHERE no = ?', ['ML-1.1']).intro_zh, null);
  });
});

test('scanBatch：只处理缺简介的条目，失败只记 error；dryRun 不写', async () => {
  await withTempDb(async () => {
    insertWork({ no: 'ML-1.1' });
    insertWork({ no: 'ML-1.2', title: 'BERT', arxiv: '1810.04805' });
    run("UPDATE works SET intro_zh = '已有。' WHERE no = 'ML-1.2'");
    let n = 0;
    const chat = async (p) => {
      n += 1;
      if (n === 1) return { text: '第一条简介。', promptTokens: 1, completionTokens: 1 };
      throw new Error('上游 500');
    };
    const summary = await scanBatch({ library: 'all', limit: 10, chat, fetchImpl: stubFetch() });
    assert.equal(summary.scanned, 1, '已有简介的条目不应被选中');
    assert.equal(summary.written, 1);
    assert.equal(summary.failed, 0);
    assert.equal(countPendingIntro('all'), 0);
    assert.equal(introStats('all').done, 2);
  });
});

test('scanBatch：force 重写已有简介，offset 翻页不重复', async () => {
  await withTempDb(async () => {
    insertWork({ no: 'ML-1.1' });
    insertWork({ no: 'ML-1.2', title: 'BERT', arxiv: '1810.04805' });
    run("UPDATE works SET intro_zh = '旧简介。' WHERE no = 'ML-1.1'");
    let n = 0;
    const chat = async () => {
      n += 1;
      return { text: `重写第${n}条。`, promptTokens: 1, completionTokens: 1 };
    };
    const first = await scanBatch({ library: 'all', limit: 1, force: true, chat, fetchImpl: stubFetch() });
    assert.equal(first.force, true);
    assert.equal(first.scanned, 1);
    assert.equal(get('SELECT intro_zh FROM works WHERE no = ?', ['ML-1.1']).intro_zh, '重写第1条。');
    const second = await scanBatch({ library: 'all', limit: 1, offset: 1, force: true, chat, fetchImpl: stubFetch() });
    assert.equal(second.items[0].no, 'ML-1.2');
    assert.equal(get('SELECT intro_zh FROM works WHERE no = ?', ['ML-1.2']).intro_zh, '重写第2条。');
  });
});

test('scanBatch：模型报错时 written=0、failed=1、库内容不变', async () => {
  await withTempDb(async () => {
    insertWork({ no: 'ML-1.1' });
    const summary = await scanBatch({
      library: 'ml',
      limit: 5,
      chat: async () => {
        throw new Error('上游 500');
      },
      fetchImpl: stubFetch(),
    });
    assert.equal(summary.scanned, 1);
    assert.equal(summary.written, 0);
    assert.equal(summary.failed, 1);
    assert.equal(get('SELECT intro_zh FROM works WHERE no = ?', ['ML-1.1']).intro_zh, null);
    assert.equal(countPendingIntro('ml'), 1);
  });
});
