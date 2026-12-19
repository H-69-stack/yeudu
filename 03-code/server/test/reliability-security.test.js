import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlit-reliability-'));
process.env.AGENTLIT_DB = path.join(tmp, 'app.db');
process.env.AGENTLIT_DOWNLOAD_DIR = path.join(tmp, 'pdfs');
process.env.AGENTLIT_PORT = '17437';

const { loadConfig, ensureDirs, applyDbSettings, isSettableKey, config } = await import('../config.js');
const db = await import('../db.js');
const { migrate } = await import('../migrate.js');
const { cancelJob, classifyBlockedResponse, looksLikeRateLimitHint } = await import('../services/downloader.js');
const { tmpDir } = await import('../services/storage.js');
const { isPrivateAddress } = await import('../middleware/security.js');
const { createApp } = await import('../app.js');

loadConfig();
ensureDirs();
db.openDb(config.server.dbPath);
migrate();
applyDbSettings(db.all);

function insertWork(no) {
  const now = Date.now();
  db.run(
    `INSERT INTO works(no, section_no, section, authors, title, year, venue, type, note,
                       origin, fields_locked, retired, created_at, updated_at)
     VALUES(?, 90, '90 回归测试', '', ?, 2026, '', '预印本', '', 'import', '[]', 0, ?, ?)`,
    [no, `回归测试 ${no}`, now, now],
  );
  return db.get('SELECT id FROM works WHERE no = ?', [no]).id;
}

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

test('取消一个下载不会删除其他并发任务的临时文件', async () => {
  const workId = insertWork('90.1');
  const jobId = db.run(
    `INSERT INTO download_jobs(work_id, status, attempts, force, created_at)
     VALUES(?, 'downloading', 1, 0, ?)`,
    [workId, Date.now()],
  ).lastInsertRowid;
  const otherPart = path.join(tmpDir(), 'other-active-download.part');
  fs.writeFileSync(otherPart, 'another active download');

  await cancelJob(jobId);

  assert.equal(fs.existsSync(otherPart), true, '其他任务的 .part 必须保留');
});

test('数据库有同内容记录但磁盘文件丢失时，重传会恢复真实文件', async () => {
  const workId = insertWork('90.2');
  const pdf = makePdf();
  const relPath = '90.2__missing.pdf';
  const sha256 = crypto.createHash('sha256').update(pdf).digest('hex');
  const now = Date.now();
  db.run(
    `INSERT INTO assets(work_id, kind, storage_rel_path, file_size, file_sha256, page_count,
                        file_state, extract_status, extract_version, created_at, updated_at)
     VALUES(?, 'pdf', ?, ?, ?, 1, 'missing', 'pending', 0, ?, ?)`,
    [workId, relPath, pdf.length, sha256, now, now],
  );

  const app = createApp();
  const server = await new Promise((resolve) => {
    const s = app.listen(config.server.port, '127.0.0.1', () => resolve(s));
  });
  try {
    const res = await fetch(`http://127.0.0.1:${config.server.port}/api/works/90.2/asset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf' },
      body: pdf,
    });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(typeof body.relPath, 'string');
    assert.equal(fs.existsSync(path.join(config.download.downloadDir, body.relPath)), true);
    const asset = db.get('SELECT file_state FROM assets WHERE work_id = ?', [workId]);
    assert.equal(asset.file_state, 'present');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('CAPTCHA 是需要人工处理的提示页，不被误判为站点限流', () => {
  const hint = '<html><title>Just a moment</title><body>Please complete the CAPTCHA / 验证码</body></html>';
  assert.equal(looksLikeRateLimitHint(hint), false);
  const verdict = classifyBlockedResponse({ status: 403, contentType: 'text/html', hint });
  assert.equal(verdict.code, 'E_INTERSTITIAL');
  assert.equal(verdict.cooldown, false);
});

test('配置路径拒绝原型链注入，且不写入已知命名空间', () => {
  try {
    assert.equal(isSettableKey('chat.__proto__.agentlitPolluted'), false);
    applyDbSettings(() => [{ key: 'chat.__proto__.agentlitPolluted', value: '"unexpected"' }]);
    assert.equal({}.agentlitPolluted, undefined);
    assert.equal(config.chat.agentlitPolluted, undefined);
  } finally {
    delete Object.prototype.agentlitPolluted;
    delete config.chat.agentlitPolluted;
  }
});

test('SSRF 检查覆盖常见保留地址，同时保留公网地址', () => {
  const blocked = [
    '198.18.0.1',
    '192.0.2.1',
    '198.51.100.1',
    '203.0.113.1',
    'fe90::1',
    'ff02::1',
    '2001:db8::1',
    '100::1',
  ];
  for (const ip of blocked) assert.equal(isPrivateAddress(ip), true, `${ip} 应被拒绝`);
  assert.equal(isPrivateAddress('8.8.8.8'), false);
  assert.equal(isPrivateAddress('2606:4700:4700::1111'), false);
});

test.after(() => {
  db.closeDb();
  fs.rmSync(tmp, { recursive: true, force: true });
});
