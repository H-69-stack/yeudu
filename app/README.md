# Agent 工作流文献工作台 · M2（多库版）

> 面向使用者的完整说明见 [`../docs/使用说明.md`](../docs/使用说明.md)（功能、操作、FAQ、运维）。本 README 面向开发与部署。

把 `D:\A-knowledge` 下 9 份文献清单（**3682 条 / 158 个专题**，2026-11 数据，AGT 库已更新至 v5）收进同一个本地 Web 工作台：
总览检索 → 条目详情 → PDF 下载（arXiv / 官方链接两级）→ **阅读器（pdf.js 原文 + 双语对照）**
→ **全文翻译（按段抽取、按段缓存、页面级增量）** → 双语 Markdown 导出。

其中默认库仍是 `../../agent工作流优化/Agent工作流文献清单.csv`（477 条 × 13 列），其余 8 份来自
`agent/`、`机器学习/`、`深度学习与神经网络/`、`Signal processing/`、`故障诊断/`、`带电摩擦副/导电滚环/`、`轻量化与边缘部署/`。
每份清单的字段口径不同（8 列 / 10 列 / 13 列），导入层按「表头名」适配，库与库之间互不覆盖。

> 设计与契约以 `../docs/design/架构设计文档.md`（v1.2 + §26 多库集成 + §27 内容简介）为规范源。本目录是它的落地实现。
> 原有静态交付物（`Agent工作流文献清单.{html,md,csv}`、`build/`、`zotero插件1/`）**未被修改**，仍可独立双击打开。

## 怎么启动（一条命令）

```bash
cd app
npm install     # express + pdfjs-dist（纯 JS，无原生模块）
npm start       # → http://127.0.0.1:7317/
```

要在**没有 LLM key** 的情况下验证翻译管线（假引擎，不发任何网络请求）：

```bash
AGENTLIT_MOCK_ENGINE=1 npm start
```

首次启动会自动：建 `data/app.db` → 迁移到 `user_version=14` → 恢复悬挂的下载任务 → 扫描下载目录做自愈校验。
**数据库是空的**，先导入元数据：

```bash
npm run import:dry   # 只看 diff（不写盘）
npm run import       # 写盘：默认库 + 其余 8 库，可重复执行（第二次应显示「未变 3914」）
```

只导某一个库：

```bash
node server/import-cli.js --library=ml --mode=merge
node server/import-cli.js --library=sp --mode=dry-run --json
```

## 常用命令

| 命令 | 作用 |
|---|---|
| `npm start` | 启动服务（仅监听 127.0.0.1，端口 7317） |
| `npm run import` | 9 个库全量 merge（字段级锁生效、按库隔离 retire） |
| `npm run import:dry` | 只输出 diff 报告，不写盘 |
| `npm run enrich` | 全库补全 DOI / arXiv（只处理三个标识全空的条目，逐行写库、可中断续跑） |
| `npm run enrich:dry` | 补全的只预览模式（不写库，输出命中/拒绝明细） |
| `npm run intro` | 全库生成详情页「内容简介」（DeepSeek，默认每批 20 条、并发 4，逐条写库、可中断续跑） |
| `npm run intro:dry` | 简介的只预览模式（不写库，先看样例与总量） |
| `npm run metrics` | 抓 Crossref 被引数并重算「精选」分数，输出 `data/metrics-<时间戳>.csv` |
| `npm run metrics:local` | 只重算分数、不访问网络（改权重后快速刷新） |
| `npm test` | 全量单元测试（用户脚本一并覆盖，零网络） |
| `npm run fts:rebuild` | 重建全文索引 |

CLI 参数：`--library=all|<key>`、`--mode=dry-run|merge`、`--path=<csv>`（仅单库）、`--json`。
某库失败或存在非法行时 exit code = 1（便于脚本化）。

## 文献库

| key | 名称 | 编号前缀 | 条数 |
|---|---|---|---|
| `agentwf` | Agent 工作流（默认） | — | 477 |
| `aiagent` | AI Agent | `AIA-` | 496 |
| `ml` | 机器学习 | `ML-` | 686 |
| `dl` | 深度学习与神经网络 | `DL-` | 298 |
| `sp` | 信号处理 | `SP-` | 615 |
| `fd` | 故障诊断 | `FD-` | 497 |
| `ring` | 导电滚环故障诊断 | `RING-` | 178 |
| oll | 滚环故障诊断 | `ROLL-` | 259 |
| `light` | 轻量化与边缘部署 | `LW-` | 461 |

- 默认库编号保持原文（`4.4`），其余库在**存储编号**上加前缀（`ML-1.1`），`display_no` 保留库内原文编号（`1.1`）。
  因此旧链接 `work.html?no=4.4`、旧 PDF 文件名 `storage/pdfs/1.11__*.pdf` 全部照旧。
- 导入按 `library_key` 隔离：某库的行消失只会把该库的 import 行标 `retired`，绝不碰别的库；
  解析到 0 条有效记录时跳过 retire（防止列名写错把整库标退休）。
- 库注册表在 `server/libraries.js`，新增库只需在那里加一项（key/前缀/profile/CSV 相对路径）。

## 页面

| 路径 | 内容 |
|---|---|
| `/` | 总览：库切换（全部 / 9 库）+ 专题侧栏（选中专题下挂「精选 10 篇」「最新 10 篇」两个快捷视图）+ 即时搜索 + 类型/下载状态筛选 + 分页 + 每行「详情 / 打开 PDF / 下载 / 原文」+ job 进度轮询；「全部」模式多一列来源库；工具栏「重复条目」跨库查重（同 DOI 或同标题，最多 200 组）、「补全原文链接」按题录回填 DOI/arXiv（默认只预览）；只有题录、没有 DOI/arXiv/链接的条目，操作列改为「搜索」（按标题跳 Semantic Scholar） |
| `/work.html?no=4.4`（或 `?no=ML-1.1`） | 详情：元数据（含库 / 中文标题 / 核验状态）、**内容简介**（4–6 句中文导读，术语先解释，可单条生成/重新生成）、贡献定位、arXiv/DOI/链接跳转、本地 PDF 状态、下载/重下/上传/定位文件、字段级编辑（改后自动锁定）；无任何可跳转标识时，元数据多一行「原文检索」（Google Scholar / Semantic Scholar / Bing），PDF 面板多一个「自动补全链接」按钮（命中即写、未命中给候选复核） |
| `/reader.html?no=4.6` | 阅读器：左 pdf.js 原文（文字可选中）+ 右译文栏；点译文回跳原文并高亮 `segments.bbox`；对照/仅译文两档；全文翻译、继续翻译、取消、导出双语 Markdown |
| `/settings.html` | 设置：下载目录（switch）、重扫自愈、LLM 供应商（provider / baseUrl / model / apiKey，含连通性测试）、导入卡片（dry-run / merge + 逐库结果）、统计 |

## 目录

```
app/
├── package.json  config.local.json  .gitignore
├── server/
│   ├── index.js  app.js  config.js  logger.js  errors.js
│   ├── db.js  schema.sql  migrate.js  libraries.js  import-cli.js  enrich-cli.js  intro-cli.js  metrics-cli.js
│   ├── middleware/{security,validate,error,ratelimit}.js
│   ├── routes/{health,libraries,enrich,intro,metrics,works,download,jobs,assets,settings,import,segments,translate,layout,chat}.js
│   ├── services/{artworks,importer,enrich,intro,metrics,downloader,storage}.js
│   ├── services/resolvers/{index,arxiv,doi,link,manual}.js
│   ├── services/segment.js       文本清洗/分句/分段/编号协议（移植插件 lib/segment.js）
│   ├── services/pdf/meta.js      PDF 魔数 + 页数 + 体积三连校验
│   ├── services/pdf/buildPages.js 原创 S1–S7：行聚合/栏判定/阅读顺序/段落合并/角色判定
│   ├── services/extractor.js     pdfjs-dist → segments + FTS
│   ├── services/fts.js           CJK 2-gram 索引与检索（可按库过滤）
│   ├── services/translate/*      管线 / 缓存键 / 提示词 / engines
│   ├── services/chat/*           对话问答 + 工具（lit_search 等）
│   ├── services/llm/client.js    唯一出站 HTTP 出口（密钥只在此读取）
│   └── test/*.test.js
├── web/  index.html  work.html  reader.html  settings.html  assets/{app.css,api.js,ui.js,list.js,work.js,reader.js,settings.js,...}
├── data/     运行时（app.db / logs / secret.json / backup）——gitignored
└── storage/  pdfs（默认下载根）/ inbox（手动拖入）/ tmp
```

## 关键行为（与设计一致的部分）

- **多库编号**：`works.no` 全局唯一 = 库前缀 + 库内原文编号；`display_no` 负责展示；`sort_no = 节号 + 序号/1e5` 负责稳定排序。编号正则 `^(?:[A-Z]{2,8}-)?\d+(?:\.\d+)?$`。
- **路径白名单**：所有文件读写都过 `assertInScope`（realpath 前缀 ∈ downloadDir / data / storage），越界返回 `E_PATH_OUT_OF_SCOPE`。
- **PDF 校验三连**：前 5 字节 `%PDF-` + 页数 ≥ 1 + 体积 ≥ 8KB，三者同时成立才算成功；HTTP 200 不算成功。
- **原子写**：先写 `<downloadDir>/.tmp/*.part`，校验通过后同盘 `rename`，文件名 `<no>__<slug>.pdf` 即幂等键。
- **下载状态机**：`queued → resolving → downloading → verifying → done|failed|needs_manual`，DB 是唯一真相，内存队列只是投影；启动时把悬挂状态重置为 `queued`。
- **对站点客气（只对「明确限流」）**：`429`、带 `Retry-After`、或页面写明「下载次数/额度/too many requests」时，立刻停止该任务（转 `needs_manual`，不重试、不换源继续轰炸），并让该 host 冷却 `download.blockCooldownMs`（默认 30 分钟）；非 arXiv 站点也至少间隔 `download.hostIntervalMs`（默认 2s）。IEEE 这类「下载额度」页面还会触发用户脚本的 24h 站点冷却。
- **提示页不算封禁**：`401/403/451` 或 200 + HTML（Cloudflare「Just a moment」、出版商「不能在线阅读请直接下载」、cookie 同意页）判为 `E_INTERSTITIAL` —— 不冷却、不封站，只把该条转 `needs_manual`，列表徽章显示「提示页」，文案让你点「网页」用浏览器下载。冷却只来自明确的限流证据；判断逻辑见 `downloader.js` 的 `classifyBlockedResponse()`。
- **冷却可手动解除**：设置页「站点冷却」面板列出当前冷却中的 host（到期时间），可单站或全部解除；接口 `GET /api/download/hosts`、`POST /api/download/hosts/reset`。
- **出版商落地页不抓**：link 指向 IEEE/ScienceDirect/Springer/Wiley/doi.org 等文章页时不发请求（它们会提示「不能在阅读器内查看，请直接下载 PDF」），任务直接标 `E_PUBLISHER_ONLY`「浏览器下载」；点「网页」在浏览器下载，落盘后油猴脚本自动入库。只有明确是 PDF 的 URL 才交给服务端抓。
- **字段级锁（D2 定案）**：`PATCH /api/works/:no` 改过的字段进 `fields_locked`，重导入跳过并计入 `skippedLocked`（数字）；`unlock` 可解禁。
- **类型不做白名单**：各库「类型」列口径不一（`顶会`、`经典`、`预印本/技术报告`…），原样入库；空值在筛选器里归为 `(未分类)`。
- **安全**：仅 127.0.0.1、Host 白名单、写接口 Origin 校验 + `application/json` 强制、出站 URL 逐跳 SSRF 校验、密钥只写不读（GET 只返回掩码）。

## 翻译怎么用

1. 设置页填 provider（默认 `deepseek`；学校网关填 `tongji`，baseUrl 会自动预填 `https://agi.tongji.edu.cn/v1`）/ `baseUrl` / `model` / `apiKey` → 「测试连通性」。
   key 写到 `data/secret.json`，接口只回 `sk-…cdef` 掩码，日志与前端都拿不到明文。
   「引擎分工」可把翻译与 AI 精排拆到不同引擎；同一引擎想用两个模型时，在「精排模型」里单独填（如翻译 `DeepSeek-V4.1-Flash`、精排 `GLM-5.3-Flash`）。
   设置页底部的「聊天模型」只决定**新建会话**的 provider/model（默认 `deepseek / deepseek-chat`），已有会话不换模型。
2. 详情页点「打开阅读器」→ 首次进入会自动抽取文本（约 1–2s），右侧出现段落列表。
3. 点「全文翻译」：从当前可见页开始（`anchorPage`），SSE 按页推送译文；中途关页/取消 → job 转 `paused`，再点「继续翻译」不重译已完成页。
4. 「导出双语 Markdown」下载 `GET /api/works/:no/translation/export?bilingual=1`。

缓存与版本绑定（会影响「明明是译过的」判断）：
- 缓存键 = `sha256(engine|model|tgtLang|promptFp|extractVersion|normalizedText)`，**不含 srcLang**（§21 R3）。
- 改模型 / 改提示词 / 重抽（`POST /api/assets/:id/extract {force:true}` → `extract_version+1`）→ 旧译文一律不再命中，这是设计行为，不是 bug。

## 补全原文链接（DOI / arXiv）

有些库的清单只有题录（作者 / 标题 / 年份 / 出处），没有 DOI、arXiv 或链接，列表里只能按标题去搜索引擎找原文。
补全功能用题录去 Crossref / arXiv 检索，**只把高置信匹配写回空字段**：

- 判定三关：标题相似度（默认 ≥ 0.96，arXiv ≥ 0.97）+ 年份差 ≤ 1 + 第一作者姓氏一致；类型必须是学术文献（dataset / component 等拒绝），
  勘误（erratum / corrigendum / retraction / correction / editorial）一律拒绝。拿不准 → 留空并标 `rejected`，绝不猜。
- 只处理 DOI、arXiv、链接**三个都空**的条目；写库只补空列，已有值绝不覆盖。已有任一标识时，详情页的补全按钮直接隐藏。
- 重跑导入不会抹掉补全结果：`services/importer.js` 对 `doi / arxiv_id / link` 三列采用「只补不抹」——清单缺列或留空都保留库里已有值，
  清单给了新值才以清单为准。
- 串行 + 限速（默认 250ms/条），每批上限 50；同一时间只允许一批（冲突返回 `E_CONFLICT`）。

界面入口：总览工具栏「补全原文链接」（默认勾选「只预览不写库」，先看一遍汇总与逐条理由，再取消勾选写库）、
详情页 PDF 面板「自动补全链接」（命中即写；未命中自动弹出候选，按相似度排序并标注拒绝原因，供人工核对后手动填）。

| 接口 | 作用 |
|---|---|
| `GET /api/enrich/status?library=` | 当前作用域还缺标识符的条数 |
| `POST /api/enrich/scan` | `{library, limit≤50, dryRun}` 批量补一批，返回逐条结果与剩余数 |
| `POST /api/works/:no/enrich` | `{dryRun}` 单条补全（已有标识则 `skipped`） |
| `POST /api/works/:no/enrich/preview` | 只查不写，返回 top6 候选（含 `accepted` / `reason` / `similarity`） |

批量刷全库用 CLI（不占浏览器、逐行落盘、可中断续跑）：

```bash
npm run enrich:dry -- --limit=20        # 先预览 20 条
npm run enrich                          # 全库写库，逐行提交
node server/enrich-cli.js --library=aiagent --limit=100 --mode=merge
```

- 处理顺序按「库 → 节 → 编号」；每行跑完立即提交，Ctrl+C 后重跑只会处理剩下的，不会重复写。
- 每行往 `data/enrich-<时间戳>.jsonl` 追加一条结果，跑完再生成同名 `.csv`（含拒绝原因、最接近的标题与相似度）与 `.summary.json`。
- 网络失败（`error`）在最后自动重试 `--retries` 轮；`rejected` / `no_match` 不会重复请求外部服务。
- 1991 年以前的文献只查 Crossref（arXiv 当年还不存在），省掉一次不必要的节流等待。

## 内容简介（详情页）

每篇文献的详情页都有「内容简介」一栏：由模型依据**题录 + 贡献定位/编目备注 +（可获取的）arXiv / Crossref 摘要**写成 4–6 句中文导读（120–260 字），
面向不熟悉该细分领域的读者：先直接说清它面对什么问题/做出了什么，再用平实语言讲思路，专业术语第一次出现时用半句话解释，最后说它为什么值得看一眼。结果存在 `works.intro_zh / intro_at / intro_model` 三列，与导入字段互不影响（重跑导入不会清空）。

- 硬约束：只准使用给到的材料；禁止补实验数字、样本量、指标、因果结论、作者单位、后续影响；4–6 句、单段、120–260 字、不评价期刊；
  没有摘要时只概括题目与主题，并留有余地。输出会再做一次清理（去前缀/引号/Markdown、压成单段、超长按句末截断、补句号）。
- 摘要来源：先按 `arxiv_id` 批量取 arXiv 摘要（每批 40 个），剩余有 DOI 的再并发查 Crossref；两条都拿不到就只依据题录写作（`abstractSource: none`）。
- 生成是增量且可重入的：只处理 `intro_zh` 为空的条目；已有简介默认跳过，详情页「重新生成」才覆盖（`force:true`）。
  改文风后要整库刷新，用 CLI 的 `--force`（按快照顺序 offset 翻页，逐条覆盖）。单条失败不影响其余条目，批量里逐条记 `error`。
- 不与翻译/补全共用并发锁；同一时间只允许一批简介任务（冲突返回 `E_CONFLICT`）。

| 接口 | 作用 |
|---|---|
| `GET /api/intro/status?library=` | 当前作用域的总数 / 已生成 / 待生成 / 最近生成时间 |
| `POST /api/intro/scan` | `{library, limit 1–200（默认 10）, dryRun, force}` 批量生成一批；`force` 连已有简介一起重写 |
| `POST /api/works/:no/intro` | `{force, dryRun}` 单条生成；已有简介且未 force 时返回 `skipped` |

批量刷全库用 CLI（逐条提交、可中断续跑、报告落盘）：

```bash
npm run intro:dry -- --limit=5          # 先看 5 条样例，不写库
npm run intro                           # 全库写库（默认每批 20、并发 4）
node server/intro-cli.js --library=ml --limit=100 --concurrency=6
node server/intro-cli.js --mode=merge --force --concurrency=6   # 改文风后整库重写
```

- 每批结果追加到 `data/intro-<时间戳>.jsonl`，跑完生成同名 `.csv`（含简介正文、摘要来源、模型、token）与 `.summary.json`（覆盖率、耗时）。
- 每 5 条打印进度与 ETA；Ctrl+C 后重跑只处理剩下的空简介条目（`--force` 则按 offset 从断点继续整库重写）。
- 简介不刷新 `works.updated_at`（避免把「最近更新」排序搅乱），只看 `intro_at`。
- 当前状态：**3914 / 3914 全部已生成**（2026-11-06），0 失败。
  第二版（通俗导读文风）全库 3453 条重写 28 分 28 秒，输入 180.7 万 / 输出 46.3 万 token，平均 227 字（134–435），分库平均 210–259 字；
  新增 `light` 库 461 条按同文风生成 5 分 10 秒，输入 27.0 万 / 输出 6.5 万 token。
  报告：`data/intro-v2-20261106-203612.csv`、`data/intro-light-20261106.csv`（各带 `.summary.json`）。第一版报告仍保留：`data/intro-20261106.csv`。

## 精选 / 最新（专题视图）

侧栏点开某个专题后，下面会多两行：**精选 10 篇**（最值得先读）与**最新 10 篇**（最近在做什么）。它们是该专题的视图，不是新专题：
再点一次或点「看该专题全部」即退出，URL 带 `?sectionNo=3&pick=top`（或 `pick=latest`），可以直接分享。

- **精选**按综合分排序：`pick_score = 被引分×1.6 + 类型权重 + 有PDF 0.3 + 有DOI 0.1 + 有核验 0.05 + 有arXiv 0.05 + 跨库重复加成`。
  被引分 = `log10(1+Crossref 被引数)` 封顶 6；类型权重：期刊 1.0 / 会议 0.9 / 专著 0.8 / 预印本 0.35 / 非同行评审 0.15（包含匹配，未知 0.5）；
  同一 DOI 出现在 2、3、4 个库里，额外加 0.35 / 0.7 / 1.05（被多个方向共同收录，通常是绕不开的文献）。
- **最新**按年份倒序，同年按库内顺序；不看被引，所以新论文也能冒头。
- 被引数是抓来的、会滞后：`GET /api/metrics/status` 看 `attempted / withCitations / lastAt`；抓不到就显示「被引未抓取」，
  此时该条仍按类型/可读性打分，不会排到最前。**它只是排序参考，不是质量结论**。

| 接口 | 作用 |
|---|---|
| `GET /api/metrics/status?library=` | total / withDoi / attempted / withCitations / scored / lastAt |
| `POST /api/metrics/refresh` | `{library, limit 1–500（默认 50）, force}` 抓被引数，结束后自动重算分数 |
| `POST /api/metrics/recompute` | 只重算 `pick_score`（不访问网络），改权重后用它 |
| `GET /api/works?...&pick=top|latest` | 该专题的精选 / 最新 10 条（固定 pageSize=10、忽略分页） |

```bash
npm run metrics                                  # 全库抓被引 + 重算，报告 data/metrics-<时间戳>.csv
npm run metrics:local                            # 只重算（离线）
node server/metrics-cli.js --library=ml --limit=100 --force
node server/metrics-cli.js --skip-fetch --json   # 纯重算，stdout 输出 JSON
```

- 抓取受 `metrics.concurrency`（3）与 `metrics.delayMs`（150ms）约束；网络/5xx 失败不写 `citations_at`，下次会重试。
- 重算只写 `pick_score`，不动 `updated_at`（避免把「按更新」排序搅乱）。


## 配置

`config.local.json` 里的路径可写相对路径（相对本目录）。
优先级：`env > data/secret.json > settings 表 > config.local.json > 内置默认`。
环境变量：`AGENTLIT_PORT` / `AGENTLIT_DB` / `AGENTLIT_DOWNLOAD_DIR` / `AGENTLIT_LOG_LEVEL` / `AGENTLIT_LLM_API_KEY` / `AGENTLIT_LLM_BASE_URL`。
多库 CSV 根目录：`libraries.rootDir`（默认 = `app` 上两级，即 `D:\A-knowledge`）。
下载礼貌：`download.requestIntervalMs`（3000，arXiv 用）、`download.hostIntervalMs`（2000，其它站点）、`download.blockCooldownMs`（1800000，仅明确限流后该站点冷却 30 分钟；提示页不冷却）。
外部标识符补全：`enrich.mailto`（Crossref 礼貌池，可选）、`enrich.delayMs`（默认 250）、`enrich.timeoutMs`（8000）、
`enrich.minTitleScore`（0.96）、`enrich.arxivMinScore`（0.97）、`enrich.maxBatch`（50）。
精选：`metrics.mailto`（Crossref 礼貌池，可选）、`metrics.concurrency`（3）、`metrics.delayMs`（150）、`metrics.timeoutMs`（8000）。
内容简介：`intro.provider`（默认 `deepseek`）、`intro.model`（`deepseek-chat`）、`intro.temperature`（0.4）、`intro.maxTokens`（700）、
`intro.concurrency`（4）、`intro.abstractConcurrency`（5）、`intro.arxivGapMs`（3200，arXiv 礼貌间隔）、`intro.maxBatch`（200）。
