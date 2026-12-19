/**
 * `skill` —— 按需加载本地技能说明（与 DSH 同名同参：`skill`，`{name}`）。
 *
 * 设计要点（§4.2）：
 *   - catalog（只有 name + description）由 core 常驻注入 system，正文懒加载 ——
 *     工具只负责「校验名字 + 取正文」，不重复注入 catalog，否则每轮都白烧 token。
 *   - 返回 `<skill_content name="...">...</skill_content>` 包裹块，方便模型与后续逻辑识别边界。
 *   - 本工具**不发 SSE 事件**：`skill` 事件由 pipeline 在识别 `/skill-name` 时发出（§4.2 注）。
 */
import { config } from '../../../config.js';
import { AppError } from '../../../errors.js';
import { defineTool } from '../registry.js';
import { resolveDeps } from './_core.js';

/** 与 core `skills.js` 的目录契约一致（小写字母/数字/连字符，≤64） */
export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function renderSkill(_args, value) {
  const name = String((value && value.name) || '');
  const content = String((value && value.content) || '');
  return `<skill_content name="${name}">\n${content}\n</skill_content>`;
}

export const tool = defineTool({
  name: 'skill',
  description:
    '读取一个本地技能的完整说明（system 里只列了 name 与 description，正文在这里按需加载）。当任务与某个技能的描述匹配时，先调用本工具读取完整说明再照做；name 必须与「可用技能」清单里的一字不差。示例：skill({"name":"literature-review"})。',
  parameters: {
    name: {
      type: 'string',
      required: true,
      description: '技能名（小写字母/数字/连字符），例如 "literature-review"、"paper-deep-read"',
    },
  },
  outputSchema: {
    type: 'object',
    required: ['name', 'description', 'content', 'ui'],
    properties: {
      name: { type: 'string' },
      description: { type: 'string' },
      content: { type: 'string' },
      ui: { type: 'object' },
    },
  },
  async execute(args, ctx = {}) {
    const name = String((args && args.name) == null ? '' : args.name).trim();
    if (!name) throw new AppError('E_BAD_REQUEST', '缺少技能名 name（例如 "literature-review"）');
    if (!SKILL_NAME_RE.test(name)) {
      throw new AppError(
        'E_BAD_REQUEST',
        `技能名不合法：${name}（只允许小写字母、数字、连字符，且以字母或数字开头，≤64 字符）`,
      );
    }

    const deps = await resolveDeps(ctx, 'skills', ['getSkill']);
    const skill = await deps.getSkill(name);
    if (!skill) {
      throw new AppError(
        'E_NOT_FOUND',
        `没有名为 ${name} 的技能：请按 system 中「可用技能」清单里的 name 原样调用`,
      );
    }

    const skillCfg = (config.chat && config.chat.skill) || {};
    const maxContentChars = Number.isFinite(Number(skillCfg.maxContentChars))
      ? Number(skillCfg.maxContentChars)
      : 20000;

    const description = String(skill.description || '');
    let content = String(skill.content || '');
    let truncated = false;
    if (content.length > maxContentChars) {
      content = content.slice(0, maxContentChars);
      truncated = true;
    }
    const outName = String(skill.name || name);

    return {
      name: outName,
      description,
      content,
      truncated,
      chars: content.length,
      // 只放 UI 要的字段（§4.2）
      ui: { kind: 'skill', name: outName, description, chars: content.length },
    };
  },
  render: renderSkill,
});
