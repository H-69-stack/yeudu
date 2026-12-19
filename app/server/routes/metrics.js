/**
 * 精选与最新路由（v10）：
 *   GET  /api/metrics/status   抓取与评分现状
 *   POST /api/metrics/refresh  抓 Crossref 被引（可限量）+ 重算 pick_score
 *   POST /api/metrics/recompute 只重算分数（不联网）
 */
import { Router } from 'express';
import { metricsStatus, refreshCitations, recomputeScores } from '../services/metrics.js';
import { parseInput } from '../middleware/validate.js';

const LIBRARY_QUERY = { library: { type: 'string', maxLength: 32 } };

const REFRESH_BODY = {
  library: { type: 'string', maxLength: 32 },
  limit: { type: 'int', min: 1, max: 500, default: 50 },
  force: { type: 'bool' },
};

export function metricsRoutes() {
  const r = Router();

  r.get('/metrics/status', (req, res, next) => {
    try {
      const p = parseInput(LIBRARY_QUERY, req.query);
      res.json({ ok: true, ...metricsStatus(p.library || 'all') });
    } catch (e) {
      next(e);
    }
  });

  r.post('/metrics/refresh', async (req, res, next) => {
    try {
      const p = parseInput(REFRESH_BODY, req.body || {});
      const library = p.library || 'all';
      const out = await refreshCitations({ library, limit: p.limit, force: p.force });
      const score = recomputeScores({ library });
      res.json({ ok: true, ...out, recomputed: score.updated, status: metricsStatus(library) });
    } catch (e) {
      next(e);
    }
  });

  r.post('/metrics/recompute', (req, res, next) => {
    try {
      const p = parseInput(LIBRARY_QUERY, req.body || {});
      const out = recomputeScores({ library: p.library || 'all' });
      res.json({ ok: true, ...out });
    } catch (e) {
      next(e);
    }
  });

  return r;
}
