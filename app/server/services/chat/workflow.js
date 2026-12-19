/**
 * 工作流（workflow）—— 用一个 `node:vm` 沙箱跑用户/模型写的 JS 编排脚本，
 * 脚本里只能调我们用 hook 注入的 `agent/pipeline/parallel/phase/log/args`。
 *
 * 安全边界（都是硬约束，别在别处放宽）：
 *   ｜ `vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } })`
 *     —— 否则 `this.constructor.constructor('return process')()` 就能逃逸；
 *   ｜ 沙箱里没有 require / process / fetch / fs / setTimeout，也没有 console（只有 `log`）；
 *   ｜ 脚本 ≤ `chat.workflow.maxScriptChars`（20000 字符）、agent 数 ≤ 24、总运行 ≤ 300s；
 *   ｜ `agent()` 只能把活派给 `runSubagent`（同步、只读、无递归）。
 *
 * 脚本约定：写成**语句序列即可**，我们包一层 `(async () => { ... })()`，
 * 最后一句 `return` 的值就是工作流的 value。
 */
import vm from 'node:vm';
import { config } from '../../config.js';
import { AppError } from '../../errors.js';
import { createLogger } from '../../logger.js';
import { validateOutput } from './registry.js';
import { runSubagent } from './subagent.js';

const log = createLogger('workflow');

export const MAX_VALUE_CHARS = 20000;
const MAX_LOG_MESSAGE_CHARS = 2000;
const MAX_LOGS = 200;

let seq = 0;
function nextId() {
  seq += 1;
  return `wf_${Date.now().toString(36)}_${seq.toString(36)}`;
}

function emit(onEvent, payload) {
  if (typeof onEvent !== 'function') return;
  try {
    onEvent(payload);
  } catch (e) {
    log.warn('workflow.event_failed', { message: e.message });
  }
}

function truncate(text, max) {
  const s = String(text == null ? '' : text);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * 校验并归一化工作流的 meta。
 * @param {{name?:string, description?:string, phases?:Array<string|{title:string,detail?:string}>}} meta
 * @returns {{name:string, description:string, phases:Array<{title:string,detail:string}>}}
 */
export function validateWorkflowMeta(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    throw new AppError('E_BAD_REQUEST', 'workflow 缺少 meta（至少要有 name）', { field: 'meta' });
  }
  const name = String(meta.name == null ? '' : meta.name).trim();
  if (!name) throw new AppError('E_BAD_REQUEST', 'workflow meta.name 不能为空', { field: 'meta.name' });
  if (name.length > 80) throw new AppError('E_BAD_REQUEST', 'workflow meta.name 超过 80 字符', { field: 'meta.name' });
  const description = truncate(String(meta.description == null ? '' : meta.description).trim(), 500);
  const rawPhases = Array.isArray(meta.phases) ? meta.phases : [];
  const phases = [];
  const seen = new Set();
  for (const item of rawPhases) {
    const title = String((item && typeof item === 'object' ? item.title : item) ?? '').trim();
    if (!title || seen.has(title)) continue;
    if (title.length > 120) throw new AppError('E_BAD_REQUEST', 'workflow 阶段标题超过 120 字符', { field: 'meta.phases' });
    seen.add(title);
    phases.push({
      title,
      detail: truncate(String((item && typeof item === 'object' && item.detail) || '').trim(), 200),
    });
  }
  return { name, description, phases };
}

function cloneArgs(args) {
  if (args == null) return {};
  try {
    return JSON.parse(JSON.stringify(args));
  } catch {
    return {};
  }
}

/** 从模型文本里抠 JSON（容忍 ```json 围栏与前后废话） */
function parseStructured(text) {
  const raw = String(text == null ? '' : text).trim();
  if (!raw) return undefined;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [fenced ? fenced[1].trim() : null, raw].filter(Boolean);
  for (const c of candidates) {
    try {
      return JSON.parse(c);
    } catch {
      /* 试下一个 */
    }
    const first = c.indexOf('{');
    const last = c.lastIndexOf('}');
    if (first >= 0 && last > first) {
      try {
        return JSON.parse(c.slice(first, last + 1));
      } catch {
        /* ignore */
      }
    }
  }
  return undefined;
}

function serializeValue(value, maxChars = MAX_VALUE_CHARS) {
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    text = String(value);
  }
  if (typeof text !== 'string') text = String(text);
  return text.length > maxChars ? `${text.slice(0, maxChars)}…(truncated)` : text;
}

/**
 * 把 vm 沙箱里创建的值搬进宿主 realm。
 * 跨 realm 的对象原型不同，deepStrictEqual / instanceof 都会判不等，
 * 直接返回给工具层还会把 vm 的引用泄漏出去。
 */
function toHostValue(value) {
  if (value === undefined) return null;
  try {
    const text = JSON.stringify(value);
    if (typeof text === 'string') return JSON.parse(text);
  } catch {
    // 循环引用 / BigInt 等：退化成字符串，保证可序列化
  }
  return typeof value === 'string' ? value : String(value);
}

const FATAL_CODES = new Set(['E_WORKFLOW_LIMIT', 'E_CANCELED']);
function isFatal(e) {
  return Boolean(e && FATAL_CODES.has(e.code));
}

/**
 * 造沙箱。返回的对象直接交给 `vm.createContext`。
 * @param {{meta:Object, args:Object, onEvent?:Function,
 *          state:{agentsStarted:number, agents:Array, logs:Array, phases:Array, phaseTitle:string|null,
 *                 runId:string, ctx:Object},
 *          limits:{maxAgents:number}, runAgent:Function, signal?:AbortSignal}} p
 * @returns {Object} sandbox（只有 args + 5 个 hook）
 */
export function createWorkflowSandbox({ meta, args, onEvent, state, limits, runAgent, signal }) {
  const maxAgents = Math.max(1, Number(limits?.maxAgents ?? 24));

  const assertAlive = () => {
    if (signal && signal.aborted) throw new AppError('E_CANCELED', '工作流已取消');
  };

  async function agent(prompt, opts) {
    assertAlive();
    const p = String(prompt == null ? '' : prompt).trim();
    if (!p) throw new AppError('E_BAD_REQUEST', 'workflow agent() 缺少 prompt');
    if (state.agentsStarted >= maxAgents) {
      throw new AppError('E_WORKFLOW_LIMIT', `工作流 agent 数超过上限 ${maxAgents}`, { maxAgents });
    }
    const o = opts && typeof opts === 'object' ? opts : {};
    state.agentsStarted += 1;
    const agentId = `${state.runId}-a${state.agentsStarted}`;
    const description = truncate(String(o.description || p.slice(0, 80)).trim(), 200);
    const phase = o.phase ? String(o.phase) : state.phaseTitle;
    const t0 = Date.now();
    // 事件名必须留在 phase 上（前端按 phase === 'agent-start' 分派）；阶段标题放 stage/phaseTitle。
    emit(onEvent, {
      phase: 'agent-start',
      agentId,
      description,
      prompt: truncate(p, 4000),
      stage: phase || null,
      phaseTitle: phase || null,
    });
    try {
      const r = await runAgent({
        description,
        prompt: p,
        preset: o.preset ? String(o.preset) : 'researcher',
        ctx: state.ctx,
        signal,
      });
      let value = r && typeof r === 'object' && Object.prototype.hasOwnProperty.call(r, 'text') ? r.text : r;
      if (o.schema) {
        const parsed = parseStructured(value);
        value = parsed !== undefined && validateOutput(o.schema, parsed) === null ? parsed : null;
      }
      const rec = {
        agentId,
        description,
        prompt: truncate(p, 2000),
        phase: phase || null,
        status: 'ok',
        ok: true,
        ms: Date.now() - t0,
        usage: (r && r.usage) || null,
        preview: truncate(typeof value === 'string' ? value : serializeValue(value, 2000), 500),
        error: null,
      };
      state.agents.push(rec);
      emit(onEvent, { phase: 'agent-end', agentId, ok: true, ms: rec.ms, usage: rec.usage, preview: rec.preview, error: null });
      return value;
    } catch (e) {
      const rec = {
        agentId,
        description,
        prompt: truncate(p, 2000),
        phase: phase || null,
        status: 'error',
        ok: false,
        ms: Date.now() - t0,
        usage: null,
        preview: '',
        error: e.message,
      };
      state.agents.push(rec);
      emit(onEvent, { phase: 'agent-end', agentId, ok: false, ms: rec.ms, usage: null, preview: '', error: e.message });
      log.warn('workflow.agent_failed', { agentId, code: e.code || null, message: e.message });
      if (isFatal(e)) throw e;
      return null;
    }
  }

  async function pipeline(items, ...stages) {
    assertAlive();
    const list = Array.isArray(items) ? items : [];
    const fns = stages.filter((f) => typeof f === 'function');
    return Promise.all(
      list.map(async (item, index) => {
        let prev;
        for (const fn of fns) {
          try {
            prev = await fn(prev, item, index);
          } catch (e) {
            if (isFatal(e)) throw e;
            log.warn('workflow.pipeline_item_failed', { index, message: e.message });
            return null;
          }
        }
        return fns.length ? prev : item;
      }),
    );
  }

  async function parallel(thunks) {
    assertAlive();
    const list = Array.isArray(thunks) ? thunks : [];
    return Promise.all(
      list.map(async (fn) => {
        if (typeof fn !== 'function') return null;
        try {
          return await fn();
        } catch (e) {
          if (isFatal(e)) throw e;
          log.warn('workflow.parallel_task_failed', { message: e.message });
          return null;
        }
      }),
    );
  }

  function phase(title) {
    const t = truncate(String(title == null ? '' : title).trim(), 120);
    if (!t) return;
    if (!state.phases.some((p) => p.title === t)) state.phases.push({ title: t, detail: '脚本中声明' });
    state.phaseTitle = t;
    emit(onEvent, { phase: 'phase', title: t });
  }

  function logEvent(message) {
    if (state.logs.length >= MAX_LOGS) return;
    const message2 = truncate(String(message == null ? '' : message), MAX_LOG_MESSAGE_CHARS);
    state.logs.push({ at: Date.now(), message: message2 });
    emit(onEvent, { phase: 'log', message: message2 });
  }

  const sandbox = Object.create(null);
  sandbox.agent = agent;
  sandbox.pipeline = pipeline;
  sandbox.parallel = parallel;
  sandbox.phase = phase;
  sandbox.log = logEvent;
  sandbox.args = cloneArgs(args);
  return sandbox;
}

/**
 * 跑一个工作流。脚本里任何未捕获异常都变成失败（不写库、不重试）。
 * @param {{script:string, meta:Object, args?:Object, ctx?:Object, signal?:AbortSignal,
 *          onEvent?:Function, deps?:{runAgent?:Function}}} p
 * @returns {Promise<{id:string, name:string, description:string, agentsStarted:number, value:any,
 *                    valuePreview:string, stopReason:string, ms:number, phases:Array, agents:Array, logs:Array}>}
 */
export async function runWorkflow({ script, meta, args, ctx = {}, signal, onEvent, deps = {} } = {}) {
  const cfg = config.chat.workflow || {};
  if (cfg.enabled === false) throw new AppError('E_BAD_REQUEST', '工作流已在配置中关闭（chat.workflow.enabled=false）');
  const src = String(script == null ? '' : script);
  if (!src.trim()) throw new AppError('E_BAD_REQUEST', 'workflow 缺少 script', { field: 'script' });
  const maxScriptChars = Math.max(500, Number(cfg.maxScriptChars ?? 20000));
  if (src.length > maxScriptChars) {
    throw new AppError('E_WORKFLOW_LIMIT', `workflow 脚本超过 ${maxScriptChars} 字符`, { chars: src.length, maxScriptChars });
  }
  const normalized = validateWorkflowMeta(meta);
  const maxAgents = Math.max(1, Number(cfg.maxAgents ?? 24));
  const maxRuntimeMs = Math.max(1000, Number(cfg.maxRuntimeMs ?? 300000));
  const runAgent = typeof deps.runAgent === 'function' ? deps.runAgent : runSubagent;

  const id = nextId();
  const t0 = Date.now();
  const state = {
    runId: id,
    agentsStarted: 0,
    agents: [],
    logs: [],
    phases: normalized.phases.map((p) => ({ ...p })),
    phaseTitle: null,
    ctx,
  };

  emit(onEvent, {
    phase: 'run-start',
    id,
    name: normalized.name,
    description: normalized.description,
    phases: state.phases.map((p) => p.title),
  });

  const ctl = new AbortController();
  const onParentAbort = () => ctl.abort();
  if (signal) {
    if (signal.aborted) {
      const err = new AppError('E_CANCELED', '工作流已取消');
      emit(onEvent, { phase: 'run-end', ok: false, ms: Date.now() - t0, agentsStarted: 0, stopReason: 'aborted', valuePreview: '', error: err.message });
      throw err;
    }
    signal.addEventListener('abort', onParentAbort, { once: true });
  }

  // 沙箱里拿到的是「父 signal + 自身超时」合并后的 signal
  const sandbox = createWorkflowSandbox({
    meta: normalized,
    args,
    onEvent,
    state,
    limits: { maxAgents },
    runAgent: (p) => runAgent({ ...p, signal: ctl.signal }),
    signal: ctl.signal,
  });
  const context = vm.createContext(sandbox, {
    name: `workflow:${normalized.name}`,
    codeGeneration: { strings: false, wasm: false },
  });

  let timedOut = false;
  let timer = null;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
      reject(new AppError('E_WORKFLOW_LIMIT', `工作流运行超过 ${maxRuntimeMs}ms`, { maxRuntimeMs }));
    }, maxRuntimeMs);
  });

  let value;
  let stopReason = 'completed';
  let failure = null;
  try {
    const wrapped = `(async () => {\n${src}\n})()`;
    const scriptPromise = vm.runInContext(wrapped, context, {
      filename: `workflow-${normalized.name}.js`,
      displayErrors: true,
      timeout: maxRuntimeMs,
    });
    // 超时后脚本可能仍在后台跑，吞掉它后续的 rejection，避免 unhandledRejection
    scriptPromise.catch(() => {});
    value = await Promise.race([scriptPromise, deadline]);
  } catch (e) {
    failure = e;
    stopReason = timedOut ? 'limit' : e && e.code === 'E_CANCELED' ? 'aborted' : 'error';
  } finally {
    if (timer) clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onParentAbort);
  }

  const ms = Date.now() - t0;
  if (!failure) value = toHostValue(value);
  const valuePreview = failure ? '' : serializeValue(value);

  if (failure) {
    // vm 里抛出的 SyntaxError 原型属于沙箱 realm，instanceof 不成立，按 name 兜底
    const isSyntaxError = failure instanceof SyntaxError || failure?.name === 'SyntaxError';
    const err =
      failure instanceof AppError && failure.code === 'E_WORKFLOW_LIMIT'
        ? failure
        : failure && failure.code === 'E_CANCELED'
          ? failure
          : new AppError(
              isSyntaxError ? 'E_BAD_REQUEST' : 'E_INTERNAL',
              isSyntaxError ? `workflow 脚本语法错误：${failure.message}` : `工作流执行失败：${failure.message}`,
              { name: normalized.name, agentsStarted: state.agentsStarted },
            );
    emit(onEvent, {
      phase: 'run-end',
      ok: false,
      ms,
      agentsStarted: state.agentsStarted,
      stopReason,
      valuePreview: '',
      error: err.message,
    });
    log.warn('workflow.failed', { id, name: normalized.name, stopReason, agents: state.agentsStarted, ms, message: err.message });
    throw err;
  }

  const out = {
    id,
    name: normalized.name,
    description: normalized.description,
    agentsStarted: state.agentsStarted,
    value,
    valuePreview,
    stopReason,
    ms,
    phases: state.phases,
    agents: state.agents,
    logs: state.logs,
  };
  emit(onEvent, {
    phase: 'run-end',
    ok: true,
    ms,
    agentsStarted: state.agentsStarted,
    stopReason,
    valuePreview,
    error: null,
  });
  log.info('workflow.done', {
    id,
    name: normalized.name,
    agents: state.agentsStarted,
    ms,
    phases: state.phases.length,
    valueChars: valuePreview.length,
  });
  return out;
}
