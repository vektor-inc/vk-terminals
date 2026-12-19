'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createPaneTextDelivery } = require('../utils/paneTextDelivery');

const screen = (text, id = 'a') => ({ engine: 'claude', status: 'idle', lastOutputTime: 0, bracketedPaste: true, cursorX: 2 + text.length, cursorY: 0, screenIdentifier: id, screenIdentifierGeneration: 1,
  lines: [{ text: `❯ ${text}` }, { text: '────' }, { text: '? for shortcuts' }] });
function harness({ echo = true, change = null } = {}) {
  const writes = [];
  const enters = [];
  let version = 0;
  let generation = 1;
  const pty = { write: data => { writes.push(data); version += 1; } };
  const deliver = createPaneTextDelivery({
    getPty: () => pty, getGeneration: () => generation, getWriteVersion: () => version, sleep: async () => {},
    requestScreen: async () => { if (change) change({ bump: () => { version += 1; }, nextGeneration: () => { generation += 1; } }); return echo ? screen('依頼', 'b') : screen('', 'a'); },
    guard: { isCurrent: (id, expected) => expected.agentGeneration === generation, writeEnter: request => { enters.push(request); return { ok: true }; } },
  });
  return { deliver, writes, enters };
}

test('入力欄に貼り付けた文が現れたら、画面の識別値を指定して Enter を送る', async () => {
  const h = harness();
  assert.equal(await h.deliver('1', '依頼', screen('')), true);
  assert.deepEqual(h.writes, ['\x1b[200~依頼\x1b[201~']);
  assert.equal(h.enters.length, 1);
  assert.equal(h.enters[0].expectedScreenIdentifier, 'b');
});

test('入力欄に文が現れない・途中で書き込みや画面の世代が変わったときは Enter を送らない', async () => {
  const none = harness({ echo: false });
  assert.equal(await none.deliver('1', '依頼', screen('')), false);
  assert.equal(none.enters.length, 0);
  const typed = harness({ change: control => control.bump() });
  assert.equal(await typed.deliver('1', '依頼', screen('')), false);
  assert.equal(typed.enters.length, 0);
  const restarted = harness({ change: control => control.nextGeneration() });
  assert.equal(await restarted.deliver('1', '依頼', screen('')), false);
  assert.equal(restarted.enters.length, 0);
});

test('検査の時点で画面が古い・空の文・別の世代なら、何も書き込まない', async () => {
  const h = harness();
  assert.equal(await h.deliver('1', '', screen('')), false);
  assert.equal(await h.deliver('1', '依頼', null), false);
  assert.equal(await h.deliver('1', '依頼', { ...screen(''), screenIdentifierGeneration: 2 }), false);
  assert.deepEqual(h.writes, []);
});
