#!/usr/bin/env node
/**
 * `npm run import` 的入口（唯一 CSV 数据入口，v7 起支持多文献库）。
 *
 * 用法示例：
 *   node server/import-cli.js                              # 全库 dry-run（默认：all + dry-run，只报告不写盘）
 *   node server/import-cli.js --mode=merge                 # 全库写盘（每个库一个事务）
 *   node server/import-cli.js --library=ml                 # 只 dry-run 机器学习库
 *   node server/import-cli.js --library=ml --mode=merge    # 只写机器学习库
 *   node server/import-cli.js --library=sp --path="D:/tmp/signal.csv"   # 单库 + 自定义 CSV
 *   node server/import-cli.js --json                       # 机器可读输出（供脚本消费）
 *   node server/import-cli.js --dry-run                    # 兼容旧别名 = --mode=dry-run
 *   node server/import-cli.js --csv="D:/tmp/agent.csv"     # 兼容旧别名 = --path（单库）
 *
 * 退出码：0 = 正常；1 = 存在无效行（invalid>0）或有库导入失败，或参数/运行错误。
 * 约定：--path/--csv 仅单库可用，--library=all 时传路径直接报错（避免「以为只导一个文件」）。
 */
import { loadConfig, applyDbSettings, ensureDirs, paths } from './config.js';
import { openDb, closeDb, all } from './db.js';
import { migrate } from './migrate.js';
import { initLogger } from './logger.js';
import { importWorks, formatReport } from './services/importer.js';
import { libraryKeys, parseLibraryScope } from './libraries.js';

const USAGE = [
  '用法：node server/import-cli.js [--library=all|<key>] [--mode=dry-run|merge] [--path=<csv>] [--json]',
  '  默认：--library=all --mode=dry-run',
  `  可用库：all, ${libraryKeys().join(', ')}`,
].join('\n');

/** 取 `--key=value` 的值（也支持 `--key value` 与旧式 `--key`） */
function takeValue(argv, i, name) {
  const a = argv[i];
  const eq = a.indexOf('=');
  if (eq > 0) return { value: a.slice(eq + 1), next: i };
  const next = i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[i + 1] : '';
  if (!next) throw new Error(`参数 ${name} 缺少取值`);
  return { value: next, next: i + 1 };
}

function parseArgs(argv) {
  const out = { mode: 'dry-run', library: 'all', csvPath: null, json: false };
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
    } else if (a === '--path' || a.startsWith('--path=') || a === '--csv' || a.startsWith('--csv=')) {
      const r = takeValue(argv, i, a.startsWith('--csv') ? '--csv' : '--path');
      out.csvPath = r.value;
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

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

let args;
try {
  args = parseArgs(process.argv.slice(2));
  if (!['dry-run', 'merge'].includes(args.mode)) {
    throw new Error(`--mode 只能是 dry-run 或 merge（收到：${args.mode}）`);
  }
  // 提前校验库 key / path 组合，避免为了一个参数错误去开库迁移
  const scope = parseLibraryScope(args.library, { allowAll: true });
  if (scope.all && args.csvPath) {
    throw new Error('--path/--csv 只能与单个 --library 搭配；全库导入请去掉路径参数');
  }
  args.library = scope.all ? 'all' : scope.key;
} catch (e) {
  fail(`导入参数错误：${e instanceof Error ? e.message : String(e)}`);
}

const cfg = loadConfig();
ensureDirs();
initLogger({ logDir: paths.logDir, logLevel: cfg.server.logLevel });
openDb(cfg.server.dbPath);
migrate();
applyDbSettings(all);

let result;
try {
  result = importWorks({
    mode: args.mode,
    library: args.library,
    // 单库未显式给路径时，服务层按注册表里的 csvPath 读取；all 模式由服务层逐库取路径
    csvPath: args.csvPath || undefined,
  });
} catch (e) {
  closeDb();
  fail(`导入失败：${e instanceof Error ? e.message : String(e)}`);
}

if (args.json) {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} else {
  process.stdout.write(`${formatReport(result)}\n`);
  const works = all('SELECT count(*) AS n FROM works WHERE retired = 0')[0].n;
  const byLib = all(
    'SELECT library_key AS k, count(*) AS n FROM works WHERE retired = 0 GROUP BY library_key ORDER BY library_key',
  )
    .map((r) => `${r.k}=${r.n}`)
    .join(' ');
  process.stdout.write(`库内合计：works=${works}（未退休）${byLib ? `　${byLib}` : ''}\n`);
}

closeDb();

const failed = result && Array.isArray(result.libraries)
  ? (result.totals.failed || 0) > 0
  : result && result.ok === false;
const invalid = result && Array.isArray(result.libraries)
  ? Number(result.totals.invalid || 0)
  : Number((result && result.invalid) || 0);
process.exitCode = failed || invalid > 0 ? 1 : 0;
