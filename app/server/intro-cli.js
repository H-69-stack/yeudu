#!/usr/bin/env node
/**
 * 批量生成「内容简介」的 CLI 入口（§27）。
 *
 * 特点：
 *   - 只处理 intro_zh 为空的条目；每行独立生成并提交，Ctrl+C 不丢已完成的简介；
 *   - --force 时按快照全量重写（改文风后刷新），同样逐行提交；
 *   - 先按批抓摘要（arXiv 批量 + Crossref 单条），再并发调 LLM，避免每条都重复请求；
 *   - 逐批追加 JSONL 报告，跑完落 CSV + 汇总；报告里带摘要来源与 token 用量，便于核算成本；
 *   - 可中断续跑：重跑同一条命令会从剩余条目继续（不会重写已有简介，除非 --force）。
 *
 * 用法：
 *   node server/intro-cli.js                       # 全库、只预览 10 条（默认 dry-run）
 *   node server/intro-cli.js --mode=merge          # 全库写库（默认批大小 20）
 *   node server/intro-cli.js --library=ml --mode=merge --limit=50 --concurrency=6
 *   node server/intro-cli.js --mode=merge --force --concurrency=6   # 全量按新文风重写
 *   node server/intro-cli.js --report=D:/tmp/intro-report
 *
 * 参数：--library=all|<key>  --mode=dry-run|merge  --limit=N（总条数，0=不限）
 *      --batch=N（每批条数，1–200，默认 20）  --concurrency=N（1–12）
 *      --force（连已有简介一起重写）  --report=<前缀>  --json  --help
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, ensureDirs, paths } from './config.js';
import { openDb, closeDb } from './db.js';
import { migrate } from './migrate.js';
import { initLogger } from './logger.js';
import { scanBatch, countPendingIntro, introStats } from './services/intro.js';
import { libraryKeys, parseLibraryScope } from './libraries.js';

const USAGE = [
  '用法：node server/intro-cli.js [--library=all|<key>] [--mode=dry-run|merge] [--limit=N] [--batch=N] [--concurrency=N] [--provider=id] [--model=name] [--force] [--report=prefix] [--json]',
  '  默认：--library=all --mode=dry-run --batch=20 --concurrency=4 --limit=0（不限）',
  '  --provider / --model：临时覆盖本次生成的 provider 与模型（不改配置）',
  '  --force：连已有简介一起重写（默认只补空缺）',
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
  const out = { library: 'all', mode: 'dry-run', limit: 0, batch: 20, concurrency: 0, provider: null, model: null, report: null, json: false, force: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') out.json = true;
    else if (a === '--force') out.force = true;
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
    } else if (a === '--batch' || a.startsWith('--batch=')) {
      const r = takeValue(argv, i, '--batch');
      out.batch = Math.max(1, Math.min(Number(r.value) || 20, 200));
      i = r.next;
    } else if (a === '--concurrency' || a.startsWith('--concurrency=')) {
      const r = takeValue(argv, i, '--concurrency');
      out.concurrency = Math.max(0, Math.min(Number(r.value) || 0, 12));
      i = r.next;
    } else if (a === '--provider' || a.startsWith('--provider=')) {
      const r = takeValue(argv, i, '--provider');
      out.provider = r.value;
      i = r.next;
    } else if (a === '--model' || a.startsWith('--model=')) {
      const r = takeValue(argv, i, '--model');
      out.model = r.value;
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
  process.stderr.write(`简介参数错误：${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
}

const cfg = loadConfig();
ensureDirs();
initLogger({ logDir: paths.logDir, logLevel: 'warn' });
openDb(cfg.server.dbPath);
migrate();

if (args.concurrency > 0) cfg.intro.concurrency = args.concurrency;
if (args.provider) cfg.intro.provider = args.provider;
if (args.model) cfg.intro.model = args.model;
const dryRun = args.mode === 'dry-run';

const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
const reportPrefix = args.report || path.join(paths.dataDir, `intro-${stamp}`);
const jsonlPath = `${reportPrefix}.jsonl`;
const csvPath = `${reportPrefix}.csv`;
const summaryPath = `${reportPrefix}.summary.json`;

const stats0 = introStats(args.library);
const pending = args.force ? stats0.total : countPendingIntro(args.library);
const target = args.limit > 0 ? Math.min(args.limit, pending) : pending;
process.stdout.write(
  `${dryRun ? '预览' : '写库'}模式${args.force ? '（全量重写）' : ''}：作用域 ${args.library}，` +
    `${args.force ? `共 ${pending} 条全部重写` : `待生成 ${pending} 条`}，本次处理 ${target} 条` +
    `（每批 ${args.batch}，并发 ${cfg.intro.concurrency}，模型 ${cfg.intro.model}）\n报告：${jsonlPath}\n`,
);

const results = new Map();
const startedAt = Date.now();
let done = 0;
let written = 0;
let failed = 0;
let promptTokens = 0;
let completionTokens = 0;

function record(it) {
  if (!it) return;
  results.set(it.no, it);
  const line = {
    no: it.no,
    displayNo: it.displayNo || it.no,
    library: it.library,
    title: it.title,
    year: it.year,
    status: it.ok ? 'ok' : 'error',
    intro: it.ok ? it.intro : '',
    model: it.ok ? it.model : '',
    abstractSource: it.ok ? it.abstractSource : '',
    promptTokens: it.promptTokens ?? null,
    completionTokens: it.completionTokens ?? null,
    error: it.ok ? '' : it.error || '',
  };
  fs.appendFileSync(jsonlPath, `${JSON.stringify(line)}\n`, 'utf8');
}

while (done < target) {
  const batch = Math.min(args.batch, target - done);
  let summary;
  try {
    summary = await scanBatch({
      library: args.library,
      limit: batch,
      offset: args.force ? done : 0,
      dryRun,
      force: args.force,
      concurrency: cfg.intro.concurrency,
      onProgress: (i, n) => {
        if (i === n || i % 5 === 0) {
          const elapsed = Date.now() - startedAt;
          const per = (done + i) > 0 ? elapsed / (done + i) : 0;
          process.stdout.write(
            `  [${done + i}/${target}] 完成 ${written}　失败 ${failed}　${(per / 1000).toFixed(1)}s/条　已用 ${fmtDuration(elapsed)}　预计剩余 ${fmtDuration(per * (target - done - i))}\n`,
          );
        }
      },
    });
  } catch (e) {
    process.stderr.write(`批次中止：${e instanceof Error ? e.message : String(e)}\n`);
    break;
  }
  if (!summary.scanned) break;
  for (const it of summary.items) {
    record(it);
    if (it.ok) {
      written += 1;
      promptTokens += it.promptTokens || 0;
      completionTokens += it.completionTokens || 0;
    } else {
      failed += 1;
    }
  }
  done += summary.scanned;
  if (summary.scanned < batch) break;
}

const stats = introStats('all');
const summary = {
  ok: true,
  mode: args.mode,
  force: args.force,
  library: args.library,
  model: cfg.intro.model,
  processed: done,
  written,
  failed,
  pendingAfter: countPendingIntro('all'),
  coverage: { total: stats.total, done: stats.done, pending: stats.pending },
  tokens: { prompt: promptTokens, completion: completionTokens },
  durationMs: Date.now() - startedAt,
  report: { jsonl: jsonlPath, csv: csvPath },
};

// CSV：逐条结果（写库模式下 ok=已写入；预览模式下 ok=可写入）
const header = ['库', '编号', '标题', '年份', '状态', '摘要来源', '模型', '简介', '错误'];
const lines = [header.join(',')];
for (const it of results.values()) {
  lines.push(
    [it.library, it.displayNo || it.no, it.title, it.year, it.ok ? 'ok' : 'error', it.abstractSource || '', it.model || '', it.intro || '', it.error || '']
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
    `\n完成：处理 ${summary.processed} 条 · 写入 ${summary.written} · 失败 ${summary.failed}\n` +
      `全库已生成 ${stats.done}/${stats.total}，仍缺 ${stats.pending} 条；耗时 ${fmtDuration(summary.durationMs)}\n` +
      `tokens：输入 ${promptTokens}、输出 ${completionTokens}\n` +
      `报告：${jsonlPath}\n      ${csvPath}\n      ${summaryPath}\n`,
  );
  const sample = [...results.values()].filter((x) => x.ok).slice(0, 3);
  if (sample.length) {
    process.stdout.write('简介样例（请抽查是否与原文相符）：\n');
    for (const it of sample) process.stdout.write(`  ${it.displayNo || it.no}  ${it.title}\n    ${it.intro}\n`);
  }
}

closeDb();
process.exitCode = 0;
