/**
 * 从下载目录认领并入库（POST /works/:no/asset/from-downloads）。
 * 为什么需要这条：有些条目的原文链本身就是 PDF 直链，点「进入网页」就直接下载，
 * 浏览器不会停在可注入脚本的详情页 → 油猴脚本永远等不到菜单点击。
 * 这里负责「文件已经在下载夹里」的那一步：按标识符/标题认出是哪篇，再复用 from-path 入库。
 *
 * 重点回归：宁可不认，也不能把别的 PDF 塞进这条记录。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlit-fromdl-'));
process.env.AGENTLIT_DB = path.join(tmp, 'app.db');
process.env.AGENTLIT_DOWNLOAD_DIR = path.join(tmp, 'pdfs');

const { loadConfig, ensureDirs, applyDbSettings, config } = await import('../config.js');
const db = await import('../db.js');
const { migrate } = await import('../migrate.js');
const {
  importAssetFromDownloads,
  matchDownloadsForWork,
  titleTokens,
  workIdKeys,
} = await import('../routes/assets.js');

loadConfig();
ensureDirs();
db.openDb(config.server.dbPath);
migrate();
applyDbSettings(db.all);

const downloads = path.join(tmp, 'Downloads');
fs.mkdirSync(downloads, { recursive: true });
config.download.browserDownloadDir = downloads;
config.download.importFromPath = { enabled: true, maxAgeMs: 86400000, move: false };

function insertWork(no, extra = {}) {
  const now = Date.now();
  const row = {
    no,
    section_no: 9,
    section: '9 测试专题',
    authors: 'OpenAI',
    title: `测试条目 ${no}`,
    year: 2025,
    venue: '',
    type: '非同行评审',
    note: '',
    arxiv_id: null,
    doi: null,
    isbn: null,
    link: null,
    source_note: '',
    ...extra,
  };
  db.run(
    `INSERT INTO works(no, section_no, section, authors, title, year, venue, type, note, arxiv_id, doi, isbn, link,
                       source_note, origin, fields_locked, retired, created_at, updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'import', '[]', 0, ?, ?)`,
    [
      row.no, row.section_no, row.section, row.authors, row.title, row.year, row.venue, row.type, row.note,
      row.arxiv_id, row.doi, row.isbn, row.link, row.source_note, now, now,
    ],
  );
  return db.get('SELECT id FROM works WHERE no = ?', [no]).id;
}

/** 结构上可解析的最小 PDF */
function makePdf(pages = 1, padTo = 9000) {
  const kids = Array.from({ length: pages }, (_, i) => `${i + 3} 0 R`).join(' ');
  const pageObjs = Array.from(
    { length: pages },
    (_, i) => `${i + 3} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n`,
  ).join('');
  let body =
    '%PDF-1.4\n' +
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
    `2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${pages} >>\nendobj\n` +
    pageObjs;
  while (Buffer.byteLength(body, 'latin1') < padTo) body += `% ${'x'.repeat(78)}\n`;
  body += 'trailer\n<< /Root 1 0 R >>\n%%EOF\n';
  return Buffer.from(body, 'latin1');
}

function writeDownload(name, buf) {
  const abs = path.join(downloads, name);
  fs.writeFileSync(abs, buf);
  return abs;
}

const file = (name, mtimeMs = Date.now()) => ({ path: path.join(downloads, name), name, size: 9000, mtimeMs });

test('titleTokens：去掉虚词，留下能认文件的词', () => {
  assert.deepEqual(titleTokens('A Practical Guide to Building Agents (PDF)'), [
    'practical', 'guide', 'building', 'agents',
  ]);
});

test('workIdKeys：arXiv / DOI 全文 / DOI 尾段', () => {
  assert.deepEqual(workIdKeys({ arxiv_id: '2505.10468' }), ['2505.10468']);
  assert.deepEqual(workIdKeys({ doi: '10.1002/advs.2023001' }), ['10.1002/advs.2023001', 'advs.2023001']);
  assert.deepEqual(workIdKeys({}), []);
});

test('matchDownloadsForWork：文件名带 arXiv 号 → 强命中', () => {
  const work = { title: 'AI Agents vs. Agentic AI', arxiv_id: '2505.10468', doi: null };
  const out = matchDownloadsForWork({
    work,
    files: [file('old.pdf'), file('2505.10468v5.pdf'), file('2402.01680v2.pdf')],
  });
  assert.equal(out.best.matchedBy, 'id');
  assert.equal(out.best.file.name, '2505.10468v5.pdf');
});

test('matchDownloadsForWork：没有标识符时按标题认（≥2 词且明显领先）', () => {
  const work = { title: 'A Practical Guide to Building Agents (PDF)', arxiv_id: null, doi: null };
  const out = matchDownloadsForWork({ work, files: [file('a-practical-guide-to-building-agents.pdf')] });
  assert.equal(out.best.matchedBy, 'title');
});

test('matchDownloadsForWork：标题只糊上一个词 / 两个文件并列 → 一律不认', () => {
  const work = { title: 'A Practical Guide to Building Agents (PDF)', arxiv_id: null, doi: null };
  assert.equal(matchDownloadsForWork({ work, files: [file('agents-of-chaos.pdf')] }).best, null);
  const tie = matchDownloadsForWork({
    work,
    files: [file('building-agents-a.pdf'), file('building-agents-b.pdf')],
  });
  assert.equal(tie.best, null);
  assert.equal(tie.candidates.length, 2);
});

test('matchDownloadsForWork：同一篇的多个副本并列 → 取最新那个，而不是一律拒绝', () => {
  const work = { title: 'A Practical Guide to Building Agents (PDF)', arxiv_id: null, doi: null };
  const out = matchDownloadsForWork({
    work,
    files: [
      file('a-practical-guide-to-building-agents.pdf', 1000),
      file('a-practical-guide-to-building-agents (1).pdf', 2000),
    ],
  });
  // 两份都是同一篇的副本：认得出，且拿最新下的那份（用户重复点下载的常见情形）
  assert.equal(out.best.matchedBy, 'title');
  assert.equal(out.best.file.name, 'a-practical-guide-to-building-agents (1).pdf');
});

test('importAssetFromDownloads：靠标题认领并入库，文件名写进返回值', async () => {
  insertWork('9.1', { title: 'A Practical Guide to Building Agents (PDF)', link: 'https://cdn.example.org/guide.pdf' });
  writeDownload('a-practical-guide-to-building-agents.pdf', makePdf(34));
  const out = await importAssetFromDownloads({ no: '9.1' });
  assert.equal(out.status, 201);
  assert.equal(out.matchedBy, 'title');
  assert.equal(out.fileName, 'a-practical-guide-to-building-agents.pdf');
  assert.equal(out.body.pageCount, 34);
  assert.equal(out.body.moved, false);
  // 缺省不删用户下载目录里的文件
  assert.equal(fs.existsSync(path.join(downloads, 'a-practical-guide-to-building-agents.pdf')), true);
});

test('importAssetFromDownloads：认不出就报 E_NOT_FOUND，绝不乱收（带上候选）', async () => {
  insertWork('9.2', { title: 'Something Entirely Different' });
  writeDownload('unrelated-notes.pdf', makePdf(2));
  await assert.rejects(
    () => importAssetFromDownloads({ no: '9.2' }),
    (e) => e.code === 'E_NOT_FOUND' && Array.isArray(e.detail.candidates),
  );
});

test('importAssetFromDownloads：move=true 才删源文件', async () => {
  insertWork('9.3', { title: 'Practical Building Agents Handbook' });
  const abs = writeDownload('practical-building-agents-handbook.pdf', makePdf(3));
  const out = await importAssetFromDownloads({ no: '9.3', move: true });
  assert.equal(out.status, 201);
  assert.equal(out.body.moved, true);
  assert.equal(fs.existsSync(abs), false);
});
