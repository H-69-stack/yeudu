/**
 * 论文库（v12）：论文分组 + 「对 works 的引用」。
 *
 * 与文献库的关系（这是整个功能的地基，改之前先读这里）：
 *   文献库 = works（题录）+ assets（PDF 文件），一个 work 最多一个 pdf。
 *   论文库 = paper_projects（写哪几篇）+ paper_items（每篇要读哪几条 works）。
 *   paper_items 里**只有 work_id**，不复制 title/doi/路径 —— 所以：
 *     · 同一篇被 5 个论文分组引用 → 5 行 paper_items，但全局仍 1 行 works、1 个 PDF；
 *     · 在文献库里改标题、补 DOI、翻译、抽段落，论文库这边立刻看到新值，不存在两份漂移。
 *   这也是「论文库与文献库分开、但 PDF 共用」的实现方式：分开的是「组织关系」，共用的是「实体」。
 *
 * 约定：本文件不抛 HTTP 语义异常以外的业务错误；路由层只做参数校验与序列化（§8.2）。
 */
import { all, get, run, tx } from '../db.js';
import { AppError } from '../errors.js';

/**
 * 写作角色（分节的固定枚举；顺序即页面顺序）。
 *
 * v14 口径（用户 2026-11-17 定）：一个研究中心 = **1 篇基座 + 多篇拼接件 + 学习清单**。
 * 基座论文是要被超越/优化的对象；拼接件是你借它某个模块、公式或实验协议来做优化的论文；
 * 学习清单分「必读」与「延伸」两级——必读决定方法怎么写，延伸支撑 related work 与实验对比。
 * 键名沿用 v12 的四个键（不改 CHECK 约束，避免重建表），只改语义与标签。
 */
export const PAPER_ROLES = [
  { key: 'core', label: '基座论文', hint: '1 篇：你要在它上面做创新的那篇（2023 年后，越新越好）' },
  { key: 'method', label: '拼接件', hint: '多篇：借它的模块/方法/协议，拼到基座上做优化（优先 2025 后）' },
  { key: 'baseline', label: '学习清单 · 必读', hint: '5 篇：直接决定你的方法怎么写、实验跟谁比' },
  { key: 'context', label: '学习清单 · 延伸', hint: '15 篇：撑 related work、找反证、补背景' },
];

/** 圈定期状态：候选 → 已选定 / 已排除 */
export const ITEM_STATES = [
  { key: 'candidate', label: '候选', hint: '我提的候选，等你圈定' },
  { key: 'picked', label: '已选定', hint: '已确认要写进这篇' },
  { key: 'dropped', label: '已排除', hint: '看过但决定不用，留痕不删' },
];

/** 阅读状态（写作用，只在论文库出现） */
export const READ_STATES = [
  { key: 'unread', label: '未读' },
  { key: 'skimming', label: '略读' },
  { key: 'read', label: '精读' },
  { key: 'extracted', label: '已提炼' },
];

/** 论文分组的写作状态 */
export const PROJECT_STATUSES = [
  { key: 'candidate', label: '候选选题' },
  { key: 'active', label: '在写' },
  { key: 'paused', label: '暂停' },
  { key: 'done', label: '已投出' },
  { key: 'dropped', label: '放弃' },
];

/**
 * 主张的证据状态（v13）。
 * 注意这不是写作进度：一条 claim 可以先有想法（planned）、再找证据（exploring）、
 * 被自己的实验推翻也是有效结果（refuted，留着当负结果），不该被删掉。
 */
export const CLAIM_STATUSES = [
  { key: 'planned', label: '有计划', hint: '有想法，但还没有任何证据' },
  { key: 'exploring', label: '找证据', hint: '正在跑实验 / 找文献支撑' },
  { key: 'supported', label: '已支撑', hint: '有实验或文献能对上' },
  { key: 'refuted', label: '被推翻', hint: '自己的实验不支持它——留着，这是负结果' },
  { key: 'dropped', label: '放弃', hint: '想清楚了，这条不写' },
];

/** 一条文献对一条主张的关系 */
export const CLAIM_RELATIONS = [
  { key: 'evidence', label: '支撑' },
  { key: 'contrast', label: '反证' },
  { key: 'method', label: '方法出处' },
  { key: 'background', label: '背景' },
];

const ROLE_KEYS = PAPER_ROLES.map((r) => r.key);
const STATE_KEYS = ITEM_STATES.map((s) => s.key);
const READ_KEYS = READ_STATES.map((s) => s.key);
const PROJECT_STATUS_KEYS = PROJECT_STATUSES.map((s) => s.key);
const CLAIM_STATUS_KEYS = CLAIM_STATUSES.map((s) => s.key);
const CLAIM_RELATION_KEYS = CLAIM_RELATIONS.map((s) => s.key);

/**
 * 研究步骤的四种状态（v14）。这不是「进度百分比」，而是「这一步现在卡在哪」：
 * todo 还没开 / doing 正在做 / done 产出物已交付 / blocked 卡住了（必须写 note）。
 */
export const STEP_STATUSES = [
  { key: 'todo', label: '未开始', hint: '还没动' },
  { key: 'doing', label: '进行中', hint: '正在做，产出物还没交付' },
  { key: 'done', label: '已完成', hint: '产出物已拿到（脚本 / 表 / 图 / 笔记）' },
  { key: 'blocked', label: '卡住了', hint: '有明确卡点，note 里写清卡在哪、下一步找谁/做什么' },
];

/** 分类表（前端下拉/分组标题的唯一事实源；前端不硬编码枚举） */
export function paperTaxonomy() {
  return {
    roles: PAPER_ROLES,
    states: ITEM_STATES,
    readStates: READ_STATES,
    projectStatuses: PROJECT_STATUSES,
    claimStatuses: CLAIM_STATUSES,
    claimRelations: CLAIM_RELATIONS,
    stepStatuses: STEP_STATUSES,
  };
}

/** 角色排序的 SQL 片段（role 是文本，字母序会把 baseline 排到 core 前面） */
const ROLE_ORDER_SQL = `CASE pi.role
    WHEN 'core' THEN 1 WHEN 'method' THEN 2 WHEN 'baseline' THEN 3 ELSE 4 END`;

/** 引用条目的完整投影：论文库字段 + 文献库的只读摘要（不复制，只是 join 出来） */
const ITEM_SELECT = `
SELECT pi.id, pi.project_id, pi.work_id, pi.role, pi.state, pi.role_note, pi.reuse, pi.gap,
       pi.read_status, pi.priority, pi.sort_no, pi.created_at, pi.updated_at,
       w.no, w.display_no, w.library_key, w.section_no, w.section, w.authors, w.title, w.title_zh,
       w.year, w.venue, w.type, w.note, w.doi, w.arxiv_id, w.link, w.isbn,
       w.citations, w.pick_score, w.intro_zh, w.last_read_at,
       a.id AS asset_id, a.file_state, a.page_count, a.file_size, a.extract_status,
       (SELECT count(DISTINCT t.page_no) FROM translations t WHERE t.asset_id = a.id) AS tr_pages,
       (SELECT count(*) FROM segments s WHERE s.asset_id = a.id)     AS seg_count
  FROM paper_items pi
  JOIN works w ON w.id = pi.work_id
  LEFT JOIN assets a ON a.work_id = w.id AND a.kind = 'pdf'
`;

function mapItem(row) {
  return {
    id: row.id,
    projectId: row.project_id,
    workId: row.work_id,
    role: row.role,
    state: row.state,
    roleNote: row.role_note || '',
    reuse: row.reuse || '',
    gap: row.gap || '',
    readStatus: row.read_status,
    priority: row.priority || 0,
    sortNo: row.sort_no == null ? 0 : Number(row.sort_no),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    // ── 以下是文献库的只读投影：改它们要去 works 详情页，论文库不写 ──
    work: {
      id: row.work_id,
      no: row.no,
      displayNo: row.display_no || row.no,
      libraryKey: row.library_key,
      sectionNo: row.section_no,
      section: row.section,
      authors: row.authors,
      title: row.title,
      titleZh: row.title_zh || null,
      year: row.year,
      venue: row.venue,
      type: row.type,
      note: row.note,
      doi: row.doi,
      arxivId: row.arxiv_id,
      link: row.link,
      isbn: row.isbn,
      citations: row.citations == null ? null : Number(row.citations),
      pickScore: row.pick_score == null ? 0 : Number(row.pick_score),
      introZh: row.intro_zh || null,
      assetId: row.asset_id || null,
      fileState: row.asset_id ? row.file_state : 'absent',
      pageCount: row.page_count == null ? null : Number(row.page_count),
      fileSize: row.file_size == null ? null : Number(row.file_size),
      extractStatus: row.asset_id ? row.extract_status : 'pending',
      // 阅读进度（文献库那边的真实数据，论文库只显示不开新表）
      lastReadAt: row.last_read_at == null ? null : Number(row.last_read_at),
      translatedPages: Number(row.tr_pages) || 0,
      segmentCount: Number(row.seg_count) || 0,
    },
  };
}

/** 分组投影：把中心论文（如果有）一起 join 出来，只读 */
const PROJECT_SELECT = `
SELECT pp.*,
       w.no AS center_no, w.title AS center_title, w.title_zh AS center_title_zh,
       w.library_key AS center_library_key, w.year AS center_year, w.doi AS center_doi,
       w.citations AS center_citations
  FROM paper_projects pp
  LEFT JOIN works w ON w.id = pp.center_paper_work_id
`;

/** docs 列是 JSON 数组文本；坏了就当空，不让一条脏数据把整页打不开 */
function parseDocs(raw) {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((d) => d && typeof d === 'object')
      .map((d) => ({
        label: String(d.label || '').trim(),
        path: String(d.path || '').trim(),
        note: String(d.note || '').trim(),
      }))
      .filter((d) => d.path);
  } catch {
    return [];
  }
}

function mapProject(row, counts, claimCounts) {
  const c = counts || { total: 0, candidates: 0, picked: 0, dropped: 0, withPdf: 0, byRole: {} };
  const docs = parseDocs(row.docs);
  return {
    id: row.id,
    key: row.key,
    title: row.title,
    direction: row.direction || '',
    purpose: row.purpose || '',
    status: row.status,
    sortNo: row.sort_no == null ? 0 : Number(row.sort_no),
    note: row.note || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    counts: c,
    // ── v13：中心基础（锚点）与联动 ──
    center: {
      systemPath: row.center_system_path || '',
      systemLabel: row.center_system_label || '',
      // 只给「有中心论文」的情况；元数据是 join 出来的只读投影
      paper: row.center_paper_work_id
        ? {
            workId: Number(row.center_paper_work_id),
            no: row.center_no || null,
            title: row.center_title || null,
            titleZh: row.center_title_zh || null,
            libraryKey: row.center_library_key || null,
            year: row.center_year == null ? null : Number(row.center_year),
            doi: row.center_doi || null,
            citations: row.center_citations == null ? null : Number(row.center_citations),
          }
        : null,
    },
    repoPath: row.repo_path || '',
    docs,
    claimCounts: claimCounts || { total: 0, planned: 0, exploring: 0, supported: 0, refuted: 0, dropped: 0 },
  };
}

/** 每个分组的计数（一次查完再在内存里归并，避免 N+1） */
function countsByProject() {
  const rows = all(
    `SELECT pi.project_id, pi.role, pi.state, count(*) AS n,
            sum(CASE WHEN a.file_state = 'present' THEN 1 ELSE 0 END) AS with_pdf
       FROM paper_items pi
       JOIN works w ON w.id = pi.work_id
       LEFT JOIN assets a ON a.work_id = w.id AND a.kind = 'pdf'
      GROUP BY pi.project_id, pi.role, pi.state`,
  );
  const map = new Map();
  const blank = () => ({ total: 0, candidates: 0, picked: 0, dropped: 0, withPdf: 0, byRole: {} });
  for (const r of rows) {
    const c = map.get(r.project_id) || blank();
    const n = Number(r.n) || 0;
    const pdf = Number(r.with_pdf) || 0;
    if (r.state !== 'dropped') {
      c.total += n;
      c.withPdf += pdf;
      c.byRole[r.role] = (c.byRole[r.role] || 0) + n;
    }
    if (r.state === 'candidate') c.candidates += n;
    else if (r.state === 'picked') c.picked += n;
    else c.dropped += n;
    map.set(r.project_id, c);
  }
  return map;
}

/** 每个分组的主张计数（一次查完再归并，与 countsByProject 同一思路） */
function claimCountsByProject() {
  const rows = all('SELECT project_id, status, count(*) AS n FROM paper_claims GROUP BY project_id, status');
  const map = new Map();
  const blank = () => ({ total: 0, planned: 0, exploring: 0, supported: 0, refuted: 0, dropped: 0 });
  for (const r of rows) {
    const c = map.get(r.project_id) || blank();
    const n = Number(r.n) || 0;
    c.total += n;
    if (c[r.status] !== undefined) c[r.status] += n;
    map.set(r.project_id, c);
  }
  return map;
}

function requireRole(role) {
  if (role !== undefined && !ROLE_KEYS.includes(role)) {
    throw new AppError('E_BAD_REQUEST', `role 必须是 ${ROLE_KEYS.join(' / ')} 之一`, { field: 'role', value: role });
  }
}

function requireState(state) {
  if (state !== undefined && !STATE_KEYS.includes(state)) {
    throw new AppError('E_BAD_REQUEST', `state 必须是 ${STATE_KEYS.join(' / ')} 之一`, {
      field: 'state',
      value: state,
    });
  }
}

function requireReadStatus(v) {
  if (v !== undefined && !READ_KEYS.includes(v)) {
    throw new AppError('E_BAD_REQUEST', `readStatus 必须是 ${READ_KEYS.join(' / ')} 之一`, {
      field: 'readStatus',
      value: v,
    });
  }
}

/** 取分组行，找不到就 404 */
function requireProjectRow(key) {
  const row = get('SELECT * FROM paper_projects WHERE key = ?', [String(key || '')]);
  if (!row) throw new AppError('E_NOT_FOUND', `论文分组不存在：${key}`, { key });
  return row;
}

/** 取引用行，找不到就 404 */
function requireItemRow(id) {
  const row = get('SELECT * FROM paper_items WHERE id = ?', [Number(id)]);
  if (!row) throw new AppError('E_NOT_FOUND', `论文库条目不存在：${id}`, { id });
  return row;
}

/**
 * 全部论文分组（侧栏 / 总览卡片用）：带计数，不带条目明细。
 * 排除了 status='dropped' 的分组？不 —— 放弃的选题也要能看见，否则会「消失得莫名其妙」。
 */
export function listProjects() {
  const counts = countsByProject();
  const claims = claimCountsByProject();
  return all(`${PROJECT_SELECT} ORDER BY pp.sort_no, pp.id`).map((r) =>
    mapProject(r, counts.get(r.id), claims.get(r.id)),
  );
}

/**
 * 一个分组的完整视图：分组元数据 + 按写作角色分好组的条目 + 统计。
 * 候选池（state='candidate'）与已选定的条目混在各自角色小节里，由前端打标区分 ——
 * 因为「这篇属于方法来源」和「它还没被圈定」是两件事，拆成两层列表反而更难决策。
 */
/** 取分组行（带中心论文投影），找不到就 404 */
function requireProjectViewRow(key) {
  const row = get(`${PROJECT_SELECT} WHERE pp.key = ?`, [String(key || '')]);
  if (!row) throw new AppError('E_NOT_FOUND', `论文分组不存在：${key}`, { key });
  return row;
}

export function getProject(key) {
  const row = requireProjectViewRow(key);
  const items = all(`${ITEM_SELECT} WHERE pi.project_id = ? ORDER BY ${ROLE_ORDER_SQL}, pi.sort_no, w.sort_no, w.id`, [
    row.id,
  ]).map(mapItem);

  const byRole = new Map(PAPER_ROLES.map((r) => [r.key, []]));
  for (const it of items) {
    const bucket = byRole.get(it.role);
    if (bucket) bucket.push(it);
  }
  const groups = PAPER_ROLES.map((r) => ({
    role: r.key,
    label: r.label,
    hint: r.hint,
    items: byRole.get(r.key) || [],
  }));

  const live = items.filter((i) => i.state !== 'dropped');
  const stats = {
    total: live.length,
    candidates: items.filter((i) => i.state === 'candidate').length,
    picked: items.filter((i) => i.state === 'picked').length,
    dropped: items.filter((i) => i.state === 'dropped').length,
    withPdf: live.filter((i) => i.work.fileState === 'present').length,
    missingPdf: live.filter((i) => i.work.fileState !== 'present').length,
    byRole: Object.fromEntries(groups.map((g) => [g.role, g.items.filter((i) => i.state !== 'dropped').length])),
    byReadStatus: Object.fromEntries(
      READ_STATES.map((s) => [s.key, live.filter((i) => i.readStatus === s.key).length]),
    ),
  };

  return {
    project: mapProject(row, countsByProject().get(row.id), claimCountsByProject().get(row.id)),
    groups,
    stats,
    claims: listClaimsById(row.id),
    steps: listStepsById(row.id),
    stepStats: stepStatsOf(row.id),
  };
}

/** 步骤板的聚合：进度按 done/total 算，current 指第一条未完成（doing 优先） */
function stepStatsOf(projectId) {
  const rows = all('SELECT seq, title, status FROM paper_steps WHERE project_id = ? ORDER BY seq, id', [projectId]);
  const total = rows.length;
  const done = rows.filter((r) => r.status === 'done').length;
  const doing = rows.filter((r) => r.status === 'doing').length;
  const blocked = rows.filter((r) => r.status === 'blocked').length;
  const current = rows.find((r) => r.status === 'doing') || rows.find((r) => r.status !== 'done') || null;
  return {
    total,
    done,
    doing,
    blocked,
    todo: total - done - doing - blocked,
    progress: total ? Math.round((done / total) * 100) : 0,
    current: current ? { seq: current.seq, title: current.title, status: current.status } : null,
  };
}

/** 一个分组的步骤（v14） */
function listStepsById(projectId) {
  return all('SELECT * FROM paper_steps WHERE project_id = ? ORDER BY seq, id', [projectId]).map((s) => ({
    id: s.id,
    projectId: s.project_id,
    seq: s.seq,
    title: s.title,
    detail: s.detail || '',
    output: s.output || '',
    status: s.status,
    note: s.note || '',
    startedAt: s.started_at ?? null,
    doneAt: s.done_at ?? null,
    updatedAt: s.updated_at,
  }));
}

/**
 * 一个分组的主张（v13）。每条 claim 带它的文献链接（关系 + 引用摘要），
 * 这样前端不需要再逐个 claim 拉一次链接。
 */
function listClaimsById(projectId) {
  const claims = all('SELECT * FROM paper_claims WHERE project_id = ? ORDER BY sort_no, id', [projectId]).map(
    (c) => ({
      id: c.id,
      projectId: c.project_id,
      title: c.title,
      detail: c.detail || '',
      method: c.method || '',
      status: c.status,
      evidence: c.evidence || '',
      expRefs: parseJsonArray(c.exp_refs),
      docRef: c.doc_ref || '',
      sortNo: c.sort_no == null ? 0 : Number(c.sort_no),
      createdAt: c.created_at,
      updatedAt: c.updated_at,
      links: [],
    }),
  );
  if (!claims.length) return [];
  const byId = new Map(claims.map((c) => [c.id, c]));
  const rows = all(
    `SELECT l.id, l.claim_id, l.item_id, l.relation, l.note,
            w.no, w.title, w.year, pi.role, pi.state
       FROM paper_claim_links l
       JOIN paper_claims c   ON c.id = l.claim_id
       JOIN paper_items pi   ON pi.id = l.item_id
       JOIN works w          ON w.id = pi.work_id
      WHERE c.project_id = ?
      ORDER BY l.id`,
    [projectId],
  );
  for (const r of rows) {
    const claim = byId.get(r.claim_id);
    if (!claim) continue;
    claim.links.push({
      id: r.id,
      itemId: r.item_id,
      relation: r.relation,
      note: r.note || '',
      itemRole: r.role,
      itemState: r.state,
      work: { no: r.no, title: r.title, year: r.year == null ? null : Number(r.year) },
    });
  }
  return claims;
}

/** exp_refs 列是 JSON 数组文本；坏了返回空数组 */
function parseJsonArray(raw) {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.map((x) => String(x)).filter(Boolean) : [];
  } catch {
    return [];
  }
}

/** 分组的主张列表（路由用） */
export function listClaims(projectKey) {
  const row = requireProjectRow(projectKey);
  return listClaimsById(row.id);
}

/**
 * 建分组。
 * @param {{key?:string,title:string,direction?:string,purpose?:string,status?:string,note?:string,sortNo?:number}} input
 */
export function createProject(input = {}) {
  const title = String(input.title || '').trim();
  if (!title) throw new AppError('E_BAD_REQUEST', '缺少必填字段 title', { field: 'title' });
  const key = String(input.key || '').trim() || slugifyKey(title);
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(key)) {
    throw new AppError('E_BAD_REQUEST', 'key 只能是小写字母/数字/短横，1–40 字符', { field: 'key', value: key });
  }
  const status = input.status || 'candidate';
  if (!PROJECT_STATUS_KEYS.includes(status)) {
    throw new AppError('E_BAD_REQUEST', `status 必须是 ${PROJECT_STATUS_KEYS.join(' / ')} 之一`, {
      field: 'status',
      value: status,
    });
  }
  if (get('SELECT id FROM paper_projects WHERE key = ?', [key])) {
    throw new AppError('E_CONFLICT', `论文分组已存在：${key}`, { field: 'key', value: key });
  }
  const now = Date.now();
  const seq = get('SELECT coalesce(max(sort_no), 0) AS m FROM paper_projects').m || 0;
  const centerPaperWorkId = input.centerPaperNo || input.centerPaperWorkId
    ? resolveWork({ no: input.centerPaperNo, workId: input.centerPaperWorkId }).id
    : null;
  const id = run(
    `INSERT INTO paper_projects(key, title, direction, purpose, status, sort_no, note,
                                center_system_path, center_system_label, center_paper_work_id, repo_path, docs,
                                created_at, updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      key,
      title,
      String(input.direction || ''),
      String(input.purpose || ''),
      status,
      Number.isFinite(Number(input.sortNo)) ? Number(input.sortNo) : Number(seq) + 1,
      String(input.note || ''),
      String(input.centerSystemPath || ''),
      String(input.centerSystemLabel || ''),
      centerPaperWorkId,
      String(input.repoPath || ''),
      JSON.stringify(normalizeDocs(input.docs)),
      now,
      now,
    ],
  ).lastInsertRowid;
  return getProject(get('SELECT key FROM paper_projects WHERE id = ?', [id]).key);
}

/** 中文标题也能生成一个稳定 key（不可控时用 p-<时间戳>） */
function slugifyKey(title) {
  const ascii = String(title)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return ascii || `p-${Date.now().toString(36)}`;
}

/** 改分组。key 不可改：URL 与外面引用都靠它，改 key 等于换一个分组（要改就新建再搬）。 */
export function patchProject(key, body = {}) {
  const row = requireProjectRow(key);
  const fields = [];
  const params = [];
  const set = (col, v) => {
    fields.push(`${col} = ?`);
    params.push(v);
  };
  if (body.title !== undefined) {
    const t = String(body.title).trim();
    if (!t) throw new AppError('E_BAD_REQUEST', 'title 不能为空', { field: 'title' });
    set('title', t);
  }
  if (body.direction !== undefined) set('direction', String(body.direction));
  if (body.purpose !== undefined) set('purpose', String(body.purpose));
  if (body.note !== undefined) set('note', String(body.note));
  if (body.status !== undefined) {
    if (!PROJECT_STATUS_KEYS.includes(body.status)) {
      throw new AppError('E_BAD_REQUEST', `status 必须是 ${PROJECT_STATUS_KEYS.join(' / ')} 之一`, {
        field: 'status',
        value: body.status,
      });
    }
    set('status', body.status);
  }
  if (body.sortNo !== undefined) set('sort_no', Number(body.sortNo) || 0);
  // ── v13：中心基础与联动字段 ──
  if (body.centerSystemPath !== undefined) set('center_system_path', String(body.centerSystemPath || ''));
  if (body.centerSystemLabel !== undefined) set('center_system_label', String(body.centerSystemLabel || ''));
  if (body.repoPath !== undefined) set('repo_path', String(body.repoPath || ''));
  if (body.docs !== undefined) set('docs', JSON.stringify(normalizeDocs(body.docs)));
  // 中心论文：给 no/workId 就换，给 null/'' 就清除
  if (body.centerPaperNo !== undefined || body.centerPaperWorkId !== undefined) {
    const blank = !body.centerPaperNo && !body.centerPaperWorkId;
    set(
      'center_paper_work_id',
      blank ? null : resolveWork({ no: body.centerPaperNo, workId: body.centerPaperWorkId }).id,
    );
  }
  if (!fields.length) return getProject(row.key);
  fields.push('updated_at = ?');
  params.push(Date.now());
  params.push(row.id);
  run(`UPDATE paper_projects SET ${fields.join(', ')} WHERE id = ?`, params);
  return getProject(row.key);
}

/** 删分组（连同它的 paper_items；绝不碰 works / assets / PDF 文件） */
export function deleteProject(key) {
  const row = requireProjectRow(key);
  return tx(() => {
    const n = run('DELETE FROM paper_items WHERE project_id = ?', [row.id]).changes;
    run('DELETE FROM paper_projects WHERE id = ?', [row.id]);
    return { key: row.key, deletedItems: n };
  });
}

/**
 * 把一条 works 挂进某个分组。
 * @param {string} projectKey
 * @param {{workId?:number, no?:string, role?:string, state?:string, roleNote?:string,
 *          reuse?:string, gap?:string, readStatus?:string, priority?:number}} input
 */
export function addItem(projectKey, input = {}) {
  const project = requireProjectRow(projectKey);
  requireRole(input.role);
  requireState(input.state);
  requireReadStatus(input.readStatus);

  const work = resolveWork(input);
  const dup = get('SELECT id FROM paper_items WHERE project_id = ? AND work_id = ?', [project.id, work.id]);
  if (dup) {
    throw new AppError('E_CONFLICT', `《${work.title}》已在这个论文分组里（条目 #${dup.id}）`, {
      field: 'workId',
      value: work.id,
      itemId: dup.id,
    });
  }
  const role = input.role || 'core';
  const now = Date.now();
  const seq =
    get('SELECT coalesce(max(sort_no), 0) AS m FROM paper_items WHERE project_id = ? AND role = ?', [
      project.id,
      role,
    ]).m || 0;
  const id = run(
    `INSERT INTO paper_items(project_id, work_id, role, state, role_note, reuse, gap, read_status,
                             priority, sort_no, created_at, updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      project.id,
      work.id,
      role,
      input.state || 'picked',
      String(input.roleNote || ''),
      String(input.reuse || ''),
      String(input.gap || ''),
      input.readStatus || 'unread',
      Number.isFinite(Number(input.priority)) ? Number(input.priority) : 0,
      Number(seq) + 1,
      now,
      now,
    ],
  ).lastInsertRowid;
  run('UPDATE paper_projects SET updated_at = ? WHERE id = ?', [now, project.id]);
  return mapItem(get(`${ITEM_SELECT} WHERE pi.id = ?`, [id]));
}

/** workId / no 二选一（no 更贴近用户在列表里看到的东西） */
function resolveWork(input) {
  const byId = Number.isFinite(Number(input.workId)) && Number(input.workId) > 0 ? Number(input.workId) : null;
  const no = input.no == null ? '' : String(input.no).trim();
  const row = byId
    ? get('SELECT id, no, title FROM works WHERE id = ?', [byId])
    : no
      ? get('SELECT id, no, title FROM works WHERE no = ?', [no])
      : undefined;
  if (!row) {
    throw new AppError('E_NOT_FOUND', byId ? `文献不存在：id=${byId}` : `文献不存在：no=${no}`, {
      field: byId ? 'workId' : 'no',
      value: byId || no,
    });
  }
  return row;
}

/**
 * 改一条引用。
 * 可改：role / state / roleNote / reuse / gap / readStatus / priority / sortNo。
 * 不可改 work_id —— 挂错了就删了重挂（换一条文献是「换对象」，不是「改属性」）。
 */
export function patchItem(id, body = {}) {
  const row = requireItemRow(id);
  requireRole(body.role);
  requireState(body.state);
  requireReadStatus(body.readStatus);
  const fields = [];
  const params = [];
  const set = (col, v) => {
    fields.push(`${col} = ?`);
    params.push(v);
  };
  if (body.role !== undefined) set('role', body.role);
  if (body.state !== undefined) set('state', body.state);
  if (body.roleNote !== undefined) set('role_note', String(body.roleNote));
  if (body.reuse !== undefined) set('reuse', String(body.reuse));
  if (body.gap !== undefined) set('gap', String(body.gap));
  if (body.readStatus !== undefined) set('read_status', body.readStatus);
  if (body.priority !== undefined) set('priority', Number(body.priority) || 0);
  if (body.sortNo !== undefined) set('sort_no', Number(body.sortNo) || 0);
  if (!fields.length) return mapItem(get(`${ITEM_SELECT} WHERE pi.id = ?`, [id]));
  fields.push('updated_at = ?');
  params.push(Date.now());
  params.push(row.id);
  run(`UPDATE paper_items SET ${fields.join(', ')} WHERE id = ?`, params);
  run('UPDATE paper_projects SET updated_at = ? WHERE id = ?', [Date.now(), row.project_id]);
  return mapItem(get(`${ITEM_SELECT} WHERE pi.id = ?`, [id]));
}

/** 从分组里摘掉一条引用（不动 works / assets；PDF 仍留在文献库） */
export function deleteItem(id) {
  const row = requireItemRow(id);
  run('DELETE FROM paper_items WHERE id = ?', [row.id]);
  run('UPDATE paper_projects SET updated_at = ? WHERE id = ?', [Date.now(), row.project_id]);
  return { id: row.id, projectId: row.project_id, workId: row.work_id };
}

/**
 * 规范化 docs 入参 → 数组。
 * 接受数组或 JSON 文本；每条只留 label/path/note，path 必填（没有路径的「文档」等于没有）。
 */
function normalizeDocs(input) {
  if (input === undefined || input === null || input === '') return [];
  let arr = input;
  if (typeof arr === 'string') {
    try {
      arr = JSON.parse(arr);
    } catch {
      throw new AppError('E_BAD_REQUEST', 'docs 不是合法的 JSON 数组', { field: 'docs' });
    }
  }
  if (!Array.isArray(arr)) throw new AppError('E_BAD_REQUEST', 'docs 必须是数组', { field: 'docs' });
  return arr.map((d, i) => {
    if (!d || typeof d !== 'object') {
      throw new AppError('E_BAD_REQUEST', `docs[${i}] 必须是对象`, { field: 'docs', index: i });
    }
    const path = String(d.path || '').trim();
    if (!path) throw new AppError('E_BAD_REQUEST', `docs[${i}].path 不能为空`, { field: 'docs', index: i });
    return { label: String(d.label || '').trim(), path, note: String(d.note || '').trim() };
  });
}

/** 取主张行，找不到就 404 */
function requireClaimRow(id) {
  const row = get('SELECT * FROM paper_claims WHERE id = ?', [Number(id)]);
  if (!row) throw new AppError('E_NOT_FOUND', `主张不存在：${id}`, { id });
  return row;
}

function requireClaimStatus(status) {
  if (status !== undefined && !CLAIM_STATUS_KEYS.includes(status)) {
    throw new AppError('E_BAD_REQUEST', `status 必须是 ${CLAIM_STATUS_KEYS.join(' / ')} 之一`, {
      field: 'status',
      value: status,
    });
  }
}

function requireClaimRelation(relation) {
  if (relation !== undefined && !CLAIM_RELATION_KEYS.includes(relation)) {
    throw new AppError('E_BAD_REQUEST', `relation 必须是 ${CLAIM_RELATION_KEYS.join(' / ')} 之一`, {
      field: 'relation',
      value: relation,
    });
  }
}

/**
 * 新建一条主张（v13）。
 * @param {string} projectKey
 * @param {{title:string, detail?:string, method?:string, status?:string, evidence?:string,
 *          expRefs?:string[], docRef?:string, sortNo?:number}} input
 */
export function createClaim(projectKey, input = {}) {
  const project = requireProjectRow(projectKey);
  const title = String(input.title || '').trim();
  if (!title) throw new AppError('E_BAD_REQUEST', '缺少必填字段 title', { field: 'title' });
  requireClaimStatus(input.status);
  const now = Date.now();
  const seq = get('SELECT coalesce(max(sort_no), 0) AS m FROM paper_claims WHERE project_id = ?', [project.id]).m || 0;
  const id = run(
    `INSERT INTO paper_claims(project_id, title, detail, method, status, evidence, exp_refs, doc_ref,
                              sort_no, created_at, updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    [
      project.id,
      title,
      String(input.detail || ''),
      String(input.method || ''),
      input.status || 'planned',
      String(input.evidence || ''),
      JSON.stringify(Array.isArray(input.expRefs) ? input.expRefs.map(String) : parseJsonArray(input.expRefs)),
      String(input.docRef || ''),
      Number.isFinite(Number(input.sortNo)) ? Number(input.sortNo) : Number(seq) + 1,
      now,
      now,
    ],
  ).lastInsertRowid;
  run('UPDATE paper_projects SET updated_at = ? WHERE id = ?', [now, project.id]);
  return listClaimsById(project.id).find((c) => c.id === Number(id));
}

/** 改一条主张。可改 title/detail/method/status/evidence/expRefs/docRef/sortNo。 */
export function patchClaim(id, body = {}) {
  const row = requireClaimRow(id);
  requireClaimStatus(body.status);
  const fields = [];
  const params = [];
  const set = (col, v) => {
    fields.push(`${col} = ?`);
    params.push(v);
  };
  if (body.title !== undefined) {
    const t = String(body.title).trim();
    if (!t) throw new AppError('E_BAD_REQUEST', 'title 不能为空', { field: 'title' });
    set('title', t);
  }
  if (body.detail !== undefined) set('detail', String(body.detail));
  if (body.method !== undefined) set('method', String(body.method));
  if (body.status !== undefined) set('status', body.status);
  if (body.evidence !== undefined) set('evidence', String(body.evidence));
  if (body.expRefs !== undefined) {
    set('exp_refs', JSON.stringify(Array.isArray(body.expRefs) ? body.expRefs.map(String) : parseJsonArray(body.expRefs)));
  }
  if (body.docRef !== undefined) set('doc_ref', String(body.docRef));
  if (body.sortNo !== undefined) set('sort_no', Number(body.sortNo) || 0);
  if (!fields.length) return listClaimsById(row.project_id).find((c) => c.id === row.id);
  fields.push('updated_at = ?');
  params.push(Date.now());
  params.push(row.id);
  run(`UPDATE paper_claims SET ${fields.join(', ')} WHERE id = ?`, params);
  run('UPDATE paper_projects SET updated_at = ? WHERE id = ?', [Date.now(), row.project_id]);
  return listClaimsById(row.project_id).find((c) => c.id === row.id);
}

/** 删主张（连它的链接；不动 paper_items） */
export function deleteClaim(id) {
  const row = requireClaimRow(id);
  return tx(() => {
    const n = run('DELETE FROM paper_claim_links WHERE claim_id = ?', [row.id]).changes;
    run('DELETE FROM paper_claims WHERE id = ?', [row.id]);
    run('UPDATE paper_projects SET updated_at = ? WHERE id = ?', [Date.now(), row.project_id]);
    return { id: row.id, projectId: row.project_id, deletedLinks: n };
  });
}

/**
 * 把一条文献引用挂到一条主张上（v13）。
 * @param {number|string} claimId
 * @param {{itemId?:number, no?:string, relation?:string, note?:string}} input
 */
export function linkClaim(claimId, input = {}) {
  const claim = requireClaimRow(claimId);
  requireClaimRelation(input.relation);
  const itemId = Number.isFinite(Number(input.itemId)) && Number(input.itemId) > 0 ? Number(input.itemId) : null;
  const no = input.no == null ? '' : String(input.no).trim();
  const item = itemId
    ? get('SELECT id, project_id, work_id FROM paper_items WHERE id = ?', [itemId])
    : no
      ? get(
          `SELECT pi.id, pi.project_id, pi.work_id FROM paper_items pi
             JOIN works w ON w.id = pi.work_id
            WHERE pi.project_id = ? AND w.no = ?`,
          [claim.project_id, no],
        )
      : undefined;
  if (!item) {
    throw new AppError('E_NOT_FOUND', itemId ? `论文库条目不存在：${itemId}` : `本分组里没有这条文献：${no}`, {
      field: itemId ? 'itemId' : 'no',
      value: itemId || no,
    });
  }
  if (Number(item.project_id) !== Number(claim.project_id)) {
    throw new AppError('E_BAD_REQUEST', '这条文献引用不在该主张所属的分组里', {
      field: 'itemId',
      value: item.id,
    });
  }
  const dup = get('SELECT id FROM paper_claim_links WHERE claim_id = ? AND item_id = ?', [claim.id, item.id]);
  if (dup) {
    throw new AppError('E_CONFLICT', '这条文献已经挂在这条主张上', { claimId: claim.id, itemId: item.id });
  }
  const id = run(
    'INSERT INTO paper_claim_links(claim_id, item_id, relation, note, created_at) VALUES(?,?,?,?,?)',
    [claim.id, item.id, input.relation || 'evidence', String(input.note || ''), Date.now()],
  ).lastInsertRowid;
  run('UPDATE paper_projects SET updated_at = ? WHERE id = ?', [Date.now(), claim.project_id]);
  return { id: Number(id), claimId: claim.id, itemId: Number(item.id), relation: input.relation || 'evidence' };
}

/** 摘掉主张上的一条文献链接（不动引用本身） */
export function unlinkClaim(claimId, itemId) {
  const claim = requireClaimRow(claimId);
  const n = run('DELETE FROM paper_claim_links WHERE claim_id = ? AND item_id = ?', [claim.id, Number(itemId)]).changes;
  if (!n) {
    throw new AppError('E_NOT_FOUND', '这条文献没有挂在当前主张上', { claimId: claim.id, itemId: Number(itemId) });
  }
  run('UPDATE paper_projects SET updated_at = ? WHERE id = ?', [Date.now(), claim.project_id]);
  return { claimId: claim.id, itemId: Number(itemId), removed: n };
}

// ───────────────────────────── 研究步骤板（v14） ─────────────────────────────

const STEP_STATUS_KEYS = STEP_STATUSES.map((s) => s.key);

function requireStepStatus(status) {
  if (status !== undefined && !STEP_STATUS_KEYS.includes(status)) {
    throw new AppError('E_BAD_REQUEST', `status 必须是 ${STEP_STATUS_KEYS.join(' / ')} 之一`, {
      field: 'status',
      value: status,
    });
  }
}

function requireStepRow(id) {
  const row = get('SELECT * FROM paper_steps WHERE id = ?', [Number(id)]);
  if (!row) throw new AppError('E_NOT_FOUND', '这一步不存在', { id: Number(id) });
  return row;
}

/** 一个分组的步骤板 */
export function listSteps(projectKey) {
  const project = requireProjectRow(projectKey);
  return { steps: listStepsById(project.id), stats: stepStatsOf(project.id) };
}

/**
 * 新建一步。seq 不给就接在最后；给 0 或负数按 1 处理。
 * @param {string} projectKey
 * @param {{title:string, detail?:string, output?:string, status?:string, note?:string, seq?:number}} input
 */
export function createStep(projectKey, input = {}) {
  const project = requireProjectRow(projectKey);
  const title = String(input.title || '').trim();
  if (!title) throw new AppError('E_BAD_REQUEST', '缺少必填字段 title', { field: 'title' });
  requireStepStatus(input.status);
  const now = Date.now();
  const maxSeq = Number(get('SELECT coalesce(max(seq), 0) AS m FROM paper_steps WHERE project_id = ?', [project.id]).m) || 0;
  const seq = Number.isFinite(Number(input.seq)) && Number(input.seq) > 0 ? Number(input.seq) : maxSeq + 1;
  const status = input.status || 'todo';
  const id = run(
    `INSERT INTO paper_steps(project_id, seq, title, detail, output, status, note, started_at, done_at,
                             created_at, updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
    [
      project.id,
      seq,
      title,
      String(input.detail || ''),
      String(input.output || ''),
      status,
      String(input.note || ''),
      status === 'doing' ? now : null,
      status === 'done' ? now : null,
      now,
      now,
    ],
  ).lastInsertRowid;
  run('UPDATE paper_projects SET updated_at = ? WHERE id = ?', [now, project.id]);
  return listStepsById(project.id).find((s) => s.id === Number(id));
}

/**
 * 改一步。可改 title/detail/output/status/note/seq。
 * 状态进出 doing/done 时自动补 started_at / done_at（只补不覆盖，便于回看第一次开工时间）。
 */
export function patchStep(id, body = {}) {
  const row = requireStepRow(id);
  requireStepStatus(body.status);
  const now = Date.now();
  const fields = [];
  const params = [];
  const set = (col, v) => {
    fields.push(`${col} = ?`);
    params.push(v);
  };
  if (body.title !== undefined) {
    const t = String(body.title).trim();
    if (!t) throw new AppError('E_BAD_REQUEST', 'title 不能为空', { field: 'title' });
    set('title', t);
  }
  if (body.detail !== undefined) set('detail', String(body.detail || ''));
  if (body.output !== undefined) set('output', String(body.output || ''));
  if (body.note !== undefined) set('note', String(body.note || ''));
  if (body.seq !== undefined && Number.isFinite(Number(body.seq)) && Number(body.seq) > 0) {
    set('seq', Number(body.seq));
  }
  if (body.status !== undefined) {
    set('status', body.status);
    if (body.status === 'doing' && !row.started_at) set('started_at', now);
    if (body.status === 'done') {
      if (!row.done_at) set('done_at', now);
      if (!row.started_at) set('started_at', now);
    }
    if (body.status === 'todo' || body.status === 'blocked') set('done_at', null);
  }
  if (!fields.length) return listStepsById(row.project_id).find((s) => s.id === row.id);
  set('updated_at', now);
  run(`UPDATE paper_steps SET ${fields.join(', ')} WHERE id = ?`, [...params, row.id]);
  run('UPDATE paper_projects SET updated_at = ? WHERE id = ?', [now, row.project_id]);
  return listStepsById(row.project_id).find((s) => s.id === row.id);
}

/** 删一步（只删步骤，不动文献与主张） */
export function deleteStep(id) {
  const row = requireStepRow(id);
  run('DELETE FROM paper_steps WHERE id = ?', [row.id]);
  run('UPDATE paper_projects SET updated_at = ? WHERE id = ?', [Date.now(), row.project_id]);
  return { id: row.id, projectId: row.project_id };
}

/**
 * 研究中心总览（v13 的总览页数据源）：每个分组一张卡。
 * 除了文献计数，还给出「有没有锚点 / 主张进度 / 文档数 / 最近活动」，用来横向比较各中心到哪一步。
 */
export function centersOverview() {
  const projects = listProjects();
  const lastItem = new Map(
    all('SELECT project_id, max(updated_at) AS t FROM paper_items GROUP BY project_id').map((r) => [
      r.project_id,
      Number(r.t) || 0,
    ]),
  );
  const lastClaim = new Map(
    all('SELECT project_id, max(updated_at) AS t FROM paper_claims GROUP BY project_id').map((r) => [
      r.project_id,
      Number(r.t) || 0,
    ]),
  );
  const lastStep = new Map(
    all('SELECT project_id, max(updated_at) AS t FROM paper_steps GROUP BY project_id').map((r) => [
      r.project_id,
      Number(r.t) || 0,
    ]),
  );
  const items = projects.map((p) => ({
    ...p,
    hasCenter: Boolean(p.center.systemPath || p.center.paper),
    stepStats: stepStatsOf(p.id),
    lastActivityAt: Math.max(
      Number(p.updatedAt) || 0,
      lastItem.get(p.id) || 0,
      lastClaim.get(p.id) || 0,
      lastStep.get(p.id) || 0,
    ),
  }));
  return {
    items,
    total: {
      centers: items.length,
      withAnchor: items.filter((p) => p.hasCenter).length,
      claims: items.reduce((s, p) => s + p.claimCounts.total, 0),
      supported: items.reduce((s, p) => s + p.claimCounts.supported, 0),
      docs: items.reduce((s, p) => s + p.docs.length, 0),
      steps: items.reduce((s, p) => s + p.stepStats.total, 0),
      stepsDone: items.reduce((s, p) => s + p.stepStats.done, 0),
    },
  };
}

/**
 * 总览：分组 + 全库口径的「共用」证据。
 * sharedWorks 是这套设计的验收指标 —— 被 ≥2 个分组引用的文献数，它们共用同一个 PDF 文件；
 * 因为引用关系不复制实体，这个数涨多少都不会多出一个文件。
 */
export function papersOverview() {
  const projects = listProjects();
  const live = get(
    `SELECT count(*) AS items,
            count(DISTINCT pi.work_id) AS works,
            sum(CASE WHEN a.file_state = 'present' THEN 1 ELSE 0 END) AS with_pdf
       FROM paper_items pi
       JOIN works w ON w.id = pi.work_id
       LEFT JOIN assets a ON a.work_id = w.id AND a.kind = 'pdf'
      WHERE pi.state <> 'dropped'`,
  ) || { items: 0, works: 0, with_pdf: 0 };
  const shared = get(
    `SELECT count(*) AS n FROM (
       SELECT pi.work_id FROM paper_items pi WHERE pi.state <> 'dropped'
        GROUP BY pi.work_id HAVING count(DISTINCT pi.project_id) > 1)`,
  );
  return {
    projects,
    total: {
      projects: projects.length,
      items: Number(live.items) || 0,
      works: Number(live.works) || 0,
      withPdf: Number(live.with_pdf) || 0,
      sharedWorks: Number(shared && shared.n) || 0,
    },
  };
}
