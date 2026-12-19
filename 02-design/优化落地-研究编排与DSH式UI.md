# 优化落地：研究编排三件套 + 长会话记忆 + DSH 式对话 UI

日期：2026-11-04
状态：已落地并验收（2026-11-04）

## 0. 目标与边界

把 03-code 现有 tools 引擎从「3 个 lit_* 工具」升级为接近 DSH 的研究型对话 agent：

1. `subagent`：父 agent 可委派独立上下文的子研究任务，只回收最终结果。
2. `todo_write`：跨轮任务清单，模型可整表替换，UI 显示完成度与 diff。
3. `skill`：按需加载本地技能说明（catalog 常驻、正文懒加载）。
4. `workflow`：模型写 JS 脚本，用 `agent/pipeline/parallel/phase/log` 编排多个子代理。
5. `compaction`：用模型把早前对话压成结构化摘要，替代「每条 40 字」的确定性摘要。
6. `session_search`：跨会话检索历史对话，返回每个会话最强匹配消息与片段。
7. UI：对话抽屉向 DSH 靠拢——todo 清单、子代理行、workflow 阶段卡、skill/session_search 卡片、压缩提示。

硬约束：

- 继续 Node 22 单进程、零构建、零新增 npm 依赖；只在 `03-code/` 内改，不修改 `deepseek-harness-master/`。
- 不新增权限确认、不新增 token 成本闸；但保留必要的运行时限/脚本长度/子代理数量上限，防止卡死。
- 引用仍由服务端程序装配、查 `segments` 真行；工具结果不能回传图片（沿用现有 attachment 注入路径）。
- `lit_update_note`、`lit_page_image` 仍默认关闭；写工具不因本次改造默认打开。
- 旧 legacy 引擎与 `chat-summary.test.js` 的确定性摘要行为保留；模型压缩只用于 tools 引擎，legacy 不受影响。

## 1. 设计原则

- **注册即 schema**：工具描述只有一份，由 `defineTool` 生成 OpenAI function schema。
- **execute / render 分离**：`execute` 返回规范 JSON；模型可见文本由 `render` 生成；UI 需要的结构化数据放 `value.ui`，不混进模型文本。
- **事件驱动 UI**：长任务（subagent/workflow）通过 `toolCtx.emit(event, payload)` 实时推 SSE；最终结果同时进 `tool_result.details`，刷新后可回放。
- **持久化最小化**：不新增 `chat_events` 表；卡片详情写进 `messages.tool_calls[].details`（JSON，单条上限 16KB），刷新后从历史消息重建。
- **同步子代理**：03-code 单进程，`subagent` 工具内部同步跑子循环，完成后把结果作为 tool 消息回给父 agent；不做 DSH 的异步 activation。UI 用「运行中/完成」卡片表达。
- **单层委派**：子代理的工具集不含 `subagent`/`workflow`，避免递归。

## 2. 数据层：schema v6

`03-code/server/schema.sql` 与 `03-code/server/migrate.js` 同步升到 `TARGET_VERSION=6`、`PRAGMA user_version=6`。

新增唯一对象：

```sql
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  text_index,
  content UNINDEXED,
  tokenize = 'unicode61 remove_diacritics 2'
);
```

- `rowid = messages.id`；`text_index = toFtsText(content)`（复用 `03-code/server/services/fts.js:40` 的 CJK 2-gram）。
- 索引写入：`insertUserMessage` / `insertAssistantMessage` 落库后调用 `indexMessage(id, content)`。
- 删除：`deleteChat` 先 `DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM messages WHERE chat_id=?)`，再删 chat。
- 迁移 v6：建表 + 回填 `messages.content <> ''` 的行；回填后断言 `messages_fts` 行数等于非空消息数。
- 新库由 `schema.sql` 直接建表；老库由 `migrate.js` 备份后建表回填。

不新增其他表；`chats.summary` / `summary_upto` 继续作为模型摘要与水位。

## 3. 新增文件与所有权

### Core（子代理 A）

- `03-code/server/services/chat/message-index.js`
  - `indexMessage(id, content)`, `deleteMessageIndex(id)`, `deleteChatMessageIndex(chatId)`, `rebuildMessageIndex()`。
- `03-code/server/services/chat/compaction.js`
  - `estimateChars(messages)`, `selectCompactable(messages,{keepTurns,summaryUpto})`,
    `buildCompactionPrompt({previousSummary,transcript})`,
    `summarizeWithModel({provider,model,previousSummary,transcript,signal,chatFn,maxTokens})`,
    `maybeCompact({chatId,provider,model,signal,force,chatFn})`。
- `03-code/server/services/chat/skills.js`
  - `listSkills()`, `getSkill(name)`, `buildSkillCatalog()`, `skillSection(skills)`, `SKILLS_DIR`。
- `03-code/server/services/chat/todo-store.js`
  - `normalizeTodos(input,{allowParallel,maxItems})`, `readTodo(chatId)`, `writeTodo(chatId,todos)`。
- `03-code/server/services/chat/subagent.js`
  - `runSubagent({description,prompt,preset,ctx,signal,onEvent,deps})`；`SUBAGENT_PRESETS`。
- `03-code/server/services/chat/workflow.js`
  - `runWorkflow({script,meta,args,ctx,signal,onEvent,deps})`；`validateWorkflowMeta`；`createWorkflowSandbox`。
- `03-code/server/services/chat/session-search.js`
  - `searchSessions({query,scope,chatId,workNo,limit,includeArchived})`；
    `formatSessionSearch(value)`；`makeSnippet(content,query)`。

### Research tools（子代理 B）

- `03-code/server/services/chat/tools/todo-write.js`
- `03-code/server/services/chat/tools/skill.js`
- `03-code/server/services/chat/tools/subagent.js`
- `03-code/server/services/chat/tools/workflow.js`
- `03-code/server/services/chat/tools/session-search.js`
- `03-code/skills/{literature-review,paper-deep-read,citation-audit}/SKILL.md`
- 只改 `03-code/server/services/chat/tools/index.js` 的注册表（新增 import 与 ALL_TOOLS 项）；不改 core 文件。

### Frontend（子代理 C）

- `03-code/web/assets/chat-cards.js`（新）
- `03-code/web/assets/chat.js`（改）
- `03-code/web/assets/reader.css`（改）
- `03-code/web/reader.html`（改，加 todo 栏）
- `03-code/server/test/ui-chat-cards.test.js`（静态/纯函数测试，不引新依赖）

### 集成（主代理）

- `03-code/server/config.js`、`03-code/config.local.json`
- `03-code/server/services/chat/{session,pipeline,agent,prompts,persona/lit-research}.js`
- `03-code/server/{schema.sql,migrate.js}`
- 全部测试与验收、重启 7317、最终报告。

## 4. 工具契约

所有工具名与 DSH 一致：`todo_write`、`skill`、`subagent`、`workflow`、`session_search`。

### 4.1 todo_write

参数：

```json
{
  "todos": [
    {"content": "读 4.13 的 method", "status": "in_progress"},
    {"content": "对比 4.14", "status": "pending"}
  ]
}
```

- 整表替换；`content` 去空格后非空且唯一；`status` ∈ `pending|in_progress|completed`。
- 默认最多一个 `in_progress`；`chat.todo.allowParallel=true` 才允许多个。
- `execute` 返回 `{todos,counts,previous,diff}`；`diff={added,updated,removed,moved}`，供 UI 显示变更。
- `render`：`Updated todo list: N pending, N in progress, N completed`。
- `value.ui = {kind:'todo', todos, counts, previous, diff}`。
- 实时事件：`ctx.emit('todo', {todos,counts,diff})`。
- 历史回放：`tool_calls[].details` 保存同一 `ui`。

### 4.2 skill

参数：`{ "name": "literature-review" }`。

- 工具只做校验 + 取正文；catalog 由 core 在 system 中注入：
  `## 可用技能` + 每行 `- name: description`；只含 name/description，不塞正文。
- 返回 `{name,description,content}`；`render` 包成：
  `<skill_content name="...">\n...\n</skill_content>`。
- `value.ui={kind:'skill',name,description,chars}`。
- 用户可在消息首行写 `/skill-name` 显式触发；pipeline 识别后把 skill 正文追加到本轮 user 消息，并 emit `skill` 事件（可选，但要在实现中做）。

### 4.3 subagent

参数：

```json
{
  "description": "读 4.13 方法",
  "prompt": "只读 4.13 的 method 与 experiment，提取 3 条可核验结论，带 [p#] 锚点。",
  "preset": "researcher"
}
```

- `description` 3–5 词，用于 UI 标题；`prompt` 必填；`preset` ∈ `researcher|critic|summarizer`，默认 `researcher`。
- 子代理独立消息列表：system（子代理 persona + 文献元数据）+ user prompt；工具只含 `lit_search`、`lit_read`、`lit_translation`、`session_search`（若启用）；`maxRounds=3`、`maxToolCalls=4`、`maxTokens=1400`、总超时 180s。
- 子代理不注册 `subagent`/`workflow`/`todo_write`/写工具，禁止递归。
- 返回 `{text,usage,toolCalls,ms,preset}`；父工具 `render` 输出：
  `[subagent: <description>] <status> · <ms>ms · <n> tool calls\n<text>`。
- `value.ui={kind:'subagent',id,description,preset,prompt,status,ok,ms,usage,toolCalls,text,error}`。
- 实时事件：
  - `subagent {phase:'start', id, description, preset, prompt}`
  - `subagent {phase:'tool', id, name, args, ok, ms}`
  - `subagent {phase:'end', id, ok, ms, usage, toolCalls, text, error}`
- 子代理失败：工具 `execute` 抛错 → 父循环把它作为 tool 错误消息；UI 卡片 fail。

### 4.4 workflow

参数：

```json
{
  "script": "const a = await agent('读 4.13，列出 3 条结论'); return a;",
  "meta": {"name": "compare-4-13", "description": "对比两篇方法", "phases": [{"title": "读原文"}, {"title": "对比"}]},
  "args": {}
}
```

- 脚本在 `node:vm` 中执行；`vm.createContext(sandbox,{codeGeneration:{strings:false,wasm:false}})`；包装成 `(async()=>{ ...script... })()`。
- 可用 hooks：
  - `await agent(prompt, opts?)`：跑一个子代理，返回最终文本；`opts.schema` 存在时校验 JSON，失败返回 `null`。
  - `pipeline(items, ...stages)`：逐项跑 stages，阶段入参 `(prev,item,index)`；某项抛错该 item 变 `null`，不拖垮整体。
  - `parallel(thunks)`：`Promise.all`，单个抛错变 `null`。
  - `phase(title)`：记录当前阶段并 emit。
  - `log(message)`：记录日志并 emit。
  - `args`：调用参数对象。
- 沙箱不提供 `require/process/fetch/fs/setTimeout`；脚本长度 ≤20000 字符；`maxAgents=24`；总运行 ≤300s；超出抛 `E_WORKFLOW_LIMIT`。
- 返回 `{name,agentsStarted,value,stopReason,ms}`；`value` 必须可 JSON 序列化，超长截断为预览。
- `value.ui={kind:'workflow',id,name,description,status,ms,phases,agents,logs,stopReason,agentsStarted,valuePreview,error}`。
- 实时事件：
  - `workflow {phase:'run-start', id, name, description, phases:[title...]}`
  - `workflow {phase:'phase', id, title}`
  - `workflow {phase:'agent-start', id, agentId, description, prompt, phase}`
  - `workflow {phase:'agent-end', id, agentId, ok, ms, usage, preview, error}`
  - `workflow {phase:'log', id, message}`
  - `workflow {phase:'run-end', id, ok, ms, agentsStarted, stopReason, valuePreview, error}`
- 工具描述必须给模型一个最小示例（脚本 body，不是 JSON 字符串）。

### 4.5 session_search

参数：

```json
{"query": "之前讨论过的 KV cache 优化", "scope": "all", "limit": 8}
```

- `scope` ∈ `all|work|chat`；`all` 跨全部未归档会话；`work` 限当前文献；`chat` 限当前会话。
- `query` trim 后非空、≤200 字符；`limit` 1–20，默认 8。
- 用 `messages_fts MATCH buildMatchExpr(toFtsText(query))`，按 `bm25` 升序取候选，再按 `chat_id` 归并只留最强一条；FTS 失败降级 `LIKE`。
- 返回 `{query,scope,total,degraded,results:[{chatId,title,workNo,workTitle,messageId,role,createdAt,snippet,score}]}`。
- `render` 仿 DSH：
  `Session search results (N):` 每条 `1. Session <chatId> — <title>` / `Created:` / `Best match: message <id> | <role> | <time>` / `Snippet:`。
  无结果 `No prior session matches found.`。
- `value.ui={kind:'session_search',query,scope,total,degraded,results}`。
- UI 点击结果可切换到对应 chat（同 work 时直接切；跨 work 时给链接/提示）。

## 5. 核心模块 API（A 实现）

### compaction

- `maybeCompact` 在 `postMessageTools` 里、构建 messages 前调用；参数 `{chatId,provider,model,signal}`。
- 触发：`summary_upto` 之后、最近 `keepTurns*2` 条之前的历史字符数 ≥ `chat.compaction.triggerChars`（默认 24000）；或 `force=true`。
- 摘要提示固定八节：Primary Request and Intent / Key Technical Concepts / Files and Code / Errors and Fixes / Pending Jobs / Current Work / Next Step / Critical Context；保留精确锚点、文献编号、页码、错误串、数值。
- 调 `openaiChat`（非流式），`maxTokens=1200`、`temperature=0.2`、`timeoutMs=60000`；`finishReason==='length'` 视为失败。
- 成功：`UPDATE chats SET summary=?, summary_upto=?`；返回 `{compacted:true,summary,upto,chars,usage}`。
- 失败：`log.warn`，返回 `{compacted:false,error}`；不阻断本轮。若此前无摘要，可写确定性 digest 兜底（≤400 字），但不得覆盖已有模型摘要。
- `buildToolMessages` 接收 `summary`，用 `buildSummaryBlock(summary, maxChars)` 注入 system 末尾；tools persona 里加一段「若摘要有内容，把它当作已确认的对话事实」。

### skills

- 目录 `03-code/skills/<name>/SKILL.md`；frontmatter 只需 `name`、`description`，可选 `whenToUse`。
- `name` 必须匹配 `^[a-z0-9][a-z0-9-]{0,63}$`；`description` ≤500 字；正文 ≤20000 字。
- `listSkills()` 每次扫描目录（文件少，不做缓存）；解析失败跳过并 log。
- `buildSkillCatalog` 输出稳定排序（按 name）；`skillSection` 返回 `## 可用技能\n- name: description` + 一句「任务匹配时先调用 skill 读取完整说明」。

### todo-store

- `normalizeTodos` 返回 `{todos,counts}` 或抛 `AppError('E_BAD_REQUEST',...)`。
- `readTodo(chatId)` 从最近一条 `tool_calls` 里找 `name==='todo_write'` 的 `details`，没有返回 `[]`。
- `writeTodo` 不单独落表；持久化由 tool_calls 完成。

### subagent

- `runSubagent` 接受 `deps` 可注入 `runToolLoop/createRegistry/buildTools`，便于单测不调真实 LLM。
- 子代理 system 必须强调：只返回结论与证据，不返回过程；锚点原样保留；找不到就说找不到。
- 父工具 `render` 把子代理文本完整返回给父模型；父模型负责综合，不要二次改写锚点。

### workflow

- `runWorkflow` 接受 `deps.runAgent` 可注入，默认调 `runSubagent`。
- `phase(title)` 只允许 meta.phases 中声明的标题；未声明自动追加。
- `agent()` 的 `opts.schema` 用现有 `validateOutput` 的 JSON Schema 子集校验；失败返回 `null`，并记录 `agent-end` 失败。
- `value` 序列化失败时返回 `String(value)`；超过 20KB 的 `valuePreview` 截断。

### session-search

- `message-index.js` 与 `session-search.js` 分离，避免 `session.js` 循环依赖。
- `indexMessage` 永不抛；FTS 写失败只 log（检索降级 LIKE）。
- 搜索结果 snippet 从原文找 query 首次出现位置，左右各 60 字；找不到取前 160 字。

## 6. SSE 事件

保留现有：`meta`、`tool`、`tool_result`、`delta`、`image`、`citation`、`done`、`error`。

新增：

- `todo`：`{todos,counts,diff}`
- `skill`：`{name,description,chars}`
- `subagent`：见 4.3
- `workflow`：见 4.4
- `compaction`：`{compacted,chars,upto,model,error?}`

`tool_result` 增加 `details`（来自 `value.ui`，无则 null）。`messages.tool_calls[]` 增加 `details`，单条 JSON ≤16000 字符；超限时只存 `{kind,truncated:true}` 与摘要字段。

`meta` 增加：`summaryChars`、`skillCount`、`compacted`、`compaction`（可选）。

## 7. 配置

`03-code/server/config.js` 的 `chat` 默认值新增/调整：

```js
tools: ['lit_search','lit_read','lit_translation','todo_write','skill','session_search','subagent','workflow'],
timeoutMs: 300000,
compaction: { enabled:true, triggerChars:24000, keepTurns:4, maxSummaryChars:1600, maxTokens:1200, model:null },
todo: { enabled:true, allowParallel:false, maxItems:50 },
skill: { enabled:true, maxCatalogChars:4000, maxContentChars:20000 },
subagent: { enabled:true, maxRounds:3, maxToolCalls:4, maxTokens:1400, timeoutMs:180000 },
workflow: { enabled:true, maxAgents:24, maxRuntimeMs:300000, maxScriptChars:20000 },
sessionSearch: { enabled:true, limit:8, maxSnippetChars:240, includeArchived:false },
maxCallsPerSession: { todo_write:20, skill:8, session_search:8, subagent:4, workflow:2 }
```

`03-code/config.local.json` 同步把 `chat.tools` 改为上述 8 项、`chat.timeoutMs=300000`，保留现有 provider/model/key 与 translate/budget 配置。

## 8. UI（C 实现）

### 视觉基线

- 复用现有 CSS 变量：`--accent`、`--accent-soft`、`--ink/--ink2/--ink3`、`--muted`、`--line`、`--border`、`--panel`、`--radius`、`--ok/--run/--idle/--err`。
- DSH 式密度：卡片头 28–32px、正文 12px、行高 24px、状态点 6px、数字 `font-variant-numeric: tabular-nums`、圆角 8px、浅边框、hover 弱背景。
- 不重做整个阅读器；只增强对话抽屉。

### 结构

- `reader.html` 在 `chat-toolbar` 与 `chat-msgs` 之间加：
  `<div id="chatTodo" class="chat-todo" hidden></div>`。
- `chat.js` 新增：
  - `this.todoEl`；`renderTodoBar(todo)`；`updateTodoBar(details)`。
  - `this.liveCards = new Map()`（tool id → card updater）。
  - `this.workflowCards = new Map()`（workflow id → card）。
  - `this.subagentCards = new Map()`（subagent id → card）。
  - `handleTodo/handleSkill/handleSubagent/handleWorkflow/handleCompaction`。
  - `openChat(chatId)`：同 work 切换 `chatSelect` 并 `loadMessages`；跨 work 用 `toast` 提示。
- `chat-cards.js` 导出：
  - `todoCard(details)`, `subagentCard(details)`, `workflowCard(details)`,
    `skillCard(details)`, `sessionSearchCard(details,{onOpenChat})`,
    `genericToolCard(entry)`, `renderTodoSummary(details)`。
  - 每个卡片返回 `{el, update(patch)}`；`update` 合并状态，不重建整棵树（workflow/agent 行按 id 更新）。
- `appendMessage` 历史回放：按 `toolCalls[].details.kind` 分派；无 details 走 generic。
- 实时 `tool` 事件：按 name 预建占位卡；`tool_result.details` 到达后 `update`；同时处理 `todo/subagent/workflow/skill` 事件。
- `todo` 卡：标题行 `done/total completed · 当前进行项`；展开显示 checklist 与 diff（added/updated/removed/moved）；完成项弱化。
- `subagent` 卡：状态点 + description + `ms · tokens · N tools`；展开 prompt/结果/工具调用。
- `workflow` 卡：头 `workflow: name` + 状态 + `N agents · ms`；按 phase 分组；每行 agent 状态点、duration、tokens；展开 prompt/结果；日志折叠。
- `skill` 卡：一行「技能：name」+ description；点击展开正文预览（截断）。
- `session_search` 卡：结果列表，每行 title/work/snippet/time；点击切换 chat。
- `compaction`：消息流顶部细条「已压缩 N 条早前对话（摘要 X 字）」，可折叠。

### 历史与刷新

- `GET /api/chats/:id/messages` 已返回 `toolCalls`；C 只消费，不改后端。
- `todo` 栏加载时从最后一条 `toolCalls[].details.kind==='todo'` 重建；没有则隐藏。
- 断线/取消：保留已渲染卡片；不把 running 卡永久留在 running（`done/error` 时标 fail）。

## 9. 分工与文件所有权

### A（内核）

改/建：`message-index.js`、`compaction.js`、`skills.js`、`todo-store.js`、`subagent.js`、`workflow.js`、`session-search.js`、`session.js`、`pipeline.js`、`agent.js`、`prompts.js`、`persona/lit-research.js`、`schema.sql`、`migrate.js`、`config.js`、`config.local.json`。

禁止改：`web/**`、`tools/*.js`（B 所有）、`tools/index.js`（B 所有）、`skills/**`（B 所有）。

### B（研究能力）

改/建：`tools/todo-write.js`、`tools/skill.js`、`tools/subagent.js`、`tools/workflow.js`、`tools/session-search.js`、`tools/index.js`、`skills/**/SKILL.md`、`server/test/tool-*.test.js`。

禁止改：core 模块、`web/**`、`schema.sql`、`migrate.js`、`config.js`、`pipeline.js`。

B 对 A 的依赖接口以本文第 4/5 节为准；若接口未就绪，先写工具与单测，用动态 import + 明确错误提示，不要自行改 core。

### C（前端与验收）

改/建：`web/assets/chat-cards.js`、`web/assets/chat.js`、`web/assets/reader.css`、`web/reader.html`、`server/test/ui-chat-cards.test.js`。

禁止改：server 业务模块、schema、config。

C 按第 6/8 节的事件与 details 形状实现；可用假事件在浏览器控制台/静态测试验证。

## 10. 验收

1. `cd 03-code && npm test` 全绿（原 155 + 新增）。
2. `node --check` 所有新增/修改 JS。
3. 在临时 DB 上跑迁移：`user_version=6`，`messages_fts` 行数 = 非空消息数；备份文件存在。
4. 实际 DB 迁移 + 重启 7317；`GET /api/health` 200。
5. `describeEngine()`/UI 显示新工具。
6. 用本地 OpenAI stub（不花钱）跑通：
   - 模型先调 `todo_write`，再调 `lit_search`，最后回答；SSE 有 `todo`、`tool`、`tool_result`、`delta`、`done`。
   - 模型调 `subagent`；SSE 有 `subagent start/tool/end`；父回答包含子代理结论。
   - 模型调 `workflow`；SSE 有 `workflow run-start/agent-start/agent-end/run-end`；卡片渲染。
   - 模型调 `session_search`；返回跨会话结果；卡片可点。
   - 构造长会话触发 `compaction`；`chats.summary` 非空且 `summary_upto` 前进。
7. 浏览器手验：刷新后 todo/subagent/workflow 卡片仍在；todo 栏正确；无 JS 控制台错误。
8. 报告：改了哪些文件、测试数字、迁移结果、SSE 事件样例、已知限制。

## 11. 不做 / 风险

- 不做 DSH 的异步 subagent activation、跨进程 job、MCP、权限确认、token 成本闸。
- 不做 workflow 的持久 job 恢复；刷新后只保留已完成/已记录的卡片。
- `node:vm` 不是安全边界；只用于本地单用户、模型生成脚本，配合 codeGeneration 关闭与 API 白名单。
- 子代理同步执行会占用父轮次；长任务可能接近 180s，UI 必须显示运行中并可取消。
- 模型摘要可能失败/超时；失败不阻断本轮，保留旧摘要。
- 历史 `tool_calls` 因 details 增大；单条 16KB 上限，workflow 只存预览。

## 12. 落地验收（2026-11-04）

- 3 个子代理 A（内核）/B（研究工具）/C（前端与验收）全部完成；主代理集成后复跑。
- `03-code npm test`：269 tests / 269 pass / 0 fail（含 legacy `chat-summary.test.js` 6 项）。
- `04-test/e2e-chat-tools-v2.mjs`：20 passed / 0 failed（todo / subagent / workflow / session_search / multitool 的 SSE 与历史回放）。
- 实际库 `03-code/data/app.db`：`user_version=6`、`messages_fts` 可用；迁移前备份 `03-code/data/backup/app-20261104-v5-154827.db`。
- `GET http://127.0.0.1:7317/api/health`：200，works=424，dbPath 指向实际库。
- 新增工具：`todo_write`、`skill`、`subagent`、`workflow`、`session_search`；`config.local.json` 的 `chat.tools` 已列 8 项，`timeoutMs=300000`。
- 已知限制：浏览器人工视觉验收未做（接口/单测/静态断言已覆盖）；`node:vm` 不是安全边界；子代理同步执行，长 workflow 可能接近 300s；`MESSAGE_FTS_DDL` 在 `schema.sql` 与 `migrate.js` 各存一份，后续改 DDL 需同步。
