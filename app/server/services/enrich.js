/**
 * 外部标识符补全（DOI / arXiv）：把「只有题录、没有可跳转地址」的条目接上原文页面。
 *
 * 设计红线（宁缺毋滥）：
 *   1. 只补空字段，绝不覆盖已有的 DOI / arXiv / 链接；
 *   2. 候选必须同时过三关：标题相似度 ≥ 阈值、年份差 ≤ 1 年、第一作者姓氏一致；
 *      任一关拿不到数据（如清单没作者）就跳过该关，不因“缺数据”误判为通过；
 *   3. 匹配不上就留空并给出原因，绝不猜；
 *   4. 批量接口串行限速、带超时与一次重试，失败只记 error，不阻塞其余条目。
 *
 * 外部服务：Crossref（api.crossref.org）与 arXiv（export.arxiv.org）。两者都不需要 key。
 * 建议在 config.local.json 里配置 enrich.mailto，Crossref 会给“礼貌池”更稳的配额。
 */
import { config } from '../config.js';
import { all, get, run } from '../db.js';
import { AppError } from '../errors.js';
import { parseLibraryScope } from '../libraries.js';

const SCHOLARLY_TYPES = new Set([
  'journal-article',
  'proceedings-article',
  'book-chapter',
  'book',
  'monograph',
  'posted-content',
  'report',
  'dissertation',
  'reference-entry',
]);

const BAD_TITLE_RE = /^(erratum|corrigendum|retraction|correction|editorial|table of contents)\b/i;

/** 归一化标题：NFKC → 去变音 → 小写 → & 视作 and → 非字母数字变空格 → 压空白 */
export function normalizeTitle(input) {
  return String(input == null ? '' : input)
    .normalize('NFKC')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function bigrams(s) {
  const out = [];
  const chars = [...s.replace(/\s+/g, '')];
  for (let i = 0; i < chars.length - 1; i += 1) out.push(chars[i] + chars[i + 1]);
  return out;
}

/** 标题相似度：字符二元组 Dice 与词集合 Jaccard 取较大者（对语序、标点、副标题更稳） */
export function titleSimilarity(a, b) {
  const x = normalizeTitle(a);
  const y = normalizeTitle(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const A = bigrams(x);
  const B = bigrams(y);
  const countA = new Map();
  for (const g of A) countA.set(g, (countA.get(g) || 0) + 1);
  let hit = 0;
  for (const g of B) {
    const n = countA.get(g) || 0;
    if (n > 0) {
      hit += 1;
      countA.set(g, n - 1);
    }
  }
  const dice = (2 * hit) / (A.length + B.length || 1);
  const ta = new Set(x.split(' '));
  const tb = new Set(y.split(' '));
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter += 1;
  const jaccard = inter / (ta.size + tb.size - inter || 1);
  return Math.max(dice, jaccard);
}

/** 提取第一作者姓氏：优先逗号前的姓（"Vaswani, A."），否则取最后一个词（"Ashish Vaswani"） */
export function firstAuthorSurname(authors) {
  const raw = String(authors || '').trim();
  if (!raw) return '';
  const first = raw.split(/[;；]|\band\b|、/i)[0] || raw;
  const part = first.split(',')[0].trim();
  // "Ashish Vaswani" / "Y. Wang" 都取最后一个词；"Vaswani" 原样
  const candidate = part.includes(' ') ? part.split(/\s+/).pop() : part;
  return normalizeTitle(candidate).replace(/\s+/g, '');
}

/** 年份：数字或可解析字符串；解析不出返回 null（null 表示“不知道”，不参与否决） */
export function yearOf(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  const m = String(value).match(/\b(1[5-9]\d{2}|20\d{2}|21\d{2})\b/);
  return m ? Number(m[1]) : null;
}

function crossrefYear(item) {
  const parts = item && item.issued && item.issued['date-parts'];
  const y = Array.isArray(parts) && Array.isArray(parts[0]) ? parts[0][0] : null;
  return yearOf(y);
}

function crossrefSurname(item) {
  const first = item && Array.isArray(item.author) ? item.author[0] : null;
  if (!first) return '';
  return normalizeTitle(first.family || first.name || '').replace(/\s+/g, '');
}

/**
 * 评估一条 Crossref 候选。返回 {accepted, reason, similarity, matchedTitle, matchedYear}。
 * reason 取值：ok / bad-type / bad-title / year-mismatch / author-mismatch / missing-doi
 */
export function evaluateCrossref(item, work, opts = {}) {
  const minScore = Number(opts.minTitleScore) > 0 ? Number(opts.minTitleScore) : 0.96;
  const yearTolerance = Number(opts.yearTolerance) > 0 ? Number(opts.yearTolerance) : 1;
  const candTitle = item && Array.isArray(item.title) ? item.title[0] : item && item.title;
  const cand = {
    source: 'crossref',
    doi: String((item && item.DOI) || '').trim(),
    title: String(candTitle || '').trim(),
    year: crossrefYear(item),
    similarity: titleSimilarity(candTitle, work && work.title),
    type: String((item && item.type) || ''),
  };
  cand.accepted = false;

  if (!cand.doi) return { ...cand, reason: 'missing-doi' };
  if (cand.type && !SCHOLARLY_TYPES.has(cand.type)) return { ...cand, reason: 'bad-type' };
  if (!cand.title || BAD_TITLE_RE.test(cand.title)) return { ...cand, reason: 'bad-title' };
  if (cand.similarity < minScore) return { ...cand, reason: 'bad-title' };

  const wy = yearOf(work && work.year);
  if (wy !== null && cand.year !== null && Math.abs(wy - cand.year) > yearTolerance) {
    return { ...cand, reason: 'year-mismatch' };
  }
  // 年份缺失的一侧不否决，但要求标题几乎完全一致，避免“同题不同年”的张冠李戴
  if ((wy === null || cand.year === null) && cand.similarity < 0.985) {
    return { ...cand, reason: 'year-mismatch' };
  }

  const ws = firstAuthorSurname(work && work.authors);
  const cs = crossrefSurname(item);
  if (ws && cs && ws !== cs) return { ...cand, reason: 'author-mismatch' };

  return { ...cand, accepted: true, reason: 'ok' };
}

/** 从 arXiv Atom XML 里粗取条目（不引依赖：结构固定，只需 title/id/name/published） */
export function parseArxivEntries(xml) {
  const text = String(xml || '');
  const blocks = text.split(/<entry>/i).slice(1);
  const out = [];
  for (const block of blocks) {
    const pick = (re) => {
      const m = block.match(re);
      return m ? m[1].replace(/\s+/g, ' ').trim() : '';
    };
    const title = pick(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const id = pick(/<id[^>]*>([\s\S]*?)<\/id>/i);
    const name = pick(/<name[^>]*>([\s\S]*?)<\/name>/i);
    const published = pick(/<published[^>]*>([\s\S]*?)<\/published>/i);
    if (!title || !id) continue;
    const arxivId = id.replace(/^https?:\/\/arxiv\.org\/abs\//i, '').replace(/v\d+$/, '');
    out.push({
      source: 'arxiv',
      arxivId,
      title: title.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'),
      year: yearOf(published),
      firstAuthor: name,
      url: `https://arxiv.org/abs/${arxivId}`,
    });
  }
  return out;
}

/** 评估一条 arXiv 候选：标题必须高度一致（≥0.97），姓氏一致时否决不一致 */
export function evaluateArxiv(entry, work, opts = {}) {
  const minScore = Number(opts.arxivMinScore) > 0 ? Number(opts.arxivMinScore) : 0.97;
  const yearTolerance = Number(opts.yearTolerance) > 0 ? Number(opts.yearTolerance) : 1;
  const similarity = titleSimilarity(entry.title, work && work.title);
  const cand = {
    source: 'arxiv',
    arxivId: entry.arxivId,
    title: entry.title,
    year: entry.year,
    similarity,
    url: entry.url,
  };
  if (!entry.arxivId) return { ...cand, accepted: false, reason: 'missing-arxiv-id' };
  if (similarity < minScore) return { ...cand, accepted: false, reason: 'bad-title' };
  const ws = firstAuthorSurname(work && work.authors);
  const as = firstAuthorSurname(entry.firstAuthor);
  if (ws && as && ws !== as) return { ...cand, accepted: false, reason: 'author-mismatch' };
  const wy = yearOf(work && work.year);
  if (wy !== null && entry.year !== null && Math.abs(wy - entry.year) > yearTolerance) {
    return { ...cand, accepted: false, reason: 'year-mismatch' };
  }
  return { ...cand, accepted: true, reason: 'ok' };
}

async function fetchWithRetry(url, { timeoutMs, fetchImpl }) {
  const doFetch = fetchImpl || fetch;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = await doFetch(url, {
      signal: AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined,
      headers: { 'user-agent': `agentlit/1.0 (${config.enrich.mailto || 'no-mailto'})` },
    });
    if (res.status === 429 || res.status === 503) {
      if (attempt === 0) {
        await sleep(1200);
        continue;
      }
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  }
  throw new Error('HTTP 429/503（重试后仍失败）');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Crossref 按题录检索，返回评估后的候选（按相似度降序，最多 rows 条） */
export async function lookupCrossref(work, { fetchImpl, rows = 5 } = {}) {
  const cfg = config.enrich;
  const params = new URLSearchParams({
    'query.bibliographic': `${work.title} ${firstAuthorSurname(work.authors) || ''} ${work.year || ''}`.trim(),
    rows: String(rows),
    select: 'DOI,title,author,issued,type,container-title',
  });
  if (cfg.mailto) params.set('mailto', cfg.mailto);
  const url = `https://api.crossref.org/works?${params.toString()}`;
  const res = await fetchWithRetry(url, { timeoutMs: cfg.timeoutMs, fetchImpl });
  const json = await res.json();
  const items = json && json.message && Array.isArray(json.message.items) ? json.message.items : [];
  return items
    .map((it) => evaluateCrossref(it, work, { minTitleScore: cfg.minTitleScore, yearTolerance: cfg.yearTolerance }))
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, rows);
}

// arXiv 的 robots/使用条款要求约 3 秒一次的节奏，批量补全时单独节流
// （测试注入 fetchImpl 时不节流，避免用例变慢）
const ARXIV_MIN_GAP_MS = 3200;
let lastArxivAt = 0;
async function throttleArxiv() {
  const wait = ARXIV_MIN_GAP_MS - (Date.now() - lastArxivAt);
  if (wait > 0) await sleep(wait);
  lastArxivAt = Date.now();
}

/** arXiv 按标题精确检索（取前 5 条再本地比对，绝不直接采用第一条） */
export async function lookupArxiv(work, { fetchImpl } = {}) {
  const cfg = config.enrich;
  const q = String(work.title || '').replace(/["\\]/g, ' ').trim();
  if (!q) return [];
  if (!fetchImpl) await throttleArxiv();
  const url = `https://export.arxiv.org/api/query?search_query=ti:${encodeURIComponent(`"${q}"`)}&start=0&max_results=5`;
  const res = await fetchWithRetry(url, { timeoutMs: cfg.timeoutMs, fetchImpl });
  const xml = await res.text();
  return parseArxivEntries(xml)
    .map((e) => evaluateArxiv(e, work, { arxivMinScore: cfg.arxivMinScore, yearTolerance: cfg.yearTolerance }))
    .sort((a, b) => b.similarity - a.similarity);
}

function isPlainEmpty(v) {
  return v === null || v === undefined || String(v).trim() === '';
}

/** 把结论写库：只填空字段；返回实际写了哪些字段（不覆盖任何已有值） */
function applyMatch(row, match) {
  const sets = [];
  const params = [];
  const fields = [];
  if (match.source === 'crossref' && isPlainEmpty(row.doi)) {
    sets.push('doi = ?');
    params.push(match.doi);
    fields.push('doi');
  }
  if (match.source === 'arxiv' && isPlainEmpty(row.arxiv_id)) {
    sets.push('arxiv_id = ?');
    params.push(match.arxivId);
    fields.push('arxiv_id');
  }
  if (!sets.length) return [];
  sets.push('updated_at = ?');
  params.push(Date.now());
  run(`UPDATE works SET ${sets.join(', ')} WHERE id = ?`, [...params, row.id]);
  return fields;
}

const SELECT_MISSING = (
  scope,
) => `SELECT id, no, display_no, library_key, title, authors, year, doi, arxiv_id, link
   FROM works
   WHERE retired = 0
     AND COALESCE(doi, '') = '' AND COALESCE(arxiv_id, '') = '' AND COALESCE(link, '') = ''
     ${scope.all ? '' : 'AND library_key = ?'}`;

/** 当前作用域里“三个标识都没有”的条目数（用于批量进度） */
export function countMissing(library) {
  const scope = parseLibraryScope(library);
  const row = get(
    `SELECT count(*) AS n FROM works
     WHERE retired = 0
       AND COALESCE(doi, '') = '' AND COALESCE(arxiv_id, '') = '' AND COALESCE(link, '') = ''
       ${scope.all ? '' : 'AND library_key = ?'}`,
    scope.all ? [] : [scope.key],
  );
  return Number((row && row.n) || 0);
}

let bulkRunning = false;

/**
 * 批量补全一批（默认 20 条），串行 + 限速。
 * @param {{library?:string, limit?:number, dryRun?:boolean, fetchImpl?:Function}} p
 */
export async function scanBatch(p = {}) {
  const scope = parseLibraryScope(p.library);
  const limit = Math.max(1, Math.min(Number(p.limit) || 20, config.enrich.maxBatch));
  const dryRun = p.dryRun === true;
  if (bulkRunning) throw new AppError('E_CONFLICT', '已有一批补全任务在运行，请稍后再试');
  bulkRunning = true;
  const started = Date.now();
  try {
    const rows = all(
      `${SELECT_MISSING(scope)} ORDER BY library_key, sort_no, no LIMIT ?`,
      scope.all ? [limit] : [scope.key, limit],
    );
    const items = [];
    for (const row of rows) {
      items.push(await enrichRow(row, { dryRun, fetchImpl: p.fetchImpl }));
      await sleep(config.enrich.delayMs);
    }
    const summary = {
      ok: true,
      library: scope.key,
      dryRun,
      scanned: items.length,
      filled: items.filter((i) => i.applied).length,
      matched: items.filter((i) => i.status === 'filled').length,
      noMatch: items.filter((i) => i.status === 'no_match').length,
      rejected: items.filter((i) => i.status === 'rejected').length,
      errors: items.filter((i) => i.status === 'error').length,
      items,
      remaining: countMissing(scope.key),
      durationMs: Date.now() - started,
    };
    return summary;
  } finally {
    bulkRunning = false;
  }
}

/** 单条：命中即写库（可 dryRun），返回候选明细供人工复核 */
export async function enrichOne(no, { dryRun = false, fetchImpl } = {}) {
  const row = get(
    'SELECT id, no, display_no, library_key, title, authors, year, doi, arxiv_id, link FROM works WHERE no = ?',
    [no],
  );
  if (!row) throw new AppError('E_NOT_FOUND', `条目不存在：${no}`, { no });
  if (!isPlainEmpty(row.doi) || !isPlainEmpty(row.arxiv_id) || !isPlainEmpty(row.link)) {
    return {
      ok: true,
      skipped: true,
      no: row.no,
      displayNo: row.display_no,
      libraryKey: row.library_key,
      title: row.title,
      year: row.year,
      reason: '已有 DOI / arXiv / 链接，补全只填空字段，不会覆盖',
      work: { no: row.no, displayNo: row.display_no, title: row.title },
    };
  }
  return enrichRow(row, { dryRun, fetchImpl, verbose: true });
}

async function enrichRow(row, opts = {}) {
  const base = {
    no: row.no,
    displayNo: row.display_no,
    libraryKey: row.library_key,
    title: row.title,
    year: row.year,
  };
  const cfg = config.enrich;
  let cross = [];
  let arx = [];
  try {
    cross = await lookupCrossref(row, { fetchImpl: opts.fetchImpl });
  } catch (e) {
    cross = [];
    base.crossrefError = e.message;
  }
  const bestCross = cross.find((c) => c.accepted);
  if (bestCross) {
    const applied = opts.dryRun ? [] : applyMatch(row, bestCross);
    return {
      ...base,
      status: 'filled',
      source: 'crossref',
      applied: applied.length > 0,
      doi: bestCross.doi,
      url: `https://doi.org/${bestCross.doi}`,
      matchedTitle: bestCross.title,
      matchedYear: bestCross.year,
      similarity: Number(bestCross.similarity.toFixed(4)),
      reason: 'ok',
      candidates: opts.verbose ? cross : undefined,
    };
  }

  // arXiv 1991 年 8 月才上线，更早的文献只查 Crossref（省一次 3 秒的节流等待，也不影响准确率）
  const workYear = yearOf(row.year);
  const arxivPossible = workYear === null || workYear >= 1991;
  try {
    arx = arxivPossible ? await lookupArxiv(row, { fetchImpl: opts.fetchImpl }) : [];
  } catch (e) {
    base.arxivError = e.message;
  }
  const bestArx = arx.find((a) => a.accepted);
  if (bestArx) {
    const applied = opts.dryRun ? [] : applyMatch(row, bestArx);
    return {
      ...base,
      status: 'filled',
      source: 'arxiv',
      applied: applied.length > 0,
      arxivId: bestArx.arxivId,
      url: bestArx.url,
      matchedTitle: bestArx.title,
      matchedYear: bestArx.year,
      similarity: Number(bestArx.similarity.toFixed(4)),
      reason: 'ok',
      candidates: opts.verbose ? [...cross, ...arx] : undefined,
    };
  }

  const hadCandidate = cross.length > 0 || arx.length > 0;
  const near = [...cross, ...arx].sort((a, b) => b.similarity - a.similarity).slice(0, 3);
  const errors = [
    base.crossrefError ? `Crossref：${base.crossrefError}` : '',
    base.arxivError ? `arXiv：${base.arxivError}` : '',
  ]
    .filter(Boolean)
    .join('；');
  if (!hadCandidate) {
    return {
      ...base,
      status: errors ? 'error' : 'no_match',
      applied: false,
      reason: errors || '标题在 Crossref / arXiv 都没有检索到候选',
      similarity: null,
      matchedTitle: null,
      matchedYear: null,
      candidates: opts.verbose ? [] : undefined,
    };
  }
  return {
    ...base,
    status: 'rejected',
    applied: false,
    reason: near[0].reason || 'not-confident',
    similarity: near[0] ? Number(near[0].similarity.toFixed(4)) : null,
    matchedTitle: near[0] ? near[0].title : null,
    matchedYear: near[0] ? near[0].year : null,
    candidates: opts.verbose ? [...cross, ...arx] : undefined,
  };
}

/** 详情页用：只查不写，返回候选（含拒绝原因），让人自己决定 */
export async function previewCandidates(no, { fetchImpl } = {}) {
  const row = get(
    'SELECT id, no, display_no, library_key, title, authors, year, doi, arxiv_id, link FROM works WHERE no = ?',
    [no],
  );
  if (!row) throw new AppError('E_NOT_FOUND', `条目不存在：${no}`, { no });
  const cfg = config.enrich;
  let cross = [];
  let arx = [];
  let error = null;
  try {
    cross = await lookupCrossref(row, { fetchImpl });
    arx = await lookupArxiv(row, { fetchImpl });
  } catch (e) {
    error = e.message;
  }
  const candidates = [...cross, ...arx].sort((a, b) => b.similarity - a.similarity);
  return {
    ok: true,
    work: { no: row.no, displayNo: row.display_no, title: row.title, year: row.year, authors: row.authors },
    hasIdentifier: !isPlainEmpty(row.doi) || !isPlainEmpty(row.arxiv_id) || !isPlainEmpty(row.link),
    minScore: cfg.minTitleScore,
    error,
    candidates: candidates.slice(0, 6).map((c) => ({
      source: c.source,
      doi: c.doi,
      arxivId: c.arxivId,
      url: c.url || (c.doi ? `https://doi.org/${c.doi}` : `https://arxiv.org/abs/${c.arxivId}`),
      title: c.title,
      year: c.year,
      similarity: Number((c.similarity || 0).toFixed(4)),
      accepted: !!c.accepted,
      reason: c.reason,
    })),
  };
}
