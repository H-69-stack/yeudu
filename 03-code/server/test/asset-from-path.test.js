/**
 * 浏览器扩展「零直连」入库（DESIGN §7 / §10）。
 * 不起 HTTP：直接测 assertBrowserDownloadPath 与 importAssetFromPath 纯逻辑。
 * 覆盖：目录外 / 符号链接（无权限时用 junction 目录联接）/ 非 pdf / 过期 /
 *       正常导入 / move 语义与缺省 / 同内容幂等 / 冲突与 force / 总开关 /
 *       sourceUrl 剥 query+hash。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlit-frompath-'));
process.env.AGENTLIT_DB = path.join(tmp, 'app.db');
process.env.AGENTLIT_DOWNLOAD_DIR = path.join(tmp, 'pdfs');

const { loadConfig, ensureDirs, applyDbSettings, config } = await import('../config.js');
const db = await import('../db.js');
const { migrate } = await import('../migrate.js');
const { assertBrowserDownloadPath } = await import('../services/storage.js');
const { importAssetFromPath, sanitizeSourceUrl } = await import('../routes/assets.js');

loadConfig();
ensureDirs();
db.openDb(config.server.dbPath);
migrate();
applyDbSettings(db.all);

// 测试把「浏览器下载目录」指到临时目录：resolveBrowserDownloadDir() 每次调用都读 config，
// 所以这里直接改内存即可，不会碰真实 Downloads。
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
    authors: '',
    title: `测试条目 ${no}`,
    year: 2024,
    venue: '',
    type: '预印本',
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

/** 结构上可解析的最小 PDF（页数可控，注释行把体积填到 >8KB） */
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

function assetCount(workId) {
  return db.get("SELECT COUNT(*) AS n FROM assets WHERE work_id = ? AND kind = 'pdf'", [workId]).n;
}

test('目录外文件 → E_PATH_OUT_OF_SCOPE', async () => {
  const outside = path.join(tmp, 'outside.pdf');
  fs.writeFileSync(outside, makePdf());
  await assert.rejects(
    () => assertBrowserDownloadPath(outside, { rootDir: downloads }),
    (e) => e.code === 'E_PATH_OUT_OF_SCOPE',
  );
  // 前缀相同但并非同一目录（Downloads-evil）也不能被误判为「在目录内」
  const sibling = path.join(tmp, 'Downloads-evil');
  fs.mkdirSync(sibling, { recursive: true });
  const evil = path.join(sibling, 'x.pdf');
  fs.writeFileSync(evil, makePdf());
  await assert.rejects(
    () => assertBrowserDownloadPath(evil, { rootDir: downloads }),
    (e) => e.code === 'E_PATH_OUT_OF_SCOPE',
  );
});

test('字面量非法（相对路径 / 非 pdf / 目录 / 不存在）→ E_BAD_REQUEST', async () => {
  const pdf = writeDownload('literal.pdf', makePdf());
  await assert.rejects(
    () => assertBrowserDownloadPath('relative.pdf', { rootDir: downloads }),
    (e) => e.code === 'E_BAD_REQUEST',
  );
  await assert.rejects(
    () => assertBrowserDownloadPath(path.join(downloads, 'note.txt'), { rootDir: downloads }),
    (e) => e.code === 'E_BAD_REQUEST',
  );
  await assert.rejects(
    () => assertBrowserDownloadPath(downloads, { rootDir: downloads }),
    (e) => e.code === 'E_BAD_REQUEST',
  );
  await assert.rejects(
    () => assertBrowserDownloadPath(path.join(downloads, 'missing.pdf'), { rootDir: downloads }),
    (e) => e.code === 'E_BAD_REQUEST',
  );
  assert.ok(pdf);
});

test('符号链接 / 目录联接逃逸 → 拒绝', async () => {
  const outsideDir = path.join(tmp, 'outside-dir');
  fs.mkdirSync(outsideDir, { recursive: true });
  const outsideFile = path.join(outsideDir, 'secret.pdf');
  fs.writeFileSync(outsideFile, makePdf());

  let symlinkOk = false;
  const link = path.join(downloads, 'link.pdf');
  try {
    fs.symlinkSync(outsideFile, link, 'file');
    symlinkOk = true;
  } catch (e) {
    if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
  }
  if (symlinkOk) {
    await assert.rejects(
      () => assertBrowserDownloadPath(link, { rootDir: downloads }),
      (e) => e.code === 'E_PATH_OUT_OF_SCOPE',
    );
    fs.rmSync(link, { force: true });
    return;
  }
  // Windows 无创建符号链接的权限（本机实测 EPERM）：用 junction 目录联接覆盖
  // 「realpath 后必须仍在下载目录内」这条防线。
  const junction = path.join(downloads, 'escape.pdf');
  fs.symlinkSync(outsideDir, junction, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    await assert.rejects(
      () => assertBrowserDownloadPath(path.join(junction, 'secret.pdf'), { rootDir: downloads }),
      (e) => e.code === 'E_PATH_OUT_OF_SCOPE',
    );
    // 联接本身也是链接 → 直接按符号链接拒绝
    await assert.rejects(
      () => assertBrowserDownloadPath(junction, { rootDir: downloads }),
      (e) => e.code === 'E_PATH_OUT_OF_SCOPE',
    );
  } finally {
    fs.rmSync(junction, { recursive: true, force: true });
  }
});

test('非 PDF 内容 → E_NOT_PDF，且不产生 asset、不留临时文件', async () => {
  const workId = insertWork('9.3');
  const fake = writeDownload('fake.pdf', Buffer.from(`<html>${'x'.repeat(20000)}</html>`));
  await assert.rejects(
    () => importAssetFromPath({ no: '9.3', srcPath: fake }),
    (e) => e.code === 'E_NOT_PDF',
  );
  assert.equal(assetCount(workId), 0);
  assert.equal(fs.readdirSync(path.join(config.download.downloadDir, '.tmp')).length, 0);
});

test('过期文件 → E_BAD_REQUEST（mtime 超出 maxAgeMs）', async () => {
  insertWork('9.4');
  const old = writeDownload('old.pdf', makePdf());
  const past = Date.now() - 2 * 86400000;
  fs.utimesSync(old, past / 1000, past / 1000);
  await assert.rejects(
    () => importAssetFromPath({ no: '9.4', srcPath: old }),
    (e) => e.code === 'E_BAD_REQUEST' && e.detail && e.detail.maxAgeMs === 86400000,
  );
});

test('正常导入：201、源文件保留、asset 记为 browser 来源', async () => {
  const workId = insertWork('9.5');
  const src = writeDownload('paper.pdf', makePdf(1));
  const out = await importAssetFromPath({
    no: '9.5',
    srcPath: src,
    // 带签名 token 的页面 URL：落库前必须剥成 origin + pathname（DESIGN §7 第 8 条）
    sourceUrl: 'https://example.com/paper.pdf?md5=secret&pid=token#section',
  });
  assert.equal(out.status, 201);
  assert.equal(out.body.pageCount, 1);
  assert.equal(out.body.replaced, false);
  assert.equal(out.body.moved, false);
  assert.match(out.body.relPath, /^9\.5__.+\.pdf$/);
  assert.ok(fs.existsSync(src), 'move=false 时源文件必须保留');
  assert.ok(fs.existsSync(path.join(config.download.downloadDir, out.body.relPath)));
  const row = db.get("SELECT * FROM assets WHERE work_id = ? AND kind = 'pdf'", [workId]);
  assert.equal(row.id, out.body.assetId);
  assert.equal(row.source, 'browser');
  assert.equal(row.source_url, 'https://example.com/paper.pdf');
  assert.equal(row.file_state, 'present');
  assert.equal(row.page_count, 1);
  assert.equal(row.file_size, out.body.fileSize);
});

test('sanitizeSourceUrl：剥 query/hash、限协议与长度', () => {
  assert.equal(
    sanitizeSourceUrl('https://doi.org/10.1/x?token=abc#frag'),
    'https://doi.org/10.1/x',
  );
  assert.equal(sanitizeSourceUrl('http://example.com'), 'http://example.com/');
  // userinfo 不进 origin，等于顺带丢弃凭证
  assert.equal(sanitizeSourceUrl('ftp://example.com/a.pdf'), null);
  assert.equal(sanitizeSourceUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeSourceUrl(''), null);
  assert.equal(sanitizeSourceUrl('https://example.com/' + 'a'.repeat(2100)), null);
  assert.equal(sanitizeSourceUrl(null), null);
});

test('move=true：入库成功后删源；失败时源文件必须保留', async () => {
  const workId = insertWork('9.6');
  const src = writeDownload('move-me.pdf', makePdf(2));
  const out = await importAssetFromPath({ no: '9.6', srcPath: src, move: true });
  assert.equal(out.status, 201);
  assert.equal(out.body.moved, true);
  assert.equal(fs.existsSync(src), false, 'move=true 时源文件应被删除');
  assert.ok(fs.existsSync(path.join(config.download.downloadDir, out.body.relPath)));

  const bad = writeDownload('move-bad.pdf', Buffer.from(`<html>${'x'.repeat(20000)}</html>`));
  await assert.rejects(
    () => importAssetFromPath({ no: '9.6', srcPath: bad, move: true, force: true }),
    (e) => e.code === 'E_NOT_PDF',
  );
  assert.ok(fs.existsSync(bad), '校验失败不得删除源文件');
  assert.equal(assetCount(workId), 1);
});

test('同内容重复导入 → 200 sameContent，不产生第二份；move 仍生效', async () => {
  const workId = insertWork('9.7');
  const pdf = makePdf(1);
  const first = writeDownload('idem.pdf', pdf);
  const r1 = await importAssetFromPath({ no: '9.7', srcPath: first });
  assert.equal(r1.status, 201);

  const second = writeDownload('idem-again.pdf', pdf);
  const r2 = await importAssetFromPath({ no: '9.7', srcPath: second, move: true });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.sameContent, true);
  assert.equal(r2.body.replaced, false);
  assert.equal(r2.body.assetId, r1.body.assetId);
  assert.equal(r2.body.moved, true);
  assert.equal(fs.existsSync(second), false);
  assert.equal(assetCount(workId), 1);
});

test('已有不同内容：未 force → 409；force → 200 replaced 并换文件', async () => {
  const workId = insertWork('9.8');
  const first = writeDownload('conflict.pdf', makePdf(1));
  const r1 = await importAssetFromPath({ no: '9.8', srcPath: first });
  assert.equal(r1.status, 201);

  const other = writeDownload('conflict-v2.pdf', makePdf(2));
  await assert.rejects(
    () => importAssetFromPath({ no: '9.8', srcPath: other }),
    (e) => e.code === 'E_CONFLICT' && e.detail.assetId === r1.body.assetId,
  );
  assert.equal(assetCount(workId), 1);

  const r2 = await importAssetFromPath({ no: '9.8', srcPath: other, force: true });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.replaced, true);
  assert.equal(r2.body.pageCount, 2);
  assert.equal(assetCount(workId), 1);
  const row = db.get("SELECT * FROM assets WHERE work_id = ? AND kind = 'pdf'", [workId]);
  assert.equal(row.page_count, 2);
  assert.ok(fs.existsSync(path.join(config.download.downloadDir, r2.body.relPath)));
});

test('move 缺省 false：配置 move=true 也不能隐式删源（契约优先）', async () => {
  insertWork('9.10');
  const src = writeDownload('keep-by-default.pdf', makePdf(1));
  config.download.importFromPath.move = true;
  try {
    const out = await importAssetFromPath({ no: '9.10', srcPath: src });
    assert.equal(out.status, 201);
    assert.equal(out.body.moved, false);
    assert.ok(fs.existsSync(src), '客户端未显式 move=true 时源文件必须保留');
  } finally {
    config.download.importFromPath.move = false;
  }
});

test('总开关关闭 → E_UNSUPPORTED', async () => {
  insertWork('9.9');
  const src = writeDownload('disabled.pdf', makePdf());
  config.download.importFromPath.enabled = false;
  try {
    await assert.rejects(
      () => importAssetFromPath({ no: '9.9', srcPath: src }),
      (e) => e.code === 'E_UNSUPPORTED',
    );
  } finally {
    config.download.importFromPath.enabled = true;
  }
});
