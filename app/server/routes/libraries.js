/**
 * 文献库注册表接口（多库集成）。
 *
 * GET /api/libraries → 全部库 + 每个库的条目数/PDF 数/专题数/最近导入时间。
 * 前端侧栏的「切换库」直接吃这个响应；库定义本身来自 server/libraries.js（不落库）。
 */
import { Router } from 'express';
import { all } from '../db.js';
import { libraryCatalog, DEFAULT_LIBRARY } from '../libraries.js';

function countByLibrary() {
  const rows = all(
    `SELECT w.library_key AS libraryKey,
            count(*) AS works,
            sum(CASE WHEN a.file_state = 'present' THEN 1 ELSE 0 END) AS withPdf,
            count(DISTINCT w.section_no) AS sections,
            max(w.updated_at) AS lastUpdatedAt
       FROM works w
       LEFT JOIN assets a ON a.work_id = w.id AND a.kind = 'pdf'
      WHERE w.retired = 0
      GROUP BY w.library_key`,
  );
  const map = new Map(rows.map((r) => [r.libraryKey, r]));
  return map;
}

export function librariesRoutes() {
  const r = Router();
  r.get('/libraries', (_req, res) => {
    const counts = countByLibrary();
    const items = libraryCatalog().map((def) => {
      const c = counts.get(def.key) || {};
      return {
        ...def,
        works: Number(c.works || 0),
        withPdf: Number(c.withPdf || 0),
        sections: Number(c.sections || 0),
        lastUpdatedAt: c.lastUpdatedAt || null,
      };
    });
    const total = items.reduce(
      (acc, it) => ({
        works: acc.works + it.works,
        withPdf: acc.withPdf + it.withPdf,
        sections: acc.sections + it.sections,
      }),
      { works: 0, withPdf: 0, sections: 0 },
    );
    res.json({ ok: true, default: DEFAULT_LIBRARY, items, total });
  });
  return r;
}
