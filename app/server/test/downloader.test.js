/**
 * 下载状态机（离线部分，§9.1.2 / §15.2）。
 * 不起网络：只覆盖幂等检查、needs_manual 判定、状态冲突，不发真实下载请求。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlit-dl-'));
process.env.AGENTLIT_DB = path.join(tmp, 'app.db');
process.env.AGENTLIT_DOWNLOAD_DIR = path.join(tmp, 'pdfs');

const { loadConfig, ensureDirs, applyDbSettings, config } = await import('../config.js');
const db = await import('../db.js');
const { migrate } = await import('../migrate.js');
const {
  createDownload,
  getJob,
  listJobs,
  retryJob,
  classifyBlockedResponse,
  looksLikeRateLimitHint,
  clearHostCooldowns,
  hostCooldownSnapshot,
} = await import('../services/downloader.js');

loadConfig();
ensureDirs();
db.openDb(config.server.dbPath);
migrate();
applyDbSettings(db.all);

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

test('三无条目（无 arxiv/doi/link）→ needs_manual，不假装成功', () => {
  insertWork('9.1');
  const out = createDownload('9.1', {});
  assert.equal(out.code, 202);
  assert.equal(out.body.status, 'needs_manual');
  const job = getJob(out.body.jobId);
  assert.equal(job.status, 'needs_manual');
  assert.equal(job.errorCode, 'E_NO_SOURCE');
  assert.equal(job.url, null); // 无 DOI → 没有跳转链接
});

test('只有出版商页面（IEEE 落地页）→ 不排队、不入库，指引浏览器下载', () => {
  insertWork('9.90', { link: 'https://ieeexplore.ieee.org/document/9351551' });
  const out = createDownload('9.90', {});
  assert.equal(out.code, 202);
  assert.equal(out.body.status, 'needs_manual');
  assert.equal(out.body.reason, 'E_PUBLISHER_ONLY');
  const job = getJob(out.body.jobId);
  assert.equal(job.errorCode, 'E_PUBLISHER_ONLY');
  assert.equal(job.status, 'needs_manual');
  assert.match(job.errorMessage, /浏览器/);
  // 关键：没有联网抓取动作（没有 queued/downloading 状态，也没有新增活跃 job）
  const active = db.get(
    "SELECT count(*) AS n FROM download_jobs WHERE work_id = (SELECT id FROM works WHERE no='9.90') AND status IN ('queued','resolving','downloading','verifying')",
  );
  assert.equal(active.n, 0);
});

test('doi.org 跳转链接同样按「只有出版商页面」处理（不抓 doi.org）', () => {
  insertWork('9.91', { link: 'https://doi.org/10.1109/TII.2021.3059688' });
  const out = createDownload('9.91', {});
  assert.equal(out.body.reason, 'E_PUBLISHER_ONLY');
});

test('已下载且文件在位 → 200 alreadyDownloaded（不重复入队）', () => {
  const workId = insertWork('9.2', { arxiv_id: '2308.11432' });
  const rel = '9.2__test.pdf';
  const abs = path.join(config.download.downloadDir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, Buffer.from('%PDF-1.4 stub'));
  const now = Date.now();
  const assetId = db.run(
    `INSERT INTO assets(work_id, kind, storage_rel_path, file_size, file_state, extract_status, extract_version,
                        created_at, updated_at) VALUES(?, 'pdf', ?, ?, 'present', 'pending', 0, ?, ?)`,
    [workId, rel, 13, now, now],
  ).lastInsertRowid;
  const out = createDownload('9.2', {});
  assert.equal(out.code, 200);
  assert.equal(out.body.alreadyDownloaded, true);
  assert.equal(out.body.assetId, assetId);
  // force=true 时不应返回 alreadyDownloaded（这里只检查它不再走 alreadyDownloaded 分支：
  // 会因为真实网络请求而入队，故不在此断言下载结果）
});

test('已有活跃 job → 200 reused（部分唯一索引兜底并发）', () => {
  const workId = insertWork('9.3', { arxiv_id: '2308.11432' });
  const now = Date.now();
  const jobId = db.run(
    `INSERT INTO download_jobs(work_id, status, source, attempts, force, created_at) VALUES(?, 'queued', NULL, 0, 0, ?)`,
    [workId, now],
  ).lastInsertRowid;
  const out = createDownload('9.3', {});
  assert.equal(out.code, 200);
  assert.equal(out.body.reused, true);
  assert.equal(out.body.jobId, jobId);
});

test('retry：done 状态不允许重试（E_CONFLICT）', () => {
  const out = createDownload('9.1', { force: true });
  assert.equal(out.body.status, 'needs_manual');
  db.run("UPDATE download_jobs SET status='done' WHERE id = ?", [out.body.jobId]);
  assert.throws(() => retryJob(out.body.jobId), (e) => e.code === 'E_CONFLICT');
});

test('listJobs：状态过滤与 limit 生效', () => {
  const all = listJobs({ limit: 50 });
  assert.ok(all.length >= 3);
  const manual = listJobs({ status: 'needs_manual', limit: 50 });
  assert.ok(manual.every((j) => j.status === 'needs_manual'));
  const limited = listJobs({ limit: 1 });
  assert.equal(limited.length, 1);
});

test('不存在的编号 → E_NOT_FOUND', () => {
  assert.throws(() => createDownload('88.88', {}), (e) => e.code === 'E_NOT_FOUND');
});

test.after(() => {
  db.closeDb();
  fs.rmSync(tmp, { recursive: true, force: true });
});


test('提示页 vs 限流：HTML 验证页不冷却站点，明确额度文案才冷却', () => {
  // Cloudflare「Just a moment...」：403 + HTML，不是封禁
  const cf = classifyBlockedResponse({
    status: 403,
    contentType: 'text/html; charset=UTF-8',
    hint: '<!DOCTYPE html><html><title>Just a moment...</title><body>Checking your browser before accessing</body></html>',
  });
  assert.equal(cf.code, 'E_INTERSTITIAL');
  assert.equal(cf.cooldown, false);

  // 出版商「不能在线阅读，请直接下载」提示页（200 + HTML）
  const preview = classifyBlockedResponse({
    status: 200,
    contentType: 'text/html',
    hint: '<html><body>This article cannot be viewed in the reader. Please download the PDF.</body></html>',
  });
  assert.equal(preview.code, 'E_INTERSTITIAL');
  assert.equal(preview.cooldown, false);

  // 真正的额度耗尽：403 + 文案
  const quota = classifyBlockedResponse({
    status: 403,
    contentType: 'text/html',
    hint: '<html><body>You have exceeded the allowed number of downloads for today.</body></html>',
  });
  assert.equal(quota.code, 'E_RATE_LIMITED');
  assert.equal(quota.cooldown, true);

  // 429 永远是限流；带 Retry-After 的 503 也算
  assert.equal(classifyBlockedResponse({ status: 429 }).code, 'E_RATE_LIMITED');
  assert.equal(classifyBlockedResponse({ status: 503, retryAfter: '120' }).code, 'E_RATE_LIMITED');
  assert.equal(classifyBlockedResponse({ status: 500 }).code, 'E_UPSTREAM');
  assert.equal(
    classifyBlockedResponse({ status: 500, contentType: 'text/html', hint: '<html>boom</html>' }).code,
    'E_UPSTREAM',
    '5xx 是服务端故障，不应因 HTML 被当成提示页',
  );
  assert.equal(classifyBlockedResponse({ status: 500 }).cooldown, false);
});

test('looksLikeRateLimitHint：只认额度/频控文案，不认普通验证页', () => {
  assert.equal(looksLikeRateLimitHint('Just a moment... Checking your browser'), false);
  assert.equal(looksLikeRateLimitHint('Please enable cookies'), false);
  assert.equal(looksLikeRateLimitHint('Too Many Requests'), true);
  assert.equal(looksLikeRateLimitHint('你已经超过今日下载次数'), true);
  assert.equal(looksLikeRateLimitHint(''), false);
});

test('站点冷却：可以整体清空，清空后快照为空', () => {
  clearHostCooldowns();
  assert.deepEqual(hostCooldownSnapshot(), []);
  assert.equal(clearHostCooldowns(), 0);
});


test('403 验证页：任务转 needs_manual/E_INTERSTITIAL，且不给该站记冷却（第二次仍会尝试）', async () => {
  const realFetch = globalThis.fetch;
  const html = '<!DOCTYPE html><html><title>Just a moment...</title><body>Checking your browser</body></html>';
  globalThis.fetch = async () =>
    new Response(html, { status: 403, headers: { 'content-type': 'text/html; charset=UTF-8' } });
  const savedGap = config.download.hostIntervalMs;
  config.download.hostIntervalMs = 0;
  try {
    insertWork('9.80', { link: 'https://example.org/paper-9-80' });
    insertWork('9.81', { link: 'https://example.org/paper-9-81' });

    const a = createDownload('9.80', {});
    assert.equal(a.code, 202);
    let job = getJob(a.body.jobId);
    for (let i = 0; i < 60 && !['needs_manual', 'failed', 'done'].includes(job.status); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      job = getJob(a.body.jobId);
    }
    assert.equal(job.status, 'needs_manual');
    assert.equal(job.errorCode, 'E_INTERSTITIAL');
    assert.match(job.errorMessage, /提示页|网页/);
    assert.deepEqual(
      hostCooldownSnapshot().filter((x) => x.host === 'example.org'),
      [],
      '提示页不应给站点记冷却',
    );

    // 同一站点的下一条仍会被尝试（若被误判为封禁，这里会直接 E_RATE_LIMITED）
    const b = createDownload('9.81', {});
    let job2 = getJob(b.body.jobId);
    for (let i = 0; i < 60 && !['needs_manual', 'failed', 'done'].includes(job2.status); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
      job2 = getJob(b.body.jobId);
    }
    assert.equal(job2.status, 'needs_manual');
    assert.equal(job2.errorCode, 'E_INTERSTITIAL');
  } finally {
    globalThis.fetch = realFetch;
    config.download.hostIntervalMs = savedGap;
    clearHostCooldowns();
  }
});
