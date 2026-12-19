/**
 * 内容简介 API（§27）：
 *   GET  /intro/status?library=      作用域内已生成/待生成多少
 *   POST /intro/scan                 批量生成一批（默认 dryRun=false；写库时可中断续跑）
 *   POST /works/:no/intro            单条生成（已有简介默认跳过；force=true 重写）
 *
 * 生成耗时较长（每条 2–6s），批量建议走 CLI（server/intro-cli.js），
 * 这个接口主要给详情页按钮与服务端自测用。
 */
import express from 'express';
import { AppError } from '../errors.js';
import { countPendingIntro, generateOne, introStats, isRunning, scanBatch } from '../services/intro.js';
import { WORK_NO_PATTERN } from '../middleware/validate.js';

function intInRange(value, { name, min, max, fallback }) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new AppError('E_BAD_REQUEST', `${name} 必须是 ${min}–${max} 的整数`, { field: name, value });
  }
  return n;
}

export function introRoutes() {
  const r = express.Router();

  r.get('/intro/status', (req, res, next) => {
    try {
      const library = typeof req.query.library === 'string' ? req.query.library : '';
      res.json({
        ok: true,
        library: library || 'agentwf',
        pending: countPendingIntro(library),
        running: isRunning(),
        ...introStats(library),
      });
    } catch (e) {
      next(e);
    }
  });

  r.post('/intro/scan', async (req, res, next) => {
    try {
      const body = req.body || {};
      const library = typeof body.library === 'string' ? body.library : '';
      const limit = intInRange(body.limit, { name: 'limit', min: 1, max: 200, fallback: 10 });
      const dryRun = body.dryRun === true;
      const force = body.force === true;
      res.json(await scanBatch({ library, limit, dryRun, force }));
    } catch (e) {
      next(e);
    }
  });

  r.post('/works/:no/intro', async (req, res, next) => {
    try {
      const no = String(req.params.no || '');
      if (!WORK_NO_PATTERN.test(no)) {
        throw new AppError('E_BAD_REQUEST', `编号格式不合法：${no}`, { field: 'no', value: no });
      }
      const body = req.body || {};
      res.json(await generateOne(no, { force: body.force === true, dryRun: body.dryRun === true }));
    } catch (e) {
      next(e);
    }
  });

  return r;
}
