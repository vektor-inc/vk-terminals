'use strict';
// 起動し直しの間の入力の固定（#840）の、判定・画面の文言・読み上げ・ほかの送信の入口。
// ランタイムと端末の入力を通した確認は residentAgentRestartOrder.test.js。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const holds = require('../utils/residentRestartHold');
const View = require('../renderer/residentHandoffView');
const { statusKey, STATUS, createResidentSidebar } = require('../renderer/residentSidebar');
const { createPaneSender, REASONS } = require('../utils/paneSend');

const entry = () => ({ desired: { engine: 'claude' }, record: { stopped: false, failures: 0, status: 'running', engine: 'claude' }, token: 'new', liveConfirmed: true, needsRestart: false });

// 固定中の端末への入力の、受理する形・受理しない形と期待結果（#840）。
// [説明, 入力, 画面が貼り付けと識別したか, 起動コマンドの前, 起動コマンドのあと]。'pass:x' は x を端末へ書く。
const same = (name, data, expected) => [name, data, false, expected, expected];
const BEL = '\x07';
const ST = '\x1b\\';
const COLOR = '\x1b]11;rgb:1e1e/1e1e/1e1e';
const reply = (name, data) => same(name, data, `pass:${data}`);
const notification = (name, data) => [name, data, false, 'drop', `pass:${data}`];
const INPUT_TABLE = [
  // 端末の問い合わせへの返事
  reply('カーソル位置', '\x1b[12;1R'),
  reply('カーソル位置（DEC 形式）', '\x1b[?12;1R'),
  reply('モードの状態', '\x1b[?2004;1$y'),
  reply('端末の状態', '\x1b[0n'),
  reply('端末の属性 1', '\x1b[?1;2c'),
  reply('端末の属性 2', '\x1b[>0;276;0c'),
  reply('キーボードの方式', '\x1b[?0u'),
  reply('色（BEL 終端）', `\x1b]10;rgb:ffff/ffff/ffff${BEL}`),
  reply('色（ST 終端）', `${COLOR}${ST}`),
  reply('返事が 2 つ', `\x1b[12;1R${COLOR}${ST}`),
  // フォーカス・マウスの通知は、起動コマンドを書いたあとだけ通す
  notification('フォーカス', '\x1b[I'),
  notification('フォーカスが外れた', '\x1b[O'),
  notification('マウス（SGR 形式）', '\x1b[<0;1;1M'),
  notification('マウス（X10 形式）', '\x1b[M !!'),
  // 返事と通知が 1 通にまとまったら、分けて判定する
  ['返事と通知', '\x1b[I\x1b[12;1R', false, 'pass:\x1b[12;1R', 'pass:\x1b[I\x1b[12;1R'],
  // 形の違う色の返事は、返事として扱わない
  same('色の返事の形ではない文字列', `\x1b]10;abc${BEL}`, 'hold'),
  same('色の返事の中の改行', `\x1b]10;rgb:ffff/ffff/ffff\nabc${BEL}`, 'hold'),
  same('色の返事の終端なし', COLOR, 'hold'),
  same('色の返事の後ろに文字', `${COLOR}${BEL}abc`, 'hold'),
  same('返事の前に文字', 'abc\x1b[12;1R', 'hold'),
  same('通知の形の中の改行', '\x1b[M\r\r\r', 'drop'),
  // 利用者の入力
  same('文字', 'a', 'hold'),
  same('文字と Enter', 'echo a\r', 'hold'),
  same('Backspace', '\x7f', 'hold'),
  same('Enter', '\r', 'drop'),
  same('Ctrl+C', '\x03', 'drop'),
  same('Ctrl+D', '\x04', 'drop'),
  same('Esc', '\x1b', 'drop'),
  same('矢印', '\x1b[A', 'drop'),
  same('空の入力', '', 'drop'),
  // 画面が貼り付けと識別した入力は、形にかかわらず端末へ書かない
  ['貼り付けた改行入りの文', 'a\nb', true, 'hold', 'hold'],
  ['貼り付けた色の返事の形', `${COLOR}${BEL}`, true, 'hold', 'hold'],
  ['貼り付けた色の返事の形と改行', `\x1b]10;\nabc\n${BEL}`, true, 'hold', 'hold'],
  ['貼り付けたカーソル位置の形', '\x1b[12;1R', true, 'hold', 'hold'],
  ['貼り付けた通知の形', '\x1b[I', true, 'hold', 'hold'],
  ['貼り付けの印で囲まれた返事の形', `\x1b[200~${COLOR}${BEL}\x1b[201~`, false, 'hold', 'hold'],
];

test('固定中の端末への入力: 返事と通知は形まで確かめて通し、貼り付けは通さず、文字は欄へ預かる', () => {
  const held = entry();
  holds.beginRestartHold(held, 'exit', 0);
  for (const [name, data, paste, before, after] of INPUT_TABLE) {
    for (const [commandWritten, expected] of [[false, before], [true, after]]) {
      held.restartHold.commandWritten = commandWritten;
      const result = holds.restartInputRoute(held, data, { paste });
      assert.equal(result.route === 'pass' ? `pass:${result.data}` : result.route, expected, `${name} / 起動コマンドの${commandWritten ? 'あと' : '前'}`);
    }
  }
});

test('自動の再試行は、固定を始めた時刻を保ち、起動の確認だけをやり直す', () => {
  const held = entry();
  holds.beginRestartHold(held, 'definition', 100);
  Object.assign(held.restartHold, { token: 'x', liveAt: 200, commandWritten: true });
  holds.beginRestartHold(held, 'exit', 5000);
  assert.deepEqual(held.restartHold, { since: 100, cause: 'definition', token: null, liveAt: null, lostSight: false, commandWritten: false, checking: false });
});

test('画面へ渡す値: 失敗の上限で固定を終え、切り替える前の会話が残るエンジンだけを渡す', () => {
  const held = { ...entry(), desired: { engine: 'codex' } };
  holds.beginRestartHold(held, 'definition', 0);
  Object.assign(held.record, { status: 'error', failures: 3, previousConversation: { engine: 'claude', conversationId: 'secret-id' } });
  holds.closeEndedRestartHold(held, 3);
  assert.equal(held.restartHold, null);
  assert.deepEqual(holds.restartView(held, { now: 1, maxFailures: 3 }), { restartFailed: { keptEngine: 'claude' } });
  held.desired = { engine: 'claude' };
  assert.deepEqual(holds.restartView(held, { now: 1, maxFailures: 3 }), { restartFailed: { keptEngine: null } });
  held.record.stopped = true;
  assert.deepEqual(holds.restartView(held, { now: 1, maxFailures: 3 }), {});
});

const state = extra => ({ id: 'one', name: 'R', status: 'running', liveConfirmed: true, termId: '5', ...extra });
const restarting = (stage = 'restarting', cause = 'definition', extra = {}) => state({ restartHold: { stage, cause }, ...extra });

test('帯の文言は、段階と理由で分ける', () => {
  const T = View.RESTART_TEXT;
  const model = (...args) => View.bandModel(restarting(...args));
  assert.deepEqual([model().title, model().text], [T.title, T.definitionText]);
  assert.equal(model('restarting', 'exit').text, T.exitText);
  assert.equal(model('restarting', 'other').text, T.otherText);
  assert.deepEqual([model('slow').title, model('slow').text, model('slow').kind], [T.slowTitle, T.slowText, 'progress']);
  assert.deepEqual([model('unconfirmed').title, model('unconfirmed').text, model('unconfirmed').kind], [T.unconfirmedTitle, T.unconfirmedText, 'unconfirmed']);
});

test('異常の表示でも固定がある間は、帯は段階の文（15 秒超・120 秒超）を出す', () => {
  const T = View.RESTART_TEXT;
  const model = stage => View.bandModel(restarting(stage, 'definition', { status: 'error', reason: 'pane-unconfirmed' }));
  assert.deepEqual([model('slow').title, model('slow').text], [T.slowTitle, T.slowText]);
  assert.deepEqual([model('unconfirmed').title, model('unconfirmed').text], [T.unconfirmedTitle, T.unconfirmedText]);
});

test('帯の優先順位: 停止・引き継ぎ中は起動し直しより優先し、起動し直しの間は引き継ぎの失敗の知らせを隠す', () => {
  assert.equal(View.bandModel(restarting('restarting', 'exit', { status: 'stopping' })), null);
  assert.equal(View.bandModel(restarting('restarting', 'exit', { handoff: { phase: 'summarizing' } })).title, View.TEXT.summarizingTitle);
  const noticed = restarting('restarting', 'exit', { handoffNotice: 'request-failed' });
  assert.equal(View.bandModel(noticed).title, View.RESTART_TEXT.title);
  assert.equal(View.cardFailureText(noticed), '');
});

test('起動し直せなかった帯は、理由を出し、会話が残るときだけ案内と「定義を開く」を添える', () => {
  const failed = keptEngine => View.bandModel(state({ status: 'error', error: '起動できませんでした', restartFailed: { keptEngine } }));
  assert.deepEqual([failed(null).title, failed(null).text, failed(null).definition], [View.RESTART_TEXT.failedTitle, '起動できませんでした', undefined]);
  assert.equal(failed('claude').text, '起動できませんでした\n元の会話は残っています。エンジンを Claude Code に戻して保存すると、続きから始められます。');
  assert.equal(failed('claude').definition, true);
});

test('下の欄は、起動し直しの間は文字が打たれてから出し、「済んだら送る」にする', () => {
  assert.equal(View.dockModel(restarting(), false, false), null);
  assert.deepEqual(View.dockModel(restarting(), true, false), { compose: true, switching: true, pending: [], overflow: false, restart: true });
  assert.deepEqual(View.dockModel(state(), true, false), { compose: true, switching: false, pending: [], overflow: false });
});

test('見出しとカードは「起動し直し中」。異常・停止・引き継ぎ中はそちらを出す', () => {
  assert.equal(statusKey(restarting(), null), 'restarting');
  assert.equal(statusKey(restarting('restarting', 'exit', { status: 'starting' }), null), 'restarting');
  assert.equal(STATUS.restarting.label, '起動し直し中');
  assert.equal(statusKey(restarting('restarting', 'exit', { status: 'error' }), null), 'error');
  assert.equal(statusKey(restarting('restarting', 'exit', { status: 'stopped' }), null), 'stopped');
  assert.equal(statusKey(restarting('restarting', 'exit', { handoff: { phase: 'switching' } }), null), 'handoff');
});

async function sidebarFixture(t, { visible = true } = {}) {
  const { JSDOM } = require('jsdom');
  const { window } = new JSDOM('<body></body>');
  t.after(() => window.close());
  const agents = [{ id: 'one', engine: 'claude', model: '', name: 'R', role: '役', persona: '', knowledge: [] }];
  const sidebar = createResidentSidebar({
    document: window.document,
    ipc: { async invoke(channel) {
      if (channel === 'resident-agents:read') return { agents };
      if (channel === 'resident-agents:availability') return { supported: true };
      return [state()];
    } },
    getPane: () => ({ paneId: 'p', displayStatus: 'idle', label: '待機中', visible }), getShownPaneId: () => null, openEditor() {},
    createHeader: (section, { controls }) => { const header = window.document.createElement('header'); header.append(...controls); return { header }; },
  });
  window.document.body.append(sidebar.section);
  await sidebar.load();
  const said = [];
  const live = window.document.getElementById('resident-agents-live');
  new window.MutationObserver(() => { if (live.textContent) said.push(...live.textContent.split('。').filter(Boolean)); })
    .observe(live, { childList: true, characterData: true, subtree: true });
  const change = value => sidebar.applyChanged(value);
  // 読み上げは間隔を空けてまとめて入るので、反映を待ってから読んだ文を返す。
  const heard = async () => { await new Promise(resolve => setTimeout(resolve, 2500)); return said.filter(text => text.startsWith('R')); };
  return { heard, change };
}

test('読み上げ: 開始・時間がかかっていること（1 回）・完了', async t => {
  const f = await sidebarFixture(t);
  await f.change(restarting());
  await f.change(restarting('slow'));
  await f.change(restarting('slow'));
  await f.change(state());
  assert.deepEqual(await f.heard(), ['Rを起動し直しています', 'Rの起動に時間がかかっています', 'Rを起動し直しました']);
});

test('読み上げ: ペインを表示していなければ開始も完了も読まず、預かった文があれば完了だけ読む', async t => {
  const f = await sidebarFixture(t, { visible: false });
  await f.change(restarting());
  await f.change(state());
  assert.deepEqual(await f.heard(), []);
  await f.change(restarting());
  await f.change(state({ pendingTexts: [{ id: 'p', text: 'x' }] }));
  assert.deepEqual(await f.heard(), ['Rを起動し直しました']);
});

test('ペイン間送信は、起動し直している常駐のペインへ target-restarting で断る（何も書かない）', async () => {
  const writes = [];
  const send = createPaneSender({ getPty: () => ({ write: text => writes.push(text) }), getGeneration: () => 1, guard: {}, getState: () => ({ engine: 'codex' }),
    requestScreen: async () => null, isTargetHeld: () => 'restarting', audit() {}, getSourceName: () => '実装', getWriteVersion: () => 0, readFile: () => Buffer.from('msg'), now: () => 1, sleep: async () => {} });
  const result = await send({ termId: '1', generation: 1, cwd: '/w', name: '実装' }, '2', 'msg');
  assert.equal(result.reason, 'target-restarting');
  assert.equal(REASONS['target-restarting'], '送信先の常駐エージェントは、起動し直しています。済んでから、もう一度送ってください。');
  assert.deepEqual(writes, []);
});

test('POST /api/send は、起動し直しの間は何も書かず 409 resident-restart-in-progress を返す', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const from = source.indexOf("    if (req.method === 'POST' && url.pathname === '/api/send') {");
  const block = source.slice(from, source.indexOf("\n    if (req.method === ", from + 10));
  const written = [];
  const response = {};
  const context = {
    console, isForbiddenOrigin: () => false, readJsonBody: (req, res, max, done) => done(JSON.stringify({ termId: '5', input: 'ls' })),
    residentRuntime: { handoff: { reserveSend: () => ({ ok: false, reason: 'restarting' }) } },
    ptys: new Map([['5', { write: data => written.push(data) }]]),
  };
  vm.createContext(context);
  vm.runInContext(`(function (req, res, url) {\n${block}\n})`, context)({ method: 'POST' },
    { writeHead: status => { response.status = status; }, end: body => { response.body = JSON.parse(body); } }, { pathname: '/api/send' });
  assert.equal(response.status, 409);
  assert.deepEqual({ ...response.body }, { error: 'resident-restart-in-progress', message: '常駐エージェントを起動し直しています。数秒待ってから、もう一度送ってください。' });
  assert.deepEqual(written, []);
});

test('スマートフォンは、起動し直しの 409 に専用の文を出す', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'renderer/mobile.js'), 'utf8');
  assert.match(source, /body\.error === "resident-restart-in-progress" \? RESIDENT_RESTART_SEND_ERROR_MESSAGE/);
  assert.match(source, /送信できませんでした。常駐エージェントを起動し直しています。数秒待ってから、もう一度送ってください/);
});

test('「定義を開く」で開いた画面を閉じると、押したボタンへ戻り、ボタンが出ていなければ端末へ移る', async t => {
  const { JSDOM } = require('jsdom');
  const { window } = new JSDOM('', { runScripts: 'outside-only' });
  t.after(() => window.close());
  window.structuredClone = structuredClone;
  window.eval(fs.readFileSync(require.resolve('../renderer/residentAgents'), 'utf8'));
  const agent = { id: 'one', name: '担当', engine: 'claude', model: '', role: '実装', persona: '', knowledge: [] };
  const open = window.VKResidentAgents.create({
    ipc: { async invoke() { return { agents: [agent] }; } },
    focusTraps: { activate: () => () => {} }, escapeLayers: { register: () => () => {} },
    createSingleOpenGuard: () => ({ protect: task => task({ release() {}, setFailureCleanup() {} }) }),
    models: require('../renderer/claudeModel'),
  });
  const doc = window.document;
  const button = doc.body.appendChild(doc.createElement('button'));
  let shown = true;
  button.getClientRects = () => (shown ? [{}] : []);
  let terminal = 0;
  const closeAfterOpen = async () => {
    await open('one', { returnFocus: button, fallbackFocus: () => { terminal++; } });
    doc.querySelector('.resident-close').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(doc.querySelector('.resident-overlay'), null);
  };
  await closeAfterOpen();
  assert.deepEqual([doc.activeElement === button, terminal], [true, 0]);
  button.blur();
  shown = false; // 保存して、帯のボタンが隠れた。
  await closeAfterOpen();
  assert.deepEqual([doc.activeElement === button, terminal], [false, 1]);
  const app = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
  assert.match(app, /onOpenDefinition: \(\) => openResidentAgents\(agentId, \{ returnFocus: band\.definition, fallbackFocus: \(\) => t\.term\?\.focus\(\) \}\)/);
});
