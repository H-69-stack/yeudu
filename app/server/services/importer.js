/**
 * 导入器（§5 / §7.1 / §20 D2 / §20.2 / 多库集成 v7）。
 *
 * 输入：libraryDefs() 里每个库的 CSV 快照（默认库 = Agent 工作流 424 条，13 列）。
 * 输出：works 表 upsert + 分库 diff 报告。
 *
 * 多库口径（见 server/libraries.js）：
 *   · works.no 全局唯一：默认库保持原编号（"4.13"），其他库写 `<前缀><原文编号>`（"ML-1.1"）；
 *   · works.display_no 存库内原文编号（"1.1"），前端展示它；
 *   · 排序只认 works.sort_no = computeSortNo(sectionNo, seq)（sectionNo + 序号/100000）。
 *
 * 三套列适配器（按 profile 选，表头名匹配、容忍 BOM/空白/列顺序）：
 *   agent  = 编号,专题,作者,标题,年份,出处,类型,贡献定位 (+ arXiv编号/DOI/ISBN/链接/数据来源)
 *   signal = 编号,子领域,年份,标题,中文标题,作者,出处,DOI,贡献定位,核验状态（type 恒为 ''）
 *   dl     = 序号,主题,英文标题,中文标题,作者,年份,出处,类型,贡献定位,备注（无 DOI/arXiv）
 *
 * 边界：不删行（消失的标 retired=1，且严格按库隔离）、不改 CSV、不写 build/ 目录。
 * 冲突策略：字段级锁（fields_locked）——被用户改过的字段重导入时跳过，并计入 skippedLocked。
 */
import fs from 'node:fs';
import path from 'node:path';
import { all, get, run, tx } from '../db.js';
import { createLogger } from '../logger.js';
import { AppError } from '../errors.js';
import { config, defaultCsvPath } from '../config.js';
import {
  DEFAULT_LIBRARY,
  buildNo,
  computeSortNo,
  libraryDefs,
  parseLibraryScope,
  requireLibrary,
} from '../libraries.js';

const log = createLogger('importer');

/** 旧版 5 值枚举：仅供 routes/works.js 的类型筛选与 artworks.js 的 PATCH 校验复用，导入不据此过滤 */
export const WORK_TYPES = ['期刊', '会议', '专著', '预印本', '非同行评审'];

/**
 * 旧版默认库 13 列映射（顺序即 13 列顺序，用于表头缺失时的兜底）。
 * 保留导出名与形状，避免其它模块 import 崩；多库解析见 PROFILES。
 */
export const COLUMNS = [
  { csv: '编号', field: 'no' },
  { csv: '专题', field: 'sectionRaw' },
  { csv: '作者', field: 'authors' },
  { csv: '标题', field: 'title' },
  { csv: '年份', field: 'year' },
  { csv: '出处', field: 'venue' },
  { csv: '类型', field: 'type' },
  { csv: '贡献定位', field: 'note' },
  { csv: 'arXiv编号', field: 'arxivId' },
  { csv: 'DOI', field: 'doi' },
  { csv: 'ISBN', field: 'isbn' },
  { csv: '链接', field: 'link' },
  { csv: '数据来源', field: 'sourceNote' },
];

/** 用户可编辑、可加锁的字段 ↔ DB 列（PATCH 与导入共用一张表，避免两处语义漂移） */
export const EDITABLE_FIELDS = {
  authors: 'authors',
  title: 'title',
  year: 'year',
  venue: 'venue',
  type: 'type',
  note: 'note',
  arxivId: 'arxiv_id',
  doi: 'doi',
  isbn: 'isbn',
  link: 'link',
  sourceNote: 'source_note',
};

/**
 * 导入侧字段 ↔ DB 列：= EDITABLE_FIELDS + v7 新增的两个可导入字段。
 * 刻意不把它们塞进 EDITABLE_FIELDS：那个对象同时决定 PATCH 允许改哪些列，
 * 扩它会顺带打开 /api/works 的编辑面，超出本次导入链路职责。
 */
const IMPORT_FIELDS = {
  ...EDITABLE_FIELDS,
  titleZh: 'title_zh',
  verifyStatus: 'verify_status',
  terms: 'terms',
};

/**
 * 可能由「外部标识符补全」（services/enrich.js）写入的列。
 * 这些列在 CSV 里留空只代表“清单没提供”，不代表“要清空库里的值”，
 * 否则补全之后再跑一次导入，补出来的 DOI/arXiv 会被整列抹掉。
 */
const ENRICH_FIELDS = new Set(['doi', 'arxivId', 'link']);

/**
 * 三套 profile 的列名映射（键 = 内部字段，值 = CSV 表头）。
 * 只按表头名匹配（trim 后精确相等），因此列顺序变化不影响解析。
 */
const PROFILES = {
  agent: {
    columns: {
      rawNo: '编号',
      sectionRaw: '专题',
      authors: '作者',
      title: '标题',
      year: '年份',
      venue: '出处',
      type: '类型',
      note: '贡献定位',
      arxivId: 'arXiv编号',
      doi: 'DOI',
      isbn: 'ISBN',
      link: '链接',
      sourceNote: '数据来源',
    },
    required: ['编号', '标题'],
  },
  signal: {
    columns: {
      rawNo: '编号',
      sectionRaw: '子领域',
      year: '年份',
      title: '标题',
      titleZh: '中文标题',
      authors: '作者',
      venue: '出处',
      doi: 'DOI',
      note: '贡献定位',
      verifyStatus: '核验状态',
    },
    required: ['编号', '标题'],
  },
  dl: {
    columns: {
      rawNo: '序号',
      sectionRaw: '主题',
      title: '英文标题',
      titleZh: '中文标题',
      authors: '作者',
      year: '年份',
      venue: '出处',
      type: '类型',
      note: '贡献定位',
      sourceNote: '备注',
    },
    required: ['序号', '英文标题'],
  },
  light: {
    columns: {
      rawNo: '编号',
      sectionRaw: '子领域',
      year: '年份',
      title: '标题',
      terms: '中文译名/术语',
      authors: '作者',
      venue: '出处',
      type: '类型',
      doi: 'DOI',
      note: '贡献定位',
      // 「下载链接」列是一段说明文字（"DOI / 出版商全文: https://… | 检索开放预印本: https://…"），
      // 不能整段入库；由 LINK_TEXT_FIELDS 取其中第一个 URL。
      link: '下载链接',
      verifyStatus: '核验状态',
    },
    required: ['编号', '标题'],
  },
};

/** 库内原文编号：整数或「整数.整数」（默认库原口径只有 4.13 这类，其它库有 "3"） */
const RAW_NO_RE = /^\d+(?:\.\d+)?$/;

/** RFC4180 解析（支持引号内逗号/换行/双引号转义；BOM 已在外层剥除） */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += c;
      i += 1;
      continue;
    }
    if (c === '"') {
      inQuotes = true;
      i += 1;
      continue;
    }
    if (c === ',') {
      row.push(field);
      field = '';
      i += 1;
      continue;
    }
    if (c === '\r') {
      i += 1;
      continue;
    }
    if (c === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += 1;
      continue;
    }
    field += c;
    i += 1;
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((v) => String(v).trim() !== ''));
}

/** 归一化 arXiv 编号：去 `arXiv:` 前缀与 vN 后缀，转小写（§7.1） */
export function normalizeArxiv(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  let out = s.replace(/^arxiv\s*:\s*/i, '').trim();
  out = out.replace(/v\d+$/i, '');
  out = out.toLowerCase();
  return out || null;
}

/** 归一化 DOI：去 https://doi.org/ 前缀，转小写（§7.1） */
export function normalizeDoi(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  return s.replace(/^https?:\/\/(dx\.)?doi\.org\//i, '').replace(/^doi\s*:\s*/i, '').trim().toLowerCase() || null;
}

/** 归一化链接：必须 http(s):// 才入库（§7.1） */
export function normalizeLink(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  return /^https?:\/\/\S+$/i.test(s) ? s : null;
}

/**
 * 从“说明文字里夹 URL”的单元格取第一个 URL（light 库的「下载链接」列）。
 * 例："DOI / 出版商全文: https://doi.org/10.1/x | 检索开放预印本: https://arxiv.org/search/?q=…"
 * → "https://doi.org/10.1/x"
 * @param {string} raw
 * @returns {string|null}
 */
export function extractFirstUrl(raw) {
  const s = String(raw || '');
  const m = /https?:\/\/[^\s|，；、]+/i.exec(s);
  if (!m) return null;
  // 去掉常见的尾随标点
  return normalizeLink(m[0].replace(/[)\].,;，。；]+$/, ''));
}

/**
 * 从同一段说明文字里识别 arXiv 编号（abs/pdf 两种链接都可以）。
 * @param {string} raw
 * @returns {string|null}
 */
export function extractArxivId(raw) {
  const s = String(raw || '');
  const m = /arxiv\.org\/(?:abs|pdf)\/([0-9]{4}\.[0-9]{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/[0-9]{7})/i.exec(s);
  return m ? normalizeArxiv(m[1]) : null;
}

/** 年份：parseInt 失败置 NULL（不阻断） */
export function normalizeYear(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const m = /(\d{4})/.exec(s);
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 1000 && n <= 2999 ? n : null;
}

/**
 * 旧口径专题解析：`4 LLM Agent 工作流：...` → {sectionNo:4, section:'4 LLM ...'}。
 * 无数字前缀时 sectionNo=0 并带 warning（保留给 readCsvRecords 的旧语义）。
 * 多库读取（readLibraryRecords）用 buildSectionResolver：无前缀时按库内首次出现顺序编号。
 */
export function normalizeSection(raw) {
  const s = String(raw || '').trim();
  const m = /^(\d+)\s+(.*)$/.exec(s);
  if (!m) return { sectionNo: 0, section: s, warning: '专题列缺少序号前缀' };
  return { sectionNo: Number(m[1]), section: s };
}

/**
 * 读取 CSV 原始表（剥 BOM、切表头）。
 * @param {string} csvPath
 * @returns {{header:string[], rows:string[][]}}
 */
function readRawTable(csvPath) {
  const buf = fs.readFileSync(csvPath);
  const text = buf.toString('utf8').replace(/^\uFEFF/, '');
  const rows = parseCsv(text);
  if (!rows.length) throw new AppError('E_BAD_REQUEST', `CSV 为空：${csvPath}`, { csvPath });
  const header = rows[0].map((h) => String(h).trim());
  return { header, rows };
}

/** 空串 → null（DB 可空列用） */
function nullIfEmpty(raw) {
  const s = String(raw === undefined || raw === null ? '' : raw).trim();
  return s ? s : null;
}

/** 编号里的序号：`4.13` → 13；`3` → 3；异常 → 0（仅排序用，不参与校验） */
function parseSeq(rawNo) {
  const s = String(rawNo === undefined || rawNo === null ? '' : rawNo).trim();
  const m = /\.(\d+)$/.exec(s);
  if (m) return Number(m[1]);
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

/** 数字前缀 → 显式节号（`4 xxx`；dl profile 额外认 `T4 xxx`） */
function explicitSectionNo(profileName, rawSection) {
  const s = String(rawSection === undefined || rawSection === null ? '' : rawSection).trim();
  const m = /^(\d+)\s+/.exec(s);
  if (m) return Number(m[1]);
  if (profileName === 'dl') {
    const t = /^T(\d+)\s+/i.exec(s);
    if (t) return Number(t[1]);
  }
  return null;
}

/**
 * 逐库生成「专题 → 节号」解析器。
 * 规则：
 *   · `数字 空格 原文` → 取该数字，section 保留原文（ml/aiagent/ring/roll 数字节、agentwf）；
 *   · dl 的 `T数字 空格 原文` → 取数字，section 原样保留（不改写成 "1 xxx"）；
 *   · 其余 → 按库内首次出现顺序 1..n，section 补成 `${n} ${原文}`。
 * 预扫描显式节号，避免顺序编号与显式节号撞号（真实 8 份清单里两类不会混用，这里是兜底）。
 * @param {string} profileName
 * @param {string[]} sectionCells 该库全部数据行的专题原始值（按出现顺序）
 */
function buildSectionResolver(profileName, sectionCells) {
  const explicit = new Set();
  for (const raw of sectionCells) {
    const n = explicitSectionNo(profileName, raw);
    if (n !== null) explicit.add(n);
  }
  const assigned = new Map();
  let nextNo = 1;
  return function resolveSection(raw) {
    const s = String(raw === undefined || raw === null ? '' : raw).trim();
    const n = explicitSectionNo(profileName, s);
    if (n !== null) return { sectionRaw: s, sectionNo: n, section: s };
    if (assigned.has(s)) {
      const no = assigned.get(s);
      return { sectionRaw: s, sectionNo: no, section: `${no} ${s}`.trim() };
    }
    while (explicit.has(nextNo)) nextNo += 1;
    const no = nextNo;
    assigned.set(s, no);
    nextNo += 1;
    return { sectionRaw: s, sectionNo: no, section: `${no} ${s}`.trim() };
  };
}

/** 解析 CSV 数据行 → 库记录（readLibraryRecords / readCsvRecords 共用） */
function readRecordsByProfile({ libraryKey, profileName, csvPath }) {
  const def = requireLibrary(libraryKey);
  const file = csvPath ? path.resolve(String(csvPath)) : def.csvPath;
  if (!fs.existsSync(file)) {
    throw new AppError('E_NOT_FOUND', `CSV 文件不存在：${file}`, { library: def.key, csvPath: file });
  }
  const profile = PROFILES[profileName];
  const { header, rows } = readRawTable(file);
  const warnings = [];

  const idx = {};
  for (const [field, name] of Object.entries(profile.columns)) idx[field] = header.indexOf(name);
  // 本文件里真实存在的列。导入 patch 只同步“CSV 里有的列”——否则某库清单没有 DOI 列时，
  // 重跑一次导入就会把系统后来补上的 DOI / arXiv / 链接清空（那是数据丢失，不是“同步”）。
  const availableFields = new Set(
    Object.entries(idx)
      .filter(([, i]) => i >= 0)
      .map(([field]) => field),
  );
  const missing = profile.required.filter((name) => !header.includes(name));
  if (missing.length) {
    // 必需列缺失：记一条 warning（不崩、也不逐行刷屏），本次不产出记录
    warnings.push({
      line: 1,
      no: '',
      reason: `缺少必需列：${missing.join('、')}（实际表头：${header.join(',')}）`,
    });
    return { records: [], warnings, invalid: 0, csvPath: file, profile: profileName, library: def.key, availableFields };
  }

  const dataRows = rows.slice(1);
  const getCell = (cells, field) => {
    const i = idx[field];
    return i >= 0 && i < cells.length ? String(cells[i] ?? '').trim() : '';
  };
  const resolveSection = buildSectionResolver(profileName, dataRows.map((cells) => getCell(cells, 'sectionRaw')));

  const records = [];
  const seenNo = new Set();
  let invalid = 0;

  for (let i = 0; i < dataRows.length; i += 1) {
    const cells = dataRows[i];
    const line = i + 2; // CSV 行号（1 = 表头）；字段内换行时与物理行号可能不同
    const rawNo = getCell(cells, 'rawNo');

    if (!RAW_NO_RE.test(rawNo)) {
      warnings.push({ line, no: rawNo, reason: `编号格式不合法（应为 "3" 或 "4.13"）：${rawNo || '(空)'}` });
      invalid += 1;
      continue;
    }
    if (seenNo.has(rawNo)) {
      warnings.push({ line, no: rawNo, reason: `编号在本文件内重复：${rawNo}` });
      invalid += 1;
      continue;
    }
    const title = getCell(cells, 'title');
    if (!title) {
      warnings.push({ line, no: rawNo, reason: '标题为空，跳过该行' });
      invalid += 1;
      continue;
    }

    const rawYear = getCell(cells, 'year');
    const year = normalizeYear(rawYear);
    if (rawYear && year === null) {
      warnings.push({ line, no: rawNo, reason: `年份无法解析：${rawYear}（按空值入库）` });
    }
    const rawLinkCell = getCell(cells, 'link');
    const rawLink = profileName === 'light' ? extractFirstUrl(rawLinkCell) || '' : rawLinkCell;
    const link = normalizeLink(rawLink);
    if (rawLinkCell && !link) {
      warnings.push({ line, no: rawNo, reason: `链接不是 http(s) 绝对地址：${rawLinkCell.slice(0, 80)}` });
    }

    const sec = resolveSection(getCell(cells, 'sectionRaw'));
    const no = buildNo(def.key, rawNo);
    const seq = parseSeq(rawNo);
    seenNo.add(rawNo);

    records.push({
      rawNo,
      no,
      displayNo: rawNo, // 库内原文编号，前端展示用
      libraryKey: def.key,
      sectionRaw: sec.sectionRaw,
      sectionNo: sec.sectionNo,
      section: sec.section,
      seq,
      sortNo: computeSortNo(sec.sectionNo, seq),
      authors: getCell(cells, 'authors'),
      title,
      titleZh: nullIfEmpty(getCell(cells, 'titleZh')),
      terms: nullIfEmpty(getCell(cells, 'terms')),
      year,
      venue: getCell(cells, 'venue'),
      // 类型列取值很杂（"预印本/技术报告"、"经典"…），必须原样保留，绝不用白名单过滤
      type: profileName === 'signal' ? '' : getCell(cells, 'type'),
      note: getCell(cells, 'note'),
      arxivId: normalizeArxiv(getCell(cells, 'arxivId')) || (profileName === 'light' ? extractArxivId(rawLinkCell) : null),
      doi: normalizeDoi(getCell(cells, 'doi')),
      isbn: nullIfEmpty(getCell(cells, 'isbn')),
      link,
      sourceNote: getCell(cells, 'sourceNote'),
      verifyStatus: nullIfEmpty(getCell(cells, 'verifyStatus')),
    });
  }

  return { records, warnings, invalid, csvPath: file, profile: profileName, library: def.key, availableFields };
}

/**
 * 读某个文献库的 CSV → 归一化记录 + 告警（多库导入主入口）。
 * @param {string} [libraryKey] 库 key（默认库 agentwf）
 * @param {{csvPath?:string}} [opts] 覆盖 CSV 路径（仅单库；CLI --path / 测试用）
 * @returns {{library:string, csvPath:string, profile:string,
 *            records:any[], warnings:Array<{line:number,no:string,reason:string}>, invalid:number}}
 */
export function readLibraryRecords(libraryKey = DEFAULT_LIBRARY, { csvPath } = {}) {
  const def = requireLibrary(libraryKey);
  const profileName = PROFILES[def.profile] ? def.profile : 'agent';
  return readRecordsByProfile({ libraryKey: def.key, profileName, csvPath });
}

/**
 * 旧入口：按 agent profile 解析任意路径，返回旧字段形状的记录。
 * 保留旧语义（records 只含 M1 的 13 列字段），默认路径仍用 defaultCsvPath()。
 * @param {string} [csvPath]
 * @returns {{records:any[], warnings:Array<{line:number,no:string,reason:string}>, csvPath:string}}
 */
export function readCsvRecords(csvPath = defaultCsvPath()) {
  const out = readRecordsByProfile({ libraryKey: DEFAULT_LIBRARY, profileName: 'agent', csvPath });
  const records = out.records.map((r) => ({
    no: r.no,
    sectionNo: r.sectionNo,
    section: r.section,
    authors: r.authors,
    title: r.title,
    year: r.year,
    venue: r.venue,
    type: r.type,
    note: r.note,
    arxivId: r.arxivId,
    doi: r.doi,
    isbn: r.isbn,
    link: r.link,
    sourceNote: r.sourceNote,
  }));
  return { records, warnings: out.warnings, csvPath: out.csvPath };
}

/** INSERT：所有 v7 列必须显式写，避免默认值把库归属/排序写成默认库 */
const INSERT_SQL = `
INSERT INTO works(no, library_key, display_no, section_no, section, sort_no,
                  authors, title, title_zh, terms, year, venue, type, note,
                  arxiv_id, doi, isbn, link, source_note, verify_status,
                  origin, fields_locked, retired, created_at, updated_at)
VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'import', '[]', 0, ?, ?)`;

function insertParams(rec, now) {
  return [
    rec.no,
    rec.libraryKey,
    rec.displayNo,
    rec.sectionNo,
    rec.section,
    rec.sortNo,
    rec.authors,
    rec.title,
    rec.titleZh,
    rec.terms,
    rec.year,
    rec.venue,
    rec.type,
    rec.note,
    rec.arxivId,
    rec.doi,
    rec.isbn,
    rec.link,
    rec.sourceNote,
    rec.verifyStatus,
    now,
    now,
  ];
}

const SELECT_EXISTING = 'SELECT * FROM works WHERE no = ?';

/**
 * 单库导入：读 CSV → upsert → 按库隔离 retire。每个库一个事务（merge 模式）。
 * @param {import('../libraries.js').LibraryDef} def
 * @param {{mode:'dry-run'|'merge', csvPath?:string|null}} opts
 */
function importOneLibrary(def, { mode, csvPath = null }) {
  const started = Date.now();
  const readOut = readLibraryRecords(def.key, { csvPath: csvPath || undefined });
  const { records, warnings, invalid } = readOut;
  const availableFields = readOut.availableFields || null;

  const report = {
    library: def.key,
    ok: true,
    mode,
    csv: readOut.csvPath,
    read: records.length,
    inserted: 0,
    updated: 0,
    unchanged: 0,
    retired: 0,
    restored: 0,
    skippedLocked: 0,
    invalid,
    sectionCount: new Set(records.map((r) => r.sectionNo)).size,
    warnings,
    durationMs: 0,
    // ── 旧字段别名：老前端/老调用方仍可能读这些键（新代码请用上面的字段）──
    csvPath: readOut.csvPath,
    totalRecords: records.length,
    withArxiv: records.filter((r) => r.arxivId).length,
    sections: 0,
    added: 0,
    revived: 0,
  };

  const now = Date.now();

  const apply = () => {
    const seenNo = new Set();
    for (const rec of records) {
      seenNo.add(rec.no);
      const existing = get(SELECT_EXISTING, [rec.no]);
      if (!existing) {
        report.inserted += 1;
        if (mode === 'merge') run(INSERT_SQL, insertParams(rec, now));
        continue;
      }

      const locked = parseLocked(existing.fields_locked);
      const patch = {};
      let lockedThisRow = 0;
      for (const [apiField, column] of Object.entries(IMPORT_FIELDS)) {
        // 只同步 CSV 里真实存在的列：清单没有 DOI 列时，不能把库里已有的 DOI 清成空值
        if (availableFields && !availableFields.has(apiField)) continue;
        const next = rec[apiField] === undefined ? null : rec[apiField];
        const prev = existing[column] === undefined ? null : existing[column];
        if (normEq(prev, next)) continue;
        // 补全字段：CSV 留空 vs 库里已有值 → 保留已有值（只补不抹）
        if (ENRICH_FIELDS.has(apiField) && (next === null || next === '') && prev !== null && prev !== '') {
          continue;
        }
        if (locked.includes(apiField)) {
          report.skippedLocked += 1;
          lockedThisRow += 1;
          continue;
        }
        patch[column] = next;
      }

      // 结构性字段（库归属/展示编号/节号/排序）不参与字段级锁：它们由 CSV 结构决定，
      // 改了会让列表分组与排序错乱。
      if (existing.library_key !== rec.libraryKey) patch.library_key = rec.libraryKey;
      if (String(existing.display_no ?? '') !== rec.displayNo) patch.display_no = rec.displayNo;
      if (Number(existing.section_no) !== rec.sectionNo) patch.section_no = rec.sectionNo;
      if (String(existing.section ?? '') !== rec.section) patch.section = rec.section;
      if (Math.abs(Number(existing.sort_no ?? 0) - rec.sortNo) > 1e-9) patch.sort_no = rec.sortNo;

      if (existing.retired === 1) {
        patch.retired = 0;
        report.restored += 1;
      }
      if (Object.keys(patch).length === 0) {
        // 该行被字段锁整行挡住时既不算「更新」也不算「未变」——它其实「没同步」，只计入 skippedLocked
        if (lockedThisRow === 0) report.unchanged += 1;
        continue;
      }
      report.updated += 1;
      if (mode !== 'merge') continue;
      const sets = Object.keys(patch).map((k) => `${k} = ?`).join(', ');
      run(`UPDATE works SET ${sets}, updated_at = ? WHERE id = ?`, [...Object.values(patch), now, existing.id]);
    }

    // 一次都没读到有效行时跳过 retire：否则一个列名写错的 CSV 会把整库标成退休。
    if (records.length === 0) {
      warnings.push({
        line: 0,
        no: '',
        reason: '本次解析到 0 条有效记录，已跳过 retire（避免整库误标退休）',
      });
      return;
    }

    // 消失的行：标 retired（不删）。严格按 library_key 隔离，绝不碰别的库。
    const live = all(
      "SELECT id, no FROM works WHERE library_key = ? AND origin = 'import' AND retired = 0",
      [def.key],
    );
    const gone = live.filter((w) => !seenNo.has(w.no));
    report.retired = gone.length;
    if (mode === 'merge') {
      for (const w of gone) run('UPDATE works SET retired = 1, updated_at = ? WHERE id = ?', [now, w.id]);
    }
  };

  if (mode === 'merge') tx(apply);
  else apply();

  report.sections = report.sectionCount;
  report.added = report.inserted;
  report.revived = report.restored;
  report.durationMs = Date.now() - started;

  log.info('import.library.done', {
    library: def.key,
    mode,
    read: report.read,
    inserted: report.inserted,
    updated: report.updated,
    unchanged: report.unchanged,
    retired: report.retired,
    restored: report.restored,
    skippedLocked: report.skippedLocked,
    invalid: report.invalid,
    warnings: report.warnings.length,
  });
  return report;
}

/** 汇总多个单库报告（失败库只计 libraries/failed，不污染计数） */
function sumReports(reports) {
  const totals = {
    libraries: reports.length,
    read: 0,
    inserted: 0,
    updated: 0,
    unchanged: 0,
    retired: 0,
    restored: 0,
    skippedLocked: 0,
    invalid: 0,
    warnings: 0,
    sections: 0,
  };
  for (const r of reports) {
    if (!r.ok) continue;
    for (const k of ['read', 'inserted', 'updated', 'unchanged', 'retired', 'restored', 'skippedLocked', 'invalid', 'sections']) {
      totals[k] += Number(r[k] || 0);
    }
    totals.warnings += (r.warnings || []).length;
  }
  return totals;
}

/**
 * 导入主入口。
 * @param {{mode?:'dry-run'|'merge', library?:string, csvPath?:string}} [opts]
 * @returns {any} 单库 = 单库报告；library='all' = {ok, mode, libraries, totals, durationMs}
 */
export function importWorks(opts = {}) {
  const rawMode = opts.mode;
  const mode = rawMode === undefined || rawMode === null ? 'dry-run' : String(rawMode);
  if (mode !== 'dry-run' && mode !== 'merge') {
    throw new AppError('E_BAD_REQUEST', "mode 只能是 'dry-run' 或 'merge'（不提供全量覆盖模式）", { mode: opts.mode });
  }
  const csvPath = opts.csvPath ? String(opts.csvPath) : null;
  const scope = parseLibraryScope(opts.library, { allowAll: true });

  if (scope.all) {
    if (csvPath) {
      throw new AppError('E_BAD_REQUEST', '全库导入不支持自定义 CSV 路径（--path 仅单库可用）', { csvPath });
    }
    const started = Date.now();
    const defs = libraryDefs();
    const missingLibraries = defs.filter((d) => !d.csvExists).map((d) => d.key);
    const libraries = [];
    for (const def of defs) {
      if (!def.csvExists) continue;
      try {
        libraries.push(importOneLibrary(def, { mode }));
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        log.warn('import.library.failed', { library: def.key, error: msg });
        libraries.push({ library: def.key, ok: false, error: msg });
      }
    }
    const totals = sumReports(libraries);
    totals.failed = libraries.filter((r) => !r.ok).length;
    totals.missingLibraries = missingLibraries;
    return { ok: totals.failed === 0, mode, libraries, totals, durationMs: Date.now() - started };
  }

  return importOneLibrary(scope.def, { mode, csvPath });
}

function parseLocked(raw) {
  try {
    const v = JSON.parse(raw || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function normEq(a, b) {
  const na = a === undefined || a === null || a === '' ? null : String(a);
  const nb = b === undefined || b === null || b === '' ? null : String(b);
  return na === nb;
}

/** 把 diff 报告渲染成人读文本（单库报告 或 all 汇总报告都支持） */
export function formatReport(report) {
  if (report && Array.isArray(report.libraries)) return formatMultiReport(report);
  return formatSingleReport(report);
}

function modeLabel(mode) {
  return mode === 'merge' ? 'merge（写盘）' : 'dry-run（只报告，不写盘）';
}

function formatWarning(w) {
  return `第 ${w.line} 行${w.no ? ` [${w.no}]` : ''} ${w.reason}`;
}

function formatSingleReport(r) {
  const lines = [];
  lines.push(`导入模式：${modeLabel(r.mode)}`);
  lines.push(`文献库：${r.library || DEFAULT_LIBRARY}`);
  lines.push(`CSV：${r.csv || r.csvPath || ''}`);
  lines.push(`记录数：${r.read}　新增：${r.inserted}　更新：${r.updated}　未变：${r.unchanged}`);
  lines.push(
    `退休：${r.retired}　复活：${r.restored}　字段锁跳过：${r.skippedLocked}` +
      `　无效行：${r.invalid}　专题数：${r.sectionCount}`,
  );
  const ws = (r.warnings || []).slice(0, 10);
  lines.push(`告警：${(r.warnings || []).length}${ws.length ? '（前 10 条）' : ''}`);
  for (const w of ws) lines.push(`  - ${formatWarning(w)}`);
  lines.push(`耗时：${r.durationMs}ms`);
  return lines.join('\n');
}

function formatMultiReport(r) {
  const lines = [];
  const t = r.totals || {};
  lines.push(`导入模式：${modeLabel(r.mode)}`);
  const missing = (t.missingLibraries || []).join(',');
  lines.push(`库数：${(r.libraries || []).length}（失败 ${t.failed || 0}）${missing ? `　缺失 CSV：${missing}` : ''}`);
  for (const lib of r.libraries || []) {
    if (!lib.ok) {
      lines.push(`  ${lib.library}　导入失败：${lib.error}`);
      continue;
    }
    lines.push(
      `  ${lib.library}　读取 ${lib.read}　新增 ${lib.inserted}　更新 ${lib.updated}　未变 ${lib.unchanged}` +
        `　退休 ${lib.retired}　复活 ${lib.restored}　锁定 ${lib.skippedLocked}　无效 ${lib.invalid}` +
        `　告警 ${(lib.warnings || []).length}`,
    );
  }
  lines.push(
    `合计：读取 ${t.read || 0}　新增 ${t.inserted || 0}　更新 ${t.updated || 0}　未变 ${t.unchanged || 0}` +
      `　退休 ${t.retired || 0}　复活 ${t.restored || 0}　锁定 ${t.skippedLocked || 0}` +
      `　无效 ${t.invalid || 0}　告警 ${t.warnings || 0}`,
  );
  const merged = [];
  for (const lib of r.libraries || []) {
    for (const w of lib.warnings || []) merged.push({ library: lib.library, ...w });
  }
  if (merged.length) {
    lines.push('告警（前 10 条）：');
    for (const w of merged.slice(0, 10)) lines.push(`  - [${w.library}] ${formatWarning(w)}`);
  }
  lines.push(`耗时：${r.durationMs}ms`);
  return lines.join('\n');
}

export { config };
