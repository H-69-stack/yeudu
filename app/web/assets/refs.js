/**
 * 外部检索链接：清单里只有题录、没有 DOI / arXiv / 原文链接时，给一条「去找原文」的兜底路径。
 * 只拼 URL，不发请求；点开在浏览器新标签里完成，服务端不代理任何外网页面。
 */

const enc = (s) => encodeURIComponent(String(s || '').trim());

/** 标题 + 第一作者，能明显提高检索命中率；没有作者就只用标题 */
export function searchQuery(work) {
  const title = String(work && work.title || '').trim();
  const authors = String(work && work.authors || '').trim();
  const first = authors.split(/[;,，、]|\band\b/i)[0] || '';
  return [title, first].filter(Boolean).join(' ');
}

/** Google Scholar：学术检索首选（部分网络环境不可达，故同时给其它入口） */
export function scholarUrl(work) {
  return `https://scholar.google.com/scholar?q=${enc(searchQuery(work))}`;
}

/** Semantic Scholar：CS / 工程类覆盖好，页面自带 PDF 入口 */
export function semanticScholarUrl(work) {
  return `https://www.semanticscholar.org/search?q=${enc(searchQuery(work))}&sort=relevance`;
}

/** Bing：中文题录与国内可达性更稳，常能直接命中期刊/会议页 */
export function bingUrl(work) {
  return `https://www.bing.com/search?q=${enc(searchQuery(work))}`;
}

/** 详情页用：多入口并排，用户自己挑能打开的那个 */
export function searchLinks(work) {
  return [
    { label: 'Google Scholar', href: scholarUrl(work), title: '按标题在 Google Scholar 检索' },
    { label: 'Semantic Scholar', href: semanticScholarUrl(work), title: '按标题在 Semantic Scholar 检索' },
    { label: 'Bing', href: bingUrl(work), title: '按标题用 Bing 检索（中文题录命中率通常更好）' },
  ];
}
