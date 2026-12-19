/**
 * background.js —— MV3 Service Worker：编排、调速、下载关联、入库
 *
 * 红线：
 *  R1 绝不自动触发：本文件没有定时轮询页面、没有 content_scripts 注入、没有 downloads.download
 *     之外的“自发抓取”。所有入口只有：popup 按钮、快捷键命令、下载事件回调（用户自己点出来的）。
 *  R2 绝不自己请求出版商：网络请求只有两种，且都只发往本机服务（127.0.0.1/localhost:7317）。
 *     对外的唯一动作是调用浏览器的下载 API（仅限当前页 PDF 或用户开启的同源 href）与点击页面上的真实下载控件。
 *
 * 状态机：idle → probing → clicking → awaiting → importing → done | failed
 * 额外状态：watching（仅监听手动下载，不点任何按钮）
 *
 * SW 保活：
 *  - 下载等待/入库过程中，每 1 秒调一次 chrome.downloads.search，API 调用会重置 SW 空闲计时器；
 *  - 关键上下文持久化到 storage：intent（点击意图）、active（正在等的下载）、pending（待补录）；
 *  - onStartup / onInstalled / downloads.onChanged / popup 消息 都会把上述队列重新捡起来，
 *    所有处理幂等（按 downloadId 去重）。
 */
(function () {
  'use strict';

  const HAS_EXT =
    typeof chrome !== 'undefined' &&
    chrome.runtime &&
    chrome.downloads &&
    chrome.storage &&
    chrome.scripting;
  if (!HAS_EXT) {
    if (typeof module !== 'undefined' && module.exports) module.exports = { notLoaded: true };
    return;
  }

  // 同目录 lib（SW 的路径相对 src/，不是相对扩展根）
  importScripts('lib/util.js', 'lib/rules.js');

  const U = globalThis.LIT.util;
  const G = globalThis.LIT.governor || null; // governor 只在需要时按需加载
  const R = globalThis.LIT.rules;

  // governor.js 有 throw 保护，正常顺序注入即可
  try {
    importScripts('lib/governor.js');
  } catch (e) {
    console.error('[LIT] 加载 governor 失败', e);
  }
  const GOV = globalThis.LIT.governor || G;

  const INJECT_FILES = ['src/lib/util.js', 'src/lib/rules.js', 'src/content.js'];
  const SERVICE_FALLBACK = 'http://127.0.0.1:7317';
  const PENDING_TTL = 7 * 24 * 3600 * 1000;
  const AWAIT_MAX_MS = 180 * 1000;
  const CLAIM_WINDOW_MS = 10 * 1000;

  const MODES = ['auto-click', 'watch-only'];
  const DEFAULT_SETTINGS = Object.assign(
    {
      serviceBase: SERVICE_FALLBACK,
      mode: 'auto-click',
      watchSeconds: 120,
      keepCopy: true,
      allowDirectHref: false,
    },
    GOV ? GOV.DEFAULTS : {},
  );

  // ─── 存储 / 并发控制 ──────────────────────────────────────────

  const store = {
    get(keys) {
      return call(chrome.storage.local.get, keys);
    },
    set(obj) {
      return call(chrome.storage.local.set, obj);
    },
  };

  /** 把回调式 chrome API 包成 Promise（MV3 下回调仍然最稳） */
  function call(fn, ...args) {
    return new Promise((resolve, reject) => {
      try {
        fn(...args, (result) => {
          const err = chrome.runtime.lastError;
          if (err) reject(new Error(err.message || String(err)));
          else resolve(result);
        });
      } catch (e) {
        reject(e);
      }
    });
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** 串行锁：读-改-写 storage 的地方都走它，避免并发丢更新 */
  let lock = Promise.resolve();
  function critical(fn) {
    const p = lock.then(fn, fn);
    lock = p.then(
      () => undefined,
      () => undefined,
    );
    return p;
  }

  class RunError extends Error {}

  // ─── 设置 ────────────────────────────────────────────────────

  function normalizeServiceBase(v) {
    const s = String(v || '').trim().replace(/\/+$/, '');
    try {
      const u = new URL(s);
      const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
      if (u.protocol === 'http:' && local && u.port === '7317') return u.origin;
    } catch (e) {
      /* 忽略非法 URL */
    }
    return SERVICE_FALLBACK;
  }

  function clampInt(v, min, max, fallback) {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  }

  async function getSettings() {
    const got = await store.get('settings');
    const raw = got.settings && typeof got.settings === 'object' ? got.settings : {};
    const merged = Object.assign({}, DEFAULT_SETTINGS, raw);
    const govSettings = GOV ? GOV.clampSettings(merged) : {};
    return Object.assign({}, merged, govSettings, {
      serviceBase: normalizeServiceBase(merged.serviceBase),
      mode: MODES.indexOf(merged.mode) >= 0 ? merged.mode : 'auto-click',
      watchSeconds: clampInt(merged.watchSeconds, 30, 300, 120),
      keepCopy: merged.keepCopy !== false,
      allowDirectHref: merged.allowDirectHref === true,
    });
  }

  // ─── governor 状态 ──────────────────────────────────────────

  async function getGov() {
    const got = await store.get('gov');
    return GOV ? GOV.cloneState(got.gov) : got.gov || {};
  }

  async function updateGov(mutator) {
    return critical(async () => {
      const cur = await getGov();
      const next = mutator(cur) || cur;
      await store.set({ gov: next });
      return next;
    });
  }

  async function decideFor(ctx, settings) {
    const gov = await getGov();
    return GOV.decide(gov, {
      host: ctx.host,
      doi: ctx.doi || (ctx.arxiv ? 'arxiv:' + ctx.arxiv : ''),
      now: Date.now(),
      settings,
    });
  }

  async function recordDownloadAttempt(ctx, settings) {
    return updateGov((s) =>
      GOV.afterDownload(s, {
        host: ctx.host,
        doi: ctx.doi || (ctx.arxiv ? 'arxiv:' + ctx.arxiv : ''),
        now: Date.now(),
        settings,
      }),
    );
  }

  async function blockHost(host, why, settings) {
    const st = settings || (await getSettings());
    await updateGov((s) => GOV.applyBlock(s, { host, now: Date.now(), settings: st }));
    await logAudit('blocked', 'fail', why, { host, doi: '' });
    setBadge('!', '#c62828', 0);
  }

  // ─── 审计（环形 500 条，不含 Cookie / token）──────────────────

  async function logAudit(action, result, detail, extra) {
    const entry = {
      ts: Date.now(),
      host: String((extra && extra.host) || ''),
      doi: String((extra && extra.doi) || ''),
      action: String(action || 'probe'),
      result: String(result || 'ok'),
      detail: U.sanitizeUrl(String(detail || '')).slice(0, 400),
    };
    return critical(async () => {
      const got = await store.get('audit');
      const list = Array.isArray(got.audit) ? got.audit : [];
      list.unshift(entry);
      await store.set({ audit: list.slice(0, 500) });
      return entry;
    });
  }

  // ─── 运行状态 lastRun（popup 靠它渲染）────────────────────────

  async function setRun(patch) {
    return critical(async () => {
      const got = await store.get('lastRun');
      const base = got.lastRun && typeof got.lastRun === 'object' ? got.lastRun : {};
      const next = Object.assign({}, base, patch, { updatedAt: Date.now() });
      await store.set({ lastRun: next });
      return next;
    });
  }

  async function getRun() {
    const got = await store.get('lastRun');
    return got.lastRun && typeof got.lastRun === 'object' ? got.lastRun : { status: 'idle' };
  }

  // ─── badge ──────────────────────────────────────────────────

  let badgeTimer = 0;

  function setBadge(text, color, autoClearMs) {
    try {
      chrome.action.setBadgeText({ text: text || '' });
      if (color) chrome.action.setBadgeBackgroundColor({ color });
    } catch (e) {
      return;
    }
    if (badgeTimer) {
      clearTimeout(badgeTimer);
      badgeTimer = 0;
    }
    if (autoClearMs) {
      badgeTimer = setTimeout(() => {
        badgeTimer = 0;
        const busyNow = busy || awaitingIds.size > 0 || watching.until > Date.now();
        if (!busyNow && !pendingCount) chrome.action.setBadgeText({ text: '' });
      }, autoClearMs);
    }
  }

  // ─── 标签页 / 注入 / 探测 ────────────────────────────────────

  async function resolveTab(tabId) {
    if (typeof tabId === 'number') {
      try {
        return await call(chrome.tabs.get, tabId);
      } catch (e) {
        /* 切换窗口等情况，退回活动标签页 */
      }
    }
    const tabs = await call(chrome.tabs.query, { active: true, currentWindow: true });
    if (!tabs || !tabs.length) throw new RunError('找不到当前标签页，请先切回目标页面再试');
    return tabs[0];
  }

  function pubTab(tab) {
    return {
      id: tab && tab.id,
      url: U.sanitizeUrl((tab && tab.url) || ''),
      host: U.hostOf((tab && tab.url) || ''),
      title: U.truncate(String((tab && tab.title) || ''), 160),
    };
  }

  /** PDF 标签页 / PDF 阅读器 URL 归一成真正的 PDF 地址 */
  function pdfUrlOf(url) {
    const s = String(url || '');
    const viewer = s.match(/^chrome-extension:\/\/mhjfb[a-z]*\/index\.html\?file=([^&]+)/i);
    if (viewer) {
      try {
        return decodeURIComponent(viewer[1]);
      } catch (e) {
        return '';
      }
    }
    if (/\.pdf($|[?#])/i.test(s)) return s;
    if (/^data:application\/pdf[;,]/i.test(s)) return s;
    return '';
  }

  function isBrowserPage(url) {
    return /^(chrome|edge|about|devtools|view-source|chrome-extension|moz-extension|chrome-search|file):/i.test(
      String(url || ''),
    );
  }

  async function inject(tabId) {
    try {
      await call(chrome.scripting.executeScript, { target: { tabId }, files: INJECT_FILES });
    } catch (e) {
      throw new RunError('注入页面脚本失败（页面可能禁止脚本注入）：' + String((e && e.message) || e));
    }
  }

  async function sendToTab(tabId, msg) {
    try {
      return await call(chrome.tabs.sendMessage, tabId, msg);
    } catch (e) {
      return null;
    }
  }

  function pseudoProbeFromUrl(url, title) {
    return {
      ok: true,
      host: U.hostOf(url),
      url: U.sanitizeUrl(url),
      doi: U.normalizeDoi(url),
      arxiv: U.arxivIdOf(url),
      title: String(title || '').slice(0, 300),
      isPdfDocument: !!pdfUrlOf(url),
      hasControl: false,
      controlLabel: '',
      controlHref: '',
      controlSelector: '',
      citationPdfUrl: '',
      siteId: '',
      paywall: false,
      challenge: false,
      challengeDetail: '',
    };
  }

  async function probeTab(tab, settings) {
    const url = String((tab && tab.url) || '');
    if (!url) throw new RunError('读不到当前标签页地址（请先点一下页面再试）');
    if (pdfUrlOf(url)) return pseudoProbeFromUrl(pdfUrlOf(url), tab.title);
    if (isBrowserPage(url)) throw new RunError('当前页面不支持：浏览器内部页面、扩展页面或本地文件');
    await inject(tab.id);
    const res = await sendToTab(tab.id, { type: 'LIT_PROBE' });
    if (!res || !res.ok) {
      throw new RunError('页面脚本没有响应（刷新页面后再试，或改用「仅监听手动下载」）');
    }
    return res;
  }

  /** 探测失败也不抛，给 popup 展示原因 */
  async function probeTabSafe(tab, settings) {
    try {
      return await probeTab(tab, settings);
    } catch (e) {
      return {
        ok: false,
        error: String((e && e.message) || e),
        host: U.hostOf((tab && tab.url) || ''),
        url: U.sanitizeUrl((tab && tab.url) || ''),
        doi: U.normalizeDoi((tab && tab.url) || ''),
        arxiv: U.arxivIdOf((tab && tab.url) || ''),
        title: String((tab && tab.title) || '').slice(0, 300),
        isPdfDocument: false,
        hasControl: false,
        controlLabel: '',
        citationPdfUrl: '',
        siteId: '',
        paywall: false,
        challenge: false,
      };
    }
  }

  // ─── 本机服务调用（唯一允许的网络请求）────────────────────────

  async function fetchWithTimeout(apiUrl, init, ms) {
    // 双保险：即使调用方拼错地址，也绝不把请求发到本机 7317 以外
    let origin = '';
    try {
      origin = new URL(apiUrl).origin;
    } catch (e) {
      origin = '';
    }
    if (!/^http:\/\/(127\.0\.0\.1|localhost):7317$/.test(origin)) {
      throw new RunError('拒绝请求非本机服务地址（唯一允许 127.0.0.1/localhost:7317）');
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
      return await fetch(`${apiUrl}`, Object.assign({ signal: ctrl.signal, cache: 'no-store' }, init || {}));
    } finally {
      clearTimeout(timer);
    }
  }

  async function lookupIdentifiers(doi, arxiv, settings) {
    const st = settings || (await getSettings());
    const d = U.normalizeDoi(doi) || '';
    const a = String(arxiv || '').trim().replace(/^arxiv:\s*/i, '').replace(/v\d+$/i, '');
    if (!d && !a) {
      return { online: true, found: false, workNo: null, matched: { doi: '', arxiv: '' }, skipped: true };
    }
    const qs = new URLSearchParams();
    if (d) qs.set('doi', d);
    if (a) qs.set('arxiv', a);
    try {
      const res = await fetchWithTimeout(st.serviceBase + '/api/works/lookup?' + qs.toString(), {
        headers: { 'X-Lit-Extension': '1' },
      }, 4000);
      if (!res.ok) {
        // 5xx 视为“服务不可用”降级为待补录；4xx 说明服务在，只是查询无效/路由缺失。
        const serverDown = res.status >= 500;
        return {
          online: !serverDown,
          offline: serverDown,
          found: false,
          workNo: null,
          matched: { doi: d, arxiv: a },
          error: 'HTTP ' + res.status,
          status: res.status,
        };
      }
      const data = await res.json();
      if (!data || !data.found) {
        return { online: true, found: false, workNo: null, matched: (data && data.matched) || { doi: d, arxiv: a } };
      }
      const w = data.work || {};
      const asset = data.asset || null;
      return {
        online: true,
        found: true,
        workNo: w.no || null,
        matched: data.matched || { doi: d, arxiv: a },
        work: {
          no: w.no || '',
          title: w.title || '',
          authors: w.authors || '',
          year: w.year || '',
          venue: w.venue || '',
          type: w.type || '',
          doi: w.doi || '',
          arxivId: w.arxivId || '',
          impactFactor: w.impactFactor || w.impact || null,
        },
        asset: asset
          ? {
              id: asset.id || '',
              fileState: asset.fileState || '',
              pageCount: asset.pageCount || 0,
              fileSize: asset.fileSize || 0,
            }
          : null,
      };
    } catch (e) {
      return {
        online: false,
        found: false,
        workNo: null,
        offline: true,
        matched: { doi: d, arxiv: a },
        error: '本机服务未启动或不可达',
      };
    }
  }

  function pubLookup(lk) {
    if (!lk) return { online: false, found: false, workNo: null, work: null, asset: null, error: '未查询' };
    return {
      online: !!lk.online,
      found: !!(lk.found && lk.found === true && lk.workNo),
      workNo: lk.workNo || null,
      work: lk.work || null,
      asset: lk.asset || null,
      error: lk.online ? lk.error || '' : lk.error || '本机服务未启动',
    };
  }

  async function postFromPath(path, sourceUrl, workNo, settings) {
    const url =
      settings.serviceBase + '/api/works/' + encodeURIComponent(String(workNo)) + '/asset/from-path';
    try {
      const res = await fetchWithTimeout(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Lit-Extension': '1' },
        body: JSON.stringify({
          path: String(path || ''),
          move: false,
          // 落库的 URL 必须剥掉 query/hash：ScienceDirect 等站点查询串里带签名 token（m00066 #6）
          sourceUrl: U.stripUrlQuery(sourceUrl || ''),
        }),
      }, 30000);
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch (e) {
        data = null;
      }
      if (res.ok) return { ok: true, status: res.status, data: data || {} };
      const err = (data && data.error) || {};
      return {
        ok: false,
        status: res.status,
        code: err.code || 'HTTP_' + res.status,
        message: err.message || String(text || '').slice(0, 300),
      };
    } catch (e) {
      return { ok: false, offline: true, code: 'E_OFFLINE', message: '本机服务未启动或不可达' };
    }
  }

  // ─── pending 队列（服务不可用/异常时补录，保留 7 天）──────────

  let draining = false;
  let pendingCount = 0;

  async function refreshPendingCount() {
    const got = await store.get('pending');
    pendingCount = Array.isArray(got.pending) ? got.pending.length : 0;
    return pendingCount;
  }

  async function enqueuePending(item, ctx) {
    return critical(async () => {
      const got = await store.get('pending');
      const list = Array.isArray(got.pending) ? got.pending.slice() : [];
      const id = 'dl' + item.id;
      if (list.some((x) => x.id === id)) return;
      list.push({
        id,
        downloadId: item.id,
        path: item.filename || '',
        sourceUrl: U.stripUrlQuery(ctx.pageUrl || ctx.url || ''),
        doi: ctx.doi || '',
        arxiv: ctx.arxiv || '',
        host: ctx.host || '',
        workNo: (ctx.lookup && ctx.lookup.workNo) || null,
        createdAt: Date.now(),
        tries: 0,
      });
      await store.set({ pending: list.slice(-50) });
      pendingCount = Math.min(50, list.length);
    });
  }

  async function drainPending() {
    if (draining) return { ok: true, skipped: true };
    draining = true;
    try {
      const settings = await getSettings();
      const got = await store.get('pending');
      const list = Array.isArray(got.pending) ? got.pending.slice() : [];
      if (!list.length) return { ok: true, left: 0 };
      const keep = [];
      let imported = 0;
      let dropped = 0;
      let failed = 0;
      for (let i = 0; i < list.length; i += 1) {
        const p = list[i];
        if (Date.now() - (p.createdAt || 0) > PENDING_TTL) {
          dropped += 1;
          await logAudit('import', 'skip', '待补录超过 7 天，已丢弃：' + U.shortTime(p.createdAt || 0), {
            host: p.host,
            doi: p.doi,
          });
          continue;
        }
        const lk = await lookupIdentifiers(p.doi, p.arxiv, settings);
        if (!lk.online) {
          keep.push(p);
          // 剩下的条目原样保留，别因为一条离线就吞掉队列后面的记录
          for (let j = i + 1; j < list.length; j += 1) keep.push(list[j]);
          failed += 1;
          break; // 服务没起来，剩下的下次再说
        }
        if (!lk.found || !lk.workNo) {
          dropped += 1;
          await logAudit('import', 'skip', '补录时库里没有这条，仅保留已下载文件', { host: p.host, doi: p.doi });
          continue;
        }
        const r = await postFromPath(p.path, p.sourceUrl, lk.workNo, settings);
        if (r.ok) {
          imported += 1;
          await logAudit('import', 'ok', '补录成功' + (p.tries ? '（第 ' + (p.tries + 1) + ' 次）' : ''), {
            host: p.host,
            doi: p.doi,
          });
          continue;
        }
        if (r.code === 'E_BLOCKED') {
          failed += 1;
          keep.push(p);
          for (let j = i + 1; j < list.length; j += 1) keep.push(list[j]);
          await blockHost(p.host, '补录时服务端报 E_BLOCKED，熔断该域名', settings);
          break;
        }
        if (r.offline || (r.status && r.status >= 500)) {
          failed += 1;
          keep.push(Object.assign({}, p, { tries: (p.tries || 0) + 1, lastError: r.message, lastTryAt: Date.now() }));
          for (let j = i + 1; j < list.length; j += 1) keep.push(list[j]);
          break;
        }
        dropped += 1;
        await logAudit('import', 'fail', '补录失败（不再重试）：' + (r.message || r.code), { host: p.host, doi: p.doi });
      }
      // 合并写回：drain 期间可能又新排进来条目，不能把它们覆盖掉
      const keepIds = new Set(keep.map((x) => x.id));
      const processed = new Set(list.map((x) => x.id));
      await critical(async () => {
        const cur = await store.get('pending');
        const nowList = Array.isArray(cur.pending) ? cur.pending : [];
        const added = nowList.filter((x) => !processed.has(x.id) && !keepIds.has(x.id));
        const merged = keep.concat(added).slice(-50);
        await store.set({ pending: merged });
        pendingCount = merged.length;
      });
      if (imported) setBadge('✓', '#2e7d32', 6000);
      return { ok: true, imported, dropped, failed, left: keep.length };
    } catch (e) {
      console.error('[LIT] drainPending', e);
      return { ok: false, error: String((e && e.message) || e) };
    } finally {
      draining = false;
    }
  }

  let drainTimer = 0;
  function scheduleDrain(delay) {
    if (drainTimer) return;
    drainTimer = setTimeout(() => {
      drainTimer = 0;
      drainPending().catch(() => undefined);
    }, typeof delay === 'number' ? delay : 800);
  }

  // ─── 下载关联 ────────────────────────────────────────────────

  function hostRelated(a, b) {
    const x = String(a || '').toLowerCase();
    const y = String(b || '').toLowerCase();
    if (!x || !y) return false;
    if (x === y) return true;
    if (x.endsWith('.' + y) || y.endsWith('.' + x)) return true;
    return U.siteKey(x) === U.siteKey(y);
  }

  function matchIntent(rec, item) {
    if (!rec || !item) return false;
    if (typeof item.tabId === 'number' && rec.tabId === item.tabId) return true;
    const urlHost = U.hostOf(item.url || '');
    if (urlHost && hostRelated(urlHost, rec.host)) return true;
    const refHost = U.hostOf(item.referrer || '');
    if (refHost && hostRelated(refHost, rec.host)) return true;
    if (/^(blob:|data:)/i.test(String(item.url || ''))) return true;
    return false;
  }

  /**
   * 监听模式（情况 C，用户手动下载）的归属校验（m00066 #5）：
   * 只有满足任一才认领入库，绝不“下载什么就入库什么”：
   *   1. url / finalUrl / referrer 的 host 与当前页 host 完全相同；
   *   2. referrer 剥掉查询串后，以当前页 URL（同样剥掉查询串）开头。
   */
  function matchWatcher(w, item) {
    if (!w || !item) return false;
    const pageHost = String(w.host || '').toLowerCase();
    const pageUrl = String(w.pageUrl || '').replace(/[?#].*$/, '');
    const eq = (a, b) => !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();
    if (eq(U.hostOf(item.url || ''), pageHost)) return true;
    if (eq(U.hostOf(item.finalUrl || ''), pageHost)) return true;
    if (eq(U.hostOf(item.referrer || ''), pageHost)) return true;
    if (item.referrer && pageUrl) {
      const ref = U.stripUrlQuery(item.referrer);
      if (ref && ref.toLowerCase().startsWith(pageUrl.toLowerCase())) return true;
    }
    return false;
  }

  /**
   * “允许直接下载 href 链接”的安全闸（m00066 #3）：
   *  - 必须 http(s) 且与当前页面同源；
   *  - 必须不是已知签名/一次性端点（pdfft / stamp / getPDF / download?）。
   * 任一不满足返回 ''，退回“点页面控件”或监听模式，绝不硬试。
   */
  function safeDirectHref(href, pageUrl) {
    const raw = String(href || '').trim();
    if (!raw) return '';
    let u;
    let p;
    try {
      u = new URL(raw, pageUrl);
      p = new URL(pageUrl);
    } catch (e) {
      return '';
    }
    if (!/^https?:$/.test(u.protocol) || !/^https?:$/.test(p.protocol)) return '';
    if (u.origin !== p.origin) return '';
    if (R.isSignatureEndpoint(u.href)) return '';
    if (u.pathname === p.pathname) return '';
    return u.href;
  }

  /** 从探测结果里挑一个可安全直连的 href；没有就返回 '' */
  function pickDirectHref(probe, pageUrl) {
    const rule = R.findSite(U.hostOf(pageUrl) || '');
    if (rule && rule.redirectOnly) return '';
    const first = safeDirectHref(probe.controlHref || '', pageUrl);
    if (first) return first;
    if (probe.citationPdfUrl && R.citationPdfAllowedHost(U.hostOf(pageUrl) || '')) {
      return safeDirectHref(probe.citationPdfUrl, pageUrl);
    }
    return '';
  }

  function looksBlockedFile(item) {
    const name = String((item && item.filename) || '');
    const mime = String((item && item.mime) || '');
    if (/\.(html?|txt|xhtml)$/i.test(name)) return true;
    if (/^text\/html/i.test(mime)) return true;
    return false;
  }

  function isBlockedInterrupt(item) {
    const err = String((item && item.error) || '');
    if (/403|429|FORBIDDEN|UNAUTHORIZED/i.test(err)) return true;
    return false;
  }

  const DOWNLOAD_ERRORS = {
    FILE_ACCESS_DENIED: '系统拒绝写入下载目录（检查文件夹权限或杀毒软件）',
    FILE_NO_SPACE: '磁盘空间不足',
    FILE_NAME_TOO_LONG: '文件名太长',
    FILE_TOO_LARGE: '文件超过浏览器允许的大小',
    FILE_VIRUS_INFECTED: '浏览器判定文件含病毒，已拦截',
    FILE_TRANSIENT_ERROR: '文件写入临时错误',
    FILE_BLOCKED: '浏览器策略阻止了下载',
    FILE_SECURITY_CHECK_FAILED: '下载安全校验失败',
    FILE_TOO_SHORT: '下载内容过短（可能是错误页）',
    NETWORK_FAILED: '网络中断',
    NETWORK_TIMEOUT: '网络超时',
    NETWORK_DISCONNECTED: '网络断开',
    NETWORK_SERVER_DOWN: '站点服务器无响应',
    NETWORK_INVALID_REQUEST: '下载请求被拒绝',
    SERVER_FAILED: '站点服务器返回错误',
    SERVER_NO_RANGE: '站点不支持断点续传',
    SERVER_BAD_CONTENT: '站点返回的内容不是有效文件',
    SERVER_UNAUTHORIZED: '站点要求登录（401/403）',
    SERVER_FORBIDDEN: '站点拒绝下载（403，可能触发了反爬）',
    SERVER_CERT_PROBLEM: '站点证书有问题',
    SERVER_UNREACHABLE: '站点不可达',
    SERVER_CONTENT_LENGTH_MISMATCH: '文件大小与声明不一致',
    SERVER_CROSS_ORIGIN_REDIRECT: '站点重定向到了不受信任的地址',
    USER_CANCELED: '你取消了下载',
    USER_SHUTDOWN: '浏览器被关闭',
    CRASH: '浏览器崩溃',
  };

  function errorText(code) {
    return DOWNLOAD_ERRORS[code] || '下载被中断（' + (code || '未知原因') + '）';
  }

  // ─── 下载完成后的等待与入库 ───────────────────────────────────

  const awaitingIds = new Set();
  const claimedIds = new Set();

  async function searchDownload(id) {
    const items = await call(chrome.downloads.search, { id });
    return (items && items[0]) || null;
  }

  /**
   * 发起一次下载（唯一允许的对外动作之一）。
   * 显式用回调包 Promise，确保拿到 downloadId 或明确失败；不重试。
   */
  function startDownload(opts) {
    return new Promise((resolve, reject) => {
      try {
        chrome.downloads.download(opts, (id) => {
          const err = chrome.runtime.lastError;
          if (err) return reject(new RunError('发起下载失败：' + (err.message || String(err))));
          if (typeof id !== 'number') return reject(new RunError('发起下载失败：浏览器没有返回下载 ID'));
          resolve(id);
        });
      } catch (e) {
        reject(new RunError('发起下载失败：' + String((e && e.message) || e)));
      }
    });
  }

  function finishDone(ctx, message, extra) {
    const x = extra || {};
    return (async () => {
      const run = await setRun({
        status: 'done',
        ok: true,
        reason: '',
        message,
        host: ctx.host || '',
        doi: ctx.doi || '',
        arxiv: ctx.arxiv || '',
        title: ctx.title || '',
        url: ctx.url || '',
        filename: ctx.filename || '',
        workNo: x.workNo || ctx.workNo || null,
        assetId: x.assetId || null,
        pageCount: x.pageCount || null,
        downloadId: ctx.downloadId || null,
        runId: ctx.runId || '',
        finishedAt: Date.now(),
      });
      setBadge('✓', '#2e7d32', 6000);
      await logAudit(x.auditAction || 'import', x.auditResult || 'ok', message, {
        host: ctx.host,
        doi: ctx.doi,
      });
      return { ok: true, message, run };
    })();
  }

  function finishFail(ctx, message, action) {
    return (async () => {
      const run = await setRun({
        status: 'failed',
        ok: false,
        reason: message,
        message,
        host: ctx.host || '',
        doi: ctx.doi || '',
        arxiv: ctx.arxiv || '',
        title: ctx.title || '',
        url: ctx.url || '',
        downloadId: ctx.downloadId || null,
        runId: ctx.runId || '',
        finishedAt: Date.now(),
      });
      setBadge('!', '#c62828', 9000);
      await logAudit(action || 'download', 'fail', message, { host: ctx.host, doi: ctx.doi });
      return { ok: false, error: message, run };
    })();
  }

  async function enqueueIfOffline(item, ctx) {
    await enqueuePending(item, ctx);
    return finishDone(ctx, '已下载到 Downloads，未入库（本机服务未启动），已加入待补录（保留 7 天）', {
      auditAction: 'download',
      auditResult: 'ok',
    });
  }

  async function importItem(item, ctx) {
    ctx = Object.assign({}, ctx);
    ctx.downloadId = item.id;
    ctx.filename = item.filename || '';
    const settings = ctx.settings || (await getSettings());

    if (!ctx.filename) {
      await store.set({ active: null });
      return finishFail(ctx, '下载完成了，但拿不到文件路径（filename 为空），无法入库', 'import');
    }
    if (looksBlockedFile(item)) {
      await store.set({ active: null });
      await blockHost(ctx.host, '下载到的不是 PDF（站点返回了网页，通常是 403/429 或验证页），已熔断该域名', settings);
      return finishFail(
        ctx,
        '站点返回的是网页而不是 PDF（多半被 403/429 拦截）。已熔断该域名 24 小时，请稍后或手动下载',
        'blocked',
      );
    }

    await setRun({
      status: 'importing',
      host: ctx.host,
      doi: ctx.doi,
      title: ctx.title,
      url: ctx.url,
      filename: ctx.filename,
      downloadId: item.id,
      fileSize: item.fileSize || item.totalBytes || 0,
      runId: ctx.runId,
    });
    setBadge('…', '#1565c0', 0);

    let lk = ctx.lookup;
    if (!lk || !lk.online) lk = await lookupIdentifiers(ctx.doi, ctx.arxiv, settings);
    ctx.lookup = lk;

    if (!lk.online) {
      await store.set({ active: null });
      return enqueueIfOffline(item, ctx);
    }
    if (!lk.found || !lk.workNo) {
      await store.set({ active: null });
      return finishDone(ctx, '已下载，但库里没有这条记录，只下载未入库', { auditAction: 'download' });
    }

    const r = await postFromPath(ctx.filename, ctx.url, lk.workNo, settings);
    if (r.ok) {
      ctx.workNo = lk.workNo;
      if (settings.keepCopy === false) {
        try {
          await call(chrome.downloads.removeFile, item.id);
          await logAudit('import', 'ok', '已删除 Downloads 里的副本（设置：不保留副本）', {
            host: ctx.host,
            doi: ctx.doi,
          });
        } catch (e) {
          await logAudit('import', 'skip', '删除下载副本失败（文件可能已移动）：' + String((e && e.message) || e), {
            host: ctx.host,
            doi: ctx.doi,
          });
        }
      }
      await store.set({ active: null });
      const data = r.data || {};
      return finishDone(ctx, '已下载并入库：' + (data.pageCount ? data.pageCount + ' 页' : '完成'), {
        workNo: lk.workNo,
        assetId: data.assetId || null,
        pageCount: data.pageCount || null,
      });
    }

    if (r.code === 'E_BLOCKED') {
      await store.set({ active: null });
      await blockHost(ctx.host, '服务端判定该来源被拦（E_BLOCKED），已熔断该域名', settings);
      return finishFail(ctx, '服务端判定来源被拦（E_BLOCKED），已熔断该域名 24 小时', 'blocked');
    }
    if (r.offline || (r.status && r.status >= 500)) {
      await store.set({ active: null });
      return enqueueIfOffline(item, ctx);
    }
    await store.set({ active: null });
    return finishFail(ctx, '入库失败：' + (r.message || r.code), 'import');
  }

  function handleInterrupted(item, ctx) {
    return (async () => {
      await store.set({ active: null });
      if (isBlockedInterrupt(item)) {
        const settings = ctx.settings || (await getSettings());
        await blockHost(ctx.host, '下载被站点拦截（' + (item.error || '') + '），已熔断该域名', settings);
        return finishFail(
          ctx,
          '站点拦截了下载（' + errorText(item.error) + '）。已熔断该域名 24 小时，请不要连续重试',
          'blocked',
        );
      }
      return finishFail(ctx, errorText(item.error), 'download');
    })();
  }

  async function waitDownload(downloadId, deadlineMs) {
    let missing = 0;
    while (Date.now() < deadlineMs) {
      let item = null;
      try {
        item = await searchDownload(downloadId);
      } catch (e) {
        item = null;
      }
      if (!item) {
        missing += 1;
        if (missing >= 8) throw new RunError('下载记录消失了（可能被删除或下载被取消）');
      } else if (item.state === 'complete' || item.state === 'interrupted') {
        return item;
      }
      await sleep(1000); // 同时充当 SW 保活心跳
    }
    throw new RunError(
      '等待下载完成超时（180 秒）。如果浏览器弹出了“另存为”对话框，请确认保存后再点一次扩展；' +
        '如果页面只是把 PDF 在浏览器里打开而没有下载，请在页面上手动点下载，再用「仅监听手动下载」。',
    );
  }

  function continueAfterClaim(downloadId, ctx, opts) {
    if (awaitingIds.has(downloadId)) return Promise.resolve();
    awaitingIds.add(downloadId);
    const deadline = (opts && opts.deadline) || Date.now() + AWAIT_MAX_MS;
    return (async () => {
      try {
        const item = await waitDownload(downloadId, deadline);
        if (item.state === 'interrupted') return await handleInterrupted(item, ctx);
        return await importItem(item, ctx);
      } catch (e) {
        await store.set({ active: null });
        return finishFail(ctx, e instanceof RunError ? e.message : '处理下载时出错：' + String((e && e.message) || e), 'download');
      } finally {
        awaitingIds.delete(downloadId);
        claimedIds.delete(downloadId);
      }
    })();
  }

  /** 认领下载：记账 → 持久化 active → 异步等待完成并入库 */
  async function claimDownload(item, ctx) {
    if (!item || typeof item.id !== 'number') return;
    // 同一条下载可能同时被「点击意图」和「监听任务」看到，或与 startRun 的认领竞争；
    // 这里在第一个 await 之前抢占，保证配额只记一次、入库只跑一遍。
    if (claimedIds.has(item.id)) return;
    claimedIds.add(item.id);
    const settings = ctx.settings || (await getSettings());
    ctx = Object.assign({}, ctx, { downloadId: item.id, settings });
    await recordDownloadAttempt(ctx, settings);
    await store.set({
      active: { downloadId: item.id, deadline: Date.now() + AWAIT_MAX_MS, ctx },
    });
    await setRun({
      status: 'awaiting',
      host: ctx.host,
      doi: ctx.doi,
      arxiv: ctx.arxiv,
      title: ctx.title,
      url: ctx.url,
      downloadId: item.id,
      runId: ctx.runId,
      reason: '等待下载完成（最多 180 秒，兼容“另存为”对话框）',
    });
    setBadge('…', '#1565c0', 0);
    await logAudit('download', 'ok', '已认领下载：' + (U.hostOf(item.url || '') || '未知来源'), {
      host: ctx.host,
      doi: ctx.doi,
    });
    continueAfterClaim(item.id, ctx).catch((e) => console.error('[LIT] continueAfterClaim', e));
  }

  // ─── 监听模式（0 请求、不点按钮）──────────────────────────────

  let watching = { tabId: null, until: 0 };

  async function saveWatcher(w) {
    return critical(async () => {
      const got = await store.get('watchers');
      const list = (Array.isArray(got.watchers) ? got.watchers : []).filter(
        (x) => x.until > Date.now() && x.tabId !== w.tabId,
      );
      list.push(w);
      await store.set({ watchers: list });
    });
  }

  async function startWatchInternal(args) {
    const settings = args.settings || (await getSettings());
    const probe = args.probe || {};
    const ctx = args.ctx || {};
    const seconds = clampInt(args.seconds || settings.watchSeconds, 30, 300, 120);
    const until = Date.now() + seconds * 1000;
    const w = {
      id: 'w' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      tabId: ctx.tabId,
      host: probe.host || ctx.host || '',
      pageUrl: U.stripUrlQuery(ctx.pageUrl || ctx.url || ''),
      doi: probe.doi || ctx.doi || '',
      arxiv: probe.arxiv || ctx.arxiv || '',
      workNo: (args.lookup && args.lookup.workNo) || null,
      until,
      createdAt: Date.now(),
    };
    await saveWatcher(w);
    watching = { tabId: w.tabId, until };
    await setRun({
      status: 'watching',
      host: w.host,
      doi: w.doi,
      arxiv: w.arxiv,
      title: probe.title || ctx.title || '',
      url: probe.url || ctx.url || '',
      until,
      reason: '仅监听手动下载中（不点任何按钮、不发任何请求）' + (args.reason ? '：' + args.reason : ''),
      runId: ctx.runId || '',
    });
    setBadge('…', '#1565c0', 0);
    setTimeout(() => {
      if (Date.now() >= until && !busy && awaitingIds.size === 0) {
        chrome.action.setBadgeText({ text: '' });
        setRun({ status: 'idle', reason: '监听已结束' }).catch(() => undefined);
      }
    }, seconds * 1000 + 500);
    await logAudit('probe', 'ok', '进入监听模式 ' + seconds + ' 秒' + (args.reason ? '：' + args.reason : ''), {
      host: w.host,
      doi: w.doi,
    });
    return { ok: true, status: 'watching', until, seconds };
  }

  // ─── 主流程 ─────────────────────────────────────────────────

  let busy = false;

  async function startRun(opts) {
    if (busy) return { ok: false, error: '上一次动作还在进行中，请稍候再试' };
    busy = true;
    const runId = 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const ctx = { runId, steps: [], host: '', doi: '', arxiv: '', title: '', url: '', pageUrl: '', workNo: null, lookup: null };
    try {
      const settings = await getSettings();
      ctx.settings = settings;
      const tab = await resolveTab(opts && opts.tabId);
      ctx.tabId = tab.id;
      ctx.title = String(tab.title || '').slice(0, 300);
      ctx.url = U.sanitizeUrl(tab.url || '');
      ctx.pageUrl = U.stripUrlQuery(tab.url || '');
      ctx.host = U.hostOf(tab.url || '');
      await setRun({
        status: 'probing',
        ok: null,
        reason: '正在读取页面（不联网）',
        host: ctx.host,
        doi: '',
        title: ctx.title,
        url: ctx.url,
        runId,
        startedAt: Date.now(),
        message: '',
      });
      setBadge('…', '#1565c0', 0);

      const probe = await probeTab(tab, settings);
      ctx.host = probe.host || ctx.host;
      ctx.doi = U.normalizeDoi(probe.doi || '') || U.normalizeDoi(probe.url || '');
      ctx.arxiv = String(probe.arxiv || '');
      ctx.title = probe.title || ctx.title;
      ctx.url = probe.url || ctx.url;
      ctx.siteId = probe.siteId || '';
      await logAudit('probe', 'ok', probe.challenge ? '探测到验证/拦截页' : '探测完成', {
        host: ctx.host,
        doi: ctx.doi,
      });
      await setRun({
        status: 'probing',
        host: ctx.host,
        doi: ctx.doi,
        arxiv: ctx.arxiv,
        title: ctx.title,
        url: ctx.url,
        siteId: ctx.siteId,
        isPdfDocument: !!probe.isPdfDocument,
        hasControl: !!probe.hasControl,
        controlLabel: probe.controlLabel || '',
        paywall: !!probe.paywall,
        challenge: !!probe.challenge,
        reason: probe.challenge ? '页面疑似验证页/拦截页' : '页面已就绪',
      });

      // R4：验证页/拦截页 → 熔断，绝不重试
      if (probe.challenge) {
        await blockHost(ctx.host, '检测到验证页/拦截页：' + (probe.challengeDetail || '标题或正文命中验证特征'), settings);
        return await finishFail(
          ctx,
          '页面是验证页或拦截页（' + (probe.challengeDetail || '') + '）。已熔断该域名 24 小时 + 全局暂停 30 分钟，请勿重试',
          'blocked',
        );
      }

      // doi.org 等 DOI 解析页：只提示去出版商页面，不点击、不下载、不计配额（m00066 #4）
      if (probe.redirectOnly) {
        await logAudit('refused', 'skip', 'DOI 跳转页只提示，不点击、不下载、不计配额', {
          host: ctx.host,
          doi: ctx.doi,
        });
        return await finishFail(
          ctx,
          '当前是 DOI 跳转页。请等它跳到出版商页面后，在那边再点一次扩展（本页不点击、不下载、不占额度）',
          'refused',
        );
      }

      // 调速器
      const decision = await decideFor(ctx, settings);
      await setRun({
        decision,
        allow: decision.allow,
        reason: decision.allow ? '可以下载' : decision.reason,
      });
      if (!decision.allow) {
        await logAudit('refused', 'skip', decision.reason, { host: ctx.host, doi: ctx.doi });
        return await finishFail(ctx, decision.reason, 'refused');
      }

      // 库匹配（服务不通 → 只下载不入库）
      const lookup = await lookupIdentifiers(ctx.doi, ctx.arxiv, settings);
      ctx.lookup = lookup;
      await setRun({ lookup: pubLookup(lookup), workFound: !!pubLookup(lookup).found });

      const pdfUrl = pdfUrlOf(tab.url || '');
      if (pdfUrl) {
        // 情况 A：当前标签页本身就是 PDF，直接交给 downloads API（唯一允许的对外动作）
        let downloadId;
        try {
          downloadId = await startDownload({
            url: pdfUrl,
            saveAs: false,
            conflictAction: 'uniquify',
          });
        } catch (e) {
          return await finishFail(ctx, '发起下载失败：' + String((e && e.message) || e), 'download');
        }
        const item = await searchDownload(downloadId);
        if (!item) return await finishFail(ctx, '下载没有创建成功，请稍后重试', 'download');
        await setRun({ status: 'clicking', downloadId, note: '当前页是 PDF，直接下载' });
        await claimDownload(item, ctx);
        return { ok: true, status: 'awaiting', message: '已开始下载，完成后会自动入库' };
      }

      // 设置里允许“直接下载页面上的 href”（默认关）：同源 + 非签名端点才放行（m00066 #3）
      if (settings.allowDirectHref) {
        const directUrl = pickDirectHref(probe, tab.url || ctx.pageUrl || '');
        if (directUrl) {
          let downloadId;
          try {
            downloadId = await startDownload({
              url: directUrl,
              saveAs: false,
              conflictAction: 'uniquify',
            });
          } catch (e) {
            return await finishFail(ctx, '按设置直接下载链接失败：' + String((e && e.message) || e), 'download');
          }
          const item = await searchDownload(downloadId);
          if (!item) return await finishFail(ctx, '下载没有创建成功，请稍后重试', 'download');
          await logAudit('click', 'ok', '按设置直接下载页面 href（同源、非签名端点）：' + U.sanitizeUrl(directUrl), {
            host: ctx.host,
            doi: ctx.doi,
          });
          await setRun({
            status: 'clicking',
            downloadId,
            note: '设置允许直接下载 href（已强制同源并拦截签名端点）',
            reason: '正在直接下载页面上的 PDF 链接',
          });
          await claimDownload(item, ctx);
          return { ok: true, status: 'awaiting', message: '已按设置直接下载页面上的 PDF 链接' };
        }
      }

      // 情况 C / watch-only：只监听
      if (settings.mode === 'watch-only') {
        return await startWatchInternal({
          settings,
          probe,
          lookup,
          ctx,
          reason: '设置里选择了 watch-only（只监听，不点按钮）',
        });
      }
      if (!probe.hasControl) {
        return await startWatchInternal({
          settings,
          probe,
          lookup,
          ctx,
          reason: '页面上没有找到可点的官方下载按钮',
        });
      }

      // 情况 B：点击页面上真实存在的控件。点击前先落一条意图（10 秒窗口）。
      const intent = {
        id: runId,
        runId,
        status: 'pending',
        createdAt: Date.now(),
        tabId: tab.id,
        host: ctx.host,
        doi: ctx.doi,
        arxiv: ctx.arxiv,
        siteId: ctx.siteId,
      };
      await store.set({ intent });
      await setRun({ status: 'clicking', intentAt: intent.createdAt, reason: '正在点击页面上的下载按钮' });
      const clickRes = await sendToTab(tab.id, { type: 'LIT_CLICK' });
      if (!clickRes || !clickRes.clicked) {
        await store.set({ intent: null });
        const why = (clickRes && clickRes.reason) || '页面上没有找到可点的官方下载按钮';
        const watch = await startWatchInternal({
          settings,
          probe,
          lookup,
          ctx,
          reason: why,
        });
        return { ok: true, status: 'watching', until: watch.until, message: why + '。已进入监听模式' };
      }
      await logAudit('click', 'ok', '已点击：' + (clickRes.label || clickRes.selector || '下载按钮'), {
        host: ctx.host,
        doi: ctx.doi,
      });
      await setRun({
        status: 'clicking',
        clickedLabel: clickRes.label || '',
        clickedHref: U.sanitizeUrl(clickRes.href || ''),
        reason: '已点击，等待浏览器产生下载（最多 10 秒）',
      });

      const claimed = await waitForClaim(runId, CLAIM_WINDOW_MS);
      if (!claimed) {
        // R4/§4：10 秒没认领就放弃，绝不重试
        await store.set({ intent: null });
        return await finishFail(
          ctx,
          '页面没有响应，可能需要在页面上手动点下载（已放弃本次自动下载，不会重试）',
          'download',
        );
      }
      return { ok: true, status: 'awaiting', message: '下载已开始，完成后会自动入库' };
    } catch (e) {
      const msg = e instanceof RunError ? e.message : '流程出错：' + String((e && e.message) || e);
      return await finishFail(ctx, msg, 'probe');
    } finally {
      busy = false;
    }
  }

  async function waitForClaim(runId, timeoutMs) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const got = await store.get('intent');
      const it = got.intent;
      if (it && it.runId === runId && it.status === 'claimed') return it;
      await sleep(250);
    }
    return null;
  }

  async function startWatchFlow(opts) {
    const settings = await getSettings();
    const tab = await resolveTab(opts && opts.tabId);
    const probe = await probeTab(tab, settings);
    const ctx = {
      runId: 'w' + Date.now().toString(36),
      tabId: tab.id,
      host: probe.host || U.hostOf(tab.url || ''),
      doi: U.normalizeDoi(probe.doi || '') || U.normalizeDoi(probe.url || ''),
      arxiv: String(probe.arxiv || ''),
      title: probe.title || tab.title || '',
      url: probe.url || U.sanitizeUrl(tab.url || ''),
      pageUrl: U.stripUrlQuery(tab.url || ''),
      settings,
    };
    if (probe.challenge) {
      await blockHost(ctx.host, '检测到验证页/拦截页（监听模式也不放行）', settings);
      return await finishFail(ctx, '页面是验证页或拦截页，已熔断该域名 24 小时，请勿重试', 'blocked');
    }
    const lookup = await lookupIdentifiers(ctx.doi, ctx.arxiv, settings);
    return await startWatchInternal({ settings, probe, lookup, ctx, seconds: opts && opts.seconds, reason: '用户选择仅监听' });
  }

  // ─── 事件：downloads.onCreated / onChanged ────────────────────

  async function onDownloadCreated(item) {
    try {
      if (!item || !item.id) return;
      const now = Date.now();
      const got = await store.get(['intent', 'watchers']);
      const settings = await getSettings();

      // 1) 认领当前点击意图（10 秒窗口）
      const it = got.intent;
      if (it && it.status === 'pending' && now - (it.createdAt || 0) <= CLAIM_WINDOW_MS && matchIntent(it, item)) {
        await store.set({ intent: Object.assign({}, it, { status: 'claimed', downloadId: item.id, claimedAt: now }) });
        const ctx = {
          runId: it.runId,
          host: it.host,
          doi: it.doi,
          arxiv: it.arxiv,
          title: '',
          url: '',
          lookup: null,
          settings,
        };
        ctx.lookup = await lookupIdentifiers(ctx.doi, ctx.arxiv, settings);
        await claimDownload(item, ctx);
        return;
      }

      // 2) 监听模式：用户自己点的下载，做严格归属校验（m00066 #5）
      const list = Array.isArray(got.watchers) ? got.watchers.filter((x) => x.until > now) : [];
      // 同一标签页优先；其次按归属规则跨标签页匹配（下载可能在新标签页里完成，tabId 会变）
      const sameTab = list.filter((x) => typeof item.tabId === 'number' && x.tabId === item.tabId);
      const w =
        sameTab.find((x) => matchWatcher(x, item)) ||
        list
          .slice()
          .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))
          .find((x) => matchWatcher(x, item));
      if (!w) {
        const near = sameTab.length ? sameTab : list;
        if (near.length) {
          // 有监听任务，但这条下载与当前页无关：忽略并明确提示，绝不塞进当前文献
          await logAudit('download', 'skip', '检测到未认领的下载，已忽略（来源与当前页无关）', {
            host: near[0].host,
            doi: near[0].doi,
          });
          await setRun({ note: '检测到未认领的下载，已忽略（不是当前页面的文献）' });
        }
        return;
      }
      const ctx = {
        runId: 'w' + (w.id || ''),
        host: w.host,
        doi: w.doi,
        arxiv: w.arxiv,
        title: '',
        url: '',
        lookup: w.workNo ? { online: true, found: true, workNo: w.workNo } : null,
        settings,
      };
      if (!ctx.lookup) ctx.lookup = await lookupIdentifiers(ctx.doi, ctx.arxiv, settings);
      await logAudit('download', 'ok', '监听模式认领手动下载', { host: ctx.host, doi: ctx.doi });
      await claimDownload(item, ctx);
    } catch (e) {
      console.error('[LIT] onDownloadCreated', e);
    }
  }

  async function resumeActive() {
    const got = await store.get('active');
    const active = got.active;
    if (!active || !active.downloadId) return { ok: true, resumed: false };
    if (awaitingIds.has(active.downloadId)) return { ok: true, resumed: false };
    try {
      const item = await searchDownload(active.downloadId);
      if (!item) {
        await store.set({ active: null });
        return { ok: true, resumed: false };
      }
    } catch (e) {
      return { ok: true, resumed: false };
    }
    continueAfterClaim(active.downloadId, active.ctx || {}, {
      // SW 可能在后台被回收：恢复时别用已经过期的 deadline，至少再给 30 秒
      deadline: Math.max(Number(active.deadline) || 0, Date.now() + 30 * 1000),
    }).catch(() => undefined);
    return { ok: true, resumed: true };
  }

  async function onDownloadChanged(delta) {
    try {
      const got = await store.get('active');
      const active = got.active;
      if (active && delta && delta.id === active.downloadId && (delta.state || delta.error || delta.paused)) {
        if (!awaitingIds.has(active.downloadId)) await resumeActive();
      }
      if (awaitingIds.size > 0) return; // 正在轮询，不必重复 drain
      await refreshPendingCount();
      if (pendingCount > 0) scheduleDrain(1200);
    } catch (e) {
      /* 事件回调里不抛 */
    }
  }

  // ─── 启动 / 安装后的清理与补录 ────────────────────────────────

  async function ensureDefaults() {
    const got = await store.get(['settings', 'gov', 'audit', 'pending', 'lastRun']);
    const patch = {};
    if (!got.settings) {
      patch.settings = Object.assign({}, DEFAULT_SETTINGS);
    }
    if (!got.gov && GOV) patch.gov = GOV.defaultState();
    if (!Array.isArray(got.audit)) patch.audit = [];
    if (!Array.isArray(got.pending)) patch.pending = [];
    if (!got.lastRun) patch.lastRun = { status: 'idle', ok: null, reason: '', updatedAt: Date.now() };
    if (Object.keys(patch).length) await store.set(patch);
  }

  async function cleanup() {
    try {
      chrome.action.setBadgeText({ text: '' });
    } catch (e) {
      /* 忽略 */
    }
    const now = Date.now();
    const run = await getRun();
    const activeGot = await store.get('active');
    const hasActive = !!(activeGot.active && activeGot.active.downloadId);
    if (run.status === 'watching' && run.until && run.until < now) {
      await setRun({ status: 'idle', reason: '监听已结束' });
    } else if (
      !hasActive &&
      ['probing', 'clicking', 'importing'].indexOf(run.status) >= 0 &&
      now - (run.updatedAt || 0) > 5 * 60 * 1000
    ) {
      await setRun({
        status: 'failed',
        ok: false,
        reason: '浏览器在后台回收了扩展，上次动作没有完成。请重新探测一次',
      });
    }
    const got = await store.get('watchers');
    const list = Array.isArray(got.watchers) ? got.watchers : [];
    const alive = list.filter((w) => w.until > now);
    if (alive.length !== list.length) await store.set({ watchers: alive });
    if (activeGot.active && activeGot.active.deadline && activeGot.active.deadline < now) {
      // 超时后不要直接丢掉：下载可能其实已经完成，resumeActive 会把它捡起来入库。
      // 只有下载记录真的不存在了才清理。
      try {
        const it = await searchDownload(activeGot.active.downloadId);
        if (!it) await store.set({ active: null });
      } catch (e) {
        /* 查询失败就保留，等下次唤醒 */
      }
    }
  }

  function wakeUp(reason) {
    ensureDefaults()
      .then(() => cleanup())
      .then(() => resumeActive())
      .then(() => drainPending())
      .catch((e) => console.error('[LIT] wakeUp(' + reason + ')', e));
  }

  chrome.runtime.onInstalled.addListener(() => wakeUp('installed'));
  chrome.runtime.onStartup.addListener(() => wakeUp('startup'));
  chrome.downloads.onCreated.addListener((item) => {
    onDownloadCreated(item).catch((e) => console.error('[LIT] onCreated', e));
  });
  chrome.downloads.onChanged.addListener((delta) => {
    onDownloadChanged(delta).catch((e) => console.error('[LIT] onChanged', e));
  });
  chrome.downloads.onErased.addListener(() => {
    refreshPendingCount().catch(() => undefined);
  });

  // 快捷键（Alt+Shift+D）= 用户主动触发的一次性动作，与点图标等价（R1）
  chrome.commands.onCommand.addListener((command) => {
    if (command !== 'fetch-pdf') return;
    startRun({})
      .then((r) => {
        if (r && r.ok === false) setBadge('!', '#c0392b', 8000);
      })
      .catch((e) => {
        console.error('[LIT] command', e);
        setBadge('!', '#c0392b', 8000);
      });
  });

  // ─── popup 消息 ─────────────────────────────────────────────

  async function buildContext(tabId) {
    const settings = await getSettings();
    const tab = await resolveTab(tabId);
    const probe = await probeTabSafe(tab, settings);
    const doi = U.normalizeDoi(probe.doi || '') || U.normalizeDoi((tab && tab.url) || '');
    const arxiv = String(probe.arxiv || U.arxivIdOf((tab && tab.url) || ''));
    const lookup = await lookupIdentifiers(doi, arxiv, settings);
    const gov = await getGov();
    const now = Date.now();
    const rec = GOV.reconcileBuckets(gov, now);
    const decision = GOV.decide(rec, {
      host: probe.host || U.hostOf((tab && tab.url) || ''),
      doi: doi || (arxiv ? 'arxiv:' + arxiv : ''),
      now,
      settings,
    });
    const entry = GOV.hostEntry(rec, probe.host || U.hostOf((tab && tab.url) || ''));
    const domainToday = entry && entry.dayKey === U.dayKey(now) ? entry.dayCount : 0;
    const run = await getRun();
    await refreshPendingCount();
    return {
      ok: true,
      tab: pubTab(tab),
      probe,
      doi,
      arxiv,
      lookup: pubLookup(lookup),
      settings: {
        mode: settings.mode,
        watchSeconds: settings.watchSeconds,
        allowDirectHref: settings.allowDirectHref,
        keepCopy: settings.keepCopy,
        serviceBase: settings.serviceBase,
      },
      gov: {
        pausedUntil: rec.pausedUntil,
        holdUntil: rec.holdUntil,
        cooldownUntil: GOV.cooldownUntil(rec, probe.host || ''),
        dayCount: rec.dayCount,
        dayKey: rec.dayKey,
        hourCount: rec.hourCount,
        hourKey: rec.hourKey,
        domainCount: domainToday,
        lastTs: rec.lastTs,
      },
      caps: {
        dayCap: settings.dayCap,
        hourCap: settings.hourCap,
        domainDayCap: settings.domainDayCap,
        globalIntervalMs: settings.globalIntervalMs,
        domainIntervalMs: settings.domainIntervalMs,
      },
      decision,
      run,
      pendingCount,
    };
  }

  async function handleMessage(msg, sender) {
    if (!sender || sender.id !== chrome.runtime.id) return { ok: false, error: '未知来源' };
    const type = msg && msg.type;
    switch (type) {
      case 'LIT_CONTEXT':
        return await buildContext(msg.tabId);
      case 'LIT_PROBE': {
        const settings = await getSettings();
        const tab = await resolveTab(msg.tabId);
        const probe = await probeTabSafe(tab, settings);
        return { ok: true, tab: pubTab(tab), probe };
      }
      case 'LIT_RUN':
        return await startRun({ tabId: msg.tabId });
      case 'LIT_WATCH':
        try {
          return await startWatchFlow({ tabId: msg.tabId, seconds: msg.seconds });
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e) };
        }
      case 'LIT_PAUSE_24H': {
        const until = Date.now() + 24 * 3600 * 1000;
        await updateGov((s) => Object.assign({}, s, { pausedUntil: until }));
        await logAudit('refused', 'skip', '用户手动暂停 24 小时', {});
        return { ok: true, pausedUntil: until };
      }
      case 'LIT_RESUME': {
        await updateGov((s) => Object.assign({}, s, { pausedUntil: 0 }));
        return { ok: true };
      }
      case 'LIT_DRAIN': {
        const r = await drainPending();
        return r;
      }
      case 'LIT_SERVICE_PING': {
        // 设置页用：只 ping 本机服务，用来显示“服务在线/未启动”。
        // 网络请求仍然集中在 background（设置页自己不发请求）。
        const settings = await getSettings();
        try {
          const res = await fetchWithTimeout(settings.serviceBase + '/api/works/lookup?doi=', {}, 3000);
          return { ok: true, online: res.status >= 200 && res.status < 400, status: res.status };
        } catch (e) {
          return { ok: true, online: false, status: 0, error: '本机服务未启动' };
        }
      }
      case 'LIT_CLEAR_INTENT': {
        await store.set({ intent: null });
        return { ok: true };
      }
      default:
        return { ok: false, error: '不支持的消息类型：' + String(type) };
    }
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    handleMessage(msg, sender)
      .then((r) => sendResponse(r))
      .catch((e) =>
        sendResponse({ ok: false, error: String((e && e.message) || e) }),
      );
    return true; // 异步响应
  });

  // SW 每次被唤醒都顺手把未完成的活捡起来（幂等）
  refreshPendingCount().catch(() => undefined);
  resumeActive().catch(() => undefined);

  if (typeof module !== 'undefined' && module.exports) module.exports = { notLoaded: false };
})();
