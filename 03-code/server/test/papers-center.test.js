/**
 * 研究中心（v13）：中心基础（系统 / 中心论文）+ 研究文档 + 主张（claim）+ 主张-文献链接。
 *
 * 全部在 os.tmpdir() 的临时库里跑，绝不碰 data/app.db。
 * 断言五条契约：
 *   ① 迁移到 v13 后 paper_projects 有 5 个新列、paper_claims/paper_claim_links 存在；
 *   ② 中心论文只是一条引用（center_paper_work_id → works.id），改 works 立刻反映；
 *   ③ docs 必须是带 path 的数组，脏数据被拒；
 *   ④ 主张只能挂本分组里的文献引用（跨分组要报错），重复挂要报冲突；
 *   ⑤ 删主张/删分组只级联链接与主张，绝不碰 works / assets / paper_items 实体。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlit-papers-center-'));
process.env.AGENTLIT_DB = path.join(tmp, 'app.db');
process.env.AGENTLIT_DOWNLOAD_DIR = path.join(tmp, 'pdfs');

const { loadConfig, ensureDirs, applyDbSettings, config } = await import('../config.js');
const db = await import('../db.js');
const { migrate, TARGET_VERSION, schemaNeedsV13 } = await import('../migrate.js');
const { computeSortNo } = await import('../libraries.js');
const {
  paperTaxonomy,
  listProjects,
  getProject,
  createProject,
  patchProject,
  deleteProject,
  addItem,
  deleteItem,
  listClaims,
  createClaim,
  patchClaim,
  deleteClaim,
  linkClaim,
  unlinkClaim,
  centersOverview,
  CLAIM_STATUSES,
  CLAIM_RELATIONS,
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

addWork({ no: 'C-1', displayNo: '1', sectionNo: 1, section: '综述', title: 'Center Survey', year: 2023 });
addWork({ no: 'C-2', displayNo: '2', sectionNo: 1, section: '综述', title: 'Method Paper', year: 2019 });
addWork({ no: 'X-9', displayNo: '9', sectionNo: 9, section: '其他', title: 'Foreign Paper', year: 2020 });

test('v13 迁移：列与表就位，形状自检通过', () => {
  assert.equal(migration.to, TARGET_VERSION);
  assert.equal(TARGET_VERSION, 14);
  const cols = db.all('PRAGMA table_info(paper_projects)').map((c) => c.name);
  for (const c of ['center_system_path', 'center_system_label', 'center_paper_work_id', 'repo_path', 'docs']) {
    assert.ok(cols.includes(c), `paper_projects 缺少 ${c}`);
  }
  const tables = db.all("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name);
  assert.ok(tables.includes('paper_claims'));
  assert.ok(tables.includes('paper_claim_links'));
  assert.equal(schemaNeedsV13(), false);
});

test('分类表带主张状态与关系（前端不硬编码）', () => {
  const t = paperTaxonomy();
  assert.deepEqual(
    t.claimStatuses.map((s) => s.key),
    CLAIM_STATUSES.map((s) => s.key),
  );
  assert.deepEqual(
    t.claimRelations.map((s) => s.key),
    CLAIM_RELATIONS.map((s) => s.key),
  );
});

test('建组时给中心基础：系统路径 + 中心论文 + 文档', () => {
  const p = createProject({
    key: 'c-wf',
    title: '中心1 · 工作流优化',
    centerSystemPath: 'D:\\智能排故Agent开发',
    centerSystemLabel: '智能排故 Agent',
    centerPaperNo: 'C-1',
    repoPath: 'D:\\智能排故Agent开发',
    docs: [{ label: 'v3 方向', path: 'D:\\智能排故Agent开发\\v3.md', note: '修订版' }],
  });
  assert.equal(p.project.center.systemPath, 'D:\\智能排故Agent开发');
  assert.equal(p.project.center.systemLabel, '智能排故 Agent');
  assert.equal(p.project.center.paper.no, 'C-1');
  assert.equal(p.project.center.paper.title, 'Center Survey');
  assert.equal(p.project.repoPath, 'D:\\智能排故Agent开发');
  assert.equal(p.project.docs.length, 1);
  assert.equal(p.project.docs[0].label, 'v3 方向');
  assert.equal(p.project.claimCounts.total, 0);
});

test('中心论文只是引用：改 works 标题立刻反映；给 null 可清除', () => {
  db.run('UPDATE works SET title = ? WHERE no = ?', ['Center Survey (2nd ed.)', 'C-1']);
  let d = getProject('c-wf');
  assert.equal(d.project.center.paper.title, 'Center Survey (2nd ed.)');
  d = patchProject('c-wf', { centerPaperNo: '' });
  assert.equal(d.project.center.paper, null);
  d = patchProject('c-wf', { centerPaperWorkId: db.get('SELECT id FROM works WHERE no = ?', ['C-2']).id });
  assert.equal(d.project.center.paper.no, 'C-2');
});

test('docs 校验：不是数组 / 缺 path 都拒', () => {
  assert.throws(() => patchProject('c-wf', { docs: 'not-json' }), /docs/);
  assert.throws(() => patchProject('c-wf', { docs: [{ label: '无路径' }] }), /path/);
  assert.throws(() => patchProject('c-wf', { docs: 42 }), /docs/);
});

test('建主张：默认 planned，exp_refs/doc_ref 落库', () => {
  const c = createClaim('c-wf', {
    title: '节点成功率不是工作流质量的代理',
    detail: '11 个 diagnosis 提供者，成功率排序与准确率排序不一致',
    method: 'Kendall τ < 0.3 则成立',
    evidence: '待测',
    expRefs: ['E-2026-11-a'],
    docRef: 'v3.md#C1',
  });
  assert.equal(c.status, 'planned');
  assert.deepEqual(c.expRefs, ['E-2026-11-a']);
  assert.equal(c.docRef, 'v3.md#C1');
  assert.deepEqual(c.links, []);
  assert.equal(getProject('c-wf').claims.length, 1);
});

test('改主张状态与证据；非法状态 400', () => {
  const c = listClaims('c-wf')[0];
  const up = patchClaim(c.id, { status: 'supported', evidence: 'τ=0.12（n=11）' });
  assert.equal(up.status, 'supported');
  assert.equal(up.evidence, 'τ=0.12（n=11）');
  assert.throws(() => patchClaim(c.id, { status: 'done' }), /status/);
});

test('主张 ↔ 文献：按 no 挂、重复挂冲突、跨分组拒', () => {
  const claim = listClaims('c-wf')[0];
  addItem('c-wf', { no: 'C-1', role: 'core' });
  addItem('c-wf', { no: 'C-2', role: 'method' });
  const linked = linkClaim(claim.id, { no: 'C-1', relation: 'evidence', note: '主证据' });
  assert.equal(linked.relation, 'evidence');

  const after = getProject('c-wf');
  const c = after.claims.find((x) => x.id === claim.id);
  assert.equal(c.links.length, 1);
  assert.equal(c.links[0].work.no, 'C-1');
  assert.equal(c.links[0].itemRole, 'core');

  assert.throws(() => linkClaim(claim.id, { no: 'C-1' }), /已经挂/);

  // 另一个分组里的引用不能挂到本组主张上
  const other = createProject({ key: 'c-other', title: '另一个中心' });
  addItem(other.project.key, { no: 'X-9', role: 'context' });
  const otherItem = getProject('c-other').groups.flatMap((g) => g.items)[0];
  assert.throws(() => linkClaim(claim.id, { itemId: otherItem.id }), /不在该主张所属的分组/);
});

test('摘链接只删关系，不删引用；删主张级联链接但不碰 paper_items', () => {
  const claim = listClaims('c-wf')[0];
  const itemBefore = getProject('c-wf').groups.flatMap((g) => g.items).length;
  unlinkClaim(claim.id, getProject('c-wf').claims[0].links[0].itemId);
  assert.equal(getProject('c-wf').claims[0].links.length, 0);

  linkClaim(claim.id, { no: 'C-2', relation: 'method' });
  const del = deleteClaim(claim.id);
  assert.equal(del.deletedLinks, 1);
  assert.equal(listClaims('c-wf').length, 0);
  assert.equal(getProject('c-wf').groups.flatMap((g) => g.items).length, itemBefore);
  assert.equal(db.get('SELECT count(*) AS n FROM paper_claim_links').n, 0);
});

test('研究中心总览：锚点数、主张数、文档数、最近活动', () => {
  createClaim('c-wf', { title: '保真必须保序', status: 'exploring' });
  createClaim('c-wf', { title: '前缀锚定学分', status: 'planned' });
  const o = centersOverview();
  const card = o.items.find((x) => x.key === 'c-wf');
  assert.equal(card.hasCenter, true);
  assert.equal(card.claimCounts.total, 2);
  assert.equal(card.claimCounts.exploring, 1);
  assert.equal(card.docs.length, 1);
  assert.ok(card.lastActivityAt > 0);
  assert.equal(o.total.centers, 2);
  assert.equal(o.total.withAnchor, 1);
  assert.equal(o.total.claims, 2);
});

test('删分组级联主张与链接，但 works 与 paper_items 计数只减本组', () => {
  const worksBefore = db.get('SELECT count(*) AS n FROM works').n;
  const del = deleteProject('c-wf');
  assert.ok(del.deletedItems >= 2);
  assert.throws(() => listClaims('c-wf'), /不存在/); // 分组已删 → 直接 404
  assert.equal(db.get('SELECT count(*) AS n FROM works').n, worksBefore);
  assert.equal(db.get('SELECT count(*) AS n FROM paper_claims').n, 0);
});

test('不存在的主张/分组都 404', () => {
  assert.throws(() => patchClaim(999999, { title: 'x' }), /不存在/);
  assert.throws(() => deleteClaim(999999), /不存在/);
  assert.throws(() => linkClaim(999999, { no: 'C-1' }), /不存在/);
  assert.throws(() => getProject('nope'), /不存在/);
});
