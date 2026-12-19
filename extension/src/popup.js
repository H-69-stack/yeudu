/**
 * popup.js —— 弹窗渲染与按钮（classic script；只通过消息与 background 通信）
 *
 * 红线：弹窗自己不联网、不注入页面、不读页面 DOM，所有信息都来自 background
 * 的 LIT_CONTEXT（background 已经做过探测与库查询）。
 */
(function () {
  'use strict';

  const U = globalThis.LIT.util;
  const $ = (id) => document.getElementById(id);

  const ACTION_LABEL = {
    probe: '探测',
    click: '点击',
    download: '下载',
    import: '入库',
    blocked: '熔断',
    refused: '拒绝',
  };

  const RUNNING = ['probing', 'clicking', 'awaiting', 'importing'];

  let ctx = null;
  let pollTimer = 0;
  let tickTimer = 0;
  let busy = false;

  // ─── 消息封装 ───────────────────────────────────────────────

  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          const err = chrome.runtime.lastError;
          if (err) resolve({ ok: false, error: err.message || String(err) });
          else resolve(res || { ok: false, error: '后台没有响应' });
        });
      } catch (e) {
        resolve({ ok: false, error: String((e && e.message) || e) });
      }
    });
  }

  // ─── 加载与轮询 ─────────────────────────────────────────────

  async function load(showLoading) {
    if (showLoading) {
      $('loading').hidden = false;
      $('app').hidden = true;
      $('loading').textContent = '正在读取页面…';
    }
    const res = await send({ type: 'LIT_CONTEXT' });
    if (!res || res.ok !== true) {
      const msg = (res && res.error) || '读取当前页面失败';
      $('loading').hidden = false;
      $('app').hidden = true;
      $('loading').textContent = msg + '（请先切回目标页面再打开扩展）';
      return;
    }
    ctx = res;
    $('loading').hidden = true;
    $('app').hidden = false;
    render();
    await renderAudit();
    schedulePoll();
  }

  function schedulePoll() {
    clearTimeout(pollTimer);
    if (!ctx) return;
    const st = (ctx.run && ctx.run.status) || 'idle';
    if (RUNNING.indexOf(st) >= 0) {
      pollTimer = setTimeout(() => {
        load(false);
      }, 1200);
    }
  }

  // ─── 渲染 ───────────────────────────────────────────────────

  function pct(count, cap) {
    const c = Number(count) || 0;
    const m = Number(cap) || 0;
    if (m <= 0) return 0;
    return Math.max(0, Math.min(100, Math.round((c / m) * 100)));
  }

  function setBar(barId, numId, count, cap, unit) {
    const bar = $(barId);
    const num = $(numId);
    const p = pct(count, cap);
    bar.style.width = p + '%';
    bar.className = p >= 100 ? 'full' : p >= 80 ? 'warn' : '';
    num.textContent = (Number(count) || 0) + '/' + (Number(cap) || 0) + (unit || '');
  }

  function impactText(work) {
    if (!work) return '';
    const raw = work.impactFactor != null ? work.impactFactor : work.impact;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return '';
    return String(Math.round(n * 10) / 10);
  }

  function renderLookup() {
    const lk = ctx.lookup || {};
    const main = $('lookupMain');
    const sub = $('lookupSub');
    main.className = 'lookup-main';
    sub.textContent = '';
    if (!lk.online) {
      main.classList.add('offline');
      main.textContent = '本机服务未启动';
      sub.textContent = '仍可下载，只是不入库';
      return;
    }
    if (!lk.found) {
      main.classList.add('miss');
      main.textContent = '库里没有这条';
      sub.textContent = '只下载，不入库';
      return;
    }
    main.classList.add('hit');
    const work = lk.work || {};
    const impact = impactText(work);
    const hasPdf = !!lk.asset;
    main.textContent = '库内' + (impact ? ' ' + impact : '') + ' · ' + (hasPdf ? '已有 PDF' : '无 PDF');
    const bits = [];
    if (work.title) bits.push(U.truncate(String(work.title), 46));
    if (work.year) bits.push(String(work.year));
    if (lk.asset && lk.asset.pageCount) bits.push(lk.asset.pageCount + ' 页');
    sub.textContent = bits.join(' · ');
  }

  function fmtCountdown(ms) {
    return U.hhmmss(Math.max(0, ms));
  }

  function updateAlertAndButtons() {
    const gov = ctx.gov || {};
    const caps = ctx.caps || {};
    const probe = ctx.probe || {};
    const run = ctx.run || {};
    const now = Date.now();
    const alert = $('alert');
    const msgs = [];
    let blockedByTime = false;

    if (gov.pausedUntil > now) {
      msgs.push('已手动暂停，剩余 ' + fmtCountdown(gov.pausedUntil - now) + '（可在下方恢复）');
      blockedByTime = true;
    }
    if (gov.holdUntil > now) {
      msgs.push('熔断中：此前被站点拦截，全部下载暂停 ' + fmtCountdown(gov.holdUntil - now));
      blockedByTime = true;
    }
    if (gov.cooldownUntil > now) {
      msgs.push('本域冷却中，剩余 ' + fmtCountdown(gov.cooldownUntil - now) + '（被拦后 24 小时冷却）');
      blockedByTime = true;
    }

    const running = RUNNING.indexOf(run.status) >= 0;
    let disabled = false;
    let reason = '';

    if (probe.ok === false) {
      disabled = true;
      reason = probe.error || '读不到当前页面';
    } else if (probe.redirectOnly) {
      disabled = true;
      reason = '这是 DOI 跳转页，请到出版商页面再点一次';
    } else if (blockedByTime) {
      disabled = true;
      reason = '';
    } else if (busy || running) {
      disabled = true;
      reason = '上一次动作还在进行中…';
    } else if (ctx.decision && ctx.decision.allow === false) {
      disabled = true;
      reason = ctx.decision.reason || '当前不可下载';
    }

    if (reason && !blockedByTime) msgs.push(reason);

    if (msgs.length) {
      alert.hidden = false;
      alert.textContent = msgs.join('；');
      alert.className = 'alert';
    } else {
      alert.hidden = true;
      alert.textContent = '';
    }

    $('btnRun').disabled = disabled;
    $('btnRun').textContent = running ? '处理中…' : '下载并入库';

    const watchSeconds = (ctx.settings && ctx.settings.watchSeconds) || 120;
    $('btnWatch').textContent = '仅监听手动下载 ' + watchSeconds + 's';
    $('btnPause').textContent = gov.pausedUntil > now ? '恢复下载' : '暂停 24 小时';

    const note = $('runNote');
    const text = runNoteText(run, probe);
    if (text) {
      note.hidden = false;
      note.textContent = text;
    } else {
      note.hidden = true;
      note.textContent = '';
    }
  }

  function runNoteText(run, probe) {
    const st = run.status || 'idle';
    const now = Date.now();
    if (st === 'watching') {
      const left = (run.until || 0) - now;
      return '仅监听中（不点按钮、不联网），剩余 ' + fmtCountdown(left);
    }
    if (st === 'probing') return '正在读取页面（不联网）…';
    if (st === 'clicking') return '正在点击页面上的官方下载按钮…';
    if (st === 'awaiting') return '已发起下载，等待完成（最多 180 秒，兼容“另存为”对话框）…';
    if (st === 'importing') return '下载完成，正在复制入库…';
    if (st === 'done') return run.message || '完成';
    if (st === 'failed') return '失败：' + (run.reason || run.message || '未知原因');
    if (st === 'idle' && run.message) return run.message;
    if (probe && probe.ok === false) return '';
    return '';
  }

  function render() {
    const probe = ctx.probe || {};
    const tab = ctx.tab || {};
    const gov = ctx.gov || {};
    const caps = ctx.caps || {};

    const host = probe.host || tab.host || '';
    $('domain').textContent = host || '当前页面';

    const title = probe.title || tab.title || '（无标题）';
    $('pageTitle').textContent = U.truncate(String(title), 120);
    $('pageTitle').title = String(title);

    const doi = ctx.doi || '';
    $('doi').textContent = doi ? 'DOI: ' + doi : ctx.arxiv ? 'arXiv: ' + ctx.arxiv : '未检测到 DOI';

    renderLookup();
    setBar('barDay', 'numDay', gov.dayCount, caps.dayCap);
    setBar('barHour', 'numHour', gov.hourCount, caps.hourCap);
    setBar('barDomain', 'numDomain', gov.domainCount, caps.domainDayCap);
    updateAlertAndButtons();
  }

  // ─── 审计 ───────────────────────────────────────────────────

  function loadAudit() {
    return new Promise((resolve) => {
      chrome.storage.local.get('audit', (got) => {
        if (chrome.runtime.lastError) return resolve([]);
        resolve(Array.isArray(got && got.audit) ? got.audit : []);
      });
    });
  }

  async function renderAudit() {
    const list = (await loadAudit()).slice(0, 3);
    const box = $('auditList');
    if (!list.length) {
      box.innerHTML = '<li class="audit-empty">暂无记录</li>';
      return;
    }
    box.innerHTML = list
      .map((e) => {
        const tag = ACTION_LABEL[e.action] || e.action || '记录';
        const detail = U.esc(U.truncate(String(e.detail || ''), 60));
        const time = U.esc(U.shortTime(e.ts || 0));
        const cls = e.result === 'fail' ? ' style="color:#c0392b"' : e.result === 'skip' ? ' style="color:#8a929c"' : '';
        return '<li title="' + U.esc(e.detail || '') + '"><span class="t">' + time + '</span><span class="d"' + cls + '><span class="tag">' + U.esc(tag) + '</span> ' + detail + '</span></li>';
      })
      .join('');
  }

  // ─── 倒计时 ─────────────────────────────────────────────────

  function startTick() {
    clearInterval(tickTimer);
    tickTimer = setInterval(() => {
      if (!ctx) return;
      updateAlertAndButtons();
    }, 1000);
  }

  // ─── 按钮 ───────────────────────────────────────────────────

  function guardProbeOk() {
    if (!ctx || !ctx.probe || ctx.probe.ok === false) {
      return '读不到当前页面，请先切回目标页面再打开扩展';
    }
    if (ctx.probe.redirectOnly) return '这是 DOI 跳转页，请到出版商页面再操作';
    return '';
  }

  async function onRun() {
    const bad = guardProbeOk();
    if (bad) {
      ctx.probe = Object.assign({}, ctx.probe, { ok: false, error: bad });
      updateAlertAndButtons();
      return;
    }
    busy = true;
    updateAlertAndButtons();
    const res = await send({ type: 'LIT_RUN', tabId: ctx.tab && ctx.tab.id });
    busy = false;
    if (!res || res.ok === false) {
      $('alert').hidden = false;
      $('alert').className = 'alert';
      $('alert').textContent = (res && res.error) || '启动失败';
      updateAlertAndButtons();
      return;
    }
    await load(false);
  }

  async function onWatch() {
    const bad = guardProbeOk();
    if (bad) {
      $('alert').hidden = false;
      $('alert').className = 'alert';
      $('alert').textContent = bad;
      return;
    }
    busy = true;
    updateAlertAndButtons();
    const seconds = (ctx.settings && ctx.settings.watchSeconds) || 120;
    const res = await send({ type: 'LIT_WATCH', tabId: ctx.tab && ctx.tab.id, seconds });
    busy = false;
    if (!res || res.ok === false) {
      $('alert').hidden = false;
      $('alert').className = 'alert';
      $('alert').textContent = (res && res.error) || '启动监听失败';
      return;
    }
    await load(false);
  }

  async function onPauseToggle() {
    const paused = ctx && ctx.gov && ctx.gov.pausedUntil > Date.now();
    $('btnPause').disabled = true;
    const res = await send({ type: paused ? 'LIT_RESUME' : 'LIT_PAUSE_24H' });
    $('btnPause').disabled = false;
    if (!res || res.ok === false) {
      $('alert').hidden = false;
      $('alert').className = 'alert';
      $('alert').textContent = (res && res.error) || '操作失败';
      return;
    }
    await load(false);
  }

  async function onProbe() {
    $('btnProbe').disabled = true;
    await load(true);
    $('btnProbe').disabled = false;
  }

  function bind() {
    $('btnRun').addEventListener('click', onRun);
    $('btnWatch').addEventListener('click', onWatch);
    $('btnProbe').addEventListener('click', onProbe);
    $('btnPause').addEventListener('click', onPauseToggle);
    $('btnOptions').addEventListener('click', () => {
      try {
        chrome.runtime.openOptionsPage();
      } catch (e) {
        /* 忽略 */
      }
    });
  }

  bind();
  startTick();
  load(true);
})();
