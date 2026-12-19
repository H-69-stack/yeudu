/**
 * `lit_search` —— 跨全库检索文献（移植自 dsh-impl 的 litagent `tools/lit-search.ts`）。
 *
 * 与旧链路的差别：旧检索被 `fts.js` 的 `asset_id = ?` 锁死在「当前这篇」内；
 * 这个工具走 `searchWorksAcross`，**不按 asset 过滤**，因此能回答「哪些文献讲过 X」。
 * 命中按文献归并，每篇附 1-3 个段落锚点，模型可直接用锚点写引用。
 *
 * v7 多库：可选 `library` 收窄作用域（默认跨全部 8 库）。返回的 `no` 始终是**全局唯一编号**
 * （lit_read / lit_translation 只认它）；给人看的行首标签在非默认库时改用库内原文编号
 * （display_no），并在全库结果里带库短标签，避免 8 个库各自从 1.1 编号造成的混淆。
 */
import { searchWorksAcross } from '../../fts.js';
import { defineTool } from '../registry.js';
import { clampInt } from './_resolve.js';
import { AppError } from '../../../errors.js';
import { DEFAULT_LIBRARY, libraryKeys, libraryShort } from '../../../libraries.js';

const HIT_PREVIEW_CHARS = 160;

function render(_args, value) {
  if (!value.total) {
    return '未命中：请放宽关键词（多个词用空格分隔表示同时满足），或去掉过滤条件。';
  }
  const lines = value.items.map((it) => {
    // 非默认库用库内原文编号（与用户界面一致）；默认库沿用全局 no（如 "4.13"）
    const label = it.libraryKey && it.libraryKey !== DEFAULT_LIBRARY ? it.displayNo || it.no : it.no;
    const short = it.libraryShort || libraryShort(it.libraryKey);
    // 全库检索时每行都标库，单库检索时只标非默认库（默认库不必加噪）
    const tag = value.library === 'all' || (it.libraryKey && it.libraryKey !== DEFAULT_LIBRARY) ? `[${short}] ` : '';
    const bits = [`${tag}${label}`, it.title];
    if (it.authors) bits.push(it.authors);
    if (it.year != null) bits.push(String(it.year));
    if (it.section) bits.push(it.section);
    if (!it.hasPdf) bits.push('（本地无 PDF）');
    else if (!it.hasText) bits.push('（PDF 已下载但正文未抽取，暂不可读）');
    const head = `- ${bits.join(' | ')}`;
    const segs = it.hits.map((h) => `    · [p${h.pageNo}#${h.ord}] ${h.text}`);
    return [head, ...segs].join('\n');
  });
  return `${value.total} 篇命中（最多 ${value.limit} 篇）：\n${lines.join('\n')}\n\n需要读全文用 lit_read（传文献编号），需要读译文用 lit_translation。`;
}

export const tool = defineTool({
  name: 'lit_search',
  description:
    '在用户的个人文献库中跨文献检索（不是只在当前这篇里找）。按关键词匹配正文段落，也匹配标题/作者/贡献定位；多个关键词以空格分隔表示「同时满足」（AND）。默认检索全部文献库；可用 library 限定某一个库。返回文献编号、标题、作者、年份、分区（全库结果带库短标签如 [ML]），以及每篇命中的 1-3 个原文段落及其锚点 [p页#段]。后续用 lit_read / lit_translation 深入阅读。',
  parameters: {
    q: {
      type: 'string',
      required: true,
      description: '关键词；多个词用空格分隔表示同时满足（AND）。中文与英文都可，英文走前缀匹配',
    },
    limit: { type: 'number', description: '返回文献篇数上限，默认 8，最大 20' },
    library: {
      type: 'string',
      description:
        '可选：限定文献库。取值 all（默认，全部库）或库 key：agentwf（默认库）/aiagent/ml/dl/sp/fd/ring/roll',
    },
  },
  execute(args) {
    const q = String(args.q == null ? '' : args.q).trim();
    const limit = clampInt(args.limit, { min: 1, max: 20, fallback: 8 });
    // 作用域参数在工具层就校验：非法 key 直接回给模型一条明确错误，而不是静默 0 命中
    const rawLib = String(args.library == null ? '' : args.library).trim();
    if (rawLib && rawLib !== 'all' && !libraryKeys().includes(rawLib)) {
      throw new AppError('E_BAD_REQUEST', `未知文献库：${rawLib}`, {
        field: 'library',
        allowed: [...libraryKeys(), 'all'],
      });
    }
    const library = rawLib || 'all';
    if (!q) return { total: 0, limit, library, items: [] };
    const list = searchWorksAcross(q, { worksLimit: limit, perWork: 2, library });
    return {
      total: list.length,
      limit,
      library,
      items: list.map(({ work, hits }) => ({
        no: work.no,
        displayNo: work.displayNo || work.no,
        libraryKey: work.libraryKey || DEFAULT_LIBRARY,
        libraryShort: libraryShort(work.libraryKey || DEFAULT_LIBRARY),
        title: work.title,
        authors: work.authors || null,
        year: work.year == null ? null : Number(work.year),
        section: work.section || null,
        hasPdf: Boolean(work.hasPdf),
        hasText: Boolean(work.hasText),
        hits: hits.map((h) => ({
          pageNo: h.pageNo,
          ord: h.ord,
          text: String(h.text || '').replace(/\s+/g, ' ').slice(0, HIT_PREVIEW_CHARS),
        })),
      })),
    };
  },
  render,
});
