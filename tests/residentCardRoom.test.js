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
  assert.equal([...reopened.element.querySelectorAll('.resident-room-band')].every(n => n.hidden), true);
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
  [...view.element.querySelectorAll('button')].find(n => n.textContent === '新しいスレッドを始める').click(); await pause();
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
  const status = view.element.querySelector('.resident-room-card-status'); const resume = () => status.querySelector('button');
  assert.equal(resume().getAttribute('aria-disabled'), 'true'); resume().click(); assert.deepEqual(calls, []);
  status.querySelectorAll('button')[1].click(); assert.deepEqual(calls, ['pane:a']);
  sync({ status: 'stopped', roomOperation: 'resume' }); assert.equal(resume().textContent, '再開しています…');
  sync({ status: 'stopped', roomFailure: '再開失敗' }); assert.match(status.textContent, /再開失敗/); assert.equal(status.querySelectorAll('button').length, 1);
  resume().click(); assert.deepEqual(calls, ['pane:a', 'a']);
  const input = view.element.querySelector('textarea'); input.value = '@ハル 書きかけ'; input.dispatchEvent(new window.Event('input'));
  view.openAgent(agents[1]); await pause(); const group = view.element.querySelector('.resident-room-recipient'); assert.equal(group.hidden, false);
  input.value += ' @ナ'; input.dispatchEvent(new window.Event('input')); input.setSelectionRange(input.value.length, input.value.length); input.dispatchEvent(new window.Event('click'));
  view.element.querySelector('[role=option]').click(); assert.equal(group.hidden, true); assert.match(input.value, /@ナツ /);
  input.value = '@ナ'; input.dispatchEvent(new window.Event('input')); assert.equal(group.hidden, true);
});
