/**
 * content.js —— 页面内探针与点击器（classic script，注入到 ISOLATED world）
 *
 * 设计红线：
 *  - 绝不发任何网络请求（不 fetch、不 XHR、不 new Image）。
 *  - 只做两件事：读取页面特征（LIT_PROBE）、点击页面上真实存在的下载控件（LIT_CLICK）。
 *  - 不改页面样式，唯一例外是自己右下角的小 toast（inline style，3 秒后自删）。
 *
 * 消息协议：
 *   {type:'LIT_PROBE'} → {ok, host, url, doi, arxiv, title, isPdfDocument,
 *                         hasControl, controlLabel, controlHref, controlSelector,
 *                         citationPdfUrl, citationPdfUrlBlocked, weakPdfEntry,
 *                         siteId, redirectOnly, paywall, challenge, challengeDetail}
 *   {type:'LIT_CLICK'} → {clicked, href, target, selector, label, reason}
 */
(function () {
  'use strict';

  // Node 单测里 require 到本文件时不要炸（本文件只在浏览器页面里工作）
  const HAS_PAGE =
    typeof window !== 'undefined' &&
    typeof document !== 'undefined' &&
    typeof chrome !== 'undefined' &&
    chrome.runtime &&
    typeof chrome.runtime.onMessage === 'object' &&
    typeof chrome.runtime.onMessage.addListener === 'function';
  if (!HAS_PAGE) {
    if (typeof module !== 'undefined' && module.exports) module.exports = { notInjectable: true };
    return;
  }

  // 同一个文档只装一次（background 每次动作都会重新 executeScript）
  if (window.__LIT_CONTENT_INSTALLED__) return;
  window.__LIT_CONTENT_INSTALLED__ = true;

  // util / rules 由 background 的 executeScript 先注入；若单独注入则降级用本地兜底
  const U = (typeof globalThis !== 'undefined' && globalThis.LIT && globalThis.LIT.util) || null;
  const R = (typeof globalThis !== 'undefined' && globalThis.LIT && globalThis.LIT.rules) || null;

  /** 验证页 / 被拦页特征（思路沿用旧脚本，但只用于“识别并熔断”，绝不重试） */
  const CHALLENGE_RE = new RegExp(
    [
      'captcha', 'recaptcha', 'hcaptcha', 'turnstile',
      'cf-browser-verification', 'cf[_-]chl', 'challenge[-_ ]?platform',
      'are you a (human|robot)', 'verify (you are|that you.?re)',
      'checking your browser', 'just a moment', 'attention required',
      'enable javascript and cookies', 'access denied', 'blocked by',
      '人机验证', '请完成(安全)?验证', '验证您?是?人类', '访问验证', '安全验证', '请求验证', '点击.*验证',
    ].join('|'),
    'i',
  );

  const BLOCK_RE = new RegExp(
    [
      'sorry,?\\s*you have been blocked', 'you have been blocked',
      'has been blocked by the owner', 'access to this site has been denied',
      'your request has been blocked', 'the owner of this website has banned',
      'ray id\\s*[:#]', 'cf-chl-error', 'error code (1020|1009|1015)',
      'ddos[ -]?protection by cloudflare',
    ].join('|'),
    'i',
  );

  /** 付费墙 / 无权限文案 */
  const NOACCESS_RE = new RegExp(
    [
      'purchase (this )?(article|pdf|chapter)', 'buy (this )?(article|pdf)',
      'rent (this )?article', 'subscribe to (read|view)', 'sign in to (buy|purchase)',
      'you (do not|don.?t) have access',
      'your institution (does not|doesn.?t) (have|provide)',
      'not subscribed', '购买', '订阅以', '无访问权限', '需单独购买',
    ].join('|'),
    'i',
  );

  const CHALLENGE_DOM_SELECTORS = [
    '#challenge-form',
    '#cf-challenge-running',
    '.cf-browser-verification',
    '#cf-wrapper',
    'iframe[src*="challenges.cloudflare.com"]',
    'iframe[src*="recaptcha"]',
    'iframe[src*="hcaptcha"]',
  ];

  // ─── 页面特征读取 ────────────────────────────────────────────

  function textOf(el) {
    if (!el) return '';
    const t = String(el.textContent || '').replace(/\s+/g, ' ').trim();
    return t || String(el.getAttribute('aria-label') || '').trim() || String(el.getAttribute('title') || '').trim();
  }

  function visible(el) {
    if (!el || !el.isConnected) return false;
    if (el.getClientRects().length === 0) return false;
    const cs = window.getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && cs.opacity !== '0';
  }

  function metaContent(names) {
    for (let i = 0; i < names.length; i += 1) {
      const el = document.querySelector('meta[name="' + names[i] + '"], meta[property="' + names[i] + '"]');
      const v = el && el.getAttribute('content');
      if (v && String(v).trim()) return String(v).trim();
    }
    return '';
  }

  function isPdfDocument() {
    if (document.contentType === 'application/pdf') return true;
    if (document.querySelector('embed[type="application/pdf"], iframe[src$=".pdf"]')) return true;
    return false;
  }

  function detectArxiv() {
    const meta = metaContent(['citation_arxiv_id', 'arxiv_id']);
    if (meta) return meta.replace(/^arxiv:\s*/i, '').replace(/v\d+$/i, '').trim();
    if (/(^|\.)arxiv\.org$/i.test(location.hostname)) {
      const m = location.pathname.match(/\/(?:abs|pdf)\/([a-z\-]+\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?/i);
      if (m) return m[1].replace(/v\d+$/i, '');
    }
    return '';
  }

  /** DOI 提取顺序沿用旧脚本（只读页面，不请求任何接口） */
  function detectDoi() {
    const norm = U ? U.normalizeDoi : (s) => String(s || '').trim();
    const metas = [
      'citation_doi', 'dc.identifier', 'DC.Identifier', 'dc.identifier.doi',
      'prism.doi', 'dc.doiidentifier', 'doi',
    ];
    for (let i = 0; i < metas.length; i += 1) {
      const nodes = document.querySelectorAll(
        'meta[name="' + metas[i] + '"], meta[property="' + metas[i] + '"]',
      );
      for (let j = 0; j < nodes.length; j += 1) {
        const v = nodes[j].getAttribute('content') || '';
        const d = norm(v);
        if (d) return d;
      }
    }
    // 路径: /doi/(full|pdf|epdf|abs)/10.xxxx（先于整条 URL，避免把 ?query 带进 DOI）
    const m = location.pathname.match(/\/doi\/(?:full|pdf|epdf|abs|fullHtml|pdfdirect)\/(10\.\d{4,9}\/[^/?#]+)/i);
    if (m) {
      const d = norm(m[1]);
      if (d) return d;
    }
    // URL 里带 10.xxxx/yyy（doi.org 直链，或站内 /doi/10.xxxx 之类）
    // 注意：这里只能摘出真正的 DOI，绝不能把整条 URL 当 DOI 返回，
    // 否则“同 DOI 180 天不重复”和按 DOI 查库都会失效。
    const inUrl = String(location.href).match(/(10\.\d{4,9}\/[^\s"'<>?#&]+)/);
    if (inUrl) {
      const d = norm(inUrl[1]);
      if (d) return d;
    }
    // 页面里出现的 "doi":"10.xxxx"（只看正文片段，避免把整页 HTML 拷成字符串）
    const html = String(document.body ? document.body.innerHTML : '').slice(0, 500000);
    const mm = html.match(/["']doi["']\s*:\s*["'](10\.\d{4,9}\/[^"']+)["']/i);
    if (mm) {
      const d = norm(mm[1]);
      if (d) return d;
    }
    // 兜底：页面上指向 doi.org 的链接
    const link = document.querySelector('a[href*="doi.org/10."]');
    if (link) {
      const d = norm(link.getAttribute('href') || '');
      if (d) return d;
    }
    return '';
  }

  function findRule() {
    if (!R) return null;
    return R.findSite(location.hostname);
  }

  /**
   * 未知站点的兜底：只认页面自己声明“这就是 PDF 文件”的入口。
   * 宁可漏掉（让用户手点），也不能误点付费墙 CTA 或别的链接。
   */
  const GENERIC_CONTROLS = [
    'a[download][href$=".pdf" i]',
    'a[href$=".pdf" i]',
    'a[download][href]',
  ];
  const GENERIC_TEXT_RE = /(pdf|download|下载|全文|full[ -]?text|accepted manuscript|open access)/i;

  function locateGeneric(strictOnly) {
    const list = strictOnly ? GENERIC_CONTROLS.slice(0, 1) : GENERIC_CONTROLS;
    for (let i = 0; i < list.length; i += 1) {
      const sel = list[i];
      let nodes;
      try {
        nodes = document.querySelectorAll(sel);
      } catch (e) {
        continue;
      }
      for (let j = 0; j < nodes.length && j < 40; j += 1) {
        const el = nodes[j];
        if (!visible(el)) continue;
        const href = String(el.getAttribute('href') || '').trim();
        if (!href || /^(javascript:|#|mailto:|data:)/i.test(href)) continue;
        let abs = '';
        try {
          abs = new URL(href, location.href).href;
        } catch (e) {
          abs = '';
        }
        if (!/^https?:/i.test(abs)) continue;
        const declared = el.hasAttribute('download');
        const textHit = GENERIC_TEXT_RE.test(
          textOf(el) + ' ' + (el.getAttribute('title') || '') + ' ' + (el.getAttribute('aria-label') || ''),
        );
        if (!declared && !textHit) continue;
        return { el, selector: sel };
      }
    }
    return null;
  }

  /** 在规则选择器里找到第一个“真实存在且可见”的控件 */
  function locateControl(rule) {
    if (!rule || !Array.isArray(rule.controls)) return locateGeneric(false);
    for (let i = 0; i < rule.controls.length; i += 1) {
      const sel = rule.controls[i];
      let nodes;
      try {
        nodes = document.querySelectorAll(sel);
      } catch (e) {
        continue;
      }
      for (let j = 0; j < nodes.length; j += 1) {
        const el = nodes[j];
        if (!visible(el)) continue;
        if (el.closest('nav, header, footer') && !/pdf|download/i.test(textOf(el))) continue;
        return { el, selector: sel };
      }
    }
    // 规则失效（改版/AB 测试）时，只退到最硬的那一条兜底
    return locateGeneric(true);
  }

  /**
   * 读取 citation_pdf_url，并做两道安全闸（m00066 #2/#3）：
   *  1. ScienceDirect / IEEE / Wiley 的 meta 是带签名 token 的直连端点，禁止使用；
   *  2. 任何命中 pdfft / stamp / getPDF / download? 的 URL 也禁止使用。
   * 被拒时仍返回 blocked=true，供 UI 当作“页面上有下载入口”的弱信号展示。
   */
  function citationPdfInfo() {
    const v = metaContent(['citation_pdf_url']);
    if (!v) return { url: '', blocked: false, present: false };
    let abs = '';
    try {
      const u = new URL(v, location.href);
      if (/^https?:$/.test(u.protocol)) abs = u.href;
    } catch (e) {
      abs = '';
    }
    if (!abs) return { url: '', blocked: true, present: true };
    const hostOk = R ? R.citationPdfAllowedHost(location.hostname) : true;
    const sig = R ? R.isSignatureEndpoint(abs) : false;
    if (!hostOk || sig) return { url: '', blocked: true, present: true };
    return { url: abs, blocked: false, present: true };
  }

  function detectChallenge() {
    const title = document.title || '';
    if (CHALLENGE_RE.test(title) || BLOCK_RE.test(title)) {
      return { detected: true, detail: '页面标题命中验证/拦截特征：' + title.slice(0, 80) };
    }
    for (let i = 0; i < CHALLENGE_DOM_SELECTORS.length; i += 1) {
      if (document.querySelector(CHALLENGE_DOM_SELECTORS[i])) {
        return { detected: true, detail: '页面出现验证组件：' + CHALLENGE_DOM_SELECTORS[i] };
      }
    }
    const body = String((document.body && document.body.innerText) || '').slice(0, 3000);
    if (BLOCK_RE.test(body)) return { detected: true, detail: '正文命中封禁文案（Cloudflare 拦截页）' };
    if (CHALLENGE_RE.test(body)) return { detected: true, detail: '正文命中人机验证文案' };
    return { detected: false, detail: '' };
  }

  function detectPaywall(rule) {
    if (rule && rule.id === 'arxiv') return false;
    const body = String((document.body && document.body.innerText) || '').slice(0, 4000);
    return NOACCESS_RE.test(body);
  }

  function probe() {
    const rule = findRule();
    const control = locateControl(rule);
    const ch = detectChallenge();
    const citation = citationPdfInfo();
    const lo = U ? U : null;
    return {
      ok: true,
      host: location.hostname,
      url: lo ? lo.sanitizeUrl(location.href) : location.href,
      doi: detectDoi(),
      arxiv: detectArxiv(),
      title: String(document.title || '').slice(0, 300),
      isPdfDocument: isPdfDocument(),
      hasControl: !!control,
      controlLabel: control ? textOf(control.el).slice(0, 60) : '',
      controlHref: control ? String(control.el.getAttribute('href') || '') : '',
      controlSelector: control ? control.selector : '',
      citationPdfUrl: citation.url,
      citationPdfUrlBlocked: citation.blocked,
      weakPdfEntry: citation.present || !!control,
      siteId: rule ? rule.id : '',
      redirectOnly: !!(rule && rule.redirectOnly),
      paywall: detectPaywall(rule),
      challenge: ch.detected,
      challengeDetail: ch.detail,
    };
  }

  // ─── 点击 ────────────────────────────────────────────────────

  function click() {
    const rule = findRule();
    if (rule && rule.redirectOnly) {
      return { clicked: false, href: location.href, target: null, selector: '', label: '', reason: 'doi.org 只是跳转页，请到出版商落地页再点扩展' };
    }
    const found = locateControl(rule);
    if (!found) {
      return { clicked: false, href: '', target: null, selector: '', label: '', reason: '页面上没有可点的官方下载按钮' };
    }
    const el = found.el;
    const href = String(el.getAttribute('href') || '');
    const target = el.getAttribute('target');
    const label = textOf(el).slice(0, 60);
    try {
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
    } catch (e) {
      /* 滚动失败不影响点击 */
    }
    try {
      el.click();
    } catch (e) {
      return { clicked: false, href, target, selector: found.selector, label, reason: '点击控件时出错：' + String((e && e.message) || e) };
    }
    toast('已点击页面上的下载按钮：' + (label || 'PDF'));
    return { clicked: true, href, target, selector: found.selector, label, reason: '' };
  }

  // ─── 自己的小 toast（唯一允许的页面视觉改动）───────────────────

  let toastTimer = 0;

  function toast(msg) {
    try {
      let box = document.getElementById('__lit_toast__');
      if (!box) {
        box = document.createElement('div');
        box.id = '__lit_toast__';
        box.style.cssText = [
          'position:fixed', 'right:16px', 'bottom:16px', 'z-index:2147483647',
          'max-width:320px', 'padding:10px 14px', 'border-radius:8px',
          'background:rgba(24,28,38,.94)', 'color:#fff', 'font:13px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif',
          'box-shadow:0 6px 24px rgba(0,0,0,.28)', 'pointer-events:none',
          'transition:opacity .2s ease', 'opacity:0',
        ].join(';');
        (document.body || document.documentElement).appendChild(box);
      }
      box.textContent = msg;
      box.style.opacity = '1';
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        box.style.opacity = '0';
        setTimeout(() => {
          if (box && box.parentNode) box.parentNode.removeChild(box);
        }, 220);
      }, 2600);
    } catch (e) {
      /* 页面可能禁止插入 DOM，忽略即可 */
    }
  }

  // ─── 消息入口 ────────────────────────────────────────────────

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    const type = msg && msg.type;
    if (type === 'LIT_PROBE') {
      let res;
      try {
        res = probe();
      } catch (e) {
        res = { ok: false, error: String((e && e.message) || e), host: location.hostname };
      }
      sendResponse(res);
      return false;
    }
    if (type === 'LIT_CLICK') {
      let res;
      try {
        res = click();
      } catch (e) {
        res = { clicked: false, href: '', target: null, selector: '', label: '', reason: '点击流程异常：' + String((e && e.message) || e) };
      }
      sendResponse(res);
      return false;
    }
    return false;
  });
})();
