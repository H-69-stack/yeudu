/**
 * 批量抓取 Crossref 被引 + 重算「值得读」分数（v10）。
 *
 * 用法：
 *   node server/metrics-cli.js                              # 全库抓未抓过的 DOI，再重算
 *   node server/metrics-cli.js --library=agentwf --limit=50 # 先小批量试
 *   node server/metrics-cli.js --force --limit=0            # 全部重抓（含已抓过的）
 *   node server/metrics-cli.js --skip-fetch                 # 只重算分数
 *
 * 抓取是幂等的：失败的 DOI 不写 citations_at，下次会重试；404（Crossref 不认识）记 0 分并落时间戳。
 * 每年 Crossref 只要求带 mailto 进礼貌池，可在 config.local.json 的 metrics.mailto 里配置。
 */
import fs from 'node:fs';
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { openDb, closeDb, all } from './db.js';
import { config, paths } from './config.js';
import { metricsStatus, refreshCitations, recomputeScores } from './services/metrics.js';
import { listSections } from './services/artworks.js';

function parseArgs(argv) {
  const out = {
    library: 'all',
    limit: 0,
    concurrency: config.metrics.concurrency,
    force: false,
    skipFetch: false,
    report: path.join(paths.dataDir, `metrics-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`),
    json: false,
  };
  for (const a of argv) {
    if (a === '--force') out.force = true;
    else if (a === '--skip-fetch') out.skipFetch = true;
    else if (a === '--json') out.json = true;
    else if (a.startsWith('--library=')) out.library = a.slice('--library='.length);
    else if (a.startsWith('--limit=')) out.limit = Number(a.slice('--limit='.length)) || 0;
    else if (a.startsWith('--concurrency=')) out.concurrency = Number(a.slice('--concurrency='.length)) || 3;
    else if (a.startsWith('--report=')) out.report = a.slice('--report='.length);
    else if (a === '--help' || a === '-h') {
      console.log(
        [
          '用法：node server/metrics-cli.js [选项]',
          '  --library=all|agentwf|ml|…   范围（默认 all）',
          '  --limit=N                    本次最多抓多少个 DOI（0=全部）',
          '  --concurrency=N              并发（1–8，默认 3）',
          '  --force                      连已抓过的也重抓',
          '  --skip-fetch                 不联网，只重算 pick_score',
          '  --report=prefix              报告前缀（生成 .csv / .summary.json）',
          '  --json                       结束时打印 JSON 汇总',
        ].join('\n'),
      );
      process.exit(0);
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
openDb(config.server.dbPath);

function fmtDur(ms) {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
}

let report = null;
try {
  const before = metricsStatus(args.library);
  console.log(
    `范围 ${args.library}：${before.total} 条，有 DOI ${before.withDoi}，有 arXiv ${before.withArxiv ?? 0}，已抓 ${before.withCitations}，已评分 ${before.scored}`,
  );

  if (!args.skipFetch) {
    console.log(`开始抓 Crossref + OpenAlex 被引（并发 ${args.concurrency}${args.force ? '，强制重抓' : ''}）…`);
    let lastLog = 0;
    const out = await refreshCitations({
      library: args.library,
      limit: args.limit,
      force: args.force,
      concurrency: args.concurrency,
      onProgress: (p) => {
        if (p.done - lastLog >= 25 || p.done === p.total) {
          lastLog = p.done;
          console.log(`  [${p.done}/${p.total}] 有被引 ${p.ok} · 失败 ${p.failed}`);
        }
      },
    });
    console.log(
      `抓取完成：目标 ${out.targets} · 有被引 ${out.filled} · 0 引用 ${out.noMatch} · 失败 ${out.failed} · 用时 ${fmtDur(out.durationMs)}`,
    );
    report = out;
  }

  console.log('重算 pick_score…');
  const score = recomputeScores({ library: args.library });
  console.log(`  已更新 ${score.updated} 条`);

  const after = metricsStatus(args.library);
  console.log(
    `现状：有被引 ${after.withCitations}/${after.total}，已评分 ${after.scored}，最近抓取 ${
      after.lastAt ? new Date(after.lastAt).toLocaleString('zh-CN') : '—'
    }`,
  );

  // 每个专题打印前三，便于人工确认分数是否合理
  const libs = args.library === 'all' ? null : args.library;
  const sections = listSections({ library: args.library });
  const rows = [];
  for (const s of sections) {
    const top = all(
      `SELECT w.no, w.display_no, w.library_key, w.title, w.year, w.type, w.citations, w.pick_score
         FROM works w WHERE w.retired = 0 AND w.library_key = ? AND w.section_no = ?
        ORDER BY w.pick_score DESC, IFNULL(w.citations,-1) DESC, IFNULL(w.year,0) DESC LIMIT 10`,
      [s.libraryKey, s.sectionNo],
    );
    const latest = all(
      `SELECT w.no, w.display_no, w.library_key, w.title, w.year, w.type, w.citations, w.pick_score
         FROM works w WHERE w.retired = 0 AND w.library_key = ? AND w.section_no = ?
        ORDER BY IFNULL(w.year,0) DESC, w.sort_no DESC LIMIT 10`,
      [s.libraryKey, s.sectionNo],
    );
    top.forEach((r, i) =>
      rows.push({ ...r, library: s.libraryKey, sectionNo: s.sectionNo, section: s.section, kind: '精华', rank: i + 1 }),
    );
    latest.forEach((r, i) =>
      rows.push({ ...r, library: s.libraryKey, sectionNo: s.sectionNo, section: s.section, kind: '最新', rank: i + 1 }),
    );
    if (s.libraryKey === (libs || s.libraryKey)) {
      console.log(`\n[${s.libraryKey} ${s.sectionNo}] ${s.section}`);
      top
        .slice(0, 3)
        .forEach((r, i) => console.log(`  ${i + 1}. ${r.display_no || r.no} · ${r.year || '—'} · 被引 ${r.citations ?? '—'} · ${r.title}`));
    }
  }

  // CSV 报告
  await mkdir(path.dirname(args.report), { recursive: true });
  const csvPath = `${args.report}.csv`;
  const esc = (v) => `"${String(v ?? '').replaceAll('"', '""')}"`;
  const lines = [
    ['库', '专题号', '专题', '类型', '排名', '编号', '标题', '年份', '类别', '被引', '分数'].map(esc).join(','),
    ...rows.map((r) =>
      [r.library, r.sectionNo, r.section, r.kind, r.rank, r.display_no || r.no, r.title, r.year, r.type, r.citations ?? '', r.pick_score]
        .map(esc)
        .join(','),
    ),
  ];
  fs.writeFileSync(csvPath, `\uFEFF${lines.join('\r\n')}`, 'utf8');

  const summary = {
    library: args.library,
    fetched: report
      ? {
          targets: report.targets,
          filled: report.filled,
          noMatch: report.noMatch,
          failed: report.failed,
          durationMs: report.durationMs,
        }
      : null,
    scored: score.updated,
    status: after,
    sections: sections.length,
    rows: rows.length,
    csv: csvPath,
    finishedAt: new Date().toISOString(),
  };
  fs.writeFileSync(`${args.report}.summary.json`, JSON.stringify(summary, null, 2), 'utf8');
  console.log(`\n报告：${csvPath}`);
  if (args.json) console.log(JSON.stringify(summary, null, 2));
} finally {
  closeDb();
}
