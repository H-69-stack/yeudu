# 04-test 对话工具验收脚本

这些脚本只用于本地验收，不进入生产启动路径，不新增 npm 依赖。

## 1. 本地 LLM stub

```powershell
node 04-test/llm-stub.mjs
# 默认 http://127.0.0.1:18080/v1
```

场景可用消息前缀覆盖：`[scenario:todo]`、`[scenario:subagent]`、`[scenario:workflow]`、`[scenario:session_search]`、`[scenario:multitool]`。

## 2. 隔离测试服务

```powershell
# 先确保 04-test/tmp 可写；脚本会用 VACUUM INTO 复制 03-code/data/app.db
$env:TEST_PORT='17317'
node 04-test/start-test-server.mjs
```

- 不碰 7317 实际服务；临时库在 `04-test/tmp/app-test.db`。
- 自动建 2 个 `[stub-test]` 会话，供 session_search 命中。
- `AGENTLIT_LLM_BASE_URL` 默认指向 stub。

## 3. E2E

```powershell
node 04-test/e2e-chat-tools-v2.mjs
```

覆盖 todo / subagent / workflow / session_search / multitool 的 SSE 事件与历史回放。

## 4. DB 检查

```powershell
node 04-test/check-db.mjs 04-test/tmp/app-test.db
node 04-test/check-db.mjs 03-code/data/app.db
```

检查 `user_version=6`、`messages_fts` 存在且行数等于非空 messages。
