/**
 * workflow 单测：schema、脚本/args 校验、meta 规整、事件流→ui、render、失败语义。
 *
 * 工具本身不做 vm 沙箱（core 负责）：测试全部注入 fake `runWorkflow`，
 * 只验证「参数校验 → 调 core → 转发事件 → 组装 ui/render」这一段职责。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../config.js';
import { AppError } from '../errors.js';
import { createRegistry } from '../services/chat/registry.js';
import {
  tool,
  renderWorkflow,
  normalizeMeta,
  serializeValue,
  classifyWorkflowEvent,
} from '../services/chat/tools/workflow.js';

function fakeRun({ events = [], result } = {}) {
  const calls = [];
  const fn = async (opts) => {
    calls.push(opts);
    for (const ev of events) opts.onEvent(ev);
    return result === undefined
      ? { name: 'wf', agentsStarted: 0, value: null, stopReason: 'completed', ms: 10 }
      : result;
  };
  return { fn, calls };
}

function makeCtx(runWorkflow, extraDeps = {}, extra = {}) {
  const events = [];
  return {
    events,
    ctx: {
      chatId: 1,
      signal: { aborted: false },
      deps: { workflow: { runWorkflow, ...extraDeps } },
      emit(name, payload) {
        events.push({ name, payload });
      },
      ...extra,
    },
  };
}

test('schema：script 必填，meta/args 可选对象', () => {
  assert.equal(tool.name, 'workflow');
  const fn = tool.schema.function;
  assert.deepEqual(fn.parameters.required, ['script']);
  assert.equal(fn.parameters.properties.script.type, 'string');
  assert.equal(fn.parameters.properties.meta.type, 'object');
  assert.equal(fn.parameters.properties.args.type, 'object');
  assert.equal(fn.parameters.additionalProperties, false);
  assert.match(fn.description, /agent\(/);
});

test('成功：事件流组装 ui（phases/agents/logs/valuePreview）+ core 返回值合并', async () => {
  const events = [
    {
      phase: 'run-start',
      id: 'wf_1',
      name: '对比 4.13/4.14',
      description: '两篇对比',
      phases: ['读原文', '对比'],
    },
    { phase: 'phase', title: '读原文' },
    // core 的 agent-start 里 phase 字段被「阶段标题」覆盖，这里刻意模拟真实形态
    { phase: '读原文', agentId: 'a1', description: '读 4.13', prompt: 'p'.repeat(3000) },
    { phase: 'agent-end', agentId: 'a1', ok: true, ms: 120, usage: { tokens: 30 }, preview: '结论 1' },
    { phase: 'log', message: '开始对比' },
    {
      phase: 'run-end',
      ok: true,
      ms: 345,
      agentsStarted: 1,
      stopReason: 'completed',
      valuePreview: '{"a":1}',
      error: null,
    },
  ];
  const { fn, calls } = fakeRun({
    events,
    result: {
      id: 'wf_1',
      name: '对比 4.13/4.14',
      agentsStarted: 1,
      value: { a: 1 },
      stopReason: 'completed',
      ms: 345,
    },
  });
  const validateMeta = (meta) => ({ name: 'core-name', description: 'core-desc', phases: ['P1'] });
  const { ctx, events: emitted } = makeCtx(fn, { validateWorkflowMeta: validateMeta });

  const value = await tool.execute(
    {
      script: 'return {a:1};',
      meta: { name: '忽略', description: 'd', phases: [{ title: 'X' }] },
      args: { target: '4.13' },
    },
    ctx,
  );

  // 传给 core：core 的 validateWorkflowMeta 优先于本地 normalizeMeta
  assert.equal(calls.length, 1);
  assert.equal(calls[0].script, 'return {a:1};');
  assert.deepEqual(calls[0].args, { target: '4.13' });
  assert.deepEqual(calls[0].meta, { name: 'core-name', description: 'core-desc', phases: ['P1'] });
  assert.equal(calls[0].ctx, ctx);
  assert.equal(calls[0].signal, ctx.signal);

  assert.equal(value.name, '对比 4.13/4.14');
  assert.equal(value.agentsStarted, 1);
  assert.deepEqual(value.value, { a: 1 });
  assert.equal(value.stopReason, 'completed');
  assert.equal(value.ms, 345);
  assert.equal(value.id, 'wf_1');
  assert.equal(value.status, 'ok');
  assert.equal(value.ok, true);

  assert.equal(value.ui.kind, 'workflow');
  assert.equal(value.ui.id, 'wf_1');
  assert.equal(value.ui.name, '对比 4.13/4.14');
  assert.equal(value.ui.description, '两篇对比');
  assert.equal(value.ui.status, 'ok');
  assert.equal(value.ui.ms, 345);
  assert.deepEqual(value.ui.phases, ['读原文', '对比']);
  assert.equal(value.ui.agents.length, 1);
  const agent = value.ui.agents[0];
  assert.equal(agent.id, 'a1');
  assert.equal(agent.description, '读 4.13');
  assert.ok(agent.prompt.length <= 2001, 'prompt 应被截到 ≤2000 字');
  assert.equal(agent.phase, '读原文', 'agent 的 phase 取最近一次 phase 事件标题');
  assert.equal(agent.status, 'ok');
  assert.equal(agent.ms, 120);
  assert.deepEqual(agent.usage, { tokens: 30 });
  assert.equal(agent.preview, '结论 1');
  assert.equal(agent.error, null);
  assert.deepEqual(value.ui.logs, ['开始对比']);
  assert.equal(value.ui.stopReason, 'completed');
  assert.equal(value.ui.agentsStarted, 1);
  assert.equal(value.ui.valuePreview, '{"a":1}');
  assert.equal(value.ui.error, null);

  assert.deepEqual(
    emitted.map((e) => e.name),
    ['workflow', 'workflow', 'workflow', 'workflow', 'workflow', 'workflow'],
  );
  // 对外事件把判别值放回 phase；agent-start 原始阶段标题挪到 stage（与 C 的 chat-cards.js 对齐）
  assert.deepEqual(
    emitted.map((e) => e.payload.phase),
    ['run-start', 'phase', 'agent-start', 'agent-end', 'log', 'run-end'],
  );
  assert.equal(emitted[2].payload.stage, '读原文');
  assert.equal(emitted[2].payload.agentId, 'a1');
});

test('agent-start：显式 phase（core 覆盖后的标题）优先于 currentPhase', async () => {
  const events = [
    { phase: 'run-start', id: 'wf_2', name: 'n', description: '', phases: ['A', 'B'] },
    // A 的 createWorkflowSandbox 发 agent-start 时，尾字段 phase 被阶段标题覆盖
    { phase: 'B', agentId: 'a9', description: '第二步', prompt: 'p' },
    { phase: 'run-end', ok: true, ms: 1, agentsStarted: 1, stopReason: 'completed', valuePreview: 'null' },
  ];
  const { fn } = fakeRun({
    events,
    result: { id: 'wf_2', name: 'n', agentsStarted: 1, value: null, stopReason: 'completed', ms: 1 },
  });
  const { ctx } = makeCtx(fn);
  const value = await tool.execute({ script: 'return 1;', meta: { phases: ['A'] } }, ctx);
  assert.equal(value.ui.agents[0].phase, 'B', '应使用事件里显式阶段标题，而不是 stale 的 currentPhase');
});

test('meta 本地兜底 + value 缺省：value=null，valuePreview="null"', async () => {
  const { fn, calls } = fakeRun({
    result: { name: 'x', agentsStarted: 0, stopReason: 'completed', ms: 10 },
  });
  const { ctx } = makeCtx(fn);
  const value = await tool.execute(
    { script: 'return 1;', meta: { name: 'Local', phases: ['A', { title: 'B' }, { title: 'A' }] } },
    ctx,
  );

  assert.deepEqual(calls[0].meta, { name: 'Local', description: '', phases: ['A', 'B'] });
  assert.equal(value.value, null);
  assert.equal(value.ui.valuePreview, 'null');
  assert.deepEqual(value.ui.phases, ['A', 'B']);
});

test('参数校验：空脚本/超长脚本/args 非对象/不可序列化', async () => {
  const { fn } = fakeRun();
  const { ctx } = makeCtx(fn);

  await assert.rejects(tool.execute({}, ctx), /缺少 script/);
  await assert.rejects(tool.execute({ script: '   ' }, ctx), /缺少 script/);

  const max = Number.isFinite(Number(config.chat.workflow?.maxScriptChars))
    ? Number(config.chat.workflow.maxScriptChars)
    : 20000;
  await assert.rejects(tool.execute({ script: 'x'.repeat(max + 1) }, ctx), /字符上限/);

  await assert.rejects(tool.execute({ script: 'return 1;', args: [] }, ctx), /args 必须是对象/);
  await assert.rejects(tool.execute({ script: 'return 1;', args: null }, ctx), /args 必须是对象/);
  const circular = {};
  circular.self = circular;
  await assert.rejects(tool.execute({ script: 'return 1;', args: circular }, ctx), /可 JSON 序列化/);
});

test('失败语义：core 返回 ok:false 不抛，status=error 且 render 带错误行', async () => {
  const { fn } = fakeRun({
    events: [
      { phase: 'run-end', ok: false, ms: 5, agentsStarted: 0, stopReason: 'error', valuePreview: '', error: 'boom' },
    ],
    result: { ok: false, error: 'boom', name: 'x', agentsStarted: 0, value: null, stopReason: 'error', ms: 5 },
  });
  const { ctx } = makeCtx(fn);

  const value = await tool.execute({ script: 'throw new Error("boom");' }, ctx);
  assert.equal(value.status, 'error');
  assert.equal(value.ok, false);
  assert.equal(value.ui.error, 'boom');
  assert.match(renderWorkflow({}, value), /Workflow error: boom/);
});

test('失败语义：core 抛 AppError 时原样上抛（E_WORKFLOW_LIMIT 已注册，code/http 保留）', async () => {
  const fn = async () => {
    throw new AppError('E_WORKFLOW_LIMIT', 'agent 太多');
  };
  await assert.rejects(
    tool.execute({ script: 'return 1;' }, makeCtx(fn).ctx),
    (e) => e.code === 'E_WORKFLOW_LIMIT' && e.http === 400 && /agent 太多/.test(e.message),
  );
});

test('core 依赖缺 runWorkflow 时报可读错误', async () => {
  const ctx = { deps: { workflow: {} }, emit() {} };
  await assert.rejects(tool.execute({ script: 'return 1;' }, ctx), /runWorkflow/);
});

test('render：[workflow: name] status · N agents · ms · stop + valuePreview', () => {
  assert.equal(
    renderWorkflow(
      {},
      { name: 'cmp', status: 'ok', agentsStarted: 2, ms: 345, stopReason: 'completed', valuePreview: '{"a":1}' },
    ),
    '[workflow: cmp] ok · 2 agents · 345ms · completed\n{"a":1}',
  );
  assert.equal(
    renderWorkflow({}, { name: 'w', status: 'ok', agentsStarted: 0, ms: 0, stopReason: 'end', valuePreview: '' }),
    '[workflow: w] ok · 0 agents · 0ms · end',
  );
});

test('normalizeMeta：字符串/对象 phase、去重、trim、默认名', () => {
  assert.deepEqual(normalizeMeta(undefined), { name: 'workflow', description: '', phases: [] });
  assert.deepEqual(
    normalizeMeta({ name: '   ', description: null, phases: [{ title: ' A ' }, 'A', 'B', { title: '' }] }),
    { name: 'workflow', description: '', phases: ['A', 'B'] },
  );
});

test('serializeValue：JSON/超长截断/循环引用退化为 String', () => {
  assert.deepEqual(serializeValue({ a: 1 }), { text: '{"a":1}', truncated: false });
  const long = serializeValue('x'.repeat(20001));
  assert.equal(long.truncated, true);
  assert.equal(long.text.length, 20000);
  const circular = {};
  circular.self = circular;
  assert.deepEqual(serializeValue(circular), { text: '[object Object]', truncated: false });
});

test('classifyWorkflowEvent：按字段识别（不信任 phase 判别字段）', () => {
  assert.equal(classifyWorkflowEvent({ phase: 'run-start', name: 'n', phases: ['a'] }), 'run-start');
  assert.equal(classifyWorkflowEvent({ phase: 'phase', title: '读原文' }), 'phase');
  assert.equal(
    classifyWorkflowEvent({ phase: '读原文', agentId: 'a1', description: 'd', prompt: 'p' }),
    'agent-start',
  );
  assert.equal(
    classifyWorkflowEvent({ phase: 'agent-end', agentId: 'a1', ok: true, ms: 1, usage: null, preview: '' }),
    'agent-end',
  );
  assert.equal(classifyWorkflowEvent({ phase: 'log', message: 'm' }), 'log');
  assert.equal(
    classifyWorkflowEvent({
      phase: 'run-end',
      ok: true,
      agentsStarted: 1,
      stopReason: 'completed',
      valuePreview: '',
    }),
    'run-end',
  );
  assert.equal(classifyWorkflowEvent({}), null);
  assert.equal(classifyWorkflowEvent(null), null);
});

test('registry 集成：execute→render 走通', async () => {
  const { fn } = fakeRun({
    result: { name: 'mini', agentsStarted: 1, value: [1, 2], stopReason: 'completed', ms: 12 },
  });
  const reg = createRegistry([tool], { maxCalls: 2 });
  const res = await reg.run('workflow', { script: 'return [1,2];' }, makeCtx(fn).ctx);

  assert.equal(res.ok, true);
  assert.equal(res.text, '[workflow: mini] ok · 1 agents · 12ms · completed\n[1,2]');
  assert.equal(res.value.ui.kind, 'workflow');
});
