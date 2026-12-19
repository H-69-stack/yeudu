/**
 * 引用装配：模型给的锚点必须能查到真实 segments 行，否则丢弃（§9.6）。
 *
 * 这是本项目比 dsh 更严的一道防线，两个引擎共用：**模型输出的锚点一律不可信**，
 * 只有能在库里查到的锚点才会出现在 citations 里、才会被前端渲染成可跳转 chip。
 */
import { get } from '../../db.js';
import { createLogger } from '../../logger.js';

const log = createLogger('citations');

/**
 * 解析可选的跨文献引用（支持 `{pageNo, ord, workNo?}`，以及从 extraAssetIds 范围查证）。
 * 保持 `assembleCitations(assetId, anchors)` 旧签名 100% 向后兼容。
 * @param {number|null} assetId
 * @param {Array<{pageNo:number, ord:number, workNo?:string}>} anchors
 * @param {{extraAssetIds?:number[], onDropped?:(count:number)=>void}} [opts]
 * @returns {Array<{segmentId:number, pageNo:number, ord:number, quote:string, stale:boolean, workNo?:string}>}
 */
export function assembleCitations(assetId, anchors, opts = {}) {
  const candidates = [];
  if (assetId) candidates.push(Number(assetId));
  if (Array.isArray(opts.extraAssetIds)) {
    for (const id of opts.extraAssetIds) {
      const n = Number(id);
      if (Number.isInteger(n) && n > 0 && !candidates.includes(n)) candidates.push(n);
    }
  }
  if (!candidates.length) return [];

  const out = [];
  let dropped = 0;
  for (const a of anchors || []) {
    let seg = null;
    let workNo = a.workNo || undefined;

    if (workNo) {
      const row = get(
        `SELECT s.id, s.text, w.no AS work_no
           FROM segments s
           JOIN assets ast ON ast.id = s.asset_id
           JOIN works w ON w.id = ast.work_id
          WHERE w.no = ? AND s.page_no = ? AND s.ord = ?`,
        [String(workNo), a.pageNo, a.ord],
      );
      if (row) {
        seg = row;
        workNo = row.work_no;
      }
    }

    if (!seg) {
      for (const cid of candidates) {
        const row = get(
          `SELECT s.id, s.text, w.no AS work_no
             FROM segments s
             JOIN assets ast ON ast.id = s.asset_id
             JOIN works w ON w.id = ast.work_id
            WHERE s.asset_id = ? AND s.page_no = ? AND s.ord = ?`,
          [cid, a.pageNo, a.ord],
        );
        if (row) {
          seg = row;
          if (cid !== Number(assetId)) workNo = row.work_no;
          break;
        }
      }
    }

    if (!seg) {
      dropped += 1; // 伪造/过期锚点：丢弃，记统计
      continue;
    }
    const item = {
      segmentId: seg.id,
      pageNo: a.pageNo,
      ord: a.ord,
      quote: String(seg.text || '').slice(0, 40),
      stale: false,
    };
    if (workNo) item.workNo = workNo;
    out.push(item);
  }
  if (dropped > 0) {
    log.warn('citations.dropped', { assetId, dropped, total: (anchors || []).length });
    if (typeof opts.onDropped === 'function') opts.onDropped(dropped);
  }
  return out;
}
