/**
 * 文献库注册表接口（多库集成）。
 *
 * GET /api/libraries → 全部库 + 每个库的条目数/PDF 数/专题数/最近导入时间。
 * 前端侧栏的「切换库」直接吃这个响应；库定义本身来自 server/libraries.js（不落库）。
 */
import fs from 'node:fs';
import { Router } from 'express';
import { all } from '../db.js';
import { libraryCatalog, LIBRARY_GROUPS, DEFAULT_LIBRARY } from '../libraries.js';

/** 按 mtimeMs+size 缓存 CSV 有效数据行数，避免每次刷新页面重复解析大 CSV */
const csvRowCache = new Map();

function countCsvDataRows(csvPath) {
  let st;
  try {
    st = fs.statSync(csvPath);
  } catch {
    return null;
  }
  const hit = csvRowCache.get(csvPath);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.rows;
  try {
    const text = fs.readFileSync(csvPath, 'utf8').replace(/^\uFEFF/, '');
    let lines = 0;
    let inQuotes = false;
    let hasContent = false;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '"') {
        if (inQuotes && text[i + 1] === '"') i += 1;
        else inQuotes = !inQuotes;
        hasContent = true;
      } else if (ch === '\n' && !inQuotes) {
        if (hasContent) lines += 1;
        hasContent = false;
      } else if (ch !== '\r' && ch !== ' ' && ch !== '\t') {
        hasContent = true;
      }
    }
    if (hasContent) lines += 1;
    const rows = Math.max(0, lines - 1);
    csvRowCache.set(csvPath, { mtimeMs: st.mtimeMs, size: st.size, rows });
    return rows;
  } catch {
    return null;
  }
}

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
  return new Map(rows.map((r) => [r.libraryKey, r]));
}

export function librariesRoutes() {
  const r = Router();
  r.get('/libraries', (_req, res) => {
    const counts = countByLibrary();
    const items = libraryCatalog().map((def) => {
      const c = counts.get(def.key) || {};
      const works = Number(c.works || 0);
      const csvRows = def.csvExists ? countCsvDataRows(def.csvPath) : null;
      const csvDiff = csvRows == null ? 0 : csvRows - works;
      return {
        ...def,
        works,
        withPdf: Number(c.withPdf || 0),
        sections: Number(c.sections || 0),
        lastUpdatedAt: c.lastUpdatedAt || null,
        csvRows,
        csvDiff,
        needsSync: Boolean(def.csvExists && csvRows != null && csvRows !== works),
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
    res.json({ ok: true, default: DEFAULT_LIBRARY, groups: LIBRARY_GROUPS, items, total });
  });
  return r;
}
