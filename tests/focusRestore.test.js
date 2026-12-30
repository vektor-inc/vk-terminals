const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

// issue #743: app.js の、フォーカスの行き先を決める処理の再発防止。
// app.js は Electron の起動処理も含むため、対象のトップレベル関数だけを読み込み、ほかは差し替える。

const app = fs.readFileSync(require.resolve('../renderer/app'), 'utf8');
const pick = name => app.match(new RegExp('^function ' + name + '\\([\\s\\S]*?^}', 'm'))[0];
const constant = name => app.match(new RegExp('^const ' + name + ' = .*', 'm'))[0];

function screen(t, html, functions, extra = {}) {
  const { window } = new JSDOM(html);
  t.after(() => window.close());
  const { document } = window;
  window.HTMLElement.prototype.getClientRects = () => [{}];
  const frames = [];
  const context = vm.createContext({
    document, window, CSS: { escape: String }, getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: fn => frames.push(fn),
    ...extra,
  });
  vm.runInContext([constant('isFocusLost'), ...functions.map(pick)].join('\n'), context);
  const el = selector => document.querySelector(selector);
  return { context, document, el, frames, run: code => vm.runInContext(code, context) };
}

// ─── A136: 左サイドバーが閉じ終わるまでに移ったフォーカス ───────────────
function sidebarScreen(t) {
  const ui = screen(t, `<div id="root"></div><aside id="sidebar"><button id="in-sidebar"></button></aside>
    <button id="menu-btn"></button><input id="terminal"><button id="hide"></button>`, ['setSidebarOpen'], {
    paneFocusMode: null, internalBrowserOpen: false, sidebarTransitionCleanup: null, sidebarOpen: true,
    layoutTransition: null, sidebarFocusSettledOnClose: false, sidebarToggledByUser: false, sidebarFocusDecidedByCaller: false,
    ensureSidebar: () => null, syncInternalBrowserLayout: () => {}, fitAll: () => {}, isReducedMotion: () => true,
  });
  const close = () => ui.run("setSidebarOpen(false, { focusToggle: true })");
  const finish = () => ui.frames.splice(0).forEach(fn => fn());
  return { ...ui, close, finish };
}

test('A136: 閉じ始めたあとに別のボタンへ移ったら、メニューボタンへ引き戻さない', t => {
  const ui = sidebarScreen(t);
  ui.el('#terminal').focus();
  ui.close();
  ui.el('#hide').focus();
  ui.finish();
  assert.equal(ui.document.activeElement, ui.el('#hide'));
});

test('A136: 動いていない・失われた・サイドバーの中に残っている場合は、今までどおりメニューボタンへ', t => {
  for (const move of [() => {}, ui => ui.el('#terminal').blur(), ui => ui.el('#in-sidebar').focus()]) {
    const ui = sidebarScreen(t);
    ui.el('#terminal').focus();
    ui.close();
    move(ui);
    ui.finish();
    assert.equal(ui.document.activeElement, ui.el('#menu-btn'));
  }
});

// ─── A142: ペインを閉じる確認のキャンセル ─────────────────────────────
function confirmScreen(t, paneHtml) {
  const ui = screen(t, `<div id="root">${paneHtml}</div><button id="menu-btn"></button>`,
    ['openCloseConfirmDialog', 'focusAfterCloseCancelled', 'focusAfterResidentHidden', 'canRestoreModalFocus', 'isFocusableNow'], {
      closeConfirmOpen: false, sidebarOpen: true, paneFocusMode: { resident: true, selectedId: 'r' },
      terminals: { p: { termId: 1 }, r: { termId: 2 } }, tree: { order: [] }, focusedPaneId: null,
      residentSidebar: { agentIdForTermId: id => (id === 2 ? 'a1' : null), focusMainButton: () => ui.cardAvailable && (ui.el('#card')?.focus(), true) },
      hideTermLinkTooltip: () => {}, getStatusPresentation: () => ({ label: '' }), getCloseConfirmation: () => '閉じますか',
      escapeLayers: { register: () => () => {} }, focusTraps: { activate: () => () => {} },
      closePane: () => {}, focusPane: () => {},
    });
  const open = () => {
    ui.el('#opener').focus();
    ui.run("openCloseConfirmDialog('p')");
    ui.el('.confirm-cancel').focus();
  };
  const cancel = () => ui.el('.confirm-cancel').click();
  // 確認を開いている間の描き直しを模して、ペインの中身を差し替える。
  const redraw = html => { ui.el('#root').innerHTML = html; };
  // residentSidebar の差し替えが ui.cardAvailable を読むため、同じオブジェクトへ足して返す。
  return Object.assign(ui, { open, cancel, redraw });
}

const paneWith = buttons => `<div class="pane" data-id="p">${buttons}</div>`;
const button = name => `<button class="btn ${name}"></button>`;

test('A142: 元のボタンが無くなっていたら、同じペインの新しい「閉じる」へ戻す', t => {
  const ui = confirmScreen(t, `<button id="opener"></button>`);
  ui.open();
  ui.redraw(paneWith(button('btn-focus-mode') + button('btn-close')));
  ui.cancel();
  assert.equal(ui.document.activeElement, ui.el('.btn-close'));
});

test('A142: 「閉じる」が無いペインは、決めた順のボタンへ移す', t => {
  for (const [html, expected] of [
    [paneWith(button('btn-stash') + button('btn-focus-mode')), '.btn-focus-mode'],
    [paneWith(button('btn-resident-hide')), '.btn-resident-hide'],
    [`<div class="stash-item" data-id="p">${button('btn-stash-restore') + button('btn-stash-toggle')}</div>`, '.btn-stash-toggle'],
  ]) {
    const ui = confirmScreen(t, `<button id="opener"></button>`);
    ui.open();
    ui.redraw(html);
    ui.cancel();
    assert.equal(ui.document.activeElement, ui.el(expected), expected);
  }
});

test('A142: ペインも無ければ、表示中の常駐のカード、それも無ければメニューボタンへ', t => {
  for (const cardAvailable of [true, false]) {
    const ui = confirmScreen(t, `<button id="opener"></button>`);
    ui.cardAvailable = cardAvailable;
    ui.open();
    ui.redraw('<button id="card"></button>');
    ui.cancel();
    assert.equal(ui.document.activeElement, ui.el(cardAvailable ? '#card' : '#menu-btn'));
  }
});

// ─── A159: 最後の通常ペインが終わったとき ───────────────────────────
function lastPaneScreen(t) {
  const ui = screen(t, `<nav id="sidebar"><button id="card"></button></nav>
    <div id="root"><div class="pane" data-id="p"><textarea></textarea></div></div>`, ['closePane', 'restoreRenderFocus', 'captureRenderFocus', 'stashFocusKey', 'isFocusableNow'], {
    terminals: { p: { termId: 1 } }, tree: { order: ['p'], stashOrder: [] }, paneFocusMode: null, internalBrowserWide: false,
    focusedPaneId: 'p', confirmClosePref: 'never', RENDER_FOCUSABLE_SELECTOR: 'a[href], button, textarea',
    flushPendingLayoutUpdate: () => {}, paneExists: () => true, isCloseLocked: () => false,
    terminalPaneIdOfFocus: () => (ui.document.activeElement.closest('.pane') ? 'p' : null),
    disposePaneTerminal: () => {}, forgetWidePane: () => {}, resetGridSizing: () => {},
    render: () => { ui.el('#root').innerHTML = '<button class="grid-empty-btn"></button>'; },
  });
  return ui;
}

test('A159: ほかの場所にあるフォーカスは、最後のペインが終わっても動かさない', t => {
  const ui = lastPaneScreen(t);
  ui.el('#card').focus();
  ui.run("closePane('p', { force: true })");
  assert.equal(ui.document.activeElement, ui.el('#card'));
});

test('A159: 終了したペインの入力欄にいた・フォーカスが無かったときは「新規ペインを追加」へ', t => {
  for (const typing of [true, false]) {
    const ui = lastPaneScreen(t);
    if (typing) ui.el('textarea').focus();
    ui.run("closePane('p', { force: true })");
    assert.equal(ui.document.activeElement, ui.el('.grid-empty-btn'));
  }
});

// ─── A154: 定義の画面を閉じた時点のフォーカス ─────────────────────────
// A170・A184: 戻し先を渡した入口（設定画面）では、閉じたあとに押したボタンへ戻す。
async function editor(t) {
  const { window } = new JSDOM('<button id="opener"></button><button id="toast"></button>');
  t.after(() => window.close());
  const { document } = window;
  window.HTMLElement.prototype.getClientRects = () => [{}];
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../renderer/residentAgents'), 'utf8'), { module, document, structuredClone, crypto, self: {} });
  let close;
  const open = module.exports.create({
    ipc: { invoke: async () => ({ agents: [], templates: [] }) },
    focusTraps: { activate: () => () => {} },
    escapeLayers: { register: handler => { close = handler; return () => {}; } },
    createSingleOpenGuard: () => ({ protect: run => run({ release: () => {}, setFailureCleanup: () => {} }) }),
    models: { MODEL_OPTIONS: [] },
  });
  const button = document.getElementById('opener');
  await open(undefined, { returnFocus: button });
  return { document, button, toast: document.getElementById('toast'), close: () => close() };
}

test('A170・A184: 定義の画面を閉じたら、開いたボタンへ戻す', async t => {
  const ui = await editor(t);
  await ui.close();
  assert.equal(ui.document.activeElement, ui.button);
});

test('A154: 閉じた時点で画面の外の要素にフォーカスがあれば、戻さない', async t => {
  const ui = await editor(t);
  ui.toast.focus();
  await ui.close();
  assert.equal(ui.document.activeElement, ui.toast);
});
