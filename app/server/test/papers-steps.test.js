/**
 * 研究步骤板（v14）：paper_steps —— 一个中心「做到哪一步」的唯一事实源。
 *
 * 全部在 os.tmpdir() 的临时库里跑，绝不碰 data/app.db。
 * 断言五条契约：
 *   ① 迁移到 v14 后 paper_steps 存在，形状自检 schemaNeedsV14() 通过；
 *   ② 新建步骤按 seq 排序；不给 seq 自动接在最后；
 *   ③ 状态进出 doing/done 自动补 started_at / done_at，退回 todo 清掉 done_at；
 *   ④ 进度统计：done/total 与 current（doing 优先）；
 *   ⑤ 删步骤只删那一步，不动 works / paper_items / claims；删分组级联删步骤。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlit-papers-steps-'));
process.env.AGENTLIT_DB = path.join(tmp, 'app.db');
process.env.AGENTLIT_DOWNLOAD_DIR = path.join(tmp, 'pdfs');

const { loadConfig, ensureDirs, applyDbSettings, config } = await import('../config.js');
const db = await import('../db.js');
const { migrate, TARGET_VERSION, schemaNeedsV14 } = await import('../migrate.js');
const { computeSortNo } = await import('../libraries.js');
const {
  paperTaxonomy,
  createProject,
  getProject,
  deleteProject,
  addItem,
  listSteps,
  createStep,
  patchStep,
  deleteStep,
  centersOverview,
  STEP_STATUSES,
} = await import('../services/papers.js');

loadConfig();
ensureDirs();
db.openDb(config.server.dbPath);
const migration = migrate();
applyDbSettings(db.all);

const now = Date.now();

function addWork(w) {
  return Number(
    db.run(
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
        w.library || 'agentwf',
        w.displayNo || w.no,
        computeSortNo(w.sectionNo, w.seq == null ? 1 : w.seq),
        'import',
        '[]',
        now,
        now,
      ],
    ).lastInsertRowid,
  );
}

const W1 = addWork({ no: 'S-1', displayNo: '1', sectionNo: 1, section: '综述', title: 'Base Paper', year: 2024 });

test('v14 迁移：paper_steps 就位，形状自检通过', () => {
  assert.equal(migration.to, TARGET_VERSION);
  assert.equal(TARGET_VERSION, 14);
  const tables = db.all("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name);
  assert.ok(tables.includes('paper_steps'));
  assert.equal(schemaNeedsV14(), false);
});

test('分类表带步骤状态（前端不硬编码）', () => {
  const t = paperTaxonomy();
  assert.deepEqual(
    t.stepStatuses.map((s) => s.key),
    STEP_STATUSES.map((s) => s.key),
  );
});

test('建步骤：不给 seq 接在最后，给 seq 按数值排', () => {
  const p = createProject({ key: 'steps-a', title: '步骤测试 A' });
  const s1 = createStep('steps-a', { title: '读透基座', output: '笔记' });
  const s2 = createStep('steps-a', { title: '复现基座' });
  const s3 = createStep('steps-a', { title: '定位缺口', seq: 5 });
  assert.equal(s1.seq, 1);
  assert.equal(s2.seq, 2);
  assert.equal(s3.seq, 5, '显式 seq 生效');
  const { steps, stats } = listSteps('steps-a');
  assert.deepEqual(
    steps.map((s) => s.title),
    ['读透基座', '复现基座', '定位缺口'],
  );
  assert.equal(stats.total, 3);
  assert.equal(stats.todo, 3);
  assert.equal(p.project.key, 'steps-a', 'createProject 返回的是完整视图');
});

test('状态流转：doing/done 补时间戳，退回 todo 清 done_at', () => {
  createProject({ key: 'steps-b', title: '步骤测试 B' });
  const s = createStep('steps-b', { title: '设计创新点' });
  const doing = patchStep(s.id, { status: 'doing' });
  assert.ok(doing.startedAt, 'doing 应写 started_at');
  assert.equal(doing.doneAt, null);
  const done = patchStep(s.id, { status: 'done' });
  assert.ok(done.doneAt, 'done 应写 done_at');
  const back = patchStep(s.id, { status: 'todo' });
  assert.equal(back.doneAt, null, '退回 todo 应清空 done_at');
  assert.ok(back.startedAt, '起步时间保留（回看第一次开工）');
});

test('非法状态被拒', () => {
  createProject({ key: 'steps-c', title: '步骤测试 C' });
  const s = createStep('steps-c', { title: '实现' });
  assert.throws(() => patchStep(s.id, { status: 'finished' }), /status 必须是/);
});

test('进度统计：done/total 与 current（doing 优先）', () => {
  createProject({ key: 'steps-d', title: '步骤测试 D' });
  const a = createStep('steps-d', { title: '一' });
  const b = createStep('steps-d', { title: '二' });
  const c = createStep('steps-d', { title: '三' });
  patchStep(a.id, { status: 'done' });
  patchStep(c.id, { status: 'doing' });
  const { stats } = listSteps('steps-d');
  assert.equal(stats.total, 3);
  assert.equal(stats.done, 1);
  assert.equal(stats.doing, 1);
  assert.equal(stats.progress, 33);
  assert.equal(stats.current.title, '三', 'doing 比未开始的「二」优先作为当前步骤');
  assert.equal(b.status, 'todo');
});

test('blocked 计入统计并保留 note', () => {
  createProject({ key: 'steps-e', title: '步骤测试 E' });
  const s = createStep('steps-e', { title: '复现' });
  const blocked = patchStep(s.id, { status: 'blocked', note: '缺权重文件' });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.note, '缺权重文件');
  const { stats } = listSteps('steps-e');
  assert.equal(stats.blocked, 1);
});

test('getProject 带 steps 与 stepStats', () => {
  createProject({ key: 'steps-f', title: '步骤测试 F' });
  createStep('steps-f', { title: '读透基座', output: '一页笔记' });
  const view = getProject('steps-f');
  assert.equal(view.steps.length, 1);
  assert.equal(view.steps[0].output, '一页笔记');
  assert.equal(view.stepStats.total, 1);
  assert.equal(view.stepStats.current.title, '读透基座');
});

test('删步骤只删那一步，不动文献；删分组级联删步骤', () => {
  const p = createProject({ key: 'steps-g', title: '步骤测试 G' });
  assert.equal(p.project.key, 'steps-g');
  addItem('steps-g', { workId: W1, role: 'core' });
  const s1 = createStep('steps-g', { title: '一' });
  createStep('steps-g', { title: '二' });
  deleteStep(s1.id);
  assert.equal(listSteps('steps-g').steps.length, 1);
  assert.equal(getProject('steps-g').groups[0].items.length, 1, '删步骤不该动 paper_items');
  assert.equal(db.get('SELECT count(*) AS n FROM works').n, 1, '更不该动 works');

  const pid = db.get('SELECT id FROM paper_projects WHERE key = ?', ['steps-g']).id;
  deleteProject('steps-g');
  const left = db.get('SELECT count(*) AS n FROM paper_steps WHERE project_id = ?', [pid]).n;
  assert.equal(left, 0, '删分组应级联删步骤');
  assert.equal(db.get('SELECT count(*) AS n FROM works').n, 1);
});

test('centersOverview 带 stepStats 与总计数', () => {
  createProject({ key: 'steps-h', title: '步骤测试 H' });
  const s = createStep('steps-h', { title: '读透基座' });
  patchStep(s.id, { status: 'done' });
  const ov = centersOverview();
  const card = ov.items.find((p) => p.key === 'steps-h');
  assert.ok(card);
  assert.equal(card.stepStats.total, 1);
  assert.equal(card.stepStats.done, 1);
  assert.ok(ov.total.steps >= 1);
  assert.ok(ov.total.stepsDone >= 1);
});
