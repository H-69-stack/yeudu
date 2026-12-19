/**
 * 论文库（v12）：分组 / 引用 / 写作角色 / PDF 共用。
 *
 * 全部在 os.tmpdir() 的临时库里跑，绝不碰 data/app.db。
 * 断言三条契约：
 *   ① 引用不复制题录 —— paper_items 只有 work_id，改 works 立刻反映到论文库；
 *   ② PDF 共用 —— 同一篇被多个分组引用时，works / assets 仍然各只有 1 行；
 *   ③ 删分组/删引用绝不碰文献库实体。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlit-papers-'));
process.env.AGENTLIT_DB = path.join(tmp, 'app.db');
process.env.AGENTLIT_DOWNLOAD_DIR = path.join(tmp, 'pdfs');

const { loadConfig, ensureDirs, applyDbSettings, config } = await import('../config.js');
const db = await import('../db.js');
const { migrate, TARGET_VERSION } = await import('../migrate.js');
const { computeSortNo } = await import('../libraries.js');
const {
  paperTaxonomy,
  papersOverview,
  listProjects,
  getProject,
  createProject,
  patchProject,
  deleteProject,
  addItem,
  patchItem,
  deleteItem,
  PAPER_ROLES,
} = await import('../services/papers.js');

loadConfig();
ensureDirs();
db.openDb(config.server.dbPath);
const migration = migrate();
applyDbSettings(db.all);

const now = Date.now();

function addWork(w) {
  const id = db.run(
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
      w.type || '',
      w.note || '',
      null,
      w.doi || null,
      null,
      null,
      '',
      w.library,
      w.displayNo,
      computeSortNo(w.sectionNo, w.seq),
      'import',
      '[]',
      now,
      now,
    ],
  ).lastInsertRowid;
  return id;
}

/** 造一个「有 PDF」的资产：file_state=present 才会被算进 withPdf */
function addPdf(workId, relPath, pages = 12) {
  return db.run(
    `INSERT INTO assets(work_id, kind, storage_rel_path, file_size, file_sha256, page_count,
                        file_state, extract_status, extract_version, created_at, updated_at)
     VALUES(?, 'pdf', ?, 1024, ?, ?, 'present', 'ready', 1, ?, ?)`,
    [workId, relPath, `sha-${workId}`, pages, now, now],
  ).lastInsertRowid;
}

// 三条文献：两条有 PDF，一条没有
const wA = addWork({ no: '4.1', library: 'agentwf', displayNo: '4.1', sectionNo: 4, seq: 1, section: '4 LLM Agent 工作流', title: '工作流自动生成综述', year: 2024, doi: '10.1000/a' });
const wB = addWork({ no: 'ML-1.1', library: 'ml', displayNo: '1.1', sectionNo: 1, seq: 1, section: '1 基础方法', title: 'Model Compression Survey', year: 2020, doi: '10.1000/b' });
const wC = addWork({ no: 'SP-3', library: 'sp', displayNo: '3', sectionNo: 3, seq: 3, section: '3 信号处理', title: 'Signal Denoising Toolkit', year: 1999 });
addPdf(wA, 'pdfs/4.1__workflow-survey.pdf', 30);
addPdf(wB, 'pdfs/ML-1.1__compression-survey.pdf', 44);

test('迁移：v13 后论文库与研究中心表就位，版本号同步', () => {
  assert.equal(TARGET_VERSION, 14);
  assert.equal(db.userVersion(), 14);
  const names = db
    .all("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('paper_projects','paper_items')")
    .map((r) => r.name)
    .sort();
  assert.deepEqual(names, ['paper_items', 'paper_projects']);
  assert.equal(migration.to, 14);
  // 索引也在（v13 起加了主张相关三个，v14 起加了步骤板一个）
  const idx = db
    .all("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_paper_%'")
    .map((r) => r.name)
    .sort();
  assert.deepEqual(idx, [
    'idx_paper_claim_links_claim',
    'idx_paper_claim_links_item',
    'idx_paper_claims_project',
    'idx_paper_items_project',
    'idx_paper_items_state',
    'idx_paper_items_work',
    'idx_paper_steps_project',
  ]);
});

test('taxonomy：四个写作角色按论文论证顺序排列', () => {
  const t = paperTaxonomy();
  assert.deepEqual(
    t.roles.map((r) => r.key),
    ['core', 'method', 'baseline', 'context'],
  );
  assert.deepEqual(
    t.states.map((s) => s.key),
    ['candidate', 'picked', 'dropped'],
  );
  assert.deepEqual(
    t.readStates.map((s) => s.key),
    ['unread', 'skimming', 'read', 'extracted'],
  );
});

test('createProject：建组、自动 key、重复 key 冲突', () => {
  const p = createProject({ key: 'd1-wf', title: '方向1 · 工作流优化', direction: '工作流的自动生成与优化' });
  assert.equal(p.project.key, 'd1-wf');
  assert.equal(p.project.status, 'candidate');
  assert.equal(p.stats.total, 0);
  assert.equal(p.groups.length, 4);

  // 不给 key 时用标题 slug；纯中文标题退化成 p-xxx
  const p2 = createProject({ title: 'Lightweight Edge' });
  assert.equal(p2.project.key, 'lightweight-edge');
  const p3 = createProject({ title: '纯中文标题' });
  assert.match(p3.project.key, /^p-[a-z0-9]+$/);

  assert.throws(() => createProject({ key: 'd1-wf', title: '重复' }), /已存在/);
  assert.throws(() => createProject({ key: 'Bad_Key', title: 'x' }), /key/);
  assert.throws(() => createProject({ title: '  ' }), /title/);
});

test('addItem：按 no 挂载，按写作角色分节且顺序稳定', () => {
  createProject({ key: 'd2-light', title: '方向2 · 轻量化' });
  // 故意乱序挂载，验证分组顺序由枚举决定、不受插入顺序影响
  addItem('d1-wf', { no: 'SP-3', role: 'context' });
  addItem('d1-wf', { no: '4.1', role: 'core', state: 'picked', roleNote: '直接改进对象' });
  addItem('d1-wf', { no: 'ML-1.1', role: 'method', reuse: '第 3 节的量化表' });

  const full = getProject('d1-wf');
  assert.deepEqual(
    full.groups.map((g) => g.role),
    ['core', 'method', 'baseline', 'context'],
  );
  assert.equal(full.groups[0].items[0].work.title, '工作流自动生成综述');
  assert.equal(full.groups[0].items[0].roleNote, '直接改进对象');
  assert.equal(full.groups[1].items[0].reuse, '第 3 节的量化表');
  assert.equal(full.groups[3].items[0].work.no, 'SP-3');
  assert.equal(full.groups[2].items.length, 0);
  assert.equal(full.stats.total, 3);
  assert.equal(full.stats.withPdf, 2);
  assert.equal(full.stats.missingPdf, 1);
  assert.deepEqual(full.stats.byRole, { core: 1, method: 1, baseline: 0, context: 1 });
});

test('引用不复制题录：改 works 立刻反映到论文库', () => {
  db.run('UPDATE works SET title = ? WHERE id = ?', ['工作流自动生成综述（2025 修订版）', wA]);
  const full = getProject('d1-wf');
  const item = full.groups[0].items[0];
  assert.equal(item.work.title, '工作流自动生成综述（2025 修订版）');
  // 论文库自己那张表里没有任何标题字段
  const cols = db.all('PRAGMA table_info(paper_items)').map((c) => c.name);
  assert.ok(!cols.includes('title'));
  assert.ok(!cols.includes('storage_rel_path'));
});

test('PDF 共用：同一篇挂进两个分组，works / assets 仍各只有 1 行', () => {
  createProject({ key: 'fusion', title: '融合 · 四方向创新点' });
  addItem('d2-light', { no: 'ML-1.1', role: 'baseline' }); // 同一篇在另一组的另一种角色
  addItem('fusion', { no: 'ML-1.1', role: 'core' });
  addItem('fusion', { no: '4.1', role: 'method' });

  const before = db.get('SELECT count(*) AS n FROM works WHERE id = ?', [wB]).n;
  assert.equal(before, 1);
  const assets = db.all('SELECT id, storage_rel_path FROM assets WHERE work_id = ?', [wB]);
  assert.equal(assets.length, 1);
  assert.equal(assets[0].storage_rel_path, 'pdfs/ML-1.1__compression-survey.pdf');

  // 两个分组都指向同一个 asset_id，且文件路径一字不差
  const inWf = getProject('d1-wf').groups.flatMap((g) => g.items).find((i) => i.work.no === 'ML-1.1');
  const inFusion = getProject('fusion').groups.flatMap((g) => g.items).find((i) => i.work.no === 'ML-1.1');
  assert.equal(inWf.work.assetId, inFusion.work.assetId);
  assert.equal(inWf.workId, inFusion.workId);

  const ov = papersOverview();
  assert.equal(ov.total.sharedWorks, 2); // 4.1 与 ML-1.1 都被两组引用
  assert.equal(ov.total.works, 3);
});

test('addItem：重复挂载同一篇 → 冲突；未知编号 → 404；非法角色 → 400', () => {
  assert.throws(() => addItem('d1-wf', { no: '4.1', role: 'core' }), /已在这个论文分组里/);
  assert.throws(() => addItem('d1-wf', { no: 'NOPE-9.9' }), /文献不存在/);
  assert.throws(() => addItem('d1-wf', { workId: 999999 }), /文献不存在/);
  assert.throws(() => addItem('d1-wf', { no: 'SP-3', role: 'related' }), /role/);
  assert.throws(() => addItem('d1-wf', { no: 'SP-3', state: 'maybe' }), /state/);
  assert.throws(() => addItem('nope', { no: 'SP-3' }), /论文分组不存在/);
});

test('patchItem：改角色会换小节，改 state 只影响标记', () => {
  const full = getProject('d1-wf');
  const sp = full.groups[3].items.find((i) => i.work.no === 'SP-3');
  const moved = patchItem(sp.id, { role: 'baseline', readStatus: 'read', gap: '只做单通道，本文做多通道' });
  assert.equal(moved.role, 'baseline');
  assert.equal(moved.readStatus, 'read');
  assert.equal(moved.gap, '只做单通道，本文做多通道');

  const after = getProject('d1-wf');
  assert.equal(after.groups[3].items.length, 0);
  assert.equal(after.groups[2].items.some((i) => i.work.no === 'SP-3'), true);
  assert.equal(after.stats.byReadStatus.read, 1);

  // 候选 → 排除：不计入 total，但仍留在列表里（留痕不删）
  const marked = patchItem(sp.id, { state: 'dropped' });
  assert.equal(marked.state, 'dropped');
  const dropped = getProject('d1-wf');
  assert.equal(dropped.stats.dropped, 1);
  assert.equal(dropped.groups[2].items.length, 1, '排除的条目仍要显示');
  assert.equal(dropped.stats.total, 2, '排除后不计入有效条目数');

  assert.throws(() => patchItem(sp.id, { readStatus: 'vibes' }), /readStatus/);
  assert.throws(() => patchItem(999999, { role: 'core' }), /条目不存在/);
});

test('patchProject：改标题/方向/状态，key 不可变', () => {
  const p = patchProject('fusion', { title: '融合 · 四方向创新点（暂定）', status: 'active' });
  assert.equal(p.project.title, '融合 · 四方向创新点（暂定）');
  assert.equal(p.project.status, 'active');
  assert.equal(p.project.key, 'fusion');
  assert.throws(() => patchProject('fusion', { status: 'shipping' }), /status/);
  // 空 body 是幂等的
  assert.equal(patchProject('fusion', {}).project.key, 'fusion');
});

test('deleteItem / deleteProject：只删引用关系，文献库实体与 PDF 原样', () => {
  const fusion = getProject('fusion');
  const first = fusion.groups.flatMap((g) => g.items)[0];
  const removed = deleteItem(first.id);
  assert.equal(removed.workId, first.workId);
  assert.equal(db.get('SELECT count(*) AS n FROM works WHERE id = ?', [first.workId]).n, 1);
  assert.equal(db.get('SELECT count(*) AS n FROM assets WHERE work_id = ?', [first.workId]).n, 1);

  const out = deleteProject('fusion');
  assert.equal(out.key, 'fusion');
  assert.ok(out.deletedItems >= 1);
  assert.throws(() => getProject('fusion'), /论文分组不存在/);
  // 文献库不受影响：3 条 works、2 个 PDF 都还在
  assert.equal(db.get('SELECT count(*) AS n FROM works').n, 3);
  assert.equal(db.get("SELECT count(*) AS n FROM assets WHERE file_state = 'present'").n, 2);
  // 挂在别的分组的引用也还在
  const wfAfter = getProject('d1-wf');
  assert.equal(wfAfter.stats.total, 2, 'SP-3 已排除，不算有效条目');
  assert.equal(wfAfter.stats.dropped, 1);
});

test('listProjects：计数与排序，放弃的分组依然可见', () => {
  createProject({ key: 'zz-dropped', title: '已放弃的选题' });
  patchProject('zz-dropped', { status: 'dropped' });
  const items = listProjects();
  const keys = items.map((p) => p.key);
  assert.equal(keys.includes('zz-dropped'), true, '放弃的选题也要留在侧栏，不能凭空消失');
  const wf = items.find((p) => p.key === 'd1-wf');
  assert.equal(wf.counts.total, 2);
  assert.equal(wf.counts.withPdf, 2);
  assert.equal(wf.counts.dropped, 1);
  // sort_no 升序
  const sorts = items.map((p) => p.sortNo);
  assert.deepEqual(sorts, [...sorts].sort((a, b) => a - b));
});

test('PAPER_ROLES 的中文标签齐全（侧栏与分组标题直接用）', () => {
  // v14 起语义换成「研究中心」的四节：基座 / 拼接件 / 学习清单两档。
  // role 键沿用 core/method/baseline/context，因为 paper_items.role 有 CHECK 约束。
  assert.deepEqual(
    PAPER_ROLES.map((r) => r.label),
    ['基座论文', '拼接件', '学习清单 · 必读', '学习清单 · 延伸'],
  );
  for (const r of PAPER_ROLES) assert.ok(r.hint && r.hint.length > 4);
});
