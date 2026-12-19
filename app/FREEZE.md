# 冻结清单（FREEZE）· v2

> 冻结时间：2026-10-31T05:52:09.211Z
> 冻结范围：`03-code/server/**`、`03-code/web/**`、`03-code/userscript/**`、`data/app.db`。
> **v2 变更**：新增「浏览器直传」——`GET /api/works/lookup`（works.js / artworks.js）与 `userscript/lit-uploader.user.js` + `userscript/README.md`。测试工程师因限流中断期间由主理人直接实施，**未经独立验证**，已纳入下一轮验收。
>
> **v5 变更（2026-11-03，多模态输入/输出 + persona 语气/Markdown）**：以下 13 个文件的哈希**取代 §2 及 v3/v4 节中同名行的旧值**（本节优先）。
> 改动内容：① 用户上传图片/文件 → 内容寻址落盘 + `.meta.json` 侧车（`attachments.js` 泛化 `file_`/`img_` 前缀、`sniffMediaType`、`readImageSize`、`readAttachmentMeta`）；
> `POST /api/chats/:id/attachments` 上传（multipart/裸体）与 `GET .../:attId?dl=1` 下载（`routes/chat.js`）；`config.chat.attachments` 上限组（`config.js`）；
> security 的 Content-Type 白名单与 `express.raw(type)` 对齐（裸体 image/pdf/text 在 `/attachments` 放行，`middleware/security.js`）；
> 新增错误码 `E_UNSUPPORTED`（415，`errors.js`）；用户图以 data URI `image_url` 注入 user 消息尾部（`pipeline.js`）；`insertUserMessage` 写 `attachments` 列（`session.js`）；
> persona 加「不要自报流程」+「表达与排版」Markdown 纪律（`persona/lit-research.js`）；前端 📎 + 待发 chips + 图片放大/下载 + 文件卡片（`reader.html`/`chat.js`/`reader.css`）。
> **修复（致命）**：`routes/chat.js` 的 `loadChat` 误从 `agent.js` 导入（该模块仅引入未 re-export）——整条 chat 路由加载即失败、`createApp()` 崩溃、服务无法启动；改从 `session.js` 导入。
> **修复（功能）**：前端 `chat.js` 纯图发送被 `if(!content)return` 阻断；`appendUserAttachments` 在气泡未挂载时访问 `parentElement`（null）抛错；用户/助手附件渲染重复。
> 验证：单测 **136/136**；真实 E2E `04-test/e2e-multimodal-upload.mjs` A1/A2/B1/B2 全过；**HTTP 路由冒烟 `04-test/smoke-attachments-http.mjs` 11/11 PASS**（multipart/裸体上传、inline、?dl=1、415/413、纯图发送落库、404）。
>
> | sha256[:16] | bytes | file |
> |---|---|---|
> | 072f195b8283e0db | 9839 | server\services\chat\attachments.js |
> | a383640904d54525 | 13873 | server\config.js |
> | a1810688471aa99f | 3336 | server\app.js |
> | f093e8601401e245 | 7096 | server\routes\chat.js |
> | cea015809aa15697 | 14656 | server\services\chat\pipeline.js |
> | facfc2e5db100341 | 9794 | server\services\chat\session.js |
> | 3009d74d15048493 | 4159 | server\services\chat\persona\lit-research.js |
> | 6e16da034021c644 | 2628 | server\errors.js |
> | 32453afd8d87426d | 5868 | server\middleware\security.js |
> | 839836f81f1ffd7a | 6632 | server\test\attachments-multimodal.test.js（新增） |
> | 98eca6731087480f | 7213 | web\reader.html |
> | 2d10aaf8a15ec4db | 27925 | web\assets\chat.js |
> | 0ea42cc8a1470871 | 21102 | web\assets\reader.css |
>
> **v4 变更（2026-11-02，对话 agent 参照 dsh 重构为工具引擎）**：以下 21 个文件的哈希**取代 §2 与 v3 节中同名行的旧值**（本节优先）。
> 改动内容：`agent.js` 拆为 session/citations/runtime/registry/loop/pipeline（参照 dsh 的 seam 范式）；
> 新增 tools 引擎（`config.chat.engine='tools'`，`config.local.json` 已启用）与 3 个工具（lit_search 跨库 / lit_read / lit_translation，
> 契约与 dsh-impl litagent 的 lit-*.ts 对齐）；`llm/client.js` 流式补 tools/tool_calls 解析；`fts.js` 新增 `searchWorksAcross` 全库检索；
> schema **v3**：messages 加 `tool_calls`/`attachments` 两列（迁移已执行，备份 `data/backup/app-20261102-v2.db`）；
> `prompts.js` 新增 TOOLS_SYSTEM_TEMPLATE；前端 `chat.js`/`reader.css` 增加工具卡片（`tool`/`tool_result` 事件渲染）；
> 新增装配探针 `server/cli/verify-agent.js`。**legacy 引擎原样保留**（`engine:'legacy'` 一键回退）。
> 验证：单测 107/107 PASS；verify-agent 6/6 PASS；API 端到端（tools 引擎：3 次工具调用、4 条合法引用、5.7s）；
> 真实 Chromium UI 端到端（工具卡片、Markdown、引用 chip、按钮复位、零控制台错误）。
>
> | sha256[:16] | bytes | file |
> |---|---|---|
> | be6c77fa91f88056 | 14351 | server\services\chat\agent.js |
> | d55191f35d26ec67 | 7946 | server\services\chat\pipeline.js（新增） |
> | de9f87e9a755a772 | 4706 | server\services\chat\loop.js（新增） |
> | 9a53b4626d4e6e54 | 4981 | server\services\chat\registry.js（新增） |
> | 1c3c3bd993fdc3e9 | 8855 | server\services\chat\session.js（新增） |
> | afc97c97f5f40237 | 1107 | server\services\chat\citations.js（新增） |
> | 262650f852d07dc7 | 538 | server\services\chat\runtime.js（新增） |
> | b23a007d228267da | 5997 | server\services\chat\prompts.js |
> | cd1b1f09ad1395f1 | 1050 | server\services\chat\tools\index.js（新增） |
> | 2a96f06954b4afd5 | 3137 | server\services\chat\tools\lit-search.js（新增） |
> | 97049cb2f963cf23 | 3857 | server\services\chat\tools\lit-read.js（新增） |
> | d31316b54dee94f6 | 3813 | server\services\chat\tools\lit-translation.js（新增） |
> | a7906b08ac50e1f4 | 1190 | server\services\chat\tools\_resolve.js（新增） |
> | f1a5217ec681ea84 | 19330 | server\services\llm\client.js |
> | 163c9fb23a11c978 | 18146 | server\services\fts.js |
> | 50ac4e145b21a4dc | 10695 | server\migrate.js |
> | 967a80f771423d35 | 15122 | server\schema.sql |
> | fd09da0e5d6b485f | 11542 | server\config.js |
> | 0243495032a00e3c | 5082 | server\cli\verify-agent.js（新增） |
> | 47b92ba2dee45ccb | 19710 | web\assets\chat.js |
> | 297f5c72ec5f1052 | 18813 | web\assets\reader.css |
>
> **v3 变更（2026-11-02，对话抽屉 Markdown 化）**：以下 7 个文件的哈希**取代 §2 中同名行的旧值**（本节优先）。
> 改动内容：助手消息按 Markdown 渲染（marked + DOMPurify 消毒 + highlight.js 高亮），
> 流式渲染节流 ~10fps，代码块带复制按钮；`reader.html` 增加 3 个 vendor script 与 1 个 hljs 主题 CSS；
> `reader.css` 追加 `.bubble.md` 系列样式（约 45 行）。**后端零改动，schema 未动（user_version 仍为 2）**。
> 验证：真实 Chromium 端到端（伪造 SSE 流走 `chat.js` 真实 `send()` 路径）——标题/加粗/列表/代码高亮
> （hljs span 6 处）/表格 3 行/引用块/复制按钮/引用 chip 全部出现，`<script>` 注入未执行，无页面错误。
>
> | sha256[:16] | bytes | file |
> |---|---|---|
> | 12861d40e67e8d5a | 16513 | web\assets\chat.js |
> | 0714c8fe4e5a6b89 | 6850 | web\reader.html |
> | 2c59115a9e1d8fd3 | 17610 | web\assets\reader.css |
> | 15fabce5b65898b3 | 35479 | web\assets\vendor\md\marked.min.js（新增） |
> | c0845096a7c4a674 | 21496 | web\assets\vendor\md\purify.min.js（新增） |
> | 837a6fa5b0c736b5 | 121727 | web\assets\vendor\md\highlight.min.js（新增） |
> | 3a9a5def8b9c311e | 1309 | web\assets\vendor\md\github.min.css（新增） |

## 1. 数据库状态（供核对）

| 项 | 值 |
|---|---|
| user_version | 2 |
| works | 424 |
| assets | 2 |
| segments | 1752 |
| translations | 482 |
| translations_fts | 492 |
| download_jobs | 5 |
| chats | 8 |
| messages | 30 |

## 2. 源码哈希（sha256 前 16 位 + 字节数，共 86 个文件，含 userscript/）

| sha256[:16] | bytes | file |
|---|---|---|
| d61f46365ab5c636 | 2445 | server\app.js |
| 32163f9e0c59314c | 2226 | server\cli\fts-rebuild.js |
| 1445ac58873b5bd0 | 11019 | server\config.js |
| 6730db0ee51103d6 | 4253 | server\db.js |
| 3b5d627bac830e05 | 2559 | server\errors.js |
| 7ba36d3ea499251b | 1604 | server\import-cli.js |
| 301580ec5b759441 | 2925 | server\index.js |
| c70364f93ee31f8d | 2337 | server\logger.js |
| 605c36083cd1ce82 | 1822 | server\middleware\error.js |
| a1d0b5a5f054aa02 | 801 | server\middleware\ratelimit.js |
| 26f5101454a32412 | 5458 | server\middleware\security.js |
| 29174e2e9ee447f6 | 3453 | server\middleware\validate.js |
| 0a817a6c0e61ebe7 | 9464 | server\migrate.js |
| 20de12d027a87b80 | 14873 | server\routes\assets.js |
| bf9d5f5093f9f760 | 1876 | server\routes\chat.js |
| bac6ffaa6e040fe5 | 1208 | server\routes\download.js |
| 24e015261b3082f4 | 931 | server\routes\health.js |
| 931c0a7e3f3a233f | 856 | server\routes\import.js |
| d4fffb73aacdfb58 | 1283 | server\routes\jobs.js |
| a3389192e5d7cb06 | 4588 | server\routes\segments.js |
| b2ae92aae997e0d0 | 5831 | server\routes\settings.js |
| 577f25c630675f37 | 3346 | server\routes\translate.js |
| 0e8db816321afe00 | 3456 | server\routes\works.js |
| 09630487830933c3 | 14884 | server\schema.sql |
| 282d3425f30e9f86 | 17937 | server\services\artworks.js |
| 270f54d08e8eddf9 | 19796 | server\services\chat\agent.js |
| 7c718fcb22377902 | 7038 | server\services\chat\context.js |
| b5609fec764139ae | 4021 | server\services\chat\prompts.js |
| 79fa9339b6ab4771 | 6486 | server\services\chat\retrieval.js |
| 2f388f265ff57423 | 24765 | server\services\downloader.js |
| 4b77222482cbafa4 | 13620 | server\services\extractor.js |
| a5e14f7b96204af6 | 14030 | server\services\fts.js |
| f2baebd907863dc1 | 11931 | server\services\importer.js |
| b4130b58a83e6615 | 18011 | server\services\llm\client.js |
| 9ae41b87d8b1e060 | 20511 | server\services\pdf\buildPages.js |
| 7316b2a97ac2326f | 4418 | server\services\pdf\meta.js |
| 1eb3a44e0920e536 | 812 | server\services\resolvers\arxiv.js |
| 074651a315f61587 | 1261 | server\services\resolvers\doi.js |
| 1a5efcb4737fc307 | 1191 | server\services\resolvers\index.js |
| d91477fe1c4bfa78 | 821 | server\services\resolvers\link.js |
| 8b2117ea924b96de | 922 | server\services\resolvers\manual.js |
| b423bb3f30a7505b | 7332 | server\services\segment.js |
| bcc4064bb782fc4c | 17344 | server\services\storage.js |
| 9f064062b579d26d | 1592 | server\services\translate\cacheKey.js |
| 7f297240f916e39f | 1413 | server\services\translate\engines\claude.js |
| 7520411d8fe35d4a | 1519 | server\services\translate\engines\gemini.js |
| 8882bdb4066c13f6 | 2887 | server\services\translate\engines\mock.js |
| 80d2555cd4728254 | 1838 | server\services\translate\engines\openaiCompatible.js |
| b3798d8e54bfc4cc | 5310 | server\services\translate\engines\registry.js |
| e4f5c5783be6828e | 2354 | server\services\translate\engines\shared.js |
| 05c17b00c033e7a0 | 1201 | server\services\translate\engines\types.js |
| 82263ed664947ee1 | 29225 | server\services\translate\pipeline.js |
| 37b1a6894f3e5fe7 | 3293 | server\services\translate\prompts.js |
| e9046b0c5c4fbdcf | 3063 | server\test\batches.test.js |
| dfe4f31e5b81ef7b | 4638 | server\test\buildPages.test.js |
| 64d5c3a3317c2f81 | 2360 | server\test\cacheKey.test.js |
| 05ff43e253de4efe | 4188 | server\test\chat-summary.test.js |
| 8296ecccb4d0cb21 | 3983 | server\test\citation.test.js |
| 14304a7ce926f154 | 4785 | server\test\context.test.js |
| 8db667904c0c2caf | 2704 | server\test\csv.test.js |
| 1cf75fa0612ce75f | 4806 | server\test\downloader.test.js |
| 5867db38d13332d8 | 6663 | server\test\dual-index.test.js |
| b79093e1d13a8ba3 | 4732 | server\test\fts.test.js |
| c3fd571680a9c2ca | 2270 | server\test\path-scope.test.js |
| 04fa2806936b1771 | 2972 | server\test\pdf-verify.test.js |
| 226df6ff1f410370 | 1816 | server\test\storage-name.test.js |
| 1a81ca0a77e46d32 | 3843 | server\test\upload-safety.test.js |
| 979531067532fa82 | 3527 | userscript\README.md |
| f73f1198f782c308 | 12329 | userscript\lit-uploader.user.js |
| 7e53915540fa37c7 | 2597 | web\assets\api.js |
| 3ff13afcf66ec6f5 | 5823 | web\assets\app.css |
| afcaa079ecbbe469 | 11306 | web\assets\chat.js |
| 6c7ca8e1faa7d632 | 9182 | web\assets\list.js |
| 7409e3b4f278113f | 4217 | web\assets\reader.css |
| aa5857ab7155dd4d | 10480 | web\assets\reader.js |
| 597694dbc3ce3865 | 6589 | web\assets\settings.js |
| f00f5276c7705e19 | 4087 | web\assets\translate.js |
| 8ac2a9edf8a5a69f | 2971 | web\assets\ui.js |
| bccc24ea711db8e4 | 523774 | web\assets\vendor\pdfjs\pdf.min.mjs |
| 145d2dd3ab0c8615 | 1321307 | web\assets\vendor\pdfjs\pdf.worker.min.mjs |
| f799dca1c729df37 | 5773 | web\assets\viewer.js |
| 30cf218fa98e2f84 | 11589 | web\assets\work.js |
| d36e2ae5247c63ae | 2821 | web\index.html |
| 09f777eca965fcf2 | 3280 | web\reader.html |
| 6309b5757b6c2905 | 4086 | web\settings.html |
| 0c6219bf3e8381ea | 3542 | web\work.html |

> **v6 变更（2026-11-16，论文库：引用式论文分组 + 写作用备注）**：以下 19 个文件的哈希**取代 §2 及 v3/v4/v5 节中同名行的旧值**（本节优先）。
> 需求：文献库是全量库存（9 个库、3629 条），写论文只需要 3–5 篇核心文献；论文库与文献库必须分开，且同一文献的 PDF 只能有一份。
> 机制：**论文库不复制题录、不复制 PDF**——`paper_items` 只存 `work_id` 引用 + 写作用备注，PDF/译文/阅读进度全部来自文献库那一条 `works`（`storage/pdfs/<no>__<slug>.pdf`）。同一篇挂进两个分组时 `works`、`assets` 各仍 1 行，删引用/删分组都不碰实体。
> schema **v12**（迁移已在真实库执行，自动备份 `data/backup/app-20261116-v11-111500.db`）：新增 `paper_projects`（id,key UNIQUE,title,direction,purpose,status,sort_no,note,created_at,updated_at）与 `paper_items`（id,project_id,work_id,role,state,role_note,reuse,gap,read_status,priority,created_at,updated_at，`UNIQUE(project_id,work_id)`、FK 均 ON DELETE CASCADE）+ 索引 `idx_paper_items_project`、`idx_paper_items_work`、`idx_paper_projects_sort`。`PAPER_DDL` 常量同时存在于 `schema.sql` 与 `migrate.js`（逐字一致），`TARGET_VERSION` 11→12，新增 `schemaNeedsV12()` 与 `repairV12` 补跑分支。
> 后端：新增 `services/papers.js`（`PAPER_ROLES` core/method/baseline/context = 按写作角色分节；`ITEM_STATES` candidate/picked/dropped；`READ_STATES` unread/skimming/read/extracted；`listProjects/getProject/createProject/patchProject/deleteProject/addItem/patchItem/deleteItem/papersOverview`；`counts.total` 不含 dropped）；新增 `routes/papers.js`（`GET /api/papers/taxonomy|overview|projects`、`POST /api/papers/projects`、`GET|PATCH|DELETE /api/papers/projects/:key`、`POST /api/papers/projects/:key/items`、`PATCH|DELETE /api/papers/items/:id`）；`app.js` 挂载 `papersRoutes()`。
> 前端：新增 `web/papers.html` + `assets/papers.js` + `assets/papers.css`（左侧分组列表 / 按写作角色分四节 / 搜索库内任意文献一键引用 / 写作用三件套「承担作用·可复用点·与本文差异(创新点)」/ 圈定状态与阅读状态徽章 / 读 PDF 直接跳 `reader.html?no=`）；`api.js` 增 `api.del`；index/work/reader/settings 四个页面的导航加「论文库」入口。
> 种子：`server/cli/seed-papers.js`（`--mode=dry-run|merge`，幂等）已写入 5 个分组 32 条候选——`d1-wf` 工作流优化 8 条、`d2-edge` 轻量化与边缘部署 7 条、`d3-sp` 信号处理 6 条、`d4-ring` 导电滚动式接触环 6 条、`fusion` 四方向融合 5 条（同一篇论文的 4 个创新点）。`package.json` 加 `papers:seed` / `papers:seed:apply`。
> **修复（测试安全，重要）**：`node --test` 无参数发现会匹配 `data/_tmp/extract-test.mjs`，该脚本以 `AGENTLIT_DB || 'data/app.db'` 打开**真实库**并执行迁移 + 对真实 asset 抽取/翻译，导致跑测试污染生产数据；已改名 `data/_tmp/extract-probe.mjs` 使其不再被匹配。`server/test/attachments-multimodal.test.js` 原本硬编码 `openDb('data/app.db')`，改为 `mkdtemp` 临时库（`AGENTLIT_DB`/`AGENTLIT_DOWNLOAD_DIR` + `ensureDirs` + `migrate` + 自带一条 works 夹具）。
> 验证：`node --test` 全绿 **419/419**，且跑完真实库字节级不变；v11→v12 迁移后 works 3629 / assets 38 / segments 10544 / translations 8161 / chats 135 / messages 184 全部不变；`GET /api/papers/overview` → 5 组 32 条引用、27 篇不同文献、24 条有 PDF、5 篇跨组共享；API 冒烟（建引用 #33 → 删除 → 计数回到 7）通过。
>
> | sha256[:16] | bytes | file |
> |---|---|---|
> | c348d371b6889ad3 | 25367 | server\schema.sql |
> | 19de13128ca02857 | 29499 | server\migrate.js |
> | 0184210c7f9458a3 | 4005 | server\app.js |
> | 272e6d4ee34f8609 | 19402 | server\services\papers.js（新增） |
> | bc9d28fd1f518d90 | 4270 | server\routes\papers.js（新增） |
> | 8b6d65ee2dd81c1d | 19089 | server\cli\seed-papers.js（新增） |
> | e6ea2c2cffd9edcb | 12778 | server\test\papers.test.js（新增） |
> | 5e141724392e631f | 5501 | server\test\chat-core-migration.test.js |
> | bcfa40ac7878faff | 25287 | server\test\importer-multilib.test.js |
> | d8a116ba1d486344 | 7401 | server\test\attachments-multimodal.test.js |
> | 09056c4aea32b7ab | 6651 | web\papers.html（新增） |
> | 8d7bd4ce490fb327 | 18730 | web\assets\papers.js（新增） |
> | 47da37a959c4ba16 | 8466 | web\assets\papers.css（新增） |
> | faa5a164d2039965 | 2730 | web\assets\api.js |
> | 20b788bfcb12af76 | 8306 | web\index.html |
> | 96a267b962978c1e | 5381 | web\work.html |
> | 30ec34343b1b24d7 | 12386 | web\reader.html |
> | 20842c4c8e1df6be | 9538 | web\settings.html |
> | feea43ecddde4a50 | 1579 | package.json |

> **v8 变更（2026-11-17，研究中心改为「1 基座 + 3 拼接件 + 20 篇学习清单」+ 研究步骤板）**：以下 14 个文件的哈希**取代 §2 及 v3–v7 节中同名行的旧值**（本节优先）。
> 需求：研究中心不该只是「一组文献」，而要能说明**围绕哪 1 篇基座论文做创新**——基座尽可能 2023 后、越新越好，拼接件优先 2025 后；其余文献拆成「学习清单（必读 5 + 延伸 15）」。同时中心必须能让 agent **直接维护「做到哪一步」**，页面可见。
> 机制：`paper_items.role` 的语义换成 `core` 基座论文（1 篇）/ `method` 拼接件（N 篇）/ `baseline` 学习清单·必读（5 篇）/ `context` 学习清单·延伸（15 篇）。**role 键沿用旧四值**，因为 `paper_items.role` 有 `CHECK (role IN ('core','method','baseline','context'))`，改 CHECK 要重建表并牵动 `paper_claim_links` 外键；改语义不改键，`ROLE_ORDER_SQL` 天然按这四节排。
> schema **v14**（真实库已迁移，自动备份 `data/backup/app-20261117-v13.db`）：新增 `paper_steps`（`project_id` FK ON DELETE CASCADE、`seq`、`title`、`detail`、`output`、`status` CHECK(todo/doing/done/blocked)、`note`、`started_at`、`done_at`、`created_at`、`updated_at`）+ 索引 `idx_paper_steps_project(project_id,seq)`。`PAPER_STEPS_DDL` 在 `schema.sql` 与 `migrate.js` 逐字一致；`TARGET_VERSION` 13→14，新增 `schemaNeedsV14()` 与 `repairV14` 补跑分支。
> 后端：`services/papers.js` 增 `STEP_STATUSES`、`paperTaxonomy().stepStatuses`、`stepStatsOf()`（total/done/doing/blocked/todo/progress/current，`current` 优先 doing）、`listSteps/listStepsById/createStep/patchStep/deleteStep`（进 doing 补 `started_at`、进 done 补 `done_at` 且补 `started_at`、退回 todo/blocked 清 `done_at`）；`getProject()` 返回增加 `steps` 与 `stepStats`；`centersOverview()` 每卡带 `stepStats`，`lastActivityAt` 纳入 `paper_steps.updated_at`，`total` 增加 `steps`/`stepsDone`。`routes/papers.js` 增 `GET|POST /api/papers/projects/:key/steps`、`PATCH|DELETE /api/papers/steps/:id`。
> 种子：`server/cli/seed-papers.js` 重写为「每中心 24 条 = 基座 1 + 拼接件 3 + 必读 5 + 延伸 15 + 8 步」，并改成 **upsert**——已存在条目按计划改角色/文案（不报冲突）、计划外旧条目标 `dropped`（可恢复）、步骤按 `(分组, seq)` 幂等更新；`applyCenter()` 额外补空着的中心论文（`centerPaperNo` = 该中心的基座）。真库执行结果：新建条目 87、改角色 33、标排除 2、步骤新建 40、主张仍 3 条 7 链接；purpose/
ote 由种子同步成新口径，第二次运行 0 改动（幂等）。
> 前端：`web/papers.html` 增「研究步骤」区（`#stepsWrap`/`#stepProgress`/`#newStep`/`#steps`）与步骤模态 `#stepModal`（序号、状态、标题、具体做法、产出物、备注）；`web/assets/papers.js` 增 `renderSteps/stepRow/cycleStepStatus/openStepModal/closeStepModal/saveStep/removeStep`（点圆点 = 未开始→进行中→已完成），`itemRow` 角色徽章直接用 taxonomy 的新标签；`web/assets/papers.css` 增 `.step-*` 全套样式（当前步左侧 accent 竖条、完成步淡绿底 + 标题划线、blocked 红底）；`web/assets/research.js` 卡片增 `stepLine()` 分段进度条与「步骤 0/8 · 当前：读透基座」，`research.css` 增 `.rc-steps/.rc-bar-steps/.rc-bar-run/.rc-bar-err/.rc-steps-label`。
> 修复：`papers.test.js` 的角色标签断言改为新四节；索引断言补 `idx_paper_steps_project`；三个测试的 `TARGET_VERSION` 13→14。
> 验证：`npm test` **441 pass / 0 fail**（7.0s）；API 冒烟（建临时组→建两步→PATCH doing 得 `startedAt`→`stepStats{total:2,done:0,doing:1,current:'冒烟第一步'}`→删组回到 5 个中心）；headless Chrome 截图确认 `papers.html?p=d1-wf` 显示「24 篇 / 研究步骤 · 0/8 / 8 步卡片」、`research.html` 显示「5 中心 / 5 已设锚点 / 0/40 步骤 / 3 主张」。
>
> | sha256[:16] | bytes | file |
> |---|---|---|
> | 5237a8564b263497 | 32192 | server\schema.sql |
> | 14ecd58e71061ec8 | 36121 | server\migrate.js |
> | 3fed54f0b46786b2 | 43930 | server\services\papers.js |
> | b0a14f96521d17e8 | 7674 | server\routes\papers.js |
> | 5c1671c76253771f | 42746 | server\cli\seed-papers.js |
> | 2717f6c13894736b | 13219 | server\test\papers.test.js |
> | 511690da35165372 | 9841 | server\test\papers-center.test.js |
> | 8a08c41b6158a87e | 7838 | server\test\papers-steps.test.js（新增） |
> | d2ac8fe19f8998ca | 5501 | server\test\chat-core-migration.test.js |
> | 3945d508e115d969 | 13935 | web\papers.html |
> | 558855947727abd1 | 36721 | web\assets\papers.js |
> | 19ce642c8d5081e4 | 15131 | web\assets\papers.css |
> | 2c80d3ac8dce1b32 | 6681 | web\assets\research.js |
> | 0ee7e10d4c4de6c7 | 3386 | web\assets\research.css |
> **v7 变更（2026-11-16，研究中心：分组挂锚点 + 研究主张）**：以下 18 个文件的哈希**取代 §2 及 v3/v4/v5/v6 节中同名行的旧值**（本节优先）。
> 需求：论文库的分组只有「标题 + 一组文献」，不够用；每个研究方向都要有**一个研究中心的中心基础**——一套在跑的系统，或一篇中心论文，或两者，之后其余研究都按这个模式建，并且文献要能与研究文档、实验、阅读进度联动。
> 机制：分组升级为「研究中心」= 锚点（`center_system_path` / `center_system_label` / `center_paper_work_id`）+ 仓库（`repo_path`）+ 研究文档（`docs` JSON）+ **研究主张表** `paper_claims`（一条主张 = 论文里的一个创新点/论断，带 `status` planned/exploring/supported/refuted/dropped、`method` 怎么验、`evidence` 已有证据、`exp_refs` 实验编号、`doc_ref` 文档路径）与 **主张-文献链接** `paper_claim_links`（relation = evidence/contrast/method/background）。中心论文仍只是 `works.id` 引用，不复制题录；链接只建立关系，不改文献库。
> schema **v13**（真实库已迁移，自动备份 `data/backup/app-20261116-v12.db`）：`paper_projects` ALTER 追加 5 列；新增 `paper_claims`、`paper_claim_links`（`UNIQUE(claim_id,item_id)`，FK 均 ON DELETE CASCADE）；索引 `idx_paper_claims_project`、`idx_paper_claim_links_claim`、`idx_paper_claim_links_item`。`PAPER_CENTER_DDL` 同时存在于 `schema.sql` 与 `migrate.js`（逐字一致），`TARGET_VERSION` 12→13，新增 `schemaNeedsV13()` 与 `repairV13` 补跑分支。
> 后端：`services/papers.js` 增 `CLAIM_STATUSES`、`CLAIM_RELATIONS`、`PROJECT_SELECT`（LEFT JOIN 中心论文）、`listClaims/getProject(含 claims)/createClaim/patchClaim/deleteClaim/linkClaim/unlinkClaim`、`centersOverview()`（总览计数：centers/withAnchor/claims/supported/docs）；`mapItem` 的 `work` 投影增加 `lastReadAt/translatedPages/segmentCount`（阅读进度与翻译联动，只读）。`routes/papers.js` 增 `GET /api/papers/centers`、`GET|POST /api/papers/projects/:key/claims`、`PATCH|DELETE /api/papers/claims/:id`、`POST /api/papers/claims/:id/links`、`DELETE /api/papers/claims/:id/links/:itemId`。
> 前端：新增 `web/research.html` + `assets/research.js` + `assets/research.css`（**研究中心总览**：每个中心一卡，含锚点、主张进度条、文献数/待圈定/主张已支撑/文档数、最近活动，点击进 `papers.html?p=<key>`）；`papers.html` 增锚点区 `#centerBox`（系统基座 / 中心论文 / 仓库 / 研究文档）与主张区 `#claimsWrap`（状态徽章 + 展开 + 关联文献 chips + 编辑/删除），分组模态增锚点字段组（`projSystemPath`/`projSystemLabel`/`projCenterPaper`/`projRepo`/`projDocs`「名称 | 路径 | 备注」每行一条）；`papers.css` 增 `.center-*`/`.claim-*`/`.paper-fieldset`；index/work/reader/settings 导航加「研究中心」。
> 种子：`seed-papers.js` 增 `center`/`repoPath`/`docs`/`claims` 字段与 `projectInput()`/`applyCenter()`（**只补空字段，不覆盖用户已改**）；主张按 title 幂等，链接按 (claim,item) 幂等。已写入 `d1-wf`：锚点 `D:\智能排故Agent开发`（智能排故 Agent（PHM 工作流内核））、仓库 `…\magent-main`、3 份研究文档（v3 方向 / v2 研发执行方案 / 工作流机制详解）、3 条主张（C1 节点成功率不是质量代理 / C2 保真必须保序且就近施加 / C3 重叠集中在前缀，学分应锚定）与 7 条主张-文献链接。
> **修的两处前端 bug**：①`.toolbar-secondary` 在 `app.css` 里是**容器**类（`width:100%` + 上边框），被误用在 6 个按钮上 → `#newClaim` 撑满整行、h2 被挤成竖排；已全部去掉该类。②`papers.css` 的 `.paper-toolbar{position:relative}` 覆盖了 `.toolbar` 的 `position:sticky` 但没覆盖 `top:var(--topbar-h)`，导致工具条相对下移 50px、压住「研究主张」标题；改为只留 `flex-wrap:wrap`。
> 验证：`npm test` **431/431**；真实库 v13、works 3629 / assets 38 不变、paper_items 35、paper_claims 3、paper_claim_links 7；`GET /api/papers/centers` → `{"centers":5,"withAnchor":1,"claims":3,"supported":0,"docs":3}`；headless Chrome 验证两页（research 页 5 张卡、papers 页锚点区与 3 条主张正常排版）。
>
> | sha256[:16] | bytes | file |
> |---|---|---|
> | c90b2dc491613b2a | 30209 | server\schema.sql |
> | 965674b7423fd4fb | 34000 | server\migrate.js |
> | 2621f2419f1fb2a6 | 36527 | server\services\papers.js |
> | a7d2ea416ca5ac4b | 6589 | server\routes\papers.js |
> | 4476f4f490b69ae3 | 27434 | server\cli\seed-papers.js |
> | 4eaa8091760d6dd2 | 9841 | server\test\papers-center.test.js（新增） |
> | f8ac41db87d6df55 | 12963 | server\test\papers.test.js |
> | 54a1039c772a4a42 | 5501 | server\test\chat-core-migration.test.js |
> | d21f249ea030b304 | 11527 | web\papers.html |
> | 90f055bbcd172e08 | 31240 | web\assets\papers.js |
> | 86fe37330fdc4770 | 12639 | web\assets\papers.css |
> | bbeef36c6f92afe5 | 1655 | web\research.html（新增） |
> | 50c7b2f660a57972 | 5271 | web\assets\research.js（新增） |
> | 2e3b0e7dac14fc54 | 2959 | web\assets\research.css（新增） |
> | a5cf2c3d9107abfd | 8370 | web\index.html |
> | f3172f6412a56a0e | 9602 | web\settings.html |
> | b426ebd36123f39e | 5431 | web\work.html |
> | b3676de25b5cf265 | 12436 | web\reader.html |

## 3. 已知的半成品 / 未完成项 已知的半成品 / 未完成项

- 真实 LLM 引擎（DeepSeek/Gemini/Claude）**零真实调用**：无 key，流式解析与 usage 记账只有代码，没有执行证据。
-  只有 5 条（id 1–5）：本项目至今只发起过 5 次下载（2 次成功、2 次 needs_manual、1 次 force 重下），不是被清库。
- mock 译文是「固定词表替换」的伪中文，仅用于验证跨语言检索链路，**不代表翻译质量**。
