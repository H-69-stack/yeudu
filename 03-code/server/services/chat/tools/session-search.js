/**
 * `session_search` —— 检索历史会话（与 DSH 同名同参：`session_search`）。
 *
 * 分工（设计 §4.5 / §5）：
 *   - 本工具：参数校验、调用 core `searchSessions`、组装 `value.ui`、按 DSH 格式渲染文本。
 *   - core（A）：`messages_fts MATCH buildMatchExpr(toFtsText(query))` + `bm25` 排序、
 *     按 chat_id 归并只留最强一条、FTS 失败降级 LIKE、snippet 截取。
 *
 * render 在工具内本地实现：`render(args, value)` 是同步函数，不能动态 import core 的
 * `formatSessionSearch`；格式严格照设计 §4.5，避免与卡片展示漂移。
 */
import { config } from '../../../config.js';
import { AppError } from '../../../errors.js';
import { defineTool } from '../registry.js';
import { resolveDeps } from './_core.js';

export const SCOPES = ['all', 'work', 'chat'];

/** 单行化，避免 snippet 里的换行破坏「每条结果 4 行」的格式 */
function oneLine(text) {
  return String(text == null ? '' : text)
    .replace(/\s+/g, ' ')
    .trim();
}

/** 仿 DSH 的文本格式（设计 §4.5） */
export function formatSessionSearch(value) {
  const results = Array.isArray(value && value.results) ? value.results : [];
  if (!results.length) return 'No prior session matches found.';
  const lines = [`Session search results (${results.length}):`];
  results.forEach((r, i) => {
    const chatId = (r && r.chatId) || '';
    const title = oneLine(r && r.title) || '(无标题)';
    const createdAt = oneLine(r && r.createdAt);
    const messageId = r && r.messageId != null ? r.messageId : '';
    const role = (r && r.role) || '';
    const snippet = oneLine(r && r.snippet);
    lines.push(`${i + 1}. Session ${chatId} — ${title}`);
    lines.push(`Created: ${createdAt}`);
    lines.push(`Best match: message ${messageId} | ${role} | ${createdAt}`);
    lines.push(`Snippet: ${snippet}`);
  });
  return lines.join('\n');
}

export function renderSessionSearch(args, value) {
  return formatSessionSearch(value || args);
}

export const tool = defineTool({
  name: 'session_search',
  description:
    '在历史会话里检索之前讨论过的内容（跨会话上下文找回）。当用户说「之前聊过的…」「上次那篇…」或需要沿用早前结论/锚点时使用；它只返回命中的最强一条摘要，不替代 lit_search（文献库检索）。scope：all 全部未归档会话（默认）、work 仅当前文献、chat 仅当前会话。示例：session_search({"query":"KV cache 优化 结论","scope":"all","limit":8})。',
  parameters: {
    query: {
      type: 'string',
      required: true,
      description: '检索词（≤200 字符），用关键词而不是整句；中英文均可',
    },
    scope: {
      type: 'string',
      required: false,
      enum: SCOPES,
      description: '检索范围：all（默认，全部未归档会话）/ work（当前文献）/ chat（当前会话）',
    },
    limit: {
      type: 'number',
      required: false,
      description: '最多返回几条（1–20，默认 8）',
    },
  },
  outputSchema: {
    type: 'object',
    required: ['query', 'scope', 'total', 'degraded', 'results', 'ui'],
    properties: {
      query: { type: 'string' },
      scope: { type: 'string' },
      total: { type: 'number' },
      degraded: { type: 'boolean' },
      results: { type: 'array' },
      ui: { type: 'object' },
    },
  },
  async execute(args, ctx = {}) {
    const query = String((args && args.query) == null ? '' : args.query).trim();
    if (!query) throw new AppError('E_BAD_REQUEST', '缺少 query：请给关键词（不是整句）');
    if (query.length > 200) {
      throw new AppError('E_BAD_REQUEST', `query 太长（${query.length} 字符）：请压缩到 200 字符以内`);
    }

    const scope = String((args && args.scope) || 'all');
    if (!SCOPES.includes(scope)) {
      throw new AppError('E_BAD_REQUEST', `scope 不合法：${scope}（可选 ${SCOPES.join(' / ')}）`);
    }

    const searchCfg = (config.chat && config.chat.sessionSearch) || {};
    const defaultLimit = Number.isFinite(Number(searchCfg.limit)) ? Number(searchCfg.limit) : 8;
    let limit = defaultLimit;
    if (args && args.limit !== undefined && args.limit !== null) {
      const n = Number(args.limit);
      if (!Number.isFinite(n) || n < 1 || n > 20) {
        throw new AppError('E_BAD_REQUEST', `limit 必须在 1–20 之间（收到 ${String(args.limit)}）`);
      }
      limit = Math.trunc(n);
    }

    const chatId = ctx.chatId == null ? null : ctx.chatId;
    const workNo = ctx.workNo == null ? null : ctx.workNo;
    if (scope === 'chat' && chatId == null) {
      throw new AppError('E_BAD_REQUEST', '当前没有会话上下文，无法使用 scope=chat（改用 all）');
    }
    if (scope === 'work' && workNo == null) {
      throw new AppError('E_BAD_REQUEST', '当前没有文献上下文，无法使用 scope=work（改用 all）');
    }

    const deps = await resolveDeps(ctx, 'sessionSearch', ['searchSessions']);
    const raw = await deps.searchSessions({
      query,
      scope,
      chatId,
      workNo,
      limit,
      includeArchived: searchCfg.includeArchived === true,
    });
    if (!raw || typeof raw !== 'object') {
      throw new AppError('E_INTERNAL', 'session_search 没有返回结果（core searchSessions 返回空）', null);
    }

    const maxSnippet = Number.isFinite(Number(searchCfg.maxSnippetChars))
      ? Number(searchCfg.maxSnippetChars)
      : 240;
    const results = (Array.isArray(raw.results) ? raw.results : []).map((r) => {
      const rec = r && typeof r === 'object' ? r : {};
      return {
        chatId: rec.chatId,
        title: rec.title == null ? '' : String(rec.title),
        workNo: rec.workNo == null ? null : rec.workNo,
        workTitle: rec.workTitle == null ? '' : String(rec.workTitle),
        messageId: rec.messageId,
        role: rec.role == null ? '' : String(rec.role),
        createdAt: rec.createdAt == null ? '' : String(rec.createdAt),
        snippet: oneLine(rec.snippet).slice(0, maxSnippet),
        score: Number.isFinite(Number(rec.score)) ? Number(rec.score) : null,
      };
    });
    const total = Number.isFinite(Number(raw.total)) ? Number(raw.total) : results.length;
    const degraded = raw.degraded === true;

    return {
      query,
      scope,
      total,
      degraded,
      results,
      ui: { kind: 'session_search', query, scope, total, degraded, results },
    };
  },
  render: renderSessionSearch,
});
