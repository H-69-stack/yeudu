-- ============================================================================
-- Agent 工作流文献管理系统 · 全量 DDL（唯一事实源，对应架构设计 §7）
-- 约定：时间一律 INTEGER（Unix ms）；布尔一律 INTEGER 0/1；JSON 一律 TEXT。
-- 7 张业务表一次建全（含 M2/M3 才使用的 segments/translations/translate_jobs/chats/messages），
-- 目的是避免分期迁移；M1 只写入 works / assets / download_jobs / settings。
-- ============================================================================

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA synchronous = NORMAL;

-- ─────────────────────────────────────────────────────────────
-- works：文献元数据（运行时事实源）
-- 字段 ↔ CSV 13 列一一对应；origin/fields_locked 用于导入冲突裁决（§20 D2）
-- 注意：no 是字符串业务主键（"7.2"/"12.10"），排序必须按「段号.序号」两段数值排
-- v7 多库：no 仍是全局唯一，但非默认库带库前缀（"ML-1.1"/"SP-3"），库内原文编号存 display_no；
--         排序统一走 sort_no（section_no + 序号/100000），跨库查询按 library_key 过滤。
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS works (
  id             INTEGER PRIMARY KEY,
  no             TEXT    NOT NULL UNIQUE,      -- ①编号 "4.13"（默认库）/ "ML-1.1"（其他库，全局唯一）
  section_no     INTEGER NOT NULL,             -- ②专题序号（由专题列首部数字解析）
  section        TEXT    NOT NULL,             -- ②专题全称 "4 LLM Agent 工作流：..."（含序号原文）
  authors        TEXT    NOT NULL DEFAULT '',  -- ③作者
  title          TEXT    NOT NULL,             -- ④标题
  year           INTEGER,                      -- ⑤年份（可为 NULL：个别条目缺）
  venue          TEXT    NOT NULL DEFAULT '',  -- ⑥出处
  type           TEXT    NOT NULL DEFAULT '',  -- ⑦类型：期刊/会议/专著/预印本/非同行评审
  note           TEXT    NOT NULL DEFAULT '',  -- ⑧贡献定位
  arxiv_id       TEXT,                         -- ⑨arXiv 编号（不含 "arXiv:" 前缀，去版本号）
  doi            TEXT,                         -- ⑩DOI（小写归一）
  isbn           TEXT,                         -- ⑪ISBN
  link           TEXT,                         -- ⑫官方链接
  source_note    TEXT    NOT NULL DEFAULT '',  -- ⑬数据来源
  library_key    TEXT    NOT NULL DEFAULT 'agentwf', -- v7 所属文献库（见 server/libraries.js）
  display_no     TEXT    NOT NULL DEFAULT '',        -- v7 库内原文编号 "1.1"（跨库可重复，展示用）
  title_zh       TEXT,                               -- v7 中文标题（signal/dl 系清单有）
  verify_status  TEXT,                               -- v7 核验状态（signal 系清单有）
  terms          TEXT,                               -- v9 中文术语/关键词串（light 库用，检索与简介参考）
  sort_no        REAL    NOT NULL DEFAULT 0,         -- v7 库内排序键 = section_no + 序号/100000
  citations      INTEGER,                            -- v10 Crossref 被引次数（NULL = 还没抓过）
  citations_at   INTEGER,                            -- v10 上次尝试抓取的时间（失败也记，避免反复重试）
  pick_score     REAL    NOT NULL DEFAULT 0,         -- v10「值得读」综合分（services/metrics.js 计算）
  intro_zh       TEXT,                               -- v8 内容简介（详情页卡片；LLM 依据题录+摘要生成）
  intro_at       INTEGER,                            -- v8 简介生成时间（毫秒）
  intro_model    TEXT,                               -- v8 生成所用模型（换模型后可重生成）
  origin         TEXT    NOT NULL DEFAULT 'import',  -- import | local
  fields_locked  TEXT    NOT NULL DEFAULT '[]',      -- JSON 数组：被用户改过的字段名
  retired        INTEGER NOT NULL DEFAULT 0,         -- 1=新版 CSV 里已消失，不删行
  last_read_at   INTEGER,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  CHECK (origin IN ('import','local')),
  CHECK (retired IN (0,1))
);
CREATE INDEX IF NOT EXISTS idx_works_section ON works(section_no, no);
CREATE INDEX IF NOT EXISTS idx_works_library ON works(library_key, section_no, sort_no);
CREATE INDEX IF NOT EXISTS idx_works_pick    ON works(library_key, section_no, pick_score);
CREATE INDEX IF NOT EXISTS idx_works_citations ON works(citations) WHERE citations IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_works_year    ON works(year);
CREATE INDEX IF NOT EXISTS idx_works_type    ON works(type);
CREATE INDEX IF NOT EXISTS idx_works_arxiv   ON works(arxiv_id) WHERE arxiv_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_works_doi     ON works(doi)      WHERE doi IS NOT NULL;

-- ─────────────────────────────────────────────────────────────
-- assets：一个 work 的本地文件（当前只有 pdf，留 kind 以便将来加 "supp" 附件）
-- storage_rel_path 只存相对 downloadDir 的路径 → 移动整个目录后可自愈
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS assets (
  id               INTEGER PRIMARY KEY,
  work_id          INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  kind             TEXT    NOT NULL DEFAULT 'pdf',
  storage_rel_path TEXT,
  file_size        INTEGER,
  file_sha256      TEXT,
  page_count       INTEGER,
  file_state       TEXT    NOT NULL DEFAULT 'absent',  -- absent|present|missing
  missing_since    INTEGER,
  last_verified_at INTEGER,
  extract_status   TEXT    NOT NULL DEFAULT 'pending', -- pending|extracting|ready|failed|needs_ocr
  extract_version  INTEGER NOT NULL DEFAULT 0,
  extract_error    TEXT,
  source           TEXT,            -- 来源快照：arxiv|doi|link|manual|inbox
  source_url       TEXT,            -- 实际下载的 URL（可追溯）
  downloaded_at    INTEGER,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  UNIQUE(work_id, kind),
  CHECK (file_state   IN ('absent','present','missing')),
  CHECK (extract_status IN ('pending','extracting','ready','failed','needs_ocr'))
);
CREATE INDEX IF NOT EXISTS idx_assets_state ON assets(file_state, extract_status);

-- ─────────────────────────────────────────────────────────────
-- download_jobs：下载状态机（DB 为唯一真相，内存队列只是它的投影）
-- 部分唯一索引保证「一个 work 同时只有一个活跃 job」＝幂等的硬保证
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS download_jobs (
  id            INTEGER PRIMARY KEY,
  work_id       INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  status        TEXT    NOT NULL,   -- queued|resolving|downloading|verifying|done|failed|needs_manual|canceled
  source        TEXT,
  url           TEXT,
  http_status   INTEGER,
  bytes_done    INTEGER NOT NULL DEFAULT 0,
  bytes_total   INTEGER,
  attempts      INTEGER NOT NULL DEFAULT 0,
  error_code    TEXT,
  error_message TEXT,
  next_retry_at INTEGER,
  force         INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  started_at    INTEGER,
  finished_at   INTEGER,
  CHECK (status IN ('queued','resolving','downloading','verifying','done','failed','needs_manual','canceled'))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_download_active ON download_jobs(work_id)
  WHERE status IN ('queued','resolving','downloading','verifying');
CREATE INDEX IF NOT EXISTS idx_download_status ON download_jobs(status, created_at);

-- ─────────────────────────────────────────────────────────────
-- segments：抽取出的段落（原文层，M2 写入）
-- (asset_id,page_no,ord) 唯一 → 重抽时整段替换，天然无重复
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS segments (
  id              INTEGER PRIMARY KEY,
  asset_id        INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  page_no         INTEGER NOT NULL,        -- 1-based
  ord             INTEGER NOT NULL,        -- 页内段序（0-based）
  text            TEXT    NOT NULL,
  char_len        INTEGER NOT NULL,
  is_math         INTEGER NOT NULL DEFAULT 0,
  is_label        INTEGER NOT NULL DEFAULT 0,
  is_heading      INTEGER NOT NULL DEFAULT 0,
  bbox            TEXT,
  role            TEXT,                    -- 版面角色：title/author/abstract/section/body/caption/figure-label/equation/footnote/reference/header/footer/page-number/quote/list-item/unknown
  tier            TEXT,                    -- 排版层级：h1/h2/body/small（驱动字号与对齐）
  align           TEXT,                    -- left/center
  ratio           REAL,                    -- 字号相对正文的倍数（heuristic 或精排产出）
  gap_pct         REAL,                    -- 块上方空白占页高百分比（精排输入之一）
  extract_version INTEGER NOT NULL,
  UNIQUE(asset_id, page_no, ord)
);
CREATE INDEX IF NOT EXISTS idx_segments_asset ON segments(asset_id, page_no, ord);

-- FTS5 索引：text_index = CJK 2-gram 展开后的文本（§10.3）
-- rowid 与 segments.id 一一对应
CREATE VIRTUAL TABLE IF NOT EXISTS segments_fts USING fts5(
  text_index,
  tokenize = 'unicode61 remove_diacritics 2'
);

-- ─────────────────────────────────────────────────────────────
-- page_figures（v5）：每页图形区域（供前端把图保留在译文页上）
-- boxes 是 JSON `[[x0,y0,x1,y1], ...]`，**PDF 点、y 向上、原点在左下角**，
-- 与 segments.bbox 完全同一口径（前端用同一个 convertToViewportPoint 换算）。
-- width/height 是该页 getViewport({scale:1}) 的可视尺寸（已含 rotate）——
-- 前端按真实页面比例排版，不再依赖写死的 1/1.294。
-- 与 migrate.js 里的 PAGE_FIGURES_DDL 必须逐字一致（新库走这里，老库走 v5 迁移）。
-- ─────────────────────────────────────────────────────────────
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

-- ─────────────────────────────────────────────────────────────
-- translations：按段译文缓存（内容寻址主键，M2 写入）
-- cache_key = sha256(engine \0 model \0 tgt_lang \0 prompt_fp \0 extract_version \0 text)
-- （srcLang 不参与，理由见 §21 R3）
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS translations (
  cache_key       TEXT    PRIMARY KEY,
  asset_id        INTEGER REFERENCES assets(id) ON DELETE SET NULL,
  segment_id      INTEGER,          -- v2：译文所属段落（重抽后靠 extract_version 失效，不再 join 猜）

  page_no         INTEGER,
  ord             INTEGER,
  src_text        TEXT    NOT NULL,
  dst_text        TEXT    NOT NULL,
  engine          TEXT    NOT NULL,
  model           TEXT    NOT NULL DEFAULT '',
  src_lang        TEXT    NOT NULL DEFAULT 'auto',
  tgt_lang        TEXT    NOT NULL,
  prompt_fp       TEXT    NOT NULL,
  extract_version INTEGER NOT NULL,
  created_at      INTEGER NOT NULL,
  last_hit_at     INTEGER,
  hits            INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_tr_asset ON translations(asset_id, page_no, ord);

-- ─────────────────────────────────────────────────────────────
-- translations_fts（v2）：译文侧 FTS 索引 —— 支撑「中文问英文文献」的跨语言检索（D22）
-- **rowid = segments.id**（与 segments_fts 同构）：一个段落只有一行，
-- 写入时先按 rowid 删再插，换引擎/重译都是「重建该段行」，不会出现同段多行或旧译文仍可搜到。
-- text 列写的是 toFtsText(译文)，与 segments_fts 用同一个预处理函数。
-- engine / tgt_lang 只作审计（UNINDEXED），检索时不按它们过滤（写入端已保证只放当前生效译文）。
-- ─────────────────────────────────────────────────────────────
CREATE VIRTUAL TABLE IF NOT EXISTS translations_fts USING fts5(
  engine   UNINDEXED,
  tgt_lang UNINDEXED,
  text,
  tokenize = 'unicode61 remove_diacritics 2'
);

-- ─────────────────────────────────────────────────────────────
-- translate_jobs：翻译任务（M2 写入；断点续译由 translations 命中数反推）
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS translate_jobs (
  id               INTEGER PRIMARY KEY,
  asset_id         INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  status           TEXT    NOT NULL,
  engine           TEXT    NOT NULL,
  model            TEXT    NOT NULL DEFAULT '',
  src_lang         TEXT    NOT NULL DEFAULT 'auto',
  tgt_lang         TEXT    NOT NULL DEFAULT 'zh-CN',
  prompt_fp        TEXT    NOT NULL,
  scope            TEXT    NOT NULL DEFAULT 'all',
  scope_pages      TEXT,
  total_segments   INTEGER NOT NULL DEFAULT 0,
  done_segments    INTEGER NOT NULL DEFAULT 0,
  failed_segments  INTEGER NOT NULL DEFAULT 0,
  anchor_page      INTEGER,
  error_code       TEXT,
  error_message    TEXT,
  created_at       INTEGER NOT NULL,
  started_at       INTEGER,
  finished_at      INTEGER,
  CHECK (status IN ('queued','running','paused','done','failed','canceled'))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_translate_active ON translate_jobs(asset_id, engine, tgt_lang)
  WHERE status IN ('queued','running','paused');

-- ─────────────────────────────────────────────────────────────
-- translate_skips（v11）：内容性失败的「永久不译」终态
--
-- 背景：体检不过 + 严格重试仍不过的段（抽取串行的参考文献、跨栏粘连行）以前不留任何痕迹，
-- 于是每次点「翻译」都从缓存 miss → 再送 LLM → 再被判坏 → 再记 failed，进度永远停在 87%。
-- 这里按**规范化原文**寻址（text_key，与引擎/模型/目标语言/抽取版本无关）：同一段坏文本
-- 换引擎、换提示词、重抽一次都不会再烧请求；用户点「重试失败段」（force）时才清空重来。
-- 只记内容性失败：网络/取消/上游 5xx 不写，避免一次超时把正文永久钉死。
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS translate_skips (
  text_key   TEXT    PRIMARY KEY,                 -- sha256(normalizeForHash(src_text))
  asset_id   INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  segment_id INTEGER,
  page_no    INTEGER,
  ord        INTEGER,
  src_text   TEXT    NOT NULL,
  reason     TEXT    NOT NULL,                    -- 体检失败码（LOW_CJK / EMPTY / LATIN_GIBBERISH …）
  attempts   INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_skips_asset ON translate_skips(asset_id, page_no);

-- ─────────────────────────────────────────────────────────────
-- chats / messages：对话（M3 写入；citations 存快照而非纯 id）
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS chats (
  id         INTEGER PRIMARY KEY,
  work_id    INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  asset_id   INTEGER REFERENCES assets(id) ON DELETE SET NULL,
  title      TEXT    NOT NULL DEFAULT '',
  provider   TEXT    NOT NULL DEFAULT '',
  model      TEXT    NOT NULL DEFAULT '',
  archived   INTEGER NOT NULL DEFAULT 0,
  summary    TEXT    NOT NULL DEFAULT '',  -- v2：更早对话的滚动摘要（只压一次，之后增量追加）
  summary_upto INTEGER NOT NULL DEFAULT 0, -- v2：摘要已覆盖到的 messages.id 水位
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chats_work ON chats(work_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id            INTEGER PRIMARY KEY,
  chat_id       INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  role          TEXT    NOT NULL,
  content       TEXT    NOT NULL,
  citations     TEXT    NOT NULL DEFAULT '[]',
  context_meta  TEXT    NOT NULL DEFAULT '{}',
  provider      TEXT,
  model         TEXT,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  latency_ms    INTEGER,
  error_code    TEXT,
  truncated     INTEGER NOT NULL DEFAULT 0,  -- v2：SSE 中断时保留已产出部分
  retrieval_miss INTEGER NOT NULL DEFAULT 0, -- v2：两侧索引全空（含改写后）→ 1，UI 必须灰字标注
  tool_calls    TEXT    NOT NULL DEFAULT '[]', -- v3：tools 引擎本轮的工具调用日志（name/args/ok/ms/chars）
  attachments   TEXT    NOT NULL DEFAULT '[]', -- v3：消息附带的图片/文件引用（R3 视觉通道用）
  feedback      INTEGER,
  created_at    INTEGER NOT NULL,
  CHECK (role IN ('system','user','assistant'))
);
CREATE INDEX IF NOT EXISTS idx_messages_chat ON messages(chat_id, id);

-- v6：会话检索（session_search）。rowid 与 messages.id 一一对应，
-- text_index 存 toFtsText(content) 的切词结果（CJK 2-gram），content 只是回显用（UNINDEXED）。
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  text_index,
  content UNINDEXED,
  tokenize = 'unicode61 remove_diacritics 2'
);

-- ─────────────────────────────────────────────────────────────
-- settings：运行时可改配置（KV，值存字符串或 JSON 文本）
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- ─────────────────────────────────────────────────────────────
-- paper_projects（v12）：论文库 · 论文分组（一个分组 = 一篇准备写的论文）
-- 论文库与文献库刻意分开：文献库存 works（题录 + PDF，3629 条里大多数只是清单条目），
-- 论文库只存「选题」和「对某几条 works 的引用」，永远不复制题录、不复制 PDF。
-- status 是写作状态，不是文献阅读状态：candidate 候选 / active 在写 / paused 暂停 /
-- done 已投出 / dropped 放弃。
--
-- v13 起，一个分组同时是一个「研究中心」：它有一个**中心基础**（锚点），
-- 要么是本地的一套系统/工程（center_system_path），要么是一篇中心论文
-- （center_paper_work_id → works.id），两者可以同时给，也可以都不给（纯选题）。
-- 另外挂两类「联动」：研究文档列表 docs（JSON 数组），以及论文库 ↔ 代码仓库
-- 的 repo_path（可与系统路径不同：系统是「研究对象」，仓库是「产出代码」）。
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS paper_projects (
  id         INTEGER PRIMARY KEY,
  key        TEXT    NOT NULL UNIQUE,          -- 'd1-wf' / 'fusion'（稳定标识，URL 用它）
  title      TEXT    NOT NULL,                 -- 「方向1 · 工作流优化」
  direction  TEXT    NOT NULL DEFAULT '',      -- 研究方向点（一句话）
  purpose    TEXT    NOT NULL DEFAULT '',      -- 这篇要解决什么问题 / 拿什么当创新点
  status     TEXT    NOT NULL DEFAULT 'candidate',
  sort_no    REAL    NOT NULL DEFAULT 0,       -- 侧栏顺序
  note       TEXT    NOT NULL DEFAULT '',
  center_system_path  TEXT NOT NULL DEFAULT '',   -- 中心基础之「系统」：本地工程目录
  center_system_label TEXT NOT NULL DEFAULT '',   -- 给它一个好记的名字（空则用路径末段）
  center_paper_work_id INTEGER,                   -- 中心基础之「论文」：works.id
  repo_path           TEXT NOT NULL DEFAULT '',   -- 产出代码的仓库根（可与系统路径不同）
  docs                TEXT NOT NULL DEFAULT '[]', -- 研究文档 JSON：[{label,path,note}]
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (status IN ('candidate','active','paused','done','dropped'))
);

-- ─────────────────────────────────────────────────────────────
-- paper_items（v12）：论文库条目 = **对 works 的一行引用**（不复制题录）
-- PDF 共用是这张表的全部意义：这里只存 work_id，文件仍只有 assets 里那一行；
-- 同一篇挂到 3 个分组 = 3 行 paper_items，但全局只有 1 行 works、1 个 PDF。
-- role  = 写作角色：core 主线核心 / method 方法来源 / baseline 对比基线 / context 背景与反证
-- state = 圈定期状态：candidate 候选（待你圈定）/ picked 已选定 / dropped 已排除
-- 仅供写作用的四组字段（role_note/reuse/gap/read_status）只在论文库出现，文献库不显示。
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS paper_items (
  id          INTEGER PRIMARY KEY,
  project_id  INTEGER NOT NULL REFERENCES paper_projects(id) ON DELETE CASCADE,
  work_id     INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  role        TEXT    NOT NULL DEFAULT 'core',
  state       TEXT    NOT NULL DEFAULT 'picked',
  role_note   TEXT    NOT NULL DEFAULT '',   -- 这一篇在本篇论文里承担的具体作用
  reuse       TEXT    NOT NULL DEFAULT '',   -- 可复用点：公式 / 图 / 实验协议 / 数据集
  gap         TEXT    NOT NULL DEFAULT '',   -- 与本文的差异 → 可创新点
  read_status TEXT    NOT NULL DEFAULT 'unread',
  priority    INTEGER NOT NULL DEFAULT 0,    -- 越大越靠前（0=普通）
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

-- ─────────────────────────────────────────────────────────────
-- paper_claims（v13）：一个分组里的「主张」——也就是论文的创新点。
--
-- 为什么单列一张表：论文库如果只有文献列表，它回答不了「这些论文支撑哪一句话」。
-- 主张是写作的最小单位：一条 claim 对应摘要里的一个贡献点 / 引言里的一个 gap 断言，
-- 它可能被多篇文献支撑（evidence）、被某篇反证（contrast）、或借用了某篇的方法（method）。
--
-- status 是这条主张的**证据状态**，不是写作状态：
--   planned 有想法无证据 / exploring 正在找证据 / supported 有证据支撑 /
--   refuted 被自己的实验推翻（留着，这是负结果）/ dropped 放弃
-- method 写「怎么验」：判据、指标、对照组 —— 预注册纪律落在这一个字段上。
-- exp_refs 是实验编号 JSON 数组（对应 research/exp 里的 exp_id），把 claim 钉到证据上。
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS paper_claims (
  id          INTEGER PRIMARY KEY,
  project_id  INTEGER NOT NULL REFERENCES paper_projects(id) ON DELETE CASCADE,
  title       TEXT    NOT NULL,                 -- 一句话的主张（「节点成功率不是工作流质量的代理」）
  detail      TEXT    NOT NULL DEFAULT '',      -- 展开：为什么成立、边界条件
  method      TEXT    NOT NULL DEFAULT '',      -- 怎么验：判据 / 指标 / 对照
  status      TEXT    NOT NULL DEFAULT 'planned',
  evidence    TEXT    NOT NULL DEFAULT '',      -- 目前拿到的证据摘要（含数字）
  exp_refs    TEXT    NOT NULL DEFAULT '[]',    -- 实验编号 JSON：["E-2026-11-a"]
  doc_ref     TEXT    NOT NULL DEFAULT '',      -- 这份主张写在哪：文档路径#小节
  sort_no     REAL    NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  CHECK (status IN ('planned','exploring','supported','refuted','dropped'))
);
CREATE INDEX IF NOT EXISTS idx_paper_claims_project ON paper_claims(project_id, sort_no);

-- ─────────────────────────────────────────────────────────────
-- paper_claim_links（v13）：主张 ↔ 文献引用的多对多。
-- 只连 paper_items（不是 works）：一条文献在不同分组里承担不同作用，
-- 所以「它支撑哪条主张」必须落在具体的那条引用上。
-- relation 说明这篇文献对这条主张的角色：evidence 支撑 / contrast 反证 /
-- method 方法出处 / background 背景。
-- ─────────────────────────────────────────────────────────────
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

-- ─────────────────────────────────────────────────────────────
-- paper_steps（v14）：研究中心的研究步骤板。
--
-- 为什么单列一张表：研究中心如果只有「文献 + 主张」，它回答不了「现在做到哪一步」。
-- 一步 = 一个可验收的产出物（读完的笔记 / 复现脚本 / 对比表 / 图 / 初稿小节），
-- 不是「计划里的一句口号」。status 只有四值，且允许 blocked（卡住要写 note）。
--
-- 口径（用户 2026-11-17 定）：每个中心固定 6–8 步
--   读透基座 → 复现基座 → 定位缺口 → 设计创新点 → 实现 → 对比实验 → 消融 → 写作
-- output 写「这一步交付什么」，note 写「当前卡在哪 / 下一步动作」。
-- ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS paper_steps (
  id          INTEGER PRIMARY KEY,
  project_id  INTEGER NOT NULL REFERENCES paper_projects(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL DEFAULT 1,        -- 顺序（1-based）
  title       TEXT    NOT NULL,
  detail      TEXT    NOT NULL DEFAULT '',       -- 这一步具体做什么
  output      TEXT    NOT NULL DEFAULT '',       -- 交付物（可验收）
  status      TEXT    NOT NULL DEFAULT 'todo',
  note        TEXT    NOT NULL DEFAULT '',       -- 卡点 / 下一步
  started_at  INTEGER,                           -- 第一次进入 doing 的时间
  done_at     INTEGER,                           -- 完成时间
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  CHECK (status IN ('todo','doing','done','blocked'))
);
CREATE INDEX IF NOT EXISTS idx_paper_steps_project ON paper_steps(project_id, seq);

-- 新库直接落在最新版本上（schema.sql 已含 v2~v14 的全部对象与列）；
-- 老库由 migrate.js 的 MIGRATIONS 逐级补齐，两边版本号必须一致。
PRAGMA user_version = 14;
