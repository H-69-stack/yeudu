/**
 * 工具调用「文本形态」的解析与清理（兜底）。
 *
 * 背景（2026-11-10 现场，chat 8 / msg 156、158）：deepseek-chat 在**请求没带 tools**
 * 的收尾轮里，会把原生工具调用按训练格式写进正文：
 *
 *   <｜｜DSML｜｜ calls>
 *   <｜｜DSML｜｜ invoke name="lit_read">
 *   <｜｜DSML｜｜ parameter name="no" string="true">4.4</｜｜DSML｜｜ parameter>
 *   </｜｜DSML｜｜ invoke>
 *   </｜｜DSML｜｜ calls>
 *
 * 这段文本以前会被当成最终回答落库，并在下一轮被模型模仿 → 整个会话卡死。
 * 本模块不依赖具体 provider，做三件事：
 *   1) parseToolSyntax：把标记还原成 {name, arguments}，交给循环继续执行；
 *   2) stripToolSyntax：正文/历史落库前清掉标记（含被截断的半截块）；
 *   3) createToolSyntaxGate：流式输出时先按住疑似标记，确认不是标记再放行，避免 UI 闪出原文。
 */

/** 一或两个竖线（全角/半角），允许中间有空格 */
const BARS = '[|｜](?:\\s*[|｜])?';
/** 标记方言：现场见到 DSML；模型/前端转写也会出现 DSLM */
const NAME = '(?:DSML|DSLM)';

/** 开标记：`<｜｜DSML｜｜ calls>`、`<||DSML|| calls>`、`<|DSML|>` 都认 */
function openTag(name) {
  return `<\\s*${BARS}\\s*${NAME}\\s*${BARS}\\s*${name}\\b[^>]*>`;
}

/** 闭标记：`</｜｜DSML｜｜ calls>` */
function closeTag(name) {
  return `<\\s*/\\s*${BARS}\\s*${NAME}\\s*${BARS}\\s*${name}\\s*>`;
}

function callsBlockPattern() {
  return new RegExp(`${openTag('calls')}([\\s\\S]*?)${closeTag('calls')}`, 'gi');
}

/** 注意：第 1 组是开标记本身（属性在里面），第 2 组才是内部内容 */
function invokePattern() {
  return new RegExp(`(${openTag('invoke')})([\\s\\S]*?)${closeTag('invoke')}`, 'gi');
}

function parameterPattern() {
  return new RegExp(`(${openTag('parameter')})([\\s\\S]*?)${closeTag('parameter')}`, 'gi');
}

/** 读属性值（`name="lit_read"` / `string="true"`），没写返回 '' */
function attr(attrs, name) {
  const m = new RegExp(`${name}\\s*=\\s*["']([^"']*)["']`, 'i').exec(String(attrs || ''));
  return m ? m[1] : '';
}

/**
 * 参数值解码：`string="false"` 表示原始类型（数字/布尔/JSON），`string="true"` 表示字符串。
 * 属性缺失时先试 JSON，失败就按字符串 —— 宁可让工具收到 "3" 也不要丢值。
 */
function decodeParamValue(raw, stringAttr) {
  const value = String(raw == null ? '' : raw).trim();
  if (String(stringAttr).toLowerCase() === 'true') return value;
  if (!value) return '';
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** 从 `<invoke>` 的属性和内部参数块还原一个调用；没有 name 视为无效 */
function callFromInvoke(invokeAttrs, body) {
  const name = attr(invokeAttrs, 'name').trim();
  if (!name) return null;
  const args = {};
  const re = parameterPattern();
  let m;
  while ((m = re.exec(String(body || ''))) !== null) {
    const key = attr(m[1], 'name').trim();
    if (!key) continue;
    args[key] = decodeParamValue(m[2], attr(m[1], 'string'));
  }
  return { name, arguments: args };
}

function parseInvokes(inner) {
  const out = [];
  const re = invokePattern();
  let m;
  while ((m = re.exec(String(inner || ''))) !== null) {
    const call = callFromInvoke(m[1], m[2]);
    if (call) out.push(call);
  }
  return out;
}

/** 只收拾标记留下的空行，不动正常排版 */
function normalizeText(text) {
  return String(text == null ? '' : text)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 解析正文里的工具调用标记。
 *
 * @param {string} text 模型返回的正文
 * @returns {{calls:Array<{name:string, arguments:Object}>, cleanText:string}|null}
 *   没有可执行调用时返回 null（普通正文不要误伤）
 */
export function parseToolSyntax(text) {
  const src = String(text == null ? '' : text);
  if (!src || !/DSM|DSL/i.test(src)) return null;

  const calls = [];
  let foundBlock = false;
  const clean = src.replace(callsBlockPattern(), (_whole, inner) => {
    foundBlock = true;
    calls.push(...parseInvokes(inner));
    return '';
  });

  // 没有外层 <calls> 包装时，直接扫 invoke 块（有的模型会省掉 wrapper）
  if (!foundBlock) {
    const loose = parseInvokes(src);
    if (!loose.length) return null;
    calls.push(...loose);
    return { calls, cleanText: normalizeText(src.replace(invokePattern(), '')) };
  }
  if (!calls.length) return null;
  return { calls, cleanText: normalizeText(clean) };
}

/** 是否含工具调用标记（用于日志/断言，不用于展示） */
export function hasToolSyntax(text) {
  return /DSM|DSL/i.test(String(text == null ? '' : text));
}

/**
 * 清掉正文里的工具调用标记，返回可读正文。
 * 处理三种形态：完整块、无 wrapper 的 invoke 块、被截断的半截块。
 */
export function stripToolSyntax(text) {
  let out = String(text == null ? '' : text);
  if (!out) return '';
  if (!hasToolSyntax(out)) return out.trim();

  // ① 完整块（外层 calls / 裸 invoke）
  out = out.replace(callsBlockPattern(), '');
  out = out.replace(invokePattern(), '');
  // ② 半截块：从残留的开标记一直吃到结尾（流式被截断时常见）
  out = out.replace(new RegExp(`${openTag('calls')}[\\s\\S]*$`, 'i'), '');
  // ③ 残留的任意 DSML 标记（参数开/闭标签等）
  out = out.replace(
    new RegExp(`<\\s*/?\\s*${BARS}\\s*${NAME}\\s*${BARS}[^>]*>`, 'gi'),
    '',
  );
  return normalizeText(out);
}

/** 文本可能以这些前缀开头；按住到能判定为止 */
const DSL_PREFIXES = ['<|DSML', '<||DSML', '<|DSLM', '<||DSLM'];

/** 归一化后是否仍可能是工具标记的前缀（用于尽快放行普通 HTML/数学文本） */
function couldBeMarker(text) {
  const norm = String(text == null ? '' : text)
    .replace(/\s+/g, '')
    .replace(/｜/g, '|')
    .toUpperCase();
  if (!norm.startsWith('<')) return false;
  return DSL_PREFIXES.some((p) => p.startsWith(norm) || norm.startsWith(p));
}

/**
 * 流式输出闸门：遇到 `<` 起头的片段先按住，能判定不是工具标记就立刻放行，
 * 确认是标记就交给调用方 drop（或在本轮结束时 strip 掉再放行）。
 *
 * 按住只发生在「`<` + 可能像标记的后续字符」这一小段，正常回答（含 HTML 片段）
 * 最多延迟一个 chunk，不会被吞字。
 *
 * @param {(s:string)=>void} [onDelta]
 */
export function createToolSyntaxGate(onDelta) {
  let buf = '';
  let holding = false;
  let dropped = false;
  const emit = (s) => {
    if (s && onDelta) onDelta(s);
  };
  const release = (raw) => {
    const held = buf;
    buf = '';
    holding = false;
    if (!held) return;
    const out = raw ? held : stripToolSyntax(held);
    if (out) emit(out);
  };

  return {
    push(delta) {
      if (dropped) return;
      const s = String(delta == null ? '' : delta);
      if (!s) return;
      if (holding) {
        buf += s;
        // 太长就不是标记（或模型在写很长的 HTML/公式），直接放行，避免整轮被按住
        if (buf.length > 4096) release(true);
        else if (!couldBeMarker(buf)) release(true);
        return;
      }
      const i = s.indexOf('<');
      if (i === -1) {
        emit(s);
        return;
      }
      const rest = s.slice(i);
      // 孤立的 '<' 先按住（下一 chunk 可能补上标记名）；'< b' 这种普通小于号直接放行
      const tail = rest === '<' || /^<\s*[|｜/a-zA-Z!?]/.test(rest);
      if (!tail) {
        emit(s);
        return;
      }
      if (i > 0) emit(s.slice(0, i));
      buf = rest;
      holding = true;
    },
    /** 本轮结束：不是工具调用就把按住的内容（去掉标记后）放出去 */
    finish() {
      if (!dropped) release(false);
      buf = '';
      holding = false;
    },
    /** 确认是工具调用：丢弃按住的内容，不污染 UI/正文 */
    drop() {
      dropped = true;
      buf = '';
      holding = false;
    },
  };
}
