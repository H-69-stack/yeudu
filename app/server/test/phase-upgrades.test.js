/**
 * 本轮全面优化回归测试（P0–P3 + 12 库 + OpenAlex + spaceFix + 跨文献引用）。
 * 全部在 os.tmpdir() 临时 SQLite 文件中执行，零外网、绝不触碰生产库。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlit-upgrades-'));
process.env.AGENTLIT_DB = path.join(TMP, 'app.db');

const { loadConfig, config } = await import('../config.js');
loadConfig();
config.server.dbPath = process.env.AGENTLIT_DB;
const db = await import('../db.js');
db.openDb(config.server.dbPath);
const { migrate } = await import('../migrate.js');
migrate();

const { toAppError, ERROR_CODES } = await import('../errors.js');
const { absFromRel } = await import('../services/storage.js');
const { backfillTranslationIndex, danglingTranslationCount, translationIndexCount } = await import('../services/fts.js');
const { resolveJobStatus } = await import('../services/translate/pipeline.js');
const { buildContext } = await import('../services/chat/context.js');
const { assembleCitations } = await import('../services/chat/citations.js');
const { buildVocabulary, restoreSpaces } = await import('../services/pdf/spaceFix.js');
const { cleanArxivId, fetchOpenAlexCitation, refreshCitations, metricsStatus } = await import('../services/metrics.js');
const { libraryDefs, LIBRARY_GROUPS, libraryCatalog } = await import('../libraries.js');
const { listWorks } = await import('../services/artworks.js');

test.after(() => {
  try {
    db.closeDb();
  } catch {
    /* ignore */
  }
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('P0 errors：413/JSON/磁盘错误归一化且普通 Error 不泄露内部细节', () => {
  assert.ok(ERROR_CODES.E_FILE_MISSING && ERROR_CODES.E_FILE_MISSING.http === 410);
  assert.ok(ERROR_CODES.E_PARTIAL && ERROR_CODES.E_PARTIAL.http === 207);

  const e413 = toAppError({ type: 'entity.too.large', status: 413, message: 'request entity too large' });
  assert.equal(e413.code, 'E_TOO_LARGE');
  assert.equal(e413.http, 413);

  const eBad = toAppError({ type: 'entity.parse.failed', status: 400, message: 'Unexpected token' });
  assert.equal(eBad.code, 'E_BAD_REQUEST');

  const eDisk = toAppError({ code: 'ENOSPC', message: 'no space left' });
  assert.equal(eDisk.code, 'E_DISK');

  const eInt = toAppError(new Error('secret stack D:/private/path'));
  assert.equal(eInt.code, 'E_INTERNAL');
  assert.ok(!eInt.message.includes('private'), 'E_INTERNAL 不应把原始内部错误透给前端');
});

test('P3 storage：absFromRel 显式拒绝绝对路径与目录逃逸', () => {
  assert.throws(() => absFromRel('C:\\Windows\\win.ini'), (e) => e.code === 'E_PATH_OUT_OF_SCOPE');
  assert.throws(() => absFromRel(path.join(TMP, 'app.db')), (e) => e.code === 'E_PATH_OUT_OF_SCOPE');
  assert.throws(() => absFromRel('../secret.json'), (e) => e.code === 'E_PATH_OUT_OF_SCOPE');
});

test('P0 translate：resolveJobStatus 正确区分 done / partial / failed', () => {
  assert.equal(resolveJobStatus(10, 0), 'done');
  assert.equal(resolveJobStatus(8, 2), 'partial');
  assert.equal(resolveJobStatus(0, 5), 'failed');
});

test('P0 fts：backfillTranslationIndex 按有效段反向自愈悬空 segment_id 并重建索引', () => {
  const now = Date.now();
  const wid = db.run(
    `INSERT INTO works(no, section_no, section, title, library_key, display_no, sort_no, origin, fields_locked, created_at, updated_at)
     VALUES('9.1', 9, '9 test', 'Test FTS Heal', 'agentwf', '9.1', 9.00001, 'import', '[]', ?, ?)`,
    [now, now],
  ).lastInsertRowid;
  const aid = db.run(
    `INSERT INTO assets(work_id, kind, storage_rel_path, file_state, extract_status, extract_version, created_at, updated_at)
     VALUES(?, 'pdf', '9.1__test.pdf', 'present', 'ready', 6, ?, ?)`,
    [wid, now, now],
  ).lastInsertRowid;
  const segId = db.run(
    `INSERT INTO segments(asset_id, page_no, ord, text, char_len, is_math, is_label, is_heading, extract_version)
     VALUES(?, 1, 0, 'Agent workflow optimization', 27, 0, 0, 0, 6)`,
    [aid],
  ).lastInsertRowid;
  // 模拟重抽后 segment_id 悬空为 999999
  db.run(
    `INSERT INTO translations(cache_key, asset_id, segment_id, page_no, ord, src_text, dst_text, engine, model, src_lang, tgt_lang, prompt_fp, extract_version, created_at, hits)
     VALUES('k_heal_1', ?, 999999, 1, 0, 'Agent workflow optimization', '智能体工作流优化', 'deepseek', 'deepseek-chat', 'auto', 'zh-CN', 'fp1', 6, ?, 1)`,
    [aid, now],
  );
  assert.equal(danglingTranslationCount(), 1);
  const res = backfillTranslationIndex({ engine: 'deepseek', tgtLang: 'zh-CN' });
  assert.equal(res.indexed, 1);
  assert.equal(res.healed, 1);
  assert.equal(res.dangling, 0);
  assert.equal(translationIndexCount(), 1);
  const tr = db.get("SELECT segment_id FROM translations WHERE cache_key = 'k_heal_1'");
  assert.equal(Number(tr.segment_id), Number(segId));
});

test('P1 context：长选区 + 大邻段时优先保底选中原文不被裁碎', () => {
  const work = { no: '1.1', title: 'Test', authors: 'A', year: 2025 };
  const bigSel = 'S'.repeat(1400);
  const bigCtx = [0, 1, 2].map((i) => ({ pageNo: 1, ord: i, text: 'C'.repeat(600) }));
  const { messages, meta } = buildContext({
    work,
    blocks: [],
    history: [],
    question: '请解释这段话',
    selection: { pageNo: 1, segmentIds: [1], text: bigSel },
    selectionContext: bigCtx,
  });
  const body = messages[1].content;
  assert.ok(body.includes('S'.repeat(1000)), '用户选中原文应获得保底预算');
  assert.ok(meta.truncated.includes('selection-context-trimmed'), '超长时应裁剪邻段而非选中原文');
});

test('P1 citations：支持跨文献 extraAssetIds 与 workNo 校验', () => {
  const now = Date.now();
  const w2 = db.run(
    `INSERT INTO works(no, section_no, section, title, library_key, display_no, sort_no, origin, fields_locked, created_at, updated_at)
     VALUES('ML-1.9', 1, '1 ML', 'Other Paper', 'ml', '1.9', 1.00009, 'import', '[]', ?, ?)`,
    [now, now],
  ).lastInsertRowid;
  const a2 = db.run(
    `INSERT INTO assets(work_id, kind, storage_rel_path, file_state, extract_status, extract_version, created_at, updated_at)
     VALUES(?, 'pdf', 'ML-1.9__other.pdf', 'present', 'ready', 6, ?, ?)`,
    [w2, now, now],
  ).lastInsertRowid;
  db.run(
    `INSERT INTO segments(asset_id, page_no, ord, text, char_len, is_math, is_label, is_heading, extract_version)
     VALUES(?, 3, 2, 'Cross-paper evidence sentence', 29, 0, 0, 0, 6)`,
    [a2],
  );
  let dropped = 0;
  const cites = assembleCitations(null, [{ pageNo: 3, ord: 2 }, { pageNo: 99, ord: 99 }], {
    extraAssetIds: [a2],
    onDropped: (n) => { dropped = n; },
  });
  assert.equal(cites.length, 1);
  assert.equal(cites[0].workNo, 'ML-1.9');
  assert.equal(dropped, 1);
});

test('P1 spaceFix：完整派生词保持原样不被切碎，真实粘连仍能切开', () => {
  const voc = buildVocabulary([
    { items: [{ str: 'We study how agents operate independently in computational environments and understanding baselines.' }] },
  ]);
  for (const w of ['independently', 'computational', 'understanding', 'baselines', 'inconsistencies', 'functionality']) {
    assert.equal(restoreSpaces(w, voc), w, `${w} 不应被误拆`);
  }
  assert.equal(restoreSpaces('forcontrollingmobilerobots', voc), 'for controlling mobile robots');
});

test('OpenAlex 双源被引：cleanArxivId + fetchOpenAlexCitation + 纯 arXiv 条目刷新', async () => {
  assert.equal(cleanArxivId('arXiv:2401.12345v3'), '2401.12345');
  const oa = await fetchOpenAlexCitation({
    arxivId: '2401.12345v2',
    fetchImpl: async (url) => {
      assert.ok(String(url).includes('10.48550%2FarXiv.2401.12345'));
      return { ok: true, status: 200, async json() { return { cited_by_count: 42 }; } };
    },
  });
  assert.equal(oa.ok, true);
  assert.equal(oa.citations, 42);

  const now = Date.now();
  db.run(
    `INSERT INTO works(no, section_no, section, title, arxiv_id, library_key, display_no, sort_no, origin, fields_locked, created_at, updated_at)
     VALUES('9.2', 9, '9 test', 'Arxiv Only Paper', '2501.00001v1', 'agentwf', '9.2', 9.00002, 'import', '[]', ?, ?)`,
    [now, now],
  );
  const res = await refreshCitations({
    library: 'agentwf',
    concurrency: 1,
    fetchImpl: async (url) => {
      if (String(url).includes('10.48550%2FarXiv.2501.00001')) {
        return { ok: true, status: 200, async json() { return { cited_by_count: 88 }; } };
      }
      return { ok: true, status: 404, async json() { return {}; } };
    },
  });
  assert.ok(res.filled >= 1);
  assert.equal(db.get("SELECT citations FROM works WHERE no = '9.2'").citations, 88);
  const st = metricsStatus('agentwf');
  assert.ok(st.withArxiv >= 1 && st.eligible >= 1);
});

test('12 库注册与筛选：4 大分组 + 3 新库 + missingIntro / missingId 过滤', () => {
  const defs = libraryDefs();
  assert.equal(defs.length, 12);
  assert.equal(LIBRARY_GROUPS.length, 4);
  for (const k of ['algo', 'quant', 'llm']) {
    const d = defs.find((x) => x.key === k);
    assert.ok(d, `缺少新库 ${k}`);
    assert.equal(d.csvExists, true, `${k} CSV 模板应存在`);
  }
  const cat = libraryCatalog();
  assert.ok(cat.every((c) => c.group && c.groupLabel));

  const noIntro = listWorks({ library: 'agentwf', missingIntro: true });
  assert.ok(noIntro.total >= 2);
  const noId = listWorks({ library: 'agentwf', missingId: true });
  assert.ok(noId.items.some((x) => x.no === '9.1'));
  assert.ok(!noId.items.some((x) => x.no === '9.2'));
});
