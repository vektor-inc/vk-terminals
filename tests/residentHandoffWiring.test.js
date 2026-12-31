'use strict';
// 会話の引き継ぎ（#731）の、部品どうしの接続（設定の読み替え・statusline・ペイン間送信の拒否）を確かめる。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { normalizeLiveConfig, changedLiveKeys } = require('../utils/configLiveReload');
const { prepareBackgroundWorkSettings } = require('../utils/claudeSettingsPreset');
const { createPaneSender } = require('../utils/paneSend');
const { readStatuslinePercent } = require('../utils/residentHandoffReaders');

test('引き継ぎの基準値は、数値・数字の文字列を選択肢に寄せ、不正なら 50 にする。変わったら差分に出る', () => {
  assert.equal(normalizeLiveConfig({}).residentHandoffThresholdPercent, 50);
  assert.equal(normalizeLiveConfig({ residentHandoffThresholdPercent: '30' }).residentHandoffThresholdPercent, 30);
  assert.equal(normalizeLiveConfig({ residentHandoffThresholdPercent: 70 }).residentHandoffThresholdPercent, 70);
  for (const bad of ['45', 0, -1, 'abc', null, 99, {}]) assert.equal(normalizeLiveConfig({ residentHandoffThresholdPercent: bad }).residentHandoffThresholdPercent, 50);
  assert.deepEqual(changedLiveKeys(normalizeLiveConfig({}), normalizeLiveConfig({ residentHandoffThresholdPercent: '60' })), ['residentHandoffThresholdPercent']);
});

function presetFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-handoff-preset-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const toolsDir = path.join(root, 'tools');
  const orchestratorRoot = path.join(root, 'vk-orchestrator');
  fs.mkdirSync(toolsDir);
  fs.mkdirSync(path.join(orchestratorRoot, 'src', 'engine'), { recursive: true });
  fs.mkdirSync(path.join(orchestratorRoot, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(orchestratorRoot, 'src', 'engine', 'sensitive-output-hook.js'), '// fixture\n');
  fs.writeFileSync(path.join(toolsDir, 'node'), '#!/bin/sh\n', { mode: 0o700 });
  fs.writeFileSync(path.join(orchestratorRoot, 'package.json'), '{"name":"vk-orchestrator"}\n');
  fs.writeFileSync(path.join(orchestratorRoot, 'bin', 'vk-orchestrator.js'), '#!/usr/bin/env node\n');
  fs.mkdirSync(path.join(root, 'data'));
  return { dataDir: path.join(root, 'data'), options: { nodeSearchDirs: [toolsDir], vkOrchestratorRoot: orchestratorRoot } };
}

test('statusline は常駐エージェントの設定にだけ差し込まれ、会話の量のファイルは設定の置き場の下にある', t => {
  const f = presetFixture(t);
  const plain = prepareBackgroundWorkSettings(f.dataDir, {}, null, f.options);
  assert.equal(JSON.parse(fs.readFileSync(plain.filename, 'utf8')).statusLine, undefined);
  assert.equal(plain.contextFile, undefined);
  const resident = prepareBackgroundWorkSettings(f.dataDir, {}, null, { ...f.options, residentStatusline: true });
  const settings = JSON.parse(fs.readFileSync(resident.filename, 'utf8'));
  assert.equal(settings.statusLine.type, 'command');
  assert.match(settings.statusLine.command, /residentStatusline\.js/);
  assert.equal(resident.contextFile, path.join(resident.directory, 'context.json'));
});

// #784: 生成した設定が常駐の各起動経路まで届き、会話追跡を止めないことを確認する。
for (const route of ['new', 'resume', 'definition', 'summary', 'handoff']) {
  test(`常駐 ${route}: SessionStart と statusline の設定を CLI に渡す`, t => {
    const f = presetFixture(t);
    const prepared = prepareBackgroundWorkSettings(f.dataDir, {}, null, { ...f.options, residentStatusline: true });
    const { buildResidentArguments } = require('../utils/residentAgentFiles');
    const id = '11111111-1111-4111-8111-111111111111';
    const args = buildResidentArguments({ engine: 'claude', model: '', instructionsFile: '/role.md', supportsSnapshot: true,
      sessionId: id, conversationId: ['resume', 'definition', 'summary'].includes(route) ? id : null,
      defaultModel: 'default', definitionChanged: route === 'definition',
      handoffFile: route === 'handoff' ? '/summary.handoff' : null, backgroundWorkSettingsPath: prepared.filename });
    const settings = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf8'));
    assert.notEqual(settings.disableAllHooks, true);
    assert.match(settings.hooks.SessionStart[0].hooks[0].command, /backgroundWorkHook\.js/);
    assert.match(settings.statusLine.command, /residentStatusline\.js/);
    assert.ok(!args.some(arg => arg.includes('disableAllHooks')));
  });
}

test('statusline は使用率だけを 0600 のファイルへ書き、画面には何も出さない。読み取りは本人所有・0600 だけ', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-handoff-line-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'context.json');
  const input = JSON.stringify({ session_id: 'abc', context_window: { used_percentage: 42, context_window_size: 1000000 }, transcript_path: '/secret/path', model: { display_name: 'M' } });
  const run = spawnSync(process.execPath, [path.join(__dirname, '../utils/residentStatusline.js'), target], { input, encoding: 'utf8' });
  assert.equal(run.stdout, '');
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  const saved = fs.readFileSync(target, 'utf8');
  assert.doesNotMatch(saved, /secret|display_name/);
  assert.equal(readStatuslinePercent(target, 'abc'), 42);
  assert.equal(readStatuslinePercent(target, 'other'), null, '別の会話の値は使わない');
  fs.chmodSync(target, 0o644);
  assert.equal(readStatuslinePercent(target, 'abc'), null);
  assert.equal(readStatuslinePercent(path.join(dir, 'missing.json'), 'abc'), null);
  // 使用率がまだ無い（最初の応答の前）は、数値ではなく null。
  spawnSync(process.execPath, [path.join(__dirname, '../utils/residentStatusline.js'), target], { input: JSON.stringify({ context_window: { used_percentage: null } }) });
  fs.chmodSync(target, 0o600);
  assert.equal(readStatuslinePercent(target, null), null);
});

test('引き継ぎ中の常駐ペインへは、ペイン間送信が target-handoff で断る（入力欄へ何も書かない）', async () => {
  const writes = [];
  const send = createPaneSender({ getPty: () => ({ write: text => writes.push(text) }), getGeneration: () => 1, guard: {}, getState: () => ({ engine: 'codex' }),
    requestScreen: async () => null, isTargetHeld: id => id === '2', audit() {}, getSourceName: () => '実装', getWriteVersion: () => 0, readFile: () => Buffer.from('msg'), now: () => 1, sleep: async () => {} });
  const result = await send({ termId: '1', generation: 1, cwd: '/w', name: '実装' }, '2', 'msg');
  assert.equal(result.reason, 'target-handoff');
  assert.deepEqual(writes, []);
});

test('ペイン間送信は、画面を待つ間に引き継ぎが始まったら、本文を書かずに断る', async () => {
  const writes = [];
  let held = false;
  const state = { engine: 'claude', status: 'idle', lastOutputTime: 0, bracketedPaste: true, cursorX: 2, cursorY: 1, screenIdentifier: 'a', screenIdentifierGeneration: 1,
    lines: [{ text: '────' }, { text: '❯ ' }, { text: '────' }, { text: '? for shortcuts' }] };
  const send = createPaneSender({ getPty: () => ({ write: text => writes.push(text) }), getGeneration: () => 1, guard: { isCurrent: () => true, capture: () => null }, getState: () => ({ engine: 'codex' }),
    requestScreen: async () => { held = true; return state; }, isTargetHeld: () => held, audit() {}, getSourceName: () => '実装', getWriteVersion: () => 0, readFile: () => Buffer.from('msg'), now: () => 1_000_000, sleep: async () => {} });
  const result = await send({ termId: '1', generation: 1, cwd: '/w', name: '実装' }, '2', 'msg');
  assert.equal(result.reason, 'target-handoff');
  assert.deepEqual(writes, []);
});

test('statusline の書き込みは、リンクや他人が書けるフォルダ・リンクの置き換え先では行わず、一時ファイルは予測できない名前で排他的に作る', t => {
  const { writeContext } = require('../utils/residentStatusline');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-handoff-trust-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const good = path.join(dir, 'good');
  fs.mkdirSync(good, { mode: 0o700 });
  assert.equal(writeContext(path.join(good, 'context.json'), { percent: 1 }), true);
  assert.deepEqual(fs.readdirSync(good), ['context.json'], '一時ファイルは残らない');
  const link = path.join(dir, 'link');
  fs.symlinkSync(good, link);
  assert.equal(writeContext(path.join(link, 'context.json'), { percent: 2 }), false, 'フォルダがリンクなら書かない');
  const open = path.join(dir, 'open');
  fs.mkdirSync(open, { mode: 0o700 });
  fs.chmodSync(open, 0o777);
  assert.equal(writeContext(path.join(open, 'context.json'), { percent: 3 }), false, '他人が書けるフォルダには書かない');
  assert.equal(readStatuslinePercent(path.join(open, 'context.json'), null), null);
  const outside = path.join(dir, 'outside.txt');
  fs.writeFileSync(outside, 'keep');
  const target = path.join(good, 'context.json');
  fs.rmSync(target);
  fs.symlinkSync(outside, target);
  assert.equal(writeContext(target, { percent: 4 }), false, '置き換え先がリンクなら書かない');
  assert.equal(fs.readFileSync(outside, 'utf8'), 'keep');
  assert.equal(writeContext(path.join(good, 'other.json'), {}), false, 'context.json 以外は書かない');
});

test('完了印は要点のファイルの中だけにあり、最初の発言・依頼の文には含まれない。短い 1 行で、依頼ごとに違う', () => {
  const policy = require('../utils/residentHandoffPolicy');
  const a = '11111111-1111-4111-8111-111111111111';
  const b = '22222222-2222-4222-8222-222222222222';
  assert.match(policy.ackMark(a), /^（引き継ぎ済み [0-9a-f]{8}）$/);
  assert.notEqual(policy.ackMark(a), policy.ackMark(b));
  assert.equal(policy.firstMessageText('/tmp/x.handoff').includes(policy.ackMark(a)), false);
  assert.equal(policy.summaryRequestText(a).includes(policy.ackMark(a)), false);
  assert.ok(policy.summaryFooter(a).includes(policy.ackMark(a)));
  assert.match(policy.firstMessageText('/tmp/x.handoff'), /3 行以内/, '最初の発言で要点を短く伝える仕様は保つ');
});

// 2 回目のレビュー指摘（A7・A15・U8）の配線。実際の動きは E2E と単体テストで確かめ、ここでは配線の取りこぼしを防ぐ。
test('配線: /api/send は本文と Enter を 1 つの送信として予約し、Enter を送れなかったら成功を返さない', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  assert.match(main, /handoff\.reserveSend\(String\(termId\)\)/);
  assert.match(main, /enter-not-sent/);
  assert.doesNotMatch(main, /!residentRuntime\?\.handoff\.isHolding\(String\(termId\)\)\) \{\s*p\.write\(trailingNewline/, '待機のあとに引き継ぎの状態で Enter を捨てない');
  assert.doesNotMatch(main, /forwardInput|captureForwardTarget|forwardTargets/, '預かった入力を端末へ戻す処理は持たない');
});

test('配線: 送信後の下書きは改訂番号で判定し、前方一致で一部だけ消さない（デスクトップ・スマートフォンの通常カードと全画面）', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const mobile = fs.readFileSync(path.join(__dirname, '../renderer/mobile.js'), 'utf8');
  assert.equal((mobile.match(/clearSentDraft\(/g) || []).length, 3, '定義 1 + 通常カード + 全画面');
  assert.doesNotMatch(mobile, /clearSentText|indexOf\(sent\) === 0/);
  const view = fs.readFileSync(path.join(__dirname, '../renderer/residentHandoffView.js'), 'utf8');
  assert.doesNotMatch(view, /current\.startsWith\(value\)/);
});

test('配線: 設定画面の「ブラウザが閉じていれば開かない」分岐は、アプリ内ブラウザのホーム設定のときだけ', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const app = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
  assert.match(app, /if \(focusFieldKey === INTERNAL_BROWSER_HOME_KEY && \(!internalBrowserOpen \|\| internalBrowserSidebar\.closest\('\[inert\]'\)\)\)/);
  assert.doesNotMatch(app, /if \(focusFieldKey && \(!internalBrowserOpen/);
});

test('配線（3 回目）: 分けて送る Enter は PTY と CLI の世代の両方が一致するときだけ送り、貼り付け中の送信は後始末を待ち、下書きは共有の入れ物に持つ', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  assert.match(main, /agentGenerations\.get\(String\(termId\)\) === sentGeneration/);
  assert.match(main, /ptys\.get\(String\(termId\)\) === p && agentGenerations/);
  assert.match(main, /first\.reason === 'requesting-summary'/);
  assert.match(main, /first\.settled\.then/);
  assert.match(main, /status === 'unconfirmed'/);
  const app = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
  assert.match(app, /draft: residentHandoffDraft\(agentId\)/);
  assert.doesNotMatch(app, /getDraft|setDraft/);
  const mobile = fs.readFileSync(path.join(__dirname, '../renderer/mobile.js'), 'utf8');
  assert.match(mobile, /watchDraft\(inp, "card:" \+ termId\)/);
  assert.match(mobile, /watchDraft\(input, "full:" \+ id\)/);
  assert.match(mobile, /var drafts = \{\}/);
});

test('A5・U14: 「今すぐやり直す」の IPC は retryNow の結果をそのまま返し、実行環境が無い・例外のときも理由つきで返す。ほかの IPC も結果を捨てない', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const block = source.slice(source.indexOf("ipcMain.handle('resident-agents:handoff-retry'"));
  const handler = block.slice(0, block.indexOf('\n});') + 4);
  assert.match(handler, /async \(event, id\)/);
  assert.match(handler, /return await residentRuntime\.handoff\.retryNow\(id\)/, 'retryNow の結果を返す');
  assert.match(handler, /reason: 'unavailable'/, '実行環境が無いとき');
  assert.match(handler, /catch[\s\S]*reason: 'failed'/, '例外のとき');
  assert.doesNotMatch(handler, /return true/, '結果を捨てて true を返さない');
  for (const name of ['handoff-take-held', 'handoff-send-now', 'handoff-pending-add']) {
    const start = source.indexOf(`'resident-agents:${name}'`);
    assert.ok(start > 0, name);
    assert.match(source.slice(start, start + 700), /return /, `${name} は結果を返す`);
  }
});

test('配線: 引き継ぎを始める判定は、会話の記録の判定に加えて保存先の確認を通り、端末への打鍵・貼り付けは要素のイベントから知らせを下ろす（onData からは下ろさない）', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  assert.match(main, /canStart: async record => \(await residentAdapter\.handoffReaders\.canStart\(record\)\) === true && handoffFiles\.canUse\(\)/);
  const app = fs.readFileSync(path.join(__dirname, '../renderer/app.js'), 'utf8');
  assert.match(app, /element\.addEventListener\('keydown', ev => \{ if \(ResidentHandoffView\.isUserKeystroke\(ev\)\) noteUserTerminalInput\(\); \}, true\)/);
  assert.match(app, /element\.addEventListener\('paste', noteUserTerminalInput, true\)/);
  const onData = app.slice(app.indexOf('term.onData((data) => {'), app.indexOf('term.onData((data) => {') + 200);
  assert.doesNotMatch(onData, /acknowledgeInput/, 'onData は端末の自動応答も流れるため、判定に使わない');
});

test('配線: 相談ルームの終了の待ちは、通常の終了・再起動・組み込みのホストの入口が、同じ処理（drainResidentRoom）を使う', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  assert.match(main, /function drainResidentRoom\(\)/);
  assert.match(main, /unlimited: \(\) => internalBrowserData\.stopImport\(\),/, '取り込みは、上限を付けずに待つ');
  assert.match(main, /drainRoom: \(\) => drainResidentRoom\(\)/, '設定・自己更新からの再起動');
  assert.match(main, /setExitPreparer\(\(\) => drainResidentRoom\(\)\.finally\(saveStopRecordsBeforeExit\)\)/, '組み込みのホストの入口');
  assert.match(main, /drainResidentRoom\(\)\.finally\(\(\) => \{ residentRoomDrained = true; app\.quit\(\); \}\)/, '通常の終了');
  assert.equal((main.match(/residentRoom\.close\(\)/g) || []).length, 1, '相談ルームの終了手続きの呼び出しは 1 か所');
  assert.doesNotMatch(main, /settleStop|beforeResume/, '再開の前の保存待ちは持たない');
});
