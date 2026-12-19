/**
 * 文件服务路由（§8.3）：
 *  - GET  /assets/:id/file      支持 Range（206），Content-Type: application/pdf
 *  - POST /assets/:id/reveal    在系统文件管理器中定位
 *  - POST /works/:no/asset      手动上传（multipart 或裸 application/pdf）
 *  - POST /works/:no/asset/from-path 浏览器扩展零直连入库（只收本机下载文件路径）
 *  - POST /assets/scan-inbox    扫描 storage/inbox/
 *  - POST /assets/import-from-inbox 确认把 inbox 里某个文件入到指定条目
 *  - GET  /downloads/recent     列出浏览器下载目录里最近出现的 PDF（只读；供油猴脚本查询）
 */
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Router } from 'express';
import express from 'express';
import { get, run } from '../db.js';
import { AppError } from '../errors.js';
import { config, paths, resolveBrowserDownloadDir } from '../config.js';
import {
  assertInScope,
  assertInDownloadDir,
  assertBrowserDownloadPath,
  absFromRel,
  commitAtomic,
  tmpDir,
  resolveAssetTarget,
  revealInOs,
  scanInbox,
  sha256File,
} from '../services/storage.js';
import { assertPdfFile } from '../services/pdf/meta.js';
import { commitAsset } from '../services/downloader.js';
import { getWorkRow } from '../services/artworks.js';
import { WORK_NO_PATTERN } from '../middleware/validate.js';
import { createLogger } from '../logger.js';

const log = createLogger('assets');

/** 解析 `Range: bytes=a-b`；返回 null 表示按整文件返回 */
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m) return null;
  const hasStart = m[1] !== '';
  const hasEnd = m[2] !== '';
  if (!hasStart && !hasEnd) return null;
  let start = hasStart ? Number(m[1]) : null;
  let end = hasEnd ? Number(m[2]) : null;
  if (start === null) {
    // bytes=-N：最后 N 字节
    start = Math.max(0, size - end);
    end = size - 1;
  } else if (end === null) {
    end = size - 1;
  }
  if (end >= size) end = size - 1;
  if (start > end || start < 0) return { invalid: true };
  return { start, end };
}

/** 从 multipart body 中取出 name="file" 的二进制内容 */
export function extractMultipartFile(body, contentType) {
  const mb = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(contentType || ''));
  if (!mb) return null;
  const boundary = (mb[1] || mb[2]).trim();
  const sep = Buffer.from(`--${boundary}`, 'latin1');
  const parts = [];
  let cursor = body.indexOf(sep);
  while (cursor >= 0) {
    cursor += sep.length;
    if (body.subarray(cursor, cursor + 2).toString('latin1') === '--') break;
    if (body[cursor] === 13 && body[cursor + 1] === 10) cursor += 2;
    const next = body.indexOf(sep, cursor);
    if (next < 0) break;
    let partEnd = next;
    if (body[partEnd - 2] === 13 && body[partEnd - 1] === 10) partEnd -= 2;
    const raw = body.subarray(cursor, partEnd);
    const headerEnd = raw.indexOf('\r\n\r\n');
    if (headerEnd >= 0) {
      parts.push({
        headers: raw.subarray(0, headerEnd).toString('utf8'),
        data: raw.subarray(headerEnd + 4),
      });
    }
    cursor = next;
  }
  for (const p of parts) {
    if (/name="file"/i.test(p.headers) || /filename=/i.test(p.headers)) return p;
  }
  return null;
}

/** 宽松布尔解析：body 里的 move 可能来自 JSON boolean 或字符串 */
function parseBool(v, fallback = false) {
  if (v === true || v === '1' || v === 'true') return true;
  if (v === false || v === '0' || v === 'false') return false;
  return fallback;
}

/**
 * sourceUrl 防御性清洗（DESIGN §7 第 8 条）：只保留 origin + pathname。
 * query/hash 常带签名或一次性 token（如 ScienceDirect 的 /pdfft?md5=...&pid=...），
 * 原样落库等于留一份可重放凭证；协议只收 http(s)，长度 ≤ 2000，不合格置空。
 */
export function sanitizeSourceUrl(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > 2000) return null;
  try {
    const u = new URL(text);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const clean = `${u.origin}${u.pathname}`;
    return clean.length <= 2000 ? clean : null;
  } catch {
    return null;
  }
}

/**
 * 「浏览器扩展零直连」入库核心逻辑（DESIGN §7）。
 * 独立导出、不碰 req/res：测试可以直接调用，不必起 HTTP。
 * 安全边界：只信任「位于浏览器下载目录内、24h 内、合法 PDF」的本机文件；
 * copy 与源文件解耦，只有 move=true 且入库成功后才删除源文件。
 * @param {{no:string, srcPath:string, move?:boolean, sourceUrl?:string|null, force?:boolean, now?:number}} input
 * @returns {Promise<{status:number, body:object}>}
 */
export async function importAssetFromPath({
  no,
  srcPath,
  move,
  sourceUrl = null,
  force = false,
  now = Date.now(),
} = {}) {
  if (!WORK_NO_PATTERN.test(String(no || ''))) {
    throw new AppError('E_BAD_REQUEST', `编号格式不合法：${no}`, { field: 'no', value: no });
  }
  const work = getWorkRow(no);
  if (!work) throw new AppError('E_NOT_FOUND', `条目不存在：${no}`, { no });

  const opt = config.download.importFromPath || {};
  if (opt.enabled === false) {
    throw new AppError('E_UNSUPPORTED', '「从本机路径导入」已关闭', { setting: 'download.importFromPath.enabled' });
  }

  const rootDir = resolveBrowserDownloadDir();
  const maxAgeMs = Number(opt.maxAgeMs) >= 0 ? Number(opt.maxAgeMs) : 0;
  // 契约固定缺省 false：客户端没显式要求时绝不删用户下载目录里的文件。
  // 配置项 download.importFromPath.move 不再作为接口缺省，避免「改配置变成默认删源」。
  const wantMove = parseBool(move, false);
  const verdict = await assertBrowserDownloadPath(srcPath, { rootDir, maxAgeMs, now });
  if (verdict.size > config.download.maxBytes) {
    throw new AppError('E_TOO_LARGE', `文件 ${verdict.size} 字节，超过上限 ${config.download.maxBytes}`, {
      size: verdict.size,
      maxBytes: config.download.maxBytes,
    });
  }
  if (verdict.size < (config.download.minPdfBytes || 8192)) {
    // 早失败：不必先 copy 一份再让 assertPdfFile 判 E_NOT_PDF
    throw new AppError('E_NOT_PDF', `文件仅 ${verdict.size} 字节，过小不像 PDF`, {
      size: verdict.size,
      minBytes: config.download.minPdfBytes || 8192,
    });
  }

  const existing = get("SELECT * FROM assets WHERE work_id = ? AND kind = 'pdf'", [work.id]);
  const target = resolveAssetTarget({ work, clientFilename: path.basename(verdict.realPath) });
  const partAbs = assertInScope(path.join(tmpDir(), `frompath-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.part`));
  try {
    await fs.copyFile(verdict.realPath, partAbs);
  } catch (e) {
    await fs.rm(partAbs, { force: true }).catch(() => {});
    throw new AppError('E_DISK', `复制源文件失败：${e.code || e.message}`, { sourceName: path.basename(verdict.realPath) });
  }
  let pdf;
  try {
    pdf = await assertPdfFile(partAbs, {
      minBytes: config.download.minPdfBytes || 8192,
      url: `from-path:${path.basename(verdict.realPath)}`,
    });
  } catch (e) {
    await fs.rm(partAbs, { force: true }).catch(() => {});
    throw e;
  }
  const sha = await sha256File(partAbs);
  const cleanUrl = sanitizeSourceUrl(sourceUrl);
  const sourceHost = cleanUrl ? new URL(cleanUrl).host : null;
  const sourceFile = path.basename(verdict.realPath);

  // move 语义：删除源文件前再走一次完整校验（防 copy 期间源路径被替换成链接）；
  // 删除失败不算入库失败，只记 moved=false。
  const removeSource = async () => {
    if (!wantMove) return false;
    try {
      const again = await assertBrowserDownloadPath(verdict.realPath, { rootDir, maxAgeMs, now });
      await fs.unlink(again.realPath);
      return true;
    } catch (e) {
      log.warn('asset.from_path_unlink_failed', { no, sourceFile, message: e.message });
      return false;
    }
  };

  // 「同内容」只在库里的物理文件仍然在位时成立：否则同一 sha 也不能省掉重写，
  // 更不能在 move=true 时把用户下载目录里唯一的副本删掉。
  let existingFileOk = false;
  if (existing && existing.storage_rel_path) {
    try {
      existingFileOk = fsSync.existsSync(absFromRel(existing.storage_rel_path));
    } catch {
      existingFileOk = false;
    }
  }
  // 内容完全一样 → 幂等成功：不重写、不换版本，直接返回现有 asset
  if (existing && existing.file_sha256 && existing.file_sha256 === sha && existingFileOk) {
    await fs.rm(partAbs, { force: true }).catch(() => {});
    const moved = await removeSource();
    log.info('asset.from_path_same_content', {
      no,
      assetId: existing.id,
      bytes: pdf.size,
      pageCount: pdf.pageCount,
      relPath: existing.storage_rel_path,
      sourceFile,
      moved,
    });
    return {
      status: 200,
      body: {
        assetId: existing.id,
        pageCount: existing.page_count || pdf.pageCount,
        fileSize: existing.file_size || pdf.size,
        relPath: existing.storage_rel_path,
        replaced: false,
        sameContent: true,
        moved,
      },
    };
  }

  // 已有不同内容且未 force → 409（临时 part 必须清理，否则 tmp 里会攒垃圾）
  // 库里的物理文件已丢失时不算「已有」：允许直接补回来，避免 409 死锁。
  if (existing && existing.file_state === 'present' && existingFileOk && !force) {
    await fs.rm(partAbs, { force: true }).catch(() => {});
    throw new AppError('E_CONFLICT', '该条目已有本地 PDF；如需替换请带 ?force=1', {
      assetId: existing.id,
      storageRelPath: existing.storage_rel_path,
      fileSize: existing.file_size,
    });
  }

  await commitAtomic(partAbs, target.absPath);
  // 标题改过 → 目标文件名变了，删掉旧物理文件，避免一文献两份
  if (existing && existing.storage_rel_path && existing.storage_rel_path !== target.relPath) {
    try {
      await fs.rm(assertInDownloadDir(path.resolve(config.download.downloadDir, existing.storage_rel_path)), { force: true });
    } catch (e) {
      log.warn('asset.old_file_remove_failed', { no, oldRelPath: existing.storage_rel_path, message: e.message });
    }
  }
  const assetId = commitAsset({
    workId: work.id,
    relPath: target.relPath,
    result: { bytes: pdf.size, sha256: sha, pageCount: pdf.pageCount },
    source: 'browser',
    sourceUrl: cleanUrl,
  });
  const moved = await removeSource();
  log.info('asset.imported_from_path', {
    no,
    assetId,
    bytes: pdf.size,
    pageCount: pdf.pageCount,
    relPath: target.relPath,
    sourceFile,
    sourceHost,
    replaced: Boolean(existing),
    moved,
  });
  return {
    status: existing ? 200 : 201,
    body: {
      assetId,
      pageCount: pdf.pageCount,
      fileSize: pdf.size,
      relPath: target.relPath,
      replaced: Boolean(existing),
      moved,
    },
  };
}

/**
 * 从「本机下载目录」里认出某条文献的 PDF 并入库（POST /works/:no/asset/from-downloads 的核心）。
 * 与 importAssetFromPath 的区别：调用方不必知道文件路径，由标识符/标题在本机下载目录里认领。
 * 安全边界完全复用 from-path：只收下载目录内、24h 内、合法 PDF；move 缺省 false。
 * @param {{no:string, explicitPath?:string|null, move?:boolean, since?:number, force?:boolean, now?:number}} input
 * @returns {Promise<{status:number, body:object, matchedBy:'id'|'title'|'explicit', fileName:string}>}
 */
export async function importAssetFromDownloads({
  no,
  explicitPath = null,
  move = false,
  since = null,
  force = false,
  now = Date.now(),
} = {}) {
  const work = getWorkRow(no);
  if (!work) throw new AppError('E_NOT_FOUND', `条目不存在：${no}`, { no });

  let srcPath = explicitPath;
  let matchedBy = 'explicit';
  if (!srcPath) {
    const dir = resolveBrowserDownloadDir();
    const from = Number(since) > 0 ? Number(since) : now - 7 * 24 * 60 * 60 * 1000;
    const list = await listRecentDownloads({ dir, since: from, limit: DOWNLOADS_RECENT_MAX_LIMIT });
    const match = matchDownloadsForWork({ work, files: list.files });
    if (!match.best) {
      throw new AppError('E_NOT_FOUND', '下载目录里没有能对上这篇的文件', {
        scanned: list.files.length,
        candidates: match.candidates,
        hint: '可以先点「下载 PDF（直链）」把文件下下来，或用 path 指定具体文件',
      });
    }
    srcPath = match.best.file.path;
    matchedBy = match.best.matchedBy;
  }

  const out = await importAssetFromPath({
    no: work.no,
    srcPath,
    move,
    sourceUrl: work.link || null,
    force,
    now,
  });
  return { ...out, matchedBy, fileName: path.basename(srcPath) };
}

/** GET /downloads/recent 的条数缺省与上限（与客户端契约一致） */
export const DOWNLOADS_RECENT_DEFAULT_LIMIT = 20;
export const DOWNLOADS_RECENT_MAX_LIMIT = 50;
/**
 * since 参数解析（epochMs）：缺省 / 空 / 非数字 / 负数 → E_BAD_REQUEST。
 * 允许未来时间：它只是过滤条件，结果自然是空数组，不算参数非法。
 * @param {unknown} raw
 * @returns {number} 毫秒时间戳
 * @throws {AppError} E_BAD_REQUEST
 */
function parseDownloadsSince(raw) {
  const bad = () =>
    new AppError('E_BAD_REQUEST', 'since 必须是合法的毫秒时间戳（epochMs，非负数）', {
      field: 'since',
      value: raw === undefined ? null : raw,
    });
  // ?since=1&since=2 这类重复参数会解析成数组：含义不明确，直接判非法
  if (Array.isArray(raw) || raw === undefined || raw === null) throw bad();
  const text = typeof raw === 'string' ? raw.trim() : raw;
  if (text === '') throw bad();
  const n = Number(text);
  if (!Number.isFinite(n) || n < 0) throw bad();
  return Math.trunc(n);
}

/**
 * limit 参数解析：缺省 / 非法 / <1 → 默认 20；超过 50 → 截到 50。
 * 契约只规定了「默认 20、上限 50」，因此这里不做 400，避免客户端传错时整个查询失败。
 * @param {unknown} raw
 * @returns {number}
 */
function parseDownloadsLimit(raw) {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined || value === null || String(value).trim() === '') return DOWNLOADS_RECENT_DEFAULT_LIMIT;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return DOWNLOADS_RECENT_DEFAULT_LIMIT;
  return Math.min(Math.floor(n), DOWNLOADS_RECENT_MAX_LIMIT);
}

/** 路径比较基准归一化：Windows 大小写不敏感（与 services/storage.js 同一思路） */
function normalizeForCompare(p) {
  const n = path.resolve(p);
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

/** candidate 是否位于 root 内部（含相等；前缀必须带分隔符，防 Downloads-evil 误判） */
function isInsideDir(candidate, root) {
  const c = normalizeForCompare(candidate);
  const r = normalizeForCompare(root);
  const prefix = r.endsWith(path.sep) ? r : r + path.sep;
  return c === r || c.startsWith(prefix);
}

/**
 * 列出浏览器下载目录里「最近出现」的 PDF（GET /downloads/recent 的核心，**只读**）。
 * 不写文件、不删文件、不碰数据库、不调 commitAsset：真正的入库由客户端拿到
 * files[].path 后调用已有的 POST /works/:no/asset/from-path 完成。
 *
 * 安全边界（与 assertBrowserDownloadPath 同一套思路，但这里只列目录）：
 *  - lstat 只认普通文件：符号链接 / junction / 目录一律跳过；
 *  - realpath 之后仍须位于下载目录的真实路径内（Windows 大小写不敏感）；
 *  - 目录不存在（含同名文件占位）→ missing:true，不抛错。
 *
 * @param {{dir:string, since:number|string, limit?:number|string, includePartial?:boolean|number|string}} input
 *        dir 由路由传入 resolveBrowserDownloadDir()，测试可直接注入临时目录
 *        includePartial=true 时额外列出未下完的 .crdownload（partial:true，只供显示进度）
 * @returns {Promise<{dir:string, missing:boolean, files:Array<{path:string,name:string,size:number,mtimeMs:number,partial:boolean}>}>}
 * @throws {AppError} E_BAD_REQUEST（since 非法）
 */
export async function listRecentDownloads({ dir, since, limit, includePartial } = {}) {
  const sinceMs = parseDownloadsSince(since);
  const maxFiles = parseDownloadsLimit(limit);
  const withPartial = includePartial === true || includePartial === 1 || includePartial === '1' || includePartial === 'true';
  if (typeof dir !== 'string' || !dir.trim()) {
    throw new AppError('E_BAD_REQUEST', '未配置浏览器下载目录', { field: 'dir' });
  }
  const literalDir = path.resolve(dir);

  let entries;
  try {
    entries = await fs.readdir(literalDir, { withFileTypes: true });
  } catch (e) {
    // 目录不存在（或被同名文件占位）不是错误：客户端只在有下载目录时才可能查
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { dir: literalDir, missing: true, files: [] };
    throw new AppError('E_INTERNAL', `无法读取下载目录：${e.code || e.message}`, { dir: literalDir });
  }
  let rootReal;
  try {
    rootReal = await fs.realpath(literalDir);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { dir: literalDir, missing: true, files: [] };
    throw new AppError('E_INTERNAL', `无法解析下载目录：${e.code || e.message}`, { dir: literalDir });
  }

  const files = [];
  for (const entry of entries) {
    const name = entry.name;
    // 扩展名大小写不敏感：默认只收 .pdf；includePartial 时把浏览器未下完的
    // .crdownload 也列出来（只读，供客户端显示进度，不会被当成可入库的文件）
    const ext = path.extname(name).toLowerCase();
    const isPartial = ext === '.crdownload';
    if (!(ext === '.pdf' || (withPartial && isPartial))) continue;
    const abs = path.join(literalDir, name);
    let st;
    try {
      st = await fs.lstat(abs);
    } catch {
      continue; // 列目录与 lstat 之间文件被删/改名：跳过即可，不算失败
    }
    // lstat 已拦下链接本身；isFile() 再挡目录、设备文件等（目录名也可能叫 *.pdf）
    if (st.isSymbolicLink() || !st.isFile()) continue;
    if (st.mtimeMs < sinceMs) continue;
    let realPath;
    try {
      realPath = await fs.realpath(abs);
    } catch {
      continue;
    }
    // 双保险：即使 lstat 被某种链接形式绕过，realpath 后越界也绝不返回
    if (!isInsideDir(realPath, rootReal)) {
      log.warn('downloads.recent_path_rejected', { name, realPath, dir: rootReal });
      continue;
    }
    files.push({ path: realPath, name, size: st.size, mtimeMs: st.mtimeMs, partial: isPartial });
  }

  // mtime 降序；同一毫秒用文件名升序，保证结果稳定（便于客户端增量处理与测试）
  files.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { dir: rootReal, missing: false, files: files.slice(0, maxFiles) };
}

/** 文件名/标识符归一化：只留小写字母数字（点号、下划线、空格都不参与比较） */
function normalizeKey(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** 条目 → 可能出现在下载文件名里的标识符（arXiv 号 / DOI 全文 / DOI 尾段） */
export function workIdKeys(work) {
  const keys = [];
  if (work && work.arxiv_id) keys.push(String(work.arxiv_id));
  if (work && work.doi) {
    const doi = String(work.doi);
    keys.push(doi);
    const tail = doi.split('/').pop();
    if (tail && tail.length >= 6) keys.push(tail);
  }
  return keys.filter((k) => normalizeKey(k).length >= 5);
}

/** 标题里可用于认文件的词：≥4 个字母，去掉虚词与太大路的词 */
const TITLE_STOP = new Set([
  'the', 'and', 'for', 'with', 'from', 'pdf', 'using', 'based', 'into', 'that', 'this',
  'their', 'these', 'those', 'are', 'was', 'were', 'how', 'what', 'when', 'your',
]);
export function titleTokens(title) {
  const words = String(title || '').toLowerCase().match(/[a-z][a-z0-9]{3,}/g) || [];
  return [...new Set(words)].filter((w) => !TITLE_STOP.has(w));
}

/**
 * 在下载目录的一批文件里，给某条文献认领最可能的那个。
 * 规则（宁可认不出，也不认错）：
 *  ① 文件名含 arXiv 号 / DOI（或其尾段）→ 直接算命中（matchedBy='id'），这是强证据；
 *  ② 否则看标题词命中数：≥2 个，且必须严格高于第二名的得分（并列就判歧义）；
 *  ③ 都不满足 → best=null，调用方报「没认出来」，由用户手动指定文件。
 * @param {{work:object, files:Array<{path:string,name:string,mtimeMs:number}>}} input
 * @returns {{best:{file:object,matchedBy:'id'|'title'}|null, candidates:Array<{name:string,hits:number,byId:boolean}>}}
 */
export function matchDownloadsForWork({ work, files } = {}) {
  const keys = workIdKeys(work).map((k) => normalizeKey(k)).filter((k) => k.length >= 5);
  const tokens = titleTokens(work && work.title);
  const scored = (files || []).map((f) => {
    const n = normalizeKey(f.name);
    const byId = keys.some((k) => n.includes(k));
    const hits = tokens.filter((t) => n.includes(t)).length;
    return { file: f, byId, hits };
  });
  scored.sort((a, b) => (Number(b.byId) - Number(a.byId)) || (b.hits - a.hits) || (b.file.mtimeMs - a.file.mtimeMs));

  const candidates = scored.slice(0, 5).map((x) => ({ name: x.file.name, hits: x.hits, byId: x.byId }));
  const top = scored[0];
  if (!top) return { best: null, candidates };
  if (top.byId) return { best: { file: top.file, matchedBy: 'id' }, candidates };

  const second = scored[1];
  if (top.hits >= 2 && (!second || top.hits > second.hits)) {
    return { best: { file: top.file, matchedBy: 'title' }, candidates };
  }

  // 并列也算歧义 —— 除非并列举的都是同一篇的副本（name (1).pdf / name-1.pdf …），
  // 那种情况取最新那个即可，否则用户点两次下载就再也认不出来了。
  if (top.hits >= 2 && second && second.hits === top.hits) {
    const tied = scored.filter((x) => x.hits === top.hits);
    const stems = new Set(tied.map((x) => fileStemKey(x.file.name)));
    if (stems.size === 1) return { best: { file: top.file, matchedBy: 'title' }, candidates };
  }
  return { best: null, candidates };
}

/**
 * 去掉「副本后缀」后的文件名归一化键：`a (1).pdf` 与 `a.pdf` 得到同一个键。
 * 只用于判断「并列的候选是不是同一篇的副本」，不参与匹配打分。
 * @param {string} name
 * @returns {string}
 */
function fileStemKey(name) {
  const base = String(name || '')
    .replace(/\.(?:pdf|crdownload)$/i, '')
    .replace(/\s*\(\d+\)\s*$/, '')
    .replace(/\s*-\s*(?:copy|副本)\s*$/i, '')
    .replace(/[-_]\d+$/, '');
  return normalizeKey(base);
}

export function assetsRoutes() {
  const r = Router();

  // ── 文件流（Range 支持）────────────────────────────────────────────
  r.get('/assets/:id/file', (req, res, next) => {
    try {
      const asset = get('SELECT * FROM assets WHERE id = ?', [Number(req.params.id)]);
      if (!asset) throw new AppError('E_NOT_FOUND', `资产不存在：${req.params.id}`, { assetId: req.params.id });
      if (!asset.storage_rel_path) throw new AppError('E_NOT_FOUND', '该资产还没有本地文件', { assetId: asset.id });

      let abs;
      try {
        abs = absFromRel(asset.storage_rel_path);
      } catch (e) {
        // 路径越界 → 记录并拒绝（不返回文件内容）
        log.warn('file.path_rejected', { assetId: asset.id, relPath: asset.storage_rel_path });
        throw e;
      }
      if (!fsSync.existsSync(abs)) {
        run("UPDATE assets SET file_state='missing', missing_since=?, updated_at=? WHERE id=?", [
          Date.now(),
          Date.now(),
          asset.id,
        ]);
        res.setHeader('X-File-State', 'missing');
        res.status(410).json({
          error: {
            code: 'E_NOT_FOUND',
            message: '文件不在了（可能被移动或删除）',
            detail: { assetId: asset.id, relPath: asset.storage_rel_path },
            traceId: req.traceId,
          },
        });
        return;
      }

      const stat = fsSync.statSync(abs);
      const range = parseRange(req.headers.range, stat.size);
      res.setHeader('Content-Type', 'application/pdf');
      // inline + 明确文件名：浏览器被设成「始终下载 PDF」时也不会落成 file.pdf
      {
        const baseName = path.basename(abs);
        const asciiName = baseName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
        res.setHeader(
          'Content-Disposition',
          `inline; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(baseName)}`
        );
      }
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'no-store');
      if (asset.file_sha256) res.setHeader('ETag', `"${asset.file_sha256.slice(0, 16)}"`);

      if (range && range.invalid) {
        res.setHeader('Content-Range', `bytes */${stat.size}`);
        res.status(416).end();
        return;
      }
      if (range) {
        res.status(206);
        res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${stat.size}`);
        res.setHeader('Content-Length', range.end - range.start + 1);
        fsSync.createReadStream(abs, { start: range.start, end: range.end }).pipe(res);
        return;
      }
      res.status(200);
      res.setHeader('Content-Length', stat.size);
      fsSync.createReadStream(abs).pipe(res);
    } catch (e) {
      next(e);
    }
  });

  // ── 在资源管理器中定位 ─────────────────────────────────────────────
  r.post('/assets/:id/reveal', async (req, res, next) => {
    try {
      const asset = get('SELECT * FROM assets WHERE id = ?', [Number(req.params.id)]);
      if (!asset || !asset.storage_rel_path) {
        throw new AppError('E_NOT_FOUND', `资产不存在或没有本地文件：${req.params.id}`, { assetId: req.params.id });
      }
      const abs = absFromRel(asset.storage_rel_path);
      if (!fsSync.existsSync(abs)) {
        throw new AppError('E_NOT_FOUND', '文件不在了（可能被移动或删除）', { assetId: asset.id });
      }
      const out = await revealInOs(abs);
      res.json(out);
    } catch (e) {
      next(e);
    }
  });

  // ── 手动上传（multipart 或裸 PDF）──────────────────────────────────
  r.post(
    '/works/:no/asset',
    express.raw({ type: ['multipart/form-data', 'application/pdf'], limit: config.download.maxBytes + 8 * 1024 * 1024 }),
    async (req, res, next) => {
      try {
        const no = req.params.no;
        if (!WORK_NO_PATTERN.test(String(no || ''))) {
          throw new AppError('E_BAD_REQUEST', `编号格式不合法：${no}`, { field: 'no', value: no });
        }
        const work = getWorkRow(no);
        if (!work) throw new AppError('E_NOT_FOUND', `条目不存在：${no}`, { no });
        const body = req.body;
        if (!Buffer.isBuffer(body) || body.length === 0) {
          throw new AppError('E_BAD_REQUEST', '未收到文件内容（需要 multipart 的 file 字段或 application/pdf 原始体）');
        }
        const ct = String(req.headers['content-type'] || '');
        let data = body;
        let filename = '';
        if (ct.startsWith('multipart/form-data')) {
          const part = extractMultipartFile(body, ct);
          if (!part) throw new AppError('E_BAD_REQUEST', 'multipart 里没有 file 字段');
          data = part.data;
          const fm = /filename="([^"]*)"/i.exec(part.headers);
          filename = fm ? fm[1] : '';
        }
        if (data.length > config.download.maxBytes) {
          throw new AppError('E_TOO_LARGE', `上传 ${data.length} 字节，超过上限 ${config.download.maxBytes}`);
        }

        // ① 目标名一律服务端生成（客户端 filename 只用于日志；恶意名直接 403）
        // ② 落盘路径必须落在 downloadDir 内部（storage/ 其它子目录也不行）
        const target = resolveAssetTarget({ work, clientFilename: filename });
        // ③ 一文献一份：已有 asset 且未 force → 409（带现有 assetId）
        const force = req.query.force === '1' || req.query.force === 'true';
        const existing = get("SELECT * FROM assets WHERE work_id = ? AND kind = 'pdf'", [work.id]);
        let existingFileOk = false;
        if (existing && existing.storage_rel_path) {
          try {
            existingFileOk = fsSync.existsSync(absFromRel(existing.storage_rel_path));
          } catch {
            existingFileOk = false;
          }
        }
        if (existing && existing.file_state === 'present' && existingFileOk && !force) {
          throw new AppError('E_CONFLICT', '该条目已有本地 PDF；如需替换请带 ?force=1', {
            assetId: existing.id,
            storageRelPath: existing.storage_rel_path,
            fileSize: existing.file_size,
          });
        }

        const partAbs = assertInScope(path.join(tmpDir(), `upload-${Date.now().toString(36)}.part`));
        await fs.writeFile(partAbs, data);
        let verdict;
        try {
          verdict = await assertPdfFile(partAbs, {
            minBytes: config.download.minPdfBytes || 8192,
            url: `upload:${filename || no}`,
          });
        } catch (e) {
          await fs.rm(partAbs, { force: true }).catch(() => {});
          throw e;
        }
        const sha = await sha256File(partAbs);
        // 内容完全一样 → 不折腾（不重写、不删旧文件），直接返回现有 asset
        if (existing && existingFileOk && existing.file_sha256 && existing.file_sha256 === sha) {
          await fs.rm(partAbs, { force: true }).catch(() => {});
          log.info('asset.upload_same_content', { no, assetId: existing.id, bytes: verdict.size });
          res.status(200).json({
            assetId: existing.id,
            pageCount: existing.page_count || verdict.pageCount,
            fileSize: existing.file_size || verdict.size,
            replaced: false,
            sameContent: true,
          });
          return;
        }

        await commitAtomic(partAbs, target.absPath);
        // 换了文件名（标题改过）→ 删旧文件，避免两份物理文件
        if (existing && existing.storage_rel_path && existing.storage_rel_path !== target.relPath) {
          try {
            await fs.rm(assertInDownloadDir(path.resolve(config.download.downloadDir, existing.storage_rel_path)), { force: true });
          } catch (e) {
            log.warn('asset.old_file_remove_failed', { no, oldRelPath: existing.storage_rel_path, message: e.message });
          }
        }
        const assetId = commitAsset({
          workId: work.id,
          relPath: target.relPath,
          result: { bytes: verdict.size, sha256: sha, pageCount: verdict.pageCount },
          source: 'manual',
          sourceUrl: null,
        });
        log.info('asset.uploaded', {
          no,
          assetId,
          bytes: verdict.size,
          pageCount: verdict.pageCount,
          relPath: target.relPath,
          clientFilename: filename || null,
          ignoredClientName: target.ignoredClientName,
          replaced: Boolean(existing),
        });
        res.status(existing ? 200 : 201).json({
          assetId,
          pageCount: verdict.pageCount,
          fileSize: verdict.size,
          relPath: target.relPath,
          replaced: Boolean(existing),
        });
      } catch (e) {
        next(e);
      }
    },
  );

  // ── 扩展零直连入库：只收「浏览器下载目录里的本机文件路径」──────────
  // 扩展不读取 PDF 字节（零直连），由 Chrome 原生下载后把绝对路径交给这里。
  r.post('/works/:no/asset/from-path', async (req, res, next) => {
    try {
      const body = req.body || {};
      if (typeof body.path !== 'string' || !body.path.trim()) {
        throw new AppError('E_BAD_REQUEST', '需要 path 字段（浏览器下载文件的绝对路径）', { field: 'path' });
      }
      // 与 POST /works/:no/asset 保持一致：只认 query 里的 ?force=1 / ?force=true
      const force = req.query.force === '1' || req.query.force === 'true';
      const out = await importAssetFromPath({
        no: req.params.no,
        srcPath: body.path,
        move: body.move,
        sourceUrl: body.sourceUrl,
        force,
      });
      res.status(out.status).json(out.body);
    } catch (e) {
      next(e);
    }
  });

  // ── 从下载目录里认出这一篇并入库（系统页按钮用；无 DOI/arXiv 也能靠标题认）
  // 场景：条目的原文链本身就是 PDF（如 OpenAI 的 cdn 直链），点「进入网页」直接下载，
  // 浏览器停在一个下载/阅读器上，油猴脚本没有可注入的详情页，也就永远等不到菜单点击。
  // 这里让「文件已经在下载夹里」这件事直接变成一次入库，全程只读本机目录、不发任何外网请求。
  // body: { path?: string, move?: boolean, since?: number }
  r.post('/works/:no/asset/from-downloads', async (req, res, next) => {
    try {
      const body = req.body || {};
      const out = await importAssetFromDownloads({
        no: req.params.no,
        explicitPath: typeof body.path === 'string' && body.path.trim() ? body.path : null,
        move: body.move === true,
        since: body.since,
        force: req.query.force === '1' || req.query.force === 'true',
      });
      res.status(out.status).json({ ...out.body, matchedBy: out.matchedBy, fileName: out.fileName });
    } catch (e) {
      next(e);
    }
  });

  // ── 下载目录最近 PDF（只读；供浏览器油猴脚本查询）──────────────────
  // 契约：GET /api/downloads/recent?since=<epochMs>&limit=<n>&includePartial=<0|1>
  // 200 → { ok:true, dir, missing, files:[{path,name,size,mtimeMs,partial}] }
  // includePartial=1 时把没下完的 .crdownload 也列出来（partial:true），只用于显示进度；
  // 客户端拿到 path 后自行调用 POST /works/:no/asset/from-path 入库；
  // 本接口不写、不删、不改库（只读，注册顺序不影响既有路由）。
  r.get('/downloads/recent', async (req, res, next) => {
    const startedAt = Date.now();
    try {
      const dir = resolveBrowserDownloadDir();
      const out = await listRecentDownloads({
        dir,
        since: req.query.since,
        limit: req.query.limit,
        includePartial: req.query.includePartial,
      });
      log.info('downloads.recent_listed', {
        dir: out.dir,
        missing: out.missing,
        since: req.query.since,
        limit: req.query.limit,
        includePartial: req.query.includePartial,
        count: out.files.length,
        elapsedMs: Date.now() - startedAt,
      });
      // 显式拼响应，字段与契约严格一致（不把内部字段泄漏给客户端）
      res.json({ ok: true, dir: out.dir, missing: out.missing, files: out.files });
    } catch (e) {
      next(e);
    }
  });

  // ── 收件箱扫描 ─────────────────────────────────────────────────────
  r.post('/assets/scan-inbox', async (req, res, next) => {
    try {
      const out = await scanInbox();
      res.json(out);
    } catch (e) {
      next(e);
    }
  });

  r.post('/assets/import-from-inbox', async (req, res, next) => {
    try {
      const { no, file } = req.body || {};
      if (!no || !file) throw new AppError('E_BAD_REQUEST', '需要 no 与 file 两个字段');
      if (!WORK_NO_PATTERN.test(String(no))) throw new AppError('E_BAD_REQUEST', `编号格式不合法：${no}`);
      if (String(file).includes('..') || String(file).includes('/') || String(file).includes('\\')) {
        throw new AppError('E_PATH_OUT_OF_SCOPE', '文件名不能包含路径分隔符', { file });
      }
      const work = getWorkRow(no);
      if (!work) throw new AppError('E_NOT_FOUND', `条目不存在：${no}`, { no });
      const srcAbs = assertInScope(path.join(paths.inboxDir, String(file)));
      if (!fsSync.existsSync(srcAbs)) throw new AppError('E_NOT_FOUND', `收件箱里没有该文件：${file}`, { file });

      // 目标名同样由服务端生成，且必须落在 downloadDir 内部（与上传共用同一条出口）
      const target = resolveAssetTarget({ work, clientFilename: '' });
      const force = req.body && (req.body.force === true || req.body.force === '1');
      const existing = get("SELECT * FROM assets WHERE work_id = ? AND kind = 'pdf'", [work.id]);
      if (existing && existing.file_state === 'present' && !force) {
        throw new AppError('E_CONFLICT', '该条目已有本地 PDF；如需替换请带 force=true', {
          assetId: existing.id,
          storageRelPath: existing.storage_rel_path,
        });
      }
      const relPath = target.relPath;
      const partAbs = assertInScope(path.join(tmpDir(), `inbox-${Date.now().toString(36)}.part`));
      await fs.copyFile(srcAbs, partAbs);
      let verdict;
      try {
        verdict = await assertPdfFile(partAbs, { minBytes: config.download.minPdfBytes || 8192, url: `inbox:${file}` });
      } catch (e) {
        await fs.rm(partAbs, { force: true }).catch(() => {});
        throw e;
      }
      const sha = await sha256File(partAbs);
      await commitAtomic(partAbs, target.absPath);
      if (existing && existing.storage_rel_path && existing.storage_rel_path !== relPath) {
        await fs
          .rm(assertInDownloadDir(path.resolve(config.download.downloadDir, existing.storage_rel_path)), { force: true })
          .catch(() => {});
      }
      const assetId = commitAsset({
        workId: work.id,
        relPath,
        result: { bytes: verdict.size, sha256: sha, pageCount: verdict.pageCount },
        source: 'inbox',
        sourceUrl: null,
      });
      log.info('asset.from_inbox', { no, assetId, file, bytes: verdict.size });
      res.status(201).json({ assetId, pageCount: verdict.pageCount, fileSize: verdict.size, relPath });
    } catch (e) {
      next(e);
    }
  });

  return r;
}

