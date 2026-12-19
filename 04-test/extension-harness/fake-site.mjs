/**
 * 本地假站点（扩展联调用，DESIGN §10）。
 * 只依赖 node 原生 http：模拟一个「文章页 + PDF 下载」的普通网站。
 *
 *   node 04-test/extension-harness/fake-site.mjs
 *   浏览器打开 http://127.0.0.1:7399/
 *
 * 为什么需要它：扩展走「零直连」——不读 PDF 字节，只让 Chrome 原生下载，
 * 因此假站点不需要跟扩展通信；我们要观察的是「点一次下载按钮，服务端收到几条
 * /pdf/fake.pdf 请求」，以此验证扩展没有重复触发下载。
 *
 * 端口固定 7399（不要占用正式的 7317）。Ctrl+C 退出；本脚本不做常驻部署。
 */
import http from 'node:http';

const HOST = '127.0.0.1';
const PORT = 7399;
const PDF_PATH = '/pdf/fake.pdf';

/** 只统计 PDF 请求：这是「1 次点击 = 1 条请求」的直接证据 */
let pdfRequests = 0;
let totalRequests = 0;

/**
 * 造一个结构合法的单页 PDF（含 xref / trailer，体积 ≥ 8KB），
 * 保证能通过服务端 assertPdfFile 的魔数 + 页数 + 体积三连。
 * @returns {Buffer}
 */
function buildPdf() {
  const lines = [
    'BT',
    '/F1 22 Tf',
    '72 720 Td',
    '(Fake Paper for Extension Harness) Tj',
    '0 -32 Td',
    '/F1 12 Tf',
    '(If you can read this, the fake PDF is valid.) Tj',
    'ET',
  ];
  // 用合法注释行把内容流填到 ~8.5KB（assertPdfFile 的 minPdfBytes 默认 8192）
  while (Buffer.byteLength(lines.join('\n'), 'latin1') < 8500) lines.push(`% ${'x'.repeat(100)}`);
  const content = `${lines.join('\n')}\n`;

  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ' +
      '/Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}endstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];

  const chunks = [];
  let offset = 0;
  const push = (text) => {
    const buf = Buffer.from(text, 'latin1');
    chunks.push(buf);
    offset += buf.length;
  };

  push('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n');
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(offset);
    push(`${i + 1} 0 obj\n${body}\nendobj\n`);
  });
  const xrefOffset = offset;
  push(`xref\n0 ${objects.length + 1}\n`);
  push('0000000000 65535 f \n');
  for (const off of offsets) push(`${String(off).padStart(10, '0')} 00000 n \n`);
  push(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return Buffer.concat(chunks);
}

const PDF = buildPdf();

const PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Fake Paper for Extension Harness</title>
  <meta name="citation_doi" content="10.9999/fake.2026.001">
  <meta name="citation_title" content="Fake Paper for Extension Harness">
  <meta name="citation_pdf_url" content="http://${HOST}:${PORT}${PDF_PATH}">
</head>
<body>
  <h1>Fake Paper for Extension Harness</h1>
  <p>DOI: 10.9999/fake.2026.001</p>
  <p><a id="download" href="${PDF_PATH}" download>Download PDF</a></p>
</body>
</html>
`;

const server = http.createServer((req, res) => {
  totalRequests += 1;
  const iso = new Date().toISOString();
  console.log(`[req] ${iso} ${req.method} ${req.url}`);

  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const method = req.method || 'GET';

  if (url.pathname === '/__stats') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ pdfRequests }));
    return;
  }

  if (method !== 'GET' && method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed\n');
    return;
  }

  if (url.pathname === '/') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(method === 'HEAD' ? undefined : PAGE);
    return;
  }

  if (url.pathname === PDF_PATH) {
    pdfRequests += 1;
    res.writeHead(200, {
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'attachment; filename="fake.pdf"',
      'Content-Length': PDF.length,
      // 禁用缓存：否则连点时浏览器可能完全不发请求，测不出扩展的重复下载问题
      'Cache-Control': 'no-store',
    });
    res.end(method === 'HEAD' ? undefined : PDF);
    return;
  }

  if (url.pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found\n');
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 已被占用：先关掉占用它的进程（本脚本只应手动启动）`);
  } else {
    console.error(`假站点启动失败：${e.message}`);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`[fake-site] 已启动：http://${HOST}:${PORT}/  （PDF：http://${HOST}:${PORT}${PDF_PATH}）`);
  console.log(`[fake-site] 统计：http://${HOST}:${PORT}/__stats  →  {"pdfRequests":n}`);
  console.log(`[fake-site] 现在打开 http://${HOST}:${PORT}/ ，点一次扩展应当只看到 1 条 /pdf 请求`);
});

function shutdown() {
  console.log('\n[fake-site] 收到退出信号，关闭中…');
  server.close(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
