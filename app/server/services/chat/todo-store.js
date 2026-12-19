/**
 * todo 清单的规整与回读（`todo_write` 工具的持久层）。
 *
 * 设计口径（见 `02-design/优化落地-研究编排与DSH式UI.md` §4.1）：
 *   ｜ **不建表**：清单状态就存在「最近一条带 todo_write 的 assistant 消息」的 `tool_calls[].details` 里。
 *      这样清单和对话是同一份时间线，回滚/删除会话天然一致，也省掉一次 schema 迁移；
 *   ｜ 规整规则（强约束，避免模型写出半截清单）：content 去空格非空且**不重复**、
 *      status 只能是 pending/in_progress/completed、默认**最多一个** in_progress（allowParallel 才放开）；
 *   ｜ 违规一律抛 `E_BAD_REQUEST`（带 detail），由 registry 转成 tool 错误回给模型 —— 模型能自己改。
 *
 * `writeTodo` 只是「校验 + 返回规范形状」的语义占位（正文由 tool_calls 承载），
 * 刻意不碰数据库：工具层不应该有第二条写库路径。
 */
import { all } from '../../db.js';
import { AppError } from '../../errors.js';
import { createLogger } from '../../logger.js';

const log = createLogger('todo');

export const TODO_STATUSES = ['pending', 'in_progress', 'completed'];

function bad(message, detail) {
  throw new AppError('E_BAD_REQUEST', message, detail);
}

/**
 * 规整并校验清单。
 * @param {Array<{content:string, status?:string}>} input
 * @param {{allowParallel?:boolean, maxItems?:number}} [opts]
 * @returns {{todos:Array<{content:string,status:string}>, counts:{pending:number,in_progress:number,completed:number,total:number}}}
 */
export function normalizeTodos(input, { allowParallel = false, maxItems = 50 } = {}) {
  if (!Array.isArray(input)) bad('todos 必须是数组', { got: typeof input });
  const limit = Math.max(1, Number(maxItems) || 50);
  if (input.length > limit) bad(`todos 最多 ${limit} 项`, { items: input.length, maxItems: limit });

  const todos = [];
  const seen = new Set();
  for (let i = 0; i < input.length; i += 1) {
    const raw = input[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      bad(`todos[${i}] 必须是对象`, { index: i });
    }
    const content = String(raw.content == null ? '' : raw.content).trim();
    if (!content) bad(`todos[${i}].content 不能为空`, { index: i });
    if (content.length > 500) bad(`todos[${i}].content 超过 500 字符`, { index: i, chars: content.length });
    if (seen.has(content)) bad(`todos 出现重复项：${content.slice(0, 40)}`, { index: i });
    seen.add(content);
    const status = String(raw.status == null ? 'pending' : raw.status).trim();
    if (!TODO_STATUSES.includes(status)) {
      bad(`todos[${i}].status 只能是 ${TODO_STATUSES.join('/')}`, { index: i, status });
    }
    todos.push({ content, status });
  }

  const counts = {
    pending: todos.filter((t) => t.status === 'pending').length,
    in_progress: todos.filter((t) => t.status === 'in_progress').length,
    completed: todos.filter((t) => t.status === 'completed').length,
    total: todos.length,
  };
  if (!allowParallel && counts.in_progress > 1) {
    bad('同一时间只能有一项 in_progress（把其它项改成 pending 或 completed）', {
      in_progress: counts.in_progress,
    });
  }
  return { todos, counts };
}

/** 从 tool_calls JSON 里找清单（兼容 `{kind:'todo',todos}` 与裸 `{todos}` 两种 details） */
function todosFromDetails(details) {
  if (!details || typeof details !== 'object') return null;
  const list = details.todos;
  if (!Array.isArray(list)) return null;
  return list
    .filter((t) => t && typeof t === 'object' && typeof t.content === 'string')
    .map((t) => ({
      content: t.content,
      status: TODO_STATUSES.includes(t.status) ? t.status : 'pending',
    }));
}

/**
 * 回读当前清单：倒序扫 assistant 消息的 `tool_calls`，取最近一次 `todo_write` 的 details。
 * 只扫最近 40 条（清单状态一定是最近写的那条，更早的没有意义），坏 JSON 直接跳过。
 * @param {number} chatId
 * @returns {Array<{content:string,status:string}>} 没写过 → []
 */
export function readTodo(chatId) {
  const cid = Number(chatId);
  if (!Number.isInteger(cid) || cid <= 0) return [];
  const rows = all(
    `SELECT tool_calls FROM messages
      WHERE chat_id = ? AND role = 'assistant' AND tool_calls IS NOT NULL AND tool_calls <> '[]'
      ORDER BY id DESC LIMIT 40`,
    [cid],
  );
  for (const row of rows) {
    let calls = [];
    try {
      calls = JSON.parse(row.tool_calls || '[]');
    } catch {
      continue;
    }
    if (!Array.isArray(calls)) continue;
    for (let i = calls.length - 1; i >= 0; i -= 1) {
      const c = calls[i];
      if (!c || c.name !== 'todo_write') continue;
      const list = todosFromDetails(c.details);
      if (list) return list;
    }
  }
  return [];
}

/**
 * 写清单（语义入口）：规整后返回规范形状。**不落表**（正文由 tool_calls.details 承载）。
 * @param {number} chatId 仅用于日志与返回值
 * @param {Array} todos
 * @param {{allowParallel?:boolean, maxItems?:number}} [opts]
 */
export function writeTodo(chatId, todos, opts = {}) {
  const { todos: normalized, counts } = normalizeTodos(todos, opts);
  log.info('todo.write', { chatId: Number(chatId) || null, total: counts.total, inProgress: counts.in_progress });
  return { chatId: Number(chatId) || null, todos: normalized, counts, persisted: false };
}

/**
 * 两次清单的差异（`todo_write` 的 `diff` 字段，供 UI 做「新增/修改/移除/挪位」高亮）。
 * 以 content 为身份：内容唯一，所以不需要额外 id。
 * @param {Array<{content:string,status:string}>} previous
 * @param {Array<{content:string,status:string}>} next
 * @returns {{added:string[], updated:string[], removed:string[], moved:string[]}}
 */
export function diffTodos(previous, next) {
  const prev = Array.isArray(previous) ? previous : [];
  const now = Array.isArray(next) ? next : [];
  const prevMap = new Map(prev.map((t, i) => [t.content, { status: t.status, index: i }]));
  const nowMap = new Map(now.map((t, i) => [t.content, { status: t.status, index: i }]));
  const added = [];
  const updated = [];
  const moved = [];
  const removed = [];
  for (const [content, cur] of nowMap) {
    const old = prevMap.get(content);
    if (!old) {
      added.push(content);
      continue;
    }
    if (old.status !== cur.status) updated.push(content);
    else if (old.index !== cur.index) moved.push(content);
  }
  for (const content of prevMap.keys()) {
    if (!nowMap.has(content)) removed.push(content);
  }
  return { added, updated, removed, moved };
}
