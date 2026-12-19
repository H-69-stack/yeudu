/**
 * 文献元数据服务（§5 / §8.2）。
 * 只做 works 的读、字段级局部更新（写 fields_locked）、聚合视图、统计。
 * 不碰文件系统、不碰网络（文件状态由 assets 表投影，由 storage.resync 维护）。
 */
import { all, get, run, tx } from '../db.js';
import { AppError } from '../errors.js';
import { EDITABLE_FIELDS, normalizeArxiv, normalizeDoi, normalizeLink } from './importer.js';
import { buildRelPath } from './storage.js';
import { buildCacheKey } from './translate/cacheKey.js';
import { config } from '../config.js';
import {
  DEFAULT_LIBRARY,
  libraryDefs,
  libraryKeys,
  libraryShort,
  parseLibraryScope,
} from '../libraries.js';

/**
 * 「编号」排序表达式（外层包装查询里只能引用子查询列名，不能带表别名）。
 * v7 起统一走 works.sort_no = section_no + 序号/100000：
 * 单列数值排序可走 idx_works_library 索引，跨库也能直接排（不必切字符串）。
 */
export const NO_ORDER_SQL = 'sort_no';

const BASE_SELECT = `
SELECT w.id, w.no, w.library_key, w.display_no, w.title_zh, w.verify_status, w.terms, w.sort_no,
       w.section_no, w.section, w.authors, w.title, w.year, w.venue, w.type, w.note,
       w.arxiv_id, w.doi, w.isbn, w.link, w.source_note, w.origin, w.fields_locked, w.retired,
       w.last_read_at, w.created_at, w.updated_at,
       w.citations, w.citations_at, w.pick_score,
       a.id AS asset_id, a.storage_rel_path, a.file_size, a.page_count, a.file_state,
       a.extract_status, a.extract_version, a.extract_error, a.source AS asset_source,
       a.source_url, a.downloaded_at, a.last_verified_at,
       dj.id AS job_id, dj.status AS job_status, dj.error_code AS job_error,
       dj.error_message AS job_error_message, dj.attempts AS job_attempts,
       dj.bytes_done AS job_bytes_done, dj.bytes_total AS job_bytes_total,
       dj.next_retry_at AS job_next_retry_at, dj.source AS job_source, dj.url AS job_url
  FROM works w
  LEFT JOIN assets a ON a.work_id = w.id AND a.kind = 'pdf'
  LEFT JOIN download_jobs dj ON dj.id = (
    SELECT j.id FROM download_jobs j WHERE j.work_id = w.id
     ORDER BY (CASE WHEN j.status IN ('queued','resolving','downloading','verifying') THEN 0 ELSE 1 END), j.id DESC
     LIMIT 1)
`;

const BASE_SELECT_WITH_TR = `
SELECT w.id, w.no, w.library_key, w.display_no, w.title_zh, w.verify_status, w.terms, w.sort_no,
       w.section_no, w.section, w.authors, w.title, w.year, w.venue, w.type, w.note,
       w.arxiv_id, w.doi, w.isbn, w.link, w.source_note, w.origin, w.fields_locked, w.retired,
       w.last_read_at, w.created_at, w.updated_at,
       w.citations, w.citations_at, w.pick_score,
       a.id AS asset_id, a.storage_rel_path, a.file_size, a.page_count, a.file_state,
       a.extract_status, a.extract_version, a.extract_error, a.source AS asset_source,
       a.source_url, a.downloaded_at, a.last_verified_at,
       dj.id AS job_id, dj.status AS job_status, dj.error_code AS job_error,
       dj.error_message AS job_error_message, dj.attempts AS job_attempts,
       dj.bytes_done AS job_bytes_done, dj.bytes_total AS job_bytes_total,
       dj.next_retry_at AS job_next_retry_at, dj.source AS job_source, dj.url AS job_url,
       (SELECT count(*) FROM segments s WHERE s.asset_id = a.id AND s.is_math = 0 AND s.is_label = 0) AS seg_total,
       (SELECT count(*) FROM translations t WHERE t.asset_id = a.id AND t.extract_version = a.extract_version) AS tr_done
  FROM works w
  LEFT JOIN assets a ON a.work_id = w.id AND a.kind = 'pdf'
  LEFT JOIN download_jobs dj ON dj.id = (
    SELECT j.id FROM download_jobs j WHERE j.work_id = w.id
     ORDER BY (CASE WHEN j.status IN ('queued','resolving','downloading','verifying') THEN 0 ELSE 1 END), j.id DESC
     LIMIT 1)
`;

/** 批量回填当前页各 asset 的段落总数与已译数，消除每行两个相关子查询的 N+1 */
function attachTranslateCounts(rows) {
  const assetIds = [...new Set(rows.map((r) => r.asset_id).filter((id) => Number.isInteger(Number(id)) && Number(id) > 0).map(Number))];
  if (!assetIds.length) {
    for (const r of rows) {
      r.seg_total = 0;
      r.tr_done = 0;
    }
    return rows;
  }
  const ph = assetIds.map(() => '?').join(',');
  const segMap = new Map(
    all(
      `SELECT asset_id, count(*) AS n FROM segments WHERE asset_id IN (${ph}) AND is_math = 0 AND is_label = 0 GROUP BY asset_id`,
      assetIds,
    ).map((x) => [Number(x.asset_id), Number(x.n)]),
  );
  const trMap = new Map(
    all(
      `SELECT t.asset_id, count(*) AS n
         FROM translations t
         JOIN assets a ON a.id = t.asset_id
        WHERE t.asset_id IN (${ph}) AND t.extract_version = a.extract_version
        GROUP BY t.asset_id`,
      assetIds,
    ).map((x) => [Number(x.asset_id), Number(x.n)]),
  );
  for (const r of rows) {
    const aid = Number(r.asset_id);
    r.seg_total = segMap.get(aid) || 0;
    r.tr_done = trMap.get(aid) || 0;
  }
  return rows;
}

/**
 * 库元数据缓存（key → def）：标签/短标签是静态常量，不必每行去 statSync 一遍 CSV。
 * 注意只缓存「展示用元数据」，CSV 是否存在等运行时信息仍以 libraryCatalog() 为准。
 */
let LIB_META = null;
function libraryMeta() {
  if (!LIB_META) {
    LIB_META = new Map();
    for (const d of libraryDefs()) LIB_META.set(d.key, d);
  }
  return LIB_META;
}

/** 库字段投影（列表/详情/重复检测共用，避免每行查库表） */
function libraryFields(key) {
  const meta = libraryMeta();
  const k = key || DEFAULT_LIBRARY;
  const def = meta.get(k);
  return { libraryKey: k, libraryLabel: def ? def.label : '', libraryShort: def ? def.short : '' };
}

function mapSummary(row) {
  const fieldsLocked = safeJson(row.fields_locked, []);
  const lib = libraryFields(row.library_key);
  return {
    id: row.id,
    no: row.no,
    displayNo: row.display_no || row.no,
    ...lib,
    sectionNo: row.section_no,
    section: row.section,
    authors: row.authors,
    title: row.title,
    titleZh: row.title_zh || null,
    terms: row.terms || null,
    year: row.year,
    venue: row.venue,
    type: row.type,
    note: row.note,
    arxivId: row.arxiv_id,
    doi: row.doi,
    isbn: row.isbn,
    link: row.link,
    sourceNote: row.source_note,
    verifyStatus: row.verify_status || null,
    origin: row.origin,
    fieldsLocked,
    assetId: row.asset_id || null,
    fileState: row.asset_id ? row.file_state : 'absent',
    downloadStatus: mapDownloadStatus(row),
    extractStatus: row.asset_id ? row.extract_status : 'pending',
    job: row.job_id
      ? {
          jobId: row.job_id,
          status: row.job_status,
          errorCode: row.job_error,
          errorMessage: row.job_error_message,
          bytesDone: row.job_bytes_done,
          bytesTotal: row.job_bytes_total,
        }
      : null,
    translate: {
      done: row.tr_done || 0,
      total: row.seg_total || 0,
      engine: null,
    },
    pageCount: row.page_count,
    fileSize: row.file_size,
    lastReadAt: row.last_read_at,
    sortNo: row.sort_no == null ? 0 : Number(row.sort_no),
    citations: row.citations == null ? null : Number(row.citations),
    citationsAt: row.citations_at == null ? null : Number(row.citations_at),
    pickScore: row.pick_score == null ? 0 : Number(row.pick_score),
  };
}

function mapDownloadStatus(row) {
  if (row.asset_id && row.file_state === 'present' && (!row.job_status || row.job_status === 'done')) return 'done';
  switch (row.job_status) {
    case 'queued':
    case 'resolving':
      return 'queued';
    case 'downloading':
    case 'verifying':
      return 'downloading';
    case 'done':
      return 'done';
    case 'failed':
      return 'failed';
    case 'needs_manual':
      return 'needs_manual';
    default:
      return row.asset_id && row.file_state === 'present' ? 'done' : 'none';
  }
}

function safeJson(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/**
 * 库注册顺序排序表达式（外层包装查询里用不带别名的 library_key）。
 * @returns {{sql:string, params:string[]}}
 */
function libraryOrderCase() {
  const keys = libraryKeys();
  const whens = keys.map(() => 'WHEN ? THEN ?').join(' ');
  const params = [];
  keys.forEach((k, i) => params.push(k, i));
  return { sql: `CASE library_key ${whens} ELSE ${keys.length} END`, params };
}

/**
 * 列表查询（一次查清，避免 N+1；§8.2 WorkSummary）。
 * @param {{q?:string, library?:string, sectionNo?:number, type?:string, yearFrom?:number, yearTo?:number,
 *          hasPdf?:boolean, hasArxiv?:boolean, translateState?:string, sort?:string, order?:string,
 *          page?:number, pageSize?:number, includeRetired?:boolean}} p
 */
export function listWorks(p = {}) {
  // pick：'top' = 该专题「最值得读」，'latest' = 该专题「最新」。两者都忽略 sort/order，固定取前 N 条。
  const pick = p.pick === 'top' || p.pick === 'latest' ? p.pick : '';
  const page = pick ? 1 : p.page || 1;
  // pick 视图固定 10 条：路由的默认 pageSize=50 不能被沿用，否则「10 篇」会变成「全部 19 条」
  const pageSize = pick ? 10 : Math.min(p.pageSize || 50, 200);
  const offset = pick ? 0 : (page - 1) * pageSize;

  // 库作用域：'' → 默认库 agentwf；'all' → 不按库过滤；非法 key 抛 E_BAD_REQUEST（由路由转 400）
  const scope = parseLibraryScope(p.library);

  const where = [];
  const params = [];
  if (!p.includeRetired) where.push('w.retired = 0');
  if (!scope.all) {
    where.push('w.library_key = ?');
    params.push(scope.key);
  }
  if (p.q) {
    const like = `%${p.q}%`;
    where.push(`(w.no LIKE ? OR w.display_no LIKE ? OR w.title LIKE ? OR IFNULL(w.title_zh,'') LIKE ?
                 OR IFNULL(w.terms,'') LIKE ?
                 OR w.authors LIKE ? OR w.venue LIKE ? OR w.note LIKE ?
                 OR IFNULL(w.doi,'') LIKE ? OR IFNULL(w.arxiv_id,'') LIKE ? OR w.section LIKE ?)`);
    params.push(like, like, like, like, like, like, like, like, like, like, like);
  }
  if (p.sectionNo !== undefined) {
    where.push('w.section_no = ?');
    params.push(p.sectionNo);
  }
  if (p.type !== undefined && p.type !== null && p.type !== '') {
    // type 已不是白名单：数据里存在「预印本/技术报告」「顶会」「经典」「奠基」等自由值。
    // 空类型在统计里显示成 '(未分类)'，点击该分面时必须能真的筛出空类型行。
    if (p.type === '(未分类)' || p.type === '未分类') {
      where.push("IFNULL(TRIM(w.type),'') = ''");
    } else {
      where.push('w.type = ?');
      params.push(p.type);
    }
  }
  if (p.yearFrom !== undefined) {
    where.push('IFNULL(w.year, 0) >= ?');
    params.push(p.yearFrom);
  }
  if (p.yearTo !== undefined) {
    where.push('IFNULL(w.year, 9999) <= ?');
    params.push(p.yearTo);
  }
  if (p.hasPdf === true) where.push("a.file_state = 'present'");
  if (p.hasPdf === false) where.push("IFNULL(a.file_state,'absent') <> 'present'");
  // 「无开放源可自动下载」= 没有 arXiv 号 → 浏览器直传队列用它筛可人工采集的条目
  if (p.hasArxiv === true) where.push("IFNULL(w.arxiv_id,'') <> ''");
  if (p.hasArxiv === false) where.push("IFNULL(w.arxiv_id,'') = ''");
  if (p.missingIntro === true) where.push("IFNULL(TRIM(w.intro_zh),'') = ''");
  if (p.missingId === true) {
    where.push("IFNULL(TRIM(w.doi),'') = '' AND IFNULL(TRIM(w.arxiv_id),'') = '' AND IFNULL(TRIM(w.link),'') = ''");
  }

  // 派生过滤（引用子查询列，仅在传 translateState 时使用带子查询版本）
  const derived = [];
  const derivedParams = [];
  if (p.translateState === 'none') derived.push('seg_total = 0');
  else if (p.translateState === 'partial') derived.push('tr_done > 0 AND tr_done < seg_total');
  else if (p.translateState === 'full') derived.push('seg_total > 0 AND tr_done >= seg_total');

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const needSub = derived.length > 0;
  const baseSql = `${needSub ? BASE_SELECT_WITH_TR : BASE_SELECT} ${whereSql}`;
  const derivedWhere = needSub ? ` WHERE ${derived.join(' AND ')}` : '';
  const wrapped = `SELECT * FROM (${baseSql})${derivedWhere}`;

  // 计数与列表共用同一组 WHERE（保证 total 与 items 永不失配）。
  // 没有 translateState 时走瘦身计数（不 SELECT 那两个相关子查询列），3400 行量级快一个数量级。
  const total = derived.length
    ? get(`SELECT count(*) AS n FROM (${baseSql})${derivedWhere}`, [...params, ...derivedParams]).n
    : get(
        `SELECT count(*) AS n
           FROM works w LEFT JOIN assets a ON a.work_id = w.id AND a.kind = 'pdf'
         ${whereSql}`,
        params,
      ).n;

  const sortMap = {
    no: NO_ORDER_SQL,
    year: 'year',
    title: 'title',
    updated: 'updated_at',
  };
  const sortCol = sortMap[p.sort] || NO_ORDER_SQL;
  const dir = p.order === 'desc' ? 'DESC' : 'ASC';
  // 全库模式：先按库注册顺序，再按用户选择的列；末位 no 兜底保证分页稳定
  const orderParts = [];
  const orderParams = [];
  if (pick === 'top') {
    // 被引/权威分优先，同分看被引次数与年份；sort_no 兜底保证稳定
    orderParts.push('pick_score DESC', 'IFNULL(citations,-1) DESC', 'IFNULL(year,0) DESC', 'sort_no ASC');
  } else if (pick === 'latest') {
    orderParts.push('IFNULL(year,0) DESC', 'sort_no DESC');
  } else {
    if (scope.all) {
      const lib = libraryOrderCase();
      orderParts.push(`${lib.sql} ASC`);
      orderParams.push(...lib.params);
    }
    orderParts.push(`${sortCol} ${dir}`, 'no ASC');
  }
  const rows = all(`${wrapped} ORDER BY ${orderParts.join(', ')} LIMIT ? OFFSET ?`, [
    ...params,
    ...derivedParams,
    ...orderParams,
    pageSize,
    offset,
  ]);
  if (!needSub) attachTranslateCounts(rows);

  return { total, page, pageSize, library: scope.key, pick: pick || null, items: rows.map(mapSummary) };
}

/** 专题列表（count 为未 retired 条数；全库模式下同 sectionNo 不同库各占一条） */
export function listSections(p = {}) {
  const scope = parseLibraryScope(p.library);
  const where = ['retired = 0'];
  const args = [];
  if (!scope.all) {
    where.push('library_key = ?');
    args.push(scope.key);
  }
  const rows = all(
    `SELECT library_key AS libraryKey, section_no AS sectionNo, section, count(*) AS count
       FROM works WHERE ${where.join(' AND ')}
      GROUP BY library_key, section_no, section
      ORDER BY section_no ASC`,
    args,
  );
  const meta = libraryMeta();
  const order = new Map(libraryKeys().map((k, i) => [k, i]));
  return rows
    .map((r) => {
      const def = meta.get(r.libraryKey);
      return {
        libraryKey: r.libraryKey || DEFAULT_LIBRARY,
        libraryLabel: def ? def.label : '',
        libraryShort: def ? def.short : '',
        sectionNo: r.sectionNo,
        section: r.section,
        count: r.count,
      };
    })
    .sort(
      (a, b) =>
        (order.get(a.libraryKey) ?? Number.MAX_SAFE_INTEGER) -
          (order.get(b.libraryKey) ?? Number.MAX_SAFE_INTEGER) || a.sectionNo - b.sectionNo || String(a.section).localeCompare(String(b.section)),
    );
}

/** 取 works 行（camelCase，供下载器/resolver 使用） */
export function getWorkRow(no) {
  const row = get('SELECT * FROM works WHERE no = ?', [no]);
  if (!row) return null;
  const lib = libraryFields(row.library_key);
  return {
    ...row,
    sectionNo: row.section_no,
    arxivId: row.arxiv_id,
    sourceNote: row.source_note,
    fieldsLocked: safeJson(row.fields_locked, []),
    lastReadAt: row.last_read_at,
    ...lib,
    displayNo: row.display_no || row.no,
    titleZh: row.title_zh || null,
    terms: row.terms || null,
    verifyStatus: row.verify_status || null,
    sortNo: row.sort_no == null ? 0 : Number(row.sort_no),
    introZh: row.intro_zh || null,
    introAt: row.intro_at || null,
    introModel: row.intro_model || null,
  };
}

/** 取工作条目详情（§8.2 WorkDetail） */
export function getWorkDetail(no) {
  const work = getWorkRow(no);
  if (!work) throw new AppError('E_NOT_FOUND', `条目不存在：${no}`, { no });

  const asset = get("SELECT * FROM assets WHERE work_id = ? AND kind = 'pdf'", [work.id]);
  const job = get(
    `SELECT * FROM download_jobs WHERE work_id = ?
      ORDER BY (CASE WHEN status IN ('queued','resolving','downloading','verifying') THEN 0 ELSE 1 END), id DESC LIMIT 1`,
    [work.id],
  );
  const segTotal = asset
    ? get('SELECT count(*) AS n FROM segments WHERE asset_id = ? AND is_math = 0 AND is_label = 0', [asset.id]).n
    : 0;
  // 「已译」必须与「总段数」同口径：同一 asset + 最近一次任务的 engine/tgtLang + 当前 extract_version。
  // 否则换语言或重抽后会出现 done > total 的荒谬数字（跨语言缓存是分开的）。
  const lastTrJob = asset
    ? get('SELECT * FROM translate_jobs WHERE asset_id = ? ORDER BY id DESC LIMIT 1', [asset.id])
    : null;
  // 已译段数必须按「段 → 缓存键是否存在」来算，不能直接数 translations 行：
  // 内容寻址会把「完全相同的两段」合并成一行，数行会得到 done < total 的假缺口。
  let trDone = 0;
  if (asset && lastTrJob) {
    const keys = new Set(
      all('SELECT cache_key FROM translations WHERE asset_id = ? AND engine = ? AND tgt_lang = ? AND extract_version = ?', [
        asset.id,
        lastTrJob.engine,
        lastTrJob.tgt_lang,
        asset.extract_version,
      ]).map((r) => r.cache_key),
    );
    if (keys.size) {
      const segs = all('SELECT text FROM segments WHERE asset_id = ? AND is_math = 0 AND is_label = 0', [asset.id]);
      for (const s of segs) {
        const key = buildCacheKey({
          engine: lastTrJob.engine,
          model: lastTrJob.model,
          tgtLang: lastTrJob.tgt_lang,
          promptFp: lastTrJob.prompt_fp,
          extractVersion: asset.extract_version,
          text: s.text,
        });
        if (keys.has(key)) trDone += 1;
      }
    }
  }
  const runningJob = asset
    ? get("SELECT id FROM translate_jobs WHERE asset_id = ? AND status IN ('queued','running','paused') LIMIT 1", [asset.id])
    : null;
  const lastChat = get('SELECT id FROM chats WHERE work_id = ? ORDER BY updated_at DESC LIMIT 1', [work.id]);

  return {
    work,
    asset: asset
      ? {
          id: asset.id,
          storageRelPath: asset.storage_rel_path,
          fileState: asset.file_state,
          fileSize: asset.file_size,
          fileSha256: asset.file_sha256,
          pageCount: asset.page_count,
          extractStatus: asset.extract_status,
          extractVersion: asset.extract_version,
          extractError: asset.extract_error,
          source: asset.source,
          sourceUrl: asset.source_url,
          downloadedAt: asset.downloaded_at,
          lastVerifiedAt: asset.last_verified_at,
        }
      : null,
    downloadJob: job
      ? {
          jobId: job.id,
          status: job.status,
          source: job.source,
          url: job.url,
          httpStatus: job.http_status,
          bytesDone: job.bytes_done,
          bytesTotal: job.bytes_total,
          attempts: job.attempts,
          errorCode: job.error_code,
          errorMessage: job.error_message,
          nextRetryAt: job.next_retry_at,
          startedAt: job.started_at,
          finishedAt: job.finished_at,
          createdAt: job.created_at,
        }
      : null,
    translateStats: asset
      ? {
          engine: lastTrJob ? lastTrJob.engine : null,
          tgtLang: config.translate.tgtLang,
          total: segTotal,
          done: trDone,
          failed: 0,
          runningJobId: runningJob ? runningJob.id : null,
        }
      : null,
    lastChatId: lastChat ? lastChat.id : null,
    // M1 未实现翻译引擎注册表（M2 交付），这里如实返回空列表而不是假造引擎
    availableTranslateOptions: { engines: [] },
  };
}

/**
 * 字段级局部更新（§20.2 D2 定案语义）。
 * 改值 → 自动加锁 + origin='local'；lock 只锁不改；unlock 解禁；lockAll 一键锁全字段。
 * @param {string} no
 * @param {Object} body
 */
export function patchWork(no, body = {}) {
  const work = get('SELECT * FROM works WHERE no = ?', [no]);
  if (!work) throw new AppError('E_NOT_FOUND', `条目不存在：${no}`, { no });

  const locked = new Set(safeJson(work.fields_locked, []));
  const patch = {};
  const lockRequests = Array.isArray(body.lock) ? body.lock : [];
  const unlockRequests = Array.isArray(body.unlock) ? body.unlock : [];

  for (const apiField of Object.keys(EDITABLE_FIELDS)) {
    if (!Object.prototype.hasOwnProperty.call(body, apiField)) continue;
    const column = EDITABLE_FIELDS[apiField];
    let value = body[apiField];
    if (apiField === 'year') {
      if (value === null || value === '') value = null;
      else {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1000 || n > 2999) {
          throw new AppError('E_BAD_REQUEST', '年份必须是 1000–2999 的整数', { field: 'year', value });
        }
        value = n;
      }
    } else if (apiField === 'type') {
      // v7：type 不再是固定枚举（清单里存在「预印本/技术报告」「经典」「顶会」「奠基」等值），
      // 只约束长度；空串合法（等价于「未分类」）。
      const t = value === null || value === undefined ? '' : String(value).trim();
      if (t.length > 32) {
        throw new AppError('E_BAD_REQUEST', '类型长度不能超过 32 个字符', { field: 'type', length: t.length });
      }
      value = t;
    } else if (apiField === 'link') {
      const normalized = value ? normalizeLink(value) : null;
      if (value && !normalized) throw new AppError('E_BAD_REQUEST', '链接必须是 http(s) 绝对地址', { field: 'link' });
      value = normalized;
    } else if (apiField === 'arxivId') {
      value = value ? normalizeArxiv(value) : null;
    } else if (apiField === 'doi') {
      value = value ? normalizeDoi(value) : null;
    } else {
      value = value === null || value === undefined ? '' : String(value).trim();
    }
    patch[column] = value;
    locked.add(apiField);
  }

  for (const f of lockRequests) if (EDITABLE_FIELDS[f]) locked.add(f);
  for (const f of unlockRequests) locked.delete(f);
  if (body.lockAll === true) for (const f of Object.keys(EDITABLE_FIELDS)) locked.add(f);

  // 只要这次请求表达了「本地权威」（改值 / 主动加锁 / 整行锁定），origin 就置 local；
  // 单独 unlock 不改 origin（它只是让 CSV 重新有覆盖权，不代表放弃本地来源标记）
  const touchedLocally = Object.keys(patch).length > 0 || lockRequests.length > 0 || body.lockAll === true;

  const now = Date.now();
  tx(() => {
    const sets = [];
    const params = [];
    for (const [column, value] of Object.entries(patch)) {
      sets.push(`${column} = ?`);
      params.push(value);
    }
    sets.push('fields_locked = ?');
    params.push(JSON.stringify([...locked].sort()));
    if (touchedLocally) sets.push("origin = 'local'");
    sets.push('updated_at = ?');
    params.push(now);
    run(`UPDATE works SET ${sets.join(', ')} WHERE id = ?`, [...params, work.id]);
  });

  return getWorkDetail(no);
}

/** 已下载文件的建议文件名（前端「另存为」/详情页展示用） */
export function suggestFileName(work) {
  return buildRelPath(work);
}

/**
 * GET /api/stats（§8.6）。
 * 所有「库内」计数按 library 作用域（默认 agentwf，'all' = 全部库）；
 * byLibrary 例外——它始终返回全部 8 个库，供侧栏切换器直接渲染。
 * @param {{library?:string}} [p]
 */
export function getStats(p = {}) {
  const scope = parseLibraryScope(p.library);
  const libWhere = scope.all ? '' : ' AND w.library_key = ?';
  const libArgs = scope.all ? [] : [scope.key];

  const works = get(`SELECT count(*) AS n FROM works w WHERE w.retired = 0${libWhere}`, libArgs).n;
  const withPdf = get(
    `SELECT count(*) AS n
       FROM works w JOIN assets a ON a.work_id = w.id AND a.kind = 'pdf'
      WHERE w.retired = 0 AND a.file_state = 'present'${libWhere}`,
    libArgs,
  ).n;
  const needsManual = get(
    `SELECT count(DISTINCT w.id) AS n
       FROM download_jobs dj JOIN works w ON w.id = dj.work_id
      WHERE w.retired = 0 AND dj.status = 'needs_manual'${libWhere}`,
    libArgs,
  ).n;
  const translatedWorks = get(
    `SELECT count(DISTINCT a.id) AS n
       FROM translations t JOIN assets a ON a.id = t.asset_id JOIN works w ON w.id = a.work_id
      WHERE w.retired = 0${libWhere}`,
    libArgs,
  ).n;
  const segments = get(
    `SELECT count(*) AS n
       FROM segments s JOIN assets a ON a.id = s.asset_id JOIN works w ON w.id = a.work_id
      WHERE w.retired = 0${libWhere}`,
    libArgs,
  ).n;
  const cachedSegments = get(
    `SELECT count(*) AS n
       FROM translations t JOIN assets a ON a.id = t.asset_id JOIN works w ON w.id = a.work_id
      WHERE w.retired = 0${libWhere}`,
    libArgs,
  ).n;
  const hits = get(
    `SELECT IFNULL(sum(t.hits),0) AS n
       FROM translations t JOIN assets a ON a.id = t.asset_id JOIN works w ON w.id = a.work_id
      WHERE w.retired = 0${libWhere}`,
    libArgs,
  ).n;
  const cacheHitRate = cachedSegments + hits > 0 ? hits / (hits + cachedSegments) : 0;
  // 会话 token 没有库维度（一个会话可能跨库引用），保持全局口径
  const chatTokens = get(
    'SELECT IFNULL(sum(IFNULL(prompt_tokens,0) + IFNULL(completion_tokens,0)),0) AS n FROM messages',
  ).n;
  const jobs = get(
    `SELECT count(*) AS n FROM download_jobs dj JOIN works w ON w.id = dj.work_id WHERE w.retired = 0${libWhere}`,
    libArgs,
  ).n;
  const activeJobs = get(
    `SELECT count(*) AS n
       FROM download_jobs dj JOIN works w ON w.id = dj.work_id
      WHERE w.retired = 0 AND dj.status IN ('queued','resolving','downloading','verifying')${libWhere}`,
    libArgs,
  ).n;
  // 专题数：与 listSections 同口径（(库, 段号, 专题名) 去重），保证数字与专题列表长度一致
  const sections = get(
    `SELECT count(*) AS n FROM (
       SELECT 1 FROM works w WHERE w.retired = 0${libWhere}
        GROUP BY w.library_key, w.section_no, w.section)`,
    libArgs,
  ).n;
  // 类型分面：空类型显示为 '(未分类)'（listWorks 收到该值时会筛出空类型行）
  const types = all(
    `SELECT COALESCE(NULLIF(TRIM(w.type),''),'(未分类)') AS value, count(*) AS count
       FROM works w WHERE w.retired = 0${libWhere}
      GROUP BY value
      ORDER BY count DESC, value ASC`,
    libArgs,
  ).map((r) => ({ value: r.value, count: r.count }));
  const yearRow = get(
    `SELECT min(w.year) AS min, max(w.year) AS max
       FROM works w WHERE w.retired = 0 AND w.year IS NOT NULL${libWhere}`,
    libArgs,
  );
  const years = {
    min: yearRow && yearRow.min != null ? Number(yearRow.min) : null,
    max: yearRow && yearRow.max != null ? Number(yearRow.max) : null,
  };

  // byLibrary 不受作用域影响：始终覆盖全部 8 个库（缺失的库补 0）
  const countRows = all(
    `SELECT w.library_key AS key, count(*) AS works,
            sum(CASE WHEN a.file_state = 'present' THEN 1 ELSE 0 END) AS withPdf
       FROM works w LEFT JOIN assets a ON a.work_id = w.id AND a.kind = 'pdf'
      WHERE w.retired = 0
      GROUP BY w.library_key`,
  );
  const sectionRows = all(
    `SELECT key, count(*) AS sections FROM (
       SELECT w.library_key AS key FROM works w WHERE w.retired = 0
        GROUP BY w.library_key, w.section_no, w.section)
      GROUP BY key`,
  );
  const countByKey = new Map(countRows.map((r) => [r.key, r]));
  const sectionByKey = new Map(sectionRows.map((r) => [r.key, r.sections]));
  const byLibrary = libraryDefs().map((d) => {
    const c = countByKey.get(d.key);
    return {
      key: d.key,
      label: d.label,
      short: d.short,
      works: Number(c ? c.works : 0),
      withPdf: Number(c ? c.withPdf : 0),
      sections: Number(sectionByKey.get(d.key) || 0),
    };
  });

  return {
    library: scope.key,
    works,
    withPdf,
    needsManual,
    translatedWorks,
    segments,
    cachedSegments,
    cacheHitRate,
    tokens: { translate: 0, chat: chatTokens },
    downloadJobs: jobs,
    activeJobs,
    sections,
    byLibrary,
    types,
    years,
  };
}

/**
 * 标识符精确查找（浏览器直传脚本用；DOI / arXiv 任一命中即可，§浏览器桥）。
 * 默认全库查找（同一 DOI 可能被多个库收录，优先返回默认库那条），可用 library 收窄。
 * 返回的 work 带 libraryKey/displayNo，下载流程可直接展示「这是哪个库的哪条」。
 * @param {{doi?:string, arxiv?:string, library?:string}} [p]
 */
export function lookupWorkByIdentifiers({ doi, arxiv, library } = {}) {
  const nd = normalizeDoi(doi);
  const na = normalizeArxiv(arxiv);
  if (/^10\.\d{4,9}\//.test(String(nd || '')) === false) {
    // 允许非 DOI 形态归一为 null（如页面只给 URL），但不能拿半截字符串去 LIKE
    if (nd && !/^10\./.test(nd)) throw new AppError('E_BAD_REQUEST', `DOI 形态不合法：${nd}`, { field: 'doi', value: nd });
  }
  const clauses = [];
  const args = [];
  // lower(...) 比较：清单导入时 DOI 已归一为小写，但历史数据/外部脚本可能带大写，
  // 精确匹配不该因为大小写而漏掉（3453 行规模，放弃索引可接受）。
  if (nd) { clauses.push('lower(doi) = ?'); args.push(nd); }
  if (na) { clauses.push('lower(arxiv_id) = ?'); args.push(na); }
  if (!clauses.length) {
    throw new AppError('E_BAD_REQUEST', '需要至少一个可归一的 doi 或 arxiv 标识符', { fields: ['doi', 'arxiv'] });
  }
  const scope = parseLibraryScope(library || 'all');
  const libWhere = scope.all ? '' : ' AND library_key = ?';
  if (!scope.all) args.push(scope.key);
  const w = get(
    `SELECT id, no, library_key, display_no, title, authors, year, venue, type, doi, arxiv_id
       FROM works WHERE retired = 0 AND (${clauses.join(' OR ')})${libWhere}
      ORDER BY (CASE WHEN library_key = ? THEN 0 ELSE 1 END), id
      LIMIT 1`,
    [...args, DEFAULT_LIBRARY],
  );
  if (!w) return { found: false, matched: { doi: nd, arxiv: na } };
  const asset = get(
    `SELECT id, file_state, page_count, file_size, extract_status, extract_version
       FROM assets WHERE work_id = ? AND kind = 'pdf'`,
    [w.id],
  );
  const libKey = w.library_key || DEFAULT_LIBRARY;
  return {
    found: true,
    work: {
      no: w.no,
      displayNo: w.display_no || w.no,
      libraryKey: libKey,
      libraryShort: libraryShort(libKey),
      title: w.title,
      authors: w.authors,
      year: w.year,
      venue: w.venue,
      type: w.type,
      doi: w.doi,
      arxivId: w.arxiv_id,
    },
    asset: asset
      ? { id: asset.id, fileState: asset.file_state, pageCount: asset.page_count, fileSize: asset.file_size, extractStatus: asset.extract_status, extractVersion: asset.extract_version }
      : null,
    matched: { doi: nd, arxiv: na },
  };
}

/** 标题归一化（重复检测用）：NFKC + 小写 + 去掉标点/符号/空白 */
export function normalizeTitleKey(title) {
  return String(title == null ? '' : title)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, '');
}

const DUP_GROUP_LIMIT = 200;

/**
 * 重复条目分组（GET /api/works/duplicates）。
 *  - DOI 组：lower(doi) 非空且成员 ≥ 2（SQL 分组，走 idx_works_doi）；
 *  - 标题组：归一化标题相同且成员 ≥ 2（3453 行规模，取回后 JS 分桶，不做 O(n²) 比较）；
 *  - 已出现在 DOI 组里的条目不再重复出现在标题组（同一对条目只报一次）。
 * @param {{library?:string}} [p]
 * @returns {{groups:Array<{key:string,kind:'doi'|'title',items:Array<Object>}>, total:number}}
 */
export function listDuplicateGroups(p = {}) {
  const scope = parseLibraryScope(p.library);
  const where = ['retired = 0'];
  const args = [];
  if (!scope.all) {
    where.push('library_key = ?');
    args.push(scope.key);
  }
  const whereSql = where.join(' AND ');
  const meta = libraryMeta();
  const order = new Map(libraryKeys().map((k, i) => [k, i]));

  const toItem = (r) => {
    const key = r.library_key || DEFAULT_LIBRARY;
    const def = meta.get(key);
    return {
      no: r.no,
      displayNo: r.display_no || r.no,
      libraryKey: key,
      libraryShort: def ? def.short : '',
      title: r.title,
      year: r.year == null ? null : Number(r.year),
    };
  };
  const sortItems = (items) =>
    items.sort(
      (a, b) =>
        (order.get(a.libraryKey) ?? Number.MAX_SAFE_INTEGER) -
          (order.get(b.libraryKey) ?? Number.MAX_SAFE_INTEGER) || String(a.no).localeCompare(String(b.no)),
    );

  const groups = [];
  const usedNo = new Set();

  // ① DOI 组
  const doiKeys = all(
    `SELECT lower(doi) AS k FROM works
      WHERE ${whereSql} AND IFNULL(TRIM(doi),'') <> ''
      GROUP BY lower(doi) HAVING count(*) >= 2
      ORDER BY count(*) DESC, k ASC
      LIMIT ?`,
    [...args, DUP_GROUP_LIMIT],
  ).map((r) => r.k);
  if (doiKeys.length) {
    const placeholders = doiKeys.map(() => '?').join(',');
    const rows = all(
      `SELECT no, display_no, library_key, title, year, lower(doi) AS k
         FROM works WHERE ${whereSql} AND lower(doi) IN (${placeholders})
        ORDER BY k ASC, sort_no ASC, no ASC`,
      [...args, ...doiKeys],
    );
    const byKey = new Map();
    for (const r of rows) {
      if (!byKey.has(r.k)) byKey.set(r.k, []);
      byKey.get(r.k).push(r);
    }
    for (const k of doiKeys) {
      const members = byKey.get(k) || [];
      if (members.length < 2) continue;
      for (const m of members) usedNo.add(m.no);
      groups.push({ key: k, kind: 'doi', items: sortItems(members.map(toItem)) });
    }
  }

  // ② 标题组（排除已进 DOI 组的条目，避免同一对重复报两次）
  if (groups.length < DUP_GROUP_LIMIT) {
    const rows = all(
      `SELECT no, display_no, library_key, title, year FROM works
        WHERE ${whereSql} ORDER BY sort_no ASC, no ASC`,
      args,
    );
    const byKey = new Map();
    for (const r of rows) {
      if (usedNo.has(r.no)) continue;
      const k = normalizeTitleKey(r.title);
      if (k.length < 4) continue; // 过短的标题（如 "AI"）误报率高，不参与
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(r);
    }
    const dupTitleKeys = [...byKey.entries()]
      .filter(([, members]) => members.length >= 2)
      .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
    for (const [, members] of dupTitleKeys) {
      if (groups.length >= DUP_GROUP_LIMIT) break;
      members.sort((a, b) => String(a.no).localeCompare(String(b.no)));
      // key 用首个成员的原始标题（可读），成员身份由归一化标题保证
      groups.push({ key: String(members[0].title || '').trim(), kind: 'title', items: sortItems(members.map(toItem)) });
    }
  }

  return { groups, total: groups.length };
}
