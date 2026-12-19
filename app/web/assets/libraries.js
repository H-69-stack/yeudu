/**
 * 多文献库公共逻辑（index.html / work.html / settings.html 共用）。
 *
 * 职责：拉取 /api/libraries、解析「库作用域」、拼 URL 参数、渲染库徽标、同步顶栏导航。
 * 原则：库注册表以服务端为唯一事实源，前端不硬编码 8 个库；后端未就绪时退化成单库，
 *       页面照常可用（不白屏、不抛未捕获异常）。
 */
import { api } from './api.js';
import { el } from './ui.js';

/** 兜底库定义：/api/libraries 不可用时，至少让默认库的列表能用 */
const FALLBACK_LIB = {
  key: 'agentwf',
  label: 'Agent 工作流',
  short: 'AGT',
  prefix: '',
  profile: 'agent',
  description: '默认库',
  csvRel: '',
  csvPath: '',
  csvExists: false,
  isDefault: true,
  works: 0,
  withPdf: 0,
  sections: 0,
  lastUpdatedAt: null,
};

/** 全库伪库：'all' 不是真实库，但侧栏/统计卡里要和真库并列出现 */
export const ALL_KEY = 'all';

let cache = null;
let inflight = null;

/**
 * 载入库注册表（结果缓存在模块内；导入后传 reload:true 重新拉）。
 * @param {{reload?: boolean}} [opts]
 * @returns {Promise<{ok:boolean, error?:Error, default:string, items:Array, byKey:Map, total:{works:number,withPdf:number,sections:number}}>}
 */
export async function loadLibraries({ reload = false } = {}) {
  if (reload) {
    cache = null;
    inflight = null;
  }
  if (cache) return cache;
  if (inflight) return inflight;

  inflight = (async () => {
    try {
      const out = await api.get('/api/libraries');
      const raw = Array.isArray(out && out.items) ? out.items : [];
      const items = raw.map((it, i) => normalizeLib(it, i));
      const list = items.length ? items : [{ ...FALLBACK_LIB }];
      const def = pickDefault(list, out && out.default);
      const total = sumTotal(list, out && out.total);
      const groups = Array.isArray(out && out.groups) ? out.groups : [];
      cache = { ok: true, default: def, groups, items: list, byKey: new Map(list.map((x) => [x.key, x])), total };
    } catch (error) {
      const list = [{ ...FALLBACK_LIB }];
      cache = {
        ok: false,
        error,
        default: FALLBACK_LIB.key,
        groups: [],
        items: list,
        byKey: new Map(list.map((x) => [x.key, x])),
        total: { works: 0, withPdf: 0, sections: 0 },
      };
    }
    inflight = null;
    return cache;
  })();
  return inflight;
}

function normalizeLib(it, i) {
  const key = String((it && it.key) || `lib${i}`);
  return {
    key,
    label: String((it && it.label) || key),
    short: String((it && it.short) || key.toUpperCase()),
    prefix: String((it && it.prefix) || ''),
    profile: (it && it.profile) || '',
    group: (it && it.group) || 'other',
    groupLabel: (it && it.groupLabel) || '',
    description: (it && it.description) || '',
    csvPath: (it && it.csvPath) || '',
    csvRel: (it && it.csvRel) || '',
    // csvExists 缺省按「存在」处理：老后端不返回该字段，别误报文件缺失
    csvExists: !it || it.csvExists !== false,
    csvRows: it && Number.isFinite(Number(it.csvRows)) ? Number(it.csvRows) : null,
    csvDiff: it && Number.isFinite(Number(it.csvDiff)) ? Number(it.csvDiff) : 0,
    needsSync: Boolean(it && it.needsSync),
    isDefault: !!(it && (it.isDefault || it.default)),
    works: Number((it && it.works) || 0),
    withPdf: Number((it && it.withPdf) || 0),
    sections: Number((it && it.sections) || 0),
    lastUpdatedAt: (it && it.lastUpdatedAt) || null,
  };
}

function pickDefault(list, declared) {
  const keys = new Set(list.map((x) => x.key));
  if (declared && keys.has(declared)) return declared;
  const hit = list.find((x) => x.isDefault) || list.find((x) => x.key === 'agentwf');
  return (hit || list[0]).key;
}

function sumTotal(list, declared) {
  const sum = list.reduce(
    (acc, it) => ({
      works: acc.works + it.works,
      withPdf: acc.withPdf + it.withPdf,
      sections: acc.sections + it.sections,
    }),
    { works: 0, withPdf: 0, sections: 0 },
  );
  if (declared && Number.isFinite(Number(declared.works))) {
    return {
      works: Number(declared.works),
      withPdf: Number(declared.withPdf || 0),
      sections: Number(declared.sections || sum.sections),
    };
  }
  return sum;
}

/** 把 URL 里的 lib 值归一成合法库 key（非法/缺省 → 默认库；'all' 原样保留） */
export function parseLibParam(raw, libs) {
  const v = String(raw == null ? '' : raw).trim();
  if (v === ALL_KEY) return ALL_KEY;
  if (v && libs.byKey.has(v)) return v;
  return libs.default;
}

/** 库 key → URL 里该写什么（默认库写空串 = 不写参数） */
export function libUrlValue(key, libs) {
  if (key === ALL_KEY) return ALL_KEY;
  return key === libs.default ? '' : String(key);
}

/** 在既有相对链接上附加 lib 参数（默认库不加） */
export function withLib(href, key, libs) {
  const v = libUrlValue(key, libs);
  if (!v) return href;
  const base = String(href || '#');
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}lib=${encodeURIComponent(v)}`;
}

/** 顶栏导航（带 data-keep-lib 的链接）跟着当前库走 */
export function syncLibLinks(key, libs) {
  for (const a of document.querySelectorAll('a[data-keep-lib]')) {
    if (!a.dataset.baseHref) a.dataset.baseHref = a.getAttribute('href') || '#';
    a.setAttribute('href', withLib(a.dataset.baseHref, key, libs));
  }
}

/** 库 key → 展示名（'all' → 全部文献库） */
export function libLabel(key, libs) {
  if (key === ALL_KEY) return '全部文献库';
  const it = libs.byKey.get(key);
  return it ? it.label : String(key || '');
}

/** 库 key → 短标签（'all' → ALL） */
export function libShort(key, libs) {
  if (key === ALL_KEY) return 'ALL';
  const it = libs.byKey.get(key);
  return it ? it.short : String(key || '').toUpperCase();
}

/** 库短标签徽标：title 里带全名，hover 能看清是哪个库 */
export function libBadge(key, libs, extraClass = '') {
  return el('span', {
    class: `lib-badge${extraClass ? ` ${extraClass}` : ''}`,
    text: libShort(key, libs),
    title: libLabel(key, libs),
  });
}

/** 当前范围的统计行文案（顶栏 hint 用） */
export function scopeSummary(libs, key, stats) {
  const label = key === ALL_KEY ? '全部文献库' : libLabel(key, libs);
  const s = stats || {};
  const works = Number.isFinite(Number(s.works)) ? Number(s.works) : key === ALL_KEY ? libs.total.works : 0;
  const withPdf = Number.isFinite(Number(s.withPdf)) ? Number(s.withPdf) : 0;
  const parts = [`${label} · ${works} 条`];
  if (Number.isFinite(Number(s.needsManual))) parts.push(`需人工 ${Number(s.needsManual)}`);
  if (Number.isFinite(Number(s.activeJobs))) parts.push(`活跃任务 ${Number(s.activeJobs)}`);
  parts.push(`已下载 ${withPdf}`);
  return parts.join(' · ');
}
