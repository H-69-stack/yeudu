/**
 * 论文库路由（v12）：只做「参数校验 + 调服务 + 序列化」，不写 SQL、不写业务判断（§8.2）。
 *
 * 命名空间 /api/papers 与文献库的 /api/works 平行，互不影响：
 * 论文库不新增文献、不改题录，只维护「哪几条文献属于哪篇论文、以什么角色、有什么可复用点」。
 */
import { Router } from 'express';
import {
  paperTaxonomy,
  papersOverview,
  centersOverview,
  listProjects,
  getProject,
  createProject,
  patchProject,
  deleteProject,
  addItem,
  patchItem,
  deleteItem,
  listClaims,
  createClaim,
  patchClaim,
  deleteClaim,
  linkClaim,
  unlinkClaim,
  listSteps,
  createStep,
  patchStep,
  deleteStep,
} from '../services/papers.js';
import { AppError } from '../errors.js';

/** 分组 key：小写字母/数字/短横（与 services/papers.js 的建组校验同一口径） */
const PROJECT_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;

const PROJECT_BODY_FIELDS = new Set([
  'title',
  'direction',
  'purpose',
  'status',
  'note',
  'sortNo',
  // v13：中心基础与联动
  'centerSystemPath',
  'centerSystemLabel',
  'centerPaperNo',
  'centerPaperWorkId',
  'repoPath',
  'docs',
]);
const ITEM_BODY_FIELDS = new Set([
  'workId',
  'no',
  'role',
  'state',
  'roleNote',
  'reuse',
  'gap',
  'readStatus',
  'priority',
  'sortNo',
]);
const CLAIM_BODY_FIELDS = new Set(['title', 'detail', 'method', 'status', 'evidence', 'expRefs', 'docRef', 'sortNo']);
const CLAIM_LINK_FIELDS = new Set(['itemId', 'no', 'relation', 'note']);
const STEP_BODY_FIELDS = new Set(['title', 'detail', 'output', 'status', 'note', 'seq']);

export function papersRoutes() {
  const r = Router();

  // ── 分类表（角色/状态/阅读状态的中文标签，前端不硬编码）──
  r.get('/papers/taxonomy', (_req, res, next) => {
    try {
      res.json(paperTaxonomy());
    } catch (e) {
      next(e);
    }
  });

  // ── 总览：全部分组 + 全库口径计数 + 被多组共用的文献数 ──
  r.get('/papers/overview', (_req, res, next) => {
    try {
      res.json(papersOverview());
    } catch (e) {
      next(e);
    }
  });

  r.get('/papers/projects', (_req, res, next) => {
    try {
      const items = listProjects();
      res.json({ items, total: items.length });
    } catch (e) {
      next(e);
    }
  });

  // ── 研究中心总览（v13）：每个分组一张卡，带锚点、主张进度、文档数与最近活动 ──
  r.get('/papers/centers', (_req, res, next) => {
    try {
      res.json(centersOverview());
    } catch (e) {
      next(e);
    }
  });

  r.post('/papers/projects', (req, res, next) => {
    try {
      assertFields(req.body, PROJECT_BODY_FIELDS, ['key']);
      res.status(201).json(createProject(req.body || {}));
    } catch (e) {
      next(e);
    }
  });

  r.get('/papers/projects/:key', (req, res, next) => {
    try {
      assertKey(req.params.key);
      res.json(getProject(req.params.key));
    } catch (e) {
      next(e);
    }
  });

  r.patch('/papers/projects/:key', (req, res, next) => {
    try {
      assertKey(req.params.key);
      assertFields(req.body, PROJECT_BODY_FIELDS);
      res.json(patchProject(req.params.key, req.body || {}));
    } catch (e) {
      next(e);
    }
  });

  // 删分组只删「引用关系」，绝不删 works / assets / PDF 文件
  r.delete('/papers/projects/:key', (req, res, next) => {
    try {
      assertKey(req.params.key);
      res.json(deleteProject(req.params.key));
    } catch (e) {
      next(e);
    }
  });

  r.post('/papers/projects/:key/items', (req, res, next) => {
    try {
      assertKey(req.params.key);
      assertFields(req.body, ITEM_BODY_FIELDS);
      const body = req.body || {};
      if (body.workId === undefined && !body.no) {
        throw new AppError('E_BAD_REQUEST', '必须给 workId 或 no', { fields: ['workId', 'no'] });
      }
      res.status(201).json(addItem(req.params.key, body));
    } catch (e) {
      next(e);
    }
  });

  r.patch('/papers/items/:id', (req, res, next) => {
    try {
      assertFields(req.body, new Set([...ITEM_BODY_FIELDS].filter((k) => k !== 'workId' && k !== 'no')));
      res.json(patchItem(req.params.id, req.body || {}));
    } catch (e) {
      next(e);
    }
  });

  r.delete('/papers/items/:id', (req, res, next) => {
    try {
      res.json(deleteItem(req.params.id));
    } catch (e) {
      next(e);
    }
  });

  // ── 主张（v13）：一条主张 = 一个创新点，挂着它的文献证据 ──
  r.get('/papers/projects/:key/claims', (req, res, next) => {
    try {
      assertKey(req.params.key);
      const items = listClaims(req.params.key);
      res.json({ items, total: items.length });
    } catch (e) {
      next(e);
    }
  });

  r.post('/papers/projects/:key/claims', (req, res, next) => {
    try {
      assertKey(req.params.key);
      assertFields(req.body, CLAIM_BODY_FIELDS);
      res.status(201).json(createClaim(req.params.key, req.body || {}));
    } catch (e) {
      next(e);
    }
  });

  r.patch('/papers/claims/:id', (req, res, next) => {
    try {
      assertFields(req.body, CLAIM_BODY_FIELDS);
      res.json(patchClaim(req.params.id, req.body || {}));
    } catch (e) {
      next(e);
    }
  });

  r.delete('/papers/claims/:id', (req, res, next) => {
    try {
      res.json(deleteClaim(req.params.id));
    } catch (e) {
      next(e);
    }
  });

  r.post('/papers/claims/:id/links', (req, res, next) => {
    try {
      assertFields(req.body, CLAIM_LINK_FIELDS);
      const body = req.body || {};
      if (body.itemId === undefined && !body.no) {
        throw new AppError('E_BAD_REQUEST', '必须给 itemId 或 no', { fields: ['itemId', 'no'] });
      }
      res.status(201).json(linkClaim(req.params.id, body));
    } catch (e) {
      next(e);
    }
  });

  r.delete('/papers/claims/:id/links/:itemId', (req, res, next) => {
    try {
      res.json(unlinkClaim(req.params.id, req.params.itemId));
    } catch (e) {
      next(e);
    }
  });

  // ── 研究步骤板（v14）：一个中心 6–8 步，状态由 agent 与用户共同推进 ──
  r.get('/papers/projects/:key/steps', (req, res, next) => {
    try {
      assertKey(req.params.key);
      res.json(listSteps(req.params.key));
    } catch (e) {
      next(e);
    }
  });

  r.post('/papers/projects/:key/steps', (req, res, next) => {
    try {
      assertKey(req.params.key);
      assertFields(req.body, STEP_BODY_FIELDS);
      res.status(201).json(createStep(req.params.key, req.body || {}));
    } catch (e) {
      next(e);
    }
  });

  r.patch('/papers/steps/:id', (req, res, next) => {
    try {
      assertFields(req.body, STEP_BODY_FIELDS);
      res.json(patchStep(req.params.id, req.body || {}));
    } catch (e) {
      next(e);
    }
  });

  r.delete('/papers/steps/:id', (req, res, next) => {
    try {
      res.json(deleteStep(req.params.id));
    } catch (e) {
      next(e);
    }
  });

  return r;
}

function assertKey(key) {
  if (!PROJECT_KEY_PATTERN.test(String(key || ''))) {
    throw new AppError('E_BAD_REQUEST', `分组 key 格式不合法：${key}`, { field: 'key', value: key });
  }
}

/** 白名单校验：拒绝未知字段，避免前端把 work.title 之类的只读投影写回来 */
function assertFields(body, allowed, extraAllowed = []) {
  const b = body && typeof body === 'object' ? body : {};
  const ok = new Set([...allowed, ...extraAllowed]);
  const unknown = Object.keys(b).filter((k) => !ok.has(k));
  if (unknown.length) {
    throw new AppError('E_BAD_REQUEST', `不支持的字段：${unknown.join(', ')}`, { fields: unknown });
  }
}
