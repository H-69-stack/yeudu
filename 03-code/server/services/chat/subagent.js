/**
 * 子代理（subagent）—— 一次性、独立上下文、只读的研究助手。
 *
 * 设计口径（见 `02-design/优化落地-研究编排与DSH式UI.md` §3）：
 *   ｜ **同步执行**：父代理等它返回，不搞后台队列（SQLite 单写者 + SSE 单连接，异步收益为负）；
 *   ｜ **独立消息列表**：子代理看不到父对话，只拿到「子 persona + 文献元数据 + 一条 prompt」，
 *     因此 prompt 必须自包含（B 的工具描述里要强调这点）；
 *   ｜ **工具白名单硬编码**：只给 `lit_search/lit_read/lit_translation`（+ 可选的 `session_search`）。
 *     不给 subagent / workflow / todo_write / 任何写工具 —— **从工具层面禁止递归**；
 *   ｜ **预算硬闸**：3 轮、4 次工具调用、1400 输出 token、总超时 180s。超了就是失败，不无限续。
 *
 * 依赖通过 `deps` 注入（`runToolLoop` / `createRegistry` / `buildTools`），
 * 单测可以完全不碰网络与真实模型（stub 掉 loop 即可）。
 */
import { config } from '../../config.js';
import { AppError } from '../../errors.js';
import { createLogger } from '../../logger.js';
import { buildMetadataBlock } from './prompts.js';
import { createRegistry } from './registry.js';
import { runToolLoop } from './loop.js';
import { buildTools } from './tools/index.js';

const log = createLogger('subagent');

export const SUBAGENT_TOOL_NAMES = ['lit_search', 'lit_read', 'lit_translation'];
export const SESSION_SEARCH_TOOL = 'session_search';

const SHARED_RULES = [
  '你是主代理派出的**子代理**，只负责它交给你的这一件事。',
  '硬规则：',
  '1) 只返回结论与证据，不要复述过程、不要寒暄、不要写「我查了/我读了」。',
  '2) 引用锚点（形如 [p12#3]）必须原样来自工具返回；不要凭印象编造，也不要改写锚点。',
  '3) 工具说「未命中/没有段落/暂无译文」时，直接说找不到，并说明你试过的关键词；不要编造内容填空。',
  '4) 你没有写库能力，也不要向父代理承诺修改任何数据。',
  '5) 输出用中文，结构化、可被父代理直接引用；篇幅控制在 400 字以内，除非父代理明确要求更长。',
].join('\n');

/** 三种预设：只改「怎么干这件事」，共享规则不变 */
export const SUBAGENT_PRESETS = {
  researcher: {
    name: 'researcher',
    label: '研究员',
    system: [
      '## 子代理职责：检索与取证',
      '- 先用 `lit_search` 定位相关文献与段落，再用 `lit_read`/`lit_translation` 读关键段。',
      '- 至少给出 2 条独立证据（不同段落或不同文献）；只有 1 条时明说「仅一处证据」。',
      '- 结论按「结论 → 证据（锚点 + 原文要点）→ 不确定性」三段式输出。',
    ].join('\n'),
  },
  critic: {
    name: 'critic',
    label: '审稿人',
    system: [
      '## 子代理职责：证据审查',
      '- 逐条检查父代理给出的论断是否被文献支持：支持 / 部分支持 / 无依据 / 相反证据。',
      '- 重点找「过度断言、把相关性说成因果、锚点与原文不符、把推测写成事实」。',
      '- 需要核对原文时用 `lit_read`；不要为了凑数去检索无关文献。',
      '- 输出：逐条判定表 + 最严重的 3 个问题 + 建议改法。',
    ].join('\n'),
  },
  summarizer: {
    name: 'summarizer',
    label: '摘要员',
    system: [
      '## 子代理职责：压缩',
      '- 把给定材料压成要点，保留数字、文献编号、页码、锚点与专有名词。',
      '- 不引入材料里没有的信息；材料互相矛盾时并列写出，不要替它调和。',
      '- 输出顺序：一句话结论 → 要点列表（每条带锚点）→ 未解决问题。',
    ].join('\n'),
  },
};

let seq = 0;
function nextId() {
  seq += 1;
  return `sub_${Date.now().toString(36)}_${seq.toString(36)}`;
}

/** 事件回调绝不允许把子代理打挂 */
function emit(onEvent, payload) {
  if (typeof onEvent !== 'function') return;
  try {
    onEvent(payload);
  } catch (e) {
    log.warn('subagent.event_failed', { message: e.message });
  }
}

function buildSystem({ preset, work, ctx }) {
  const def = SUBAGENT_PRESETS[preset] || SUBAGENT_PRESETS.researcher;
  const summary = String((ctx && ctx.summary) || '').trim().slice(0, 1600);
  return [
    SHARED_RULES,
    def.system,
    summary ? `【主会话摘要（只作背景，不要照抄、不要当作证据）】\n${summary}` : '',
    buildMetadataBlock(work),
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * 同步跑一个子代理。
 * @param {{description?:string, prompt:string, preset?:string,
 *          ctx?:{provider?:string, model?:string, assetId?:number|null, workNo?:string|null,
 *                work?:Object|null, chatId?:number|null, summary?:string, toolCtx?:Object},
 *          signal?:AbortSignal, onEvent?:(e:Object)=>void, deps?:Object}} p
 * @returns {Promise<{id:string, preset:string, text:string, usage:Object, toolCalls:Array, ms:number}>}
 */
export async function runSubagent({
  description,
  prompt,
  preset = 'researcher',
  ctx = {},
  signal,
  onEvent,
  deps = {},
} = {}) {
  const cfg = config.chat.subagent || {};
  if (cfg.enabled === false) throw new AppError('E_BAD_REQUEST', '子代理已在配置中关闭（chat.subagent.enabled=false）');
  const text = String(prompt == null ? '' : prompt).trim();
  if (!text) throw new AppError('E_BAD_REQUEST', 'subagent 缺少 prompt', { field: 'prompt' });
  if (text.length > 4000) throw new AppError('E_BAD_REQUEST', 'subagent prompt 超过 4000 字符', { field: 'prompt' });
  const presetName = SUBAGENT_PRESETS[preset] ? preset : 'researcher';
  const desc = String(description == null ? '' : description).trim().slice(0, 200) || text.slice(0, 80);
  const id = nextId();
  const t0 = Date.now();

  const runLoop = typeof deps.runToolLoop === 'function' ? deps.runToolLoop : runToolLoop;
  const makeRegistry = typeof deps.createRegistry === 'function' ? deps.createRegistry : createRegistry;
  const makeTools = typeof deps.buildTools === 'function' ? deps.buildTools : buildTools;

  const maxRounds = Math.max(1, Number(cfg.maxRounds ?? 3));
  const maxToolCalls = Math.max(1, Number(cfg.maxToolCalls ?? 4));
  const maxTokens = Math.max(100, Number(cfg.maxTokens ?? 1400));
  const timeoutMs = Math.max(1000, Number(cfg.timeoutMs ?? 180000));

  const wanted = [...SUBAGENT_TOOL_NAMES];
  if (config.chat.sessionSearch?.enabled !== false) wanted.push(SESSION_SEARCH_TOOL);
  const built = makeTools(wanted);
  const tools = Array.isArray(built?.tools) ? built.tools : [];
  const missing = Array.isArray(built?.unknown) ? built.unknown.filter((n) => wanted.includes(n)) : [];

  emit(onEvent, { phase: 'start', id, description: desc, preset: presetName, prompt: text });

  const ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctl.abort();
  }, timeoutMs);
  const onParentAbort = () => ctl.abort();
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      const err = new AppError('E_CANCELED', '已取消');
      emit(onEvent, { phase: 'end', id, ok: false, ms: Date.now() - t0, usage: null, toolCalls: [], text: '', error: err.message });
      throw err;
    }
    signal.addEventListener('abort', onParentAbort, { once: true });
  }

  try {
    const registry = makeRegistry(tools, { maxCalls: maxToolCalls });
    const messages = [
      { role: 'system', content: buildSystem({ preset: presetName, work: ctx.work, ctx }) },
      { role: 'user', content: text },
    ];
    const toolLog = [];
    const result = await runLoop({
      provider: ctx.provider ?? config.chat.provider,
      model: ctx.model ?? config.chat.model,
      messages,
      registry,
      signal: ctl.signal,
      maxRounds,
      maxTokens,
      temperature: 0.2,
      timeoutMs,
      toolCtx: {
        ...(ctx.toolCtx && typeof ctx.toolCtx === 'object' ? ctx.toolCtx : {}),
        assetId: ctx.assetId ?? null,
        workNo: ctx.workNo ?? null,
        // 子代理内 session_search 需要 chatId 才能 scope=chat；emit 供工具推 SSE
        chatId: ctx.chatId ?? null,
        work: ctx.work || null,
        asset: ctx.asset || null,
        emit: typeof ctx.emit === 'function' ? ctx.emit : null,
        signal: ctl.signal,
        selection: null,
      },
      onDelta: () => {},
      onToolResult: (info) => {
        toolLog.push(info);
        emit(onEvent, {
          phase: 'tool',
          id: info.id,
          name: info.name,
          args: info.args || {},
          ok: Boolean(info.ok),
          ms: info.ms || 0,
        });
      },
    });
    if (timedOut) throw new AppError('E_TIMEOUT', `子代理超时（>${timeoutMs}ms）`);
    const out = {
      id,
      preset: presetName,
      text: String(result.text || ''),
      usage: result.usage || { promptTokens: null, completionTokens: null },
      toolCalls: Array.isArray(result.toolCalls) ? result.toolCalls : toolLog,
      ms: Date.now() - t0,
    };
    emit(onEvent, {
      phase: 'end',
      id,
      ok: true,
      ms: out.ms,
      usage: out.usage,
      toolCalls: out.toolCalls,
      text: out.text,
      error: null,
    });
    log.info('subagent.done', {
      id,
      preset: presetName,
      ms: out.ms,
      tools: out.toolCalls.length,
      chars: out.text.length,
      missingTools: missing,
    });
    return out;
  } catch (e) {
    const err = timedOut ? new AppError('E_TIMEOUT', `子代理超时（>${timeoutMs}ms）`) : e;
    emit(onEvent, {
      phase: 'end',
      id,
      ok: false,
      ms: Date.now() - t0,
      usage: null,
      toolCalls: [],
      text: '',
      error: err.message,
    });
    log.warn('subagent.failed', { id, preset: presetName, code: err.code || null, message: err.message });
    throw err;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onParentAbort);
  }
}
