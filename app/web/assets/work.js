/**
 * 详情页：元数据 / 贡献定位 / 本地 PDF 状态与动作 / 字段级编辑（写锁定）/ 下载进度轮询。
 * 多库口径：
 *   · URL 仍只用全局唯一的 no（"4.13" / "ML-1.1"）；
 *   · 展示用库内编号 displayNo（"1.1"），旁边小字标注全局编号；
 *   · 面包屑与「返回清单」都带上所属库的 lib 参数，回到列表时不会串库。
 */
import { api, uploadPdf } from './api.js';
import { el, toast, fmtBytes, fmtTime, openModal, closeModal, bindModalLightDismiss } from './ui.js';
import { loadLibraries, libLabel, libBadge, withLib, syncLibLinks } from './libraries.js';
import { searchLinks } from './refs.js';

// 常见类型只作为「候选」，不是白名单：数据里有「顶会 / 奠基 / 经典 / 综述 / 预印本/技术报告」等，
// 编辑框用 input[list]，既能选常见值，也能填任意新值或留空。
const TYPE_HINTS = ['期刊', '会议', '顶会', '专著', '预印本', '预印本/技术报告', '综述', '经典', '奠基', '非同行评审'];

const FIELDS = [
  { key: 'title', label: '标题', type: 'text' },
  { key: 'authors', label: '作者', type: 'text' },
  { key: 'year', label: '年份', type: 'number' },
  { key: 'venue', label: '出处', type: 'text' },
  { key: 'type', label: '类型', type: 'combo', options: TYPE_HINTS },
  { key: 'arxivId', label: 'arXiv', type: 'text' },
  { key: 'doi', label: 'DOI', type: 'text' },
  { key: 'isbn', label: 'ISBN', type: 'text' },
  { key: 'link', label: '链接', type: 'text' },
  { key: 'note', label: '贡献定位', type: 'textarea' },
];

const $ = (id) => document.getElementById(id);
const no = new URL(location.href).searchParams.get('no') || '';
let detail = null;
let libs = null;
let lockSet = new Set();
let unlockSet = new Set();
let pollTimer = null;
const ACTIVE = new Set(['queued', 'resolving', 'downloading', 'verifying']);

/** 这条文献属于哪个库：后端字段优先，否则按 no 的前缀兜底（兼容改造中的后端） */
function libKeyOf(w) {
  if (w && w.libraryKey) return w.libraryKey;
  const text = String((w && w.no) || no || '');
  let hit = (libs && libs.default) || 'agentwf';
  let len = 0;
  for (const it of (libs && libs.items) || []) {
    if (it.prefix && text.startsWith(it.prefix) && it.prefix.length > len) {
      hit = it.key;
      len = it.prefix.length;
    }
  }
  return hit;
}

function displayNoOf(w, libKey) {
  if (w && w.displayNo) return String(w.displayNo);
  const def = libs && libs.byKey.get(libKey);
  const text = String((w && w.no) || no || '');
  if (def && def.prefix && text.startsWith(def.prefix)) return text.slice(def.prefix.length);
  return text;
}

/** 列表页链接：保留库（默认库不写参数）与可选专题 */
function listHref(libKey, sectionNo) {
  const base = sectionNo ? `index.html?sectionNo=${encodeURIComponent(sectionNo)}` : 'index.html';
  return withLib(base, libKey, libs);
}

/** 核验状态徽章：与列表页同一套关键字上色规则 */
function verifyBadge(status) {
  const text = String(status || '').trim();
  if (!text) return null;
  let cls = 'v-idle';
  if (/已核验|已确认|已验证|已核实|通过/.test(text)) cls = 'v-ok';
  else if (/无\s*DOI|无doi|缺\s*DOI|无链接/i.test(text)) cls = 'v-idle';
  else if (/待核验|待确认|存疑|待查|不完整/.test(text)) cls = 'v-warn';
  else if (/错误|失败|不通过|异常/.test(text)) cls = 'v-err';
  return el('span', { class: `verify-badge ${cls}`, text, title: `核验状态：${text}` });
}

async function load() {
  libs = await loadLibraries();
  if (!no) {
    toast('缺少 ?no= 参数', 'err');
    return;
  }
  detail = await api.get(`/api/works/${encodeURIComponent(no)}`);
  render();
  if (detail.downloadJob && ACTIVE.has(detail.downloadJob.status)) startPolling();
}

function render() {
  const w = detail.work;
  const libKey = libKeyOf(w);
  const displayNo = displayNoOf(w, libKey);
  const locked = (w.fieldsLocked || []).slice();
  const title = String(w.title || '').trim();

  document.title = `${displayNo} ${title.slice(0, 40)} · 文献工作台`;

  // 面包屑：库 · 专题 · 编号（库与专题都可点回列表，且带上 lib）
  const crumb = $('crumb');
  crumb.textContent = '';
  crumb.append(
    el('a', { href: listHref(libKey, ''), text: libLabel(libKey, libs), title: '回到该库清单' }),
    document.createTextNode(' · '),
    el('a', {
      href: listHref(libKey, w.sectionNo),
      text: w.section || '未分专题',
      title: '回到该库这个专题',
    }),
    document.createTextNode(` · ${displayNo}`),
  );
  syncLibLinks(libKey, libs);

  // 标题主行 + 中文副标题
  $('workTitle').textContent = title || '(无标题)';
  const zh = $('workTitleZh');
  zh.textContent = w.titleZh || '';
  zh.hidden = !w.titleZh;

  const kv = $('metaKv');
  kv.textContent = '';
  const add = (k, v) => {
    kv.append(el('dt', { text: k }), el('dd', {}, [typeof v === 'string' ? document.createTextNode(v) : v]));
  };
  // 编号：展示库内编号，全局 no 降为旁边的小字（后端未就绪时两者相同，也不重复显示）
  add(
    '编号',
    el('span', { class: 'row', style: 'gap:8px' }, [
      el('span', { text: displayNo, class: 'mono' }),
      String(w.no) && String(w.no) !== displayNo
        ? el('span', { class: 'hint', text: `全局 ${w.no}`, title: 'URL 与接口里使用的全局唯一编号' })
        : null,
    ]),
  );
  add(
    '文献库',
    el('span', { class: 'row', style: 'gap:8px' }, [libBadge(libKey, libs), el('span', { text: libLabel(libKey, libs) })]),
  );
  add('专题', w.section || '—');
  if (w.titleZh) add('中文标题', w.titleZh);
  if (w.terms)
    add(
      '术语标签',
      el(
        'span',
        { class: 'terms', title: '清单里的中文术语串，用于中文检索定位' },
        String(w.terms)
          .split('·')
          .map((t) => t.trim())
          .filter(Boolean)
          .map((t) => el('span', { class: 'term', text: t })),
      ),
    );
  if (w.verifyStatus)
    add('核验状态', el('span', { class: 'row', style: 'gap:8px' }, [verifyBadge(w.verifyStatus)]));
  add('作者', w.authors || '—');
  add('标题', w.title || '—');
  add('年份', w.year ? String(w.year) : '—');
  add('出处', w.venue || '—');
  add('类型', String(w.type || '').trim() || '—');
  add(
    'arXiv',
    w.arxivId
      ? el('a', { href: `https://arxiv.org/abs/${w.arxivId}`, target: '_blank', rel: 'noreferrer', text: w.arxivId })
      : '—',
  );
  add(
    'DOI',
    w.doi
      ? el('a', { href: `https://doi.org/${w.doi}`, target: '_blank', rel: 'noreferrer', text: w.doi })
      : '—',
  );
  add('ISBN', w.isbn || '—');
  add('链接', w.link ? el('a', { href: w.link, target: '_blank', rel: 'noreferrer', text: w.link }) : '—');
  // 清单里只有题录、没有任何可跳转标识时，给一条「去学术搜索按标题找原文」的兜底；
  // 有 DOI / arXiv / 链接时不加这一行，避免和上面的直达入口重复。
  if (!w.doi && !w.arxivId && !w.link) {
    add(
      '原文检索',
      el(
        'span',
        { class: 'row', style: 'gap:12px' },
        searchLinks(w).map((it) =>
          el('a', { href: it.href, target: '_blank', rel: 'noreferrer', text: it.label, title: it.title }),
        ),
      ),
    );
  }
  add('数据来源', w.sourceNote || '—');
  add('字段锁', locked.length ? locked.join(', ') : '（无）');

  // 已有任一可跳转标识时不需要补全按钮；三个都空时才给入口
  const enrichBtn = $('btnEnrichWork');
  if (enrichBtn) enrichBtn.hidden = !!(w.doi || w.arxivId || w.link);

  $('noteBody').textContent = w.note || '（无贡献定位）';

  renderIntro();
  renderFile();
  renderEdit();
}

function renderFile() {
  const a = detail.asset;
  const job = detail.downloadJob;
  const badge = $('fileBadge');
  const info = $('fileInfo');
  const openBtn = $('btnOpen');
  const revealBtn = $('btnReveal');
  const doiBtn = $('btnDoi');
  const manual = $('manualHints');

  badge.className = 'badge';
  // 「打开 PDF」常驻：有文件可点，无文件置灰并给出原因（不要藏起来，否则用户不知道有没有）
  const setOpenBtn = (enabled, label) => {
    openBtn.hidden = false;
    openBtn.classList.toggle('is-disabled', !enabled);
    openBtn.textContent = label;
    if (enabled) {
      // 走站内阅读器（pdf.js）：即使 Edge 开了「始终下载 PDF 文件」，也不会往下载目录多落一份
      openBtn.href = `reader.html?no=${encodeURIComponent(no)}`;
      openBtn.removeAttribute('title');
      openBtn.onclick = null;
    } else {
      openBtn.removeAttribute('href');
      openBtn.title = '本地还没有 PDF：先下载，或从出版商页面下载后用下方上传按钮导入';
      openBtn.onclick = (ev) => {
        ev.preventDefault();
        toast('本地还没有 PDF，先下载或上传', 'warn', 3000);
      };
    }
  };

  if (a && a.fileState === 'present') {
    badge.classList.add('badge-ok');
    badge.textContent = '已下载';
    info.textContent = `${fmtBytes(a.fileSize)} · ${a.pageCount || '?'} 页 · 来源 ${a.source || '—'} · ${fmtTime(a.downloadedAt)} · sha256 ${(a.fileSha256 || '').slice(0, 12)}…`;
    setOpenBtn(true, '打开 PDF（站内阅读器，不下载副本）');
    revealBtn.hidden = false;
    $('btnDownload').textContent = '重新下载？';
    $('btnDownload').hidden = true;
    $('btnForce').hidden = false;
  } else if (a && a.fileState === 'missing') {
    badge.classList.add('badge-err');
    badge.textContent = '文件丢失';
    info.textContent = `记录里的路径：${a.storageRelPath || '—'}（可能被移动或删除）`;
    setOpenBtn(false, '打开 PDF（文件已丢失）');
    revealBtn.hidden = true;
    $('btnDownload').hidden = false;
    $('btnForce').hidden = false;
  } else {
    badge.classList.add('badge-idle');
    badge.textContent = '未下载';
    info.textContent = '自动下载覆盖率预期 76%–85%（arXiv 条目 ≥90%），拿不到开放 PDF 的条目走「需人工」路径。';
    setOpenBtn(false, '打开 PDF（本地暂无）');
    revealBtn.hidden = true;
    $('btnDownload').hidden = false;
    $('btnForce').hidden = true;
  }

  if (job) {
    const map = {
      queued: '排队中',
      resolving: '解析下载源…',
      downloading: `下载中 ${job.bytesTotal ? Math.round(((job.bytesDone || 0) / job.bytesTotal) * 100) : 0}%`,
      verifying: '校验中（魔数 / 页数 / 体积）',
      done: '下载完成',
      failed: `失败：${job.errorCode || ''} ${job.errorMessage || ''}`,
      needs_manual: `需人工：${job.errorMessage || ''}`,
      canceled: '已取消',
    };
    $('jobLine').textContent = `任务 #${job.jobId} · ${map[job.status] || job.status}${job.url ? ` · ${job.url}` : ''}`;
    const isManual = job.status === 'needs_manual';
    manual.hidden = !isManual;
    if (isManual) {
      manual.textContent =
        '这是一条正常路径而不是错误：该文献没有可直连的开放 PDF。你可以 ①点「进入网页」到原文页面自己下载（多数需机构订阅；装了直传脚本时，打开页面后点油猴菜单「抓取本篇 PDF」才会补档）；②把 PDF 拖到下面的上传按钮；③把它放进 storage/inbox/ 后用设置页的「扫描收件箱」。';
    }
  } else {
    $('jobLine').textContent = '';
    manual.hidden = true;
  }

  // 「进入网页」：原文链 → DOI → arXiv 兜底，手动模式下配合直传脚本使用
  const landing = landingUrlOf(detail.work);
  doiBtn.hidden = !landing;
  if (landing) {
    doiBtn.href = landing;
    doiBtn.title =
      '新标签打开这篇文献的原文页面（原文链 → DOI → arXiv 兜底）；装了直传脚本时，打开后点油猴菜单「抓取本篇 PDF」才会补档';
  }
}

// 与列表页 list.js 的 landingUrl 同一规则：原文链优先，doi.org 只是跳转壳排其后
function landingUrlOf(w) {
  const link = String(w.link || '').trim();
  if (/^https?:\/\//i.test(link) && !/^https?:\/\/([a-z0-9-]+\.)?doi\.org\//i.test(link)) return link;
  if (w.doi) return 'https://doi.org/' + String(w.doi).trim();
  if (/^https?:\/\//i.test(link)) return link;
  if (w.arxivId) return 'https://arxiv.org/abs/' + String(w.arxivId).trim();
  return null;
}

// 类型候选项（datalist）：常见值 + 当前值，保证「顶会」「奠基」这类非常规值也能原样编辑
function ensureTypeList(currentValue) {
  let list = $('typeList');
  if (!list) {
    list = el('datalist', { id: 'typeList' });
    document.body.append(list);
  }
  list.textContent = '';
  const values = [...TYPE_HINTS];
  if (currentValue && !values.includes(currentValue)) values.push(currentValue);
  for (const v of values) list.append(el('option', { value: v }));
  return list;
}

function renderEdit() {
  const box = $('editForm');
  box.textContent = '';
  lockSet = new Set();
  unlockSet = new Set();
  const w = detail.work;
  const locked = (w.fieldsLocked || []).slice();
  for (const f of FIELDS) {
    const isLocked = locked.includes(f.key);
    let input;
    if (f.type === 'textarea') input = el('textarea', { id: `f_${f.key}`, rows: 3 });
    else if (f.type === 'combo') {
      // 类型不是白名单：input[list] 可留空、可填任意值，也能从常见类型里挑
      ensureTypeList(String(w[f.key] || ''));
      input = el('input', { id: `f_${f.key}`, type: 'text', list: 'typeList', placeholder: '可留空，或填任意类型（顶会 / 奠基 / 综述…）' });
    } else input = el('input', { id: `f_${f.key}`, type: f.type === 'number' ? 'number' : 'text' });

    if (f.type !== 'combo' || w[f.key]) input.value = w[f.key] ?? '';

    const lockBtn = el('button', {
      class: 'small',
      type: 'button',
      title: isLocked ? '该字段已锁定：重导入不会覆盖它。点此解除锁定' : '锁定后重导入不会覆盖该字段（不改值）',
      text: isLocked ? '已锁定（点击解锁）' : '锁定',
      onclick: (ev) => {
        const btn = ev.target;
        const nowLocked = btn.dataset.locked === '1';
        if (nowLocked) {
          btn.dataset.locked = '0';
          btn.textContent = '锁定';
          lockSet.delete(f.key);
          unlockSet.add(f.key);
        } else {
          btn.dataset.locked = '1';
          btn.textContent = '已锁定（点击解锁）';
          lockSet.add(f.key);
          unlockSet.delete(f.key);
        }
        renderLockHint();
      },
    });
    lockBtn.dataset.locked = isLocked ? '1' : '0';

    box.append(
      el('div', { class: 'field' }, [
        el('label', { for: `f_${f.key}` }, [
          document.createTextNode(f.label),
          isLocked
            ? el('span', {
                class: 'lock-badge',
                text: '已锁',
                title: '本地已修改，重导入不会覆盖；点右侧「已锁定」可解锁',
              })
            : null,
        ]),
        el('div', { class: 'row' }, [input, lockBtn]),
      ]),
    );
  }
  renderLockHint();
}

function renderLockHint() {
  const parts = [];
  if (lockSet.size) parts.push(`将锁定：${[...lockSet].join(', ')}`);
  if (unlockSet.size) parts.push(`将解锁：${[...unlockSet].join(', ')}`);
  const lockedCount = detail && detail.work ? (detail.work.fieldsLocked || []).length : 0;
  $('lockHint').textContent =
    parts.join('；') ||
    `改动任何字段都会自动加锁（重导入不再覆盖该字段）；当前已锁 ${lockedCount} 个字段。解锁后该字段会重新接受 CSV 覆盖。`;
}

async function save() {
  const w = detail.work;
  const body = {};
  for (const f of FIELDS) {
    const input = $(`f_${f.key}`);
    if (!input) continue;
    const next = f.type === 'number' ? (input.value === '' ? null : Number(input.value)) : input.value;
    const prev = w[f.key] ?? (f.type === 'number' ? null : '');
    if (String(next ?? '') !== String(prev ?? '')) body[f.key] = next;
  }
  if (lockSet.size) body.lock = [...lockSet];
  if (unlockSet.size) body.unlock = [...unlockSet];
  if (!Object.keys(body).length) {
    toast('没有改动', 'info');
    return;
  }
  try {
    detail = await api.patch(`/api/works/${encodeURIComponent(no)}`, body);
    toast('已保存（改动字段已锁定）', 'ok');
    render();
  } catch (e) {
    toast(`保存失败：${e.message}`, 'err', 4500);
  }
}

/* ── 补全原文链接（DOI / arXiv）─────────────────────────────────── */

const CAND_REASON = {
  ok: '置信度达标',
  'bad-title': '标题不一致',
  'bad-type': '不是学术文献',
  'year-mismatch': '年份不一致',
  'author-mismatch': '第一作者不一致',
  'missing-doi': '候选缺 DOI',
  'not-confident': '置信度不足',
};

function candReason(code) {
  return CAND_REASON[code] || code || '置信度不足';
}

function renderIntro() {
  const w = (detail && detail.work) || {};
  const text = $('introText');
  const meta = $('introMeta');
  const btn = $('btnIntro');
  if (!text || !btn) return;
  const intro = String(w.introZh || '').trim();
  text.textContent = intro || '尚无简介。点右侧「生成简介」，约需 3–10 秒。';
  text.classList.toggle('is-empty', !intro);
  meta.textContent = intro
    ? `${w.introModel ? `由 ${w.introModel} 生成` : '已生成'}${w.introAt ? ` · ${fmtTime(w.introAt)}` : ''}`
    : '';
  btn.textContent = intro ? '重新生成' : '生成简介';
}

async function generateIntro() {
  const btn = $('btnIntro');
  const w = (detail && detail.work) || {};
  const hadIntro = Boolean(w.introZh);
  btn.disabled = true;
  btn.textContent = '生成中…';
  $('introText').textContent = '正在依据题录与摘要撰写简介…';
  $('introText').classList.remove('is-empty');
  try {
    const out = await api.post(`/api/works/${encodeURIComponent(no)}/intro`, { force: hadIntro });
    if (out.skipped) {
      toast('已有简介；点「重新生成」可覆盖', 'info', 3600);
    } else {
      toast(`简介已写入（${out.abstractSource && out.abstractSource !== 'none' ? `参考${out.abstractSource}摘要` : '仅依据题录'}）`, 'ok', 4200);
      detail = await api.get(`/api/works/${encodeURIComponent(no)}`);
    }
    render();
  } catch (e) {
    toast(`生成失败：${e.message || e}`, 'err', 6000);
    renderIntro();
  } finally {
    btn.disabled = false;
  }
}

async function enrichWork() {
  const btn = $('btnEnrichWork');
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = '检索中…';
  try {
    const out = await api.post(`/api/works/${encodeURIComponent(no)}/enrich`, {});
    if (out.skipped) {
      toast(out.reason || '已有标识符，无需补全', 'info', 4200);
      return;
    }
    if (out.status === 'filled') {
      const idText = out.doi ? `DOI ${out.doi}` : `arXiv ${out.arxivId}`;
      toast(`已补全：${idText}（相似度 ${out.similarity}）`, 'ok', 5200);
      detail = await api.get(`/api/works/${encodeURIComponent(no)}`);
      render();
      return;
    }
    if (out.status === 'rejected') {
      toast(`没有可信匹配，已留空（${candReason(out.reason)}）`, 'warn', 5200);
    } else if (out.status === 'error') {
      toast(`检索失败，已留空：${out.reason}`, 'err', 6000);
    } else {
      toast('Crossref / arXiv 都没有检索到候选，已留空', 'warn', 4600);
    }
    await openCandidates();
  } catch (e) {
    toast(`补全失败：${e.message || e}（未写入任何数据）`, 'err', 6000);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

async function openCandidates() {
  const modal = $('candModal');
  openModal(modal);
  $('candSummary').textContent = '';
  $('candList').textContent = '检索候选中…';
  try {
    const out = await api.post(`/api/works/${encodeURIComponent(no)}/enrich/preview`, {});
    renderCandidates(out);
  } catch (e) {
    $('candList').textContent = `候选检索失败：${e.message || e}`;
  }
}

function renderCandidates(out) {
  const list = $('candList');
  list.textContent = '';
  const cands = Array.isArray(out.candidates) ? out.candidates : [];
  $('candSummary').textContent = cands.length ? `· ${cands.length} 个候选 / 自动采用阈值 ${out.minScore}` : '';
  if (out.hasIdentifier) {
    list.textContent = '这条已有 DOI / arXiv / 链接，补全不会覆盖已有值。';
    return;
  }
  if (out.error) {
    list.textContent = `检索出错：${out.error}`;
    return;
  }
  if (!cands.length) {
    list.textContent = 'Crossref 与 arXiv 都没有检索到候选（可能是题录标题与原文不一致，或该文献不在开放元数据里）。';
    return;
  }
  for (const c of cands) {
    const badge = el('span', {
      class: `badge ${c.accepted ? 'b-j' : 'b-p'}`,
      text: c.accepted ? '可自动采用' : '未达阈值',
    });
    const meta = el('div', { class: 'hint enrich-detail' });
    meta.textContent =
      `${c.source === 'arxiv' ? 'arXiv' : 'Crossref'} · ${c.doi ? `DOI ${c.doi}` : `arXiv ${c.arxivId}`}` +
      `${c.year ? ` · ${c.year}` : ''} · 相似度 ${c.similarity}` +
      (c.accepted ? '' : ` · ${candReason(c.reason)}`);
    list.append(
      el('div', { class: 'enrich-item' }, [
        el('div', { class: 'enrich-line' }, [
          badge,
          el('a', {
            class: 't',
            href: c.url,
            target: '_blank',
            rel: 'noopener noreferrer',
            text: c.title || '(无标题)',
          }),
        ]),
        meta,
      ]),
    );
  }
}

function bind() {
  const reader = $('btnReader');
  if (reader) reader.href = `reader.html?no=${encodeURIComponent(no)}`;
  $('btnSave').addEventListener('click', save);
  $('btnEnrichWork').addEventListener('click', enrichWork);
  const introBtn = $('btnIntro');
  if (introBtn) introBtn.addEventListener('click', generateIntro);
  $('candClose').addEventListener('click', () => closeModal($('candModal')));
  bindModalLightDismiss($('candModal'));
  $('btnReset').addEventListener('click', () => {
    renderEdit();
    toast('已放弃本次修改', 'info');
  });
  $('btnDownload').addEventListener('click', () => trigger(false));
  $('btnForce').addEventListener('click', () => trigger(true));
  $('btnReveal').addEventListener('click', async () => {
    if (!detail.asset) return;
    try {
      const out = await api.post(`/api/assets/${detail.asset.id}/reveal`, {});
      toast(`已在文件管理器中定位：${out.dir}`, 'ok', 4200);
    } catch (e) {
      toast(`定位失败：${e.message}`, 'err');
    }
  });
  // 打开 PDF 的同时在文件管理器定位所在文件夹（不阻塞新标签打开 PDF）
  $('btnOpen').addEventListener('click', () => {
    const a = detail && detail.asset;
    if (!a || a.fileState !== 'present') return;
    api.post(`/api/assets/${a.id}/reveal`, {}).catch(() => {});
  });
  $('fileInput').addEventListener('change', async (ev) => {
    const file = ev.target.files && ev.target.files[0];
    if (!file) return;
    try {
      const out = await uploadPdf(no, file);
      toast(`上传成功：${out.pageCount} 页 / ${fmtBytes(out.fileSize)}`, 'ok', 4200);
      await load();
    } catch (e) {
      toast(`上传失败：${e.message}（${e.code}）`, 'err', 5000);
    } finally {
      ev.target.value = '';
    }
  });
}

async function trigger(force) {
  try {
    const out = await api.post(`/api/works/${encodeURIComponent(no)}/download`, { force });
    if (out.alreadyDownloaded) toast('已有本地 PDF（无需重复下载）', 'info');
    else if (out.reused) toast('下载任务已在队列中', 'info');
    else if (out.status === 'needs_manual') toast('没有可自动下载的开放源，已标记「需人工」', 'warn', 4600);
    else toast('已加入下载队列', 'ok');
    await load();
    startPolling();
  } catch (e) {
    toast(`触发下载失败：${e.message}（${e.code}）`, 'err', 5000);
  }
}

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    try {
      detail = await api.get(`/api/works/${encodeURIComponent(no)}`);
      renderFile();
      const st = detail.downloadJob && detail.downloadJob.status;
      if (!st || !ACTIVE.has(st)) {
        clearInterval(pollTimer);
        pollTimer = null;
        render();
      }
    } catch {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }, 1200);
}

bind();
load().catch((e) => toast(`加载失败：${e.message}`, 'err', 6000));
