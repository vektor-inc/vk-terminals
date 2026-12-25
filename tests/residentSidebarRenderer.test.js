const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');
const ResidentHandoff = require('../renderer/residentHandoff');

// app.js は Electron の起動処理も含むため、対象のトップレベル関数だけを
// 同じスコープに読み込む。画面外のサービスとレイアウト測定は差し替える。
const app = fs.readFileSync(require.resolve('../renderer/app'), 'utf8');
const functions = [
  'closeResidentPane', 'handleResidentAgentState', 'findResidentPaneIdByTermId', 'isResidentShown',
  'focusAfterResidentHidden', 'restoreFocusAfterRender', 'restoreRenderFocus', 'captureRenderFocus',
  'stashFocusKey', 'isFocusableNow', 'terminalPaneIdOfFocus', 'refreshResidentPaneNames',
  'render', 'updateStashItem', 'syncPaneStatusRole', 'paneStatusRoleAttrs',
];
const script = new vm.Script([
  ...functions.map(name => app.match(new RegExp('^function ' + name + '\\([\\s\\S]*?^}', 'm'))[0]),
  ...['isFocusLost', 'RENDER_FOCUSABLE_SELECTOR'].map(name => app.match(new RegExp('^const ' + name + ' = .*', 'm'))[0]),
].join('\n'));

function screen(t) {
  const { window } = new JSDOM(`<div id="root"><nav id="sidebar"><button id="card"></button></nav>
    <div class="pane" data-id="grid"><textarea class="xterm-helper-textarea"></textarea></div>
    <div class="pane" data-id="old"><div class="term-container"><textarea></textarea></div></div>
    </div><button id="menu-btn"></button>`);
  t.after(() => window.close());
  const { document } = window;
  window.HTMLElement.prototype.getClientRects = () => [{}];
  const el = selector => document.querySelector(selector);
  const shown = [];
  const noop = () => {};
  const ctx = {
    document, el, CSS: { escape: String }, shown, ResidentHandoff, residentHandoff: ResidentHandoff.create(),
    residentRecoveryTyping: new Map(), paneWatchOwners: new Map(), internalBrowserWide: false,
    tree: { order: ['grid'] }, focusedPaneId: 'grid', sidebarOpen: true,
    paneFocusMode: { resident: true, selectedId: 'old' },
    terminals: { grid: { termId: 1 }, old: { resident: true, termId: 2 } },
    residentSidebar: {
      agentIdForTermId: () => 'a1', isStopping: () => false, sync: noop,
      focusMainButton() {
        if (el('#card').hidden) return false;
        el('#card').focus();
        return true;
      },
    },
    focusPane: id => el(`[data-id="${id}"] textarea`).focus(),
    hideResidentPane: () => { ctx.paneFocusMode = null; },
    showRecoveredResidentPane: (id, typing) => shown.push([id, typing]),
    refreshPaneWatchBadges: noop, refreshResidentHandoffView: noop,
    disposePaneTerminal: id => { delete ctx.terminals[id]; },
    ensureResidentDock: () => document.createElement('div'),
  };
  script.runInNewContext(ctx);
  return ctx;
}

for (const [n, choice] of [[26, 'ブラウザ全面'], [27, '別カードを表示してしまう'], [29, '通常ペイン'], [30, 'ドロップ'], [31, 'ブラウザ入力'], [32, '格納解除'], [33, null], [146, null], [147, null], [148, null]]) {
  test(n + ' 終了後の復旧 ' + (choice || (n === 148 ? '停止中' : n === 147 ? '入力中' : '入力なし')), t => {
    const ui = screen(t);
    ui.residentSidebar.isStopping = () => n === 148;
    if (n === 147) ui.focusPane('old');
    ui.closeResidentPane('old');
    // クリックとブラウザ入力は実際のリスナーへ届け、表示操作の世代更新を検証する。
    if (n === 29 || n === 32) {
      const listeners = {};
      vm.runInNewContext(app.match(/^for \(const type of \['pointerdown', 'keydown', 'click'\]\) \{[\s\S]*?^}/m)[0], {
        residentHandoff: ui.residentHandoff,
        document: { addEventListener: (type, fn) => { listeners[type] = fn; } },
      });
      listeners[n === 29 ? 'pointerdown' : 'click']({ isTrusted: true });
    } else if (n === 31) {
      vm.runInNewContext(app.match(/^VKIpc.on\('internal-browser:user-input', .*$/m)[0], {
        residentHandoff: ui.residentHandoff, VKIpc: { on: (_, listener) => listener() },
      });
    } else if (choice) ui.residentHandoff.noteDisplayChoice();
    if (n === 27) ui.residentHandoff.noteDisplayChoice();
    ui.internalBrowserWide = n === 26;
    const notify = termId => ui.handleResidentAgentState({ id: 'a1', next: { termId, status: 'running' } });
    notify(2);
    assert.deepEqual(ui.shown, []);
    ui.terminals.new = { resident: true, termId: 3 };
    notify(3);
    ui.internalBrowserWide = false;
    notify(3);
    assert.deepEqual(ui.shown, choice || n === 148 ? [] : [['new', n === 147]]);
  });
}

test('19 停止失敗後もペイン番号が消えるまで表示と入力先を保つ', t => {
  const ui = screen(t);
  ui.focusPane('old');
  const previous = { termId: 2 };
  for (const status of ['error', 'stopped']) {
    ui.handleResidentAgentState({ id: 'a1', previous, next: { status, stopped: true, termId: 2 } });
    assert.equal(ui.terminalPaneIdOfFocus(), 'old');
    assert.equal(ui.isResidentShown('old'), true);
  }
  ui.handleResidentAgentState({ id: 'a1', previous, next: { status: 'stopped', termId: null } });
  assert.equal(ui.paneFocusMode, null);
});

for (const [n, source, target] of [
  [20, '#card', '#card'], [21, null, 'body'], [106, 'textarea', 'textarea'],
  [108, '.btn-close', '.btn-close'], [114, '.btn-split', '.btn-split'],
  [115, '.btn-resident-hide', '.btn-resident-hide'],
]) {
  test(n + ' 再描画で入力先を奪わない ' + target, t => {
    const ui = screen(t);
    const container = ui.el(n === 115 ? '[data-id="old"]' : '[data-id="grid"]');
    if (n === 108) container.className = 'stash-item';
    if (source?.startsWith('.')) container.innerHTML = '<button class="' + source.slice(1) + '"></button>';
    if (source) ui.el(source).focus();
    const saved = ui.captureRenderFocus();
    const log = [];
    ui.document.addEventListener('focusin', event => log.push(event.target));
    container.replaceWith(container.cloneNode(true));
    ui.restoreFocusAfterRender(saved);
    ui.restoreFocusAfterRender(saved);
    assert.equal(ui.document.activeElement, ui.el(target));
    assert.deepEqual(log, source && n !== 20 ? [ui.el(target)] : []);
  });
}

test('118 入力先がないままペインが増減しても再描画でフォーカスを補わない', t => {
  const ui = screen(t);
  const added = ui.el('[data-id="grid"]').cloneNode(true);
  added.dataset.id = 'added';
  const log = [];
  ui.document.addEventListener('focusin', event => log.push(event.target));
  for (const change of [() => ui.el('#root').append(added), () => added.remove()]) {
    const saved = ui.captureRenderFocus();
    change();
    ui.restoreFocusAfterRender(saved);
    assert.equal(ui.document.activeElement, ui.document.body);
    assert.deepEqual(log, []);
  }
});

for (const [id, shown, open, collapsed, user, destination] of [
  [104, false, false, false, true, 'textarea'],
  [105, false, false, false, false, '#menu-btn'],
  [109, true, false, false, true, '#menu-btn'],
  [110, false, false, false, true, '#menu-btn'],
  [151, true, true, false, false, '#card'],
  [152, true, true, true, false, '#menu-btn'],
  [153, true, false, false, false, '#menu-btn'],
  [170, false, false, false, false, '#menu-btn'],
]) {
  test(id + ' 入力先を失ったとき ' + destination, t => {
    const ui = screen(t);
    ui.sidebarOpen = open;
    ui.el('#card').hidden = collapsed;
    if (!shown) ui.paneFocusMode = null;
    if (id === 104) ui.focusedPaneId = 'stashed';
    if (id === 105) {
      ui.tree.order = ['old'];
      ui.terminals.old.resident = false;
    }
    if (id === 110) ui.tree.order = [];
    const log = [];
    ui.document.addEventListener('focusin', event => log.push(event.target));
    ui.focusAfterResidentHidden('a1', { userInitiated: user });
    assert.equal(ui.document.activeElement, ui.el(destination));
    assert.deepEqual(log, [ui.el(destination)]);
    if (id === 170) {
      ui.focusAfterResidentHidden('a1', { userInitiated: true });
      assert.equal(ui.document.activeElement, ui.el('textarea'));
      ui.sidebarOpen = true;
      ui.focusAfterResidentHidden('a1');
      assert.equal(ui.document.activeElement, ui.el('#card'));
    }
  });
}

test('128 render はサイドバーを外さず後続だけを交換し、未接続なら先頭に戻す', t => {
  const ui = screen(t);
  const noop = () => {};
  Object.assign(ui, {
    schedulePaneLayoutSave: noop, hideTermLinkTooltip: noop, setupPanel: null,
    ensureSidebar: () => ui.el('#sidebar') || Object.assign(ui.document.createElement('nav'), { id: 'sidebar' }),
    renderGrid: () => ui.document.createElement('main'), internalBrowserSidebar: ui.document.createElement('aside'),
    ensureAddonWidgetView: noop, syncInternalBrowserLayout: noop, renderPaneStash: noop, ensureRoomColumn: () => null,
    setSidebarWidth: noop, getSidebarWidth: noop, getAllLeafIds: () => [], attachHiddenResidents: noop, observePanes: noop,
    residentHandoffBands: new Map(),
  });
  ui.render();
  const main = ui.el('main');
  const card = ui.el('#card');
  card.focus();
  ui.render();
  assert.equal(ui.document.activeElement, card);
  assert.notEqual(ui.el('main'), main);
  ui.el('#sidebar').remove();
  ui.render();
  assert.deepEqual(Array.from(ui.el('#root').children, el => el.id || el.tagName), ['sidebar', 'MAIN', 'ASIDE']);
});

test('101 格納ペインの同名だけ番号を添え、同じ状態の再通知を抑制する', t => {
  const ui = screen(t);
  const log = [];
  Object.assign(ui, require('../renderer/statusPresentation'), require('../renderer/paneIdBadge'), {
    isPaneDisplayWaiting: () => true, getDisplayTitle: pane => pane.apiTitle, updatePaneCloseLock() {},
  });
  ui.el('#sidebar').inert = true;
  ui.residentSidebar.announce = text => log.push(text);
  ui.tree.stashOrder = ['a', 'b'];
  for (const [index, id] of ui.tree.stashOrder.entries()) {
    ui.terminals[id] = { termId: index + 1, apiTitle: 'Task-A' };
    ui.el('#sidebar').insertAdjacentHTML('beforeend', `<div class="stash-item" data-id="${id}"><span class="pane-status"></span></div>`);
  }
  for (const title of ['Task-A', 'Task-B']) {
    ui.terminals.b.apiTitle = title;
    for (const displayStatus of ['waiting', 'waiting', 'idle']) {
      for (const id of ui.tree.stashOrder) {
        ui.terminals[id].displayStatus = displayStatus;
        ui.updateStashItem(id);
      }
    }
  }
  assert.deepEqual(log, ['Task-A（ペイン 1）', 'Task-A（ペイン 2）', 'Task-A', 'Task-B'].map(name => name + 'が入力待ちになりました'));
});

test('123 常駐の見出しだけ live 属性を外す', t => {
  const ui = screen(t);
  const badge = ui.document.createElement('span');
  for (const resident of [false, true, false]) {
    ui.syncPaneStatusRole(badge, resident, '入力待ち');
    assert.equal(badge.getAttribute('role'), resident ? 'img' : 'status');
    assert.equal(badge.getAttribute('aria-live'), resident ? null : 'polite');
    assert.equal(ui.paneStatusRoleAttrs(resident, '入力待ち').includes('aria-live'), !resident);
  }
});

for (const fail of [false, true]) {
  test(fail ? '35 読み取り失敗中も名前を保ち、再読込で更新' : '22 定義の改名で見出しとしまうボタンを更新', async t => {
    const ui = screen(t);
    ui.el('[data-id="old"]').innerHTML = '<span class="resident-pane-name"></span><button class="btn-resident-hide"></button>';
    let read = { agents: [{ id: 'a1', name: 'Alpha' }] };
    ui.residentSidebar = require('../renderer/residentSidebar').createResidentSidebar({
      document: ui.document,
      createHeader: () => ({ header: ui.document.createElement('div') }),
      getPane: () => null, getShownPaneId: () => 'old',
      onDefinitionsLoaded: ui.refreshResidentPaneNames,
      ipc: { async invoke(channel) {
        if (channel === 'resident-agents:read') return read;
        if (channel === 'resident-agents:availability') return { supported: true };
        return [{ id: 'a1', status: 'running', termId: 2 }];
      } },
    });
    ui.el('#sidebar').append(ui.residentSidebar.section);
    const check = name => {
      assert.equal(ui.el('.resident-pane-name').textContent, name);
      assert.equal(ui.el('.btn-resident-hide').getAttribute('aria-label'), name + 'をしまう');
    };
    await ui.residentSidebar.load();
    check('Alpha');
    if (fail) {
      read = { error: '読み取り失敗', agents: [] };
      await ui.residentSidebar.load();
      assert.ok(ui.el('.resident-agents-error'));
      assert.equal(ui.el('.resident-card'), null);
      check('Alpha');
    }
    read = { agents: [{ id: 'a1', name: 'Renamed' }] };
    await ui.residentSidebar.load();
    check('Renamed');
  });
}
