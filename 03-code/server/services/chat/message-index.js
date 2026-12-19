/**
 * messages_fts 索引维护（schema v6）。
 *
 * 设计口径（见 `02-design/优化落地-研究编排与DSH式UI.md` §6）：
 *   ｜ `messages_fts` 是一张**普通 FTS5 表**（不是 external content 表），
 *   ｜ `rowid = messages.id`，`text_index = toFtsText(content)`，`content` 只作 `UNINDEXED` 回读。
 *
 * 为什么把原文也存一份：`session_search` 要按 `messages.id` 回查原文做 snippet，
 * 而 `toFtsText` 会把中文切成 2-gram、丢掉标点，**不能**从 text_index 反推原文。
 *
 * 契约：**写索引永远不抛**。索引是派生数据，文档已落库；FTS 写失败只降级为「这条搜不到」，
 * 绝不能让一次聊天因为索引问题而失败。重建（`rebuildMessageIndex`）是唯一会抛的入口，
 * 因为它服务于迁移断言，失败必须让人知道。
 */
import { all, run } from '../../db.js';
import { createLogger } from '../../logger.js';
import { toFtsText } from '../fts.js';

const log = createLogger('fts');

/** FTS5 的 rowid 必须是正整数；非法 id 直接跳过（不抛） */
function normalizeRowid(id) {
  const n = Number(id);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * 写入/更新一条消息的索引（先删后插，rowid 唯一）。
 * 口径：content 非空就**一定**留一行（哪怕 toFtsText 切出空串），
 * 否则「messages_fts 行数 == content 非空的 messages 行数」这个迁移断言会被切词结果影响。
 * @param {number} id messages.id
 * @param {string} content 消息原文
 * @returns {boolean} 是否真的写了索引（空内容/非法 id/异常 → false）
 */
export function indexMessage(id, content) {
  const rowid = normalizeRowid(id);
  if (rowid == null) return false;
  try {
    const raw = String(content == null ? '' : content);
    run('DELETE FROM messages_fts WHERE rowid = ?', [rowid]);
    if (!raw) return false;
    run('INSERT INTO messages_fts(rowid, text_index, content) VALUES(?,?,?)', [rowid, toFtsText(raw) || '', raw]);
    return true;
  } catch (e) {
    // 索引是派生数据：只记 warn，不影响主流程（工具/聊天照常）
    log.warn('fts.message_index_failed', { id: rowid, message: e.message });
    return false;
  }
}

/**
 * 删除单条消息索引（消息本身被删时调用；正常聊天不需要）。
 * @param {number} id
 * @returns {boolean}
 */
export function deleteMessageIndex(id) {
  const rowid = normalizeRowid(id);
  if (rowid == null) return false;
  try {
    run('DELETE FROM messages_fts WHERE rowid = ?', [rowid]);
    return true;
  } catch (e) {
    log.warn('fts.message_index_delete_failed', { id: rowid, message: e.message });
    return false;
  }
}

/**
 * 删除整个会话的消息索引。**必须在删 messages 之前调用**：rowid 子查询依赖 messages 行还在。
 * @param {number} chatId
 * @returns {number} 删除行数（取不到时返回 0）
 */
export function deleteChatMessageIndex(chatId) {
  const cid = Number(chatId);
  if (!Number.isInteger(cid) || cid <= 0) return 0;
  try {
    return Number(
      run('DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM messages WHERE chat_id = ?)', [cid]).changes || 0,
    );
  } catch (e) {
    log.warn('fts.message_index_delete_chat_failed', { chatId: cid, message: e.message });
    return 0;
  }
}

/**
 * 全量重建（迁移 v6 与 `npm run fts:rebuild` 用）。
 * 行数断言由调用方做（迁移里失败要整事务回滚），这里只返回统计。
 * @returns {{expected:number, indexed:number, skipped:number}}
 */
export function rebuildMessageIndex() {
  const rows = all("SELECT id, content FROM messages WHERE content IS NOT NULL AND content <> ''");
  run('DELETE FROM messages_fts');
  let indexed = 0;
  let skipped = 0;
  for (const r of rows) {
    if (indexMessage(r.id, r.content)) indexed += 1;
    else skipped += 1;
  }
  log.info('fts.message_index_rebuilt', { expected: rows.length, indexed, skipped });
  return { expected: rows.length, indexed, skipped };
}

/**
 * 索引行数（迁移断言的唯一口径）。
 * @returns {number}
 */
export function messageIndexCount() {
  return Number(all('SELECT count(*) AS n FROM messages_fts')[0].n);
}
