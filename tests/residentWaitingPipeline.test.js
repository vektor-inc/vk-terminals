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
  return { pane, context, updates, setNow: value => { now = value; }, setLive: screen => { live = screen.split('\n'); pane.term.rows = live.length; } };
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


// #789: renderer の静止・再開を繰り返し、表示と通知の入口を通す。
const claudeInput = '\n────────────────────\n❯ \n────────────────────\n⏵⏵ bypass permissions on';
for (const footer of [
  'esc to interrupt',
  '⏵⏵ bypass permissions on · esc to inte…',
  '✻ Thinking…',
  '✽ Working… (2s · ↓ 42 tokens)',
]) {
  test(`作業中は停止と再開を繰り返しても待ちと通知が発生しない: ${footer}`, () => {
    const screen = '❯ 入力待ちになるのはなぜ？\n⏺ 過去のマージ判断待ちを調査します。\n' + footer;
    const { pane, context, setNow } = pipeline(screen);
    pane.engine = 'claude';
    let beeps = 0;
    context.isPaneDisplayWaiting = t => t.waiting;
    context.shouldBeepForPaneWaiting = require('../renderer/statusState').shouldBeepForPaneWaiting;
    context.VKShell = { beep: () => beeps++ };
    for (let cycle = 1; cycle <= 4; cycle++) {
      for (const stopped of [true, false]) {
        setNow(cycle * 10000 + (stopped ? 2000 : 3000));
        pane.lastOutputTime = cycle * 10000 + (stopped ? 0 : 3000);
        pane.recentLines = '進捗を更新中';
        context.checkWaiting('pane');
        assert.equal(pane.waiting, false, `cycle=${cycle}, stopped=${stopped}`);
      }
    }
    assert.equal(beeps, 0);
  });
}

for (const engine of ['claude', 'codex']) {
  const user = engine === 'claude' ? '❯' : '›';
  const assistant = engine === 'claude' ? '⏺' : '•';
  const input = engine === 'claude' ? claudeInput : '\n› Ask Codex to do anything\n  ? for shortcuts';
  test(`利用者と過去の発言を除き、長い最終返答とリサイズを検出する: ${engine}`, () => {
    const history = `${assistant} マージ判断待ちです。\n${user} 入力待ちになるのはなぜ？ ご確認をお願いします、という発言も調べてください。\n`;
    const answer = `${assistant} 原因を修正しました。\n` + '検証結果です。\n'.repeat(35);
    const { pane, context, setLive } = pipeline(history + answer + input);
    pane.engine = engine;
    pane.lastOutputTime = 0;
    context.checkWaiting('pane');
    assert.equal(pane.waiting, false);
    // 確認文が下端から離れていても、最新の返答全体から拾う。
    const final = `${assistant} ご確認をお願いします。\n` + '検証結果です。\n'.repeat(35);
    pane.waitingLines = history + final + input;
    setLive('検証結果です。\n'.repeat(5) + input);
    context.checkWaiting('pane');
    assert.equal(pane.waiting, true);
    // 折り返しを伴う再描画でも確認待ちを失わない。
    pane.waitingLines = history + final.replace('ご確認をお願いします。', 'ご確認を\nお願いします。') + input;
    setLive(input);
    context.checkWaiting('pane');
    assert.equal(pane.waiting, true);
  });
}

for (const dialog of ['Continue? [y/N]', '❯ 1. Yes\n  2. No\nEsc to cancel', '❯ Yes, allow once', 'Allow this edit', 'Press Enter to continue']) {
  test(`作業中表示が共存しても構造的な待ちを検出する: ${dialog}`, () => {
    const { pane, context } = pipeline('✻ Working…\n' + dialog + '\nesc to interrupt');
    pane.engine = 'claude';
    pane.lastOutputTime = 0;
    context.checkWaiting('pane');
    assert.equal(pane.waiting, true);
  });
}

test('履歴と現在画面に古い作業表示が残っても最終確認を消さない', () => {
  const screen = '✻ Working…\nesc to interrupt\n⏺ ご確認をお願いします。' + claudeInput;
  const { pane, context } = pipeline(screen);
  pane.engine = 'claude';
  pane.lastOutputTime = 0;
  context.checkWaiting('pane');
  assert.equal(pane.waiting, true);
});

test('狭い画面で中断案内が折り返されても作業中と判定する', () => {
  const screen = '⏺ マージ判断待ちの原因を調べます。\nesc to inter\nrupt';
  const { pane, context } = pipeline(screen);
  pane.engine = 'claude';
  pane.lastOutputTime = 0;
  const physical = screen.split('\n');
  pane.term.buffer.active.getLine = i => ({
    translateToString: () => physical[i], isWrapped: i === 2,
  });
  context.checkWaiting('pane');
  assert.equal(pane.waiting, false);
});

test('不明な作業表示は従来判定へ進み、cwd 除外は適用する', () => {
  const screen = '⏺ ご確認をお願いします。\n✻ …' + claudeInput;
  const { pane, context } = pipeline(screen);
  pane.engine = 'claude';
  pane.lastOutputTime = 0;
  context.checkWaiting('pane');
  assert.equal(pane.waiting, true);
  pane.cwdFull = '/work/excluded';
  context.waitingExcludeCwdPatterns = ['excluded'];
  context.checkWaiting('pane');
  assert.equal(pane.waiting, false);
});

test('普通の端末の y/n 確認と管理ペインの文章判定は変更しない', () => {
  for (const [screen, apiUrl] of [['Continue? [y/N]', undefined], ['マージ判断をお願いします。', 'https://example.invalid']]) {
    const { pane, context } = pipeline(screen);
    pane.engine = 'claude';
    pane.apiUrl = apiUrl;
    pane.lastOutputTime = 0;
    context.checkWaiting('pane');
    assert.equal(pane.waiting, true);
    if (apiUrl) assert.equal(pane.structuralWaiting, false);
  }
});

test('本物の確認待ちから作業へ戻ったら、静止評価でも待ちを解除する', () => {
  const { pane, context, setLive } = pipeline('⏺ ご確認をお願いします。' + claudeInput);
  pane.engine = 'claude';
  pane.lastOutputTime = 0;
  context.checkWaiting('pane');
  assert.equal(pane.waiting, true);
  const working = '⏺ ご確認をお願いします。\n✻ Working…';
  pane.waitingLines = working;
  setLive(working);
  context.checkWaiting('pane');
  assert.equal(pane.waiting, false);
  assert.equal(pane.waitingOnsetMatch, null);
});


test('作業中表示がない選択肢も利用者の発言として除外しない', () => {
  const { pane, context } = pipeline('❯ 1. Yes\n  2. No');
  pane.engine = 'claude';
  pane.lastOutputTime = 0;
  context.checkWaiting('pane');
  assert.equal(pane.waiting, true);
});
