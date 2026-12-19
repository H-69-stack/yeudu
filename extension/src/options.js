/**
 * options.js —— 设置页（classic script）
 *
 * 只读写 chrome.storage.local，自身不发任何网络请求；服务探测通过
 * background 的 LIT_SERVICE_PING 完成（请求只发往本机 127.0.0.1/localhost）。
 * 额度/间隔统一交给 governor.clampSettingsDetailed 夹一遍：用户只能调低，不能调高。
 */
(function () {
  'use strict';

  const U = globalThis.LIT.util;
  const GOV = globalThis.LIT.governor;
  const $ = (id) => document.getElementById(id);

  const DEFAULT_SETTINGS = Object.assign({}, GOV.DEFAULTS, {
    serviceBase: 'http://127.0.0.1:7317',
    mode: 'auto-click',
    watchSeconds: 120,
    keepCopy: true,
    allowDirectHref: false,
  });

  const ACTION_LABEL = {
    probe: '探测',
    click: '点击',
    download: '下载',
    import: '入库',
    blocked: '熔断',
    refused: '拒绝',
  };

  const LOCAL_RE = /^http:\/\/(127\.0\.0\.1|localhost):7317\/?$/;

  // ─── 基础封装 ───────────────────────────────────────────────

  function get(keys) {
    return new Promise((resolve) => {
      chrome.storage.local.get(keys, (got) => {
        if (chrome.runtime.lastError) return resolve({});
        resolve(got || {});
      });
    });
  }

  function set(obj) {
    return new Promise((resolve) => {
      chrome.storage.local.set(obj, () => resolve(!chrome.runtime.lastError));
    });
  }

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

  function msg(text, kind) {
    const el = $('saveMsg');
    el.textContent = text || '';
    el.className = 'save-msg' + (kind ? ' ' + kind : '');
    if (text) {
      clearTimeout(msg._timer);
      msg._timer = setTimeout(() => {
        el.textContent = '';
        el.className = 'save-msg';
      }, 9000);
    }
  }

  // ─── 表单 ↔ 设置 ────────────────────────────────────────────

  function fillForm(settings, gov, paused) {
    $('serviceBase').value = settings.serviceBase;
    $('mode').value = settings.mode === 'watch-only' ? 'watch-only' : 'auto-click';
    $('watchSeconds').value = Math.round(settings.watchSeconds / 10) * 10;
    $('keepCopy').checked = settings.keepCopy !== false;
    $('allowDirectHref').checked = settings.allowDirectHref === true;

    $('hourCap').value = settings.hourCap;
    $('dayCap').value = settings.dayCap;
    $('domainDayCap').value = settings.domainDayCap;
    $('globalIntervalSec').value = Math.round(settings.globalIntervalMs / 1000);
    $('domainIntervalSec').value = Math.round(settings.domainIntervalMs / 1000);

    // 暂停：gov.pausedUntil 在将来才算“已暂停”
    $('paused').checked = paused;
  }

  function readForm() {
    const base = String($('serviceBase').value || '').trim().replace(/\/+$/, '');
    const raw = {
      globalIntervalMs: Number($('globalIntervalSec').value) * 1000,
      domainIntervalMs: Number($('domainIntervalSec').value) * 1000,
      hourCap: Number($('hourCap').value),
      dayCap: Number($('dayCap').value),
      domainDayCap: Number($('domainDayCap').value),
    };
    const { settings, adjustments } = GOV.clampSettingsDetailed(raw);

    settings.serviceBase = LOCAL_RE.test(base) ? base.replace(/\/+$/, '') : DEFAULT_SETTINGS.serviceBase;
    settings.mode = $('mode').value === 'watch-only' ? 'watch-only' : 'auto-click';
    settings.watchSeconds = Math.max(30, Math.min(300, Math.round(Number($('watchSeconds').value) / 10) * 10 || 120));
    settings.keepCopy = $('keepCopy').checked;
    settings.allowDirectHref = $('allowDirectHref').checked;

    return { settings, adjustments, base, baseOk: LOCAL_RE.test(base) };
  }

  function adjustmentsText(adjustments) {
    return adjustments
      .map((a) => a.label + '（' + String(a.from) + ' → ' + String(a.to) + '）：' + a.reason)
      .join('；');
  }

  // ─── 渲染 ───────────────────────────────────────────────────

  async function refreshServiceBadge(base) {
    const badge = $('serviceBadge');
    badge.className = 'badge';
    badge.textContent = '服务检测中…';
    if (!LOCAL_RE.test(String(base || '').replace(/\/+$/, ''))) {
      badge.className = 'badge bad';
      badge.textContent = '地址无效';
      return;
    }
    // 设置页自己不发网络请求：让 background 去 ping 本机服务
    const res = await send({ type: 'LIT_SERVICE_PING' });
    if (res && res.ok && res.online) {
      badge.className = 'badge ok';
      badge.textContent = '服务在线';
    } else if (res && res.ok && res.status) {
      badge.className = 'badge bad';
      badge.textContent = '服务异常（HTTP ' + res.status + '）';
    } else {
      badge.className = 'badge bad';
      badge.textContent = '服务未启动';
    }
  }

  async function refreshPending() {
    const got = await get('pending');
    const list = Array.isArray(got.pending) ? got.pending : [];
    $('pendingText').textContent = list.length + ' 条';
    $('btnDrain').disabled = list.length === 0;
  }

  async function refreshAudit() {
    const got = await get('audit');
    const list = Array.isArray(got.audit) ? got.audit : [];
    const body = $('auditBody');
    body.textContent = '';
    if (!list.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 6;
      td.className = 'empty';
      td.textContent = '暂无记录';
      tr.appendChild(td);
      body.appendChild(tr);
      return;
    }
    const rows = list.slice(0, 200);
    for (const e of rows) {
      const tr = document.createElement('tr');
      const t = document.createElement('td');
      t.textContent = U.shortTime(e.ts || 0);
      const host = document.createElement('td');
      host.textContent = e.host || '—';
      const doi = document.createElement('td');
      doi.className = 'mono';
      doi.textContent = e.doi || '—';
      const action = document.createElement('td');
      action.textContent = ACTION_LABEL[e.action] || e.action || '—';
      const result = document.createElement('td');
      result.textContent = e.result || '—';
      if (e.result === 'fail') result.className = 'fail';
      else if (e.result === 'skip') result.className = 'skip';
      const detail = document.createElement('td');
      detail.textContent = e.detail || '';
      tr.appendChild(t);
      tr.appendChild(host);
      tr.appendChild(doi);
      tr.appendChild(action);
      tr.appendChild(result);
      tr.appendChild(detail);
      body.appendChild(tr);
    }
  }

  async function loadAll() {
    const got = await get(['settings', 'gov', 'pending', 'audit']);
    const saved = got.settings || {};
    // clampSettings 只返回 governor 的 8 个键，非额度项必须单独合并
    const settings = Object.assign({}, DEFAULT_SETTINGS, saved, GOV.clampSettings(saved));
    // 非额度项不受 clamp 影响，这里再兜一层
    settings.serviceBase = LOCAL_RE.test(String(settings.serviceBase || '').replace(/\/+$/, ''))
      ? String(settings.serviceBase).replace(/\/+$/, '')
      : DEFAULT_SETTINGS.serviceBase;
    settings.mode = settings.mode === 'watch-only' ? 'watch-only' : 'auto-click';
    settings.watchSeconds = Math.max(30, Math.min(300, Number(settings.watchSeconds) || 120));
    settings.keepCopy = settings.keepCopy !== false;
    settings.allowDirectHref = settings.allowDirectHref === true;

    const gov = got.gov || {};
    const paused = Number(gov.pausedUntil) > Date.now();
    fillForm(settings, gov, paused);
    await refreshServiceBadge(settings.serviceBase);
    await refreshPending();
    await refreshAudit();
  }

  // ─── 动作 ───────────────────────────────────────────────────

  async function onSave() {
    const { settings, adjustments, base, baseOk } = readForm();
    const old = await get('gov');
    const gov = Object.assign({}, old.gov || {});
    const now = Date.now();
    const wasPaused = Number(old.gov && old.gov.pausedUntil) > now;
    const wantPaused = $('paused').checked;
    if (wantPaused && !wasPaused) gov.pausedUntil = now + 24 * 3600 * 1000;
    if (!wantPaused && wasPaused) gov.pausedUntil = 0;

    const ok = await set({ settings });
    if (!ok) return msg('保存失败：无法写入本地存储', 'bad');
    if (wantPaused !== wasPaused) await set({ gov });

    fillForm(settings, gov, wantPaused);
    await refreshServiceBadge(settings.serviceBase);
    await refreshAudit();

    if (!baseOk) {
      msg('服务地址无效，已回落到 ' + DEFAULT_SETTINGS.serviceBase + '；其它设置已保存', 'warn');
    } else if (adjustments.length) {
      msg('已保存；' + adjustmentsText(adjustments), 'warn');
    } else {
      msg('已保存', 'ok');
    }
  }

  async function onReset() {
    if (!confirm('恢复全部默认设置？额度、模式、监听时长都会回到默认值，审计日志不受影响。')) return;
    const settings = Object.assign({}, DEFAULT_SETTINGS);
    await set({ settings, gov: Object.assign({}, (await get('gov')).gov || {}, { pausedUntil: 0 }) });
    await loadAll();
    msg('已恢复默认设置', 'ok');
  }

  async function onExport() {
    const got = await get('audit');
    const list = Array.isArray(got.audit) ? got.audit : [];
    const payload = {
      exportedAt: new Date().toISOString(),
      count: list.length,
      audit: list,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'lit-audit-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    msg('已导出 ' + list.length + ' 条审计记录', 'ok');
  }

  async function onClear() {
    if (!confirm('清空全部审计日志？此操作不可撤销。')) return;
    await set({ audit: [] });
    await refreshAudit();
    msg('审计日志已清空', 'ok');
  }

  async function onDrain() {
    const btn = $('btnDrain');
    btn.disabled = true;
    const res = await send({ type: 'LIT_DRAIN' });
    btn.disabled = false;
    await refreshPending();
    await refreshAudit();
    if (!res || res.ok === false) {
      msg('补录失败：' + ((res && res.error) || '未知错误'), 'bad');
      return;
    }
    msg(
      '补录完成：成功 ' + (res.imported || 0) + ' 条，失败 ' + (res.failed || 0) + ' 条，剩余 ' + (res.left || 0) + ' 条',
      res.failed ? 'warn' : 'ok',
    );
  }

  // ─── 绑定 ───────────────────────────────────────────────────

  $('btnSave').addEventListener('click', () => onSave().catch((e) => msg('保存失败：' + String(e && e.message || e), 'bad')));
  $('btnReset').addEventListener('click', () => onReset().catch(() => msg('恢复默认失败', 'bad')));
  $('btnExport').addEventListener('click', () => onExport().catch(() => msg('导出失败', 'bad')));
  $('btnClear').addEventListener('click', () => onClear().catch(() => msg('清空失败', 'bad')));
  $('btnDrain').addEventListener('click', () => onDrain().catch(() => msg('补录失败', 'bad')));

  loadAll().catch((e) => msg('读取设置失败：' + String((e && e.message) || e), 'bad'));
})();
