/**
 * 论文库前端（v12）：一个总库，内部按「要写的论文」分组，条目按写作角色分节。
 *
 * 与文献库的分工（这条边界不能破）：
 *   - 这里只写 4 个写作用字段（role / roleNote / reuse / gap）+ state / readStatus / priority
 *   - 题录、PDF、翻译、抽取进度全部是文献库那份，本页只读
 *   - 所以「同一个 workNo 出现在两个分组」是正常现象，不是重复数据
 *
 * URL：papers.html?p=<项目 key>（刷新/分享可回到同一个分组）
 */
import { api, ApiError, qs } from './api.js';
import { el, toast, debounce, openModal, closeModal, bindModalLightDismiss } from './ui.js';

const $ = (id) => document.getElementById(id);

const state = {
  taxonomy: null,
  projects: [],
  view: null, // { project, groups, stats, claims }
  filterState: '', // '' = 全部
  showDropped: false,
  addRole: 'core',
  editingItem: null,
  editingProject: null,
  editingStep: null,
  editingClaim: null, // null = 新建
  pickerHits: [],
};

const ROLE_ICON = { core: '◆', method: '◇', baseline: '▣', context: '○' };

// ───────────────────────────── 启动 ─────────────────────────────

async function boot() {
  try {
    state.taxonomy = await api.get('/api/papers/taxonomy');
  } catch (e) {
    $('statLine').textContent = '无法连接服务';
    $('noProject').hidden = false;
    $('noProject').textContent = errText(e);
    return;
  }
  fillSelect($('addRole'), state.taxonomy.roles, state.addRole);
  fillSelect($('itemRole'), state.taxonomy.roles);
  fillSelect($('itemState'), state.taxonomy.states);
  fillSelect($('itemRead'), state.taxonomy.readStates);
  fillSelect($('stateFilter'), [{ key: '', label: '全部状态' }, ...state.taxonomy.states]);
  fillSelect($('claimStatus'), state.taxonomy.claimStatuses);
  fillSelect($('linkRelation'), state.taxonomy.claimRelations);
  fillSelect($('stepStatus'), state.taxonomy.stepStatuses);
  $('roleLegend').replaceChildren(
    ...state.taxonomy.roles.map((r) => el('li', {}, [el('b', { text: `${ROLE_ICON[r.key] || '·'} ${r.label}` }), el('span', { text: r.hint })])),
  );

  bindEvents();
  await loadProjects();
  const want = new URLSearchParams(location.search).get('p');
  const first = state.projects.find((p) => p.key === want) || state.projects[0];
  if (first) await openProject(first.key);
  else renderEmpty();
}

function bindEvents() {
  $('newProject').addEventListener('click', () => openProjectModal(null));
  $('editProject').addEventListener('click', () => openProjectModal(state.view?.project));
  $('projClose').addEventListener('click', closeProjectModal);
  $('projCancel').addEventListener('click', closeProjectModal);
  $('projSave').addEventListener('click', saveProject);

  $('itemClose').addEventListener('click', closeItemModal);
  $('itemCancel').addEventListener('click', closeItemModal);
  $('itemSave').addEventListener('click', saveItem);

  $('newClaim').addEventListener('click', () => openClaimModal(null));
  $('claimClose').addEventListener('click', closeClaimModal);
  $('claimCancel').addEventListener('click', closeClaimModal);
  $('claimSave').addEventListener('click', saveClaim);
  $('linkAdd').addEventListener('click', addClaimLink);

  $('newStep').addEventListener('click', () => openStepModal(null));
  $('stepClose').addEventListener('click', closeStepModal);
  $('stepCancel').addEventListener('click', closeStepModal);
  $('stepSave').addEventListener('click', saveStep);

  $('stateFilter').addEventListener('change', () => {
    state.filterState = $('stateFilter').value;
    renderGroups();
  });
  $('showDropped').addEventListener('change', () => {
    state.showDropped = $('showDropped').checked;
    renderGroups();
  });
  $('addRole').addEventListener('change', () => {
    state.addRole = $('addRole').value;
  });
  $('addQ').addEventListener('input', debounce(onSearchInput, 260));
  $('addQ').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hidePicker();
    if (e.key === 'Enter' && state.pickerHits.length) {
      e.preventDefault();
      addHit(state.pickerHits[0]);
    }
  });

  for (const id of ['itemModal', 'projModal', 'claimModal', 'stepModal']) bindModalLightDismiss($(id));
  document.addEventListener('click', (e) => {
    if (!$('picker').contains(e.target) && e.target !== $('addQ')) hidePicker();
  });
}

// ───────────────────────────── 侧栏 / 分组 ─────────────────────────────

async function loadProjects() {
  const { items } = await api.get('/api/papers/projects');
  state.projects = items;
  renderSidebar();
}

function renderSidebar() {
  $('projCount').textContent = String(state.projects.length);
  if (!state.projects.length) {
    $('projects').replaceChildren(el('div', { class: 'hint', text: '还没有分组' }));
    return;
  }
  $('projects').replaceChildren(
    ...state.projects.map((p) => {
      const active = state.view?.project?.key === p.key;
      const c = p.counts || {};
      const sub = [`${c.total || 0} 篇`];
      if (c.candidates) sub.push(`${c.candidates} 待圈定`);
      if (p.status !== 'active' && p.status !== 'candidate') sub.push(statusLabel(p.status));
      return el(
        'button',
        {
          class: `paper-proj${active ? ' active' : ''}`,
          type: 'button',
          title: p.direction || p.title,
          onClick: () => openProject(p.key),
        },
        [
          el('span', { class: 'paper-proj-name', text: p.title }),
          el('span', { class: 'paper-proj-sub', text: sub.join(' · ') }),
        ],
      );
    }),
  );
}

async function openProject(key) {
  try {
    state.view = await api.get(`/api/papers/projects/${encodeURIComponent(key)}`);
  } catch (e) {
    toast(errText(e), 'err');
    return;
  }
  const url = new URL(location.href);
  url.searchParams.set('p', key);
  history.replaceState(null, '', url);
  hidePicker();
  $('addQ').value = '';
  renderSidebar();
  renderHero();
  renderCenter();
  renderSteps();
  renderClaims();
  renderGroups();
}

function renderHero() {
  const { project, stats, groups } = state.view;
  $('sheet').hidden = false;
  $('noProject').hidden = true;
  $('projTitle').textContent = project.title;
  $('projLead').textContent = project.direction || '（还没写研究方向点，点右上「编辑分组」补上）';

  const note = $('projNoteText');
  const parts = [project.purpose, project.note].filter(Boolean);
  note.hidden = !parts.length;
  note.textContent = parts.join('　·　');

  const cc = project.claimCounts || {};
  $('projStats').replaceChildren(
    statCard(stats.total, '条目（不含已排除）'),
    statCard(stats.candidates, '待圈定'),
    statCard(stats.picked, '已选定'),
    statCard(stats.withPdf, '本地有 PDF'),
    statCard(stats.missingPdf, '缺 PDF'),
    statCard(`${cc.supported || 0}/${cc.total || 0}`, '主张已支撑'),
  );

  const dl = [];
  for (const g of groups) {
    dl.push(el('dt', { text: g.label }), el('dd', { text: String(stats.byRole[g.role] || 0) }));
  }
  dl.push(el('dt', { text: '已排除' }), el('dd', { text: String(stats.dropped) }));
  dl.push(el('dt', { text: '分组状态' }), el('dd', { text: statusLabel(project.status) }));
  $('sideStats').replaceChildren(...dl);

  $('statLine').textContent = `${project.title} · ${stats.total} 篇`;
}

/** 空组的引导文案：不同角色组缺什么，给不同的下一步 */
function emptyHint(role, projectKey) {
  if (role === 'core') return '还没有主线核心：先从候选里圈 1–2 篇当骨架，其余角色才有依附对象。';
  if (role === 'method') return '还没有方法来源：把可复用的公式 / 协议那几篇挑进来。';
  if (role === 'baseline') return '还没有对比基线：审稿人会问「和谁比」。';
  return '还没有背景与反证：放综述、经典理论，或结论相反的文献。';
}

function renderGroups() {
  const { groups } = state.view;
  const host = $('groups');
  const cards = [];
  for (const g of groups) {
    const all = g.items;
    const shown = all.filter((it) => {
      if (it.state === 'dropped' && !state.showDropped) return false;
      if (state.filterState && it.state !== state.filterState) return false;
      return true;
    });
    const liveCount = all.filter((it) => it.state !== 'dropped').length;
    const section = el('section', { class: 'paper-group' }, [
      el('div', { class: 'paper-group-head' }, [
        el('h2', {}, [
          el('span', { class: 'paper-role-icon', text: ROLE_ICON[g.role] || '·' }),
          document.createTextNode(`${g.label}`),
          el('span', { class: 'paper-count', text: String(liveCount) }),
        ]),
        el('p', { class: 'paper-hint', text: g.hint }),
      ]),
      shown.length
        ? el('div', { class: 'paper-rows' }, shown.map((it) => itemRow(it)))
        : el('div', { class: 'paper-empty', text: all.length ? '当前筛选下没有条目' : emptyHint(g.role) }),
    ]);
    cards.push(section);
  }
  host.replaceChildren(...cards);

  const totalShown = groups.reduce((n, g) => n + g.items.filter((i) => state.showDropped || i.state !== 'dropped').length, 0);
  const empty = $('empty');
  empty.hidden = totalShown > 0;
  if (!totalShown) {
    empty.replaceChildren(
      el('div', { class: 'empty-title', text: '这个分组还是空的' }),
      el('div', { text: '用上方搜索框从文献库挑一篇；或跑 npm run papers:seed 灌入首批候选。' }),
    );
  }
}

function itemRow(it) {
  const w = it.work;
  const pdf = w.fileState === 'present';
  const titleNode = el('a', {
    class: 'paper-title',
    href: `work.html?no=${encodeURIComponent(w.no)}`,
    text: w.title,
    title: w.title,
  });
  const meta = [
    el('span', { class: 'paper-no mono', text: w.no }),
    el('span', { class: 'lib-badge', text: w.libraryKey }),
    w.year ? el('span', { text: String(w.year) }) : null,
    w.venue ? el('span', { class: 'paper-venue', text: w.venue, title: w.venue }) : null,
    w.citations != null ? el('span', { text: `引 ${w.citations}` }) : null,
  ].filter(Boolean);

  const actions = [];
  if (pdf) {
    actions.push(
      el('a', { class: 'paper-act', href: `reader.html?no=${encodeURIComponent(w.no)}`, text: '读 PDF', title: '在阅读器打开（就是文献库那份文件）' }),
    );
  } else {
    actions.push(el('span', { class: 'paper-act muted', text: '无 PDF', title: '文献库里还没下载；到详情页下载后这里自动可用' }));
  }
  actions.push(
    el('button', { class: 'small', type: 'button', text: '写作用', onClick: () => openItemModal(it) }),
    el('button', {
      class: 'small',
      type: 'button',
      text: it.state === 'dropped' ? '恢复' : '排除',
      onClick: () => patchItemState(it, it.state === 'dropped' ? 'candidate' : 'dropped'),
    }),
    el('button', { class: 'small', type: 'button', text: '移除', title: '只删这条引用，不动文献库那条记录', onClick: () => removeItem(it) }),
  );

  return el('article', { class: `paper-row${it.state === 'dropped' ? ' is-dropped' : ''}` }, [
    el('div', { class: 'paper-row-main' }, [
      el('div', { class: 'paper-row-title' }, [titleNode]),
      el('div', { class: 'paper-meta' }, meta),
      it.roleNote ? el('p', { class: 'paper-role-note', text: it.roleNote }) : null,
      it.reuse || it.gap
        ? el('dl', { class: 'paper-write' }, [
            it.reuse ? el('dt', { text: '可复用' }) : null,
            it.reuse ? el('dd', { text: it.reuse }) : null,
            it.gap ? el('dt', { text: '差异/创新' }) : null,
            it.gap ? el('dd', { text: it.gap }) : null,
          ])
        : null,
    ]),
    el('div', { class: 'paper-row-side' }, [
      el('div', { class: 'paper-badges' }, [
        el('span', { class: `badge badge-${readKind(it.readStatus)}`, text: readLabel(it.readStatus) }),
        el('span', { class: `badge badge-${it.state === 'picked' ? 'ok' : it.state === 'dropped' ? 'err' : 'wait'}`, text: stateLabel(it.state) }),
        pdf ? el('span', { class: 'badge badge-ok', text: 'PDF' }) : null,
        w.translatedPages > 0
          ? el('span', { class: 'badge badge-idle', text: `译 ${w.translatedPages} 页`, title: '译文来自文献库同一条目，不是论文库另存的副本' })
          : null,
        w.lastReadAt
          ? el('span', { class: 'badge badge-idle', text: `读过 ${fmtDay(w.lastReadAt)}`, title: '阅读器打开过这篇的时间' })
          : null,
      ]),
      el('div', { class: 'paper-acts' }, actions),
    ]),
  ]);
}

// ───────────────────────────── 研究中心 · 锚点 ─────────────────────────────

/** 中心锚点：系统基座 / 中心论文 / 仓库 / 研究文档。空就给一句话引导。 */
function renderCenter() {
  const box = $('centerBox');
  const p = state.view?.project;
  if (!p) {
    box.hidden = true;
    return;
  }
  const c = p.center || {};
  const docs = p.docs || [];
  const rows = [];

  if (c.systemPath) {
    rows.push(
      el('div', { class: 'center-row' }, [
        el('span', { class: 'center-k', text: '系统基座' }),
        el('span', { class: 'center-v mono', text: c.systemPath, title: c.systemPath }),
        c.systemLabel ? el('span', { class: 'center-chip', text: c.systemLabel }) : null,
      ].filter(Boolean)),
    );
  }
  if (c.paper) {
    rows.push(
      el('div', { class: 'center-row' }, [
        el('span', { class: 'center-k', text: '中心论文' }),
        el('a', {
          class: 'center-v',
          href: `work.html?no=${encodeURIComponent(c.paper.no)}`,
          text: `${c.paper.no} · ${c.paper.title}`,
          title: c.paper.title,
        }),
        el('span', { class: 'center-chip', text: [c.paper.year, c.paper.libraryKey].filter(Boolean).join(' · ') }),
      ]),
    );
  }
  if (p.repoPath) {
    rows.push(
      el('div', { class: 'center-row' }, [
        el('span', { class: 'center-k', text: '仓库' }),
        el('span', { class: 'center-v mono', text: p.repoPath, title: p.repoPath }),
      ]),
    );
  }
  if (docs.length) {
    rows.push(
      el('div', { class: 'center-row center-docs' }, [
        el('span', { class: 'center-k', text: '研究文档' }),
        el(
          'div',
          { class: 'center-doc-list' },
          docs.map((d) =>
            el('div', { class: 'center-doc' }, [
              el('b', { text: d.label || d.path }),
              el('span', { class: 'mono', text: d.path, title: d.path }),
              d.note ? el('span', { class: 'hint', text: d.note }) : null,
            ].filter(Boolean)),
          ),
        ),
      ]),
    );
  }

  if (!rows.length) {
    rows.push(
      el('p', {
        class: 'hint',
        text: '这个中心还没有锚点：点右上「编辑分组」，填上系统路径或中心论文。之后文献、主张、实验都挂在这个锚点上。',
      }),
    );
  }
  box.replaceChildren(el('div', { class: 'center-rows' }, rows));
  box.hidden = false;
}

// ───────────────────────────── 研究步骤（做到哪一步） ─────────────────────────────

const STEP_ICON = { todo: '○', doing: '▶', done: '✓', blocked: '!' };

function renderSteps() {
  const view = state.view;
  if (!view) return;
  const steps = view.steps || [];
  const stats = view.stepStats || { total: 0, done: 0, progress: 0 };
  $('stepsWrap').hidden = false;
  $('stepProgress').textContent = `${stats.done}/${stats.total}`;
  const host = $('steps');
  if (!steps.length) {
    host.replaceChildren(
      el('div', {
        class: 'paper-empty',
        text: '这个中心还没有步骤板。点「加一步」按 读透基座 → 复现 → 定位缺口 → 设计创新点 → 实现 → 实验 → 消融 → 写作 排下来。',
      }),
    );
    return;
  }
  host.replaceChildren(...steps.map((s) => stepRow(s, stats.current)));
}

function stepRow(s, current) {
  const isCurrent = current && current.seq === s.seq && s.status !== 'done';
  const line = el('div', { class: `step-row is-${s.status}${isCurrent ? ' is-current' : ''}` });

  const head = el('div', { class: 'step-head' }, [
    el('button', {
      class: `step-dot step-dot-${s.status}`,
      type: 'button',
      title: '点一下切换状态：未开始 → 进行中 → 已完成',
      text: STEP_ICON[s.status] || '○',
      onClick: () => cycleStepStatus(s),
    }),
    el('span', { class: 'step-seq', text: `${s.seq}.` }),
    el('h3', { class: 'step-title', text: s.title }),
    isCurrent ? el('span', { class: 'step-tag', text: '当前' }) : null,
    el('span', { class: 'spacer' }),
    el('span', { class: `badge badge-${stepKind(s.status)}`, text: stepStatusLabel(s.status) }),
    el('button', { class: 'small', type: 'button', text: '编辑', onClick: () => openStepModal(s) }),
    el('button', { class: 'small', type: 'button', text: '删除', onClick: () => removeStep(s) }),
  ]);

  const body = [];
  if (s.detail) body.push(el('p', { class: 'step-detail', text: s.detail }));
  if (s.output) body.push(el('p', { class: 'step-line' }, [el('b', { text: '产出 ' }), document.createTextNode(s.output)]));
  if (s.note) body.push(el('p', { class: 'step-line step-note' }, [el('b', { text: '备注 ' }), document.createTextNode(s.note)]));
  const when = [];
  if (s.startedAt) when.push(`开工 ${fmtDay(s.startedAt)}`);
  if (s.doneAt) when.push(`完成 ${fmtDay(s.doneAt)}`);
  if (when.length) body.push(el('p', { class: 'step-when hint', text: when.join(' · ') }));

  line.append(head, ...body);
  return line;
}

function stepKind(status) {
  if (status === 'done') return 'ok';
  if (status === 'doing') return 'run';
  if (status === 'blocked') return 'err';
  return 'idle';
}

function stepStatusLabel(key) {
  const found = (state.taxonomy?.stepStatuses || []).find((s) => s.key === key);
  return found ? found.label : key;
}

async function cycleStepStatus(step) {
  const next = step.status === 'todo' ? 'doing' : step.status === 'doing' ? 'done' : 'todo';
  try {
    await api.patch(`/api/papers/steps/${step.id}`, { status: next });
    await refresh();
  } catch (e) {
    toast(errText(e), 'err');
  }
}

function openStepModal(step) {
  state.editingStep = step || null;
  $('stepModalTitle').textContent = step ? '编辑研究步骤' : '新建研究步骤';
  $('stepTitle').value = step?.title || '';
  $('stepDetail').value = step?.detail || '';
  $('stepOutput').value = step?.output || '';
  $('stepNote').value = step?.note || '';
  $('stepSeq').value = step?.seq || (state.view?.steps?.length || 0) + 1;
  fillSelect($('stepStatus'), state.taxonomy.stepStatuses, step?.status || 'todo');
  $('stepHint2').textContent = step ? `第 ${step.seq} 步 · 改状态会记录开工/完成时间` : '顺序默认接在最后一步之后';
  openModal($('stepModal'));
}

function closeStepModal() {
  closeModal($('stepModal'));
  state.editingStep = null;
}

async function saveStep() {
  const key = state.view?.project?.key;
  if (!key) return;
  const body = {
    title: $('stepTitle').value.trim(),
    detail: $('stepDetail').value.trim(),
    output: $('stepOutput').value.trim(),
    note: $('stepNote').value.trim(),
    status: $('stepStatus').value,
    seq: Number($('stepSeq').value) || undefined,
  };
  if (!body.title) return toast('这一步要有个标题', 'err');
  try {
    if (state.editingStep) await api.patch(`/api/papers/steps/${state.editingStep.id}`, body);
    else await api.post(`/api/papers/projects/${encodeURIComponent(key)}/steps`, body);
    closeStepModal();
    await refresh();
    toast('步骤已保存');
  } catch (e) {
    toast(errText(e), 'err');
  }
}

async function removeStep(step) {
  if (!confirm(`删除第 ${step.seq} 步「${step.title}」？只删步骤记录，不动文献。`)) return;
  try {
    await api.del(`/api/papers/steps/${step.id}`);
    await refresh();
  } catch (e) {
    toast(errText(e), 'err');
  }
}
// ───────────────────────────── 研究中心 · 主张 ─────────────────────────────

function renderClaims() {
  const claims = state.view?.claims || [];
  $('claimsWrap').hidden = false;
  $('claimCount').textContent = String(claims.length);
  const host = $('claims');
  if (!claims.length) {
    host.replaceChildren(
      el('div', {
        class: 'paper-empty',
        text: '还没有研究主张。把这篇的创新点逐条写成主张（每条挂上支撑它的文献），文献「为什么在这组里」就有出处了。',
      }),
    );
    return;
  }
  host.replaceChildren(...claims.map((c) => claimCard(c)));
}

function claimCard(c) {
  const head = el('div', { class: 'claim-head' }, [
    el('span', { class: `badge badge-${claimKind(c.status)}`, text: claimStatusLabel(c.status) }),
    el('h3', { class: 'claim-title', text: c.title }),
    el('span', { class: 'spacer' }),
    el('button', { class: 'small', type: 'button', text: '编辑', onClick: () => openClaimModal(c) }),
    el('button', { class: 'small', type: 'button', text: '删除', onClick: () => removeClaim(c) }),
  ]);

  const body = [];
  if (c.detail) body.push(el('p', { class: 'claim-detail', text: c.detail }));
  if (c.method) body.push(el('p', { class: 'claim-line' }, [el('b', { text: '怎么验 ' }), document.createTextNode(c.method)]));
  if (c.evidence) body.push(el('p', { class: 'claim-line' }, [el('b', { text: '已有证据 ' }), document.createTextNode(c.evidence)]));
  if (c.docRef) body.push(el('p', { class: 'claim-line mono' }, [el('b', { text: '文档 ' }), document.createTextNode(c.docRef)]));
  if (c.expRefs?.length) body.push(el('p', { class: 'claim-line mono' }, [el('b', { text: '实验 ' }), document.createTextNode(c.expRefs.join(' / '))]));

  const links = c.links || [];
  body.push(
    links.length
      ? el(
          'div',
          { class: 'claim-links-view' },
          links.map((l) =>
            el('span', { class: 'claim-chip', title: l.note || '' }, [
              el('span', { class: 'claim-rel', text: claimRelationLabel(l.relation) }),
              el('span', { class: 'claim-no mono', text: l.work?.no || '' }),
              document.createTextNode(l.work?.title || ''),
            ]),
          ),
        )
      : el('p', { class: 'hint', text: '还没挂文献：点「编辑」把支撑它的那几篇挂上。' }),
  );

  return el('article', { class: 'claim-card' }, [head, ...body]);
}

function openClaimModal(claim) {
  state.editingClaim = claim || null;
  $('claimModalTitle').textContent = claim ? '编辑研究主张' : '新建研究主张';
  $('claimTitle').value = claim?.title || '';
  $('claimDetail').value = claim?.detail || '';
  $('claimMethod').value = claim?.method || '';
  $('claimEvidence').value = claim?.evidence || '';
  $('claimDoc').value = claim?.docRef || '';
  $('claimExp').value = (claim?.expRefs || []).join(', ');
  $('claimStatus').value = claim?.status || 'planned';

  const items = allItems();
  fillSelect(
    $('linkItem'),
    items.map((it) => ({ key: it.work.no, label: `${it.work.no} · ${it.work.title}` })),
    items[0]?.work.no,
  );
  const canLink = Boolean(claim) && items.length > 0;
  $('linkItem').disabled = !canLink;
  $('linkRelation').disabled = !canLink;
  $('linkAdd').disabled = !canLink;
  $('claimHint2').textContent = claim
    ? items.length
      ? '文献来自本分组的条目；只建立关系，不改文献库'
      : '本分组还没有文献条目，先加条目再挂'
    : '先保存主张，再挂文献';
  renderClaimLinks(claim?.links || []);
  openModal($('claimModal'));
  $('claimTitle').focus();
}

function closeClaimModal() {
  closeModal($('claimModal'));
  state.editingClaim = null;
}

function renderClaimLinks(links) {
  const host = $('claimLinkList');
  if (!links.length) {
    host.replaceChildren(el('div', { class: 'hint', text: '还没挂文献' }));
    return;
  }
  host.replaceChildren(
    ...links.map((l) =>
      el('div', { class: 'claim-link-row' }, [
        el('span', { class: 'claim-rel', text: claimRelationLabel(l.relation) }),
        el('span', { class: 'mono', text: l.work?.no || '' }),
        el('span', { class: 'claim-link-title', text: l.work?.title || '', title: l.work?.title || '' }),
        el('button', {
          class: 'small',
          type: 'button',
          text: '摘掉',
          onClick: () => removeClaimLink(l),
        }),
      ]),
    ),
  );
}

async function saveClaim() {
  const title = $('claimTitle').value.trim();
  if (!title) {
    toast('主张不能为空', 'err');
    return;
  }
  const body = {
    title,
    detail: $('claimDetail').value.trim(),
    method: $('claimMethod').value.trim(),
    evidence: $('claimEvidence').value.trim(),
    docRef: $('claimDoc').value.trim(),
    expRefs: $('claimExp')
      .value.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    status: $('claimStatus').value,
  };
  try {
    if (state.editingClaim) {
      await api.patch(`/api/papers/claims/${state.editingClaim.id}`, body);
      closeClaimModal();
      toast('已保存主张', 'ok');
    } else {
      await api.post(`/api/papers/projects/${encodeURIComponent(state.view.project.key)}/claims`, body);
      closeClaimModal();
      toast('已新建主张', 'ok');
    }
    await refresh();
  } catch (e) {
    toast(errText(e), 'err');
  }
}

async function removeClaim(claim) {
  const ok = window.confirm(`删除主张「${claim.title}」？\n只删这条主张与它的文献关联；文献本身不动。`);
  if (!ok) return;
  try {
    await api.del(`/api/papers/claims/${claim.id}`);
    toast('已删除主张', 'ok');
    await refresh();
  } catch (e) {
    toast(errText(e), 'err');
  }
}

async function addClaimLink() {
  const claim = state.editingClaim;
  if (!claim) {
    toast('先保存主张，再挂文献', 'err');
    return;
  }
  const no = $('linkItem').value;
  const relation = $('linkRelation').value || 'evidence';
  if (!no) return;
  try {
    await api.post(`/api/papers/claims/${claim.id}/links`, { no, relation });
    await refresh();
    const fresh = (state.view.claims || []).find((c) => c.id === claim.id);
    state.editingClaim = fresh || claim;
    renderClaimLinks(fresh?.links || []);
    toast('已挂上', 'ok');
  } catch (e) {
    toast(errText(e), 'err');
  }
}

async function removeClaimLink(link) {
  const claim = state.editingClaim;
  if (!claim) return;
  try {
    await api.del(`/api/papers/claims/${claim.id}/links/${link.itemId}`);
    await refresh();
    const fresh = (state.view.claims || []).find((c) => c.id === claim.id);
    state.editingClaim = fresh || claim;
    renderClaimLinks(fresh?.links || []);
    toast('已摘掉', 'ok');
  } catch (e) {
    toast(errText(e), 'err');
  }
}

/** 本分组的所有条目（拍平成 [{work,...item}]），供主张挂文献时选择 */
function allItems() {
  const groups = state.view?.groups || [];
  return groups.flatMap((g) => g.items.map((it) => ({ ...it, roleLabel: g.label })));
}

function claimKind(status) {
  return { planned: 'idle', exploring: 'wait', supported: 'ok', refuted: 'err', dropped: 'idle' }[status] || 'idle';
}

function claimStatusLabel(key) {
  return (state.taxonomy?.claimStatuses || []).find((s) => s.key === key)?.label || key;
}

function claimRelationLabel(key) {
  return (state.taxonomy?.claimRelations || []).find((s) => s.key === key)?.label || key;
}

// ───────────────────────────── 加条目 ─────────────────────────────

async function onSearchInput() {
  const q = $('addQ').value.trim();
  if (q.length < 1) return hidePicker();
  try {
    const res = await api.get(`/api/works${qs({ q, library: 'all', pageSize: 8, sort: 'no' })}`);
    state.pickerHits = (res.items || []).filter(
      (it) => !state.view.groups.some((g) => g.items.some((x) => x.workId === it.id)),
    );
    renderPicker();
  } catch (e) {
    hidePicker();
    toast(errText(e), 'err');
  }
}

function renderPicker() {
  const box = $('picker');
  if (!state.pickerHits.length) {
    box.replaceChildren(el('div', { class: 'paper-pick-empty', text: $('addQ').value.trim() ? '没搜到，或都已经在本组里了' : '' }));
    box.hidden = false;
    return;
  }
  box.replaceChildren(
    ...state.pickerHits.map((it) =>
      el(
        'button',
        { class: 'paper-pick', type: 'button', onClick: () => addHit(it) },
        [
          el('span', { class: 'paper-no mono', text: it.no }),
          el('span', { class: 'paper-pick-title', text: it.title }),
          el('span', { class: 'paper-pick-meta', text: [it.year, it.libraryKey, it.fileState === 'present' ? 'PDF' : '无PDF'].filter(Boolean).join(' · ') }),
        ],
      ),
    ),
  );
  box.hidden = false;
}

function hidePicker() {
  const box = $('picker');
  if (box) box.hidden = true;
}

async function addHit(hit) {
  const role = $('addRole').value || 'core';
  try {
    await api.post(`/api/papers/projects/${encodeURIComponent(state.view.project.key)}/items`, {
      workId: hit.id,
      role,
      state: 'candidate',
    });
    toast(`已加入「${roleLabel(role)}」：${hit.no}`, 'ok');
    $('addQ').value = '';
    hidePicker();
    await refresh();
  } catch (e) {
    toast(errText(e), 'err');
  }
}

// ───────────────────────────── 条目编辑 ─────────────────────────────

function openItemModal(it) {
  state.editingItem = it;
  $('itemModalTitle').textContent = `${it.work.no} · ${it.work.title}`;
  $('itemRole').value = it.role;
  $('itemState').value = it.state;
  $('itemRead').value = it.readStatus;
  $('itemRoleNote').value = it.roleNote || '';
  $('itemReuse').value = it.reuse || '';
  $('itemGap').value = it.gap || '';
  $('itemHint').textContent = it.work.fileState === 'present' ? 'PDF 来自文献库，本页不改它' : '文献库还没有这份 PDF';
  openModal($('itemModal'));
}

function closeItemModal() {
  closeModal($('itemModal'));
  state.editingItem = null;
}

async function saveItem() {
  const it = state.editingItem;
  if (!it) return;
  try {
    await api.patch(`/api/papers/items/${it.id}`, {
      role: $('itemRole').value,
      state: $('itemState').value,
      readStatus: $('itemRead').value,
      roleNote: $('itemRoleNote').value,
      reuse: $('itemReuse').value,
      gap: $('itemGap').value,
    });
    closeItemModal();
    toast('已保存', 'ok');
    await refresh();
  } catch (e) {
    toast(errText(e), 'err');
  }
}

async function patchItemState(it, next) {
  try {
    await api.patch(`/api/papers/items/${it.id}`, { state: next });
    await refresh();
  } catch (e) {
    toast(errText(e), 'err');
  }
}

async function removeItem(it) {
  const ok = window.confirm(`从本组移除《${it.work.title}》？\n只删这条引用；文献库那条记录与 PDF 不受影响。`);
  if (!ok) return;
  try {
    await api.del(`/api/papers/items/${it.id}`);
    toast('已移除引用', 'ok');
    await refresh();
  } catch (e) {
    toast(errText(e), 'err');
  }
}

// ───────────────────────────── 分组编辑 ─────────────────────────────

function openProjectModal(project) {
  state.editingProject = project || null;
  $('projModalTitle').textContent = project ? '编辑分组' : '新建论文分组';
  $('projTitleInput').value = project?.title || '';
  $('projDirection').value = project?.direction || '';
  $('projPurpose').value = project?.purpose || '';
  $('projNote').value = project?.note || '';
  const c = project?.center || {};
  $('projSystemPath').value = c.systemPath || '';
  $('projSystemLabel').value = c.systemLabel || '';
  $('projCenterPaper').value = c.paper?.no || '';
  $('projRepo').value = project?.repoPath || '';
  $('projDocs').value = (project?.docs || [])
    .map((d) => [d.label, d.path, d.note].filter((x) => x != null && x !== '').join(' | '))
    .join('\n');
  $('projHint').textContent = project ? `key：${project.key}（不可改，URL 靠它）` : 'key 会由标题自动生成';
  openModal($('projModal'));
  $('projTitleInput').focus();
}

/** 「名称 | 路径 | 备注」每行一条 → [{label,path,note}] */
function parseDocsText(text) {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [label = '', path = '', note = ''] = line.split('|').map((s) => s.trim());
      return path ? { label, path, note } : { label: '', path: label, note };
    })
    .filter((d) => d.path);
}

function closeProjectModal() {
  closeModal($('projModal'));
  state.editingProject = null;
}

async function saveProject() {
  const body = {
    title: $('projTitleInput').value.trim(),
    direction: $('projDirection').value.trim(),
    purpose: $('projPurpose').value.trim(),
    note: $('projNote').value.trim(),
    centerSystemPath: $('projSystemPath').value.trim(),
    centerSystemLabel: $('projSystemLabel').value.trim(),
    centerPaperNo: $('projCenterPaper').value.trim(),
    repoPath: $('projRepo').value.trim(),
    docs: parseDocsText($('projDocs').value),
  };
  if (!body.title) {
    toast('标题不能为空', 'err');
    return;
  }
  try {
    if (state.editingProject) {
      await api.patch(`/api/papers/projects/${encodeURIComponent(state.editingProject.key)}`, body);
      closeProjectModal();
      toast('已保存', 'ok');
      await refresh();
    } else {
      const created = await api.post('/api/papers/projects', body);
      closeProjectModal();
      toast('已新建分组', 'ok');
      await loadProjects();
      await openProject(created.project.key);
    }
  } catch (e) {
    toast(errText(e), 'err');
  }
}

// ───────────────────────────── 小工具 ─────────────────────────────

async function refresh() {
  const key = state.view?.project?.key;
  if (!key) return;
  state.view = await api.get(`/api/papers/projects/${encodeURIComponent(key)}`);
  renderSidebar();
  renderHero();
  renderCenter();
  renderSteps();
  renderClaims();
  renderGroups();
}

function renderEmpty() {
  $('sheet').hidden = true;
  $('noProject').hidden = false;
  $('projTitle').textContent = '论文库';
  $('statLine').textContent = '还没有论文分组';
}

function statCard(value, label) {
  return el('div', { class: 'stat' }, [el('b', { text: String(value ?? 0) }), el('span', { text: label })]);
}

function fillSelect(sel, list, selected) {
  sel.replaceChildren(...list.map((o) => el('option', { value: o.key, text: o.label })));
  const pick = selected ?? list[0]?.key;
  if (pick) sel.value = pick;
}

function roleLabel(key) {
  return state.taxonomy?.roles.find((r) => r.key === key)?.label || key;
}

function stateLabel(key) {
  return state.taxonomy?.states.find((s) => s.key === key)?.label || key;
}

function readLabel(key) {
  return state.taxonomy?.readStates.find((s) => s.key === key)?.label || key;
}

function statusLabel(key) {
  return state.taxonomy?.projectStatuses?.find((s) => s.key === key)?.label || key;
}

function readKind(key) {
  return { unread: 'idle', skimming: 'wait', read: 'run', extracted: 'ok' }[key] || 'idle';
}

function fmtDay(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function errText(e) {
  if (e instanceof ApiError) {
    const d = e.detail ? `（${Object.entries(e.detail).map(([k, v]) => `${k}=${v}`).join(', ')}）` : '';
    return `${e.message}${d}`;
  }
  return String(e?.message || e);
}

boot();
