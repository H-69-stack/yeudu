# 文献 PDF 安全取回扩展 · 设计契约（v2.2）

> 本文件是三个子代理共用的**唯一契约**。任何实现细节与本文件冲突时，以本文件为准；
> 如果本文件本身有错，先在返回结果里指出，不要各自改一套。

## 0. 背景：旧脚本为什么会被封

旧脚本 `03-code/userscript/lit-uploader.user.js`（Tampermonkey，v1.2.0）的行为链：

1. `boot()` 在**每次页面加载**时自动 `run()`，并且每 2 秒轮询 `location.href`，SPA 路由一变就再跑一次
   → 用户"只是浏览"也会触发下载，一天下来请求量远超人工。
2. 用 `fetch` / `GM_xmlhttpRequest` **直接抓 PDF 端点**（`fetchPdfBlob` → `readBody`），
   自造 `Accept: application/pdf,*/*` 头，没有导航链、没有 `Sec-Fetch-Dest: document`
   → 在 WAF 眼里就是"脚本在拉文件"，不是"人在点下载"。
3. `CHALLENGE_STATUS=[403,429,503]` + `CHALLENGE_RETRY_MAX=18` + 每 10 秒重试
   → 被限流后**对同一个端点连打 18 次 / 3 分钟**，这是最致命的封号触发器。
4. 人机验证通过后**重新发现链接并再次抓取**，等于在挑战页面上继续打 → 判定为绕过机器人防护。
5. 配额 `DAILY_CAP=60`、`MIN_INTERVAL_MS=15000` → 理论上 4 分钟就能刷 15 篇，远超"人工阅读"节奏。
6. IEEE 分支**凭空拼** `stamp.jsp?arnumber=` URL（页面上并没有这个链接），再二次请求 iframe 里的 `getPDF`
   → 单篇 2 次请求，且 URL 不是页面给的。

结论：封号不是因为"下载了 PDF"，而是因为**自动化节奏 + 直连 PDF 端点 + 被拦后重试**。
新方案必须从根上消除这三点，而不是把间隔调大一点。

## 1. 目标与非目标

**目标**
- 在 Zotero（或任何文献管理器）里点链接 → 浏览器打开出版商页面（学校账号已登录）→
  **点一下扩展图标** → PDF 自动下载到本机；若 DOI 命中本地文献库（7317），再自动入库。
- 一屏就能看清：这篇能不能下、今天还剩几次额度、这个站点是否在冷却期。
- 全过程可审计：请求次数、时间、域名、DOI 都有本地日志。

**非目标**
- 不做批量、不做后台队列、不做自动翻页、不做"帮我下这一整期"。
- 不做任何形式的反爬绕过（不换 UA、不改请求头、不接打码、不导出 Cookie）。
- 不读取、不上传用户的 Cookie / 密码 / 浏览历史。

## 2. 安全红线（8 条，代码里必须能指出来）

| # | 红线 | 落地方式 |
|---|---|---|
| R1 | **绝不自动触发**。只有用户点击图标/快捷键/右键菜单才动作 | 无 `content_scripts` 自动注入；用 `activeTab` + `chrome.scripting` 按需注入 |
| R2 | **绝不自己发 PDF 请求**。唯一允许的网络动作是"浏览器级别的下载"（`chrome.downloads.download`）或"点击页面上真实存在的下载控件" | 代码里禁止 `fetch`/`XMLHttpRequest` 指向非 `127.0.0.1` 的地址 |
| R3 | **绝不重试**。一次点击最多产生 1 个下载请求；失败就停，交给用户 | 无 retry 循环；`onCreated` 10s 超时即放弃 |
| R4 | **被拦立即熔断**。403/429/验证页 → 该域名冷却 24h，全局暂停 30min，并明确告知 | `governor.js` 的 `cooldownUntil` / `holdUntil` |
| R5 | **硬上限**。日 20 / 时 6 / 单域日 8 / 全局间隔 45s / 同域间隔 120s；上限不可调高（可调低） | `HARD_CAPS`，options 页只能往下调 |
| R6 | **不伪造身份**。不改 UA、不加自定义请求头、不碰 Cookie、不用代理 | manifest 不申请 `cookies`/`webRequest`/`proxy` |
| R7 | **不重复下载**。同一 DOI 180 天内不再下第二次 | `ledger` |
| R8 | **最小权限**。只申请 `activeTab` `scripting` `downloads` `storage` + 127.0.0.1 host | manifest 里逐条注释为什么需要 |

> "绝对安全"在技术上无法承诺（出版商的判定模型不公开、账号可能已在观察名单上）。
> 我们能承诺的是：**把已知的全部封号向量消除，并把请求量压到低于人工阅读水平**。
> 文档里必须原样保留这句话，不许改成"保证不封号"。

## 3. 架构

```
06-extension/
├─ manifest.json            MV3
├─ src/
│  ├─ lib/rules.js          站点规则（同步给 content 用，故必须是 classic script）
│  ├─ lib/governor.js       纯函数限速决策（可单测）
│  ├─ lib/util.js           host 匹配 / DOI 归一化 / 时间格式化
│  ├─ content.js            DOM 探测 + 点击（只在注入后存在，不联网）
│  ├─ background.js         service worker：编排 / 存储 / 下载 / 入库
│  ├─ popup.html|css|js     主界面
│  ├─ options.html|css|js   设置
├─ test/                    node --test 跑的纯逻辑测试
└─ docs/                    A 代理负责
```

**脚本形态**：所有 `src/**/*.js` 一律 **classic script**（不用 `import`/`export`），
挂到 `globalThis.LIT`，文件尾部加 `if (typeof module !== 'undefined') module.exports = ...`
以便 Node 单测直接 `require`。SW 用 `importScripts('../lib/...')` 引入（非 module worker）。

**权限最小化**：
```json
"permissions": ["activeTab","scripting","downloads","storage"],
"host_permissions": ["http://127.0.0.1:7317/*","http://localhost:7317/*"]
```
不要 `<all_urls>`、不要 `tabs`、不要 `cookies`、不要 `webRequest`。
（`activeTab` 在用户点图标时授予当前标签页的临时访问权，足够注入和读 DOM。）

## 4. 一次点击的完整时序

```
用户点图标
  └─ popup 打开 → 向 SW 要状态
       └─ SW: tabs.query(active) → scripting.executeScript 注入 rules/util/content
            └─ content: PROBE → {host, doi, arxiv, title, isPdfDocument, hasControl, controlLabel, paywall, challenge}
                 └─ popup 渲染：标题 / DOI / 库内匹配(可选) / 额度 / 冷却 / 按钮
用户点「下载并入库」
  └─ SW: governor.decide()  ← 不过就只显示原因，不发任何请求
       ├─ 情况 A：当前标签页本身就是 PDF → downloads.download(tab.url)
       ├─ 情况 B：页面有官方下载控件 → content: CLICK（el.click()）
       │        └─ 监听 downloads.onCreated，10s 内没动静 → 放弃并提示
       └─ 情况 C：没有控件 → 进入「监听模式」120s：
                用户自己点页面上的下载按钮，扩展只负责接住并入库（不发任何请求）
  └─ onCreated → 等 state=complete（最多 180s，含"另存为"对话框）
       └─ downloads.search(id) → filename（绝对路径）
            └─ POST /api/works/:no/asset/from-path  {path, sourceUrl}
                 └─ 服务端校验 + 入库 → popup 显示「已入库 4.6，1.8 MB，12 页」
```

**关键约束**：A/B 两种情况合计最多产生 1 个下载请求；C 情况 0 个。
任何分支都不允许"失败了换个 URL 再试"。

## 5. 调速器规格（`src/lib/governor.js`）

纯函数，输入状态与当前动作，输出决策，不碰 storage、不碰网络。

```js
decide(state, {host, doi, now}) -> {
  allow: boolean,
  kind: 'ok'|'cooldown'|'hold'|'interval'|'domain-interval'|'hour-cap'|'day-cap'|'domain-cap'|'duplicate'|'paused',
  reason: string,      // 中文，直接给用户看
  waitMs: number,      // kind=interval/domain-interval/cooldown 时给出剩余等待
}
```

`state` 形如：
```js
{
  pausedUntil: 0,
  holdUntil: 0,                 // 全局熔断（被拦后 30min）
  dayKey: '2026-11-04',
  dayCount: 7,
  hourKey: '2026-11-04T18',     // 按小时分桶
  hourCount: 2,
  lastTs: 0,                    // 全局上一次成功下载
  hosts: { 'link.springer.com': { lastTs: 0, dayCount: 2, dayKey: '2026-11-04', cooldownUntil: 0 } },
  dois:  { '10.1000/xyz': 1730000000000 }   // doi -> 首次下载时间
}
```

> **v2.1 补充：时区必须写死为本地时间（Asia/Shanghai）。**
> `dayKey` 形如 `2026-11-04`，`hourKey` 形如 `2026-11-04T18`，**一律由本地时间手工拼接**
> （`d.getFullYear()` / `getMonth()+1` / `getDate()` / `getHours()`），
> **禁止使用 `toISOString()`**。旧脚本正是栽在 UTC 日界上
> （`lit-uploader.user.js:247`、`:259`）：用户在北京时间 00:30 操作时会被算进前一天，
> 日配额提前重置，实际请求量翻倍。测试必须覆盖跨日点：
> `2026-11-04T16:30:00Z`（= 北京 11-05 00:30）必须归入 `dayKey='2026-11-05'`、`hourKey='2026-11-05T00'`。

默认值与硬上限：

| 项 | 默认 | 硬上限（不可超过） |
|---|---|---|
| 全局最小间隔 | 45 000 ms | 下限 20 000 ms |
| 同域最小间隔 | 120 000 ms | 下限 45 000 ms |
| 每小时 | 6 | 12 |
| 每天 | 20 | 40 |
| 单域每天 | 8 | 15 |
| 被拦后域名冷却 | 24 h | 下限 6 h |
| 被拦后全局暂停 | 30 min | 下限 10 min |
| 同 DOI 去重期 | 180 天 | — |

`decide` 的判定顺序（先到先返回）：
`paused` → `hold` → `cooldown`(该域) → `duplicate` → `day-cap` → `hour-cap` → `domain-cap`
→ `interval` → `domain-interval` → `ok`。

## 6. 站点规则（`src/lib/rules.js`）

```js
{
  id: 'sciencedirect',
  hosts: ['sciencedirect.com'],           // 后缀匹配，自动含子域
  controls: ['a[href*="/pdfft"]', 'a.download-pdf-link'],  // 页面真实存在的下载控件
  hrefs: [],                              // 仅 allowDirectHref=true 时使用
  note: 'Elsevier 对 /pdfft 直连风控最严，只点按钮，不构造 URL'
}
```
```js
{
  id: 'doi',
  hosts: ['doi.org', 'dx.doi.org'],
  controls: [],
  redirectOnly: true,        // v2.1 新增：只探测+提示跳转，不点击、不下载、不计配额
  note: '这是 DOI 解析器，真实出版商在跳转后，需要用户在落地页再点一次'
}
```

通用兜底：`meta[name="citation_pdf_url"]`。**v2.1 起必须带排除名单**：

```js
metaFallbackExclude: ['sciencedirect.com', 'ieeexplore.ieee.org', 'onlinelibrary.wiley.com']
```

原因：这三个站点的 `citation_pdf_url` 指向**带签名 token 的直连端点**（ScienceDirect 就是 `/pdfft?md5=...&pid=...`）。
拿它去下载等价于绕过页面控件直接打取件接口，正是 R2 明令禁止的行为。
命中排除名单时，该 meta 只能作为"此页有下载入口"的弱信号用于提示，**绝不使用其 URL**。

**禁止**：根据文章 ID 拼 URL（IEEE `stamp.jsp` 那套必须删掉）。

**v2.1 补充：`allowDirectHref` 默认 `false`。** 即使设置页开启，也只允许：
1. 与当前页**同源**的 href；
2. 且不得命中签名端点黑名单 `/pdfft|stamp|getPDF|download\?|file\?/i`；
3. 且必须是 `http/https`。
违反任一条直接拒绝，并在审计日志记 `refused`。

必须覆盖的站点（沿用旧脚本的 match 列表）：
cambridge.org, link.springer.com, springer.com, springeropen.com, sciencedirect.com,
onlinelibrary.wiley.com, ieeexplore.ieee.org, dl.acm.org, tandfonline.com, taylorfrancis.com,
journals.sagepub.com, academic.oup.com, mdpi.com, nature.com, science.org, journals.aps.org,
frontiersin.org, arxiv.org（**含 `export.arxiv.org`**）, doi.org / dx.doi.org（`redirectOnly`，只做重定向提示）。

规则里只允许写**选择器**，不允许写 URL 模板。

## 7. 服务端新增接口（C 代理实现）

```
POST /api/works/:no/asset/from-path
Origin: chrome-extension://<id>
X-Lit-Extension: 1
Content-Type: application/json

{ "path": "C:\\Users\\me\\Downloads\\paper.pdf", "move": false, "sourceUrl": "https://..." }
```

成功 `201`（或同内容 `200`）：
```json
{ "assetId": 12, "pageCount": 12, "fileSize": 1834021, "relPath": "4.6__levels-of-agi.pdf", "replaced": false, "moved": false }
```
失败：沿用 `{ error: { code, message, detail, traceId } }`。

服务端校验（缺一不可）：
1. `path` 必须是绝对路径；`realpath` 后必须落在 `download.browserDownloadDir` 内（默认 `os.homedir()/Downloads`）。
2. 后缀 `.pdf`（大小写不敏感）、是普通文件（非符号链接）、`mtime` 在 `importFromPath.maxAgeMs`（默认 24h）内。
3. 体积 ≥ `minPdfBytes`(8192) 且 ≤ `maxBytes`。
4. 走既有 `assertPdfFile`（魔数 + 页数 + 体积三连）。
5. 落盘目标名一律 `resolveAssetTarget` 生成，沿用 `commitAtomic` + `commitAsset({source:'browser'})`。
6. `move=true` 时才删除源文件，且删除前再次 realpath 校验。
7. 仅该路由放行 `chrome-extension://` 来源；其余写接口的 Origin 校验不变。
8. **`sourceUrl` 落库前剥掉 query 与 hash**（服务端自己清洗，不依赖客户端）：
   ScienceDirect 的页面 URL 带签名 token，存进库里等于留一份可重放的凭证。
   只保留 `origin + pathname`，协议限 `http/https`，长度 ≤ 2000，不合格置空。

**为什么需要这个接口**：扩展**不读取 PDF 字节**（读了就得自己发请求），
只把"Chrome 已经下好的文件路径"交给本地服务。这是"零直连"能落地的关键。

## 8. 入库与降级

- 服务在线 → 下载后自动 `from-path` 入库，popup 显示条目号。
- 服务离线 → **仍然完成下载**，popup 提示"已下载到 Downloads，未入库（服务未启动）"，并在本地 `pending` 里保留 7 天，下次启动时补录。
- 库里没有这篇（DOI 未命中）→ 只下载，不入库，提示"库里没有这条，已下载；如需入库请先在系统里建条目"。

**v2.1 补充：情况 C（用户手动下载）必须先做归属校验。**
监听窗口内新增的下载，只有满足以下任一条件才认领入库：
1. 下载项的 `url` / `finalUrl` / `referrer` 的 host 等于当前页 host；
2. 或 `referrer` 以当前页 URL（去掉查询串）开头。

不满足 → **不入库**，审计日志记 `refused`，popup 提示"检测到未认领的下载，已忽略"。
理由：否则用户随手在别的标签下个无关 PDF，会被塞进当前这条文献。

## 9. 审计日志

`chrome.storage.local.audit`（环形缓冲 500 条）：
```js
{ ts, host, doi, action: 'probe'|'click'|'download'|'import'|'blocked'|'refused', result, detail }
```
options 页可导出 JSON。日志里**不得**出现 Cookie、URL 查询串里的 token。

## 10. 验收标准

1. `node --check` 通过所有 `src/**/*.js`。
2. `node --test 06-extension/test/*.test.cjs` 全绿（governor 的 9 种 kind 都要有 case）。
3. `03-code` 既有 69 个测试不回归；新增 `asset-from-path` 测试全绿。
4. 本地假站点（`04-test/extension-harness/fake-site.mjs`）跑通：
   - 点一次图标 → 控制台**只出现 1 条** PDF 请求 → 文件落盘 → 入库成功。
   - 连点 3 次 → 第 2、3 次被 `interval` 拦下，**控制台不再出现新请求**。
   - 服务停掉 → 仍能下载，popup 提示未入库。
5. 代码里全局搜索 `fetch(` / `XMLHttpRequest`，除 `127.0.0.1` 外没有任何目标。
6. `06-extension/tools/redline-check.mjs` 退出码为 0（无 FAIL）。该脚本把 R1–R8 固化成可重复执行的静态检查。

## 11. 修订记录

**v2.2**（三方交付后的整合复核，2026-11-04）
- 修复 `src/content.js` 的 `detectDoi()`：原来在 URL 兜底分支里 `return norm(location.href)`，把**整条 URL 当成 DOI** 返回。后果是「同 DOI 180 天不重复」和按 DOI 查库全部失效。改为只从 URL 中摘 `10.\d{4,9}/...` 片段，摘不到就返回空串。
- 新增未知站点兜底 `locateGeneric()`：只认页面自己声明的 PDF 入口（`a[download][href$=".pdf" i]` → `a[href$=".pdf" i]`（需锚文本命中 pdf/download/下载/全文）→ `a[download][href]`），并校验协议与 `visible()`。规则命中但选择器失效时只退到第一条最硬的兜底。原因：19 个站点的规则不可能覆盖全部出版商，未知站点原先是「直接放弃」，现在可以安全地退一步。
- `content.js` 的 `click()` 去掉「站点不在列表就返回」的早退，改由 `locateControl` 统一决定。
- 新增两个可重复执行的浏览器侧验证脚本，补上 §10 第 4 条的人工环节：
  - `tools/probe-dom.mjs`：真机 Chromium 打开假站点、注入 `content.js`、用桩替换 `chrome.runtime.onMessage`，断言 probe 认得出 DOI/控件、点击落在 `/pdf/fake.pdf`，且**探测阶段零请求**。
  - 同脚本 `--live-click`：不打桩，断言**一次点击只产生一个 PDF 请求**（`/__stats` 的 `pdfRequests` +1）。
- `manifest.json` 补 `icons` 与 `action.default_icon`（4 个尺寸）。
- 新增 `test/load-background.test.cjs`：用 chrome API 桩在 Node 里真正执行一遍 `src/background.js`，断言顶层不抛异常且 `runtime.onMessage`/`onStartup`/`onInstalled`/`downloads.onCreated`/`downloads.onChanged`/`commands.onCommand` 都注册成功。原因：Chrome 156 已不再支持 `--load-extension` 的自动化装载，SW 顶层若抛错会表现为"扩展装了但完全没反应"，改用这条检查兜住。
- 验证结果：扩展单测 37/37、`node --check` 全通过、`redline-check` FAIL 0 / WARN 2（均为已确认的界面倒计时与两处受控下载调用）、`03-code` 167/167。
- 服务端 `from-path` 全链路在**库副本 + 临时实例（7318）**上跑通：201 → `source:"browser"`、`sourceUrl` 已剥 query/hash、同文件重复导入 200 `sameContent`、`GET /api/assets/:id/file` 返回 `%PDF-`。真实库未被写入。

**v2.1**（依据 `docs/SAFETY-AUDIT.md` §8 的审计结论）
- §5 明确 `dayKey`/`hourKey` 使用本地时区（Asia/Shanghai），禁止 `toISOString()`，补跨日测试。
- §6 `citation_pdf_url` 兜底加排除名单（sciencedirect / ieeexplore / wiley，三者均为签名直连）。
- §6 新增 `redirectOnly` 字段（doi.org / dx.doi.org），补 `export.arxiv.org`。
- §6 `allowDirectHref` 默认 `false`，并限定同源 + 签名端点黑名单。
- §7 `sourceUrl` 落库前剥离 query 与 hash。
- §8 情况 C 增加下载归属校验，认领失败不入库。
- §10 增加红线检查器作为验收项。

**v2.0** 初版：R1–R8、一次点击时序、调速器、站点规则、`from-path` 接口。
