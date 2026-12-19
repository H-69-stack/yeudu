/**
 * 下载器（§9.1.2 状态机 / §15.2 时序）。
 *
 * 形态：确定性状态机 —— 固定源链（arxiv → link），无模型参与。
 * 真相：`download_jobs` 表是唯一事实源，内存队列只是它的投影（§9.4）。
 * 校验三连（三者同时成立才算成功，HTTP 200 不算成功）：
 *   ① 响应体前 5 字节 = `%PDF-`
 *   ② 页数 ≥ 1
 *   ③ 体积 ≥ download.minPdfBytes（默认 8KB）
 */
import fsp from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { config } from '../config.js';
import { all, get, run, tx } from '../db.js';
import { AppError, toAppError } from '../errors.js';
import { createLogger } from '../logger.js';
import { assertUrlSafe } from '../middleware/security.js';
import { resolveSources, hasNoAutoSource, buildDoiJumpUrl } from './resolvers/index.js';
import { classifyLink } from './resolvers/link.js';
import { assertInScope, buildRelPath, commitAtomic, tmpDir } from './storage.js';
import { hasPdfMagic, assertPdfFile } from './pdf/meta.js';

const log = createLogger('downloader');

const ACTIVE_STATUSES = ['queued', 'resolving', 'downloading', 'verifying'];

/** @type {number[]} 内存队列（job id，按 FIFO；用户刚点的插队到队首） */
const queue = [];
/** @type {Map<number, AbortController>} */
const controllers = new Map();
/** @type {Map<number, {bytesDone:number,bytesTotal:number|null,lastFlush:number}>} */
const progress = new Map();
let activeCount = 0;
/** 每个 host 的上次请求时间（arXiv 要求请求间隔 ≥3s，§23.2） */
const lastRequestAt = new Map();
/** 被上游限流/拒绝过的 host → 冷却截止时间（避免把站点惹毛，也避免连累其它任务） */
const hostCooldownUntil = new Map();
let booted = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** works 行（DB snake_case）→ resolver 需要的 camelCase 视图 */
export function toWorkView(row) {
  return {
    ...row,
    sectionNo: row.section_no,
    arxivId: row.arxiv_id,
    sourceNote: row.source_note,
    fieldsLocked: safeParse(row.fields_locked, []),
  };
}

function safeParse(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/** 启动恢复：悬挂状态重置为 queued（§9.4 恢复策略 ①） */
export function bootDownloader() {
  const now = Date.now();
  const reset = run(
    `UPDATE download_jobs SET status='queued', next_retry_at=NULL WHERE status IN ('resolving','downloading','verifying')`,
  );
  // 清掉上次进程留下的 .part 残片
  try {
    const dir = tmpDir();
    return fsp
      .readdir(dir)
      .then((files) => Promise.all(files.filter((f) => f.endsWith('.part')).map((f) => fsp.rm(path.join(dir, f), { force: true }))))
      .then(() => {
        for (const j of all("SELECT id FROM download_jobs WHERE status='queued' ORDER BY created_at ASC")) queue.push(j.id);
        booted = true;
        if (reset.changes) log.warn('download.reset_hanging', { count: reset.changes, at: now });
        pump();
      });
  } catch {
    booted = true;
  }
  return Promise.resolve();
}

/**
 * POST /api/works/:no/download 的服务层（幂等检查顺序见 §15.2）。
 * @param {string} no
 * @param {{force?:boolean, source?:string}} [opts]
 * @returns {{code:number, body:Object}}
 */
export function createDownload(no, opts = {}) {
  const work = get('SELECT * FROM works WHERE no = ?', [no]);
  if (!work) throw new AppError('E_NOT_FOUND', `条目不存在：${no}`, { no });
  const workView = toWorkView(work);
  const force = Boolean(opts.force);
  const source = ['auto', 'arxiv', 'link'].includes(opts.source) ? opts.source : 'auto';

  // ① 文件已在位且未强制 → 200 alreadyDownloaded
  const asset = get("SELECT * FROM assets WHERE work_id = ? AND kind='pdf'", [work.id]);
  if (!force && asset && asset.file_state === 'present' && asset.storage_rel_path) {
    let exists = false;
    try {
      exists = awaitExists(asset.storage_rel_path);
    } catch {
      exists = false;
    }
    if (exists) return { code: 200, body: { alreadyDownloaded: true, assetId: asset.id } };
  }

  // ② 已有活跃 job → 200 reused（部分唯一索引兜底并发，这里是友好返回）
  const active = get(
    `SELECT * FROM download_jobs WHERE work_id = ? AND status IN ('queued','resolving','downloading','verifying') ORDER BY id DESC LIMIT 1`,
    [work.id],
  );
  if (active) return { code: 200, body: { jobId: active.id, status: active.status, reused: true } };

  const now = Date.now();

  // ③ 无任何自动源 → 直接落 needs_manual（正常路径，不是错误；§15.2）
  if (source === 'auto' && hasNoAutoSource(workView)) {
    const jobId = run(
      `INSERT INTO download_jobs(work_id, status, source, url, attempts, error_code, error_message, force, created_at, finished_at)
       VALUES(?,?,?,?,0,?,?,?,?,?)`,
      [
        work.id,
        'needs_manual',
        'manual',
        buildDoiJumpUrl(workView),
        'E_NO_SOURCE',
        '该条目没有 arXiv 编号也没有可用链接，只能人工获取',
        force ? 1 : 0,
        now,
        now,
      ],
    ).lastInsertRowid;
    log.info('download.needs_manual', { jobId, no });
    return { code: 202, body: { jobId, status: 'needs_manual', reason: 'E_NO_SOURCE' } };
  }

  // ③b 只有出版商页面（IEEE / ScienceDirect …）→ 不抓、不排队，直接指引浏览器下载。
  // 这些页面的典型提示就是「不能在阅读器内查看，请直接下载 PDF」，服务端去抓只会拿到 HTML。
  if (source === 'auto' && !workView.arxivId && workView.link) {
    const linkKind = classifyLink(workView.link);
    if (linkKind.kind === 'publisher' || linkKind.kind === 'doi') {
      const jobId = run(
        `INSERT INTO download_jobs(work_id, status, source, url, attempts, error_code, error_message, force, created_at, finished_at)
         VALUES(?,?,?,?,0,?,?,?,?,?)`,
        [
          work.id,
          'needs_manual',
          'manual',
          workView.link,
          'E_PUBLISHER_ONLY',
          `只有出版商页面（${linkKind.host || 'doi.org'}）：点「网页」在浏览器里下载 PDF，落盘后会自动入库。`,
          force ? 1 : 0,
          now,
          now,
        ],
      ).lastInsertRowid;
      log.info('download.needs_manual', { jobId, no, reason: 'publisher_only', host: linkKind.host });
      return { code: 202, body: { jobId, status: 'needs_manual', reason: 'E_PUBLISHER_ONLY' } };
    }
  }

  const jobId = run(
    `INSERT INTO download_jobs(work_id, status, source, attempts, force, created_at) VALUES(?,?,?,0,?,?)`,
    [work.id, 'queued', source === 'auto' ? null : source, force ? 1 : 0, now],
  ).lastInsertRowid;

  queue.unshift(jobId); // 用户刚点的插队到队首（§9.1.2 并发与排序）
  log.info('download.queued', { jobId, no, source, force });
  pump();
  return { code: 202, body: { jobId, status: 'queued' } };
}

function awaitExists(relPath) {
  try {
    const abs = assertInScope(path.resolve(config.download.downloadDir, relPath));
    return fsSync.existsSync(abs);
  } catch {
    return false;
  }
}

/** 队列调度（有界并发，默认 config.download.concurrency=2） */
function pump() {
  while (activeCount < Math.max(1, config.download.concurrency) && queue.length) {
    const jobId = queue.shift();
    if (!jobId) break;
    activeCount += 1;
    processJob(jobId)
      .catch((e) => log.error('download.crash', { jobId, message: e.message, stack: e.stack }))
      .finally(() => {
        activeCount -= 1;
        pump();
      });
  }
}

function isCanceled(jobId) {
  const job = get('SELECT status FROM download_jobs WHERE id = ?', [jobId]);
  return !job || job.status === 'canceled';
}

function markStatus(jobId, status, extra = {}) {
  const cols = ['status', ...Object.keys(extra)];
  const vals = [status, ...Object.values(extra)];
  run(`UPDATE download_jobs SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, [...vals, jobId]);
}

async function processJob(jobId) {
  const job = get('SELECT * FROM download_jobs WHERE id = ?', [jobId]);
  if (!job || job.status !== 'queued') return;
  const work = get('SELECT * FROM works WHERE id = ?', [job.work_id]);
  if (!work) {
    markStatus(jobId, 'failed', { error_code: 'E_NOT_FOUND', error_message: '条目已不存在', finished_at: Date.now() });
    return;
  }
  const workView = toWorkView(work);
  const ctl = new AbortController();
  controllers.set(jobId, ctl);

  markStatus(jobId, 'resolving', { started_at: Date.now(), attempts: job.attempts + 1, error_code: null, error_message: null });

  let candidates = [];
  try {
    candidates = await resolveSources(workView, { source: job.source || 'auto' });
  } catch (e) {
    const err = toAppError(e);
    markStatus(jobId, 'failed', { error_code: err.code, error_message: err.message, finished_at: Date.now() });
    controllers.delete(jobId);
    return;
  }

  if (!candidates.length) {
    const linkKind = workView.link ? classifyLink(workView.link) : { kind: 'other', host: '' };
    const publisherOnly = linkKind.kind === 'publisher' || linkKind.kind === 'doi';
    markStatus(jobId, 'needs_manual', {
      source: 'manual',
      url: buildDoiJumpUrl(workView),
      error_code: publisherOnly ? 'E_PUBLISHER_ONLY' : 'E_NO_SOURCE',
      error_message: publisherOnly
        ? `只有出版商页面（${linkKind.host || 'doi.org'}）：点「网页」在浏览器里下载 PDF，落盘后会自动入库。`
        : '该条目没有可直连的开放 PDF（无 arXiv 编号 / 无可用链接）',
      finished_at: Date.now(),
    });
    log.info('download.needs_manual', { jobId, no: work.no, publisherOnly });
    controllers.delete(jobId);
    return;
  }

  const errors = [];
  let blockedBy = null;
  for (const cand of candidates) {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (isCanceled(jobId) || ctl.signal.aborted) {
        controllers.delete(jobId);
        return;
      }
      markStatus(jobId, 'downloading', { source: cand.source, url: cand.url });
      try {
        const relPath = buildRelPath(workView);
        const result = await fetchPdf(cand.url, {
          targetRelPath: relPath,
          maxBytes: config.download.maxBytes,
          timeoutMs: config.download.timeoutMs,
          maxRedirects: config.download.maxRedirects,
          signal: ctl.signal,
          jobId,
        });
        const assetId = commitAsset({ workId: work.id, relPath, result, source: cand.source, sourceUrl: cand.url });
        progress.delete(jobId);
        markStatus(jobId, 'done', {
          http_status: result.httpStatus,
          bytes_done: result.bytes,
          bytes_total: result.bytesTotal ?? result.bytes,
          error_code: null,
          error_message: null,
          next_retry_at: null,
          finished_at: Date.now(),
        });
        log.info('download.done', {
          jobId,
          no: work.no,
          source: cand.source,
          bytes: result.bytes,
          pageCount: result.pageCount,
          assetId,
        });
        controllers.delete(jobId);
        return;
      } catch (e) {
        const err = toAppError(e);
        errors.push({ url: cand.url, source: cand.source, code: err.code, message: err.message });
        log.warn('download.attempt_failed', { jobId, source: cand.source, code: err.code, message: err.message });
        if (err.code === 'E_CANCELED') {
          controllers.delete(jobId);
          return;
        }
        // 429 / 401 / 403 / 451：上游明确在拦我们，再试只会加重封锁 —— 立刻停手，不留重试
        if (isHostBlockedError(err)) {
          blockedBy = { url: cand.url, source: cand.source, err };
          break;
        }
        if (isPermanent(err.code)) break; // 该源结论明确，换下一个源
        await sleep(700);
      }
    }
    if (blockedBy) break;
  }

  if (blockedBy) {
    controllers.delete(jobId);
    const host = (() => {
      try {
        return new URL(blockedBy.url).hostname;
      } catch {
        return blockedBy.source;
      }
    })();
    const mins = Math.max(1, Math.round((config.download.blockCooldownMs || 0) / 60000));
    markStatus(jobId, 'needs_manual', {
      source: blockedBy.source,
      url: buildDoiJumpUrl(workView),
      error_code: blockedBy.err.code === 'E_RATE_LIMITED' ? 'E_RATE_LIMITED' : 'E_UPSTREAM',
      error_message: `${host} 明确限流（${blockedBy.err.message}）。已停止自动重试，约 ${mins} 分钟内不再自动访问该站；可在设置页「站点冷却」里手动解除，或直接用浏览器打开原文下载。`,
      next_retry_at: null,
      finished_at: Date.now(),
    });
    log.warn('download.blocked', { jobId, no: work.no, host, code: blockedBy.err.code, cooldownMin: mins });
    return;
  }

  controllers.delete(jobId);
  const summary = errors.slice(-3).map((e) => `${e.source}: ${e.code} ${e.message}`).join(' | ');
  const reachableButNotPdf =
    errors.length > 0 &&
    errors.every((e) => ['E_NOT_PDF', 'E_UPSTREAM', 'E_INTERSTITIAL'].includes(e.code));
  if (reachableButNotPdf) {
    const interstitial = errors.some((e) => e.code === 'E_INTERSTITIAL');
    // 有源但拿不到 PDF（典型：link 指向出版商落地页，或站点弹了验证/同意页）→ 人工路径
    markStatus(jobId, 'needs_manual', {
      error_code: interstitial ? 'E_INTERSTITIAL' : errors.some((e) => e.code === 'E_NOT_PDF') ? 'E_NOT_PDF' : 'E_UPSTREAM',
      error_message: interstitial
        ? `站点返回的是网页/提示页，不是 PDF（这是站点自己的验证或预览限制，不代表封禁）。点「网页」在浏览器里下载，落盘后会自动入库。${summary}`
        : `自动源都没有返回可用 PDF。${summary}`,
      finished_at: Date.now(),
    });
    log.info('download.needs_manual', { jobId, no: work.no, reason: interstitial ? 'interstitial' : 'not_pdf' });
    return;
  }

  const attemptsUsed = job.attempts + 1;
  if (attemptsUsed < config.download.maxAttempts) {
    scheduleRetry(jobId, attemptsUsed, errors[errors.length - 1]);
    return;
  }
  markStatus(jobId, 'failed', {
    error_code: (errors[errors.length - 1] || {}).code || 'E_NETWORK',
    error_message: `重试 ${attemptsUsed} 次仍失败。${summary}`,
    finished_at: Date.now(),
  });
  log.warn('download.failed', { jobId, no: work.no, attempts: attemptsUsed, summary });
}

function isPermanent(code) {
  return ['E_NOT_PDF', 'E_INTERSTITIAL', 'E_TOO_LARGE', 'E_SSRF_BLOCKED', 'E_NO_SOURCE', 'E_UPSTREAM', 'E_PATH_OUT_OF_SCOPE'].includes(
    code,
  );
}

function scheduleRetry(jobId, attemptCount, lastError) {
  const backoff = [1000, 4000, 15000][Math.min(attemptCount - 1, 2)];
  const jittered = Math.round(backoff * (0.8 + Math.random() * 0.4));
  markStatus(jobId, 'queued', {
    next_retry_at: Date.now() + jittered,
    error_code: (lastError || {}).code || 'E_NETWORK',
    error_message: `${(lastError || {}).message || '网络失败'}（${Math.round(jittered / 1000)}s 后重试）`,
  });
  log.info('download.retry_scheduled', { jobId, inMs: jittered, attempt: attemptCount });
  const t = setTimeout(() => {
    queue.push(jobId);
    pump();
  }, jittered);
  if (typeof t.unref === 'function') t.unref();
}

/**
 * 带逐跳 SSRF 校验与三连校验的 PDF 抓取（§12.2 fetchPdf）。
 * @param {string} url
 * @param {{targetRelPath:string, maxBytes:number, timeoutMs:number, maxRedirects?:number,
 *          signal?:AbortSignal, jobId?:number, onProgress?:(p:{bytesDone:number,bytesTotal:number|null})=>void}} opts
 * @returns {Promise<{absPath:string, relPath:string, bytes:number, bytesTotal:number|null, sha256:string,
 *                    pageCount:number, contentType:string, httpStatus:number, redirectChain:string[]}>}
 */
export async function fetchPdf(url, opts) {
  const maxRedirects = opts.maxRedirects ?? config.download.maxRedirects;
  const relPath = opts.targetRelPath;
  const finalAbs = assertInScope(path.resolve(config.download.downloadDir, relPath));
  const partAbs = assertInScope(path.join(tmpDir(), `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 8)}.part`));

  let current = url;
  const chain = [];
  let lastErr = null;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const safe = await assertUrlSafe(current);
    chain.push(safe.toString());
    await throttleHost(safe.hostname);
    let res;
    try {
      res = await fetchWithTimeout(current, opts.timeoutMs, opts.signal);
    } catch (e) {
      lastErr = e;
      throw e;
    }
    try {
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get('location');
        if (!loc) throw new AppError('E_UPSTREAM', `重定向缺少 Location（HTTP ${res.status}）`, { url: current });
        current = new URL(loc, current).toString();
        continue;
      }
      if (res.status >= 400) {
        const contentType = res.headers.get('content-type') || '';
        const retryAfter = res.headers.get('retry-after') || '';
        const hint = await peekBodyHint(res);
        const verdict = classifyBlockedResponse({ status: res.status, contentType, hint, retryAfter });
        if (verdict.cooldown) noteHostBlocked(current, res.status);
        if (verdict.code === 'E_INTERSTITIAL') {
          // 典型：Cloudflare「Just a moment」、出版商「请在浏览器打开」、cookie 同意页。
          // 站点并没有封我们，只是这次没直接给 PDF —— 不记冷却，交给浏览器下载路径。
          throw new AppError('E_INTERSTITIAL', `站点返回的是提示页/验证页（HTTP ${res.status}），不是 PDF`, {
            url: current,
            httpStatus: res.status,
            contentType,
            hint: hint.slice(0, 160),
          });
        }
        throw new AppError(
          verdict.code === 'E_RATE_LIMITED' ? 'E_RATE_LIMITED' : 'E_UPSTREAM',
          verdict.code === 'E_RATE_LIMITED'
            ? `上游限流（HTTP ${res.status}）`
            : `上游返回 HTTP ${res.status}`,
          { url: current, httpStatus: res.status, contentType },
        );
      }
      if (res.status !== 200 && res.status !== 206) {
        throw new AppError('E_UPSTREAM', `未预期的 HTTP ${res.status}`, { url: current, httpStatus: res.status });
      }
      return await drainPdf(res, {
        partAbs,
        finalAbs,
        relPath,
        url: current,
        maxBytes: opts.maxBytes,
        jobId: opts.jobId,
        onProgress: opts.onProgress,
        signal: opts.signal,
        chain,
      });
    } finally {
      // 已在 drainPdf 里消费完 body；重定向/错误分支要显式取消
      if (res.body && !res.bodyUsed) {
        try {
          await res.body.cancel();
        } catch {
          /* 忽略：连接可能已关闭 */
        }
      }
    }
  }
  throw lastErr || new AppError('E_UPSTREAM', `重定向超过 ${maxRedirects} 跳`, { url, chain });
}

async function fetchWithTimeout(url, timeoutMs, outerSignal) {
  const signals = [AbortSignal.timeout(timeoutMs)];
  if (outerSignal) signals.push(outerSignal);
  const signal = AbortSignal.any(signals);
  try {
    return await fetch(url, {
      redirect: 'manual',
      signal,
      headers: {
        // arXiv 官方要求可识别的 UA；不带 UA 也可，但带上更礼貌（§23.2）
        'User-Agent': 'agentlit-local/1.0 (single-user literature manager)',
        Accept: 'application/pdf,application/octet-stream;q=0.9,*/*;q=0.5',
      },
    });
  } catch (e) {
    if (outerSignal && outerSignal.aborted) throw new AppError('E_CANCELED', '下载已被取消');
    if (e.name === 'TimeoutError' || e.name === 'AbortError') {
      throw new AppError('E_TIMEOUT', `请求超时（${timeoutMs}ms）`, { url });
    }
    throw new AppError('E_NETWORK', `网络请求失败：${e.message}`, { url, reason: e.code || e.name });
  }
}

async function throttleHost(hostname) {
  const until = hostCooldownUntil.get(hostname) || 0;
  if (until > Date.now()) {
    const mins = Math.ceil((until - Date.now()) / 60000);
    throw new AppError('E_RATE_LIMITED', `该站点近期限流/拒绝过我们，冷却中（约 ${mins} 分钟后再试）`, {
      host: hostname,
      cooldownUntil: until,
    });
  }
  const arxiv = /arxiv\.org$/i.test(hostname);
  // arXiv 有自己的礼貌间隔（≥3s）；其它出版商站点也至少隔 hostIntervalMs，
  // 避免批量补 PDF 时在同一个站点上「连点」触发反爬/下载额度。
  const gap = arxiv ? config.download.requestIntervalMs || 0 : config.download.hostIntervalMs || 0;
  if (!gap) return;
  const key = arxiv ? 'arxiv' : hostname;
  const last = lastRequestAt.get(key) || 0;
  const wait = last + gap - Date.now();
  if (wait > 0) await sleep(wait);
  lastRequestAt.set(key, Date.now());
}

/** 上游明确说「别来了」（429/401/403/451）→ 给该 host 记一段冷却，后续任务直接跳过 */
function noteHostBlocked(url, httpStatus) {
  try {
    const host = new URL(url).hostname;
    const ms = config.download.blockCooldownMs || 30 * 60 * 1000;
    const until = Date.now() + ms;
    if (until > (hostCooldownUntil.get(host) || 0)) hostCooldownUntil.set(host, until);
    log.warn('download.host_cooldown', { host, httpStatus, cooldownMs: ms });
  } catch {
    /* url 解析失败就算了：冷却只是优化，不影响正确性 */
  }
}

function isHostBlockedError(err) {
  // 只有 E_RATE_LIMITED（429 / 明确的额度文案 / Retry-After）才停手并冷却整站。
  // 401/403/451 多数是提示页或验证页（见 classifyBlockedResponse），按 E_INTERSTITIAL 走浏览器下载。
  return Boolean(err && err.code === 'E_RATE_LIMITED');
}

// 只有「明确限流」才值得给站点记冷却；HTML 提示页/验证页/预览提示只是这次没给 PDF。
const RATE_LIMIT_HINT_RE =
  /(rate limit|too many requests|请求(过于|太)频繁|访问(过于|太)频繁|下载(次数|额度|上限)|download (limit|quota)|exceeded .*download|unusual traffic|retry[- ]after)/i;

/** 页面文案是否在说「你请求太多了」（纯函数，便于测试） */
export function looksLikeRateLimitHint(text) {
  return RATE_LIMIT_HINT_RE.test(String(text || ''));
}

/**
 * 上游返回 4xx 时的判定（纯函数）：
 * - 明确限流（429 / 带 Retry-After / 文案提到次数、额度）→ 冷却该站，E_RATE_LIMITED
 * - 只是 HTML 提示页（Cloudflare「Just a moment」、出版商预览限制、cookie 同意页）→ E_INTERSTITIAL，不冷却
 * - 其它 HTTP 错误 → E_UPSTREAM
 * 把「跳了个页面」和「真的被封」分开，避免因为一个提示页把整站晾 30 分钟。
 */
export function classifyBlockedResponse({ status, contentType = '', hint = '', retryAfter = '' } = {}) {
  const s = Number(status);
  const isHtml = /text\/html|application\/xhtml/i.test(contentType) || /<\s*(html|!doctype)/i.test(hint);
  if (s === 429 || (retryAfter && s >= 400) || looksLikeRateLimitHint(hint)) {
    return { code: 'E_RATE_LIMITED', cooldown: true, html: isHtml, reason: 'rate-limit' };
  }
  // 5xx 是服务端故障，不因 content-type 是 HTML 就当成提示页
  if ([401, 403, 451].includes(s) || (isHtml && s < 500)) {
    return { code: 'E_INTERSTITIAL', cooldown: false, html: isHtml, reason: 'interstitial' };
  }
  return { code: 'E_UPSTREAM', cooldown: false, html: false, reason: 'http-error' };
}

/** 只读响应体的第一块，用来判断这到底是「限流页」还是「验证/提示页」 */
async function peekBodyHint(res, max = 4096) {
  const ct = res.headers.get('content-type') || '';
  if (!/text\/html|text\/plain|application\/xhtml/i.test(ct)) return '';
  try {
    const reader = res.body && typeof res.body.getReader === 'function' ? res.body.getReader() : null;
    if (!reader) return '';
    const { value } = await reader.read();
    try {
      await reader.cancel();
    } catch {
      /* 已消费也没关系：后面本来就要抛错 */
    }
    return Buffer.from(value || []).subarray(0, max).toString('utf8');
  } catch {
    return '';
  }
}

/** 当前还在冷却中的站点（给设置页展示） */
export function hostCooldownSnapshot() {
  const now = Date.now();
  const items = [];
  for (const [host, until] of hostCooldownUntil) {
    if (until > now) items.push({ host, until, minutesLeft: Math.ceil((until - now) / 60000) });
  }
  return items.sort((a, b) => a.until - b.until);
}

/** 清掉某站（或全部）的冷却：用户确认站点其实没封时用 */
export function clearHostCooldowns(host) {
  if (!host) {
    const n = hostCooldownUntil.size;
    hostCooldownUntil.clear();
    return n;
  }
  let n = 0;
  for (const h of [...hostCooldownUntil.keys()]) {
    if (h === host || h.endsWith(`.${host}`)) {
      hostCooldownUntil.delete(h);
      n += 1;
    }
  }
  return n;
}

async function drainPdf(res, ctx) {
  const { partAbs, finalAbs, relPath, url, maxBytes, onProgress, jobId } = ctx;
  const contentType = res.headers.get('content-type') || '';
  const lenHeader = res.headers.get('content-length');
  const bytesTotal = lenHeader ? Number(lenHeader) : null;
  if (bytesTotal && bytesTotal > maxBytes) {
    throw new AppError('E_TOO_LARGE', `响应体 ${bytesTotal} 字节，超过上限 ${maxBytes}`, { url, bytesTotal });
  }

  const hash = crypto.createHash('sha256');
  let written = 0;
  let head = Buffer.alloc(0);
  const fh = await fsp.open(partAbs, 'w');
  try {
    const stream = Readable.fromWeb(res.body);
    for await (const chunk of stream) {
      if (ctx.signal && ctx.signal.aborted) throw new AppError('E_CANCELED', '下载已被取消');
      written += chunk.length;
      if (written > maxBytes) {
        throw new AppError('E_TOO_LARGE', `下载字节数超过上限 ${maxBytes}`, { url, maxBytes });
      }
      if (head.length < 5) {
        head = Buffer.concat([head, chunk]).subarray(0, 5);
        if (head.length >= 5 && !hasPdfMagic(head)) {
          const isHtml = /text\/html|application\/xhtml/i.test(contentType);
          const firstBytes = head.toString('latin1');
          if (isHtml || /^\s*<(!doctype|html)/i.test(firstBytes)) {
            throw new AppError(
              'E_INTERSTITIAL',
              '站点返回的是网页而不是 PDF（常见于验证页、预览限制或同意页）。点「网页」在浏览器里下载，落盘后会自动入库。',
              { url, contentType, firstBytes },
            );
          }
          throw new AppError('E_NOT_PDF', `目标返回的不是 PDF（前 5 字节：${JSON.stringify(firstBytes)}）`, {
            url,
            contentType,
            firstBytes,
          });
        }
      }
      hash.update(chunk);
      await fh.write(chunk);
      if (onProgress) onProgress({ bytesDone: written, bytesTotal });
      if (jobId) flushProgress(jobId, written, bytesTotal);
    }
  } catch (e) {
    await fh.close().catch(() => {});
    await fsp.rm(partAbs, { force: true }).catch(() => {});
    throw e;
  }
  await fh.close();

  // 三连校验：魔数（已在流中逐字节判过）+ 体积 + 页数（唯一实现见 pdf/meta.js）
  let verdict;
  try {
    verdict = await assertPdfFile(partAbs, { minBytes: config.download.minPdfBytes || 8192, url });
  } catch (e) {
    await fsp.rm(partAbs, { force: true }).catch(() => {});
    throw e;
  }
  const { size, pageCount } = verdict;

  const finalPath = await commitAtomic(partAbs, finalAbs);
  return {
    absPath: finalPath,
    relPath,
    bytes: size,
    bytesTotal: bytesTotal ?? size,
    sha256: hash.digest('hex'),
    pageCount,
    contentType,
    httpStatus: res.status,
    redirectChain: ctx.chain,
  };
}

function flushProgress(jobId, bytesDone, bytesTotal) {
  const p = progress.get(jobId) || { bytesDone: 0, bytesTotal: null, lastFlush: 0 };
  p.bytesDone = bytesDone;
  p.bytesTotal = bytesTotal;
  progress.set(jobId, p);
  const now = Date.now();
  if (now - p.lastFlush >= 1000) {
    p.lastFlush = now;
    run('UPDATE download_jobs SET bytes_done = ?, bytes_total = ? WHERE id = ?', [bytesDone, bytesTotal, jobId]);
  }
}

/**
 * 把已校验通过的 PDF 登记为 assets 行（下载与手动上传共用）。
 * @param {{workId:number, relPath:string, result:Object, source:string, sourceUrl?:string|null}} p
 * @returns {number} assetId
 */
export function commitAsset({ workId, relPath, result, source, sourceUrl = null }) {
  const now = Date.now();
  return tx(() => {
    // 文件已经进库：这条记录上残留的失败任务不应再盖住事实（UI 会显示「失败」而实际已下载）。
    // 只清终态失败，不动正在跑的任务（它们由调度器自己收尾）。
    run(
      `UPDATE download_jobs SET status='done', error_code=NULL, error_message=NULL, finished_at=?
        WHERE work_id = ? AND status IN ('failed','needs_manual')`,
      [now, workId],
    );
    const existing = get("SELECT * FROM assets WHERE work_id = ? AND kind='pdf'", [workId]);
    if (existing) {
      const shaChanged = Boolean(existing.file_sha256) && existing.file_sha256 !== result.sha256;
      const nextVersion = shaChanged ? existing.extract_version + 1 : existing.extract_version;
      run(
        `UPDATE assets SET storage_rel_path=?, file_size=?, file_sha256=?, page_count=?, file_state='present',
                           missing_since=NULL, last_verified_at=?, source=?, source_url=?, downloaded_at=?,
                           extract_status='pending', extract_version=?, extract_error=NULL, updated_at=?
          WHERE id = ?`,
        [
          relPath,
          result.bytes,
          result.sha256,
          result.pageCount,
          now,
          source,
          sourceUrl,
          now,
          nextVersion,
          now,
          existing.id,
        ],
      );
      return existing.id;
    }
    return run(
      `INSERT INTO assets(work_id, kind, storage_rel_path, file_size, file_sha256, page_count, file_state,
                          extract_status, extract_version, source, source_url, downloaded_at,
                          last_verified_at, created_at, updated_at)
       VALUES(?, 'pdf', ?,?,?,?, 'present', 'pending', 0, ?,?,?,?,?,?)`,
      [workId, relPath, result.bytes, result.sha256, result.pageCount, source, sourceUrl, now, now, now, now],
    ).lastInsertRowid;
  });
}

/** @returns {{jobId:number,no:string,title:string,status:string,source:string|null,bytesDone:number,
 *             bytesTotal:number|null,attempts:number,errorCode:string|null,errorMessage:string|null,updatedAt:number}} */
function mapJob(row) {
  return {
    jobId: row.id,
    no: row.no,
    title: row.title,
    status: row.status,
    source: row.source,
    url: row.url,
    httpStatus: row.http_status,
    bytesDone: row.bytes_done,
    bytesTotal: row.bytes_total,
    attempts: row.attempts,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    nextRetryAt: row.next_retry_at,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    updatedAt: row.finished_at || row.started_at || row.created_at,
  };
}

const JOB_SELECT = `SELECT j.*, w.no AS no, w.title AS title FROM download_jobs j JOIN works w ON w.id = j.work_id`;

/** GET /api/jobs/download */
export function listJobs({ status, limit = 20 } = {}) {
  const params = [];
  let where = '';
  if (status) {
    where = 'WHERE j.status = ?';
    params.push(status);
  }
  params.push(Math.min(Number(limit) || 20, 200));
  const rows = all(`${JOB_SELECT} ${where} ORDER BY j.id DESC LIMIT ?`, params);
  const live = new Map([...progress.entries()].map(([id, p]) => [id, p]));
  return rows.map((r) => {
    const job = mapJob(r);
    const p = live.get(r.id);
    if (p && ACTIVE_STATUSES.includes(r.status)) {
      job.bytesDone = p.bytesDone;
      job.bytesTotal = p.bytesTotal ?? job.bytesTotal;
    }
    return job;
  });
}

/** GET /api/jobs/download/:id */
export function getJob(id) {
  const row = get(`${JOB_SELECT} WHERE j.id = ?`, [Number(id)]);
  if (!row) throw new AppError('E_NOT_FOUND', `下载任务不存在：${id}`, { jobId: id });
  return mapJob(row);
}

/** POST /api/jobs/download/:id/retry */
export function retryJob(id) {
  const job = get('SELECT * FROM download_jobs WHERE id = ?', [Number(id)]);
  if (!job) throw new AppError('E_NOT_FOUND', `下载任务不存在：${id}`, { jobId: id });
  if (!['failed', 'needs_manual', 'canceled'].includes(job.status)) {
    throw new AppError('E_CONFLICT', `只有 failed/needs_manual/canceled 的任务能重试（当前 ${job.status}）`, {
      jobId: id,
      status: job.status,
    });
  }
  // needs_manual 重试：如果依然没有自动源，会立刻回到 needs_manual（不假装成功）
  run(
    `UPDATE download_jobs SET status='queued', next_retry_at=NULL, error_code=NULL, error_message=NULL,
            finished_at=NULL, attempts=0 WHERE id = ?`,
    [Number(id)],
  );
  queue.unshift(Number(id));
  pump();
  return { jobId: Number(id), status: 'queued' };
}

/** POST /api/jobs/download/:id/cancel */
export async function cancelJob(id) {
  const job = get('SELECT * FROM download_jobs WHERE id = ?', [Number(id)]);
  if (!job) throw new AppError('E_NOT_FOUND', `下载任务不存在：${id}`, { jobId: id });
  const ctl = controllers.get(Number(id));
  if (ctl) ctl.abort();
  const idx = queue.indexOf(Number(id));
  if (idx >= 0) queue.splice(idx, 1);
  run(
    `UPDATE download_jobs SET status='canceled', error_code='E_CANCELED', error_message='用户取消',
            finished_at=? WHERE id = ?`,
    [Date.now(), Number(id)],
  );
  progress.delete(Number(id));
  return { canceled: true };
}

/** 是否有活跃下载（/api/health 用） */
export function activeDownloadCount() {
  return get(
    `SELECT count(*) AS n FROM download_jobs WHERE status IN ('queued','resolving','downloading','verifying')`,
  ).n;
}

export { booted };
