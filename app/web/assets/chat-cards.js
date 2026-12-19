/**
 * DSH 式对话卡片（todo / subagent / workflow / skill / session_search / 普通工具）。
 *
 * 设计约束（见 02-design/优化落地-研究编排与DSH式UI.md 第 8 节）：
 *   - 每张卡返回 `{el, update(patch)}`；`update` 合并状态、只改变化的节点，不重建整棵树；
 *   - 后端 `details` 可能缺失 / 字段不全 / 被 16KB 上限截断，所有 normalize 函数都必须容错；
 *   - 纯数据转换（normalize* / apply*Event / group* / render*Summary）不碰 DOM，
 *     单测可在 Node 里直接 import（模块顶层不访问 document）。
 */
const MAX_TEXT = 8000;

/* ── 基础工具 ─────────────────────────────────────────────── */

function node(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = String(text);
  return n;
}

function clear(n) {
  while (n.firstChild) n.removeChild(n.firstChild);
}

/** 让非 button 元素可点击/可键盘激活（避免继承 app.css 的全局 button 样式）。 */
function onActivate(n, fn) {
  n.addEventListener('click', fn);
  n.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fn(e);
    }
  });
}

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function toStr(v, fallback = '') {
  if (v === undefined || v === null) return fallback;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return fallback;
}

function toNum(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function sameJson(a, b) {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function truncate(s, max = MAX_TEXT) {
  const text = String(s == null ? '' : s);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 把任意值压成可展示的短文本（对象走 JSON，异常回退 String）。 */
export function previewText(value, max = 2000) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return truncate(value, max);
  try {
    const s = JSON.stringify(value);
    if (s === undefined) return String(value);
    return truncate(s, max);
  } catch {
    return truncate(String(value), max);
  }
}

/* ── details / 状态 ───────────────────────────────────────── */

/** details 可能以 JSON 字符串回放（防御历史数据），统一解析为对象。 */
export function parseDetails(details) {
  if (!details) return null;
  if (typeof details === 'string') {
    const s = details.trim();
    if (!s) return null;
    try {
      const v = JSON.parse(s);
      return isObj(v) ? v : null;
    } catch {
      return null;
    }
  }
  return isObj(details) ? details : null;
}

/** details.kind → 'todo' | 'subagent' | ... | null（无结构化数据）。 */
export function detailsKind(details) {
  const d = parseDetails(details);
  return d && typeof d.kind === 'string' && d.kind ? d.kind : null;
}

/**
 * 把 tool_result 形状 `{ok,ms,error,details}` 与 details 合并成一次 update 补丁。
 * details 的字段优先，外层 ok/ms/error 保留（details 没写时用于收尾状态）。
 */
export function mergeCardPatch(patch) {
  const p = isObj(patch) ? patch : {};
  const d = parseDetails(p.details);
  const out = { ...p, ...(d || {}) };
  delete out.details;
  return out;
}

const STATUS_ALIASES = {
  ok: ['ok', 'done', 'success', 'succeeded', 'completed', 'complete', 'end', 'finished'],
  error: ['error', 'fail', 'failed', 'errored', 'exception'],
  canceled: ['canceled', 'cancelled', 'aborted', 'stopped', 'interrupted'],
  running: ['running', 'run', 'start', 'started', 'in_progress', 'in-progress', 'active', 'pending'],
};

/** 任意状态写法 → 'running' | 'ok' | 'error' | 'canceled' | 'idle'。 */
export function normalizeStatus(raw, ok) {
  if (raw === undefined || raw === null || raw === '') {
    if (ok === true) return 'ok';
    if (ok === false) return 'error';
    return 'running';
  }
  const s = String(raw).toLowerCase();
  for (const [key, aliases] of Object.entries(STATUS_ALIASES)) {
    if (aliases.includes(s)) {
      if (key === 'ok' && ok === false) return 'error';
      return key;
    }
  }
  return 'idle';
}

/** 状态 → 状态点 CSS 类（6px 圆点，复用 --ok/--run/--err/--idle）。 */
export function statusClass(status) {
  if (status === 'ok') return 'ok';
  if (status === 'error') return 'fail';
  if (status === 'running') return 'run';
  return 'idle';
}

const STATUS_LABEL = { running: '运行中', ok: '完成', error: '失败', canceled: '已取消', idle: '空闲' };

export function statusLabel(status) {
  return STATUS_LABEL[status] || STATUS_LABEL.idle;
}

/* ── 数字格式（tabular-nums 由 CSS 负责） ─────────────────── */

export function formatMs(ms) {
  const n = Math.max(0, toNum(ms));
  if (!n) return '';
  if (n >= 10000) return `${Math.round(n / 1000)}s`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}s`;
  return `${Math.round(n)}ms`;
}

export function formatTokens(n) {
  const v = Math.max(0, toNum(n));
  if (!v) return '0';
  if (v >= 10000) return `${Math.round(v / 1000)}k`;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(v);
}

export function normalizeUsage(usage) {
  if (!isObj(usage)) return null;
  const prompt = toNum(usage.promptTokens ?? usage.prompt_tokens ?? usage.input_tokens ?? usage.prompt);
  const completion = toNum(usage.completionTokens ?? usage.completion_tokens ?? usage.output_tokens ?? usage.completion);
  const total = toNum(usage.totalTokens ?? usage.total_tokens ?? usage.total) || prompt + completion;
  if (!prompt && !completion && !total) return null;
  return { prompt, completion, total };
}

export function formatUsage(usage) {
  const u = normalizeUsage(usage);
  return u ? `${formatTokens(u.total)} tokens` : '';
}

/** ISO / 时间戳 → 本地 `YYYY-MM-DD HH:mm`（无法解析时原样返回）。 */
export function formatTime(value) {
  if (value === undefined || value === null || value === '') return '';
  let d;
  if (typeof value === 'number') d = new Date(value < 1e11 ? value * 1000 : value);
  else if (/^\d{10,13}$/.test(String(value).trim())) {
    const n = Number(value);
    d = new Date(n < 1e11 ? n * 1000 : n);
  } else d = new Date(String(value));
  if (Number.isNaN(d.getTime())) return String(value);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/* ── todo ─────────────────────────────────────────────────── */

const TODO_STATUS = { completed: 'completed', in_progress: 'in_progress', pending: 'pending' };

export function normalizeTodoItem(item) {
  if (typeof item === 'string') return { content: item.trim(), status: 'pending' };
  const o = isObj(item) ? item : {};
  const content = toStr(o.content ?? o.text ?? o.title).trim();
  const raw = String(o.status || '').toLowerCase().replace(/-/g, '_');
  let status = 'pending';
  if (raw === 'completed' || raw === 'complete' || raw === 'done' || raw === 'finished') status = 'completed';
  else if (raw === 'in_progress' || raw === 'active' || raw === 'doing' || raw === 'running') status = 'in_progress';
  return { content, status: TODO_STATUS[status] };
}

export function normalizeTodos(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    const t = normalizeTodoItem(item);
    if (t.content) out.push(t);
  }
  return out;
}

export function todoCounts(todos) {
  const list = normalizeTodos(todos);
  const counts = { pending: 0, in_progress: 0, completed: 0, total: list.length };
  for (const t of list) counts[t.status] += 1;
  return counts;
}

function countOf(v) {
  if (Array.isArray(v)) return v.length;
  return Math.max(0, Math.round(toNum(v)));
}

/** 服务端 counts（可能因截断只给数字）→ 统一计数；total 缺失时用分项和兜底。 */
export function normalizeTodoCounts(counts, fallbackTotal = 0) {
  const c = isObj(counts) ? counts : {};
  const pending = countOf(c.pending);
  const inProgress = countOf(c.in_progress ?? c.inProgress ?? c.active ?? c.running);
  const completed = countOf(c.completed ?? c.done ?? c.finished);
  const total = countOf(c.total ?? c.all) || pending + inProgress + completed || fallbackTotal;
  return { pending, in_progress: inProgress, completed, total };
}

/** diff 既可能是计数，也可能是变更内容数组；UI 只显示数量。 */
export function normalizeTodoDiff(diff) {
  const d = isObj(diff) ? diff : {};
  return {
    added: countOf(d.added ?? d.add),
    updated: countOf(d.updated ?? d.update),
    removed: countOf(d.removed ?? d.remove ?? d.deleted),
    moved: countOf(d.moved ?? d.move ?? d.reordered),
  };
}

export function hasTodoDiff(diff) {
  const d = normalizeTodoDiff(diff);
  return Boolean(d.added || d.updated || d.removed || d.moved);
}

export function normalizeTodoDetails(details) {
  const d = parseDetails(details) || {};
  const todos = Array.isArray(d.todos) ? normalizeTodos(d.todos) : [];
  const computed = todoCounts(todos);
  const provided = isObj(d.counts) ? normalizeTodoCounts(d.counts, computed.total) : null;
  // todos 为空（截断）或服务端 total 大于明细数时，信任服务端 counts
  const counts = provided && (todos.length === 0 || provided.total > todos.length) ? provided : computed;
  return {
    kind: 'todo',
    todos,
    counts,
    previous: Array.isArray(d.previous) ? normalizeTodos(d.previous) : [],
    diff: normalizeTodoDiff(d.diff),
    truncated: Boolean(d.truncated),
    status: normalizeStatus(d.status, d.ok),
  };
}

export function todoStatusMeta(status) {
  if (status === 'completed') return { label: '已完成', dot: 'ok', glyph: '✓' };
  if (status === 'in_progress') return { label: '进行中', dot: 'run', glyph: '▸' };
  return { label: '待办', dot: 'idle', glyph: '○' };
}

/**
 * todo 卡 / todo 栏共用的一行摘要：`done/total 已完成 · 进行中：xxx`。
 * 纯函数：测试直接断言字符串。
 */
export function renderTodoSummary(details) {
  const d = normalizeTodoDetails(details);
  const total = d.counts.total || d.todos.length;
  if (!total) return d.truncated ? '任务清单已更新（明细已截断）' : '暂无任务';
  const done = d.counts.completed;
  const current = d.todos.find((t) => t.status === 'in_progress');
  let s = `${done}/${total} 已完成`;
  if (current) s += ` · 进行中：${current.content}`;
  else if (done < total) s += ` · 待办 ${total - done}`;
  if (d.truncated) s += ' · 明细已截断';
  return s;
}

function cardHead(titleText) {
  const head = node('div', 'dsh-card-head');
  head.setAttribute('role', 'button');
  head.tabIndex = 0;
  const dot = node('span', 'dsh-dot');
  const title = node('span', 'dsh-title', titleText);
  const tag = node('span', 'dsh-tag');
  tag.hidden = true;
  const meta = node('span', 'dsh-meta');
  const chev = node('span', 'dsh-chev', '›');
  head.append(dot, title, tag, meta, chev);
  return { head, dot, title, tag, meta, chev };
}

/** 卡片外壳：点击卡头展开/收起 body（原生 hidden，不重建节点）。 */
function cardShell(cls, head, body, open = false) {
  const el = node('div', `dsh-card ${cls}`);
  el.append(head, body);
  const setOpen = (v) => {
    body.hidden = !v;
    el.classList.toggle('open', v);
    head.setAttribute('aria-expanded', String(v));
  };
  setOpen(Boolean(open));
  onActivate(head, () => setOpen(body.hidden));
  return { el, body, setOpen };
}

function field(labelText, contentEl, extraCls = '') {
  const wrap = node('div', `dsh-field ${extraCls}`.trim());
  const label = node('div', 'dsh-label', labelText);
  wrap.append(label, contentEl);
  wrap.hidden = true;
  return wrap;
}

function diffChips(diff) {
  const d = normalizeTodoDiff(diff);
  const box = node('div', 'todo-diff');
  const items = [
    ['added', `+${d.added} 新增`, 'add'],
    ['updated', `~${d.updated} 更新`, 'upd'],
    ['removed', `−${d.removed} 删除`, 'del'],
    ['moved', `↕${d.moved} 调整`, 'mov'],
  ];
  for (const [key, text, cls] of items) {
    if (!d[key]) continue;
    box.append(node('span', `todo-diff-chip ${cls}`, text));
  }
  box.hidden = !hasTodoDiff(d);
  return box;
}

/**
 * todo 卡：卡头一行 `done/total 已完成 · 当前进行项`，展开后是 checklist + diff。
 * @param {object} details value.ui / 历史 details
 */
export function todoCard(details) {
  let state = normalizeTodoDetails(details);
  const { head, dot, title, meta, tag } = cardHead('任务清单');
  title.textContent = '任务清单';
  tag.hidden = true;
  const body = node('div', 'dsh-body');
  const diffBox = node('div', 'todo-diff');
  const list = node('div', 'todo-list');
  const note = node('div', 'dsh-note');
  body.append(diffBox, list, note);
  const shell = cardShell('todo-card', head, body, Boolean(details && details.open));

  const rows = [];
  const paint = () => {
    dot.className = `dsh-dot ${statusClass(state.status)}`;
    meta.textContent = state.status === 'running' && !state.todos.length && !state.counts.total
      ? '更新任务清单…'
      : renderTodoSummary(state);
    meta.title = meta.textContent;
    clear(diffBox);
    const fresh = diffChips(state.diff);
    while (fresh.firstChild) diffBox.append(fresh.firstChild);
    diffBox.hidden = fresh.hidden;
    // checklist 行按索引复用节点（数量变化时只补/删尾部）
    const n = state.todos.length;
    while (rows.length > n) {
      const r = rows.pop();
      r.el.remove();
    }
    for (let i = 0; i < n; i += 1) {
      const t = state.todos[i];
      let row = rows[i];
      if (!row) {
        const rEl = node('div', 'todo-row');
        const glyph = node('span', 'todo-glyph');
        const rDot = node('span', 'dsh-dot');
        const text = node('span', 'todo-text');
        const stateEl = node('span', 'todo-state');
        rEl.append(glyph, rDot, text, stateEl);
        row = { el: rEl, glyph, dot: rDot, text, stateEl };
        rows.push(row);
        list.append(rEl);
      }
      const sm = todoStatusMeta(t.status);
      row.el.className = `todo-row ${t.status}`;
      row.glyph.textContent = sm.glyph;
      row.dot.className = `dsh-dot ${sm.dot}`;
      row.text.textContent = t.content;
      row.stateEl.textContent = sm.label;
    }
    note.hidden = !state.truncated;
    note.textContent = state.truncated ? '明细超过单条 16KB 上限，仅保留计数。' : '';
    shell.el.classList.toggle('is-running', state.status === 'running');
  };
  paint();

  return {
    el: shell.el,
    isRunning: () => state.status === 'running',
    update(patch) {
      const p = mergeCardPatch(patch);
      const hasStatus = p.status !== undefined && p.status !== null;
      const status = hasStatus ? p.status : (typeof p.ok === 'boolean' ? (p.ok ? 'ok' : 'error') : state.status);
      const next = normalizeTodoDetails({ ...state, ...p, status });
      if (sameJson(next, state)) return;
      state = next;
      paint();
    },
  };
}

/* ── subagent ─────────────────────────────────────────────── */

export function normalizeToolCall(tc) {
  const t = isObj(tc) ? tc : {};
  const ok = t.ok === undefined ? true : Boolean(t.ok);
  return {
    name: toStr(t.name ?? t.tool, 'tool'),
    args: t.args ?? t.arguments ?? null,
    ok,
    ms: toNum(t.ms),
    error: t.error ? String(t.error) : null,
  };
}

export function normalizeToolCalls(list) {
  if (!Array.isArray(list)) return [];
  return list.map((t) => normalizeToolCall(t));
}

export function normalizeSubagentDetails(details) {
  const d = parseDetails(details) || {};
  const status = normalizeStatus(d.status, d.ok);
  return {
    kind: 'subagent',
    id: d.id !== undefined && d.id !== null ? String(d.id) : null,
    description: toStr(d.description ?? d.title, '子代理') || '子代理',
    preset: toStr(d.preset, 'researcher') || 'researcher',
    prompt: toStr(d.prompt),
    status,
    ok: typeof d.ok === 'boolean' ? d.ok : status === 'ok',
    ms: toNum(d.ms),
    usage: normalizeUsage(d.usage),
    toolCalls: normalizeToolCalls(d.toolCalls),
    text: toStr(d.text ?? d.result),
    error: d.error ? String(d.error) : null,
  };
}

/** 子代理 SSE 事件（start/tool/end）→ 新状态；非事件补丁按 details 合并。 */
export function applySubagentEvent(state, event) {
  const s = normalizeSubagentDetails(state);
  const e = isObj(event) ? event : {};
  const phase = toStr(e.phase);
  if (phase === 'start') {
    return normalizeSubagentDetails({
      ...s,
      id: e.id ?? s.id,
      description: e.description || s.description,
      preset: e.preset || s.preset,
      prompt: e.prompt || s.prompt,
      status: 'running',
      ok: undefined,
      error: null,
    });
  }
  if (phase === 'tool') {
    return {
      ...s,
      status: 'running',
      toolCalls: s.toolCalls.concat([normalizeToolCall({ name: e.name, args: e.args, ok: e.ok, ms: e.ms, error: e.error })]),
    };
  }
  if (phase === 'end') {
    return normalizeSubagentDetails({
      ...s,
      status: e.ok === false ? 'error' : 'ok',
      ok: e.ok !== false,
      ms: e.ms === undefined ? s.ms : e.ms,
      usage: e.usage === undefined ? s.usage : e.usage,
      toolCalls: Array.isArray(e.toolCalls) ? e.toolCalls : s.toolCalls,
      text: e.text === undefined ? s.text : e.text,
      error: e.error === undefined ? s.error : e.error,
    });
  }
  return normalizeSubagentDetails({ ...s, ...e, toolCalls: Array.isArray(e.toolCalls) ? e.toolCalls : s.toolCalls });
}

export function renderSubagentMeta(state) {
  const s = normalizeSubagentDetails(state);
  const bits = [statusLabel(s.status)];
  const ms = formatMs(s.ms);
  if (ms) bits.push(ms);
  const usage = formatUsage(s.usage);
  if (usage) bits.push(usage);
  if (s.toolCalls.length) bits.push(`${s.toolCalls.length} tools`);
  return bits.join(' · ');
}

function toolCallRow() {
  const el = node('div', 'sub-tool');
  const dot = node('span', 'dsh-dot');
  const name = node('span', 'sub-tool-name');
  const arg = node('span', 'sub-tool-arg');
  const meta = node('span', 'sub-tool-meta');
  el.append(dot, name, arg, meta);
  return {
    el,
    paint(tc) {
      const t = normalizeToolCall(tc);
      dot.className = `dsh-dot ${t.ok ? 'ok' : 'fail'}`;
      name.textContent = t.name;
      arg.textContent = summarizeArgs(t.name, t.args);
      arg.title = arg.textContent;
      meta.textContent = formatMs(t.ms) || (t.ok ? '完成' : '失败');
      el.title = t.error || '';
    },
  };
}

/** subagent 卡：状态点 + description + `ms · tokens · N tools`；展开 prompt/结果/工具调用。 */
export function subagentCard(details) {
  let state = normalizeSubagentDetails(details);
  const { head, dot, title, tag, meta } = cardHead(state.description);
  const body = node('div', 'dsh-body');
  const promptPre = node('pre', 'dsh-pre');
  const promptField = field('提示词', promptPre);
  const toolsList = node('div', 'sub-tools');
  const toolsField = field('工具调用', toolsList);
  const resultPre = node('pre', 'dsh-pre dsh-result');
  const resultField = field('结果', resultPre);
  const errorEl = node('div', 'dsh-error');
  errorEl.hidden = true;
  body.append(promptField, toolsField, resultField, errorEl);
  const shell = cardShell('subagent-card', head, body, Boolean(details && details.open));

  const toolRows = [];
  const paint = () => {
    dot.className = `dsh-dot ${statusClass(state.status)}`;
    title.textContent = state.description;
    tag.hidden = !state.preset;
    tag.textContent = state.preset;
    meta.textContent = renderSubagentMeta(state);
    shell.el.classList.toggle('is-running', state.status === 'running');

    promptField.hidden = !state.prompt;
    if (state.prompt) promptPre.textContent = truncate(state.prompt);

    const calls = state.toolCalls;
    while (toolRows.length > calls.length) {
      const r = toolRows.pop();
      r.el.remove();
    }
    for (let i = 0; i < calls.length; i += 1) {
      let row = toolRows[i];
      if (!row) {
        row = toolCallRow();
        toolRows.push(row);
        toolsList.append(row.el);
      }
      row.paint(calls[i]);
    }
    toolsField.hidden = calls.length === 0;

    resultField.hidden = !state.text;
    if (state.text) resultPre.textContent = truncate(state.text);
    errorEl.hidden = !state.error;
    if (state.error) errorEl.textContent = `失败：${state.error}`;
    if (state.status === 'error' && state.error) shell.setOpen(true);
  };
  paint();

  return {
    el: shell.el,
    isRunning: () => state.status === 'running',
    update(patch) {
      const p = mergeCardPatch(patch);
      const hasPhase = Boolean(p.phase);
      const direct = { ...p };
      if (!hasPhase && direct.status === undefined && typeof direct.ok === 'boolean') {
        direct.status = direct.ok ? 'ok' : 'error';
      }
      const next = hasPhase ? applySubagentEvent(state, p) : normalizeSubagentDetails({ ...state, ...direct });
      if (sameJson(next, state)) return;
      state = next;
      paint();
    },
  };
}

/* ── workflow ─────────────────────────────────────────────── */

export function normalizeWorkflowPhase(p) {
  if (typeof p === 'string') return { title: p.trim(), status: '' };
  const o = isObj(p) ? p : {};
  return {
    title: toStr(o.title ?? o.name, '阶段') || '阶段',
    status: o.status ? normalizeStatus(o.status) : '',
  };
}

export function normalizeWorkflowPhases(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const p of list) {
    const phase = normalizeWorkflowPhase(p);
    if (!phase.title || seen.has(phase.title)) continue;
    seen.add(phase.title);
    out.push(phase);
  }
  return out;
}

export function normalizeWorkflowAgent(a) {
  const o = isObj(a) ? a : {};
  const status = normalizeStatus(o.status, o.ok);
  return {
    agentId: toStr(o.agentId ?? o.agent_id ?? o.id, ''),
    description: toStr(o.description ?? o.title, '子任务') || '子任务',
    prompt: toStr(o.prompt),
    phase: toStr(o.phase),
    status,
    ok: typeof o.ok === 'boolean' ? o.ok : status === 'ok',
    ms: toNum(o.ms),
    usage: normalizeUsage(o.usage),
    preview: previewText(o.preview ?? o.valuePreview, 2000),
    error: o.error ? String(o.error) : null,
  };
}

export function normalizeWorkflowDetails(details) {
  const d = parseDetails(details) || {};
  const rawAgents = Array.isArray(d.agents) ? d.agents : (isObj(d.agents) ? Object.values(d.agents) : []);
  const logs = Array.isArray(d.logs) ? d.logs : [];
  return {
    kind: 'workflow',
    id: d.id !== undefined && d.id !== null ? String(d.id) : null,
    name: toStr(d.name ?? d.title, '') || '未命名',
    description: toStr(d.description),
    status: normalizeStatus(d.status, d.ok),
    ok: typeof d.ok === 'boolean' ? d.ok : undefined,
    ms: toNum(d.ms),
    phases: normalizeWorkflowPhases(d.phases),
    agents: rawAgents.map((a) => normalizeWorkflowAgent(a)),
    logs: logs
      .map((l) => (typeof l === 'string' ? { message: l } : { message: toStr((isObj(l) && (l.message ?? l.text)) || '') }))
      .filter((l) => l.message),
    stopReason: toStr(d.stopReason),
    agentsStarted: Math.max(0, Math.round(toNum(d.agentsStarted, 0))),
    valuePreview: previewText(d.valuePreview, 2000),
    error: d.error ? String(d.error) : null,
  };
}

function mergeWorkflowPhases(phases, incoming) {
  const list = normalizeWorkflowPhases(phases);
  for (const p of normalizeWorkflowPhases(incoming)) {
    if (!list.some((x) => x.title === p.title)) list.push(p);
  }
  return list;
}

/** workflow SSE 事件（run-start/phase/agent-start/agent-end/log/run-end）→ 新状态。 */
export function applyWorkflowEvent(state, event) {
  const s = normalizeWorkflowDetails(state);
  const e = isObj(event) ? event : {};
  const phase = toStr(e.phase);
  if (phase === 'run-start') {
    return normalizeWorkflowDetails({
      ...s,
      id: e.id ?? s.id,
      name: e.name || s.name,
      description: e.description || s.description,
      phases: mergeWorkflowPhases(s.phases, e.phases),
      status: 'running',
      ok: undefined,
      error: null,
    });
  }
  if (phase === 'phase') {
    const title = toStr(e.title, '阶段') || '阶段';
    // 进入新阶段 = 上一个阶段结束；否则旧阶段的点会一直转
    const phases = s.phases.map((p) => (
      p.status === 'running' && p.title !== title ? { ...p, status: 'ok' } : p
    ));
    const i = phases.findIndex((p) => p.title === title);
    if (i >= 0) phases[i] = { ...phases[i], status: 'running' };
    else phases.push({ title, status: 'running' });
    return { ...s, phases, currentPhase: title, status: 'running' };
  }
  if (phase === 'agent-start') {
    const agentId = toStr(e.agentId ?? e.agent_id, '') || `agent-${s.agents.length + 1}`;
    // 服务端把 agent-start 的判别值放在 phase；原「阶段标题」在 stage（兼容旧数据）。
    const stage = toStr(e.stage) || (toStr(e.phase) !== 'agent-start' ? toStr(e.phase) : '');
    const agent = normalizeWorkflowAgent({
      agentId,
      description: e.description,
      prompt: e.prompt,
      phase: stage || s.currentPhase || '',
      status: 'running',
    });
    const agents = s.agents.filter((a) => a.agentId !== agentId).concat([agent]);
    const phases = agent.phase ? mergeWorkflowPhases(s.phases, [agent.phase]) : s.phases;
    return { ...s, agents, phases, status: 'running' };
  }
  if (phase === 'agent-end') {
    const agentId = toStr(e.agentId ?? e.agent_id, '');
    const patch = {
      status: e.ok === false ? 'error' : 'ok',
      ok: e.ok !== false,
    };
    if (e.ms !== undefined) patch.ms = e.ms;
    if (e.usage !== undefined) patch.usage = e.usage;
    if (e.preview !== undefined || e.valuePreview !== undefined) patch.preview = e.preview ?? e.valuePreview;
    if (e.error !== undefined) patch.error = e.error;
    const exists = s.agents.some((a) => a.agentId === agentId);
    const agents = exists
      ? s.agents.map((a) => (a.agentId === agentId ? normalizeWorkflowAgent({ ...a, ...patch }) : a))
      : s.agents.concat([normalizeWorkflowAgent({ agentId, description: agentId, ...patch })]);
    return { ...s, agents };
  }
  if (phase === 'log') {
    const message = toStr(e.message ?? e.text);
    return { ...s, logs: message ? s.logs.concat([{ message }]).slice(-200) : s.logs };
  }
  if (phase === 'run-end') {
    const finalPhase = e.ok === false ? 'error' : 'ok';
    return normalizeWorkflowDetails({
      ...s,
      phases: s.phases.map((p) => (p.status === 'running' ? { ...p, status: finalPhase } : p)),
      status: e.ok === false ? 'error' : 'ok',
      ok: e.ok !== false,
      ms: e.ms === undefined ? s.ms : e.ms,
      agentsStarted: e.agentsStarted === undefined ? (s.agentsStarted || s.agents.length) : e.agentsStarted,
      stopReason: e.stopReason === undefined ? s.stopReason : e.stopReason,
      valuePreview: e.valuePreview === undefined ? s.valuePreview : e.valuePreview,
      error: e.error === undefined ? s.error : e.error,
    });
  }
  return normalizeWorkflowDetails({
    ...s,
    ...e,
    phases: Array.isArray(e.phases) ? mergeWorkflowPhases(s.phases, e.phases) : s.phases,
    agents: Array.isArray(e.agents) ? e.agents : s.agents,
    logs: Array.isArray(e.logs) ? e.logs : s.logs,
  });
}

/** 按 phase 分组（未声明的 phase 追加到末尾），供 workflow 卡渲染与单测断言。 */
export function groupWorkflowAgents(details) {
  const s = normalizeWorkflowDetails(details);
  const groups = s.phases.map((p) => ({ title: p.title, status: p.status || '', agents: [] }));
  const byTitle = new Map(groups.map((g) => [g.title, g]));
  for (const a of s.agents) {
    const title = a.phase || '未分阶段';
    let g = byTitle.get(title);
    if (!g) {
      g = { title, status: '', agents: [] };
      groups.push(g);
      byTitle.set(title, g);
    }
    g.agents.push(a);
  }
  return groups;
}

export function renderWorkflowMeta(state) {
  const s = normalizeWorkflowDetails(state);
  const bits = [statusLabel(s.status)];
  if (s.agents.length) bits.push(`${s.agents.length} agents`);
  const ms = formatMs(s.ms);
  if (ms) bits.push(ms);
  return bits.join(' · ');
}

function workflowAgentRow() {
  const el = node('details', 'wf-agent');
  const summary = node('summary', 'wf-agent-sum');
  const dot = node('span', 'dsh-dot');
  const desc = node('span', 'wf-desc');
  const meta = node('span', 'wf-meta');
  summary.append(dot, desc, meta);
  const body = node('div', 'wf-body');
  const promptPre = node('pre', 'dsh-pre');
  const promptField = field('提示词', promptPre);
  const previewPre = node('pre', 'dsh-pre dsh-result');
  const previewField = field('结果预览', previewPre);
  const errorEl = node('div', 'dsh-error');
  errorEl.hidden = true;
  body.append(promptField, previewField, errorEl);
  el.append(summary, body);
  return { el, dot, desc, meta, promptField, promptPre, previewField, previewPre, errorEl };
}

/** workflow 卡：头 `workflow: name` + 状态 + `N agents · ms`；按 phase 分组，每行一个 agent。 */
export function workflowCard(details) {
  let state = normalizeWorkflowDetails(details);
  const { head, dot, title, tag, meta } = cardHead(`workflow: ${state.name}`);
  const body = node('div', 'dsh-body');
  const descEl = node('div', 'dsh-desc');
  const phasesBox = node('div', 'wf-phases');
  const stopEl = node('div', 'dsh-note');
  stopEl.hidden = true;
  const logsEl = node('details', 'wf-logs');
  const logsSummary = node('summary', 'wf-logs-sum');
  const logsPre = node('pre', 'dsh-pre');
  logsEl.append(logsSummary, logsPre);
  logsEl.hidden = true;
  const valueEl = node('details', 'wf-value');
  valueEl.append(node('summary', 'wf-value-sum', '返回值预览'), node('pre', 'dsh-pre'));
  valueEl.hidden = true;
  const errorEl = node('div', 'dsh-error');
  errorEl.hidden = true;
  body.append(descEl, phasesBox, stopEl, logsEl, valueEl, errorEl);
  const shell = cardShell('workflow-card', head, body, Boolean(details && details.open));

  /** phase title → {box, list, titleEl, countEl} */
  const phaseNodes = new Map();
  /** agentId（或序号）→ 行节点 */
  const agentNodes = new Map();

  const ensurePhase = (phase) => {
    let p = phaseNodes.get(phase.title);
    if (p) return p;
    const box = node('div', 'wf-phase');
    const headEl = node('div', 'wf-phase-head');
    const pDot = node('span', `dsh-dot ${statusClass(phase.status || 'running')}`);
    const nameEl = node('span', 'wf-phase-name', phase.title);
    const countEl = node('span', 'wf-count');
    headEl.append(pDot, nameEl, countEl);
    const list = node('div', 'wf-agents');
    box.append(headEl, list);
    p = { box, list, dot: pDot, nameEl, countEl, title: phase.title };
    phaseNodes.set(phase.title, p);
    return p;
  };

  const paint = () => {
    dot.className = `dsh-dot ${statusClass(state.status)}`;
    title.textContent = `workflow: ${state.name}`;
    tag.hidden = !state.description;
    tag.textContent = state.description;
    tag.title = state.description;
    meta.textContent = renderWorkflowMeta(state);
    shell.el.classList.toggle('is-running', state.status === 'running');

    descEl.hidden = !state.description;
    descEl.textContent = state.description;

    // 保证已声明 phase 的节点存在，并按声明顺序挂到容器里（append 会移动节点，不重建）
    const groups = groupWorkflowAgents(state);
    for (const g of groups) {
      const p = ensurePhase(g);
      p.dot.className = `dsh-dot ${statusClass(g.status || 'idle')}`;
      p.countEl.textContent = g.agents.length ? String(g.agents.length) : '';
      phasesBox.append(p.box);
    }
    // 删除已不存在的 phase 节点（极少见，防御脏数据）
    const titles = new Set(groups.map((g) => g.title));
    for (const [key, p] of phaseNodes) {
      if (!titles.has(key)) {
        p.box.remove();
        phaseNodes.delete(key);
      }
    }
    // agent 行：按 agentId 更新/追加，phase 变化时移动到对应 group
    const seen = new Set();
    for (const g of groups) {
      const p = phaseNodes.get(g.title);
      if (!p) continue;
      for (const a of g.agents) {
        const key = a.agentId || `${g.title}#${a.description}`;
        seen.add(key);
        let row = agentNodes.get(key);
        const fresh = !row;
        if (!row) {
          row = workflowAgentRow();
          agentNodes.set(key, row);
        }
        const status = a.status;
        row.dot.className = `dsh-dot ${statusClass(status)}`;
        row.desc.textContent = a.description;
        row.meta.textContent = [formatMs(a.ms), formatUsage(a.usage)].filter(Boolean).join(' · ');
        row.promptField.hidden = !a.prompt;
        if (a.prompt) row.promptPre.textContent = truncate(a.prompt);
        row.previewField.hidden = !a.preview;
        if (a.preview) row.previewPre.textContent = truncate(a.preview);
        row.errorEl.hidden = !a.error;
        if (a.error) row.errorEl.textContent = `失败：${a.error}`;
        if (fresh) p.list.append(row.el);
        else if (row.el.parentElement !== p.list) p.list.append(row.el);
      }
    }
    for (const [key, row] of agentNodes) {
      if (!seen.has(key)) {
        row.el.remove();
        agentNodes.delete(key);
      }
    }

    stopEl.hidden = !state.stopReason;
    if (state.stopReason) stopEl.textContent = `停止原因：${state.stopReason}`;

    logsEl.hidden = state.logs.length === 0;
    if (state.logs.length) {
      logsSummary.textContent = `日志 (${state.logs.length})`;
      logsPre.textContent = truncate(state.logs.map((l) => l.message).join('\n'));
    }

    valueEl.hidden = !state.valuePreview;
    if (state.valuePreview) valueEl.querySelector('pre').textContent = truncate(state.valuePreview);

    errorEl.hidden = !state.error;
    if (state.error) errorEl.textContent = `失败：${state.error}`;
    if (state.status === 'error' && state.error) shell.setOpen(true);
  };
  paint();

  return {
    el: shell.el,
    isRunning: () => state.status === 'running',
    update(patch) {
      const p = mergeCardPatch(patch);
      const hasPhase = Boolean(p.phase);
      const direct = { ...p };
      if (!hasPhase && direct.status === undefined && typeof direct.ok === 'boolean') {
        direct.status = direct.ok ? 'ok' : 'error';
      }
      const next = hasPhase ? applyWorkflowEvent(state, p) : normalizeWorkflowDetails({ ...state, ...direct });
      if (sameJson(next, state)) return;
      state = next;
      paint();
    },
  };
}

/* ── skill ────────────────────────────────────────────────── */

export function normalizeSkillDetails(details) {
  const d = parseDetails(details) || {};
  return {
    kind: 'skill',
    name: toStr(d.name, '技能') || '技能',
    description: toStr(d.description),
    chars: Math.max(0, Math.round(toNum(d.chars))),
    content: toStr(d.content),
    status: normalizeStatus(d.status, d.ok),
  };
}

/** skill 卡：一行「技能：name」+ description；展开正文预览（details 未存正文时说明已注入上下文）。 */
export function skillCard(details) {
  let state = normalizeSkillDetails(details);
  const { head, dot, title, meta } = cardHead(`技能：${state.name}`);
  const body = node('div', 'dsh-body');
  const descEl = node('div', 'dsh-desc');
  const contentPre = node('pre', 'dsh-pre');
  const noteEl = node('div', 'dsh-note');
  body.append(descEl, contentPre, noteEl);
  const shell = cardShell('skill-card', head, body, Boolean(details && details.open));

  const paint = () => {
    dot.className = `dsh-dot ${statusClass(state.status)}`;
    title.textContent = `技能：${state.name}`;
    meta.textContent = state.chars ? `${state.chars} 字` : statusLabel(state.status);
    shell.el.classList.toggle('is-running', state.status === 'running');
    descEl.hidden = !state.description;
    descEl.textContent = state.description;
    contentPre.hidden = !state.content;
    if (state.content) contentPre.textContent = truncate(state.content);
    noteEl.hidden = Boolean(state.content);
    if (!state.content) noteEl.textContent = `正文 ${state.chars || 0} 字已按需注入模型上下文；界面不重复展示。`;
  };
  paint();

  return {
    el: shell.el,
    isRunning: () => state.status === 'running',
    update(patch) {
      const p = mergeCardPatch(patch);
      const next = normalizeSkillDetails({ ...state, ...p });
      if (sameJson(next, state)) return;
      state = next;
      paint();
    },
  };
}

/* ── session_search ───────────────────────────────────────── */

export function normalizeSessionResult(r) {
  const o = isObj(r) ? r : {};
  return {
    chatId: o.chatId !== undefined && o.chatId !== null ? String(o.chatId) : '',
    title: toStr(o.title, ''),
    workNo: o.workNo !== undefined && o.workNo !== null ? String(o.workNo) : '',
    workTitle: toStr(o.workTitle, ''),
    messageId: o.messageId !== undefined && o.messageId !== null ? String(o.messageId) : '',
    role: toStr(o.role, ''),
    createdAt: o.createdAt ?? null,
    snippet: toStr(o.snippet),
    score: o.score === undefined ? null : toNum(o.score),
  };
}

export function normalizeSessionSearchDetails(details) {
  const d = parseDetails(details) || {};
  const results = Array.isArray(d.results) ? d.results.map((r) => normalizeSessionResult(r)) : [];
  const total = Math.max(0, Math.round(toNum(d.total, results.length))) || results.length;
  return {
    kind: 'session_search',
    query: toStr(d.query),
    scope: toStr(d.scope, 'all') || 'all',
    total,
    degraded: Boolean(d.degraded),
    results,
    status: normalizeStatus(d.status, d.ok),
    error: d.error ? String(d.error) : null,
  };
}

/**
 * session_search 卡：结果列表，每行 title / work / snippet / time。
 * @param {object} details
 * @param {{onOpenChat?:(r:object)=>void}} [opts] 点击行时切到对应会话
 */
export function sessionSearchCard(details, opts = {}) {
  let state = normalizeSessionSearchDetails(details);
  const onOpenChat = typeof opts.onOpenChat === 'function' ? opts.onOpenChat : null;
  const { head, dot, title, tag, meta } = cardHead('检索历史会话');
  title.textContent = '检索历史会话';
  tag.hidden = true;
  const body = node('div', 'dsh-body');
  const list = node('div', 'ss-list');
  const emptyEl = node('div', 'dsh-note');
  body.append(list, emptyEl);
  const shell = cardShell('session_search-card', head, body, Boolean(details && details.open));

  const paint = () => {
    dot.className = `dsh-dot ${statusClass(state.status)}`;
    tag.hidden = !state.query;
    tag.textContent = state.query;
    tag.title = state.query;
    const bits = [];
    if (state.status === 'running') bits.push('检索中…');
    else bits.push(`${state.total} 条结果`);
    if (state.degraded) bits.push('降级 LIKE');
    meta.textContent = bits.join(' · ');
    shell.el.classList.toggle('is-running', state.status === 'running');

    clear(list);
    for (const r of state.results) {
      const row = node('div', 'ss-row');
      row.setAttribute('role', 'button');
      row.tabIndex = 0;
      row.title = '点击切换到该会话';
      const headEl = node('div', 'ss-head');
      headEl.append(node('span', 'ss-title', r.title || `会话 #${r.chatId || '?'}`));
      const work = r.workTitle || (r.workNo ? `文献 ${r.workNo}` : '');
      if (work) headEl.append(node('span', 'ss-work', work));
      const snip = node('div', 'ss-snip', r.snippet || '（无片段）');
      const metaEl = node('div', 'ss-meta');
      const bits2 = [];
      if (r.messageId) bits2.push(`#${r.messageId}`);
      if (r.role) bits2.push(r.role);
      const time = formatTime(r.createdAt);
      if (time) bits2.push(time);
      metaEl.textContent = bits2.join(' · ');
      row.append(headEl, snip, metaEl);
      onActivate(row, () => {
        if (onOpenChat) onOpenChat(r);
      });
      list.append(row);
    }
    emptyEl.hidden = state.results.length > 0 || state.status === 'running';
    if (!emptyEl.hidden) emptyEl.textContent = state.error ? `检索失败：${state.error}` : '未找到匹配的历史会话。';
  };
  paint();

  return {
    el: shell.el,
    isRunning: () => state.status === 'running',
    update(patch) {
      const p = mergeCardPatch(patch);
      const wasRunning = state.status === 'running';
      const next = normalizeSessionSearchDetails({ ...state, ...p });
      if (sameJson(next, state)) return;
      state = next;
      paint();
      if (wasRunning && state.status === 'ok' && state.results.length) shell.setOpen(true);
    },
  };
}

/* ── 普通工具卡（沿用原 .tool-card 视觉） ──────────────────── */

export const TOOL_LABELS = { lit_search: '检索文献', lit_read: '读原文', lit_translation: '读译文' };

export function summarizeArgs(name, args) {
  const a = isObj(args) ? args : {};
  if (name === 'lit_search') return a.q ? `「${String(a.q).slice(0, 36)}」` : '';
  if (name === 'lit_read' || name === 'lit_translation') {
    const no = a.no ? `${a.no} ` : '';
    const from = a.from || 1;
    return `${no}p${from}${a.to ? `-${a.to}` : ' 起'}`;
  }
  if (name === 'skill') return a.name ? String(a.name) : '';
  if (name === 'subagent') return a.description ? String(a.description) : '';
  if (name === 'workflow') return isObj(a.meta) && a.meta.name ? String(a.meta.name) : '';
  if (name === 'session_search') return a.query ? `「${String(a.query).slice(0, 30)}」` : '';
  const s = JSON.stringify(a);
  return s && s !== '{}' ? s.slice(0, 48) : '';
}

/**
 * 普通工具卡：一行「工具名 + 参数摘要 + 耗时」。
 * 兼容旧 `makeToolCard` 的 DOM 结构与类名（.tool-card/.tdot/.tname/.targ/.tmeta）。
 */
export function genericToolCard(entry) {
  const e = isObj(entry) ? entry : {};
  const state = {
    name: toStr(e.name, 'tool') || 'tool',
    args: isObj(e.args) ? e.args : {},
    ok: typeof e.ok === 'boolean' ? e.ok : undefined,
    ms: toNum(e.ms),
    chars: Math.max(0, Math.round(toNum(e.chars))),
    error: e.error ? String(e.error) : null,
    status: e.status !== undefined ? normalizeStatus(e.status, e.ok) : (e.ok === undefined ? 'running' : null),
  };

  const el = node('div', 'tool-card running');
  const dot = node('span', 'tdot');
  const label = node('span', 'tname');
  const arg = node('span', 'targ');
  const meta = node('span', 'tmeta');
  el.append(dot, label, arg, meta);

  const paint = () => {
    const running = state.status === 'running' || (state.status === null && typeof state.ok !== 'boolean');
    const failed = state.status === 'error' || (state.status === null && state.ok === false);
    el.className = `tool-card${running ? ' running' : failed ? ' fail' : ' ok'}`;
    label.textContent = TOOL_LABELS[state.name] || state.name;
    arg.textContent = summarizeArgs(state.name, state.args);
    arg.title = arg.textContent;
    if (running) {
      meta.textContent = '运行中…';
      el.title = '';
      return;
    }
    if (failed) {
      meta.textContent = '失败';
      el.title = state.error || '工具执行失败';
      return;
    }
    const bits = [];
    if (state.ms) bits.push(`${state.ms} ms`);
    if (state.chars) bits.push(`${state.chars} 字`);
    meta.textContent = bits.join(' · ') || '完成';
    el.title = '';
  };
  paint();

  return {
    el,
    isRunning: () => state.status === 'running' || (state.status === null && typeof state.ok !== 'boolean'),
    update(patch) {
      const p = mergeCardPatch(patch);
      if (p.name) state.name = toStr(p.name, state.name) || state.name;
      if (isObj(p.args)) state.args = p.args;
      if (p.status !== undefined && p.status !== null) state.status = normalizeStatus(p.status, p.ok);
      if (typeof p.ok === 'boolean') {
        state.ok = p.ok;
        state.status = p.ok ? 'ok' : 'error';
      }
      if (p.ms !== undefined) state.ms = toNum(p.ms);
      if (p.chars !== undefined) state.chars = Math.max(0, Math.round(toNum(p.chars)));
      if (p.error !== undefined) state.error = p.error ? String(p.error) : null;
      paint();
    },
  };
}

/* ── details → 卡片分派 ───────────────────────────────────── */

export function cardKindForTool(name) {
  const n = toStr(name);
  if (n === 'todo_write') return 'todo';
  if (n === 'skill') return 'skill';
  if (n === 'subagent') return 'subagent';
  if (n === 'workflow') return 'workflow';
  if (n === 'session_search') return 'session_search';
  return 'generic';
}

/** 按 details.kind 建卡；无结构化数据时退回普通工具卡。 */
export function createCardForDetails(details, opts = {}) {
  const d = parseDetails(details) || {};
  const kind = detailsKind(d);
  if (kind === 'todo') return todoCard(d);
  if (kind === 'subagent') return subagentCard(d);
  if (kind === 'workflow') return workflowCard(d);
  if (kind === 'skill') return skillCard(d);
  if (kind === 'session_search') return sessionSearchCard(d, opts);
  return genericToolCard(d);
}

/** 实时 `tool` 事件：按工具名预建占位卡（运行中），details 到达后 update。 */
export function placeholderCard(name, args, opts = {}) {
  const a = isObj(args) ? args : {};
  const kind = cardKindForTool(name);
  if (kind === 'todo') return todoCard({ todos: [], counts: { total: 0 }, status: 'running' });
  if (kind === 'skill') return skillCard({ name: a.name, description: '', chars: 0, status: 'running' });
  if (kind === 'subagent') {
    return subagentCard({ id: null, description: a.description || '子代理', preset: a.preset, prompt: a.prompt, status: 'running' });
  }
  if (kind === 'workflow') {
    const meta = isObj(a.meta) ? a.meta : {};
    return workflowCard({ id: null, name: meta.name || a.name || '未命名', description: meta.description || '', phases: meta.phases || [], status: 'running' });
  }
  if (kind === 'session_search') {
    return sessionSearchCard({ query: a.query, scope: a.scope, status: 'running', results: [] }, opts);
  }
  return genericToolCard({ name, args: a });
}
