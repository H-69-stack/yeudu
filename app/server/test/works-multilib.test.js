/**
 * 多文献库查询层（v7）：listWorks / listSections / getStats / duplicates / 详情 / 精确查找。
 *
 * 全部在 os.tmpdir() 的临时库里跑，绝不碰 data/app.db；
 * 断言的是「按库作用域 + sort_no 排序 + 库字段投影」这三条前端契约。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlit-multilib-'));
process.env.AGENTLIT_DB = path.join(tmp, 'app.db');
process.env.AGENTLIT_DOWNLOAD_DIR = path.join(tmp, 'pdfs');

const { loadConfig, ensureDirs, applyDbSettings, config } = await import('../config.js');
const db = await import('../db.js');
const { migrate } = await import('../migrate.js');
const { computeSortNo } = await import('../libraries.js');
const {
  listWorks,
  listSections,
  getStats,
  getWorkDetail,
  patchWork,
  lookupWorkByIdentifiers,
  listDuplicateGroups,
} = await import('../services/artworks.js');

loadConfig();
ensureDirs();
db.openDb(config.server.dbPath);
migrate();
applyDbSettings(db.all);

const now = Date.now();
const NOW_ISO = now;

/**
 * 插一条 works（参数化；sort_no 用正式算法 computeSortNo(sectionNo, seq)）。
 * @param {{no:string, library:string, displayNo:string, sectionNo:number, section:string,
 *          title:string, type?:string, year?:number, doi?:string, titleZh?:string, seq:number}} w
 */
function addWork(w) {
  return db.run(
    `INSERT INTO works(no, section_no, section, authors, title, title_zh, year, venue, type, note,
                       arxiv_id, doi, isbn, link, source_note, library_key, display_no, sort_no,
                       origin, fields_locked, retired, created_at, updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?)`,
    [
      w.no,
      w.sectionNo,
      w.section,
      w.authors || '',
      w.title,
      w.titleZh || null,
      w.year == null ? null : w.year,
      w.venue || '',
      w.type == null ? '' : w.type,
      w.note || '',
      w.arxivId || null,
      w.doi || null,
      null,
      null,
      '',
      w.library,
      w.displayNo,
      computeSortNo(w.sectionNo, w.seq),
      'import',
      '[]',
      NOW_ISO,
      NOW_ISO,
    ],
  ).lastInsertRowid;
}

// 默认库 agentwf：4.1 / 4.2（同一专题）
addWork({ no: '4.1', library: 'agentwf', displayNo: '4.1', sectionNo: 4, seq: 1, section: '4 LLM Agent 工作流', title: 'Agent 工作流综述', titleZh: '智能体工作流综述', type: '顶会', year: 2024, doi: '10.1000/dup' });
addWork({ no: '4.2', library: 'agentwf', displayNo: '4.2', sectionNo: 4, seq: 2, section: '4 LLM Agent 工作流', title: '中文标题关键词测试文献', type: '预印本/技术报告', year: 2023 });
// ml：ML-1.1 / ML-2.1（两个专题），ML-1.1 与 4.1 同 DOI
addWork({ no: 'ML-1.1', library: 'ml', displayNo: '1.1', sectionNo: 1, seq: 1, section: '1 基础方法', title: 'Machine Learning Basics', type: '顶会', year: 2020, doi: '10.1000/DUP' });
addWork({ no: 'ML-2.1', library: 'ml', displayNo: '2.1', sectionNo: 2, seq: 1, section: '2 深度方法', title: 'Deep Learning for Agents', year: 2022 });
// sp：SP-3
addWork({ no: 'SP-3', library: 'sp', displayNo: '3', sectionNo: 3, seq: 3, section: '3 信号处理', title: 'Signal Processing Toolkit', type: '经典', year: 1999 });

const nos = (r) => r.items.map((x) => x.no);

test('listWorks：默认库只返回 agentwf，字段契约齐全', () => {
  const r = listWorks({ library: 'agentwf' });
  assert.equal(r.library, 'agentwf');
  assert.equal(r.total, 2);
  assert.deepEqual(nos(r), ['4.1', '4.2']);
  const it = r.items[0];
  for (const k of ['id', 'no', 'displayNo', 'libraryKey', 'libraryLabel', 'libraryShort', 'sectionNo', 'section', 'authors', 'title', 'titleZh', 'year', 'venue', 'type', 'note', 'arxivId', 'doi', 'isbn', 'link', 'sourceNote', 'verifyStatus', 'origin', 'fieldsLocked', 'assetId', 'fileState', 'downloadStatus', 'extractStatus', 'job', 'translate', 'pageCount', 'fileSize', 'lastReadAt', 'sortNo']) {
    assert.ok(k in it, `item 缺少字段 ${k}`);
  }
  assert.equal(it.displayNo, '4.1');
  assert.equal(it.libraryKey, 'agentwf');
  assert.equal(it.libraryShort, 'AGT');
  assert.equal(it.titleZh, '智能体工作流综述');
  assert.equal(typeof it.sortNo, 'number');
});

test("listWorks：library='' 等价默认库；undefined 也等价默认库", () => {
  assert.deepEqual(nos(listWorks({ library: '' })), ['4.1', '4.2']);
  assert.deepEqual(nos(listWorks()), ['4.1', '4.2']);
});

test("listWorks：library='all' 返回全部，并按库注册顺序 + sort_no 排序", () => {
  const r = listWorks({ library: 'all', pageSize: 200 });
  assert.equal(r.total, 5);
  assert.equal(r.library, 'all');
  // 新板块分组顺序 sp → ml → agentwf；库内按 sort_no（section_no + seq/100000）
  assert.deepEqual(nos(r), ['SP-3', 'ML-1.1', 'ML-2.1', '4.1', '4.2']);
  assert.deepEqual(
    r.items.map((x) => x.libraryKey),
    ['sp', 'ml', 'ml', 'agentwf', 'agentwf'],
  );
  // 全库模式 displayNo 保留各库原文编号
  assert.deepEqual(r.items.map((x) => x.displayNo), ['3', '1.1', '2.1', '4.1', '4.2']);
});

test('listWorks：非法库 key 抛 E_BAD_REQUEST', () => {
  assert.throws(() => listWorks({ library: 'nope' }), (e) => e.code === 'E_BAD_REQUEST');
});

test('listWorks：sort_no 是真数值排序（不是字符串切分）', () => {
  const asc = listWorks({ library: 'ml', sort: 'no', order: 'asc' });
  const desc = listWorks({ library: 'ml', sort: 'no', order: 'desc' });
  assert.deepEqual(nos(asc), ['ML-1.1', 'ML-2.1']);
  assert.deepEqual(nos(desc), ['ML-2.1', 'ML-1.1']);
  assert.ok(asc.items[0].sortNo < asc.items[1].sortNo);
});

test("listWorks：q 命中 no / display_no / 中文标题字段", () => {
  const byNo = listWorks({ library: 'all', q: 'ML-1.1' });
  assert.deepEqual(nos(byNo), ['ML-1.1']);
  const byDisplay = listWorks({ library: 'ml', q: '2.1' });
  assert.deepEqual(nos(byDisplay), ['ML-2.1']);
  const byTitleZh = listWorks({ library: 'agentwf', q: '智能体工作流' });
  assert.deepEqual(nos(byTitleZh), ['4.1']);
  const byTitle = listWorks({ library: 'all', q: '中文标题关键词' });
  assert.deepEqual(nos(byTitle), ['4.2']);
});

test('listWorks：type 自由值过滤（含非枚举值）', () => {
  const conf = listWorks({ library: 'all', type: '顶会' });
  assert.deepEqual(nos(conf), ['ML-1.1', '4.1']);
  const report = listWorks({ library: 'all', type: '预印本/技术报告' });
  assert.deepEqual(nos(report), ['4.2']);
  const classic = listWorks({ library: 'all', type: '经典' });
  assert.deepEqual(nos(classic), ['SP-3']);
  assert.equal(listWorks({ library: 'all', type: '不存在的类型' }).total, 0);
});

test('listWorks：分页 total 与 items 同源，先过滤再分页', () => {
  const p1 = listWorks({ library: 'all', pageSize: 2, page: 1 });
  const p2 = listWorks({ library: 'all', pageSize: 2, page: 2 });
  assert.equal(p1.total, 5);
  assert.equal(p2.total, 5);
  assert.deepEqual(nos(p1), ['SP-3', 'ML-1.1']);
  assert.deepEqual(nos(p2), ['ML-2.1', '4.1']);
});

test('listSections：形状含库字段，排序为库注册顺序 → sectionNo', () => {
  const items = listSections({ library: 'all' });
  const shape = items.map((x) => [x.libraryKey, x.sectionNo, x.section, x.count]);
  assert.deepEqual(shape, [
    ['sp', 3, '3 信号处理', 1],
    ['ml', 1, '1 基础方法', 1],
    ['ml', 2, '2 深度方法', 1],
    ['agentwf', 4, '4 LLM Agent 工作流', 2],
  ]);
  assert.equal(items[0].libraryShort, 'SP');
  assert.equal(items[0].libraryLabel.length > 0, true);
  // 单库作用域
  assert.deepEqual(
    listSections({ library: 'ml' }).map((x) => x.sectionNo),
    [1, 2],
  );
  // 默认库
  assert.deepEqual(
    listSections().map((x) => x.libraryKey),
    ['agentwf'],
  );
});

test('getStats：旧键保留，新增键齐全；byLibrary 始终全 12 库', () => {
  const s = getStats({ library: 'agentwf' });
  for (const k of ['works', 'withPdf', 'needsManual', 'translatedWorks', 'segments', 'cachedSegments', 'cacheHitRate', 'tokens', 'downloadJobs', 'activeJobs']) {
    assert.ok(k in s, `stats 缺少旧键 ${k}`);
  }
  for (const k of ['library', 'sections', 'byLibrary', 'types', 'years']) {
    assert.ok(k in s, `stats 缺少新键 ${k}`);
  }
  assert.equal(s.library, 'agentwf');
  assert.equal(s.works, 2);
  assert.equal(s.sections, 1);
  assert.equal(s.byLibrary.length, 12);
  const byKey = new Map(s.byLibrary.map((x) => [x.key, x]));
  assert.equal(byKey.get('agentwf').works, 2);
  assert.equal(byKey.get('ml').works, 2);
  assert.equal(byKey.get('sp').works, 1);
  assert.equal(byKey.get('dl').works, 0);
  assert.equal(byKey.get('ml').sections, 2);
  assert.ok(byKey.get('ml').label && byKey.get('ml').short === 'ML');
  // types：含「顶会」，按 count 降序
  assert.ok(s.types.some((t) => t.value === '顶会'));
  const counts = s.types.map((t) => t.count);
  assert.deepEqual(counts, [...counts].sort((a, b) => b - a));
  assert.deepEqual(s.years, { min: 2023, max: 2024 });
});

test('getStats：all 作用域合并计数，byLibrary 不受影响', () => {
  const s = getStats({ library: 'all' });
  assert.equal(s.works, 5);
  assert.equal(s.sections, 4);
  assert.equal(s.byLibrary.length, 12);
  const conf = s.types.find((t) => t.value === '顶会');
  assert.equal(conf.count, 2);
  assert.deepEqual(s.years, { min: 1999, max: 2024 });
});

test('getStats：空类型的条目在 types 里显示 (未分类)', () => {
  const s = getStats({ library: 'ml' });
  // ML-2.1 的 type 是空串
  assert.ok(s.types.some((t) => t.value === '(未分类)'));
  const r = listWorks({ library: 'ml', type: '(未分类)' });
  assert.deepEqual(nos(r), ['ML-2.1']);
});

test('getWorkDetail：详情带库字段与 sortNo，其余字段保持', () => {
  const d = getWorkDetail('ML-1.1');
  assert.equal(d.work.libraryKey, 'ml');
  assert.equal(d.work.libraryShort, 'ML');
  assert.equal(d.work.displayNo, '1.1');
  assert.equal(typeof d.work.sortNo, 'number');
  assert.equal(d.work.title, 'Machine Learning Basics');
  assert.ok('translateStats' in d);
  assert.ok('availableTranslateOptions' in d);
});

test('patchWork：type 放宽为任意字符串（≤32），超长拒绝', () => {
  const d = patchWork('SP-3', { type: '奠基' });
  assert.equal(d.work.type, '奠基');
  assert.ok(d.work.fieldsLocked.includes('type'));
  assert.deepEqual(nos(listWorks({ library: 'sp', type: '奠基' })), ['SP-3']);
  assert.throws(() => patchWork('SP-3', { type: 'x'.repeat(33) }), (e) => e.code === 'E_BAD_REQUEST');
  // 空串合法 = 未分类
  const empty = patchWork('SP-3', { type: '' });
  assert.equal(empty.work.type, '');
});

test('lookupWorkByIdentifiers：全库默认查找，命中默认库优先，带库字段', () => {
  const hit = lookupWorkByIdentifiers({ doi: '10.1000/dup' });
  assert.equal(hit.found, true);
  assert.equal(hit.work.no, '4.1');
  assert.equal(hit.work.libraryKey, 'agentwf');
  assert.equal(hit.work.displayNo, '4.1');
  const scoped = lookupWorkByIdentifiers({ doi: '10.1000/dup', library: 'ml' });
  assert.equal(scoped.work.no, 'ML-1.1');
  assert.equal(lookupWorkByIdentifiers({ doi: '10.9999/none' }).found, false);
  assert.throws(() => lookupWorkByIdentifiers({}), (e) => e.code === 'E_BAD_REQUEST');
});

test('listDuplicateGroups：跨库同 DOI 归一组，条目带库标签', () => {
  const { groups, total } = listDuplicateGroups({ library: 'all' });
  assert.equal(total, groups.length);
  const doiGroup = groups.find((g) => g.kind === 'doi');
  assert.ok(doiGroup, '应有一组 DOI 重复');
  assert.equal(doiGroup.key, '10.1000/dup');
  assert.deepEqual(doiGroup.items.map((x) => x.no), ['ML-1.1', '4.1']);
  assert.deepEqual(doiGroup.items.map((x) => x.libraryShort), ['ML', 'AGT']);
  assert.deepEqual(doiGroup.items.map((x) => x.displayNo), ['1.1', '4.1']);
  // 默认库作用域内没有重复（同 DOI 的另一条在 ml，不在作用域内）
  assert.equal(listDuplicateGroups({ library: 'agentwf' }).total, 0);
  assert.throws(() => listDuplicateGroups({ library: 'nope' }), (e) => e.code === 'E_BAD_REQUEST');
});

test('listDuplicateGroups：归一化标题重复也能识别（跨库）', () => {
  addWork({ no: 'ML-9.1', library: 'ml', displayNo: '9.1', sectionNo: 9, seq: 1, section: '9 测试', title: 'Signal-Processing  Toolkit!', year: 1999 });
  const { groups } = listDuplicateGroups({ library: 'all' });
  const titleGroup = groups.find((g) => g.kind === 'title');
  assert.ok(titleGroup, '应有标题归一化重复组');
  assert.deepEqual(titleGroup.items.map((x) => x.no).sort(), ['ML-9.1', 'SP-3']);
  db.run('DELETE FROM works WHERE no = ?', ['ML-9.1']);
});

test('searchWorksAcross：跨库检索默认不限库，可收窄到单库，投影带库字段', async () => {
  const { indexSegments, searchWorksAcross } = await import('../services/fts.js');
  const mlId = db.get("SELECT id FROM works WHERE no = 'ML-2.1'").id;
  const assetId = db.run(
    `INSERT INTO assets(work_id, kind, storage_rel_path, file_size, file_state, extract_status, extract_version, created_at, updated_at)
     VALUES(?, 'pdf', 'ML-2.1__ml.pdf', 100, 'present', 'ready', 1, ?, ?)`,
    [mlId, NOW_ISO, NOW_ISO],
  ).lastInsertRowid;
  db.run(
    `INSERT INTO segments(asset_id, page_no, ord, text, char_len, is_math, is_label, is_heading, bbox, extract_version)
     VALUES(?,1,0,?,?,0,0,0,NULL,1)`,
    [assetId, '深度学习 用于 智能体 的 工作流 综述', 20],
  );
  const segs = db.all('SELECT id, page_no AS pageNo, ord, text FROM segments WHERE asset_id = ?', [assetId]);
  indexSegments(assetId, segs);

  const all = searchWorksAcross('深度学习');
  assert.equal(all.length, 1);
  assert.equal(all[0].work.no, 'ML-2.1');
  assert.equal(all[0].work.libraryKey, 'ml');
  assert.equal(all[0].work.displayNo, '2.1');
  assert.equal(all[0].work.hasText, true);
  // 收窄到不含该文献的库 → 0 命中
  assert.deepEqual(searchWorksAcross('深度学习', { library: 'sp' }), []);
  // 收窄到所在库 → 命中
  assert.equal(searchWorksAcross('深度学习', { library: 'ml' }).length, 1);
  // 标题/作者兜底命中同样尊重库作用域
  assert.deepEqual(searchWorksAcross('Signal Processing Toolkit', { library: 'ml' }), []);
  assert.equal(searchWorksAcross('Signal Processing Toolkit', { library: 'sp' }).length, 1);
});

test('lit_search 工具：library 参数校验 + 全库结果带库短标签与库内编号', async () => {
  const { tool } = await import('../services/chat/tools/lit-search.js');
  assert.throws(
    () => tool.execute({ q: '深度学习', library: 'nope' }),
    (e) => e.code === 'E_BAD_REQUEST',
  );
  const value = tool.execute({ q: '深度学习' });
  assert.equal(value.library, 'all');
  assert.equal(value.items[0].libraryKey, 'ml');
  assert.equal(value.items[0].displayNo, '2.1');
  const text = tool.render({}, value);
  assert.ok(text.includes('[ML]'), `render 应带库短标签：${text}`);
  assert.ok(text.includes('2.1'), '非默认库应用库内原文编号');
  // 单库作用域（默认库）：不加标签，沿用全局 no
  const scoped = tool.execute({ q: 'Agent 工作流', library: 'agentwf' });
  assert.equal(scoped.library, 'agentwf');
  assert.ok(scoped.total >= 1);
  const scopedText = tool.render({}, scoped);
  assert.ok(!scopedText.includes('[AGT]'), '默认库单库检索不加库标签');
  assert.ok(scopedText.includes('4.1'), '默认库沿用全局 no');
});

test.after(() => {
  db.closeDb();
  fs.rmSync(tmp, { recursive: true, force: true });
});
