const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { announcement, createResidentSidebar } = require('../renderer/residentSidebar');

// issue #743: サイドバーの常駐エージェントの、フォーカスと読み上げの不具合の再発防止。

const settle = () => new Promise(resolve => setImmediate(resolve));

// 読み上げの待ち時間（ANNOUNCE_GAP_MS と反映の 30ms）を、テストの時計で進める。
function fixture(t, { agents = [{ id: 'a1', name: '和田', role: '' }], clickable = true } = {}) {
  const { window } = new JSDOM('<input id="outside">');
  t.after(() => window.close());
  const { document } = window;
  const calls = { reads: 0, gate: null, listeners: new Set(), pending: {}, fallback: 0 };
  const data = { agents, states: [{ id: 'a1', status: 'running', termId: 't1', liveConfirmed: true }] };
  const sidebar = createResidentSidebar({
    document,
    ipc: {
      invoke: (channel) => {
        if (channel === 'resident-agents:read') { calls.reads++; return Promise.resolve(calls.gate).then(() => ({ agents: data.agents, error: data.error })); }
        if (channel === 'resident-agents:availability') return Promise.resolve({ supported: true });
        if (channel === 'resident-agents:states') return Promise.resolve(data.states);
        return new Promise(resolve => { calls.pending[channel] = resolve; });
      },
      on: (channel, listener) => {
        if (channel !== 'internal-browser:user-input') return () => {};
        calls.listeners.add(listener);
        return () => calls.listeners.delete(listener);
      },
    },
    getPane: () => null, getShownPaneId: () => null, showPane: () => {}, focusPane: () => {}, hideShownPane: () => {},
    confirmStop: () => Promise.resolve(clickable), openEditor: () => {},
    focusFallback: () => { calls.fallback++; },
    createHeader: (section, { controls, body }) => {
      const header = document.createElement('div');
      const toggle = document.createElement('button');
      toggle.className = 'sidebar-section-toggle';
      header.append(toggle, ...controls);
      section.classList.add('sidebar-section-card');
      return { header };
    },
  });
  document.body.append(sidebar.section);
  const live = () => document.getElementById('resident-agents-live').textContent;
  const q = selector => sidebar.section.querySelector(selector);
  return { window, document, sidebar, calls, data, live, q };
}

const STOPPED = { id: 'a1', status: 'stopped', stopped: true, termId: null };

// 停止を押し、停止の完了の文が待ち行列に入ったところまで進める。
async function stopToQueue(ui) {
  ui.q('.resident-card-toggle').click();
  await settle();
  ui.calls.pending['resident-agents:stop']([STOPPED]);
  await settle();
}

test('A124: 停止の完了の文は、読み上げる前に定義の削除が通知されたら読み上げない', async t => {
  const ui = fixture(t);
  await ui.sidebar.load();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await stopToQueue(ui);
  ui.sidebar.applyChanged({ id: 'a1', deleted: true });
  t.mock.timers.tick(5000);
  t.mock.timers.tick(30);
  assert.doesNotMatch(ui.live(), /停止しました/);
});

test('A124: 定義の読み直しで消えた常駐の完了の文は読み上げない', async t => {
  const ui = fixture(t);
  await ui.sidebar.load();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await stopToQueue(ui);
  ui.data.agents = [];
  await ui.sidebar.load();
  t.mock.timers.tick(5000);
  t.mock.timers.tick(30);
  assert.doesNotMatch(ui.live(), /停止しました/);
});

test('A124: 同じ常駐で次の操作が始まったら古い完了の文を取り消し、ほかの常駐の同じ文は残す', async t => {
  const ui = fixture(t);
  await ui.sidebar.load();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await stopToQueue(ui);
  // 同じ文を、ほかの出どころ（owner なし）も待ち行列に入れている。
  ui.sidebar.announce('別の常駐の知らせ');
  ui.q('.resident-card-toggle').click(); // 再開を始める
  await settle();
  t.mock.timers.tick(5000);
  t.mock.timers.tick(30);
  assert.doesNotMatch(ui.live(), /停止しました/);
  assert.match(ui.live(), /別の常駐の知らせ/);
});

test('A124: 取り消しは同じ文の別の持ち主の分を残す', async t => {
  const ui = fixture(t);
  await ui.sidebar.load();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await stopToQueue(ui);
  ui.sidebar.announce('和田を停止しました'); // 同じ文の別の出どころ
  ui.sidebar.applyChanged({ id: 'a1', deleted: true });
  t.mock.timers.tick(5000);
  t.mock.timers.tick(30);
  assert.equal(ui.live(), '和田を停止しました');
});

test('A129: 読み上げの間隔は、パソコンの時計が戻っても延びない', async t => {
  const ui = fixture(t);
  await ui.sidebar.load();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  ui.sidebar.announce('一つめ');
  t.mock.timers.tick(5000);
  t.mock.timers.tick(30);
  assert.equal(ui.live(), '一つめ');
  t.mock.timers.setTime(1_000_000 - 60_000);
  ui.sidebar.announce('二つめ');
  t.mock.timers.tick(1100); // 間隔（1秒）を過ぎれば出る
  t.mock.timers.tick(30);
  assert.equal(ui.live(), '二つめ');
});

test('A155・A183: 起動しなかった理由は「起動できませんでした」、引き継げなかった理由は「異常が起きました」と読み上げる', () => {
  for (const reason of ['cli-missing', 'claude-outdated', 'restriction-unconfirmed', 'conversation-missing']) {
    assert.equal(announcement('starting', 'error', '和田', '理由です。', reason), '和田を起動できませんでした。理由です。', reason);
  }
  for (const reason of ['ownership-mismatch', 'record-corrupt', 'restore-failed']) {
    assert.equal(announcement('starting', 'error', '和田', '理由です。', reason), '和田で異常が起きました。理由です。', reason);
  }
  assert.equal(announcement('busy', 'error', '和田', '理由です。', 'cli-exited'), '和田が異常で止まりました。理由です。');
});

test('A147: 読み込みの間にアプリ内ブラウザのページを操作したら、フォーカスを戻さない', async t => {
  const ui = fixture(t);
  await ui.sidebar.load();
  let open;
  ui.calls.gate = new Promise(resolve => { open = resolve; });
  const loading = ui.sidebar.load({ focus: { part: 'settings' } });
  assert.equal(ui.calls.listeners.size, 1);
  for (const listener of ui.calls.listeners) listener();
  open();
  await loading;
  assert.equal(ui.document.activeElement, ui.document.body);
  assert.equal(ui.calls.listeners.size, 0, '読み込みが終わったら見張りを外す');
});

test('A166: 編集画面を閉じたら、読み込みを待たずに開いたボタンへ戻し、読み込みのあとに取り返さない', async t => {
  const ui = fixture(t);
  await ui.sidebar.load();
  const settings = ui.q('.resident-agents-settings');
  settings.click();
  settings.blur();
  let open;
  ui.calls.gate = new Promise(resolve => { open = resolve; });
  const loading = ui.sidebar.afterEditorClosed();
  assert.equal(ui.document.activeElement, settings);
  const outside = ui.document.getElementById('outside');
  outside.focus();
  open();
  await loading;
  assert.equal(ui.document.activeElement, outside);
});

// 戻し先の「追加」がある画面で編集画面を閉じ、読み込みを止めたところまで進める。
// saved は、閉じる前に定義の変更の知らせで描き直された状態（「追加」が消え、戻し先は先頭のカードになる）。
async function closeEditorWhileLoading(t, { saved = [] } = {}) {
  const ui = fixture(t, { agents: [] });
  await ui.sidebar.load();
  const add = ui.q('.resident-agents-add');
  add.click();
  add.blur();
  if (saved.length) {
    ui.data.agents = saved;
    await ui.sidebar.load();
  }
  let open;
  ui.calls.gate = new Promise(resolve => { open = resolve; });
  const loading = ui.sidebar.afterEditorClosed();
  ui.finish = async () => { open(); await loading; };
  ui.notifyBrowserInput = () => { for (const listener of ui.calls.listeners) listener(); };
  // 呼んだ時点から後の focus() の呼び出しを数える。
  ui.spyFocus = () => {
    const spy = t.mock.method(ui.window.HTMLElement.prototype, 'focus');
    return () => spy.mock.callCount();
  };
  return ui;
}

const WADA = { id: 'a1', name: '和田', role: '' };
const ANDO = { id: 'a2', name: '安藤', role: '' };
const STRUCTURE_CHANGES = [
  { label: '「追加」が一覧に変わる', saved: [], change: data => { data.agents = [WADA]; } },
  { label: 'カードが増える', saved: [WADA], change: data => { data.agents = [WADA, ANDO]; } },
  { label: 'カードが減る', saved: [WADA, ANDO], change: data => { data.agents = [ANDO]; } },
  { label: 'カードが並び替わる', saved: [WADA, ANDO], change: data => { data.agents = [ANDO, WADA]; } },
  { label: 'エラー表示に切り替わる', saved: [WADA], change: data => { data.error = '読み込めませんでした。'; } },
];

for (const { label, saved, change } of STRUCTURE_CHANGES) {
  test(`A147: アプリ内ブラウザの操作のあとは、読み込みの描き直し（${label}）でもフォーカスを戻さない`, async t => {
    const ui = await closeEditorWhileLoading(t, { saved });
    change(ui.data);
    ui.notifyBrowserInput();
    const focusCalls = ui.spyFocus();
    await ui.finish();
    assert.equal(focusCalls(), 0);
    assert.equal(ui.document.activeElement, ui.document.body);
  });

  test(`A147: アプリ内ブラウザの操作が無ければ、読み込みの描き直し（${label}）のあともフォーカスを戻す`, async t => {
    const ui = await closeEditorWhileLoading(t, { saved });
    change(ui.data);
    await ui.finish();
    assert.equal(ui.sidebar.section.querySelector('#resident-agents-body').contains(ui.document.activeElement), true);
  });
}

test('A147: 読み込みの間にサイドバーの別のカードへ移ったら、描き直しのあともそのカードに残す', async t => {
  const ui = await closeEditorWhileLoading(t, { saved: [WADA, ANDO] });
  ui.sidebar.section.querySelectorAll('.resident-card-main')[1].focus();
  ui.data.agents = [ANDO, WADA];
  await ui.finish();
  assert.equal(ui.document.activeElement.closest('.resident-card').dataset.id, 'a2');
});

test('A147: アプリ内ブラウザから一覧へ操作が戻ったら、描き直しのあとも操作中のカードに残す', async t => {
  const ui = await closeEditorWhileLoading(t, { saved: [WADA, ANDO] });
  ui.notifyBrowserInput();
  ui.sidebar.section.querySelectorAll('.resident-card-main')[1].focus();
  ui.data.agents = [ANDO, WADA];
  await ui.finish();
  assert.equal(ui.document.activeElement.closest('.resident-card').dataset.id, 'a2');
});

test('A166: 読み込みで開いたボタンが無くなったら、行き先を決め直す', async t => {
  const ui = fixture(t, { agents: [] });
  await ui.sidebar.load();
  const add = ui.q('.resident-agents-add');
  add.click();
  add.blur();
  ui.data.agents = [{ id: 'a1', name: '和田', role: '' }];
  const loading = ui.sidebar.afterEditorClosed();
  assert.equal(ui.document.activeElement, add);
  await loading;
  assert.equal(ui.document.activeElement, ui.q('.resident-card-main'));
});

test('A154: 編集画面を閉じた時点でほかの要素にフォーカスが残っていれば動かさない', async t => {
  const ui = fixture(t);
  await ui.sidebar.load();
  ui.q('.resident-agents-settings').click();
  const outside = ui.document.getElementById('outside');
  outside.focus();
  await ui.sidebar.afterEditorClosed();
  assert.equal(ui.document.activeElement, outside);
});

test('A171: 見出しの開閉ボタンにあるフォーカスは、一覧の描き直しで動かさない', async t => {
  const ui = fixture(t, { agents: [] });
  await ui.sidebar.load();
  const toggle = ui.q('.sidebar-section-toggle');
  toggle.focus();
  ui.data.agents = [{ id: 'a1', name: '和田', role: '' }];
  await ui.sidebar.load();
  assert.equal(ui.document.activeElement, toggle);
});

test('A181: 折りたたまれた一覧のカードは、フォーカスの行き先にしない', async t => {
  const ui = fixture(t);
  await ui.sidebar.load();
  const card = ui.q('.resident-card-main');
  let focused = 0;
  card.focus = () => { focused++; };
  ui.sidebar.section.classList.add('collapsed');
  ui.q('#resident-agents-body').classList.add('sidebar-section-body');
  assert.equal(ui.sidebar.focusMainButton('a1'), false);
  assert.equal(focused, 0);
});
