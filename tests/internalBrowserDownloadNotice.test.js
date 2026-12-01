'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function element() {
  const classes = new Set();
  return {
    children: [], dataset: {}, hidden: false, textContent: '',
    classList: { toggle(name, active) { if (active) classes.add(name); else classes.delete(name); } },
    setAttribute(name, value) { this[name] = value; },
    appendChild(child) { child.parent = this; this.children.push(child); },
    remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); },
    addEventListener(name, listener) { this[name] = listener; },
    querySelector(selector) { return this.children.find(child => child.className?.split(' ').includes(selector.slice(1))); },
  };
}

function setup() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  const handler = source.slice(source.indexOf('const internalBrowserDownloadNotices = new Map();'), source.indexOf('// ─── タブ（issue #644）'));
  const layer = element();
  const updates = [];
  const context = {
    document: { createElement: element },
    externalUrlToastLayerEl: layer,
    ensureExternalUrlToast: () => element(),
    syncInternalBrowserLayout() {},
    setInternalBrowserNavigationStatus(message) { updates.push(message); },
    VKIpc: { on(_channel, listener) { context.notify = listener; }, invoke: async () => true },
  };
  vm.runInNewContext(handler, context);
  return { context, layer, updates };
}

test('並行保存は別々の通知を保ち、開始から結果へ同じ箱を更新する', () => {
  const { context, layer } = setup();
  context.notify({ status: 'started', filename: 'a'.repeat(180) + '.zip', id: 1 });
  context.notify({ status: 'started', filename: 'two.txt', id: 2 });
  context.notify({ status: 'started', filename: 'three.txt', id: 3 });
  assert.equal(layer.children.length, 3);
  assert.equal(layer.children[0].querySelector('.vk-toast-message').textContent.includes('ダウンロード中'), true);
  assert.equal(layer.children[0].querySelector('.vk-toast-show-download').hidden, true);
  assert.equal(layer.children[0].querySelector('.vk-toast-close').hidden, true);
  const first = layer.children[0];
  context.notify({ status: 'completed', filename: 'a'.repeat(180) + '.zip', id: 1 });
  context.notify({ status: 'failed', filename: 'two.txt', id: 2 });
  assert.equal(layer.children[0], first);
  assert.equal(first.querySelector('.vk-toast-show-download').hidden, false);
  assert.equal(first.querySelector('.vk-toast-close').hidden, false);
  assert.equal(first.dataset.downloadId, '1');
  assert.equal(layer.children[1].querySelector('.vk-toast-show-download').hidden, true);
  assert.equal(layer.children[2].querySelector('.vk-toast-message').textContent, 'three.txt をダウンロード中です。');
  first.querySelector('.vk-toast-close').click();
  assert.equal(layer.children.length, 2);
});

test('拒否状態は回復操作を読み上げ、閉じると進行中だけ片付ける', () => {
  const { context, layer } = setup();
  context.notify({ status: 'started', filename: 'one.txt', id: 1 });
  context.notify({ status: 'completed', filename: 'one.txt', id: 1 });
  context.notify({ status: 'started', filename: 'two.txt', id: 2 });
  context.notify({ status: 'blocked', filename: 'three.txt' });
  assert.equal(layer.children.length, 3);
  assert.match(layer.children[2].querySelector('.vk-toast-message').textContent, /閉じて開き直してください/);
  assert.equal(layer.children[2].querySelector('.vk-toast-close').hidden, true);
  assert.equal(layer.children[2].role, 'status');
  assert.equal(layer.children[2]['aria-live'], 'polite');
  context.notify({ status: 'session-closed' });
  assert.equal(layer.children.length, 1);
  assert.equal(layer.children[0].dataset.status, 'completed');
});
