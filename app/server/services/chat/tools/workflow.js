/**
 * `workflow` —— 让模型写一段 JS 脚本，在受限沙箱里编排多个子代理（与 DSH 同名同参：`workflow`）。
 *
 * 边界（设计 §4.4 / §9）：
 *   - **工具不实现 vm 沙箱**：脚本执行、agent/pipeline/parallel/phase/log 钩子、
 *     maxAgents / 运行时长 / 脚本长度的硬限制都在 core `runWorkflow` 里（A 负责）。
 *   - 本工具只做参数校验、调用 core、事件转发、按事件流组装 `value.ui` 与 render 文本。
 *   - 返回值来自 core `{name,agentsStarted,value,stopReason,ms}`；`ui.valuePreview` 是
 *     `value` 的可读序列化（≤20000 字），供卡片与历史回放。
 */
import { config } from '../../../config.js';
import { AppError } from '../../../errors.js';
import { defineTool } from '../registry.js';
import { emit, localId, resolveDeps } from './_core.js';

const MAX_PREVIEW_CHARS = 20000;
const MAX_AGENT_PROMPT_CHARS = 2000;
const MAX_AGENT_PREVIEW_CHARS = 4000;
const MAX_LOGS = 200;

/** 序列化脚本返回值：失败退化为 String(value)（设计 §5） */
export function serializeValue(value) {
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    text = null;
  }
  if (typeof text !== 'string') text = String(value);
  const truncated = text.length > MAX_PREVIEW_CHARS;
  return { text: truncated ? text.slice(0, MAX_PREVIEW_CHARS) : text, truncated };
}

function clip(text, max) {
  const s = String(text == null ? '' : text);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * 本地 meta 兜底规整（core 有 `validateWorkflowMeta` 时以 core 为准 —— 校验规则不复制）。
 * 输出 {name,description,phases:[title...]}。
 */
export function normalizeMeta(meta) {
  const m = meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : {};
  const name = String(m.name == null ? '' : m.name).trim() || 'workflow';
  const description = String(m.description == null ? '' : m.description).trim();
  const rawPhases = Array.isArray(m.phases) ? m.phases : [];
  const phases = [];
  const seen = new Set();
  for (const p of rawPhases) {
    const rawTitle = p && typeof p === 'object' ? p.title : p;
    const title = String(rawTitle == null ? '' : rawTitle).trim();
    if (!title || seen.has(title)) continue;
    seen.add(title);
    phases.push(clip(title, 80));
  }
  return { name: clip(name, 80), description: clip(description, 300), phases };
}

/**
 * 按字段识别 core 事件（不信任 `phase` 判别字段：agent-start 的「当前阶段标题」与判别字段
 * 在文档里同名，core 若原样写对象字面量会互相覆盖 —— 设计 §4.4 的已知歧义）。
 */
export function classifyWorkflowEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;
  if (Array.isArray(ev.phases) && ev.name !== undefined) return 'run-start';
  if (ev.agentId !== undefined && ev.agentId !== null) {
    return 'usage' in ev || 'preview' in ev ? 'agent-end' : 'agent-start';
  }
  if (typeof ev.message === 'string') return 'log';
  if (typeof ev.title === 'string') return 'phase';
  if ('agentsStarted' in ev || 'stopReason' in ev || 'valuePreview' in ev) return 'run-end';
  if (typeof ev.phase === 'string') return ev.phase;
  return null;
}

export function renderWorkflow(_args, value) {
  const name = String((value && value.name) || 'workflow');
  const status = String((value && value.status) || ((value && value.ok) === false ? 'error' : 'ok'));
  const agents = Number(value && value.agentsStarted) || 0;
  const ms = Number.isFinite(Number(value && value.ms)) ? Number(value.ms) : 0;
  const stop = String((value && value.stopReason) || 'end');
  const preview = String((value && value.valuePreview) || '');
  const lines = [`[workflow: ${name}] ${status} · ${agents} agents · ${ms}ms · ${stop}`];
  if (value && value.error) lines.push(`Workflow error: ${value.error}`);
  if (preview) lines.push(preview);
  return lines.join('\n');
}

export const tool = defineTool({
  name: 'workflow',
  description:
    '用一段 JS 脚本编排多个子代理（批量检索、逐篇精读、并行对比、分阶段汇总）。script 是**脚本体**（不是 JSON 字符串），可用 await agent(prompt[,{schema}])、pipeline(items,...stages)、parallel(thunks)、phase(title)、log(msg)，以及调用参数对象 args；脚本必须以 return 结束。最多 24 个子代理、总运行 300s、脚本 ≤20000 字符。只有任务确实要跑 3 个以上子代理时才用；1–2 个用 subagent 更省。示例：workflow({"script":"const a = await agent(\'读 4.13，列出 3 条结论\');\\nphase(\'对比\');\\nconst b = await agent(\'对比 4.13 与 4.14 的 KV cache 策略\');\\nreturn {a,b};","meta":{"name":"compare-4-13","description":"对比两篇方法","phases":[{"title":"读原文"},{"title":"对比"}]},"args":{}})。',
  parameters: {
    script: {
      type: 'string',
      required: true,
      description: '脚本体（不是 JSON 字符串）：可用 await agent/pipeline/parallel、phase(title)、log(msg)、args，结尾 return',
    },
    meta: {
      type: 'object',
      required: false,
      description: '运行元信息 {name, description, phases:[{title}]}；name 用作卡片标题，phases 声明阶段顺序',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          description: { type: 'string' },
          phases: { type: 'array' },
        },
      },
    },
    args: {
      type: 'object',
      required: false,
      description: '传给脚本的对象（脚本里以全局 args 读取），必须可 JSON 序列化',
    },
  },
  outputSchema: {
    type: 'object',
    required: ['name', 'agentsStarted', 'stopReason', 'ms', 'ui'],
    properties: {
      name: { type: 'string' },
      agentsStarted: { type: 'number' },
      stopReason: { type: 'string' },
      ms: { type: 'number' },
      ui: { type: 'object' },
    },
  },
  async execute(args, ctx = {}) {
    const script = String((args && args.script) == null ? '' : args.script);
    if (!script.trim()) throw new AppError('E_BAD_REQUEST', '缺少 script：请传脚本体（不是 JSON 字符串）');
    const workflowCfg = (config.chat && config.chat.workflow) || {};
    const maxScriptChars = Number.isFinite(Number(workflowCfg.maxScriptChars))
      ? Number(workflowCfg.maxScriptChars)
      : MAX_PREVIEW_CHARS;
    if (script.length > maxScriptChars) {
      throw new AppError(
        'E_BAD_REQUEST',
        `script 超过 ${maxScriptChars} 字符上限（当前 ${script.length}）：请拆成多个小 workflow 或减少脚本内容`,
      );
    }

    const deps = await resolveDeps(ctx, 'workflow', ['runWorkflow']);

    // meta：core 的 validateWorkflowMeta 在就用它（唯一校验实现），否则本地兜底规整
    let meta = normalizeMeta(args && args.meta);
    if (typeof deps.validateWorkflowMeta === 'function') {
      const validated = deps.validateWorkflowMeta(args && args.meta);
      if (validated && typeof validated === 'object') {
        meta = {
          name: String(validated.name || meta.name),
          description: String(validated.description == null ? meta.description : validated.description),
          phases: Array.isArray(validated.phases)
            ? validated.phases.map((p) => String((p && typeof p === 'object' ? p.title : p) || '')).filter(Boolean)
            : meta.phases,
        };
      }
    }

    const scriptArgs = args && args.args === undefined ? {} : args.args;
    if (scriptArgs === null || typeof scriptArgs !== 'object' || Array.isArray(scriptArgs)) {
      throw new AppError('E_BAD_REQUEST', 'args 必须是对象（例如 {"target":"4.13"}）');
    }
    try {
      JSON.stringify(scriptArgs);
    } catch {
      throw new AppError('E_BAD_REQUEST', 'args 必须可 JSON 序列化（不能含函数/循环引用）');
    }

    const state = {
      id: null,
      name: meta.name,
      description: meta.description,
      phases: [...meta.phases],
      currentPhase: meta.phases[0] || '',
      agents: [],
      logs: [],
      status: 'running',
      ok: null,
      ms: 0,
      stopReason: null,
      agentsStarted: 0,
      valuePreview: '',
      error: null,
    };
    const byAgent = new Map();

    const track = (ev) => {
      const kind = classifyWorkflowEvent(ev);
      if (!kind) return;
      if (kind === 'run-start') {
        if (ev.id) state.id = ev.id;
        if (ev.name) state.name = String(ev.name);
        if (ev.description !== undefined) state.description = String(ev.description || '');
        if (Array.isArray(ev.phases)) {
          state.phases = ev.phases.map((p) => String((p && typeof p === 'object' ? p.title : p) || '')).filter(Boolean);
          if (!state.currentPhase) state.currentPhase = state.phases[0] || '';
        }
      } else if (kind === 'phase') {
        const title = String(ev.title || '').trim();
        if (title) {
          state.currentPhase = title;
          if (!state.phases.includes(title)) state.phases.push(title);
        }
      } else if (kind === 'agent-start') {
        const id = String(ev.agentId);
        // 文档里 agent-start 的「当前阶段标题」与判别字段 phase 重名：core 用对象字面量
        // 发事件时后者会覆盖前者，所以这里 ev.phase 实际是阶段标题（而不是 'agent-start'）。
        // 优先用它（agent(prompt,{phase}) 可显式指定阶段），否则回落到最近一次 phase 事件。
        // core 新形状可能把标题放在 stage/phaseTitle；判别值 'agent-start' 必须排除。
        const explicitPhase =
          [ev.stage, ev.phaseTitle, ev.phase]
            .map((v) => (typeof v === 'string' ? v.trim() : ''))
            .find((v) => v && v !== 'agent-start' && v !== 'agent-end') || '';
        const agent = {
          id,
          description: String(ev.description || ''),
          prompt: clip(ev.prompt || '', MAX_AGENT_PROMPT_CHARS),
          phase: explicitPhase || state.currentPhase || '',
          status: 'running',
          ms: 0,
          usage: null,
          preview: '',
          error: null,
        };
        byAgent.set(id, agent);
        state.agents.push(agent);
        state.agentsStarted = Math.max(state.agentsStarted, state.agents.length);
      } else if (kind === 'agent-end') {
        const id = String(ev.agentId);
        const agent = byAgent.get(id) || {
          id,
          description: String(ev.description || ''),
          prompt: '',
          phase: state.currentPhase || '',
          status: 'running',
          ms: 0,
          usage: null,
          preview: '',
          error: null,
        };
        if (!byAgent.has(id)) {
          byAgent.set(id, agent);
          state.agents.push(agent);
          state.agentsStarted = Math.max(state.agentsStarted, state.agents.length);
        }
        agent.status = ev.ok === false ? 'error' : 'ok';
        agent.ms = Number.isFinite(Number(ev.ms)) ? Number(ev.ms) : 0;
        agent.usage = ev.usage && typeof ev.usage === 'object' ? ev.usage : null;
        agent.preview = clip(ev.preview || '', MAX_AGENT_PREVIEW_CHARS);
        agent.error = ev.error ? String(ev.error) : null;
      } else if (kind === 'log') {
        if (state.logs.length < MAX_LOGS) state.logs.push(clip(ev.message, 500));
      } else if (kind === 'run-end') {
        state.status = ev.ok === false ? 'error' : 'ok';
        state.ok = ev.ok !== false;
        if (Number.isFinite(Number(ev.ms))) state.ms = Number(ev.ms);
        if (Number.isFinite(Number(ev.agentsStarted))) state.agentsStarted = Number(ev.agentsStarted);
        if (ev.stopReason) state.stopReason = String(ev.stopReason);
        if (typeof ev.valuePreview === 'string') state.valuePreview = ev.valuePreview;
        if (ev.error) state.error = String(ev.error);
      }
    };
    const onEvent = (ev, extra) => {
      // core 约定 onEvent(payload)；容忍 onEvent('workflow', payload) / onEvent('run-start', payload)
      let payload = ev;
      if (typeof ev === 'string') payload = ev === 'workflow' ? { ...(extra || {}) } : { phase: ev, ...(extra || {}) };
      track(payload);
      // core 的 agent-start 用 `phase` 表示「当前阶段标题」，与 C/SSE 的判别字段同名。
      // 向外发时把判别值放到 phase，把阶段标题挪到 stage，避免两义。
      const kind = classifyWorkflowEvent(payload);
      const out = { ...payload };
      if (kind) out.phase = kind;
      if ((kind === 'agent-start' || kind === 'agent-end') && typeof payload.phase === 'string' && payload.phase !== kind) {
        out.stage = payload.phase;
      }
      emit(ctx, 'workflow', out);
    };

    const started = Date.now();
    let raw;
    try {
      raw = await deps.runWorkflow({ script, meta, args: scriptArgs, ctx, signal: ctx.signal, onEvent });
    } catch (e) {
      if (e instanceof AppError) throw e;
      throw new AppError('E_UPSTREAM', `workflow 执行失败：${(e && e.message) || e}`, null);
    }
    if (!raw || typeof raw !== 'object') {
      throw new AppError('E_INTERNAL', 'workflow 没有返回结果（core runWorkflow 返回空）', null);
    }

    const serialized = serializeValue(raw.value === undefined ? null : raw.value);
    const id = String(raw.id || state.id || localId('wf'));
    const name = String(raw.name || state.name || meta.name);
    const ms = Number.isFinite(Number(raw.ms)) ? Number(raw.ms) : state.ms || Date.now() - started;
    const agentsStarted = Number.isFinite(Number(raw.agentsStarted))
      ? Number(raw.agentsStarted)
      : state.agentsStarted || state.agents.length;
    const stopReason = String(raw.stopReason || state.stopReason || 'end');
    const ok = !(raw.ok === false || raw.error || state.ok === false || state.error);
    const status = ok ? 'ok' : 'error';
    const valuePreview = state.valuePreview || serialized.text;
    const error = raw.error ? String(raw.error) : state.error || null;

    const ui = {
      kind: 'workflow',
      id,
      name,
      description: state.description,
      status,
      ms,
      phases: state.phases,
      agents: state.agents,
      logs: state.logs,
      stopReason,
      agentsStarted,
      valuePreview,
      error,
    };

    return {
      name,
      description: state.description,
      agentsStarted,
      value: raw.value === undefined ? null : raw.value,
      valuePreview,
      stopReason,
      ms,
      id,
      status,
      ok,
      error,
      ui,
    };
  },
  render: renderWorkflow,
});
