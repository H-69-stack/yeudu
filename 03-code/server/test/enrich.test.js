/**
 * 外部标识符补全（DOI / arXiv）测试：匹配规则 + 网络层 + 写库边界。
 *
 * 重点不是“能补上”，而是“不会补错”：
 *   · 标题相似度、年份、第一作者姓氏三关；
 *   · 候选类型与勘误/撤稿类标题一律拒绝；
 *   · 只填空字段，已有 DOI / arXiv / 链接时跳过；
 *   · dryRun 不写库；批量失败只记 error 不影响其余条目。
 *
 * 所有网络请求都用注入的 fetchImpl 假数据，测试本身不访问外网。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDb, closeDb, exec, get, run } from '../db.js';
import {
  evaluateArxiv,
  evaluateCrossref,
  firstAuthorSurname,
  normalizeTitle,
  parseArxivEntries,
  titleSimilarity,
  lookupArxiv,
  lookupCrossref,
  enrichOne,
  scanBatch,
  countMissing,
} from '../services/enrich.js';

const SCHEMA = fs.readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');

async function withTempDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlit-enrich-'));
  const file = path.join(dir, 'test.db');
  openDb(file);
  exec(SCHEMA);
  try {
    return await fn(file);
  } finally {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function insertWork({ no = 'ML-1', title = 'Attention Is All You Need', authors = 'Vaswani, A.', year = 2017 } = {}) {
  run(
    `INSERT INTO works(no, library_key, display_no, section_no, section, sort_no, authors, title, year, origin, fields_locked, retired, created_at, updated_at)
     VALUES(?, 'ml', ?, 1, '1 测试', 1, ?, ?, ?, 'import', '[]', 0, 0, 0)`,
    [no, no.replace(/^ML-/, ''), authors, title, year],
  );
}

/** 假 fetch：按 URL 路由到 Crossref JSON / arXiv XML，记录调用次数 */
function stubFetch({ crossref, crossrefStatus = 200, arxiv, arxivStatus = 200 } = {}) {
  const calls = [];
  const impl = async (url) => {
    calls.push(String(url));
    if (String(url).includes('api.crossref.org')) {
      return {
        ok: crossrefStatus >= 200 && crossrefStatus < 300,
        status: crossrefStatus,
        json: async () => crossref ?? { message: { items: [] } },
        text: async () => JSON.stringify(crossref ?? {}),
      };
    }
    return {
      ok: arxivStatus >= 200 && arxivStatus < 300,
      status: arxivStatus,
      json: async () => ({}),
      text: async () => arxiv ?? '<feed></feed>',
    };
  };
  impl.calls = calls;
  return impl;
}

const CROSSREF_OK = {
  message: {
    items: [
      {
        DOI: '10.5555/3295222.3295349',
        title: ['Attention is All you Need'],
        type: 'proceedings-article',
        author: [{ family: 'Vaswani', given: 'Ashish' }],
        issued: { 'date-parts': [[2017, 12]] },
      },
    ],
  },
};

const ARXIV_OK = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/1706.03762v7</id>
    <published>2017-06-12T17:57:17Z</published>
    <title>Attention Is All You Need</title>
    <author><name>Ashish Vaswani</name></author>
  </entry>
</feed>`;

// ── 归一化与相似度 ─────────────────────────────────────────────

test('normalizeTitle：大小写、标点、变音符号、& 与空白都归一', () => {
  assert.equal(normalizeTitle('  Attention Is All You Need! '), 'attention is all you need');
  assert.equal(normalizeTitle('Erdős–Rényi & Graphs'), 'erdos renyi and graphs');
  assert.equal(normalizeTitle('深度学习：综述'), '深度学习 综述');
});

test('titleSimilarity：完全相同为 1，副标题/标点差异仍高，毫不相干为低', () => {
  assert.equal(titleSimilarity('Attention Is All You Need', 'attention is all you need'), 1);
  const near = titleSimilarity(
    'Attention Is All You Need',
    'Attention is all you need: a transformer study',
  );
  // 副标题变体不算错配，但也不该达到 0.96 的自动采用阈值——这类交给人工复核
  assert.ok(near > 0.6 && near < 0.96, `副标题变体应低于自动采用阈值，实际 ${near}`);
  const far = titleSimilarity('Attention Is All You Need', 'Deep Residual Learning for Image Recognition');
  assert.ok(far < 0.4, `不相干标题应低分，实际 ${far}`);
});

test('firstAuthorSurname：逗号式、全名式、多作者、中文都能取到姓氏', () => {
  assert.equal(firstAuthorSurname('Vaswani, A.'), 'vaswani');
  assert.equal(firstAuthorSurname('Ashish Vaswani'), 'vaswani');
  assert.equal(firstAuthorSurname('Wang, Y.; Li, X.'), 'wang');
  assert.equal(firstAuthorSurname('王, 明'), '王');
  assert.equal(firstAuthorSurname(''), '');
});

// ── Crossref 候选评估 ─────────────────────────────────────────

test('evaluateCrossref：标题/年份/姓氏全对才通过', () => {
  const r = evaluateCrossref(CROSSREF_OK.message.items[0], {
    title: 'Attention Is All You Need',
    authors: 'Vaswani, A.',
    year: 2017,
  });
  assert.equal(r.accepted, true);
  assert.equal(r.reason, 'ok');
  assert.equal(r.doi, '10.5555/3295222.3295349');
});

test('evaluateCrossref：年份差 2 年拒绝（不猜）', () => {
  const r = evaluateCrossref(CROSSREF_OK.message.items[0], {
    title: 'Attention Is All You Need',
    authors: 'Vaswani, A.',
    year: 2015,
  });
  assert.equal(r.accepted, false);
  assert.equal(r.reason, 'year-mismatch');
});

test('evaluateCrossref：第一作者姓氏不一致拒绝（同名不同人）', () => {
  const r = evaluateCrossref(CROSSREF_OK.message.items[0], {
    title: 'Attention Is All You Need',
    authors: 'Smith, J.',
    year: 2017,
  });
  assert.equal(r.accepted, false);
  assert.equal(r.reason, 'author-mismatch');
});

test('evaluateCrossref：标题不够像、类型不对、勘误标题都拒绝', () => {
  const base = { title: 'Attention Is All You Need', authors: 'Vaswani, A.', year: 2017 };
  const lowSim = evaluateCrossref(
    { DOI: '10.1/x', title: ['A Survey of Databases'], type: 'journal-article', author: [{ family: 'Vaswani' }], issued: { 'date-parts': [[2017]] } },
    base,
  );
  assert.equal(lowSim.reason, 'bad-title');

  const badType = evaluateCrossref(
    { DOI: '10.1/x', title: ['Attention Is All You Need'], type: 'dataset', author: [{ family: 'Vaswani' }], issued: { 'date-parts': [[2017]] } },
    base,
  );
  assert.equal(badType.reason, 'bad-type');

  const erratum = evaluateCrossref(
    { DOI: '10.1/x', title: ['Erratum: Attention Is All You Need'], type: 'journal-article', author: [{ family: 'Vaswani' }], issued: { 'date-parts': [[2017]] } },
    base,
  );
  assert.equal(erratum.accepted, false);
  assert.equal(erratum.reason, 'bad-title');
});

test('evaluateCrossref：缺 DOI 的候选直接拒绝', () => {
  const r = evaluateCrossref(
    { title: ['Attention Is All You Need'], type: 'journal-article', author: [{ family: 'Vaswani' }], issued: { 'date-parts': [[2017]] } },
    { title: 'Attention Is All You Need', authors: 'Vaswani, A.', year: 2017 },
  );
  assert.equal(r.reason, 'missing-doi');
});

// ── arXiv 候选评估 ────────────────────────────────────────────

test('parseArxivEntries + evaluateArxiv：标题一致、姓氏一致才通过', () => {
  const entries = parseArxivEntries(ARXIV_OK);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].arxivId, '1706.03762');
  const r = evaluateArxiv(entries[0], { title: 'Attention Is All You Need', authors: 'Vaswani, A.', year: 2017 });
  assert.equal(r.accepted, true);
  assert.equal(r.url, 'https://arxiv.org/abs/1706.03762');
});

test('evaluateArxiv：标题接近但不是同一篇（无副标题）也要拒绝', () => {
  const r = evaluateArxiv(
    { arxivId: '1706.03762', title: 'Attention Is All You Need For Graphs', year: 2017, url: 'x' },
    { title: 'Attention Is All You Need', authors: '', year: 2017 },
  );
  assert.equal(r.accepted, false);
  assert.equal(r.reason, 'bad-title');
});

// ── 网络层（注入 fetch）────────────────────────────────────────

test('lookupCrossref：只按题录检索，并把标题最像的排前面；低分候选不会被采用', async () => {
  const impl = stubFetch({
    crossref: {
      message: {
        items: [
          { DOI: '10.1/wrong', title: ['Deep Residual Learning'], type: 'journal-article', author: [{ family: 'Vaswani' }], issued: { 'date-parts': [[2017]] } },
          ...CROSSREF_OK.message.items,
        ],
      },
    },
  });
  const list = await lookupCrossref(
    { title: 'Attention Is All You Need', authors: 'Vaswani, A.', year: 2017 },
    { fetchImpl: impl },
  );
  assert.equal(list[0].doi, '10.5555/3295222.3295349');
  assert.equal(list[0].accepted, true);
  assert.ok(list.some((c) => c.accepted === false));
  assert.ok(impl.calls[0].includes('api.crossref.org'));
  assert.ok(impl.calls[0].includes('query.bibliographic'));
});

test('lookupArxiv：检索式带引号标题，返回解析后的候选', async () => {
  const impl = stubFetch({ arxiv: ARXIV_OK });
  const list = await lookupArxiv({ title: 'Attention Is All You Need', authors: 'Vaswani, A.', year: 2017 }, { fetchImpl: impl });
  assert.equal(list.length, 1);
  assert.ok(impl.calls[0].includes('export.arxiv.org'));
});

// ── 写库边界 ─────────────────────────────────────────────────

test('enrichOne：命中即写 DOI；已有 DOI 的条目直接跳过、绝不覆盖', async () => {
  await withTempDb(async () => {
    insertWork();
    const impl = stubFetch({ crossref: CROSSREF_OK, arxiv: ARXIV_OK });
    const out = await enrichOne('ML-1', { fetchImpl: impl });
    assert.equal(out.status, 'filled');
    assert.equal(out.source, 'crossref');
    assert.equal(get('SELECT doi FROM works WHERE no = ?', ['ML-1']).doi, '10.5555/3295222.3295349');

    const again = await enrichOne('ML-1', { fetchImpl: impl });
    assert.equal(again.skipped, true);
    assert.equal(get('SELECT doi FROM works WHERE no = ?', ['ML-1']).doi, '10.5555/3295222.3295349');
  });
});

test('enrichOne：dryRun 只报结果不写库', async () => {
  await withTempDb(async () => {
    insertWork();
    const impl = stubFetch({ crossref: CROSSREF_OK });
    const out = await enrichOne('ML-1', { fetchImpl: impl, dryRun: true });
    assert.equal(out.status, 'filled');
    assert.equal(out.applied, false);
    assert.equal(get('SELECT doi FROM works WHERE no = ?', ['ML-1']).doi, null);
  });
});

test('scanBatch：只处理三个标识都空的条目；失败条目记 error 不影响其余；dryRun 不写库', async () => {
  await withTempDb(async () => {
    insertWork({ no: 'ML-1', title: 'Attention Is All You Need' });
    insertWork({ no: 'ML-2', title: '完全不同的论文题目', authors: 'Nobody, X.', year: 1999 });
    run("INSERT INTO works(no, library_key, display_no, section_no, section, sort_no, title, year, doi, origin, fields_locked, retired, created_at, updated_at) VALUES('ML-3','ml','3',1,'1 测试',3,'已有 DOI 的论文',2020,'10.1/existing','import','[]',0,0,0)");

    assert.equal(countMissing('ml'), 2);

    const impl = stubFetch({ crossref: CROSSREF_OK });
    const dry = await scanBatch({ library: 'ml', limit: 10, dryRun: true, fetchImpl: impl });
    assert.equal(dry.scanned, 2);
    assert.equal(dry.filled, 0);
    assert.equal(dry.matched, 1);
    assert.equal(get('SELECT doi FROM works WHERE no = ?', ['ML-1']).doi, null);

    const real = await scanBatch({ library: 'ml', limit: 10, fetchImpl: impl });
    assert.equal(real.filled, 1);
    assert.equal(real.matched, 1);
    assert.equal(get('SELECT doi FROM works WHERE no = ?', ['ML-1']).doi, '10.5555/3295222.3295349');
    assert.equal(countMissing('ml'), 1);
    assert.equal(get('SELECT doi FROM works WHERE no = ?', ['ML-3']).doi, '10.1/existing');
  });
});

test('scanBatch：网络失败只记 error，不写假数据', async () => {
  await withTempDb(async () => {
    insertWork({ no: 'ML-1' });
    const impl = async () => ({ ok: false, status: 500, json: async () => ({}), text: async () => '' });
    const out = await scanBatch({ library: 'ml', limit: 5, fetchImpl: impl });
    assert.equal(out.errors, 1);
    assert.equal(get('SELECT doi FROM works WHERE no = ?', ['ML-1']).doi, null);
  });
});
