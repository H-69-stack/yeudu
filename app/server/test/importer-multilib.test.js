/**
 * 多文献库导入链路测试（v7）。
 *
 * 覆盖：
 *   1. 8 个真实 CSV 的读取计数 / 编号唯一性 / display_no 口径；
 *   2. 专题编号规则（数字前缀、dl 的 T 前缀、无前缀按首次出现顺序 1..n）；
 *   3. 三套 profile 的字段映射（中文标题、核验状态、备注、type 原样保留）；
 *   4. merge 全库到临时库 → 分库计数、sort_no、retired；
 *   5. 幂等（二次导入 unchanged=全量）；
 *   6. retire 严格按库隔离；字段锁（fields_locked）不覆盖用户改动；
 *   7. 临时 CSV 的无效行跳过、年份/链接归一、表头乱序+BOM、缺必需列不崩。
 *
 * 约定：真实 CSV 只读；所有写操作都发生在 os.tmpdir() 下的临时 SQLite 文件，
 * 绝不打开 data/app.db。每个用例各自开/关一次临时库（db.js 是进程级单例，故先 closeDb）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDb, closeDb, exec, all, get, run } from '../db.js';
import { importWorks, readLibraryRecords } from '../services/importer.js';
import { libraryDefs, DEFAULT_LIBRARY } from '../libraries.js';

const SCHEMA = fs.readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');

const DEFS = libraryDefs();
const DEF_BY_KEY = new Map(DEFS.map((d) => [d.key, d]));

/**
 * 独立数一遍 CSV 的数据行数（带引号/字段内换行的 RFC4180 子集）。
 * 行数不再写死：清单会随整理增删，测试不该因为「库里有几行」而红。
 */
function countCsvRecords(file) {
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  let lines = 0;
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      if (inQuotes && text[i + 1] === '"') i += 1;
      else inQuotes = !inQuotes;
    } else if (ch === '\n' && !inQuotes) {
      lines += 1;
    }
  }
  if (text && !text.endsWith('\n')) lines += 1;
  return Math.max(0, lines - 1); // 减掉表头
}

/** 9 个库的真实行数（按当前 CSV 现算） */
const COUNTS = Object.fromEntries(DEFS.map((d) => [d.key, countCsvRecords(d.csvPath)]));
const TOTAL = Object.values(COUNTS).reduce((a, b) => a + b, 0);

/** 在临时库里跑一段用例：openDb → schema → fn → closeDb → 删目录 */
function withTempDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlit-multilib-'));
  const file = path.join(dir, 'test.db');
  openDb(file);
  exec(SCHEMA);
  try {
    return fn(file);
  } finally {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** 临时 CSV 文件（用完即删） */
function withTempCsv(content, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlit-csv-'));
  const file = path.join(dir, 'temp.csv');
  fs.writeFileSync(file, content, 'utf8');
  try {
    return fn(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function numbersOf(records) {
  return [...new Set(records.map((r) => r.sectionNo))].sort((a, b) => a - b);
}

function range(n) {
  return Array.from({ length: n }, (_, i) => i + 1);
}

// ─────────────────────────────────────────────────────────────
// 1. 读取：计数 + 编号唯一性
// ─────────────────────────────────────────────────────────────
test('12 个库的 readLibraryRecords 计数与编号口径（兼容待扩充空库）', () => {
  assert.equal(DEFS.length, 12);

  const seenNo = new Set();
  const allRecords = [];

  for (const def of DEFS) {
    const out = readLibraryRecords(def.key);
    assert.equal(out.library, def.key, `${def.key} library`);
    assert.equal(out.profile, def.profile, `${def.key} profile`);
    assert.equal(out.records.length, COUNTS[def.key], `${def.key} 行数`);
    assert.equal(out.invalid, 0, `${def.key} 不应有无效行`);
    assert.deepEqual(out.warnings, [], `${def.key} 不应有告警`);
    assert.ok(path.isAbsolute(out.csvPath), `${def.key} csvPath 应为绝对路径`);

    const displays = new Set();
    for (const r of out.records) {
      // displayNo = 库内原文编号
      assert.match(r.displayNo, /^\d+(?:\.\d+)?$/, `${def.key} displayNo 格式`);
      assert.ok(!displays.has(r.displayNo), `${def.key} displayNo 重复：${r.displayNo}`);
      displays.add(r.displayNo);

      // no 全局唯一：默认库保持原编号，其它库 = 前缀 + 原文编号
      assert.equal(r.libraryKey, def.key);
      if (def.key === DEFAULT_LIBRARY) {
        assert.equal(r.no, r.displayNo);
        assert.ok(!r.no.includes('-'));
      } else {
        assert.equal(r.no, `${def.prefix}${r.displayNo}`);
      }
      assert.ok(!seenNo.has(r.no), `works.no 全局重复：${r.no}`);
      seenNo.add(r.no);

      // 排序键 = section_no + 序号/100000
      assert.ok(r.sortNo > 0, `${r.no} sort_no 应 > 0`);
      assert.equal(Math.floor(r.sortNo), r.sectionNo);
    }
    allRecords.push(...out.records);
  }

  assert.equal(allRecords.length, TOTAL);
  assert.equal(seenNo.size, TOTAL, `no 应全局唯一（${TOTAL} 个）`);
});

// ─────────────────────────────────────────────────────────────
// 2. 专题编号规则
// ─────────────────────────────────────────────────────────────
test('专题编号：数字前缀原样保留，dl 认 T 前缀，无前缀按首次出现顺序编号', () => {
  // agentwf 的 "4 LLM Agent 工作流：..." → sectionNo=4，section 保留原文
  const awf = readLibraryRecords('agentwf').records;
  const sec4 = awf.find((r) => /^4\s/.test(r.sectionRaw));
  assert.ok(sec4, 'agentwf 应有 4 号专题');
  assert.equal(sec4.sectionNo, 4);
  assert.equal(sec4.section, sec4.sectionRaw);
  assert.ok(sec4.section.startsWith('4 LLM Agent 工作流'));

  // aiagent 的 "0 学科源流与智能体思想史" → 0（0 是合法节号）
  const aiagent = readLibraryRecords('aiagent').records;
  const sec0 = aiagent.find((r) => /^0\s/.test(r.sectionRaw));
  assert.ok(sec0);
  assert.equal(sec0.sectionNo, 0);
  assert.equal(sec0.section, sec0.sectionRaw);

  // dl：T1 取 1 且 section 原样保留 T 前缀
  const dl = readLibraryRecords('dl').records;
  const t1 = dl.find((r) => r.sectionRaw === 'T1 奠基与起源');
  assert.ok(t1, 'dl 应有 T1 专题');
  assert.equal(t1.sectionNo, 1);
  assert.equal(t1.section, 'T1 奠基与起源');
  for (const r of dl) {
    const m = /^T(\d+)\s+/i.exec(r.sectionRaw);
    assert.ok(m, `dl 专题都应带 T 前缀：${r.sectionRaw}`);
    assert.equal(r.sectionNo, Number(m[1]));
    assert.equal(r.section, r.sectionRaw);
  }
  assert.deepEqual(numbersOf(dl), range(16));

  // 无前缀的库：按库内首次出现顺序 1..n，section 补成 "n 原文"。
  // n 不写死：清单整理会增删专题，这里只校验「编号=首次出现序号」这条规则。
  for (const key of ['ml', 'sp', 'fd', 'ring', 'roll']) {
    const records = readLibraryRecords(key).records;
    const order = [];
    for (const r of records) if (!order.includes(r.sectionRaw)) order.push(r.sectionRaw);
    for (const r of records) {
      // 两种合法输入：① 原文自带数字前缀 → 直接采用；② 无前缀 → 按首次出现顺序补号
      if (/^\d+\s/.test(r.sectionRaw)) {
        assert.equal(r.sectionNo, Number(/^(\d+)/.exec(r.sectionRaw)[1]), `${key} 显式编号应保留`);
        assert.equal(r.section, r.sectionRaw, `${key} 显式编号原文不应改写`);
      } else {
        assert.equal(r.sectionNo, order.indexOf(r.sectionRaw) + 1, `${key} 专题编号应按首次出现顺序`);
        assert.equal(
          r.section,
          `${r.sectionNo} ${r.sectionRaw}`,
          `${key} 无前缀专题应补成 "n 原文"：${r.sectionRaw}`,
        );
      }
    }
  }

  // 反向检查：agentwf 的数字前缀没有被改写成 "n 原文" 之外的东西
  for (const r of awf) {
    const m = /^(\d+)\s+/.exec(r.sectionRaw);
    assert.ok(m);
    assert.equal(r.sectionNo, Number(m[1]));
    assert.equal(r.section, r.sectionRaw);
  }
});

// ─────────────────────────────────────────────────────────────
// 3. 三套 profile 的字段映射
// ─────────────────────────────────────────────────────────────
test('字段映射：titleZh / verifyStatus / 备注 / type 原样保留', () => {
  // signal：中文标题与核验状态每行都有；type 恒为 ''（无类型列）
  // 例外：标题本身是中文的行，清单里「中文标题」列留空（重复无意义），如 FD-498。
  const hasCJK = (s) => /[\u3400-\u9fff]/.test(String(s || ''));
  for (const key of ['sp', 'fd']) {
    const records = readLibraryRecords(key).records;
    for (const r of records) {
      assert.ok(r.titleZh || hasCJK(r.title), `${key} ${r.no} 外文标题的中文标题不应为空`);
      assert.ok(r.verifyStatus, `${key} ${r.no} 核验状态不应为空`);
      assert.equal(r.type, '', `${key} 无类型列 → type=''`);
      assert.equal(r.arxivId, null);
    }
    // 无 DOI 的行按 null 入库（不是空串）
    assert.ok(records.some((r) => r.doi === null), `${key} 应存在无 DOI 的行`);
    assert.ok(records.some((r) => typeof r.doi === 'string' && r.doi.length > 0));
  }

  // dl：中文标题有值；无 DOI/arXiv；备注列映射到 sourceNote（真实数据备注全空 → ''）
  const dl = readLibraryRecords('dl').records;
  assert.ok(dl.every((r) => r.titleZh), 'dl 中文标题不应为空');
  assert.ok(dl.every((r) => r.doi === null && r.arxivId === null));
  assert.ok(dl.every((r) => r.sourceNote === ''), 'dl 备注列当前全空 → sourceNote=""');

  // agent（aiagent）：没有 DOI 列 → doi=null；缺失列按空值处理
  const aiagent = readLibraryRecords('aiagent').records;
  assert.ok(aiagent.every((r) => r.doi === null));
  assert.ok(aiagent.every((r) => r.arxivId === null && r.isbn === null && r.link === null));
  assert.ok(aiagent.every((r) => r.sourceNote === ''));

  // 类型列必须原样保留，不能按 WORK_TYPES 白名单过滤/归一
  const aiTypes = new Set(aiagent.map((r) => r.type));
  assert.ok(aiTypes.has('预印本/技术报告'), '杂类型应原样保留');
  assert.deepEqual([...aiTypes].sort(), ['专著', '会议', '期刊', '非同行评审', '预印本/技术报告'].sort());
  const ringTypes = new Set(readLibraryRecords('ring').records.map((r) => r.type));
  assert.ok(ringTypes.has('技术报告/仓储'));
  assert.ok(ringTypes.has('专利'));

  // 中文标题/核验状态只属于 signal/dl，agent 侧保持 null
  assert.ok(readLibraryRecords('ml').records.every((r) => r.titleZh === null && r.verifyStatus === null));
});

// ─────────────────────────────────────────────────────────────
// 4. dry-run 不写盘
// ─────────────────────────────────────────────────────────────
test('dry-run 只报告不写盘', () => {
  withTempDb(() => {
    const report = importWorks({ mode: 'dry-run', library: 'ml' });
    assert.equal(report.ok, true);
    assert.equal(report.mode, 'dry-run');
    assert.equal(report.library, 'ml');
    assert.equal(report.read, COUNTS.ml);
    assert.equal(report.inserted, COUNTS.ml);
    assert.equal(report.updated, 0);
    assert.equal(report.retired, 0);
    assert.equal(all('SELECT count(*) AS n FROM works')[0].n, 0, 'dry-run 不应写入');
  });
});

// ─────────────────────────────────────────────────────────────
// 5. merge 全库 + 幂等
// ─────────────────────────────────────────────────────────────
test('merge 全库：分库计数、sort_no、库归属、retired=0', () => {
  withTempDb(() => {
    const report = importWorks({ mode: 'merge', library: 'all' });
    assert.equal(report.ok, true);
    assert.equal(report.mode, 'merge');
    assert.equal(report.libraries.length, 12);
    assert.equal(report.totals.failed, 0);
    assert.equal(report.totals.inserted, TOTAL);
    assert.equal(report.totals.read, TOTAL);
    assert.equal(report.totals.retired, 0);
    assert.equal(report.totals.invalid, 0);
    for (const lib of report.libraries) assert.equal(lib.ok, true, `${lib.library} ok`);

    assert.equal(all('SELECT count(*) AS n FROM works')[0].n, TOTAL);

    for (const def of DEFS) {
      const row = get(
        `SELECT count(*) AS n,
                COALESCE(sum(CASE WHEN sort_no > 0 THEN 1 ELSE 0 END), 0) AS sorted,
                COALESCE(sum(CASE WHEN origin = 'import' THEN 1 ELSE 0 END), 0) AS imported
           FROM works WHERE library_key = ?`,
        [def.key],
      );
      assert.equal(row.n, COUNTS[def.key], `${def.key} 行数`);
      assert.equal(row.sorted, COUNTS[def.key], `${def.key} 全部应有 sort_no>0`);
      assert.equal(row.imported, COUNTS[def.key], `${def.key} origin 应为 import`);
    }

    assert.equal(all('SELECT count(*) AS n FROM works WHERE retired = 1')[0].n, 0);

    // 库归属与 no/display_no 口径一致
    for (const row of all('SELECT no, display_no, library_key FROM works')) {
      const def = DEF_BY_KEY.get(row.library_key);
      assert.ok(def, `未知库：${row.library_key}`);
      if (def.key === DEFAULT_LIBRARY) assert.equal(row.no, row.display_no);
      else assert.equal(row.no, `${def.prefix}${row.display_no}`);
    }

    // 幂等：再导一次，一条不改
    const again = importWorks({ mode: 'merge', library: 'all' });
    assert.equal(again.totals.inserted, 0);
    assert.equal(again.totals.updated, 0);
    assert.equal(again.totals.unchanged, TOTAL);
    assert.equal(again.totals.retired, 0);
    assert.equal(again.totals.restored, 0);
    assert.equal(again.totals.skippedLocked, 0);
    for (const lib of again.libraries) {
      assert.equal(lib.unchanged, COUNTS[lib.library], `${lib.library} unchanged`);
    }
  });
});

// ─────────────────────────────────────────────────────────────
// 6. retire 严格按库隔离
// ─────────────────────────────────────────────────────────────
test('retire 按库隔离：先导 ml 再导 agentwf，ml 不被标退休', () => {
  withTempDb(() => {
    const ml = importWorks({ mode: 'merge', library: 'ml' });
    assert.equal(ml.inserted, COUNTS.ml);

    // 若 retire 没加 library_key 过滤，这一步会把整个 ml 库都标成 retired
    const awf = importWorks({ mode: 'merge', library: 'agentwf' });
    assert.equal(awf.inserted, COUNTS.agentwf);
    assert.equal(awf.retired, 0);

    assert.equal(
      all("SELECT count(*) AS n FROM works WHERE library_key = 'ml' AND retired = 1")[0].n,
      0,
      'ml 行不应被其他库的导入退休',
    );
    assert.equal(get("SELECT count(*) AS n FROM works WHERE library_key = 'ml'").n, COUNTS.ml);
    assert.equal(get("SELECT count(*) AS n FROM works WHERE library_key = 'agentwf'").n, COUNTS.agentwf);
    assert.equal(all('SELECT count(*) AS n FROM works')[0].n, COUNTS.agentwf + COUNTS.ml);

    // 反向再导一次 ml：agentwf 同样不受影响
    importWorks({ mode: 'merge', library: 'ml' });
    assert.equal(
      all("SELECT count(*) AS n FROM works WHERE library_key = 'agentwf' AND retired = 1")[0].n,
      0,
    );
  });
});

// ─────────────────────────────────────────────────────────────
// 7. 字段锁
// ─────────────────────────────────────────────────────────────
test('字段锁：fields_locked 里的 title 不被覆盖，解锁后恢复同步', () => {
  withTempDb(() => {
    importWorks({ mode: 'merge', library: 'sp' });

    const original = get("SELECT title FROM works WHERE no = 'SP-1'").title;
    run("UPDATE works SET title = ?, fields_locked = ? WHERE no = ?", [
      '人工改过的标题（不应被导入覆盖）',
      JSON.stringify(['title']),
      'SP-1',
    ]);

    const report = importWorks({ mode: 'merge', library: 'sp' });
    assert.equal(report.read, COUNTS.sp);
    assert.equal(report.inserted, 0);
    assert.equal(report.updated, 0);
    assert.equal(report.skippedLocked, 1);
    assert.equal(report.unchanged, COUNTS.sp - 1);
    assert.equal(get("SELECT title FROM works WHERE no = 'SP-1'").title, '人工改过的标题（不应被导入覆盖）');
    assert.deepEqual(JSON.parse(get("SELECT fields_locked FROM works WHERE no = 'SP-1'").fields_locked), ['title']);

    // 解除锁 → 下一次导入应把 CSV 原值写回
    run("UPDATE works SET fields_locked = '[]' WHERE no = 'SP-1'");
    const after = importWorks({ mode: 'merge', library: 'sp' });
    assert.equal(after.updated, 1);
    assert.equal(after.skippedLocked, 0);
    assert.equal(get("SELECT title FROM works WHERE no = 'SP-1'").title, original);
  });
});

// ─────────────────────────────────────────────────────────────
// 8. 临时 CSV：无效行 / 归一 / 表头乱序 + BOM / 缺必需列
// ─────────────────────────────────────────────────────────────
test('临时 CSV：无效行跳过、年份与链接归一、表头乱序与 BOM 容忍', () => {
  const header = '\uFEFF年份,标题,编号,专题,作者,链接';
  const rows = [
    '2020,正常标题,1.1,测试专题,作者A,https://example.com/a', // 有效
    '2020,,1.2,测试专题,作者B,', // 标题空 → invalid
    '2020,标题B,abc,测试专题,作者C,', // 编号非法 → invalid
    '2020,标题C,1.1,测试专题,作者D,', // 编号文件内重复 → invalid
    '无,标题D,1.3,测试专题,作者E,ftp://example.com/x', // 年份/链接非法 → 有效但归一为 null
  ];
  withTempCsv([header, ...rows].join('\n'), (csvPath) => {
    const out = readLibraryRecords('ml', { csvPath });
    assert.equal(out.records.length, 2);
    assert.equal(out.invalid, 3);
    assert.equal(out.records[0].no, 'ML-1.1');
    assert.equal(out.records[0].year, 2020);
    assert.equal(out.records[0].link, 'https://example.com/a');
    assert.equal(out.records[1].no, 'ML-1.3');
    assert.equal(out.records[1].year, null, '年份 "无" 应为 null');
    assert.equal(out.records[1].link, null, '非 http(s) 链接应为 null');
    // 表头乱序不影响映射；两条记录同一专题 → 同一 sectionNo
    assert.equal(out.records[0].sectionNo, 1);
    assert.equal(out.records[0].section, '1 测试专题');
    assert.equal(out.records[1].sectionNo, 1);

    const reasons = out.warnings.map((w) => w.reason).join('\n');
    assert.match(reasons, /标题为空/);
    assert.match(reasons, /编号格式不合法/);
    assert.match(reasons, /重复/);
    assert.match(reasons, /年份无法解析/);
    assert.match(reasons, /链接不是 http/);
  });
});

test('临时 CSV：缺少必需列时记 warning 而不是抛错', () => {
  withTempCsv('编号,专题,年份\n1.1,测试专题,2020', (csvPath) => {
    const out = readLibraryRecords('ml', { csvPath });
    assert.equal(out.records.length, 0);
    assert.equal(out.warnings.length, 1);
    assert.equal(out.warnings[0].line, 1);
    assert.match(out.warnings[0].reason, /缺少必需列/);
  });
});

test('临时 CSV：dl profile 的备注列映射到 sourceNote', () => {
  const header = '序号,主题,英文标题,中文标题,作者,年份,出处,类型,贡献定位,备注';
  const row = '1,T7 测试主题,English Title,中文标题,作者A,2024,测试出处,奠基,贡献定位,内部备注';
  withTempCsv(`${header}\n${row}`, (csvPath) => {
    const out = readLibraryRecords('dl', { csvPath });
    assert.equal(out.records.length, 1);
    const r = out.records[0];
    assert.equal(r.no, 'DL-1');
    assert.equal(r.sectionNo, 7);
    assert.equal(r.section, 'T7 测试主题');
    assert.equal(r.title, 'English Title');
    assert.equal(r.titleZh, '中文标题');
    assert.equal(r.type, '奠基');
    assert.equal(r.sourceNote, '内部备注', '备注列应映射到 sourceNote');
    assert.equal(r.doi, null);
    assert.equal(r.arxivId, null);
  });
});

// ─────────────────────────────────────────────────────────────
// 9. 参数校验
// ─────────────────────────────────────────────────────────────
test('参数校验：非法 mode / 非法库 key / all+path 抛 E_BAD_REQUEST', () => {
  const assertBad = (fn) => assert.throws(fn, (e) => e && e.code === 'E_BAD_REQUEST');

  assertBad(() => importWorks({ mode: 'replace', library: 'ml' }));
  assertBad(() => importWorks({ mode: 'merge', library: 'nope' }));
  assertBad(() => importWorks({ mode: 'dry-run', library: 'all', csvPath: 'whatever.csv' }));
});

// ─────────────────────────────────────────────────────────────
// 10. 补全结果不被重跑导入抹掉（与 services/enrich.js 的配合边界）
// ─────────────────────────────────────────────────────────────
test('重跑导入：清单没有标识符列时，已补全的 DOI/arXiv/链接保持不动', () => {
  const csv = '编号,专题,作者,标题,年份,出处,类型,贡献定位\n1.1,专题甲,作者A,论文甲,2020,某出处,期刊,某贡献';
  withTempDb(() => {
    withTempCsv(csv, (csvPath) => {
      const first = importWorks({ mode: 'merge', library: 'aiagent', csvPath });
      assert.equal(first.inserted, 1);

      const no = 'AIA-1.1';
      run("UPDATE works SET doi = '10.1000/x', arxiv_id = '2401.00001', link = 'https://example.com/x' WHERE no = ?", [no]);

      const second = importWorks({ mode: 'merge', library: 'aiagent', csvPath });
      assert.equal(second.updated, 0, '题录没有变化时不应产生更新');
      const w = get('SELECT doi, arxiv_id, link FROM works WHERE no = ?', [no]);
      assert.equal(w.doi, '10.1000/x');
      assert.equal(w.arxiv_id, '2401.00001');
      assert.equal(w.link, 'https://example.com/x');
    });
  });
});

test('重跑导入：清单有标识符列但留空时，也不清空已补全的值（只补不抹）', () => {
  const header = '编号,专题,作者,标题,年份,出处,类型,贡献定位,DOI,arXiv编号,链接';
  const row = '1.1,专题甲,作者A,论文甲,2020,某出处,期刊,某贡献,,,';
  withTempDb(() => {
    withTempCsv(`${header}\n${row}`, (csvPath) => {
      importWorks({ mode: 'merge', library: 'agentwf', csvPath });
      const no = '1.1';
      run("UPDATE works SET doi = '10.1000/y', arxiv_id = '2401.00002', link = 'https://example.com/y' WHERE no = ?", [no]);

      const second = importWorks({ mode: 'merge', library: 'agentwf', csvPath });
      assert.equal(second.updated, 0);
      const w = get('SELECT doi, arxiv_id, link FROM works WHERE no = ?', [no]);
      assert.equal(w.doi, '10.1000/y');
      assert.equal(w.arxiv_id, '2401.00002');
      assert.equal(w.link, 'https://example.com/y');

      // 反向：清单里给了新值时仍然以清单为准（导入不是“只读保护”，而是“不拿空值覆盖”）
      withTempCsv(`${header}\n1.1,专题甲,作者A,论文甲,2020,某出处,期刊,某贡献,10.1000/z,,`, (p2) => {
        importWorks({ mode: 'merge', library: 'agentwf', csvPath: p2 });
        assert.equal(get('SELECT doi FROM works WHERE no = ?', [no]).doi, '10.1000/z');
      });
    });
  });
});
