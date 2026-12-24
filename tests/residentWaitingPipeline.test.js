'use strict';
// #784: 実際の renderer の更新処理まで通し、文字のない出力で質問待ちを失わない。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const waitingState = require('../renderer/waitingState');
const { stripAnsiForDisplay } = require('../utils/stripAnsi');

function pipeline(screen) {
  const source = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
  const start = source.indexOf('function checkWaiting(');
  const end = source.indexOf('// 静止ゲート（issue vektor-inc/vk-orchestrator#212）', start);
  let live = screen.split('\n');
  const pane = { engine: 'codex', waiting: false, structuralWaiting: false, waitingLines: screen,
    recentLines: '', recentScreen: { reset() {} }, lastOutputTime: 9999,
    term: { rows: live.length, buffer: { active: { get length() { return live.length; }, baseY: 0,
      getLine: i => ({ translateToString: () => live[i] }) } } } };
  const updates = [];
  let now = 10000;
  const context = { ...waitingState, stripAnsiForDisplay, terminals: { pane }, Date: { now: () => now },
    waitingExcludeCwdPatterns: [], isPaneDisplayWaiting: t => t.waiting && t.structuralWaiting,
    recomputeStatus: () => updates.push(pane.waiting), shouldBeepForPaneWaiting: () => false,
    scheduleWaitingCheck() {} };
  vm.createContext(context);
  vm.runInContext(source.slice(start, end), context);
  return { pane, context, updates, setNow: value => { now = value; }, setLive: screen => { live = screen.split('\n'); } };
}

test('質問の実画面を判定・管理ペイン判定・状態更新へ渡し、回答後に待ちを解く', () => {
  const { screen } = require('./fixtures/pane-send/codex-question-live.json');
  const { pane, context, updates, setLive } = pipeline(screen);
  context.checkWaiting('pane');
  assert.equal(pane.waiting, true);
  assert.equal(pane.structuralWaiting, true);
  // 次の非静止評価にも、文字を伴わない出力だけが届く。
  context.checkWaiting('pane');
  assert.equal(pane.waiting, true);
  pane.recentLines = '• Tea selected.\n› Ask Codex to do anything';
  setLive(pane.recentLines);
  context.checkWaiting('pane');
  assert.equal(pane.waiting, false);
  assert.equal(pane.structuralWaiting, false);
  assert.deepEqual(updates, [true, false]);
});

// 管理ペインと作業ペインで同じ画面表を通し、解除後の相談配達を妨げない。
for (const { name, screen, accept } of require('./fixtures/codexQuestionScreens')) {
  test(`renderer の非静止評価: ${name}`, () => {
    const { pane, context } = pipeline(screen);
    // 新しい質問の検出と、既存の待機状態の保持・解除を両方確認する。
    if (accept) {
      context.checkWaiting('pane');
      assert.equal(pane.waiting, true);
      assert.equal(pane.structuralWaiting, true);
    } else {
      pane.waiting = true;
      pane.structuralWaiting = true;
    }
    for (let i = 0; i < 3; i++) {
      context.checkWaiting('pane');
      assert.equal(pane.waiting, accept);
      assert.equal(pane.structuralWaiting, accept);
    }
  });
}

// A9: 質問固有の根拠を記録し、常設案内だけが残っても静止評価で消灯する。
for (const { name, screen } of require('./fixtures/codexQuestionScreens').filter(row => row.accept)) {
  test(`質問が消えて静止したら解除する: ${name}`, () => {
    const { pane, context, setLive, setNow } = pipeline(screen);
    pane.lastOutputTime = 0;
    context.checkWaiting('pane');
    assert.equal(pane.waiting, true);
    // 処理終了と同時に通常入力欄へ戻り、以後は文字出力も利用者入力もない。
    const inputStart = screen.includes('⇧← to answer') ? screen.split('\n').findLastIndex(line => /^[ \t]*[›!»]/.test(line)) : -1;
    const finished = inputStart >= 0 ? screen.split('\n').slice(inputStart).join('\n') : '› Ask Codex to do anything\n  GPT-6.3-Astra medium · ~/work\n  ← for agents · ? for shortcuts';
    pane.waitingLines = finished;
    pane.lastOutputTime = 10000;
    setLive(finished);
    setNow(12000);
    context.checkWaiting('pane');
    assert.equal(pane.waiting, false);
    assert.equal(pane.structuralWaiting, false);
    setNow(72000);
    context.checkWaiting('pane');
    assert.equal(pane.waiting, false);
    assert.equal(pane.waitingOnsetMatch, null);
  });
}

// #784: 4入口 × 3位置。古い案内を80行の履歴に残して評価する。
const queued = '? 1 question\n⇧← to answer';
const normalInput = '› Ask Codex to do anything\n  GPT-6.3 medium · ~/work';
const positions = [
  { name: '現在の末尾', screen: queued + '\n' + normalInput, accept: true },
  { name: '返答前の履歴', screen: queued + '\n• Finished processing.\n' + normalInput, accept: false },
  { name: '本文のコード引用', screen: 'Example:\n```text\n' + queued + '\n```\n' + normalInput, accept: false },
];
for (const { name, screen, accept } of positions) {
  test(`折りたたみ案内の入口と位置: ${name}`, () => {
    // 基準の画面判定と公開の2入口の結果を照合する。
    assert.equal((waitingState.selectWaitingBuffer({ liveScreen: screen }) === screen), accept);
    assert.equal(waitingState.findWaitingMatch(screen) !== null, accept);
    assert.equal(waitingState.findManagedStructuralWaitingMatch(screen) !== null, accept);
    for (const quiescent of [true, false]) {
      const { pane, context, setNow, setLive } = pipeline(positions[0].screen);
      context.checkWaiting('pane');
      assert.equal(pane.waiting, true);
      pane.waitingLines += '\n' + screen;
      pane.recentLines = screen;
      pane.lastOutputTime = quiescent ? 0 : 9999;
      setLive(screen);
      setNow(10000);
      context.checkWaiting('pane');
      assert.equal(pane.waiting, accept, `静止=${quiescent}`);
      assert.equal(pane.structuralWaiting, accept);
    }
  });
}
