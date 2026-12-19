'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createPaneTextDelivery } = require('../utils/paneTextDelivery');

const screen = (text, id = 'a', extra = {}) => ({ engine: 'claude', status: 'idle', lastOutputTime: 0, bracketedPaste: true, cursorX: 2 + text.length, cursorY: 0, screenIdentifier: id, screenIdentifierGeneration: 1,
  lines: [{ text: `❯ ${text}` }, { text: '────' }, { text: '? for shortcuts' }], ...extra });
// 画面の流れ: 貼り付け後の応答（echoes）を順に返し、Enter のあとは入力欄が空の画面を返す。
function harness({ echoes = [screen('依頼', 'b')], change = null, afterEnter = null, clearWorks = true, enterRejected = false } = {}) {
  const writes = [];
  const enters = [];
  let version = 0;
  let generation = 1;
  let step = 0;
  let cleared = false;
  const pty = { write: data => { writes.push(data); if (data === '\x15' && clearWorks) cleared = true; } };
  const deliver = createPaneTextDelivery({
    getPty: () => pty, getGeneration: () => generation, getWriteVersion: () => version, sleep: async () => {},
    requestScreen: async () => {
      if (change) change({ bump: () => { version += 1; }, nextGeneration: () => { generation += 1; } });
      if (cleared) return screen('', 'c');
      if (enters.length) return afterEnter ? afterEnter() : screen('', 'd');
      const value = echoes[Math.min(step, echoes.length - 1)];
      step += 1;
      return value;
    },
    guard: { isCurrent: (id, expected) => expected.agentGeneration === generation, capture: () => ({ screenIdentifier: 'a2' }), writeEnter: request => { if (enterRejected) return { ok: false, reason: 'screen-changed' }; enters.push(request); return { ok: true }; } },
  });
  return { deliver, writes, enters };
}

test('入力欄に貼り付けた本文が現れ、Enter のあと入力欄が空になったら、届いたとする', async () => {
  const h = harness();
  assert.equal(await h.deliver('1', '依頼', screen('')), 'delivered');
  assert.deepEqual(h.writes, ['\x1b[200~依頼\x1b[201~']);
  assert.equal(h.enters.length, 1);
  assert.equal(h.enters[0].expectedScreenIdentifier, 'b');
});

test('本文と違う文が入力欄にあるときは、Enter を送らない（別の文を確定しない）', async () => {
  const h = harness({ echoes: [screen('人が書いた別の文', 'b')] });
  assert.equal(await h.deliver('1', '依頼', screen('')), 'unconfirmed', '入力欄が貼り付けた本文と照合できないときは、何も消さず、確認できなかったものとして返す');
  assert.equal(h.enters.length, 0);
  assert.equal(h.writes.includes('\x15'), false, '利用者の文が混ざっているかもしれない欄に、Ctrl+U を書かない');
});

test('Enter を書けなかったとき（画面の取り直しなど）は、貼り付けた本文を照合できた場合だけ取り除く。照合できなければ確認できないものとして残す', async () => {
  const matched = harness({ enterRejected: true });
  assert.equal(await matched.deliver('1', '依頼', screen('')), 'not-sent');
  assert.ok(matched.writes.includes('\x15'), '照合できたので取り除く');
  const mixed = harness({ enterRejected: true, echoes: [screen('依頼', 'b'), screen('依頼と利用者の文', 'e')] });
  assert.equal(await mixed.deliver('1', '依頼', screen('')), 'unconfirmed', '利用者の文が混ざっていれば、取り除かず残す');
  assert.equal(mixed.writes.includes('\x15'), false);
  const stuck = harness({ enterRejected: true, clearWorks: false });
  assert.equal(await stuck.deliver('1', '依頼', screen('')), 'unconfirmed', '取り除けたと確かめられなければ、確認できないまま');
});

test('Enter のあと入力欄が空にならなければ、届いたか確認できない', async () => {
  const h = harness({ afterEnter: () => screen('依頼', 'e') });
  assert.equal(await h.deliver('1', '依頼', screen('')), 'unconfirmed');
  assert.equal(h.enters.length, 1);
});

test('貼り付けたあとに取りやめたときは、自動で入れた文だけを取り除く。取り除けたと確かめられなければ確認できないとする', async () => {
  let go = true;
  const cancelled = harness();
  const deliverCancel = async h => h.deliver('1', '依頼', screen(''), { shouldContinue: () => { const value = go; go = false; return value; } });
  assert.equal(await deliverCancel(cancelled), 'not-sent');
  assert.equal(cancelled.enters.length, 0, 'Enter は送らない');
  assert.ok(cancelled.writes.includes('\x15'), '自動で入れた文を取り除く');
  go = true;
  const stuck = harness({ clearWorks: false, echoes: [screen('依頼', 'b')] });
  assert.equal(await deliverCancel(stuck), 'unconfirmed');
});

test('途中で書き込みや画面の世代が変わったときは Enter を送らず、確認できないとして返す', async () => {
  const none = harness({ echoes: [screen('', 'a')] });
  assert.notEqual(await none.deliver('1', '依頼', screen('')), 'delivered');
  assert.equal(none.enters.length, 0);
  const typed = harness({ change: control => control.bump() });
  assert.equal(await typed.deliver('1', '依頼', screen('')), 'unconfirmed');
  assert.equal(typed.enters.length, 0);
  const restarted = harness({ change: control => control.nextGeneration() });
  assert.equal(await restarted.deliver('1', '依頼', screen('')), 'unconfirmed');
  assert.equal(restarted.enters.length, 0);
});

test('検査の時点で画面が古い・空の文・制御文字・別の世代・書きかけ・貼り付け不可なら、何も書き込まない', async () => {
  const h = harness();
  assert.equal(await h.deliver('1', '', screen('')), 'not-sent');
  assert.equal(await h.deliver('1', '依頼\x1b[31m', screen('')), 'not-sent');
  assert.equal(await h.deliver('1', '依頼', null), 'not-sent');
  assert.equal(await h.deliver('1', '依頼', { ...screen(''), screenIdentifierGeneration: 2 }), 'not-sent');
  assert.equal(await h.deliver('1', '依頼', screen('書きかけ')), 'not-sent');
  assert.equal(await h.deliver('1', '依頼', screen('', 'a', { bracketedPaste: false })), 'not-sent');
  assert.equal(await h.deliver('1', '依頼', screen(''), { shouldContinue: () => false }), 'not-sent');
  assert.deepEqual(h.writes, []);
});
