/**
 * 技能（skills）发现与读取。
 *
 * 目录约定（与 DSH 的 `skills/<name>/SKILL.md` 一致）：
 *   `03-code/skills/<name>/SKILL.md`
 *   frontmatter：`---\nname: ...\ndescription: ...\n[whenToUse: ...]\n---`
 *
 * 设计口径（见 `02-design/优化落地-研究编排与DSH式UI.md` §5）：
 *   ｜ **只把 name + description 放进 system prompt**（catalog），正文按需由 `skill` 工具读取；
 *   ｜ 每次扫描都不缓存 —— 用户随时可以改/加 skill，缓存只会让「刚写的技能读不到」；
 *   ｜ 解析失败（缺 frontmatter / 名字不合法 / 正文超长）**跳过并 warn**，不影响其它技能。
 *
 * `listSkills()` 是纯 IO（读目录），`skillSection()`/`buildSkillCatalog()` 是纯函数式拼装，
 * 两者分开是为了让 persona 装配保持可单测、可断言字节稳定（技能按 name 排序）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../../config.js';
import { createLogger } from '../../logger.js';

const log = createLogger('skill');

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** `03-code/`（server/services/chat → 上三级） */
export const ROOT = path.resolve(HERE, '../../..');
export const SKILLS_DIR = path.join(ROOT, 'skills');
export const SKILL_FILE = 'SKILL.md';
/** 技能名：小写字母/数字开头，允许 `-`（与 dsh 的 skill name 规则同构） */
export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const MAX_DESCRIPTION_CHARS = 500;

/** 去掉 UTF-8 BOM（Windows 编辑器常见），统一换行 */
function normalizeSource(source) {
  return String(source == null ? '' : source).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

/**
 * 拆 frontmatter 与正文。只支持顶层 `key: value`（本项目的 SKILL.md 不需要嵌套 YAML）。
 * @param {string} source
 * @returns {{meta:Record<string,string>, body:string, hasFrontmatter:boolean}}
 */
export function parseSkillSource(source) {
  const text = normalizeSource(source);
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!m) return { meta: {}, body: text.trim(), hasFrontmatter: false };
  const meta = {};
  for (const line of m[1].split('\n')) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    // 去掉成对的引号（`description: "..."` 也合法）
    if (value.length >= 2 && ((value[0] === '"' && value.endsWith('"')) || (value[0] === "'" && value.endsWith("'")))) {
      value = value.slice(1, -1).trim();
    }
    if (key) meta[key] = value;
  }
  return { meta, body: text.slice(m[0].length).trim(), hasFrontmatter: true };
}

/**
 * 读并校验一个 SKILL.md。
 * @param {string} file 绝对路径
 * @returns {{name:string, description:string, content:string, chars:number}|null}
 */
export function readSkillFile(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const { meta, body } = parseSkillSource(raw);
  const name = String(meta.name || '').trim();
  if (!SKILL_NAME_RE.test(name)) {
    log.warn('skill.bad_name', { file, name: name.slice(0, 80) });
    return null;
  }
  const description = String(meta.description || meta.whenToUse || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_DESCRIPTION_CHARS);
  if (!description) {
    log.warn('skill.missing_description', { file, name });
    return null;
  }
  const maxContent = Number(config.chat.skill?.maxContentChars ?? 20000);
  const content = body.slice(0, Math.max(1, maxContent));
  if (!content.trim()) {
    log.warn('skill.empty_body', { file, name });
    return null;
  }
  return { name, description, content, chars: content.length };
}

/**
 * 扫描技能目录（**不缓存**：每次调用都重新读盘）。
 * 目录不存在 → 空数组（技能是可选能力，不该让聊天起不来）。
 * @returns {Array<{name:string, description:string, content:string, chars:number}>}
 */
export function listSkills() {
  let entries = [];
  try {
    entries = fs.readdirSync(SKILLS_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    if (!SKILL_NAME_RE.test(ent.name)) {
      log.warn('skill.bad_dir_name', { dir: ent.name });
      continue;
    }
    const file = path.join(SKILLS_DIR, ent.name, SKILL_FILE);
    try {
      if (!fs.existsSync(file)) continue;
      const skill = readSkillFile(file);
      if (skill) out.push(skill);
    } catch (e) {
      log.warn('skill.read_failed', { dir: ent.name, message: e.message });
    }
  }
  // 按 name 稳定排序：catalog 字节稳定 → system 前缀缓存友好
  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return out;
}

/**
 * 取单个技能（不存在/名字非法/解析失败 → null，不抛）。
 * 路径做越界防护：只允许 `SKILLS_DIR/<合法名字>/SKILL.md`。
 * @param {string} name
 * @returns {{name:string, description:string, content:string, chars:number}|null}
 */
export function getSkill(name) {
  const key = String(name == null ? '' : name).trim();
  if (!SKILL_NAME_RE.test(key)) return null;
  const file = path.resolve(SKILLS_DIR, key, SKILL_FILE);
  if (!file.startsWith(SKILLS_DIR + path.sep)) return null;
  try {
    if (!fs.existsSync(file)) return null;
    return readSkillFile(file);
  } catch (e) {
    log.warn('skill.get_failed', { name: key, message: e.message });
    return null;
  }
}

/**
 * 拼 system prompt 里的「可用技能」分节。
 * @param {Array<{name:string, description:string}>} [skills] 省略时现扫目录
 * @returns {string} 无技能时返回 ''（不产生空分节）
 */
export function skillSection(skills) {
  const list = Array.isArray(skills) ? skills : listSkills();
  if (!list.length) return '';
  const maxChars = Number(config.chat.skill?.maxCatalogChars ?? 4000);
  const lines = ['## 可用技能'];
  for (const s of list) lines.push(`- ${s.name}: ${s.description}`);
  lines.push('当任务与某个技能匹配时，先调用 `skill` 工具读取完整说明再执行；技能正文默认不进上下文。');
  const text = lines.join('\n');
  return text.length > maxChars ? `${text.slice(0, Math.max(1, maxChars))}…` : text;
}

/** 现扫目录 + 拼分节（persona / pipeline 的默认入口） */
export function buildSkillCatalog() {
  return skillSection(listSkills());
}
