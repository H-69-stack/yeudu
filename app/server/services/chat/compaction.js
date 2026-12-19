/**
 * 上下文压缩（compaction）—— 把「太早的对话」压成一份固定八节的摘要。
 *
 * 设计口径（见 `02-design/优化落地-研究编排与DSH式UI.md` §7）：
 *   ｜ **触发看字符数，不看轮数**：`summary_upto` 之后、最近 `keepTurns*2` 条之前的正文
 *     累计 ≥ `chat.compaction.triggerChars`（默认 24000）才压；`force` 可强制。
 *   ｜ 摘要是**滚动**的：已有摘要作为输入、模型在其上增量更新，而不是每次重压（前缀稳定 + 省 token）。
 *   ｜ 压缩**永不阻断聊天**：模型调用失败只 `warn` 并返回 `{compacted:false,error}`；
 *     若此前没有摘要，则写一份确定性 digest 兜底（≤400 字）—— 但**绝不覆盖**已有模型摘要。
 *   ｜ 摘要分节固定为八节（DSH 同款），因为下游 UI/人工回看都按这八节找信息。
 *
 * 与 legacy 的 `maybeCompressSummary`（agent.js）的关系：那个是确定性 digest、只在 legacy 引擎用；
 * 这里是 tools 引擎的模型摘要。两者都写 `chats.summary/summary_upto`，但**不共用代码路径**，
 * 保留 legacy 行为逐字不变（`chat-summary.test.js` 是硬约束）。
 */
import { config } from '../../config.js';
import { all, get, run } from '../../db.js';
import { AppError } from '../../errors.js';
import { createLogger } from '../../logger.js';
import { openaiChat } from '../llm/client.js';

const log = createLogger('chat');

/** 摘要的固定八节（顺序即模板顺序；缺内容的节写「（无）」，不允许删节） */
export const SUMMARY_SECTIONS = [
  'Primary Request and Intent',
  'Key Technical Concepts',
  'Files and Code',
  'Errors and Fixes',
  'Pending Jobs',
  'Current Work',
  'Next Step',
  'Critical Context',
];

/**
 * 估算消息数组的字符数（与 pipeline meta.contextChars 同口径）。
 * content 可能是 string，也可能是多模态 parts 数组（图片按 256 字符计，避免把 base64 算进预算）。
 * @param {Array<{content?:string|Array}>} messages
 * @returns {number}
 */
export function estimateChars(messages) {
  let n = 0;
  for (const m of Array.isArray(messages) ? messages : []) {
    const c = m && m.content;
    if (typeof c === 'string') n += c.length;
    else if (Array.isArray(c)) {
      for (const p of c) {
        if (p && typeof p.text === 'string') n += p.text.length;
        else n += 256;
      }
    } else if (c != null) n += String(c).length;
  }
  return n;
}

/**
 * 选出「可以被压缩」的历史消息：`id > summary_upto` 且 `id < 最近 keepTurns*2 条的边界`。
 * 返回按 id 升序的原始行（只读 id/role/content，不读 tool_calls，省内存）。
 * @param {Array<{id:number, role:string, content:string}>} messages
 * @param {{keepTurns?:number, summaryUpto?:number}} [opts]
 * @returns {Array<{id:number, role:string, content:string}>}
 */
export function selectCompactable(messages, { keepTurns = 4, summaryUpto = 0 } = {}) {
  const list = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && Number.isInteger(Number(m.id)))
    .map((m) => ({ id: Number(m.id), role: m.role, content: m.content }))
    .sort((a, b) => a.id - b.id);
  const keep = Math.max(0, Number(keepTurns) || 0) * 2;
  if (!list.length) return [];
  if (keep > 0 && list.length <= keep) return [];
  const boundary = keep > 0 ? list[list.length - keep].id : Number.POSITIVE_INFINITY;
  const floor = Number(summaryUpto) || 0;
  return list.filter((m) => m.id < boundary && m.id > floor);
}

/** 逐条截断 + 总量截断的对话正文（保留开头与最近的尾部，中间用省略标记） */
export function formatTranscript(messages, { perMessage = 900, totalChars = 12000 } = {}) {
  const lines = (Array.isArray(messages) ? messages : []).map(
    (m) => `#${m.id} ${m.role === 'assistant' ? 'assistant' : m.role === 'user' ? 'user' : 'system'}: ` +
      String(m.content == null ? '' : m.content).replace(/\s+/g, ' ').slice(0, perMessage),
  );
  let text = lines.join('\n');
  if (text.length > totalChars) {
    const headLen = Math.max(0, Math.floor(totalChars * 0.35));
    const tailLen = Math.max(0, Math.floor(totalChars * 0.6));
    const head = text.slice(0, headLen);
    const tail = text.slice(-tailLen);
    text = `${head}\n…（中间省略 ${Math.max(0, text.length - head.length - tail.length)} 字符）…\n${tail}`;
  }
  return text;
}

/**
 * 拼压缩用的 messages（直接可喂 openaiChat）。
 * @param {{previousSummary?:string, transcript?:string}} p
 * @returns {Array<{role:string, content:string}>}
 */
export function buildCompactionPrompt({ previousSummary = '', transcript = '' } = {}) {
  const system = [
    '你是对话压缩器。任务：把「需要压缩的对话」压成一份可长期沿用的摘要，供后续对话直接当上下文使用。',
    '硬规则：',
    '1) 只输出摘要正文，不要寒暄、不要解释过程、不要用代码块包裹整份摘要。',
    '2) 必须使用下面 8 个固定分节（标题逐字保留，顺序不变）；某节确实没有内容就写「（无）」，不允许删节。',
    ...SUMMARY_SECTIONS.map((s) => `## ${s}`),
    '3) 保留精确锚点（形如 [p12#3]）、文献编号、页码、错误码/错误串、文件名与路径、数值与配置键 —— 这些丢了就无法复原。',
    '4) 不要编造；不确定的内容写「不确定」，不要补全。',
    '5) 已有摘要里仍然有效的信息必须延续；被新对话推翻的才改写。',
  ].join('\n');
  const user = [
    previousSummary ? `【已有摘要】\n${previousSummary}` : '【已有摘要】\n（无）',
    `【需要压缩的对话】\n${transcript || '（空）'}`,
    '现在输出更新后的摘要（八节齐全）。',
  ].join('\n\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/** 去掉整段代码围栏、压缩空行、按 maxSummaryChars 截断 */
export function normalizeSummary(text, { maxChars } = {}) {
  let s = String(text == null ? '' : text).trim();
  const fence = /^```[a-zA-Z]*\n([\s\S]*?)\n```$/.exec(s);
  if (fence) s = fence[1].trim();
  s = s.replace(/\n{3,}/g, '\n\n');
  const cap = Math.max(1, Number(maxChars) || Number(config.chat.compaction?.maxSummaryChars) || 1600);
  return s.length > cap ? `${s.slice(0, cap - 1)}…` : s;
}

/**
 * 调模型生成摘要（非流式；注入 chatFn 便于单测，不碰真实 LLM）。
 * @param {{provider:string, model:string, previousSummary?:string, transcript:string,
 *          signal?:AbortSignal, chatFn?:Function, maxTokens?:number, maxSummaryChars?:number}} p
 * @returns {Promise<{summary:string, usage:{promptTokens:number|null, completionTokens:number|null}, latencyMs:number|null}>}
 */
export async function summarizeWithModel({
  provider,
  model,
  previousSummary = '',
  transcript = '',
  signal,
  chatFn,
  maxTokens,
  maxSummaryChars,
} = {}) {
  const fn = typeof chatFn === 'function' ? chatFn : openaiChat;
  const cfg = config.chat.compaction || {};
  const out = await fn({
    provider,
    model,
    messages: buildCompactionPrompt({ previousSummary, transcript }),
    maxTokens: Number(maxTokens ?? cfg.maxTokens ?? 1200),
    temperature: 0.2,
    timeoutMs: 60000,
    signal,
  });
  if (out && out.finishReason === 'length') {
    throw new AppError('E_UPSTREAM', '压缩摘要被截断（finish_reason=length）', { reason: 'length' });
  }
  const summary = normalizeSummary(out && out.text, { maxChars: maxSummaryChars ?? cfg.maxSummaryChars });
  if (!summary) throw new AppError('E_UPSTREAM', '压缩摘要为空', { reason: 'empty' });
  return {
    summary,
    usage: {
      promptTokens: out && out.promptTokens != null ? out.promptTokens : null,
      completionTokens: out && out.completionTokens != null ? out.completionTokens : null,
    },
    latencyMs: out && out.latencyMs != null ? out.latencyMs : null,
  };
}

/** 确定性兜底摘要（只在「此前没有任何摘要」时写，绝不复用为模型摘要的替代） */
function buildDigest(messages) {
  const text = (Array.isArray(messages) ? messages : [])
    .map((m) => `${m.role === 'user' ? '问' : '答'}：${String(m.content == null ? '' : m.content).replace(/\s+/g, ' ').slice(0, 40)}`)
    .join('；');
  return text.slice(-400);
}

/**
 * 本轮聊天前调用：需要压就压，不需要/失败都**不抛**。
 * @param {{chatId:number, provider?:string, model?:string, signal?:AbortSignal, force?:boolean, chatFn?:Function}} p
 * @returns {Promise<{compacted:boolean, reason?:string, chars?:number, upto?:number, summary?:string,
 *                    usage?:Object, model?:string, error?:string, errorCode?:string|null, fallback?:boolean}>}
 */
export async function maybeCompact({ chatId, provider, model, signal, force = false, chatFn } = {}) {
  const cfg = config.chat.compaction || {};
  if (cfg.enabled === false && !force) return { compacted: false, reason: 'disabled' };
  const chat = get('SELECT * FROM chats WHERE id = ?', [Number(chatId)]);
  if (!chat) return { compacted: false, reason: 'no_chat' };
  if (signal && signal.aborted) return { compacted: false, reason: 'aborted' };

  const rows = all('SELECT id, role, content FROM messages WHERE chat_id = ? ORDER BY id ASC', [Number(chat.id)]);
  const keepTurns = Number(cfg.keepTurns ?? config.chat.historyTurns ?? 4);
  const candidates = selectCompactable(rows, { keepTurns, summaryUpto: chat.summary_upto || 0 });
  const chars = estimateChars(candidates);
  if (!candidates.length) return { compacted: false, reason: 'nothing_to_compact', chars: 0 };

  const trigger = Number(cfg.triggerChars ?? 24000);
  if (!force && chars < trigger) return { compacted: false, reason: 'below_threshold', chars };

  const upto = candidates[candidates.length - 1].id;
  const previousSummary = String(chat.summary || '').trim();
  const useModel = String(cfg.model || model || '');
  try {
    const r = await summarizeWithModel({
      provider,
      model: useModel,
      previousSummary,
      transcript: formatTranscript(candidates),
      signal,
      chatFn,
      maxTokens: Number(cfg.maxTokens ?? 1200),
      maxSummaryChars: Number(cfg.maxSummaryChars ?? 1600),
    });
    run('UPDATE chats SET summary = ?, summary_upto = ? WHERE id = ?', [r.summary, upto, chat.id]);
    log.info('chat.compacted', {
      chatId: chat.id,
      upto,
      chars,
      summaryChars: r.summary.length,
      model: useModel,
    });
    return { compacted: true, summary: r.summary, upto, chars, usage: r.usage, model: useModel };
  } catch (e) {
    log.warn('chat.compaction_failed', {
      chatId: chat.id,
      code: e.code || null,
      message: e.message,
      chars,
    });
    // 兜底：此前没有摘要才写 digest（不覆盖已有模型摘要，避免「一次失败把好摘要冲掉」）
    let fallback = false;
    let summary = previousSummary;
    if (!previousSummary) {
      const digest = buildDigest(candidates);
      if (digest) {
        run('UPDATE chats SET summary = ?, summary_upto = ? WHERE id = ?', [digest, upto, chat.id]);
        fallback = true;
        summary = digest;
      }
    }
    return {
      compacted: false,
      error: e.message,
      errorCode: e.code || null,
      chars,
      upto,
      fallback,
      summary,
    };
  }
}
