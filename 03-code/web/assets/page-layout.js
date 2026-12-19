/**
 * 版式还原层：把「每页段落 + bbox」排成一张按原文版式还原的纸。
 *
 * 坐标约定：segments.bbox = [x0, y0, x1, y1]，单位是 PDF 点，原点在左下角、y 轴向上。
 * 换到 DOM 时：
 *   k     = 容器宽度 / 页宽（纸宽铺满右栏，页高按同一比例缩放）
 *   left  = x0 * k
 *   top   = (pageHeight - y1) * k
 *   width = (x1 - x0) * k
 *
 * 排版策略（仅译文，对照模式已删除）：
 *   1. 先按 bbox 算出每段的横向位置与栏宽，字号 = 正文基准字号 × ratio × k（基准按页宽估算）；
 *   2. 段落按原文 bbox 钉回原位置（双栏仍是双栏、图注仍贴在图下）；
 *   3. 中文比英文长，按可用高度先缩字号（最低 0.62 倍），仍放不下才裁切、hover 展开。
 *
 * 降级：单段 bbox 非法 → 排到本页末尾的线性区；整页没有有效 bbox → 由
 * TranslatePanel 退回原来的线性列表。viewer 未就绪时按 API 的 aspect（或 A4）
 * 占位，拿到真实页尺寸后重排。
 */

const MIN_FONT_PX = 5;
const MAX_FONT_PX = 64;
const MAX_PT = 20000;

export const MD_OK =
  typeof window !== 'undefined' && Boolean(window.marked && window.DOMPurify);

/** 由段属性推导 role/tier/align（兼容没有精排、只有 is_heading/is_math 的旧数据） */
export function classify(para) {
  let role = para.role || 'body';
  let tier = para.tier || null;
  let align = para.align || 'left';
  if (para.isMath && (role === 'body' || role === 'equation')) {
    role = 'equation';
    tier = 'body';
    align = 'center';
  }
  if (para.isHeading && (role === 'body' || !tier)) {
    role = 'section';
    tier = 'h2';
  }
  if (!tier) {
    if (role === 'title') tier = 'h1';
    else if (role === 'section') tier = 'h2';
    else if (role === 'equation') tier = 'body';
    else if (['footnote', 'reference', 'caption', 'figure-label', 'header', 'footer', 'page-number', 'list-item'].includes(role)) tier = 'small';
    else tier = 'body';
  }
  return { role, tier, align };
}

/**
 * 把译文渲染成 Markdown（安全：先过 DOMPurify）；公式段与图内标注保留原文本。
 * @param {HTMLElement} dstEl
 * @param {Object} para
 * @param {{layout?:boolean}} [opts] layout=true 时（版式页）缺译文用原文占位，避免整页「（未翻译）」
 */
export function renderDst(dstEl, para, opts = {}) {
  if (para.isMath) {
    dstEl.textContent = para.text;
    dstEl.classList.add('empty', 'math-raw');
    return;
  }
  // 图内标注（"Fig.1." "Sensors → Actuators" 这类）按设计不送翻译，
  // 早先一律写「（未翻译）」，一页里能出现十几条，看着像翻译挂了。
  // 页眉/页脚/页码同理：它们是跨页重复的栏目信息，服务端不送翻，这里直接显示原文。
  const untranslatedByDesign =
    para.isLabel ||
    para.role === 'header' ||
    para.role === 'footer' ||
    para.role === 'page-number' ||
    para.role === 'reference' ||
    para.role === 'table' ||
    para.role === 'figure';
  if (untranslatedByDesign) {
    // 即便库里还留着历史译文（早期版本翻过页眉，出现 `18 SEEE JOURNAL…` 这类半成品），
    // 也一律显示原文：这类段落在服务端已经不送翻，显示旧译文只会更乱。
    dstEl.textContent = para.text;
    dstEl.classList.add('label-src');
    return;
  }
  const text = para.dst;
  if (!text) {
    // 版式页按 bbox 还原，空段会留下一个空格子；用原文占位既能看到版式，也知道这段还没译。
    if (opts.layout) {
      dstEl.textContent = para.text;
      dstEl.classList.add('empty', 'pending-src');
      dstEl.title = '尚未翻译，暂以原文占位';
      return;
    }
    dstEl.textContent = '（未翻译）';
    dstEl.classList.add('empty');
    return;
  }
  if (MD_OK) {
    const raw = window.marked.parse(text, { gfm: true, breaks: false });
    dstEl.innerHTML = window.DOMPurify.sanitize(raw, { USE_PROFILES: { html: true } });
    dstEl.classList.add('md');
  } else {
    dstEl.textContent = text;
  }
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function finite(n) {
  return typeof n === 'number' && Number.isFinite(n);
}

/** 校验 bbox；返回 [x0,y0,x1,y1] 或 null。允许轻微越界，渲染时会再裁到纸内。 */
export function bboxOf(bbox) {
  if (!Array.isArray(bbox) || bbox.length < 4) return null;
  const v = bbox.slice(0, 4).map(Number);
  if (!v.every(Number.isFinite)) return null;
  const [x0, y0, x1, y1] = v;
  if (x1 - x0 < 1 || y1 - y0 < 1) return null;
  if (x1 - x0 > MAX_PT || y1 - y0 > MAX_PT) return null;
  if (Math.abs(x0) > MAX_PT || Math.abs(y0) > MAX_PT || Math.abs(x1) > MAX_PT || Math.abs(y1) > MAX_PT) return null;
  return v;
}

/**
 * 页尺寸：API 的真实 width/height（若后续服务端补上）> viewer viewport > API aspect > A4。
 * @param {Object} page  /api/works/:no/segments 的 page
 * @param {{width:number,height:number}|null} viewerSize  viewer 换算出的 PDF 点尺寸
 */
export function pageSizeOf(page, viewerSize) {
  const w = Number(page && (page.width ?? page.pageWidth));
  const h = Number(page && (page.height ?? page.pageHeight));
  if (Number.isFinite(w) && Number.isFinite(h) && w > 50 && h > 50) return { width: w, height: h, source: 'api' };
  if (viewerSize && Number.isFinite(viewerSize.width) && Number.isFinite(viewerSize.height) && viewerSize.width > 50) {
    return { width: viewerSize.width, height: viewerSize.height, source: 'viewer' };
  }
  const aspect = Number(page && page.aspect);
  if (Number.isFinite(aspect) && aspect > 0.2 && aspect < 5) {
    return { width: 612, height: Math.round((612 / aspect) * 100) / 100, source: 'aspect' };
  }
  return { width: 595, height: 842, source: 'a4' };
}

/** 正文字号（pt）：按页宽估算。604pt 的论文纸 ≈ 11.6pt，屏幕上不会缩到看不清。 */
export function bodyFontPt(pageWidth) {
  return clamp(pageWidth / 52, 7, 20);
}

/**
 * 估本页的栏位（只用 bbox，不依赖 PDF 解析）。
 * 单栏：取正文 x0 的 10% 分位到 x1 的 90% 分位；双栏：按中线聚类后取两栏外框。
 * 页面只有零星段落时退回默认版心，至少保证标题不会被挤成竖排。
 */
function columnPlan(records, pageW) {
  const fallback = {
    two: false,
    cols: [{ left: pageW * 0.06, right: pageW * 0.94 }],
    full: { left: pageW * 0.06, right: pageW * 0.94 },
  };
  const usable = records.filter((r) => {
    const w = r.bbox[2] - r.bbox[0];
    return (
      w > pageW * 0.12 &&
      w < pageW * 0.62 &&
      ['body', 'section', 'reference', 'footnote', 'caption'].includes(r.role)
    );
  });
  if (usable.length < 4) return fallback;

  const mid = pageW / 2;
  const left = usable.filter((r) => (r.bbox[0] + r.bbox[2]) / 2 < mid);
  const right = usable.filter((r) => (r.bbox[0] + r.bbox[2]) / 2 >= mid);
  if (left.length >= 3 && right.length >= 3) {
    const span = (rs) => ({
      left: Math.min(...rs.map((r) => r.bbox[0])),
      right: Math.max(...rs.map((r) => r.bbox[2])),
    });
    const l = span(left);
    const rr = span(right);
    if (rr.left - l.right > 2 && l.right - l.left > pageW * 0.18 && rr.right - rr.left > pageW * 0.18) {
      return { two: true, cols: [l, rr], full: { left: l.left, right: rr.right } };
    }
  }

  const q = (arr, p) => {
    const sorted = arr.slice().sort((a, b) => a - b);
    const i = clamp(Math.round((sorted.length - 1) * p), 0, sorted.length - 1);
    return sorted[i];
  };
  const one = {
    left: q(usable.map((r) => r.bbox[0]), 0.1),
    right: q(usable.map((r) => r.bbox[2]), 0.9),
  };
  if (one.right - one.left < pageW * 0.3) return fallback;
  return { two: false, cols: [one], full: one };
}

/** 同一行右侧最近的邻居（作者名并排、Keywords 与关键词并排）：宽度只能补到它左边，不能压过去 */
function rowInfo(rec, records) {
  const [x0, y0, x1, y1] = rec.bbox;
  const h = y1 - y0;
  let limit = null;
  let neighbor = false;
  for (const o of records) {
    if (o === rec || !o.bbox) continue;
    const [a, b, , d] = o.bbox;
    const overlap = Math.min(y1, d) - Math.max(y0, b);
    if (overlap < Math.min(h, d - b) * 0.5) continue;
    neighbor = true;
    if (a >= x1 - 1 && (limit == null || a - 3 < limit)) limit = a - 3;
  }
  return { neighbor, limit };
}

/**
 * 是否需要保留原文节点（恒为仅译文，靠 CSS 隐藏）。公式 / 图内标注 / 页眉页脚页码本来就不送翻，
 * .dst 里已经是原文；版式页里「尚未翻译」也用原文占位，再排 .src 只会显示两遍。
 */
function srcVisible(para, role, layout) {
  return (
    !para.isMath &&
    !para.isLabel &&
    !['header', 'footer', 'page-number'].includes(role) &&
    !(layout && !para.dst)
  );
}

/**
 * 生成一个段落节点（线性页与版式页共用）。
 * @param {Object} para
 * @param {{layout?:boolean,onPick?:(para:Object,el:HTMLElement)=>void}} [opts]
 */
export function createParaEl(para, opts = {}) {
  const { role, tier, align } = classify(para);
  const el = document.createElement('div');
  el.className =
    `dst-para role-${role} tier-${tier} align-${align}` +
    `${para.isMath ? ' math' : ''}${para.isLabel ? ' label' : ''}`;
  el.dataset.segmentId = String(para.segmentId);
  el.dataset.ord = String(para.ord);
  const src = document.createElement('div');
  src.className = 'src';
  // 原文不再截断：对照阅读时被截掉的半句反而更费解
  src.textContent = para.isMath ? '（公式段，不翻译）' : para.text;
  const dst = document.createElement('div');
  dst.className = 'dst';
  renderDst(dst, para, { layout: opts.layout });
  if (srcVisible(para, role, opts.layout)) el.append(src);
  el.append(dst);
  if (opts.onPick) {
    el.addEventListener('click', (ev) => {
      ev.stopPropagation();
      opts.onPick(para, el);
    });
  }
  return { para, el, src, dst, role, tier, align };
}

/** 行高：标题紧、正文松（中文需要一点行距才不糊成一团） */
function lineHeightOf(role, tier) {
  if (tier === 'h1' || role === 'title') return 1.16;
  if (tier === 'h2' || role === 'section') return 1.3;
  if (['header', 'footer', 'page-number', 'figure-label', 'caption'].includes(role)) return 1.28;
  if (['footnote', 'reference'].includes(role)) return 1.34;
  return 1.4;
}

/** 把 API 的 `pageFigures`（每页一组框）校验成可用的 bbox 数组 */
export function figuresOf(raw) {
  const out = [];
  for (const box of Array.isArray(raw) ? raw : []) {
    const v = bboxOf(box);
    if (v) out.push(v);
  }
  return out;
}

/**
 * 图内文字判断：段 bbox 中心点落在图区里 → 这段文字已经由图片画出来了，
 * 再排一遍会跟插图叠字。中心点在外部、只有边缘擦到的段落（图注、栏间正文）保留。
 */
function insideFigure(box, figures) {
  if (!figures.length) return false;
  const cx = (box[0] + box[2]) / 2;
  const cy = (box[1] + box[3]) / 2;
  return figures.some(
    ([x0, y0, x1, y1]) => cx >= x0 - 0.5 && cx <= x1 + 0.5 && cy >= y0 - 0.5 && cy <= y1 + 0.5,
  );
}

/**
 * 一页版式纸。
 */
export class SheetPage {
  /**
   * @param {Object} page
   * @param {{mode?:'dual'|'dst', getPageSize?:()=>{width:number,height:number}|null,
   *          onPick?:(para:Object)=>void, onResize?:()=>void,
   *          figures?:Array<[number,number,number,number]>,
   *          zoom?:number,
   *          onRenderFigure?:(pageNo:number, box:number[], canvas:HTMLCanvasElement,
   *                           opts:{scale:number})=>Promise<boolean>,
   *          onRenderMathRegions?:(pageNo:number, items:Array<{box:number[],canvas:HTMLCanvasElement}>,
   *                                opts:{scale:number})=>Promise<boolean>}} opts
   */
  constructor(page, opts = {}) {
    this.page = page;
    this.mode = 'dst'; // 恒为 dst（对照模式已删除）
    this.getPageSize = opts.getPageSize || (() => null);
    this.onPick = opts.onPick || (() => {});
    this.onResize = opts.onResize || null;
    this.onRenderFigure = opts.onRenderFigure || null;
    this.onRenderMathRegions = opts.onRenderMathRegions || null;
    this.figures = figuresOf(opts.figures);
    // 页面整体缩放（纸张宽度与字号同比例放大/缩小）；由 TranslatePanel.setDstZoom 下发
    this.zoom = Number(opts.zoom) > 0 ? Number(opts.zoom) : 1;
    this.figureEls = [];
    this.mathEls = [];
    this.skipped = 0;
    this._figTimer = 0;
    this._lastK = 0;
    this.items = [];
    this._lastWidth = 0;
    this._ro = null;

    const el = document.createElement('div');
    el.className = 'dst-page page-layout';
    el.dataset.page = String(page.pageNo);
    el.classList.add('dst-only');
    this.el = el;

    const title = document.createElement('div');
    title.className = 'dst-page-title';
    title.textContent = `第 ${page.pageNo} 页`;
    this.titleEl = title;

    const wrap = document.createElement('div');
    wrap.className = 'sheet-wrap';
    const sheet = document.createElement('div');
    sheet.className = 'page-sheet';
    sheet.setAttribute('role', 'document');
    sheet.setAttribute('aria-label', `第 ${page.pageNo} 页版式还原`);
    wrap.append(sheet);
    this.wrap = wrap;
    this.sheet = sheet;
    el.append(title, wrap);

    // 插图 / 图内图元：按 bbox 把 PDF 原区域重渲染成 canvas，贴在纸面上（文字层下面）。
    // 预览页没有 viewer，renderFigure 为空 → 保留虚线占位框，用来核对图区位置。
    for (const box of this.figures) {
      const canvas = document.createElement('canvas');
      canvas.className = 'page-figure figure-empty';
      canvas.setAttribute('aria-hidden', 'true');
      sheet.append(canvas);
      this.figureEls.push({ box, canvas, k: 0, rendered: false, rendering: false, token: 0 });
    }

    const orphans = [];
    for (const para of page.paras || []) {
      const rec = createParaEl(para, {
        layout: true,
        onPick: (p) => this.onPick(p),
      });
      rec.el.classList.add('page-para');
      const box = bboxOf(para.bbox);
      if (!box) {
        orphans.push(rec);
        continue;
      }
      // 图里的文字（示意图标签、图内正文）已经随插图一起画出来了，跳过，避免叠字
      if ((para.role === 'figure' || para.role === 'figure-label') || insideFigure(box, this.figures)) {
        this.skipped += 1;
        continue;
      }
      rec.bbox = box;
      sheet.append(rec.el);
      this.items.push(rec);
      // 公式段：文字不排（排版器没有 LaTeX 能力，拆成文字只会更碎），
      // 改为按 bbox 把 PDF 原区域画成 canvas —— 公式保持原样、还能看清符号。
      if (para.isMath) {
        const canvas = document.createElement('canvas');
        canvas.className = 'page-math';
        canvas.setAttribute('aria-hidden', 'true');
        sheet.append(canvas);
        this.mathEls.push({ rec, box, canvas, k: 0, rendered: false, rendering: false, token: 0 });
      }
    }

    if (orphans.length && this.items.length) {
      const box = document.createElement('div');
      box.className = 'sheet-orphans';
      const tip = document.createElement('div');
      tip.className = 'sheet-orphans-tip';
      tip.textContent = `本页 ${orphans.length} 段缺少位置信息，按段落顺序列在下方`;
      box.append(tip);
      for (const rec of orphans) box.append(rec.el);
      el.append(box);
      this.orphans = box;
    }

    if (typeof ResizeObserver === 'function') {
      this._ro = new ResizeObserver(() => {
        const w = this.wrap.clientWidth;
        // 高度变化（自己撑开纸高）也会触发观察，这里只关心宽度
        if (Math.abs(w - this._lastWidth) < 0.75) return;
        if (this.onResize) this.onResize();
        else this.relayout();
      });
      this._ro.observe(wrap);
    }
  }

  /** 兼容接口：对照模式已删除，无论传什么都恒为「仅译文」。 */
  setMode() {
    this.mode = 'dst';
    this.el.classList.add('dst-only');
    this.relayout();
  }

  /** 译文页面整体缩放（0.7~1.8）：同时放大纸面尺寸与字号，必要时由 #dstList 横向滚动 */
  setZoom(z) {
    const v = Number(z);
    if (!Number.isFinite(v)) return;
    const next = Math.min(1.8, Math.max(0.7, v));
    if (Math.abs(next - this.zoom) < 0.001) return;
    this.zoom = next;
    this.relayout();
  }

  /** 当前缩放值（只读查询；改缩放请用 setZoom） */
  getZoom() {
    return this.zoom;
  }

  setActive(segmentId) {
    for (const rec of this.items) rec.el.classList.toggle('active', rec.para.segmentId === segmentId);
  }

  /** 原地刷新译文（不重建 DOM） */
  refresh() {
    for (const rec of this.items) {
      const dst = rec.el.querySelector('.dst');
      if (!dst) continue;
      dst.className = 'dst';
      dst.textContent = '';
      dst.removeAttribute('title');
      renderDst(dst, rec.para, { layout: true });
      // 译文是后来补上的 → 需要补回原文行；反过来也成立
      if (srcVisible(rec.para, rec.role, true) && !rec.src.isConnected) {
        rec.el.insertBefore(rec.src, dst);
      } else if (!srcVisible(rec.para, rec.role, true) && rec.src.isConnected) {
        rec.src.remove();
      }
    }
    this.relayout();
  }

  relayout() {
    const wrapW = this.wrap.clientWidth;
    if (wrapW < 40) return;
    const size = this.getPageSize() || { width: 612, height: 792 };
    const pageW = Number(size.width) > 50 ? Number(size.width) : 612;
    const pageH = Number(size.height) > 50 ? Number(size.height) : 792;
    // zoom > 1 时纸面按比例超出容器宽度，由外层 .dst-pane 的 overflow:auto 提供横向滚动；
    // 字号在下面用同一个 k 计算，所以放大纸面同时字号也等比变大（版面比例不变）。
    // 专注模式（隐藏左侧原文）下容器会变宽到整屏；此时不无脑铺满，纸面最宽 820px，
    // 否则 595pt 的纸在 1600px 容器里会被放大到 2.6 倍、字号大得没法看，行长也失控。
    const MAX_SHEET_W = 820;
    const fitW = Math.min(wrapW, MAX_SHEET_W);
    const k = (fitW / pageW) * this.zoom;
    this._lastWidth = wrapW;

    const scale = this._fontScale();
    const basePt = bodyFontPt(pageW);
    const sheetH = Math.max(1, Math.floor(pageH * k));
    this.sheet.style.width = `${Math.round(pageW * k)}px`;
    this.sheet.style.height = `${sheetH}px`;
    this._lastK = k;
    this._layoutFigures(k, pageW, pageH);
    this._layoutMath(k, pageW, pageH);

    // 先写样式（统一批处理），再统一测量，避免「写→读→写」触发 N 次强制重排
    const plan = columnPlan(this.items, pageW);
    // 跨两栏的整幅块（大标题、双栏下面的整幅正文）：按整页宽排，不能塞进某一栏
    const isFullWidth = (rec) => {
      if (!plan.two) return true;
      const boxW = rec.bbox[2] - rec.bbox[0];
      const cx = (rec.bbox[0] + rec.bbox[2]) / 2;
      if (boxW > pageW * 0.52) return true;
      return (
        (rec.role === 'title' || rec.tier === 'h1' || rec.role === 'section') &&
        rec.align === 'center' &&
        boxW > pageW * 0.2 &&
        Math.abs(cx - pageW / 2) < pageW * 0.14
      );
    };
    for (const rec of this.items) {
      const [x0, y0, x1, y1] = rec.bbox;
      const boxW = x1 - x0;
      const boxH = y1 - y0;
      const ratio = Number(rec.para.ratio);
      const r = Number.isFinite(ratio) && ratio > 0.3 ? ratio : 1;
      const fontPt = basePt * r;
      const single = boxH <= Math.max(10, fontPt * 1.45);
      const alignCenter = rec.align === 'center';
      const cx = (x0 + x1) / 2;
      let band = plan.two ? (cx < plan.cols[1].left ? plan.cols[0] : plan.cols[1]) : plan.full;
      // 跨页居中的大标题、跨两栏的整幅正文在两栏页里占满整个版心
      if (isFullWidth(rec)) band = plan.full;
      const bandW = band.right - band.left;
      const row = rowInfo(rec, this.items);
      const limitPt = Math.min(band.right, row.limit == null ? band.right : row.limit);

      let left = clamp(x0, 0, pageW - 2) * k;
      let width = Math.max(6, (clamp(x1, x0 + 2, pageW) - clamp(x0, 0, pageW - 2)) * k);
      let alignLeft = !alignCenter;

      // 单行短盒（标题、作者行、短小节名）宽度补到栏宽：bbox 常常只有「这一行字」那么宽，
      // 直接拿来排译文会逐词断行；有并排邻居时只补到邻居左侧，绝不压过去。
      const canWiden =
        single &&
        boxW < bandW * 0.75 &&
        limitPt - x0 > boxW * 1.08 &&
        (!alignCenter || (!row.neighbor && boxW < bandW * 0.62));
      if (canWiden) {
        const anchorCenter =
          alignCenter && Math.abs(cx - (band.left + band.right) / 2) <= bandW * 0.08;
        const leftPt = anchorCenter ? band.left : Math.max(x0, band.left);
        left = leftPt * k;
        width = Math.max(6, (limitPt - leftPt) * k);
        alignLeft = !anchorCenter;
      }

      let fs = clamp(basePt * r * k * scale, MIN_FONT_PX, MAX_FONT_PX);
      // 只有标题/章节名允许居中；正文即使 bbox 居中（被误判的块常见）也强制左对齐
      if (rec.role !== 'title' && rec.role !== 'section' && rec.tier !== 'h1' && rec.tier !== 'h2') alignLeft = true;
      // 单行标题字号不得明显超过自己的 bbox 高度，否则行高会盖住下一段
      if (rec.role === 'title' || rec.tier === 'h1') {
        fs = Math.min(fs, Math.max(10, boxH * k * 1.05));
      }
      rec.left = left;
      rec.width = width;
      rec.top0 = Math.max(0, (pageH - y1) * k);
      rec.lineHeight = lineHeightOf(rec.role, rec.tier);
      rec.el.style.left = `${left.toFixed(1)}px`;
      rec.el.style.width = `${width.toFixed(1)}px`;
      rec.el.style.top = `${rec.top0.toFixed(1)}px`;
      rec.fs = fs;
      rec.el.style.fontSize = `${fs.toFixed(1)}px`;
      rec.el.style.lineHeight = String(rec.lineHeight);
      rec.el.style.textAlign = alignLeft ? 'left' : 'center';
      if (rec.dst) rec.dst.style.textAlign = alignLeft ? 'left' : 'center';
    }

    // ── 页面内字号归一 ────────────────────────────────────────────────
    // bbox 的 ratio 是按块内主导字号估的；含公式/斜体的块会被估大（1.11 第 8 页那条
    // "robot actually turns through angle a + 601…" 就是这么被排成 2 倍大字的）。
    // 用本页正文中位数给各角色封顶，异常块就回到正常大小。
    const bodies = this.items.filter((r) => r.role === 'body' && r.fs > 0).map((r) => r.fs).sort((a, b) => a - b);
    if (bodies.length >= 3) {
      const med = bodies[Math.floor(bodies.length / 2)];
      const LIMIT = { title: 3.2, section: 2.1, caption: 1.25, reference: 1.3, footnote: 1.25, 'figure-label': 1.25 };
      for (const rec of this.items) {
        const lim = LIMIT[rec.role] || 1.2;
        const cap = med * lim;
        if (rec.fs > cap) {
          rec.fs = cap;
          rec.el.style.fontSize = `${cap.toFixed(1)}px`;
        }
      }
    }

    // ── 仅译文模式：按原文 bbox 钉位 ───────────────────────────────────
    // 只显示译文时不存在「中英两份文字抢地方」的问题，钉回原位置才能和左侧原文逐段对齐
    // （用户要的是「翻译后的排版与原文保持一致」：双栏还是双栏、图注还在图下面）。
    // 中文比英文长 1.3–1.8 倍，钉死在原段落高度上会溢出，所以先按可用高度缩字号（最低 0.62 倍），
    // 缩到位还放不下才按原段落高度裁切，鼠标移上去整段展开（见 reader.css 的 .dst-para.pinned）。
    this._layoutPinned(k, pageW, pageH, sheetH);

  }

  /**
   * 仅译文模式的「钉位」排版。
   * 每段回到它在原文里的位置与栏宽；高度不够时先缩字号，再裁切（hover 展开）。
   * 这样「仅译文」看到的版面和左边原 PDF 是同一张版：双栏仍是双栏，图注仍贴在图下。
   */
  _layoutPinned(k, pageW, pageH, sheetH) {
    let bottomAll = sheetH;
    for (const rec of this.items) {
      const [, y0, , y1] = rec.bbox;
      const topPdf = Math.max(0, Math.min(y1, pageH));
      const botPdf = Math.max(0, Math.min(y0, pageH));
      // PDF 坐标 y 向上：段落上边界 y1 对应纸上的 (pageH - y1)
      const top = Math.max(0, (pageH - topPdf) * k);
      const boxH = Math.max(1, (topPdf - botPdf) * k);
      const el = rec.el;
      el.classList.add('pinned');
      el.style.top = `${top.toFixed(1)}px`;
      el.style.maxHeight = 'none';
      el.style.overflow = 'visible';
      el.classList.remove('clipped');

      const node = rec.dst || el;
      let fs = rec.fs;
      // 先缩字号（只缩不放大，最低 0.62 倍）：中文比英文长，原段落高度常常装不下
      for (let i = 0; i < 4; i += 1) {
        const need = node.getBoundingClientRect().height;
        if (need <= boxH + 1.5 || fs <= MIN_FONT_PX + 0.01) break;
        const fit = Math.max(0.62, boxH / need);
        if (fit > 0.985) break;
        fs = Math.max(MIN_FONT_PX, fs * fit);
        el.style.fontSize = `${fs.toFixed(1)}px`;
      }
      rec.fs = fs;
      const finalH = node.getBoundingClientRect().height;
      if (finalH > boxH + 1.5) {
        // 缩到下限还放不下：按原段落高度裁掉，hover 展开整段（不挤压下面的段落）
        el.style.maxHeight = `${boxH.toFixed(1)}px`;
        el.style.overflow = 'hidden';
        el.classList.add('clipped');
        const full = String(rec.para.dst || rec.para.text || '').trim();
        if (rec.dst && full && !rec.dst.title) rec.dst.title = full.slice(0, 600);
      } else {
        el.style.maxHeight = `${Math.max(1, finalH + 1).toFixed(1)}px`;
      }
      bottomAll = Math.max(bottomAll, top + Math.min(boxH, Math.max(1, finalH)));
    }
    this.sheet.dataset.fitScale = '1.000';
    this.sheet.dataset.fitNeed = `${Math.round(bottomAll)}/${Math.round(sheetH)}`;
    this.sheet.style.height = `${sheetH}px`;
    this.sheet.classList.remove('grown');
  }

  _fontScale() {
    const cs = getComputedStyle(this.el);
    const s = parseFloat(cs.getPropertyValue('--dst-scale'));
    return Number.isFinite(s) && s > 0.2 ? s : 1;
  }

  /* ── 插图 ─────────────────────────────────────────────────── */

  /**
   * 图框内缩 1.2pt 再取样。
   * 图框是由标注/墨迹推出来的，右边界常常紧贴（甚至压进）正文栏 1~3pt；
   * 直接把整块区域渲染成 canvas，会把旁边正文那一列字母的头一两个字也画进来
   * （1.11 第 9 页右侧那串竖排孤立字母就是这么来的）。内缩之后只取图本身。
   */
  _insetBox(box) {
    const p = 1.2;
    const b = [box[0] + p, box[1] + p, box[2] - p, box[3] - p];
    return (b[2] - b[0] > 2 && b[3] - b[1] > 2) ? b : box;
  }

  _layoutFigures(k, pageW, pageH) {
    if (!this.figureEls.length) return;
    for (const fig of this.figureEls) {
      const [x0, y0, x1, y1] = this._insetBox(fig.box);
      const left = Math.max(0, Math.min(x0, pageW - 1)) * k;
      const right = Math.max(left + 1, Math.min(x1, pageW) * k);
      // PDF 的 y 向上：区域上边界 y1 对应纸上的 (pageH - y1)
      const top = Math.max(0, (pageH - Math.min(y1, pageH)) * k);
      const bottom = Math.max(top + 1, (pageH - Math.max(y0, 0)) * k);
      fig.canvas.style.left = `${left.toFixed(1)}px`;
      fig.canvas.style.top = `${top.toFixed(1)}px`;
      fig.canvas.style.width = `${(right - left).toFixed(1)}px`;
      fig.canvas.style.height = `${(bottom - top).toFixed(1)}px`;
    }
    this._scheduleFigures();
  }

  /** 公式段：按 bbox 定位裁剪画布；外扩 1.2pt 防止字形上下沿被裁掉 */
  _layoutMath(k, pageW, pageH) {
    if (!this.mathEls.length) return;
    const pad = 1.2;
    for (const m of this.mathEls) {
      const [x0, y0, x1, y1] = m.box;
      // 先夹到页内，再同时用于 CSS 尺寸和位图裁切，避免两边比例不一致被拉伸
      const bx0 = Math.max(0, x0 - pad);
      const bx1 = Math.min(pageW, x1 + pad);
      const by0 = Math.max(0, y0 - pad);
      const by1 = Math.min(pageH, y1 + pad);
      m.padBox = [bx0, by0, bx1, by1];
      const left = bx0 * k;
      const right = bx1 * k;
      // PDF 坐标 y 向上：区域上边界 y1 对应纸上的 (pageH - y1)；
      // y0 是下边界，所以 canvas 的高度要用 (pageH - y0) - (pageH - y1) = y1 - y0，
      // 之前写成 y0*k 会让整块画布从页面底部一直拉到公式处，把大段原文压成竖条纹。
      const top = Math.max(0, (pageH - by1) * k);
      const bottom = Math.max(top + 1, (pageH - by0) * k);
      m.canvas.style.left = `${left.toFixed(1)}px`;
      m.canvas.style.top = `${top.toFixed(1)}px`;
      m.canvas.style.width = `${Math.max(2, right - left).toFixed(1)}px`;
      m.canvas.style.height = `${Math.max(2, bottom - top).toFixed(1)}px`;
      // 原区域还没画出来时保留文字占位，避免出现空白
      m.rec.el.style.visibility = m.rendered ? 'hidden' : '';
    }
    this._scheduleFigures();
  }

  /** 拖动分栏时会连续触发 relayout：合并成一次渲染，避免反复重画 PDF */
  _scheduleFigures() {
    if ((!this.onRenderFigure && !this.onRenderMathRegions) || this._figTimer) return;
    this._figTimer = setTimeout(() => {
      this._figTimer = 0;
      this._renderFigures();
      this._renderMath();
    }, 160);
  }

  _renderFigures() {
    const k = Math.round(this._lastK * 1000) / 1000;
    for (const fig of this.figureEls) {
      if (fig.rendering) continue;
      // 宽度/缩放变了才重画；字号变化、段落撑开不影响图区
      if (fig.rendered && Math.abs(fig.k - k) < 0.002) continue;
      fig.k = k;
      fig.rendering = true;
      const token = ++fig.token;
      // renderRegion 内部自己乘 devicePixelRatio；这里只传「CSS 像素 / PDF 点」的比例
      Promise.resolve(this.onRenderFigure(this.page.pageNo, this._insetBox(fig.box), fig.canvas, { scale: k }))
        .then((ok) => {
          if (token !== fig.token) return;
          fig.rendered = ok !== false;
          fig.canvas.classList.toggle('figure-empty', !fig.rendered);
        })
        .catch(() => {
          if (token !== fig.token) return;
          fig.rendered = false;
          fig.canvas.classList.add('figure-empty');
        })
        .finally(() => {
          fig.rendering = false;
        });
    }
  }

  _renderMath() {
    const k = Math.round(this._lastK * 1000) / 1000;
    const batch = [];
    for (const m of this.mathEls) {
      if (m.rendering) continue;
      if (m.rendered && Math.abs(m.k - k) < 0.002) continue;
      m.k = k;
      m.rendering = true;
      m.token += 1;
      batch.push(m);
    }
    if (!batch.length) return;

    const settle = (m, ok) => {
      m.rendered = ok !== false;
      // 画成功 → 藏掉文字层（文字是公式碎片，显示出来会与图叠字）
      m.rec.el.style.visibility = m.rendered ? 'hidden' : '';
      m.canvas.classList.toggle('math-empty', !m.rendered);
    };
    const finish = () => {
      for (const m of batch) m.rendering = false;
    };

    // 公式密集的页（第 3 页 72 个单行公式）逐个 renderRegion 会把整页重画几十遍；
    // 有批量接口时整页只画一次，再按 bbox 裁切。
    if (this.onRenderMathRegions) {
      // 用 padBox（含 1.2pt 外扩）才与 canvas 的 CSS 尺寸一致，否则位图会被拉伸
      const items = batch.map((m) => ({ box: m.padBox || m.box, canvas: m.canvas }));
      const tokens = batch.map((m) => m.token);
      Promise.resolve(this.onRenderMathRegions(this.page.pageNo, items, { scale: k }))
        .then((ok) => {
          batch.forEach((m, i) => {
            if (m.token !== tokens[i]) return;
            settle(m, ok !== false);
          });
        })
        .catch(() => {
          batch.forEach((m, i) => {
            if (m.token !== tokens[i]) return;
            settle(m, false);
          });
        })
        .finally(finish);
      return;
    }

    for (const m of batch) {
      const token = m.token;
      Promise.resolve(this.onRenderFigure(this.page.pageNo, m.padBox || m.box, m.canvas, { scale: k }))
        .then((ok) => {
          if (token !== m.token) return;
          settle(m, ok);
        })
        .catch(() => {
          if (token !== m.token) return;
          settle(m, false);
        })
        .finally(() => {
          m.rendering = false;
        });
    }
  }

  destroy() {
    if (this._ro) {
      this._ro.disconnect();
      this._ro = null;
    }
    if (this._figTimer) {
      clearTimeout(this._figTimer);
      this._figTimer = 0;
    }
    for (const fig of this.figureEls) fig.token += 1;
  }
}
