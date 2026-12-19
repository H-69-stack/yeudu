// ==UserScript==
// @name         文献库补档助手（安全版）
// @namespace    lit-local-uploader
// @version      2.0.11
// @description  手动触发：点油猴图标 → 「抓取本篇 PDF」才会动作。脚本只替你去点页面上真实存在的下载按钮，由浏览器原生下载，再把落到下载文件夹的那份收进本地库（可选入库后删副本）。自己不请求出版商的 PDF 地址、不重试；只有页面明确写了下载额度/频率才冷却该站 24 小时，验证页/403 只停这一次。
// @author       lit
// @updateURL    http://127.0.0.1:7317/lit-uploader.user.js
// @downloadURL  http://127.0.0.1:7317/lit-uploader.user.js
// @match        *://*.cambridge.org/*
// @match        *://link.springer.com/*
// @match        *://www.springer.com/*
// @match        *://*.springeropen.com/*
// @match        *://www.sciencedirect.com/*
// @match        *://onlinelibrary.wiley.com/*
// @match        *://ieeexplore.ieee.org/*
// @match        *://dl.acm.org/*
// @match        *://www.tandfonline.com/*
// @match        *://www.taylorfrancis.com/*
// @match        *://journals.sagepub.com/*
// @match        *://academic.oup.com/*
// @match        *://www.mdpi.com/*
// @match        *://www.nature.com/*
// @match        *://www.science.org/*
// @match        *://journals.aps.org/*
// @match        *://www.frontiersin.org/*
// @match        *://arxiv.org/*
// @match        *://export.arxiv.org/*
// @match        *://*.ingegneriasismica.com/*
// @match        *://*.doi.org/*
// @match        *://127.0.0.1:7317/*
// @match        *://localhost:7317/*
// @connect      127.0.0.1
// @connect      localhost
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_addStyle
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  // ═══════════════════════════════════════════════════════════════
  // 配置
  //
  // 这里的数字是「硬上限」。协议要求只能调低，不能调高：
  // 调高会把你重新放回「比真人更规律、更频繁」的行为模式里，
  // 而这正是上一个版本被封的原因（见 SAFETY.md 的向量表）。
  // ═══════════════════════════════════════════════════════════════
  const API = 'http://127.0.0.1:7317/api';   // 本地文献库（唯一允许访问的网络目标）
  const VERSION = '2.0.11';
  const DEBUG = false;

  const MAX_DAILY = 20;            // 全局每日最多补档篇数
  const MAX_HOURLY = 6;            // 全局每时最多补档篇数
  const MAX_DOMAIN_DAILY = 8;      // 同一站点每日最多补档篇数
  // 间隔只用来挡「手滑连点」：这套脚本本来就要你点一次菜单才动作，人自己点的那一下
  // 不该坐 45/120 秒的冷板凳（2026-11 用户反馈：手动抓取却被同站间隔拦住）。
  // 手动模式（默认）：全局 5 秒、同站 15 秒；严格模式（菜单可切）：45 秒 / 120 秒。
  const GAP_MANUAL_S = 5;
  const DGAP_MANUAL_S = 15;
  const GAP_STRICT_S = 45;
  const DGAP_STRICT_S = 120;
  const PACE_PROFILES = {
    manual: { label: '手动', gapMs: GAP_MANUAL_S * 1000, domainGapMs: DGAP_MANUAL_S * 1000 },
    strict: { label: '严格', gapMs: GAP_STRICT_S * 1000, domainGapMs: DGAP_STRICT_S * 1000 },
  };
  const COOLDOWN_MS = 24 * 3600 * 1000; // 被拦后该站点冷却时长
  const DEDUPE_MS = 180 * 24 * 3600 * 1000; // 同一 DOI 的处理记忆期
  const WAIT_DOWNLOAD_MS = 180 * 1000;  // 等文件落地的时长（没有下载中的迹象就按这个算）
  // 只要浏览器还在写（目录里存在 .crdownload），就把等待窗口往后顺延这么久。
  // 44 MB 的 arXiv PDF 在慢网下要十几分钟，按 3 分钟硬切会误报「没等到文件落地」。
  const WAIT_WHILE_DOWNLOADING_MS = 120 * 1000;
  const POLL_MS = 1500;            // 轮询本地服务的间隔（只打 127.0.0.1）
  const PENDING_TTL_MS = 30 * 60 * 1000; // 待接住的下载在多长时间内有效

  // ═══════════════════════════════════════════════════════════════
  // 页面特征（只读页面文本，不发任何请求）
  // ═══════════════════════════════════════════════════════════════
  const CHALLENGE_RE = /(captcha|recaptcha|hcaptcha|turnstile|cf-browser-verification|cf[_-]chl|challenge[-_ ]?platform|are you a (human|robot)|verify (you are|that you.?re)|checking your browser|just a moment|attention required|enable javascript and cookies|access denied|人机验证|请完成(安全)?验证|验证您?是?人类|访问验证|安全验证|请求验证|点击.*验证)/i;
  const BLOCK_RE = /(sorry,?\s*you have been blocked|you have been blocked|has been blocked by the owner|access to this site has been denied|your request has been blocked|the owner of this website has banned|ray id\s*[:#]|cf-chl-error|error code (1020|1009|1015)|ddos[ -]?protection by cloudflare|maximum number of downloads|exceeded the (allowed )?number of downloads|download (limit|quota) (has been )?(reached|exceeded)|too many downloads|下载(次数|额度).{0,6}(已|超过|用尽)|请稍后(再|重新)下载)/i;
  // 只有「页面自己写明额度/频率」这一条能触发站点冷却（429 也会落到这里）。
  // 验证页、403、机构代理拦截、登录页都不算 —— 那些是「这次没过」，不是「这站不让你下」。
  const RATELIMIT_RE = /(maximum number of downloads|exceeded the (allowed )?number of downloads|download (limit|quota) (has been )?(reached|exceeded)|too many downloads|too many requests|rate[ -]?limited|下载(次数|额度).{0,8}(已|超过|用尽|用完)|请稍后(再|重新)下载|访问(过于)?频繁)/i;

  const NOACCESS_RE = /(purchase (this )?(article|pdf|chapter)|buy (this )?(article|pdf)|rent (this )?article|subscribe to (read|view)|sign in to (buy|purchase)|you (do not|don'?t) have access|your institution (does not|doesn'?t) (have|provide)|not subscribed|购买|订阅以|无访问权限|需单独购买)/i;
  const REDIRECTORS = /(^|\.)doi\.org$/i;

  // ═══════════════════════════════════════════════════════════════
  // 站点规则：只允许「页面选择器」，绝不允许拼 URL
  //
  // 上个版本在 IEEE 分支用 `/document/(\d+)` 拼出 stamp.jsp?arnumber=…
  // —— 页面上根本不存在那个链接，请求一个「只有脚本才知道」的地址，
  // 是不需要任何模型就能定罪的证据。2.0 起彻底删除。
  // ═══════════════════════════════════════════════════════════════
  const SITE_RULES = [
    { host: /(^|\.)cambridge\.org$/i, sels: ['a[data-test="access-pdf"]', 'a[href*="/core/services/aop-cambridge-core/content/view/"]'] },
    { host: /(^|\.)sciencedirect\.com$/i, sels: ['a[href*="/pdfft"]', 'a.download-pdf-link', 'a[aria-label*="Download"][href*="/pii/"]'] },
    // IEEE Xplore（2026-11-08 实测）：stamp.jsp 只是 HTML 壳，真 PDF 由 getPDF / stampPDF 打开；
    // 浏览器存盘名取标题（An_xxx.pdf），名字里既没有 DOI 也没有 arnumber → 本地那套
    // 「必须带标识符」的比对永远对不上。兜底：交给服务端 /asset/from-downloads 的标题词规则认，
    // 见 awaitAndImport 的 !hit 分支与 runOnce 的 1.6 步。
    { host: /(^|\.)ieeexplore\.ieee\.org$/i, sels: ['a[href*="getPDF"]', 'a[href*="/stampPDF/"]', 'a[href*="/stamp/stamp.jsp"]'] },
    { host: /(^|\.)tandfonline\.com$/i, sels: ['a[href*="/doi/pdf/"]', 'a.showPdf'] },
    { host: /(^|\.)journals\.sagepub\.com$/i, sels: ['a[href*="/doi/pdf/"]', 'a[href*="/doi/epdf/"]'] },
    { host: /(^|\.)academic\.oup\.com$/i, sels: ['a[href*="/article-pdf/"]', 'a.pdf-link'] },
    { host: /(^|\.)dl\.acm\.org$/i, sels: ['a[href*="/doi/pdf/"]'] },
    { host: /(^|\.)onlinelibrary\.wiley\.com$/i, sels: ['a[href*="/doi/pdfdirect/"]', 'a[href*="/doi/pdf/"]', 'a.pdf-download'] },
    { host: /(^|\.)mdpi\.com$/i, sels: ['a[href*="/pdf"]', 'a[aria-label*="PDF"]'] },
    { host: /(^|\.)nature\.com$/i, sels: ['a[data-track-action="download pdf"]', 'a[href*=".pdf"]'] },
    { host: /(^|\.)science\.org$/i, sels: ['a[href*="/doi/pdf/"]', 'a[href*="/doi/epdf/"]'] },
    { host: /(^|\.)aps\.org$/i, sels: ['a[href*="/pdf/"]', 'a[href*=".pdf"]'] },
    { host: /(^|\.)frontiersin\.org$/i, sels: ['a[data-testid="download-pdf"]', 'a[href*=".pdf"]'] },
    { host: /(^|\.)arxiv\.org$/i, sels: ['a[href$=".pdf"]', 'a[href*="/pdf/"]', 'a.download-pdf'] },
    // ingegneriasismica.com：文章页中间那颗「View PDF」直接指向 PDF 本体
    // （/articles/2026/IS-S086.pdf），地址里没有 DOI；靠 downloadNameFor 补 DOI 前缀认篇。
    { host: /(^|\.)ingegneriasismica\.com$/i, sels: ['a[href*="/articles/"][href$=".pdf" i]', 'a[href$=".pdf" i]'] },
    { host: /(^|\.)springer(open)?\.com$/i, sels: ['a[data-track-action="download pdf"]', 'a[href*=".pdf"]'] },
  ];

  // 通用兜底：只认「声明了自己是 PDF 下载」的链接，不认任何按钮文字猜测
  const GENERIC_SELS = ['a[download][href$=".pdf" i]', 'a[href$=".pdf" i]', 'a[download][href]'];

  // ═══════════════════════════════════════════════════════════════
  // 小工具
  // ═══════════════════════════════════════════════════════════════
  const log = (...a) => { if (DEBUG) console.log('%c[lit]', 'color:#c00', ...a); };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const pad2 = (n) => String(n).padStart(2, '0');
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const truncate = (s, n) => (String(s).length > n ? String(s).slice(0, n) + '…' : String(s));
  const absUrl = (u) => { try { return new URL(u, location.href).toString(); } catch { return null; } };
  const isSameOrigin = (u) => { try { return new URL(u).origin === location.origin; } catch { return false; } };

  // 本地日期（不能用 toISOString：那是 UTC，北京时间早上 8 点才换日）
  function dayKey() { const d = new Date(); return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`; }
  function hourKey() { const d = new Date(); return `${dayKey()}${pad2(d.getHours())}`; }
  function fmtLeft(ms) {
    const s = Math.max(0, Math.ceil(ms / 1000));
    if (s < 90) return `${s} 秒`;
    if (s < 5400) return `${Math.ceil(s / 60)} 分钟`;
    return `${Math.floor(s / 3600)} 小时 ${Math.ceil((s % 3600) / 60)} 分钟`;
  }

  // ═══════════════════════════════════════════════════════════════
  // 本机服务通道
  //
  // 这是脚本唯一的出站通道，并且被硬性限制在 127.0.0.1 / localhost。
  // 任何试图让它请求出版商地址的改动都会在 localOnly() 里抛错。
  // ═══════════════════════════════════════════════════════════════
  function localOnly(url) {
    let u;
    try { u = new URL(url); } catch { throw new Error('内部错误：非法 URL'); }
    if (u.protocol !== 'http:') throw new Error(`拒绝非 http 目标：${u.protocol}`);
    if (!/^(127\.0\.0\.1|localhost)$/i.test(u.hostname)) throw new Error(`拒绝访问非本机地址：${u.hostname}`);
    return u.toString();
  }

  function gmr(opt) {
    const url = localOnly(opt.url);
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        timeout: 20000,
        ...opt,
        url,
        onload: resolve,
        onerror: () => reject(new Error('本地服务无响应（127.0.0.1:7317 没开？）')),
        ontimeout: () => reject(new Error('本地服务超时')),
      });
    });
  }

  function respJson(r) {
    if (r && r.response && typeof r.response === 'object') return r.response;
    try { return JSON.parse(r.responseText || '{}'); } catch { return {}; }
  }

  // ═══════════════════════════════════════════════════════════════
  // 状态与闸门
  // ═══════════════════════════════════════════════════════════════
  const STATE_KEY = 'lit-state-v2';

  function loadState() {
    let s = {};
    try { s = JSON.parse(GM_getValue(STATE_KEY, '{}')) || {}; } catch { s = {}; }
    if (typeof s !== 'object') s = {};
    s.cooldowns = s.cooldowns || {};
    s.hostDay = s.hostDay || {};
    s.hostLastTs = s.hostLastTs || {};
    return s;
  }
  function saveState(s) { try { GM_setValue(STATE_KEY, JSON.stringify(s)); } catch {} }

  function rollKeys(s) {
    const d = dayKey();
    const h = hourKey();
    if (s.dayKey !== d) { s.dayKey = d; s.dayCount = 0; s.hostDay = {}; }
    if (s.hourKey !== h) { s.hourKey = h; s.hourCount = 0; }
    return s;
  }

  /** 当前间隔档位（默认手动；只影响「连点太快」，不影响日/时/单站上限） */
  function pace() {
    const v = getSetting('pace', 'manual');
    return PACE_PROFILES[v] || PACE_PROFILES.manual;
  }

  /**
   * 唯一的动作闸门。任何一项不通过就什么都不做（连点击都不会发生）。
   * @returns {{ok:boolean, why?:string, kind?:string}}
   */
  function decide(s, { host, doi, now }) {
    rollKeys(s);
    if (Number(s.pausedUntil || 0) > now) {
      return { ok: false, kind: 'paused', why: `已手动暂停，${fmtLeft(s.pausedUntil - now)}后恢复` };
    }
    const cd = Number(s.cooldowns[host] || 0);
    if (cd > now) {
      return { ok: false, kind: 'cooldown', why: `${host} 上次被明确限流，${fmtLeft(cd - now)}内不再对它动作（菜单「解除本站冷却」可立刻解开）` };
    }
    if (doi) {
      const seen = Number(GM_getValue(`lit-doi-${doi}`, 0) || 0);
      if (seen && now - seen < DEDUPE_MS) {
        return { ok: false, kind: 'duplicate', why: `这篇 ${Math.floor((now - seen) / 86400000)} 天前处理过（180 天内不重复）` };
      }
    }
    if (Number(s.dayCount || 0) >= MAX_DAILY) return { ok: false, kind: 'cap', why: `今日已达上限 ${MAX_DAILY} 篇` };
    if (Number(s.hourCount || 0) >= MAX_HOURLY) return { ok: false, kind: 'cap', why: `本小时已达上限 ${MAX_HOURLY} 篇，${fmtLeft(3600000 - (now % 3600000))}后再说` };
    const hd = Number(s.hostDay[host] || 0);
    if (hd >= MAX_DOMAIN_DAILY) return { ok: false, kind: 'cap', why: `今天在 ${host} 已经补了 ${hd} 篇（单站上限 ${MAX_DOMAIN_DAILY}）` };
    const p = pace();
    const gap = now - Number(s.lastTs || 0);
    if (gap < p.gapMs) return { ok: false, kind: 'pace', why: `连点太快：${p.label}模式全局间隔 ${p.gapMs / 1000}s，还需 ${fmtLeft(p.gapMs - gap)}（菜单「间隔模式」可切）` };
    const dgap = now - Number(s.hostLastTs[host] || 0);
    if (dgap < p.domainGapMs) return { ok: false, kind: 'pace', why: `连点太快：${host} 同站间隔 ${p.label}模式 ${p.domainGapMs / 1000}s，还需 ${fmtLeft(p.domainGapMs - dgap)}（菜单「间隔模式」可切）` };
    return { ok: true };
  }

  function markOp(s, host, doi) {
    const now = Date.now();
    rollKeys(s);
    s.lastTs = now;
    s.dayCount = Number(s.dayCount || 0) + 1;
    s.hourCount = Number(s.hourCount || 0) + 1;
    s.hostDay[host] = Number(s.hostDay[host] || 0) + 1;
    s.hostLastTs[host] = now;
    saveState(s);
    if (doi) { try { GM_setValue(`lit-doi-${doi}`, now); } catch {} }
  }

  function addCooldown(host) {
    const s = loadState();
    s.cooldowns[host] = Date.now() + COOLDOWN_MS;
    saveState(s);
  }
  function cooldownList(s) {
    const now = Date.now();
    return Object.entries((s && s.cooldowns) || {})
      .filter(([, ts]) => Number(ts) > now)
      .map(([h, ts]) => `${h}（还剩 ${fmtLeft(ts - now)}）`)
      .join('、');
  }

  // ═══════════════════════════════════════════════════════════════
  // 标识符识别（沿用 1.2 的逻辑，这块本来就写得对）
  // ═══════════════════════════════════════════════════════════════
  function extractIdentifiers() {
    const metas = (n) => {
      const m = document.querySelector(`meta[name="${n}" i]`);
      if (m && m.content) return m.content;
      const l = document.querySelector(`link[rel="${n}" i]`);
      return (l && l.getAttribute('href')) || '';
    };
    let doi = metas('citation_doi') || metas('dc.doiidentifier') || metas('dc.identifier') || '';
    if (doi && !/^10\./.test(String(doi).trim())) {
      const m = String(doi).match(/10\.\d{4,9}\/\S+/);
      doi = m ? m[0] : '';
    }
    let arxiv = '';
    if (/(^|\.)arxiv\.org$/i.test(location.hostname)) {
      const m = location.pathname.match(/(?:abs|pdf)\/(\d{4}\.\d{4,5})/);
      if (m) arxiv = m[1];
    }
    if (!doi) {
      const m = location.href.match(/doi\.org\/(10\.\d{4,9}\/\S+)/);
      if (m) doi = decodeURIComponent(m[1]);
    }
    if (!doi) {
      const m = location.pathname.match(/\/doi\/(?:full|pdf|epdf|abs)?\/?(10\.\d{4,9}\/[^?#\s]+)/i);
      if (m) doi = decodeURIComponent(m[1]).replace(/\/+$/, '');
    }
    // SPA 兜底：IEEE 等站把元数据嵌在页面 JS 里
    if (!doi) {
      try {
        const m = document.documentElement.innerHTML.match(/"doi"\s*:\s*"(10\.\d{4,9}\/[^"]+)"/);
        if (m) doi = m[1];
      } catch {}
    }
    // Elsevier 的 PDF 存盘名是 1-s2.0-S1350630726000014-main.pdf，里面只有 PII 没有 DOI，
    // 所以另外留一个键，否则文件落地了也认不出是哪一篇。
    let pii = String(metas('citation_pii') || '').trim();
    if (!pii) {
      const m = location.pathname.match(/\/pii\/([A-Za-z0-9()\-]{10,})/);
      if (m) pii = m[1];
    }
    return { doi: String(doi || '').trim(), arxiv: String(arxiv || '').trim(), pii };
  }

  // ═══════════════════════════════════════════════════════════════
  // 页面上找「真实存在的下载控件」
  // ═══════════════════════════════════════════════════════════════
  function visible(el) {
    try {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;
      const st = getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity || 1) > 0.05;
    } catch { return false; }
  }

  function usable(el) {
    if (!el || !visible(el)) return false;
    const href = el.getAttribute && el.getAttribute('href');
    if (href && /^\s*(javascript:|#|mailto:|tel:|data:)/i.test(href)) return false;
    if (el.disabled) return false;
    return true;
  }

  function findControl() {
    const rule = SITE_RULES.find((r) => r.host.test(location.hostname));
    if (rule) {
      for (const sel of rule.sels) {
        let el = null;
        try { el = document.querySelector(sel); } catch { el = null; }
        if (usable(el)) return { el, sel, source: 'site' };
      }
      // 站点规则命中但选择器失效：只退到「明确声明是 PDF 的链接」，不猜按钮
      log('站点规则未命中选择器，退到通用兜底');
    }
    for (const sel of GENERIC_SELS) {
      let el = null;
      try { el = document.querySelector(sel); } catch { el = null; }
      if (usable(el)) return { el, sel, source: 'generic' };
    }
    return null;
  }

  // 这个链接是不是「PDF 本体」而不是「阅读器页面」
  // 注意 arXiv 的 PDF 地址是 /pdf/2401.03568，结尾没有 .pdf；旧判定只看后缀，
  // 于是老老实实点了链接 → 浏览器塞进内置阅读器 → 不落盘 → 白等到超时。
  function looksLikePdfUrl(abs) {
    return /\.pdf(\?|#|$)/i.test(abs) || /\/(pdf|epdf|pdfft|pdfdirect)\//i.test(abs);
  }

  // 从 URL 推一个像样的下载文件名。
  // 为什么必须给名字：download 属性写成空串时，Chrome/Edge 会用兜底名 "file.pdf"，
  // 用户下载夹里就会出现一堆分不清谁是谁的 file.pdf。
  //
  // 第二个参数是这篇的标识。有些站点的 PDF 地址里只有自家编号（IS-S086.pdf），
  // 落盘后文件名里一个 DOI 字符都没有，后面「按文件名认篇」就永远认不出。
  // 所以名气对不上时，把 DOI 尾段顶到文件名前面（is2026896__IS-S086.pdf），
  // 既保留原名的可读性，也让脚本和服务端都认得出这是哪一篇。
  function downloadNameFor(abs, id) {
    let base = '';
    try {
      const segs = new URL(abs).pathname.split('/').filter(Boolean);
      base = decodeURIComponent(segs[segs.length - 1] || '');
    } catch {
      return '';
    }
    if (!base) return '';
    // arXiv 的 /pdf/2401.03568 结尾没有扩展名 → 补 .pdf
    if (!/\.pdf$/i.test(base)) base = `${base}.pdf`;
    base = base.replace(/[\\/:*?"<>|]+/g, '_').trim();

    let name = base;
    const tag = id && (id.doi ? String(id.doi).split('/').pop() : String(id.arxiv || ''));
    if (tag) {
      const safe = tag.replace(/[^a-z0-9.]+/gi, '-').replace(/^-+|-+$/g, '');
      if (safe.length >= 5 && !nameMatchesKeys(name, idKeys(id))) name = `${safe}__${name}`;
    }
    return name.slice(0, 120);
  }

  /**
   * 这是不是出版商的「准备下载」中间页（不是 PDF 本体）。
   * Elsevier 的 /pdfft、/pdf? 返回的是一张 HTML 页（"Preparing your download"），
   * 靠页面自己的 JS 换出带签名的真 PDF 地址。对它加 download 属性 = 让浏览器去存那张
   * HTML → 下载夹里出现一个叫 pdfft.pdf、打开提示"文件已损坏"的假 PDF。
   */
  function isPreparingPage(abs) {
    const host = location.hostname;
    if (!/(^|\.)(sciencedirect\.com|linkinghub\.elsevier\.com|cell\.com|elsevier\.com)$/i.test(host)) return false;
    return /\/pdfft\b|\/pdf\/?(?:\?|$)|\/pdfdirect\//i.test(abs);
  }

  // 让「原页不跳走」：原页留着，监听才有意义
  function prepareClick(el, id) {
    const tag = el.tagName;
    if (tag !== 'A') return { forced: false };
    const href = el.getAttribute('href') || '';
    const abs = absUrl(href);
    if (!abs) return { forced: false };
    // 同源 PDF 本体：加上 download 属性，强制「下载」而不是「用阅读器打开」
    if (isSameOrigin(abs) && looksLikePdfUrl(abs) && !isPreparingPage(abs)) {
      const name = downloadNameFor(abs, id);
      try {
        if (name) el.setAttribute('download', name);
      } catch {}
      return { forced: true, abs, downloadName: name };
    }
    // 跨域或非 PDF 端点：开新标签，保住原页的监听
    try {
      if (!el.getAttribute('target')) el.setAttribute('target', '_blank');
      el.setAttribute('rel', 'noopener');
    } catch {}
    return { forced: false, abs };
  }

  // ═══════════════════════════════════════════════════════════════
  // 本地服务 API
  // ═══════════════════════════════════════════════════════════════
  async function apiLookup(id) {
    const ps = new URLSearchParams();
    if (id.doi) ps.set('doi', id.doi);
    if (id.arxiv) ps.set('arxiv', id.arxiv);
    const r = await gmr({ method: 'GET', url: `${API}/works/lookup?${ps}` });
    if (r.status !== 200) throw new Error(`查库失败 HTTP ${r.status}`);
    return respJson(r);
  }

  /** 列出下载目录里 since 之后出现的文件（只读，服务端只回绝对路径+大小+时间） */
  async function apiRecentDownloads(sinceMs, withPartial) {
    const tail = withPartial ? '&includePartial=1' : '';
    const r = await gmr({ method: 'GET', url: `${API}/downloads/recent?since=${Math.max(0, Math.floor(sinceMs))}&limit=50${tail}` });
    if (r.status !== 200) throw new Error(`查询下载目录失败 HTTP ${r.status}`);
    const d = respJson(r);
    return Array.isArray(d.files) ? d.files : [];
  }

  /** 把下载文件夹里那份文件交给本地服务入库（服务端会再校验路径/PDF/时效） */
  async function apiImportFromPath(workNo, filePath, sourceUrl, move) {
    const r = await gmr({
      method: 'POST',
      url: `${API}/works/${encodeURIComponent(workNo)}/asset/from-path`,
      data: JSON.stringify({ path: filePath, move: !!move, sourceUrl }),
      headers: { 'Content-Type': 'application/json' },
    });
    return { status: r.status, body: respJson(r) };
  }

  /**
   * 让服务端在下载夹里自己认这篇并入库（POST /asset/from-downloads）。
   * 给谁用：文件名里没有 DOI/arXiv 的那种。IEEE Xplore 存盘时按标题命名
   * （An_MLS-AK-MCS_Framework_for_…pdf），客户端那套「必须带标识符」的比对永远对不上，
   * 但服务端的标题词规则能认出来。它和列表页的「收下载夹」按钮是同一条逻辑：
   * 宁可认不出，也不认错（标题词要严格领先，并列只认同名副本）。
   */
  async function apiFromDownloads(workNo, { move, since } = {}) {
    const payload = { move: !!move };
    if (since) payload.since = since;
    const r = await gmr({
      method: 'POST',
      url: `${API}/works/${encodeURIComponent(workNo)}/asset/from-downloads`,
      data: JSON.stringify(payload),
      headers: { 'Content-Type': 'application/json' },
    });
    return { status: r.status, body: respJson(r) };
  }

  // ═══════════════════════════════════════════════════════════════
  // 待接住的下载（pending）
  //
  // 为什么存起来：点了下载之后，页面可能被导航走、也可能切到新标签，
  // 当前 JS 上下文随时会消失。把「我刚点了哪篇、点的瞬间目录里已有哪些文件」
  // 落到 GM 存储，下次进页面还能接着把文件收进库（不需要再点任何按钮）。
  // ═══════════════════════════════════════════════════════════════
  const PENDING_KEY = 'lit-pending-v2';

  function getPending() {
    try {
      const p = JSON.parse(GM_getValue(PENDING_KEY, 'null'));
      if (!p || !p.startedAt) return null;
      if (Date.now() - p.startedAt > PENDING_TTL_MS) { GM_deleteValue(PENDING_KEY); return null; }
      return p;
    } catch { return null; }
  }
  function setPending(p) { try { GM_setValue(PENDING_KEY, JSON.stringify(p)); } catch {} }
  function clearPending() { try { GM_deleteValue(PENDING_KEY); } catch {} }

  // ═══════════════════════════════════════════════════════════════
  // UI
  // ═══════════════════════════════════════════════════════════════
  GM_addStyle(`
    #lit-toast{position:fixed;right:16px;bottom:16px;z-index:2147483647;font:13px/1.5 system-ui,sans-serif;
      background:#111;color:#fff;padding:10px 14px;border-radius:8px;max-width:360px;white-space:pre-wrap;
      box-shadow:0 4px 16px rgba(0,0,0,.35);opacity:0;transition:opacity .25s;pointer-events:none}
    #lit-toast.ok{background:#0d6b3f}#lit-toast.warn{background:#8a6d00}#lit-toast.err{background:#8b2020}
    #lit-toast b{display:block;margin-bottom:2px}
  `);
  function toast(kind, title, body, ms = 5000) {
    let el = document.getElementById('lit-toast');
    if (!el) { el = document.createElement('div'); el.id = 'lit-toast'; document.documentElement.appendChild(el); }
    el.className = kind;
    el.innerHTML = `<b>${esc(title)}</b>${esc(body)}`;
    el.style.opacity = '1';
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.style.opacity = '0'; }, ms);
  }

  function bodyText() {
    try { return document.body ? document.body.innerText : ''; } catch { return ''; }
  }

  /**
   * 这页到底是不是「真文章页」。验证页/封锁页一定是短页（几行字），文章页有大段正文。
   * 用长度当判别线，才不会因为正文里恰好出现 access denied / challenge 就误判——
   * ScienceDirect、IEEE 这种站自带的 bot 管理脚本、隐藏 iframe 全是误报源。
   */
  function looksLikeRealContentText(text) {
    return String(text || '').length > 1500 && /(abstract|highlights|references|introduction|摘要|参考文献)/i.test(text);
  }
  function looksLikeRealContent() { return looksLikeRealContentText(bodyText()); }

  /**
   * 纯函数：综合标题、正文、有没有验证元素，给出页面信号。
   * 长文章页里的关键字一律当误报（只有页面明写额度/频率时才例外，那是真证据）。
   * @returns {{kind:'normal'|'challenge'|'block'|'ratelimit', hit:string|null, real:boolean}}
   */
  function pageSignal(title, text, hasChallengeEl) {
    const t = String(title || '') + '\n' + String(text || '');
    const real = looksLikeRealContentText(text);
    const rl = t.match(RATELIMIT_RE);
    if (rl) return { kind: 'ratelimit', hit: rl[0], real };
    const ch = t.match(CHALLENGE_RE);
    const bl = t.match(BLOCK_RE);
    if (!real && (hasChallengeEl || ch)) return { kind: 'challenge', hit: ch ? ch[0] : '验证元素', real };
    if (bl && !real) return { kind: 'block', hit: bl[0], real };
    return { kind: 'normal', hit: ch ? ch[0] : (bl ? bl[0] : null), real };
  }

  function pageSignalNow() {
    let el = false;
    try {
      el = !!document.querySelector('#cf-challenge-running, .cf-browser-verification, iframe[src*="challenge"], iframe[src*="captcha"]');
    } catch {}
    return pageSignal(document.title, bodyText(), el);
  }
  function pageLooksLikeChallenge() { return pageSignalNow().kind === 'challenge'; }
  function pageLooksLikeBlock() {
    const k = pageSignalNow().kind;
    return k === 'block' || k === 'ratelimit';
  }
  /** 命中的挑战/拦截关键词（诊断用；没命中返回 null，正常页也可能带"被忽略的误报"） */
  function challengeHit() { const s = pageSignalNow(); return s.kind === 'challenge' ? s.hit : null; }
  function blockHit() { const s = pageSignalNow(); return s.kind === 'block' ? s.hit : null; }
  /** 页面里明确写出来的「额度/频率」原文；有它才算这站被限流，才值得冷却 */
  function pageRateLimitEvidence() {
    const s = pageSignalNow();
    return s.kind === 'ratelimit' ? s.hit : null;
  }

  /**
   * 撞上「验证页 / 拦截页」时的统一处置（全脚本唯一会写冷却的地方）。
   *   页面明确写了额度/频率 → 冷却该站 24 小时，并在提示里给出页面原文；
   *   只是验证/被挡（Cloudflare、机构代理、403、登录页）→ 只停这一次，不冷却、不重试。
   * 菜单里随时可以「解除本站冷却」，不必等满 24 小时。
   * @returns {'blocked'|'interstitial'}
   */
  function handleInterstitial(host, quiet) {
    const ev = pageRateLimitEvidence();
    clearPending();
    if (ev) {
      addCooldown(host);
      if (!quiet) {
        toast('err', '站点明说超额度了，已冷却 24 小时',
          `${host} 页面原文「${truncate(ev, 50)}」。确认站点正常的话，菜单里「解除本站冷却」可以立刻解开。`, 14000);
      }
      return 'blocked';
    }
    if (!quiet) {
      toast('warn', '这次不动作：页面在验证/挡路',
        `${host} 弹出了验证或拦截页，但页面没写限流 → 不冷却站点、不重试。\n确认页面正常后刷新，再点一次「抓取本篇 PDF」。`, 12000);
    }
    return 'interstitial';
  }

  function hasPaywallHint() {
    try { return document.body ? NOACCESS_RE.test(document.body.innerText.slice(0, 6000)) : false; } catch { return false; }
  }

  // ═══════════════════════════════════════════════════════════════
  // 主流程（只能在菜单里被触发）
  // ═══════════════════════════════════════════════════════════════
  let busy = false;

  function sourceUrlOfPage() { return location.origin + location.pathname; }

  /** 从新落地的文件里挑一个最可能是这篇的：有标识符就只认名字里带标识符的，宁可等也不放错文件 */
  function pickCandidate(files, before, hint, keys) {
    const known = new Set(before || []);
    const fresh = files.filter((f) => !known.has(f.path));
    if (!fresh.length) return null;

    const keyList = (keys || []).filter(Boolean);
    if (keyList.length) {
      const matched = fresh.filter((f) => nameMatchesKeys(f.name, keyList));
      if (!matched.length) return null; // 有号但对不上：继续等，绝不把别的篇塞进这条记录
      if (matched.length === 1) return matched[0];
      return byHint(matched, hint);
    }

    if (fresh.length === 1) return fresh[0];
    return byHint(fresh, hint);
  }

  /** 多个候选时按标题词打分，再按落地时间取最新 */
  function byHint(list, hint) {
    const words = (hint || '').toLowerCase().match(/[a-z]{4,}/g) || [];
    const scored = list.map((f) => {
      const n = String(f.name || '').toLowerCase();
      let score = 0;
      for (const w of new Set(words)) if (n.includes(w)) score += 1;
      return { f, score };
    });
    scored.sort((a, b) => (b.score - a.score) || (b.f.mtimeMs - a.f.mtimeMs));
    return scored[0].f;
  }

  /** 下载夹里「这次新出现、且不是半截」的 PDF —— 交给服务端按标题认领的候选集 */
  function freshPdfFiles(files, before) {
    const known = new Set(before || []);
    return (files || []).filter((f) => !f.partial && !known.has(f.path) && /\.pdf$/i.test(f.name || ''));
  }

  /** 入库成功后的统一收尾：记账、清 pending、说清楚收的是哪份、副本删没删 */
  function finishImported(up, { pending, work, name, size, via }) {
    const b = up.body || {};
    markOp(loadState(), pending.host, pending.doi);
    clearPending();
    const deleteCopy = getSetting('deleteAfterImport', true);
    const kb = Math.round((b.fileSize || size || 0) / 1024);
    const same = up.status === 200 && b.sameContent;
    const tail = !deleteCopy
      ? '下载文件夹里保留了一份副本'
      : same
        ? '库内已有同一份内容，下载文件夹那份没动'
        : (b.moved ? '下载文件夹里的副本已删除' : `没删成，副本还在下载文件夹：${name || b.fileName || '?'}`);
    const level = deleteCopy && !b.moved && !same ? 'warn' : 'ok';
    const how = via ? `（${via}）` : '';
    toast(level, same ? `库内已有同样内容 · ${work.no}${how}` : `已入库 ${work.no}${how}`,
      `《${truncate(work.title, 34)}》 · ${kb} KB · ${b.pageCount || '?'} 页\n${tail}`, 8000);
    return 'ok';
  }

  /** 等文件落地 → 入库。全程只请求 127.0.0.1。 */
  async function awaitAndImport(pending, work, quiet) {
    let deadline = Date.now() + WAIT_DOWNLOAD_MS;
    let lastProgressAt = 0;
    const keys = pending.keys && pending.keys.length ? pending.keys : idKeys(pending);
    let sawUnmatched = [];
    let triedServerFor = '';
    const deleteCopy = getSetting('deleteAfterImport', true);
    if (!quiet) toast('ok', '已替你点下载', `浏览器开始下载，我在等文件落地（大文件会一直等到下完）…`, 4000);

    while (Date.now() < deadline) {
      await sleep(POLL_MS);
      if (pageLooksLikeBlock() || pageLooksLikeChallenge()) return handleInterstitial(pending.host, quiet);
      let files = [];
      try { files = await apiRecentDownloads(pending.clickTs - 2000, true); } catch (e) { log('轮询失败：', e.message); continue; }

      // 浏览器还在写：目录里有 .crdownload 就说明下载正在进行，不是失败。
      // 顺延等待窗口，并按已落盘体积给一次进度提示（不重复刷屏）。
      const partials = files.filter((f) => f.partial);
      if (partials.length) {
        deadline = Math.max(deadline, Date.now() + WAIT_WHILE_DOWNLOADING_MS);
        if (!quiet && Date.now() - lastProgressAt > 20000) {
          lastProgressAt = Date.now();
          const mb = partials.reduce((s, f) => s + (f.size || 0), 0) / 1048576;
          toast('ok', '还在下载…', `已写入 ${mb.toFixed(1)} MB，文件下完我会自动收进库，不用再点。`, 6000);
        }
        continue;
      }
      files = files.filter((f) => !f.partial);
      const hit = pickCandidate(files, pending.before, `${work.title || ''} ${pending.doi || ''}`, keys);
      if (!hit) {
        // 记下"下了但名字对不上"的文件，超时时好跟用户交代清楚
        const known = new Set(pending.before || []);
        if (keys.length) {
          sawUnmatched = files
            .filter((f) => !known.has(f.path) && !nameMatchesKeys(f.name, keys))
            .map((f) => f.name);
        }

        // 名字里没有 DOI/arXiv 的情况交给服务端按标题认领一次（候选集变了才再问，不空转）。
        // IEEE Xplore 就属于这种：存盘名是标题——An_MLS-AK-MCS_Framework_for_…pdf。
        const fresh = freshPdfFiles(files, pending.before);
        const sig = fresh.map((f) => f.path).join('|');
        if (fresh.length && sig !== triedServerFor) {
          triedServerFor = sig;
          try {
            const up2 = await apiFromDownloads(work.no, { move: deleteCopy, since: pending.clickTs - 2000 });
            if (up2.status === 200 || up2.status === 201) {
              const byTitle = (up2.body || {}).matchedBy === 'title';
              return finishImported(up2, {
                pending, work,
                name: up2.body.fileName || fresh[0].name,
                size: fresh[0].size,
                via: byTitle ? '按标题认领' : '',
              });
            }
            log('服务端没认出来：', (up2.body && up2.body.error && up2.body.error.message) || up2.status);
          } catch (e) {
            log('服务端认领失败：', e.message);
          }
        }
        continue;
      }

      // 文件可能还在写入：等一拍再看大小是否稳定
      const size1 = hit.size;
      await sleep(400);
      try {
        const again = await apiRecentDownloads(pending.clickTs - 2000);
        const same = again.find((f) => f.path === hit.path);
        if (same && same.size !== size1) continue;
      } catch {}

      const up = await apiImportFromPath(work.no, hit.path, pending.sourceUrl, deleteCopy);
      if (up.status === 201 || up.status === 200) {
        return finishImported(up, { pending, work, name: hit.name, size: hit.size });
      }
      const msg = (up.body && up.body.error && up.body.error.message) || `HTTP ${up.status}`;
      clearPending();
      toast('err', '下载到了，但入库失败', `${msg}\n文件还在下载文件夹：${hit.name}`, 12000);
      return 'failed';
    }

    // 超时：不重试。把待接住的记录留着，用户处理完再点一次菜单即可接住。
    if (sawUnmatched.length) {
      toast('warn', '下载到了，但我不敢入库',
        `下载文件夹里新出现了：${sawUnmatched.slice(0, 3).join('、')}\n` +
        `文件名里没有这篇的标识符（${keys.join(' / ')}），我没法确认它就是这一篇。\n` +
        '把别的篇塞进这条记录比空着更糟，所以停在这里。\n' +
        '要收它：把这个文件在网页上手动上传给这篇，或把文件名改成包含上面那个号再点一次菜单。', 18000);
      return 'mismatch';
    }
    toast('warn', '没等到文件落地',
      '浏览器多半是把 PDF 塞进内置阅读器打开了，没有真的存盘。\n' +
      '最省事的修法：Edge 设置 → Cookie 和网站权限 → PDF 文档 → 打开「始终下载 PDF 文件」，以后这类链接一开就直接存盘。\n' +
      '也可以：① 在阅读器里按 Ctrl+S；② 或手动点站点的下载按钮。\n' +
      '文件出现后，再点一次「抓取本篇 PDF」，我会直接接住它，不会再点任何按钮。', 16000);
    return 'timeout';
  }

  /**
   * 有些出版商的存盘名不是 DOI，而是「期刊-卷-文章号」：
   * DOI 10.3390/machines14060674（MDPI：期刊+卷2位+期2位+文章号）→ 存盘 machines-14-00674-v2.pdf。
   * 只拿 DOI 尾段去比，永远比不上，文件明明下了也认不出。这里按 MDPI 的编号规则反推一份别名。
   */
  function doiFileNameKeys(doi) {
    const m = String(doi || '').trim().match(/^10\.3390\/([a-z][a-z0-9]*?)(\d{7,})$/i);
    if (!m) return [];
    const journal = m[1].toLowerCase();
    const digits = m[2];
    if (digits.length < 7) return [];
    const vol = digits.slice(0, 2);
    const article = digits.slice(4);            // 前 2 位卷、再 2 位期，剩下的才是文章号
    if (!article) return [];
    const art5 = article.padStart(5, '0');      // 存盘名里文章号补到 5 位：674 → 00674
    return [`${journal}-${vol}-${art5}`, `${journal}${vol}${art5}`];
  }

  /**
   * 从识别结果里取出可比对的键：arXiv 号、DOI 全文、DOI 尾段（含斜杠的 DOI 只靠尾段才可能出现在文件名里）、
   * 出版商按「期刊-卷-文章号」命名的别名，以及 Elsevier 的 PII（真 PDF 存盘名里只有 PII：
   * 1-s2.0-S1350630726000014-main.pdf）。
   */
  function idKeys(id) {
    const keys = [];
    if (id && id.arxiv) keys.push(String(id.arxiv));
    if (id && id.doi) {
      keys.push(String(id.doi));
      const tail = String(id.doi).split('/').pop();
      if (tail && tail.length >= 6) keys.push(tail);
      keys.push(...doiFileNameKeys(id.doi));
    }
    if (id && id.pii) keys.push(String(id.pii));
    return keys.filter((k) => k && k.length >= 5);
  }

  /** 文件名里是否含有某个 DOI/arXiv 号：归一化成「只留字母数字」再比，避免点号/下划线/大小写差异 */
  function nameMatchesKeys(name, keys) {
    const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
    const n = norm(name);
    return keys.some((k) => {
      const nk = norm(k);
      return nk.length >= 5 && n.includes(nk);
    });
  }

  /**
   * 下载夹里是不是已经有这本文献了？
   * 只按 DOI / arXiv 号是否出现在文件名里判断（保守），且只看最近 6 小时——
   * 目的是「下过就别再下一遍」：重复点一次按钮 = 多一次 publisher 请求，还多一个副本。
   */
  async function findDownloadedCopy(id) {
    let files = [];
    try { files = await apiRecentDownloads(Date.now() - 6 * 3600 * 1000); } catch { return null; }
    if (!files.length) return null;
    const keys = idKeys(id);
    if (!keys.length) return null;
    return files.find((f) => !f.partial && nameMatchesKeys(f.name, keys)) || null;
  }

  async function runOnce() {
    if (busy) { toast('warn', '正在处理', '上一件还没结束，稍等。', 3000); return; }
    const host = location.hostname;

    if (REDIRECTORS.test(host)) {
      toast('warn', '这是 doi.org 跳转页', '等浏览器落到出版商页面后，再点「抓取本篇 PDF」。', 6000);
      return;
    }
    if (pageLooksLikeBlock() || pageLooksLikeChallenge()) { handleInterstitial(host, false); return; }

    const id = extractIdentifiers();
    if (!id.doi && !id.arxiv) {
      toast('warn', '没识别到 DOI / arXiv', '这个页面不像文献详情页，脚本不动作。', 6000);
      return;
    }

    busy = true;
    try {
      // 0) 先看看有没有「上次点了下载、但还没接住」的文件
      const pending = getPending();
      const look0 = await apiLookup(id).catch((e) => { throw new Error(`连不上本地服务：${e.message}`); });
      if (!look0.found) {
        toast('warn', '库里没有这条',
          `识别到 ${id.doi || id.arxiv}，但本地文献库里没有匹配条目。\n脚本只补库里已有的篇目，不会自行收集。`, 8000);
        return;
      }
      const work = look0.work;
      if (look0.asset && look0.asset.fileState === 'present') {
        toast('ok', `库内已有 PDF · ${work.no}`, `《${truncate(work.title, 34)}》不需要补档。`, 5000);
        return;
      }

      // 1) 续接上次的下载（不再点任何按钮，也不再发任何出版商请求）
      if (pending && (pending.workNo ? pending.workNo === work.no : true)) {
        const files = await apiRecentDownloads(pending.clickTs - 2000);
        const pendingKeys = pending.keys && pending.keys.length ? pending.keys : idKeys(id);
        if (pickCandidate(files, pending.before, `${work.title || ''}`, pendingKeys)) {
          log('接住上次的下载');
          await awaitAndImport(pending, work, true);
          return;
        }
        // 名字里没有 DOI/arXiv 的那种（IEEE 存盘名取标题）：让人工点出来的文件也能接住——
        // 把候选集交给服务端按标题认一次，认不出就照常往下走，不在这里干等。
        const fresh1 = freshPdfFiles(files, pending.before);
        if (fresh1.length) {
          const up1 = await apiFromDownloads(work.no, { move: getSetting('deleteAfterImport', true), since: pending.clickTs - 2000 })
            .catch((e) => { log('服务端认领失败：', e.message); return null; });
          if (up1 && (up1.status === 200 || up1.status === 201)) {
            log('接住上次的下载（按标题认领）');
            return finishImported(up1, {
              pending, work,
              name: up1.body.fileName || fresh1[0].name,
              size: fresh1[0].size,
              via: (up1.body || {}).matchedBy === 'title' ? '按标题认领' : '',
            });
          }
        }
        // 没落地 → 当作全新的流程，继续往下走
      }

      // 1.5) 下载夹里已经有这篇了？有就直接收进库——一次点击、一次 publisher 请求都不发。
      const already = await findDownloadedCopy(id);
      if (already) {
        const keepCopy = getSetting('deleteAfterImport', true);
        log('下载夹里已有这篇，直接入库', already.name);
        const up0 = await apiImportFromPath(work.no, already.path, sourceUrlOfPage(), keepCopy);
        if (up0.status === 201 || up0.status === 200) {
          return finishImported(up0, {
            pending: { host, doi: id.doi },
            work,
            name: already.name,
            size: already.size,
            via: '收的现成文件',
          });
        }
        const msg0 = (up0.body && up0.body.error && up0.body.error.message) || `HTTP ${up0.status}`;
        toast('warn', '下载夹里那份没能入库', `${msg0}\n接着走正常流程。`, 9000);
      }

      // 1.6) 名字对不上标识符（IEEE 存盘名就是标题）→ 请服务端照「收下载夹」的规则认一次。
      // 这条能省掉"再点一次下载"：文件其实早就在下载夹里，只是本地那套 must-match-DOI 认不出来。
      if (!already) {
        const upA = await apiFromDownloads(work.no, { move: getSetting('deleteAfterImport', true) })
          .catch((e) => { log('服务端认领失败：', e.message); return null; });
        if (upA && (upA.status === 200 || upA.status === 201)) {
          log('下载夹里认出了这篇', upA.body.fileName || '');
          return finishImported(upA, {
            pending: { host, doi: id.doi },
            work,
            name: upA.body.fileName || '',
            via: (upA.body || {}).matchedBy === 'title' ? '按标题认领' : '',
          });
        }
      }

      // 2) 闸门
      const state = loadState();
      const d = decide(state, { host, doi: id.doi, now: Date.now() });
      if (!d.ok) { toast('warn', '这次不动作', d.why, 8000); return; }

      // 3) 找页面上真实的下载控件
      const ctl = findControl();
      if (!ctl) {
        const paywall = hasPaywallHint();
        toast('warn', '页面上没有可点的下载按钮',
          (paywall ? '页面提示需要购买或机构无权限 → 这篇交给人工处理。\n'
                   : '这个站点没有识别到官方的 PDF 链接。\n') +
          '你可以手动点站点的下载按钮，文件落地后再点一次「抓取本篇 PDF」，我会直接接住它。', 12000);
        return;
      }

      // 4) 点之前先给下载目录拍个快照（这样只会认「这次新出现的」文件）
      let before = [];
      try { before = (await apiRecentDownloads(Date.now() - 3600 * 1000)).map((f) => f.path); }
      catch (e) { toast('err', '读不到下载目录', `${e.message}\n请确认本地服务在跑，且 config.local.json 的 download.browserDownloadDir 指向浏览器的下载目录。`, 10000); return; }

      const prep = prepareClick(ctl.el);
      const clickTs = Date.now();
      const pendingNew = {
        host, workNo: work.no, doi: id.doi || '', arxiv: id.arxiv || '',
        keys: idKeys(id),
        clickTs, before, sourceUrl: sourceUrlOfPage(),
        control: ctl.sel, forced: prep.forced,
      };
      setPending(pendingNew);

      try { ctl.el.click(); } catch (e) { clearPending(); throw new Error(`点击失败：${e.message}`); }
      log('已点击', ctl.sel, prep.forced ? '(同源 .pdf，已强制下载)' : '');

      // 5) 等落地 → 入库
      const r = await awaitAndImport(pendingNew, work, false);
      if (r === 'timeout') {
        // 保留 pending，用户下次点菜单能续接
      }
    } catch (e) {
      toast('err', '没成功', String((e && e.message) || e), 9000);
      log(e);
    } finally {
      busy = false;
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // 设置项（只存在本地 GM 存储）
  // ═══════════════════════════════════════════════════════════════
  function getSetting(k, dflt) {
    try { const v = GM_getValue(`lit-set-${k}`, null); return v === null ? dflt : v; } catch { return dflt; }
  }
  function toggleSetting(k, dflt) {
    const v = getSetting(k, dflt);
    try { GM_setValue(`lit-set-${k}`, !v); } catch {}
    return !v;
  }

  // ═══════════════════════════════════════════════════════════════
  // 菜单（唯一的触发入口）
  // ═══════════════════════════════════════════════════════════════
  GM_registerMenuCommand('▶ 抓取本篇 PDF（点这里才跑）', () => { runOnce(); });

  GM_registerMenuCommand('诊断本页', async () => {
    const id = extractIdentifiers();
    let look = '（没有标识符，未查询）';
    if (id.doi || id.arxiv) {
      try {
        const d = await apiLookup(id);
        look = d.found
          ? `命中 ${d.work.no}《${truncate(d.work.title, 24)}》 本地文件:${d.asset ? d.asset.fileState : '无'}`
          : '库里没有这条（脚本不动作）';
      } catch (e) { look = '查库失败：' + e.message; }
    }
    const ctl = findControl();
    const s = rollKeys(loadState());
    const d = decide(s, { host: location.hostname, doi: id.doi, now: Date.now() });
    const p = getPending();
    const rl = pageRateLimitEvidence();
    const sig = pageSignalNow();
    const pageSig = sig.kind === 'ratelimit' ? `明确限流「${truncate(sig.hit, 30)}」`
      : sig.kind === 'challenge' ? `验证页（命中「${truncate(sig.hit, 24)}」）`
      : sig.kind === 'block' ? `拦截页（命中「${truncate(sig.hit, 24)}」）`
      : sig.hit ? `正常（长文章页，忽略误报「${truncate(sig.hit, 20)}」）` : '正常';
    toast('warn', '诊断结果',
      `DOI: ${id.doi || '无'}\narXiv: ${id.arxiv || '无'}\n匹配: ${look}\n` +
      `下载控件: ${ctl ? ctl.sel + `（${ctl.source}）` : '未找到'}\n` +
      `页面信号: ${pageSig} · 正文 ${bodyText().length} 字\n` +
      `闸门: ${d.ok ? '可以通过' : d.why}\n` +
      `今日: ${s.dayCount || 0}/${MAX_DAILY} 篇 · 本小时: ${s.hourCount || 0}/${MAX_HOURLY}\n` +
      `冷却: ${cooldownList(s) || '无'}\n` +
      `待接住: ${p ? `有（${Math.round((Date.now() - p.clickTs) / 60000)} 分钟前点的下载）` : '无'}`, 18000);
  });

  GM_registerMenuCommand('暂停 24 小时 / 解除暂停', () => {
    const s = loadState();
    if (Number(s.pausedUntil || 0) > Date.now()) {
      s.pausedUntil = 0; saveState(s);
      toast('ok', '已恢复', '脚本可以继续用了。', 4000);
    } else {
      s.pausedUntil = Date.now() + COOLDOWN_MS; saveState(s);
      toast('ok', '已暂停', '24 小时内点菜单也不会动作。', 5000);
    }
  });

  GM_registerMenuCommand(`设置：入库后${getSetting('deleteAfterImport', true) ? '删除' : '保留'}下载文件夹副本（点一下切换）`, () => {
    const now = toggleSetting('deleteAfterImport', true);
    toast('ok', now ? '入库后删除副本' : '入库后保留副本',
      now ? '收进库成功后会调用本地服务把下载文件夹里那份删掉（服务端回报成功才算）。' : '下载文件夹里会留一份，需要时自己删。', 5000);
  });

  GM_registerMenuCommand('间隔模式：手动 / 严格（点一下切换）', () => {
    const next = getSetting('pace', 'manual') === 'manual' ? 'strict' : 'manual';
    try { GM_setValue('lit-set-pace', next); } catch {}
    const p = PACE_PROFILES[next];
    toast('ok', `间隔模式：${p.label}`,
      `全局 ${p.gapMs / 1000}s、同站 ${p.domainGapMs / 1000}s。\n日 20 / 时 6 / 单站 8 的上限不受影响；被站点明确限流时的 24h 冷却也不受影响。`, 7000);
  });

  GM_registerMenuCommand(`解除本站冷却（${location.hostname}）`, () => {
    const s = loadState();
    const until = Number(s.cooldowns[location.hostname] || 0);
    delete s.cooldowns[location.hostname];
    saveState(s);
    const alive = until > Date.now();
    toast(alive ? 'ok' : 'warn', alive ? '已解除本站冷却' : '本站本来没冷却',
      alive
        ? `${location.hostname} 现在可以再点「抓取本篇 PDF」了。`
        : `冷却中的站点：${cooldownList(s) || '无'}`, 7000);
  });

  GM_registerMenuCommand('解除全部站点冷却', () => {
    const s = loadState();
    const before = cooldownList(s);
    s.cooldowns = {};
    saveState(s);
    toast(before ? 'ok' : 'warn', before ? '已解除全部冷却' : '没有站点在冷却',
      before ? `刚解开：${before}` : '可以正常用了。', 7000);
  });

  GM_registerMenuCommand('查看今日用量 / 冷却状态', () => {
    const s = rollKeys(loadState());
    const p = pace();
    const body = `今日 ${s.dayCount || 0}/${MAX_DAILY} 篇 · 本小时 ${s.hourCount || 0}/${MAX_HOURLY}\n` +
      `间隔：${p.label}模式（全局 ${p.gapMs / 1000}s / 同站 ${p.domainGapMs / 1000}s）\n` +
      `暂停: ${Number(s.pausedUntil || 0) > Date.now() ? '是' : '否'}\n` +
      `冷却中的站点: ${cooldownList(s) || '无'}`;
    toast('ok', '用量', body, 12000);
  });

  // ═══════════════════════════════════════════════════════════════
  // 与本地系统网页集成：只上报「脚本已就绪」
  // ═══════════════════════════════════════════════════════════════
  function integrateSystemPage() {
    const onSystem = /^(127\.0\.0\.1|localhost)$/.test(location.hostname) && location.port === '7317';
    if (!onSystem) return;
    // Tampermonkey 沙箱里 window 是代理对象，网页脚本读到的是 unsafeWindow；
    // 两处都写一遍，系统页工具栏才看得到版本号。
    window.__litUploader = VERSION;
    // 被拦时想知道"到底命中了哪个词"，在 Console 里跑一次 __litWhy()
    const why = () => ({
      version: VERSION,
      title: document.title,
      chars: bodyText().length,
      realContent: looksLikeRealContent(),
      challengeHit: challengeHit(),
      blockHit: blockHit(),
      rateLimitEvidence: pageRateLimitEvidence(),
    });
    window.__litWhy = why;
    try {
      if (typeof unsafeWindow !== 'undefined' && unsafeWindow) {
        unsafeWindow.__litUploader = VERSION;
        unsafeWindow.__litWhy = why;
        unsafeWindow.dispatchEvent(new Event('lit-ready'));
      }
    } catch {}
    try { window.dispatchEvent(new Event('lit-ready')); } catch {}
  }

  // ═══════════════════════════════════════════════════════════════
  // 启动：不自动跑任何抓取
  //
  // 这里只做两件零请求的事：
  //  1) 系统页上报版本号
  //  2) 如果上次点完下载之后页面被拦了，把结果记成冷却（不重试、不绕过）
  // ═══════════════════════════════════════════════════════════════
  function checkPendingOutcome() {
    const p = getPending();
    if (!p) return;
    const host = location.hostname;
    if (p.host !== host) return;
    if (pageLooksLikeBlock() || pageLooksLikeChallenge()) handleInterstitial(host, false);
  }

  try { integrateSystemPage(); } catch {}
  try { checkPendingOutcome(); } catch {}
})();
