'use strict';

/**
 * governor.test.cjs —— 调速器单测（node --test test/*.test.cjs）
 *
 * 覆盖 DESIGN §5：
 *  - 9 种拒绝 kind + ok；
 *  - 判定优先级（paused → hold → cooldown → duplicate → day-cap → hour-cap
 *    → domain-cap → interval → domain-interval）；
 *  - 额度只能调低（R5 硬上限 clamp）；
 *  - 跨日/跨小时按本地时间（Asia/Shanghai）切桶，不按 UTC。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const U = require('../src/lib/util.js');
require('../src/lib/governor.js');
const GOV = require('../src/lib/governor.js');

const NOW = Date.parse('2026-11-04T10:00:00+08:00'); // 北京时间 10:00，避开日界
const TODAY = U.dayKey(NOW);
const HOUR = U.hourKey(NOW);
const MIN = 60 * 1000;
const HOUR_MS = 60 * MIN;
const DAY = 24 * HOUR_MS;

function fresh(over) {
  return Object.assign(GOV.defaultState(), over || {});
}

function hostEntryOf(over) {
  return Object.assign({ lastTs: 0, dayCount: 0, dayKey: TODAY, cooldownUntil: 0 }, over || {});
}

// ─── 9 种 kind + ok ────────────────────────────────────────────

test('ok：全新状态允许下载', () => {
  const r = GOV.decide(fresh(), { host: 'link.springer.com', doi: '10.1007/s001', now: NOW });
  assert.equal(r.allow, true);
  assert.equal(r.kind, 'ok');
  assert.equal(r.waitMs, 0);
  assert.match(r.reason, /可以下载/);
});

test('paused：手动暂停期间拒绝', () => {
  const r = GOV.decide(fresh({ pausedUntil: NOW + 5 * MIN }), { host: 'x.org', now: NOW });
  assert.equal(r.allow, false);
  assert.equal(r.kind, 'paused');
  assert.equal(r.waitMs, 5 * MIN);
  assert.match(r.reason, /手动暂停/);
});

test('hold：被拦后的全局熔断', () => {
  const r = GOV.decide(fresh({ holdUntil: NOW + 30 * MIN }), { host: 'x.org', now: NOW });
  assert.equal(r.kind, 'hold');
  assert.equal(r.waitMs, 30 * MIN);
  assert.match(r.reason, /熔断/);
});

test('cooldown：该域冷却（含同站点子域共享）', () => {
  const st = fresh({
    hosts: {
      'www.sciencedirect.com': hostEntryOf({ cooldownUntil: NOW + HOUR_MS }),
    },
  });
  const r = GOV.decide(st, { host: 'sciencedirect.com', now: NOW });
  assert.equal(r.kind, 'cooldown');
  assert.equal(r.waitMs, HOUR_MS);
});

test('duplicate：同一 DOI 在去重期内拒绝', () => {
  const doi = '10.1000/XYZ';
  const key = U.doiKey(doi);
  const st = fresh({ dois: { [key]: NOW - DAY } });
  const r = GOV.decide(st, { host: 'x.org', doi, now: NOW });
  assert.equal(r.kind, 'duplicate');
  assert.equal(r.allow, false);
  assert.ok(r.waitMs > 0);
  assert.match(r.reason, /180 天/);
});

test('day-cap：每日额度用完', () => {
  const st = fresh({ dayKey: TODAY, dayCount: 20 });
  const r = GOV.decide(st, { host: 'x.org', now: NOW });
  assert.equal(r.kind, 'day-cap');
  assert.match(r.reason, /20\/20/);
});

test('hour-cap：每小时额度用完', () => {
  const st = fresh({ hourKey: HOUR, hourCount: 6 });
  const r = GOV.decide(st, { host: 'x.org', now: NOW });
  assert.equal(r.kind, 'hour-cap');
  assert.match(r.reason, /6\/6/);
});

test('domain-cap：单域每日额度用完', () => {
  const st = fresh({
    hosts: { 'sciencedirect.com': hostEntryOf({ dayCount: 8 }) },
  });
  const r = GOV.decide(st, { host: 'www.sciencedirect.com', now: NOW });
  assert.equal(r.kind, 'domain-cap');
  assert.match(r.reason, /8\/8/);
});

test('interval：距上次下载不足全局最小间隔', () => {
  const st = fresh({ lastTs: NOW - 10 * 1000 });
  const r = GOV.decide(st, { host: 'x.org', now: NOW });
  assert.equal(r.kind, 'interval');
  assert.equal(r.waitMs, 35 * 1000); // 45s - 10s
});

test('domain-interval：同域两次下载间隔不足', () => {
  const st = fresh({
    hosts: { 'x.org': hostEntryOf({ lastTs: NOW - 60 * 1000 }) },
  });
  const r = GOV.decide(st, { host: 'x.org', now: NOW });
  assert.equal(r.kind, 'domain-interval');
  assert.equal(r.waitMs, 60 * 1000); // 120s - 60s
});

// ─── 判定优先级 ────────────────────────────────────────────────

test('优先级：paused > hold > cooldown > duplicate', () => {
  const doi = '10.1000/pri';
  const base = {
    pausedUntil: NOW + 1 * MIN,
    holdUntil: NOW + 2 * MIN,
    hosts: { 'x.org': hostEntryOf({ cooldownUntil: NOW + 3 * MIN }) },
    dois: { [U.doiKey(doi)]: NOW - 1 * DAY },
  };
  assert.equal(GOV.decide(fresh(base), { host: 'x.org', doi, now: NOW }).kind, 'paused');
  const noPause = Object.assign({}, base, { pausedUntil: 0 });
  assert.equal(GOV.decide(fresh(noPause), { host: 'x.org', doi, now: NOW }).kind, 'hold');
  const noHold = Object.assign({}, base, { pausedUntil: 0, holdUntil: 0 });
  assert.equal(GOV.decide(fresh(noHold), { host: 'x.org', doi, now: NOW }).kind, 'cooldown');
  const noCooldown = Object.assign({}, base, {
    pausedUntil: 0, holdUntil: 0, hosts: {}, dayCount: 20, hourCount: 6, lastTs: NOW - 1000,
  });
  assert.equal(GOV.decide(fresh(noCooldown), { host: 'x.org', doi, now: NOW }).kind, 'duplicate');
});

test('优先级：day-cap > hour-cap > domain-cap > interval', () => {
  const capState = fresh({
    dayKey: TODAY,
    dayCount: 20,
    hourKey: HOUR,
    hourCount: 6,
    hosts: { 'x.org': hostEntryOf({ dayCount: 8, lastTs: NOW - 1000 }) },
    lastTs: NOW - 1000,
  });
  assert.equal(GOV.decide(capState, { host: 'x.org', now: NOW }).kind, 'day-cap');

  const noDay = Object.assign({}, capState, { dayCount: 0 });
  assert.equal(GOV.decide(fresh(noDay), { host: 'x.org', now: NOW }).kind, 'hour-cap');

  const noHour = Object.assign({}, capState, { dayCount: 0, hourCount: 0 });
  assert.equal(GOV.decide(fresh(noHour), { host: 'x.org', now: NOW }).kind, 'domain-cap');

  const noDomain = Object.assign({}, capState, {
    dayCount: 0, hourCount: 0, hosts: { 'x.org': hostEntryOf({ lastTs: NOW - 1000 }) }, lastTs: NOW - 1000,
  });
  assert.equal(GOV.decide(fresh(noDomain), { host: 'x.org', now: NOW }).kind, 'interval');
});

test('优先级：全局 interval 先于同域 interval', () => {
  const st = fresh({
    lastTs: NOW - 10 * 1000,
    hosts: { 'x.org': hostEntryOf({ lastTs: NOW - 60 * 1000 }) },
  });
  assert.equal(GOV.decide(st, { host: 'x.org', now: NOW }).kind, 'interval');
});

// ─── 硬上限 clamp（R5）────────────────────────────────────────

test('clamp：额度只能调低，调高一律收紧到默认上限', () => {
  const { settings, adjustments } = GOV.clampSettingsDetailed({ hourCap: 12, dayCap: 40, domainDayCap: 15 });
  assert.equal(settings.hourCap, 6);
  assert.equal(settings.dayCap, 20);
  assert.equal(settings.domainDayCap, 8);
  assert.equal(adjustments.length, 3);
  for (const a of adjustments) assert.match(a.reason, /只能调低/);
});

test('clamp：间隔/冷却有硬下限', () => {
  const s = GOV.clampSettings({
    globalIntervalMs: 1,
    domainIntervalMs: 1,
    cooldownMs: 1,
    holdMs: 1,
    duplicateWindowMs: 1,
  });
  assert.equal(s.globalIntervalMs, 20 * 1000);
  assert.equal(s.domainIntervalMs, 45 * 1000);
  assert.equal(s.cooldownMs, 6 * HOUR_MS);
  assert.equal(s.holdMs, 10 * MIN);
  assert.equal(s.duplicateWindowMs, 30 * DAY);
});

test('clamp：调低额度是允许的，非数字回落默认', () => {
  const s = GOV.clampSettings({ hourCap: 2, dayCap: 5, domainDayCap: 1, globalIntervalMs: 'abc' });
  assert.equal(s.hourCap, 2);
  assert.equal(s.dayCap, 5);
  assert.equal(s.domainDayCap, 1);
  assert.equal(s.globalIntervalMs, GOV.DEFAULTS.globalIntervalMs);
});

test('clamp：上限不超过输入合法上界', () => {
  const s = GOV.clampSettings({ globalIntervalMs: 99999999, domainIntervalMs: 99999999 });
  assert.equal(s.globalIntervalMs, 15 * MIN);
  assert.equal(s.domainIntervalMs, 30 * MIN);
});

// ─── 时区（m00066 #1）────────────────────────────────────────

test('时区：北京时间 00:30 属于新的一天，不落到 UTC 前一天', () => {
  const t = Date.parse('2026-11-04T16:30:00Z'); // = 2026-11-05 00:30 +08:00
  assert.equal(U.dayKey(t, 480), '2026-11-05');
  assert.equal(U.hourKey(t, 480), '2026-11-05T00');
  assert.equal(U.dayKey(Date.parse('2026-11-04T15:59:00Z'), 480), '2026-11-04');
  assert.equal(U.hourKey(Date.parse('2026-11-04T15:59:00Z'), 480), '2026-11-04T23');
});

// ─── 记账 / 熔断 / 桶重置 ─────────────────────────────────────

test('afterDownload：计数 +1、不改入参、记录 DOI', () => {
  const st = fresh();
  const snapshot = JSON.parse(JSON.stringify(st));
  const next = GOV.afterDownload(st, { host: 'x.org', doi: '10.1000/abc', now: NOW });
  assert.deepEqual(st, snapshot, '入参被修改了');
  assert.equal(next.dayCount, 1);
  assert.equal(next.hourCount, 1);
  assert.equal(next.lastTs, NOW);
  assert.equal(next.hosts['x.org'].dayCount, 1);
  assert.equal(next.dois['10.1000/abc'], NOW);
});

test('afterDownload：跨日自动重置日桶', () => {
  const old = fresh({ dayKey: '2026-01-01', dayCount: 9, hourKey: '2026-01-01T00', hourCount: 3 });
  const next = GOV.afterDownload(old, { host: 'x.org', now: NOW });
  assert.equal(next.dayKey, TODAY);
  assert.equal(next.dayCount, 1);
  assert.equal(next.hourKey, HOUR);
  assert.equal(next.hourCount, 1);
});

test('applyBlock：域名冷却 24h + 全局暂停 30min，并阻止下一次下载', () => {
  const next = GOV.applyBlock(fresh(), { host: 'www.sciencedirect.com', now: NOW });
  assert.equal(next.hosts['www.sciencedirect.com'].cooldownUntil, NOW + 24 * HOUR_MS);
  assert.equal(next.holdUntil, NOW + 30 * MIN);
  assert.equal(GOV.decide(next, { host: 'sciencedirect.com', now: NOW + 1 }).kind, 'hold');
  assert.equal(GOV.decide(next, { host: 'sciencedirect.com', now: NOW + 31 * MIN }).kind, 'cooldown');
  // 其它站点在全局暂停结束后可以下
  assert.equal(GOV.decide(next, { host: 'link.springer.com', now: NOW + 31 * MIN }).kind, 'ok');
});

test('reconcileBuckets：过期日/小时桶清零且不改入参', () => {
  const st = fresh({
    dayKey: '2026-01-01',
    dayCount: 7,
    hourKey: '2026-01-01T09',
    hourCount: 4,
    hosts: { 'x.org': hostEntryOf({ dayKey: '2026-01-01', dayCount: 3 }) },
  });
  const snapshot = JSON.parse(JSON.stringify(st));
  const next = GOV.reconcileBuckets(st, NOW);
  assert.deepEqual(st, snapshot);
  assert.equal(next.dayCount, 0);
  assert.equal(next.hourCount, 0);
  assert.equal(next.hosts['x.org'].dayCount, 0);
});
