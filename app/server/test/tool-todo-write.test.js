/**
 * todo_write 单测：schema、参数校验、成功/失败、事件、render 文本、value.ui 形状。
 *
 * 全部用注入的 fake ctx.deps（core `todo-store`），不碰真实 DB、不调 LLM；
 * 断言里的阈值优先读 config（A 改默认值时不至于把测试写死）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../config.js';
import { createRegistry } from '../services/chat/registry.js';
import {
  tool,
  countTodos,
  computeTodoDiff,
  renderTodo,
} from '../services/chat/tools/todo-write.js';

const STATUSES = ['pending', 'in_progress', 'completed'];

/** fake core todo-store：实现 normalizeTodos/readTodo/writeTodo 并记录调用 */
function fakeStore(previous = [], hooks = {}) {
  const calls = { normalize: [], read: 0, write: 0, writeArgs: null };
  return {
    calls,
    normalizeTodos(input, opts) {
      calls.normalize.push(opts);
      const seen = new Set();
      const todos = input.map((t) => {
        const content = String(t && t.content != null ? t.content : '').trim();
        if (!content) throw new Error('content 不能为空');
        if (seen.has(content)) throw new Error(`content 重复：${content}`);
        seen.add(content);
        if (!STATUSES.includes(t.status)) throw new Error(`status 非法：${t.status}`);
        return { content, status: t.status };
      });
      // 故意给一个空 counts：工具必须自己数，不能依赖 core 的字段名
      return { todos, counts: {} };
    },
    async readTodo() {
      calls.read += 1;
      if (hooks.readThrows) throw new Error('db down');
      return previous.map((t) => ({ ...t }));
    },
    async writeTodo(chatId, todos) {
      calls.write += 1;
      calls.writeArgs = { chatId, todos };
      if (hooks.writeThrows) throw new Error('db down');
    },
  };
}

function makeCtx(store, extra = {}) {
  const events = [];
  return {
    events,
    ctx: {
      chatId: 42,
      deps: { todoStore: store },
      emit(name, payload) {
        events.push({ name, payload });
      },
      ...extra,
    },
  };
}

test('schema：name/参数/additionalProperties 与 DSH 同名同参', () => {
  assert.equal(tool.name, 'todo_write');
  const fn = tool.schema.function;
  assert.equal(fn.name, 'todo_write');
  assert.ok(fn.description.includes('整表替换'));
  assert.deepEqual(fn.parameters.required, ['todos']);
  assert.equal(fn.parameters.additionalProperties, false);
  assert.equal(fn.parameters.properties.todos.type, 'array');
  assert.deepEqual(fn.parameters.properties.todos.items.properties.status.enum, STATUSES);
});

test('成功：正常化清单、counts 自算、diff/ui/事件 与 writeTodo', async () => {
  const store = fakeStore([]);
  const { ctx, events } = makeCtx(store);

  const value = await tool.execute(
    {
      todos: [
        { content: ' 检索 ', status: 'pending' },
        { content: '精读', status: 'in_progress' },
      ],
    },
    ctx,
  );

  assert.deepEqual(value.todos, [
    { content: '检索', status: 'pending' },
    { content: '精读', status: 'in_progress' },
  ]);
  assert.deepEqual(value.counts, { pending: 1, inProgress: 1, completed: 0, total: 2 });
  assert.deepEqual(value.previous, []);
  assert.deepEqual(value.diff.added, [
    { content: '检索', status: 'pending' },
    { content: '精读', status: 'in_progress' },
  ]);
  assert.deepEqual(value.diff.updated, []);
  assert.deepEqual(value.diff.removed, []);
  assert.deepEqual(value.diff.moved, []);
  assert.deepEqual(value.ui, {
    kind: 'todo',
    todos: value.todos,
    counts: value.counts,
    previous: value.previous,
    diff: value.diff,
  });

  // 事件：ctx.emit('todo', {todos,counts,diff})，不带 ui
  assert.deepEqual(events, [
    { name: 'todo', payload: { todos: value.todos, counts: value.counts, diff: value.diff } },
  ]);

  assert.equal(store.calls.read, 1);
  assert.equal(store.calls.write, 1);
  assert.equal(store.calls.writeArgs.chatId, 42);
  assert.deepEqual(store.calls.writeArgs.todos, value.todos);

  const cfg = config.chat.todo || {};
  assert.deepEqual(store.calls.normalize[0], {
    allowParallel: cfg.allowParallel === true,
    maxItems: Number.isFinite(Number(cfg.maxItems)) ? Number(cfg.maxItems) : 50,
  });
});

test('与上一次清单对比：updated/added/moved 都算对', async () => {
  const previous = [
    { content: 'A', status: 'pending' },
    { content: 'B', status: 'in_progress' },
  ];
  const store = fakeStore(previous);
  const { ctx } = makeCtx(store);

  const value = await tool.execute(
    {
      todos: [
        { content: 'B', status: 'completed' },
        { content: 'A', status: 'pending' },
        { content: 'C', status: 'pending' },
      ],
    },
    ctx,
  );

  assert.deepEqual(value.counts, { pending: 2, inProgress: 0, completed: 1, total: 3 });
  assert.deepEqual(value.diff, {
    added: [{ content: 'C', status: 'pending' }],
    updated: [{ content: 'B', from: 'in_progress', to: 'completed' }],
    removed: [],
    moved: [
      { content: 'B', from: 1, to: 0 },
      { content: 'A', from: 0, to: 1 },
    ],
  });
});

test('没有 chatId：不读历史、不写历史，但清单与事件照常返回', async () => {
  const store = fakeStore([{ content: 'old', status: 'pending' }]);
  const events = [];
  const ctx = {
    deps: { todoStore: store },
    emit(name, payload) {
      events.push({ name, payload });
    },
  };

  const value = await tool.execute({ todos: [{ content: 'X', status: 'pending' }] }, ctx);

  assert.equal(store.calls.read, 0);
  assert.equal(store.calls.write, 0);
  assert.deepEqual(value.previous, []);
  assert.equal(value.counts.pending, 1);
  assert.equal(events.length, 1);
});

test('历史读/写失败不阻断本次结果（best-effort）', async () => {
  const store = fakeStore([{ content: 'old', status: 'pending' }], {
    readThrows: true,
    writeThrows: true,
  });
  const { ctx } = makeCtx(store);

  const value = await tool.execute({ todos: [{ content: 'X', status: 'completed' }] }, ctx);

  assert.deepEqual(value.previous, []);
  assert.equal(value.counts.completed, 1);
  assert.equal(store.calls.write, 1);
});

test('参数校验：todos 不是数组时抛 E_BAD_REQUEST 文案', async () => {
  const { ctx } = makeCtx(fakeStore());
  await assert.rejects(tool.execute({}, ctx), /todos 必须是数组/);
  await assert.rejects(tool.execute(null, ctx), /todos 必须是数组/);
  await assert.rejects(tool.execute({ todos: 'x' }, ctx), /todos 必须是数组/);
});

test('core 校验错误（空 content/重复/非法 status）原样冒泡', async () => {
  const { ctx } = makeCtx(fakeStore());
  await assert.rejects(
    tool.execute({ todos: [{ content: '  ', status: 'pending' }] }, ctx),
    /content 不能为空/,
  );
  await assert.rejects(
    tool.execute(
      {
        todos: [
          { content: 'A', status: 'pending' },
          { content: 'A', status: 'pending' },
        ],
      },
      ctx,
    ),
    /content 重复/,
  );
  await assert.rejects(
    tool.execute({ todos: [{ content: 'A', status: 'done' }] }, ctx),
    /status 非法/,
  );
});

test('core 依赖形状不对（缺 normalizeTodos）时报可读错误', async () => {
  const ctx = { chatId: 1, deps: { todoStore: {} }, emit() {} };
  await assert.rejects(tool.execute({ todos: [] }, ctx), /normalizeTodos/);
});

test('render：固定文案', () => {
  assert.equal(
    renderTodo({}, { counts: { pending: 2, inProgress: 1, completed: 3 } }),
    'Updated todo list: 2 pending, 1 in progress, 3 completed',
  );
  assert.equal(
    renderTodo({}, { counts: { pending: 0, inProgress: 0, completed: 0 } }),
    'Updated todo list: 0 pending, 0 in progress, 0 completed',
  );
});

test('countTodos / computeTodoDiff 纯函数', () => {
  assert.deepEqual(
    countTodos([
      { status: 'pending' },
      { status: 'in_progress' },
      { status: 'completed' },
      { status: '未知' },
      null,
    ]),
    { pending: 3, inProgress: 1, completed: 1, total: 5 },
  );
  assert.deepEqual(countTodos(null), { pending: 0, inProgress: 0, completed: 0, total: 0 });

  assert.deepEqual(computeTodoDiff([], []), { added: [], updated: [], removed: [], moved: [] });
  assert.deepEqual(
    computeTodoDiff([{ content: 'A', status: 'pending' }], []),
    { added: [], updated: [], removed: [{ content: 'A', status: 'pending' }], moved: [] },
  );
});

test('registry 集成：execute→render 走通，非法参数变成工具错误', async () => {
  const reg = createRegistry([tool], { maxCalls: 4 });
  const { ctx } = makeCtx(fakeStore());

  const ok = await reg.run('todo_write', { todos: [{ content: 'X', status: 'completed' }] }, ctx);
  assert.equal(ok.ok, true);
  assert.equal(ok.text, 'Updated todo list: 0 pending, 0 in progress, 1 completed');
  assert.equal(ok.value.ui.kind, 'todo');

  const bad = await reg.run('todo_write', { todos: 'x' }, ctx);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /todos 必须是数组/);
});
