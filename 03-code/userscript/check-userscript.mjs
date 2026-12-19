#!/usr/bin/env node
/**
 * 油猴脚本静态红线检查（2.0 起）
 *
 * 目的：把「不许再出现的写法」变成可执行的断言，而不是靠记性。
 * 用法：node 03-code/userscript/check-userscript.mjs
 * 退出码：0 = 无 FAIL（WARN 需要人看一眼）
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const FILE = join(here, 'lit-uploader.user.js');
const src = readFileSync(FILE, 'utf8');
const lines = src.split(/\r?\n/);

let fail = 0;
let warn = 0;
let pass = 0;

const ok = (m) => { pass++; console.log(`  PASS  ${m}`); };
const bad = (m, hits) => {
  fail++;
  console.log(`  FAIL  ${m}`);
  for (const h of hits.slice(0, 8)) console.log(`        ${h}`);
};
const caution = (m, hits) => {
  warn++;
  console.log(`  WARN  ${m}`);
  for (const h of (hits || []).slice(0, 8)) console.log(`        ${h}`);
};

/** 返回 [{n, line}] */
function find(re, opts = {}) {
  const out = [];
  lines.forEach((line, i) => {
    if (opts.skipComment && /^\s*(\/\/|\*|\/\*)/.test(line)) return;
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
    if (g.test(line)) out.push(`${i + 1}: ${line.trim().slice(0, 130)}`);
  });
  return out;
}

console.log(`\n检查 ${FILE}\n`);

// ── 1) 绝不自己发 PDF 请求 ────────────────────────────────────
{
  const hits = find(/\bfetch\s*\(/, { skipComment: true });
  hits.length ? bad('出现 fetch( —— 脚本不应自己发任何 HTTP 请求（只允许 GM_xmlhttpRequest 打本机）', hits)
               : ok('没有 fetch( 调用');
}

// ── 2) 出站目标只能是本机 ──────────────────────────────────────
{
  const connects = lines.map((l, i) => ({ l, n: i + 1 })).filter((x) => /^\/\/\s*@connect\s+/.test(x.l));
  const badOnes = connects.filter((x) => !/@connect\s+(127\.0\.0\.1|localhost)\s*$/.test(x.l));
  badOnes.length ? bad('@connect 里出现了非本机域名', badOnes.map((x) => `${x.n}: ${x.l.trim()}`))
                 : ok(`@connect 只有本机（${connects.length} 条）`);

  // 所有 GM_xmlhttpRequest 的 url 都必须经过 localOnly()
  const calls = find(/GM_xmlhttpRequest\s*\(/);
  if (!calls.length) bad('没找到 GM_xmlhttpRequest（结构可能被改坏了）', []);
  else ok(`GM_xmlhttpRequest 调用点 ${calls.length} 处`);

  const guard = find(/function localOnly/);
  guard.length ? ok('存在 localOnly() 出站白名单') : bad('缺少 localOnly() 出站白名单', []);
}

// ── 3) 不许拼「页面上不存在」的地址 ────────────────────────────
{
  const hits = find(/arnumber\s*=|stamp\.jsp\?tp=/, { skipComment: true });
  hits.length ? bad('出现 arnumber= / stamp.jsp?tp= 这类拼接 URL', hits)
               : ok('没有拼接 stamp/arnumber 这类地址');
}

// ── 4) 不许有重试循环/挑战轮询 ─────────────────────────────────
{
  const hits = find(/CHALLENGE_RETRY|waitForHumanOnPage|for\s*\(\s*let\s+i\s*=\s*0\s*;\s*i\s*<=?\s*(1[0-9]|[2-9][0-9])\b/, { skipComment: true });
  hits.length ? bad('出现重试计数器/等待验证的循环', hits) : ok('没有重试计数器、没有等验证的循环');
}

// ── 5) 不许自动触发 ────────────────────────────────────────────
{
  const intervals = find(/setInterval\s*\(/, { skipComment: true });
  intervals.length ? bad('出现 setInterval（自动轮询会制造机器特征）', intervals) : ok('没有 setInterval');

  const autoBoot = find(/setTimeout\s*\(\s*boot|setTimeout\s*\(\s*\(\s*\)\s*=>\s*\{\s*runOnce/, { skipComment: true });
  autoBoot.length ? bad('出现「加载即跑」的自动启动', autoBoot) : ok('没有加载即跑');

  const menuTriggers = find(/GM_registerMenuCommand\([^)]*抓取本篇/);
  menuTriggers.length ? ok('动作入口是菜单命令（需要你点一下）') : bad('找不到「抓取本篇」菜单项', []);
}

// ── 6) 时间必须用本地时区 ──────────────────────────────────────
{
  const hits = find(/toISOString\s*\(\s*\)\s*\.slice\s*\(\s*0\s*,\s*10\s*\)/, { skipComment: true });
  hits.length ? bad('用 toISOString 取日期（UTC 日切，北京时间 08:00 才换日）', hits)
               : ok('日期键用本地时区');
}

// ── 7) 硬上限不许被调高；间隔的「严格」档不许低于协议 ──────────────
// 2026-11 起间隔分两档：手动（默认，只挡手滑连点）/ 严格（回到协议值）。
// 额度上限、站点明确限流后的 24h 冷却都不受档位影响，仍然只许更严。
{
  const day = src.match(/const MAX_DAILY = (\d+)/);
  const hour = src.match(/const MAX_HOURLY = (\d+)/);
  const dom = src.match(/const MAX_DOMAIN_DAILY = (\d+)/);
  const gStrict = src.match(/const GAP_STRICT_S = (\d+)/);
  const dgStrict = src.match(/const DGAP_STRICT_S = (\d+)/);
  const gManual = src.match(/const GAP_MANUAL_S = (\d+)/);
  const dgManual = src.match(/const DGAP_MANUAL_S = (\d+)/);
  const paceBlock = src.match(/const PACE_PROFILES = \{[\s\S]*?\n  \};/);

  const problems = [];
  if (!day || Number(day[1]) > 20) problems.push(`MAX_DAILY=${day ? day[1] : '缺失'}（上限 20）`);
  if (!hour || Number(hour[1]) > 6) problems.push(`MAX_HOURLY=${hour ? hour[1] : '缺失'}（上限 6）`);
  if (!dom || Number(dom[1]) > 8) problems.push(`MAX_DOMAIN_DAILY=${dom ? dom[1] : '缺失'}（上限 8）`);
  if (!gStrict || Number(gStrict[1]) < 45) problems.push(`GAP_STRICT_S=${gStrict ? gStrict[1] : '缺失'}s（严格档下限 45s）`);
  if (!dgStrict || Number(dgStrict[1]) < 120) problems.push(`DGAP_STRICT_S=${dgStrict ? dgStrict[1] : '缺失'}s（严格档下限 120s）`);
  if (!gManual || Number(gManual[1]) < 3) problems.push(`GAP_MANUAL_S=${gManual ? gManual[1] : '缺失'}s（手动档下限 3s，至少要挡住手滑连点）`);
  if (!dgManual || Number(dgManual[1]) < 10) problems.push(`DGAP_MANUAL_S=${dgManual ? dgManual[1] : '缺失'}s（手动档下限 10s）`);
  if (!paceBlock) problems.push('PACE_PROFILES 缺失（间隔档位对象）');
  else if (/(gapMs|domainGapMs)\s*:\s*\d/.test(paceBlock[0])) problems.push('PACE_PROFILES 里写了硬编码毫秒数（应引用 GAP_*_S 常量）');

  problems.length ? bad('限流阈值比协议更宽松', problems)
                  : ok(`限流阈值合规（日 ${day[1]} / 时 ${hour[1]} / 单站 ${dom[1]}；间隔手动 ${gManual[1]}s·${dgManual[1]}s、严格 ${gStrict[1]}s·${dgStrict[1]}s）`);
}

// ── 8) 入库只能走「下载目录」这一条路 ──────────────────────────
{
  const fromPath = find(/asset\/from-path/);
  fromPath.length ? ok('入库走 /asset/from-path（服务端会再校验路径与 PDF）') : bad('没有调用 from-path 入库', []);
  const rawUpload = find(/works\/\$\{[^}]+\}\/asset`/);
  rawUpload.length ? bad('仍在往 /asset 直传字节（说明还在自己抓 PDF）', rawUpload) : ok('没有裸字节直传');
}

// ── 9) 信息项 ──────────────────────────────────────────────────
{
  const grants = lines.filter((l) => /@grant/.test(l)).map((l) => l.replace(/.*@grant\s+/, '').trim());
  console.log(`\n  INFO  @grant: ${[...new Set(grants)].join(', ')}`);
  const version = (src.match(/@version\s+(\S+)/) || [])[1];
  console.log(`  INFO  @version: ${version}`);
  caution('请人工确认：菜单项文字与实际行为一致（贴出去给用户看的说明不能夸大）', []);
}

console.log(`\n结果：FAIL ${fail} / WARN ${warn} / PASS ${pass}\n`);
process.exit(fail ? 1 : 0);
