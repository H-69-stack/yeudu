/**
 * 会话检索（`session_search` 工具的数据层）。
 *
 * 设计口径（见 `02-design/优化落地-研究编排与DSH式UI.md` §8）：
 *   ｜ 走 `messages_fts`（v6，rowid = messages.id）按 `bm25` 升序取候选，**按 chat_id 归并**，
 *     每个会话只留最强的一条 —— 用户要的是「哪次会话谈过这个」，不是「哪句话出现过」；
 *   ｜ FTS 不可用（老库未迁移/匹配表达式非法）时**降级 LIKE**，并置 `degraded:true`，
 *     让调用方/模型知道「这次是粗搜」；
 *   ｜ 返回结构化结果给工具层，`formatSessionSearch` 只负责渲染成 DSH 风格的文本。
 *
 * 与 `fts.js` 的 `searchSegments` 的区别：那个搜**文献正文**（segments_fts），这个搜**聊天记录**；
 * 两者共用 `toFtsText`/`buildMatchExpr`，保证中文 2-gram 与英文前缀匹配口径一致。
 */
import { config } from '../../config.js';
import { all } from '../../db.js';
import { AppError } from '../../errors.js';
import { createLogger } from '../../logger.js';
import { buildMatchExpr, toFtsText } from '../fts.js';

const log = createLogger('chat');

const SCOPES = ['all', 'work', 'chat'];

function formatTime(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '—';
  try {
    return new Date(n).toISOString();
  } catch {
    return '—';
  }
}

/**
 * 从原文截 snippet：找 query 首次出现，左右各 60 字；找不到就取前 160 字。
 * @param {string} content
 * @param {string} query
 * @param {{maxChars?:number}} [opts]
 * @returns {string}
 */
export function makeSnippet(content, query, { maxChars } = {}) {
  const text = String(content == null ? '' : content).replace(/\s+/g, ' ').trim();
  if (!text) return '';
  const cap = Math.max(20, Number(maxChars ?? config.chat.sessionSearch?.maxSnippetChars ?? 240));
  const q = String(query == null ? '' : query).trim();
  const at = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  let out;
  if (at >= 0) {
    const start = Math.max(0, at - 60);
    const end = Math.min(text.length, at + q.length + 60);
    out = `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
  } else {
    out = text.length > 160 ? `${text.slice(0, 160)}…` : text;
  }
  return out.length > cap ? `${out.slice(0, cap - 1)}…` : out;
}

/**
 * 按会话检索历史消息。
 * @param {{query:string, scope?:'all'|'work'|'chat', chatId?:number, workNo?:string,
 *          limit?:number, includeArchived?:boolean}} p
 * @returns {{query:string, scope:string, total:number, degraded:boolean,
 *            results:Array<{chatId:number, title:string, workNo:string|null, workTitle:string|null,
 *              messageId:number, role:string, createdAt:number, snippet:string, score:number|null}>}}
 */
export function searchSessions({ query, scope = 'all', chatId, workNo, limit, includeArchived } = {}) {
  const q = String(query == null ? '' : query).trim();
  if (!q) throw new AppError('E_BAD_REQUEST', 'query 不能为空', { field: 'query' });
  if (q.length > 200) throw new AppError('E_BAD_REQUEST', 'query 超过 200 字符', { field: 'query', chars: q.length });
  if (!SCOPES.includes(scope)) {
    throw new AppError('E_BAD_REQUEST', `scope 只能是 ${SCOPES.join('/')}`, { field: 'scope', scope });
  }
  const cfg = config.chat.sessionSearch || {};
  const lim = Math.min(20, Math.max(1, Number(limit) || Number(cfg.limit) || 8));
  const withArchived = includeArchived == null ? Boolean(cfg.includeArchived) : Boolean(includeArchived);
  const cid = scope === 'chat' ? Number(chatId) : null;
  if (scope === 'chat' && !Number.isInteger(cid)) {
    throw new AppError('E_BAD_REQUEST', 'scope=chat 时必须给 chatId', { field: 'chatId' });
  }
  if (scope === 'work' && !String(workNo || '').trim()) {
    throw new AppError('E_BAD_REQUEST', 'scope=work 时必须给 workNo', { field: 'workNo' });
  }

  const where = [];
  const params = [];
  if (!withArchived) where.push('c.archived = 0');
  if (scope === 'chat') {
    where.push('m.chat_id = ?');
    params.push(cid);
  } else if (scope === 'work') {
    where.push('w.no = ?');
    params.push(String(workNo).trim());
  }
  const filterSql = where.length ? ` AND ${where.join(' AND ')}` : '';
  const candidateLimit = Math.min(120, Math.max(lim * 6, 24));

  const baseCols = `m.id AS messageId, m.chat_id AS chatId, m.role, m.content, m.created_at AS createdAt,
                    c.title AS title, c.created_at AS chatCreatedAt,
                    w.no AS workNo, w.title AS workTitle`;
  const joins = `JOIN messages m ON m.id = messages_fts.rowid
                 JOIN chats c ON c.id = m.chat_id
                 JOIN works w ON w.id = c.work_id`;

  let rows = [];
  let degraded = false;
  // toFtsText 返回「空格分隔的 token 串」，buildMatchExpr 要数组（与 fts.searchSegments 的用法一致）
  const matchExpr = buildMatchExpr(toFtsText(q).split(' ').filter(Boolean));
  if (matchExpr) {
    try {
      rows = all(
        `SELECT ${baseCols}, bm25(messages_fts) AS score
           FROM messages_fts ${joins}
          WHERE messages_fts MATCH ?${filterSql}
          ORDER BY score ASC, m.id DESC
          LIMIT ?`,
        [matchExpr, ...params, candidateLimit],
      );
    } catch (e) {
      // 老库没有 messages_fts / 匹配表达式被拒 → 走 LIKE，不把整个工具打挂
      log.warn('chat.session_search_fts_failed', { message: e.message, query: q });
      rows = [];
      degraded = true;
    }
  } else {
    degraded = true;
  }

  if (!rows.length) {
    degraded = true;
    try {
      rows = all(
        `SELECT ${baseCols}, NULL AS score
           FROM messages m
           JOIN chats c ON c.id = m.chat_id
           JOIN works w ON w.id = c.work_id
          WHERE instr(lower(m.content), lower(?)) > 0${filterSql}
          ORDER BY m.id DESC
          LIMIT ?`,
        [q, ...params, candidateLimit],
      );
    } catch (e) {
      log.warn('chat.session_search_like_failed', { message: e.message });
      return { query: q, scope, total: 0, degraded: true, results: [] };
    }
  }

  // 按 chat_id 归并：候选已按 score 升序（LIKE 按 id 倒序），首次出现即该会话最强命中
  const best = new Map();
  for (const r of rows) {
    if (!best.has(r.chatId)) best.set(r.chatId, r);
  }
  const results = [...best.values()].slice(0, lim).map((r) => ({
    chatId: r.chatId,
    title: String(r.title || '') || `会话 ${r.chatId}`,
    workNo: r.workNo ?? null,
    workTitle: r.workTitle ?? null,
    messageId: r.messageId,
    role: r.role,
    createdAt: r.createdAt,
    chatCreatedAt: r.chatCreatedAt || r.createdAt,
    snippet: makeSnippet(r.content, q, { maxChars: cfg.maxSnippetChars }),
    score: r.score == null ? null : Number(r.score),
  }));
  log.info('chat.session_search', {
    query: q,
    scope,
    rows: rows.length,
    sessions: best.size,
    returned: results.length,
    degraded,
  });
  return { query: q, scope, total: results.length, degraded, results };
}

/**
 * 渲染成 DSH 风格的检索结果文本（给模型看，不是给前端）。
 * @param {{total?:number, results?:Array}} value
 * @returns {string}
 */
export function formatSessionSearch(value) {
  const v = value || {};
  const results = Array.isArray(v.results) ? v.results : [];
  if (!results.length) return 'No prior session matches found.';
  const lines = [`Session search results (${v.total == null ? results.length : v.total}):`];
  results.forEach((r, i) => {
    const title = String(r.title || '') || `会话 ${r.chatId}`;
    const work = [r.workNo, r.workTitle].filter(Boolean).join(' ');
    lines.push(`${i + 1}. Session ${r.chatId} — ${title}${work ? ` · ${work}` : ''}`);
    lines.push(`   Created: ${formatTime(r.chatCreatedAt || r.createdAt)}`);
    lines.push(`   Best match: message ${r.messageId} | ${r.role} | ${formatTime(r.createdAt)}`);
    lines.push(`   Snippet: ${r.snippet || ''}`);
  });
  return lines.join('\n');
}
