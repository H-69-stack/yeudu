import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openModal, closeModal, bindModalLightDismiss } from '../../web/assets/ui.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('原生弹窗打开与关闭使用浏览器模态语义', () => {
  const calls = [];
  const dialog = {
    open: false,
    showModal() { this.open = true; calls.push('showModal'); },
    close() { this.open = false; calls.push('close'); },
  };
  openModal(dialog);
  assert.equal(dialog.open, true);
  openModal(dialog);
  closeModal(dialog);
  assert.equal(dialog.open, false);
  closeModal(dialog);
  assert.deepEqual(calls, ['showModal', 'close']);
});

test('closedby 不可用时按内容边界处理 backdrop 点击', (t) => {
  const previous = globalThis.HTMLDialogElement;
  globalThis.HTMLDialogElement = function HTMLDialogElement() {};
  t.after(() => {
    if (previous === undefined) delete globalThis.HTMLDialogElement;
    else globalThis.HTMLDialogElement = previous;
  });
  const listeners = {};
  let closed = false;
  const dialog = {
    open: true,
    firstElementChild: { getBoundingClientRect: () => ({ left: 100, right: 500, top: 80, bottom: 500 }) },
    getBoundingClientRect: () => ({ left: 0, right: 800, top: 0, bottom: 600 }),
    addEventListener: (name, fn) => { listeners[name] = fn; },
    close: () => { closed = true; },
  };
  bindModalLightDismiss(dialog);
  listeners.pointerdown({ clientX: 10, clientY: 10 });
  listeners.pointerup({ clientX: 10, clientY: 10 });
  assert.equal(closed, true);
});

test('浏览器支持 closedby 时，全屏外壳仍按卡片边界关闭', (t) => {
  const previous = globalThis.HTMLDialogElement;
  globalThis.HTMLDialogElement = function HTMLDialogElement() {};
  globalThis.HTMLDialogElement.prototype.closedBy = 'any';
  t.after(() => {
    if (previous === undefined) delete globalThis.HTMLDialogElement;
    else globalThis.HTMLDialogElement = previous;
  });
  const listeners = {};
  let closed = false;
  const dialog = {
    open: true,
    firstElementChild: { getBoundingClientRect: () => ({ left: 100, right: 500, top: 80, bottom: 500 }) },
    addEventListener: (name, fn) => { listeners[name] = fn; },
    close: () => { closed = true; },
  };
  bindModalLightDismiss(dialog);
  listeners.pointerdown({ clientX: 10, clientY: 10 });
  listeners.pointerup({ clientX: 10, clientY: 10 });
  assert.equal(closed, true);
});

for (const [file, expected] of [['index.html', 3], ['papers.html', 4], ['work.html', 1]]) {
  test(`${file} 的模态块统一使用具名原生 dialog`, () => {
    const source = fs.readFileSync(path.join(ROOT, 'web', file), 'utf8');
    assert.equal((source.match(/<div class="modal"/g) || []).length, 0);
    const dialogs = source.match(/<dialog class="modal"[^>]*>/g) || [];
    assert.equal(dialogs.length, expected);
    for (const tag of dialogs) {
      assert.match(tag, /aria-labelledby="[^"]+"/);
      assert.match(tag, /closedby="any"/);
    }
  });
}
