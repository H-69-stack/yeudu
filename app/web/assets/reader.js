/**
 * 阅读页编排：打开 PDF → 载入段落/译文 → 触发翻译 → SSE 增量渲染 → 点译文回跳高亮。
 * 业务状态（进度、是否完成）一律以服务端返回为准，前端只渲染。
 *
 * 本文件只负责「编排与观感增强」：面板拖拽、字号/PDF 缩放、页码翻页、译文搜索、
 * 面包屑、对话抽屉开关——均不改动后端接口与既有 class 语义。
 */
import { api, qs } from './api.js';
import { toast, debounce } from './ui.js';
import { loadLibraries, withLib, syncLibLinks } from './libraries.js';
import { Viewer } from './viewer.js';
import { TranslatePanel } from './translate.js?v=20261107-chrome3';
import { ChatPanel } from './chat.js?v=20261105-dshui7';

const $ = (id) => document.getElementById(id);
const no = new URL(location.href).searchParams.get('no') || '';

/** 多库：后端没给 libraryKey 时，按 no 的前缀最长匹配兜底 */
function matchLibKey(w, libs) {
  if (w.libraryKey) return w.libraryKey;
  const items = (libs.items || []).slice().sort((a, b) => (b.prefix || '').length - (a.prefix || '').length);
  for (const lib of items) {
    if (lib.prefix && String(w.no || '').startsWith(lib.prefix)) return lib.key;
  }
  return libs.default || 'agentwf';
}

/** 库内编号优先用后端 displayNo，其次剥掉库前缀 */
function displayNoOf(w, libKey, libs) {
  if (w.displayNo) return w.displayNo;
  const lib = libs.byKey?.get?.(libKey);
  const prefix = (lib && lib.prefix) || '';
  const full = String(w.no || '');
  return prefix && full.startsWith(prefix) ? full.slice(prefix.length) : full;
}

let detail = null;
let viewer = null;
let panel = null;
let chatPanel = null;
let jobId = null;
let es = null;
let refineJobId = null;
let refineEs = null;
const state = {
  engine: '',
  tgtLang: 'zh-CN',
  extractStatus: 'pending',
};

async function boot() {
  if (!no) {
    toast('缺少 ?no= 参数', 'err');
    return;
  }
  detail = await api.get(`/api/works/${no}`);
  // 多库：算出该条目所属库，顶栏与面包屑都带上 lib，返回时不会掉回默认库
  const libs = await loadLibraries();
  const libKey = matchLibKey(detail.work, libs);
  const dispNo = displayNoOf(detail.work, libKey, libs);
  document.title = `${dispNo} ${detail.work.title.slice(0, 40)} · 阅读 · 文献工作台`;
  $('docTitle').textContent = `${dispNo} · ${detail.work.title}`;
  $('docTitle').title = `${detail.work.title}${libs.byKey?.get?.(libKey) ? `（${libs.byKey.get(libKey).label}）` : ''}`;
  $('docMeta').textContent = [detail.work.authors, detail.work.venue, detail.work.year].filter(Boolean).join(' · ');
  $('crumbWork').href = withLib(`work.html?no=${encodeURIComponent(no)}`, libKey, libs);
  syncLibLinks(libKey, libs);

  if (!detail.asset || detail.asset.fileState !== 'present') {
    toast('该条目还没有本地 PDF，请先在详情页下载', 'warn', 5000);
    return;
  }
  $('btnRaw').href = `/api/assets/${detail.asset.id}/file`;
  $('btnExport').href = `/api/works/${no}/translation/export?bilingual=1`;

  panel = new TranslatePanel($('dstList'), {
    onSelect: (para) => viewer && viewer.scrollToSegment(para.pageNo, para.bbox),
    getPageSize: (pageNo) => pageSizeFromViewer(pageNo),
    // 版式页里的插图：把 PDF 原区域重渲染进右栏的 canvas；viewer 未就绪时退化成占位框
    renderFigure: (pageNo, box, canvas, opts) =>
      viewer && typeof viewer.renderRegion === 'function'
        ? viewer.renderRegion(pageNo, box, canvas, opts)
        : Promise.resolve(false),
    // 公式段：一页几十个，整页只渲染一次再裁切（见 Viewer.renderMathRegions）
    renderMathRegions: (pageNo, items, opts) =>
      viewer && typeof viewer.renderMathRegions === 'function'
        ? viewer.renderMathRegions(pageNo, items, opts)
        : Promise.resolve(false),
  });
  // 阅读器恒为「仅译文」：对照模式已删除，原文只看左侧 PDF
  panel.setMode('dst');
  viewer = new Viewer($('pages'), { scrollHost: $('pdfPane') });
  const savedScale = parseFloat(localStorage.getItem('agentlit.pdfScale'));
  if (savedScale && savedScale > 0) viewer.scale = savedScale;
  await viewer.open(`/api/assets/${detail.asset.id}/file`);
  viewer.onPageChange = updatePdfHud;
  updatePdfHud();
  applyZoomLabel();

  // 记录「最近阅读」，供总览页顶栏「阅读器」入口默认直接续读
  try {
    localStorage.setItem(
      'agentlit.lastReader',
      JSON.stringify({ no, title: detail.work.title || '', ts: Date.now() }),
    );
  } catch {
    /* localStorage 不可用时忽略，不影响阅读 */
  }

  await loadEngines();
  await ensureExtracted();
  await loadSegments();
  await maybeReattachJob();

  chatPanel = new ChatPanel({
    no,
    onCitation: (c) => jumpToCitation(c),
    getSelection: () => readSelection(),
  });
  bind();
  await chatPanel.init();
}

async function loadEngines() {
  const engines = await api.get('/api/translate/engines');
  const sel = $('engine');
  sel.textContent = '';
  const usable = engines.filter((e) => e.configured);
  for (const e of engines) {
    const opt = document.createElement('option');
    opt.value = e.id;
    opt.textContent = `${e.name}${e.configured ? '' : '（未配置）'}`;
    opt.disabled = !e.configured;
    sel.append(opt);
  }
  // 默认跟随设置页选中的翻译引擎（服务端 listEngines 带 current 标记）；
  // 找不到才退回 deepseek / 第一个可用引擎。写死 deepseek 会让用户以为
  // 「刚用同济翻好的页面没译文」——实际是前端在按 deepseek 查缓存。
  const preferred = usable.find((e) => e.current) || usable.find((e) => e.id === 'deepseek') || usable[0];
  if (preferred) {
    sel.value = preferred.id;
    state.engine = preferred.id;
  }
  sel.addEventListener('change', () => {
    state.engine = sel.value;
    loadSegments();
  });
  $('tgtLang').addEventListener('change', () => {
    state.tgtLang = $('tgtLang').value;
    loadSegments();
  });
  if (!usable.length) {
    $('btnTranslate').disabled = true;
    $('dstHint').textContent = '还没有可用引擎：请在「设置」里填 apiKey（或在测试模式下用 mock 引擎）。';
  }
}

/** 没抽取就先把抽取跑起来（同步，1–2s） */
async function ensureExtracted() {
  state.extractStatus = detail.asset.extractStatus;
  const summarize = (s) => `抽取完成：${s.segments} 段 / ${s.pageCount} 页（双栏页 ${s.columnStats ? s.columnStats.twoColumn : '—'}）`;
  if (detail.asset.extractStatus === 'ready') {
    $('progressLine').textContent = `已抽取 · 抽取版本 v${detail.asset.extractVersion}`;
    return;
  }
  $('progressLine').textContent = '正在抽取文本…';
  const out = await api.post(`/api/assets/${detail.asset.id}/extract`, {});
  state.extractStatus = out.extractStatus;
  $('progressLine').textContent = summarize(out);
  if (out.extractStatus === 'needs_ocr') toast('该 PDF 没有文本层（扫描件），本期不做 OCR', 'warn', 6000);
}

async function loadSegments() {
  if (!state.engine) return;
  const query = qs({ withTranslation: 1, engine: state.engine, tgtLang: state.tgtLang });
  const out = await api.get(`/api/works/${no}/segments${query}`);
  // 抽取算法升级后，库里存的还是旧版段落（串栏、逐行碎片、「未翻译」散落）。
  // 这里直接按新算法重抽一次，否则用户永远看到老数据 —— 之前必须手工删库才会变。
  const storedV = Number(out.extractVersion) || 0;
  const currentV = Number(out.extractorVersion) || 0;
  // 用 !== 而不是 < ：老库里 extract_version 曾是「重抽次数」（可能比算法版本大，如 v9），
  // 只有「和当前算法版本不一致」才说明这份段落是别的算法产出的。
  if (out.extractStatus === 'ready' && currentV > 0 && storedV !== currentV && !state.reextracted) {
    state.reextracted = true;
    const hadTranslation = (out.pages || []).some((p) => (p.paras || []).some((x) => x.dst));
    const oldParas = (out.pages || []).reduce((a, p) => a + (p.paras || []).length, 0);
    $('progressLine').textContent = `段落结构已升级（v${storedV} → v${currentV}），正在重排…`;
    try {
      const job = await api.post(`/api/assets/${detail.asset.id}/extract`, { force: true });
      toast(
        `已用新版抽取算法重排：${job.segments} 段（原 ${oldParas} 段），双栏页 ${job.columnStats ? job.columnStats.twoColumn : '—'}`,
        'info',
        6000,
      );
    } catch (e) {
      toast(`重排失败：${e.message}`, 'warn', 6000);
    }
    await loadSegments();
    // 旧译文是按旧段落存的，重排后自然对不上；此前译过的话直接接着译，省一次点击。
    if (hadTranslation) triggerTranslate();
    return;
  }
  panel.render(out.pages || [], { pageFigures: out.pageFigures });
  const { total, done } = panel.stats();
  $('progressLine').textContent = `段落 ${total} · 已译 ${done}`;
}

/** 刷新页面后按 URL 里的 ?job= 重新接上正在跑的任务（进度不丢） */
async function maybeReattachJob() {
  const id = new URL(location.href).searchParams.get('job');
  if (!id) return;
  try {
    const job = await api.get(`/api/jobs/translate/${id}`);
    jobId = job.jobId;
    if (['running', 'queued'].includes(job.status)) subscribe(jobId);
  } catch {
    /* 旧任务可能已随重抽被清理，忽略即可 */
  }
}

function setJobParam(id) {
  const u = new URL(location.href);
  u.searchParams.set('job', String(id));
  history.replaceState(null, '', u.toString());
}

async function triggerTranslate() {
  if (!state.engine) {
    toast('没有可用引擎，请到设置页配置 apiKey', 'warn', 5000);
    return;
  }
  $('btnTranslate').disabled = true;
  try {
    const out = await api.post(`/api/works/${no}/translate`, {
      engine: state.engine,
      tgtLang: state.tgtLang,
      scope: 'all',
      anchorPage: viewer.currentPage,
    });
    jobId = out.jobId;
    setJobParam(jobId);
    toast(out.reused ? '该任务已在队列中，继续跟进进度' : '已开始翻译（按页增量出译文）', 'ok');
    subscribe(jobId);
  } catch (e) {
    toast(`发起翻译失败：${e.message}（${e.code}）`, 'err', 6000);
  } finally {
    $('btnTranslate').disabled = false;
  }
}

async function continueTranslate() {
  if (!state.engine) return;
  try {
    const out = await api.post(`/api/works/${no}/translate`, {
      engine: state.engine,
      tgtLang: state.tgtLang,
      scope: 'all',
      anchorPage: viewer.currentPage,
    });
    jobId = out.jobId;
    setJobParam(jobId);
    toast('继续翻译：已译段落直接命中缓存，不重复计费', 'ok', 4200);
    subscribe(jobId);
  } catch (e) {
    toast(`继续翻译失败：${e.message}`, 'err', 5000);
  }
}

/** 只翻「正在读的这一页 + 下一页」：不用等全文，几秒就能看到中文 */
async function translateCurrentPages() {
  if (!state.engine) {
    toast('没有可用引擎，请到设置页配置 apiKey', 'warn', 5000);
    return;
  }
  const cur = Math.max(1, Number(viewer.currentPage) || 1);
  const pages = [cur, cur + 1];
  const btn = $('btnTranslatePage');
  btn.disabled = true;
  try {
    const out = await api.post(`/api/works/${no}/translate`, {
      engine: state.engine,
      tgtLang: state.tgtLang,
      scope: 'pages',
      pages,
      anchorPage: cur,
    });
    jobId = out.jobId;
    setJobParam(jobId);
    toast(`开始翻译第 ${pages.join('、')} 页（其余页保持原样）`, 'ok');
    subscribe(jobId);
  } catch (e) {
    toast(`发起翻译失败：${e.message}（${e.code}）`, 'err', 6000);
  } finally {
    btn.disabled = false;
  }
}

/**
 * 重试失败段：服务端把「质量闸判定不合格」的段记进 translate_skips 当作终态，
 * 之后每轮翻译都会跳过它们（不再每轮重烧请求）。force=true 会先清空这些记录再重跑。
 */
async function retryFailed() {
  if (!state.engine) {
    toast('没有可用引擎，请到设置页配置 apiKey', 'warn', 5000);
    return;
  }
  const btn = $('btnRetryFailed');
  btn.disabled = true;
  try {
    const out = await api.post(`/api/works/${no}/translate`, {
      engine: state.engine,
      tgtLang: state.tgtLang,
      scope: 'all',
      anchorPage: viewer.currentPage,
      force: true,
    });
    jobId = out.jobId;
    setJobParam(jobId);
    toast('已清空「永久不译」记录，重新尝试上次失败的段落', 'ok', 4600);
    subscribe(jobId);
  } catch (e) {
    toast(`重试失败段失败：${e.message}`, 'err', 5000);
  } finally {
    btn.disabled = false;
  }
}

async function cancelTranslate() {
  if (!jobId) return;
  try {
    const out = await api.post(`/api/jobs/translate/${jobId}/cancel`, {});
    toast(`已取消（保留 ${out.keptSegments} 段译文，可继续翻译）`, 'ok', 4200);
    $('btnCancel').hidden = true;
  } catch (e) {
    toast(`取消失败：${e.message}`, 'err');
  }
}

/* ── AI 精排（版面 agent）：用大模型复核每段的真实角色/层级，刷新排版 ── */
async function triggerRefine() {
  const btn = $('btnRefine');
  btn.disabled = true;
  try {
    // 精排引擎/模型只在设置页里配置（translate.refineEngine / refineModel），
    // 阅读器顶栏选的是「翻译引擎」；带上去会把 GLM 模型名发给 deepseek 之类，
    // 触发 400 model 不匹配。
    const out = await api.post(`/api/works/${no}/layout`, {});
    refineJobId = out.jobId;
    toast('已开始 AI 精排（逐页复核版面）', 'ok');
    subscribeRefine(refineJobId);
  } catch (e) {
    toast(`发起精排失败：${e.message}（${e.code}）`, 'err', 6000);
    btn.disabled = false;
  }
}

async function cancelRefine() {
  if (!refineJobId) return;
  try {
    await api.post(`/api/jobs/layout/${refineJobId}/cancel`, {});
    toast('已取消精排', 'ok', 3000);
  } catch (e) {
    toast(`取消精排失败：${e.message}`, 'err');
  }
}

function subscribeRefine(id) {
  if (refineEs) refineEs.close();
  $('btnRefine').hidden = true;
  $('btnRefineCancel').hidden = false;
  refineEs = new EventSource(`/api/jobs/layout/${id}/events`);
  refineEs.addEventListener('progress', (ev) => {
    try {
      const p = JSON.parse(ev.data);
      $('progressLine').textContent = `AI 精排中… ${p.message || ''}`;
    } catch { /* ignore */ }
  });
  refineEs.addEventListener('done', async (ev) => {
    const p = JSON.parse(ev.data);
    const applied = p.applied || 0;
    const errs = (p.errors && p.errors.length) || 0;
    $('progressLine').textContent =
      `精排完成：复核 ${p.requested || 0} 块，修正 ${applied} 块${errs ? `，失败 ${errs} 批` : ''}`;
    refineEs.close();
    refineEs = null;
    $('btnRefine').hidden = false;
    $('btnRefineCancel').hidden = true;
    $('btnRefine').disabled = false;
    await loadSegments(); // 拉回新 role/tier/align 并重新排版
    toast('排版已按精排结果刷新', 'ok');
  });
  refineEs.addEventListener('error', (ev) => {
    if (ev && ev.data) {
      try {
        const p = JSON.parse(ev.data);
        toast(`精排出错：${p.code} ${p.message}`, 'err', 6000);
      } catch { /* ignore */ }
    }
    $('btnRefine').hidden = false;
    $('btnRefineCancel').hidden = true;
    $('btnRefine').disabled = false;
  });
  refineEs.onerror = () => {
    // EventSource 自带重连；关闭后由 done/error 收尾
  };
}

function subscribe(id) {
  if (es) es.close();
  $('btnCancel').hidden = false;
  es = new EventSource(`/api/jobs/translate/${id}/events`);
  let lastDone = -1;
  es.addEventListener('progress', (ev) => {
    const p = JSON.parse(ev.data);
    const pct = p.totalSegments ? Math.round((p.doneSegments / p.totalSegments) * 100) : 0;
    $('progressLine').textContent = `翻译中 ${pct}% · ${p.doneSegments}/${p.totalSegments} 段 · 页 ${p.donePages || 0}/${p.totalPages || '—'} · 请求 ${p.requests ?? 0}`;
    if (typeof p.doneSegments === 'number') {
      if (lastDone >= 0 && p.doneSegments < lastDone) {
        // 进度回退说明服务端重排了 —— 直接刷新一次真实状态，不在前端猜
        loadSegments();
      }
      lastDone = p.doneSegments;
    }
  });
  es.addEventListener('page', async (ev) => {
    const page = JSON.parse(ev.data);
    panel.appendPage(page);
    const { total, done } = panel.stats();
    $('progressLine').textContent = `段落 ${total} · 已译 ${done}`;
  });
  es.addEventListener('done', async (ev) => {
    const p = JSON.parse(ev.data);
    const st = p.status || (p.failedSegments > 0 ? (p.doneSegments > 0 ? 'partial' : 'failed') : 'done');
    const label = st === 'failed' ? '失败' : st === 'partial' ? '部分完成' : '完成';
    $('progressLine').textContent = `${label}：${p.doneSegments}/${p.totalSegments} 段（失败 ${p.failedSegments}），请求 ${p.requests ?? 0}，缓存命中 ${p.cacheHits ?? 0}`;
    es.close();
    es = null;
    $('btnCancel').hidden = true;
    await loadSegments();
    if (st === 'failed') toast(`翻译失败：${p.errorMessage || '全部批次失败'}`, 'err', 6000);
    else if (st === 'partial') toast(`翻译部分完成（失败 ${p.failedSegments} 段）`, 'warn', 5000);
    else toast('翻译完成', 'ok');
  });
  es.addEventListener('paused', async () => {
    toast('已暂停（已译段落保留）', 'info');
    es.close();
    es = null;
    $('btnCancel').hidden = true;
    await loadSegments();
  });
  es.addEventListener('error', (ev) => {
    if (ev && ev.data) {
      try {
        const p = JSON.parse(ev.data);
        toast(`翻译出错：${p.code} ${p.message}`, 'err', 6000);
      } catch {
        /* ignore */
      }
    }
    $('btnCancel').hidden = true;
  });
  es.onerror = () => {
    // EventSource 自带重连；这里只在关闭后提示
  };
}

/** 点引用 chip：取该段的 bbox 后滚页 + 高亮 */
async function jumpToCitation(citation) {
  try {
    const out = await api.get(
      `/api/works/${encodeURIComponent(no)}/segments?from=${citation.segmentId}&to=${citation.segmentId}`,
    );
    const para = out.pages && out.pages[0] && out.pages[0].paras[0];
    if (!para) {
      toast('引用段落已不存在（可能重抽过）', 'warn');
      return;
    }
    await viewer.scrollToSegment(para.pageNo, para.bbox);
  } catch (e) {
    toast(`跳转失败：${e.message}`, 'err');
  }
}

/** 读当前正文选区（只取文字与当前页；不做文本→段的猜测） */
function readSelection() {
  const text = String(window.getSelection ? window.getSelection().toString() : '').trim();
  if (!text) return null;
  return { pageNo: viewer.currentPage, segmentIds: [], text: text.slice(0, 2000) };
}

/* ── PDF 阅读 HUD：页码翻页 + 缩放 ───────────────────────── */
function updatePdfHud() {
  if (!viewer) return;
  $('pdfPageLabel').textContent = `${viewer.currentPage} / ${viewer.numPages}`;
  $('pdfPrev').disabled = viewer.currentPage <= 1;
  $('pdfNext').disabled = viewer.currentPage >= viewer.numPages;
}
function applyZoomLabel() {
  if (viewer) $('zoomVal').textContent = `${Math.round(viewer.scale * 100)}%`;
}

/**
 * 从 viewer 的 viewport 反推 PDF 点尺寸：viewport 是「PDF 点 × viewer.scale」。
 * 版式页按这个尺寸决定纸的宽高比，PDF 缩放（setScale）不影响结果。
 */
function pageSizeFromViewer(pageNo) {
  if (!viewer) return null;
  // 新 viewer 直接给出 PDF 点尺寸（含 rotate），比拿 viewport 反推更准
  if (typeof viewer.pageSizePt === 'function') {
    const size = viewer.pageSizePt(pageNo);
    if (size && Number.isFinite(size.width) && Number.isFinite(size.height)) return size;
  }
  if (!viewer.pageEls) return null;
  const entry = viewer.pageEls.get(pageNo);
  if (!entry || !entry.viewport) return null;
  const scale = viewer.scale > 0 ? viewer.scale : 1;
  return { width: entry.viewport.width / scale, height: entry.viewport.height / scale };
}
async function changeZoom(delta) {
  await viewer.setScale(+(viewer.scale + delta).toFixed(2));
  localStorage.setItem('agentlit.pdfScale', String(viewer.scale));
  applyZoomLabel();
}

/* ── 面板左右拖拽调节 ───────────────────────────────────── */
function setupSplitter() {
  const splitter = $('paneSplitter');
  const main = $('main');
  const saved = localStorage.getItem('agentlit.pdfFrac');
  if (saved) main.style.setProperty('--pdf-frac', saved);

  const setFrac = (frac) => {
    frac = Math.min(0.8, Math.max(0.2, frac));
    main.style.setProperty('--pdf-frac', `${(frac * 100).toFixed(1)}%`);
    localStorage.setItem('agentlit.pdfFrac', `${(frac * 100).toFixed(1)}%`);
  };
  splitter.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const onMove = (ev) => {
      const rect = main.getBoundingClientRect();
      setFrac((ev.clientX - rect.left) / rect.width);
    };
    const onUp = () => {
      document.body.classList.remove('col-resizing');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    document.body.classList.add('col-resizing');
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });
  splitter.addEventListener('keydown', (e) => {
    const cur = parseFloat(getComputedStyle(main).getPropertyValue('--pdf-frac')) / 100 || 0.6;
    if (e.key === 'ArrowLeft') { setFrac(cur - 0.03); e.preventDefault(); }
    else if (e.key === 'ArrowRight') { setFrac(cur + 0.03); e.preventDefault(); }
  });
}

/* ── 译文字号调节（带百分比显示 + 持久化 + 快捷键）────────── */
function setupFontScale() {
  const dstPane = $('dstPane');
  let fontScale = parseFloat(localStorage.getItem('agentlit.dstScale')) || 1;
  const apply = () => {
    dstPane.style.setProperty('--dst-scale', String(fontScale));
    $('fontVal').textContent = `${Math.round(fontScale * 100)}%`;
    // 版式页的字号按 --dst-scale 重算，段落高度会变，需要重排（保持阅读位置）
    if (panel) panel.relayoutAll();
  };
  const up = () => { fontScale = Math.min(1.3, +(fontScale + 0.1).toFixed(2)); apply(); localStorage.setItem('agentlit.dstScale', String(fontScale)); };
  const down = () => { fontScale = Math.max(0.85, +(fontScale - 0.1).toFixed(2)); apply(); localStorage.setItem('agentlit.dstScale', String(fontScale)); };
  const reset = () => { fontScale = 1; apply(); localStorage.setItem('agentlit.dstScale', String(fontScale)); };
  $('fontUp').addEventListener('click', up);
  $('fontDown').addEventListener('click', down);
  $('fontReset').addEventListener('click', reset);
  apply();

  // Ctrl/Cmd + +/-/0 调节译文（焦点在输入框时不拦截，避免影响聊天输入）
  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    const ae = document.activeElement;
    if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable)) return;
    if (e.key === '+' || e.key === '=') { e.preventDefault(); up(); }
    else if (e.key === '-' || e.key === '_') { e.preventDefault(); down(); }
    else if (e.key === '0') { e.preventDefault(); reset(); }
  });
}

/* ── 译文搜索 + 定位当前页 ──────────────────────────────── */
function setupDstSearch() {
  const input = $('dstSearch');
  const onInput = debounce(() => {
    const q = input.value.trim().toLowerCase();
    const paras = document.querySelectorAll('#dstList .dst-para');
    let first = null;
    paras.forEach((p) => {
      const hit = !q || (p.textContent || '').toLowerCase().includes(q);
      p.classList.toggle('dim', !hit);
      if (hit && !first) first = p;
    });
    if (first && q) first.scrollIntoView({ block: 'center' });
  }, 200);
  input.addEventListener('input', onInput);

  $('dstLocate').addEventListener('click', () => {
    const page = viewer ? viewer.currentPage : 1;
    const title = [...document.querySelectorAll('#dstList .dst-page-title')]
      .find((el) => el.textContent.includes(`第 ${page} 页`));
    if (title) title.scrollIntoView({ block: 'start' });
    else toast(`第 ${page} 页还没有译文`, 'info');
  });
}

/* ── 对话抽屉宽度拖拽调节 ─────────────────────────────── */
function setupChatResize() {
  const resizer = $('chatResizer');
  const root = document.documentElement;
  const saved = localStorage.getItem('agentlit.chatW');
  const clamp = (w) => Math.max(380, Math.min(760, window.innerWidth * 0.72, w));
  if (saved) root.style.setProperty('--chat-w', `${clamp(parseFloat(saved) || 460)}px`);
  const apply = (w) => root.style.setProperty('--chat-w', `${clamp(w)}px`);
  const persist = () =>
    localStorage.setItem('agentlit.chatW', getComputedStyle(root).getPropertyValue('--chat-w').trim());

  resizer.addEventListener('mousedown', (e) => {
    e.preventDefault();
    document.body.classList.add('col-resizing');
    const onMove = (ev) => apply(window.innerWidth - ev.clientX);
    const onUp = () => {
      document.body.classList.remove('col-resizing');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      persist();
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });
  resizer.addEventListener('keydown', (e) => {
    const cur = parseFloat(getComputedStyle(root).getPropertyValue('--chat-w')) || 460;
    if (e.key === 'ArrowLeft') { apply(cur + 24); e.preventDefault(); }
    else if (e.key === 'ArrowRight') { apply(cur - 24); e.preventDefault(); }
    else return;
    persist();
  });
}

function setupFullscreen() {
  const btn = $('btnFullscreen');
  if (!btn) return; // 工具栏按钮还没上线时静默跳过，避免 boot() 直接抛错
  const root = document.documentElement;
  const isFallback = () => document.body.classList.contains('fs-fallback');
  const isFull = () => Boolean(document.fullscreenElement) || isFallback();

  // 原生全屏由 <html>.reader-fullscreen 驱动，回退模式由 <body>.fs-fallback 驱动
  const sync = () => {
    const native = Boolean(document.fullscreenElement);
    root.classList.toggle('reader-fullscreen', native);
    const on = native || isFallback();
    btn.setAttribute('aria-pressed', String(on));
    btn.title = on ? '退出全屏（Esc）' : '全屏阅读（Esc 退出）';
    // 顶栏隐藏/恢复后，工具条高度与对话抽屉起点都变了，通知布局相关逻辑重算
    document.dispatchEvent(new CustomEvent('reader:layout-change'));
  };

  const enterFallback = () => {
    document.body.classList.add('fs-fallback');
    sync();
  };

  const exitFull = () => {
    document.body.classList.remove('fs-fallback');
    const p = document.fullscreenElement ? document.exitFullscreen?.() : null;
    if (p && typeof p.catch === 'function') p.catch(() => {});
    sync();
  };

  const enterFull = () => {
    if (!root.requestFullscreen) {
      enterFallback();
      return;
    }
    let p;
    try {
      // navigationUI 部分浏览器不认：抛错或被拒都退化成 CSS 全屏
      p = root.requestFullscreen({ navigationUI: 'hide' });
    } catch {
      enterFallback();
      return;
    }
    // 老实现返回 undefined（无 Promise），此时交给 fullscreenchange 回写状态
    if (p && typeof p.catch === 'function') p.catch(enterFallback);
  };

  btn.addEventListener('click', () => {
    if (isFull()) exitFull();
    else enterFull();
  });

  // 原生全屏状态变化（含浏览器 Esc 退出）时回写类名与按钮状态
  document.addEventListener('fullscreenchange', sync);
  document.addEventListener('fullscreenerror', enterFallback);

  // Esc 退出：原生全屏浏览器自己会退，这里主要兜 CSS 回退模式
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !isFull()) return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    exitFull();
  });

  sync();
}

/* ── 阅读器外观：译文页面缩放 / 主题 / 工具条自动隐藏 / 快捷键 ─────────
   工具条里的新控件由 reader.html 并行改造提供，可能还没上线：
   本节一律「元素不存在就跳过」，HTML/CSS 到位后自动生效。 */
function setupReaderChrome() {
  const root = document.documentElement;
  const ZOOM_KEY = 'agentlit.dstZoom';
  const THEME_KEY = 'agentlit.theme';
  const AUTO_KEY = 'agentlit.toolbarAuto';
  const THEMES = ['paper', 'sepia', 'green', 'dim'];
  const KEYS_HINT = 'F 全屏 · H 自动隐藏工具栏 · P 隐藏/显示原文 · U 原文跟随主题 · +/−/0 译文缩放 · T 切主题 · ←/→ 翻页 · Esc 退出全屏';

  /* 译文页面缩放：比例由 panel.setDstZoom() 落到右侧版式页，这里只管状态、文案与存取 */
  function clampZoom(v) {
    if (!Number.isFinite(v)) return 1;
    return Math.min(1.8, Math.max(0.7, Math.round(v * 10) / 10));
  }
  let dstZoom = clampZoom(parseFloat(localStorage.getItem(ZOOM_KEY)));
  function applyZoom(v, persist = true) {
    dstZoom = clampZoom(v);
    // 不要自己改 DOM 字号：版式页缩放统一交给 TranslatePanel（方法可能还没上线）
    if (panel && typeof panel.setDstZoom === 'function') panel.setDstZoom(dstZoom);
    const label = $('dstZoomReset');
    if (label) label.textContent = `${Math.round(dstZoom * 100)}%`;
    if (persist) localStorage.setItem(ZOOM_KEY, String(dstZoom));
  }

  /* 主题：localStorage 优先；没存过就沿用 <html data-theme>（服务端写死的），再退 paper */
  function applyTheme(v, persist = true) {
    const theme = v || 'paper';
    root.dataset.theme = theme;
    const sel = $('themeSel');
    if (sel) sel.value = theme;
    if (persist) localStorage.setItem(THEME_KEY, theme);
  }
  function cycleTheme() {
    const i = THEMES.indexOf(root.dataset.theme || 'paper');
    applyTheme(THEMES[(i + 1) % THEMES.length]);
  }
  const savedTheme = localStorage.getItem(THEME_KEY);
  const bootTheme = THEMES.includes(savedTheme) ? savedTheme : root.dataset.theme || 'paper';

  /* 专注模式：隐藏左侧原文，译文铺满（pdf-hidden 只切类，布局交给 CSS） */
  const PDF_KEY = 'agentlit.pdfHidden';
  let pdfHidden = localStorage.getItem(PDF_KEY) === 'on'; // 默认显示原文

  /* 原文是否跟随主题染色（关掉时 PDF 保持白纸、夜间只压亮度） */
  const PDF_THEME_KEY = 'agentlit.pdfTheme';
  let pdfTheme = localStorage.getItem(PDF_THEME_KEY) !== 'off';
  function setPdfTheme(on, persist = true) {
    pdfTheme = Boolean(on);
    root.classList.toggle('pdf-plain', !pdfTheme);
    const btn = $('btnPdfTheme');
    if (btn) {
      btn.setAttribute('aria-pressed', String(pdfTheme));
      btn.title = pdfTheme ? '原文跟随主题：开（U 切换）' : '原文跟随主题：关（U 切换）';
    }
    if (persist) localStorage.setItem(PDF_THEME_KEY, pdfTheme ? 'on' : 'off');
  }
  function setPdfHidden(on, persist = true) {
    pdfHidden = Boolean(on);
    // 切模式会让译文纸重新排版（宽度变了），先记住阅读进度再按比例还原，避免跳回顶部
    const pane = $('dstPane');
    const maxScroll = pane ? Math.max(0, pane.scrollHeight - pane.clientHeight) : 0;
    const ratio = pane && maxScroll > 0 ? pane.scrollTop / maxScroll : 0;
    root.classList.toggle('pdf-hidden', pdfHidden);
    const btn = $('btnPdfToggle');
    if (btn) {
      btn.setAttribute('aria-pressed', String(pdfHidden));
      btn.title = pdfHidden ? '显示左侧原文（P）' : '隐藏左侧原文，译文铺满（P）';
    }
    if (persist) localStorage.setItem(PDF_KEY, pdfHidden ? 'on' : 'off');
    if (panel && typeof panel.relayoutAll === 'function') panel.relayoutAll();
    if (pane) {
      requestAnimationFrame(() => {
        const max = Math.max(0, pane.scrollHeight - pane.clientHeight);
        pane.scrollTop = Math.round(ratio * max);
      });
    }
  }

  /* 工具条自动隐藏（默认 on）：平时收起把高度让给正文，鼠标移到窗口最上方才滑出。
     工具条在 autohide 模式是 fixed 悬浮层（见 reader.css），滑出/收起都不改正文高度，
     所以鼠标「蹭」到顶部不会让正在读的段落跳一下。
     toolbar-autohide = 模式开启，toolbar-hidden = 此刻收起。 */
  const TOP_EDGE = 12;    // 鼠标进入窗口顶端这 12px 就唤出
  const HIDE_DELAY = 220; // 离开后稍等一下再收，避免贴着边缘来回抖
  let autoOn = localStorage.getItem(AUTO_KEY) !== 'off'; // 默认 on
  const toolbarEl = document.querySelector('.reader-toolbar');
  const topbarEl = document.querySelector('header.topbar');
  let hideTimer = 0;

  function revealToolbar() {
    if (hideTimer) { clearTimeout(hideTimer); hideTimer = 0; }
    root.classList.remove('toolbar-hidden');
  }
  function concealToolbar() {
    if (!autoOn) return;
    root.classList.add('toolbar-hidden');
  }
  /* 焦点还在输入框 / 下拉里（原生弹层可能盖住鼠标）时先别收 */
  function toolbarHasFormFocus() {
    const a = document.activeElement;
    return Boolean(a && toolbarEl && toolbarEl.contains(a) && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName));
  }
  function scheduleConceal() {
    if (!autoOn || hideTimer) return;
    hideTimer = setTimeout(() => {
      hideTimer = 0;
      if (!autoOn) return;
      if (toolbarEl && toolbarEl.matches(':hover')) return; // 鼠标还停在工具条上
      if (toolbarHasFormFocus()) return;
      concealToolbar();
    }, HIDE_DELAY);
  }
  function setAutoMode(on, persist = true) {
    autoOn = Boolean(on);
    root.classList.toggle('toolbar-autohide', autoOn);
    if (autoOn) concealToolbar(); else revealToolbar();
    const btn = $('btnAutoHide');
    if (btn) {
      btn.setAttribute('aria-pressed', String(autoOn));
      btn.title = autoOn
        ? '自动隐藏：已开（鼠标移到窗口顶部才出现，点这里或按 H 关闭）'
        : '自动隐藏：已关（工具条常显，点这里或按 H 开启）';
    }
    if (persist) localStorage.setItem(AUTO_KEY, autoOn ? 'on' : 'off');
    // 工具条从「占一行」变成「悬浮」会改变右侧抽屉的起始位置，通知 bind() 重算
    document.dispatchEvent(new CustomEvent('reader:layout-change'));
  }

  // 先恢复上次的状态（此时 panel 已建好，缩放能直接生效）
  applyZoom(dstZoom, false);
  applyTheme(bootTheme, false);
  setAutoMode(autoOn, false);
  setPdfHidden(pdfHidden, false);
  setPdfTheme(pdfTheme, false);

  // 工具条按钮（HTML 同事没上线前全部安全跳过）
  const autoBtn = $('btnAutoHide');
  if (autoBtn) autoBtn.addEventListener('click', () => setAutoMode(!autoOn));
  const zoomOutBtn = $('dstZoomOut');
  if (zoomOutBtn) zoomOutBtn.addEventListener('click', () => applyZoom(dstZoom - 0.1));
  const zoomInBtn = $('dstZoomIn');
  if (zoomInBtn) zoomInBtn.addEventListener('click', () => applyZoom(dstZoom + 0.1));
  const zoomResetBtn = $('dstZoomReset');
  if (zoomResetBtn) zoomResetBtn.addEventListener('click', () => applyZoom(1));
  const themeSel = $('themeSel');
  if (themeSel) themeSel.addEventListener('change', () => applyTheme(themeSel.value));
  const keysBtn = $('btnKeys');
  if (keysBtn) keysBtn.addEventListener('click', () => toast(KEYS_HINT, 'info', 6000));
  const pdfBtn = $('btnPdfToggle');
  if (pdfBtn) pdfBtn.addEventListener('click', () => setPdfHidden(!pdfHidden));
  const pdfThemeBtn = $('btnPdfTheme');
  if (pdfThemeBtn) pdfThemeBtn.addEventListener('click', () => setPdfTheme(!pdfTheme));

  // 鼠标位置驱动（不再跟滚动走）：到窗口最上方 → 滑出；离开工具条 → 稍等再收起。
  // 非全屏时站点顶栏是吸顶的一条，鼠标停在它上面也算「到了最上面」；
  // 全屏时 header.topbar 是 display:none，matches(':hover') 恒为 false，不用特判。
  function pointerAtTop(e) {
    if (e.clientY <= TOP_EDGE) return true;
    if (toolbarEl && toolbarEl.matches(':hover')) return true;
    if (topbarEl && topbarEl.matches(':hover')) return true;
    return false;
  }
  window.addEventListener('mousemove', (e) => {
    if (!autoOn) return;
    if (pointerAtTop(e)) { revealToolbar(); return; }
    if (toolbarHasFormFocus()) return;
    scheduleConceal();
  }, { passive: true });
  // 鼠标移到别的窗口 / 别的屏时不跟着事件走，这里补一刀，免得工具条一直挂着
  document.addEventListener('mouseleave', () => scheduleConceal());
  // Tab 焦点进入工具条也唤出（纯键盘阅读时不然会摸不到它）
  if (toolbarEl) toolbarEl.addEventListener('focusin', revealToolbar);

  // 全局快捷键：输入控件内、Ctrl/Cmd/Alt 组合一律不接管（避开已有字号快捷键）
  // Esc 由 setupFullscreen() 处理，这里不重复拦截。
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    if (e.key === 'h' || e.key === 'H') { e.preventDefault(); setAutoMode(!autoOn); }
    else if (e.key === 'f' || e.key === 'F') { e.preventDefault(); const btn = $('btnFullscreen'); if (btn) btn.click(); }
    else if (e.key === '+' || e.key === '=') { e.preventDefault(); applyZoom(dstZoom + 0.1); }
    else if (e.key === '-') { e.preventDefault(); applyZoom(dstZoom - 0.1); }
    else if (e.key === '0') { e.preventDefault(); applyZoom(1); }
    else if (e.key === 't' || e.key === 'T') { e.preventDefault(); cycleTheme(); }
    else if (e.key === 'p' || e.key === 'P') { e.preventDefault(); setPdfHidden(!pdfHidden); }
    else if (e.key === 'u' || e.key === 'U') { e.preventDefault(); setPdfTheme(!pdfTheme); }
    else if (e.key === '?') { e.preventDefault(); toast(KEYS_HINT, 'info', 6000); }
  });
}

function bind() {
  // 对话改为右侧常驻抽屉：用侧边按钮展开/收起，PDF 与译文常驻可见
  $('chatToggle').addEventListener('click', () => {
    const open = document.body.classList.toggle('chat-open');
    $('chatToggle').setAttribute('aria-expanded', String(open));
    $('chatDrawer').setAttribute('aria-hidden', String(!open));
  });
  $('chatClose').addEventListener('click', () => {
    document.body.classList.remove('chat-open', 'chat-full');
    $('chatToggle').setAttribute('aria-expanded', 'false');
    $('chatDrawer').setAttribute('aria-hidden', 'true');
  });

  // 对话抽屉从工具条下方开始，避免打开对话时遮住翻译/导出等工具条入口。
  // 全屏时站点顶栏（header.topbar）被隐藏，这里按「顶栏实际可见高度」算，别写死 50px。
  const syncDrawerTop = () => {
    const tb = document.querySelector('.reader-toolbar');
    if (!tb) return;
    const hdr = document.querySelector('header.topbar');
    const full =
      document.documentElement.classList.contains('reader-fullscreen') ||
      document.body.classList.contains('fs-fallback');
    const hdrH = !full && hdr ? hdr.getBoundingClientRect().height : 0;
    // 自动隐藏模式（默认）下工具条是悬浮层，不占正文高度：抽屉直接从顶栏下面开始
    const overlay = document.documentElement.classList.contains('toolbar-autohide');
    const tbH = overlay ? 0 : tb.offsetHeight;
    document.documentElement.style.setProperty('--drawer-top', `${Math.round(hdrH + tbH)}px`);
  };
  syncDrawerTop();
  window.addEventListener('resize', syncDrawerTop);
  // 全屏切换会隐藏顶栏：让 setupFullscreen 的 sync() 顺带重算抽屉偏移
  document.addEventListener('reader:layout-change', syncDrawerTop);

  // PDF 翻页 / 缩放
  $('pdfPrev').addEventListener('click', () => viewer.goToPage(viewer.currentPage - 1));
  $('pdfNext').addEventListener('click', () => viewer.goToPage(viewer.currentPage + 1));
  $('zoomIn').addEventListener('click', () => changeZoom(0.15));
  $('zoomOut').addEventListener('click', () => changeZoom(-0.15));
  setupSplitter();
  setupFontScale();
  setupDstSearch();
  setupChatResize();
  setupFullscreen();
  setupReaderChrome();

  $('btnTranslate').addEventListener('click', triggerTranslate);
  $('btnTranslatePage').addEventListener('click', translateCurrentPages);
  $('btnRetryFailed').addEventListener('click', retryFailed);
  $('btnContinue').addEventListener('click', continueTranslate);
  $('btnCancel').addEventListener('click', cancelTranslate);
  $('btnRefine').addEventListener('click', triggerRefine);
  $('btnRefineCancel').addEventListener('click', cancelRefine);

  // 版式（按 bbox 还原）/ 线性（原来的段落流）切换，选择记在 localStorage
  const renderBtn = $('btnRender');
  if (renderBtn) {
    const syncRenderBtn = () => {
      const isLayout = panel.renderMode === 'layout';
      renderBtn.textContent = isLayout ? '版式' : '线性';
      renderBtn.setAttribute('aria-pressed', String(isLayout));
      renderBtn.title = isLayout
        ? '当前按原版式还原；点击切换为线性段落流'
        : '当前为线性段落流；点击切换为按原版式还原';
    };
    renderBtn.addEventListener('click', () => {
      panel.setRenderMode(panel.renderMode === 'layout' ? 'flow' : 'layout');
      syncRenderBtn();
    });
    syncRenderBtn();
  }


  // 深链：?chat=1 直接展开右侧对话（用于分享/截图/快速提问）
  if (new URL(location.href).searchParams.get('chat') === '1') {
    document.body.classList.add('chat-open');
    $('chatToggle').setAttribute('aria-expanded', 'true');
    $('chatDrawer').setAttribute('aria-hidden', 'false');
  }
}

boot().catch((e) => toast(`初始化失败：${e.message}`, 'err', 6000));
