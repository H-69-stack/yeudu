/**
 * user_version 递增迁移（§19 第 16 条：只前滚、schema.sql 为唯一事实源）。
 *
 * v1 = 全量 DDL（7 张表 + segments_fts），M1/M2 使用。
 * v2 = M3（D22）：
 *      ｜ translations_fts（**rowid = segments.id**）
 *      ｜ translations.segment_id（增量写入直接带上；回填按三元组，且只回填版本一致的行）
 *      ｜ chats.summary / chats.summary_upto（D13 滚动摘要）
 *      ｜ messages.truncated（SSE 中断保留）/ messages.retrieval_miss（0 命中落库，UI 必须显示）
 *      ｜ 一次全量回填 + **断言**（索引行数 == 当前引擎/语言下已译段数、抽样含汉字），不满足即整事务回滚
 *
 * v3 = messages.tool_calls/attachments；v4 = segments.role/tier/align/ratio；v5 = page_figures。
 * v6 = messages_fts（会话检索，rowid = messages.id，text_index = toFtsText(content)）+ 全量回填与行数断言。
 * v7 = 多库集成：works.library_key / display_no / title_zh / verify_status / sort_no（+ 索引与回填）。
 *      默认库 agentwf 的 no 保持原样（"4.13"），其他库导入时写成 "ML-1.1" / "SP-3"（全局唯一，文件名与 URL 安全）。
 * v8 = 内容简介：works.intro_zh / intro_at / intro_model（详情页「内容简介」卡，由 LLM 依据题录与摘要生成，可重生成）。
 * v9 = 术语串：works.terms（轻量化库的中文术语标签，不污染 title_zh）。
 * v10 = 精选与最新：works.citations / citations_at / pick_score（Crossref 被引 + 权威加权，见 services/metrics.js）。
 * v11 = translate_skips：内容性失败段的「永久不译」终态（按规范化原文寻址，force 重试时清空）。
 *
 * 新库（user_version=0）：直接跑 schema.sql（已含 v2 全部对象，版本写成 2）。
 * 老库：按 MIGRATIONS 逐级补齐；每级在一个事务里跑，失败回滚并抛错（进程非 0 退出）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec, all, get, userVersion, backupTo, tx } from './db.js';
import { createLogger } from './logger.js';
import { config, paths } from './config.js';
import {
  backfillTranslationIndex,
  expectedTranslationIndexCount,
  translationIndexCount,
  sampleTranslationIndexHasHanzi,
  activeTranslationTarget,
} from './services/fts.js';
import { rebuildMessageIndex, messageIndexCount } from './services/chat/message-index.js';

const log = createLogger('migrate');
const HERE = path.dirname(fileURLToPath(import.meta.url));

export const TARGET_VERSION = 14;

/**
 * v11 DDL：`translate_skips`（内容性失败的「永久不译」终态）。
 * **必须与 schema.sql 里的同名段落逐字一致**（schema.sql 是新库的唯一事实源，这里是老库的增量补丁）。
 *
 * 主键是 `text_key = sha256(normalizeForHash(src_text))`：与引擎/模型/目标语言/抽取版本无关，
 * 所以重抽（段 id 全变、版本号 +1）之后同一段坏文本仍然跳过，不会每轮重烧一遍请求。
 */
export const TRANSLATE_SKIPS_DDL = `
CREATE TABLE IF NOT EXISTS translate_skips (
  text_key   TEXT    PRIMARY KEY,
  asset_id   INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  segment_id INTEGER,
  page_no    INTEGER,
  ord        INTEGER,
  src_text   TEXT    NOT NULL,
  reason     TEXT    NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_skips_asset ON translate_skips(asset_id, page_no);
`;

/**
 * v12 DDL：论文库（`paper_projects` + `paper_items`）。
 * **必须与 schema.sql 里的同名段落逐字一致**（schema.sql 是新库的唯一事实源，这里是老库的增量补丁）。
 *
 * 设计要点：论文库不复制题录、不复制 PDF。`paper_items.work_id` 指向 `works.id`，
 * 同一篇文献被 N 个论文分组引用，全局仍只有 1 行 works、1 行 assets、1 个文件。
 */
export const PAPER_DDL = `
CREATE TABLE IF NOT EXISTS paper_projects (
  id         INTEGER PRIMARY KEY,
  key        TEXT    NOT NULL UNIQUE,
  title      TEXT    NOT NULL,
  direction  TEXT    NOT NULL DEFAULT '',
  purpose    TEXT    NOT NULL DEFAULT '',
  status     TEXT    NOT NULL DEFAULT 'candidate',
  sort_no    REAL    NOT NULL DEFAULT 0,
  note       TEXT    NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (status IN ('candidate','active','paused','done','dropped'))
);
CREATE TABLE IF NOT EXISTS paper_items (
  id          INTEGER PRIMARY KEY,
  project_id  INTEGER NOT NULL REFERENCES paper_projects(id) ON DELETE CASCADE,
  work_id     INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  role        TEXT    NOT NULL DEFAULT 'core',
  state       TEXT    NOT NULL DEFAULT 'picked',
  role_note   TEXT    NOT NULL DEFAULT '',
  reuse       TEXT    NOT NULL DEFAULT '',
  gap         TEXT    NOT NULL DEFAULT '',
  read_status TEXT    NOT NULL DEFAULT 'unread',
  priority    INTEGER NOT NULL DEFAULT 0,
  sort_no     REAL    NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE(project_id, work_id),
  CHECK (role IN ('core','method','baseline','context')),
  CHECK (state IN ('candidate','picked','dropped')),
  CHECK (read_status IN ('unread','skimming','read','extracted'))
);
CREATE INDEX IF NOT EXISTS idx_paper_items_project ON paper_items(project_id, role, sort_no);
CREATE INDEX IF NOT EXISTS idx_paper_items_work    ON paper_items(work_id);
CREATE INDEX IF NOT EXISTS idx_paper_items_state   ON paper_items(project_id, state);
`;

/**
 * v13 DDL：研究中心（分组挂锚点 + 主张表 + 主张-文献链接）。
 *
 * 与 schema.sql 的差异是**故意的**：新库由 schema.sql 一次建全（列内联在 CREATE TABLE 里），
 * 老库只能 ALTER TABLE 追加列 —— SQLite 不支持「把列插到中间」。所以这里用 addColumnIfMissing
 * 逐列补，表部分与 schema.sql 逐字一致。
 *
 * 三件事：
 *   1. paper_projects 加 5 列：中心基础（系统路径/中心论文）+ 代码仓库 + 研究文档列表；
 *   2. 新表 paper_claims：一条主张 = 一个创新点，带证据状态、判据与实验编号；
 *   3. 新表 paper_claim_links：主张 ↔ 文献引用的多对多，relation 说明是支撑还是反证。
 *
 * 只建结构，不塞任何业务数据：哪个分组以什么为中心，由用户决定（见 cli/seed-papers.js）。
 */
export const PAPER_CENTER_DDL = `
CREATE TABLE IF NOT EXISTS paper_claims (
  id          INTEGER PRIMARY KEY,
  project_id  INTEGER NOT NULL REFERENCES paper_projects(id) ON DELETE CASCADE,
  title       TEXT    NOT NULL,
  detail      TEXT    NOT NULL DEFAULT '',
  method      TEXT    NOT NULL DEFAULT '',
  status      TEXT    NOT NULL DEFAULT 'planned',
  evidence    TEXT    NOT NULL DEFAULT '',
  exp_refs    TEXT    NOT NULL DEFAULT '[]',
  doc_ref     TEXT    NOT NULL DEFAULT '',
  sort_no     REAL    NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  CHECK (status IN ('planned','exploring','supported','refuted','dropped'))
);
CREATE INDEX IF NOT EXISTS idx_paper_claims_project ON paper_claims(project_id, sort_no);
CREATE TABLE IF NOT EXISTS paper_claim_links (
  id         INTEGER PRIMARY KEY,
  claim_id   INTEGER NOT NULL REFERENCES paper_claims(id) ON DELETE CASCADE,
  item_id    INTEGER NOT NULL REFERENCES paper_items(id) ON DELETE CASCADE,
  relation   TEXT    NOT NULL DEFAULT 'evidence',
  note       TEXT    NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  UNIQUE(claim_id, item_id),
  CHECK (relation IN ('evidence','contrast','method','background'))
);
CREATE INDEX IF NOT EXISTS idx_paper_claim_links_claim ON paper_claim_links(claim_id);
CREATE INDEX IF NOT EXISTS idx_paper_claim_links_item  ON paper_claim_links(item_id);
`;

/**
 * v14 DDL：研究中心的研究步骤板（`paper_steps`）。**必须与 schema.sql 里的同名段落逐字一致**。
 *
 * 一步 = 一个可验收的产出物；status 四值 todo/doing/done/blocked。
 * 固定口径（用户 2026-11-17 定）：每个中心 6–8 步
 *   读透基座 → 复现基座 → 定位缺口 → 设计创新点 → 实现 → 对比实验 → 消融 → 写作。
 */
export const PAPER_STEPS_DDL = `
CREATE TABLE IF NOT EXISTS paper_steps (
  id          INTEGER PRIMARY KEY,
  project_id  INTEGER NOT NULL REFERENCES paper_projects(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL DEFAULT 1,
  title       TEXT    NOT NULL,
  detail      TEXT    NOT NULL DEFAULT '',
  output      TEXT    NOT NULL DEFAULT '',
  status      TEXT    NOT NULL DEFAULT 'todo',
  note        TEXT    NOT NULL DEFAULT '',
  started_at  INTEGER,
  done_at     INTEGER,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  CHECK (status IN ('todo','doing','done','blocked'))
);
CREATE INDEX IF NOT EXISTS idx_paper_steps_project ON paper_steps(project_id, seq);
`;

/**
 * v5 DDL：每页图形区域（`page_figures`）。**必须与 schema.sql 里的同名段落逐字一致**
 * （schema.sql 是新库的唯一事实源，这里是老库的增量补丁）。
 *
 * 坐标口径：`boxes` 为 JSON `[[x0,y0,x1,y1], ...]`，**PDF 点、y 向上、原点在左下角**，
 * 与 `segments.bbox` 完全一致（前端用同一个 `viewport.convertToViewportPoint` 换算）。
 * `width`/`height` 是该页 `page.getViewport({scale:1})` 的可视尺寸（已含 rotate），
 * 前端据此按真实页面比例排版，而不是猜一个固定 aspect。
 */
export const PAGE_FIGURES_DDL = `
CREATE TABLE IF NOT EXISTS page_figures (
  asset_id   INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  page_no    INTEGER NOT NULL,                     -- 1-based
  boxes      TEXT    NOT NULL DEFAULT '[]',        -- JSON [[x0,y0,x1,y1],...]；PDF 点、y 向上
  width      REAL,                                 -- 该页可视宽（pt，已含 rotate）
  height     REAL,                                 -- 该页可视高（pt）
  version    INTEGER NOT NULL DEFAULT 1,           -- 图区算法版本（figures.FIGURE_VERSION）
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (asset_id, page_no)
);
CREATE INDEX IF NOT EXISTS idx_page_figures_asset ON page_figures(asset_id);
`;

/**
 * v6 DDL：会话检索用 FTS5。**必须与 schema.sql 里的同名段落逐字一致**。
 * rowid = messages.id；`text_index` 存 `toFtsText(content)`（CJK 2-gram），`content` 只回显（UNINDEXED）。
 */
export const MESSAGE_FTS_DDL = `
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  text_index,
  content UNINDEXED,
  tokenize = 'unicode61 remove_diacritics 2'
);
`;

function addColumnIfMissing(table, column, ddl) {
  const cols = all(`PRAGMA table_info(${table})`).map((c) => c.name);
  if (cols.includes(column)) return false;
  exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  log.info('migrate.add_column', { table, column });
  return true;
}

/** 按 (asset_id, page_no, ord) 回填 translations.segment_id，只回填与 asset 当前 extract_version 一致的行 */
function backfillSegmentIds() {
  exec(`
    UPDATE translations
       SET segment_id = (
         SELECT s.id
           FROM segments s
           JOIN assets a ON a.id = s.asset_id
          WHERE s.asset_id = translations.asset_id
            AND s.page_no = translations.page_no
            AND s.ord = translations.ord
            AND a.extract_version = translations.extract_version
          LIMIT 1
       )
     WHERE segment_id IS NULL
  `);
  const backfilled = get('SELECT count(*) AS n FROM translations WHERE segment_id IS NOT NULL').n;
  const skippedStale = get(
    `SELECT count(*) AS n FROM translations t JOIN assets a ON a.id = t.asset_id
      WHERE t.segment_id IS NULL AND t.extract_version <> a.extract_version`,
  ).n;
  const skippedUnmapped = get(
    `SELECT count(*) AS n FROM translations t JOIN assets a ON a.id = t.asset_id
      WHERE t.segment_id IS NULL AND t.extract_version = a.extract_version`,
  ).n;
  return { backfilled, skippedStale, skippedUnmapped };
}

/**
 * 按当前生效引擎/语言重建译文索引（rowid = segments.id）。
 * 走 backfillTranslationIndex：它会按「同资产同文本」把共用一条译文的所有段都补上索引
 * （内容寻址下 translations 行数 < 段数，只按行索引会漏段）。
 */
function rebuildTranslationIndex() {
  const active = activeTranslationTarget();
  exec('DELETE FROM translations_fts');
  const bf = backfillTranslationIndex({ engine: active.engine, tgtLang: active.tgtLang });
  const rows = get(
    'SELECT count(*) AS n FROM translations WHERE segment_id IS NOT NULL AND engine = ? AND tgt_lang = ?',
    [active.engine, active.tgtLang],
  ).n;
  return {
    engine: active.engine,
    tgtLang: active.tgtLang,
    indexed: bf.indexed,
    distinct: bf.expected,
    rows,
  };
}

/**
 * 回填 messages_fts：rowid = messages.id，text_index = toFtsText(content)。
 * 口径：**只索引 content 非空的消息**，且这些行必须 1:1 出现在索引里
 * （即使 toFtsText 切出空串也照样插入空行，保证「索引行数 == 非空消息数」这个断言可验）。
 */
function backfillMessageIndex() {
  const stats = rebuildMessageIndex();
  const actual = messageIndexCount();
  const expected = stats.expected;
  if (actual !== expected) {
    throw new Error(`迁移断言失败：messages_fts=${actual}，应为 ${expected}（content 非空的 messages 行数）`);
  }
  return { expected, indexed: stats.indexed, skipped: stats.skipped, actual };
}

/**
 * 迁移断言（不满足 → 调用方整事务回滚）：
 *  ① 索引行数 == 当前引擎/语言下「已译段数」（distinct segment_id）
 *  ② 抽样 3 条索引内容含汉字（防止「索引里是英文却声称索引了译文」）
 */
function assertMigration(stats, indexStats) {
  if (indexStats.distinct === 0) {
    // 没有任何可索引译文时不做汉字抽样（新库/未翻译库都合法）
    return { checked: false, reason: 'no-active-translations' };
  }
  // 断言口径：索引行数 == 「当前引擎/语言下有译文的段数」（不是 translations 行数：内容寻址会合并同文本段）
  const expected = expectedTranslationIndexCount(indexStats.engine, indexStats.tgtLang);
  const actual = translationIndexCount();
  if (actual !== expected) {
    throw new Error(
      `迁移断言失败：translations_fts=${actual}，应为 ${expected}（当前 ${indexStats.engine}/${indexStats.tgtLang}）；` +
        `回填统计 ${JSON.stringify(stats)}`,
    );
  }
  const sample = sampleTranslationIndexHasHanzi(20, 3);
  if (!sample.ok) {
    throw new Error(`迁移断言失败：抽样 ${sample.sampled} 条索引，仅 ${sample.withHanzi} 条含汉字 —— 索引内容不是译文`);
  }
  return { checked: true, sample };
}

const MIGRATIONS = [
  {
    version: 2,
    describe:
      'translations_fts(rowid=segments.id) + translations.segment_id + chats.summary(+列) + messages.truncated/retrieval_miss + 回填',
    run() {
      // 旧开发库可能已有「错误结构」的 translations_fts（列里带 segment_id）：先删再建，避免列集漂移
      exec('DROP TABLE IF EXISTS translations_fts');
      exec(`CREATE VIRTUAL TABLE IF NOT EXISTS translations_fts USING fts5(
              engine UNINDEXED, tgt_lang UNINDEXED, text,
              tokenize = 'unicode61 remove_diacritics 2')`);
      addColumnIfMissing('translations', 'segment_id', 'INTEGER');
      addColumnIfMissing('chats', 'summary', "TEXT NOT NULL DEFAULT ''");
      addColumnIfMissing('chats', 'summary_upto', 'INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing('messages', 'truncated', 'INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing('messages', 'retrieval_miss', 'INTEGER NOT NULL DEFAULT 0');

      const stats = backfillSegmentIds();
      const indexStats = rebuildTranslationIndex();
      const assertion = assertMigration(stats, indexStats);
      log.info('migrate.v2.backfill', { ...stats, ...indexStats, assertion });
      return { ...stats, ...indexStats, assertion };
    },
  },
  {
    version: 3,
    describe: 'messages.tool_calls/attachments（tools 引擎的工具调用日志与图片引用）',
    run() {
      // 只加列，不动既有数据：老消息的 tool_calls 默认 '[]'，读到就是「这一轮没调工具」
      const added = {
        tool_calls: addColumnIfMissing('messages', 'tool_calls', "TEXT NOT NULL DEFAULT '[]'"),
        attachments: addColumnIfMissing('messages', 'attachments', "TEXT NOT NULL DEFAULT '[]'"),
      };
      log.info('migrate.v3.columns', added);
      return added;
    },
  },
  {
    version: 4,
    describe: 'segments.role/tier/align/ratio（版面角色与排版层级，AI 精排与启发式判定共用）',
    run() {
      // 只加列，不回填：已有段落 role/tier 为空，前端按 is_heading 兜底；下次重抽或点「精排」即填充
      const added = {
        role: addColumnIfMissing('segments', 'role', 'TEXT'),
        tier: addColumnIfMissing('segments', 'tier', 'TEXT'),
        align: addColumnIfMissing('segments', 'align', 'TEXT'),
        ratio: addColumnIfMissing('segments', 'ratio', 'REAL'),
        gapPct: addColumnIfMissing('segments', 'gap_pct', 'REAL'),
      };
      log.info('migrate.v4.columns', added);
      return added;
    },
  },
  {
    version: 5,
    describe: 'page_figures（每页图形区域 + 该页真实宽高；供前端把图保留在译文页上）',
    run() {
      // 只建表，不回填：存量资产走 `node server/cli/recompute-layout.js`（可重入、可分批），
      // 新抽取在 extractor 里写入。迁移里跑 14 个 PDF 的 operator list 会让升级变成分钟级长事务。
      exec(PAGE_FIGURES_DDL);
      log.info('migrate.v5.table', { table: 'page_figures' });
      return { table: 'page_figures', ddl: true };
    },
  },
  {
    version: 6,
    describe: 'messages_fts（会话检索：rowid=messages.id，text_index=toFtsText(content)）+ 全量回填与断言行数',
    run() {
      // 旧开发库可能已有错误结构的 messages_fts：先删再建，避免列集漂移（重建后必然回填）
      exec('DROP TABLE IF EXISTS messages_fts');
      exec(MESSAGE_FTS_DDL);
      const stats = backfillMessageIndex();
      log.info('migrate.v6.backfill', stats);
      return { table: 'messages_fts', ...stats };
    },
  },
  {
    version: 7,
    describe: '多库集成：works.library_key/display_no/title_zh/verify_status/sort_no + 索引与回填',
    run() {
      // 只加列 + 回填，不动 works 主键与 UNIQUE(no)：全局唯一性靠「其他库加前缀」保证，
      // 从而避免重建 works 表（它有 assets/download_jobs/chats 等 6 张子表的外键）。
      const added = {
        library_key: addColumnIfMissing('works', 'library_key', "TEXT NOT NULL DEFAULT 'agentwf'"),
        display_no: addColumnIfMissing('works', 'display_no', "TEXT NOT NULL DEFAULT ''"),
        title_zh: addColumnIfMissing('works', 'title_zh', 'TEXT'),
        verify_status: addColumnIfMissing('works', 'verify_status', 'TEXT'),
        sort_no: addColumnIfMissing('works', 'sort_no', 'REAL NOT NULL DEFAULT 0'),
      };
      exec("UPDATE works SET display_no = no WHERE display_no = '' OR display_no IS NULL");
      // 存量行全部属于默认库、编号形如 4.13：按「段号.序号」两段数值回填 sort_no
      exec(
        `UPDATE works
            SET sort_no = CAST(substr(no, 1, instr(no, '.') - 1) AS REAL)
                        + CAST(substr(no, instr(no, '.') + 1) AS REAL) / 100000.0
          WHERE instr(no, '.') > 0 AND sort_no = 0`,
      );
      exec('CREATE INDEX IF NOT EXISTS idx_works_library ON works(library_key, section_no, sort_no)');
      const totals = get(
        'SELECT count(*) AS total, sum(CASE WHEN sort_no > 0 THEN 1 ELSE 0 END) AS sorted FROM works',
      );
      log.info('migrate.v7.backfill', { added, ...totals });
      return { added, ...totals };
    },
  },
  {
    version: 8,
    describe: '内容简介：works.intro_zh / intro_at / intro_model',
    run() {
      // 详情页的「内容简介」：LLM 依据题录 + 摘要生成，只加列、不回填。
      // 三列分开存：intro_at 用于显示生成时间，intro_model 用于换模型后按需重生成。
      const added = {
        intro_zh: addColumnIfMissing('works', 'intro_zh', 'TEXT'),
        intro_at: addColumnIfMissing('works', 'intro_at', 'INTEGER'),
        intro_model: addColumnIfMissing('works', 'intro_model', 'TEXT'),
      };
      log.info('migrate.v8.add_columns', added);
      return { added };
    },
  },
  {
    version: 9,
    describe: '术语串：works.terms（轻量化与边缘部署库的中文术语标签）',
    run() {
      // 该库清单的「中文译名/术语」是一串检索型中文标签（如「模型压缩 · 模型量化」），
      // 不是中文标题，单独存 terms：不污染 title_zh，又能参与中文检索与简介生成。
      const added = { terms: addColumnIfMissing('works', 'terms', 'TEXT') };
      log.info('migrate.v9.add_columns', added);
      return { added };
    },
  },
  {
    version: 10,
    describe: '精选与最新：works.citations / citations_at / pick_score（+ 索引）',
    run() {
      // 「最值得读」= Crossref 被引次数 + 类型/可读性/跨库重复等权重，算成一个 pick_score 排序键。
      // citations_at 在抓取失败时也会写上，避免每次启动都重试同一批坏 DOI。
      const added = {
        citations: addColumnIfMissing('works', 'citations', 'INTEGER'),
        citations_at: addColumnIfMissing('works', 'citations_at', 'INTEGER'),
        pick_score: addColumnIfMissing('works', 'pick_score', 'REAL NOT NULL DEFAULT 0'),
      };
      exec('CREATE INDEX IF NOT EXISTS idx_works_pick ON works(library_key, section_no, pick_score)');
      exec('CREATE INDEX IF NOT EXISTS idx_works_citations ON works(citations) WHERE citations IS NOT NULL');
      log.info('migrate.v10.add_columns', added);
      return { added };
    },
  },
  {
    version: 11,
    describe: 'translate_skips（内容性失败段按原文寻址的「永久不译」终态，避免每轮重烧请求）',
    run() {
      // 只建表，不回填：历史失败段没有记录（当时只打了日志），下一次翻译会重新判一遍并落库；
      // 从那以后就是终态，只有用户点「重试失败段」（force=true）才清空。
      exec(TRANSLATE_SKIPS_DDL);
      log.info('migrate.v11.table', { table: 'translate_skips' });
      return { table: 'translate_skips', ddl: true };
    },
  },
  {
    version: 12,
    describe: '论文库：paper_projects + paper_items（引用 works，PDF 共用，不复制题录）',
    run() {
      // 只建表，不回填：论文分组的选题与圈定由用户决定，迁移里不塞任何业务数据；
      // 骨架与候选走 `node server/cli/seed-papers.js`（幂等，可重复跑）。
      exec(PAPER_DDL);
      log.info('migrate.v12.tables', { tables: ['paper_projects', 'paper_items'] });
      return { tables: ['paper_projects', 'paper_items'], ddl: true };
    },
  },
  {
    version: 13,
    describe: '研究中心：分组挂中心基础（系统/中心论文）+ 研究文档，主张表与主张-文献链接',
    run() {
      // 老库只能逐列追加（SQLite 不支持把列插到中间），新库由 schema.sql 内联建全。
      const added = {
        center_system_path: addColumnIfMissing('paper_projects', 'center_system_path', "TEXT NOT NULL DEFAULT ''"),
        center_system_label: addColumnIfMissing('paper_projects', 'center_system_label', "TEXT NOT NULL DEFAULT ''"),
        center_paper_work_id: addColumnIfMissing(
          'paper_projects',
          'center_paper_work_id',
          'INTEGER REFERENCES works(id) ON DELETE SET NULL',
        ),
        repo_path: addColumnIfMissing('paper_projects', 'repo_path', "TEXT NOT NULL DEFAULT ''"),
        docs: addColumnIfMissing('paper_projects', 'docs', "TEXT NOT NULL DEFAULT '[]'"),
      };
      exec(PAPER_CENTER_DDL);
      log.info('migrate.v13', { added, tables: ['paper_claims', 'paper_claim_links'] });
      return { added, tables: ['paper_claims', 'paper_claim_links'], ddl: true };
    },
  },
  {
    version: 14,
    describe: '研究步骤板：paper_steps（读透基座→复现→定位缺口→设计创新点→实现→实验→消融→写作）',
    run() {
      exec(PAPER_STEPS_DDL);
      log.info('migrate.v14', { tables: ['paper_steps'] });
      return { tables: ['paper_steps'], ddl: true };
    },
  },
];

/** v3 的形状自检（版本号已是 3 但列缺失时补跑） */
export function schemaNeedsV3() {
  const cols = all('PRAGMA table_info(messages)').map((c) => c.name);
  if (!cols.length) return false; // 空库：交给 schema.sql
  return !cols.includes('tool_calls') || !cols.includes('attachments');
}

/** v4 的形状自检（segments 缺少 role/tier/align/ratio 时补跑） */
export function schemaNeedsV4() {
  const cols = all('PRAGMA table_info(segments)').map((c) => c.name);
  if (!cols.length) return false; // 空库：交给 schema.sql
  return !cols.includes('role') || !cols.includes('tier') || !cols.includes('align') || !cols.includes('ratio') || !cols.includes('gap_pct');
}

/** v5 的形状自检（版本号已是 5 但 page_figures 表缺失时补跑） */
export function schemaNeedsV5() {
  const t = all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'page_figures'");
  return t.length === 0 && all('PRAGMA table_info(segments)').length > 0; // 空库：交给 schema.sql
}

/** v6 的形状自检（版本号已是 6 但 messages_fts 缺失时补跑） */
export function schemaNeedsV6() {
  const t = all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'");
  return t.length === 0 && all('PRAGMA table_info(messages)').length > 0; // 空库：交给 schema.sql
}

/** v7 的形状自检（works 缺少 library_key/sort_no 时补跑） */
export function schemaNeedsV7() {
  const cols = all('PRAGMA table_info(works)').map((c) => c.name);
  if (!cols.length) return false; // 空库：交给 schema.sql
  return !cols.includes('library_key') || !cols.includes('display_no') || !cols.includes('sort_no');
}

/** v8 的形状自检（works 缺少 intro_zh/intro_at 时补跑） */
export function schemaNeedsV8() {
  const cols = all('PRAGMA table_info(works)').map((c) => c.name);
  if (!cols.length) return false; // 空库：交给 schema.sql
  return !cols.includes('intro_zh') || !cols.includes('intro_at') || !cols.includes('intro_model');
}

/** v9 的形状自检（works 缺少 terms 时补跑） */
export function schemaNeedsV9() {
  const cols = all('PRAGMA table_info(works)').map((c) => c.name);
  if (!cols.length) return false; // 空库：交给 schema.sql
  return !cols.includes('terms');
}

/** v10 的形状自检（works 缺少 citations/pick_score 时补跑） */
export function schemaNeedsV10() {
  const cols = all('PRAGMA table_info(works)').map((c) => c.name);
  if (!cols.length) return false; // 空库：交给 schema.sql
  return !cols.includes('citations') || !cols.includes('citations_at') || !cols.includes('pick_score');
}

/** v11 的形状自检（translate_skips 表缺失时补跑） */
export function schemaNeedsV11() {
  const t = all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'translate_skips'");
  return t.length === 0 && all('PRAGMA table_info(segments)').length > 0; // 空库：交给 schema.sql
}

/** v12 的形状自检（论文库两张表任一缺失时补跑） */
export function schemaNeedsV12() {
  const names = new Set(
    all("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('paper_projects','paper_items')").map(
      (r) => r.name,
    ),
  );
  if (names.has('paper_projects') && names.has('paper_items')) return false;
  return all('PRAGMA table_info(works)').length > 0; // 空库：交给 schema.sql
}

/** v13 的形状自检（研究中心的列或主张表缺失时补跑） */
export function schemaNeedsV13() {
  const cols = all('PRAGMA table_info(paper_projects)').map((c) => c.name);
  if (!cols.length) return false; // 空库：交给 schema.sql
  const hasCols =
    cols.includes('center_system_path') &&
    cols.includes('center_system_label') &&
    cols.includes('center_paper_work_id') &&
    cols.includes('repo_path') &&
    cols.includes('docs');
  const tables = new Set(
    all("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('paper_claims','paper_claim_links')").map(
      (r) => r.name,
    ),
  );
  return !hasCols || !tables.has('paper_claims') || !tables.has('paper_claim_links');
}

/** v14 的形状自检（研究步骤表缺失时补跑） */
export function schemaNeedsV14() {
  const cols = all('PRAGMA table_info(paper_projects)').map((c) => c.name);
  if (!cols.length) return false; // 空库：交给 schema.sql
  const t = all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'paper_steps'");
  return t.length === 0;
}

/** v2 的形状自检（开发期 v2 被修订过：老库可能版本号已是 2 但列不对） */
export function schemaNeedsV2() {
  const cols = (t) => {
    try {
      return all(`PRAGMA table_info(${t})`).map((c) => c.name);
    } catch {
      return [];
    }
  };
  if (!cols('translations').includes('segment_id')) return true;
  if (cols('messages').length && !cols('messages').includes('retrieval_miss')) return true;
  if (cols('chats').length && !cols('chats').includes('summary_upto')) return true;
  // 老结构里 translations_fts 有 segment_id 列；新结构只有 engine/tgt_lang/text
  const ftsCols = cols('translations_fts');
  if (ftsCols.length && ftsCols.includes('segment_id')) return true;
  return false;
}

/**
 * @returns {{from:number, to:number, applied:boolean, backupFile:string|null, steps:string[], report:Object|null}}
 */
export function migrate() {
  const from = userVersion();
  // 形状自检分版本：v2 的形状问题要从 v1 重跑，v3 的只补 v3（不白跑一遍回填）
  const repairV2 = from >= 2 && schemaNeedsV2();
  const repairV3 = from >= 3 && schemaNeedsV3();
  const repairV4 = from >= 4 && schemaNeedsV4();
  const repairV5 = from >= 5 && schemaNeedsV5();
  const repairV6 = from >= 6 && schemaNeedsV6();
  const repairV7 = from >= 7 && schemaNeedsV7();
  const repairV8 = from >= 8 && schemaNeedsV8();
  const repairV9 = from >= 9 && schemaNeedsV9();
  const repairV10 = from >= 10 && schemaNeedsV10();
  const repairV11 = from >= 11 && schemaNeedsV11();
  const repairV12 = from >= 12 && schemaNeedsV12();
  const repairV13 = from >= 13 && schemaNeedsV13();
  const repairV14 = from >= 14 && schemaNeedsV14();
  const repair =
    from >= TARGET_VERSION &&
    (repairV2 ||
      repairV3 ||
      repairV4 ||
      repairV5 ||
      repairV6 ||
      repairV7 ||
      repairV8 ||
      repairV9 ||
      repairV10 ||
      repairV11 ||
      repairV12 ||
      repairV13 ||
      repairV14);
  if (from >= TARGET_VERSION && !repair) {
    log.info('migrate.skip', { from, target: TARGET_VERSION });
    return { from, to: from, applied: false, backupFile: null, steps: [], report: null };
  }
  if (repair) {
    log.warn('migrate.repair_shape', {
      from,
      reason: repairV2
        ? 'v2 结构不符，补跑 v2 及以上'
        : repairV3
          ? 'v3 结构不符，补跑 v3 及以上'
          : repairV4
            ? 'v4 结构不符，补跑 v4 及以上'
            : repairV5
              ? 'v5 结构不符（page_figures 缺失），补跑 v5 及以上'
              : repairV6
                ? 'v6 结构不符（messages_fts 缺失），补跑 v6'
                : repairV7
                  ? 'v7 结构不符（works.library_key 缺失），补跑 v7'
                  : repairV8
                    ? 'v8 结构不符（works.intro_zh 缺失），补跑 v8'
                    : repairV9
                      ? 'v9 结构不符（works.terms 缺失），补跑 v9'
                      : repairV10
                        ? 'v10 结构不符（works.citations/pick_score 缺失），补跑 v10'
                        : repairV11
                          ? 'v11 结构不符（translate_skips 缺失），补跑 v11'
                          : repairV12
                            ? 'v12 结构不符（paper_projects/paper_items 缺失），补跑 v12'
                            : repairV13
                              ? 'v13 结构不符（研究中心列或 paper_claims 缺失），补跑 v13'
                              : 'v14 结构不符（paper_steps 缺失），补跑 v14',
    });
  }
  let backupFile = null;
  if (from > 0) {
    // 升级已有库：先在线备份（保留审计与回滚可能）
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    backupFile = backupTo(path.join(paths.dataDir, 'backup', `app-${stamp}-v${from}.db`));
    log.info('migrate.backup', { backupFile });
  }

  const steps = [];
  // 结构不符时回退起点：v2 坏了从 v1 起跳；只有 v3 坏了从 v2 起跳；v5 坏了只需从 v4；v6 坏了从 v5；v7 坏了从 v6；v8 坏了从 v7
  let current = repair
    ? repairV2
      ? 1
      : repairV3
        ? 2
        : repairV4
          ? 3
          : repairV5
            ? 4
            : repairV6
              ? 5
              : repairV7
                ? 6
                : repairV8
                  ? 7
                  : repairV9
                    ? 8
                    : repairV10
                      ? 9
                      : repairV11
                        ? 10
                        : repairV12
                          ? 11
                          : repairV13
                            ? 12
                            : 13
    : from;
  let report = null;

  if (current === 0) {
    // 新库：schema.sql 已含所有版本的对象，并自带 user_version = TARGET_VERSION
    exec(fs.readFileSync(path.join(HERE, 'schema.sql'), 'utf8'));
    current = userVersion();
    steps.push(`schema.sql → v${current}`);
  }

  for (const m of MIGRATIONS) {
    if (current >= m.version) continue;
    // 整级迁移放在一个事务里：断言失败 → 回滚 → 抛错（进程非 0 退出），绝不留下半迁移状态
    const result = tx(() => {
      const r = m.run();
      exec(`PRAGMA user_version = ${m.version}`);
      return r;
    });
    report = result;
    current = m.version;
    steps.push(`v${m.version}: ${m.describe}`);
  }
  log.info('migrate.apply', { from, to: current, steps, ...(report ? { report } : {}) });
  return { from, to: current, applied: true, backupFile, steps, report };
}

/** 当前库版本 */
export function currentVersion() {
  return get('PRAGMA user_version').user_version;
}

/** 供 CLU/自测读：当前生效引擎/语言（迁移断言口径） */
export function migrationTarget() {
  return { engine: config.translate.engine, tgtLang: config.translate.tgtLang };
}
