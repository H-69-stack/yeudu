/**
 * 内容简介（详情页「内容简介」卡）。
 *
 * 设计取舍（与 enrich.js 同源：宁可留白，不可写错）：
 *  ① 只用「题录 + 编目备注 + 摘要」作事实来源：摘要优先 arXiv（批量、无鉴权），
 *     其次 Crossref（按 DOI 单条）。拿不到摘要时只允许概括题目所指主题。
 *  ② 输出固定 4–6 句中文、单段、120–260 字，面向不熟悉该细分领域的读者（术语先解释、可用类比）；
 *     system prompt 明确禁止补充未给出的数字/结论。
 *  ③ 生成结果写 works.intro_zh / intro_at / intro_model；不碰 updated_at（否则「最近更新」排序全乱）。
 *  ④ 批量走 CLI（server/intro-cli.js）：快照 → 逐行生成并提交 → JSONL/CSV 报告，可中断续跑。
 *
 * 说明：这里是「简介」，不是摘要翻译；英文摘要只作为事实输入，不复述原句。
 */
import { setTimeout as delay } from 'node:timers/promises';
import { config } from '../config.js';
import { AppError } from '../errors.js';
import { all, get, run } from '../db.js';
import { openaiChat } from './llm/client.js';
import { getLibraryDef } from '../libraries.js';

const MAX_ABSTRACT_CHARS = 1400;
const INTRO_MAX_CHARS = 640;
const ARXIV_API = 'https://export.arxiv.org/api/query';

/** 进程内并发锁：同一时刻只允许一个批量任务（CLI 与 HTTP 共用） */
let running = false;

export const INTRO_SYSTEM = `你是「文献工作台」的文献导读撰写者，读者是聪明但**不熟悉这个细分领域**的学生或跨界研究者。目标：让人一眼看懂这篇东西在干什么、为什么值得看一眼。

必须遵守：
1. 只使用用户给出的题录、编目备注与摘要；不得补充任何未给出的事实——不写实验数字、样本量、指标数值、因果结论、作者单位、获奖或后续影响。
2. 简体中文（摘要为英文时读懂即可，不要逐句翻译）。
3. 4–6 句、单段、共 120–260 个汉字；不分点、不加标题、不加引号、不使用 Markdown。
4. 讲人话：专业术语第一次出现时，用半句话解释它大概指什么；能用一个贴切的日常类比就用。不要堆术语、不写公式、不缩写连篇。
5. 顺序：
   a) 第一句直接说它面对什么问题、或做出了什么东西——不要用「该文献」「本文」「该书」开头，直接把对象说出来；
   b) 中间两三句说思路和做法，让外行也能跟上关键概念；
   c) 最后一句说它为什么重要、能帮读者理解什么——只用备注/摘要里已有的定位，不夸大、不引申。
6. 没有摘要时，只概括题目和备注所指的主题，语气上留有余地（「主要讨论……」「大致属于……」），不编造具体结论。
7. 不评价期刊或影响力，不照抄编目备注原句；直接输出简介正文，不要任何前缀或解释。`;

/** 去掉 HTML/JATS 标签与常见实体，压缩空白 */
export function stripMarkup(input) {
  return String(input || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/\s+/g, ' ')
    .trim();
}

/** 从 DOI 或 doi.org 链接里取 DOI（归一为小写） */
export function doiOf(row) {
  const direct = String(row.doi || '').trim();
  if (direct) return direct.toLowerCase();
  const link = String(row.link || '').trim();
  const m = link.match(/^https?:\/\/(?:dx\.)?doi\.org\/(.+)$/i);
  return m ? decodeURIComponent(m[1]).toLowerCase() : '';
}

/** 论文分类上下文（让模型知道领域；不含评价性内容） */
function libraryHint(row) {
  const def = getLibraryDef(row.library_key) || getLibraryDef('agentwf');
  return def ? `${def.label}` : '';
}

/** 构造单条简介的 user prompt（导出供测试） */
export function buildIntroPrompt(row, ctx = {}) {
  const abstract = String(ctx.abstract || '').slice(0, MAX_ABSTRACT_CHARS);
  const lines = [
    `文献库：${libraryHint(row)}`,
    `标题：${row.title || ''}`,
    row.title_zh ? `中文标题：${row.title_zh}` : null,
    row.authors ? `作者：${row.authors}` : null,
    row.year ? `年份：${row.year}` : null,
    row.venue ? `出处：${row.venue}` : null,
    row.type ? `类型：${row.type}` : null,
    row.terms ? `术语标签：${String(row.terms).slice(0, 200)}` : null,
    row.note ? `编目备注（贡献定位）：${String(row.note).slice(0, 300)}` : null,
    '',
    abstract ? `摘要（原文，可能含数学符号）：\n${abstract}` : '摘要：无（请只依据题录与备注写作，不要编造结论）。',
  ].filter(Boolean);
  return lines.join('\n');
}

/** 清理模型输出：去前缀/引号/代码块，压成单段，控制在 ≤640 字 */
export function cleanIntro(text) {
  let s = String(text || '')
    .replace(/```[a-z]*/gi, '')
    .replace(/\r/g, '\n')
    .replace(/^\s*(?:内容简介|简介|摘要)\s*[：:]\s*/u, '')
    .replace(/^[#*\-\s]+/u, '')
    .replace(/\*\*/g, '')
    .replace(/\s*\n+\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  s = s.replace(/^[“”"「『]+/u, '').replace(/[“”"」』]+$/u, '').trim();
  if (!s) return '';
  if (s.length > INTRO_MAX_CHARS) {
    const cut = s.slice(0, INTRO_MAX_CHARS);
    const lastStop = Math.max(cut.lastIndexOf('。'), cut.lastIndexOf('；'));
    s = lastStop >= 80 ? cut.slice(0, lastStop + 1) : `${cut}…`;
  }
  if (!/[。！？…]$/u.test(s)) s += '。';
  return s;
}

/** 并发池：结果顺序与输入一致 */
async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/** 解析 arXiv Atom：id_list 返回的 entry → {arxivId, summary} */
export function parseArxivSummaries(xml) {
  const out = new Map();
  const entries = String(xml || '').split(/<entry>/i).slice(1);
  for (const raw of entries) {
    const chunk = raw.split(/<\/entry>/i)[0];
    const idMatch = chunk.match(/<id>\s*https?:\/\/arxiv\.org\/abs\/([^<\s]+)\s*<\/id>/i);
    const sumMatch = chunk.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i);
    if (!idMatch || !sumMatch) continue;
    const id = idMatch[1].replace(/v\d+$/i, '');
    out.set(id.toLowerCase(), stripMarkup(sumMatch[1]));
  }
  return out;
}

/** 批量取 arXiv 摘要；未注入 fetchImpl 时按 arXiv 的礼貌间隔分批 */
export async function fetchArxivAbstracts(ids, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const unique = [...new Set(ids.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean))];
  const result = new Map();
  const chunkSize = 40;
  for (let i = 0; i < unique.length; i += chunkSize) {
    const chunk = unique.slice(i, i + chunkSize);
    const url = `${ARXIV_API}?id_list=${encodeURIComponent(chunk.join(','))}&max_results=${chunk.length}`;
    try {
      const res = await fetchImpl(url, {
        headers: { 'user-agent': 'agentlit-intro/1.0 (mailto:' + (config.enrich.mailto || 'noreply@example.com') + ')' },
        signal: AbortSignal.timeout(config.intro.timeoutMs),
      });
      if (res.ok) {
        const xml = await res.text();
        for (const [id, summary] of parseArxivSummaries(xml)) result.set(id, summary);
      }
    } catch {
      // 整批失败：这些条目退化成「只有题录」，由模型按题录写，不算致命
    }
    if (i + chunkSize < unique.length && !opts.fetchImpl) await delay(config.intro.arxivGapMs);
  }
  return result;
}

/** 单条 Crossref 摘要（JATS → 纯文本）；无摘要返回 null */
export async function fetchCrossrefAbstract(doi, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const url = `https://api.crossref.org/works/${encodeURIComponent(doi)}${config.enrich.mailto ? `?mailto=${encodeURIComponent(config.enrich.mailto)}` : ''}`;
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(config.intro.timeoutMs) });
    if (!res.ok) return null;
    const json = await res.json();
    const msg = json && json.message;
    const abstract = msg && msg.abstract;
    const clean = stripMarkup(abstract);
    return clean || null;
  } catch {
    return null;
  }
}

/**
 * 为一批行准备摘要（arXiv 批量 + Crossref 单条）。
 * @param {Array} rows
 * @returns {Promise<Map<string, {abstract:string, source:string}>>} key = no
 */
export async function resolveAbstracts(rows, opts = {}) {
  const map = new Map();
  const arxivRows = rows.filter((r) => r.arxiv_id);
  if (arxivRows.length) {
    const byId = await fetchArxivAbstracts(arxivRows.map((r) => r.arxiv_id), opts);
    for (const r of arxivRows) {
      const a = byId.get(String(r.arxiv_id).toLowerCase());
      if (a) map.set(r.no, { abstract: a, source: 'arxiv' });
    }
  }
  const rest = rows.filter((r) => !map.has(r.no) && doiOf(r));
  if (rest.length) {
    const items = await mapPool(rest, config.intro.abstractConcurrency, async (r) => {
      const a = await fetchCrossrefAbstract(doiOf(r), opts);
      return { no: r.no, abstract: a };
    });
    for (const it of items) {
      if (it && it.abstract) map.set(it.no, { abstract: it.abstract, source: 'crossref' });
    }
  }
  return map;
}

/** 生成一条简介（不写库；dryRun 时也调用模型，便于预览） */
export async function generateIntro(row, ctx = {}) {
  const abstract = ctx.abstract || '';
  const messages = [
    { role: 'system', content: INTRO_SYSTEM },
    { role: 'user', content: buildIntroPrompt(row, { abstract }) },
  ];
  const chat = ctx.chat || openaiChat;
  let lastErr = null;
  for (let attempt = 0; attempt <= 2; attempt += 1) {
    try {
      const out = await chat({
        provider: config.intro.provider,
        model: config.intro.model,
        messages,
        maxTokens: config.intro.maxTokens,
        temperature: config.intro.temperature,
        timeoutMs: config.intro.timeoutMs,
      });
      const intro = cleanIntro(out.text);
      if (!intro) throw new AppError('E_UPSTREAM', '模型返回空简介');
      return {
        ok: true,
        intro,
        model: config.intro.model,
        promptTokens: out.promptTokens,
        completionTokens: out.completionTokens,
        abstractSource: ctx.abstract ? ctx.source || 'abstract' : 'none',
      };
    } catch (e) {
      lastErr = e;
      if (e.code === 'E_RATE_LIMITED' && attempt < 2) {
        await delay(2000 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  throw lastErr || new AppError('E_UPSTREAM', '简介生成失败');
}

/** 写库：只写简介三列，不动 updated_at（避免把「最近更新」排序全部刷新） */
export function saveIntro(no, intro, model) {
  const at = Date.now();
  run('UPDATE works SET intro_zh = ?, intro_at = ?, intro_model = ? WHERE no = ?', [intro, at, model || null, no]);
  return { no, intro, introAt: at, model: model || null };
}

export function getIntro(no) {
  return get('SELECT intro_zh AS intro, intro_at AS introAt, intro_model AS model FROM works WHERE no = ?', [no]);
}

function scopeWhere(library) {
  const cond = ['w.retired = 0'];
  const params = [];
  if (library && library !== 'all') {
    cond.push('w.library_key = ?');
    params.push(library);
  }
  return { sql: cond.join(' AND '), params };
}

function pendingWhere(library) {
  const s = scopeWhere(library);
  return { sql: `${s.sql} AND (w.intro_zh IS NULL OR w.intro_zh = '')`, params: s.params };
}

/** 待生成条数（前端弹层用） */
export function countPendingIntro(library) {
  const w = pendingWhere(library);
  return get(`SELECT count(*) AS n FROM works w WHERE ${w.sql}`, w.params).n;
}

/** 覆盖情况（设置页 / 状态接口用） */
export function introStats(library) {
  const w = library && library !== 'all' ? 'AND library_key = ?' : '';
  const params = library && library !== 'all' ? [library] : [];
  const row = get(
    `SELECT count(*) AS total,
            sum(CASE WHEN intro_zh IS NOT NULL AND intro_zh <> '' THEN 1 ELSE 0 END) AS done,
            max(intro_at) AS lastAt
       FROM works WHERE retired = 0 ${w}`,
    params,
  );
  return { total: row.total, done: row.done || 0, pending: row.total - (row.done || 0), lastAt: row.lastAt || null };
}

/**
 * 批量生成（CLI 与 API 共用）。
 * force=true 时忽略「已有简介则跳过」，按快照全量重写（用于调整文风后刷新）；
 * force 模式下用 offset 翻页，避免下一批又选中同一批行。
 * @param {{library?:string, limit?:number, offset?:number, dryRun?:boolean, force?:boolean, concurrency?:number,
 *          fetchImpl?:Function, onProgress?:Function, signal?:AbortSignal}} p
 */
export async function scanBatch(p = {}) {
  const library = p.library || 'all';
  const limit = Math.min(Math.max(1, Number(p.limit) || config.intro.maxBatch), config.intro.maxBatch);
  const offset = Math.max(0, Number(p.offset) || 0);
  const dryRun = Boolean(p.dryRun);
  const force = Boolean(p.force);
  const concurrency = Math.min(Math.max(1, Number(p.concurrency) || config.intro.concurrency), 12);
  if (running) throw new AppError('E_CONFLICT', '已有简介生成任务在运行，请等它结束或先取消');
  running = true;
  const startedAt = Date.now();
  try {
    const w = force ? scopeWhere(library) : pendingWhere(library);
    const rows = all(
      `SELECT * FROM works w WHERE ${w.sql}
        ORDER BY w.library_key, w.sort_no, w.no
        LIMIT ? OFFSET ?`,
      [...w.params, limit, offset],
    );
    const summary = {
      ok: true,
      library,
      dryRun,
      force,
      scanned: rows.length,
      written: 0,
      skipped: 0,
      failed: 0,
      remaining: 0,
      items: [],
      durationMs: 0,
    };
    if (!rows.length) {
      summary.remaining = 0;
      summary.durationMs = Date.now() - startedAt;
      return summary;
    }
    const abstracts = await resolveAbstracts(rows, { fetchImpl: p.fetchImpl });
    const results = await mapPool(rows, concurrency, async (row, idx) => {
      const abs = abstracts.get(row.no) || null;
      try {
        const out = await generateIntro(row, { abstract: abs && abs.abstract, source: abs && abs.source, chat: p.chat });
        if (!dryRun) saveIntro(row.no, out.intro, out.model);
        return {
          ok: true,
          no: row.no,
          displayNo: row.display_no || row.no,
          library: row.library_key,
          title: row.title,
          year: row.year,
          intro: out.intro,
          model: out.model,
          abstractSource: out.abstractSource,
          promptTokens: out.promptTokens,
          completionTokens: out.completionTokens,
        };
      } catch (e) {
        return { ok: false, no: row.no, displayNo: row.display_no || row.no, library: row.library_key, title: row.title, error: e.message };
      } finally {
        if (p.onProgress) p.onProgress(idx + 1, rows.length, row);
      }
    });
    for (const r of results) {
      if (r.ok) summary.written += 1;
      else summary.failed += 1;
      summary.items.push(r);
    }
    summary.remaining = countPendingIntro(library);
    summary.durationMs = Date.now() - startedAt;
    return summary;
  } finally {
    running = false;
  }
}

/** 单条生成：已有简介时默认跳过（force 才重写） */
export async function generateOne(no, p = {}) {
  const row = get('SELECT * FROM works WHERE no = ?', [no]);
  if (!row) throw new AppError('E_NOT_FOUND', `条目不存在：${no}`, { no });
  if (!p.force && row.intro_zh) {
    return { ok: true, skipped: true, no: row.no, intro: row.intro_zh, introAt: row.intro_at, model: row.intro_model };
  }
  const abstracts = await resolveAbstracts([row], { fetchImpl: p.fetchImpl });
  const abs = abstracts.get(row.no) || null;
  const out = await generateIntro(row, { abstract: abs && abs.abstract, source: abs && abs.source, chat: p.chat });
  if (!p.dryRun) saveIntro(row.no, out.intro, out.model);
  return {
    ok: true,
    no: row.no,
    displayNo: row.display_no || row.no,
    library: row.library_key,
    intro: out.intro,
    model: out.model,
    abstractSource: out.abstractSource,
    dryRun: Boolean(p.dryRun),
  };
}

export function isRunning() {
  return running;
}
