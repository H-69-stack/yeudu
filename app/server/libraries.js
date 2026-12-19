/**
 * 文献库注册表（多库集成 · 唯一事实源）。
 *
 * 背景：本系统最初只服务「Agent 工作流」一份清单（现 477 条 / 23 专题，编号形如 4.13）。
 * 现在要把 D:\A-knowledge 下其余 8 份文献清单并入同一个 Web 工作台，
 * 而这些清单**编号互相重号**（都有 1.1 / 1 / 2 …），而 works.no 是全局 UNIQUE。
 *
 * 解决口径（不做 works 表重建，避免动 6 张子表的外键）：
 *   · 每个库有稳定 key（agentwf / aiagent / ml / dl / sp / fd / ring / roll / light）；
 *   · 默认库 agentwf 的 `no` 保持原样（"4.13"），向后兼容既有存量数据（v4 时 424 行、v5 后 477 行）、
 *     21 个已下载 PDF 文件名与既有 URL；
 *   · 其余库在导入时把 `no` 写成 `<PREFIX><原编号>`，例如 "ML-1.1"、"SP-3"
 *     （只含 [A-Z0-9.-]，Windows 文件名与 URL 双安全）；
 *   · 原文编号另存 works.display_no（"1.1"），前端展示/复制用它。
 *
 * 约定：本文件只读配置与文件系统，不碰数据库（计数由 artworks.getStats 负责）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { AppError } from './errors.js';
import { config, paths } from './config.js';

export const DEFAULT_LIBRARY = 'agentwf';

/** 侧栏研究板块分组（按用户 8 大核心板块 + 应用领域组织 12 库） */
export const LIBRARY_GROUPS = [
  { key: 'core', label: '核心方法与理论' },
  { key: 'compress', label: '压缩、量化与边缘' },
  { key: 'llm_agent', label: '大模型与智能体' },
  { key: 'domain', label: '应用领域 · PHM 与带电摩擦副' },
];

const GROUP_LABEL_MAP = new Map(LIBRARY_GROUPS.map((g) => [g.key, g.label]));

/**
 * 库定义。`csvRel` 相对「库根目录」（默认 = 03-code 的上两级，即 D:\A-knowledge）。
 * profile 决定用哪套列适配器解析 CSV（见 services/importer.js）：
 *   agent  = 编号,专题,作者,标题,年份,出处,类型,贡献定位 (+ arXiv/DOI/ISBN/链接/数据来源)
 *   signal = 编号,子领域,年份,标题,中文标题,作者,出处,DOI,贡献定位,核验状态
 *   dl     = 序号,主题,英文标题,中文标题,作者,年份,出处,类型,贡献定位,备注
 *   light  = 编号,子领域,年份,标题,中文译名/术语,作者,出处,类型,层级,DOI,下载链接,贡献定位,核验状态
 */
const DEFS = [
  // —— 核心方法与理论 ——
  {
    key: 'sp',
    label: '信号处理',
    short: 'SP',
    prefix: 'SP-',
    profile: 'signal',
    group: 'core',
    csvRel: 'Signal processing/signal_processing_bibliography.csv',
    description: '信号处理参考文献（含中文标题、DOI、核验状态）',
  },
  {
    key: 'ml',
    label: '机器学习',
    short: 'ML',
    prefix: 'ML-',
    profile: 'agent',
    group: 'core',
    csvRel: '机器学习/机器学习文献清单.csv',
    description: '机器学习文献清单（按专题分节）',
  },
  {
    key: 'dl',
    label: '深度学习与神经网络',
    short: 'DL',
    prefix: 'DL-',
    profile: 'dl',
    group: 'core',
    csvRel: '深度学习与神经网络/深度学习与神经网络_文献清单.csv',
    description: '深度学习与神经网络清单（含中文标题与备注）',
  },
  {
    key: 'algo',
    label: '人工智能算法',
    short: 'ALGO',
    prefix: 'ALGO-',
    profile: 'agent',
    group: 'core',
    csvRel: '人工智能算法/人工智能算法文献清单.csv',
    description: '启发式搜索、规划、组合优化、演化/群智能、博弈与决策算法清单（待扩充）',
  },
  // —— 压缩、量化与边缘 ——
  {
    key: 'quant',
    label: '量化与量化推理',
    short: 'QNT',
    prefix: 'QNT-',
    profile: 'agent',
    group: 'compress',
    csvRel: '量化与量化推理/量化与量化推理文献清单.csv',
    description: 'PTQ/QAT、低比特、FP8/FP4、KV-Cache 量化与量化推理内核/引擎清单（待扩充）',
  },
  {
    key: 'light',
    label: '轻量化与边缘部署',
    short: 'LW',
    prefix: 'LW-',
    profile: 'light',
    group: 'compress',
    csvRel: '量化与边缘部署/轻量化与边缘部署_文献清单.csv',
    description: '轻量化与边缘部署清单（中文术语串、DOI、下载链接、核验状态）',
  },
  // —— 大模型与智能体 ——
  {
    key: 'llm',
    label: '大模型基础与推理',
    short: 'LLM',
    prefix: 'LLM-',
    profile: 'agent',
    group: 'llm_agent',
    csvRel: '大模型基础与推理/大模型基础与推理文献清单.csv',
    description: 'LLM 架构、预训练/缩放、后训练对齐、长上下文与推理服务系统清单（待扩充）',
  },
  {
    key: 'aiagent',
    label: 'AI Agent',
    short: 'AIA',
    prefix: 'AIA-',
    profile: 'agent',
    group: 'llm_agent',
    csvRel: 'agent/AI_Agent文献清单.csv',
    description: 'AI Agent 专题清单（按专题分节，与默认库同构）',
  },
  {
    key: 'agentwf',
    label: 'Agent 工作流',
    short: 'AGT',
    prefix: '',
    profile: 'agent',
    group: 'llm_agent',
    csvRel: 'agent工作流优化/Agent工作流文献清单.csv',
    description: '默认库：本仓库 477 条清单（23 专题），含 arXiv/DOI/ISBN 与已下载 PDF',
  },
  // —— 应用领域 · PHM 与带电摩擦副 ——
  {
    key: 'fd',
    label: '故障诊断',
    short: 'FD',
    prefix: 'FD-',
    profile: 'signal',
    group: 'domain',
    csvRel: '故障诊断/fault_diagnosis_bibliography.csv',
    description: '故障诊断参考文献（含中文标题、DOI、核验状态）',
  },
  {
    key: 'ring',
    label: '导电滚环故障诊断',
    short: 'RING',
    prefix: 'RING-',
    profile: 'agent',
    group: 'domain',
    csvRel: '带电摩擦副/导电滚环/导电滚环故障诊断文献清单.csv',
    description: '带电摩擦副 · 导电滚环故障诊断清单',
  },
  {
    key: 'roll',
    label: '滚环故障诊断',
    short: 'ROLL',
    prefix: 'ROLL-',
    profile: 'agent',
    group: 'domain',
    csvRel: '带电摩擦副/导电滚环/滚环故障诊断文献清单.csv',
    description: '带电摩擦副 · 滚环故障诊断清单（含长专题名）',
  },
];

/**
 * 库根目录：默认取 03-code 的上两级（D:\A-knowledge）。
 * 可用 config.libraries.rootDir 覆盖（相对项目根或绝对路径）。
 * @returns {string} 绝对路径
 */
export function libraryRoot() {
  const raw = String((config.libraries && config.libraries.rootDir) || '').trim();
  if (!raw) return path.resolve(paths.root, '..', '..');
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(paths.root, raw);
}

/**
 * @typedef {{key:string,label:string,short:string,prefix:string,profile:string,
 *   description:string,csvRel:string,csvPath:string,csvExists:boolean,default:boolean}} LibraryDef
 */

/** @returns {LibraryDef[]} */
export function libraryDefs() {
  const root = libraryRoot();
  return DEFS.map((d) => {
    const csvPath = path.resolve(root, d.csvRel);
    let csvExists = false;
    try {
      csvExists = fs.statSync(csvPath).isFile();
    } catch {
      csvExists = false;
    }
    return { ...d, groupLabel: GROUP_LABEL_MAP.get(d.group) || '', csvPath, csvExists, default: d.key === DEFAULT_LIBRARY };
  });
}

/** @returns {string[]} */
export function libraryKeys() {
  return DEFS.map((d) => d.key);
}

/** @param {string} key @returns {LibraryDef|null} */
export function getLibraryDef(key) {
  const k = String(key || '').trim();
  const d = DEFS.find((x) => x.key === k);
  if (!d) return null;
  return libraryDefs().find((x) => x.key === d.key) || null;
}

/** 严格取库定义（非法 key 抛 E_BAD_REQUEST） */
export function requireLibrary(key) {
  const def = getLibraryDef(key);
  if (!def) {
    throw new AppError('E_BAD_REQUEST', `未知文献库：${key}`, { key, allowed: libraryKeys() });
  }
  return def;
}

/**
 * 解析请求里的库作用域：
 *   undefined/'' → 默认库（DEFAULT_LIBRARY）
 *   'all'        → 全部库（allowAll=false 时抛错）
 *   合法 key      → 该库
 * @returns {{key:string, all:boolean, def:LibraryDef|null, defs:LibraryDef[]}}
 */
export function parseLibraryScope(raw, { allowAll = true } = {}) {
  const v = String(raw == null ? '' : raw).trim();
  if (!v || v === DEFAULT_LIBRARY) {
    const def = requireLibrary(DEFAULT_LIBRARY);
    return { key: DEFAULT_LIBRARY, all: false, def, defs: [def] };
  }
  if (v === 'all') {
    if (!allowAll) throw new AppError('E_BAD_REQUEST', '该接口不支持全库范围（all）', { key: v });
    return { key: 'all', all: true, def: null, defs: libraryDefs() };
  }
  const def = requireLibrary(v);
  return { key: def.key, all: false, def, defs: [def] };
}

/** 原文编号 → 全局唯一的 works.no */
export function buildNo(libraryKey, rawNo) {
  const def = requireLibrary(libraryKey);
  const raw = String(rawNo == null ? '' : rawNo).trim();
  if (!raw) return '';
  return def.prefix ? `${def.prefix}${raw}` : raw;
}

/** works.no → 原文编号（显示用） */
export function stripNoPrefix(no, libraryKey) {
  const key = libraryKey || libraryOfNo(no);
  const def = getLibraryDef(key);
  const text = String(no == null ? '' : no);
  if (!def || !def.prefix) return text;
  return text.startsWith(def.prefix) ? text.slice(def.prefix.length) : text;
}

/** 由 works.no 反推所属库（前缀命中优先，否则归默认库） */
export function libraryOfNo(no) {
  const text = String(no == null ? '' : no);
  for (const d of DEFS) {
    if (d.prefix && text.startsWith(d.prefix)) return d.key;
  }
  return DEFAULT_LIBRARY;
}

/**
 * 库内排序键：section_no + 序号/100000，单列 REAL 可走索引。
 * 例：4.13 → 4.00013；SP-3 的第 2 节第 3 条 → 2.00003。
 */
export function computeSortNo(sectionNo, seq) {
  const s = Number(sectionNo);
  const n = Number(seq);
  const sec = Number.isFinite(s) ? s : 0;
  const ord = Number.isFinite(n) ? n : 0;
  return Number((sec + ord / 100000).toFixed(5));
}

/** 库的短标签（UI 芯片用）：'ML' / 'AGT' */
export function libraryShort(key) {
  const def = getLibraryDef(key);
  return def ? def.short : String(key || '').toUpperCase();
}

/** 全库清单（含缺失 CSV 的告警与研究分组，供 /api/libraries 用） */
export function libraryCatalog() {
  return libraryDefs().map((d) => ({
    key: d.key,
    label: d.label,
    short: d.short,
    prefix: d.prefix,
    profile: d.profile,
    group: d.group || 'other',
    groupLabel: d.groupLabel || '',
    description: d.description,
    csvPath: d.csvPath,
    csvRel: d.csvRel,
    csvExists: d.csvExists,
    isDefault: d.default,
  }));
}
