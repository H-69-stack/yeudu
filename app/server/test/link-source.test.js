/**
 * link 源分类（§9.1.2 L2 的边界）：出版商落地页不自动抓。
 *
 * 背景：IEEE 等站点的文章页会提示「不能在阅读器内查看，请直接下载 PDF」。
 * 服务端抓这类地址只会拿到 HTML（还会被站点当成异常流量），所以 resolver 直接跳过，
 * 交给浏览器（油猴脚本点真实下载按钮 → from-path 自动入库）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyLink, resolveLink } from '../services/resolvers/link.js';

test('classifyLink：IEEE / ScienceDirect / Springer 等落地页 → publisher', () => {
  const urls = [
    'https://ieeexplore.ieee.org/document/9351551',
    'https://www.sciencedirect.com/science/article/pii/S0952197621000011',
    'https://link.springer.com/article/10.1007/s00170-021-00001-1',
    'https://onlinelibrary.wiley.com/doi/10.1002/aic.690400809',
    'https://www.tandfonline.com/doi/full/10.1080/00207543.2020.1',
    'https://dl.acm.org/doi/10.1145/3442188.3445922',
    'https://www.nature.com/articles/s41586-020-2649-2',
  ];
  for (const url of urls) assert.equal(classifyLink(url).kind, 'publisher', url);
});

test('classifyLink：明确是 PDF 的地址 → pdf（即使域名是出版商）', () => {
  const urls = [
    'https://arxiv.org/pdf/2308.11432',
    'https://arxiv.org/pdf/2308.11432v2.pdf',
    'https://www.mdpi.com/1424-8220/21/10/3456/pdf',
    'https://ieeexplore.ieee.org/stampPDF/getPDF.jsp?tp=&arnumber=9351551',
    'https://onlinelibrary.wiley.com/doi/pdfdirect/10.1002/aic.690400809',
    'https://www.tandfonline.com/doi/pdf/10.1080/00207543.2020.1',
    'https://example.org/paper.pdf?download=1',
  ];
  for (const url of urls) assert.equal(classifyLink(url).kind, 'pdf', url);
});

test('classifyLink：doi.org → doi；普通站点 → other', () => {
  assert.equal(classifyLink('https://doi.org/10.1109/TII.2021.3059688').kind, 'doi');
  assert.equal(classifyLink('https://example.org/some/page').kind, 'other');
  assert.equal(classifyLink('').kind, 'other');
  assert.equal(classifyLink(null).kind, 'other');
});

test('resolveLink：出版商页面与 doi.org 不产出候选（不抓）', async () => {
  assert.deepEqual(await resolveLink({ work: { link: 'https://ieeexplore.ieee.org/document/9351551' } }), []);
  assert.deepEqual(await resolveLink({ work: { link: 'https://doi.org/10.1109/TII.2021.3059688' } }), []);
});

test('resolveLink：PDF 直链产出一个 expect=pdf 的候选', async () => {
  const list = await resolveLink({ work: { link: 'https://www.mdpi.com/1424-8220/21/10/3456/pdf' } });
  assert.equal(list.length, 1);
  assert.equal(list[0].source, 'link');
  assert.equal(list[0].expect, 'pdf');
});

test('resolveLink：未知站点保留 unknown（靠 PDF 魔数判定）', async () => {
  const list = await resolveLink({ work: { link: 'https://example.org/some/page' } });
  assert.equal(list.length, 1);
  assert.equal(list[0].expect, 'unknown');
});

test('resolveLink：有 arxivId 的 arXiv 链接交给 arxiv 解析器，不重复出候选', async () => {
  assert.deepEqual(await resolveLink({ work: { link: 'https://arxiv.org/abs/2308.11432', arxivId: '2308.11432' } }), []);
});
