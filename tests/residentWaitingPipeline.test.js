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
  const pane = { engine: 'codex', screenIdentifierGeneration: 1, agentLifecycleState: 'running', agentLifecycleGeneration: 1, waiting: false, structuralWaiting: false, waitingLines: screen,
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

// #789: 作業表示の探索範囲を、下書き・タスク一覧・確認画面の受理表で照合する。
for (const engine of ['claude', 'codex']) {
  const ai = engine === 'claude' ? '⏺' : '•';
  const prompt = engine === 'claude' ? '❯' : '›';
  const mode = engine === 'claude' ? '⏵⏵ bypass permissions on' : '  ? for shortcuts';
  const works = engine === 'claude' ? ['✻ Working…']
    : ['◦ Working (2s • esc to interrupt)', '• Working (2s • esc to interrupt)'];
  const question = `${ai} マージ判断をお願いします。`;
  const draft = (count, footer = mode) => (engine === 'claude' ? '\n────────────────────\n' : '\n\n')
    + Array.from({ length: count }, (_, i) => `${i === 0 ? prompt : ' '} 下書き ${i + 1}`).join('\n')
    + (engine === 'claude' ? '\n────────────────────\n' : '\n\n') + footer;
  const rows = [];
  for (const work of works) {
    for (const count of [8, 9, 10, 12]) {
      for (const footer of engine === 'claude' ? [mode, `${mode} · esc to inte…`] : [mode]) {
        rows.push({ name: `下書き ${work} ${count} ${footer}`, screen: question + '\n' + work + draft(count, footer), waiting: false });
      }
    }
    for (const count of [6, 7, 10]) {
      const tasks = Array.from({ length: count }, (_, i) => `  □ タスク ${i + 1}`).join('\n');
      rows.push({ name: `タスク一覧 ${work} ${count}`, screen: `${question}\n${work}\nTasks\n${tasks}`
        + (engine === 'claude' ? claudeInput : `\n\n${prompt} \n\n${mode}`), waiting: false });
    }
    for (const suffix of ['', draft(12)]) {
      rows.push({ name: `過去の作業行 ${work} ${suffix ? '下書きあり' : '下書きなし'}`,
        screen: `${work}\nesc to interrupt\n${question}` + suffix, waiting: true });
    }
    const dialogs = ['❯ 1. Yes\n  2. No\nEsc to cancel', 'Allow this edit',
      ...(engine === 'codex' ? [require('./fixtures/pane-send/codex-question-live.json').screen] : [])];
    for (const [index, dialog] of dialogs.entries()) {
      rows.push({ name: `確認画面 ${work} ${index}`, screen: question + '\n' + work + draft(12) + '\n' + dialog, waiting: true });
    }
  }
  const completed = engine === 'claude' ? '✻ Cooked for 5s' : '• Worked for 5s';
  rows.push({ name: '完了後の確認', screen: question + '\n' + completed + draft(12), waiting: true });
  rows.push({ name: '下端の中断案内', screen: question + '\nesc to interrupt', waiting: false });
  rows.push({ name: '本文の中断案内', screen: question + '\nesc to interrupt\n' + '補足です。\n'.repeat(12) + draft(12), waiting: true });
  for (const row of rows) {
    test(`作業範囲の受理表 ${engine} ${row.name}`, () => {
      const { pane, context, setNow } = pipeline(row.screen);
      pane.engine = engine;
      let beeps = 0;
      context.isPaneDisplayWaiting = t => t.waiting;
      context.shouldBeepForPaneWaiting = require('../renderer/statusState').shouldBeepForPaneWaiting;
      context.VKShell = { beep: () => beeps++ };
      // 静止と出力中の評価を同じ画面に交互に適用する。
      for (let cycle = 1; cycle <= 4; cycle++) {
        for (const quiescent of [true, false]) {
          setNow(cycle * 20000);
          pane.lastOutputTime = cycle * 20000 - (quiescent ? 2000 : 0);
          pane.recentLines = row.waiting ? row.screen : '進捗を更新中';
          context.checkWaiting('pane');
          assert.equal(pane.waiting, row.waiting, `cycle=${cycle}, 静止=${quiescent}`);
        }
      }
      assert.equal(beeps, row.waiting ? 1 : 0);
    });
  }
}

// #789: 行の種類と位置を、各エンジンの入力欄の配置で照合する。
for (const engine of ['claude', 'codex']) {
  const ai = engine === 'claude' ? '⏺' : '•';
  const prompt = engine === 'claude' ? '❯' : '›';
  const question = `${ai} ご確認をお願いします。`;
  const border = '────────────────────';
  const inputWithDraft = draft => engine === 'claude'
    ? `\n${border}\n${draft}\n${border}\n  ? for shortcuts`
    : `\n\n${draft}\n\n  ? for shortcuts`;
  const input = inputWithDraft(`${prompt} `);
  const work = engine === 'claude' ? '✻ Working…' : '◦ Working (3s • esc to interrupt)';
  const rows = [];
  for (const kind of ['作業行', '作業行の引用', '中断案内', '中断案内の引用']) {
    for (const position of ['返答前', '本文', '入力欄前', '下書き', 'フッター', '入力欄なし']) {
      const working = kind.startsWith('作業行');
      const quote = kind.endsWith('引用');
      const footer = position === 'フッター' || position === '入力欄なし';
      let line = working ? work : 'esc to interrupt';
      if (quote) line = (working || !footer ? '  ' : '> ') + line;
      else if (position === '下書き') line = '  ' + line;
      let screen;
      if (position === '返答前') screen = `${line}\n${question}${input}`;
      if (position === '本文') screen = `${question}\n${line}\n補足です。\n補足です。${input}`;
      if (position === '入力欄前') screen = `${question}\n${line}${input}`;
      if (position === '下書き') screen = question + inputWithDraft(`${prompt} 下書き\n${line}`);
      if (position === 'フッター') screen = `${question}${input}\n${line}`;
      if (position === '入力欄なし') screen = `${question}\n${line}`;
      rows.push({ name: `${kind} ${position}`, screen,
        waiting: working ? quote || position === '返答前' || position === '下書き' : quote || !footer });
    }
  }
  // 字下げと本文の長さ、入力欄の高さをそれぞれ変える。
  for (const count of [2, 14]) {
    for (const line of ['  • Working (3s • esc to interrupt)', '  ◦ Working (3s • esc to interrupt)', 'esc to interrupt']) {
      rows.push({ name: `本文 ${count} ${line}`, screen: `${question}\n${line}\n` + '補足です。\n'.repeat(count) + input, waiting: true });
    }
  }
  for (const count of [8, 9, 12]) {
    for (const line of ['  • Working (3s • esc to interrupt)', '  esc to interrupt']) {
      const draft = Array.from({ length: count }, (_, i) => i === 0 ? `${prompt} 下書き` : i === count - 2 ? line : '  下書き').join('\n');
      rows.push({ name: `下書き引用 ${count} ${line}`, screen: question + inputWithDraft(draft), waiting: true });
    }
  }
  for (const blank of ['', '\n']) {
    for (const quote of ['  esc to interrupt', '  esc to inte…']) {
      const draft = `${prompt} 引用を確認\n${blank}${engine === 'claude' ? '  ────\n' : ''}${quote}\n  続き`;
      rows.push({ name: `入力境界の引用 ${JSON.stringify([blank, quote])}`,
        screen: question + inputWithDraft(draft), waiting: true });
    }
  }
  for (let count = 1; count <= 13; count++) {
    for (const footer of ['  esc to interrupt', '  esc to inte…', '  esc to\ninterrupt', '  mode\n\n  esc to interrupt']) {
      const draft = Array.from({ length: count }, (_, i) => `${i === 0 ? prompt : ' '} 下書き ${i + 1}`).join('\n');
      rows.push({ name: `入力境界のフッター ${count} ${JSON.stringify(footer)}`,
        screen: question + inputWithDraft(draft) + '\n' + footer, waiting: false });
    }
  }
  for (const line of ['esc to interrupt', '  esc to inte…', '⏵⏵ bypass permissions on · esc to interrupt', '  esc to\ninterrupt']) {
    rows.push({ name: `フッター表記 ${JSON.stringify(line)}`, screen: question + input + '\n' + line, waiting: false });
  }
  // 保存済みの通常入力欄には、罫線のない配置と NBSP の配置もある。
  for (const file of engine === 'claude' ? ['claude-empty.json', 'claude-draft.json'] : ['codex-empty.json', 'codex-draft.json']) {
    const fixture = require('./fixtures/pane-send/' + file);
    const savedInput = fixture.lines.map(line => line.text).join('\n');
    rows.push({ name: `保存済み入力欄の本文 ${file}`, screen: `${question}\n  • Working (3s • esc to interrupt)\nesc to interrupt\n補足です。\n補足です。\n${savedInput}`, waiting: true });
    rows.push({ name: `保存済み入力欄のフッター ${file}`, screen: `${question}\n${savedInput}\n\n  esc to inte…`, waiting: false });
  }
  if (engine === 'claude') {
    for (const marker of ['•', '◦']) rows.push({ name: `本文の記号 ${marker}`,
      screen: `${question}\n${marker} Working (3s • esc to interrupt)${input}`, waiting: true });
  }
  for (const row of rows) {
    test(`行と位置の受理表 ${engine} ${row.name}`, () => {
      const { pane, context, setNow } = pipeline(row.screen);
      pane.engine = engine;
      let beeps = 0;
      context.isPaneDisplayWaiting = t => t.waiting;
      context.shouldBeepForPaneWaiting = require('../renderer/statusState').shouldBeepForPaneWaiting;
      context.VKShell = { beep: () => beeps++ };
      for (let cycle = 1; cycle <= 4; cycle++) {
        for (const quiescent of [true, false]) {
          setNow(cycle * 20000);
          pane.lastOutputTime = cycle * 20000 - (quiescent ? 2000 : 0);
          pane.recentLines = row.waiting ? row.screen : '進捗を更新中';
          context.checkWaiting('pane');
          assert.equal(pane.waiting, row.waiting, `cycle=${cycle}, 静止=${quiescent}`);
        }
      }
      assert.equal(beeps, row.waiting ? 1 : 0);
    });
  }
}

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

// #789 画面表: エンジン × 作業表示 × 境界 × 本文 × 入力欄 × フッター。
const reviewScreens = [
  ['A1', 'codex', '説明\n'.repeat(80) + 'マージしてもよろしいでしょうか？\n› Ask Codex to do anything', true],
  ...['❯ npm test', '› メニュー', '• 補足'].map(mark =>
    ['A2', mark.startsWith('❯') ? 'claude' : 'codex', 'マージしてもよろしいでしょうか？\n  ' + mark + '\n説明', true]),
  ...['⏸ manual mode on · esc to interrupt', '⏸ plan mode on · esc to in…',
    '✻ Thinking…\n  • お知らせ', '· Thinking…', '* Thinking…'].map(work =>
    ['B1', 'claude', '⏺ マージ判断待ちです。\n' + work, false]),
  ...['Messages to be submitted after next tool call', 'Queued follow-up inputs'].map(heading =>
    ['B2', 'codex', '• Working (1s • esc to interrupt)\n• ' + heading + '\n  マージ判断をどうするか教えて', false]),
  ['C1', 'claude', '❯ command\nDo you want to continue?', true, 0],
];
for (const [id, engine, screen, expected, generation = 1] of reviewScreens) {
  test(id + ' 画面表: ' + screen.slice(-65), () => {
    const { pane, context } = pipeline(screen);
    pane.engine = engine;
    pane.screenIdentifierGeneration = generation;
    pane.lastOutputTime = 0;
    context.checkWaiting('pane');
    assert.equal(pane.waiting, expected);
  });
}
test('字下げ行が続く入力欄も短時間で判定する', () => {
  const { performance } = require('node:perf_hooks');
  const count = process.env.WAITING_REVIEW_SMALL ? 9 : 70;
  const screen = '• 説明\n› draft\n' + '      continuation\n'.repeat(count) + '完了';
  const start = performance.now();
  waitingState.selectPaneWaitingBuffer({engine: 'codex', agentGeneration: 1, agentLifecycleState: 'running',
    liveScreen: '完了', fullBuffer: screen, quiescent: true});
  assert.ok(performance.now() - start < (process.env.WAITING_REVIEW_SMALL ? 100 : 200));
});

for (const engine of ['claude', 'codex']) {
  for (const marker of [true, false]) {
    for (const body of ['', '  ❯ npm test\n', '  › メニュー\n', '  • 補足\n']) {
      for (const draft of ['', '下書き', '   ']) {
        for (const indent of ['', '  ']) {
          const sign = engine === 'claude' ? '⏺' : '•';
          const prompt = engine === 'claude' ? '❯' : '›';
          test('最終返答の画面表 ' + JSON.stringify({ engine, marker, body, draft, indent }), () => {
            const screen = (marker ? sign + ' 完了\n' : '') + 'マージしてもよろしいでしょうか？\n'
              + body + prompt + ' ' + draft + '\n' + indent + '? for shortcuts';
            const { pane, context } = pipeline(screen);
            pane.engine = engine;
            pane.lastOutputTime = 0;
            context.checkWaiting('pane');
            assert.equal(pane.waiting, true);
          });
        }
      }
    }
  }
}
for (const generation of [0, null]) {
  test('AI世代が未確定または未起動なら端末の確認を維持する: ' + generation, () => {
    const { pane, context } = pipeline('❯ command\nDo you want to continue?');
    pane.engine = 'claude';
    pane.screenIdentifierGeneration = generation;
    pane.lastOutputTime = 0;
    context.checkWaiting('pane');
    assert.equal(pane.waiting, true);
  });
}
for (const mark of ['·', '*']) {
  test('本文の箇条書きで確認を抑制しない: ' + mark, () => {
    const screen = '⏺ マージしてもよろしいでしょうか？\n  ' + mark + ' 補足…';
    const result = waitingState.selectPaneWaitingBuffer({ engine: 'claude', agentGeneration: 1, agentLifecycleState: 'running',
      liveScreen: screen, fullBuffer: screen, quiescent: true });
    assert.notEqual(waitingState.findWaitingMatch(result), null);
  });
}

// #789: 下端の入力欄、本文の区切り、発言者を組み合わせた受理表。
for (const engine of ['claude', 'codex']) {
  for (const border of ['both', 'upper', 'lower', 'none', 'text']) {
    for (const space of ['', ' ', '\u00a0']) {
      for (const draft of ['', 'はい、お願い', '下書き\n  続き', '入力待ちの件、ご確認をお願いします']) {
        for (const mode of ['', '  ⏵⏵ bypass permissions on', '⏵⏵ bypass permissions on', '⏸ manual mode on\n? for shortcuts']) {
          for (const marker of [false, true]) {
            for (const question of [false, true]) {
              const row = { engine, border, space, draft, mode, marker, question };
              test('入力欄の受理表 ' + JSON.stringify(row), () => {
                const sign = engine === 'claude' ? '⏺ ' : '• ';
                const prompt = engine === 'claude' ? '❯' : '›';
                const rule = border === 'text' ? '──── 本文 ────' : '────────';
                const upper = ['both', 'upper', 'text'].includes(border) ? rule + '\n' : '';
                const lower = ['both', 'lower', 'text'].includes(border) ? '\n' + rule : '';
                const answer = (marker ? sign : '') + (question ? '直しました。マージしてもよろしいでしょうか？' : '完了しました。');
                const screen = answer + '\n' + upper + prompt + space + draft + lower + '\n' + mode;
                const result = waitingState.selectPaneWaitingBuffer({ engine, agentGeneration: 1, agentLifecycleState: 'running',
                  liveScreen: screen, fullBuffer: screen, quiescent: true });
                // 空白のない本文付き記号と文字入り区切りは、入力欄として受理しない。
                const accepted = border !== 'text' && (space !== '' || draft === '');
                const userLine = space !== '' && draft !== '';
                const expected = accepted ? question : (userLine ? false : question || draft.includes('入力待ち'));
                assert.equal(waitingState.findWaitingMatch(result) !== null, expected);
              });
            }
          }
        }
      }
    }
  }
}

test('返答本文の区切りと発言行の表', () => {
  for (const engine of ['claude', 'codex']) {
    const sign = engine === 'claude' ? '⏺' : '•';
    const prompt = engine === 'claude' ? '❯' : '›';
    for (const space of [' ', '\u00a0']) {
      for (const body of ['────────\n  表の内容\n────────', '──── 本文 ────\n  ❯ サンプル']) {
        const answer = sign + ' マージしてもよろしいでしょうか？\n' + body;
        for (const sent of [false, true]) {
          const screen = answer + (sent ? '\n' + prompt + space + 'はい\n処理結果' : '') + '\n' + prompt;
          const result = waitingState.selectPaneWaitingBuffer({ engine, agentGeneration: 1, agentLifecycleState: 'running',
            liveScreen: screen, fullBuffer: screen, quiescent: true });
          assert.equal(waitingState.findWaitingMatch(result) !== null, !sent);
        }
      }
    }
  }
});

for (const name of ['claude-empty', 'claude-draft', 'claude-764-manual-w24-pasted']) {
  test('保存画面の入力欄 ' + name, () => {
    const fixture = require('./fixtures/pane-send/' + name + '.json');
    const input = fixture.lines.map(line => line.text).join('\n').trim();
    for (const question of [false, true]) {
      const screen = '⏺ ' + (question ? 'マージしてもよろしいでしょうか？' : '完了しました。') + '\n' + input;
      const result = waitingState.selectPaneWaitingBuffer({ engine: 'claude', agentGeneration: 1, agentLifecycleState: 'running',
        liveScreen: screen, fullBuffer: screen, quiescent: true });
      assert.equal(waitingState.findWaitingMatch(result) !== null, question);
    }
  });
}

// #789: スピナーの記号・動詞・表示末尾を受理表として照合する。
for (const symbol of '✢✳✶✻✽✺·*') {
  for (const verb of ['Thinking', 'Working', 'Reasoning', 'Processing', 'Cogitating', 'Zorbing', 'Re-evaluating',
    'Sautéing', 'Flambéing', "Beboppin'", 'Fixing authentication bug', '修正を実装中']) {
    for (const suffix of ['', ' (2s)', ' (2s · ↓ 3 tokens)', ' (2s · ↓ 3 tok…)', ' (2m 3s · ↓ 3.1k tokens)', ' (esc to interrupt)', ' (running PostToolUse hook · 2s · ↓ 3 tokens)']) {
      for (const ellipsis of ['…', '...']) {
        test(`スピナー受理表 ${symbol} ${verb}${ellipsis}${suffix}`, () => {
          const screen = `⏺ マージ判断待ちです。\n${symbol} ${verb}${ellipsis}${suffix}\n⏸ manual mode on`;
          const { pane, context } = pipeline(screen);
          pane.engine = 'claude'; pane.lastOutputTime = 0;
          context.checkWaiting('pane');
          assert.equal(pane.waiting, false);
        });
      }
    }
  }
}

function wrapHeading(text, width) {
  const lines = []; let line = '•';
  for (const word of text.split(' ')) {
    if (line.length + word.length + 1 > width) { lines.push(line); line = '  ' + word; }
    else line += ' ' + word;
  }
  return [...lines, line].join('\n');
}
for (const heading of ['Messages to be submitted after next tool call', 'Messages to be submitted at end of turn', 'Queued follow-up inputs']) {
  for (const suffix of ['', ' (press esc to edit)']) {
    test(`送信待ち見出し受理表 ${heading}${suffix}`, () => {
      for (let width = 24; width <= 120; width++) {
        const screen = '◦ Working (2s • esc to interrupt)\n' + wrapHeading(heading + suffix, width) + '\n  マージ判断待ちです。';
        const { pane, context } = pipeline(screen); pane.lastOutputTime = 0;
        context.checkWaiting('pane');
        assert.equal(pane.waiting, false, `width=${width}`);
      }
    });
  }
}
for (const body of ['* Fixed the bug… (see below)', '* 日本語の箇条書き', '  * Thinking…', '* Thinking… about the answer', '* 普通の箇条書き', '  · Thinking… (2s)', '· 本文の説明', '• 返答', '• 「Messages to be submitted at end of turn」の引用']) {
  test(`本文受理表 ${body}`, () => {
    const engine = body.startsWith('•') ? 'codex' : 'claude';
    const screen = `${engine === 'claude' ? '⏺' : '•'} 完了\n${body}\nマージしてもよろしいでしょうか？`;
    const { pane, context } = pipeline(screen); pane.engine = engine; pane.lastOutputTime = 0;
    context.checkWaiting('pane'); assert.equal(pane.waiting, true);
  });
}

// #789: main の送信から renderer の受信、判定までを通す。
for (const engine of ['claude', 'codex']) {
  test(`生存状態の受け渡し ${engine}`, () => {
    const screen = (engine === 'claude' ? '✻ Thinking…' : '◦ Working (2s • esc to interrupt)') + '\n❯ command\nDo you want to continue?';
    const { pane, context } = pipeline(screen);
    pane.engine = engine; pane.termId = 'term'; pane.lastOutputTime = 0;
    pane.term.write = () => {};
    pane.screenIdentifier = 'screen';
    const handlers = {};
    Object.assign(context, {
      VKIpc: { on: (name, handler) => { handlers[name] = handler; } },
      createCwdReportReader: () => ({ feed: () => null }),
      appendScreenBuffer: () => screen, updateLinesBeforeInput() {},
      WAITING_SCAN_MAX_LINES: 80, WAITING_SCAN_MAX_CHARS: 20000,
      isResizeRedrawOnly: () => false, RUNNING_INPUT_GUARD_MS: 1000,
      RUNNING_IDLE_TIMEOUT_MS: 1000, bumpRunning() {},
    });
    const appSource = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
    vm.runInContext(appSource.slice(appSource.indexOf("VKIpc.on('terminal:agent-lifecycles'"), appSource.indexOf("VKIpc.on('terminal:exit'")), context);
    const mainSource = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
    const mainContext = {
      agentLifecycles: { filterOutput: (_id, value) => value, get: () => lifecycle },
      agentGenerations: { get: () => generation },
      conditionalTerminalInput: { markChanged() {}, capture: () => ({ screenIdentifier: 'screen', agentGeneration: generation }) },
      silentWriteRefresher: { noteOutput() {} }, getPromptWatcher: () => null,
      ptyProcess: { isTmuxPane: true }, outputReplay: { isHeld: () => false },
      win: { isDestroyed: () => false, webContents: { send: (name, ...args) => handlers[name](...args) } },
      id: 'term', ptys: new Map([['term', {}]]),
      event: { sender: { send: (name, ...args) => handlers[name](...args) } },
    };
    vm.createContext(mainContext);
    let lifecycle = 'running'; let generation = 1;
    const dataStart = mainSource.indexOf('  ptyProcess.onData((data) => {', mainSource.indexOf('function registerTerminalProcess'));
    const dataEnd = mainSource.indexOf('  ptyProcess.onExit', dataStart);
    mainContext.ptyProcess.onData = handler => { mainContext.deliver = handler; };
    vm.runInContext(mainSource.slice(dataStart, dataEnd), mainContext);
    const reportStart = mainSource.indexOf("  // 定期報告への応答で");
    const reportEnd = mainSource.indexOf('  residentPaneWatchStates = states;', reportStart);
    const refresh = () => vm.runInContext(mainSource.slice(reportStart, reportEnd), mainContext);
    const evaluate = expected => {
      pane.lastOutputTime = 0;
      context.checkWaiting('pane'); assert.equal(pane.waiting, expected);
    };
    mainContext.deliver(screen); evaluate(false);
    // 最後の出力の後で生存状態が更新される。
    lifecycle = 'exited'; refresh(); evaluate(true);
    assert.equal(pane.screenIdentifierGeneration, 1);
    assert.equal(pane.screenIdentifier, 'screen');
    for (const state of [null, 'exited']) {
      lifecycle = state; mainContext.deliver(screen); evaluate(state === 'exited');
    }
    lifecycle = 'running'; generation = 2;
    mainContext.deliver(screen); evaluate(false);
    assert.equal(pane.screenIdentifierGeneration, 2);
    handlers['terminal:data']('term', screen, null); evaluate(false);
    lifecycle = null; refresh(); evaluate(false);
    handlers['terminal:agent-lifecycles']([]); evaluate(false);
    assert.equal(pane.agentLifecycleState, null);
    lifecycle = 'running'; refresh();
    pane.screenIdentifierGeneration = 1; evaluate(false);
    pane.apiUrl = 'http://managed.invalid';
    let scheduled = 0; context.scheduleWaitingCheck = () => scheduled++;
    lifecycle = 'exited'; refresh();
    assert.equal(scheduled, 0);
  });
}

for (const question of ['Continue?', 'Do you want to continue?']) {
  for (const state of ['exited', null, undefined]) {
    test(`シェル確認の状態表 ${question} ${state}`, () => {
      const screen = `❯ command\n${question}`;
      const { pane, context } = pipeline(screen);
      pane.engine = 'claude'; pane.agentLifecycleState = state; pane.lastOutputTime = 0;
      context.checkWaiting('pane'); assert.equal(pane.waiting, true);
    });
  }
}

// #789: 不明な生存状態と世代不一致では、現在画面の作業表示だけを適用する。
for (const engine of ['claude', 'codex']) {
  for (const state of [null, undefined, 'generation-mismatch']) {
    test(`作業表示と停止・再開の状態表 ${engine} ${state}`, () => {
      const working = engine === 'claude' ? '✻ 修正を実装中… (2s)' : '◦ Working (2s • esc to interrupt)';
      const screen = 'マージ判断待ちです。\n' + working;
      const { pane, context, setNow } = pipeline(screen);
      pane.engine = engine;
      pane.agentLifecycleState = state === 'generation-mismatch' ? 'running' : state;
      if (state === 'generation-mismatch') pane.agentLifecycleGeneration = 2;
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
          assert.equal(pane.waiting, false);
        }
      }
      assert.equal(beeps, 0);
    });
    for (const question of ['Continue?', 'Do you want to continue?', 'Allow this edit',
      '❯ 1. Yes\n  2. No\nEsc to cancel', 'マージしてもよろしいでしょうか？']) {
      test(`不明状態の確認画面 ${engine} ${state} ${question}`, () => {
        const screen = (engine === 'claude' ? '❯' : '›') + ' command\n' + question;
        const { pane, context } = pipeline(screen);
        pane.engine = engine;
        pane.agentLifecycleState = state === 'generation-mismatch' ? 'running' : state;
        if (state === 'generation-mismatch') pane.agentLifecycleGeneration = 2;
        pane.lastOutputTime = 0;
        context.checkWaiting('pane');
        assert.equal(pane.waiting, true);
      });
    }
  }
}

for (const engine of ['claude', 'codex']) {
  for (const dialog of ['Continue? [y/N]', 'Allow this edit', '❯ 1. Yes\n  2. No\nEsc to cancel',
    ...(engine === 'codex' ? [require('./fixtures/pane-send/codex-question-live.json').screen] : [])]) {
    test(`不明状態で作業表示と確認が共存する ${engine} ${dialog.slice(0, 35)}`, () => {
      const work = engine === 'claude' ? '✻ Sautéing…' : '◦ Working (2s • esc to interrupt)';
      const screen = work + '\n' + dialog;
      const { pane, context } = pipeline(screen);
      pane.engine = engine; pane.agentLifecycleState = null; pane.lastOutputTime = 0;
      context.checkWaiting('pane');
      assert.equal(pane.waiting, true);
    });
  }
}

// #789: 最後の利用者発言を基準にした返答範囲の受理表。
for (const engine of ['claude', 'codex']) {
  const user = engine === 'claude' ? '❯' : '›';
  const ai = engine === 'claude' ? '⏺' : '•';
  const question = 'ご確認をお願いします。';
  const input = engine === 'claude' ? claudeInput : '\n› Ask Codex to do anything\n  ? for shortcuts';
  const answer = `${ai} ${question}`;
  const rows = [
    { name: 'ツールと報告', body: `${answer}\n${ai} Ran echo ok\n  ok\n${ai} 記録しました。`, accept: true },
    { name: '通知', body: `${answer}\n${engine === 'claude' ? '●' : ai} Ran 1 stop hook (ctrl+o to expand)`, accept: true },
    { name: 'アンケート', body: `${answer}\n${engine === 'claude' ? '●' : ai} How is Claude doing this session? (optional)`, accept: true },
    { name: '利用者の本文', body: `${user} ${question}\n${ai} 記録しました。`, accept: false },
    { name: '利用者の折り返し', body: `${user} 調査してください\n  ${question}\n    続きです\n${ai} 記録しました。`, accept: false },
    { name: '利用者の複数行', body: `${user} 調査してください\n${question}\n続きです\n${ai} 記録しました。`, accept: false },
    { name: '過去の返答', body: `${answer}\n${user} 次を調査してください\n${ai} 記録しました。`, accept: false },
    { name: '返答前', body: `${answer}\n${user} 次を調査してください\n  ${question}`, accept: false },
    { name: '履歴の末尾', body: '結果です。\n'.repeat(70) + question + `\n${ai} 記録しました。`, accept: true },
    { name: '字下げされた記号', body: `${answer}\n  ❯ サンプル\n  › サンプル\n  • 補足`, accept: true },
    { name: '確認のない本文', body: `${ai} 記録しました。`, accept: false },
  ];
  // 入力欄とフッターの種類を組み合わせる。
  for (const suffix of [input, `\n${user}\n  ? for shortcuts`, `\n${user} 入力待ちの件、${question}\n  続き\n  ? for shortcuts`]) {
    rows.push({ name: '下端の入力欄 ' + JSON.stringify(suffix), body: answer, suffix, accept: true });
    rows.push({ name: '下端の下書き ' + JSON.stringify(suffix), body: `${ai} 記録しました。`, suffix, accept: false });
  }
  if (engine === 'codex') {
    for (const heading of ['Messages to be submitted after next tool call', 'Messages to be submitted at end of turn', 'Queued follow-up inputs']) {
      for (const width of [24, 120]) {
        const words = heading.split(' ');
        const lines = ['•'];
        for (const word of words) {
          if ((lines.at(-1) + ' ' + word).length > width) lines.push(' ');
          lines[lines.length - 1] += ' ' + word;
        }
        rows.push({ name: `送信待ち見出し ${heading} ${width}`, body: `${answer}\n${lines.join('\n')} (press esc to edit)`, accept: true });
        rows.push({ name: `利用者の送信待ち見出し ${heading} ${width}`, body: `${user} ${question}\n${lines.join('\n')} (press esc to edit)`, accept: false });
      }
    }
  }
  // 履歴に利用者発言が見える場合も同じ期待結果にする。
  for (const row of rows.filter(row => row.name !== '履歴の末尾')) {
    rows.push({ ...row, name: '利用者発言あり ' + row.name, body: `${user} 作業してください\n` + row.body });
  }
  for (const row of rows) {
    for (const quiescent of [true, false]) {
      test(`返答範囲の受理表 ${engine} ${row.name} 静止=${quiescent}`, () => {
        const screen = row.body + (row.suffix ?? input);
        const result = waitingState.selectPaneWaitingBuffer({ engine, agentGeneration: 1, agentLifecycleState: 'running',
          liveScreen: screen, fullBuffer: screen, recentBuffer: screen, quiescent });
        assert.equal(waitingState.findWaitingMatch(result) !== null, row.accept);
        const { pane, context } = pipeline(screen);
        pane.engine = engine;
        pane.lastOutputTime = quiescent ? 0 : 9999;
        pane.recentLines = screen;
        context.checkWaiting('pane');
        assert.equal(pane.waiting, row.accept);
      });
    }
  }
}

// #789 R1: 構造判定の受理表を renderer の状態更新まで通す。
const structuralRangeDialogs = [
  { name: '選択肢', screen: '❯ 1. Yes\n  2. No\nEsc to cancel' },
  { name: '許可確認', screen: 'Allow this edit' },
  { name: 'Codex 質問', screen: require('./fixtures/pane-send/codex-question-live.json').screen },
];
for (const engine of ['claude', 'codex']) {
  const ai = engine === 'claude' ? '⏺' : '•';
  const prompt = engine === 'claude' ? '❯' : '›';
  const work = engine === 'claude' ? '✻ Thinking… (5s · esc to interrupt)' : '◦ Working (5s • esc to interrupt)';
  for (const dialog of structuralRangeDialogs) {
    for (const working of [false, true]) {
      for (const count of [0, 12, 16, 30]) {
        for (const blank of ['', ' \t ']) {
          for (const quiescent of [false, true]) {
            test(`構造範囲 R1 現在: ${engine} ${dialog.name} 作業=${working} 空行=${count}/${JSON.stringify(blank)} 静止=${quiescent}`, () => {
              const content = `${prompt} 調査をお願いします。\n${ai} 調べます。\n${working ? work + '\n' : ''}${dialog.screen}`;
              const screen = content + ('\n' + blank).repeat(count);
              const { pane, context, setNow } = pipeline(screen);
              pane.engine = engine;
              pane.recentLines = screen;
              pane.lastOutputTime = quiescent ? 0 : 9999;
              context.checkWaiting('pane');
              assert.equal(pane.waiting, true);
              // 同じ画面を再評価しても、確認待ちを保持する。
              setNow(20000);
              context.checkWaiting('pane');
              assert.equal(pane.waiting, true);
            });
          }
        }
      }
    }
    for (const bodyCount of [16, 30]) {
      for (const count of [0, 30]) {
        for (const blank of ['', ' \t ']) {
          for (const quiescent of [false, true]) {
            test(`構造範囲 R1 履歴: ${engine} ${dialog.name} 本文=${bodyCount} 空行=${count}/${JSON.stringify(blank)} 静止=${quiescent}`, () => {
              const recent = `${ai} 調査を進めます。\n` + '調査結果を整理中です。\n'.repeat(bodyCount) + work;
              const screen = dialog.screen + '\n' + recent + ('\n' + blank).repeat(count);
              const { pane, context, setNow } = pipeline(screen);
              pane.engine = engine;
              for (let step = 0; step < 4; step++) {
                const now = 10000 + step * 10000;
                setNow(now);
                pane.lastOutputTime = (step % 2 === 0 ? quiescent : !quiescent) ? 0 : now - 1;
                pane.recentLines = recent;
                context.checkWaiting('pane');
                assert.equal(pane.waiting, false);
              }
            });
          }
        }
      }
    }
  }
}

// #789 G1: 引用の位置と現在の確認画面を、静止・出力中の受理表で照合する。
for (const engine of ['claude', 'codex']) {
  const prompt = engine === 'claude' ? '❯' : '›';
  const ai = engine === 'claude' ? '⏺' : '•';
  const input = engine === 'claude' ? claudeInput : '\n› Ask Codex to do anything\n  ? for shortcuts';
  const work = engine === 'claude' ? '✻ Thinking… (5s · esc to interrupt)' : '◦ Working (5s • esc to interrupt)';
  const quotes = ['Esc to cancel', '[y/N]', '❯ 1. Yes\n  2. No\nEsc to cancel'];
  for (const working of [true, false]) {
    for (const blanks of [0, 30]) {
      const suffix = input + '\n'.repeat(blanks);
      const activity = working ? '\n' + work : '';
      for (const [quoteIndex, quote] of quotes.entries()) {
        const rows = [
          { name: '依頼文', body: `${prompt} 「${quote}」の表示を直して\n${ai} 調べます。` },
          { name: '複数行の依頼文', body: `${prompt} 表示を直して\n  「${quote}」を確認\n  続きです。\n${ai} 調べます。` },
          { name: '道具の出力', body: `${prompt} 調査してください\n${ai} Ran search\n  ${quote}\n${ai} 記録しました。`, accept: !working },
          { name: '回答済み', body: `${quote}\n${prompt} 回答しました\n${ai} 記録しました。` },
        ];
        for (const row of rows) {
          test(`構造範囲 G1 引用: ${engine} ${row.name} 形=${quoteIndex} 作業=${working} 空行=${blanks}`, () => {
            const screen = row.body + activity + suffix;
            const { pane, context, setNow } = pipeline(screen);
            pane.engine = engine;
            let beeps = 0;
            context.isPaneDisplayWaiting = t => t.waiting;
            context.shouldBeepForPaneWaiting = require('../renderer/statusState').shouldBeepForPaneWaiting;
            context.VKShell = { beep: () => beeps++ };
            // 再描画では画面全体、出力中の作業更新では新着の進捗だけを渡す。
            for (let step = 0; step < 6; step++) {
              const now = 10000 + step * 10000;
              setNow(now);
              pane.lastOutputTime = step % 2 === 0 ? 0 : now - 1;
              pane.recentLines = working ? `${ai} 進捗を更新中です。` : screen;
              context.checkWaiting('pane');
              assert.equal(pane.waiting, row.accept ?? false, `step=${step}`);
            }
            if (working || !row.accept) assert.equal(beeps, 0);
          });
        }
      }
      for (const dialog of structuralRangeDialogs) {
        test(`構造範囲 G1 現在: ${engine} ${dialog.name} 作業=${working} 空行=${blanks}`, () => {
          const screen = `${prompt} 「Esc to cancel」の表示を直して\n  続きの依頼です。\n${ai} 調べます。${activity}\n${dialog.screen}` + '\n'.repeat(blanks);
          const { pane, context, setNow } = pipeline(screen);
          pane.engine = engine;
          for (let step = 0; step < 6; step++) {
            const now = 10000 + step * 10000;
            setNow(now);
            pane.lastOutputTime = step % 2 === 0 ? 0 : now - 1;
            pane.recentLines = screen;
            context.checkWaiting('pane');
            assert.equal(pane.waiting, true, `step=${step}`);
          }
        });
      }
    }
  }
}

// #789 G1: 保存済みの選択肢・許可確認・質問画面を上下の境界と照合する。
for (const [engine, file] of [
  ['claude', 'claude-764-dialog-below-empty-input'],
  ['claude', 'claude-764-dialog-bypass-accept'],
  ['codex', 'codex-question-live'],
]) {
  const fixture = require(`./fixtures/pane-send/${file}.json`);
  const saved = fixture.screen ?? fixture.lines.map(line => line.text).join('\n');
  for (const working of [false, true]) {
    for (const quiescent of [false, true]) {
      test(`構造範囲 G1 保存画面: ${file} 作業=${working} 静止=${quiescent}`, () => {
        const work = engine === 'claude' ? '✻ Thinking…' : '◦ Working (5s • esc to interrupt)';
        const screen = (working ? work + '\n' : '') + saved;
        const { pane, context } = pipeline(screen);
        pane.engine = engine;
        pane.lastOutputTime = quiescent ? 0 : 9999;
        pane.recentLines = screen;
        context.checkWaiting('pane');
        assert.equal(pane.waiting, true);
      });
    }
  }
}

// #789: 入力欄の受理表を静止・出力中で交互に照合する。
const draftShapes = [
  ['1行', '確認用の下書き'],
  ['続き行案内', '確認用\n  Esc to cancel'],
  ['続き行記号', '確認用\n  [y/N]'],
  ['番号', '1. 表示を直す\n  2. テストを足す'],
  ...['Yes', 'No', 'Allow', 'Deny'].map(word => [word, `${word}, go ahead`]),
  ['空行案内', '確認用\n\n  Esc to cancel'],
  ['空行記号', '確認用\n\n  [y/N]'],
  ['空欄', ''],
];
function draftInput(engine, body, space = ' ', top = '────────') {
  return engine === 'claude' ? `${top}\n❯${space}${body}\n────────\n  ? for shortcuts`
    : `› ${body}\n\n  ? for shortcuts`;
}
for (const engine of ['claude', 'codex']) {
  const ai = engine === 'claude' ? '⏺' : '•';
  const work = engine === 'claude' ? '✻ Thinking…' : '◦ Working (5s • esc to interrupt)';
  for (const [shape, body] of draftShapes) {
    for (const blanks of [0, 30]) {
      for (const working of [false, true]) {
        test(`入力欄受理表: ${engine} ${shape} 空行=${blanks} 作業=${working}`, () => {
          const screen = `${ai} 結果をまとめました。\n${working ? work + '\n' : ''}${draftInput(engine, body)}` + '\n'.repeat(blanks);
          const { pane, context, setNow } = pipeline(screen);
          pane.engine = engine;
          for (let step = 0; step < 6; step++) {
            const now = 10000 + step * 10000;
            setNow(now);
            pane.lastOutputTime = step % 2 ? now - 1 : 0;
            pane.recentLines = screen;
            context.checkWaiting('pane');
            assert.equal(pane.waiting, false);
            assert.equal(pane.structuralWaiting, false);
          }
        });
      }
    }
  }
  const dialogs = [
    ...structuralRangeDialogs,
    { name: '罫線直後の番号', screen: `────────\n${engine === 'claude' ? '❯' : '›'} 1. Yes\n  2. No\nEsc to cancel` },
    ...(engine === 'codex' ? require('./fixtures/codexQuestionScreens').filter(row => row.accept) : []),
  ];
  const predecessors = [...draftShapes, ['別の確認', ''], ['通常画面', '']];
  for (const dialog of dialogs) {
    for (const [shape, body] of predecessors) {
      for (const blanks of [0, 30]) {
        for (const working of [false, true]) {
          test(`確認受理表: ${engine} ${dialog.name} 前=${shape} 空行=${blanks} 作業=${working}`, () => {
            const previous = shape === '別の確認' ? 'Allow this edit' : `${ai} 結果をまとめました。\n${draftInput(engine, body)}`;
            const { pane, context, setLive, setNow } = pipeline(previous);
            pane.engine = engine;
            pane.recentLines = previous;
            context.checkWaiting('pane');
            const screen = (working ? work + '\n' : '') + dialog.screen + '\n'.repeat(blanks);
            setLive(screen);
            // 現在画面と独立に、履歴末尾には直前の入力欄を保持する。
            pane.waitingLines = screen + '\n' + draftInput(engine, body);
            for (let step = 0; step < 6; step++) {
              const now = 20000 + step * 10000;
              setNow(now);
              pane.lastOutputTime = step % 2 ? now - 1 : 0;
              pane.recentLines = screen;
              context.checkWaiting('pane');
              assert.equal(pane.waiting, true);
              assert.equal(pane.structuralWaiting, true);
            }
          });
        }
      }
    }
  }
}

// #789: 番号付きの下書きと、返答後の案内を交互に照合する。
for (const [shape, body] of [
  ['番号と記号', '1. 表示を直す\n  2. [y/N] の表示を直す'],
  ['番号と案内', '1. 表示を直す\n  2. Esc to cancel の表示を直す'],
  ['番号と中断文', '1. 表示を直す\n  esc to interrupt の表示を直す'],
  ['番号と省略文', '1. 表示を直す\n  esc to inte… の表示を直す'],
]) {
  for (const blanks of [0, 30]) for (const working of [false, true]) {
    for (const answer of [false, true]) {
      test(`境界受理表 G1 I1: ${shape} 空行=${blanks} 作業=${working} 返答=${answer}`, () => {
        const screen = `• ${answer ? 'ご確認をお願いします。' : '結果をまとめました。'}\n`
          + (working ? '◦ Working (5s • esc to interrupt)\n' : '')
          + draftInput('codex', body) + '\n'.repeat(blanks);
        const { pane, context, setNow } = pipeline(screen);
        let beeps = 0;
        context.isPaneDisplayWaiting = t => t.waiting;
        context.shouldBeepForPaneWaiting = require('../renderer/statusState').shouldBeepForPaneWaiting;
        context.VKShell = { beep: () => beeps++ };
        for (let step = 0; step < 6; step++) {
          const now = 10000 + step * 10000;
          setNow(now);
          pane.lastOutputTime = step % 2 ? now - 1 : 0;
          pane.recentLines = screen;
          context.checkWaiting('pane');
          assert.equal(pane.waiting, answer && !working);
          assert.equal(pane.structuralWaiting, false);
        }
        if (working || !answer) assert.equal(beeps, 0);
      });
    }
  }
}

// #789: 発言の後にある確認画面の区切りを照合する。
for (const engine of ['claude', 'codex']) for (const blanks of [0, 30]) {
  for (const working of [false, true]) {
    test(`境界受理表 J1: ${engine} 空行=${blanks} 作業=${working}`, () => {
      const prompt = engine === 'claude' ? '❯' : '›';
      const ai = engine === 'claude' ? '⏺' : '•';
      const work = engine === 'claude' ? '✻ Thinking…' : '◦ Working (5s • esc to interrupt)';
      const screen = `${prompt} 調査してください\n${ai} 調べます。\n`
        + (working ? work + '\n' : '')
        + `${prompt} 1. Yes\n  2. No\nEsc to cancel\n────────` + '\n'.repeat(blanks);
      const { pane, context, setNow } = pipeline(screen);
      pane.engine = engine;
      for (let step = 0; step < 6; step++) {
        const now = 10000 + step * 10000;
        setNow(now);
        pane.lastOutputTime = step % 2 ? now - 1 : 0;
        pane.recentLines = screen;
        context.checkWaiting('pane');
        assert.equal(pane.waiting, true);
        assert.equal(pane.structuralWaiting, true);
      }
    });
  }
}

// #789: 現在画面と描き直しの断片を組み合わせる。
for (const engine of ['claude', 'codex']) for (const quote of ['[y/N]', 'Esc to cancel', 'Allow this edit']) {
  for (const blanks of [0, 30]) {
    test(`境界受理表 J2: ${engine} ${quote} 空行=${blanks}`, () => {
      const ai = engine === 'claude' ? '⏺' : '•';
      const work = engine === 'claude' ? '✻ Thinking…' : '◦ Working (5s • esc to interrupt)';
      const screen = `${ai} 調べます。\n${work}\n${draftInput(engine, '確認用\n  ' + quote)}`;
      const { pane, context, setLive, setNow } = pipeline(screen);
      pane.engine = engine;
      let beeps = 0;
      context.isPaneDisplayWaiting = t => t.waiting;
      context.shouldBeepForPaneWaiting = require('../renderer/statusState').shouldBeepForPaneWaiting;
      context.VKShell = { beep: () => beeps++ };
      for (let step = 0; step < 6; step++) {
        const now = 10000 + step * 10000;
        setNow(now);
        pane.lastOutputTime = step % 2 ? now - 1 : 0;
        pane.recentLines = '  ' + quote;
        context.checkWaiting('pane');
        assert.equal(pane.waiting, false);
        assert.equal(pane.structuralWaiting, false);
      }
      assert.equal(beeps, 0);
      const dialog = `${work}\nOverwrite? [y/N]` + '\n'.repeat(blanks);
      setLive(dialog);
      pane.waitingLines = dialog;
      pane.recentLines = 'Overwrite? [y/N]';
      setNow(80000);
      pane.lastOutputTime = 79999;
      context.checkWaiting('pane');
      assert.equal(pane.waiting, true);
      assert.equal(pane.structuralWaiting, true);
    });
  }
}

// #789: 保存済み画面の空白と上罫線をそのまま使う。
for (const file of fs.readdirSync(path.join(__dirname, 'fixtures/pane-send')).filter(file => /^claude.*\.json$/.test(file))) {
  const fixture = require('./fixtures/pane-send/' + file);
  const lines = (fixture.screen ?? fixture.lines.map(line => line.text).join('\n')).trimEnd().split('\n');
  const index = lines.findLastIndex(line => /^❯/.test(line));
  if (index < 0) continue;
  for (const space of ['\u00a0', ' ']) for (const working of [false, true]) {
    test(`境界受理表 J3: ${file} 空白=${space.charCodeAt(0)} 作業=${working}`, () => {
      assert.equal(lines[index][1], '\u00a0');
      const screen = '⏺ 結果をまとめました。\n' + (working ? '✻ Thinking…\n' : '')
        + draftInput('claude', '1. 表示を直す\n  2. [y/N] の表示を直す', space, lines[index - 1]);
      const { pane, context, setNow } = pipeline(screen);
      pane.engine = 'claude';
      for (let step = 0; step < 6; step++) {
        const now = 10000 + step * 10000;
        setNow(now);
        pane.lastOutputTime = step % 2 ? now - 1 : 0;
        pane.recentLines = screen;
        context.checkWaiting('pane');
        assert.equal(pane.waiting, false);
        assert.equal(pane.structuralWaiting, false);
      }
    });
  }
}

// #789: Codex の保存済み通常画面に案内付き下書きを組み合わせる。
for (const file of fs.readdirSync(path.join(__dirname, 'fixtures/pane-send')).filter(file => /^codex.*\.json$/.test(file) && file !== 'codex-question-live.json')) {
  const fixture = require('./fixtures/pane-send/' + file);
  const lines = (fixture.screen ?? fixture.lines.map(line => line.text).join('\n')).trimEnd().split('\n');
  const index = lines.findLastIndex(line => /^›/.test(line));
  for (const quote of ['[y/N]', 'Esc to cancel']) for (const blanks of [0, 30]) {
    for (const working of [false, true]) {
      test(`保存下書き受理表: ${file} ${quote} 空行=${blanks} 作業=${working}`, () => {
        assert.ok(index >= 0);
        const screen = lines.slice(0, index).join('\n') + '\n• 結果をまとめました。\n'
          + (working ? '◦ Working (5s • esc to interrupt)\n' : '')
          + draftInput('codex', `1. 表示を直す\n  2. ${quote} の表示を直す`) + '\n'.repeat(blanks);
        const { pane, context, setNow } = pipeline(screen);
        for (let step = 0; step < 6; step++) {
          const now = 10000 + step * 10000;
          setNow(now);
          pane.lastOutputTime = step % 2 ? now - 1 : 0;
          pane.recentLines = screen;
          context.checkWaiting('pane');
          assert.equal(pane.waiting, false);
          assert.equal(pane.structuralWaiting, false);
        }
      });
    }
  }
}
