/**
 * `lit_read` —— 按页读取某篇文献的原文段落（移植自 dsh-impl 的 litagent `tools/lit-read.ts`）。
 *
 * 关键设计（照搬 dsh）：**显式 `truncated` 标记 + maxChars**，让模型知道「这不是全文」，
 * 而不是把截断结果当完整上下文（避免幻觉式总结）。
 * 段落前带 `[p页#段]` 锚点，模型引用时直接抄锚点，服务端再查库校验（防伪造）。
 *
 * 2026-11-10 修复：模型常把「第 1-2 页」的页码当成文献编号传成 no="1"，
 * 以前直接报「库里没有编号为 1 的文献」并中止本轮计划。现在：
 *   - no 解析失败且 ctx.workNo（当前会话绑定的文献）存在时，自动回退读当前文献；
 *   - render 明确写出回退事实，让模型知道它传错了参数、下次可省略 no。
 */
import { all } from '../../../db.js';
import { defineTool } from '../registry.js';
import { anchor, clampInt, resolveWork } from './_resolve.js';

function render(_args, value) {
  const note = value.note ? `${value.note}\n` : '';
  if (!value.no) return '未找到文献：请先用 lit_search 查到文献编号。';
  if (!value.segments.length) {
    return `${note}文献 ${value.no} 在 p${value.from}-p${value.to} 没有可读段落：请确认页码范围，或用 lit_search 确认该条目是否已抽取正文。`;
  }
  const blocks = value.segments.map(
    (s) => `${anchor(s.pageNo, s.ord)}${s.isHeading ? '（标题）' : ''} ${s.text}`,
  );
  const head = `${note}文献 ${value.no}（共 ${value.pageCount == null ? '?' : value.pageCount} 页；本次 p${value.from}-p${value.to}，返回 ${value.segments.length} 段 / ${value.totalChars} 字${value.truncated ? '，已截断' : ''}）`;
  const tail = value.truncated ? '\n（内容已按 maxChars 截断；需要后续页请指定 from/to 继续读）' : '';
  return `${head}\n${blocks.join('\n')}${tail}`;
}

/**
 * 解析「读哪篇」：优先用模型给的 no；失败时回退当前会话绑定的文献。
 * @returns {{work:Object, asset:Object, no:string, note:string|null}}
 */
function resolveTarget(requestedNo, ctx) {
  const requested = String(requestedNo == null ? '' : requestedNo).trim();
  const current = String(ctx.workNo == null ? '' : ctx.workNo).trim();
  const no = requested || current;
  if (!no) throw new Error('缺少文献编号 no（例如 "4.6"）；当前会话也没有绑定文献，请先用 lit_search 查编号');
  try {
    const { work, asset } = resolveWork(no);
    return { work, asset, no: work.no, note: null };
  } catch (e) {
    // 模型把页码/序号误当文献编号（如「第 1-2 页」→ no="1"）：回退到当前论文，而不是中断计划。
    // 只对「纯数字」这种一眼是页码的输入回退；像 "3.2" 这种真编号查不到就该响亮报错。
    const pageLike = /^\d{1,3}$/.test(requested);
    if (pageLike && current && requested !== current) {
      const { work, asset } = resolveWork(current);
      return {
        work,
        asset,
        no: work.no,
        note: `（未找到编号 "${requested}" 的文献；已按当前正在阅读的文献 ${work.no} 读取。no 是文献编号，不是页码。）`,
      };
    }
    throw e;
  }
}

export const tool = defineTool({
  name: 'lit_read',
  description:
    '按页码读取某篇文献的原文段落（PDF 抽取出的文本块，含页内段落序号）。用于核对细节、摘录原句、写引用。'
    + '参数 no 是文献编号（形如 "4.4"），不是页码；省略 no 则读当前正在阅读的这篇。'
    + '一次可以多读几页（from/to），返回段落文本与是否被截断。',
  parameters: {
    no: { type: 'string', description: '文献编号，例如 "4.4"（不是页码）；省略则读当前正在阅读的文献' },
    from: { type: 'number', description: '起始页（含），从 1 开始；省略为第 1 页' },
    to: { type: 'number', description: '结束页（含）；省略为末页' },
    maxChars: { type: 'number', description: '本次返回的字数上限，默认 6000，最小 200' },
  },
  execute(args, ctx = {}) {
    const target = resolveTarget(args.no, ctx);
    const { work, asset, no, note } = target;
    if (!asset) {
      return { no: work.no, note, pageCount: null, from: 0, to: 0, truncated: false, totalChars: 0, segments: [] };
    }
    if (asset.extract_status !== 'ready') {
      return { no: work.no, note, pageCount: asset.page_count ?? null, from: 0, to: 0, truncated: false, totalChars: 0, segments: [] };
    }
    const maxChars = clampInt(args.maxChars, { min: 200, max: 20000, fallback: 6000 });
    const pageCount = asset.page_count == null ? null : Number(asset.page_count);
    const from = clampInt(args.from, { min: 1, max: pageCount || 9999, fallback: 1 });
    const to = clampInt(args.to, { min: from, max: pageCount || 9999, fallback: pageCount || 9999 });

    const rows = all(
      `SELECT page_no AS pageNo, ord, text, is_heading AS isHeading
         FROM segments
        WHERE asset_id = ? AND page_no BETWEEN ? AND ? AND is_math = 0
        ORDER BY page_no ASC, ord ASC`,
      [asset.id, from, to],
    );

    const segments = [];
    let totalChars = 0;
    let truncated = false;
    for (const r of rows) {
      const text = String(r.text || '');
      if (!text.trim()) continue; // 空段（图表占位/纯公式残留）不占预算也不返给模型
      if (totalChars + text.length > maxChars && segments.length) {
        truncated = true;
        break;
      }
      segments.push({ pageNo: r.pageNo, ord: r.ord, text, isHeading: Boolean(r.isHeading) });
      totalChars += text.length;
    }
    return { no: work.no, note, pageCount, from, to, truncated, totalChars, segments };
  },
  render,
});
