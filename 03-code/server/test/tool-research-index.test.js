/**
 * tools/index.js 单测：ALL_TOOLS 注册表、buildTools 的 unknown/disabled 语义、
 * 默认 8 项（设计 §7）以及「5 个研究工具都出现且 unknown 为空」。
 *
 * 全程只读 config，不改配置文件；开关测试临时改内存里的 config 并在 finally 恢复。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../config.js';
import { ALL_TOOLS, PAGE_IMAGE_STATUS, buildTools } from '../services/chat/tools/index.js';

const RESEARCH_TOOLS = ['todo_write', 'skill', 'subagent', 'workflow', 'session_search'];
const LIT_TOOLS = ['lit_search', 'lit_read', 'lit_translation'];

test('ALL_TOOLS：5 个研究工具 + 既有 lit_* 都在，且 schema 名字与键一致', () => {
  for (const name of [...LIT_TOOLS, ...RESEARCH_TOOLS]) {
    assert.ok(ALL_TOOLS[name], `ALL_TOOLS 缺少 ${name}`);
    assert.equal(ALL_TOOLS[name].name, name);
    assert.equal(ALL_TOOLS[name].schema.function.name, name);
    assert.equal(ALL_TOOLS[name].schema.function.parameters.additionalProperties, false);
  }
  assert.equal(typeof ALL_TOOLS.lit_update_note, 'object');
});

test('默认配置：buildTools(chat.tools) 注册 8 项、unknown 为空且含 5 个研究工具', () => {
  const names = config.chat.tools;
  assert.equal(names.length, 8, `默认工具应为 8 项，实际 ${names.length}: ${names.join(',')}`);

  const { tools, unknown, disabled } = buildTools(names);
  assert.deepEqual(unknown, []);
  assert.deepEqual(disabled, []);
  assert.equal(tools.length, 8);
  assert.deepEqual(tools.map((t) => t.name), names);
  for (const name of RESEARCH_TOOLS) {
    assert.ok(tools.some((t) => t.name === name), `默认清单缺少 ${name}`);
  }
});

test('buildTools：未实现的工具名进 unknown，不影响已解析的工具', () => {
  const { tools, unknown, disabled } = buildTools(['lit_search', 'nope', 'todo_write']);
  assert.deepEqual(unknown, ['nope']);
  assert.deepEqual(tools.map((t) => t.name), ['lit_search', 'todo_write']);
  assert.deepEqual(disabled, []);
});

test('buildTools：空/非数组清单返回空结果', () => {
  assert.deepEqual(buildTools([]), { tools: [], unknown: [], disabled: [] });
  assert.deepEqual(buildTools(undefined), { tools: [], unknown: [], disabled: [] });
  assert.deepEqual(buildTools('lit_search'), { tools: [], unknown: [], disabled: [] });
});

test('enabled=false：研究工具进 disabled（不进 unknown，也不进 tools），配置恢复后复原', () => {
  const sections = {
    todo_write: 'todo',
    skill: 'skill',
    subagent: 'subagent',
    workflow: 'workflow',
    session_search: 'sessionSearch',
  };
  for (const [toolName, section] of Object.entries(sections)) {
    const original = config.chat[section];
    config.chat[section] = { ...(original || {}), enabled: false };
    try {
      const { tools, unknown, disabled } = buildTools(config.chat.tools);
      assert.deepEqual(unknown, [], `${toolName}: unknown 必须为空`);
      assert.ok(disabled.includes(toolName), `${toolName} 应出现在 disabled`);
      assert.ok(!tools.some((t) => t.name === toolName), `${toolName} 不应出现在 tools`);
      assert.equal(tools.length, 7);
    } finally {
      config.chat[section] = original;
    }
  }

  // 恢复后必须回到 8 项，证明没有残留改动
  assert.equal(buildTools(config.chat.tools).tools.length, 8);
});

test('lit_* 不受研究工具 enabled 开关影响（由 chat.tools 清单控制）', () => {
  const original = config.chat.todo;
  config.chat.todo = { ...(original || {}), enabled: false };
  try {
    const { tools } = buildTools(['lit_search', 'lit_read', 'lit_translation', 'todo_write']);
    assert.deepEqual(tools.map((t) => t.name), ['lit_search', 'lit_read', 'lit_translation']);
  } finally {
    config.chat.todo = original;
  }
});

test('PAGE_IMAGE_STATUS：默认关闭（chat.pageImage.enabled 不是 true）', () => {
  assert.equal(typeof PAGE_IMAGE_STATUS, 'object');
  assert.equal(typeof PAGE_IMAGE_STATUS.registered, 'boolean');
  if (config.chat.pageImage?.enabled !== true) {
    assert.equal(PAGE_IMAGE_STATUS.registered, false);
    assert.match(PAGE_IMAGE_STATUS.reason, /pageImage\.enabled/);
    assert.equal(ALL_TOOLS.lit_page_image, undefined);
  }
});
