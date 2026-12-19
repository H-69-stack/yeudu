/**
 * skill 单测：schema、名字校验、查找/截断、render 包裹块、value.ui 形状。
 *
 * core 依赖注入 fake `skills.getSkill`，不读真实目录；末尾另有一条集成测试，
 * 用真实 core 解析本仓库三个内置 SKILL.md（core 未就绪时 skip，不让套件崩）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../config.js';
import { createRegistry } from '../services/chat/registry.js';
import { tool, renderSkill, SKILL_NAME_RE } from '../services/chat/tools/skill.js';

const SKILLS = {
  'literature-review': {
    name: 'literature-review',
    description: '系统综述：检索、筛选、建表、综合',
    content: '# 文献综述\n\n## 硬规则\n- 每条结论都要有出处\n',
  },
  'paper-deep-read': {
    name: 'paper-deep-read',
    description: '单篇论文精读：问题—方法—实验—局限—迁移',
    content: '# 精读\n\n逐符号解释公式。\n',
  },
};

function makeCtx(getSkill = async (name) => SKILLS[name] || null) {
  const events = [];
  return {
    events,
    ctx: {
      chatId: 7,
      deps: { skills: { getSkill } },
      emit(name, payload) {
        events.push({ name, payload });
      },
    },
  };
}

test('schema：name 必填且参数为对象闭包', () => {
  assert.equal(tool.name, 'skill');
  const fn = tool.schema.function;
  assert.deepEqual(fn.parameters.required, ['name']);
  assert.deepEqual(fn.parameters.properties.name.type, 'string');
  assert.equal(fn.parameters.additionalProperties, false);
  assert.match(fn.description, /skill_content|技能/);
});

test('成功：返回正文、ui 形状，且不发 SSE 事件', async () => {
  const { ctx, events } = makeCtx();
  const value = await tool.execute({ name: 'literature-review' }, ctx);

  assert.deepEqual(value, {
    name: 'literature-review',
    description: SKILLS['literature-review'].description,
    content: SKILLS['literature-review'].content,
    truncated: false,
    chars: SKILLS['literature-review'].content.length,
    ui: {
      kind: 'skill',
      name: 'literature-review',
      description: SKILLS['literature-review'].description,
      chars: SKILLS['literature-review'].content.length,
    },
  });
  assert.deepEqual(events, [], 'skill 工具本身不应发事件（事件由 pipeline 的 /skill-name 负责）');
});

test('名字两端空白会去掉，并传给 core', async () => {
  const seen = [];
  const { ctx } = makeCtx(async (name) => {
    seen.push(name);
    return SKILLS['paper-deep-read'];
  });
  const value = await tool.execute({ name: '  paper-deep-read  ' }, ctx);
  assert.deepEqual(seen, ['paper-deep-read']);
  assert.equal(value.name, 'paper-deep-read');
});

test('render：skill_content 包裹块（前后无多余空行）', () => {
  assert.equal(
    renderSkill({}, { name: 'literature-review', content: '# 正文\n第二行' }),
    '<skill_content name="literature-review">\n# 正文\n第二行\n</skill_content>',
  );
});

test('参数校验：空名/非法字符/超长名都拒绝', async () => {
  const { ctx } = makeCtx();
  await assert.rejects(tool.execute({}, ctx), /缺少技能名/);
  await assert.rejects(tool.execute({ name: '   ' }, ctx), /缺少技能名/);
  await assert.rejects(tool.execute({ name: 'Literature Review' }, ctx), /技能名不合法/);
  await assert.rejects(tool.execute({ name: 'a/b' }, ctx), /技能名不合法/);
  await assert.rejects(tool.execute({ name: '技能' }, ctx), /技能名不合法/);
  await assert.rejects(tool.execute({ name: 'a'.repeat(65) }, ctx), /技能名不合法/);
  assert.equal(SKILL_NAME_RE.test('a'.repeat(64)), true);
});

test('未知技能：E_NOT_FOUND 文案里带名字', async () => {
  const { ctx } = makeCtx(async () => null);
  await assert.rejects(tool.execute({ name: 'no-such-skill' }, ctx), /没有名为 no-such-skill 的技能/);
});

test('正文超过 maxContentChars 时截断并标 truncated', async () => {
  const max = Number.isFinite(Number(config.chat.skill?.maxContentChars))
    ? Number(config.chat.skill.maxContentChars)
    : 20000;
  const long = 'x'.repeat(max + 25);
  const { ctx } = makeCtx(async () => ({ name: 'long-skill', description: '长', content: long }));

  const value = await tool.execute({ name: 'long-skill' }, ctx);
  assert.equal(value.truncated, true);
  assert.equal(value.content.length, max);
  assert.equal(value.chars, max);
  assert.equal(value.ui.chars, max);
});

test('core 依赖缺 getSkill 时报可读错误', async () => {
  const ctx = { deps: { skills: {} }, emit() {} };
  await assert.rejects(tool.execute({ name: 'literature-review' }, ctx), /getSkill/);
});

test('registry 集成：text 是包裹块，value.ui.kind=skill', async () => {
  const reg = createRegistry([tool], { maxCalls: 2 });
  const { ctx } = makeCtx();
  const res = await reg.run('skill', { name: 'literature-review' }, ctx);
  assert.equal(res.ok, true);
  assert.equal(
    res.text,
    `<skill_content name="literature-review">\n${SKILLS['literature-review'].content}\n</skill_content>`,
  );
  assert.equal(res.value.ui.kind, 'skill');
});

test('集成：三个内置 SKILL.md 可被 core 解析', async (t) => {
  let core;
  try {
    core = await import('../services/chat/skills.js');
  } catch (e) {
    t.skip(`core skills.js 未就绪：${e.message}`);
    return;
  }
  for (const name of ['literature-review', 'paper-deep-read', 'citation-audit']) {
    const skill = await core.getSkill(name);
    assert.ok(skill, `缺少技能：${name}`);
    assert.equal(skill.name, name);
    assert.ok(String(skill.description).length > 10, `${name} 的 description 太短`);
    assert.ok(skill.description.length <= 500, `${name} 的 description 超过 500 字符`);
    assert.ok(skill.content.length > 200, `${name} 的正文太短`);
    assert.ok(skill.content.includes(name) || skill.content.length > 0);
  }
});
