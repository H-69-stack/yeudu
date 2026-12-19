# 站点规则手册：19 个出版商的官方下载入口

**对照契约** `06-extension/DESIGN.md` §6（`src/lib/rules.js`）
**配套文档** [`SAFETY-AUDIT.md`](./SAFETY-AUDIT.md)
**一句话原则** 只点**页面上真实存在**的下载控件，或者下载**页面上真实存在**的 `<a href>`。
规则里只允许写**选择器**，任何形如 `/pdf/${doi}.pdf` 的 URL 模板一律禁止——拼 URL 是旧脚本 IEEE 分支（`:119`）被封的直接原因之一。

**行号约定** 本文 `:NNN` 指 `03-code/userscript/lit-uploader.user.js`（516 行，v1.2.0）。

---

## 1. 探测顺序（content.js 必须按这个顺序短路）

| 序 | 条件 | 动作 | 产生几个 PDF 请求 |
|---|---|---|---|
| 0 | `document.contentType === 'application/pdf'` 或 `location.pathname` 以 `.pdf` 结尾 | **情况 A**：`downloads.download(tab.url)` | 1（通常命中缓存） |
| 1 | 站点规则的 `controls` 第一个命中 | **情况 B**：`el.click()`，等 `onCreated` | 1 |
| 2 | `allowDirectHref: true` 且 `hrefs` 命中 | `downloads.download(href)` | 1 |
| 3 | `meta[name="citation_pdf_url"]` 存在且**该站不在排除名单** | `downloads.download(href)` | 1 |
| 4 | 以上全空 | **情况 C**：监听模式 120 s，等用户自己点 | 0 |

三条硬规矩：

1. **第 1 步命中就停**，不要"再找找有没有更好的链接"。旧脚本 `:194-200` 会把页面上最多 6 个疑似 PDF 的链接全塞进候选挨个试，这是枚举行为（审计 §2 V9）。
2. **`controlLabel` 必须报给 popup**：取 `aria-label` → `title` → `textContent` 的第一个非空值，让用户在点之前看到"将点击：Download PDF"。点错按钮（比如点到 "Purchase PDF"）比点不到更贵。
3. **找不到控件就老实返回 `hasControl: false`**，不要在 content 里做任何猜测性拼接。

---

## 2. 19 站总览

| # | id | 域名（后缀匹配，含子域） | 官方 PDF 入口在页面什么位置 | 置信度 |
|---|---|---|---|---|
| 1 | `sciencedirect` | sciencedirect.com | 文章页顶部工具栏的 **Download PDF** 按钮（PDF 图标 + 文字），签名 `/pdfft` 链接 | `已由旧脚本验证` |
| 2 | `springer-link` | link.springer.com | 文章页右上角 **Download PDF** 按钮，或 "Access this article" 面板里的 PDF 项 | `公开资料推断` |
| 3 | `springer-portal` | springer.com | 集团/图书门户，多数页面没有 PDF；图书章节会跳到 link.springer.com | `待实测` |
| 4 | `springeropen` | springeropen.com | OA 文章页 **Download PDF** 按钮 | `公开资料推断` |
| 5 | `nature` | nature.com | 文章页右侧 **Download PDF** 按钮（与 View PDF 并列） | `公开资料推断` |
| 6 | `wiley` | onlinelibrary.wiley.com | 文章页标题下方的 **PDF** 按钮，指向 `/doi/pdfdirect/` | `待实测` |
| 7 | `tandfonline` | tandfonline.com | 文章页右上 **PDF** 链接，`/doi/pdf/...?needAccess=true` | `已由旧脚本验证` |
| 8 | `taylorfrancis` | taylorfrancis.com | 图书/章节页 **Download PDF**；ebook 章节常只有阅读器 | `待实测` |
| 9 | `sagepub` | journals.sagepub.com | 文章页 **PDF** 链接（注意：**ePDF 是阅读器，不是下载**） | `已由旧脚本验证` |
| 10 | `cambridge` | cambridge.org | 文章页右侧 **PDF** 按钮 / "Download PDF"，`/core/services/aop-cambridge-core/content/view/...` | `已由旧脚本验证` |
| 11 | `oup` | academic.oup.com | 文章页 **PDF** 按钮，`/article-pdf/...` | `已由旧脚本验证` |
| 12 | `acm` | dl.acm.org | 文章页 "Access Options" 区的 **PDF** 按钮，`/doi/pdf/...` | `已由旧脚本验证` |
| 13 | `ieee` | ieeexplore.ieee.org | **没有可点的 `<a>`**：PDF 由 JS 打开，真 PDF 在 `stampPDF/getPDF.jsp`；`stamp.jsp` 只是 HTML 壳 | `待实测` |
| 14 | `science-aaas` | science.org | 文章页工具栏 **PDF** 按钮，`/doi/pdf/...` | `待实测` |
| 15 | `aps` | journals.aps.org | 文章页右上 **PDF** 按钮，`/<刊名缩写>/pdf/10.1103/...` | `待实测` |
| 16 | `frontiers` | frontiersin.org | 文章页右侧 **Download PDF** 按钮，`/articles/.../pdf` | `公开资料推断` |
| 17 | `mdpi` | mdpi.com | 文章页右上 **Download PDF**，`/期刊/卷/期/页/pdf` | `公开资料推断` |
| 18 | `arxiv` | arxiv.org | abs 页右侧 **PDF** 链接，`/pdf/<id>`；**它本身就是 PDF 直链** | `已由旧脚本验证` |
| 19 | `doi-org` | doi.org | 无入口，纯 302 重定向器 | `已由旧脚本验证` |

---

## 3. 逐站详解

### 3.1 Elsevier 系（1 站）

#### `sciencedirect` — sciencedirect.com

- **入口位置** 文章页主工具栏（标题下方那一排，和 "Cite"、"Share" 并列）的 **Download PDF** 按钮，带 PDF 图标。它在 DOM 里是一个 `<a>`，`href` 形如 `/science/article/pii/S0167739X21001234/pdfft?md5=...&pid=1-s2.0-...&token=...`，**带签名参数**。
- **推荐选择器**（按顺序）
  1. `a#pdfLink`
  2. `a.download-pdf-link`
  3. `a[href*="/pdfft"]`
  4. `a[aria-label*="PDF" i][href*="/pii/"]`
- **特别注意事项**
  - **这是全书最敏感的一站**（审计 §4.2 给了 ★★★★★）。`/pdfft` 的签名与当次导航上下文绑定，几秒到几分钟过期；**绝对不能缓存、复用、或自己拼**。
  - 未订阅时这个位置变成 **"Purchase PDF"** 或 "Get Access"，`href` 指向购买流程。点它不会封号，但会白跑一次并污染统计——**入库前应确认 `controlLabel` 含 "PDF" 且不含 "Purchase"/"Buy"**。
  - `citation_pdf_url` 兜底对本站**必须禁用**（见 §4.4），因为那个 meta 指的就是同一个签名 `/pdfft`。
  - 页面还有个 "Download full issue"（整期），是另一个按钮，**永远不要点**——那是批量下载，直接触发机构级风控。
- **置信度** `已由旧脚本验证`（`:105-111`），但旧脚本是直接 `fetch` 这个 href，新方案只点它。

### 3.2 Springer Nature 系（4 站）

#### `springer-link` — link.springer.com

- **入口位置** 文章页右栏顶部（"Access this article" 面板上方）的 **Download PDF** 按钮；OA 文章在标题下方还有第二个 PDF 入口。
- **推荐选择器**
  1. `a[data-track-action*="pdf" i]`
  2. `a.c-pdf-download__link`
  3. `a[href*="/content/pdf/"]`
- **特别注意事项** 未订阅时这个位置是 **"Buy article"** / "Rent"；`/content/pdf/` 直连需要会话 cookie，**不要碰**。Springer 的 `data-track-action` 值是 `"download pdf"`（小写），Nature 是 `"download PDF"`，所以选择器统一用 `*=` + `i` 才能两边通用。
- **置信度** `公开资料推断`

#### `springer-portal` — springer.com

- **入口位置** 集团门户/图书落地页。**大多数页面根本没有 PDF**；期刊文章和图书章节会 302 到 link.springer.com。
- **推荐选择器**
  1. `a[data-track-action*="pdf" i]`
  2. `a[href*="link.springer.com/content/pdf"]`
- **特别注意事项** 这一站的正确行为多半是"**无控件** → 提示用户跳转后再点图标"，而不是硬找。如果 probe 发现 `location.hostname` 不在 `link.springer.com` 而页面上没有控件，note 里直接说"这篇在 Springer 门户页，请等它跳到文章页再点图标"。
- **⚠️ 顺序敏感**：`springer.com` 的后缀匹配会命中 `link.springer.com`，所以 **`springer-link` 必须排在 `springer-portal` 前面**，靠"取第一个命中"来决定用哪条规则。
- **置信度** `待实测`

#### `springeropen` — springeropen.com

- **入口位置** OA 文章页右上 **Download PDF** 按钮；全部内容免费。
- **推荐选择器**
  1. `a[data-track-action*="pdf" i]`
  2. `a[href*="/content/pdf/"]`
- **特别注意事项** `link.springeropen.com` 是另一个 host（旧脚本 `:24` 单独 `@match` 过），后缀匹配 `springeropen.com` 已自动覆盖，**不需要单列**。这里的 PDF 通常是 inline 返回，会进浏览器 PDF 阅读器而不落盘——走情况 A 兜底（见 §4.5）。
- **置信度** `公开资料推断`

#### `nature` — nature.com

- **入口位置** 文章页右侧栏 **Download PDF** 按钮；同一区域还有 **View PDF**（阅读器）。
- **推荐选择器**
  1. `a[data-track-action*="pdf" i]`
  2. `a.c-pdf-download__link`
  3. `a[href$=".pdf"][href*="/articles/"]`
- **特别注意事项** 两个按钮文案只差一个词，**必须靠 `href` 区分**（View PDF 指向 `/articles/xxx`，Download PDF 指向 `/articles/xxx.pdf`）。第三个选择器就是为了兜住这一点。部分文章只有 "Access through your institution"。
- **置信度** `公开资料推断`

### 3.3 Wiley / T&F / SAGE / CUP / OUP / ACM（6 站）

#### `wiley` — onlinelibrary.wiley.com

- **入口位置** 文章页标题区下方的 **PDF** 按钮（"Save PDF" 在同一下拉里）。
- **推荐选择器**
  1. `a[href*="/doi/pdfdirect/"]`
  2. `a[href*="/doi/pdf/"]`
  3. `a[data-track-action*="pdf" i]`
- **特别注意事项** Wiley 走 Cloudflare，且 2023 年后前端是 React 异步渲染——注入时控件可能还没进 DOM。**允许对 DOM 做短轮询**（例如 300 ms × 6 次，只看 DOM、不发请求），但**不允许**因为"没找到"就退回自己拼 URL。`pdfdirect` 才是直接下载，`/doi/pdf/` 有时会进阅读器。
- **置信度** `待实测`

#### `tandfonline` — tandfonline.com

- **入口位置** 文章页右上 **PDF** 链接，`href` 形如 `/doi/pdf/10.1080/xxx?needAccess=true`。
- **推荐选择器**
  1. `a[href*="/doi/pdf/"]`
  2. `a.showPdf`
  3. `a[data-track-action*="pdf" i]`
- **特别注意事项** 无权限时**不返回 403，而是跳到登录页**——所以"点下去没反应/跳到登录页"是权限问题，不是被封。`needAccess=true` 参数是页面自带的，保留原样即可，不要删。
- **置信度** `已由旧脚本验证`（`:123-125`）

#### `taylorfrancis` — taylorfrancis.com

- **入口位置** 图书/章节页的 **Download PDF**；ebook 平台大量章节只有 DRM 阅读器，没有纯 PDF 按钮。
- **推荐选择器**
  1. `a[href*="/doi/pdf/"]`
  2. `a[data-track-action*="pdf" i]`
- **特别注意事项** 与 tandfonline 同集团、不同代码库，**结构差异比想象的大**。找不到纯 PDF 控件时返回 `hasControl: false`，让用户手动处理——不要为了"能下"去点阅读器里的打印/导出（那是在绕过 DRM，明确不做）。
- **置信度** `待实测`

#### `sagepub` — journals.sagepub.com

- **入口位置** 文章页 **PDF** 链接（`/doi/pdf/`）。
- **推荐选择器**
  1. `a[href*="/doi/pdf/"]`
  2. `a[data-track-action*="pdf" i]`
- **特别注意事项** **不要列 `/doi/epdf/`**。旧脚本 `:128` 把 epdf 也当候选，但 ePDF 是**只读阅读器**，点了不落盘、也不产生下载事件，只会让"情况 B"白等 10 秒。这是对旧脚本的一处明确修正。
- **置信度** `已由旧脚本验证`（`:126-129`，epdf 已剔除）

#### `cambridge` — cambridge.org

- **入口位置** 文章页右侧 **PDF** 按钮；`href` 形如 `/core/services/aop-cambridge-core/content/view/<32位ID>/<S...>`。
- **推荐选择器**
  1. `a[href*="/core/services/aop-cambridge-core/content/view/"]`
  2. `a[data-test="access-pdf"]`
  3. `a[aria-label*="pdf" i]`
- **特别注意事项** Core 平台常先弹一层 **"Access through your institution"** 中间页；如果 probe 时停留在这一层，页面上没有 PDF 控件 → 正常返回 `hasControl: false`，note 提示"请先选机构登录，再点图标"。图书章节页与期刊页的结构不同，章节页可能只有 "Buy chapter"。
- **置信度** `已由旧脚本验证`（`:97-103`）

#### `oup` — academic.oup.com

- **入口位置** 文章页 **PDF** 按钮，`href` 形如 `/jcr/article-pdf/60/1/1/.../xxx.pdf`。
- **推荐选择器**
  1. `a[href*="/article-pdf/"]`
  2. `a.pdf-link`
  3. `a[data-track-action*="pdf" i]`
- **特别注意事项** OUP 走 Cloudflare，未通过时是 "Checking your browser" 页——这种页面**必须被识别为 challenge 并触发 R4 熔断**，绝不能重试。部分图文文章（SVG/交互图）没有 PDF。
- **置信度** `已由旧脚本验证`（`:130-133`）

#### `acm` — dl.acm.org

- **入口位置** 文章页 "Access Options" 区的 **PDF** 按钮，`href` 形如 `/doi/pdf/10.1145/...`；OA 文章同样走这条路径。
- **推荐选择器**
  1. `a[href*="/doi/pdf/"]`
  2. `a[aria-label*="pdf" i]`
- **特别注意事项** ACM DL 有 Cloudflare "Just a moment" 页；且 ACM 的 PDF 计数（下载量）是作者可见的公开指标，**重复下载会直接体现在别人的论文页面上**——R7 的 DOI 去重在这里有额外意义。
- **置信度** `已由旧脚本验证`（`:134-137`）

### 3.4 学会/其他出版社（5 站）

#### `ieee` — ieeexplore.ieee.org

- **入口位置** 文档页工具栏的 **PDF** 按钮。**页面上通常没有指向 PDF 的 `<a>`**——按钮是 JS，点击后新开标签到 `/stampPDF/getPDF.jsp?tp=&arnumber=...`；`/stamp/stamp.jsp` 那一页是 **HTML 壳**，真正的 PDF 在它的 `<iframe>` 里。详见 §4.2。
- **推荐选择器**
  1. `a[href*="stampPDF/getPDF.jsp"]`
  2. `iframe#pdfFrame[src*="getPDF"]`
  3. `a[href*="/stamp/stamp.jsp"]`
  4. （只读校验，不用于点击）页面内 `xplGlobal.document.metadata.pdfUrl`
- **特别注意事项** **绝对不能拼 arnumber**（旧脚本 `:119` 的原罪）。三个选择器全落空时，返回 `hasControl: false`，note 写"这篇的 PDF 按钮由脚本动态打开，扩展点不到；请手动点页面上的 PDF 按钮，扩展会在监听模式里接住"。情况 C 的 120 s 监听在这里是主要路径，不是兜底。
- **置信度** `待实测` —— 注意旧脚本"验证"的是**构造 URL 能用**，不是"页面上有可点控件"，两者不是一回事。

#### `science-aaas` — science.org

- **入口位置** 文章页工具栏 **PDF** 按钮，`/doi/pdf/10.1126/...`；另有 ePDF 阅读器。
- **推荐选择器**
  1. `a[href*="/doi/pdf/"]`
  2. `a[data-track-action*="pdf" i]`
- **特别注意事项** Cloudflare 严格，且 science.org 的新闻/博客页（`/content/...`）根本没有 PDF——probe 要能区分"这是研究论文页"和"这是新闻页"，后者直接返回 `hasControl: false`。
- **置信度** `待实测`

#### `aps` — journals.aps.org

- **入口位置** 文章页右上 **PDF** 按钮，`href` 形如 `/prl/pdf/10.1103/PhysRevLett.130.101001`。
- **推荐选择器**
  1. `a[href*="/pdf/10.1103/"]`
  2. `a[href*="/pdf/"]`
- **特别注意事项** 期刊缩写前缀不同（`prl` / `prb` / `prc` / `prd` / `pre` / `pra` / `rmp` / `prx` / `prl`…），**选择器不能写死某个前缀**，用 `/pdf/10.1103/` 这一段做锚点最稳。RMP 有 Colloquium 等特殊页，结构略有差异。
- **置信度** `待实测`

#### `frontiers` — frontiersin.org

- **入口位置** 文章页右侧 **Download PDF** 按钮，`/journals/<刊>/articles/10.3389/.../pdf`。
- **推荐选择器**
  1. `a[href*="/articles/"][href$="/pdf"]`
  2. `main a[href$="/pdf"]`
- **特别注意事项** 页面上还有"推荐阅读"卡片和导航里的 pdf 链接，**必须限定在主内容区**（`main` / `article`），否则可能点到别篇文章。全 OA，无登录需求。
- **置信度** `公开资料推断`

#### `mdpi` — mdpi.com

- **入口位置** 文章页右上 **Download PDF** 按钮，`/2079-9292/13/1/1/pdf`。
- **推荐选择器**
  1. `a.UD_ArticlePDF`
  2. `a[href$="/pdf"]`
- **特别注意事项** MDPI 的 `/pdf` 与 `/htm` 同域、路径只差后缀，`a[href$="/pdf"]` 容易误中"PDF (xxx KB)"之外的其他链接；优先用带类名的第一条。全 OA，风控弱，但仍受 R5 额度约束。
- **置信度** `公开资料推断`

### 3.5 预印本与重定向器（2 站）

#### `arxiv` — arxiv.org

- **入口位置** abs 页（`/abs/2401.12345`）右侧的 **PDF** 链接，`href="/pdf/2401.12345"`。
- **推荐选择器**
  1. `a[href*="/pdf/"]`
- **特别注意事项** **`/pdf/` 本身就是 PDF 直链**，不需要解包、不需要找 citation meta（见 §4.3）。`/pdf/` 会 302 到带版本号的 URL（`/pdf/2401.12345v2`），`chrome.downloads.download` 会自动跟随，**不要自己处理重定向**。不要用 `/e-print/`（那是源码包，常常是 tar.gz）。`export.arxiv.org` 由后缀匹配覆盖。
- **置信度** `已由旧脚本验证`（`:184` 的 `.pdf` 直链判断 + `:196` 的通用兜底命中）

#### `doi-org` — doi.org

- **入口位置** 无。纯 302 重定向器。
- **推荐选择器** 空（`controls: []`）。
- **特别注意事项** 旧脚本 `:363` 明确跳过了这一站，这是对的——在 doi.org 上 probe 只会误判"无 PDF"，因为真正的文章页还没加载。正确行为：`redirectOnly: true`，popup 显示"这是 DOI 重定向页，浏览器跳转到出版商页面后再点图标"，**不进入情况 C 的监听模式**（否则会白等 120 s）。
- **置信度** `已由旧脚本验证`（`:363`）

---

## 4. 五个坑（前三个是硬坑）

### 4.1 Elsevier 的 `/pdfft`：直连风控最严

ScienceDirect 的 PDF 链接**不是静态路径**，而是带一次性签名的端点：`/science/article/pii/<PII>/pdfft?md5=...&pid=...&token=...`，部分响应还会带 `crasolve` 参数。三个后果：

1. **不能拼**。你拼不出正确的 `md5`/`token`。旧脚本虽然是从 DOM 里取现成 href（`:107`），但它取完就 `fetch` 直连——签名是给"浏览器导航"签的，脚本 `fetch` 过去，`Sec-Fetch-*` 全不对，`crasolve` 就会拦。
2. **不能存**。签名过期后同一个 URL 返回的是挑战页而不是 PDF，缓存它等于制造一次必然失败的请求。
3. **不能复用**。同一 URL 第二次请求（哪怕隔几分钟）也会被视为异常——真实用户不会对同一 PDF 端点连打两次。

**正确做法**：只 `el.click()` 那个带 `#pdfLink` 的按钮，让浏览器用自己的 cookie、自己的签名、自己的 `Sec-Fetch-Mode: navigate` 去发这一条请求。这是 R2 存在的全部理由。

### 4.2 IEEE 的 `stamp.jsp` 是 HTML 壳，绝不能拼 arnumber URL

```
/stamp/stamp.jsp?tp=&arnumber=1675516      ← HTML 壳，不是 PDF
   └─ <iframe src="/stampPDF/getPDF.jsp?tp=&arnumber=1675516&...">   ← 真 PDF 在这
```

旧脚本的做法（`:115-121` + `:205-215`）是：从 `location.pathname` 抠出 `arnumber` → 自己拼 `stamp.jsp` 的 URL → `fetch` 这个壳 → 正则抠 iframe 的 `src` → 再 `fetch` 一次。**单篇 2–3 次请求，且第一个 URL 页面上根本不存在。**

为什么这条特别致命（审计 §2 V5）：**"请求了一个页面上不存在的 URL"不需要任何统计模型就能被判定为自动化**。它不依赖频率、不依赖会话画像，日志里一眼可见。

**正确做法**：按顺序找 ①`a[href*="stampPDF/getPDF.jsp"]` ②`iframe#pdfFrame[src*="getPDF"]` ③`a[href*="/stamp/stamp.jsp"]`。全落空 → 返回无控件 → 走情况 C 监听（用户手动点，扩展只接住 `downloads.onCreated`，**0 个请求**）。

### 4.3 arXiv 本身就是 PDF 直链

`arxiv.org/pdf/2401.12345` 直接返回 `application/pdf`，没有中间页、没有签名、没有 iframe。所以：

- **不要**走 `citation_pdf_url` 解析（虽然 arXiv 也提供，但没必要，多一层解析就多一个失效点）。
- **不要**用 `/e-print/`（源码包，常常是 `.tar.gz`，`assertPdfFile` 会拒）。
- **不要**自己拼 `.pdf` 后缀（arXiv 的 abs 页链接是 `/pdf/`，不是 `/pdf/xxx.pdf`）。
- `/abs/` 页 → 点 `/pdf/` 链接 → 302 到版本化 URL → 下载。`chrome.downloads.download` 会自动跟随 302，不要自己处理。
- 本站可以 `allowDirectHref: true`：直接对页面上的 `/pdf/` 链接调 `downloads.download`，省掉"点击 → 进阅读器 → 再点图标"的两步。

### 4.4 附加坑：`citation_pdf_url` 兜底不等于安全

DESIGN §6 允许通用兜底 `meta[name="citation_pdf_url"]`（只作为 href，不点）。但**这个 meta 在多个站上指的就是签名端点**：

| 站点 | `citation_pdf_url` 指向 | 用它兜底的后果 |
|---|---|---|
| ScienceDirect | 同一个签名 `/pdfft?...` | 等于绕过按钮直连，触发 `crasolve` |
| IEEE | `stampPDF/getPDF.jsp?...` | 等于绕过点击流，且没有 referer 链 |
| Wiley | `/doi/pdfdirect/...` | 尚可，但仍在 Cloudflare 后面裸取 |
| arXiv | `/pdf/...` | 完全安全（就是直链） |

**建议**：`citation_pdf_url` 兜底加一张排除名单 `CITATION_PDF_URL_DENY = ['sciencedirect.com','ieeexplore.ieee.org','onlinelibrary.wiley.com']`，名单内的站只在 `controls` 全空时提示"未找到可点按钮，请手动下载"，**不发请求**。

### 4.5 附加坑：inline PDF 不落盘

很多站（arXiv、SpringerOpen、部分 OUP/Nature 文章）返回 PDF 时**不带 `Content-Disposition: attachment`**，浏览器会内嵌渲染而不是存文件 → `downloads.onCreated` 不触发 → 情况 B 白等 10 秒超时。

**这不是 bug，是浏览器的正常行为**。正确路径是情况 A：用户看到 PDF 已经在标签页里渲染出来，**再点一次扩展图标**，此时 `document.contentType === 'application/pdf'`，直接 `downloads.download(tab.url)`。

因此 popup 的超时文案不要写"下载失败"，要写：

> 没等到下载。如果 PDF 已经在页面里打开了，再点一次图标就能存下来。

---

## 5. 置信度与实测方法

### 5.1 三档定义

| 标记 | 含义 | 能信到什么程度 |
|---|---|---|
| `已由旧脚本验证` | 选择器来自 `lit-uploader.user.js` 的 `SITE_RULES`（`:96-138`），作者实测过能取到链接 | 只能信"曾经存在过"。出版商改版后可能失效；且旧脚本验证的是"取 href"，不是"点击能触发下载" |
| `公开资料推断` | 来自页面结构常识、公开文档、同类站点的通用模式 | 方向对，具体 class 名可能差一版 |
| `待实测` | 结构可能已变（SPA 化、改版、Cloudflare 前置），必须用真实页面确认 | **上线前必须验证**，否则该站等于没有规则 |

### 5.2 `待实测` 清单（6 站，上线前必验）

`springer-portal`、`wiley`、`taylorfrancis`、`ieee`、`science-aaas`、`aps`

### 5.3 一条命令实测（只读 DOM，不发请求）

在目标文章页的 DevTools Console 里跑：

```js
(() => {
  const hits = [...document.querySelectorAll('a[href], iframe[src], button')]
    .filter(el => /pdf|download|pdfft|stamp/i.test(
      (el.getAttribute('href') || el.getAttribute('src') || '') + ' ' + el.textContent))
    .slice(0, 20)
    .map(el => ({
      tag: el.tagName,
      cls: String(el.className || '').slice(0, 40),
      href: el.getAttribute('href') || el.getAttribute('src'),
      text: el.textContent.trim().replace(/\s+/g, ' ').slice(0, 30),
    }));
  console.table(hits);
  copy(JSON.stringify(hits, null, 2));
})();
```

**判定标准**：

- 结果里有一个**用户用鼠标点得动**的元素（`a` 有 href / `button` 有可见文字）→ 把它写进 `controls`。
- 只能从网络面板或 JS 变量里看到 PDF 端点，DOM 里没有可点元素 → 该站写 `controls: []`，靠情况 C 监听，**不许拼**。
- 注意 `text` 列里的文案：含 `Purchase` / `Buy` / `Rent` / `Subscribe` 的元素**不能**进 `controls`。

### 5.4 规则合格的三个判据

1. **每条 `controls` 里的选择器，都在真实页面上能用 `document.querySelector` 命中一个可见元素**（`el.offsetParent !== null`）。
2. **命中的元素点下去会产生 1 个下载**（或进入 PDF 阅读器，再由情况 A 接住），而不是跳到购买页/登录页。
3. **规则里没有任何 `http`/`/pdf/` 开头的字符串常量**——只有 CSS 选择器。`grep -n "https\\?://" rules.js` 的结果应当是 0（注释除外）。

---

## 6. `LIT.SITE_RULES`（可直接粘进 `src/lib/rules.js`）

```js
/* ── 站点规则 ────────────────────────────────────────────────────────────
 * 契约：DESIGN.md §6。只写选择器，禁止 URL 模板。
 * hosts：后缀匹配 —— host === s || host.endsWith('.' + s)，已含子域。
 * 数组顺序即匹配优先级（取第一个命中），故 link.springer.com 必须排在 springer.com 之前。
 * controls：按顺序取第一个在页面上可见的控件，只点它，不再找下一个。
 * hrefs：仅当 allowDirectHref === true 时使用。
 * redirectOnly：true 时 popup 只提示、不动作、不进入监听模式。
 * ────────────────────────────────────────────────────────────────────── */
globalThis.LIT = globalThis.LIT || {};
LIT.SITE_RULES = [
  {
    id: 'sciencedirect',
    hosts: ['sciencedirect.com'],
    controls: ['a#pdfLink', 'a.download-pdf-link', 'a[href*="/pdfft"]', 'a[aria-label*="PDF" i][href*="/pii/"]'],
    hrefs: [],
    note: 'Elsevier 对 /pdfft 直连风控最严：只点按钮，绝不构造或复用 URL。认准 "Download PDF"，不要点 "Download full issue" 或 "Purchase PDF"',
  },
  {
    id: 'springer-link',
    hosts: ['link.springer.com'],
    controls: ['a[data-track-action*="pdf" i]', 'a.c-pdf-download__link', 'a[href*="/content/pdf/"]'],
    hrefs: [],
    note: 'Springer 文章页：右上角 Download PDF。未订阅时该位置是 Buy article，点了没用',
  },
  {
    id: 'springer-portal',
    hosts: ['springer.com'],
    controls: ['a[data-track-action*="pdf" i]', 'a[href*="link.springer.com/content/pdf"]'],
    hrefs: [],
    note: 'Springer 门户页多数没有 PDF，等它跳到 link.springer.com 文章页后再点图标',
  },
  {
    id: 'springeropen',
    hosts: ['springeropen.com'],
    controls: ['a[data-track-action*="pdf" i]', 'a[href*="/content/pdf/"]'],
    hrefs: [],
    note: 'SpringerOpen 全 OA；若 PDF 在页面里直接打开而不落盘，再点一次图标即可存入',
  },
  {
    id: 'nature',
    hosts: ['nature.com'],
    controls: ['a[data-track-action*="pdf" i]', 'a.c-pdf-download__link', 'a[href$=".pdf"][href*="/articles/"]'],
    hrefs: [],
    note: 'Nature：Download PDF 与 View PDF 并排，认 href 以 .pdf 结尾的那个',
  },
  {
    id: 'wiley',
    hosts: ['onlinelibrary.wiley.com'],
    controls: ['a[href*="/doi/pdfdirect/"]', 'a[href*="/doi/pdf/"]', 'a[data-track-action*="pdf" i]'],
    hrefs: [],
    note: 'Wiley 前端异步渲染，按钮可能晚出现；找不到就等一秒再看，绝不自己拼 URL',
  },
  {
    id: 'tandfonline',
    hosts: ['tandfonline.com'],
    controls: ['a[href*="/doi/pdf/"]', 'a.showPdf', 'a[data-track-action*="pdf" i]'],
    hrefs: [],
    note: 'T&F：点 PDF 若跳到登录页，说明机构没权限，不是被封',
  },
  {
    id: 'taylorfrancis',
    hosts: ['taylorfrancis.com'],
    controls: ['a[href*="/doi/pdf/"]', 'a[data-track-action*="pdf" i]'],
    hrefs: [],
    note: 'T&F 图书平台：很多章节只有 DRM 阅读器、没有纯 PDF。找不到就手动处理，扩展不碰阅读器',
  },
  {
    id: 'sagepub',
    hosts: ['journals.sagepub.com'],
    controls: ['a[href*="/doi/pdf/"]', 'a[data-track-action*="pdf" i]'],
    hrefs: [],
    note: 'SAGE：只认 /doi/pdf/。ePDF 是只读阅读器，点了不落盘，故不列入控件',
  },
  {
    id: 'cambridge',
    hosts: ['cambridge.org'],
    controls: ['a[href*="/core/services/aop-cambridge-core/content/view/"]', 'a[data-test="access-pdf"]', 'a[aria-label*="pdf" i]'],
    hrefs: [],
    note: 'Cambridge Core：若停在 "Access through your institution"，先选机构登录再点图标',
  },
  {
    id: 'oup',
    hosts: ['academic.oup.com'],
    controls: ['a[href*="/article-pdf/"]', 'a.pdf-link', 'a[data-track-action*="pdf" i]'],
    hrefs: [],
    note: 'OUP 走 Cloudflare：看到 "Checking your browser" 就是被拦，立刻停手，今天别再碰这个站',
  },
  {
    id: 'acm',
    hosts: ['dl.acm.org'],
    controls: ['a[href*="/doi/pdf/"]', 'a[aria-label*="pdf" i]'],
    hrefs: [],
    note: 'ACM DL 有 Cloudflare 挑战页；重复下载会显示在作者的公开下载量里，同一篇别下第二次',
  },
  {
    id: 'ieee',
    hosts: ['ieeexplore.ieee.org'],
    controls: ['a[href*="stampPDF/getPDF.jsp"]', 'iframe#pdfFrame[src*="getPDF"]', 'a[href*="/stamp/stamp.jsp"]'],
    hrefs: [],
    note: 'IEEE 的 PDF 按钮由脚本动态打开，页面上常没有链接。找不到就用监听模式：你自己点 PDF，扩展只负责接住。绝不拼 arnumber',
  },
  {
    id: 'science-aaas',
    hosts: ['science.org'],
    controls: ['a[href*="/doi/pdf/"]', 'a[data-track-action*="pdf" i]'],
    hrefs: [],
    note: 'science.org：只对研究论文页有效，新闻/博客页没有 PDF',
  },
  {
    id: 'aps',
    hosts: ['journals.aps.org'],
    controls: ['a[href*="/pdf/10.1103/"]', 'a[href*="/pdf/"]'],
    hrefs: [],
    note: 'APS：PDF 路径带刊名缩写（prl/prb/rmp…），用 /pdf/10.1103/ 做锚点，不要写死刊物',
  },
  {
    id: 'frontiers',
    hosts: ['frontiersin.org'],
    controls: ['a[href*="/articles/"][href$="/pdf"]', 'main a[href$="/pdf"]'],
    hrefs: [],
    note: 'Frontiers 全 OA；选择器限定主内容区，避免点到推荐位里的别篇文章',
  },
  {
    id: 'mdpi',
    hosts: ['mdpi.com'],
    controls: ['a.UD_ArticlePDF', 'a[href$="/pdf"]'],
    hrefs: [],
    note: 'MDPI 全 OA；/pdf 与 /htm 路径只差后缀，优先用带类名的第一个选择器',
  },
  {
    id: 'arxiv',
    hosts: ['arxiv.org'],
    controls: ['a[href*="/pdf/"]'],
    hrefs: ['a[href*="/pdf/"]'],
    allowDirectHref: true,
    note: 'arXiv 的 /pdf/ 就是 PDF 直链，直接下载即可；不要用 /e-print/（源码包）',
  },
  {
    id: 'doi-org',
    hosts: ['doi.org'],
    controls: [],
    hrefs: [],
    redirectOnly: true,
    note: 'DOI 重定向页，不在这里动作。等浏览器跳到出版商页面后再点图标',
  },
];
```

**粘贴后自检**（三条，缺一不可）：

```bash
grep -n "https\?://" 06-extension/src/lib/rules.js   # 期望：只出现在注释里，代码里 0 处
node --check 06-extension/src/lib/rules.js           # classic script，无 import/export
node -e "require('./06-extension/src/lib/rules.js')"  # 尾部 module.exports 能跑通
```

**`redirectOnly` 是新增字段**（DESIGN §6 里没有）。若 B 代理未实现，退化行为是 `controls` 为空 → 进入情况 C 监听 120 s，功能上不致命，但会白等。已在 `SAFETY-AUDIT.md` §8.2 里一并提出，建议契约下一版补上。
