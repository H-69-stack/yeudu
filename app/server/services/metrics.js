/**
 * 精选与最新（v10）：给每个专题算「最值得读」的排序分，并抓 Crossref 被引次数。
 *
 * 为什么需要：库里只有题录，没有「哪篇重要」的信号。用户希望每个专题下能直接看
 * 「最值得读的 10 篇」和「最新的 10 篇」，所以这里提供两个能力：
 *   1. 被引次数（Crossref `is-referenced-by-count`，免费、无需 key）：只对拿得到 DOI 的行抓，
 *      失败也会记 citations_at，避免每次启动都重试同一批坏 DOI。
 *   2. pick_score：把被引、类型权威、可读性（有 PDF/DOI）、跨库重复（同一文献出现在多个库，
 *      通常说明它是该方向的必读）合成一个排序键，写回 works.pick_score 供 SQL 直接 ORDER BY。
 *
 * 设计取舍：
 *   - 分数只用于「排序建议」，不改任何题录字段；用户随时可以重算/重抓。
 *   - 被引用 log10 压缩，避免一篇万引综述把整个专题压扁。
 *   - 类型按「包含」匹配（数据里有「预印本/技术报告」「会议·顶会」等自由值）。
 */
import { all, get, run } from '../db.js';
import { config } from '../config.js';
import { createLogger } from '../logger.js';

const log = createLogger('metrics');

const TYPE_BASE = {
  期刊: 1.0,
  会议: 0.9,
  专著: 0.8,
  预印本: 0.35,
  非同行评审: 0.15,
};

/** 类型权重：按关键词包含匹配；未知类型给中间值 0.5（不至于把条目标成 0 分） */
export function typeWeight(type) {
  const t = String(type || '').trim();
  if (!t) return 0.5;
  for (const [key, w] of Object.entries(TYPE_BASE)) {
    if (t.includes(key)) return w;
  }
  return 0.5;
}

/** 被引压缩：0 次 → 0；10 次 → 1；100 次 → 2；封顶 6（≈百万引） */
export function citationScore(citations) {
  const n = Number(citations);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(6, Math.log10(1 + n));
}

/**
 * 综合分（纯函数，便于测试）。
 * @param {{type?:string, citations?:number, fileState?:string, doi?:string, arxivId?:string,
 *          verifyStatus?:string}} row
 * @param {{crossLibDup?:number}} [opts] crossLibDup = 同一 DOI 出现在几个库里（1 或缺省 = 不重复）
 */
export function computePickScore(row, opts = {}) {
  const dup = Number(opts.crossLibDup) || 1;
  let score = citationScore(row.citations) * 1.6 + typeWeight(row.type);
  if (row.fileState === 'present') score += 0.3; // 能直接读全文的优先级更高
  if (row.doi) score += 0.1;
  if (row.verifyStatus) score += 0.05;
  if (row.arxivId) score += 0.05;
  // 跨库重复说明这篇被多个方向的清单共同收录，通常是该领域绕不开的文献
  if (dup > 1) score += 0.35 * Math.min(3, dup - 1);
  return Number(score.toFixed(4));
}

/** 同一 DOI（小写）跨几个库出现；返回 Map<doiLower, count> */
function crossLibraryDupMap() {
  const rows = all(
    `SELECT lower(doi) AS k, count(DISTINCT library_key) AS n
       FROM works
      WHERE retired = 0 AND doi IS NOT NULL AND trim(doi) <> ''
      GROUP BY lower(doi)`,
  );
  return new Map(rows.map((r) => [r.k, r.n]));
}

/**
 * 重算 pick_score（可限定库）。只写排序键，不动 updated_at。
 * @param {{library?:string}} [opts]
 */
export function recomputeScores(opts = {}) {
  const scope = String(opts.library || 'all');
  const params = [];
  const where = ['w.retired = 0'];
  if (scope !== 'all') {
    where.push('w.library_key = ?');
    params.push(scope);
  }
  const rows = all(
    `SELECT w.id, w.library_key, w.type, w.citations, w.doi, w.arxiv_id, w.verify_status,
            w.section_no, a.file_state
       FROM works w
       LEFT JOIN assets a ON a.work_id = w.id AND a.kind = 'pdf'
      WHERE ${where.join(' AND ')}`,
    params,
  );
  const dups = crossLibraryDupMap();
  let n = 0;
  for (const row of rows) {
    const key = row.doi ? String(row.doi).toLowerCase() : '';
    const score = computePickScore(
      {
        type: row.type,
        citations: row.citations,
        fileState: row.file_state,
        doi: row.doi,
        arxivId: row.arxiv_id,
        verifyStatus: row.verify_status,
      },
      { crossLibDup: key ? dups.get(key) || 1 : 1 },
    );
    run('UPDATE works SET pick_score = ? WHERE id = ?', [score, row.id]);
    n += 1;
  }
  log.info('metrics.recompute', { scope, rows: n });
  return { library: scope, updated: n };
}

/* ── Crossref + OpenAlex 双源被引抓取 ──────────────────────────────── */

function timeoutSignal(ms) {
  return AbortSignal.timeout(ms);
}

/** 去掉 arXiv 版本号后缀（如 2401.12345v2 → 2401.12345） */
export function cleanArxivId(arxivId) {
  return String(arxivId || '')
    .trim()
    .replace(/^arxiv:\s*/i, '')
    .replace(/v\d+$/i, '');
}

/**
 * 抓一个 DOI 的被引次数（Crossref，保留原导出签名）。
 * @returns {Promise<{ok:boolean, citations:number|null, status:number, error?:string}>}
 */
export async function fetchCitationCount(doi, { fetchImpl = fetch, mailto = '' } = {}) {
  const url = `https://api.crossref.org/works/${encodeURIComponent(doi)}${
    mailto ? `?mailto=${encodeURIComponent(mailto)}` : ''
  }`;
  try {
    const res = await fetchImpl(url, {
      headers: { 'User-Agent': `AgentLit/1.0 (${mailto || 'local'})`, Accept: 'application/json' },
      signal: timeoutSignal(config.metrics.timeoutMs),
    });
    if (res.status === 404) return { ok: true, citations: 0, status: 404 };
    if (!res.ok) return { ok: false, citations: null, status: res.status, error: `HTTP ${res.status}` };
    const body = await res.json();
    const n = body?.message?.['is-referenced-by-count'];
    return { ok: true, citations: Number.isFinite(Number(n)) ? Number(n) : 0, status: res.status };
  } catch (e) {
    return { ok: false, citations: null, status: 0, error: e?.message || String(e) };
  }
}

/**
 * 通过 OpenAlex 抓被引次数（免费、无需 key，原生覆盖 arXiv 论文）。
 * 优先按 DOI 查，无 DOI 时按 10.48550/arXiv.<id> 查。
 * @returns {Promise<{ok:boolean, citations:number|null, status:number, source:'openalex', error?:string}>}
 */
export async function fetchOpenAlexCitation({ doi = '', arxivId = '', fetchImpl = fetch, mailto = '' } = {}) {
  const cleanDoi = String(doi || '').trim();
  const cleanAx = cleanArxivId(arxivId);
  const lookup = cleanDoi ? cleanDoi : cleanAx ? `10.48550/arXiv.${cleanAx}` : '';
  if (!lookup) return { ok: false, citations: null, status: 0, source: 'openalex', error: 'missing-id' };
  const qs = `select=cited_by_count,doi${mailto ? `&mailto=${encodeURIComponent(mailto)}` : ''}`;
  const url = `https://api.openalex.org/works/https://doi.org/${encodeURIComponent(lookup)}?${qs}`;
  try {
    const res = await fetchImpl(url, {
      headers: { 'User-Agent': `AgentLit/1.0 (${mailto || 'local'})`, Accept: 'application/json' },
      signal: timeoutSignal(config.metrics.timeoutMs),
    });
    if (res.status === 404) return { ok: true, citations: 0, status: 404, source: 'openalex' };
    if (!res.ok) return { ok: false, citations: null, status: res.status, source: 'openalex', error: `HTTP ${res.status}` };
    const body = await res.json();
    const n = body?.cited_by_count;
    return { ok: true, citations: Number.isFinite(Number(n)) ? Number(n) : 0, status: res.status, source: 'openalex' };
  } catch (e) {
    return { ok: false, citations: null, status: 0, source: 'openalex', error: e?.message || String(e) };
  }
}

/** 待抓的 DOI（保留原导出签名） */
export function pendingDois({ library = 'all', force = false } = {}) {
  const params = [];
  let where = "retired = 0 AND doi IS NOT NULL AND trim(doi) <> ''";
  if (library !== 'all') {
    where += ' AND library_key = ?';
    params.push(library);
  }
  if (!force) where += ' AND citations_at IS NULL';
  return all(
    `SELECT lower(doi) AS doi, count(*) AS works, max(citations_at) AS lastAt
       FROM works WHERE ${where} GROUP BY lower(doi) ORDER BY works DESC, doi ASC`,
    params,
  );
}

/** 待抓的 arXiv 条目（仅针对 DOI 为空但有 arXiv 的行，按去版本化 arXiv ID 去重） */
export function pendingArxiv({ library = 'all', force = false } = {}) {
  const params = [];
  let where = "retired = 0 AND (doi IS NULL OR trim(doi) = '') AND arxiv_id IS NOT NULL AND trim(arxiv_id) <> ''";
  if (library !== 'all') {
    where += ' AND library_key = ?';
    params.push(library);
  }
  if (!force) where += ' AND citations_at IS NULL';
  const rows = all(`SELECT id, arxiv_id FROM works WHERE ${where}`, params);
  const byAx = new Map();
  for (const r of rows) {
    const k = cleanArxivId(r.arxiv_id).toLowerCase();
    if (!k) continue;
    if (!byAx.has(k)) byAx.set(k, { arxivId: cleanArxivId(r.arxiv_id), workIds: [] });
    byAx.get(k).workIds.push(r.id);
  }
  return [...byAx.values()].sort((a, b) => b.workIds.length - a.workIds.length || a.arxivId.localeCompare(b.arxivId));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 批量双源抓被引并回写（Crossref + OpenAlex 回退，覆盖 DOI 与纯 arXiv 论文）。
 * @param {{library?:string, limit?:number, force?:boolean, concurrency?:number, fetchImpl?:Function, onProgress?:Function}} opts
 */
export async function refreshCitations(opts = {}) {
  const library = opts.library || 'all';
  const limit = Math.max(0, Number(opts.limit) || 0);
  const concurrency = Math.min(Math.max(1, Number(opts.concurrency) || config.metrics.concurrency), 8);
  const force = Boolean(opts.force);
  const fetchImpl = opts.fetchImpl || fetch;
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const mailto = config.metrics.mailto || config.enrich.mailto;

  const doiTargets = pendingDois({ library, force }).map((d) => ({ kind: 'doi', doi: d.doi, key: d.doi }));
  const axTargets = pendingArxiv({ library, force }).map((a) => ({ kind: 'arxiv', arxivId: a.arxivId, workIds: a.workIds, key: `arxiv:${a.arxivId}` }));
  const allPending = [...doiTargets, ...axTargets];
  const targets = limit ? allPending.slice(0, limit) : allPending;
  const started = Date.now();
  let done = 0;
  let filled = 0;
  let failed = 0;
  let noMatch = 0;
  const now = Date.now();
  const items = [];

  log.info('metrics.refresh.start', {
    library,
    targets: targets.length,
    doiTargets: doiTargets.length,
    arxivTargets: axTargets.length,
    force,
    concurrency,
  });

  let cursor = 0;
  async function worker() {
    while (cursor < targets.length) {
      const t = targets[cursor++];
      let out;
      let source = 'crossref';
      if (t.kind === 'doi') {
        const cr = await fetchCitationCount(t.doi, { fetchImpl, mailto });
        if (cr.ok && cr.citations > 0) {
          out = cr;
        } else {
          // Crossref 失败 / 0 / 404 → 用 OpenAlex 回退取较大有效值
          const oa = await fetchOpenAlexCitation({ doi: t.doi, fetchImpl, mailto });
          if (oa.ok && (!cr.ok || oa.citations >= cr.citations)) {
            out = oa;
            source = 'openalex';
          } else {
            out = cr;
          }
        }
      } else {
        out = await fetchOpenAlexCitation({ arxivId: t.arxivId, fetchImpl, mailto });
        source = 'openalex';
      }
      done += 1;
      if (!out.ok) {
        failed += 1;
        // 网络/5xx 不写 citations_at：下一轮还会重试
        items.push({ doi: t.key, source, status: 'error', error: out.error, http: out.status });
      } else {
        if (out.citations > 0) filled += 1;
        else noMatch += 1;
        if (t.kind === 'doi') {
          run(
            'UPDATE works SET citations = ?, citations_at = ? WHERE lower(doi) = ? AND retired = 0',
            [out.citations, now, t.doi],
          );
        } else {
          const ph = t.workIds.map(() => '?').join(',');
          run(
            `UPDATE works SET citations = ?, citations_at = ? WHERE id IN (${ph}) AND retired = 0`,
            [out.citations, now, ...t.workIds],
          );
        }
        items.push({ doi: t.key, source, status: out.citations > 0 ? 'ok' : 'zero', citations: out.citations });
      }
      onProgress({ done, total: targets.length, ok: filled, failed });
      if (config.metrics.delayMs) await sleep(config.metrics.delayMs);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length || 1) }, () => worker()));

  const summary = {
    ok: true,
    library,
    force,
    targets: targets.length,
    filled,
    noMatch,
    failed,
    durationMs: Date.now() - started,
    remaining: Math.max(0, allPending.length - targets.length),
    items,
  };
  log.info('metrics.refresh.done', {
    targets: summary.targets,
    filled,
    noMatch,
    failed,
    durationMs: summary.durationMs,
  });
  return summary;
}

/** 抓取/评分现状（给设置页与 CLI 显示） */
export function metricsStatus(library = 'all') {
  const params = [];
  let where = 'retired = 0';
  if (library !== 'all') {
    where += ' AND library_key = ?';
    params.push(library);
  }
  const row = get(
    `SELECT count(*) AS total,
            sum(CASE WHEN doi IS NOT NULL AND trim(doi) <> '' THEN 1 ELSE 0 END) AS withDoi,
            sum(CASE WHEN arxiv_id IS NOT NULL AND trim(arxiv_id) <> '' THEN 1 ELSE 0 END) AS withArxiv,
            sum(CASE WHEN (doi IS NOT NULL AND trim(doi) <> '') OR (arxiv_id IS NOT NULL AND trim(arxiv_id) <> '') THEN 1 ELSE 0 END) AS eligible,
            sum(CASE WHEN citations_at IS NOT NULL THEN 1 ELSE 0 END) AS attempted,
            sum(CASE WHEN citations IS NOT NULL THEN 1 ELSE 0 END) AS withCitations,
            max(citations_at) AS lastAt,
            sum(CASE WHEN pick_score > 0 THEN 1 ELSE 0 END) AS scored
       FROM works WHERE ${where}`,
    params,
  );
  return {
    library,
    total: row.total || 0,
    withDoi: row.withDoi || 0,
    withArxiv: row.withArxiv || 0,
    eligible: row.eligible || 0,
    attempted: row.attempted || 0,
    withCitations: row.withCitations || 0,
    scored: row.scored || 0,
    lastAt: row.lastAt || null,
  };
}
