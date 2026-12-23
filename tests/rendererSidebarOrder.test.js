'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const order = require('../utils/sidebarOrder');

// refresh が利用する DOM API だけを用意し、実際の renderer を実行する。
function fixture(saved = []) {
  const elements = new Map();
  const moves = [];
  let written;
  function element(id = '', classes = []) {
    const node = {
      id, children: [], dataset: {}, hidden: false, isConnected: true,
      classList: { contains: name => classes.includes(name) },
      get nextElementSibling() { return this.parentElement?.children[this.parentElement.children.indexOf(this) + 1] || null; },
      appendChild(child) { child.parentElement = this; this.children.push(child); },
      insertBefore(child, next) {
        moves.push(child.id);
        const siblings = child.parentElement.children;
        siblings.splice(siblings.indexOf(child), 1);
        child.parentElement = this;
        this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, child);
      },
      attributes: {}, listeners: {},
      setAttribute(key, value) { this.attributes[key] = value; },
      getAttribute(key) { return this.attributes[key]; },
      addEventListener(type, listener) { this.listeners[type] = listener; },
      focus() { context.document.activeElement = this; },
      scrollIntoView() {},
      querySelector(selector) {
        if (selector === '#sidebar-menu') return elements.get('sidebar-menu');
        if (selector === '.sidebar-section-header') return this;
        const name = selector.slice(1);
        return this.children.find(child => child.className === name) || null;
      },
      querySelectorAll(selector) {
        if (selector === ':scope > [data-sidebar-menu-item]') return this.children.filter(child => child.dataset.sidebarMenuItem !== undefined);
        if (selector === ':scope > .addon-list') return this.children.filter(child => child.classList.contains('addon-list'));
        throw new Error(`Unexpected selector: ${selector}`);
      },
    };
    if (id) elements.set(id, node);
    return node;
  }
  const sidebar = element('sidebar');
  for (const id of ['sidebar-usage', 'sidebar-codex-usage']) sidebar.appendChild(element(id, ['sidebar-usage']));
  const nav = element('sidebar-menu');
  sidebar.appendChild(nav);
  for (const id of ['sidebar-config-read-error', 'sidebar-restart-required', 'sidebar-menu-inner', 'sidebar-settings', 'sidebar-help', 'resident-agents', 'task-list', 'addon-widget-lists', 'pane-stash']) nav.appendChild(element(id));
  const context = {
    window: {}, document: { activeElement: null, createElement: () => element(), getElementById: id => elements.get(id) },
    VKSidebarOrder: { ...order, read: () => saved, write: value => { written = value; } },
    getComputedStyle: () => ({ display: 'block' }),
    MutationObserver: class { observe() {} }, queueMicrotask() {},
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../renderer/sidebarOrder'), 'utf8'), context);
  const controller = context.window.VKSidebarReorder;
  controller.observe(sidebar);
  return { controller, sidebar, nav, element, elements, moves, context, written: () => written };
}

test('既定順では境界・空のアドオン入れ物を挟んでもDOMを動かさない', () => {
  const f = fixture();
  const before = f.nav.children.slice();
  f.controller.refresh();
  f.controller.refresh();
  assert.deepEqual(f.moves, []);
  assert.deepEqual(f.nav.children, before);
});

test('保存済みの既定順でもDOMを動かさない', () => {
  const f = fixture(['sidebar-settings', 'sidebar-help', 'resident-agents', 'task-list', 'pane-stash']);
  f.controller.refresh();
  assert.deepEqual(f.moves, []);
});

test('格納ペインをdetachせず前後へ並べ替え、再適用では動かさない', () => {
  const f = fixture(['task-list', 'pane-stash', 'sidebar-help', 'resident-agents', 'sidebar-settings']);
  f.controller.refresh();
  assert.deepEqual(f.nav.children.filter(node => ['sidebar-settings', 'sidebar-help', 'resident-agents', 'task-list', 'pane-stash'].includes(node.id)).map(node => node.id), ['task-list', 'pane-stash', 'sidebar-help', 'resident-agents', 'sidebar-settings']);
  assert.ok(!f.moves.includes('pane-stash'));
  // 格納ペイン後方にも対象外の要素を挟み、不要な付け直しを検出する。
  f.nav.insertBefore(f.elements.get('addon-widget-lists'), f.elements.get('pane-stash').nextElementSibling);
  f.moves.length = 0;
  f.controller.refresh();
  assert.deepEqual(f.moves, []);
});

test('後から描画した追加メニュー・アドオンを既定位置へ戻す', () => {
  const f = fixture();
  const menu = f.element('menu'); menu.dataset.sidebarMenuItem = '0';
  const addon = f.element('addon', ['addon-list']); addon.dataset.sidebarAddonIndex = '0';
  f.nav.appendChild(menu);
  f.nav.appendChild(addon);
  f.controller.refresh();
  const ids = f.nav.children.map(node => node.id);
  assert.equal(ids.indexOf('menu') + 1, ids.indexOf('sidebar-settings'));
  assert.equal(ids.indexOf('addon') + 1, ids.indexOf('pane-stash'));
  assert.ok(!f.moves.includes('pane-stash'));
  f.moves.length = 0;
  f.controller.refresh();
  assert.deepEqual(f.moves, []);
});

test('使用量の保存順を復元し再適用ではDOMを動かさない', () => {
  const f = fixture(['sidebar-codex-usage', 'sidebar-usage']);
  f.controller.refresh();
  assert.deepEqual(f.sidebar.children.slice(0, 3).map(node => node.id), ['sidebar-codex-usage', 'sidebar-usage', 'sidebar-menu']);
  f.moves.length = 0;
  f.controller.refresh();
  assert.deepEqual(f.moves, []);
});

test('先頭項目の選択は有効・無効いずれの並べ替え矢印も飛ばす', () => {
  const source = fs.readFileSync(require.resolve('../renderer/app'), 'utf8');
  const fn = source.slice(source.indexOf('function focusFirstSidebarItem()'), source.indexOf('function setSidebarOpen('));
  let focused;
  const nodes = [true, true, false].map((arrow, index) => ({ closest: () => arrow, focus: () => { focused = index; } }));
  vm.runInNewContext(`${fn}\nfocusFirstSidebarItem();`, {
    document: { getElementById: () => ({ querySelectorAll: () => nodes }) }, canRestoreModalFocus: () => true,
  });
  assert.equal(focused, 2);
});


// 設定・ヘルプも共通部品のクリックから保存・通知・フォーカスまで確かめる。
for (const [id, name] of [['sidebar-settings', '設定'], ['sidebar-help', '使い方・ヘルプ']]) {
  test(name + 'の矢印で隣へ移動し順序を保存する', () => {
    const f = fixture();
    const card = f.elements.get(id);
    f.controller.addControls(card, card, name);
    f.controller.refresh();
    const [up, down] = card.children[0].children;
    assert.equal(up.title, name + 'を上へ移動');
    assert.equal(down.getAttribute('aria-label'), name + 'を下へ移動');
    assert.equal(up.getAttribute('aria-disabled'), String(id === 'sidebar-settings'));
    const before = f.nav.children.filter(node => ['sidebar-settings', 'sidebar-help', 'resident-agents', 'task-list', 'pane-stash'].includes(node.id)).map(node => node.id);
    down.listeners.click();
    const expected = before.slice();
    const index = expected.indexOf(id);
    [expected[index], expected[index + 1]] = [expected[index + 1], expected[index]];
    assert.deepEqual(Array.from(f.written()), expected);
    assert.equal(f.context.document.activeElement, down);
    assert.match(f.sidebar.querySelector('.sidebar-reorder-status').textContent, /下へ移動しました/);
    up.listeners.click();
    assert.deepEqual(Array.from(f.written()), before);
    assert.equal(f.context.document.activeElement, up);
    if (id === 'sidebar-settings') {
      up.listeners.click();
      assert.deepEqual(Array.from(f.written()), before);
    }
  });
}

// 本番の境界要素と親子関係を使い、再適用による付け直しを監視する。
test('既定順の再適用は対象外の入れ物を越えてDOMを移動しない', (t) => {
  const { JSDOM } = require('jsdom');
  const { window } = new JSDOM('<body></body>');
  t.after(() => window.close());
  const { document } = window;
  const node = (id, className = '') => Object.assign(document.createElement('div'), { id, className });
  const context = vm.createContext({
    window, document, MutationObserver: window.MutationObserver, queueMicrotask() {},
    getComputedStyle: window.getComputedStyle,
    VKSidebarOrder: { ...order, read: () => [], write() {} },
    createSidebarUsageCard: () => node('sidebar-usage', 'sidebar-usage'),
    createSidebarCodexUsageCard: () => node('sidebar-codex-usage', 'sidebar-usage'),
    createSidebarSettingsCard: () => node('sidebar-settings'),
    createResidentAgentsGroup: () => node('resident-agents'),
    createTaskListContainer: () => node('task-list'),
    createPaneStashContainer: () => node('pane-stash'), createSidebarResizer: () => node('sidebar-resizer'),
    helpEntryEnabled: false,
  });
  vm.runInContext(fs.readFileSync(require.resolve('../renderer/sidebarOrder'), 'utf8'), context);
  context.VKSidebarReorder = window.VKSidebarReorder;
  const source = fs.readFileSync(require.resolve('../renderer/app'), 'utf8');
  vm.runInContext(source.match(/^function createSidebar\([\s\S]*?^}/m)[0], context);
  document.body.appendChild(context.createSidebar());
  const nav = document.getElementById('sidebar-menu');
  const observer = new window.MutationObserver(() => {});
  observer.observe(nav, { childList: true });
  t.after(() => observer.disconnect());
  window.VKSidebarReorder.refresh();
  window.VKSidebarReorder.refresh();
  assert.equal(observer.takeRecords().length, 0);
  assert.equal(document.getElementById('sidebar-settings').previousElementSibling.className, 'sidebar-menu-inner');
  assert.deepEqual([...nav.children].slice(0, 3).map(node => node.id || node.className),
    ['sidebar-config-read-error', 'sidebar-restart-required', 'sidebar-menu-inner']);
  assert.equal(document.getElementById('addon-widget-lists').parentElement, nav);
});
