/**
 * 启动一个隔离的 03-code 测试实例（临时 DB + 本地 LLM stub），不碰 7317 实际服务。
 *
 * 用法：
 *   node 04-test/start-test-server.mjs
 *   环境变量：TEST_PORT=17317 TEST_DB=04-test/tmp/app-test.db
 *
 * 前置：先跑 node 04-test/backup-db.mjs 生成临时库；或让本脚本自动 VACUUM INTO。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_PORT = Number(process.env.TEST_PORT || 17317);
const TEST_DB = path.resolve(ROOT, process.env.TEST_DB || '04-test/tmp/app-test.db');
const SRC_DB = path.resolve(ROOT, '03-code/data/app.db');

process.env.AGENTLIT_LLM_API_KEY ||= 'stub-key';
process.env.AGENTLIT_LLM_BASE_URL ||= 'http://127.0.0.1:18080/v1';

fs.mkdirSync(path.dirname(TEST_DB), { recursive: true });

// 一致性复制：VACUUM INTO 会包含 WAL 中已提交的内容。
if (!fs.existsSync(TEST_DB) || process.env.TEST_DB_FRESH === '1') {
  const { DatabaseSync } = await import('node:sqlite');
  const src = new DatabaseSync(SRC_DB);
  src.exec(`VACUUM INTO '${TEST_DB.replace(/'/g, "''")}'`);
  src.close();
  console.log(`[test-server] copied DB -> ${TEST_DB}`);
}

const { loadConfig, ensureDirs, paths, config } = await import('../03-code/server/config.js');
loadConfig();
config.server.dbPath = TEST_DB;
config.server.port = TEST_PORT;

const { openDb, closeDb, all, get, run } = await import('../03-code/server/db.js');
const { migrate } = await import('../03-code/server/migrate.js');
const { initLogger } = await import('../03-code/server/logger.js');
const { createApp } = await import('../03-code/server/app.js');
const { applyDbSettings } = await import('../03-code/server/config.js');

openDb(TEST_DB);
const mig = migrate();
applyDbSettings(all);
ensureDirs();
initLogger({ logDir: paths.logDir, logLevel: 'warn' });

config.chat.engine = 'tools';
config.chat.provider = 'deepseek';
config.chat.model = 'deepseek-chat';
config.chat.tools = [
  'lit_search',
  'lit_read',
  'lit_translation',
  'todo_write',
  'skill',
  'session_search',
  'subagent',
  'workflow',
];
config.chat.timeoutMs = 300000;

// 确保有一个可用于对话的 work。
let work = get('SELECT id, no, title FROM works ORDER BY id LIMIT 1');
if (!work) {
  run(
    `INSERT INTO works (no, section_no, section, title, created_at, updated_at)
     VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))`,
    ['TEST-001', 0, '测试专题', '测试文献'],
  );
  work = get('SELECT id, no, title FROM works ORDER BY id DESC LIMIT 1');
}

// 清理上次测试会话，避免重复。
run('DELETE FROM chats WHERE title LIKE ?', ['[stub-test]%']);

function seedChat(title, messages) {
  const info = run(
    `INSERT INTO chats (work_id, title, provider, model, created_at, updated_at)
     VALUES (?, ?, 'deepseek', 'deepseek-chat', datetime('now'), datetime('now'))`,
    [work.id, title],
  );
  const chatId = Number(info.lastInsertRowid);
  for (const m of messages) {
    run(
      `INSERT INTO messages (chat_id, role, content, created_at) VALUES (?, ?, ?, datetime('now'))`,
      [chatId, m.role, m.content],
    );
  }
  return chatId;
}

const seedChats = [
  seedChat('[stub-test] KV cache 讨论', [
    { role: 'user', content: '之前我们讨论过 KV cache 的分块与 paged attention，结论是显存占用可控。' },
    { role: 'assistant', content: '是的，KV cache 分块 + paged attention 能降低碎片。锚点 [p12#3]。' },
  ]),
  seedChat('[stub-test] 4.13 方法', [
    { role: 'user', content: '4.13 的 method 用了什么？' },
    { role: 'assistant', content: '4.13 用 KV cache 分块；实验在 8 卡 A100 上跑。' },
  ]),
];
console.log(`[test-server] seeded chats: ${seedChats.join(', ')}`);

// 新索引若已实现，回填测试消息。
try {
  const idx = await import('../03-code/server/services/chat/message-index.js');
  if (typeof idx.rebuildMessageIndex === 'function') {
    const n = idx.rebuildMessageIndex();
    console.log(`[test-server] rebuilt message index: ${n}`);
  } else {
    for (const chatId of seedChats) {
      for (const m of all('SELECT id, content FROM messages WHERE chat_id=?', [chatId])) {
        idx.indexMessage?.(m.id, m.content);
      }
    }
  }
} catch (e) {
  console.log(`[test-server] message index not ready: ${e.message}`);
}

const app = createApp();
const server = app.listen(TEST_PORT, '127.0.0.1', () => {
  console.log(`[test-server] READY http://127.0.0.1:${TEST_PORT} db=${TEST_DB} migration=${JSON.stringify(mig)}`);
  console.log(`[test-server] workNo=${work.no} workId=${work.id} chats=${seedChats.join(',')}`);
});

const shutdown = () => {
  server.close(() => {
    closeDb();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
