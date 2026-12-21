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
  function element(id = '', classes = []) {
    const node = {
      id, children: [], dataset: {}, hidden: false, isConnected: true, scrollTop: 25,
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
      setAttribute() {},
      querySelector(selector) { return selector === '#sidebar-menu' ? elements.get('sidebar-menu') : null; },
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
    VKSidebarOrder: { ...order, read: () => saved },
    getComputedStyle: () => ({ display: 'block' }),
    MutationObserver: class { observe() {} }, queueMicrotask() {},
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../renderer/sidebarOrder'), 'utf8'), context);
  const controller = context.window.VKSidebarReorder;
  controller.observe(sidebar);
  return { controller, sidebar, nav, element, elements, moves };
}

test('既定順では境界・空のアドオン入れ物を挟んでもDOMを動かさない', () => {
  const f = fixture();
  const before = f.nav.children.slice();
  f.controller.refresh();
  f.controller.refresh();
  assert.deepEqual(f.moves, []);
  assert.deepEqual(f.nav.children, before);
  assert.equal(f.nav.scrollTop, 25);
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

test('再描画前の位置は矢印にフォーカスがなくても復元する', () => {
  const f = fixture();
  f.nav.scrollTop = 900;
  const restore = f.controller.captureViewState();
  f.nav.scrollTop = 619;
  f.controller.refresh();
  restore();
  assert.equal(f.nav.scrollTop, 900);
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
