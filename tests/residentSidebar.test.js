const test = require('node:test');
const assert = require('node:assert/strict');
const { statusKey, confirmKey, isRestoring, isOperationBlocked, subtitle, stopConfirmation, toggleAction, summaryCounts, announcement, inactiveNote, isStopCompleted, STATUS } = require('../renderer/residentSidebar');
const { residentAvailability } = require('../utils/residentAvailability');

test('本体の状態を優先して、動作中だけペイン側の状態で細分する', () => {
  const pane = displayStatus => ({ displayStatus, backgroundWorkRunning: false });
  assert.equal(statusKey({ status: 'starting' }, null), 'starting');
  assert.equal(statusKey({ status: 'stopped' }, pane('running')), 'stopped');
  assert.equal(statusKey({ status: 'error' }, pane('waiting')), 'error');
  assert.equal(statusKey({ status: 'running', liveConfirmed: true }, pane('idle')), 'idle');
  assert.equal(statusKey({ status: 'running', liveConfirmed: true }, pane('running')), 'busy');
  assert.equal(statusKey({ status: 'running', liveConfirmed: true }, pane('waiting')), 'waiting');
});

test('動作中でも CLI の生存が未確認のあいだは、ペインが待機中・処理中・入力待ちに見えても起動中', () => {
  for (const displayStatus of ['idle', 'running', 'waiting']) {
    const pane = { displayStatus, backgroundWorkRunning: displayStatus === 'idle' };
    assert.equal(statusKey({ status: 'running' }, pane), 'starting');
    assert.equal(statusKey({ status: 'running', liveConfirmed: false }, pane), 'starting');
    assert.equal(statusKey({ status: 'running', liveConfirmed: 'yes' }, pane), 'starting');
  }
  // 停止中・異常は、生存の印によらず本体の状態を優先する。
  assert.equal(statusKey({ status: 'stopped', liveConfirmed: false }, { displayStatus: 'idle' }), 'stopped');
  assert.equal(statusKey({ status: 'error', liveConfirmed: false }, { displayStatus: 'idle' }), 'error');
});

test('停止の確認の文は、生存の印によらずペインの実際の状態（処理中・裏作業・入力待ち）で選ぶ', () => {
  const pane = (displayStatus, backgroundWorkRunning = false) => ({ displayStatus, backgroundWorkRunning });
  // 復元した直後など、印が無くても処理中・入力待ちの文が選ばれる。
  assert.equal(confirmKey({ status: 'running' }, pane('running')), 'busy');
  assert.equal(confirmKey({ status: 'running' }, pane('idle', true)), 'busy');
  assert.equal(confirmKey({ status: 'running' }, pane('waiting')), 'waiting');
  assert.equal(confirmKey({ status: 'running' }, pane('idle')), 'idle');
  // ペインがまだ無い・起動中・停止中・異常は、見た目の状態と同じ。
  assert.equal(confirmKey({ status: 'running' }, null), 'starting');
  assert.equal(confirmKey({ status: 'starting' }, pane('running')), 'starting');
  assert.equal(confirmKey({ status: 'stopped' }, pane('running')), 'stopped');
  assert.equal(confirmKey({ status: 'error' }, pane('running')), 'error');
  assert.equal(stopConfirmation('和田', confirmKey({ status: 'running' }, pane('running')), false) !== null, true);
});

test('動作中でもペインが未登録なら起動中、裏作業があれば処理中、状態が無ければ起動中', () => {
  assert.equal(statusKey({ status: 'running' }, null), 'starting');
  assert.equal(statusKey({ status: 'running', liveConfirmed: true }, { displayStatus: 'idle', backgroundWorkRunning: true }), 'busy');
  assert.equal(statusKey({ status: 'running', liveConfirmed: true }, { displayStatus: 'waiting', backgroundWorkRunning: true }), 'waiting');
  assert.equal(statusKey(undefined, null), 'starting');
});

test('状態ごとに文字のラベルを持つ（待機中も表示する）', () => {
  assert.deepEqual(Object.values(STATUS).map(item => item.label), ['起動中', '引き継ぎ中', '起動し直し中', '待機中', '処理中', '入力待ち', '停止確認中', '停止中', '異常']);
});

test('停止を確かめている間は、停止中と分けて「停止確認中」にし、「再開」を出す', () => {
  const state = { status: 'stopping', stopped: true, termId: '9' };
  assert.equal(statusKey(state, { displayStatus: 'idle' }), 'stopping');
  assert.equal(STATUS.stopping.label, '停止確認中');
  assert.equal(toggleAction('stopping'), 'resume');
  assert.equal(isStopCompleted(state), false);
});

test('2行目は役割を表示せず起動中の案内・異常の全文', () => {
  assert.deepEqual(subtitle('idle', ''), { kind: 'none', text: '' });
  assert.deepEqual(subtitle('busy', ''), { kind: 'none', text: '' });
  assert.deepEqual(subtitle('stopped', ''), { kind: 'none', text: '' });
  assert.deepEqual(subtitle('starting', ''), { kind: 'starting', text: '起動しています…' });
  const long = 'あ'.repeat(200);
  assert.deepEqual(subtitle('error', long), { kind: 'error', text: long });
});

test('A157: 「再開」の直後（起動中のままペインが動いている間）は、ペインの実際の状態で確認の文を選ぶ。ふつうの起動中・復元待ちは選ばない', () => {
  const pane = (displayStatus, backgroundWorkRunning = false) => ({ displayStatus, backgroundWorkRunning });
  const resumed = { status: 'starting', termId: '9', liveConfirmed: false };
  assert.equal(confirmKey(resumed, pane('running')), 'busy');
  assert.equal(confirmKey(resumed, pane('idle', true)), 'busy');
  assert.equal(confirmKey(resumed, pane('waiting')), 'waiting');
  assert.equal(confirmKey(resumed, pane('idle')), 'idle');
  assert.equal(confirmKey({ ...resumed, restoring: true }, pane('running')), 'starting'); // 復元待ちは選ばない
  assert.equal(confirmKey({ status: 'starting', termId: null }, pane('running')), 'starting'); // 新しいペインで起動している間は、記録に termId が無い
  assert.equal(confirmKey(resumed, null), 'starting'); // ペインが画面に無い
  assert.equal(statusKey(resumed, pane('running')), 'starting'); // カードの「起動中」の表示は変えない
});

test('A158: 会話 ID が記録に無いときは、「続きから」と案内しない', () => {
  const none = '「和田」を停止しますか？「再開」でもう一度起動できます。';
  assert.equal(stopConfirmation('和田', 'idle', false, false), none);
  assert.equal(stopConfirmation('和田', 'busy', false, false), '「和田」は処理中です。停止すると、実行中の応答が中断されます。「再開」でもう一度起動できます。停止しますか？');
  assert.equal(stopConfirmation('和田', 'waiting', true, false), '「和田」は入力待ちです。裏で作業が動いています。停止すると、待っている質問に答えられなくなります。「再開」でもう一度起動できます。停止しますか？');
  for (const text of [none, stopConfirmation('和田', 'busy', false, false)]) assert.doesNotMatch(text, /続きから|会話は残り/);
});

test('停止の確認はいつも出し、処理中・裏作業あり・入力待ちでは影響も添える', () => {
  const plain = '「和田」を停止しますか？会話は残り、「再開」で続きから始められます。';
  for (const key of ['idle', 'starting', 'stopped', 'error']) assert.equal(stopConfirmation('和田', key, false), plain);
  assert.equal(stopConfirmation('和田', 'busy', false),
    '「和田」は処理中です。停止すると、実行中の応答が中断されます。会話は残り、「再開」で続きから始められます。停止しますか？');
  assert.match(stopConfirmation('和田', 'busy', true), /^「和田」は処理中です。裏で作業が動いています。停止すると/);
  assert.equal(stopConfirmation('和田', 'waiting', false),
    '「和田」は入力待ちです。停止すると、待っている質問に答えられなくなります。会話は残り、「再開」で続きから始められます。停止しますか？');
});

test('入力待ちの停止の確認にも、裏で作業が動いていることを添える', () => {
  assert.match(stopConfirmation('和田', 'waiting', true), /^「和田」は入力待ちです。裏で作業が動いています。停止すると、待っている質問に答えられなくなります。/);
  assert.doesNotMatch(stopConfirmation('和田', 'waiting', false), /裏で作業/);
  // 実際のペインの組み合わせ（入力待ちを表示しつつ裏作業あり）から文が作られる
  const message = stopConfirmation('和田', confirmKey({ status: 'running', liveConfirmed: true }, { displayStatus: 'waiting', backgroundWorkRunning: true }), true);
  assert.match(message, /入力待ちです。裏で作業が動いています。/);
});

test('停止は起動中・動作中、再開は停止中・異常のときに出す', () => {
  for (const key of ['starting', 'idle', 'busy', 'waiting']) assert.equal(toggleAction(key), 'stop');
  for (const key of ['stopped', 'error']) assert.equal(toggleAction(key), 'resume');
});

test('折りたたみ中の件数は、0件のものを出さない', () => {
  assert.deepEqual(summaryCounts(['idle', 'stopped']), []);
  assert.deepEqual(summaryCounts(['waiting', 'idle', 'waiting', 'error']), [
    { kind: 'waiting', text: '入力待ち 2' }, { kind: 'error', text: '異常 1' },
  ]);
});

test('読み上げは前の状態があるときの入力待ち・異常への変化だけ', () => {
  assert.equal(announcement(undefined, 'waiting', '和田', ''), null);
  assert.equal(announcement('waiting', 'waiting', '和田', ''), null);
  assert.equal(announcement('busy', 'waiting', '和田', ''), '和田が入力待ちになりました');
  assert.equal(announcement('idle', 'error', '和田', '理由です。'), '和田が異常で止まりました。理由です。');
  // 停止の失敗は止まっていないので、「異常で止まりました」とは言わず、理由の文で伝える。
  const stopFailed = '停止できませんでした。自動でやり直しています。しばらく待っても直らないときは、アプリを起動し直してください。';
  assert.equal(announcement('idle', 'error', '和田', stopFailed, 'stop-failed'), `和田を${stopFailed}`);
  assert.equal(announcement('error', 'error', '和田', stopFailed, 'stop-failed', 'stop-failed'), null);
  // 表示キーが同じ error でも、理由が stop-failed 以外から stop-failed へ変わったら1回読み上げる。stop-failed のままなら読み上げない。
  assert.equal(announcement('error', 'error', '和田', stopFailed, 'stop-failed', 'launch-failed'), `和田を${stopFailed}`);
  assert.equal(announcement('error', 'error', '和田', stopFailed, 'stop-failed', ''), `和田を${stopFailed}`);
  assert.equal(announcement('error', 'error', '和田', stopFailed, 'stop-failed', 'stop-failed'), null);
  assert.equal(announcement('error', 'error', '和田', '別の理由です。', 'launch-failed', 'cli-missing'), null);
  assert.equal(announcement('error', 'error', '和田', '別の理由です。', 'launch-failed', 'stop-failed'), null);
  assert.equal(announcement(undefined, 'error', '和田', stopFailed, 'stop-failed', 'launch-failed'), null);
  assert.equal(announcement('waiting', 'idle', '和田', ''), null);
});

test('動いていない起動の理由ごとに短い説明を返し、動く起動は空', () => {
  assert.equal(inactiveNote('windows'), 'Windows では常駐エージェントを利用できません。');
  assert.equal(inactiveNote('plain'), 'この起動では、常駐エージェントの起動や停止はできません（--no-claude / --plain で起動中）。前回から動いているものは、この画面には出ませんが、そのまま動き続けます。');
  assert.match(inactiveNote('setup-shell'), /セットアップ用の起動では、常駐エージェントの起動や停止はできません。前回から動いているもの/);
  assert.equal(inactiveNote(null), '');
});

test('Windows・--no-claude / --plain・セットアップ用の起動では常駐処理が動かない', () => {
  assert.deepEqual(residentAvailability({ platform: 'darwin', plain: false, setupShell: false }), { supported: true, reason: null });
  assert.deepEqual(residentAvailability({ platform: 'win32', plain: false, setupShell: false }), { supported: false, reason: 'windows' });
  assert.deepEqual(residentAvailability({ platform: 'linux', plain: true, setupShell: false }), { supported: false, reason: 'plain' });
  assert.deepEqual(residentAvailability({ platform: 'darwin', plain: false, setupShell: true }), { supported: false, reason: 'setup-shell' });
});

test('復元が済んでいない常駐と、状態がまだ届いていない定義は、起動中として扱う', () => {
  const pane = { displayStatus: 'running', backgroundWorkRunning: true };
  assert.equal(isRestoring(null), true);
  assert.equal(isRestoring({ status: 'starting', restoring: true }), true);
  assert.equal(isRestoring({ status: 'running', restoring: false }), false);
  assert.equal(isRestoring({ status: 'running' }), false);
  // 復元前の状態が停止・異常・動作中を名乗っても、起動中。
  for (const status of ['running', 'stopped', 'error']) {
    assert.equal(statusKey({ status, restoring: true, liveConfirmed: true }, pane), 'starting');
  }
  assert.equal(statusKey(null, pane), 'starting');
  // 復元が済んだら実際のペインの状態で文が選ばれる（印が無くても処理中の文）。
  assert.equal(confirmKey({ status: 'running', restoring: false }, pane), 'busy');
  assert.equal(confirmKey({ status: 'running', restoring: true }, pane), 'starting');
});

test('A38: 所有権の復元に失敗している常駐は、状態と理由を出したまま、停止・再開の操作だけを受け付けない', () => {
  const failed = { status: 'error', reason: 'restore-failed', termId: '7', restoring: false, ownershipPending: true };
  assert.equal(isOperationBlocked(failed), true);
  assert.equal(statusKey(failed, null), 'error'); // 状態は異常のまま
  assert.equal(isOperationBlocked({ ...failed, ownershipPending: false }), false);
  assert.equal(isOperationBlocked({ status: 'running', restoring: true }), true);
  assert.equal(isOperationBlocked(undefined), true);
  // 実行記録が壊れた常駐（理由が record-corrupt）は、ランタイムの setStopped が必ず拒否する。ほかの理由の異常は押せる。
  assert.equal(isOperationBlocked({ status: 'error', reason: 'record-corrupt' }), true);
  assert.equal(isOperationBlocked({ status: 'error', reason: 'stop-failed' }), false);
  assert.equal(isOperationBlocked({ status: 'error', reason: 'launch-failed' }), false);
  assert.equal(isOperationBlocked({ status: 'running', restoring: false }), false);
});

// 追加・削除後の復帰を、接続状態と実際の子の順序を持つ小さな DOM で確かめる。
function focusFixture(withRoom) {
  const matches = (node, selector) => {
    if (selector.startsWith('.')) return node.className.split(' ').includes(selector.slice(1));
    if (selector.startsWith('#')) return node.id === selector.slice(1);
    if (selector === 'use') return node.tag === 'use';
    return selector.startsWith('button') && node.tag === 'button'
      && (!selector.includes('[hidden]') || !node.hidden)
      && (!selector.includes(':not(#resident-room-open)') || node.id !== 'resident-room-open');
  };
  const doc = { addEventListener() {}, removeEventListener() {}, getElementById(id) { return this.body.querySelector(`#${id}`); }, createElement(tag) {
    const node = { tag, className: '', dataset: {}, attrs: {}, children: [], hidden: false, textContent: '', listeners: {},
      get isConnected() { return this === doc.body || !!this.parentNode?.isConnected; },
      contains(target) { return this === target || this.children.some(child => child.contains(target)); },
      closest(selector) { return matches(this, selector) ? this : this.parentNode?.closest(selector); },
      append(...items) { for (const item of items) { item.remove(); item.parentNode = this; this.children.push(item); } },
      appendChild(item) { this.append(item); },
      prepend(item) { item.remove(); item.parentNode = this; this.children.unshift(item); },
      remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this); this.parentNode = null; },
      replaceChildren(...items) { for (const child of [...this.children]) child.remove(); this.append(...items); },
      querySelector(selector) { for (const child of this.children) { if (matches(child, selector)) return child; const found = child.querySelector(selector); if (found) return found; } return null; },
      setAttribute(key, value) { this.attrs[key] = value; }, getAttribute(key) { return this.attrs[key]; },
      hasAttribute(key) { return key in this.attrs; }, removeAttribute(key) { delete this.attrs[key]; },
      addEventListener(key, fn) { this.listeners[key] = fn; },
      focus() { doc.activeElement = this; },
    };
    node.classList = { contains: value => node.className.split(' ').includes(value), toggle() {} };
    return node;
  } };
  doc.createElementNS = (_namespace, tag) => doc.createElement(tag);
  doc.body = doc.createElement('body'); doc.activeElement = doc.body;
  let agents = [];
  const room = doc.createElement('button'); room.id = 'resident-room-open';
  const sidebar = require('../renderer/residentSidebar').createResidentSidebar({
    document: doc,
    ipc: { async invoke(channel) {
      if (channel === 'resident-agents:read') return { agents };
      if (channel === 'resident-agents:availability') return { supported: true };
      return [];
    } },
    getPane: () => null, getShownPaneId: () => null, openEditor() {},
    createHeader: (section, { controls }) => { const header = doc.createElement('header'); header.append(...controls); return { header }; },
    onRoomSync: ({ body }) => { if (withRoom) body.prepend(room); },
  });
  doc.body.append(sidebar.section);
  return { doc, sidebar, setAgents: value => { agents = value; } };
}

for (const withRoom of [true, false]) {
  test(`相談ルーム行${withRoom ? 'あり' : 'なし'}: 0件から追加して編集を閉じると先頭カードへ戻る`, async () => {
    const f = focusFixture(withRoom); await f.sidebar.load();
    f.sidebar.section.querySelector('.resident-agents-add').listeners.click();
    f.setAgents([{ id: 'a', name: '担当', role: '' }]);
    await f.sidebar.afterEditorClosed();
    assert.equal(f.doc.activeElement, f.sidebar.section.querySelector('.resident-card-main'));
  });
  test(`相談ルーム行${withRoom ? 'あり' : 'なし'}: 最後の定義を削除して編集を閉じると追加入口へ戻る`, async () => {
    const f = focusFixture(withRoom); f.setAgents([{ id: 'a', name: '担当', role: '' }]); await f.sidebar.load();
    f.sidebar.section.querySelector('.resident-agents-settings').listeners.click();
    f.setAgents([]); await f.sidebar.afterEditorClosed();
    assert.equal(f.doc.activeElement, f.sidebar.section.querySelector('.resident-agents-settings'));
  });
}

test('終了や接続を確かめられていない異常は「止まりました」と読まず、停止確認中のカードに補足を出す', () => {
  const { announcement, subtitle } = require('../renderer/residentSidebar');
  for (const reason of ['pane-unconfirmed', 'ticket-mismatch', 'holder-unreachable', 'restore-failed', 'duplicate-panes']) {
    assert.equal(announcement('idle', 'error', '和田', '理由です。', reason), '和田で異常が起きました。理由です。');
  }
  assert.deepEqual(subtitle('stopping', ''), { kind: 'starting', text: '停止できたか確認しています。' });
});

test('#840: 起動し直しの固定中は、異常でもカードの操作は停止', () => {
  const restartHold = { stage: 'slow', cause: 'definition' };
  assert.equal(toggleAction('error', { restartHold, stopped: false }), 'stop');
  assert.equal(toggleAction('error', { stopped: false }), 'resume');
  assert.equal(toggleAction('stopped', { restartHold, stopped: true }), 'resume');
  assert.equal(toggleAction('stopping', { stopped: true }), 'resume');
});

// 起動し直しの固定中の異常で、カードの停止を押してから確認を終えるまで（#840）。
async function heldErrorSidebar(t) {
  const { JSDOM } = require('jsdom');
  const { window } = new JSDOM('<body></body>');
  t.after(() => window.close());
  const agents = [{ id: 'one', engine: 'claude', model: '', name: 'R', role: '役', persona: '', knowledge: [] }];
  const state = extra => ({ id: 'one', name: 'R', status: 'error', reason: 'pane-unconfirmed', error: '理由', stopped: false, termId: '5', ...extra });
  const held = state({ restartHold: { stage: 'slow', cause: 'definition' } });
  const calls = [];
  const confirms = [];
  const sidebar = require('../renderer/residentSidebar').createResidentSidebar({
    document: window.document,
    ipc: { async invoke(channel) {
      if (channel === 'resident-agents:read') return { agents };
      if (channel === 'resident-agents:availability') return { supported: true };
      if (channel === 'resident-agents:states') return [held];
      calls.push(channel);
      return [state({ status: 'stopped', stopped: true, termId: null })];
    } },
    getPane: () => null, getShownPaneId: () => null, showPane() {}, hideShownPane() {}, openEditor() {},
    confirmStop: () => new Promise(resolve => confirms.push(resolve)),
    createHeader: (section, { controls }) => { const header = window.document.createElement('header'); header.append(...controls); return { header }; },
  });
  window.document.body.append(sidebar.section);
  await sidebar.load();
  const toggle = () => sidebar.section.querySelector('.resident-card-toggle');
  const status = () => sidebar.section.querySelector('.resident-card-status').textContent;
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  return { sidebar, state, calls, confirms, toggle, status, settle };
}

test('#840: 固定中の異常は、カードは「異常」のままボタンは「停止」で、確認すると stop を呼ぶ', async t => {
  const f = await heldErrorSidebar(t);
  assert.equal(f.status(), '- 異常 -');
  assert.equal(f.toggle().dataset.action, 'stop');
  assert.equal(f.toggle().getAttribute('aria-label'), 'Rを停止');
  f.toggle().click();
  await f.settle();
  assert.equal(f.confirms.length, 1);
  f.confirms[0](true);
  await f.settle();
  assert.deepEqual(f.calls, ['resident-agents:stop']);
});

test('#840: 固定の無い異常は「再開」のまま', async t => {
  const f = await heldErrorSidebar(t);
  await f.sidebar.applyChanged(f.state({}));
  assert.equal(f.toggle().dataset.action, 'resume');
});

test('#840: 停止の確認の間に固定が終わって失敗が確定したら、stop も resume も呼ばない', async t => {
  const f = await heldErrorSidebar(t);
  f.toggle().click();
  await f.settle();
  await f.sidebar.applyChanged(f.state({ restartFailed: { keptEngine: null } }));
  f.confirms[0](true);
  await f.settle();
  assert.deepEqual(f.calls, []);
});

test('#840: 固定中の異常では、相談ルームからの再開は何も呼ばない', async t => {
  const f = await heldErrorSidebar(t);
  await f.sidebar.resumeFromRoom('one');
  assert.deepEqual(f.calls, []);
});
