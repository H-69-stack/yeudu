/**
 * util.js —— 纯工具函数（classic script，挂 globalThis.LIT.util）
 *
 * 安全约束：
 *  - 本文件不发起任何网络请求（R2），不读 Cookie / 不改 UA（R6）。
 *  - 只做字符串与时间计算，可被 Node 单测直接 require。
 *
 * 载入顺序：util.js → rules.js → governor.js（governor 依赖这里的 dayKey/hourKey）。
 */
(function (root) {
  'use strict';

  const LIT = (root.LIT = root.LIT || {});
  if (LIT.util) return; // 重复注入（图标连点会重复 executeScript）时直接复用

  /** 两级公共后缀：用于把 www.a.co.uk 归到 a.co.uk（不引第三方 PSL） */
  const TWO_LEVEL_SUFFIXES = new Set([
    'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'net.uk', 'sch.uk',
    'com.au', 'net.au', 'org.au', 'edu.au',
    'co.jp', 'ne.jp', 'or.jp', 'ac.jp',
    'com.cn', 'edu.cn', 'org.cn', 'gov.cn', 'net.cn',
    'com.br', 'com.hk', 'com.tw', 'com.sg', 'com.my', 'com.vn',
    'co.kr', 'or.kr', 'com.mx', 'com.tr', 'com.ar', 'com.co',
    'co.nz', 'org.nz', 'co.za', 'co.in', 'co.il',
  ]);

  const SENSITIVE_QUERY = /(token|sig|signature|key|auth|session|sid|code|password|secret|expires|credential)/i;

  // ─── host / 域名 ────────────────────────────────────────────────

  /** 从任意 URL 取小写 hostname；失败返回 '' */
  function hostOf(url) {
    try {
      return String(new URL(String(url)).hostname || '').toLowerCase();
    } catch {
      return '';
    }
  }

  /**
   * host 后缀匹配：pattern 命中自身与其子域。
   * hostMatches('www.sciencedirect.com', 'sciencedirect.com') → true
   * hostMatches('evil-sciencedirect.com', 'sciencedirect.com') → false（不是点边界）
   */
  function hostMatches(host, pattern) {
    const h = String(host || '').trim().toLowerCase().replace(/\.+$/, '');
    let p = String(pattern || '').trim().toLowerCase().replace(/\.+$/, '');
    if (!h || !p) return false;
    p = p.replace(/^\*\./, '').replace(/^\./, '');
    if (!p) return false;
    return h === p || h.endsWith('.' + p);
  }

  /** host 是否命中规则里的 hosts 数组 */
  function hostMatchesAny(host, patterns) {
    if (!Array.isArray(patterns)) return false;
    return patterns.some((p) => hostMatches(host, p));
  }

  /** 可注册域名近似（a.b.co.uk → b.co.uk；www.x.com → x.com）；用于冷却与下载关联 */
  function siteKey(host) {
    const h = String(host || '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
    if (!h) return '';
    const parts = h.split('.');
    if (parts.length <= 2) return h;
    const last2 = parts.slice(-2).join('.');
    if (TWO_LEVEL_SUFFIXES.has(last2) && parts.length >= 3) return parts.slice(-3).join('.');
    return last2;
  }

  // ─── DOI / arXiv ───────────────────────────────────────────────

  /**
   * DOI 归一化：去 DOI 网址前缀与 doi: 前缀、去尾部标点、小写化前缀。
   * 非法/空 → ''（调用方据此判定“本页没有 DOI”）。
   */
  function normalizeDoi(input) {
    let s = String(input == null ? '' : input).trim();
    if (!s) return '';
    s = s.replace(/^doi\s*:\s*/i, '').replace(/^urn:doi\s*:\s*/i, '');
    s = s.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '');
    try {
      s = decodeURIComponent(s);
    } catch {
      /* 坏的百分号转义就按原样处理 */
    }
    s = s.trim();
    // 从一段文本里揪出 DOI（例如 "doi:10.1000/xyz." 或 URL 尾部带参数）
    if (!/^10\.\d{4,9}\//.test(s)) {
      const m = s.match(/10\.\d{4,9}\/[^\s"'<>]+/);
      if (!m) return '';
      s = m[0];
    }
    s = s.replace(/[.,;:!?)\]}"']+$/g, ''); // 尾部标点（可叠加，如 ")." ）
    s = s.replace(/\s+/g, '');
    if (!/^10\.\d{4,9}\/\S+$/.test(s)) return '';
    const slash = s.indexOf('/');
    return s.slice(0, slash).toLowerCase() + s.slice(slash); // 前缀小写：10.1000/XYZ 保留后缀大小写
  }

  /** 去重用的键：DOI 在协议上大小写不敏感，全小写后比较 */
  function doiKey(doi) {
    const n = normalizeDoi(doi);
    return n ? n.toLowerCase() : '';
  }

  /** 从 URL 里取 arXiv 编号（abs/pdf 两种路径） */
  function arxivIdOf(url) {
    const s = String(url || '');
    const m = s.match(/(?:arxiv\.org\/(?:abs|pdf)\/|^)(\d{4}\.\d{4,5})(?:v\d+)?/i);
    if (m) return m[1];
    const old = s.match(/arxiv\.org\/(?:abs|pdf)\/([a-z-]+\/\d{7})(?:v\d+)?/i);
    return old ? old[1].toLowerCase() : '';
  }

  // ─── 时间 ──────────────────────────────────────────────────────

  const pad2 = (n) => String(n).padStart(2, '0');

  /**
   * 取“本地”年月日时。
   * 默认用系统本地时区（new Date() 的 getFullYear 等，绝不用 toISOString：
   * 东八区 00:30 用 UTC 会被算成前一天，旧脚本 lit-uploader.user.js:247/:259 就栽在这）。
   * 可选 tzOffsetMinutes 仅用于单测固定时区（480 = UTC+8），不传 = 本机时区。
   */
  function localParts(now, tzOffsetMinutes) {
    const t = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    if (Number.isFinite(Number(tzOffsetMinutes))) {
      const d = new Date(t + Number(tzOffsetMinutes) * 60 * 1000);
      return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, da: d.getUTCDate(), ho: d.getUTCHours() };
    }
    const d = new Date(t);
    return { y: d.getFullYear(), mo: d.getMonth() + 1, da: d.getDate(), ho: d.getHours() };
  }

  /** 本地日键 YYYY-MM-DD（额度按用户本地“今天”算，Asia/Shanghai 自然生效） */
  function dayKey(now, tzOffsetMinutes) {
    const p = localParts(now, tzOffsetMinutes);
    return `${p.y}-${pad2(p.mo)}-${pad2(p.da)}`;
  }

  /** 本地小时键 YYYY-MM-DDTHH */
  function hourKey(now, tzOffsetMinutes) {
    const p = localParts(now, tzOffsetMinutes);
    return `${p.y}-${pad2(p.mo)}-${pad2(p.da)}T${pad2(p.ho)}`;
  }

  /** 倒计时 HH:MM:SS（供弹窗直接显示） */
  function hhmmss(ms) {
    const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return `${pad2(h)}:${pad2(m)}:${pad2(s)}`;
  }

  /** 中文可读等待时长：45 秒 / 3 分 12 秒 / 23 小时 59 分 */
  function humanWait(ms) {
    const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    if (total < 60) return `${total} 秒`;
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    if (h > 0) return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
    return `${m} 分 ${total % 60} 秒`;
  }

  /** 本地时间 HH:MM（审计表格用） */
  function hhmm(ts) {
    const d = new Date(Number(ts) || Date.now());
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  /** 本地时间 MM-DD HH:MM */
  function shortTime(ts) {
    const d = new Date(Number(ts) || Date.now());
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hhmm(ts)}`;
  }

  // ─── 数字 / 文本 ───────────────────────────────────────────────

  /** 体积：1.8 MB / 812 KB / 900 B */
  function bytes(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v < 0) return '0 B';
    if (v < 1024) return `${Math.round(v)} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let x = v / 1024;
    let i = 0;
    while (x >= 1024 && i < units.length - 1) {
      x /= 1024;
      i += 1;
    }
    return `${x >= 100 ? Math.round(x) : x.toFixed(1)} ${units[i]}`;
  }

  /** HTML 安全转义（弹窗 / 设置页一律用它拼字符串） */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));
  }

  function truncate(s, n) {
    const t = String(s == null ? '' : s);
    return t.length > n ? `${t.slice(0, n)}…` : t;
  }

  /**
   * 审计用 URL 脱敏：去掉 query 里的 token/签名类参数，只留 origin + path。
   * 日志里不得出现 Cookie / 查询串里的 token（§9）。
   */
  function sanitizeUrl(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    try {
      const u = new URL(s);
      const kept = [];
      u.searchParams.forEach((value, key) => {
        if (!SENSITIVE_QUERY.test(key) && value.length <= 120) kept.push(`${key}=${value}`);
      });
      const qs = kept.length ? `?${kept.slice(0, 4).join('&')}${kept.length > 4 ? '&…' : ''}` : '';
      return truncate(`${u.origin}${u.pathname}${qs}`, 300);
    } catch {
      return truncate(s, 300);
    }
  }

  /**
   * 剥掉 query 与 hash，只留 origin + pathname。
   * 落库的 sourceUrl 必须用它：ScienceDirect 等站点的查询串里带签名 token，
   * 存进数据库等于把访问凭证长期存档（m00066 #6）。
   */
  function stripUrlQuery(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    try {
      const u = new URL(s);
      return truncate(`${u.origin}${u.pathname}`, 300);
    } catch {
      return truncate(s.split('#')[0].split('?')[0], 300);
    }
  }

  /** 当前时间戳（统一入口，便于单测替换） */
  function nowTs() {
    return Date.now();
  }

  LIT.util = {
    hostOf,
    hostMatches,
    hostMatchesAny,
    siteKey,
    normalizeDoi,
    doiKey,
    arxivIdOf,
    dayKey,
    hourKey,
    hhmmss,
    humanWait,
    hhmm,
    shortTime,
    bytes,
    esc,
    truncate,
    sanitizeUrl,
    stripUrlQuery,
    nowTs,
    pad2,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = LIT.util;
})(typeof globalThis !== 'undefined' ? globalThis : this);
