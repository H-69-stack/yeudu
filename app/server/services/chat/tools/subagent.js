/**
 * `subagent` —— 让父模型派一个同步子代理干活（与 DSH 同名同参：`subagent`）。
 *
 * 分工（设计 §4.3 / §5）：
 *   - 本工具：参数校验、调用 core `runSubagent`、把 core 的 `onEvent` 转发成 SSE、
 *     组装 `value.ui` 与模型可见文本。
 *   - core（A）：子代理独立消息列表、受限工具集（lit_search/lit_read/lit_translation/session_search）、
 *     maxRounds=3 / maxToolCalls=4 / maxTokens=1400 / 总超时 180s、禁止递归。
 *
 * 子代理失败时本工具**抛错**（父循环把它当 tool 错误消息，UI 卡片标 fail），不吞成空文本。
 */
import { config } from '../../../config.js';
import { AppError } from '../../../errors.js';
import { defineTool } from '../registry.js';
import { emit, localId, resolveDeps } from './_core.js';

/** 设计冻结的三个预设（与 core 的 SUBAGENT_PRESETS 必须一致） */
export const PRESETS = ['researcher', 'critic', 'summarizer'];

export function renderSubagent(_args, value) {
  const description = String((value && value.description) || '');
  const status = String((value && value.status) || ((value && value.ok) === false ? 'error' : 'ok'));
  const ms = Number.isFinite(Number(value && value.ms)) ? Number(value.ms) : 0;
  const calls = Array.isArray(value && value.toolCalls)
    ? value.toolCalls.length
    : Number(value && value.toolCallCount) || 0;
  const text = String((value && value.text) || '');
  return `[subagent: ${description}] ${status} · ${ms}ms · ${calls} tool calls\n${text}`;
}

/** 工具调用记录只留 UI 需要的字段，顺带保证可 JSON 序列化 */
function normalizeToolCalls(list) {
  if (!Array.isArray(list)) return [];
  return list.map((c) => {
    const rec = c && typeof c === 'object' ? c : { name: String(c) };
    const out = {
      name: String(rec.name || ''),
      args: rec.args === undefined ? null : rec.args,
      ok: rec.ok !== false,
      ms: Number.isFinite(Number(rec.ms)) ? Number(rec.ms) : 0,
    };
    if (rec.error) out.error = String(rec.error);
    return out;
  });
}

export const tool = defineTool({
  name: 'subagent',
  description:
    '派一个同步子代理独立完成一段研究子任务（多轮检索/精读），只把结论与证据带回父对话。适合需要独立查证、批判性复核或压缩长材料的场合；子代理看不到父对话，prompt 必须自包含（要查什么、范围、要返回几条结论、锚点格式）。description 是 3–5 个词的 UI 标题，例如 "核对 4.13 数值"。子代理不能再用 subagent/workflow，也不能改笔记。示例：subagent({"description":"核对 4.13 数值","prompt":"在 4.13 中找出 KV cache 命中率相关数值，逐条给出页码与原文锚点","preset":"researcher"})。',
  parameters: {
    description: {
      type: 'string',
      required: true,
      description: '3–5 个词的短标题，显示在 UI 卡片上（例如 "对比 4.13 与 4.14"）',
    },
    prompt: {
      type: 'string',
      required: true,
      description: '给子代理的自包含任务说明：目标、范围（文献编号/页码）、要返回的结论条数与锚点格式',
    },
    preset: {
      type: 'string',
      required: false,
      enum: PRESETS,
      description: '子代理预设：researcher（默认，查证取证据）/ critic（挑错与反例）/ summarizer（压缩长材料）',
    },
  },
  outputSchema: {
    type: 'object',
    required: ['text', 'usage', 'toolCalls', 'ms', 'preset', 'ui'],
    properties: {
      text: { type: 'string' },
      usage: { type: 'object' },
      toolCalls: { type: 'array' },
      ms: { type: 'number' },
      preset: { type: 'string' },
      ui: { type: 'object' },
    },
  },
  async execute(args, ctx = {}) {
    const description = String((args && args.description) == null ? '' : args.description).trim();
    const prompt = String((args && args.prompt) == null ? '' : args.prompt).trim();
    if (!description) throw new AppError('E_BAD_REQUEST', '缺少 description（3–5 个词的 UI 标题）');
    if (description.length > 60) {
      throw new AppError('E_BAD_REQUEST', 'description 太长：请用 3–5 个词概括子任务（≤60 字符）');
    }
    if (!prompt) throw new AppError('E_BAD_REQUEST', '缺少 prompt：子代理看不到父对话，任务说明必须自包含');

    const preset = String((args && args.preset) || 'researcher');
    if (!PRESETS.includes(preset)) {
      throw new AppError('E_BAD_REQUEST', `preset 不合法：${preset}（可选 ${PRESETS.join(' / ')}）`);
    }

    const deps = await resolveDeps(ctx, 'subagent', ['runSubagent']);

    // 事件既用于 SSE，也用来补全 core 返回值里可能没带的字段（id/耗时/工具调用）
    const state = { id: null, text: '', usage: null, toolCalls: [], ms: 0, status: null, error: null };
    const track = (ev) => {
      if (!ev || typeof ev !== 'object') return;
      if (ev.phase === 'start') {
        state.id = ev.id || state.id;
      } else if (ev.phase === 'tool') {
        state.toolCalls.push(...normalizeToolCalls([ev]));
      } else if (ev.phase === 'end') {
        if (ev.id) state.id = ev.id;
        if (ev.usage && typeof ev.usage === 'object') state.usage = ev.usage;
        if (Array.isArray(ev.toolCalls)) state.toolCalls = normalizeToolCalls(ev.toolCalls);
        if (Number.isFinite(Number(ev.ms))) state.ms = Number(ev.ms);
        if (typeof ev.text === 'string') state.text = ev.text;
        if (ev.error) state.error = String(ev.error);
        state.status = ev.ok === false ? 'error' : 'ok';
      }
    };
    const onEvent = (ev, extra) => {
      // core 约定 onEvent(payload)；这里额外容忍 onEvent('start', payload) 的写法
      const payload = typeof ev === 'string' ? { phase: ev, ...(extra || {}) } : ev;
      track(payload);
      emit(ctx, 'subagent', payload);
    };

    const started = Date.now();
    let raw;
    try {
      raw = await deps.runSubagent({
        description,
        prompt,
        preset,
        ctx,
        signal: ctx.signal,
        onEvent,
      });
    } catch (e) {
      // core 已经抛 AppError 时保留其 message；其余包一层，避免把内部栈丢给模型
      if (e instanceof AppError) throw e;
      throw new AppError('E_UPSTREAM', `子代理执行失败：${(e && e.message) || e}`, null);
    }
    if (!raw || typeof raw !== 'object') {
      throw new AppError('E_INTERNAL', '子代理没有返回结果（core runSubagent 返回空）', null);
    }
    if (raw.ok === false || raw.error) {
      throw new AppError('E_UPSTREAM', `子代理执行失败：${String(raw.error || '未知错误')}`, null);
    }

    const toolCalls = Array.isArray(raw.toolCalls)
      ? normalizeToolCalls(raw.toolCalls)
      : state.toolCalls;
    const elapsed = Number.isFinite(Number(raw.ms))
      ? Number(raw.ms)
      : state.ms || Date.now() - started;
    const text = String(typeof raw.text === 'string' ? raw.text : state.text || '');
    const usage = raw.usage && typeof raw.usage === 'object' ? raw.usage : state.usage || {};
    const id = String(raw.id || state.id || localId('sub'));
    const status = String(raw.status || state.status || 'ok');

    // 夹具：允许 core 直接给 ui，但字段必须齐全（§4.3），缺的用上面算出的补齐
    const ui = {
      kind: 'subagent',
      id,
      description,
      preset,
      prompt,
      status,
      ok: status !== 'error',
      ms: elapsed,
      usage,
      toolCalls,
      text,
      error: raw.error ? String(raw.error) : null,
    };

    return { text, description, usage, toolCalls, toolCallCount: toolCalls.length, ms: elapsed, preset, id, status, ok: ui.ok, ui };
  },
  render: renderSubagent,
});
