/**
 * governor.js —— 纯函数调速器（classic script，挂 globalThis.LIT.governor）
 *
 * 规格来源：DESIGN.md §5。
 *  - 不碰 chrome.storage、不碰网络、不读 Date.now()（时间一律由调用方经 now 传入）。
 *  - decide() 判定顺序严格照抄：paused → hold → cooldown → duplicate
 *    → day-cap → hour-cap → domain-cap → interval → domain-interval → ok。
 *  - HARD_CAPS / clampSettings()：额度只能调低（R5），间隔/冷却有硬下限。
 *
 * 依赖：util.js（dayKey / hourKey / siteKey / doiKey / humanWait）。
 */
(function (root) {
  'use strict';

  const LIT = (root.LIT = root.LIT || {});
  if (LIT.governor) return;

  const U = LIT.util;
  if (!U || typeof U.dayKey !== 'function') {
    throw new Error('governor.js 需要先加载 util.js（提供 dayKey/hourKey）');
  }

  const MIN = 60 * 1000;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;

  /** 默认值（= R5 的硬上限，本身不可被调高） */
  const DEFAULTS = Object.freeze({
    globalIntervalMs: 45 * 1000,
    domainIntervalMs: 120 * 1000,
    hourCap: 6,
    dayCap: 20,
    domainDayCap: 8,
    cooldownMs: 24 * HOUR,
    holdMs: 30 * MIN,
    duplicateWindowMs: 180 * DAY,
  });

  /**
   * 硬边界表（DESIGN §5）。
   *  - quota 类：max 就是默认值 → 用户只能调低（R5「上限不可调高」）；
   *    absoluteMax 是 §5 表格里那个更大的协议绝对上限，仅在提示文案里出现，
   *    **不可以通过设置页到达**（R5 比 §5 更严，两者冲突时取更严的一条）。
   *  - interval / cooldown 类：min 是硬下限（不能比它更快 / 更短），max 只是输入合法上界。
   */
  const HARD_CAPS = Object.freeze({
    globalIntervalMs: Object.freeze({
      label: '全局最小间隔', kind: 'interval', default: DEFAULTS.globalIntervalMs,
      min: 20 * 1000, max: 15 * MIN,
      note: '两次下载之间至少间隔这么久；硬下限 20 秒（比默认 45 秒更快需要手动改，不推荐）',
    }),
    domainIntervalMs: Object.freeze({
      label: '同域最小间隔', kind: 'interval', default: DEFAULTS.domainIntervalMs,
      min: 45 * 1000, max: 30 * MIN,
      note: '同一个站点两次下载之间至少间隔；硬下限 45 秒',
    }),
    hourCap: Object.freeze({
      label: '每小时上限', kind: 'quota', default: DEFAULTS.hourCap,
      min: 1, max: DEFAULTS.hourCap, absoluteMax: 12,
      note: '只能调低；默认 6 即硬上限',
    }),
    dayCap: Object.freeze({
      label: '每日上限', kind: 'quota', default: DEFAULTS.dayCap,
      min: 1, max: DEFAULTS.dayCap, absoluteMax: 40,
      note: '只能调低；默认 20 即硬上限',
    }),
    domainDayCap: Object.freeze({
      label: '单域每日上限', kind: 'quota', default: DEFAULTS.domainDayCap,
      min: 1, max: DEFAULTS.domainDayCap, absoluteMax: 15,
      note: '只能调低；默认 8 即硬上限',
    }),
    cooldownMs: Object.freeze({
      label: '被拦后域名冷却', kind: 'cooldown', default: DEFAULTS.cooldownMs,
      min: 6 * HOUR, max: 7 * DAY,
      note: '被 403/429/验证页拦下后该域名冷却；硬下限 6 小时',
    }),
    holdMs: Object.freeze({
      label: '被拦后全局暂停', kind: 'cooldown', default: DEFAULTS.holdMs,
      min: 10 * MIN, max: 4 * HOUR,
      note: '被拦后所有站点一起停；硬下限 10 分钟',
    }),
    duplicateWindowMs: Object.freeze({
      label: '同一 DOI 去重期', kind: 'window', default: DEFAULTS.duplicateWindowMs,
      min: 30 * DAY, max: 3650 * DAY,
      note: '同一 DOI 在这段时间内不再下第二次；硬下限 30 天',
    }),
  });

  const KEYS = Object.keys(HARD_CAPS);
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

  /** 空状态（首次运行 / storage 被清） */
  function defaultState() {
    return {
      pausedUntil: 0,
      holdUntil: 0,
      dayKey: '',
      dayCount: 0,
      hourKey: '',
      hourCount: 0,
      lastTs: 0,
      hosts: {},
      dois: {},
    };
  }

  /** 深拷贝状态里需要的字段（保持纯函数：绝不改入参） */
  function cloneState(state) {
    const s = state && typeof state === 'object' ? state : {};
    const hosts = {};
    const srcHosts = s.hosts && typeof s.hosts === 'object' ? s.hosts : {};
    for (const k of Object.keys(srcHosts)) {
      const e = srcHosts[k] || {};
      hosts[k] = {
        lastTs: num(e.lastTs),
        dayCount: num(e.dayCount),
        dayKey: String(e.dayKey || ''),
        cooldownUntil: num(e.cooldownUntil),
      };
    }
    const dois = {};
    const srcDois = s.dois && typeof s.dois === 'object' ? s.dois : {};
    for (const k of Object.keys(srcDois)) dois[k] = num(srcDois[k]);
    return {
      pausedUntil: num(s.pausedUntil),
      holdUntil: num(s.holdUntil),
      dayKey: String(s.dayKey || ''),
      dayCount: num(s.dayCount),
      hourKey: String(s.hourKey || ''),
      hourCount: num(s.hourCount),
      lastTs: num(s.lastTs),
      hosts,
      dois,
    };
  }

  // ─── 设置：clamp ───────────────────────────────────────────────

  /**
   * 把任意用户输入夹到硬边界内。
   * @returns {{settings: object, adjustments: Array<{key,label,from,to,reason}>}}
   */
  function clampSettingsDetailed(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const settings = {};
    const adjustments = [];
    for (const key of KEYS) {
      const spec = HARD_CAPS[key];
      const given = src[key];
      let value = Number(given);
      if (!Number.isFinite(value) || value <= 0) value = spec.default;
      if (value < spec.min) {
        adjustments.push({
          key,
          label: spec.label,
          from: given,
          to: spec.min,
          reason: `不能低于硬下限 ${spec.min}（${spec.note}）`,
        });
        value = spec.min;
      } else if (value > spec.max) {
        adjustments.push({
          key,
          label: spec.label,
          from: given,
          to: spec.max,
          reason: spec.kind === 'quota'
            ? `额度只能调低，已收紧到 ${spec.max}（R5：上限不可调高；§5 协议绝对上限 ${spec.absoluteMax}）`
            : `不能高于 ${spec.max}（${spec.note}）`,
        });
        value = spec.max;
      }
      settings[key] = Math.round(value);
    }
    return { settings, adjustments };
  }

  /** 只要夹好的设置（大多数调用方用这个） */
  function clampSettings(raw) {
    return clampSettingsDetailed(raw).settings;
  }

  /** 生效设置：state.settings → action.settings → 默认值，全部夹一遍 */
  function effectiveSettings(state, action) {
    const candidate = (action && action.settings) || (state && state.settings) || DEFAULTS;
    return clampSettings(candidate);
  }

  // ─── 状态查询 ─────────────────────────────────────────────────

  function hostEntry(state, host) {
    const hosts = (state && state.hosts) || {};
    const key = String(host || '');
    if (!key) return null;
    if (hosts[key] && typeof hosts[key] === 'object') return hosts[key];
    // 同站点的兄弟子域（www.x.com ↔ x.com）共享冷却
    const site = U.siteKey(key);
    for (const k of Object.keys(hosts)) {
      if (U.siteKey(k) === site && hosts[k] && typeof hosts[k] === 'object') return hosts[k];
    }
    return null;
  }

  /** 该 host（含同站点兄弟域）当前的冷却截止时间 */
  function cooldownUntil(state, host) {
    const hosts = (state && state.hosts) || {};
    const site = U.siteKey(host);
    let until = 0;
    for (const k of Object.keys(hosts)) {
      const e = hosts[k];
      if (!e || typeof e !== 'object') continue;
      if (k === host || U.siteKey(k) === site) until = Math.max(until, num(e.cooldownUntil));
    }
    return until;
  }

  /** 展示用：把过期的日/小时桶清零后返回副本（不改入参） */
  function reconcileBuckets(state, now) {
    const next = cloneState(state);
    const t = Number.isFinite(now) ? now : Date.now();
    const today = U.dayKey(t);
    const hour = U.hourKey(t);
    if (next.dayKey !== today) {
      next.dayKey = today;
      next.dayCount = 0;
    }
    if (next.hourKey !== hour) {
      next.hourKey = hour;
      next.hourCount = 0;
    }
    for (const k of Object.keys(next.hosts)) {
      if (next.hosts[k].dayKey !== today) {
        next.hosts[k].dayKey = today;
        next.hosts[k].dayCount = 0;
      }
    }
    return next;
  }

  // ─── 决策 ─────────────────────────────────────────────────────

  function decide(state, action) {
    const s = cloneState(state);
    const a = action && typeof action === 'object' ? action : {};
    const now = Number.isFinite(Number(a.now)) ? Number(a.now) : Date.now();
    const host = String(a.host || '');
    const doiKey = U.doiKey(a.doi || '');
    const st = effectiveSettings(state, action);
    const today = U.dayKey(now);
    const hour = U.hourKey(now);

    const deny = (kind, reason, waitMs) => ({
      allow: false,
      kind,
      reason,
      waitMs: Math.max(0, Math.round(num(waitMs))),
    });

    // 1) 手动暂停（设置页开关 / popup「暂停 24 小时」）
    if (s.pausedUntil > now) {
      return deny('paused', `已手动暂停，剩余 ${U.humanWait(s.pausedUntil - now)}`, s.pausedUntil - now);
    }

    // 2) 被拦后的全局熔断（R4）
    if (s.holdUntil > now) {
      return deny(
        'hold',
        `熔断中：此前被站点拦截，所有下载暂停，剩余 ${U.humanWait(s.holdUntil - now)}`,
        s.holdUntil - now,
      );
    }

    // 3) 该域冷却（R4）
    const cd = cooldownUntil(s, host);
    if (cd > now) {
      return deny('cooldown', `${host || '该站点'} 冷却中，剩余 ${U.hhmmss(cd - now)}`, cd - now);
    }

    // 4) 同 DOI 去重（R7，180 天）
    if (doiKey && s.dois[doiKey]) {
      const first = s.dois[doiKey];
      const left = st.duplicateWindowMs - (now - first);
      if (left > 0) {
        const days = Math.max(1, Math.ceil((now - first) / DAY));
        return deny(
          'duplicate',
          `同一 DOI 在 ${days} 天前已下载过（${Math.round(st.duplicateWindowMs / DAY)} 天内不重复下载）`,
          left,
        );
      }
    }

    // 5) 每日总额度
    if (s.dayKey === today && s.dayCount >= st.dayCap) {
      return deny('day-cap', `今日额度已用完（${s.dayCount}/${st.dayCap}）`, 0);
    }

    // 6) 每小时额度
    if (s.hourKey === hour && s.hourCount >= st.hourCap) {
      return deny('hour-cap', `本小时额度已用完（${s.hourCount}/${st.hourCap}）`, 0);
    }

    // 7) 单域每日额度
    const entry = hostEntry(s, host);
    if (entry && entry.dayKey === today && entry.dayCount >= st.domainDayCap) {
      return deny('domain-cap', `${host || '本站点'} 今日额度已用完（${entry.dayCount}/${st.domainDayCap}）`, 0);
    }

    // 8) 全局最小间隔
    if (s.lastTs > 0) {
      const left = st.globalIntervalMs - (now - s.lastTs);
      if (left > 0) {
        return deny('interval', `距上次下载不足 ${Math.round(st.globalIntervalMs / 1000)} 秒，还需等 ${U.humanWait(left)}`, left);
      }
    }

    // 9) 同域最小间隔
    if (entry && entry.lastTs > 0) {
      const left = st.domainIntervalMs - (now - entry.lastTs);
      if (left > 0) {
        return deny(
          'domain-interval',
          `同站点两次下载需间隔 ${Math.round(st.domainIntervalMs / 1000)} 秒，还需等 ${U.humanWait(left)}`,
          left,
        );
      }
    }

    // 10) 通过
    return { allow: true, kind: 'ok', reason: '可以下载', waitMs: 0 };
  }

  // ─── 记账（纯函数，返回新状态）─────────────────────────────────

  /**
   * 认领到一个下载后调用：累加日/小时/单域计数并记录 DOI。
   * 注意：在「下载已产生」时记账（而不是入库成功时），这样即使入库失败，
   * 间隔与额度也照样生效——宁可少下，不可多下。
   */
  function afterDownload(state, action) {
    const a = action && typeof action === 'object' ? action : {};
    const now = Number.isFinite(Number(a.now)) ? Number(a.now) : Date.now();
    const host = String(a.host || '');
    const key = U.doiKey(a.doi || '');
    const st = effectiveSettings(state, action);
    const next = cloneState(state);
    const today = U.dayKey(now);
    const hour = U.hourKey(now);

    if (next.dayKey !== today) {
      next.dayKey = today;
      next.dayCount = 0;
    }
    if (next.hourKey !== hour) {
      next.hourKey = hour;
      next.hourCount = 0;
    }
    next.dayCount += 1;
    next.hourCount += 1;
    next.lastTs = now;

    if (host) {
      const e = next.hosts[host] || { lastTs: 0, dayCount: 0, dayKey: '', cooldownUntil: 0 };
      if (e.dayKey !== today) {
        e.dayKey = today;
        e.dayCount = 0;
      }
      e.dayCount += 1;
      e.lastTs = now;
      next.hosts[host] = e;
    }

    if (key) {
      next.dois[key] = next.dois[key] || now;
      // 顺手清理过期 DOI 记录，避免 storage 无限增长
      for (const k of Object.keys(next.dois)) {
        if (now - next.dois[k] > st.duplicateWindowMs) delete next.dois[k];
      }
    }
    return next;
  }

  /** 被拦：该域冷却 + 全局熔断（R4） */
  function applyBlock(state, action) {
    const a = action && typeof action === 'object' ? action : {};
    const now = Number.isFinite(Number(a.now)) ? Number(a.now) : Date.now();
    const host = String(a.host || '');
    const st = effectiveSettings(state, action);
    const next = cloneState(state);
    if (host) {
      const e = next.hosts[host] || { lastTs: 0, dayCount: 0, dayKey: '', cooldownUntil: 0 };
      e.cooldownUntil = Math.max(num(e.cooldownUntil), now + st.cooldownMs);
      next.hosts[host] = e;
    }
    next.holdUntil = Math.max(num(next.holdUntil), now + st.holdMs);
    return next;
  }

  LIT.governor = {
    DEFAULTS,
    HARD_CAPS,
    defaultState,
    cloneState,
    clampSettings,
    clampSettingsDetailed,
    effectiveSettings,
    hostEntry,
    cooldownUntil,
    reconcileBuckets,
    decide,
    afterDownload,
    applyBlock,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = LIT.governor;
})(typeof globalThis !== 'undefined' ? globalThis : this);
