/**
 * 外部标识符补全 API（§26.8）：
 *   GET  /enrich/status?library=     当前作用域还缺多少条标识符
 *   POST /enrich/scan                批量补一批（串行限速，只填空字段）
 *   POST /works/:no/enrich           单条补全（命中即写；dryRun 时只报结果）
 *   POST /works/:no/enrich/preview   单条候选预览（只查不写，供人工复核后手动采用）
 *
 * 写库动作全部在 service 内完成；本文件只做参数边界与错误透传。
 */
import express from 'express';
import { AppError } from '../errors.js';
import { countMissing, enrichOne, previewCandidates, scanBatch } from '../services/enrich.js';
import { WORK_NO_PATTERN } from '../middleware/validate.js';

function intInRange(value, { name, min, max, fallback }) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new AppError('E_BAD_REQUEST', `${name} 必须是 ${min}–${max} 的整数`, { field: name, value });
  }
  return n;
}

export function enrichRoutes() {
  const r = express.Router();

  r.get('/enrich/status', (req, res, next) => {
    try {
      const library = typeof req.query.library === 'string' ? req.query.library : '';
      res.json({ ok: true, library: library || 'agentwf', missing: countMissing(library) });
    } catch (e) {
      next(e);
    }
  });

  r.post('/enrich/scan', async (req, res, next) => {
    try {
      const body = req.body || {};
      const library = typeof body.library === 'string' ? body.library : '';
      const limit = intInRange(body.limit, { name: 'limit', min: 1, max: 50, fallback: 20 });
      const dryRun = body.dryRun === true;
      res.json(await scanBatch({ library, limit, dryRun }));
    } catch (e) {
      next(e);
    }
  });

  r.post('/works/:no/enrich', async (req, res, next) => {
    try {
      const no = String(req.params.no || '');
      if (!WORK_NO_PATTERN.test(no)) {
        throw new AppError('E_BAD_REQUEST', `编号格式不合法：${no}`, { field: 'no', value: no });
      }
      const dryRun = (req.body || {}).dryRun === true;
      res.json(await enrichOne(no, { dryRun }));
    } catch (e) {
      next(e);
    }
  });

  r.post('/works/:no/enrich/preview', async (req, res, next) => {
    try {
      const no = String(req.params.no || '');
      if (!WORK_NO_PATTERN.test(no)) {
        throw new AppError('E_BAD_REQUEST', `编号格式不合法：${no}`, { field: 'no', value: no });
      }
      res.json(await previewCandidates(no));
    } catch (e) {
      next(e);
    }
  });

  return r;
}
