'use strict';

/**
 * rules.test.cjs —— 站点规则表单测
 *
 * 覆盖 DESIGN §6：
 *  - 19 个站点全部存在，结构合法；
 *  - hosts 后缀匹配（www.sciencedirect.com 命中，evil-sciencedirect.com 不命中）；
 *  - 规则里只有选择器，没有按文章 ID 拼接的 URL（IEEE stamp.jsp?arnumber= 已删除）；
 *  - citation_pdf_url 排除名单与签名端点黑名单；
 *  - doi.org 的 redirectOnly、arXiv 的 export.arxiv.org。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const U = require('../src/lib/util.js');
require('../src/lib/rules.js');
const R = require('../src/lib/rules.js');

const REQUIRED_HOSTS = [
  'cambridge.org',
  'link.springer.com',
  'springer.com',
  'springeropen.com',
  'sciencedirect.com',
  'onlinelibrary.wiley.com',
  'ieeexplore.ieee.org',
  'dl.acm.org',
  'tandfonline.com',
  'taylorfrancis.com',
  'journals.sagepub.com',
  'academic.oup.com',
  'mdpi.com',
  'nature.com',
  'science.org',
  'journals.aps.org',
  'frontiersin.org',
  'arxiv.org',
  'doi.org',
];

// ─── 结构 ─────────────────────────────────────────────────────

test('规则表恰好 19 条，id 唯一', () => {
  assert.equal(R.SITES.length, 19);
  const ids = new Set(R.SITES.map((r) => r.id));
  assert.equal(ids.size, 19);
  for (const id of ids) assert.ok(id && typeof id === 'string');
});

test('每条规则结构合法（hosts/controls/hrefs/note）', () => {
  for (const rule of R.SITES) {
    assert.ok(Array.isArray(rule.hosts) && rule.hosts.length > 0, rule.id + ' 缺少 hosts');
    assert.ok(Array.isArray(rule.controls), rule.id + ' 缺少 controls 数组');
    assert.ok(Array.isArray(rule.hrefs), rule.id + ' 缺少 hrefs 数组');
    assert.equal(typeof rule.note, 'string');
    assert.ok(rule.note.length > 0, rule.id + ' 缺少中文备注');
    for (const s of rule.controls.concat(rule.hrefs)) {
      assert.equal(typeof s, 'string');
      assert.ok(s.trim().length > 0, rule.id + ' 有空选择器');
    }
  }
});

test('19 个必覆盖站点都能 findSite 命中', () => {
  for (const host of REQUIRED_HOSTS) {
    const rule = R.findSite(host);
    assert.ok(rule, '没有覆盖 ' + host);
  }
  // 子域也命中
  assert.equal(R.findSite('www.sciencedirect.com').id, 'sciencedirect');
  assert.equal(R.findSite('link.springer.com').id, 'springer-link');
  assert.equal(R.findSite('export.arxiv.org').id, 'arxiv');
  assert.equal(R.findSite('dx.doi.org').id, 'doi');
});

test('findSite 大小写不敏感、未知站点返回 null', () => {
  assert.equal(R.findSite('WWW.SCIENCEDIRECT.COM').id, 'sciencedirect');
  assert.equal(R.findSite('example.org'), null);
  assert.equal(R.findSite(''), null);
});

// ─── 禁拼接（R2）────────────────────────────────────────────

test('规则里没有任何按文章 ID 拼接的 URL（IEEE stamp.jsp?arnumber 已删除）', () => {
  for (const rule of R.SITES) {
    for (const s of rule.controls.concat(rule.hrefs)) {
      assert.ok(!/arnumber=/i.test(s), rule.id + ' 残留 arnumber 拼接：' + s);
      assert.ok(!/https?:\/\//i.test(s), rule.id + ' 出现完整 URL：' + s);
      assert.ok(!/stamp\.jsp\?/i.test(s), rule.id + ' 出现带参数的 stamp.jsp：' + s);
    }
  }
});

test('IEEE 规则只保留页面真实存在的 stamp 链接选择器', () => {
  const ieee = R.findSite('ieeexplore.ieee.org');
  assert.ok(ieee.controls.some((s) => s.includes('/stamp/stamp.jsp')));
  assert.ok(ieee.controls.every((s) => s.startsWith('a[')));
});

// ─── 特殊规则 ─────────────────────────────────────────────────

test('doi.org 是 redirectOnly：不点击、不下载', () => {
  const rule = R.findSite('doi.org');
  assert.equal(rule.redirectOnly, true);
  assert.equal(rule.controls.length, 0);
  assert.equal(rule.hrefs.length, 0);
  assert.equal(R.findSite('dx.doi.org').redirectOnly, true);
  for (const other of R.SITES) {
    if (other.id !== 'doi') assert.notEqual(other.redirectOnly, true);
  }
});

test('arXiv 规则覆盖 export.arxiv.org 且标了 navOnly', () => {
  const rule = R.findSite('arxiv.org');
  assert.equal(rule.id, 'arxiv');
  assert.equal(rule.navOnly, true);
  assert.ok(rule.hosts.includes('export.arxiv.org'));
});

test('citation_pdf_url 兜底存在，只作 href 不作点击', () => {
  assert.equal(R.FALLBACK.metaSelector, 'meta[name="citation_pdf_url"]');
  assert.equal(R.FALLBACK.id, 'citation-pdf-url');
});

// ─── host 匹配安全（evil- 前缀）──────────────────────────────

test('hostMatches：子域命中，evil- 前缀不命中', () => {
  assert.equal(U.hostMatches('www.sciencedirect.com', 'sciencedirect.com'), true);
  assert.equal(U.hostMatches('sciencedirect.com', 'sciencedirect.com'), true);
  assert.equal(U.hostMatches('evil-sciencedirect.com', 'sciencedirect.com'), false);
  assert.equal(U.hostMatches('sciencedirect.com.evil.org', 'sciencedirect.com'), false);
  assert.equal(U.hostMatches('notsciencedirect.com', 'sciencedirect.com'), false);
  assert.equal(U.hostMatches('WWW.ScienceDirect.COM', 'sciencedirect.com'), true);
  assert.equal(U.hostMatches('', 'sciencedirect.com'), false);
});

test('evil-sciencedirect.com 不会命中任何规则', () => {
  assert.equal(R.findSite('evil-sciencedirect.com'), null);
  assert.equal(U.hostMatchesAny('evil-sciencedirect.com', ['sciencedirect.com']), false);
});

// ─── citation_pdf_url 排除名单（m00066 #2）────────────────────

test('签名直连端点三站被排除，其余站点允许', () => {
  for (const host of ['sciencedirect.com', 'www.sciencedirect.com', 'ieeexplore.ieee.org', 'onlinelibrary.wiley.com']) {
    assert.equal(R.citationPdfAllowedHost(host), false, host + ' 不应允许 citation_pdf_url');
  }
  for (const host of ['link.springer.com', 'nature.com', 'arxiv.org', 'example.org']) {
    assert.equal(R.citationPdfAllowedHost(host), true, host + ' 应允许 citation_pdf_url');
  }
  assert.equal(R.citationPdfAllowedHost(''), false);
});

// ─── 签名端点黑名单（m00066 #3）──────────────────────────────

test('isSignatureEndpoint 拦住 pdfft / stamp / getPDF / download?', () => {
  const bad = [
    'https://www.sciencedirect.com/science/article/pii/S0000000000/pdfft?isDTMRedir=true&download=true',
    'https://ieeexplore.ieee.org/stamp/stamp.jsp?tp=&arnumber=123456',
    'https://ieeexplore.ieee.org/stampPDF/getPDF.jsp?tp=&arnumber=123',
    'https://example.org/article/download?doi=10.1000%2Fxyz',
    'https://example.org/paper/stamp',
  ];
  for (const u of bad) assert.equal(R.isSignatureEndpoint(u), true, u + ' 应被拦截');
  const good = [
    'https://link.springer.com/content/pdf/10.1007/s001.pdf',
    'https://arxiv.org/pdf/2410.01234',
    'https://www.mdpi.com/1234-5678/12/3/456/pdf',
    'https://example.org/files/paper.pdf',
  ];
  for (const u of good) assert.equal(R.isSignatureEndpoint(u), false, u + ' 不应被拦截');
  assert.equal(R.isSignatureEndpoint(''), false);
});

// ─── 选择器拷贝 ───────────────────────────────────────────────

test('selectorsOf / hrefSelectorsOf 返回拷贝，改返回值不影响规则', () => {
  const rule = R.findSite('nature.com');
  const controls = R.selectorsOf(rule);
  const hrefs = R.hrefSelectorsOf(rule);
  assert.ok(controls.length > 0);
  assert.ok(hrefs.length > 0);
  controls.push('a[href*="evil"]');
  assert.ok(!rule.controls.includes('a[href*="evil"]'));
  assert.deepEqual(R.selectorsOf(rule), rule.controls);
});
