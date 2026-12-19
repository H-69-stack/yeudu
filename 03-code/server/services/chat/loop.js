/**
 * tool-calling 循环（对齐 dsh agent loop 的语义）。
 *
 * 一轮提问的事件序列：
 *   模型 → 决定调用工具 → 工具结果回模型 → 模型 → … → 产出正文
 * 循环的四个硬约束：
 *   1) **工具串行执行**（dsh 同样串行）：03-code 的库是 SQLite 单写者，并发写会撞锁；
 *   2) **额度闸**：`registry` 自带 maxCalls，用尽后进入收尾轮，保证用户总能拿到回答；
 *   3) **工具失败不中断**：错误作为 tool 消息回模型（模型可换参数重试），循环继续；
 *   4) **中止可传播**：signal 一路透传到 HTTP 请求，取消后不再发起新的一轮。
 *
 * 2026-11-10 修复（chat 8 的 DSML 泄漏事故）：
 *   - 收尾轮**仍然带 tools**。以前收尾调用不带 tools，deepseek-chat 会把工具调用写成
 *     `<｜｜DSML｜｜ calls>…` 正文（见 tool-syntax.js 头注释），该文本被当最终答复落库，
 *     下一轮又被模型模仿 → 会话卡死。带 tools + 明确「直接作答」提示可从根上避免。
 *   - 即使模型仍把调用写成正文，也会被 parseToolSyntax 还原成真正的调用继续执行；
 *     UI 侧由 createToolSyntaxGate 按住标记，不让原始语法闪出来。
 *   - 轮数/额度用尽后最多再给 graceRounds 次「要求直接作答」的机会，然后如实收尾。
 *
 * 2026-11-10 二次修复（长文档被 max_tokens 截断）：
 *   - 单次输出上限只有 1600 时，精读讲解写到表格/公式中途就断；
 *   - 现在 finish_reason === 'length' 时在同一轮内自动续写 maxContinuations 段，
 *     并把各段正文拼接后一起返回/落库；仍被截断才标注 truncated 让前端提示。
 */
import { config } from '../../config.js';
import { AppError } from '../../errors.js';
import { openaiChatStream } from '../llm/client.js';
import { buildImageInjection } from './image-inject.js';
import { createToolSyntaxGate, parseToolSyntax, stripToolSyntax } from './tool-syntax.js';

const WRAP_UP_HINT =
  '[系统提示] 本轮工具调用已达上限。请立即基于已获取的材料直接作答，不要再调用任何工具。';
const HARD_STOP_HINT =
  '[系统提示] 已经没有更多工具轮次了。请只输出最终回答，不要再调用工具；如果确实还没读完，就告诉用户「回复继续」。';
// DeepSeek 单次输出上限 8192 tokens，精读讲解这类长文档一次写不完。
// 被截断时在同一轮里自动续写，别让用户只拿到半截文档。
const CONTINUE_HINT =
  '[系统提示] 上一条回复因单轮长度上限被截断。请从断点处直接接着写：不要重复已写内容、不要重新开头、不要总结前文，也不必再调用工具（材料已经够用）。';

/**
 * @param {{
 *   provider:string, model:string, messages:Array, registry:Object, signal?:AbortSignal,
 *   onDelta?:(t:string)=>void, onTool?:(info:Object)=>void, onToolResult?:(info:Object)=>void,
 *   toolCtx?:Object, maxRounds?:number, graceRounds?:number, maxContinuations?:number,
 *   maxTokens?:number, temperature?:number, timeoutMs?:number, chatStream?:Function,
 * }} p
 *   chatStream：仅测试注入用（默认 openaiChatStream），签名与 client.js 保持一致
 */
export async function runToolLoop(p) {
  const {
    provider,
    model,
    registry,
    signal,
    onDelta,
    onTool,
    onToolResult,
    toolCtx = {},
    maxTokens,
    temperature,
    timeoutMs,
    chatStream = openaiChatStream,
  } = p;
  const maxRounds = Math.max(1, Number(p.maxRounds || config.chat.maxToolRounds || 5));
  const graceRounds = Math.max(0, Number(p.graceRounds == null ? 2 : p.graceRounds));
  const maxContinuations = Math.max(
    0,
    Number(p.maxContinuations == null ? config.chat.maxContinuations ?? 2 : p.maxContinuations),
  );
  const messages = Array.isArray(p.messages) ? p.messages.slice() : [];

  let text = '';
  let promptTokens = null;
  let completionTokens = null;
  let latencyMs = 0;
  let rounds = 0;
  let continuations = 0;
  let quotaHit = false;
  // 最后一次模型返回的 finish_reason：'length' 表示被 max_tokens 截断，
  // 调用方要据此标注 truncated 并提示用户「继续」，不能假装写完了
  let finishReason = null;
  const toolLog = [];

  const call = (gate) =>
    chatStream({
      provider,
      model,
      messages,
      tools: registry.openaiTools(),
      maxTokens,
      temperature,
      timeoutMs,
      signal,
      onDelta: (d) => gate.push(d),
    });

  const absorb = (out) => {
    latencyMs += out.latencyMs || 0;
    if (out.promptTokens != null) promptTokens = out.promptTokens;
    // 同一轮里可能有多段输出（工具轮 + 自动续写），completion 应累加
    if (out.completionTokens != null) completionTokens = (completionTokens || 0) + out.completionTokens;
    if (out.finishReason) finishReason = out.finishReason;
  };

  const usage = () => ({ promptTokens, completionTokens });

  const result = (extra = {}) => ({
    text: text.trim(),
    usage: usage(),
    latencyMs,
    toolCalls: toolLog,
    rounds,
    continuations,
    finishReason,
    ...extra,
  });

  const remember = (calls, content) => {
    messages.push({
      role: 'assistant',
      content: content || '',
      tool_calls: calls.map((c) => ({
        id: c.id,
        type: 'function',
        function: { name: c.name, arguments: c.arguments || '{}' },
      })),
    });
  };

  const executeCalls = async (calls) => {
    const roundEntries = [];
    for (const c of calls) {
      let args = {};
      try {
        args = c.arguments ? JSON.parse(c.arguments) : {};
      } catch {
        args = {};
      }
      if (onTool) onTool({ id: c.id, name: c.name, args });
      const r = await registry.run(c.name, args, toolCtx);
      const entry = {
        id: c.id,
        name: c.name,
        args,
        ok: Boolean(r.ok),
        ms: r.ms || 0,
        chars: r.ok ? String(r.text || '').length : 0,
        error: r.ok ? null : r.error,
        errorCode: r.ok ? null : r.errorCode || null,
        // 新工具把结构化展示数据放在 value.ui：SSE 的 tool_result 与落库 details 都用它
        details: r.ok && r.value && r.value.ui ? r.value.ui : null,
        // 视觉通道：工具体在 value.image 里给出附件引用，这里只把引用往上带
        attachments: r.ok && r.value && r.value.image && r.value.image.attachmentId
          ? [r.value.image]
          : (r.ok && r.value && Array.isArray(r.value.attachments) ? r.value.attachments : []),
      };
      toolLog.push(entry);
      roundEntries.push(entry);
      if (onToolResult) onToolResult(entry);
      messages.push({
        role: 'tool',
        tool_call_id: c.id,
        content: r.ok ? r.text : `工具执行失败（${c.name}）：${r.error}`,
      });
    }

    // 视觉通道：图片必须以用户消息注入，模型才看得到（工具结果只回文本摘要）
    const injectCfg = config.chat.pageImage || {};
    if (injectCfg.injectImages !== false && roundEntries.length > 0) {
      const injection = buildImageInjection(roundEntries, {
        maxBytes: injectCfg.maxInjectBytes,
        maxPerTurn: injectCfg.maxInjectPerTurn,
      });
      for (const m of injection.messages) messages.push(m);
      for (const s of injection.skipped) {
        messages.push({
          role: 'user',
          content: `[系统提示] ${s.reason}（attachmentId=${s.attachmentId}）。`,
        });
      }
    }
    return roundEntries;
  };

  /** 把「文本形态的调用」转成和原生 tool_calls 一样的形状 */
  const textualCalls = (parsed, tag) =>
    parsed.calls.map((c, i) => ({
      id: `call_text_${tag}_${i}`,
      name: c.name,
      arguments: JSON.stringify(c.arguments || {}),
    }));

  /**
   * 一次模型返回 → 本轮要执行的调用 + 可读正文。
   * 原生 tool_calls 优先；没有时再尝试解析正文里的 DSML 标记。
   */
  const readRound = (out, tag) => {
    const native = Array.isArray(out.toolCalls) ? out.toolCalls : [];
    if (native.length) return { calls: native, cleanText: out.text || '', fromText: false };
    const parsed = parseToolSyntax(out.text);
    if (parsed && parsed.calls.length) {
      return { calls: textualCalls(parsed, tag), cleanText: parsed.cleanText, fromText: true };
    }
    return { calls: [], cleanText: stripToolSyntax(out.text), fromText: false };
  };

  for (let round = 1; round <= maxRounds; round += 1) {
    if (signal && signal.aborted) throw new AppError('E_CANCELED', '已取消');
    rounds = round;
    const gate = createToolSyntaxGate(onDelta);
    const out = await call(gate);
    absorb(out);
    const { calls, cleanText, fromText } = readRound(out, `r${round}`);

    if (!calls.length) {
      gate.finish();
      text += cleanText;
      // 被 max_tokens 截断：同一轮内自动续写（不占工具轮次），最多 maxContinuations 段
      if (out.finishReason === 'length' && cleanText && continuations < maxContinuations) {
        continuations += 1;
        messages.push({ role: 'assistant', content: cleanText });
        messages.push({ role: 'user', content: CONTINUE_HINT });
        round -= 1;
        continue;
      }
      return result(out.finishReason === 'length' ? { truncated: true } : {});
    }

    // 这一轮只想调工具：标记不能进正文/UI
    gate.drop();
    if (cleanText) text += cleanText;
    remember(calls, fromText ? cleanText : out.text || '');
    await executeCalls(calls);

    // 额度用尽：继续给工具也只会收到 E_TOOL_QUOTA，直接进收尾轮
    if (registry.stats().exhausted) {
      quotaHit = true;
      break;
    }
  }

  // 收尾：仍然带 tools（不带 tools 正是模型吐 DSML 的触发器），只加「直接作答」提示
  for (let g = 1; g <= graceRounds; g += 1) {
    if (signal && signal.aborted) throw new AppError('E_CANCELED', '已取消');
    messages.push({ role: 'user', content: g === 1 ? WRAP_UP_HINT : HARD_STOP_HINT });
    rounds += 1;
    const gate = createToolSyntaxGate(onDelta);
    const out = await call(gate);
    absorb(out);
    const { calls, cleanText, fromText } = readRound(out, `w${g}`);

    if (!calls.length) {
      gate.finish();
      text += cleanText;
      if (out.finishReason === 'length' && cleanText && continuations < maxContinuations) {
        continuations += 1;
        messages.push({ role: 'assistant', content: cleanText });
        messages.push({ role: 'user', content: CONTINUE_HINT });
        g -= 1;
        continue;
      }
      return result({
        ...(quotaHit ? { quotaHit: true } : { roundsExhausted: true }),
        ...(out.finishReason === 'length' ? { truncated: true } : {}),
      });
    }

    gate.drop();
    if (cleanText) text += cleanText;

    // 最后一轮仍只调工具：不再执行（执行也没有下一次作答机会了），如实收尾
    if (g >= graceRounds) break;

    remember(calls, fromText ? cleanText : out.text || '');
    await executeCalls(calls);
  }

  const capNote = `（本轮工具调用已达上限：${rounds} 轮 / ${toolLog.length} 次。已读取的内容见上方工具卡片；回复「继续」可以接着读。）`;
  const base = text.trim();
  return {
    text: base ? `${base}\n\n${capNote}` : capNote,
    usage: usage(),
    latencyMs,
    toolCalls: toolLog,
    rounds,
    continuations,
    finishReason,
    ...(quotaHit ? { quotaHit: true } : { roundsExhausted: true }),
    ...(finishReason === 'length' ? { truncated: true } : {}),
  };
}
