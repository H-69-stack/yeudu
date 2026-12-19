/**
 * GET /api/downloads/recent（只读：列出浏览器下载目录里最近出现的 PDF）。
 * 覆盖：正常列出 + 按 mtime 降序 / 只保留 .pdf / 符号链接（Windows 无权限时回退 junction）/
 *       目录不存在不报错 / since 非法 400 / limit 默认 20 与上限 50 / 越界路径不返回。
 *
 * 测试策略：不依赖真实 Downloads 内容，也不碰 data/ 下的真实数据库。
 * 目录通过 config.download.browserDownloadDir 注入临时目录（resolveBrowserDownloadDir()
 * 每次调用都读 config，所以进程内改内存即可）；HTTP 层用最小 express app
 * （只挂 assetsRoutes + 项目现有错误中间件），验证真实响应体与 400 错误结构。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlit-downloads-recent-'));

// 与生产一致地加载配置（只读，不建目录、不开库），随后把下载目录指到临时目录
const { loadConfig, config } = await import('../config.js');
loadConfig();
const { listRecentDownloads, assetsRoutes } = await import('../routes/assets.js');
const { traceMiddleware, errorMiddleware } = await import('../middleware/error.js');

// 最小 HTTP app：不引入 security/rateLimit/DB，只验证「路由 + 错误中间件」的真实响应
const app = express();
app.use(traceMiddleware);
app.use(assetsRoutes());
app.use(errorMiddleware);
const server = await new Promise((resolve, reject) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
  s.on('error', reject);
});
const base = `http://127.0.0.1:${server.address().port}`;

test.after(async () => {
  await new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  });
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

/** 路径归一化比较：Windows 大小写不敏感 */
function norm(p) {
  const n = path.resolve(p);
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

/** candidate 是否在 root 内部（与实现同一判定方式，用于断言返回的 path 不越界） */
function isInside(child, root) {
  const c = norm(child);
  const r = norm(root);
  const prefix = r.endsWith(path.sep) ? r : r + path.sep;
  return c === r || c.startsWith(prefix);
}

let dirSeq = 0;
/** 每个用例一个全新目录，并同步到 config（路由通过 resolveBrowserDownloadDir 读它） */
function freshDir(label) {
  dirSeq += 1;
  const dir = path.join(tmpRoot, `${label}-${dirSeq}`);
  fs.mkdirSync(dir, { recursive: true });
  config.download.browserDownloadDir = dir;
  return dir;
}

/** 写一个文件并显式设置 mtime（返回落盘后的真实 stat 值，避免文件系统精度误差） */
function writeWithMtime(dir, name, mtimeMs, size = 512) {
  const abs = path.join(dir, name);
  fs.writeFileSync(abs, Buffer.alloc(size, 0x20));
  const sec = mtimeMs / 1000;
  fs.utimesSync(abs, sec, sec);
  const st = fs.statSync(abs);
  return { abs, size: st.size, mtimeMs: st.mtimeMs };
}

test('正常列出：只保留 .pdf、按 mtime 降序、字段与契约一致', async () => {
  const dir = freshDir('basic');
  const t0 = Date.now() - 60_000;
  const oldest = writeWithMtime(dir, 'oldest.pdf', t0, 101);
  const middle = writeWithMtime(dir, 'middle.PDF', t0 + 1_000, 202); // 大小写不敏感
  const newest = writeWithMtime(dir, 'newest.pdf', t0 + 2_000, 303);
  writeWithMtime(dir, 'notes.txt', t0 + 5_000, 10); // 更新但不是 PDF
  writeWithMtime(dir, 'no-ext', t0 + 6_000, 10);
  fs.mkdirSync(path.join(dir, 'folder.pdf')); // 目录名以 .pdf 结尾：不是普通文件

  const res = await fetch(`${base}/downloads/recent?since=0`);
  assert.equal(res.status, 200);
  const body = await res.json();

  // 严格契约：只允许这四个顶层键，顺序也与文档一致
  assert.deepEqual(Object.keys(body), ['ok', 'dir', 'missing', 'files']);
  assert.equal(body.ok, true);
  assert.equal(body.missing, false);
  assert.equal(norm(body.dir), norm(fs.realpathSync(dir)));

  assert.deepEqual(body.files.map((f) => f.name), ['newest.pdf', 'middle.PDF', 'oldest.pdf']);
  assert.deepEqual(body.files.map((f) => f.size), [newest.size, middle.size, oldest.size]);
  assert.deepEqual(body.files.map((f) => f.mtimeMs), [newest.mtimeMs, middle.mtimeMs, oldest.mtimeMs]);
  for (const f of body.files) {
    assert.deepEqual(Object.keys(f), ['path', 'name', 'size', 'mtimeMs', 'partial']);
    assert.equal(f.partial, false);
    assert.ok(path.isAbsolute(f.path));
    assert.ok(isInside(f.path, body.dir), `path 必须位于 dir 内：${f.path}`);
    assert.equal(f.name, path.basename(f.path));
    assert.ok(fs.statSync(f.path).isFile());
  }
});

test('since 过滤：早于 since 的不返回；未来 since 返回空数组', async () => {
  const dir = freshDir('since');
  const now = Date.now();
  writeWithMtime(dir, 'old.pdf', now - 30_000);
  writeWithMtime(dir, 'new.pdf', now - 1_000);

  const filtered = await (await fetch(`${base}/downloads/recent?since=${now - 10_000}`)).json();
  assert.deepEqual(filtered.files.map((f) => f.name), ['new.pdf']);

  const future = await fetch(`${base}/downloads/recent?since=${now + 3_600_000}`);
  assert.equal(future.status, 200, '未来时间不算非法参数');
  const futureBody = await future.json();
  assert.equal(futureBody.missing, false);
  assert.deepEqual(futureBody.files, []);
});

test('符号链接 / Windows junction 被排除', async () => {
  const dir = freshDir('symlink');
  const normal = writeWithMtime(dir, 'real.pdf', Date.now() - 1_000);
  const outsideDir = path.join(tmpRoot, 'outside');
  fs.mkdirSync(outsideDir, { recursive: true });
  const secret = path.join(outsideDir, 'secret.pdf');
  fs.writeFileSync(secret, Buffer.alloc(64, 0x20));

  const link = path.join(dir, 'link.pdf');
  let symlinkOk = false;
  try {
    fs.symlinkSync(secret, link, 'file');
    symlinkOk = true;
  } catch (e) {
    if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
  }
  if (!symlinkOk) {
    // Windows 无创建符号链接权限（本机实测 EPERM）：用目录联接回退。
    // junction 自身 lstat().isSymbolicLink() === true，同样必须被排除。
    fs.symlinkSync(outsideDir, link, process.platform === 'win32' ? 'junction' : 'dir');
  }
  try {
    const body = await (await fetch(`${base}/downloads/recent?since=0`)).json();
    assert.deepEqual(body.files.map((f) => f.name), ['real.pdf'], '链接（指向目录或文件）都不得出现在结果里');
    assert.ok(body.files.every((f) => norm(f.path) !== norm(link)));
    assert.ok(body.files.every((f) => isInside(f.path, body.dir)));
  } finally {
    fs.rmSync(link, { recursive: true, force: true });
  }
  assert.ok(fs.existsSync(normal.abs));
});

test('下载目录不存在：200 + missing:true + files:[]，不抛错', async () => {
  const missingDir = path.join(tmpRoot, 'does-not-exist-yet');
  fs.rmSync(missingDir, { recursive: true, force: true });
  config.download.browserDownloadDir = missingDir;

  const res = await fetch(`${base}/downloads/recent?since=0`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(Object.keys(body), ['ok', 'dir', 'missing', 'files']);
  assert.equal(body.ok, true);
  assert.equal(body.missing, true);
  assert.deepEqual(body.files, []);
  assert.ok(path.isAbsolute(body.dir));
  assert.equal(norm(body.dir), norm(missingDir));

  // 纯函数层面同样不抛错
  const out = await listRecentDownloads({ dir: missingDir, since: 0 });
  assert.equal(out.missing, true);
  assert.deepEqual(out.files, []);
});

test('since 缺省 / 非法 → 400 E_BAD_REQUEST（错误体与项目其它路由一致）', async () => {
  freshDir('bad-since');
  const queries = [
    '', // 缺省
    '?since=',
    '?since=%20',
    '?since=abc',
    '?since=-1',
    '?since=Infinity',
    '?since=NaN',
    '?since=1&since=2', // 重复参数：含义不明确
    '?limit=5', // 只有 limit、没有 since
  ];
  for (const qs of queries) {
    const res = await fetch(`${base}/downloads/recent${qs}`);
    assert.equal(res.status, 400, `query ${JSON.stringify(qs)} 应返回 400`);
    const body = await res.json();
    assert.equal(body.error.code, 'E_BAD_REQUEST');
    assert.equal(typeof body.error.message, 'string');
    assert.ok(body.error.message.length > 0);
    assert.ok('detail' in body.error);
    assert.equal(typeof body.error.traceId, 'string');
    assert.ok(res.headers.get('x-trace-id'), '错误响应应带 X-Trace-Id');
  }

  // 直接调用核心函数也必须是 AppError/E_BAD_REQUEST（而不是 TypeError 之类）
  await assert.rejects(
    () => listRecentDownloads({ dir: config.download.browserDownloadDir, since: 'abc' }),
    (e) => e.code === 'E_BAD_REQUEST' && e.http === 400,
  );
});

test('limit：默认 20、上限 50、显式值生效，始终按 mtime 降序截断', async () => {
  const dir = freshDir('limit');
  const now = Date.now();
  // p00 最旧 … p59 最新（每档间隔 1s，避免 mtime 并列）
  for (let i = 0; i < 60; i += 1) {
    writeWithMtime(dir, `p${String(i).padStart(2, '0')}.pdf`, now - 120_000 + i * 1_000, 10 + i);
  }

  const def = await (await fetch(`${base}/downloads/recent?since=0`)).json();
  assert.equal(def.files.length, 20, '缺省 limit 应为 20');
  assert.equal(def.files[0].name, 'p59.pdf');
  assert.equal(def.files[19].name, 'p40.pdf');

  const capped = await (await fetch(`${base}/downloads/recent?since=0&limit=1000`)).json();
  assert.equal(capped.files.length, 50, 'limit 上限应为 50');
  assert.equal(capped.files[0].name, 'p59.pdf');
  assert.equal(capped.files[49].name, 'p10.pdf');
  assert.deepEqual(
    capped.files.map((f) => f.mtimeMs),
    [...capped.files.map((f) => f.mtimeMs)].sort((a, b) => b - a),
    '截断后仍必须是 mtime 降序',
  );

  const five = await (await fetch(`${base}/downloads/recent?since=0&limit=5`)).json();
  assert.deepEqual(five.files.map((f) => f.name), ['p59.pdf', 'p58.pdf', 'p57.pdf', 'p56.pdf', 'p55.pdf']);

  // 非法 limit 按契约不引入 400：回落到默认 20
  const bogus = await fetch(`${base}/downloads/recent?since=0&limit=abc`);
  assert.equal(bogus.status, 200);
  assert.equal((await bogus.json()).files.length, 20);

  const zero = await (await fetch(`${base}/downloads/recent?since=0&limit=0`)).json();
  assert.equal(zero.files.length, 20);
});

test('includePartial：默认不列 .crdownload；=1 时列出并标 partial:true', async () => {
  const dir = freshDir('partial');
  const now = Date.now();
  const done = writeWithMtime(dir, 'ready.pdf', now - 2_000, 4096);
  const partial = writeWithMtime(dir, '2401.03568v2.pdf.crdownload', now - 1_000, 1024);

  // 默认：未下完的半截文件绝不出现（客户端会把它当成可入库的 PDF）
  const def = await (await fetch(`${base}/downloads/recent?since=0`)).json();
  assert.deepEqual(def.files.map((f) => f.name), ['ready.pdf']);
  assert.equal(def.files[0].partial, false);

  // includePartial=1：半截文件也在，但标记清楚，并且按 mtime 降序排在前面
  const withPartial = await (await fetch(`${base}/downloads/recent?since=0&includePartial=1`)).json();
  assert.deepEqual(withPartial.files.map((f) => f.name), ['2401.03568v2.pdf.crdownload', 'ready.pdf']);
  assert.deepEqual(withPartial.files.map((f) => f.partial), [true, false]);
  assert.equal(withPartial.files[0].size, partial.size);
  assert.ok(isInside(withPartial.files[0].path, withPartial.dir));
  assert.equal(withPartial.files[1].size, done.size);

  // 核心函数层同样生效；显式 false 等价于默认
  const direct = await listRecentDownloads({ dir, since: 0, includePartial: 'true' });
  assert.equal(direct.files.filter((f) => f.partial).length, 1);
  const off = await listRecentDownloads({ dir, since: 0, includePartial: false });
  assert.equal(off.files.every((f) => f.partial === false), true);
  assert.equal(off.files.length, 1);
});

test('includePartial=1 也不放行符号链接与目录', async () => {
  const dir = freshDir('partial-links');
  const now = Date.now();
  writeWithMtime(dir, 'evil.pdf.crdownload', now - 500, 32);
  // 注意：外部目录必须手工建，不能再用 freshDir()——那会把 config 里的下载目录切走
  const outside = path.join(tmpRoot, 'partial-outside-fixed');
  fs.mkdirSync(outside, { recursive: true });
  const target = writeWithMtime(outside, 'outside.pdf.crdownload', now - 400, 64);
  fs.mkdirSync(path.join(dir, 'folder.pdf.crdownload'));

  try {
    fs.symlinkSync(target.abs, path.join(dir, 'link.pdf.crdownload'));
  } catch {
    try { fs.linkSync(target.abs, path.join(dir, 'hard.pdf.crdownload')); } catch { /* 无权限：跳过 */ }
  }

  const body = await (await fetch(`${base}/downloads/recent?since=0&includePartial=1`)).json();
  const names = body.files.map((f) => f.name);
  assert.ok(names.includes('evil.pdf.crdownload'));
  assert.ok(!names.includes('link.pdf.crdownload'), '符号链接不得出现在结果里');
  assert.ok(!names.includes('folder.pdf.crdownload'), '目录不得出现在结果里');
  for (const f of body.files) assert.ok(isInside(f.path, body.dir));
});
