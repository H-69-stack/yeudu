/**
 * 加载检查：用一套 chrome API 桩在 Node 里真正执行一遍 src/background.js，
 * 确认 Service Worker 的顶层代码不抛异常、且关键事件都注册上了监听。
 *
 * 这不是行为测试（行为在 governor/rules 单测与浏览器里验证），只是防止
 * “SW 一启动就抛错导致扩展整体失效”这类灾难性回归。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = path.join(__dirname, '..', 'src');

function makeChrome(record) {
  const storage = {};
  const mkEvent = (name) => {
    const fns = [];
    const ev = function () {};
    ev.addListener = (fn) => {
      record.push(name);
      fns.push(fn);
    };
    ev.hasListener = () => fns.length > 0;
    ev.removeListener = () => {};
    ev.__fns = fns;
    return ev;
  };

  const local = {
    get: (keys) =>
      Promise.resolve(
        keys == null
          ? { ...storage }
          : typeof keys === 'string'
            ? { [keys]: storage[keys] }
            : Object.fromEntries(Object.keys(keys || {}).map((k) => [k, storage[k]])),
      ),
    set: (obj) => {
      Object.assign(storage, obj || {});
      return Promise.resolve();
    },
    remove: (k) => {
      delete storage[k];
      return Promise.resolve();
    },
  };

  const any = () => {
    const fn = function () {
      return Promise.resolve({});
    };
    return new Proxy(fn, {
      get(t, p) {
        if (p === 'then' || p === 'lastError') return undefined;
        if (p === 'addListener') return () => record.push('unknown.addListener');
        if (!(p in t)) t[p] = any();
        return t[p];
      },
    });
  };

  const chrome = {
    runtime: {
      id: 'testextensionidtestextensionidtest',
      lastError: undefined,
      getManifest: () => ({ version: '2.2.0', manifest_version: 3 }),
      getURL: (p) => 'chrome-extension://test/' + String(p || ''),
      onMessage: mkEvent('runtime.onMessage'),
      onStartup: mkEvent('runtime.onStartup'),
      onInstalled: mkEvent('runtime.onInstalled'),
      onConnect: mkEvent('runtime.onConnect'),
      sendMessage: () => Promise.resolve({}),
    },
    storage: { local, sync: local, session: local, onChanged: mkEvent('storage.onChanged') },
    downloads: {
      onCreated: mkEvent('downloads.onCreated'),
      onChanged: mkEvent('downloads.onChanged'),
      onErased: mkEvent('downloads.onErased'),
      search: () => Promise.resolve([]),
      download: (_o, cb) => {
        if (cb) cb(1);
        return Promise.resolve(1);
      },
      open: () => Promise.resolve(),
      show: () => Promise.resolve(),
      cancel: () => Promise.resolve(),
    },
    tabs: {
      query: () => Promise.resolve([{ id: 1, url: 'https://example.org/article', active: true }]),
      get: () => Promise.resolve({ id: 1, url: 'https://example.org/article' }),
      sendMessage: () => Promise.resolve({}),
      onUpdated: mkEvent('tabs.onUpdated'),
      onRemoved: mkEvent('tabs.onRemoved'),
    },
    scripting: { executeScript: () => Promise.resolve([{ result: { ok: true } }]) },
    action: {
      setBadgeText: () => Promise.resolve(),
      setBadgeBackgroundColor: () => Promise.resolve(),
      setTitle: () => Promise.resolve(),
      onClicked: mkEvent('action.onClicked'),
    },
    commands: { onCommand: mkEvent('commands.onCommand') },
    alarms: { create: () => Promise.resolve(), onAlarm: mkEvent('alarms.onAlarm'), clear: () => Promise.resolve() },
    permissions: { contains: () => Promise.resolve(true) },
    notifications: any(),
    offscreen: any(),
  };
  return chrome;
}

test('background.js 顶层可执行且注册了关键监听', () => {
  const record = [];
  const sandboxGlobal = globalThis;
  const prevChrome = sandboxGlobal.chrome;
  const prevImport = sandboxGlobal.importScripts;

  const loaded = [];
  sandboxGlobal.importScripts = (...files) => {
    for (const f of files) {
      const abs = path.join(SRC, f);
      loaded.push(f);
      const code = fs.readFileSync(abs, 'utf8');
      vm.runInThisContext(code, { filename: abs });
    }
  };
  sandboxGlobal.chrome = makeChrome(record);

  const entry = path.join(SRC, 'background.js');
  const src = fs.readFileSync(entry, 'utf8');

  try {
    assert.doesNotThrow(() => vm.runInThisContext(src, { filename: entry }));
  } finally {
    // 保留 LIT 供断言，随后恢复环境
    var lit = sandboxGlobal.LIT;
    sandboxGlobal.chrome = prevChrome;
    sandboxGlobal.importScripts = prevImport;
  }

  assert.ok(lit && lit.util && lit.rules, 'LIT 命名空间应已加载');
  assert.ok(loaded.includes('lib/util.js') && loaded.includes('lib/rules.js'), '应 importScripts 两个库');

  const need = [
    'runtime.onMessage',
    'runtime.onStartup',
    'runtime.onInstalled',
    'downloads.onCreated',
    'downloads.onChanged',
    'commands.onCommand',
  ];
  const missing = need.filter((k) => !record.includes(k));
  assert.deepStrictEqual(missing, [], `缺少监听：${missing.join(', ')}`);
});
