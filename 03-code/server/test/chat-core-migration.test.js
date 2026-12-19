/**
 * schema v5 → v9 迁移（`messages_fts`）在**临时库**上验证：
 *   - user_version 最终为 TARGET_VERSION；
 *   - messages_fts 行数 = content 非空的 messages 行数（迁移断言 + 这里再独立核对）；
 *   - 迁移可重跑（幂等），全新库从 0 直达 TARGET_VERSION。
 *
 * 不触碰 03-code/data/app.db：全部路径都在 os.tmpdir() 下。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlit-mig-'));
process.env.AGENTLIT_DB = path.join(tmp, 'app.db');
process.env.AGENTLIT_DOWNLOAD_DIR = path.join(tmp, 'pdfs');

const { loadConfig, ensureDirs } = await import('../config.js');
const db = await import('../db.js');
const { migrate, TARGET_VERSION, MESSAGE_FTS_DDL, schemaNeedsV6 } = await import('../migrate.js');
const { messageIndexCount, rebuildMessageIndex } = await import('../services/chat/message-index.js');

loadConfig();
ensureDirs();

const SCHEMA_SQL = fs.readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');

/** 造一个「v5 形状」的库：完整 schema 去掉 messages_fts，版本号写回 5 */
function makeV5Db(file) {
  db.openDb(file);
  db.exec(SCHEMA_SQL);
  assert.equal(db.userVersion(), TARGET_VERSION, 'schema.sql 的 user_version 应与 TARGET_VERSION 一致');
  db.exec('DROP TABLE messages_fts');
  db.exec('PRAGMA user_version = 5');
  const now = Date.now();
  const workId = Number(
    db.run(
      `INSERT INTO works(no, section_no, section, authors, title, venue, type, note, origin, fields_locked, retired, created_at, updated_at)
       VALUES('1.01', 1, '1 迁移', '', '迁移测试', '', '预印本', '', 'import', '[]', 0, ?, ?)`,
      [now, now],
    ).lastInsertRowid,
  );
  const chatId = Number(
    db.run(
      `INSERT INTO chats(work_id, asset_id, title, provider, model, archived, summary, summary_upto, created_at, updated_at)
       VALUES(?, NULL, '迁移会话', 'mock', 'mock-v1', 0, '', 0, ?, ?)`,
      [workId, now, now],
    ).lastInsertRowid,
  );
  const add = (role, content) =>
    db.run(
      `INSERT INTO messages(chat_id, role, content, citations, context_meta, provider, model, truncated, created_at)
       VALUES(?,?,?,'[]','{}','mock','mock-v1',0,?)`,
      [chatId, role, content, now],
    );
  add('user', 'alpha 需要建索引');
  add('assistant', ''); // 空内容：不建索引
  add('user', 'beta 也需要');
  return chatId;
}

test('schema v5 → 最新：建 messages_fts、回填、断言行数、版本号=TARGET_VERSION', () => {
  const file = path.join(tmp, 'v5.db');
  try {
    makeV5Db(file);
    assert.equal(schemaNeedsV6(), true);

    const res = migrate();
    assert.equal(res.from, 5);
    assert.equal(res.to, TARGET_VERSION);
    assert.equal(TARGET_VERSION, 14);
    assert.equal(db.userVersion(), TARGET_VERSION);
    assert.equal(res.applied, true);
    assert.equal(res.steps.some((s) => s.startsWith('v6:')), true);
    assert.equal(res.steps.some((s) => s.startsWith('v11:')), true, 'v11 应建出 translate_skips');
    assert.equal(
      db.get(`SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='translate_skips'`).n,
      1,
    );
    assert.equal(schemaNeedsV6(), false, '迁移后不应再判定为缺 v6 对象');

    const expected = db.get(`SELECT count(*) AS n FROM messages WHERE content IS NOT NULL AND content <> ''`).n;
    const actual = messageIndexCount();
    assert.equal(actual, 2);
    assert.equal(actual, expected);

    // 回填内容可被 FTS 检索（不是只插了空壳）
    assert.equal(db.all(`SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'alpha'`).length, 1);
    assert.equal(db.all(`SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'beta'`).length, 1);

    // 重建索引与迁移结果一致（幂等）
    const stats = rebuildMessageIndex();
    assert.equal(stats.expected, expected);
    assert.equal(stats.indexed, expected);
    assert.equal(messageIndexCount(), expected);

    // 再跑一次 migrate：不应重复应用 v6
    const again = migrate();
    assert.equal(again.from, TARGET_VERSION);
    assert.equal(again.to, TARGET_VERSION);
    assert.equal(again.applied, false);
    assert.deepEqual(again.steps, []);
    assert.equal(messageIndexCount(), expected);

    // DDL 常量与 schema.sql 里的段落逐字一致（防止两处漂移；比对前统一换行符）
    assert.equal(MESSAGE_FTS_DDL.trim().length > 0, true);
    const lf = (t) => String(t).replace(/\r\n/g, '\n');
    assert.equal(lf(SCHEMA_SQL).includes(lf(MESSAGE_FTS_DDL).trim()), true, 'schema.sql 必须包含与 MESSAGE_FTS_DDL 相同的 DDL');
  } finally {
    db.closeDb();
  }
});

test('全新库（user_version=0）迁移：直达最新版本，messages_fts 可用', () => {
  const file = path.join(tmp, 'fresh.db');
  try {
    db.openDb(file);
    const res = migrate();
    assert.equal(res.from, 0);
    assert.equal(res.to, TARGET_VERSION);
    assert.equal(db.userVersion(), TARGET_VERSION);
    assert.equal(messageIndexCount(), 0);
    assert.equal(db.all(`SELECT name FROM sqlite_master WHERE name = 'messages_fts'`).length, 1);

    // 空库上再跑一次：幂等
    const again = migrate();
    assert.equal(again.from, TARGET_VERSION);
    assert.equal(again.applied, false);
    assert.deepEqual(again.steps, []);
  } finally {
    db.closeDb();
  }
});
