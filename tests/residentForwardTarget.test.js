'use strict';
// 預かった打鍵を戻す先の控えと照合（要点の依頼と相談ルームの配達が共用する）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { createForwardTargets } = require('../utils/residentForwardTarget');

function world() {
  const state = { owner: { residentId: 'one', ownerToken: 'T1', termId: '4' }, pty: { id: 'pty-a' }, generation: 2, throwOwner: false, cli: { pid: 10, lstart: 'x' }, cliAlive: true };
  const targets = createForwardTargets({
    identifyCli: () => (state.cli ? { ...state.cli } : null),
    confirmCli: ({ residentId, ownerToken, identity }) => {
      if (state.throwOwner) throw new Error('adapter');
      const owned = state.owner && residentId === state.owner.residentId && ownerToken === state.owner.ownerToken;
      return owned && state.cliAlive && state.cli && identity.pid === state.cli.pid ? state.owner.termId : null;
    },
    getPty: id => (id === '4' ? state.pty : undefined),
    getGeneration: id => (id === '4' ? state.generation : undefined),
  });
  return { state, targets, captured: () => targets.capture({ residentId: 'one', token: 'T1', termId: 4 }) };
}

test('入力先の照合: 持ち主・端末・世代・CLI の生存が控えと同じときだけ、戻してよい', () => {
  const w = world();
  assert.equal(w.targets.verify(w.captured()), true);
});

test('入力先の照合: CLI が終了した（持ち主の記録が無くなった）・別の持ち主に替わった・手放した場合は戻さない', () => {
  for (const change of [s => { s.owner = null; }, s => { s.owner = { ...s.owner, ownerToken: 'T2' }; }, s => { s.owner = { ...s.owner, residentId: 'two' }; }, s => { s.owner = { ...s.owner, termId: '5' }; }, s => { s.throwOwner = true; }, s => { s.cliAlive = false; }, s => { s.cli = { pid: 11, lstart: 'y' }; }]) {
    const w = world();
    const target = w.captured();
    change(w.state);
    assert.equal(w.targets.verify(target), false);
  }
});

test('入力先の照合: 同じペイン番号でも、端末が別のもの（作り直し）・CLI の世代が違う場合は戻さない。端末が無ければ戻さない', () => {
  for (const change of [s => { s.pty = { id: 'pty-b' }; }, s => { s.generation = 3; }, s => { s.pty = undefined; }]) {
    const w = world();
    const target = w.captured();
    change(w.state);
    assert.equal(w.targets.verify(target), false);
  }
  const w = world();
  w.state.pty = undefined;
  assert.equal(w.targets.verify(w.captured()), false, '控えるときに端末が無ければ、確かめられない');
});

test('入力先の照合: 預かり始めるときに CLI を識別できなければ（結果ファイルが読めない・終了済みなど）、戻さない', () => {
  const w = world();
  w.state.cli = null;
  assert.equal(w.targets.verify(w.captured()), false);
});

test('入力先の照合: 控えが無い・形が違う場合は戻さない', () => {
  const w = world();
  for (const target of [undefined, null, {}, { residentId: 'one' }, { ...w.captured(), ownerToken: undefined }]) assert.equal(w.targets.verify(target), false);
});
