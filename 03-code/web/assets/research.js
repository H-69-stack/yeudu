/**
 * 研究中心总览（v13）：每个分组一张卡——锚点、文献数、主张进度、文档、最近活动。
 *
 * 数据来自 GET /api/papers/centers；点卡片进 papers.html?p=<key> 做具体编排。
 * 本页只读，唯一的写操作入口是「到论文库」。
 */
import { api } from './api.js';
import { el } from './ui.js';

const CLAIM_LABEL = {
  planned: '有计划',
  exploring: '找证据',
  supported: '已支撑',
  refuted: '被推翻',
  dropped: '放弃',
};

function fmtWhen(ts) {
  if (!ts) return '—';
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function anchorLine(p) {
  const c = p.center || {};
  const parts = [];
  if (c.systemPath) {
    parts.push(
      el('div', { class: 'rc-anchor-row' }, [
        el('span', { class: 'rc-k', text: '系统' }),
        el('span', { class: 'rc-v mono', text: c.systemLabel || c.systemPath, title: c.systemPath }),
      ]),
    );
  }
  if (c.paper) {
    parts.push(
      el('div', { class: 'rc-anchor-row' }, [
        el('span', { class: 'rc-k', text: '中心论文' }),
        el('span', { class: 'rc-v', text: `${c.paper.no} · ${c.paper.title}`, title: c.paper.title }),
      ]),
    );
  }
  if (!parts.length) {
    parts.push(el('div', { class: 'rc-anchor-row' }, [el('span', { class: 'rc-k', text: '锚点' }), el('span', { class: 'rc-v hint', text: '未设：到论文库「编辑分组」补上' })]));
  }
  return el('div', { class: 'rc-anchors' }, parts);
}

function claimBar(cc) {
  const total = cc.total || 0;
  const seg = [
    ['supported', 'ok'],
    ['exploring', 'wait'],
    ['planned', 'idle'],
    ['refuted', 'err'],
  ];
  const bar = el('div', { class: 'rc-bar' });
  for (const [key, kind] of seg) {
    const n = cc[key] || 0;
    if (!n) continue;
    bar.append(
      el('span', {
        class: `rc-bar-seg rc-bar-${kind}`,
        style: `flex:${n} 0 0`,
        title: `${CLAIM_LABEL[key]} ${n}`,
      }),
    );
  }
  if (!total) bar.append(el('span', { class: 'rc-bar-seg rc-bar-empty', style: 'flex:1 0 0', title: '还没有主张' }));
  return bar;
}

function stepLine(ss) {
  const st = ss || { total: 0, done: 0, progress: 0 };
  const cur = st.current;
  const bar = el('div', { class: 'rc-bar rc-bar-steps' });
  if (st.total) {
    bar.append(el('span', { class: 'rc-bar-seg rc-bar-ok', style: `flex:${st.done || 0} 0 0`, title: `已完成 ${st.done}` }));
    if (st.doing) bar.append(el('span', { class: 'rc-bar-seg rc-bar-run', style: `flex:${st.doing} 0 0`, title: `进行中 ${st.doing}` }));
    if (st.blocked) bar.append(el('span', { class: 'rc-bar-seg rc-bar-err', style: `flex:${st.blocked} 0 0`, title: `卡住 ${st.blocked}` }));
    const rest = st.total - (st.done || 0) - (st.doing || 0) - (st.blocked || 0);
    if (rest > 0) bar.append(el('span', { class: 'rc-bar-seg rc-bar-empty', style: `flex:${rest} 0 0`, title: `未开始 ${rest}` }));
  } else {
    bar.append(el('span', { class: 'rc-bar-seg rc-bar-empty', style: 'flex:1 0 0', title: '还没有步骤板' }));
  }
  const label = st.total
    ? `步骤 ${st.done || 0}/${st.total}${cur && cur.status !== 'done' ? ` · 当前：${cur.title}` : ' · 已收尾'}`
    : '步骤板还没建';
  return el('div', { class: 'rc-steps' }, [bar, el('span', { class: 'rc-steps-label', text: label })]);
}

function card(p) {
  const c = p.counts || {};
  const cc = p.claimCounts || {};
  const ss = p.stepStats || null;
  const docs = p.docs || [];
  const title = el('h2', { class: 'rc-title', text: p.title });
  const dir = p.direction ? el('p', { class: 'rc-dir', text: p.direction }) : null;

  const metrics = el('div', { class: 'rc-metrics' }, [
    el('div', { class: 'rc-metric' }, [el('b', { text: String(c.total || 0) }), el('span', { text: '篇文献' })]),
    el('div', { class: 'rc-metric' }, [el('b', { text: String(c.candidates || 0) }), el('span', { text: '待圈定' })]),
    el('div', { class: 'rc-metric' }, [
      el('b', { text: `${cc.supported || 0}/${cc.total || 0}` }),
      el('span', { text: '主张已支撑' }),
    ]),
    el('div', { class: 'rc-metric' }, [el('b', { text: String(docs.length) }), el('span', { text: '研究文档' })]),
  ]);

  const foot = el('div', { class: 'rc-foot' }, [
    el('span', { class: 'hint', text: `最近活动 ${fmtWhen(p.lastActivityAt)}` }),
    el('span', { class: 'spacer' }),
    el('a', { class: 'rc-open', href: `papers.html?p=${encodeURIComponent(p.key)}`, text: p.hasCenter ? '进入中心 →' : '去设锚点 →' }),
  ]);

  return el('article', { class: `rc-card${p.hasCenter ? '' : ' rc-card-bare'}` }, [
    el('div', { class: 'rc-head' }, [title, p.hasCenter ? el('span', { class: 'rc-tag', text: '有锚点' }) : el('span', { class: 'rc-tag rc-tag-bare', text: '待设锚点' })]),
    dir,
    anchorLine(p),
    stepLine(ss),
    claimBar(cc),
    metrics,
    docs.length
      ? el(
          'div',
          { class: 'rc-docs' },
          docs.slice(0, 3).map((d) => el('div', { class: 'rc-doc' }, [el('span', { class: 'rc-doc-name', text: d.label || d.path, title: d.path })])),
        )
      : null,
    foot,
  ].filter(Boolean));
}

async function boot() {
  let data;
  try {
    data = await api.get('/api/papers/centers');
  } catch (e) {
    $('statLine').textContent = '无法连接服务';
    $('empty').hidden = false;
    $('empty').textContent = String(e?.message || e);
    return;
  }
  const items = data.items || [];
  const t = data.total || {};
  $('stats').replaceChildren(
    el('div', { class: 'stat' }, [el('b', { text: String(t.centers || 0) }), el('span', { text: '研究中心' })]),
    el('div', { class: 'stat' }, [el('b', { text: String(t.withAnchor || 0) }), el('span', { text: '已设锚点' })]),
    el('div', { class: 'stat' }, [el('b', { text: `${t.stepsDone || 0}/${t.steps || 0}` }), el('span', { text: '研究步骤' })]),
    el('div', { class: 'stat' }, [el('b', { text: String(t.claims || 0) }), el('span', { text: '研究主张' })]),
    el('div', { class: 'stat' }, [el('b', { text: String(t.supported || 0) }), el('span', { text: '已支撑' })]),
    el('div', { class: 'stat' }, [el('b', { text: String(t.docs || 0) }), el('span', { text: '研究文档' })]),
  );
  $('statLine').textContent = `${items.length} 个研究中心`;
  if (!items.length) {
    $('empty').hidden = false;
    return;
  }
  $('cards').replaceChildren(...items.map(card));
}

const $ = (id) => document.getElementById(id);

boot();
