/**
 * rules.js —— 站点规则表（classic script，挂 globalThis.LIT.rules）
 *
 * DESIGN.md §6：规则里只允许「页面真实存在的选择器」，绝不出现按文章 ID 拼出来的 URL。
 * 旧脚本里的 IEEE `stamp.jsp?arnumber=<id>` 属于拼接，已彻底删除；这里只保留
 * 页面自身 HTML 里就写好的 <a href> 选择器。
 *
 * 字段：
 *   id       站点唯一标识
 *   hosts    主机名后缀（自动匹配子域，如 "sciencedirect.com" 匹配 www.sciencedirect.com）
 *   controls 页面上真实存在的下载控件（点击它 = 用户自己的点击）
 *   hrefs    仅当设置项「允许直接下载 href 链接」开启时，读取这些控件的真实 href 交给
 *            浏览器的下载 API（仍取页面上的真实链接，不做任何拼接）
 *   note     中文备注，会展示在设置页/审计里
 *   redirectOnly  true = 只是 DOI 解析跳转页（doi.org），只提示“跳到出版商再点一次”，
 *            不点击、不下载、不计配额（m00066 #4）
 *   navOnly  仅提示：该站点的“下载按钮”其实是导航到 PDF 阅读器（如 arXiv），点击不会
 *            触发下载事件；这里保留点击语义，由 background 用 href 直接交给 downloads API
 *
 * 通用兜底：<meta name="citation_pdf_url">，只作为 href 使用，绝不点击。
 * 但 ScienceDirect / IEEE / Wiley 三站的这个 meta 指向带签名 token 的直连端点
 * （ScienceDirect 就是 /pdfft），拿它下载等于绕过页面控件、违反 R2，必须排除（m00066 #2）。
 */
(function (root) {
  'use strict';

  const LIT = (root.LIT = root.LIT || {});
  if (LIT.rules) return;

  const U = LIT.util;
  if (!U || typeof U.hostMatches !== 'function') {
    throw new Error('rules.js 需要先加载 util.js（提供 hostMatches）');
  }

  /** 19 个站点，顺序 = 匹配优先级（越具体越靠前） */
  const SITES = [
    {
      id: 'cambridge',
      hosts: ['cambridge.org'],
      controls: [
        'a[data-test="access-pdf"]',
        'a[href*="/core/services/aop-cambridge-core/content/view/"]',
      ],
      hrefs: ['a[data-test="access-pdf"]', 'a[href*="/core/services/aop-cambridge-core/content/view/"]'],
      note: '剑桥核心：PDF 按钮带 data-test="access-pdf"；链接走 aop-cambridge-core/content/view',
    },
    {
      id: 'springer-link',
      hosts: ['link.springer.com'],
      controls: ['a.c-pdf-download__link', 'a[href*="/content/pdf/"]', 'a[data-track-action="download pdf"]'],
      hrefs: ['a.c-pdf-download__link', 'a[href*="/content/pdf/"]'],
      note: 'Springer Link 文章页：下载按钮 class="c-pdf-download__link"，真实链接形如 /content/pdf/10.xxx.pdf',
    },
    {
      id: 'springer',
      hosts: ['springer.com'],
      controls: ['a.c-pdf-download__link', 'a[href*="/content/pdf/"]', 'a[data-track-action="download pdf"]'],
      hrefs: ['a.c-pdf-download__link', 'a[href*="/content/pdf/"]'],
      note: 'Springer 书籍章节页（不含 link.springer.com，那条规则排在前）',
    },
    {
      id: 'springeropen',
      hosts: ['springeropen.com'],
      controls: ['a[href*="/content/pdf/"]', 'a[data-track-action="download pdf"]', 'a.c-pdf-download__link'],
      hrefs: ['a[href*="/content/pdf/"]'],
      note: 'SpringerOpen 全开放获取，同样使用 /content/pdf/ 链接',
    },
    {
      id: 'sciencedirect',
      hosts: ['sciencedirect.com'],
      controls: [
        'a[href*="/pdfft"]',
        'a.download-pdf-link',
        'a[aria-label*="Download"][href*="/pii/"]',
      ],
      hrefs: ['a[href*="/pdfft"]', 'a.download-pdf-link'],
      note: 'ScienceDirect：PDF 按钮指向 /science/article/pii/<PII>/pdfft（链接来自页面，不拼接）',
    },
    {
      id: 'wiley',
      hosts: ['onlinelibrary.wiley.com'],
      controls: ['a[href*="/doi/pdf/"]', 'a[href*="/doi/epdf/"]', 'a.pdf-download'],
      hrefs: ['a[href*="/doi/pdf/"]', 'a.pdf-download'],
      note: 'Wiley Online Library：/doi/pdf/ 与 /doi/epdf/ 两种官方入口',
    },
    {
      id: 'ieee',
      hosts: ['ieeexplore.ieee.org'],
      controls: [
        'a[href*="/stamp/stamp.jsp"]',
        'a[href*="/stampPDF/getPDF.jsp"]',
        'a[href*="/ielx"]',
      ],
      hrefs: ['a[href*="/stamp/stamp.jsp"]', 'a[href*="/stampPDF/getPDF.jsp"]'],
      note: 'IEEE Xplore：只点页面上的 stamp 链接；旧脚本按 arnumber 拼 stamp.jsp?arnumber= 的做法已删除，绝不再拼',
    },
    {
      id: 'acm',
      hosts: ['dl.acm.org'],
      controls: ['a[href*="/doi/pdf/"]', 'a[href*="/doi/epdf/"]'],
      hrefs: ['a[href*="/doi/pdf/"]'],
      note: 'ACM 数字图书馆：文章页 PDF 走 /doi/pdf/',
    },
    {
      id: 'tandfonline',
      hosts: ['tandfonline.com'],
      controls: ['a[href*="/doi/pdf/"]', 'a.showPdf', 'a[href*="/doi/epdf/"]'],
      hrefs: ['a[href*="/doi/pdf/"]', 'a.showPdf'],
      note: 'Taylor & Francis Online：下载按钮 class="showPdf"',
    },
    {
      id: 'taylorfrancis',
      hosts: ['taylorfrancis.com'],
      controls: ['a[href*="/doi/pdf/"]', 'a.showPdf'],
      hrefs: ['a[href*="/doi/pdf/"]', 'a.showPdf'],
      note: 'Taylor & Francis 电子书平台：章节 PDF 同样走 /doi/pdf/',
    },
    {
      id: 'sage',
      hosts: ['journals.sagepub.com'],
      controls: ['a[href*="/doi/pdf/"]', 'a[href*="/doi/epdf/"]', 'a[href*="/doi/pdfplus/"]'],
      hrefs: ['a[href*="/doi/pdf/"]', 'a[href*="/doi/epdf/"]'],
      note: 'SAGE Journals：/doi/pdf/ 与 /doi/epdf/',
    },
    {
      id: 'oup',
      hosts: ['academic.oup.com'],
      controls: ['a[href*="/article-pdf/"]', 'a.pdf-link', 'a[href*="/journals/"]'],
      hrefs: ['a[href*="/article-pdf/"]'],
      note: 'Oxford Academic：真实链接形如 /journals/.../article-pdf/<id>/<file>.pdf',
    },
    {
      id: 'mdpi',
      hosts: ['mdpi.com'],
      controls: ['a.btn-pdf', 'a[href$="/pdf"]', 'a[href$=".pdf"]'],
      hrefs: ['a.btn-pdf', 'a[href$="/pdf"]'],
      note: 'MDPI：下载按钮 class="btn btn-pdf"，链接以 /pdf 结尾',
    },
    {
      id: 'nature',
      hosts: ['nature.com'],
      controls: [
        'a[data-track-action="download pdf"]',
        'a.c-pdf-download__link',
        'a[href$=".pdf"][href*="/articles/"]',
      ],
      hrefs: ['a[data-track-action="download pdf"]', 'a.c-pdf-download__link'],
      note: 'Nature：PDF 按钮带 data-track-action="download pdf"',
    },
    {
      id: 'science',
      hosts: ['science.org'],
      controls: ['a[href*="/doi/pdf/"]', 'a[href*="/doi/epdf/"]'],
      hrefs: ['a[href*="/doi/pdf/"]'],
      note: 'Science (AAAS)：/doi/pdf/ 官方入口',
    },
    {
      id: 'aps',
      hosts: ['journals.aps.org'],
      controls: ['a[href*="/pdf/"]', 'a[href$=".pdf"]'],
      hrefs: ['a[href*="/pdf/"]'],
      note: 'APS：PDF 链接形如 /pdf/10.1103/PhysRevLett.xxx',
    },
    {
      id: 'frontiers',
      hosts: ['frontiersin.org'],
      controls: ['a[href$="/pdf"]', 'a[href$=".pdf"]', 'a.download-pdf'],
      hrefs: ['a[href$="/pdf"]'],
      note: 'Frontiers：文章页 PDF 按钮链接以 /pdf 结尾',
    },
    {
      id: 'arxiv',
      hosts: ['arxiv.org', 'export.arxiv.org'],
      controls: ['a[href$="/pdf"]', 'a[href*="/pdf/"][href$=".pdf"]'],
      hrefs: ['a[href$="/pdf"]', 'a[href*="/pdf/"][href$=".pdf"]'],
      note: 'arXiv：abs 页的 “PDF” 是导航链接（打开阅读器），点击不一定产生下载事件；navOnly=true 时由 background 把真实 href 交给 downloads API。PDF 实际域名是 export.arxiv.org',
      navOnly: true,
    },
    {
      id: 'doi',
      hosts: ['doi.org', 'dx.doi.org'],
      controls: [],
      hrefs: [],
      note: 'doi.org 只做重定向提示：请在落地页（出版商页面）再点扩展，这里不点任何控件',
      redirectOnly: true,
    },
  ];

  /** 通用兜底：页面自己声明的 PDF 地址（只作 href，绝不点击） */
  const FALLBACK = {
    id: 'citation-pdf-url',
    metaSelector: 'meta[name="citation_pdf_url"]',
    note: '通用兜底：<meta name="citation_pdf_url"> 声明的 PDF 地址，仅在允许直接下载 href 时使用',
  };

  /**
   * citation_pdf_url 排除名单（m00066 #2）：
   * 这三家的 meta 是带签名 token 的直连端点，不是页面上的可点控件；
   * 命中时只当作“有下载入口”的弱信号展示，绝不使用该 URL。
   */
  const CITATION_PDF_EXCLUDED_HOSTS = ['sciencedirect.com', 'ieeexplore.ieee.org', 'onlinelibrary.wiley.com'];

  /**
   * 已知签名/一次性端点（m00066 #3）：即使开了“允许直接下载 href”，也必须硬拒。
   * 覆盖 pdfft、stamp.jsp、stampPDF/getPDF、download?xxx 等。
   */
  const SIGNATURE_ENDPOINT_RE = /\/pdfft(?:[/?#]|$)|(?:\/|\.)stamp\b|stamp\.jsp|getPDF|download\?/i;

  /** 该 host 的 citation_pdf_url 是否可用（不在排除名单里） */
  function citationPdfAllowedHost(host) {
    const h = String(host || '').toLowerCase();
    if (!h) return false;
    return !CITATION_PDF_EXCLUDED_HOSTS.some((p) => U.hostMatches(h, p));
  }

  /** URL 是否命中已知签名端点（用于直接下载前的最后一道闸） */
  function isSignatureEndpoint(url) {
    return SIGNATURE_ENDPOINT_RE.test(String(url || ''));
  }

  /** 按 host 找规则；找不到返回 null（页面仍可用兜底 meta） */
  function findSite(host) {
    const h = String(host || '').toLowerCase();
    if (!h) return null;
    for (let i = 0; i < SITES.length; i += 1) {
      const rule = SITES[i];
      if (U.hostMatchesAny(h, rule.hosts)) return rule;
    }
    return null;
  }

  /** 规则里所有真实选择器（点击用） */
  function selectorsOf(rule) {
    if (!rule || !Array.isArray(rule.controls)) return [];
    return rule.controls.slice();
  }

  /** 规则里允许取 href 的选择器（仅在允许直接下载时用） */
  function hrefSelectorsOf(rule) {
    if (!rule || !Array.isArray(rule.hrefs)) return [];
    return rule.hrefs.slice();
  }

  LIT.rules = {
    SITES,
    FALLBACK,
    CITATION_PDF_EXCLUDED_HOSTS,
    findSite,
    selectorsOf,
    hrefSelectorsOf,
    citationPdfAllowedHost,
    isSignatureEndpoint,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = LIT.rules;
})(typeof globalThis !== 'undefined' ? globalThis : this);
