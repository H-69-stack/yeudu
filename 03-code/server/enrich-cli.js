#!/usr/bin/env node
/**
 * 批量补全原文标识符（DOI / arXiv）的 CLI 入口。
 *
 * 特点：
 *   - 只处理「doi / arxiv_id / link 三个都为空」的条目（已有跳转地址的不动）；
 *   - 每行独立判定，命中即写库、没命中就留空并记录原因；中途 Ctrl+C 不丢已完成的结果；
 *   - 逐行写 JSONL 报告，跑完再落一份 CSV + 汇总，便于人工复核与“疑似不存在”清单；
 *   - 网络失败（error）的条目在最后自动重试若干轮，非网络原因（rejected / no_match）不会重复打扰外部服务。
 *
 * 用法：
 *   node server/enrich-cli.js                          # 全库、只预览（默认）
 *   node server/enrich-cli.js --mode=merge             # 全库、写库
 *   node server/enrich-cli.js --library=aiagent --mode=merge --limit=50
 *   node server/enrich-cli.js --report=D:/tmp/report   # 自定义报告前缀（生成 .jsonl/.csv/.summary.json）
 *
 * 参数：--library=all|<key>  --mode=dry-run|merge  --limit=N  --delay=毫秒  --retries=N
 *      --year-tolerance=N（默认 1；版本/重印本可放宽到 3~5）  --report=<前缀>  --json  --help
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, ensureDirs, paths } from './config.js';
import { openDb, closeDb, all } from './db.js';
import { migrate } from './migrate.js';
import { initLogger } from './logger.js';
import { enrichOne, countMissing } from './services/enrich.js';
import { libraryKeys, parseLibraryScope } from './libraries.js';

const USAGE = [
  '用法：node server/enrich-cli.js [--library=all|<key>] [--mode=dry-run|merge] [--limit=N] [--delay=ms] [--retries=N] [--year-tolerance=N] [--report=prefix] [--json]',
  '  默认：--library=all --mode=dry-run --retries=1 --year-tolerance=1',
  `  可用库：all, ${libraryKeys().join(', ')}`,
].join('\n');

function takeValue(argv, i, name) {
  const a = argv[i];
  const eq = a.indexOf('=');
  if (eq > 0) return { value: a.slice(eq + 1), next: i };
  const next = i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[i + 1] : '';
  if (!next) throw new Error(`参数 ${name} 缺少取值`);
  return { value: next, next: i + 1 };
}

function parseArgs(argv) {
  const out = { library: 'all', mode: 'dry-run', limit: 0, delay: null, retries: 1, yearTolerance: null, report: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') out.json = true;
    else if (a === '--dry-run') out.mode = 'dry-run';
    else if (a === '--merge') out.mode = 'merge';
    else if (a === '--library' || a.startsWith('--library=')) {
      const r = takeValue(argv, i, '--library');
      out.library = r.value;
      i = r.next;
    } else if (a === '--mode' || a.startsWith('--mode=')) {
      const r = takeValue(argv, i, '--mode');
      out.mode = r.value;
      i = r.next;
    } else if (a === '--limit' || a.startsWith('--limit=')) {
      const r = takeValue(argv, i, '--limit');
      out.limit = Math.max(0, Number(r.value) || 0);
      i = r.next;
    } else if (a === '--delay' || a.startsWith('--delay=')) {
      const r = takeValue(argv, i, '--delay');
      out.delay = Math.max(0, Number(r.value) || 0);
      i = r.next;
    } else if (a === '--retries' || a.startsWith('--retries=')) {
      const r = takeValue(argv, i, '--retries');
      out.retries = Math.max(0, Math.min(Number(r.value) || 0, 5));
      i = r.next;
    } else if (a === '--year-tolerance' || a.startsWith('--year-tolerance=')) {
      const r = takeValue(argv, i, '--year-tolerance');
      out.yearTolerance = Math.max(1, Math.min(Number(r.value) || 1, 10));
      i = r.next;
    } else if (a === '--report' || a.startsWith('--report=')) {
      const r = takeValue(argv, i, '--report');
      out.report = r.value;
      i = r.next;
    } else if (a === '--help' || a === '-h') {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    } else {
      throw new Error(`未知参数：${a}\n${USAGE}`);
    }
  }
  return out;
}

function csvCell(v) {
  const s = v == null ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function fmtDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(s / 60);
  return m > 0 ? `${m} 分 ${s % 60} 秒` : `${s} 秒`;
}

let args;
try {
  args = parseArgs(process.argv.slice(2));
  if (!['dry-run', 'merge'].includes(args.mode)) throw new Error(`--mode 只能是 dry-run 或 merge（收到：${args.mode}）`);
  const scope = parseLibraryScope(args.library, { allowAll: true });
  args.library = scope.all ? 'all' : scope.key;
} catch (e) {
  process.stderr.write(`补全参数错误：${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
}

const cfg = loadConfig();
ensureDirs();
initLogger({ logDir: paths.logDir, logLevel: 'warn' });
openDb(cfg.server.dbPath);
migrate();

if (args.delay !== null) cfg.enrich.delayMs = args.delay;
if (args.yearTolerance !== null) cfg.enrich.yearTolerance = args.yearTolerance;
const dryRun = args.mode === 'dry-run';

const scope = parseLibraryScope(args.library, { allowAll: true });
const whereLib = scope.all ? '' : 'AND library_key = ?';
const params = scope.all ? [] : [scope.key];
let rows = all(
  `SELECT id, no, display_no, library_key, title, authors, year
     FROM works
    WHERE retired = 0
      AND COALESCE(doi, '') = '' AND COALESCE(arxiv_id, '') = '' AND COALESCE(link, '') = ''
      ${whereLib}
    ORDER BY library_key, sort_no, no`,
  params,
);
if (args.limit > 0) rows = rows.slice(0, args.limit);

const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
const reportPrefix = args.report || path.join(paths.dataDir, `enrich-${stamp}`);
const jsonlPath = `${reportPrefix}.jsonl`;
const csvPath = `${reportPrefix}.csv`;
const summaryPath = `${reportPrefix}.summary.json`;

process.stdout.write(
  `${dryRun ? '预览' : '写库'}模式：待处理 ${rows.length} 条（作用域 ${args.library}，全库仍缺 ${countMissing('all')} 条）\n` +
    `报告：${jsonlPath}\n`,
);

if (!rows.length) {
  process.stdout.write('没有需要补全的条目。\n');
  closeDb();
  process.exit(0);
}

const results = new Map(); // no -> final result
const startedAt = Date.now();
let processed = 0;

function record(r) {
  results.set(r.no, r);
  const line = {
    pass: r.pass,
    no: r.no,
    displayNo: r.displayNo,
    library: r.libraryKey,
    year: r.year,
    title: r.title,
    status: r.status,
    applied: r.applied === true,
    reason: r.reason || '',
    similarity: r.similarity ?? null,
    doi: r.doi || '',
    arxivId: r.arxivId || '',
    matchedTitle: r.matchedTitle || '',
    matchedYear: r.matchedYear ?? null,
    source: r.source || '',
  };
  fs.appendFileSync(jsonlPath, `${JSON.stringify(line)}\n`, 'utf8');
}

async function runPass(list, pass) {
  for (const row of list) {
    let r;
    try {
      r = await enrichOne(row.no, { dryRun });
    } catch (e) {
      r = { ok: true, no: row.no, status: 'error', reason: e instanceof Error ? e.message : String(e), applied: false };
    }
    const flat = { ...r, pass, libraryKey: r.libraryKey || row.library_key, displayNo: r.displayNo || row.display_no, title: r.title || row.title, year: r.year ?? row.year };
    processed += 1;
    if (r.skipped) flat.status = 'skipped';
    record(flat);
    if (processed % 10 === 0 || processed === rows.length) {
      const elapsed = Date.now() - startedAt;
      const per = elapsed / processed;
      const left = rows.length - processed;
      const filled = [...results.values()].filter((x) => x.status === 'filled').length;
      const errors = [...results.values()].filter((x) => x.status === 'error').length;
      process.stdout.write(
        `  [${processed}/${rows.length}] 命中 ${filled}　失败 ${errors}　${(per / 1000).toFixed(1)}s/条　已用 ${fmtDuration(elapsed)}　预计剩余 ${fmtDuration(per * left)}\n`,
      );
    }
    await sleep(cfg.enrich.delayMs);
  }
}

await runPass(rows, 1);
for (let p = 2; p <= args.retries + 1; p += 1) {
  const retryRows = [...results.values()].filter((r) => r.status === 'error');
  if (!retryRows.length) break;
  process.stdout.write(`第 ${p} 轮：重试 ${retryRows.length} 条网络失败条目（等 5 秒）…\n`);
  await sleep(5000);
  const byNo = new Map(rows.map((r) => [r.no, r]));
  await runPass(retryRows.map((r) => byNo.get(r.no)).filter(Boolean), p);
}

const final = [...results.values()].filter((r) => r.status !== 'skipped');
const by = (s) => final.filter((r) => r.status === s).length;
const filledByLib = {};
for (const r of final) if (r.status === 'filled') filledByLib[r.libraryKey] = (filledByLib[r.libraryKey] || 0) + 1;

const summary = {
  ok: true,
  mode: args.mode,
  library: args.library,
  scanned: final.length,
  filled: by('filled'),
  rejected: by('rejected'),
  no_match: by('no_match'),
  errors: by('error'),
  filledByLibrary: filledByLib,
  missingAfter: countMissing('all'),
  durationMs: Date.now() - startedAt,
  report: { jsonl: jsonlPath, csv: csvPath },
};

// CSV：全部扫描结果（写库模式里 filled=已写入；预览模式 filled=可写入）
const header = ['库', '编号', '标题', '年份', '状态', '原因', '匹配标题', '匹配年份', '相似度', 'DOI', 'arXiv'];
const lines = [header.join(',')];
for (const r of final) {
  lines.push(
    [
      r.libraryKey,
      r.displayNo || r.no,
      r.title,
      r.year,
      r.status,
      r.reason,
      r.matchedTitle,
      r.matchedYear,
      r.similarity,
      r.doi || '',
      r.arxivId || '',
    ]
      .map(csvCell)
      .join(','),
  );
}
fs.writeFileSync(csvPath, `\uFEFF${lines.join('\r\n')}\r\n`, 'utf8');
fs.writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');

if (args.json) {
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
} else {
  process.stdout.write(
    `\n完成：扫描 ${summary.scanned} 条 · 命中 ${summary.filled} · 未采用 ${summary.rejected} · 未检索到 ${summary.no_match} · 失败 ${summary.errors}\n` +
      `耗时 ${fmtDuration(summary.durationMs)}；全库仍缺标识符 ${summary.missingAfter} 条\n` +
      `报告：${jsonlPath}\n      ${csvPath}\n      ${summaryPath}\n`,
  );
  const sample = [...results.values()].filter((r) => r.status === 'filled').slice(0, 5);
  if (sample.length) {
    process.stdout.write('命中样例（请抽查标题/年份是否真的对得上）：\n');
    for (const r of sample) {
      process.stdout.write(`  ${r.displayNo || r.no}  ${r.title}\n    → ${r.matchedTitle || ''}（${r.matchedYear || '?'}，相似度 ${r.similarity}）\n`);
    }
  }
}

closeDb();
process.exitCode = 0;
