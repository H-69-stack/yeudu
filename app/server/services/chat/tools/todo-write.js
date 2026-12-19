/**
 * `todo_write` —— 跨轮任务清单（与 DSH 同名同参：`todo_write`，`{todos:[{content,status}]}`）。
 *
 * 三条契约（设计文档 §4.1）：
 *   1) **整表替换**：模型每次提交完整清单，不是增量补丁；服务端负责 diff。
 *   2) 校验交给 core `todo-store.normalizeTodos`（唯一实现处：去空格、去重、状态枚举、
 *      单 `in_progress` 约束、条数上限）；工具层不复制一份规则，避免两边漂移。
 *   3) `execute` 只返回规范 JSON（含 `value.ui`），模型可见文本由 `render` 生成；
 *      实时事件 `ctx.emit('todo', {todos,counts,diff})`，历史回放由 `tool_calls[].details` 完成。
 *
 * diff 的具体形状（供 UI 子代理 C 消费，写死在 `computeTodoDiff` 里）：
 *   added:   [{content, status}]
 *   removed: [{content, status}]
 *   updated: [{content, from, to}]   // 同一 content，status 变了
 *   moved:   [{content, from, to}]   // 同一 content，下标变了（from/to 是 0 基）
 */
import { config } from '../../../config.js';
import { AppError } from '../../../errors.js';
import { defineTool } from '../registry.js';
import { emit, resolveDeps } from './_core.js';

const STATUSES = ['pending', 'in_progress', 'completed'];

/** 由清单本身统计（不依赖 core 返回的 counts 字段名，保证 UI/渲染契约稳定） */
export function countTodos(todos) {
  const counts = { pending: 0, inProgress: 0, completed: 0, total: 0 };
  for (const t of Array.isArray(todos) ? todos : []) {
    counts.total += 1;
    const status = t && t.status;
    if (status === 'completed') counts.completed += 1;
    else if (status === 'in_progress') counts.inProgress += 1;
    else counts.pending += 1;
  }
  return counts;
}

/**
 * 计算两次清单的差异（按 content 对齐 —— content 在同一清单内唯一）。
 * @param {Array} previous 上一次的清单（来自 core readTodo，可能为空）
 * @param {Array} todos 本次提交的清单（已 normalize）
 */
export function computeTodoDiff(previous, todos) {
  const prev = Array.isArray(previous) ? previous : [];
  const next = Array.isArray(todos) ? todos : [];
  const prevBy = new Map();
  prev.forEach((t, i) => {
    const content = String((t && t.content) || '');
    if (!prevBy.has(content)) prevBy.set(content, { status: t && t.status, index: i });
  });
  const nextBy = new Map();
  next.forEach((t, i) => {
    const content = String((t && t.content) || '');
    if (!nextBy.has(content)) nextBy.set(content, { status: t && t.status, index: i });
  });

  const added = [];
  const updated = [];
  const moved = [];
  const removed = [];
  for (const [content, cur] of nextBy) {
    const old = prevBy.get(content);
    if (!old) {
      added.push({ content, status: cur.status });
      continue;
    }
    if (old.status !== cur.status) updated.push({ content, from: old.status, to: cur.status });
    if (old.index !== cur.index) moved.push({ content, from: old.index, to: cur.index });
  }
  for (const [content, old] of prevBy) {
    if (!nextBy.has(content)) removed.push({ content, status: old.status });
  }
  return { added, updated, removed, moved };
}

export function renderTodo(_args, value) {
  const c = (value && value.counts) || {};
  return `Updated todo list: ${c.pending || 0} pending, ${c.inProgress || 0} in progress, ${c.completed || 0} completed`;
}

export const tool = defineTool({
  name: 'todo_write',
  description:
    '维护当前对话的任务清单（跨轮保留，用户能在界面上看到进度）。语义是**整表替换**：把完整清单一次提交，不是只提交变化项。适合多步研究任务（检索→精读→对比→成文）；简单一问一答不要用。每条 item 形如 {"content":"读 4.13 的 method","status":"in_progress"}，status 只能是 pending / in_progress / completed；默认同一时刻只允许一条 in_progress。',
  parameters: {
    todos: {
      type: 'array',
      required: true,
      description: '完整任务清单（整表替换）。每项 {content, status}；content 去空格后必须非空且互不相同，status ∈ pending|in_progress|completed',
      items: {
        type: 'object',
        properties: {
          content: { type: 'string' },
          status: { type: 'string', enum: STATUSES },
        },
        required: ['content', 'status'],
      },
    },
  },
  outputSchema: {
    type: 'object',
    required: ['todos', 'counts', 'previous', 'diff', 'ui'],
    properties: {
      todos: { type: 'array' },
      counts: { type: 'object' },
      previous: { type: 'array' },
      diff: { type: 'object' },
      ui: { type: 'object' },
    },
  },
  async execute(args, ctx = {}) {
    if (!args || !Array.isArray(args.todos)) {
      throw new AppError('E_BAD_REQUEST', 'todos 必须是数组：整表提交 [{content,status}, ...]');
    }
    const deps = await resolveDeps(ctx, 'todoStore', ['normalizeTodos']);
    const todoCfg = (config.chat && config.chat.todo) || {};
    const maxItems = Number.isFinite(Number(todoCfg.maxItems)) ? Number(todoCfg.maxItems) : 50;

    // 校验/规整的唯一实现处是 core（§5）；工具不再复制一套规则
    const normalized = deps.normalizeTodos(args.todos, {
      allowParallel: todoCfg.allowParallel === true,
      maxItems,
    });
    const todos = Array.isArray(normalized && normalized.todos) ? normalized.todos : [];
    const counts = countTodos(todos);

    // 上一次清单：从落库的 tool_calls 投影出来（没有 chatId 时按空清单处理，不影响本次写入）
    let previous = [];
    if (typeof deps.readTodo === 'function' && ctx.chatId != null) {
      try {
        const last = await deps.readTodo(ctx.chatId);
        previous = Array.isArray(last) ? last : [];
      } catch {
        previous = []; // 读历史失败只影响 diff 展示，不应让本次清单写不进去
      }
    }

    const diff = computeTodoDiff(previous, todos);

    // 持久化由 tool_calls[].details 完成（§5「writeTodo 不单独落表」）
    if (typeof deps.writeTodo === 'function' && ctx.chatId != null) {
      try {
        await deps.writeTodo(ctx.chatId, todos);
      } catch {
        /* 同上：best-effort，不阻断工具结果 */
      }
    }

    const ui = { kind: 'todo', todos, counts, previous, diff };
    emit(ctx, 'todo', { todos, counts, diff });
    return { todos, counts, previous, diff, ui };
  },
  render: renderTodo,
});
