/**
 * 条目官方链接源（§9.1.2 L2）。
 *
 * 这里有一条重要的边界：**出版商落地页不抓**。
 * IEEE / ScienceDirect / Springer / Wiley 等站点的「网页地址」返回的是阅读器页面，
 * 常见文案就是「此文章不能在阅读器内查看，请直接下载 PDF」；服务端去抓只会：
 *   ① 拿到 HTML（E_NOT_PDF），② 给站点增加可疑流量，③ 让用户看到「入库失败」。
 * 因此 link 源只尝试「看起来就是 PDF」的地址；出版商页面留给浏览器（油猴脚本点真实
 * 下载按钮，落盘后由 from-path / from-downloads 自动认领）。
 */

/** 出版商站点（链接指向它们的 /doi/、/article/ 等页面时一律不自动抓） */
const PUBLISHER_HOST_RE = /(^|\.)(ieeexplore\.ieee\.org|sciencedirect\.com|link\.springer\.com|springeropen\.com|onlinelibrary\.wiley\.com|tandfonline\.com|journals\.sagepub\.com|academic\.oup\.com|dl\.acm\.org|nature\.com|science\.org|aps\.org|frontiersin\.org|mdpi\.com|cambridge\.org|iopscience\.iop\.org|pubs\.acs\.org|pubs\.rsc\.org|journals\.plos\.org|cell\.com|thelancet\.com|nejm\.org|bmj\.com|jamanetwork\.com|asme\.org|ascelibrary\.org)$/i;

/** 路径本身声明了「这是 PDF」（含各站常见的 PDF 端点） */
const PDF_PATH_RE = /(\.pdf(?:$|\?)|\.pdf;|\/(pdf|epdf|pdfft|pdfdirect|stampPDF|stamp\/stamp\.jsp)\b|\/doi\/(pdf|epdf)\/|\/article-pdf\/|\/getPDF\b)/i;

/**
 * 判断一条 link 该怎么处理。
 * @param {string|null|undefined} url
 * @returns {{kind:'pdf'|'publisher'|'doi'|'other', host:string}}
 */
export function classifyLink(url) {
  let u;
  try {
    u = new URL(String(url || ''));
  } catch {
    return { kind: 'other', host: '' };
  }
  if (!/^https?:$/i.test(u.protocol)) return { kind: 'other', host: u.hostname };
  const host = u.hostname.toLowerCase();
  if (/(^|\.)doi\.org$/.test(host)) return { kind: 'doi', host };
  if (PDF_PATH_RE.test(u.pathname + u.search)) return { kind: 'pdf', host };
  if (PUBLISHER_HOST_RE.test(host)) return { kind: 'publisher', host };
  return { kind: 'other', host };
}

/**
 * @param {{work:{link?:string|null, arxivId?:string|null}}} ctx
 * @returns {Promise<Array<{source:string,url:string,note?:string,expect:'pdf'|'unknown'}>>}
 */
export async function resolveLink(ctx) {
  const link = ctx && ctx.work ? ctx.work.link : null;
  if (!link || !/^https?:\/\//i.test(link)) return [];
  // 明显的 arXiv 链接交给 arxiv 解析器出 PDF 直链，避免重复尝试同一目标
  if (/arxiv\.org\/(abs|pdf)\//i.test(link) && ctx.work.arxivId) return [];

  const { kind, host } = classifyLink(link);
  if (kind === 'doi' || kind === 'publisher') {
    // 落地页：不自动抓。下载器会据此给出「用浏览器下载」的提示。
    return [];
  }
  if (kind === 'pdf') {
    return [{ source: 'link', url: link, note: '条目链接本身是 PDF 地址', expect: 'pdf' }];
  }
  return [
    {
      source: 'link',
      url: link,
      note: '条目官方链接（需魔数判定是否为 PDF；出版商页面已在 resolver 层跳过）',
      expect: 'unknown',
    },
  ];
}

export default resolveLink;
