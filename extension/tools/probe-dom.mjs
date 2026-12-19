// DOM 侧真机验证：在真实 Chromium 里打开假站点，注入 content.js，
// 用桩替换 chrome.runtime.onMessage，然后发 LIT_PROBE / LIT_CLICK，
// 检查选择器能否找到"页面上真实存在的下载控件"，并确认探测阶段零网络请求。
// 用法：node tools/probe-dom.mjs [debugPort] [siteUrl] [--live-click]
//   默认把 a.click() 打桩（只验证"点到了哪个链接"，不产生网络请求）；
//   加 --live-click 则让点击真的发生，用来验证"一次点击 = 一个 PDF 请求"。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const port = Number(process.argv[2] || 9335);
const site = process.argv[3] || 'http://127.0.0.1:7399/';
const base = `http://127.0.0.1:${port}`;
const here = path.dirname(fileURLToPath(import.meta.url));
const contentSrc = fs.readFileSync(path.join(here, '..', 'src', 'content.js'), 'utf8');

const live = process.argv.includes('--live-click');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function stats() {
  try {
    const r = await fetch(new URL('/__stats', site));
    return await r.json();
  } catch {
    return null;
  }
}

async function pickPage() {
  const list = await (await fetch(`${base}/json/list`)).json();
  const page = list.find((t) => t.type === 'page');
  if (!page) throw new Error('没有可用 page target');
  return page;
}

function rpc(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    const send = (method, params) =>
      new Promise((res, rej) => {
        const msgId = ++id;
        pending.set(msgId, { res, rej });
        ws.send(JSON.stringify({ id: msgId, method, params: params || {} }));
      });
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message));
        else res(msg.result);
      }
    });
    ws.addEventListener('error', () => reject(new Error('WS error')));
    ws.addEventListener('open', () => resolve({ send, close: () => ws.close() }));
  });
}

async function evaluate(send, expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error(`${d.text} ${(d.exception && d.exception.description) || ''}`.trim());
  }
  return r.result.value;
}

const before = await stats();
const page = await pickPage();
const cdp = await rpc(page.webSocketDebuggerUrl);
await cdp.send('Page.enable');
await cdp.send('Runtime.enable');

// 在页面任何脚本前装桩
await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
  source: `
    window.__LIT_MSGS__ = [];
    window.__LIT_CLICKED__ = null;
    window.chrome = window.chrome || {};
    window.chrome.runtime = {
      onMessage: { addListener: (fn) => { window.__LIT_listener = fn; } }
    };
    const origClick = HTMLAnchorElement.prototype.click;
    ${
      live
        ? 'HTMLAnchorElement.prototype.click = function () { return origClick.apply(this, arguments); };'
        : `HTMLAnchorElement.prototype.click = function () {
             window.__LIT_CLICKED__ = this.href;
             return undefined;
           };`
    }
  `,
});

await cdp.send('Page.navigate', { url: site });
await sleep(1200);

await evaluate(cdp.send, contentSrc);

const hasListener = await evaluate(cdp.send, 'typeof window.__LIT_listener === "function"');
console.log(`${hasListener ? '✓' : '✗'} content.js 注册了 onMessage 监听`);

async function ask(msg) {
  const expr = `
    new Promise((resolve) => {
      let done = false;
      const reply = (r) => { if (!done) { done = true; resolve(r); } };
      const ret = window.__LIT_listener(${JSON.stringify(msg)}, { id: 'test' }, reply);
      if (ret !== true) setTimeout(() => resolve({ __noReply: true }), 3000);
    })
  `;
  return evaluate(cdp.send, expr);
}

const probe = await ask({ type: 'LIT_PROBE' });
console.log('probe =', JSON.stringify(probe, null, 2));

const expect = (name, cond, detail) => {
  console.log(`${cond ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
  return cond;
};

let ok = true;
ok = expect('probe.ok', probe && probe.ok === true, String(probe && probe.ok)) && ok;
ok = expect('识别出 DOI', probe && probe.doi === '10.9999/fake.2026.001', probe && probe.doi) && ok;
ok = expect('非 PDF 文档页', probe && probe.isPdfDocument === false, String(probe && probe.isPdfDocument)) && ok;
ok = expect('未判定为人机挑战', probe && (probe.challenge === false || probe.challenge == null), String(probe && probe.challenge)) && ok;
ok = expect('找到可点控件', !!(probe && probe.hasControl), String(probe && probe.hasControl)) && ok;
ok = expect('控件是页面真实存在的链接', !!(probe && probe.controlHref && /fake\.pdf$/.test(probe.controlHref)), probe && probe.controlHref) && ok;

const clickRes = await ask({ type: 'LIT_CLICK', selector: probe && probe.controlSelector });
console.log('click =', JSON.stringify(clickRes));
ok = expect('点击回执 clicked=true', clickRes && clickRes.clicked === true, String(clickRes && clickRes.clicked)) && ok;

await sleep(800);
const after = await stats();
const pdfReq = after ? after.pdfRequests : -1;
const beforeN = before ? before.pdfRequests : 0;

if (live) {
  ok = expect('一次点击只产生一个 PDF 请求', pdfReq === beforeN + 1, `before=${beforeN} after=${pdfReq}`) && ok;
  const landed = await evaluate(cdp.send, 'location.href');
  ok = expect('页面未被导航走（带 download 的链接直接触发下载）', !/\/pdf\/fake\.pdf/.test(String(landed)), String(landed)) && ok;
} else {
  ok = expect('探测+点击未产生额外 PDF 请求', pdfReq === beforeN, `before=${beforeN} after=${pdfReq}`) && ok;
  const clicked = await evaluate(cdp.send, 'window.__LIT_CLICKED__');
  ok = expect('点击的是 /pdf/fake.pdf', typeof clicked === 'string' && /\/pdf\/fake\.pdf$/.test(clicked), String(clicked)) && ok;
}

cdp.close();
console.log(ok ? '\nDOM 侧验证全部通过' : '\n存在失败项');
process.exit(ok ? 0 : 1);
