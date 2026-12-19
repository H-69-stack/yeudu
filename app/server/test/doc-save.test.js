/**
 * `doc_save` 的回归测试：文档必须落到「论文 PDF 旁边」，且受 allowWrite 闸约束。
 *
 * 约定同 tool-syntax.test.js：node --test 每个文件独立进程，import config 之前先改 env；
 * 数据库用临时目录，不碰真实库。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlit-docsave-'));
process.env.AGENTLIT_DB = path.join(tmp, 'app.db');
process.env.AGENTLIT_DOWNLOAD_DIR = path.join(tmp, 'pdfs');

const { loadConfig, ensureDirs, applyDbSettings, config } = await import('../config.js');
const db = await import('../db.js');
const { migrate } = await import('../migrate.js');
const { tool: docSave } = await import('../services/chat/tools/doc-save.js');

loadConfig();
ensureDirs();
db.openDb(process.env.AGENTLIT_DB);
migrate();
applyDbSettings(db.all);

const NOW = Date.now();

function seedWork(no, title, relPath) {
  db.run(
    'INSERT INTO works (no, section_no, section, title, created_at, updated_at) VALUES (?, 1, ?, ?, ?, ?)',
    [no, '测试专题', title, NOW, NOW],
  );
  const work = db.get('SELECT * FROM works WHERE no = ?', [no]);
  if (relPath) {
    db.run(
      `INSERT INTO assets (work_id, kind, storage_rel_path, file_state, created_at, updated_at)
       VALUES (?, 'pdf', ?, 'present', ?, ?)`,
      [work.id, relPath, NOW, NOW],
    );
    const pdfAbs = path.join(config.download.downloadDir, relPath);
    fs.mkdirSync(path.dirname(pdfAbs), { recursive: true });
    fs.writeFileSync(pdfAbs, '%PDF-1.4 stub');
  }
  return work;
}

const work = seedWork('4.4', 'A Paper', '4.4__a-paper.pdf');
seedWork('4.5', 'No PDF Work');

test('doc_save：写入 PDF 同目录、同基名 + .精读.md', () => {
  config.chat.allowWrite = true;
  const out = docSave.execute({ content: '# 精读\n\n正文内容' }, { workNo: work.no });
  assert.equal(out.ok, true);
  assert.equal(out.no, '4.4');
  assert.match(out.path, /4\.4__a-paper\.精读\.md$/);
  const abs = path.join(config.download.downloadDir, '4.4__a-paper.精读.md');
  assert.equal(fs.readFileSync(abs, 'utf8'), '# 精读\n\n正文内容');
  assert.equal(out.overwritten, false);
});

test('doc_save：同名再写会覆盖并报告 overwritten', () => {
  const out = docSave.execute({ content: '# 第二版' }, { workNo: '4.4' });
  assert.equal(out.ok, true);
  assert.equal(out.overwritten, true);
  const abs = path.join(config.download.downloadDir, '4.4__a-paper.精读.md');
  assert.equal(fs.readFileSync(abs, 'utf8'), '# 第二版');
});

test('doc_save：正文没有标题时用 title 补一行一级标题', () => {
  const out = docSave.execute({ content: '只有正文', title: '补的标题', kind: '笔记' }, { workNo: '4.4' });
  assert.equal(out.ok, true);
  assert.match(out.path, /\.笔记\.md$/);
  const abs = path.join(config.download.downloadDir, '4.4__a-paper.笔记.md');
  assert.equal(fs.readFileSync(abs, 'utf8'), '# 补的标题\n\n只有正文');
});

test('doc_save：没有本地 PDF 时退回库根目录，文件名用编号', () => {
  const out = docSave.execute({ content: '无 PDF 的文档' }, { workNo: '4.5' });
  assert.equal(out.ok, true);
  assert.match(out.path, /4\.5__No-PDF-Work\.精读\.md$/);
  const abs = path.join(config.download.downloadDir, '4.5__No-PDF-Work.精读.md');
  assert.equal(fs.existsSync(abs), true);
});

test('doc_save：allowWrite=false 时拒绝写入（E_READ_ONLY），不产生文件', () => {
  config.chat.allowWrite = false;
  try {
    const out = docSave.execute({ content: '不应落盘' }, { workNo: '4.4' });
    assert.equal(out.ok, false);
    assert.match(out.reason, /E_READ_ONLY/);
  } finally {
    config.chat.allowWrite = true;
  }
  const abs = path.join(config.download.downloadDir, '4.4__a-paper.精读.md');
  assert.notEqual(fs.readFileSync(abs, 'utf8'), '不应落盘');
});

test('doc_save：content 为空时返回 E_EMPTY', () => {
  const out = docSave.execute({ content: '   ' }, { workNo: '4.4' });
  assert.equal(out.ok, false);
  assert.match(out.reason, /E_EMPTY/);
});

test('doc_save：编号不存在时抛错（由 registry 转成工具错误回给模型）', () => {
  assert.throws(() => docSave.execute({ content: 'x' }, { workNo: '9.9' }), /库里没有编号为 9\.9 的文献/);
});
