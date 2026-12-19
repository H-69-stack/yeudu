#!/usr/bin/env node
/**
 * 红线静态检查器
 * ------------------------------------------------------------
 * 用途：在加载扩展之前，用机器可验证的方式核对 DESIGN.md 的 R1–R8。
 * 它不是安全证明，只是把「不该出现的东西」挡在门外：
 *   - 有没有偷偷自动注入 / 自动跑
 *   - 有没有自己发 PDF 请求
 *   - 有没有申请多余权限
 *   - 有没有重试循环
 *
 * 用法：node tools/redline-check.mjs
 * 退出码：0 全通过；1 有 FAIL
 */

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src');
const MANIFEST = join(ROOT, 'manifest.json');

const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];
const ALLOWED_PERMS = ['activeTab', 'scripting', 'downloads', 'storage'];
const FORBIDDEN_PERMS = [
  'tabs', 'cookies', 'webRequest', 'webRequestBlocking', 'proxy',
  'declarativeNetRequest', 'notifications', 'history', 'bookmarks',
  'management', 'debugger', 'browsingData', 'nativeMessaging',
];

const results = [];
const fail = (id, msg, detail) => results.push({ level: 'FAIL', id, msg, detail });
const warn = (id, msg, detail) => results.push({ level: 'WARN', id, msg, detail });
const pass = (id, msg) => results.push({ level: 'PASS', id, msg });

/** 递归列出目录下的文件（跳过 icons / test / tools / docs） */
function walk(dir, out = [], skip = new Set(['icons', 'test', 'tools', 'docs', 'node_modules'])) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      if (skip.has(name)) continue;
      walk(p, out, skip);
    } else {
      out.push(p);
    }
  }
  return out;
}

const lineOf = (text, index) => text.slice(0, index).split('\n').length;

// ---------------------------------------------------------------- manifest
let manifest = null;
if (!existsSync(MANIFEST)) {
  fail('R8', 'manifest.json 不存在');
} else {
  try {
    manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
  } catch (e) {
    fail('R8', `manifest.json 不是合法 JSON：${e.message}`);
  }
}

if (manifest) {
  if (manifest.manifest_version !== 3) fail('R8', `manifest_version 必须是 3，实际 ${manifest.manifest_version}`);
  else pass('R8', 'MV3 清单');

  const perms = new Set(manifest.permissions || []);
  const extra = [...perms].filter((p) => !ALLOWED_PERMS.includes(p));
  if (extra.length) fail('R8', `申请了多余权限：${extra.join(', ')}`);
  else pass('R8', `权限最小集：${[...perms].join(', ') || '(空)'}`);

  const forbidden = FORBIDDEN_PERMS.filter((p) => perms.has(p));
  if (forbidden.length) fail('R6', `出现高危权限：${forbidden.join(', ')}`);
  else pass('R6', '无身份/网络劫持类权限');

  const hosts = manifest.host_permissions || [];
  const badHosts = hosts.filter((h) => !LOCAL_HOSTS.some((lh) => h.includes(lh)));
  if (badHosts.length) fail('R8', `host_permissions 越界：${badHosts.join(', ')}`);
  else pass('R8', `主机权限仅本机：${hosts.join(', ') || '(无)'}`);

  if (manifest.content_scripts) {
    fail('R1', '存在 content_scripts —— 这会导致页面加载即注入（旧脚本的根因之一）');
  } else {
    pass('R1', '无 content_scripts，只能由用户动作触发注入');
  }

  const raw = readFileSync(MANIFEST, 'utf8');
  if (/<all_urls>/.test(raw)) fail('R8', '清单里出现 <all_urls>');
  if (/"externally_connectable"/.test(raw)) warn('R8', '存在 externally_connectable，需人工确认');
}

// ---------------------------------------------------------------- 源码扫描
const files = walk(SRC);
if (!files.length) fail('R2', 'src/ 下没有文件');

const urlLiteral = /https?:\/\/([a-z0-9.-]+)/gi;
let fetchSites = [];
let dlSites = [];

for (const file of files) {
  const rel = relative(ROOT, file).replace(/\\/g, '/');
  if (!file.endsWith('.js')) continue;
  const text = readFileSync(file, 'utf8');

  // R1：定时器 / 自动轮询
  // background / content 里出现 setInterval 一律视为自动轮询；
  // popup / options 里只可能是倒计时刷新，降级为提示。
  const isUiFile = /(popup|options)\.js$/.test(rel);
  for (const m of text.matchAll(/\bsetInterval\s*\(/g)) {
    const where = `${rel}:${lineOf(text, m.index)}`;
    if (isUiFile) warn('R1', `${where} setInterval（应仅用于界面倒计时，请人工确认）`);
    else fail('R1', `${where} 使用 setInterval（自动轮询嫌疑）`);
  }

  // R2：禁止 XHR
  for (const m of text.matchAll(/\bXMLHttpRequest\b|\bGM_xmlhttpRequest\b/g)) {
    fail('R2', `${rel}:${lineOf(text, m.index)} 使用 XHR —— 只允许 fetch 本机接口`);
  }

  // R2：fetch 调用点，逐条人工可读地列出来
  for (const m of text.matchAll(/\bfetch\s*\(/g)) {
    const line = lineOf(text, m.index);
    const ctx = text.split('\n').slice(line - 1, line + 3).join(' ');
    fetchSites.push({ rel, line, ctx: ctx.trim().slice(0, 160) });
  }

  // R2：指向非本机的 URL 字面量
  for (const m of text.matchAll(urlLiteral)) {
    const host = m[1].toLowerCase();
    if (LOCAL_HOSTS.some((h) => host === h || host.endsWith('.localhost'))) continue;
    fail('R2', `${rel}:${lineOf(text, m.index)} 出现外部 URL 字面量 ${m[0]}`);
  }

  // R3：重试
  if (/\bfor\s*\(\s*(let|var)\s+attempt\b|\bwhile\s*\(\s*attempt/i.test(text)) {
    fail('R3', `${rel} 出现 attempt 循环 —— 一次点击只允许一次下载`);
  }
  for (const m of text.matchAll(/\b(retry|RETRY|retries)\b/g)) {
    warn('R3', `${rel}:${lineOf(text, m.index)} 出现 retry 字样，请确认不是请求重试`);
  }

  // chrome.downloads.download 调用点
  for (const m of text.matchAll(/chrome\.downloads\.download\s*\(/g)) {
    dlSites.push({ rel, line: lineOf(text, m.index) });
  }

  // classic script 检查
  if (rel.startsWith('src/') && !rel.startsWith('src/test')) {
    if (/^\s*import\s+[\w{*]/m.test(text) || /^\s*export\s+(default|const|function|class|\{)/m.test(text)) {
      warn('CLASSIC', `${rel} 含 import/export 语句（应为 classic script + globalThis.LIT）`);
    }
  }
}

// fetch 判定：上下文必须能看出是打本机服务
for (const s of fetchSites) {
  const local = /apiBase|LIT_API|127\.0\.0\.1|localhost|api\/|base\s*\+|`\$\{[^}]*\}/.test(s.ctx);
  if (!local) fail('R2', `${s.rel}:${s.line} fetch 目标无法确认是本机接口 → ${s.ctx}`);
}
if (fetchSites.length) {
  pass('R2', `fetch 调用点共 ${fetchSites.length} 处，均指向本机服务`);
} else {
  pass('R2', 'src/ 内无 fetch 调用');
}

if (dlSites.length) {
  const list = dlSites.map((d) => `${d.rel}:${d.line}`).join(', ');
  warn('R2', `chrome.downloads.download 出现在 ${list}，请确认只用于「当前页本身是 PDF」或用户显式开启 href 直下`);
} else {
  warn('R2', '未发现 chrome.downloads.download —— 若「当前页本身是 PDF」分支未实现，会影响可用性');
}

// 入口必须存在
for (const need of ['background.js', 'content.js', 'popup.js']) {
  const p = join(SRC, need);
  if (!existsSync(p)) fail('FILES', `缺少 src/${need}`);
  else pass('FILES', `src/${need}`);
}
for (const lib of ['util.js', 'governor.js', 'rules.js']) {
  const p = join(SRC, 'lib', lib);
  if (!existsSync(p)) fail('FILES', `缺少 src/lib/${lib}`);
  else pass('FILES', `src/lib/${lib}`);
}

// background 必须只按需注入
if (existsSync(join(SRC, 'background.js'))) {
  const bg = readFileSync(join(SRC, 'background.js'), 'utf8');
  if (!/chrome\.scripting\.executeScript/.test(bg)) {
    fail('R1', 'background.js 没有 executeScript —— 内容脚本如何注入？');
  } else {
    pass('R1', '注入走 chrome.scripting.executeScript（按需）');
  }
  if (/chrome\.action\.onClicked/.test(bg) && !manifest?.action?.default_popup) {
    // 无 popup 时 onClicked 是正常的唯一触发入口
    pass('R1', 'action.onClicked 作为触发入口（无 popup）');
  }
}

// ---------------------------------------------------------------- 输出
const iconDir = join(ROOT, 'icons');
if (existsSync(iconDir)) {
  const icons = readdirSync(iconDir).filter((f) => f.endsWith('.png'));
  if (icons.length) pass('ICONS', `图标 ${icons.length} 个`);
}
if (manifest && !manifest.icons) warn('ICONS', 'manifest 未声明 icons（图标已生成，可补上）');

results.sort((a, b) => (a.level === b.level ? a.id.localeCompare(b.id) : a.level === 'FAIL' ? -1 : 1));

const mark = { FAIL: '✗', WARN: '!', PASS: '✓' };
for (const r of results) {
  console.log(`${mark[r.level]} [${r.id}] ${r.msg}`);
  if (r.detail) console.log(`    ${r.detail}`);
}

const fails = results.filter((r) => r.level === 'FAIL').length;
const warns = results.filter((r) => r.level === 'WARN').length;
console.log(`\n${'-'.repeat(60)}`);
console.log(`FAIL ${fails}  WARN ${warns}  PASS ${results.filter((r) => r.level === 'PASS').length}`);
process.exit(fails ? 1 : 0);
