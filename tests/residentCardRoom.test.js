const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { create } = require('../renderer/residentRoomView');
const { createResidentSidebar } = require('../renderer/residentSidebar');
const pause = () => new Promise(resolve => setTimeout(resolve, 220));

test('#787 全状態のカードで相談を開き、ペインボタンの要素とフォーカスを維持する', async t => {
  const { window } = new JSDOM(); t.after(() => window.close());
  const { document } = window; const opened = [];
  const sidebar = createResidentSidebar({ document,
    ipc: { async invoke(channel) { return channel.endsWith(':read') ? { agents: [{ id: 'a', name: 'ハル' }] } : channel.endsWith(':availability') ? { supported: true } : []; } },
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
});

test('#787 新規下書き・停止表示・IME保留・案内の保存を確認する', async t => {
  const { window } = new JSDOM(); t.after(() => window.close());
  const { document } = window; const saved = new Map(), resumed = [];
  const make = () => create({ document, ipc: { on() {}, send() {}, async invoke(channel) { return channel === 'resident-room:list' ? { ok: true, threads: [] } : { ok: true, recipients: [] }; } }, storage: { getItem: k => saved.get(k), setItem: (k, v) => saved.set(k, v) }, onHide() {}, onOpen() {}, onResume: id => resumed.push(id), setInterval: () => 1, clearInterval() {} });
  const view = make(); document.body.append(view.element);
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
  const reopened = make(); reopened.syncSidebar({ body: document.createElement('div'), summary: document.createElement('div'), definitions: agents, availability: { supported: true }, states: new Map() }); reopened.setVisible(true); await pause();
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
  document.body.append(view.element); view.setVisible(true); await pause();
  view.openAgent({ id: 'a', name: 'ハル' }); await pause();
  const input = view.element.querySelector('textarea'); assert.equal(input.value, '@ハル ');
  view.openMessage({ threadId: 'thread' }); await pause();
  input.value = '既存の下書き'; input.dispatchEvent(new window.Event('input'));
  view.openAgent({ id: 'b', name: 'ナツ' }); await pause(); assert.equal(input.value, '@ナツ ');
  view.openMessage({ threadId: 'thread' }); await pause(); assert.equal(input.value, '既存の下書き');
  view.setVisible(false);
});
