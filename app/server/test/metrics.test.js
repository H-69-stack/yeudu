/**
 * 精选（v10）：pick_score 算法 / 顶/最新排序 / Crossref 引用数抓取。
 *
 * 全部在临时库里跑，引用数抓取注入 stubFetch —— 测试不访问外网。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlit-metrics-'));
process.env.AGENTLIT_DB = path.join(tmp, 'app.db');
process.env.AGENTLIT_DOWNLOAD_DIR = path.join(tmp, 'pdfs');

const { loadConfig, ensureDirs, applyDbSettings, config } = await import('../config.js');
const db = await import('../db.js');
const { migrate, TARGET_VERSION } = await import('../migrate.js');
const { computeSortNo } = await import('../libraries.js');
const {
  typeWeight,
  citationScore,
  computePickScore,
  recomputeScores,
  refreshCitations,
  metricsStatus,
} = await import('../services/metrics.js');
const { listWorks } = await import('../services/artworks.js');

loadConfig();
ensureDirs();
db.openDb(config.server.dbPath);
migrate();
applyDbSettings(db.all);

const now = Date.now();

function addWork(w) {
  return db.run(
    `INSERT INTO works(no, section_no, section, authors, title, title_zh, year, venue, type, note,
                       arxiv_id, doi, isbn, link, source_note, library_key, display_no, sort_no,
                       verify_status, citations, citations_at, origin, fields_locked, retired, created_at, updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)`,
    [
      w.no,
      w.sectionNo ?? 1,
      w.section ?? '1 测试专题',
      'A. Author',
      w.title,
      null,
      w.year ?? 2020,
      'Test Venue',
      w.type ?? '期刊',
      '',
      w.arxivId || null,
      w.doi || null,
      null,
      null,
      '',
      w.library ?? 'agentwf',
      w.displayNo ?? String(w.no),
      computeSortNo(w.sectionNo ?? 1, w.seq ?? 1),
      w.verifyStatus || null,
      w.citations == null ? null : w.citations,
      w.citations == null ? null : now,
      'import',
      '[]',
      now,
      now,
    ],
  ).lastInsertRowid;
}

// 同一专题 1：期刊高被引、会议中引、预印本低引、无 DOI 的老文献
addWork({ no: '1.1', seq: 1, title: 'High impact journal paper', type: '期刊', citations: 1000, doi: '10.1000/a', verifyStatus: '已核验', year: 1990 });
addWork({ no: '1.2', seq: 2, title: 'Conference paper with some citations', type: '会议', citations: 100, doi: '10.1000/b', year: 2010 });
addWork({ no: '1.3', seq: 3, title: 'Fresh preprint', type: '预印本', citations: 2, doi: '10.1000/c', year: 2025 });
addWork({ no: '1.4', seq: 4, title: 'Old book without citations metadata', type: '专著', year: 1950 });
// 另一个库里的同 DOI 文献（测跨库加成）
addWork({ no: 'ML-1.1', library: 'ml', displayNo: '1.1', seq: 1, title: 'High impact journal paper (ml copy)', type: '期刊', citations: 1000, doi: '10.1000/A', year: 1990 });

recomputeScores({ library: 'all' });

test('schema：v10 且 works 有 citations / pick_score 列', () => {
  assert.ok(TARGET_VERSION >= 10);
  assert.equal(db.userVersion(), TARGET_VERSION);
  const cols = db.all('PRAGMA table_info(works)').map((c) => c.name);
  for (const c of ['citations', 'citations_at', 'pick_score']) assert.ok(cols.includes(c), `缺少 ${c}`);
});

test('typeWeight：期刊 > 会议 > 专著 > 预印本 > 非同行评审；包含匹配；未知给 0.5', () => {
  assert.ok(typeWeight('期刊') > typeWeight('会议'));
  assert.ok(typeWeight('会议') > typeWeight('专著'));
  assert.ok(typeWeight('专著') > typeWeight('预印本'));
  assert.ok(typeWeight('预印本') > typeWeight('非同行评审'));
  assert.equal(typeWeight('预印本/技术报告'), typeWeight('预印本'));
  assert.equal(typeWeight('会议·顶会'), typeWeight('会议'));
  assert.equal(typeWeight(''), 0.5);
  assert.equal(typeWeight('某种奇怪类型'), 0.5);
});

test('citationScore：对数压缩、0 与空值为 0、封顶 6', () => {
  assert.equal(citationScore(0), 0);
  assert.equal(citationScore(null), 0);
  assert.equal(citationScore(9), Math.log10(10));
  assert.equal(citationScore(99), Math.log10(100));
  assert.equal(citationScore(10 ** 9), 6);
});

test('computePickScore：被引优先、类型加权、可读性与跨库重复加成', () => {
  const base = { citations: 100, type: '期刊', fileState: 'absent' };
  const poor = { citations: 1, type: '预印本', fileState: 'absent' };
  assert.ok(computePickScore(base) > computePickScore(poor));
  // 同被引同类型：有 PDF > 无 PDF，有 DOI > 无 DOI，有核验 > 无核验
  const plain = { citations: 10, type: '会议' };
  assert.ok(computePickScore({ ...plain, fileState: 'present' }) > computePickScore(plain));
  assert.ok(computePickScore({ ...plain, doi: '10.1/x' }) > computePickScore(plain));
  assert.ok(computePickScore({ ...plain, verifyStatus: '已核验' }) > computePickScore(plain));
  // 跨库重复最多加 2 档（0.35 × min(3, dup-1)）
  const once = computePickScore(plain, { crossLibDup: 1 });
  const twice = computePickScore(plain, { crossLibDup: 2 });
  const four = computePickScore(plain, { crossLibDup: 4 });
  assert.equal(Number((twice - once).toFixed(4)), 0.35);
  assert.equal(Number((four - once).toFixed(4)), 1.05);
});

test('recomputeScores：写入 pick_score，排序符合预期，且不动 updated_at', () => {
  db.run("UPDATE works SET updated_at = ? WHERE no = '1.1'", [12345]);
  recomputeScores({ library: 'agentwf' });
  const rows = db.all(
    "SELECT no, pick_score, updated_at FROM works WHERE library_key = 'agentwf' AND section_no = 1 ORDER BY pick_score DESC",
  );
  assert.deepEqual(rows.map((r) => r.no), ['1.1', '1.2', '1.3', '1.4']);
  assert.ok(rows[0].pick_score > rows[1].pick_score);
  assert.equal(rows.find((r) => r.no === '1.1').updated_at, 12345, '重算分数不应刷新 updated_at');
});

test('listWorks pick=top：按综合分降序、固定 10 条、total 是专题总数', () => {
  recomputeScores({ library: 'all' });
  // 显式传 pageSize 也必须被忽略：路由默认 pageSize=50 曾把「10 篇」放大成整节
  const r = listWorks({ library: 'agentwf', sectionNo: 1, pick: 'top', pageSize: 50 });
  assert.equal(r.pick, 'top');
  assert.equal(r.pageSize, 10);
  assert.equal(r.total, 4);
  assert.deepEqual(r.items.map((x) => x.no), ['1.1', '1.2', '1.3', '1.4']);
  assert.equal(typeof r.items[0].pickScore, 'number');
  assert.equal(r.items[0].citations, 1000);
});

test('listWorks pick=latest：按年份倒序、同年按库内顺序', () => {
  addWork({ no: '1.5', seq: 5, title: 'Another 2025 paper', type: '预印本', year: 2025, doi: '10.1000/e' });
  const r = listWorks({ library: 'agentwf', sectionNo: 1, pick: 'latest' });
  assert.equal(r.pick, 'latest');
  // 同为 2025：sort_no 大的（库内顺序靠后）排前面
  assert.deepEqual(r.items.map((x) => x.no), ['1.5', '1.3', '1.2', '1.1', '1.4']);
});

test('listWorks 非 pick 模式：仍分页、pageSize 尊重入参', () => {
  const r = listWorks({ library: 'agentwf', sectionNo: 1, pageSize: 2 });
  assert.ok(!r.pick, '非精选请求不应带 pick 标记');
  assert.equal(r.pageSize, 2);
  assert.equal(r.items.length, 2);
});

test('refreshCitations：只抓没有 citations_at 的 DOI、写入被引数、失败不计入', async () => {
  db.run('UPDATE works SET citations = NULL, citations_at = NULL, doi = NULL');
  db.run("UPDATE works SET doi = '10.1000/a' WHERE no = '1.1'");
  db.run("UPDATE works SET doi = '10.1000/b' WHERE no = '1.2'");
  db.run("UPDATE works SET doi = '10.1000/c' WHERE no = '1.3'");
  const calls = [];
  const results = {
    '10.1000/a': 1234,
    '10.1000/b': 0,
    '10.1000/c': null, // 模拟网络失败
  };
  const stubFetch = async (url) => {
    const s = String(url);
    if (s.includes('api.openalex.org')) {
      const doi = decodeURIComponent(s.split('/works/https://doi.org/')[1].split('?')[0]);
      const val = results[doi];
      if (val === null) throw new Error('network down');
      return { ok: true, status: 200, async json() { return { cited_by_count: val }; } };
    }
    const doi = decodeURIComponent(s.split('/works/')[1].split('?')[0]);
    calls.push(doi);
    const val = results[doi];
    if (val === null) throw new Error('network down');
    return {
      ok: true,
      status: 200,
      async json() {
        return { message: { 'is-referenced-by-count': val } };
      },
    };
  };
  const out = await refreshCitations({ library: 'agentwf', concurrency: 1, fetchImpl: stubFetch });
  assert.equal(out.targets, 3);
  assert.equal(out.filled, 1);
  assert.equal(out.noMatch, 1);
  assert.equal(out.failed, 1);
  assert.deepEqual(calls.sort(), ['10.1000/a', '10.1000/b', '10.1000/c']);
  const a = db.get("SELECT citations, citations_at FROM works WHERE no = '1.1'");
  assert.equal(a.citations, 1234);
  assert.ok(a.citations_at);
  const c = db.get("SELECT citations, citations_at FROM works WHERE no = '1.3'");
  assert.equal(c.citations, null);
  assert.equal(c.citations_at, null, '网络失败不能写 citations_at，否则再也不会重试');
});

test('refreshCitations(force)：已有引用数也会重抓', async () => {
  const stubFetch = async (url) => ({
    ok: true,
    status: 200,
    async json() {
      return String(url).includes('api.openalex.org')
        ? { cited_by_count: 7 }
        : { message: { 'is-referenced-by-count': 7 } };
    },
  });
  const out = await refreshCitations({ library: 'agentwf', force: true, fetchImpl: stubFetch });
  assert.ok(out.targets >= 3);
  assert.equal(db.get("SELECT citations FROM works WHERE no = '1.1'").citations, 7);
});

test('metricsStatus：统计 total / withDoi / attempted / withCitations / scored', () => {
  const s = metricsStatus('agentwf');
  assert.ok(s.total >= 4);
  assert.equal(s.withDoi, 3);
  assert.ok(s.withCitations >= 3);
  assert.ok(s.scored >= 4);
  assert.ok(s.lastAt);
});
