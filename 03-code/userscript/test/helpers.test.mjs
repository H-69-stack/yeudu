/**
 * 油猴脚本里两个纯函数的回归测试（把源码里的函数真身抽出来跑，不复制实现）。
 * 为什么用「抽真身」而不是 copy：这两处判错都会造成可见后果——
 *   - downloadNameFor 给错名 → 下载夹里出现 file.pdf / 非法字符文件名；
 *   - nameMatchesKeys 判错 → 把别的 PDF 塞进某条文献记录，或该收的没收。
 * 脚本是 IIFE 用户脚本，无法 import，所以按函数文本正则截取后 new Function 求值。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const SRC = fs.readFileSync(fileURLToPath(new URL('../lit-uploader.user.js', import.meta.url)), 'utf8');

/** 从脚本源码里截出某个函数声明（含顶层缩进的闭合花括号） */
function grabFunction(name) {
  const re = new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n  \\}\\n`);
  const m = SRC.match(re);
  assert.ok(m, `脚本里找不到函数 ${name}`);
  return m[0];
}

const { downloadNameFor, idKeys, nameMatchesKeys, pickCandidate, doiFileNameKeys } = new Function(
  `${grabFunction('downloadNameFor')}
${grabFunction('doiFileNameKeys')}
${grabFunction('idKeys')}
${grabFunction('nameMatchesKeys')}
${grabFunction('pickCandidate')}
${grabFunction('byHint')}
return { downloadNameFor, idKeys, nameMatchesKeys, pickCandidate, doiFileNameKeys };`,
)();

/** 造一条 /downloads/recent 返回项 */
const dl = (name, mtimeMs = 1) => ({ path: `D:\\${name}`, name, size: 1000, mtimeMs, partial: false });

test('downloadNameFor：从 URL 推出可读文件名，绝不再产出 file.pdf', () => {
  const cases = [
    // arXiv 的 PDF 地址结尾没有扩展名，以前加 download="" 会让浏览器叫它 file.pdf
    ['https://arxiv.org/pdf/2401.03568', '2401.03568.pdf'],
    ['https://arxiv.org/pdf/2401.03568v2', '2401.03568v2.pdf'],
    ['https://onlinelibrary.wiley.com/doi/pdf/10.1002/advs.2023001', 'advs.2023001.pdf'],
    ['https://link.springer.com/content/pdf/10.1007/s00170-020-1234-5.pdf', 's00170-020-1234-5.pdf'],
    // query / hash 不能进文件名
    ['https://example.org/a/b/article.pdf?token=abc#page=2', 'article.pdf'],
    // 推不出来就返回空串，由调用方决定不设置 download 属性
    ['https://example.org/', ''],
    ['not a url', ''],
  ];
  for (const [url, want] of cases) {
    assert.equal(downloadNameFor(url), want, `URL=${url}`);
  }
});

test('downloadNameFor：清掉 Windows 非法字符，长度受限', () => {
  const got = downloadNameFor('https://example.org/x/a%3Ab%2Fc%3Fd.pdf');
  assert.equal(/[\\/:*?"<>|]/.test(got), false, `仍含非法字符：${got}`);
  assert.ok(got.length <= 120);
  const long = downloadNameFor(`https://example.org/${'x'.repeat(400)}.pdf`);
  assert.equal(long.length, 120);
});

test('downloadNameFor：URL 里没有标识时，把 DOI 尾段顶到文件名前面', () => {
  // ingegneriasismica 的 PDF 地址只有自家编号，原名一个 DOI 字符都没有 → 入库时认不出篇
  const id = { doi: '10.65102/is2026896' };
  const got = downloadNameFor('https://ingegneriasismica.com/articles/2026/IS-S086.pdf', id);
  assert.equal(got, 'is2026896__IS-S086.pdf');
  assert.equal(nameMatchesKeys(got, idKeys(id)), true, '加了前缀之后必须能被 nameMatchesKeys 认出来');
  // 名字里本来就带标识（machines-14-00674-v2.pdf 命中 2.0.8 的 MDPI 反推规则）→ 不自作多情加前缀
  assert.equal(downloadNameFor('https://example.org/dl/machines-14-00674-v2.pdf', { doi: '10.3390/machines14060674' }), 'machines-14-00674-v2.pdf');
  // arXiv 名字已经命中 → 不加前缀
  assert.equal(downloadNameFor('https://arxiv.org/pdf/2401.03568', { arxiv: '2401.03568' }), '2401.03568.pdf');
  // 没有标识照旧
  assert.equal(downloadNameFor('https://example.org/x/IS-S086.pdf'), 'IS-S086.pdf');
  // 标识太短（不足以区分）不拼前缀，避免 ``x__a.pdf`` 这种噪声名
  assert.equal(downloadNameFor('https://example.org/a.pdf', { doi: '10.1/x' }), 'a.pdf');
});

test('idKeys：arXiv 号、DOI 全文、DOI 尾段；太短的不要', () => {
  assert.deepEqual(idKeys({ arxiv: '2401.03568' }), ['2401.03568']);
  assert.deepEqual(idKeys({ doi: '10.1002/advs.2023001' }), ['10.1002/advs.2023001', 'advs.2023001']);
  assert.deepEqual(idKeys({}), []);
  // 尾段太短（< 6 位）不单独成键；但 DOI 全文仍在，归一化后不足 5 个字符时也匹配不上任何文件名
  assert.deepEqual(idKeys({ doi: '10.1/x' }), ['10.1/x']);
  assert.equal(nameMatchesKeys('x.pdf', idKeys({ doi: '10.1/x' })), false);
});

test('nameMatchesKeys：命中（版本后缀/下划线/空格/括号副本都算）', () => {
  const hit = [
    [{ arxiv: '2401.03568' }, '2401.03568v2.pdf'],
    [{ arxiv: '2401.03568' }, '2401_03568.pdf'],
    [{ arxiv: '2401.03568' }, 'arXiv 2401.03568 Agent AI.pdf'],
    [{ doi: '10.1002/advs.2023001' }, 'advs.2023001.pdf'],
    [{ doi: '10.1002/advs.2023001' }, 'advs.2023001 (1).pdf'],
    [{ doi: '10.1007/s00170-020-1234-5' }, 's00170-020-1234-5.pdf'],
  ];
  for (const [id, name] of hit) {
    assert.equal(nameMatchesKeys(name, idKeys(id)), true, `${JSON.stringify(id)} 应命中 ${name}`);
  }
});

test('nameMatchesKeys：不命中（相邻编号 / 无编号名 / 差一位都不能误判）', () => {
  const miss = [
    [{ arxiv: '2401.03568' }, '2401.03569.pdf'],
    [{ arxiv: '2401.03568' }, '2401.0356.pdf'],
    [{ arxiv: '2401.03568' }, 'file.pdf'],
    [{ arxiv: '2401.03568' }, 'd2l-zh-pytorch.pdf'],
    [{ doi: '10.1002/advs.2023001' }, 'advs.2023002.pdf'],
    [{ doi: '10.1002/advs.2023001' }, 'some-random.pdf'],
    [{}, '2401.03568.pdf'], // 没有标识符：一律不认
  ];
  for (const [id, name] of miss) {
    const keys = idKeys(id);
    assert.equal(keys.length ? nameMatchesKeys(name, keys) : false, false, `${JSON.stringify(id)} 不应命中 ${name}`);
  }
});

test('pickCandidate：有标识符时只认名字带标识符的文件（回归：把 4.13 的下载塞进了 4.12）', () => {
  const keys = idKeys({ arxiv: '2505.10468' });
  const before = ['D:\\old.pdf'];

  // 唯一的新文件不是这篇 → 宁可 null 让调用方继续等，也不能入库
  assert.equal(pickCandidate([dl('old.pdf'), dl('2504.01990v2.pdf', 9)], before, 'whatever', keys), null);

  // 多个新文件里挑出对得上的那一个
  const got = pickCandidate(
    [dl('old.pdf'), dl('2504.01990v2.pdf', 9), dl('2505.10468v5.pdf', 5)],
    before, 'whatever', keys,
  );
  assert.equal(got.name, '2505.10468v5.pdf');

  // before 快照里的文件即使名字对得上也不算「这次新出现的」
  assert.equal(pickCandidate([dl('2505.10468v5.pdf', 1)], ['D:\\2505.10468v5.pdf'], '', keys), null);
});

test('pickCandidate：没有标识符时才退化成按新文件/标题词挑', () => {
  const before = [];
  // 没有标识符 + 唯一新文件 → 接受（这是原来的行为，保留给识别不出号的页面）
  assert.equal(pickCandidate([dl('anything.pdf')], before, '', []).name, 'anything.pdf');
  // 没有标识符 + 多个 → 按标题词排序
  const got = pickCandidate(
    [dl('S0378-1127-something.pdf', 9), dl('a-practical-guide-to-building-agents.pdf', 5)],
    before, 'A Practical Guide to Building Agents', [],
  );
  assert.equal(got.name, 'a-practical-guide-to-building-agents.pdf');
});

// ── 2.0.5 回归：只有页面明写额度/频率才算限流，否则不许冷却站点 ──────────────

/** 从脚本源码里截出常量赋值行（给抽出来的函数补依赖） */
function grabConst(name) {
  const m = SRC.match(new RegExp(`\\n  const ${name} = .*;\\n`));
  assert.ok(m, `脚本里找不到常量 ${name}`);
  return m[0].trim();
}

const pageRateLimitEvidence = new Function(
  `${grabConst('CHALLENGE_RE')}
${grabConst('BLOCK_RE')}
${grabConst('RATELIMIT_RE')}
${grabFunction('looksLikeRealContentText')}
${grabFunction('bodyText')}
${grabFunction('pageSignal')}
${grabFunction('pageSignalNow')}
${grabFunction('pageRateLimitEvidence')}
return pageRateLimitEvidence;`,
)();

/** 造一个只带 title / body.innerText 的假页面 */
const page = (title, text) => ({ title, body: { innerText: text } });

test('pageRateLimitEvidence：普通文章页不触发冷却（回归：IEEE 没事也被冷却 24 小时）', () => {
  const normal = page(
    'AIA-1.4 Chess-Playing Programs, and How They Didn t Play Chess | IEEE Journals & Magazine',
    'IEEE Xplore, delivering full text access to the world s highest quality technical literature in engineering and technology.\n'
    + 'Access provided by your institution.\nDownload PDF\nAbstract: This paper reviews the development of chess programs.',
  );
  const prev = globalThis.document;
  globalThis.document = normal;
  try {
    assert.equal(pageRateLimitEvidence(), null, '普通文章页被误判成限流了');
    globalThis.document = page('Just a moment...', 'Checking your browser before accessing ieeexplore.ieee.org. This process is automatic.');
    assert.equal(pageRateLimitEvidence(), null, 'Cloudflare 验证页不该算限流（只停这一次）');
  } finally {
    globalThis.document = prev;
  }
});

test('pageRateLimitEvidence：页面明写额度/频率才算限流', () => {
  const prev = globalThis.document;
  try {
    for (const txt of [
      'Sorry, you have reached the maximum number of downloads for today.',
      'Too many requests — please slow down.',
      '下载次数已用尽，请稍后再试。',
    ]) {
      globalThis.document = page('IEEE Xplore', txt);
      assert.ok(pageRateLimitEvidence(), `这段文字应判为限流：${txt}`);
    }
  } finally {
    globalThis.document = prev;
  }
});

// ── 2.0.6 回归：长文章页里的"access denied / challenge"字样不算拦路 ───────────

const pageSignal = new Function(
  `${grabConst('CHALLENGE_RE')}
${grabConst('BLOCK_RE')}
${grabConst('RATELIMIT_RE')}
${grabFunction('looksLikeRealContentText')}
${grabFunction('pageSignal')}
return pageSignal;`,
)();

// ScienceDirect 那种文章页：正文几千字，还夹着 Access Denied 文案、隐藏的 challenge iframe
const sdArticle = ('Research article\nAccess through your organization\nAbstract\n'
  + 'Rotary electrical slip rings provide continuous electrical connection between stationary and rotating parts.\n'
  + 'Highlights\nReferences\nAccess Denied\nchallenge platform\n').padEnd(2200, 'article body text ');

test('pageSignal：长文章页不会被判成验证页/拦截页（回归：ScienceDirect 正常页被拦）', () => {
  // 第三个参数 true = 页面里确实存在 challenge 隐藏 iframe（正常站也常有）
  const s = pageSignal('Dynamic evolution of Cu-rich core-shell structures | ScienceDirect', sdArticle, true);
  assert.equal(s.kind, 'normal', `正常文章页被误判成 ${s.kind}（命中「${s.hit}」）`);
  assert.equal(s.real, true);
});

test('pageSignal：短验证页/封锁页/限流页仍要认出来', () => {
  assert.equal(pageSignal('Just a moment...', 'Checking your browser before accessing www.sciencedirect.com.', true).kind, 'challenge');
  assert.equal(pageSignal('Blocked', 'Sorry, you have been blocked by the owner of this website. Ray ID: 8f2c1d').kind, 'block');
  assert.equal(pageSignal('ScienceDirect', 'You have reached the maximum number of downloads for today.').kind, 'ratelimit');
});

test('pageSignal：长页面上明写额度仍算限流（证据优先于长度）', () => {
  const s = pageSignal('ScienceDirect', sdArticle + '\nYou have reached the maximum number of downloads for today.');
  assert.equal(s.kind, 'ratelimit');
});

// ── 2.0.7 回归：Elsevier 的"准备下载"中间页不许被当成 PDF 强制下载 ─────────────

const isPreparingPage = new Function(`${grabFunction('isPreparingPage')}
return isPreparingPage;`)();

test('isPreparingPage：ScienceDirect 的 /pdfft 中间页不能加 download 属性', () => {
  const prev = globalThis.location;
  try {
    globalThis.location = { hostname: 'www.sciencedirect.com' };
    // 以前这里被判成 PDF → 浏览器存下这张 HTML → 用户看到 pdfft.pdf「文件已损坏」
    assert.equal(isPreparingPage('https://www.sciencedirect.com/science/article/pii/S1350630726000014/pdfft?md5=abc&pid=1-s2.0-S1350630726000014-main.pdf'), true);
    assert.equal(isPreparingPage('https://www.sciencedirect.com/science/article/pii/S1350630726000014/pdfft'), true);
    globalThis.location = { hostname: 'onlinelibrary.wiley.com' };
    assert.equal(isPreparingPage('https://onlinelibrary.wiley.com/doi/pdf/10.1002/advs.2023001'), false);
  } finally {
    globalThis.location = prev;
  }
});

test('idKeys：Elsevier 的 PDF 存盘名只带 PII，也要认得出', () => {
  const keys = idKeys({ doi: '10.1016/j.engfailanal.2026.110526', pii: 'S1350630726000014' });
  assert.ok(keys.includes('S1350630726000014'));
  assert.equal(nameMatchesKeys('1-s2.0-S1350630726000014-main.pdf', keys), true, '真 PDF 认不出来');
  assert.equal(nameMatchesKeys('1-s2.0-S1350630726000099-main.pdf', keys), false, '相邻 PII 不能误认');
});

// ── 2.0.8 回归：MDPI 的存盘名是「期刊-卷-文章号」，不含 DOI ─────────────────────

test('doiFileNameKeys：把 MDPI 的 DOI 反推成 <期刊>-<卷>-<文章号>', () => {
  assert.deepEqual(doiFileNameKeys('10.3390/machines14060674'), ['machines-14-00674', 'machines1400674']);
  assert.deepEqual(doiFileNameKeys('10.3390/machines11050550'), ['machines-11-00550', 'machines1100550']);
  // 非 MDPI 不许瞎推
  assert.deepEqual(doiFileNameKeys('10.1016/j.engfailanal.2026.110526'), []);
  assert.deepEqual(doiFileNameKeys(''), []);
});

test('idKeys：MDPI 的 machines-14-00674-v2.pdf 要认得出（回归：下两遍都不入库）', () => {
  const keys = idKeys({ doi: '10.3390/machines14060674' });
  assert.equal(nameMatchesKeys('machines-14-00674-v2.pdf', keys), true, 'MDPI 存盘名认不出来');
  assert.equal(nameMatchesKeys('machines-14-00674 (1).pdf', keys), true, '重复下载的副本也要认');
  assert.equal(nameMatchesKeys('machines-14-00675-v2.pdf', keys), false, '相邻文章号不能误认');
});
