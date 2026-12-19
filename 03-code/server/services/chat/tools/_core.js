/**
 * 研究能力工具（子代理 B）与内核（子代理 A）之间的**唯一接口层**。
 *
 * 为什么用动态 import 而不是顶层静态 import：
 *   B 的五个工具先于 A 的 core 模块落地。静态 import 一个还不存在的文件会让整个
 *   `tools/index.js` 模块图加载失败 —— 连带 server 启动、以及所有无关单测一起崩。
 *   改成「执行到该工具时才加载」后，core 未就绪只表现为一次可读的工具错误
 *   （模型看到「模块尚未实现」，循环继续），而不是进程级故障。
 *
 * 依赖注入（单测用）：每个工具都支持 `ctx.deps[<key>]` 直接覆盖对应 core 模块，
 * 键名见下面的 CORE_MODULES。例如：
 *   await tool.execute({...}, { deps: { todoStore: { normalizeTodos, readTodo } } })
 * 这样单测不需要 DB、不需要 LLM，也不依赖 A 的进度。
 */

import { AppError } from '../../../errors.js';

/**
 * 工具 → core 模块（相对本文件所在目录 `services/chat/tools/`）。
 * 键名同时是 `ctx.deps` 的注入键。
 */
export const CORE_MODULES = {
  todoStore: '../todo-store.js',
  skills: '../skills.js',
  subagent: '../subagent.js',
  workflow: '../workflow.js',
  sessionSearch: '../session-search.js',
};

/**
 * 加载一个 core 模块（ESM 自身有缓存，这里不另做缓存 —— 失败后 A 补上文件即可重试）。
 * @param {keyof CORE_MODULES} key
 * @returns {Promise<Object>} 模块命名空间
 */
export async function loadCoreModule(key) {
  const spec = CORE_MODULES[key];
  if (!spec) throw new AppError('E_INTERNAL', `未登记的 core 模块：${String(key)}`);
  try {
    return await import(spec);
  } catch (e) {
    const code = e && (e.code || e.name);
    if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') {
      // 测试里绝不应走到这里（测试必须注入 deps）；生产里这是一次可恢复的工具失败。
      throw new AppError(
        'E_INTERNAL',
        `该工具依赖的内核模块 ${spec} 尚未实现（由内核子代理 A 提供），当前不可用`,
      );
    }
    throw e;
  }
}

/**
 * 取一个 core 模块：优先用调用方注入的 `ctx.deps[key]`，否则动态加载。
 * @param {Object} ctx 工具上下文（pipeline 传的 toolCtx，或单测的 fake ctx）
 * @param {keyof CORE_MODULES} key
 * @param {string[]} [requiredFns] 必须存在的函数名（缺失 = A/B 接口没对齐，响亮失败）
 * @returns {Promise<Object>}
 */
export async function resolveDeps(ctx, key, requiredFns = []) {
  const injected = ctx && ctx.deps && ctx.deps[key];
  const mod = injected || (await loadCoreModule(key));
  for (const fn of requiredFns) {
    if (typeof mod[fn] !== 'function') {
      throw new AppError('E_INTERNAL', `core 模块 ${key} 缺少函数 ${fn}（A/B 接口未对齐，请核对设计文档 §5）`);
    }
  }
  return mod;
}

/**
 * 把事件转发给 SSE（`toolCtx.emit(event, payload)`）。
 * 事件通道坏掉不能反过来让工具失败，所以这里吞掉 emit 自身的异常。
 * @returns {boolean} 是否成功交给事件通道
 */
export function emit(ctx, event, payload) {
  if (!ctx || typeof ctx.emit !== 'function') return false;
  try {
    ctx.emit(event, payload);
    return true;
  } catch {
    return false;
  }
}

/** 数字参数收敛到区间（core 侧的 limit/maxChars 都用它，避免各处重复写 Math.max/min） */
export function clampInt(value, { min, max, fallback }) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

/** 进程内自增序号：给没有 core id 的卡片兜底（不参与持久化语义） */
let seq = 0;
export function localId(prefix) {
  seq += 1;
  return `${prefix}_${Date.now().toString(36)}_${seq.toString(36)}`;
}
