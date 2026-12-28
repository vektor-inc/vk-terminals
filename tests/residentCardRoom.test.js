const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { create } = require('../renderer/residentRoomView');
const { createResidentSidebar } = require('../renderer/residentSidebar');
const pause = () => new Promise(resolve => setTimeout(resolve, 220));

test('#787 全状態のカードで相談を開き、ペインボタンの要素とフォーカスを維持する', async t => {
  const { window } = new JSDOM(); t.after(() => window.close());
  const { document } = window; const opened = []; let supported = true;
  const sidebar = createResidentSidebar({ document,
    ipc: { async invoke(channel) { return channel.endsWith(':read') ? { agents: [{ id: 'a', name: 'ハル' }] } : channel.endsWith(':availability') ? { supported } : []; } },
    getPane: id => id ? { paneId: 'p', displayStatus: 'waiting' } : null,
    getShownPaneId: () => null, openRoom: a => opened.push(a.id),
    createHeader: () => ({ header: document.createElement('header') }),
  });
  document.body.append(sidebar.section); await sidebar.load();
  const pane = document.querySelector('.resident-card-pane');
  for (const status of ['running', 'stopped', 'error']) {
    pane.focus(); sidebar.applyChanged({ id: 'a', status, termId: '1', liveConfirmed: true, error: 'ログイン切れ' });
    assert.equal(document.activeElement, pane);
    assert.equal(document.querySelector('.resident-card-pane'), pane);
    document.querySelector('.resident-card-main').click();
  }
  assert.deepEqual(opened, ['a', 'a', 'a']);
  assert.match(pane.textContent, /ペインを表示して確認/);
  sidebar.applyChanged({ id: 'a', status: 'error' });
  assert.equal(pane.getAttribute('aria-disabled'), 'true');
  assert.doesNotMatch(pane.textContent, /確認/);
  assert.match(pane.getAttribute('aria-label'), /まだありません/);
  pane.focus(); await sidebar.load(); assert.equal(document.activeElement, document.querySelector('.resident-card-pane'));
  supported = false; await sidebar.load();
  const main = document.querySelector('.resident-card-main'); assert.equal(main.getAttribute('aria-disabled'), 'true'); assert.doesNotMatch(main.title, /相談ルームで話す/);
  main.click(); assert.equal(opened.length, 3);
});

test('#787 新規下書き・停止表示・IME保留・案内の保存を確認する', async t => {
  const { window } = new JSDOM(); t.after(() => window.close());
  const { document } = window; const saved = new Map(), resumed = [];
  const make = () => create({ document, ipc: { on() {}, send() {}, async invoke(channel) { return channel === 'resident-room:list' ? { ok: true, threads: [] } : { ok: true, recipients: [] }; } }, storage: { getItem: k => saved.get(k), setItem: (k, v) => saved.set(k, v) }, onHide() {}, onOpen() {}, onResume: id => resumed.push(id), setInterval: () => 1, clearInterval() {} });
  const view = make(); view.element.getClientRects = () => [{}]; document.body.append(view.element);
  const agents = [{ id: 'a', name: 'ハル' }, { id: 'b', name: 'ナツ' }];
  const sync = states => view.syncSidebar({ body: document.createElement('div'), summary: document.createElement('div'), definitions: agents, availability: { supported: true }, states });
  sync(new Map([['a', { status: 'stopped' }]])); view.setVisible(true); await pause();
  view.openAgent(agents[0]); await pause();
  const input = view.element.querySelector('textarea');
  assert.equal(input.value, '@ハル '); assert.equal(document.activeElement, input);
  assert.match(view.element.querySelector('.resident-room-card-status').textContent, /停止中/);
  view.element.querySelector('.resident-room-card-status button').click(); assert.deepEqual(resumed, ['a']);
  view.openAgent(agents[1]); assert.equal(input.value, '@ナツ ');
  input.value = '@ナツ 相談中'; input.dispatchEvent(new window.Event('input'));
  view.openAgent(agents[0]); assert.equal(input.value, '@ナツ 相談中');
  const add = [...view.element.querySelectorAll('button')].find(b => b.textContent === '@ハル を宛先に加える');
  assert.equal(add.hidden, false); add.click(); assert.equal(input.value, '@ハル @ナツ 相談中');
  input.dispatchEvent(new window.Event('compositionstart')); view.openAgent(agents[1]);
  assert.equal(input.value, '@ハル @ナツ 相談中'); input.dispatchEvent(new window.Event('compositionend'));
  sync(new Map([['a', { status: 'running' }]])); assert.equal(view.element.querySelector('.resident-room-card-status').hidden, true);
  assert.equal(saved.get('resident-card-room-guide-v1'), 'seen');
  view.setVisible(false);
  const reopened = make(); reopened.element.getClientRects = () => [{}]; document.body.append(reopened.element); reopened.syncSidebar({ body: document.createElement('div'), summary: document.createElement('div'), definitions: agents, availability: { supported: true }, states: new Map() }); reopened.setVisible(true); await pause();
  const guides = reopened.element.querySelectorAll('.resident-room-guide');
  assert.equal(guides.length, 1); assert.equal(guides[0].hidden, true);
  reopened.setVisible(false);
});

test('#787 カードから開いても既存スレッドの下書きは保存し、新規の自動宛先を差し替える', async t => {
  const { window } = new JSDOM(); t.after(() => window.close());
  const { document } = window;
  const summary = { id: 'thread', title: '既存', messageCount: 0, participants: [{ id: 'a' }] };
  const view = create({ document, ipc: { on() {}, send() {}, async invoke(channel) {
    if (channel === 'resident-room:list') return { ok: true, threads: [summary] };
    if (channel === 'resident-room:read') return { ok: true, thread: { ...summary, messages: [], deliveries: [] } };
    return { ok: true, recipients: [] };
  } }, onOpen() {}, onHide() {}, setInterval: () => 1, clearInterval() {} });
  view.element.getClientRects = () => [{}]; document.body.append(view.element); view.setVisible(true); await pause();
  view.openAgent({ id: 'a', name: 'ハル' }); await pause();
  const input = view.element.querySelector('textarea'); assert.equal(input.value, '@ハル ');
  view.openMessage({ threadId: 'thread' }); await pause();
  input.value = '既存の下書き'; input.dispatchEvent(new window.Event('input'));
  view.openAgent({ id: 'b', name: 'ナツ' }); await pause(); assert.equal(input.value, '@ナツ ');
  view.openMessage({ threadId: 'thread' }); await pause(); assert.equal(input.value, '既存の下書き');
  view.setVisible(false);
});

test('#787 続きの表示・更新時のフォーカス・カード情報の解除・案内を確認', async t => {
  const { window } = new JSDOM(); t.after(() => window.close());
  const { document } = window; const saved = new Map();
  let threads = [{ id: 'one', title: '続き', updatedAt: 100, messageCount: 3, replyCount: 1, participants: [{ id: 'a' }] }];
  const view = create({ document, ipc: { on() {}, send() {}, async invoke(channel) {
    if (channel === 'resident-room:read') return { ok: true, thread: { ...threads[0], messages: [], deliveries: [] } };
    return channel === 'resident-room:list' ? { ok: true, threads } : { ok: true, recipients: [] };
  } }, storage: { getItem: k => saved.get(k), setItem: (k,v) => saved.set(k,v) }, onHide() {}, onOpen() {}, setInterval: () => 1, clearInterval() {} });
  view.element.getClientRects = () => [{}]; document.body.append(view.element); t.after(() => view.setVisible(false));
  const agents = [{ id: 'a', name: 'ハル' }, { id: 'b', name: 'ナツ' }];
  const sync = state => view.syncSidebar({ body: document.createElement('div'), summary: document.createElement('div'), definitions: agents, availability: { supported: true }, states: new Map([['a', state]]) });
  sync({ status: 'stopped' }); view.setVisible(true); await pause(); view.openAgent(agents[0]); await pause();
  const input = view.element.querySelector('textarea');
  const guide = view.element.querySelector('.resident-room-guide'); assert.equal(guide.hidden, false);
  guide.querySelector('button').click(); assert.equal(guide.hidden, true); assert.equal(document.activeElement, input);
  const recent = view.element.querySelector('.resident-room-recent'); assert.match(recent.textContent, /ハルとの続きを開く/);
  assert.match(recent.textContent, /3 件/); assert.match(recent.textContent, /要返事 1/); assert.equal(recent.querySelector('.needs-reply')?.dataset.threadId, 'one');
  const recentButton = recent.querySelector('button'); recentButton.focus();
  threads[0].internalOnly = '表示しない更新'; view.refresh(); await pause(); assert.equal(document.activeElement, recentButton);
  threads[0].messageCount = 4; view.refresh(); await pause();
  assert.equal(document.activeElement.dataset.threadId, 'one'); assert.match(document.activeElement.textContent, /4 件/);
  document.activeElement.click(); await pause(); assert.match(view.element.querySelector('h3').textContent, /続き/);
  view.openAgent(agents[0]); await pause();
  const resume = view.element.querySelector('.resident-room-card-status button'); resume.focus();
  sync({ status: 'running' }); assert.equal(document.activeElement, input);
  input.dispatchEvent(new window.Event('compositionstart')); view.openAgent(agents[1]); assert.equal(input.value, '@ハル ');
  input.dispatchEvent(new window.Event('compositionend')); await pause(); assert.equal(input.value, '@ナツ ');
  assert.equal(view.element.querySelector('.resident-room-recent'), null);
  view.openAgent(agents[0]); await pause();
  view.element.querySelector('.resident-room-new-thread').click(); await pause();
  assert.equal(view.element.querySelector('.resident-room-recent'), null); assert.equal(view.element.querySelector('.resident-room-card-status').hidden, true);
  view.setVisible(false); view.setVisible(true); await pause(); assert.equal(guide.hidden, true);
});

test('#787 再開の可否・実行中・失敗・ペイン操作と宛先追加の寿命', async t => {
  const { window } = new JSDOM(); t.after(() => window.close()); const { document } = window;
  const calls = [];
  const view = create({ document, ipc: { on() {}, send() {}, async invoke(channel) { return channel === 'resident-room:list' ? { ok: true, threads: [] } : { ok: true, recipients: [] }; } }, onHide() {}, onOpen() {}, onResume: id => calls.push(id), onShowPane: id => calls.push(`pane:${id}`), setInterval: () => 1, clearInterval() {} });
  view.element.getClientRects = () => [{}]; document.body.append(view.element); t.after(() => view.setVisible(false));
  const agents = [{ id: 'a', name: 'ハル' }, { id: 'b', name: 'ナツ' }];
  const sync = state => view.syncSidebar({ body: document.createElement('div'), summary: document.createElement('div'), definitions: agents, availability: { supported: true }, states: new Map([['a', state]]) });
  sync({ status: 'error', roomBlocked: true, roomPane: true, error: '破損' }); view.setVisible(true); await pause(); view.openAgent(agents[0]); await pause();
  const status = view.element.querySelector('.resident-room-card-status'); const resume = () => status.querySelector('[data-room-action=resume]');
  assert.equal(resume().getAttribute('aria-disabled'), 'true'); resume().click(); assert.deepEqual(calls, []);
  status.querySelector('[data-room-action=pane]').click(); assert.deepEqual(calls, ['pane:a']);
  // #787: 停止・再開の応答待ちは操作名を区別し、どちらも再開を受け付けない。
  for (const [operation, label] of [['stop', '停止しています…'], ['resume', '再開しています…']]) {
    sync({ status: 'stopped', roomOperation: operation });
    assert.match(status.textContent, /ハルは停止中/);
    assert.equal(resume().textContent, label);
    assert.equal(resume().getAttribute('aria-disabled'), 'true');
    resume().click(); assert.deepEqual(calls, ['pane:a']);
  }
  sync({ status: 'stopped' });
  assert.equal(resume().textContent, 'ハルを再開');
  assert.equal(resume().getAttribute('aria-disabled'), 'false');
  sync({ status: 'stopped', roomFailure: '再開失敗' }); assert.match(status.textContent, /再開失敗/); assert.equal(status.querySelectorAll('button').length, 1);
  resume().click(); assert.deepEqual(calls, ['pane:a', 'a']);
  const input = view.element.querySelector('textarea'); input.value = '@ハル 書きかけ'; input.dispatchEvent(new window.Event('input'));
  view.openAgent(agents[1]); await pause(); const group = view.element.querySelector('.resident-room-recipient'); assert.equal(group.hidden, false);
  input.value += ' @ナ'; input.dispatchEvent(new window.Event('input')); input.setSelectionRange(input.value.length, input.value.length); input.dispatchEvent(new window.Event('click'));
  view.element.querySelector('[role=option]').click(); assert.equal(group.hidden, true); assert.match(input.value, /@ナツ /);
  input.value = '@ナ'; input.dispatchEvent(new window.Event('input')); assert.equal(group.hidden, true);
});

// 仕様書の状態表を、4種類の新規下書きと全イベントの積で確かめる。
const draftKinds = ['empty', 'automatic', 'without', 'with'];
const transitions = ['other', 'same', 'new-list', 'new-band', 'existing', 'input', 'erase', 'candidate', 'recipient', 'success', 'failure', 'ime', 'reopen'];
for (const event of transitions) for (const kind of draftKinds) {
  test(`#787 状態表 ${event}/${kind}`, async t => {
    const { window } = new JSDOM(); const { document } = window;
    const agents = [{ id: 'a', name: 'ハル' }, { id: 'b', name: 'ナツ' }];
    const failPost = event === 'failure'; let posts = 0;
    const thread = { id: 'old', title: '既存', limitReached: true, maxRounds: 10, updatedAt: 1, messageCount: 0, participants: [{ id: 'b' }], messages: [], deliveries: [] };
    const view = create({ document, ipc: { on() {}, send() {}, async invoke(channel) {
      if (channel === 'resident-room:list') return { ok: true, threads: [thread] };
      if (channel === 'resident-room:read') return { ok: true, thread };
      if (channel === 'resident-room:post') { posts++; return failPost ? { ok: false, message: '失敗' } : { ok: true, thread: 'old', seq: 1 }; }
      return { ok: true, recipients: [] };
    } }, onHide() {}, onOpen() {}, setInterval: () => 1, clearInterval() {} });
    t.after(() => { view.setVisible(false); window.close(); });
    document.body.append(view.element);
    view.syncSidebar({ body: document.createElement('div'), summary: document.createElement('div'), definitions: agents, availability: { supported: true }, states: new Map(agents.map(a => [a.id, { status: 'error' }])) });
    view.setVisible(true); await pause();
    view.openAgent(agents[event === 'same' ? 1 : 0]);
    const input = view.element.querySelector('textarea');
    const edit = text => { input.value = text; input.dispatchEvent(new window.Event('input')); };
    const initial = kind === 'empty' ? '' : kind === 'automatic' ? input.value : kind === 'without' ? '相談中' : '@ナツ 相談中';
    if (kind !== 'automatic') edit(initial);
    if (['without', 'with'].includes(kind)) view.openAgent(agents[event === 'same' ? 1 : 0]);
    const group = view.element.querySelector('.resident-room-recipient');
    const status = view.element.querySelector('.resident-room-card-status');
    const newButton = () => view.element.querySelector('.resident-room-threads > button');
    let expected = initial, offered = kind === 'without' || (kind === 'with' && event !== 'same'), context = true;
    if (['other', 'same', 'existing', 'ime'].includes(event)) {
      if (event === 'existing') {
        view.openMessage({ threadId: 'old' }); await pause(); edit('既存の文');
      }
      if (event === 'ime') input.dispatchEvent(new window.Event('compositionstart'));
      view.openAgent(agents[1]);
      if (event === 'ime') {
        assert.equal(input.value, initial);
        input.dispatchEvent(new window.Event('compositionend')); await pause();
      }
      expected = ['empty', 'automatic'].includes(kind) ? '@ナツ ' : initial;
      offered = kind === 'without';
    } else if (event.startsWith('new-')) {
      if (event === 'new-band') {
        view.openMessage({ threadId: 'old' }); await pause();
        view.element.querySelector('.resident-room-band button').click();
      } else newButton().click();
      assert.equal(input.value, initial); assert.equal(status.hidden, true);
      view.openAgent(agents[1]);
      expected = ['empty', 'automatic'].includes(kind) ? '@ナツ ' : initial;
      offered = kind === 'without';
    } else if (event === 'input' || event === 'erase' || event === 'candidate' || event === 'recipient') {
      view.openAgent(agents[1]);
      if (event === 'input') { edit('手で書いた文'); expected = input.value; offered = kind === 'without'; }
      if (event === 'erase') { edit(''); expected = ''; offered = false; }
      if (event === 'candidate') {
        edit(initial + ' @ナ'); input.setSelectionRange(input.value.length, input.value.length); input.dispatchEvent(new window.Event('click'));
        view.element.querySelector('[role=option]').click(); expected = initial + ' @ナツ '; offered = false;
      }
      if (event === 'recipient') {
        offered = false;
        if (kind === 'without') group.querySelector('button').click();
        expected = kind === 'without' ? '@ナツ ' + initial : ['empty', 'automatic'].includes(kind) ? '@ナツ ' : initial;
      }
    } else if (event === 'success' || event === 'failure') {
      view.element.querySelector('.resident-room-send').click(); await pause();
      assert.equal(posts, kind === 'empty' ? 0 : 1);
      if (failPost && kind !== 'empty') assert.match(view.element.querySelector('.resident-room-error').textContent, /失敗/);
      if (event === 'success' && kind !== 'empty') {
        newButton().click(); expected = ''; context = false;
        assert.equal(input.value, ''); assert.equal(status.hidden, true);
        // 同じ文字列を手で書き直しても、自動宛先とは扱わない。
        edit(initial); view.openAgent(agents[1]); expected = initial; context = true; offered = kind !== 'with';
      }
    } else {
      view.setVisible(false); view.setVisible(true); await pause();
    }
    assert.equal(input.value, expected); assert.equal(group.hidden, !offered);
    assert.equal(status.hidden, !context);
    if (context) {
      const targetNatsu = !['success', 'failure', 'reopen'].includes(event) || (event === 'success' && kind !== 'empty');
      assert.match(status.textContent, targetNatsu ? /ナツ.*異常/ : /ハル.*異常/);
    }
    // 新規下書きの操作で、既存スレッドの下書きを変えていない。
    if (event === 'existing') { view.openMessage({ threadId: 'old' }); await pause(); assert.equal(input.value, '既存の文'); }
  });
}

test('#787 状態欄は確認を先に並べ、更新後も同じ操作にフォーカスを戻す', async t => {
  const { window } = new JSDOM(); const { document } = window;
  const calls = [], agent = { id: 'a', name: 'ハル' };
  const view = create({ document, ipc: { on() {}, send() {}, async invoke() { return { ok: true, threads: [] }; } }, onHide() {}, onOpen() {}, onResume: id => calls.push(id), onShowPane: id => calls.push(`pane:${id}`), setInterval: () => 1, clearInterval() {} });
  t.after(() => { view.setVisible(false); window.close(); }); document.body.append(view.element);
  const sync = state => view.syncSidebar({ body: document.createElement('div'), summary: document.createElement('div'), definitions: [agent], availability: { supported: true }, states: new Map([['a', state]]) });
  const state = { status: 'error', roomPane: true };
  sync(state); view.setVisible(true); await pause(); view.openAgent(agent);
  const status = view.element.querySelector('.resident-room-card-status');
  const controls = status.querySelector('.resident-room-actions'); assert.ok(controls);
  // レイアウト計算はE2Eに委ね、折り返した段の幅を揃える伸縮条件を確かめる。
  const style = document.createElement('style'); style.textContent = require('node:fs').readFileSync(require.resolve('../renderer/residentRoom.css'), 'utf8'); document.head.append(style);
  const groupStyle = window.getComputedStyle(controls);
  assert.equal(groupStyle.display, 'flex'); assert.equal(groupStyle.flexWrap, 'wrap');
  assert.equal(groupStyle.width, 'max-content'); assert.equal(groupStyle.maxWidth, '100%');
  assert.notEqual(groupStyle.alignSelf, 'stretch');
  const buttonStyles = [...controls.children].map(n => window.getComputedStyle(n));
  for (const computed of buttonStyles) { assert.ok(Number(computed.flexGrow) > 0); assert.equal(computed.flexBasis, 'auto'); assert.equal(computed.minWidth, '0'); assert.equal(computed.whiteSpace, 'normal'); assert.equal(computed.overflowWrap, 'anywhere'); assert.equal(computed.maxWidth, '100%'); }

  assert.deepEqual([...controls.children].map(n => n.dataset.roomAction), ['pane', 'resume']);
  controls.children[0].click(); controls.children[1].click(); assert.deepEqual(calls, ['pane:a', 'a']);
  for (const action of ['resume', 'pane']) {
    status.querySelector(`[data-room-action=${action}]`).focus();
    sync({ ...state, roomFailure: action });
    assert.equal(document.activeElement.dataset.roomAction, action);
    assert.equal(status.lastChild.textContent, action); assert.equal(status.lastChild.previousSibling.className, 'resident-room-actions');
  }
  sync({ status: 'stopped' }); assert.equal(document.activeElement, view.element.querySelector('textarea'));
});

for (const scenario of ['宛先を消して書き始める', '宛先を打ち直す', '全部消して書き直す']) {
  test(`#787 案内はカード操作の結果としてだけ表示する: ${scenario}`, async t => {
    const { window } = new JSDOM(); const { document } = window;
    const agents = [{ id: 'a', name: 'ハル' }];
    const thread = { id: 'old', title: '既存', updatedAt: 1, messageCount: 0, messages: [], deliveries: [] };
    const view = create({ document, ipc: { on() {}, send() {}, async invoke(channel) {
      if (channel === 'resident-room:list') return { ok: true, threads: [thread] };
      if (channel === 'resident-room:read') return { ok: true, thread };
      if (channel === 'resident-room:post') return { ok: false, message: '失敗' };
      return { ok: true, recipients: [] };
    } }, onHide() {}, onOpen() {}, setInterval: () => 1, clearInterval() {} });
    t.after(() => { view.setVisible(false); window.close(); }); document.body.append(view.element);
    view.syncSidebar({ body: document.createElement('div'), summary: document.createElement('div'), definitions: agents, availability: { supported: true }, states: new Map() });
    view.setVisible(true); await pause(); view.openAgent(agents[0]);
    const input = view.element.querySelector('textarea'), group = view.element.querySelector('.resident-room-recipient');
    const edit = value => { input.value = value; input.dispatchEvent(new window.Event('input')); };
    assert.equal(input.value, '@ハル '); assert.equal(group.hidden, true);
    if (scenario === '宛先を消して書き始める') {
      edit('相談を書き始める'); assert.equal(group.hidden, true);
      edit('相談を書き足す'); assert.equal(group.hidden, true);
    } else if (scenario === '宛先を打ち直す') {
      for (const value of ['@ハ', '@ハル', '@ハル 相談', '@ハ']) {
        edit(value); assert.equal(group.hidden, true, value);
      }
    } else {
      edit('相談中'); view.openAgent(agents[0]); assert.equal(group.hidden, false);
      edit('相談中、追記'); assert.equal(group.hidden, false);
      view.setVisible(false); view.setVisible(true); await pause(); assert.equal(group.hidden, false);
      // スレッドの往復・送信失敗・開閉では、表示中の案内を保つ。
      view.openMessage({ threadId: 'old' }); await pause(); assert.equal(group.hidden, true);
      view.openMessage({ threadId: null }); await pause(); assert.equal(group.hidden, false);
      view.element.querySelector('.resident-room-send').click(); await pause();
      assert.equal(group.hidden, false);
      edit(''); assert.equal(group.hidden, true);
      edit('もう一度相談を書く'); assert.equal(group.hidden, true);
    }
    view.openMessage({ threadId: 'old' }); await pause();
    view.openMessage({ threadId: null }); await pause(); assert.equal(group.hidden, true);
    view.setVisible(false); view.setVisible(true); await pause(); assert.equal(group.hidden, true);
    // 次のカード操作でだけ、案内を再び開始できる。
    edit('相談中'); view.openAgent(agents[0]); assert.equal(group.hidden, false);
    group.querySelector('button').click(); assert.equal(group.hidden, true); assert.equal(input.value, '@ハル 相談中');
    edit('宛先を削除した文'); assert.equal(group.hidden, true);
  });
}

// #787 改名・削除・読み取り失敗でも、案内と追加する宛先を同じ定義に揃える。
for (const change of ['rename', 'delete', 'empty']) {
  test(`#787 定義変更 ${change} 後の宛先追加は一度で案内を終了する`, async t => {
    const { window } = new JSDOM(); const { document } = window;
    const original = { id: 'a', name: 'ナツ' }, other = { id: 'b', name: 'ハル' };
    const thread = { id: 'recent', title: '相談', updatedAt: 100, messageCount: 1, replyCount: 0, participants: [{ id: 'a' }], messages: [], deliveries: [] };
    const view = create({ document, ipc: { on() {}, send() {}, async invoke(channel) {
      if (channel === 'resident-room:read') return { ok: true, thread };
      return channel === 'resident-room:list' ? { ok: true, threads: [thread] } : { ok: true, recipients: [] };
    } }, onHide() {}, onOpen() {}, setInterval: () => 1, clearInterval() {} });
    t.after(() => { view.setVisible(false); window.close(); }); document.body.append(view.element);
    const sync = definitions => view.syncSidebar({ body: document.createElement('div'), summary: document.createElement('div'), definitions, availability: { supported: true }, states: new Map([['a', { status: 'stopped' }]]) });
    sync([original, other]); view.setVisible(true); await pause(); view.openAgent(original); await pause();
    const input = view.element.querySelector('textarea'), group = view.element.querySelector('.resident-room-recipient');
    input.value = '相談'; input.dispatchEvent(new window.Event('input')); view.openAgent(original);
    assert.equal(group.hidden, false);
    const latest = { ...original, name: 'フユ' };
    sync(change === 'rename' ? [latest, other] : change === 'delete' ? [other] : []); await pause();
    const name = change === 'rename' ? 'フユ' : 'ナツ';
    assert.equal(group.querySelector('button').textContent, `@${name} を宛先に加える`);
    assert.match(group.textContent, new RegExp(`宛先に ${name} は入っていません`));
    assert.match(view.element.querySelector('.resident-room-card-status').textContent, new RegExp(`${name}は停止中`));
    const heading = view.element.querySelector('.resident-room-recent h4');
    assert.equal(heading.textContent, `${name}との続きを開く`);
    assert.equal(heading.querySelector('.resident-room-nowrap').textContent, 'との続きを開く');
    const add = group.querySelector('button'); add.click();
    assert.equal(group.hidden, true); assert.equal(input.value, `@${name} 相談`);
    // 操作が隠れるため二度押しできず、宛先も一つだけになる。
    assert.equal(add.hidden, true);
    assert.equal(input.value.split(`@${name}`).length - 1, 1);
    input.value = '続ける相談'; input.dispatchEvent(new window.Event('input')); assert.equal(group.hidden, true);
  });
}

test('#787 改名前の自動宛先だけの下書きは次のカード操作で新しい名前に替わる', async t => {
  const { window } = new JSDOM(); const { document } = window;
  const view = create({ document, ipc: { on() {}, send() {}, async invoke(channel) {
    return channel === 'resident-room:list' ? { ok: true, threads: [] } : { ok: true, recipients: [] };
  } }, onHide() {}, onOpen() {}, setInterval: () => 1, clearInterval() {} });
  t.after(() => { view.setVisible(false); window.close(); }); document.body.append(view.element);
  const sync = agent => view.syncSidebar({ body: document.createElement('div'), summary: document.createElement('div'), definitions: [agent], availability: { supported: true }, states: new Map() });
  const old = { id: 'a', name: 'ナツ' }, renamed = { id: 'a', name: 'フユ' };
  sync(old); view.setVisible(true); await pause(); view.openAgent(old);
  const input = view.element.querySelector('textarea'); assert.equal(input.value, '@ナツ ');
  sync(renamed); await pause(); assert.equal(input.value, '@ナツ ');
  view.openAgent(renamed); assert.equal(input.value, '@フユ ');
  assert.equal(view.element.querySelector('.resident-room-recipient').hidden, true);
});

for (const outcome of ['cancel', 'read-failure']) test(`#813 宛先の案内後に画像がなくなっても宛先を追加する ${outcome}`, async t => {
  const { window } = new JSDOM(); const { document } = window;
  let rejectRead;
  const view = create({ document, ipc: { on() {}, send() {}, async invoke(channel) {
    if (channel === 'resident-room:list') return { ok: true, threads: [] };
    if (channel === 'resident-room:attachment-import') return { ok: true, attachment: { id: 'image-a', name: 'screen.png', thumbnail: 'data:image/png;base64,AA==' } };
    return { ok: true, recipients: [] };
  } }, onOpen() {}, onHide() {}, setInterval: () => 1, clearInterval() {} });
  t.after(() => { view.setVisible(false); window.close(); }); document.body.append(view.element);
  const agents = [{ id: 'a', name: 'ハル' }, { id: 'b', name: 'ナツ' }];
  view.syncSidebar({ body: document.createElement('div'), summary: document.createElement('div'), definitions: agents, availability: { supported: true }, states: new Map() });
  view.setVisible(true); await pause(); view.openAgent(agents[0]); await pause();
  const input = view.element.querySelector('textarea'), group = view.element.querySelector('.resident-room-recipient');
  assert.equal(input.value, '@ハル ');
  // 添付済み、または読み込み待ちの状態で別のカードを選ぶ。
  const event = new window.Event('paste', { cancelable: true });
  event.clipboardData = { getData: () => '', files: [{ name: 'screen.png', size: 10, arrayBuffer: () => outcome === 'read-failure' ? new Promise((resolve, reject) => { rejectRead = reject; }) : Promise.resolve(new ArrayBuffer(10)) }] };
  input.dispatchEvent(event); await pause();
  view.openAgent(agents[1]); await pause();
  assert.equal(input.value, '@ハル '); assert.equal(group.hidden, false);
  assert.equal(group.querySelector('button').textContent, '@ナツ を宛先に加える');
  if (outcome === 'cancel') {
    assert.equal(view.element.querySelectorAll('.resident-room-draft-image').length, 1);
    view.element.querySelector('.resident-room-image-remove').click();
  } else {
    assert.match(view.element.querySelector('[role=status].resident-room-hint').textContent, /画像を読み込んでいます/);
    rejectRead(new Error('read failed'));
  }
  await pause();
  // 画像がなくなっても表示中の操作は有効で、元の宛先を残して追加する。
  assert.equal(view.element.querySelectorAll('.resident-room-draft-image').length, 0);
  if (outcome === 'read-failure') assert.match(view.element.querySelector('form > [role=alert].resident-room-error').textContent, /読み込めませんでした/);
  assert.equal(input.value, '@ハル '); assert.equal(group.hidden, false);
  group.querySelector('button').click();
  assert.equal(input.value, '@ナツ @ハル '); assert.equal(group.hidden, true);
  group.querySelector('button').click(); assert.equal(input.value, '@ナツ @ハル ');
});

for (const mode of ['automatic', 'image-only', 'loading']) test(`#813/#787 カード切替で画像の下書きと宛先を守り、送信後に消す ${mode}`, async t => {
  const { window } = new JSDOM(); t.after(() => window.close());
  const { document } = window; const posts = []; let finish;
  const image = { id: 'image-a', name: 'screen.png', thumbnail: 'data:image/png;base64,AA==' };
  const view = create({ document, ipc: { on() {}, send() {}, async invoke(channel, payload) {
    if (channel === 'resident-room:list') return { ok: true, threads: [{ id: 'other', title: '別スレッド', updatedAt: 1, messageCount: 0 }] };
    if (channel === 'resident-room:attachment-import') return { ok: true, attachment: image };
    if (channel === 'resident-room:post') { posts.push(payload); return { ok: true, thread: 'sent', seq: 1 }; }
    if (channel === 'resident-room:read') return { ok: true, thread: { id: payload, title: payload, messages: [], deliveries: [] } };
    return { ok: true, recipients: [] };
  } }, onOpen() {}, onHide() {}, setInterval: () => 1, clearInterval() {} });
  document.body.append(view.element); t.after(() => view.setVisible(false));
  const agents = [{ id: 'a', name: 'ハル' }, { id: 'b', name: 'ナツ' }];
  view.syncSidebar({ body: document.createElement('div'), summary: document.createElement('div'), definitions: agents, availability: { supported: true }, states: new Map() });
  view.setVisible(true); await pause(); view.openAgent(agents[0]); await pause();
  const input = view.element.querySelector('textarea');
  if (mode === 'image-only') { input.value = ''; input.dispatchEvent(new window.Event('input')); }
  // 添付部品が実際の入力フォームに残り、入力欄へドロップ案内を重ねられる。
  const form = view.element.querySelector('form');
  assert.ok(form.querySelector('input[type=file]'));
  assert.ok(form.querySelector('.resident-room-compose-field .resident-room-drop-hint'));
  const event = new window.Event('paste', { cancelable: true });
  event.clipboardData = { getData: () => '', files: [{ name: 'screen.png', size: 10, arrayBuffer: () => mode === 'loading' ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(new ArrayBuffer(10)) }] };
  input.dispatchEvent(event); await pause();
  view.openAgent(agents[1]); await pause();
  assert.equal(input.value, mode === 'image-only' ? '' : '@ハル ');
  assert.equal(form.querySelector('.resident-room-recipient').hidden, false);
  if (finish) { finish(new ArrayBuffer(10)); await pause(); }
  assert.equal(form.querySelectorAll('.resident-room-draft-image').length, 1);
  // 別スレッドには持ち込まず、新規へ戻ると同じ画像を復元する。
  view.openMessage({ threadId: 'other' }); await pause();
  assert.equal(form.querySelectorAll('.resident-room-draft-image').length, 0);
  view.openAgent(agents[1]); await pause();
  assert.equal(form.querySelectorAll('.resident-room-draft-image').length, 1);
  form.querySelector('.resident-room-recipient button').click();
  assert.match(input.value, /^@ナツ /);
  [...form.querySelectorAll('button')].find(n => n.textContent === '送信').click(); await pause();
  assert.deepEqual(posts[0].attachmentIds, ['image-a']); assert.match(posts[0].text, /^@ナツ /);
  view.openAgent(agents[0]); await pause();
  assert.equal(input.value, '@ハル '); assert.equal(form.querySelectorAll('.resident-room-draft-image').length, 0);
});

test('カードは、停止や接続を確かめられていない異常を「止まって」と伝えない', async t => {
  const { window } = new JSDOM(); t.after(() => window.close());
  const { document } = window;
  const view = create({ document, ipc: { on() {}, send() {}, async invoke(channel) { return channel === 'resident-room:list' ? { ok: true, threads: [] } : { ok: true, recipients: [] }; } }, storage: { getItem() {}, setItem() {} }, onHide() {}, onOpen() {}, onResume() {}, setInterval: () => 1, clearInterval() {} });
  view.element.getClientRects = () => [{}]; document.body.append(view.element);
  const agents = [{ id: 'a', name: 'ハル' }];
  const sync = state => view.syncSidebar({ body: document.createElement('div'), summary: document.createElement('div'), definitions: agents, availability: { supported: true }, states: new Map([['a', state]]) });
  sync({ status: 'error', reason: 'stop-failed', stopped: true, error: '停止できませんでした。' });
  view.setVisible(true); await pause(); view.openAgent(agents[0]); await pause();
  const text = () => view.element.querySelector('.resident-room-card-status p').textContent;
  for (const reason of ['stop-failed', 'pane-unconfirmed', 'ticket-mismatch', 'holder-unreachable', 'restore-failed', 'duplicate-panes']) {
    sync({ status: 'error', reason, error: '理由の文。' });
    assert.equal(text(), 'ハル: 理由の文。');
  }
  sync({ status: 'error', reason: 'cli-exited', error: '理由の文。' });
  assert.equal(text(), 'ハルは異常で止まっています。理由の文。');
  sync({ status: 'stopping', stopped: true });
  assert.equal(text(), 'ハルは停止できたか確認しています。終わるまで待つか、再開してから送ってください。');
  view.setVisible(false);
});
