/**
 * `doc_save` —— 把一份完整的 Markdown 文档写到「这篇文献的 PDF 旁边」。
 *
 * 为什么需要它：精读讲解、综述笔记这类长文档过去只活在 sqlite 的 messages 表里，
 * 会话一删就没了，也和论文本身脱节。这里按用户的预期落盘：
 *   storage/pdfs/1.11__xxx.pdf  →  storage/pdfs/1.11__xxx.精读.md
 * 同目录、同基名、加 `.md` 后缀，打开论文文件夹就能看到文档。
 *
 * 安全边界（对齐 `lit_update_note` 的两层闸）：
 *   ① 工具默认不在 `chat.tools` 清单里，模型看不到；
 *   ② 即使显式启用，`chat.allowWrite !== true` 时仍然拒绝写。
 *   目标路径必须落在 `download.downloadDir` 之内，文件名只由代码拼，模型给不了路径。
 */
import fs from 'node:fs';
import path from 'node:path';
import { config, paths } from '../../../config.js';
import { defineTool } from '../registry.js';
import { resolveWork } from './_resolve.js';

/** 文件名后缀：只留中文/字母/数字/连字符，避免路径分隔符与 Windows 非法字符 */
function sanitizeKind(value) {
  const raw = String(value == null ? '' : value).trim();
  const cleaned = raw
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\s+/g, '-')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 24);
  return cleaned || '精读';
}

/**
 * 计算目标文件：PDF 同目录、同基名 + `.<kind>.md`；没有本地 PDF 时退回库根目录。
 * @returns {string} 绝对路径
 */
function resolveDocPath(work, asset, kind) {
  const root = path.resolve(config.download.downloadDir);
  let baseDir = root;
  let baseName = null;

  if (asset && asset.storage_rel_path) {
    const pdfAbs = path.resolve(root, asset.storage_rel_path);
    baseDir = path.dirname(pdfAbs);
    baseName = path.basename(pdfAbs, path.extname(pdfAbs));
  } else {
    // 没有 PDF 的条目：放在库根目录，用编号 + 标题片段做名字，至少不丢内容
    const slug = String(work.title || '')
      .replace(/[\\/:*?"<>|]/g, '')
      .replace(/\s+/g, '-')
      .slice(0, 40);
    baseName = slug ? `${work.no}__${slug}` : `${work.no}__document`;
  }

  const dir = path.resolve(baseDir);
  if (dir !== root && !dir.startsWith(root + path.sep)) {
    throw new Error('目标目录越出了下载目录，已拒绝写入');
  }
  return path.join(dir, `${baseName}.${kind}.md`);
}

function render(_args, value) {
  if (!value.ok) return `未写入文献 ${value.no} 的文档：${value.reason}`;
  const extra = value.overwritten ? '，覆盖了同名旧文件' : '';
  return `已写入 ${value.path}（${value.chars} 字${extra}）。`;
}

export const tool = defineTool({
  name: 'doc_save',
  description:
    '把一份完整的 Markdown 文档保存到这篇文献的本地 PDF 旁边（同目录、同名 + .md 后缀），用于精读讲解、综述笔记等长文档的持久化。'
    + 'content 必须是完整正文（可以是几万字），不要只传摘要或提纲；同名文件会被覆盖。'
    + '省略 no 时保存到当前正在阅读的文献。',
  parameters: {
    no: { type: 'string', description: '文献编号，例如 "4.4"；省略则用当前会话绑定的文献' },
    content: { type: 'string', required: true, description: '要保存的完整 Markdown 正文' },
    title: { type: 'string', description: '可选标题；正文开头没有一级标题时会自动补一行 # 标题' },
    kind: { type: 'string', description: '文件名后缀，默认「精读」，例如「精读」「综述」「笔记」' },
  },
  outputSchema: {
    type: 'object',
    required: ['no', 'ok'],
    properties: {
      no: { type: 'string' },
      ok: { type: 'boolean' },
      path: { type: 'string' },
      chars: { type: 'number' },
      overwritten: { type: 'boolean' },
    },
  },
  execute(args, ctx = {}) {
    const requested = String(args.no == null ? '' : args.no).trim();
    const no = requested || String(ctx.workNo == null ? '' : ctx.workNo).trim();
    const { work, asset } = resolveWork(no);
    const fail = (reason) => ({ no: work.no, ok: false, reason, chars: 0 });

    if (config.chat.allowWrite !== true) {
      return fail('E_READ_ONLY：本会话只读（config.chat.allowWrite=false），需要先在配置里开启写权限');
    }

    let content = String(args.content == null ? '' : args.content);
    if (!content.trim()) return fail('E_EMPTY：content 为空，没有可保存的内容');
    const title = String(args.title == null ? '' : args.title).trim();
    if (title && !/^#{1,6}\s/.test(content)) content = `# ${title}\n\n${content}`;

    const kind = sanitizeKind(args.kind);
    const target = resolveDocPath(work, asset, kind);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const overwritten = fs.existsSync(target);
    fs.writeFileSync(target, content, 'utf8');

    return {
      no: work.no,
      ok: true,
      path: path.relative(paths.root, target).split(path.sep).join('/'),
      chars: content.length,
      overwritten,
    };
  },
  render,
});
