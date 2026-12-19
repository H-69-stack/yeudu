/**
 * 检查 03-code 数据库是否已到 v6 且 messages_fts 回填完整。
 * 用法：node 04-test/check-db.mjs [dbPath]
 */
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

const dbPath = path.resolve(process.argv[2] || '04-test/tmp/app-test.db');
const db = new DatabaseSync(dbPath, { readOnly: true });
const one = (sql, ...p) => db.prepare(sql).get(...p);
const all = (sql, ...p) => db.prepare(sql).all(...p);

const version = one('PRAGMA user_version').user_version;
const tables = all("SELECT name FROM sqlite_master WHERE type IN ('table','view') ORDER BY name").map((x) => x.name);
const hasFts = tables.includes('messages_fts');
const nonEmpty = hasFts ? one("SELECT COUNT(*) AS n FROM messages WHERE content <> ''").n : null;
const indexed = hasFts ? one('SELECT COUNT(*) AS n FROM messages_fts').n : null;
const chats = one('SELECT COUNT(*) AS n FROM chats').n;
const summaries = one("SELECT COUNT(*) AS n FROM chats WHERE summary IS NOT NULL AND summary <> ''").n;
const toolMessages = one("SELECT COUNT(*) AS n FROM messages WHERE tool_calls IS NOT NULL AND tool_calls <> ''").n;

const out = { dbPath, version, hasFts, nonEmpty, indexed, chats, summaries, toolMessages };
console.log(JSON.stringify(out, null, 2));

let bad = 0;
if (version !== 6) {
  console.error(`FAIL user_version=${version}, expected 6`);
  bad += 1;
}
if (!hasFts) {
  console.error('FAIL messages_fts missing');
  bad += 1;
} else if (nonEmpty !== indexed) {
  console.error(`FAIL messages_fts rows ${indexed} != non-empty messages ${nonEmpty}`);
  bad += 1;
}
db.close();
process.exitCode = bad ? 1 : 0;
