'use strict';

// issue #614: タイトル行（.pane-task-title）の中身を、表示に使う値が前回と同じときは
// 作り直さないための判定（renderer/taskTitleRenderState.js）の単体テスト。
// Codex はスピナーで OSC タイトルを高頻度に書き換えるため、表示が API タイトルで
// 変わらなくても毎回作り直すと、押した要素と離した要素が入れ替わって click が成立しなかった。

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createTaskTitleRenderTracker,
  isSameTaskTitleRenderState,
  normalizeTaskTitleRenderState,
} = require('../renderer/taskTitleRenderState');

// DOM の代わりに、判定が見る firstChild だけを持つ最小の要素を使う。
function fakeElement(hasContent) {
  return { firstChild: hasContent ? {} : null };
}

const BASE = {
  title: 'Issue のタイトル',
  url: 'https://github.com/vektor-inc/vk-terminals/issues/614',
  prUrl: 'https://github.com/vektor-inc/vk-terminals/pull/1',
  prMerged: false,
  waitingMerge: false,
};

test('normalizeTaskTitleRenderState: 文字列は空文字へ、真偽値は === true へ揃える', () => {
  assert.deepEqual(normalizeTaskTitleRenderState({}), {
    title: '',
    url: '',
    prUrl: '',
    prMerged: false,
    waitingMerge: false,
  });
  // getPrBadgePresentation と同じく、boolean の true 以外は false 扱いにする。
  assert.equal(normalizeTaskTitleRenderState({ prMerged: 'true' }).prMerged, false);
  assert.equal(normalizeTaskTitleRenderState({ waitingMerge: 1 }).waitingMerge, false);
});

test('isSameTaskTitleRenderState: 5 つの値がすべて同じときだけ true', () => {
  assert.equal(isSameTaskTitleRenderState(BASE, { ...BASE }), true);
  for (const key of ['title', 'url', 'prUrl']) {
    assert.equal(isSameTaskTitleRenderState(BASE, { ...BASE, [key]: `${BASE[key]}x` }), false, key);
  }
  assert.equal(isSameTaskTitleRenderState(BASE, { ...BASE, prMerged: true }), false);
  assert.equal(isSameTaskTitleRenderState(BASE, { ...BASE, waitingMerge: true }), false);
  assert.equal(isSameTaskTitleRenderState(null, BASE), false);
});

test('shouldRender: 新しい要素は必ず描画する', () => {
  const tracker = createTaskTitleRenderTracker();
  assert.equal(tracker.shouldRender(fakeElement(false), BASE), true);
});

test('shouldRender: 同じ値で描画済みの要素は作り直さない（OSC タイトルだけが変わった場合）', () => {
  const tracker = createTaskTitleRenderTracker();
  const el = fakeElement(false);
  assert.equal(tracker.shouldRender(el, BASE), true);
  el.firstChild = {}; // 描画済みになった
  // スピナーで OSC タイトルが変わっても、表示に使う値は API タイトルのまま変わらない。
  for (let i = 0; i < 5; i += 1) {
    assert.equal(tracker.shouldRender(el, { ...BASE }), false);
  }
});

test('shouldRender: 値が変わったら描画し直す（API のタイトル・URL・PR・マージ状態の更新）', () => {
  const tracker = createTaskTitleRenderTracker();
  const el = fakeElement(true);
  assert.equal(tracker.shouldRender(el, BASE), true);
  assert.equal(tracker.shouldRender(el, { ...BASE, title: '新しいタイトル' }), true);
  assert.equal(tracker.shouldRender(el, { ...BASE, title: '新しいタイトル' }), false);
  assert.equal(tracker.shouldRender(el, { ...BASE, title: '新しいタイトル', waitingMerge: true }), true);
  assert.equal(tracker.shouldRender(el, { ...BASE, title: '新しいタイトル', prMerged: true }), true);
  assert.equal(tracker.shouldRender(el, { ...BASE, title: '新しいタイトル', prMerged: true, prUrl: '' }), true);
});

test('shouldRender: 前回値と同じでも中身が空なら描画する', () => {
  const tracker = createTaskTitleRenderTracker();
  const el = fakeElement(true);
  assert.equal(tracker.shouldRender(el, BASE), true);
  el.firstChild = null;
  assert.equal(tracker.shouldRender(el, BASE), true);
});

test('shouldRender: 前回値は要素ごとに持つ（別ペイン・格納カードの判定が混ざらない）', () => {
  const tracker = createTaskTitleRenderTracker();
  const paneEl = fakeElement(true);
  const stashEl = fakeElement(true);
  assert.equal(tracker.shouldRender(paneEl, BASE), true);
  // 別の要素は、同じ値でも初回なので描画する。
  assert.equal(tracker.shouldRender(stashEl, BASE), true);
  assert.equal(tracker.shouldRender(paneEl, BASE), false);
  assert.equal(tracker.shouldRender(stashEl, BASE), false);
});

// app.js の renderTaskTitleContent を実際に動かし、同じ値での再描画で要素が入れ替わらないことを確かめる
// （tests/terminalBrowserChoice.test.js と同じく、関数のソースを切り出して vm で実行する）。
function titleRow(t, { paneClass = 'pane', buttons = ['btn-focus-mode', 'btn-stash'] } = {}) {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const { JSDOM } = require('jsdom');
  const source = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
  const titleRenderer = source.slice(source.indexOf('function renderTaskTitleContent('), source.indexOf('function updatePaneTitle('));
  const { window } = new JSDOM(`<div class="${paneClass}" data-id="p"><div class="pane-task-title"></div>
    ${buttons.map(name => `<button class="${name}"></button>`).join('')}</div><button id="outside"></button>`);
  t.after(() => window.close());
  const { document } = window;
  window.HTMLElement.prototype.getClientRects = () => [{}];
  const opened = [];
  const fallbacks = [];
  const context = vm.createContext({
    document,
    getPrBadgePresentation: require('../renderer/prBadge').getPrBadgePresentation,
    showInternalBrowserChoice: (url, _event, origin) => opened.push([url, origin]),
    taskTitleRenderTracker: createTaskTitleRenderTracker(),
    terminals: { p: { termId: 1 } }, residentSidebar: null,
    focusAfterResidentHidden: () => fallbacks.push(true),
  });
  vm.runInContext([
    source.match(/^const isFocusLost = .*/m)[0],
    source.match(/^function isFocusableNow\([\s\S]*?^}/m)[0],
    titleRenderer,
  ].join('\n'), context);
  const el = document.querySelector('.pane-task-title');
  const render = (title, url, prUrl, prMerged = false) => context.renderTaskTitleContent(el, title, url, prUrl, prMerged);
  const link = () => el.querySelector('.pane-task-title-link');
  const pr = () => el.querySelector('.pane-task-title-pr');
  return { document, el, render, link, pr, opened, fallbacks, button: name => document.querySelector(`.${name}`) };
}

const ISSUE = 'https://example.com/issue';
const PR = 'https://example.com/pr';

test('renderTaskTitleContent: 同じ値で呼び直してもタイトルリンクと PR ラベルを作り直さない', t => {
  const ui = titleRow(t);
  ui.render('Issue', ISSUE, PR);
  const [issueLink, prLink] = ui.el.children;
  // OSC タイトルの更新（Codex のスピナー）で、同じ値のまま何度も呼ばれる。
  ui.render('Issue', ISSUE, PR);
  ui.render('Issue', ISSUE, PR);
  assert.equal(ui.el.children.length, 2);
  assert.equal(ui.el.children[0], issueLink);
  assert.equal(ui.el.children[1], prLink);
});

test('A126: 値が変わっても、リンクは同じ要素のまま表示・属性・開く先だけが変わり、フォーカスが残る', t => {
  const ui = titleRow(t);
  ui.render('Issue', ISSUE, PR);
  const link = ui.link();
  const prLink = ui.pr();
  prLink.focus();
  ui.render('新しい題', `${ISSUE}/2`, `${PR}/2`, true);
  assert.equal(ui.link(), link);
  assert.equal(ui.pr(), prLink);
  assert.equal(ui.document.activeElement, prLink);
  assert.equal(link.textContent, '新しい題↗');
  assert.equal(link.title, `新しい題\n${ISSUE}/2`);
  assert.equal(link.getAttribute('aria-label'), '新しい題（開き先を選ぶ）');
  assert.ok(prLink.classList.contains('merged'));
  assert.equal(prLink.textContent, 'PR✓');
  link.click();
  prLink.click();
  assert.deepEqual(ui.opened, [[`${ISSUE}/2`, link], [`${PR}/2`, prLink]]);
});

test('A126: URL・PR の有無が変わっても、残る側のリンクは同じ要素のまま動かさない', t => {
  const ui = titleRow(t);
  ui.render('Issue', ISSUE, PR);
  const prLink = ui.pr();
  prLink.focus();
  for (const [url, expected] of [['', 'pane-task-title-text'], [ISSUE, 'pane-task-title-link']]) {
    ui.render('Issue', url, PR);
    assert.equal(ui.pr(), prLink);
    assert.equal(ui.document.activeElement, prLink);
    assert.equal(ui.el.childNodes.length, 2);
    assert.equal(ui.el.firstChild.className, expected);
  }
  const link = ui.link();
  link.focus();
  for (const prUrl of ['', PR]) {
    ui.render('Issue', ISSUE, prUrl);
    assert.equal(ui.link(), link);
    assert.equal(ui.document.activeElement, link);
  }
  // リンクも PR も無い表示はテキストだけに戻る。
  ui.render('平文', '', '');
  assert.equal(ui.el.childNodes.length, 1);
  assert.equal(ui.el.textContent, '平文');
});

test('フォーカス中のリンクが無くなったら、残るもう一方のリンクへ移す', t => {
  const ui = titleRow(t);
  ui.render('Issue', ISSUE, PR);
  ui.link().focus();
  ui.render('Issue', '', PR);
  assert.equal(ui.document.activeElement, ui.pr());
  ui.render('Issue', ISSUE, PR);
  ui.pr().focus();
  ui.render('Issue', ISSUE, '');
  assert.equal(ui.document.activeElement, ui.link());
});

test('リンクが残らなければ、ペインの種類ごとに決めた順のボタンへ移す', t => {
  for (const [options, expected] of [
    [{ buttons: ['btn-stash', 'btn-focus-mode', 'btn-close', 'btn-split'] }, 'btn-focus-mode'],
    [{ buttons: ['btn-stash', 'btn-close'] }, 'btn-stash'],
    [{ buttons: ['btn-resident-hide', 'btn-close'] }, 'btn-resident-hide'],
    [{ paneClass: 'stash-item', buttons: ['btn-stash-restore', 'btn-stash-toggle'] }, 'btn-stash-toggle'],
    [{ paneClass: 'stash-item', buttons: ['btn-stash-restore', 'btn-close'] }, 'btn-stash-restore'],
  ]) {
    const ui = titleRow(t, options);
    ui.render('Issue', ISSUE, PR);
    ui.link().focus();
    ui.render('Issue', '', '');
    assert.equal(ui.document.activeElement, ui.button(expected), expected);
    assert.equal(ui.fallbacks.length, 0);
  }
});

test('移せるボタンが無ければ既存の行き先の決まりに任せ、リンクに無かったフォーカスは動かさない', t => {
  const ui = titleRow(t, { buttons: ['btn-close'] });
  ui.render('Issue', ISSUE, PR);
  ui.link().focus();
  ui.render('Issue', '', '');
  assert.equal(ui.fallbacks.length, 1);

  const other = titleRow(t);
  other.render('Issue', ISSUE, PR);
  other.document.getElementById('outside').focus();
  other.render('Issue', '', '');
  assert.equal(other.document.activeElement, other.document.getElementById('outside'));
  assert.equal(other.fallbacks.length, 0);
});
