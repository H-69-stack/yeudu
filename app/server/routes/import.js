/**
 * 导入路由（§8.6 POST /api/import）：mode='dry-run'|'merge'（D2 定案：不再提供全量覆盖模式）。
 *
 * 多库集成后 body 增加 library：
 *   { mode?: 'dry-run'|'merge', library?: 'all'|<库key>, path?: '<csv 路径>' }
 *   · library 省略 → 默认库 agentwf（兼容旧调用只传 {mode,path}）；
 *   · library='all' → 逐库导入，返回 {ok, mode, libraries, totals}；
 *   · 单库 → 直接返回该库报告对象（旧前端字段名保留）；
 *   · path 只对单库有意义，与 all 同传由服务层抛 E_BAD_REQUEST。
 */
import { Router } from 'express';
import { AppError } from '../errors.js';
import { importWorks } from '../services/importer.js';
import { parseInput } from '../middleware/validate.js';
import { parseLibraryScope } from '../libraries.js';

/** 请求体 schema：路由层只做参数校验，库语义校验交给 parseLibraryScope */
const IMPORT_BODY = {
  mode: { type: 'enum', enum: ['dry-run', 'merge'], default: 'dry-run' },
  library: { type: 'string', maxLength: 32 },
  path: { type: 'string', maxLength: 4096 },
};

export function importRoutes() {
  const r = Router();

  r.post('/import', (req, res, next) => {
    try {
      const p = parseInput(IMPORT_BODY, req.body || {});
      // 非法库 key / 空串在这里就报错（AppError），不必等到服务层
      const scope = parseLibraryScope(p.library, { allowAll: true });
      const library = scope.all ? 'all' : scope.key;
      if (scope.all && p.path) {
        throw new AppError('E_BAD_REQUEST', '全库导入不支持 path 参数（path 仅单库可用）', { path: p.path });
      }
      const report = importWorks({ mode: p.mode, library, csvPath: p.path });
      // 执行后告知（§9.5 L 层「执行后告知」档）：返回 diff 明细供 UI 展示
      res.json(report);
    } catch (e) {
      next(e);
    }
  });

  return r;
}
