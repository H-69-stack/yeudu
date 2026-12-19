/**
 * 总览页逻辑（多文献库）：库切换 / 专题 / 搜索 / 类型 / 下载状态 / 分页 / 下载按钮 / job 进度轮询。
 * 约束（§5）：不计算业务状态——进度、状态文案都来自服务端返回的 job 字段。
 * 多库口径（见 server/libraries.js）：
 *   · URL 用 ?lib=<key>（默认库不写参数，全库写 lib=all）；
 *   · 编号一律用全局唯一的 no（"4.13" / "ML-1.1"），展示用 displayNo（"1.1"）；
 *   · 单库模式不显示「文献库」列省宽度，全库模式才显示。
 */
import { api, qs } from './api.js';
import { el, debounce, toast, downloadStatusView, openModal, closeModal, bindModalLightDismiss } from './ui.js';
import { semanticScholarUrl } from './refs.js';
import {
  loadLibraries,
  parseLibParam,
  libUrlValue,
  libLabel,
  libBadge,
  syncLibLinks,
  scopeSummary,
  withLib,
  ALL_KEY,
} from './libraries.js';

const $ = (id) => document.getElementById(id);
const ACTIVE = new Set(['queued', 'resolving', 'downloading', 'verifying']);
const PAGE_SIZES = [50, 100, 200];
const SORTS = ['no', 'year', 'title', 'updated'];
const DEFAULT_LEAD =
  '聚焦 agent 工作流（agentic workflow）方向：工作流思想源流与流程编排、多智能体协作、工作流自动生成与优化，' +
  '推理 / 工具 / 检索 / 软件工程 / 计算机使用 / 具身等各子方向工作流、训练与评测、协议与基础设施，直至 2026 年前沿。' +
  'arXiv 条目由系统自动下载；仅有 DOI、需机构订阅的条目走浏览器直传。';

const state = {
  libs: null,
  lib: 'agentwf',
  q: '',
  sectionNo: '',
  pick: '', // '' | 'top'（精选 10 篇）| 'latest'（最新 10 篇）
  type: '',
  hasPdf: '',
  yearFrom: '',
  meta: '', // '' | 'missingIntro' | 'missingId'
  sort: 'no',
  order: 'asc',
  page: 1,
  pageSize: 50,
  total: 0,
  items: [],
  sections: [],
  stats: null,
  loading: false,
  error: null,
};

// 文献类型徽章配色（沿用静态清单：期刊青 / 会议蓝 / 专著褐 / 预印本橙 / 非同行评审红）
const TYPE_BADGE = { 期刊: 'b-j', 会议: 'b-c', 专著: 'b-b', 预印本: 'b-p', 非同行评审: 'b-n' };
let pollTimer = null;
let loadSeq = 0;

/* ── URL 状态（lib,q,sectionNo,type,hasPdf,sort,order,page,pageSize）────── */

function readUrl() {
  const u = new URL(location.href);
  state.lib = parseLibParam(u.searchParams.get('lib'), state.libs);
  state.q = (u.searchParams.get('q') || '').trim();
  state.sectionNo = u.searchParams.get('sectionNo') || '';
  const pick = u.searchParams.get('pick');
  state.pick = pick === 'top' || pick === 'latest' ? pick : '';
  const type = u.searchParams.get('type') || '';
  state.type = type;
  const hasPdf = u.searchParams.get('hasPdf');
  state.hasPdf = hasPdf === '1' || hasPdf === '0' ? hasPdf : '';
  const yf = u.searchParams.get('yearFrom');
  state.yearFrom = yf && /^\d{4}$/.test(yf) ? yf : '';
  const meta = u.searchParams.get('meta');
  state.meta = meta === 'missingIntro' || meta === 'missingId' ? meta : '';
  const sort = u.searchParams.get('sort');
  state.sort = SORTS.includes(sort) ? sort : 'no';
  state.order = u.searchParams.get('order') === 'desc' ? 'desc' : 'asc';
  const page = Number(u.searchParams.get('page'));
  state.page = Number.isFinite(page) && page >= 1 ? Math.floor(page) : 1;
  const pageSize = Number(u.searchParams.get('pageSize'));
  state.pageSize = PAGE_SIZES.includes(pageSize) ? pageSize : 50;
}

/** 写回 URL；默认 replace（搜索防抖不刷历史），离散操作用 push 让浏览器后退可用 */
function writeUrl({ push = false } = {}) {
  const u = new URL(location.href);
  const entries = {
    lib: libUrlValue(state.lib, state.libs),
    q: state.q,
    sectionNo: state.sectionNo,
    pick: state.pick,
    type: state.type,
    hasPdf: state.hasPdf,
    yearFrom: state.yearFrom,
    meta: state.meta,
    sort: state.sort,
    order: state.order,
    page: state.page,
    pageSize: state.pageSize,
  };
  const defaults = { sort: 'no', order: 'asc', page: '1', pageSize: '50' };
  for (const [k, v] of Object.entries(entries)) {
    const isDefault =
      v === '' || v === undefined || v === null || (defaults[k] !== undefined && String(v) === defaults[k]);
    if (isDefault) u.searchParams.delete(k);
    else u.searchParams.set(k, String(v));
  }
  const next = `${u.pathname}${u.search}${u.hash}`;
  if (push) history.pushState(null, '', next);
  else history.replaceState(null, '', next);
}

/* ── Hero / 统计卡 / 库 chips ─────────────────────────────────────── */

function renderHero() {
  const libs = state.libs;
  const isAll = state.lib === ALL_KEY;
  const isDefault = state.lib === libs.default;
  const info = libs.byKey.get(state.lib);
  let title;
  if (isAll) title = '全部文献库';
  else if (isDefault) title = 'Agent 工作流文献清单';
  else title = `${libLabel(state.lib, libs)} 文献清单`;

  let lead;
  if (isAll) {
    lead =
      `${libs.items.length} 个库、${libs.total.works} 条文献，统一检索与本地 PDF 管理。` +
      '每库保留原有专题与库内编号，跨库搜索、类型筛选、下载与浏览器直传在同一张表里完成。';
  } else if (isDefault) {
    lead = DEFAULT_LEAD;
  } else if (info) {
    lead =
      `${info.description || `${info.label}文献清单`}。数据来源：${info.csvRel || '（未登记 CSV）'}` +
      `${info.csvExists ? '' : '（文件缺失，请检查路径）'}。库内 ${info.works} 条，已下载 PDF ${info.withPdf} 条。`;
  } else {
    lead = '';
  }
  $('heroTitle').textContent = title;
  $('heroLead').textContent = lead;
  document.title = `${title} · 文献工作台`;
}

function renderStatChips() {
  const box = $('statChips');
  box.textContent = '';
  const libs = state.libs;
  const mk = (key, label, works, withPdf) =>
    el(
      'button',
      {
        class: `lib-chip${state.lib === key ? ' active' : ''}`,
        type: 'button',
        'aria-pressed': state.lib === key ? 'true' : 'false',
        title: key === ALL_KEY ? '跨全部文献库检索' : `只看「${label}」`,
        onclick: () => switchLibrary(key),
      },
      [
        key === ALL_KEY
          ? el('span', { class: 'lib-badge lib-badge-all', text: 'ALL' })
          : libBadge(key, libs),
        el('span', { class: 'lib-chip-name', text: label }),
        el('span', { class: 'lib-chip-count', text: String(works) }),
        el('span', { class: 'lib-chip-pdf', text: `PDF ${withPdf}` }),
      ],
    );
  box.append(mk(ALL_KEY, '全部文献', libs.total.works, libs.total.withPdf));
  for (const it of libs.items) box.append(mk(it.key, it.label, it.works, it.withPdf));
}

function renderLibSwitch() {
  const box = $('libSwitch');
  box.textContent = '';
  const libs = state.libs;
  $('libTotal').textContent = String(libs.total.works);
  const mk = (key, label, works, info = null) => {
    const syncTip = info && info.needsSync ? `（CSV 有变更：${info.csvDiff > 0 ? `+${info.csvDiff}` : info.csvDiff}）` : '';
    return el(
      'button',
      {
        class: `lib-item${state.lib === key ? ' active' : ''}`,
        type: 'button',
        'aria-pressed': state.lib === key ? 'true' : 'false',
        title: `${label} · ${works} 条${key === ALL_KEY ? '（跨库）' : ''}${syncTip}`,
        onclick: () => switchLibrary(key),
      },
      [
        key === ALL_KEY
          ? el('span', { class: 'lib-badge lib-badge-all', text: 'ALL' })
          : libBadge(key, libs),
        el('span', { class: 'lib-item-name', text: label }),
        info && info.needsSync
          ? el('span', {
              class: 'lib-sync-dot',
              text: info.csvDiff > 0 ? `+${info.csvDiff}` : 'Δ',
              title: `CSV ${info.csvRows} 行 / 库内 ${works} 条，建议到设置页同步`,
            })
          : null,
        el('span', { class: 'lib-count', text: String(works) }),
      ],
    );
  };
  box.append(mk(ALL_KEY, '全部文献', libs.total.works));

  const groups = Array.isArray(libs.groups) && libs.groups.length ? libs.groups : [];
  if (groups.length) {
    for (const g of groups) {
      const members = libs.items.filter((it) => it.group === g.key);
      if (!members.length) continue;
      box.append(el('div', { class: 'lib-group-label', text: g.label }));
      for (const it of members) box.append(mk(it.key, it.label, it.works, it));
    }
    const grouped = new Set(groups.map((g) => g.key));
    const rest = libs.items.filter((it) => !grouped.has(it.group));
    if (rest.length) {
      box.append(el('div', { class: 'lib-group-label', text: '其他' }));
      for (const it of rest) box.append(mk(it.key, it.label, it.works, it));
    }
  } else {
    for (const it of libs.items) box.append(mk(it.key, it.label, it.works, it));
  }

  // CSV 未同步提示条
  const syncNote = $('syncNote');
  if (syncNote) {
    const unsynced = libs.items.filter((it) => it.needsSync);
    if (unsynced.length) {
      syncNote.textContent = '';
      syncNote.append(
        el('span', {
          text: `检测到 ${unsynced.length} 个库的 CSV 与数据库行数不一致：${unsynced
            .map((it) => `${it.short}（CSV ${it.csvRows} / 库 ${it.works}）`)
            .join('、')}`,
        }),
        el('a', { class: 'small btn', href: 'settings.html#libraries', text: '去设置页同步' }),
      );
      syncNote.hidden = false;
    } else {
      syncNote.hidden = true;
    }
  }

  syncLibLinks(state.lib, libs);
  const chip = $('chipHasPdf');
  chip.hidden = state.lib !== ALL_KEY;
  chip.classList.toggle('active', state.hasPdf === '1');
  chip.setAttribute('aria-pressed', state.hasPdf === '1' ? 'true' : 'false');
}

/* ── 专题列表（单库平铺 / 全库按库分组折叠）────────────────────────── */

/** 专题名去掉开头的段号（段号单独占一列，避免「1 1 工作流…」重复） */
function cleanSectionName(text) {
  const raw = String(text || '').trim();
  const cleaned = raw.replace(/^\d+(?:\.\d+)?\s*[、.．]?\s*/, '').trim();
  return cleaned || raw || '未分专题';
}

function sectionItem(libKey, name, sectionNo, count) {
  const value = sectionNo === undefined || sectionNo === null ? '' : String(sectionNo);
  const active = state.lib === libKey && String(state.sectionNo) === value;
  return el(
    'button',
    {
      class: `section-item${active ? ' active' : ''}`,
      type: 'button',
      'aria-pressed': active ? 'true' : 'false',
      title: `${libLabel(libKey, state.libs)} · ${name || '全部专题'}（${count} 条）`,
      onclick: () => applySection(libKey, value),
    },
    [
      value === '' ? null : el('span', { class: 'sec-no', text: value }),
      el('span', { class: 'sec-name', text: name || '全部专题' }),
      el('span', { class: 'count', text: String(count) }),
    ],
  );
}

/** 专题下的两个快捷视图：「精选 10 篇」「最新 10 篇」 */
function pickItem(sectionNo, kind, label, hint) {
  const active = state.pick === kind && String(state.sectionNo) === String(sectionNo);
  return el(
    'button',
    {
      class: `section-sub${active ? ' active' : ''}`,
      type: 'button',
      'aria-pressed': active ? 'true' : 'false',
      title: hint,
      onclick: () => applyPick(kind),
    },
    [el('span', { class: 'sub-mark', text: kind === 'top' ? '★' : '↑' }), el('span', { class: 'sub-name', text: label })],
  );
}

function renderSections() {
  const box = $('sections');
  box.textContent = '';
  const libs = state.libs;
  $('sectionCount').textContent = String(state.sections.length);

  if (!state.sections.length) {
    box.append(
      el('div', {
        class: 'hint side-empty',
        text: state.lib === ALL_KEY ? '还没有任何专题：先到设置页导入文献库' : '该库还没有导入专题',
      }),
    );
    return;
  }

  if (state.lib !== ALL_KEY) {
    const total = state.sections.reduce((a, b) => a + b.count, 0);
    box.append(sectionItem(state.lib, '全部专题', '', total));
    for (const s of state.sections) {
      const isActive = String(state.sectionNo) === String(s.sectionNo);
      box.append(sectionItem(state.lib, cleanSectionName(s.section), s.sectionNo, s.count));
      // 只在当前展开的专题下挂两个快捷视图，避免 20+ 个专题各挂两行把侧栏撑爆
      if (isActive) {
        box.append(pickItem(s.sectionNo, 'top', '精选 10 篇', '按 Crossref 被引次数 + 权威类型 + 可读性加权，挑出该专题最值得先读的 10 篇'));
        box.append(pickItem(s.sectionNo, 'latest', '最新 10 篇', '按发表年份倒序（同年按库内顺序），看该专题最近在做什么'));
      }
    }
    return;
  }

  // 全库：按库分组，用 <details> 折叠；组头带库短标签与条数
  const groups = new Map();
  for (const s of state.sections) {
    const key = s.libraryKey || 'agentwf';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  const order = [...libs.items.map((i) => i.key), ...[...groups.keys()].filter((k) => !libs.byKey.has(k))];
  for (const key of order) {
    const list = groups.get(key);
    if (!list || !list.length) continue;
    const count = list.reduce((a, b) => a + b.count, 0);
    const det = el('details', { class: 'sec-group', open: '' }, [
      el('summary', {}, [
        libBadge(key, libs),
        el('span', { class: 'sec-group-name', text: libLabel(key, libs) }),
        el('span', { class: 'lib-count', text: String(count) }),
      ]),
      ...list.map((s) => sectionItem(key, cleanSectionName(s.section), s.sectionNo, s.count)),
    ]);
    box.append(det);
  }
}

/* ── 数据加载 ────────────────────────────────────────────────────── */

async function loadSections() {
  try {
    const out = await api.get(`/api/sections${qs({ library: state.lib })}`);
    const raw = Array.isArray(out) ? out : out && Array.isArray(out.items) ? out.items : [];
    state.sections = raw.map((s) => ({
      libraryKey: s.libraryKey || (state.lib === ALL_KEY ? 'agentwf' : state.lib),
      sectionNo: s.sectionNo,
      section: s.section || '',
      count: Number(s.count || 0),
    }));
  } catch (e) {
    state.sections = [];
    toast(`专题加载失败：${e.message}`, 'err', 4200);
  }
  renderSections();
}

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

async function loadStats() {
  try {
    const s = await api.get(`/api/stats${qs({ library: state.lib })}`);
    state.stats = s;
    $('statTotal').textContent = String(num(s.works, state.lib === ALL_KEY ? state.libs.total.works : 0));
    $('statPdf').textContent = String(num(s.withPdf, 0));
    $('statManual').textContent = String(num(s.needsManual, 0));
    $('statSeg').textContent = String(num(s.segments, 0));
    $('statSections').textContent = String(num(s.sections, state.sections.length));
    $('statLine').textContent = scopeSummary(state.libs, state.lib, s);
    renderTypeOptions(s.types);
  } catch (e) {
    $('statLine').textContent = `统计加载失败：${e.message}`;
    toast(`统计加载失败：${e.message}`, 'err', 4200);
    renderTypeOptions(null);
  }
}

function normalizeTypes(types) {
  const list = Array.isArray(types) ? types : [];
  const map = new Map();
  for (const t of list) {
    const value = typeof t === 'string' ? t : String((t && t.value) || '').trim();
    if (!value) continue; // 空类型不能作为筛选项（'' = 不筛选）
    const count = typeof t === 'string' ? 0 : Number((t && t.count) || 0);
    map.set(value, (map.get(value) || 0) + count);
  }
  return [...map.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value, 'zh-Hans-CN'));
}

function renderTypeOptions(types) {
  const sel = $('type');
  const prev = state.type;
  const opts = normalizeTypes(types);
  sel.textContent = '';
  sel.append(el('option', { value: '', text: '全部类型' }));
  for (const t of opts) sel.append(el('option', { value: t.value, text: `${t.value}（${t.count}）` }));
  // 保留当前选中值；类型在当前范围已不存在时回落到「全部类型」
  if (prev && !opts.some((t) => t.value === prev)) {
    state.type = '';
    writeUrl();
    toast(`类型「${prev}」在当前范围已不存在，已回落到全部类型`, 'warn', 3600);
  }
  sel.value = state.type;
}

async function loadWorks() {
  const seq = ++loadSeq;
  state.loading = true;
  state.error = null;
  renderSkeleton();
  const query = qs({
    q: state.q,
    library: state.lib,
    sectionNo: state.sectionNo,
    pick: state.pick,
    type: state.pick ? '' : state.type,
    hasPdf: state.pick ? '' : state.hasPdf,
    yearFrom: state.pick ? '' : state.yearFrom,
    missingIntro: !state.pick && state.meta === 'missingIntro' ? '1' : '',
    missingId: !state.pick && state.meta === 'missingId' ? '1' : '',
    sort: state.sort,
    order: state.order,
    page: state.page,
    pageSize: state.pick ? 10 : state.pageSize,
  });
  try {
    const out = await api.get(`/api/works${query}`);
    if (seq !== loadSeq) return; // 快速连点时丢弃过期响应，避免旧结果盖新结果
    state.total = num(out && out.total, 0);
    state.items = out && Array.isArray(out.items) ? out.items : [];
    state.loading = false;
    renderRows();
  } catch (e) {
    if (seq !== loadSeq) return;
    state.total = 0;
    state.items = [];
    state.loading = false;
    state.error = e;
    renderRows();
    toast(`列表加载失败：${e.message}${e.code ? `（${e.code}）` : ''}`, 'err', 4600);
  }
}

/* ── 渲染：骨架 / 空状态 / 行 ────────────────────────────────────── */

function renderSkeleton() {
  const tbody = $('rows');
  tbody.textContent = '';
  $('empty').hidden = true;
  const cols = state.lib === ALL_KEY ? 8 : 7;
  const widths = [40, 30, 78, 26, 40, 52, 40, 40];
  for (let r = 0; r < 4; r += 1) {
    const tr = el('tr', { class: 'skel-row' });
    for (let c = 0; c < cols; c += 1) {
      tr.append(el('td', {}, [el('div', { class: 'skeleton', style: `width:${widths[c % widths.length]}%` })]));
    }
    tbody.append(tr);
  }
  $('pageInfo').textContent = '加载中…';
  $('totalLine').textContent = '';
}

function clearFilters() {
  state.q = '';
  state.type = '';
  state.sectionNo = '';
  state.pick = '';
  state.hasPdf = '';
  state.yearFrom = '';
  state.meta = '';
  state.page = 1;
  $('q').value = '';
  $('type').value = '';
  $('pdfFilter').value = '';
  $('yearFilter').value = '';
  $('metaFilter').value = '';
  $('chipHasPdf').classList.remove('active');
  writeUrl({ push: true });
  renderLibSwitch();
  loadWorks();
}

function renderEmpty() {
  const box = $('empty');
  box.textContent = '';
  if (state.error) {
    box.append(el('div', { class: 'empty-title', text: '加载失败' }));
    box.append(
      el('div', {
        class: 'hint',
        text: `${state.error.message}${state.error.code ? `（${state.error.code}）` : ''}`,
      }),
    );
    box.append(
      el('div', { class: 'row empty-actions' }, [
        el('button', { class: 'small primary', type: 'button', text: '重试', onclick: () => loadWorks() }),
      ]),
    );
    return;
  }
  const filtered = !!(state.q || state.sectionNo || state.type || state.hasPdf || state.yearFrom || state.meta);
  const imported = state.stats ? num(state.stats.works, 0) : -1;
  if (!filtered && imported === 0) {
    box.append(
      el('div', {
        class: 'empty-title',
        text: state.lib === ALL_KEY ? '全部文献库都还没有导入文献' : `「${libLabel(state.lib, state.libs)}」还没有导入文献`,
      }),
    );
    box.append(el('div', { class: 'hint', text: '到设置页的「文献库与导入」里先预览变更、再导入即可。' }));
    box.append(
      el('div', { class: 'row empty-actions' }, [
        el('a', { class: 'small btn primary', href: 'settings.html#libraries', text: '去设置页导入' }),
      ]),
    );
    return;
  }
  box.append(el('div', { class: 'empty-title', text: '当前筛选没有匹配条目' }));
  box.append(el('div', { class: 'hint', text: '换个关键词，或清除筛选后再看。' }));
  box.append(
    el('div', { class: 'row empty-actions' }, [
      el('button', { class: 'small', type: 'button', text: '清除筛选', onclick: clearFilters }),
    ]),
  );
}

function renderRows() {
  const tbody = $('rows');
  tbody.textContent = '';
  const isAll = state.lib === ALL_KEY;
  $('thLib').hidden = !isAll;
  if (state.loading) return; // 骨架已画好

  const pages = Math.max(1, Math.ceil(state.total / state.pageSize));
  // URL 里的页码越界（换库、换筛选后常见）：收敛到最后一页再来一次
  if (state.total > 0 && state.page > pages) {
    state.page = pages;
    writeUrl();
    loadWorks();
    return;
  }

  if (!state.items.length) {
    $('empty').hidden = false;
    renderEmpty();
  } else {
    $('empty').hidden = true;
    state.items.forEach((item, i) => tbody.append(buildRow(item, isAll, state.pick ? i + 1 : 0)));
  }
  renderPickNote();
  if (state.pick) {
    $('totalLine').textContent = `本组 ${state.items.length} 条 · 专题共 ${state.total} 条`;
    $('pageInfo').textContent = state.pick === 'top' ? '精选视图（按综合分）' : '最新视图（按年份）';
    $('prev').disabled = true;
    $('next').disabled = true;
    return;
  }
  $('totalLine').textContent = state.total
    ? `共 ${state.total} 条 · 每页 ${state.pageSize} 条`
    : '';
  $('pageInfo').textContent = `第 ${state.page} / ${pages} 页 · 共 ${state.total} 条`;
  $('prev').disabled = state.page <= 1;
  $('next').disabled = state.page >= pages;
}

/** 全局 no → 所属库 key（后端未回传 libraryKey 时的兜底：按前缀最长匹配） */
function libKeyOf(item) {
  if (item.libraryKey) return item.libraryKey;
  const no = String(item.no || '');
  let hit = state.libs.default;
  let len = 0;
  for (const it of state.libs.items) {
    if (it.prefix && no.startsWith(it.prefix) && it.prefix.length > len) {
      hit = it.key;
      len = it.prefix.length;
    }
  }
  return hit;
}

function displayNoOf(item, libKey) {
  if (item.displayNo) return String(item.displayNo);
  const def = state.libs.byKey.get(libKey);
  const no = String(item.no || '');
  if (def && def.prefix && no.startsWith(def.prefix)) return no.slice(def.prefix.length);
  return no;
}

function typeBadge(type) {
  const text = String(type || '').trim();
  if (!text) return el('span', { class: 'hint', text: '—' });
  let cls = TYPE_BADGE[text];
  if (!cls) {
    // 类型取值很杂（"预印本/技术报告"、"经典"、"顶会"、"奠基"、"综述"…）：按关键字归色，其余走中性
    if (/预印本|技术报告|techreport|preprint/i.test(text)) cls = 'b-p';
    else if (/会议|顶会|conference|workshop/i.test(text)) cls = 'b-c';
    else if (/期刊|journal/i.test(text)) cls = 'b-j';
    else if (/专著|图书|book/i.test(text)) cls = 'b-b';
    else if (/综述|survey|review/i.test(text)) cls = 'b-s';
    else cls = 'b-x';
  }
  return el('span', { class: `badge badge-type ${cls}`, text, title: text });
}

/** 核验状态徽章：按关键字上色（已核验=绿 / 无 DOI=灰 / 待核验=黄 / 异常=红）。列表中只显示短语，括号补充放 title，避免被标题列截断。 */
function verifyBadge(status) {
  const text = String(status || '').trim();
  if (!text) return null;
  let cls = 'v-idle';
  if (/已核验|已确认|已验证|已核实|通过/.test(text)) cls = 'v-ok';
  else if (/无\s*DOI|无doi|缺\s*DOI|无链接/i.test(text)) cls = 'v-idle';
  else if (/待核验|待确认|存疑|待查|不完整/.test(text)) cls = 'v-warn';
  else if (/错误|失败|不通过|异常/.test(text)) cls = 'v-err';
  const short = text.replace(/\s*[（(][^（）()]*[）)]\s*/g, '').trim() || text;
  return el('span', { class: `verify-badge ${cls}`, text: short, title: `核验状态：${text}` });
}

function metaLine(item) {
  return [item.authors || '—', item.venue || '', item.arxivId ? `arXiv:${item.arxivId}` : '']
    .filter(Boolean)
    .join(' · ');
}

/** 精选/最新视图里的「排序证据」：被引次数、类型与本地是否已有 PDF，让用户知道为什么它排在这 */
function pickEvidence(item) {
  if (!state.pick) return null;
  const c = item.citations;
  const bits = [c == null ? '被引未抓取' : `被引 ${c}`, item.type || '类型未标', item.fileState === 'present' ? '有 PDF' : '无 PDF'];
  return el('div', { class: 'meta pick-evidence', text: bits.join(' · ') });
}

function buildRow(item, isAll, rank) {
  const st = downloadStatusView(item);
  const libKey = libKeyOf(item);
  const displayNo = displayNoOf(item, libKey);
  const detailHref = withLib(`work.html?no=${encodeURIComponent(item.no)}`, libKey, state.libs);
  const readerHref = `reader.html?no=${encodeURIComponent(item.no)}`;

  const noCell = el('td', { class: 'no' }, [
    rank ? el('span', { class: 'rank', text: String(rank), title: `第 ${rank} 位` }) : null,
    el('a', { href: detailHref, text: displayNo, title: `全局编号 ${item.no}（点击看详情）` }),
  ]);

  const titleCell = el('td', { class: 'title' }, [
    el('a', { class: 't', href: detailHref, text: item.title || '(无标题)' }),
    item.titleZh ? el('div', { class: 'title-zh', text: item.titleZh, title: item.titleZh }) : null,
    el('div', { class: 'meta', text: metaLine(item) }),
    pickEvidence(item),
  ]);

  const typeCell = el('td', { class: 'type' }, [
    typeBadge(item.type),
    item.verifyStatus ? el('div', { class: 'verify-line' }, [verifyBadge(item.verifyStatus)]) : null,
  ]);

  const sectionName = cleanSectionName(item.section);
  const sectionCell = el('td', { class: 'hint section-cell', title: item.section || '' }, [
    el('span', { class: 'section-inner' }, [
      isAll ? libBadge(libKey, state.libs) : null,
      el('span', { class: 'sec-text', text: sectionName }),
    ]),
  ]);

  const actions = el('div', { class: 'row' }, [
    el('a', { class: 'btn small', href: detailHref, text: '详情' }),
    item.fileState === 'present' && item.assetId
      ? el('a', {
          class: 'small btn',
          href: readerHref,
          target: '_blank',
          rel: 'noreferrer',
          text: 'PDF',
          title: '打开 PDF（站内阅读器打开，不下载副本）',
        })
      : el('span', {
          class: 'small btn is-disabled',
          text: 'PDF',
          title: '本地还没有 PDF：先点「下载」，或去出版商页面下载后上传',
          onclick: () => toast(`${item.no} 本地还没有 PDF，先下载或上传`, 'warn', 3000),
        }),
    item.fileState === 'present' && item.assetId
      ? el('a', {
          class: 'small btn',
          href: readerHref,
          target: '_blank',
          rel: 'noreferrer',
          text: '阅读器',
          title: '打开阅读器（PDF + 译文对照 + 对话 Agent）',
        })
      : el('span', {
          class: 'small btn is-disabled',
          text: '阅读器',
          title: '本地还没有 PDF，无法进入阅读器',
          onclick: () => toast(`${item.no} 本地还没有 PDF，先下载或上传`, 'warn', 3000),
        }),
    el('button', {
      class: 'small primary',
      text: st.kind === 'ok' ? '重新下载' : '下载',
      onclick: (ev) => triggerDownload(item.no, st.kind === 'ok', ev.target),
    }),
    // 文件已经躺在下载夹里了（比如原文链本身就是 PDF，点进去就直接下载）→ 一键收进库
    st.kind !== 'ok' && item.fileState !== 'present'
      ? el('button', {
          class: 'small btn',
          text: '收下载夹',
          title: '把下载文件夹里对得上这篇的 PDF 直接入库；只读本机目录，不发任何外网请求',
          onclick: (ev) => saveFromDownloads(item.no, ev.target),
        })
      : null,
    // 「进入网页」：原文链 → DOI → arXiv 兜底，手动模式下配合直传脚本使用
    landingUrl(item)
      ? el('a', {
          class: 'small btn',
          href: landingUrl(item),
          target: '_blank',
          rel: 'noreferrer',
          // 原文链本身就是 PDF 直链时，点开只会下载、不会停在详情页 → 直接说清楚
          text: /\.pdf(\?|#|$)/i.test(landingUrl(item)) ? 'PDF 直链' : '网页',
          title: /\.pdf(\?|#|$)/i.test(landingUrl(item))
            ? '这条的原文链就是 PDF 直链，点开即下载（不会有详情页）；下完回来点「收下载夹」入库'
            : '新标签打开这篇文献的原文页面（原文链 → DOI → arXiv 兜底）；装了直传脚本时，打开后点油猴菜单「抓取本篇 PDF」才会补档',
        })
      : item.title
        ? el('a', {
            class: 'small btn',
            href: semanticScholarUrl(item),
            target: '_blank',
            rel: 'noreferrer',
            text: '搜索',
            title:
              '这条清单里没有 DOI / arXiv / 原文链接，无法直接定位页面；打开 Semantic Scholar 按标题检索，找到论文页后可用「下载」或「收下载夹」补 PDF',
          })
        : null,
  ]);

  const statusCell = el('td', { class: 'status-cell' }, [
    el('span', { class: `badge badge-${st.kind}`, text: st.label }),
    // 文件已经在库里就不再挂历史任务的错误文案：底下写着「已下载」、上面还红字报失败，只会让人以为坏了
    item.fileState !== 'present' && item.job && item.job.errorMessage
      ? el('div', { class: 'status-msg hint', text: item.job.errorMessage, title: item.job.errorMessage })
      : null,
  ]);

  const cells = [
    noCell,
    isAll ? el('td', { class: 'cell-lib' }, [libBadge(libKey, state.libs)]) : null,
    titleCell,
    el('td', { class: 'year', text: item.year ? String(item.year) : '—' }),
    typeCell,
    sectionCell,
    statusCell,
    el('td', { class: 'ops' }, [actions]),
  ].filter(Boolean);
  return el('tr', { dataset: { no: item.no, lib: libKey } }, cells);
}

/* ── 库 / 专题切换 ────────────────────────────────────────────────── */

async function refreshScope() {
  renderLibSwitch();
  renderHero();
  renderStatChips();
  await Promise.all([loadSections(), loadStats()]);
  await loadWorks();
}

async function switchLibrary(key) {
  if (key === state.lib) return;
  state.lib = key;
  state.sectionNo = ''; // 专题号只在库内唯一，跨库不能沿用
  state.pick = '';
  state.page = 1;
  writeUrl({ push: true });
  await refreshScope();
}

async function applySection(libKey, sectionNo) {
  const target = String(sectionNo == null ? '' : sectionNo);
  if (libKey !== state.lib) {
    state.lib = libKey;
    state.sectionNo = target;
  } else {
    state.sectionNo = String(state.sectionNo) === target ? '' : target;
  }
  state.pick = ''; // 切专题时退出精选/最新视图
  state.page = 1;
  writeUrl({ push: true });
  await refreshScope();
}

/** 专题下的「精选 10 篇 / 最新 10 篇」：再点一次退出，回到该专题全部文献 */
async function applyPick(kind) {
  state.pick = state.pick === kind ? '' : kind;
  state.page = 1;
  writeUrl({ push: true });
  renderSections();
  renderPickNote();
  await loadWorks();
}

function renderPickNote() {
  const box = $('pickNote');
  if (!box) return;
  const pickMode = !!state.pick && !!state.sectionNo;
  // 精选/最新视图由后端固定排序与条数，工具栏的排序/每页选项不生效，置灰避免误导
  for (const id of ['sort', 'pageSize', 'btnOrder']) {
    const ctrl = $(id);
    if (ctrl) ctrl.disabled = pickMode;
  }
  if (!pickMode) {
    box.hidden = true;
    box.textContent = '';
    return;
  }
  const sec = state.sections.find((s) => String(s.sectionNo) === String(state.sectionNo));
  const name = sec ? cleanSectionName(sec.section) : `专题 ${state.sectionNo}`;
  const isTop = state.pick === 'top';
  box.hidden = false;
  box.textContent = '';
  box.append(
    el('span', { class: 'pick-title', text: `${name} · ${isTop ? '精选 10 篇' : '最新 10 篇'}` }),
    el('span', {
      class: 'hint',
      text: isTop
        ? '按 Crossref 被引次数 + 类型权威 + 是否有本地 PDF 综合排序；被引数据抓取后可能滞后，点「重新抓取」可更新。'
        : '按发表年份倒序，同年按库内编号；用来快速看这个方向最近在做什么。',
    }),
    el('button', {
      class: 'small',
      type: 'button',
      text: '看该专题全部',
      onclick: () => applyPick(state.pick),
    }),
  );
}

/* ── 下载 / 收下载夹 / 轮询（沿用既有行为）────────────────────────── */

async function triggerDownload(no, force, btn) {
  btn.disabled = true;
  try {
    const out = await api.post(`/api/works/${encodeURIComponent(no)}/download`, { force });
    if (out.alreadyDownloaded) toast(`${no} 已有本地 PDF（无需重复下载）`, 'info');
    else if (out.reused) toast(`${no} 的下载任务已在队列中`, 'info');
    else if (out.status === 'needs_manual') {
      if (out.reason === 'E_PUBLISHER_ONLY') {
        toast(`${no} 只有出版商页面：点「网页」在浏览器里下载，落盘后会自动入库`, 'warn', 6000);
      } else if (out.reason === 'E_INTERSTITIAL') {
        toast(`${no} 站点返回的是提示页（不是封禁）：点「网页」在浏览器里下载，落盘后自动入库`, 'warn', 6500);
      } else {
        toast(`${no} 没有可自动下载的开放源，已标记「需人工」`, 'warn', 4500);
      }
    } else toast(`${no} 已加入下载队列`, 'ok');
    startPolling();
  } catch (e) {
    toast(`下载失败：${e.message}（${e.code}）`, 'err', 4500);
  } finally {
    btn.disabled = false;
    loadWorks();
  }
}

/**
 * 「收下载夹」：把浏览器下载目录里对得上这条文献的 PDF 直接入库。
 * 为什么需要它：有些条目的原文链本身就是 PDF（点「进入网页」直接下载），
 * 油猴脚本没有可注入的详情页，永远等不到菜单点击；这时文件其实已经躺在下载夹里了。
 */
async function saveFromDownloads(no, btn) {
  btn.disabled = true;
  btn.textContent = '收…';
  try {
    const out = await api.post(`/api/works/${encodeURIComponent(no)}/asset/from-downloads`, { move: true });
    const kb = Math.round((out.fileSize || 0) / 1024);
    toast(`已入库 ${no}`, `${out.fileName || ''} · ${out.pageCount || '?'} 页 · ${kb} KB`, 'ok', 6000);
    loadWorks();
  } catch (e) {
    // E_NOT_FOUND 多半是「还没下载」或「文件名认不出」，把候选一并提示出来
    const cands = (e.detail && e.detail.candidates) || [];
    const names = cands.slice(0, 3).map((c) => c.name).join('、');
    toast(`没收进库：${e.message}${names ? `（候选：${names}）` : ''}`, 'warn', 8000);
  } finally {
    btn.disabled = false;
    btn.textContent = '收下载夹';
  }
}

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(pollJobs, 1200);
  pollJobs();
}
function stopPolling() {
  if (!pollTimer) return;
  clearInterval(pollTimer);
  pollTimer = null;
}

async function pollJobs() {
  let jobs = [];
  try {
    jobs = await api.get('/api/jobs/download?limit=50');
  } catch {
    stopPolling();
    return;
  }
  const byNo = new Map(jobs.map((j) => [j.no, j]));
  let activeCount = 0;
  for (const item of state.items) {
    const j = byNo.get(item.no);
    if (!j) continue;
    item.job = {
      jobId: j.jobId,
      status: j.status,
      errorCode: j.errorCode,
      errorMessage: j.errorMessage,
      bytesDone: j.bytesDone,
      bytesTotal: j.bytesTotal,
    };
    if (ACTIVE.has(j.status)) {
      activeCount += 1;
      item.downloadStatus = j.status === 'downloading' || j.status === 'verifying' ? 'downloading' : 'queued';
    } else if (j.status === 'done') {
      item.downloadStatus = 'done';
      item.fileState = 'present';
    } else if (j.status === 'failed') item.downloadStatus = 'failed';
    else if (j.status === 'needs_manual') item.downloadStatus = 'needs_manual';
  }
  renderRows();
  if (activeCount === 0) {
    stopPolling();
    loadStats();
    loadWorks(); // 收尾刷新一次真实状态（fileState / errorMessage）
  }
}

/* ── 工具栏 ──────────────────────────────────────────────────────── */

function bindToolbar() {
  $('q').addEventListener(
    'input',
    debounce((e) => {
      state.q = e.target.value.trim();
      state.page = 1;
      writeUrl();
      loadWorks();
    }, 250),
  );
  $('type').addEventListener('change', (e) => {
    state.type = e.target.value;
    state.page = 1;
    writeUrl({ push: true });
    loadWorks();
  });
  $('pdfFilter').addEventListener('change', (e) => {
    state.hasPdf = e.target.value;
    state.page = 1;
    $('chipHasPdf').classList.toggle('active', state.hasPdf === '1');
    $('chipHasPdf').setAttribute('aria-pressed', state.hasPdf === '1' ? 'true' : 'false');
    writeUrl({ push: true });
    loadWorks();
  });
  $('yearFilter').addEventListener('change', (e) => {
    state.yearFrom = e.target.value;
    state.page = 1;
    writeUrl({ push: true });
    loadWorks();
  });
  $('metaFilter').addEventListener('change', (e) => {
    state.meta = e.target.value;
    state.page = 1;
    writeUrl({ push: true });
    loadWorks();
  });
  $('chipHasPdf').addEventListener('click', () => {
    state.hasPdf = state.hasPdf === '1' ? '' : '1';
    state.page = 1;
    $('pdfFilter').value = state.hasPdf;
    $('chipHasPdf').classList.toggle('active', state.hasPdf === '1');
    $('chipHasPdf').setAttribute('aria-pressed', state.hasPdf === '1' ? 'true' : 'false');
    writeUrl({ push: true });
    loadWorks();
  });
  $('sort').addEventListener('change', (e) => {
    state.sort = e.target.value;
    state.page = 1;
    writeUrl({ push: true });
    loadWorks();
  });
  $('btnOrder').addEventListener('click', () => {
    state.order = state.order === 'asc' ? 'desc' : 'asc';
    $('btnOrder').textContent = state.order === 'desc' ? '降序 ↓' : '升序 ↑';
    state.page = 1;
    writeUrl({ push: true });
    loadWorks();
  });
  $('pageSize').addEventListener('change', (e) => {
    state.pageSize = Number(e.target.value) || 50;
    state.page = 1;
    writeUrl({ push: true });
    loadWorks();
  });
  $('prev').addEventListener('click', () => {
    if (state.page > 1) {
      state.page -= 1;
      writeUrl({ push: true });
      loadWorks();
    }
  });
  $('next').addEventListener('click', () => {
    state.page += 1;
    writeUrl({ push: true });
    loadWorks();
  });
  $('btnNextPending').addEventListener('click', () => openNextPending());
  $('btnUploaderNote').addEventListener('click', () => toggleUploaderNote());
  // 按钮与状态由网页统一根据「脚本是否注入」决定（单一事实来源）
  function syncScriptButton() {
    const btn = $('btnNextPending');
    const s = $('scriptStatus');
    const ready = !!window.__litUploader;
    if (btn) {
      btn.classList.toggle('primary', ready);
      btn.title = ready
        ? '新标签打开下一条待采集文献；打开后点油猴菜单「抓取本篇 PDF」补档'
        : '新标签打开下一条待采集文献（点油猴菜单「抓取本篇 PDF」才会补档）';
    }
    if (s) s.textContent = ready ? `直传脚本已就绪 v${window.__litUploader}` : '未安装直传脚本（点「脚本说明」看如何安装）';
    return ready;
  }
  syncScriptButton();
  // 脚本可能比网页晚加载：轮询 + 监听脚本派发的 lit-ready 事件，就绪后立刻更新状态
  window.addEventListener('lit-ready', syncScriptButton);
  const sPoll = setInterval(() => {
    if (syncScriptButton()) clearInterval(sPoll);
  }, 300);
  setTimeout(() => clearInterval(sPoll), 8000);
}

/* ── 拖拽/吸顶偏移：表头要贴在 sticky 工具条下方，工具条高度随换行变化 ── */

function bindStickyOffset() {
  const tb = $('toolbar');
  if (!tb) return;
  const apply = () => document.documentElement.style.setProperty('--toolbar-h', `${tb.offsetHeight}px`);
  apply();
  if (typeof ResizeObserver === 'function') new ResizeObserver(apply).observe(tb);
  else window.addEventListener('resize', apply);
  window.addEventListener('resize', apply);
}

/* ── 手动采集（沿用既有行为，作用域跟随当前库）─────────────────────── */

// 手动模式：算出这条文献该打开哪个页面（原文链 → DOI → arXiv）
function landingUrl(it) {
  const link = String(it.link || '').trim();
  if (/^https?:\/\//i.test(link) && !/^https?:\/\/([a-z0-9-]+\.)?doi\.org\//i.test(link)) return link;
  if (it.doi) return 'https://doi.org/' + String(it.doi).trim();
  if (/^https?:\/\//i.test(link)) return link;
  if (it.arxivId) return 'https://arxiv.org/abs/' + String(it.arxivId).trim();
  return null;
}

// 手动模式：一次只开一个标签页，由你自己点；打开后点油猴菜单「抓取本篇 PDF」才会补档
async function openNextPending() {
  const btn = $('btnNextPending');
  if (btn) btn.disabled = true;
  try {
    // 取一批候选：有些条目既没有原文链也没有 DOI/arXiv（如纯专著），无法定位页面，要跳过它们
    const r = await api.get(
      `/api/works${qs({ hasPdf: 0, hasArxiv: 0, pageSize: 200, page: 1, library: state.lib })}`,
    );
    const list = r.items || [];
    if (!list.length) {
      toast('没有待采集的条目了（本地都已下载）', 'ok', 4000);
      return;
    }
    let it = null;
    let url = null;
    for (const c of list) {
      const u = landingUrl(c);
      if (u) {
        it = c;
        url = u;
        break;
      }
    }
    if (!it || !url) {
      toast(
        `还剩 ${list.length} 条待采集，但都没有原文链接/DOI/arXiv，无法直接定位页面；可点行内「搜索」按标题找原文`,
        'warn',
        6000,
      );
      return;
    }
    window.open(url, '_blank', 'noopener');
    toast(`已打开 ${it.no}《${String(it.title || '').slice(0, 20)}》；点油猴菜单「抓取本篇 PDF」补档`, 'info', 4500);
  } catch (e) {
    toast(`获取待采集条目失败：${e.message}`, 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// 直传脚本说明：手动模式用法 + 一键装/更新脚本 + 待采集条数
async function toggleUploaderNote() {
  const note = $('batchNote');
  if (!note.hidden) {
    note.hidden = true;
    return;
  }
  note.textContent = '';
  note.append(el('h3', { text: '直传脚本（手动触发）：打开页面后点油猴菜单「抓取本篇 PDF」' }));
  const lines = el('div', { class: 'hint', text: '正在统计…' });
  note.append(lines);
  note.hidden = false;

  let total = '—';
  let reachable = '—';
  try {
    const r = await api.get(
      `/api/works${qs({ hasPdf: 0, hasArxiv: 0, pageSize: 200, page: 1, library: state.lib })}`,
    );
    total = String(r.total);
    reachable = String(
      (r.items || []).filter((i) => i.doi || i.arxivId || /^https?:\/\//i.test(i.link || '')).length,
    );
  } catch (e) {
    toast(`统计失败：${e.message}`, 'err');
  }
  lines.replaceWith(
    el('div', {}, [
      el('p', { style: 'margin:0 0 6px', text: '' }, [
        el('span', { text: `当前范围（${libLabel(state.lib, state.libs)}）待采集 ` }),
        el('b', { text: total }),
        el('span', { text: ' 条（无 arXiv 号、系统无法自动下载，且本地还没有 PDF），其中 ' }),
        el('b', { text: reachable }),
        el('span', { text: ' 条能定位到原文页面。' }),
      ]),
      el('p', {
        class: 'hint',
        style: 'margin:0 0 8px',
        text: '工作方式：脚本不会自动跳转、也不会批量跑。你自己在浏览器里打开某篇文献的页面（点工具栏「打开下一篇待采集」，或点列表里的「原文」链接），脚本会在你打开的那一页自动识别 DOI/arXiv、匹配库内条目、抓取 PDF 并直传。',
      }),
      el('ol', {}, [
        el('li', {}, [
          el('span', { text: '先安装 / 更新脚本：' }),
          el('a', {
            href: '/lit-uploader.user.js',
            target: '_blank',
            rel: 'noreferrer',
            text: '打开 lit-uploader.user.js',
          }),
          el('span', { class: 'hint', text: '（Tampermonkey 会弹出安装页，点「安装」；已装过的同样点这里可更新）' }),
        ]),
        el('li', { text: '在这个浏览器里登录机构账号（学校图书馆入口），并确保油猴已启用「文献库直传助手」。' }),
        el('li', { text: '打开原文页后点油猴菜单「抓取本篇 PDF」；补档完成后回到本页，工具栏会显示「直传脚本已就绪 v2.0.0」。' }),
        el('li', { text: '在打开的页面上，脚本自动完成识别 → 抓 PDF → 直传，右下角弹提示。传完关掉标签，回来再点一次即可处理下一条。' }),
        el('li', { text: '遇到人机验证：你自己点掉即可，脚本每 10 秒自动重试一次（最多 3 分钟）；没有 PDF 链接的条目会提示跳过。' }),
      ]),
      el('p', {
        class: 'hint',
        style: 'margin:8px 0 0',
        text: '注意：必须在真实 Chrome/Edge 里打开本页并装好油猴（WorkBuddy 内置预览窗没有扩展，脚本不会生效）。内置限速：上传成功间隔 15 秒、每日 60 篇。脚本只匹配库内条目，不是通用爬虫。',
      }),
    ]),
  );
}

/* ── 阅读器选择器（顶栏「阅读器」入口）────────────────────────────── */

let pickerItems = [];
let lastReaderPinned = null;
function bindReaderPicker() {
  const nav = $('navReader');
  if (!nav) return;
  nav.addEventListener('click', (e) => {
    e.preventDefault();
    openReaderPicker();
  });
  $('readerPickerClose').addEventListener('click', () => closeModal($('readerPicker')));
  bindModalLightDismiss($('readerPicker'));
  $('readerPickerQ').addEventListener('input', (e) => {
    const q = e.target.value.trim().toLowerCase();
    renderPickerList(
      pickerItems.filter(
        (i) => !q || i.no.toLowerCase().includes(q) || String(i.title || '').toLowerCase().includes(q),
      ),
    );
  });
}
async function openReaderPicker() {
  const modal = $('readerPicker');
  const list = $('readerPickerList');
  openModal(modal);
  list.textContent = '加载中…';
  $('readerPickerQ').value = '';
  // 读取「最近阅读」，作为默认续读入口置顶
  try {
    const raw = localStorage.getItem('agentlit.lastReader');
    lastReaderPinned = raw ? JSON.parse(raw) : null;
  } catch {
    lastReaderPinned = null;
  }
  try {
    const r = await api.get(`/api/works${qs({ hasPdf: 1, pageSize: 200, page: 1, library: state.lib })}`);
    pickerItems = (r.items || []).filter((i) => i.fileState === 'present' && i.assetId);
    if (!pickerItems.length && !lastReaderPinned) {
      list.textContent = '没有已下载 PDF 的文献';
      return;
    }
    renderPickerList(pickerItems);
  } catch (e) {
    list.textContent = `加载失败：${e.message}`;
  }
}
function renderPickerList(items) {
  const list = $('readerPickerList');
  list.textContent = '';
  // 默认续读：最近一次打开过的文献置顶，点击直接进阅读器
  if (lastReaderPinned && lastReaderPinned.no) {
    list.append(
      el(
        'button',
        {
          class: 'picker-row pinned',
          type: 'button',
          title: '继续阅读最近打开的这篇',
          onclick: () => {
            window.location.href = `reader.html?no=${encodeURIComponent(lastReaderPinned.no)}`;
          },
        },
        [
          el('span', { class: 'no', text: '↺ 继续阅读' }),
          el('span', { class: 't', text: lastReaderPinned.title || '(无标题)' }),
        ],
      ),
    );
  }
  for (const it of items) {
    // 跳过与「继续阅读」重复的那条
    if (lastReaderPinned && it.no === lastReaderPinned.no) continue;
    const libKey = libKeyOf(it);
    list.append(
      el(
        'button',
        {
          class: 'picker-row',
          type: 'button',
          onclick: () => {
            window.location.href = `reader.html?no=${encodeURIComponent(it.no)}`;
          },
        },
        [
          el('span', { class: 'no', text: displayNoOf(it, libKey) }),
          el('span', { class: 't', text: it.title || '(无标题)' }),
          el('span', { class: 'picker-lib', text: libLabel(libKey, state.libs) }),
        ],
      ),
    );
  }
  if (!items.length && !(lastReaderPinned && lastReaderPinned.no)) list.textContent = '没有匹配的文献';
}

/* ── 跨库重复条目 ─────────────────────────────────────────────────── */

function bindDuplicates() {
  const btn = $('btnDuplicates');
  if (!btn) return;
  btn.addEventListener('click', openDuplicates);
  $('dupClose').addEventListener('click', () => closeModal($('dupModal')));
  bindModalLightDismiss($('dupModal'));
}

async function openDuplicates() {
  const modal = $('dupModal');
  const list = $('dupList');
  openModal(modal);
  $('dupSummary').textContent = '';
  list.textContent = '扫描中…';
  try {
    // 查重天然是跨库动作：固定 library=all，不受当前侧栏范围影响
    const out = await api.get('/api/works/duplicates?library=all');
    renderDupGroups(Array.isArray(out.groups) ? out.groups : []);
  } catch (e) {
    list.textContent = `扫描失败：${e.message || e}`;
  }
}

function renderDupGroups(groups) {
  const list = $('dupList');
  list.textContent = '';
  const members = groups.reduce((n, g) => n + (Array.isArray(g.items) ? g.items.length : 0), 0);
  $('dupSummary').textContent = groups.length ? `· ${groups.length} 组 / ${members} 条` : '';
  if (!groups.length) {
    list.textContent = '没有发现重复条目。';
    return;
  }
  for (const g of groups) {
    const key = String(g.key || '');
    const card = el('div', { class: 'dup-group' }, [
      el('div', { class: 'dup-head' }, [
        el('span', {
          class: `badge ${g.kind === 'doi' ? 'b-j' : 'b-x'}`,
          text: g.kind === 'doi' ? 'DOI 相同' : '标题相同',
        }),
        el('span', {
          class: 'dup-key',
          text: key.length > 96 ? `${key.slice(0, 96)}…` : key,
          title: key,
        }),
        el('span', { class: 'hint', text: `${(g.items || []).length} 条` }),
      ]),
    ]);
    for (const it of g.items || []) {
      const libKey = it.libraryKey || libKeyOf(it);
      card.append(
        el(
          'a',
          {
            class: 'dup-item',
            href: withLib(`work.html?no=${encodeURIComponent(it.no)}`, libKey, state.libs),
            title: `${libLabel(libKey, state.libs)} · 全局编号 ${it.no}`,
          },
          [
            libBadge(libKey, state.libs),
            el('span', { class: 'no', text: it.displayNo || it.no }),
            el('span', { class: 't', text: it.title || '(无标题)' }),
            el('span', { class: 'hint', text: it.year ? String(it.year) : '' }),
          ],
        ),
      );
    }
    list.append(card);
  }
}

/* ── 补全原文链接（DOI / arXiv）─────────────────────────────────── */

const ENRICH_REASON = {
  ok: '置信度达标',
  'bad-title': '标题不够一致',
  'bad-type': '候选不是学术文献',
  'year-mismatch': '年份不一致',
  'author-mismatch': '第一作者不一致',
  'missing-doi': '候选缺 DOI',
  'not-confident': '置信度不足',
};

function enrichReason(code) {
  return ENRICH_REASON[code] || code || '置信度不足';
}

function bindEnrich() {
  const btn = $('btnEnrich');
  if (!btn) return;
  btn.addEventListener('click', openEnrich);
  $('enrichClose').addEventListener('click', () => closeModal($('enrichModal')));
  bindModalLightDismiss($('enrichModal'));
  $('enrichRun').addEventListener('click', runEnrich);
}

function enrichScope() {
  return state.lib === ALL_KEY ? 'all' : state.lib;
}

async function openEnrich() {
  openModal($('enrichModal'));
  $('enrichSummary').hidden = true;
  $('enrichSummary').textContent = '';
  $('enrichScope').textContent = state.lib === ALL_KEY ? '· 全部文献库' : `· ${libLabel(state.lib, state.libs)}`;
  $('enrichList').textContent = '正在统计缺口…';
  try {
    const out = await api.get(`/api/enrich/status${qs({ library: enrichScope() })}`);
    $('enrichMissing').textContent = `还缺标识符 ${Number(out.missing) || 0} 条`;
    $('enrichList').textContent = Number(out.missing)
      ? '点「开始补全」按题录检索；第一次建议保持「只预览不写库」，确认结果可信后再写库。'
      : '当前范围没有需要补全的条目。';
  } catch (e) {
    $('enrichMissing').textContent = '';
    $('enrichList').textContent = `读取缺口失败：${e.message || e}`;
  }
}

async function runEnrich() {
  const btn = $('enrichRun');
  const dryRun = $('enrichDry').checked;
  const limit = Number($('enrichLimit').value) || 20;
  btn.disabled = true;
  $('enrichSummary').hidden = true;
  $('enrichList').textContent = dryRun ? '正在预览（不写库）…' : '正在补全并写库…';
  try {
    const out = await api.post('/api/enrich/scan', { library: enrichScope(), limit, dryRun });
    renderEnrichResult(out);
    $('enrichMissing').textContent = `还缺标识符 ${Number(out.remaining) || 0} 条`;
    if (!dryRun && Number(out.filled) > 0) {
      // 写库后刷新当前列表：原本「搜索」的按钮会变成「网页」
      await Promise.all([loadWorks(), loadStats()]);
      toast(`已补全 ${out.filled} 条原文链接`, 'ok', 4000);
    }
  } catch (e) {
    $('enrichList').textContent = `补全失败：${e.message || e}（未写入任何数据）`;
  } finally {
    btn.disabled = false;
  }
}

function renderEnrichResult(out) {
  const items = Array.isArray(out.items) ? out.items : [];
  const dryRun = out.dryRun === true;
  const summary = $('enrichSummary');
  summary.hidden = false;
  summary.textContent =
    `本批 ${out.scanned} 条 · 命中 ${out.matched} · 未采用 ${out.rejected} · 未检索到 ${out.noMatch} · ` +
    `失败 ${out.errors}${dryRun ? ' · 仅预览，未写库' : ` · 已写入 ${out.filled}`}` +
    (Number.isFinite(out.durationMs) ? ` · ${(out.durationMs / 1000).toFixed(1)}s` : '');

  const list = $('enrichList');
  list.textContent = '';
  if (!items.length) {
    list.textContent = '这一批没有可处理的条目。';
    return;
  }
  for (const it of items) {
    const libKey = it.libraryKey || libKeyOf(it);
    const statusText =
      it.status === 'filled'
        ? dryRun
          ? '可补全（预览）'
          : '已补全'
        : it.status === 'rejected'
          ? '未采用'
          : it.status === 'no_match'
            ? '未检索到'
            : '失败';
    const statusCls =
      it.status === 'filled' ? 'b-j' : it.status === 'rejected' ? 'b-p' : 'b-n';
    const detail = el('div', { class: 'hint enrich-detail' });
    if (it.status === 'filled') {
      // 命中时给出唯一标识符与相似度，便于抽查；链接可直接打开原文页
      const idText = it.doi ? `DOI ${it.doi}` : `arXiv ${it.arxivId}`;
      const a = el('a', {
        href: it.url,
        target: '_blank',
        rel: 'noopener noreferrer',
        text: idText,
        title: it.matchedTitle || '',
      });
      detail.append(a, document.createTextNode(` · 相似度 ${it.similarity} · ${it.source === 'arxiv' ? 'arXiv' : 'Crossref'}`));
    } else {
      detail.textContent = `${enrichReason(it.reason)}${it.similarity != null ? ` · 最接近 ${it.similarity}` : ''}${
        it.matchedTitle ? ` · ${it.matchedTitle.slice(0, 72)}` : ''
      }`;
    }
    list.append(
      el('div', { class: 'enrich-item' }, [
        el('div', { class: 'enrich-line' }, [
          libBadge(libKey, state.libs),
          el('a', {
            class: 'no',
            href: withLib(`work.html?no=${encodeURIComponent(it.no)}`, libKey, state.libs),
            text: it.displayNo || it.no,
            title: `全局编号 ${it.no}`,
          }),
          el('span', { class: 't', text: it.title || '(无标题)' }),
          el('span', { class: `badge ${statusCls}`, text: statusText }),
        ]),
        detail,
      ]),
    );
  }
}

/* ── 启动 ────────────────────────────────────────────────────────── */

function syncControls() {
  $('q').value = state.q;
  $('pdfFilter').value = state.hasPdf;
  $('yearFilter').value = state.yearFrom;
  $('metaFilter').value = state.meta;
  $('sort').value = state.sort;
  $('pageSize').value = String(state.pageSize);
  $('btnOrder').textContent = state.order === 'desc' ? '降序 ↓' : '升序 ↑';
}

async function main() {
  state.libs = await loadLibraries();
  if (!state.libs.ok) {
    toast(`文献库列表加载失败（${state.libs.error.message}），已退化为默认库`, 'warn', 6000);
  }
  readUrl();
  state.lib = parseLibParam(new URL(location.href).searchParams.get('lib'), state.libs);
  syncLibLinks(state.lib, state.libs);
  syncControls();
  bindToolbar();
  bindReaderPicker();
  bindDuplicates();
  bindEnrich();
  bindStickyOffset();
  // 窄屏：侧栏折成 chips 后，专题面板默认折叠，避免把表格挤出首屏
  if (window.matchMedia('(max-width: 900px)').matches) {
    const fold = $('sectionFold');
    if (fold) fold.removeAttribute('open');
  }
  renderLibSwitch();
  renderHero();
  renderStatChips();
  await Promise.all([loadSections(), loadStats()]);
  await loadWorks();
  // 页面上有活跃任务时自动开始轮询
  if (state.items.some((i) => ACTIVE.has(i.job && i.job.status))) startPolling();
}

// 浏览器前进/后退：按 URL 重新渲染（状态全在 URL 里）
window.addEventListener('popstate', () => {
  readUrl();
  syncControls();
  renderLibSwitch();
  renderHero();
  renderStatChips();
  Promise.all([loadSections(), loadStats()]).then(loadWorks);
});

main().catch((e) => toast(`初始化失败：${e.message}`, 'err', 6000));
