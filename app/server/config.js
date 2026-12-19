/**
 * 三层配置合并（§2 / §14）。
 * 优先级：env > data/secret.json > settings 表 > config.local.json > 内置默认。
 *
 * 设计约束：
 *  - 本文件是唯一读配置文件的地方；业务模块只 import { config }。
 *  - settings 表在 DB 打开后才可读，故分两阶段：loadConfig()（文件+env）→ applyDbSettings()。
 *  - 路径统一在这里 resolve，并且在这里创建目录（其余模块不创建目录）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const BUILTIN_DEFAULTS = {
  server: { port: 7317, host: '127.0.0.1', dbPath: 'data/app.db', logLevel: 'info', traceSampleRate: 1 },
  download: {
    downloadDir: 'storage/pdfs',
    layout: 'flat',
    maxBytes: 125829120,
    timeoutMs: 45000,
    concurrency: 2,
    maxRedirects: 5,
    unpaywallEmail: '',
    minPdfBytes: 8192,
    requestIntervalMs: 3000,
    // 出版商站点的礼貌间隔（arXiv 用上面的 3s；其它站点每条请求至少隔这么久），
    // 防止批量补 PDF 时在同一个站点上连点，触发反爬或「下载额度过量」提示。
    hostIntervalMs: 2000,
    // 上游 429/401/403/451 后，该站点在我们的进程内冷却多久不再自动请求（默认 30 分钟）
    blockCooldownMs: 1800000,
    maxAttempts: 3,
    // 浏览器扩展「零直连」入库（DESIGN §7）：只接受浏览器下载目录内的本机文件路径。
    // 留空 = 系统下载目录（os.homedir()/Downloads）；不参与 resolvePaths 的 ROOT 拼接。
    browserDownloadDir: '',
    importFromPath: {
      enabled: true,       // 总开关：关掉后 /asset/from-path 直接 415
      maxAgeMs: 86400000,  // 只接受 24h 内下载的文件（防「翻出很久以前的旧文件」误入库）
      move: false,         // 预留的服务端缺省；HTTP 接口按契约固定缺省 false（不跟随此键）
    },
  },
  translate: {
    engine: 'deepseek',
    // AI 精排（版面复核）单独用的引擎；留空 = 跟随 translate.engine。
    // 典型分工：翻译用千问（便宜），精排用 DeepSeek（结构判断更稳）。
    refineEngine: 'deepseek',
    // 精排专用模型名（留空 = 用 refineEngine 自己的 model）。同引擎想跑不同模型时填这里，
    // 例：翻译用同济 DeepSeek-V4.1-Flash，精排仍用同济但换成 GLM-5.3-Flash。
    refineModel: '',
    fallbackEngines: ['openai'],
    tgtLang: 'zh-CN',
    srcLang: 'auto',
    concurrency: 2,
    batchChars: 3000,
    batchItems: 6,
    temperature: 0.3,
    maxTokens: 4000,
  },
  chat: {
    provider: 'deepseek',
    model: 'deepseek-chat',
    // 引擎：'legacy' = 旧的「拼 prompt 单次检索」（回退通道）；'tools' = 参照 dsh 的工具循环
    engine: 'legacy',
    // tools 引擎的工具清单（名字与 dsh litagent 的 lit-*.ts 一致；没列出的工具模型看不到）
    tools: [
      'lit_search',
      'lit_read',
      'lit_translation',
      'todo_write',
      'skill',
      'session_search',
      'subagent',
      'workflow',
    ],
    maxToolCallsPerTurn: 30, // 每轮工具调用总次数上限（成本闸；用尽后进入收尾轮直接作答）
    maxToolRounds: 12,       // 工具循环最大轮数（要够跑完 skill→todo→检索→分段读原文）
    maxContinuations: 2,     // 单轮输出被 max_tokens 截断时自动续写的段数（长文档一次写不完）
    maxTurnMs: 900000,       // 整轮上限：含自动续写的长文档可能要 10 分钟以上
    // 每会话每工具的配额（跨轮；数据源是落库的工具调用日志）。例：{ lit_page_image: 20 }
    maxCallsPerSession: {
      todo_write: 20,
      skill: 8,
      session_search: 8,
      subagent: 4,
      workflow: 2,
    },
    // 上下文压缩（compaction）：工具循环每轮前检查，超过 triggerChars 就把
    // 「summary_upto 之后、最近 keepTurns*2 条之前」的消息压成八节摘要（见设计 §5）。
    compaction: {
      enabled: true,
      triggerChars: 24000,
      keepTurns: 4,
      maxSummaryChars: 1600,
      maxTokens: 1200,
      model: null, // null = 跟随 chat.model
    },
    // 待办清单（todo_write）：状态由工具返回值 + tool_calls.details 承载，不建表
    todo: { enabled: true, allowParallel: false, maxItems: 50 },
    // 技能（skill）：03-code/skills/<name>/SKILL.md，每次调用现扫、不缓存
    skill: { enabled: true, maxCatalogChars: 4000, maxContentChars: 20000 },
    // 子代理（subagent）：同步、只读、无递归；下面的预算都是硬闸
    subagent: { enabled: true, maxRounds: 3, maxToolCalls: 4, maxTokens: 1400, timeoutMs: 180000 },
    // 工作流（workflow）：node:vm 沙箱脚本编排多个子代理
    workflow: { enabled: true, maxAgents: 24, maxRuntimeMs: 300000, maxScriptChars: 20000 },
    // 会话检索（session_search）：走 messages_fts，FTS 不可用时降级 LIKE
    sessionSearch: { enabled: true, limit: 8, maxSnippetChars: 240, includeArchived: false },
    // 视觉通道（lit_page_image）：**默认关闭**（写/重工具默认关，与 dsh 一致）。
    // 打开需要同时满足：enabled=true、渲染器可解析（playwright + Chromium + pdf.js 资产面）、
    // 且名字出现在上面的 chat.tools 里。配额默认值见 pageImage.maxCallsPerSession。
    pageImage: {
      enabled: false,
      renderer: 'browser',
      pdfjsDir: '',           // 留空 = 自动解析本项目 node_modules 里的 pdfjs-dist 包根
      playwrightModule: '',   // 本项目不装 playwright；留空则先试 require('playwright')，失败即报 E_RENDERER_UNAVAILABLE
      renderTimeoutMs: 8000,  // 单页渲染超时；超时=失败（不当成空页）
      idleTimeoutMs: 300000,  // 空闲 5 分钟回收浏览器；0=不回收
      maxEdge: 1500,
      maxPixels: 1650000,
      jpegQuality: 0.85,
      maxCallsPerSession: 20, // 0 或负数 = 根本不注册该工具
      // 图片注入：渲染出的图必须以**用户消息**注入，模型才看得到
      // （生产适配器是 text-only 输出，只有用户消息能带图；见 docs/01-源码梳理.md:262）
      injectImages: true,
      maxInjectBytes: 5242880, // 单张上限 5MB，超了跳过并在上下文里说明
      maxInjectPerTurn: 4,     // 每轮最多注入 4 张
    },
    // 多模态输入/输出（用户上传图片/文件给模型看；工具产出图可下载）——见 02-design/多模态输入输出设计.md
    attachments: {
      maxPerMessage: 4, // 每用户消息最多携带的附件数
      maxBytes: 10485760, // 单文件存储上限 10 MiB
      maxEdgePx: 4096, // 图片长边像素上限（超出拒绝，不降采样）
      maxInjectBytes: 5242880, // 入模单图字节上限（与 pageImage.maxInjectBytes 对齐）
      maxInjectPerTurn: 4, // 入模每轮用户图数
      supported: ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf', 'text/plain', 'text/markdown'],
    },
    // 写工具总闸：**默认只读**（对齐 dsh 的 sandbox 默认 read-only）。开了也还要把工具列进 chat.tools
    allowWrite: false,
    // 单轮输出上限：精读讲解这类长文档一次要写 3-6k tokens，
    // 1600 会在表格/公式中途硬截断（deepseek-chat 上限 8192）
    maxTokens: 8000,
    temperature: 0.3,
    timeoutMs: 300000,
    historyTurns: 4,
    retrieveTopK: 24,
    retrieveChars: 8000,
    selectionChars: 2400,
    minKeywordHitRatio: 0.3,
    rewriteFallback: true,   // 0 命中且含中文时，允许用廉价档改写成英文关键词再检索一次
    mockChunkDelayMs: 260,   // 仅 mock 引擎：每块之间的延迟，用于演示流式与取消
  },
  budget: { dailyTokens: 800000, jobTokens: 300000 },
  // 多库集成：文献清单根目录。留空 = 03-code 的上两级（D:\A-knowledge），
  // 各研究文件夹的 CSV 都在这个目录下；相对路径相对项目根解析。
  libraries: { rootDir: '' },
  // 外部标识符补全（DOI / arXiv）。mailto 填上后 Crossref 会给礼貌池更稳的配额；
  // minTitleScore 越高越保守（0.96 表示标题二元组相似度必须 ≥96% 才采用）。
  enrich: {
    mailto: '',
    delayMs: 250,
    timeoutMs: 8000,
    minTitleScore: 0.96,
    arxivMinScore: 0.97,
    // 年份容忍度：默认 1（±1 年内）；版本/重印本批量补全时可临时调到 3~5
    yearTolerance: 1,
    maxBatch: 50,
  },
  // 内容简介（详情页「内容简介」卡）：由 LLM 依据题录 + 摘要生成 4–6 句中文导读。
  // concurrency 是单批并发；abstractConcurrency 是 Crossref 摘要抓取的并发；
  // arxivGapMs 是 arXiv 批量接口之间的礼貌间隔（官方要求 ≥3s）。
  intro: {
    provider: 'deepseek',
    model: 'deepseek-chat',
    temperature: 0.4,
    maxTokens: 700,
    timeoutMs: 90000,
    concurrency: 4,
    abstractConcurrency: 5,
    arxivGapMs: 3200,
    maxBatch: 200,
  },
  // 精选与最新（详情/列表的「最值得读的 10 篇」）：Crossref 被引次数 + 权威加权算 pick_score。
  // mailto 会拼进 Crossref 请求（礼貌池）；delayMs 是每个 DOI 之间的间隔。
  metrics: {
    mailto: '',
    concurrency: 3,
    delayMs: 150,
    timeoutMs: 8000,
  },
  extract: {
    paragraphChars: 600,
    useLayout: true,
    // S4 段落合并：行距 ≤ 同栏主导行距 × 该倍率 且 无首行缩进 → 并入同一段（§16.2）
    // 注意这是「相对主导行距」而不是「相对字身高」：实测文献的行距/字身高常在 1.5~1.7，
    // 用字身高倍数会把每行都断成独立段落（译文因此破碎）。
    paragraphGapRatio: 1.25,
    // S2 栏判定参数（minGapPct 用 1.0：双栏论文栏缝常只有 1.2~1.4% 页宽）
    columnRules: { minGapPct: 1.0, balance: [0.3, 0.7], minLinesPerSide: 3, minSideShare: 0.35 },
    // S7 角色判定阈值（宁宽勿窄：多判公式只是少翻一段，错判会输出乱码）
    roleRules: {
      mathNonAlnumRatio: 0.45,
      mathMinSymbols: 2,
      mathDigitRatio: 0.1,
      labelMaxChars: 40,
      headingMaxChars: 90,
    },
  },
};

/** applyDbSettings 时不能覆盖的键（端口/库路径改后必须重启，运行时改了会造成状态不一致） */
const NON_APPLICABLE = new Set(['server.port', 'server.dbPath']);
/** 通用 PUT /api/settings 不能改的键（downloadDir 有专用接口：SET /settings/downloadDir） */
const NON_SETTABLE = new Set(['server.port', 'server.dbPath', 'download.downloadDir']);

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

const UNSAFE_KEY_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);
function hasUnsafeKeySegment(key) {
  return String(key).split('.').some((part) => UNSAFE_KEY_SEGMENTS.has(part));
}

function deepMerge(base, patch) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(patch || {})) {
    if (UNSAFE_KEY_SEGMENTS.has(k)) continue;
    if (isPlainObject(v) && isPlainObject(out[k])) out[k] = deepMerge(out[k], v);
    else if (v !== undefined) out[k] = v;
  }
  return out;
}

function readJsonIfExists(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new Error(`配置文件解析失败：${file} → ${e.message}`);
  }
}

/** 生效配置对象（原地修改，import 它的模块始终看到最新值） */
export const config = deepMerge(BUILTIN_DEFAULTS, {});

/** 派生路径（不进 config 的公开字段，避免被 settings 覆盖） */
export const paths = {
  root: ROOT,
  dataDir: path.join(ROOT, 'data'),
  logDir: path.join(ROOT, 'data', 'logs'),
  secretPath: path.join(ROOT, 'data', 'secret.json'),
  storageDir: path.join(ROOT, 'storage'),
  inboxDir: path.join(ROOT, 'storage', 'inbox'),
  storageTmpDir: path.join(ROOT, 'storage', 'tmp'),
  configFile: path.join(ROOT, 'config.local.json'),
};

/** 密钥（仅内存，不出服务端进程）；结构见 §14 data/secret.json */
export const secrets = { providers: {}, engines: {}, download: {} };

function envOverrides(cfg) {
  const env = process.env;
  if (env.AGENTLIT_PORT) cfg.server.port = Number(env.AGENTLIT_PORT);
  if (env.AGENTLIT_DB) cfg.server.dbPath = env.AGENTLIT_DB;
  if (env.AGENTLIT_DOWNLOAD_DIR) cfg.download.downloadDir = env.AGENTLIT_DOWNLOAD_DIR;
  if (env.AGENTLIT_LOG_LEVEL) cfg.server.logLevel = env.AGENTLIT_LOG_LEVEL;
  if (env.AGENTLIT_LLM_API_KEY) {
    const provider = cfg.chat.provider;
    secrets.providers[provider] = { ...(secrets.providers[provider] || {}), apiKey: env.AGENTLIT_LLM_API_KEY };
  }
  if (env.AGENTLIT_LLM_BASE_URL) {
    const provider = cfg.chat.provider;
    secrets.providers[provider] = { ...(secrets.providers[provider] || {}), baseUrl: env.AGENTLIT_LLM_BASE_URL };
  }
  return cfg;
}

/** 绝对化路径：相对路径一律相对项目根解析（§14） */
function resolvePaths(cfg) {
  cfg.server.dbPath = path.isAbsolute(cfg.server.dbPath) ? cfg.server.dbPath : path.join(ROOT, cfg.server.dbPath);
  cfg.download.downloadDir = path.isAbsolute(cfg.download.downloadDir)
    ? cfg.download.downloadDir
    : path.join(ROOT, cfg.download.downloadDir);
  // browserDownloadDir 与上面两个不同：**空字符串是合法值**，含义是「系统下载目录」。
  // 空串若被拼成 ROOT 会变成项目内路径，所以只为非空值做相对路径解析。
  if (cfg.download.browserDownloadDir) {
    cfg.download.browserDownloadDir = path.isAbsolute(cfg.download.browserDownloadDir)
      ? cfg.download.browserDownloadDir
      : path.join(ROOT, cfg.download.browserDownloadDir);
  }
  // 文献清单根目录：空串 = 交给 server/libraries.js 推导（03-code 的上两级）
  if (cfg.libraries && cfg.libraries.rootDir) {
    cfg.libraries.rootDir = path.isAbsolute(cfg.libraries.rootDir)
      ? cfg.libraries.rootDir
      : path.join(ROOT, cfg.libraries.rootDir);
  }
  return cfg;
}

/**
 * 浏览器下载目录（扩展 from-path 入库的根）。
 * 配置为空 = 系统下载目录（os.homedir()/Downloads）。这是唯一把「空」解释成
 * 家目录的地方：resolvePaths 不能替它做决定，否则会得到 <项目根>/Downloads。
 * @returns {string} 绝对路径（不保证存在）
 */
export function resolveBrowserDownloadDir() {
  const dir = String(config.download.browserDownloadDir || '').trim();
  if (!dir) return path.join(os.homedir(), 'Downloads');
  return path.isAbsolute(dir) ? path.resolve(dir) : path.resolve(ROOT, dir);
}

/** 阶段一：内置默认 + config.local.json + env */
export function loadConfig() {
  const file = readJsonIfExists(paths.configFile);
  const merged = deepMerge(BUILTIN_DEFAULTS, file || {});
  Object.keys(config).forEach((k) => delete config[k]);
  Object.assign(config, merged);
  const secret = readJsonIfExists(paths.secretPath);
  Object.assign(secrets, { providers: {}, engines: {}, download: {} }, secret || {});
  envOverrides(config);
  resolvePaths(config);
  return config;
}

/**
 * 阶段二：settings 表覆盖（DB 就绪后调用）。
 * 值统一存字符串；能 JSON.parse 就按 JSON 解释（数字/布尔/数组/对象）。
 * @param {(sql:string, params?:any[])=>any[]} all
 */
export function applyDbSettings(all) {
  let rows = [];
  try {
    rows = all('SELECT key, value FROM settings');
  } catch {
    return config;
  }
  for (const row of rows) {
    if (NON_APPLICABLE.has(row.key) || hasUnsafeKeySegment(row.key)) continue;
    setByPath(config, row.key, parseLoose(row.value));
  }
  resolvePaths(config);
  return config;
}

function parseLoose(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function setByPath(obj, dotted, value) {
  if (hasUnsafeKeySegment(dotted)) return;
  const parts = dotted.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (!isPlainObject(cur[parts[i]])) cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  const last = parts[parts.length - 1];
  if (isPlainObject(cur[last]) && isPlainObject(value)) cur[last] = deepMerge(cur[last], value);
  else cur[last] = value;
}

function getByPath(obj, dotted) {
  if (hasUnsafeKeySegment(dotted)) return undefined;
  return dotted.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

/** 把配置摊成扁平的 dotted 键（用于 GET /api/settings 与白名单校验） */
export function flattenConfig(obj = config, prefix = '', out = {}) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (isPlainObject(v)) flattenConfig(v, key, out);
    else out[key] = v;
  }
  return out;
}

/** 允许新增子键的命名空间（引擎级参数按需长出来，不必预先写在默认配置里） */
const SETTABLE_PREFIXES = ['translate.engines.', 'chat.', 'translate.', 'download.', 'budget.', 'extract.', 'server.logLevel'];

export function isSettableKey(key) {
  if (hasUnsafeKeySegment(key) || NON_SETTABLE.has(key)) return false;
  if (getByPath(config, key) !== undefined) return true;
  return SETTABLE_PREFIXES.some((p) => (p.endsWith('.') ? key.startsWith(p) : key === p));
}

/** 创建运行期需要的目录（幂等） */
export function ensureDirs(cfg = config) {
  const dirs = [
    paths.dataDir,
    paths.logDir,
    paths.storageDir,
    paths.inboxDir,
    paths.storageTmpDir,
    path.join(cfg.download.downloadDir),
    path.join(cfg.download.downloadDir, '.tmp'),
  ];
  for (const d of dirs) fs.mkdirSync(d, { recursive: true });
  return dirs;
}

/** 默认 CSV 导入源：优先项目根，其次上一级，再次 D:\A-knowledge\agent工作流优化\（目录独立后） */
export function defaultCsvPath() {
  const candidates = [
    path.join(ROOT, 'Agent工作流文献清单.csv'),
    path.join(ROOT, '..', 'Agent工作流文献清单.csv'),
    path.join(ROOT, '..', '..', 'agent工作流优化', 'Agent工作流文献清单.csv'),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return path.resolve(c);
  return candidates[0];
}

/** 写入密钥文件（0600）；只写调用方给的字段，保留其余 */
export function writeSecrets(patch) {
  const next = deepMerge(deepMerge({ providers: {}, engines: {}, download: {} }, readJsonIfExists(paths.secretPath) || {}), patch || {});
  fs.mkdirSync(paths.dataDir, { recursive: true });
  fs.writeFileSync(paths.secretPath, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 });
  if (process.platform === 'win32' && process.env.USERNAME) {
    try {
      execFileSync('icacls', [paths.secretPath, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:F`], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      /* ACL 收紧失败不阻断写入，可通过部署脚本手工执行 */
    }
  }
  Object.keys(secrets).forEach((k) => delete secrets[k]);
  Object.assign(secrets, next);
  return next;
}

/** 运行期切换下载目录（settings 表持久化由调用方负责；这里只改内存 + 建目录） */
export function setRuntimeDownloadDir(dir) {
  config.download.downloadDir = path.isAbsolute(dir) ? dir : path.join(ROOT, dir);
  ensureDirs(config);
  return config.download.downloadDir;
}

/** 目录是否可写（/api/health 与切换目录共用） */
export function isDirWritable(dir) {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** 掩码：sk-abcdefgh1234 → sk-…1234（永不返回明文） */
export function maskKey(key) {
  if (!key || typeof key !== 'string') return '';
  if (key.length <= 8) return '***';
  return `${key.slice(0, 3)}…${key.slice(-4)}`;
}

/** GET /api/settings 的脱敏视图 */
export function settingsView() {
  const providers = {};
  for (const [id, p] of Object.entries(secrets.providers || {})) {
    providers[id] = { baseUrl: p.baseUrl || '', hasKey: Boolean(p.apiKey), apiKeyMasked: maskKey(p.apiKey) };
  }
  const engines = {};
  for (const [id, e] of Object.entries(secrets.engines || {})) {
    engines[id] = { hasKey: Boolean(e && e.apiKey), apiKeyMasked: maskKey(e && e.apiKey) };
  }
  return {
    config: flattenConfig(),
    paths: { root: paths.root, dbPath: config.server.dbPath, downloadDir: config.download.downloadDir, dataDir: paths.dataDir },
    llm: {
      provider: config.chat.provider,
      providers,
      hasKey: Boolean((secrets.providers || {})[config.chat.provider]?.apiKey),
      engines,
      unpaywallEmail: (secrets.download || {}).unpaywallEmail || config.download.unpaywallEmail || '',
    },
  };
}
