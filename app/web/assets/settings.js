/**
 * 设置页：文献库与导入（多库）/ 下载目录切换 / 重扫自愈 / 密钥（掩码）/ 统计。
 * 约束：前端永不持有明文密钥——回显只来自 GET /api/settings 的掩码字段。
 *
 * 多库口径：
 *   · GET /api/libraries 给出 8 个库的 label/short/csvPath/csvExists/works/withPdf/sections/lastUpdatedAt；
 *   · POST /api/import { mode:'dry-run'|'merge', library:'all'|key }；
 *     单库返回 { library, ok, mode, read, inserted, ... warnings[] }，
 *     全库返回 { ok, mode, libraries:[单库报告…], totals:{…} }，失败库为 { library, ok:false, error }。
 *     后端可能还没升级（旧结构：mode/csvPath/totalRecords/added/…）→ 旧结构也能读，但要明确提示。
 */
import { api } from './api.js';
import { el, toast, fmtTime } from './ui.js';
import { loadLibraries, libBadge, libLabel } from './libraries.js';

const $ = (id) => document.getElementById(id);

/** 最近一次 GET /api/settings 的快照（用于切换 provider 时刷新面板） */
let SNAP = null;
/** 最近一次 /api/libraries 的结果（导入面板 + 报告里的库名） */
let LIBS = null;
/** 导入进行中：避免重复点击并发写盘 */
let IMPORTING = false;

/** qwen/deepseek 等预设的默认 baseUrl（仅作填写提示，留空则用服务端内置默认） */
const PRESET_BASEURL = {
  qwen: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  deepseek: 'https://api.deepseek.com/v1',
  openai: 'https://api.openai.com/v1',
  tongji: 'https://agi.tongji.edu.cn/v1',
};

/** 聊天模型候选（仅作 datalist 提示，模型名以供应商实际为准） */
const CHAT_MODELS = {
  deepseek: ['deepseek-chat', 'deepseek-reasoner'],
  qwen: ['qwen-plus', 'qwen-max', 'qwen3.8-flash-next'],
  openai: ['gpt-4o-mini', 'gpt-4o'],
  tongji: [
    'DeepSeek-V4.1-Flash',
    'GLM-5.3-Flash',
    'Qwen3.8-Flash-Next',
    'GLM-5.3',
    'Qwen3.8-Max',
    'Kimi-K3.1-Pro',
    'MiniMax-M3.1-Flash',
    'MiMo-V2.6-Pro',
    'MiMo-V2.6-Flash',
    'Qwen3.8-27B',
  ],
};
const ALL_CHAT_MODELS = new Set(Object.values(CHAT_MODELS).flat());

/* ── 文献库与导入 ────────────────────────────────────────────────── */

/** lastUpdatedAt 可能是毫秒时间戳，也可能是 ISO 字符串 / 空 */
function fmtStamp(value) {
  if (value === null || value === undefined || value === '') return '—';
  const n = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(n)) return String(value);
  return fmtTime(n);
}

function libName(key) {
  return key === 'all' ? '全部文献库' : libLabel(key, LIBS);
}

async function loadLibraryPanel() {
  const rows = $('libRows');
  rows.textContent = '';
  const tr = el('tr', {}, [el('td', { colspan: '7', class: 'hint', text: '加载文献库…' })]);
  rows.append(tr);
  LIBS = await loadLibraries({ reload: true });
  if (!LIBS.ok) {
    $('libTotalLine').textContent = `文献库列表加载失败：${LIBS.error.message}`;
    rows.textContent = '';
    rows.append(
      el('tr', {}, [
        el('td', { colspan: '7' }, [
          el('div', { class: 'hint', text: `GET /api/libraries 不可用：${LIBS.error.message}` }),
          el('div', { class: 'row', style: 'margin-top:8px' }, [
            el('button', { class: 'small', type: 'button', text: '重试', onclick: () => loadLibraryPanel() }),
          ]),
        ]),
      ]),
    );
    return;
  }
  const t = LIBS.total;
  $('libTotalLine').textContent = `${LIBS.items.length} 个库 · ${t.works} 条 · 已下载 ${t.withPdf} · 专题 ${t.sections}`;
  rows.textContent = ''; // 去掉「加载文献库…」占位行
  for (const lib of LIBS.items) rows.append(buildLibRow(lib));
}

function buildLibRow(lib) {
  const actions = el('div', { class: 'row', style: 'gap:6px;flex-wrap:nowrap' }, [
    el('button', {
      class: 'small',
      type: 'button',
      text: '预览变更',
      'data-lib-import': String(lib.key),
      dataset: { lib: lib.key },
      title: 'dry-run：只算 diff、不写盘',
      onclick: (ev) => runImport('dry-run', lib.key, ev.currentTarget),
    }),
    el('button', {
      class: 'small primary',
      type: 'button',
      text: '导入',
      'data-lib-import': String(lib.key),
      dataset: { lib: lib.key },
      title: 'merge：确认后把 CSV 合并进库（锁定字段不会被覆盖）',
      onclick: (ev) => runImport('merge', lib.key, ev.currentTarget),
    }),
  ]);

  return el('tr', { dataset: { lib: lib.key } }, [
    el('td', {}, [
      el('div', { class: 'row', style: 'gap:6px;flex-wrap:nowrap' }, [
        libBadge(lib.key, LIBS),
        el('span', { text: lib.label, style: 'font-weight:600' }),
      ]),
      lib.isDefault ? el('div', { class: 'hint', text: '默认库（首页不带 lib 参数时用它）' }) : null,
    ]),
    el('td', {}, [
      el('div', { class: 'mono', text: lib.csvRel || lib.csvPath || '（未登记 CSV）', title: lib.csvPath || lib.csvRel || '' }),
      el('div', { style: 'margin-top:2px;display:flex;gap:6px;flex-wrap:wrap;align-items:center' }, [
        lib.csvExists
          ? el('span', { class: 'badge badge-ok', text: `文件存在${lib.csvRows != null ? `（${lib.csvRows} 行）` : ''}` })
          : el('span', { class: 'badge badge-err', text: '文件缺失' }),
        lib.needsSync
          ? el('span', {
              class: 'badge badge-warn',
              text: `需同步 ${lib.csvDiff > 0 ? `+${lib.csvDiff}` : lib.csvDiff}`,
              title: `CSV ${lib.csvRows} 行，库内 ${lib.works} 条`,
            })
          : null,
        !lib.csvExists
          ? el('span', {
              class: 'hint',
              text: '检查 D:\\A-knowledge 下该路径是否改名',
            })
          : null,
      ]),
    ]),
    el('td', { text: String(lib.works ?? 0) }),
    el('td', { text: String(lib.withPdf ?? 0) }),
    el('td', { text: String(lib.sections ?? 0) }),
    el('td', { class: 'hint', text: fmtStamp(lib.lastUpdatedAt) }),
    el('td', {}, [actions]),
  ]);
}

/** 请求中：全部导入按钮禁用；被点的那个显示「导入中… / 预览中…」，其余显示「…」 */
function setImportBusy(on, activeBtn, mode) {
  for (const btn of document.querySelectorAll('button[data-lib-import]')) {
    const idle = btn.dataset.idleText || btn.textContent;
    btn.dataset.idleText = idle;
    btn.disabled = on;
    if (!on) {
      btn.textContent = idle;
      continue;
    }
    btn.textContent = btn === activeBtn ? (mode === 'merge' ? '导入中…' : '预览中…') : '…';
  }
}

function reportBox() {
  const box = $('importReport');
  box.hidden = false;
  box.textContent = '';
  return box;
}

function reportHead(text, hint) {
  const box = reportBox();
  box.append(el('div', { class: 'report-head', text }));
  if (hint) box.append(el('div', { class: 'hint', style: 'margin-bottom:8px', text: hint }));
  return box;
}

/** 简要统计表：label → value 两列 */
function statTable(pairs) {
  const table = el('table', { class: 'report-table' });
  for (const [k, v] of pairs) {
    table.append(
      el('tr', {}, [
        el('th', { text: k }),
        el('td', { class: 'mono', text: String(v ?? '—') }),
      ]),
    );
  }
  return table;
}

/** 前 20 条告警：line / no / reason 三列（旧结构只有 no / field / reason 也能显示） */
function warningsTable(warnings) {
  const list = Array.isArray(warnings) ? warnings : [];
  if (!list.length) return el('div', { class: 'hint', text: '没有告警。' });
  const wrap = el('div', { class: 'table-wrap' });
  const table = el('table', { class: 'report-table report-warn' });
  table.append(
    el('tr', {}, [
      el('th', { text: '行号' }),
      el('th', { text: '编号' }),
      el('th', { text: '原因' }),
    ]),
  );
  for (const w of list.slice(0, 20)) {
    const no = w.no || w.id || '—';
    const reason = [w.field ? `[${w.field}]` : '', w.reason || w.message || ''].filter(Boolean).join(' ') || '—';
    table.append(
      el('tr', {}, [
        el('td', { class: 'mono', text: w.line === undefined || w.line === null ? '—' : String(w.line) }),
        el('td', { class: 'mono', text: String(no) }),
        el('td', { text: reason }),
      ]),
    );
  }
  wrap.append(table);
  const more = list.length > 20 ? el('div', { class: 'hint', text: `共 ${list.length} 条告警，这里只显示前 20 条。` }) : null;
  const box = el('div', {}, [wrap, more]);
  return box;
}

/**
 * 单库报告：read/inserted/updated/unchanged/retired/restored/skippedLocked/invalid
 * 兼容旧结构（totalRecords/added/revived）——旧结构说明后端还没升级多库导入。
 */
function renderSingleReport(r, requestedLib) {
  const legacy = r.read === undefined && r.inserted === undefined && r.totalRecords !== undefined;
  const read = legacy ? r.totalRecords : r.read;
  const inserted = legacy ? r.added : r.inserted;
  const updated = r.updated;
  const unchanged = r.unchanged;
  const retired = r.retired;
  const restored = legacy ? r.revived : r.restored;
  const skipped = r.skippedLocked;
  const invalid = legacy ? undefined : r.invalid;
  const mode = r.mode || '—';

  const box = reportHead(
    `${libName(r.library || requestedLib)} · ${mode === 'merge' ? '导入（已写盘）' : '预览变更（dry-run，未写盘）'}`,
    legacy
      ? '注意：返回的是旧版导入报告（没有 library 字段），说明后端 /api/import 还没升级成多库版本；本次可能只导入了默认库。'
      : `CSV：${r.csv || r.csvPath || '—'}${r.ok === false ? '' : ''}`,
  );

  box.append(
    statTable([
      ['读取行数 read', read],
      ['新增 inserted', inserted],
      ['更新 updated', updated],
      ['未变 unchanged', unchanged],
      ['退休 retired', retired],
      ['恢复 restored', restored],
      ['锁定跳过 skippedLocked', Array.isArray(skipped) ? skipped.length : skipped],
      ['无效行 invalid', invalid],
      ['专题数 sectionCount', r.sectionCount],
      ['耗时', r.durationMs === undefined ? '—' : `${r.durationMs} ms`],
    ]),
  );

  // 锁定跳过明细（旧结构是 {no, field} 数组）
  if (Array.isArray(skipped) && skipped.length) {
    box.append(
      el('div', {
        class: 'hint',
        style: 'margin-top:8px',
        text: `锁定跳过 ${skipped.length} 处：${skipped
          .slice(0, 8)
          .map((x) => (typeof x === 'string' ? x : `${x.no}${x.field ? '.' + x.field : ''}`))
          .join('、')}${skipped.length > 8 ? ' …' : ''}`,
      }),
    );
  }

  const warnTitle = el('div', { class: 'report-subtitle', text: `告警（${Array.isArray(r.warnings) ? r.warnings.length : 0}）` });
  box.append(warnTitle, warningsTable(r.warnings));
  return box;
}

/** 全库报告：每个库一行；失败库整行标红并显示 error */
function renderAllReport(r, mode) {
  const libs = Array.isArray(r.libraries) ? r.libraries : [];
  const t = r.totals || {};
  const box = reportHead(
    `全部文献库 · ${mode === 'merge' ? '导入（已写盘）' : '预览变更（dry-run，未写盘）'}`,
    `${libs.filter((x) => x.ok !== false).length} / ${libs.length} 个库成功`,
  );

  const wrap = el('div', { class: 'table-wrap' });
  const table = el('table', { class: 'report-table report-multi' });
  const head = ['文献库', '读取', '新增', '更新', '未变', '退休', '恢复', '跳过', '无效', '告警', '耗时'];
  table.append(el('tr', {}, head.map((h) => el('th', { text: h }))));
  for (const row of libs) {
    if (row.ok === false) {
      table.append(
        el('tr', { class: 'report-row-fail', title: row.error || '' }, [
          el('td', {}, [libBadge(row.library, LIBS), el('span', { style: 'margin-left:6px', text: libName(row.library) })]),
          el('td', { colspan: String(head.length - 1), text: `失败：${row.error || '未知错误'}` }),
        ]),
      );
      continue;
    }
    const skipped = Array.isArray(row.skippedLocked) ? row.skippedLocked.length : row.skippedLocked;
    table.append(
      el('tr', {}, [
        el('td', {}, [libBadge(row.library, LIBS), el('span', { style: 'margin-left:6px', text: libName(row.library) })]),
        el('td', { class: 'mono', text: String(row.read ?? '—') }),
        el('td', { class: 'mono', text: String(row.inserted ?? '—') }),
        el('td', { class: 'mono', text: String(row.updated ?? '—') }),
        el('td', { class: 'mono', text: String(row.unchanged ?? '—') }),
        el('td', { class: 'mono', text: String(row.retired ?? '—') }),
        el('td', { class: 'mono', text: String(row.restored ?? '—') }),
        el('td', { class: 'mono', text: String(skipped ?? '—') }),
        el('td', { class: 'mono', text: String(row.invalid ?? '—') }),
        el('td', { class: 'mono', text: String(Array.isArray(row.warnings) ? row.warnings.length : (row.warnings ?? '—')) }),
        el('td', { class: 'mono', text: row.durationMs === undefined ? '—' : `${row.durationMs}ms` }),
      ]),
    );
  }
  const totalWarn = Array.isArray(t.warnings) ? t.warnings.length : t.warnings;
  table.append(
    el('tr', { class: 'report-row-total' }, [
      el('td', { text: '合计' }),
      el('td', { class: 'mono', text: String(t.read ?? '—') }),
      el('td', { class: 'mono', text: String(t.inserted ?? '—') }),
      el('td', { class: 'mono', text: String(t.updated ?? '—') }),
      el('td', { class: 'mono', text: String(t.unchanged ?? '—') }),
      el('td', { class: 'mono', text: String(t.retired ?? '—') }),
      el('td', { class: 'mono', text: String(t.restored ?? '—') }),
      el('td', { class: 'mono', text: String(t.skippedLocked ?? '—') }),
      el('td', { class: 'mono', text: String(t.invalid ?? '—') }),
      el('td', { class: 'mono', text: String(totalWarn ?? '—') }),
      el('td', { text: '' }),
    ]),
  );
  wrap.append(table);
  box.append(wrap);

  // 告警合计最多展示前 20 条（来自各库汇总）
  const allWarnings = libs.flatMap((x) => (Array.isArray(x.warnings) ? x.warnings.map((w) => ({ ...w, lib: x.library })) : []));
  const warnTitle = el('div', { class: 'report-subtitle', text: `告警（${allWarnings.length}）` });
  const warnBox = el('div', {});
  if (allWarnings.length) {
    const wt = el('table', { class: 'report-table report-warn' });
    wt.append(el('tr', {}, [el('th', { text: '库' }), el('th', { text: '行号' }), el('th', { text: '编号' }), el('th', { text: '原因' })]));
    for (const w of allWarnings.slice(0, 20)) {
      wt.append(
        el('tr', {}, [
          el('td', { class: 'mono', text: String(w.lib || '—') }),
          el('td', { class: 'mono', text: w.line === undefined ? '—' : String(w.line) }),
          el('td', { class: 'mono', text: String(w.no || '—') }),
          el('td', { text: w.reason || w.message || '—' }),
        ]),
      );
    }
    warnBox.append(el('div', { class: 'table-wrap' }, [wt]));
    if (allWarnings.length > 20) warnBox.append(el('div', { class: 'hint', text: `共 ${allWarnings.length} 条，这里只显示前 20 条。` }));
  } else {
    warnBox.append(el('div', { class: 'hint', text: '没有告警。' }));
  }
  box.append(warnTitle, warnBox);
  return box;
}

/** 把请求异常翻成人话：404/500 不要白屏 */
function describeError(e) {
  const status = e && e.status;
  const code = e && e.code ? `（${e.code}）` : '';
  if (status === 404) return `后端没有这个接口（404）${code}：server 可能还是旧版本，多库导入需要升级后端后重启。`;
  if (status === 500) return `服务端错误（500）${code}：${e.message}`;
  if (status === 0 || /network|fetch|Failed to fetch/i.test(String(e && e.message))) {
    return `连不上后端${code}：确认 node server/index.js 正在运行。`;
  }
  return `${status ? `HTTP ${status} ` : ''}${e.message}${code}`;
}

async function runImport(mode, library, btn) {
  if (IMPORTING) {
    toast('上一个导入任务还没结束，稍等…', 'warn', 2600);
    return;
  }
  const name = libName(library);
  if (mode === 'merge') {
    const ok = window.confirm(
      `确定把「${name}」的 CSV 合并导入数据库吗？\n\n` +
        '· 会写盘（data/app.db），导入前建议先「预览变更」看一眼 diff\n' +
        '· 详情页里改过并锁定的字段不会被覆盖\n' +
        '· 全库导入要逐库跑，可能需要一点时间',
    );
    if (!ok) return;
  }
  IMPORTING = true;
  setImportBusy(true, btn, mode);
  reportHead(
    `${name} · ${mode === 'merge' ? '导入中…' : '预览中…'}`,
    '请求已发出，正在解析 CSV 并比对数据库；按钮暂时禁用。',
  );
  try {
    const r = await api.post('/api/import', { mode, library });
    if (r && Array.isArray(r.libraries)) renderAllReport(r, mode);
    else if (r && r.library && r.ok === false) throw Object.assign(new Error(r.error || '导入失败'), { status: 500 });
    else renderSingleReport(r || {}, library);
    toast(mode === 'merge' ? `导入完成：${name}` : `预览完成：${name}（未写盘）`, 'ok', 4600);
    // 导入改变了库内条数：刷新库统计与全局统计
    await Promise.all([loadLibraryPanel(), loadStats(), loadHealth()]);
  } catch (e) {
    const box = reportHead(`${name} · ${mode === 'merge' ? '导入' : '预览'}失败`);
    box.append(el('div', { class: 'report-error', text: describeError(e) }));
    box.append(
      el('div', { class: 'row', style: 'margin-top:10px' }, [
        el('button', {
          class: 'small',
          type: 'button',
          text: '重试',
          onclick: () => runImport(mode, library),
        }),
      ]),
    );
    toast(`导入失败：${e.message}`, 'err', 6000);
  } finally {
    IMPORTING = false;
    setImportBusy(false);
    if (btn) btn.blur();
  }
}

/* ── 供应商 / 密钥 ──────────────────────────────────────────────── */

/** 按 provider 输入框刷新 baseUrl / keyState / model（支持同时管理多个供应商的密钥） */
function refreshProviderPanel() {
  if (!SNAP) return;
  const pid = $('provider').value.trim() || 'deepseek';
  const providers = (SNAP.llm && SNAP.llm.providers) || {};
  const p = providers[pid] || {};
  $('baseUrl').value = p.baseUrl || '';
  $('keyState').textContent = p.hasKey ? `已配置：${p.apiKeyMasked}` : '未配置密钥';
  const flat = SNAP.config || {};
  $('model').value = flat[`translate.engines.${pid}.model`] || '';
  $('model').placeholder =
    pid === 'qwen' ? 'qwen-plus'
      : pid === 'deepseek' ? 'deepseek-chat'
        : pid === 'tongji' ? 'DeepSeek-V4.1-Flash'
          : 'model';
}

/** 聊天 provider 可能是设置页没有预设的 id（例如 local）：动态补一个 option，避免回显成空白 */
function ensureChatProviderOption(pid) {
  const sel = $('chatProvider');
  if (!sel) return;
  if ([...sel.options].some((o) => o.value === pid)) return;
  sel.appendChild(el('option', { value: pid, text: pid }));
}

/** 按聊天 provider 刷新模型候选；fill=true 时把「明显过期的旧模型名」换成新 provider 的默认值 */
function applyChatModels(fill) {
  const sel = $('chatProvider');
  if (!sel) return;
  const pid = sel.value || 'deepseek';
  const models = CHAT_MODELS[pid] || [];
  const dl = $('chatModelList');
  dl.textContent = '';
  for (const m of models) dl.appendChild(el('option', { value: m }));
  $('chatModel').placeholder = models[0] || 'model';
  const cur = $('chatModel').value.trim();
  if (fill && models[0] && (!cur || ALL_CHAT_MODELS.has(cur))) $('chatModel').value = models[0];
}

async function loadHealth() {
  const h = await api.get('/api/health');
  $('healthLine').textContent = `已连接 · 库内 ${h.works} 条 · 下载目录${h.downloadDirWritable ? '可写' : '不可写！'}`;
  const kv = $('serverKv');
  kv.textContent = '';
  const add = (k, v) => kv.append(el('dt', { text: k }), el('dd', { class: 'mono', text: v }));
  add('版本', h.version);
  add('监听', `http://127.0.0.1:${new URL(location.href).port || 7317}/`);
  add('数据库', `${h.dbPath}（驱动 ${h.dbDriver}）`);
  add('项目根', h.rootDir);
  add('活跃下载', String(h.activeJobs));
  add('缺失文件', String(h.missingAssets));
}

async function loadSettings() {
  SNAP = await api.get('/api/settings');
  $('downloadDir').value = SNAP.paths.downloadDir;
  const flat = SNAP.config || {};
  // 引擎分工
  $('translateEngine').value = flat['translate.engine'] || 'deepseek';
  $('refineEngine').value = flat['translate.refineEngine'] ?? '';
  $('refineModel').value = flat['translate.refineModel'] || '';
  refreshProviderPanel();
  // 聊天模型（provider/model 在会话创建时固定）
  const chatPid = (SNAP.llm && SNAP.llm.provider) || 'deepseek';
  ensureChatProviderOption(chatPid);
  $('chatProvider').value = chatPid;
  $('chatModel').value = flat['chat.model'] || '';
  applyChatModels(false);
}

async function loadStats() {
  const st = await api.get('/api/stats');
  const kv = $('statsKv');
  kv.textContent = '';
  const add = (k, v) => kv.append(el('dt', { text: k }), el('dd', { text: String(v) }));
  add('文献条数', st.works ?? '—');
  add('已下载 PDF', st.withPdf ?? '—');
  add('需人工', st.needsManual ?? '—');
  add('专题数', st.sections ?? '—');
  add('下载任务数', st.downloadJobs ?? '—');
  add('段落数（M2）', st.segments ?? '—');
  add(
    '译文缓存命中率（M2）',
    typeof st.cacheHitRate === 'number' ? `${Math.round(st.cacheHitRate * 100)}%` : '—',
  );
  const tokens = st.tokens && typeof st.tokens === 'object' ? st.tokens.chat : st.tokens;
  add('对话 token 累计（M3）', tokens ?? '—');
  // 分库明细（后端升级后才有 byLibrary）
  const byLib = Array.isArray(st.byLibrary) ? st.byLibrary : [];
  for (const lib of byLib) {
    add(
      `${libLabel(lib.key, LIBS)}（${lib.short || lib.key}）`,
      `${lib.works ?? 0} 条 · PDF ${lib.withPdf ?? 0} · 专题 ${lib.sections ?? 0}`,
    );
  }
}

function showReport(id, text) {
  const box = $(id);
  box.hidden = false;
  box.textContent = text;
}

async function saveDownloadDir() {
  const path = $('downloadDir').value.trim();
  if (!path) return toast('请填写目录', 'warn');
  try {
    const out = await api.put('/api/settings/downloadDir', { path, mode: 'switch' });
    toast('下载目录已切换', 'ok');
    showReport(
      'resyncReport',
      `切换：${out.previous} → ${out.downloadDir}\nresync：present=${out.resync.present} missing=${out.resync.missing} orphan=${out.resync.orphan.length}`,
    );
    await Promise.all([loadHealth(), loadSettings(), loadStats()]);
  } catch (e) {
    toast(`切换失败：${e.message}（${e.code}）`, 'err', 4800);
  }
}

async function resync() {
  try {
    const r = await api.post('/api/storage/resync', { deep: true });
    showReport(
      'resyncReport',
      `scanned=${r.scanned} present=${r.present} missing=${r.missing} adopted=${r.adopted}\norphan=${JSON.stringify(r.orphan, null, 1)}`,
    );
    toast('重扫完成', 'ok');
    await Promise.all([loadHealth(), loadStats()]);
  } catch (e) {
    toast(`重扫失败：${e.message}`, 'err');
  }
}

async function saveSecret() {
  const provider = $('provider').value.trim() || 'deepseek';
  const baseUrl = $('baseUrl').value.trim();
  const apiKey = $('apiKey').value.trim();
  const body = { provider, providers: { [provider]: { baseUrl } } };
  if (apiKey) body.providers[provider].apiKey = apiKey;
  try {
    await api.put('/api/settings/secret', { providers: body.providers });
    $('apiKey').value = '';
    toast('已保存（M1 不会发起任何 LLM 请求）', 'ok');
    await loadSettings();
  } catch (e) {
    toast(`保存失败：${e.message}`, 'err');
  }
}

async function saveModel() {
  const provider = $('provider').value.trim() || 'deepseek';
  const model = $('model').value.trim();
  if (!model) return toast('model 不能为空', 'warn');
  try {
    await api.put('/api/settings', { translate: { engines: { [provider]: { model } } } });
    toast(`已保存 ${provider} 的模型：${model}`, 'ok');
    await loadSettings();
  } catch (e) {
    toast(`保存模型失败：${e.message}`, 'err');
  }
}

async function testConnection() {
  const engine = $('provider').value.trim() || 'deepseek';
  $('btnTest').disabled = true;
  $('testResult').hidden = false;
  $('testResult').textContent = '请求中…';
  try {
    const out = await api.post('/api/translate/test', { engine });
    $('testResult').textContent = `引擎 ${out.engine} / 模型 ${out.model} 连通 ✓\n延迟 ${out.latencyMs}ms\n样例译文：${out.sample}`;
    toast('连通性测试通过', 'ok');
  } catch (e) {
    $('testResult').textContent = `失败：${e.code} ${e.message}`;
    toast(`测试失败：${e.message}（${e.code}）`, 'err', 5000);
  } finally {
    $('btnTest').disabled = false;
  }
}

async function saveEngines() {
  const engine = $('translateEngine').value;
  const refine = $('refineEngine').value;
  const refineModel = $('refineModel').value.trim();
  try {
    await api.put('/api/settings', { translate: { engine, refineEngine: refine, refineModel } });
    const tag = refineModel ? `${refine || engine} / ${refineModel}` : `${refine || engine}（跟随引擎的 model）`;
    toast(`已保存：翻译 = ${engine}，精排 = ${tag}`, 'ok');
    await loadSettings();
  } catch (e) {
    toast(`保存失败：${e.message}`, 'err');
  }
}

async function saveChat() {
  const provider = $('chatProvider').value || 'deepseek';
  const model = $('chatModel').value.trim();
  try {
    await api.put('/api/settings', { chat: { provider, model } });
    toast(model ? `聊天模型：${provider} / ${model}` : `聊天模型：${provider}（跟随该引擎默认模型）`, 'ok');
    await loadSettings();
  } catch (e) {
    toast(`保存失败：${e.message}`, 'err');
  }
}

/* ── 站点冷却（误判「被封」时手动解除） ───────────────────────── */

async function loadHostCooldowns() {
  const box = $('hostCooldowns');
  if (!box) return;
  try {
    const out = await api.get('/api/download/hosts');
    const items = out.items || [];
    if (!items.length) {
      box.textContent = '（当前没有冷却中的站点）';
      return;
    }
    box.textContent = '';
    for (const it of items) {
      box.appendChild(
        el('div', { class: 'row', style: 'gap:8px;align-items:baseline;margin:2px 0' }, [
          el('code', { class: 'mono', text: it.host }),
          el('span', { text: `剩余约 ${it.minutesLeft} 分钟` }),
          el('button', {
            text: '解除',
            onclick: () => resetHosts(it.host),
          }),
        ]),
      );
    }
  } catch (e) {
    box.textContent = `读取失败：${e.message}`;
  }
}

async function resetHosts(host) {
  try {
    const out = await api.post('/api/download/hosts/reset', host ? { host } : {});
    toast(host ? `已解除 ${host} 的冷却` : `已清空全部冷却（${out.cleared} 个站点）`, 'ok');
    await loadHostCooldowns();
  } catch (e) {
    toast(`解除失败：${e.message}`, 'err');
  }
}

/* ── 绑定 / 启动 ────────────────────────────────────────────────── */

function bind() {
  $('btnSaveModel').addEventListener('click', saveModel);
  $('btnTest').addEventListener('click', testConnection);
  $('btnSaveDir').addEventListener('click', saveDownloadDir);
  $('btnResync').addEventListener('click', resync);
  const btnReset = $('btnResetHosts');
  if (btnReset) btnReset.addEventListener('click', () => resetHosts());
  const btnRefresh = $('btnRefreshHosts');
  if (btnRefresh) btnRefresh.addEventListener('click', loadHostCooldowns);
  $('btnSaveSecret').addEventListener('click', saveSecret);
  $('btnSaveEngines').addEventListener('click', saveEngines);
  $('btnSaveChat').addEventListener('click', saveChat);
  $('chatProvider').addEventListener('change', () => applyChatModels(true));
  $('providerPreset').addEventListener('change', (e) => {
    const pid = e.target.value;
    if (!pid) return;
    $('provider').value = pid;
    if (!$('baseUrl').value.trim() && PRESET_BASEURL[pid]) $('baseUrl').value = PRESET_BASEURL[pid];
    refreshProviderPanel();
  });
  $('provider').addEventListener('change', refreshProviderPanel);
  // 全库导入：临时借用 data-lib 值 'all' 显示「导入中…」
  $('btnPreviewAll').dataset.lib = 'all';
  $('btnImportAll').dataset.lib = 'all';
  $('btnPreviewAll').addEventListener('click', () => runImport('dry-run', 'all', $('btnPreviewAll')));
  $('btnImportAll').addEventListener('click', () => runImport('merge', 'all', $('btnImportAll')));
  for (const id of ['btnPreviewAll', 'btnImportAll']) {
    const b = $(id);
    b.setAttribute('data-lib-import', 'all');
    b.dataset.idleText = b.textContent;
  }
}

bind();
loadLibraryPanel().catch((e) => toast(`文献库加载失败：${e.message}`, 'err', 6000));
Promise.all([loadHealth(), loadSettings(), loadStats()]).catch((e) => toast(`加载失败：${e.message}`, 'err', 6000));
loadHostCooldowns();
