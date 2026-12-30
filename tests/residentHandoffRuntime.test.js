'use strict';
// 常駐エージェントの会話の引き継ぎ（#731）を、常駐ランタイムの周期の確認（tick）として通して確かめる。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createResidentRuntime, definitionHash, MAX_FAILURES } = require('../utils/residentAgentRuntime');
const { createResidentPaneStop } = require('../utils/residentPaneStop');
const { MAX_HANDOFF_FAILURES, VISIBLE_QUIET_MS, SUMMARY_TIMEOUT_MS, CONFIRM_TIMEOUT_MS } = require('../utils/residentHandoffPolicy');

const ORIGINAL = '11111111-1111-4111-8111-111111111111';
const NEW_CONVERSATION = '33333333-3333-4333-8333-333333333333';
const agent = (engine = 'claude') => ({ id: 'one', engine, model: '', name: 'one', role: '実装', persona: '', knowledge: [] });
const idle = (engine = 'claude', extra = {}) => ({ engine, status: 'idle', lastOutputTime: 0, lastInputTime: 0, visible: false, bracketedPaste: true, cursorX: 2, cursorY: engine === 'claude' ? 1 : 0,
  lines: [...(engine === 'claude' ? [{ text: '────' }] : []), { text: `${engine === 'claude' ? '❯' : '›'} ` }, { text: '────' }, { text: '? for shortcuts' }], ...extra });
const tick = runtime => runtime.tick();

function fixture({ engine = 'claude', stored = null, overrides = {}, deps = {} } = {}) {
  const records = new Map(stored ? [[stored.id, { ...stored }]] : []);
  const calls = { launches: [], stops: [], requests: [], saved: [], removed: [], delivered: [], notifications: [], completion: [], swept: [], states: [] };
  const state = { time: 200_000, live: true, screen: idle(engine), percent: 60, summary: { ok: false, reason: 'missing' }, seen: false,
    threshold: 50, screenCurrent: true, launchFails: false, failAll: false, pending: [], deliver: 'delivered', requestSent: 'delivered', humanChanged: false,
    saveFails: false, missingOriginal: false, completion: [], requestGate: null, beforeStopGate: null, terminateGate: null, measureGate: null, stopFails: false, removeFails: false, saveFailsStop: false };
  const handoff = {
    threshold: () => state.threshold,
    measure: async () => { if (state.measureGate) await state.measureGate; return state.percent === null ? null : { percent: state.percent, source: 'test' }; },
    requestSummary: async request => { calls.requests.push(request); if (state.requestGate) await state.requestGate; return state.requestSent === true ? 'delivered' : state.requestSent === false ? 'not-sent' : state.requestSent; },
    readSummary: async () => state.summary,
    saveSummary: (id, requestId, text) => { calls.saved.push(text); return `/data/${id}-${requestId}.handoff`; },
    removeSummaries: (id, keep) => calls.removed.push(keep),
    completionSeen: async request => { calls.completion.push(request); return state.seen; },
    deliverText: async ({ text, shouldContinue }) => { if (!shouldContinue()) return 'not-sent'; calls.delivered.push(text); return state.deliver; },
    humanInput: { mark: () => 0, changedSince: () => state.humanChanged },
    sweepOrphans: ids => calls.swept.push(ids),
    pending: {
      setState: (id, itemId, value) => { calls.states.push([itemId, value]); state.pending = state.pending.map(item => (item.id === itemId ? { ...item, state: value } : item)); },
      list: () => state.pending.map(item => ({ ...item })),
      add: (id, text) => { const item = { id: `item-${state.pending.length + 1}`, text, at: 1 }; state.pending.push(item); return { ok: true, item }; },
      remove: (id, itemId) => { if (state.removeFails) throw new Error('disk error'); state.pending = state.pending.filter(item => item.id !== itemId); },
    },
    retryWait: async ms => { state.time += ms; },
    ...deps,
  };
  const options = {
    files: { read: id => (records.has(id) ? { ...records.get(id) } : null), save: record => { if (state.saveFails && record.handoff?.candidateToken) throw new Error('disk full'); if (state.saveFailsStop && record.stopped) throw new Error('disk full'); records.set(record.id, JSON.parse(JSON.stringify(record))); }, remove: id => records.delete(id) },
    launch: async request => {
      if (request.requireConversation && state.missingOriginal) throw Object.assign(new Error('missing'), { reason: 'conversation-missing' });
      if (request.termId) {
        if (request.canRestart && !request.canRestart()) return { cancelled: true };
        if (request.handoffFile && state.beforeStopGate) await state.beforeStopGate;
        if (request.beforeTerminate && request.beforeTerminate() !== true) return { cancelled: true };
        if (state.terminateGate) await state.terminateGate; // 旧 CLI の終了を待つ間
        calls.terminated = (calls.terminated || 0) + 1;
        await options.stop({ termId: request.termId });
        request.onPane?.(request.termId); // 実際のアダプターと同じく、旧 CLI の終了のあとに持ち主を新しい起動票へ切り替える。
        if (!request.isCurrent()) return { termId: request.termId, conversationId: request.conversationId };
      } else request.onPane?.('1');
      calls.launches.push(request);
      if (state.failAll) throw Object.assign(new Error('cannot reopen'), { reason: 'launch-failed' });
      if (state.launchFails && request.handoffFile) throw Object.assign(new Error('launch failed'), { residentCliStopped: true });
      return { termId: request.termId || '1', conversationId: request.handoffFile ? (request.candidateSessionId || NEW_CONVERSATION) : request.conversationId || ORIGINAL };
    },
    stop: async request => { calls.stops.push(request); if (state.stopFails) throw Object.assign(new Error('stop failed'), { residentStopFailed: true }); },
    restore: async () => null,
    screen: async () => state.screen,
    isScreenCurrent: () => state.screenCurrent,
    alive: async () => state.live,
    now: () => state.time,
    notify: value => calls.notifications.push(value),
    handoff,
    ...overrides,
  };
  const runtime = createResidentRuntime(options);
  const view = () => runtime.states()[0];
  return { runtime, calls, state, records, view, options };
}
async function started(settings = {}) {
  const f = fixture(settings);
  await f.runtime.reconcile({ agents: [agent(settings.engine)], error: '' });
  return f;
}

test('量が基準に達していて待機中で入力欄が空なら、要点を頼んで段階 1/2 になる', async () => {
  const f = await started();
  await tick(f.runtime);
  assert.equal(f.calls.requests.length, 1);
  assert.match(f.calls.requests[0].text, /VK_HANDOFF_BEGIN [0-9a-f-]{36}/);
  assert.equal(f.view().handoff.phase, 'summarizing');
  assert.equal(f.view().handoff.requestId, undefined, '依頼の識別子は画面へ出さない');
  assert.equal(f.calls.launches.length, 1, '元の会話はまだ止めない');
});

test('量が基準に満たない・測れないときは始めない（両エンジン）', async () => {
  for (const engine of ['claude', 'codex']) {
    const low = await started({ engine });
    low.state.percent = 49.9;
    await tick(low.runtime);
    assert.equal(low.calls.requests.length, 0, `${engine}: 基準未満`);
    low.state.percent = null;
    low.state.time += 20_000;
    await tick(low.runtime);
    assert.equal(low.calls.requests.length, 0, `${engine}: 測れない回は判定しない`);
    low.state.percent = 50;
    low.state.time += 20_000;
    await tick(low.runtime);
    assert.equal(low.calls.requests.length, 1, `${engine}: ちょうど基準は達したものとして始める`);
  }
});

test('処理中・入力待ち・裏作業・書きかけ・変換中・入力欄不明では始めない', async () => {
  const blocked = [
    idle('claude', { status: 'running' }), idle('claude', { status: 'waiting' }), idle('claude', { backgroundWorkRunning: true }),
    idle('claude', { composing: true }), idle('claude', { bracketedPaste: false }), null,
    { ...idle('claude'), cursorX: 6, lines: [{ text: '────' }, { text: '❯ 書きかけ' }, { text: '────' }, { text: '? for shortcuts' }] },
  ];
  for (const screen of blocked) {
    const f = await started();
    f.state.screen = screen;
    await tick(f.runtime);
    assert.equal(f.calls.requests.length, 0);
    assert.equal(f.view().handoff, null);
  }
});

test('表示中のペインは最後の出力と最後の入力の両方から 60 秒待ち、しまっているペインはすぐ始める', async () => {
  const f = await started();
  f.state.screen = idle('claude', { visible: true, lastOutputTime: f.state.time - 1000, lastInputTime: 0 });
  await tick(f.runtime);
  assert.equal(f.calls.requests.length, 0, '最後の出力から 60 秒未満');
  f.state.time += 20_000;
  f.state.screen = idle('claude', { visible: true, lastOutputTime: 0, lastInputTime: f.state.time - (VISIBLE_QUIET_MS - 1) });
  await tick(f.runtime);
  assert.equal(f.calls.requests.length, 0, '最後の入力から 60 秒未満');
  f.state.time += 20_000;
  f.state.screen = idle('claude', { visible: true, lastOutputTime: 0, lastInputTime: 0 });
  await tick(f.runtime);
  assert.equal(f.calls.requests.length, 1, '両方から 60 秒たった');
  const stashed = await started();
  stashed.state.screen = idle('claude', { visible: false, lastOutputTime: stashed.state.time - 1500, lastInputTime: stashed.state.time - 1500 });
  await tick(stashed.runtime);
  assert.equal(stashed.calls.requests.length, 1, 'しまっていればすぐ');
});

test('要点が届いたら元の会話を終了して新しい会話を始め、最初の応答を確かめて確定する', async () => {
  const f = await started();
  await tick(f.runtime);
  f.state.summary = { ok: true, text: '決まったこと: A' };
  await tick(f.runtime);
  assert.deepEqual(f.calls.saved, ['決まったこと: A']);
  assert.equal(f.calls.launches.length, 2);
  assert.equal(f.calls.launches[1].conversationId, null, '新しい会話は会話 ID を渡さずに始める');
  assert.match(f.calls.launches[1].handoffFile, /\.handoff$/);
  assert.equal(f.view().handoff.phase, 'switching');
  const saved = f.records.get('one').handoff;
  assert.equal(f.view().conversationId, ORIGINAL, '確定するまで、元の会話の ID は書き換えない');
  assert.equal(saved.previousConversationId, ORIGINAL);
  assert.equal(saved.candidateId, f.calls.launches[1].candidateSessionId, '候補の会話 ID を保存している');
  assert.ok(saved.candidateToken, '旧 CLI を終了する前に、候補のトークンを保存している');
  f.state.seen = true;
  await tick(f.runtime);
  assert.equal(f.view().conversationId, saved.candidateId, '確定した時点で新しい会話の ID になる');
  assert.equal(f.calls.completion.at(-1).record.conversationId, saved.candidateId, '完了印は候補の会話で確かめる');
  assert.equal(f.view().handoff, null);
  assert.equal(f.view().handoffNotice, 'done');
  assert.equal(f.view().failures, 0);
  assert.equal(f.records.get('one').handoff, undefined);
});

test('段階 1/2 の途中に文字・貼り付け・変換の開始があれば取りやめ、矢印やスクロールでは取りやめない', async () => {
  const navigation = await started();
  await tick(navigation.runtime);
  for (const key of ['\x1b[A', '\x1b[B', '\x1bOA', '\x1b[<64;10;5M', '\x1b[I']) navigation.runtime.handoff.noteUserInput('1', key);
  await tick(navigation.runtime);
  assert.equal(navigation.view().handoff.phase, 'summarizing');
  for (const input of ['a', 'あ', '\x1b[200~貼り付け\x1b[201~', '\r', '\x7f']) {
    const f = await started();
    await tick(f.runtime);
    f.runtime.handoff.noteUserInput('1', input);
    await tick(f.runtime);
    assert.equal(f.view().handoff, null, JSON.stringify(input));
    assert.equal(f.view().handoffNotice, 'cancelled');
    assert.equal(f.view().handoffFailures, undefined, '取りやめは失敗に数えない');
    assert.equal(f.calls.stops.length, 0);
  }
  const composing = await started();
  await tick(composing.runtime);
  composing.state.screen = idle('claude', { composing: true });
  await tick(composing.runtime);
  assert.equal(composing.view().handoffNotice, 'cancelled');
});

test('取りやめの案内は、次に文を送ると消える。取りやめたあともしばらくは始め直さない', async () => {
  const f = await started();
  await tick(f.runtime);
  f.runtime.handoff.noteUserInput('1', 'x');
  await tick(f.runtime);
  assert.equal(f.view().handoffNotice, 'cancelled');
  f.state.time += 20_000;
  await tick(f.runtime);
  assert.equal(f.calls.requests.length, 1, '60 秒たつまで始め直さない');
  f.runtime.handoff.noteUserInput('1', 'y');
  assert.equal(f.view().handoffNotice, 'cancelled', '文字だけでは消えない');
  f.runtime.handoff.noteUserInput('1', '\r');
  assert.equal(f.view().handoffNotice, null);
});

test('元の会話の終了の直前に画面が取り直されただけなら、終了せず取りやめの案内も出さず、画面を取り直してやり直す', async () => {
  const f = await started();
  await tick(f.runtime);
  f.state.summary = { ok: true, text: '要点' };
  f.state.screenCurrent = false; // ペインの表示・サイズの変更などで、取った画面の照合が外れた（利用者の入力ではない）
  await tick(f.runtime);
  assert.equal(f.calls.stops.length, 0, '元の会話は止めない');
  assert.equal(f.view().handoffNotice, null, '取りやめの案内は出さない');
  assert.equal(f.view().handoff?.phase, 'summarizing', '要点の確認へ戻る');
  assert.equal(f.view().conversationId, ORIGINAL);
  f.state.screenCurrent = true;
  await tick(f.runtime);
  assert.equal(f.view().handoff?.phase, 'switching', '画面を取り直して段階 2/2 へ進む');
});

test('元の会話の終了の直前に文字の入力があったときは、終了せずに取りやめる', async () => {
  const f = await started();
  await tick(f.runtime);
  f.state.summary = { ok: true, text: '要点' };
  f.state.humanChanged = true;
  await tick(f.runtime);
  assert.equal(f.calls.stops.length, 0);
  assert.equal(f.view().handoff, null);
  assert.equal(f.view().handoffNotice, 'cancelled');
  assert.equal(f.view().conversationId, ORIGINAL);
});

test('#827 元の会話の終了の直前に外部指定の入力待ち・裏の作業が始まったら、終了せず、収まってからやり直す', async () => {
  for (const held of ['external', 'background-work']) {
    let hold = null;
    const f = await started({ overrides: { restartHold: () => hold } });
    await tick(f.runtime);
    f.state.summary = { ok: true, text: '要点' };
    hold = held;
    await tick(f.runtime);
    assert.equal(f.calls.stops.length, 0, held);
    assert.equal(f.view().handoff.phase, 'summarizing', held);
    hold = null;
    await tick(f.runtime);
    assert.equal(f.calls.stops.length, 1, held);
  }
});

test('段階 2/2 の間は入力の入口が止められ、預かった文は確定後に新しい会話へ届く。書きかけの文は自動で送らない', async () => {
  const f = await started();
  await tick(f.runtime);
  assert.equal(f.runtime.handoff.isHolding('1'), false, '段階 1/2 では入力を止めない');
  assert.deepEqual(f.runtime.handoff.addPending('one', '先に頼みたいこと'), { ok: false, reason: 'not-switching' });
  f.state.summary = { ok: true, text: '要点' };
  await tick(f.runtime);
  assert.equal(f.runtime.handoff.isHolding('1'), true);
  assert.equal(f.runtime.handoff.addPending('one', '終わったら送って').ok, true);
  assert.deepEqual(f.view().pendingTexts.map(item => item.text), ['終わったら送って']);
  assert.equal(f.calls.delivered.length, 0, '引き継ぎ中は届けない');
  f.state.seen = true;
  await tick(f.runtime);
  assert.equal(f.runtime.handoff.isHolding('1'), false);
  f.state.screen = idle('claude', { cursorX: 6, cursorY: 1, lines: [{ text: '────' }, { text: '❯ 書きかけ' }, { text: '────' }, { text: '? for shortcuts' }] });
  f.state.time += 20_000;
  await tick(f.runtime);
  assert.equal(f.calls.delivered.length, 0, '入力欄に書きかけがあれば送らない');
  f.state.screen = idle('claude');
  await tick(f.runtime);
  assert.deepEqual(f.calls.delivered, ['終わったら送って']);
  assert.deepEqual(f.view().pendingTexts, []);
});

test('停止中は預かった文を保持し、再開して引き継ぎが済んだあとに届ける', async () => {
  const f = await started({ deps: {} });
  f.state.pending = [{ id: 'kept', text: '保持', at: 1 }];
  f.state.percent = 10;
  await f.runtime.stop('one');
  await tick(f.runtime);
  assert.deepEqual(f.calls.delivered, []);
  await f.runtime.resume('one');
  await tick(f.runtime);
  await tick(f.runtime);
  assert.deepEqual(f.calls.delivered, ['保持']);
});

test('失敗: 要点が 180 秒以内に出ないときは元の会話を止めずに続け、失敗は引き継ぎの回数に数える', async () => {
  const f = await started();
  await tick(f.runtime);
  f.state.time += SUMMARY_TIMEOUT_MS;
  await tick(f.runtime);
  assert.equal(f.view().handoff, null);
  assert.equal(f.view().handoffNotice, 'failed');
  assert.equal(f.view().status, 'running');
  assert.equal(f.view().failures, 0, '起動の失敗の回数には数えない');
  assert.equal(f.records.get('one').handoffFailures, 1);
  assert.equal(f.calls.stops.length, 0);
  f.state.time += 9 * 60_000;
  await tick(f.runtime);
  assert.equal(f.calls.requests.length, 1, '1 回目の失敗から 10 分後より前はやり直さない');
  f.state.time += 60_000 + 1;
  await tick(f.runtime);
  assert.equal(f.calls.requests.length, 2);
});

test('失敗: 要点が大きすぎる・保存できないときも元の会話を続ける', async () => {
  const large = await started();
  await tick(large.runtime);
  large.state.summary = { ok: false, reason: 'too-large' };
  await tick(large.runtime);
  assert.equal(large.view().handoffNotice, 'failed');
  const unsaved = await started({ deps: { saveSummary: () => { throw new Error('disk full'); } } });
  await tick(unsaved.runtime);
  unsaved.state.summary = { ok: true, text: '要点' };
  await tick(unsaved.runtime);
  assert.equal(unsaved.view().handoffNotice, 'failed');
  assert.equal(unsaved.calls.stops.length, 0);
});

test('失敗: 新しい会話が起動しなかったときは元の会話 ID へ戻して開き直し、起動の失敗に数えない', async () => {
  const f = await started();
  await tick(f.runtime);
  f.state.summary = { ok: true, text: '要点' };
  f.state.launchFails = true;
  await tick(f.runtime);
  assert.equal(f.view().handoff.phase, 'switching', '元の会話を開き直せるまで、戻している途中として残す');
  assert.equal(f.records.get('one').handoff.rollback, true);
  assert.equal(f.runtime.handoff.isHolding('1'), true, '入力は元の会話の復旧確認まで止める');
  assert.equal(f.view().failures, 0);
  assert.equal(f.view().conversationId, ORIGINAL);
  f.state.launchFails = false;
  await tick(f.runtime);
  const reopened = f.calls.launches.at(-1);
  assert.equal(reopened.conversationId, ORIGINAL, '元の会話を開き直す');
  assert.equal(reopened.requireConversation, true, '元の会話を開けないときは黙って新規会話にしない');
  assert.equal(reopened.handoffFile, null);
  assert.equal(f.view().status, 'running');
  assert.equal(f.view().handoff.phase, 'switching', '起動コマンドを書いただけでは復旧にしない（開き直した CLI の生存を確かめるまで）');
  assert.equal(f.runtime.handoff.isHolding('1'), true);
  await tick(f.runtime); // 開き直した CLI の生存を確かめる
  assert.equal(f.view().handoff, null);
  assert.equal(f.view().handoffNotice, 'failed');
  assert.equal(f.runtime.handoff.isHolding('1'), false);
});

test('失敗: 新しい会話が終了した・最初の応答が出ない・確認を求めたときは元の会話へ戻す', async () => {
  const cases = {
    終了: async f => { f.state.live = false; await tick(f.runtime); },
    応答なし: async f => { f.state.time += CONFIRM_TIMEOUT_MS; await tick(f.runtime); },
    確認を求めた: async f => { f.state.screen = idle('claude', { status: 'waiting' }); await tick(f.runtime); },
  };
  for (const [name, act] of Object.entries(cases)) {
    const f = await started();
    await tick(f.runtime);
    f.state.summary = { ok: true, text: '要点' };
    await tick(f.runtime);
    await tick(f.runtime);
    assert.equal(f.view().handoff.phase, 'switching', name);
    await act(f);
    assert.equal(f.view().conversationId, ORIGINAL, name);
    assert.equal(f.view().failures, 0, `${name}: 起動の失敗に数えない`);
    f.state.live = true;
    f.state.summary = { ok: false, reason: 'missing' };
    await tick(f.runtime);
    assert.equal(f.calls.launches.at(-1).conversationId, ORIGINAL, `${name}: 元の会話を開き直す`);
    await tick(f.runtime); // 開き直した CLI の生存を確かめる
    assert.equal(f.view().handoff, null, name);
    assert.equal(f.view().handoffNotice, 'failed', name);
  }
});

test('元の会話も開き直せなかったときだけ、既存の異常になる', async () => {
  const f = await started();
  await tick(f.runtime);
  f.state.summary = { ok: true, text: '要点' };
  f.state.launchFails = true;
  await tick(f.runtime);
  f.state.failAll = true;
  for (let i = 0; i < MAX_FAILURES + 1; i += 1) await tick(f.runtime);
  assert.equal(f.view().status, 'error');
});

test('3 回続けて失敗したら自動のやり直しを止め、「今すぐやり直す」で戻る。続けて 10 分・30 分後より後に行う', async () => {
  const f = await started();
  const failOnce = async () => {
    await tick(f.runtime);
    f.state.time += SUMMARY_TIMEOUT_MS;
    await tick(f.runtime);
  };
  await failOnce();
  f.state.time += 10 * 60_000;
  await failOnce();
  f.state.time += 29 * 60_000;
  await tick(f.runtime);
  assert.equal(f.calls.requests.length, 2, '2 回目の失敗から 30 分たつまで始めない');
  f.state.time += 60_000;
  await failOnce();
  assert.equal(f.records.get('one').handoffFailures, MAX_HANDOFF_FAILURES);
  assert.equal(f.view().handoffAutoStopped, true);
  f.state.time += 24 * 60 * 60_000;
  await tick(f.runtime);
  assert.equal(f.calls.requests.length, 3, '自動のやり直しは止まる');
  assert.equal(f.view().status, 'running', '会話は使い続けられる');
  f.runtime.handoff.retryNow('one');
  assert.equal(f.view().handoffNotice, null);
  f.state.time += 20_000;
  await tick(f.runtime);
  assert.equal(f.calls.requests.length, 4);
});

test('引き継いだ直後から基準を超えているときは繰り返さずに止めて知らせる。基準を下回っていれば歯止めを外す', async () => {
  const f = await started();
  await tick(f.runtime);
  f.state.summary = { ok: true, text: '要点' };
  await tick(f.runtime);
  f.state.seen = true;
  await tick(f.runtime);
  f.state.time += 20_000;
  await tick(f.runtime);
  assert.equal(f.view().handoffNotice, 'halted');
  f.state.time += 20_000;
  await tick(f.runtime);
  assert.equal(f.calls.requests.length, 1, '2 回目の引き継ぎは始めない');
  const ok = await started();
  await tick(ok.runtime);
  ok.state.summary = { ok: true, text: '要点' };
  await tick(ok.runtime);
  ok.state.seen = true;
  ok.state.percent = 10;
  await tick(ok.runtime);
  ok.state.time += 20_000;
  await tick(ok.runtime);
  assert.equal(ok.view().handoffNotice, 'done');
  ok.state.percent = 80;
  ok.state.time += 20_000;
  await tick(ok.runtime);
  assert.equal(ok.calls.requests.length, 2, '歯止めが外れたあとは、次の基準超えで始める');
});

test('途中の停止は引き継ぎをやめて元の会話を保ち、再開すると元の会話の続きから始まる', async () => {
  const f = await started();
  await tick(f.runtime);
  f.state.summary = { ok: true, text: '要点' };
  await tick(f.runtime);
  assert.equal(f.view().conversationId, ORIGINAL);
  await f.runtime.stop('one');
  assert.equal(f.records.get('one').conversationId, ORIGINAL);
  assert.equal(f.records.get('one').handoff, undefined);
  assert.equal(f.view().handoffNotice, null);
  f.state.percent = 10;
  await f.runtime.resume('one');
  assert.equal(f.calls.launches.at(-1).conversationId, ORIGINAL);
});

test('段階 1/2 の途中の停止・編集は、元の会話を終了せずに引き継ぎをやめる', async () => {
  const stopped = await started();
  await tick(stopped.runtime);
  await stopped.runtime.stop('one');
  assert.equal(stopped.view().handoff, null);
  const edited = await started();
  await tick(edited.runtime);
  await edited.runtime.reconcile({ agents: [{ ...agent(), role: '編集後' }], error: '' });
  assert.equal(edited.view().handoff, null);
  assert.equal(edited.view().conversationId, ORIGINAL);
});

test('段階 2/2 の途中の編集は、引き継ぎをやめて元の会話で最新の定義を起動し直す', async () => {
  const f = await started();
  await tick(f.runtime);
  f.state.summary = { ok: true, text: '要点' };
  await tick(f.runtime);
  f.state.percent = 10;
  await f.runtime.reconcile({ agents: [{ ...agent(), role: '編集後' }], error: '' });
  assert.equal(f.view().handoff, null);
  assert.equal(f.view().conversationId, ORIGINAL);
  await tick(f.runtime);
  assert.equal(f.calls.launches.at(-1).conversationId, ORIGINAL);
});

test('途中で定義を削除したら、今の削除の動きのとおり終了し、通知する', async () => {
  const f = await started();
  await tick(f.runtime);
  f.state.summary = { ok: true, text: '要点' };
  await tick(f.runtime);
  await f.runtime.reconcile({ agents: [], error: '' });
  await tick(f.runtime);
  assert.equal(f.runtime.states().length, 0);
  assert.equal(f.calls.notifications.at(-1).deleted, true);
  assert.equal(f.records.has('one'), false);
});

test('アプリの終了をまたぐ: 段階 1/2 は破棄して元の会話を続ける', async () => {
  const stored = { version: 1, id: 'one', engine: 'claude', stopped: false, status: 'running', termId: '1', conversationId: ORIGINAL, failures: 0, error: '', definitionHash: '',
    handoff: { phase: 'summarizing', requestId: '44444444-4444-4444-8444-444444444444', previousConversationId: ORIGINAL, startedAt: 1 } };
  const f = fixture({ stored, overrides: { restore: async record => ({ token: '55555555-5555-4555-8555-555555555555', termId: '1', engine: 'claude', conversationId: ORIGINAL, definitionHash: definitionHash(agent()), cwd: '/tmp' }) } });
  f.state.percent = 10;
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  await tick(f.runtime);
  await tick(f.runtime);
  assert.equal(f.view().handoff, null);
  assert.equal(f.view().conversationId, ORIGINAL);
  assert.equal(f.calls.stops.length, 0);
});

const CANDIDATE_TOKEN = '66666666-6666-4666-8666-666666666666';
const CANDIDATE_ID = '77777777-7777-4777-8777-777777777777';
const REQUEST = '44444444-4444-4444-8444-444444444444';
const switchingRecord = (handoff = {}, extra = {}) => ({ version: 1, id: 'one', engine: 'claude', stopped: false, status: 'running', termId: '1', conversationId: ORIGINAL, failures: 0, error: '', definitionHash: '',
  handoff: { phase: 'switching', requestId: REQUEST, previousConversationId: ORIGINAL, startedAt: 1, candidateToken: CANDIDATE_TOKEN, candidateId: CANDIDATE_ID, ...handoff }, ...extra });

test('アプリの終了をまたぐ（ペインが残っている）: 候補の返答に完了印があれば確定し、無ければ元の会話を開き直す。通常の起動より先に判定する', async () => {
  for (const seen of [true, false]) {
    const f = fixture({ stored: switchingRecord(), overrides: { restore: async () => ({ token: CANDIDATE_TOKEN, termId: '1', engine: 'claude', conversationId: ORIGINAL, definitionHash: definitionHash(agent()), cwd: '/tmp' }) } });
    f.state.seen = seen;
    f.state.percent = 10;
    await f.runtime.reconcile({ agents: [agent()], error: '' });
    assert.equal(f.calls.completion.length > 0, true, '通常の起動より先に、候補の応答を確かめる');
    assert.equal(f.calls.completion[0].record.conversationId, CANDIDATE_ID);
    if (seen) {
      assert.equal(f.view().conversationId, CANDIDATE_ID);
      assert.equal(f.view().handoffNotice, 'done');
      assert.equal(f.view().handoff, null);
      assert.equal(f.calls.launches.length, 0, '動いている候補をそのまま使う');
    } else {
      assert.equal(f.view().conversationId, ORIGINAL);
      assert.equal(f.calls.launches.at(-1).conversationId, ORIGINAL, '元の会話を開き直す');
      assert.equal(f.calls.launches.at(-1).requireConversation, true);
      await tick(f.runtime); // 開き直した CLI の生存を確かめる
      assert.equal(f.view().handoffNotice, 'failed');
      assert.equal(f.view().handoff, null);
    }
  }
});

test('アプリの終了をまたぐ（ペインが無い）: 応答があれば候補の会話で、無ければ元の会話で、黙って新規会話にせず起動する', async () => {
  for (const seen of [true, false]) {
    const f = fixture({ stored: switchingRecord({}, { termId: null, status: 'starting' }) });
    f.state.seen = seen;
    f.state.percent = 10;
    await f.runtime.reconcile({ agents: [agent()], error: '' });
    const launched = f.calls.launches.at(-1);
    assert.equal(launched.conversationId, seen ? CANDIDATE_ID : ORIGINAL);
    assert.equal(launched.requireConversation, !seen);
  }
});

test('アプリの終了をまたぐ: 元の会話を開き直せない（記録が無い）ときは、黙って新規会話にせず失敗として伝える', async () => {
  const f = fixture({ stored: switchingRecord({}, { termId: null, status: 'starting' }) });
  f.state.missingOriginal = true;
  f.state.percent = 10;
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal(f.view().conversationId, ORIGINAL);
  assert.equal(f.view().reason, 'conversation-missing');
  assert.equal(f.records.get('one').handoff.rollback, true, '開き直せるまで、戻している途中を保つ');
});

test('戻している途中でアプリが終わっても、残っている新しい会話を復元して使わない（元の会話を開き直す）', async () => {
  const f = fixture({ stored: switchingRecord({ rollback: true }), overrides: { restore: async () => ({ token: CANDIDATE_TOKEN, termId: '1', engine: 'claude', conversationId: CANDIDATE_ID, definitionHash: definitionHash(agent()), cwd: '/tmp' }) } });
  f.state.seen = true; // 戻し始めたあとは、候補の応答を採用しない
  f.state.percent = 10;
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  await tick(f.runtime);
  assert.equal(f.calls.completion.length, 0);
  assert.equal(f.view().conversationId, ORIGINAL);
  assert.equal(f.calls.launches.at(-1).conversationId, ORIGINAL);
});

test('旧 CLI を終了する前に候補を保存できなければ、終了しない（失敗として伝える）', async () => {
  const f = await started();
  await tick(f.runtime);
  f.state.summary = { ok: true, text: '要点' };
  f.state.saveFails = true;
  await tick(f.runtime);
  assert.equal(f.calls.terminated, undefined, '旧 CLI は終了していない');
  assert.equal(f.view().handoff, null);
  assert.equal(f.view().handoffNotice, 'failed');
  assert.equal(f.view().conversationId, ORIGINAL);
  assert.equal(f.runtime.handoff.isHolding('1'), false);
});

test('完了印が無い返答（途中経過・読み取れなかった旨）では確定しない。確認待ちは完了印より先に判定する', async () => {
  const f = await started();
  await tick(f.runtime);
  f.state.summary = { ok: true, text: '要点' };
  await tick(f.runtime);
  f.state.seen = false;
  await tick(f.runtime);
  assert.equal(f.view().handoff.phase, 'switching', '完了印が無ければ待つ');
  f.state.seen = true;
  f.state.screen = idle('claude', { status: 'waiting' });
  await tick(f.runtime);
  assert.equal(f.records.get('one').handoff.rollback, true, '確認待ちと完了印が同時なら、元の会話へ戻す');
  assert.equal(f.view().conversationId, ORIGINAL);
});

test('要点の依頼を届けられなかったとき（画面が変わった）は、失敗に数えず、しばらく待つ', async () => {
  const f = await started();
  f.state.requestSent = 'not-sent';
  await tick(f.runtime);
  assert.equal(f.view().handoff, null);
  assert.equal(f.records.get('one').handoffFailures, undefined);
  f.state.requestSent = 'delivered';
  f.state.time += 20_000;
  await tick(f.runtime);
  assert.equal(f.calls.requests.length, 1, '60 秒たつまで始め直さない');
});

test('「閉じる」で案内を消せる。引き継ぎを使わない構成では何も増えない', async () => {
  const f = await started();
  f.state.summary = { ok: true, text: '要点' };
  await tick(f.runtime);
  await tick(f.runtime);
  f.state.seen = true;
  await tick(f.runtime);
  assert.equal(f.view().handoffNotice, 'done');
  f.runtime.handoff.dismiss('one');
  assert.equal(f.view().handoffNotice, null);
  const plain = fixture({ overrides: { handoff: null } });
  await plain.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal('handoff' in plain.view(), false);
  assert.equal(plain.runtime.handoff.isHolding('1'), false);
});

test('canDeliver: 定義 ID で「いま届けてよいか」を返し、だめなら理由を返す（待ち行列は作らない）', async () => {
  const f = await started();
  f.state.percent = 10; // 引き継ぎは始めない
  await tick(f.runtime);
  assert.deepEqual(await f.runtime.canDeliver('one'), { ok: true, reason: null, message: '' });
  assert.equal((await f.runtime.canDeliver('missing')).reason, 'not-found');
  assert.equal((await f.runtime.canDeliver(undefined)).reason, 'not-found');
  const cases = [
    [idle('claude', { status: 'running' }), 'busy'], [idle('claude', { backgroundWorkRunning: true }), 'busy'],
    [idle('claude', { status: 'waiting' }), 'waiting'], [idle('claude', { composing: true }), 'input-not-empty'],
    [{ ...idle('claude'), cursorX: 6, lines: [{ text: '────' }, { text: '❯ 書きかけ' }, { text: '────' }, { text: '? for shortcuts' }] }, 'input-not-empty'],
    [null, 'unknown'], [idle('claude', { bracketedPaste: false }), 'unknown'],
  ];
  for (const [screen, reason] of cases) {
    f.state.screen = screen;
    const result = await f.runtime.canDeliver('one');
    assert.equal(result.ok, false);
    assert.equal(result.reason, reason);
    assert.ok(result.message.length > 0);
  }
  assert.equal(f.calls.requests.length, 0, '調べるだけで何も届けない');
});

test('canDeliver: 引き継ぎ中・停止中は理由を返す', async () => {
  const f = await started();
  await tick(f.runtime);
  assert.equal(f.view().handoff.phase, 'summarizing');
  assert.equal((await f.runtime.canDeliver('one')).reason, 'handoff');
  await f.runtime.stop('one');
  assert.equal((await f.runtime.canDeliver('one')).reason, 'stopped');
});

test('完了の案内には、確定した時刻を添える', async () => {
  const f = await started();
  f.state.summary = { ok: true, text: '要点' };
  await tick(f.runtime);
  await tick(f.runtime);
  f.state.seen = true;
  f.state.time += 5_000;
  await tick(f.runtime);
  assert.equal(f.view().handoffNotice, 'done');
  assert.equal(f.view().handoffNoticeAt, f.state.time);
});

async function switching(settings = {}) {
  const f = await started(settings);
  await tick(f.runtime);
  f.state.summary = { ok: true, text: '要点' };
  await tick(f.runtime);
  return f;
}

test('停止で外す新しい会話の ID を、元の会話の ID に書かない（Codex。通常の停止では取り直す）', async () => {
  const f = await switching({ engine: 'codex' });
  assert.equal(f.view().handoff.phase, 'switching');
  const token = f.calls.launches[1].token;
  assert.equal(f.runtime.rememberConversation('one', token, CANDIDATE_ID), true, '候補の ID は候補として控える');
  assert.equal(f.view().conversationId, ORIGINAL, '元の会話の ID は変えない');
  await f.runtime.stop('one');
  assert.equal(f.calls.stops.at(-1).preserveConversationId, true, '停止の依頼に、会話 ID を取り直さない意図を渡す');
  assert.equal(f.runtime.rememberConversation('one', token, CANDIDATE_ID), false, '停止した新しい会話からの遅い通知は反映しない');
  assert.equal(f.records.get('one').conversationId, ORIGINAL);
  const normal = await started({ engine: 'codex' });
  await normal.runtime.stop('one');
  assert.equal(normal.calls.stops.at(-1).preserveConversationId, false, '通常の停止では、取り直しを止めない');
});

test('編集で取りやめた引き継ぎの新しい会話の ID も、元の会話の ID に書かない', async () => {
  const f = await switching({ engine: 'codex' });
  const token = f.calls.launches[1].token;
  await f.runtime.reconcile({ agents: [{ ...agent('codex'), role: '編集後' }], error: '' });
  assert.equal(f.runtime.rememberConversation('one', token, CANDIDATE_ID), false);
  assert.equal(f.view().conversationId, ORIGINAL);
});

test('入力: 旧 CLI を終了する直前に変換・入力があれば終了せず取りやめる。保留は候補の保存から復旧確認まで', async () => {
  const f = await started();
  await tick(f.runtime);
  f.state.summary = { ok: true, text: '要点' };
  f.state.humanChanged = true; // 画面を取ったあとに変換が始まった
  await tick(f.runtime);
  assert.equal(f.calls.terminated, undefined, '旧 CLI を終了しない');
  assert.equal(f.view().handoffNotice, 'cancelled');
  assert.equal(f.runtime.handoff.isHolding('1'), false);
  const typed = await started();
  await tick(typed.runtime);
  typed.state.summary = { ok: true, text: '要点' };
  typed.runtime.handoff.noteUserInput('1', 'a'); // 段階 2/2 の入口より前の打鍵も取りやめる
  await tick(typed.runtime);
  assert.equal(typed.calls.terminated, undefined);
  assert.equal(typed.view().handoffNotice, 'cancelled');
  const ime = await started();
  await tick(ime.runtime);
  ime.runtime.handoff.noteComposition('1', true);
  await tick(ime.runtime);
  assert.equal(ime.view().handoffNotice, 'cancelled', '変換の開始の通知で取りやめる');
});

test('入力: 止めた入力は定義にひも付けて預かり、画面が無くても残る。取り出すと空になる', async () => {
  const f = await switching();
  assert.equal(f.runtime.handoff.isHolding('1'), true);
  f.runtime.handoff.holdInput('1', 'あ');
  f.runtime.handoff.holdInput('1', '\x1b[200~貼る\x1b[201~');
  assert.equal(f.view().hasHeldInput, true);
  assert.deepEqual(f.runtime.handoff.takeHeld('one'), ['あ', '\x1b[200~貼る\x1b[201~']);
  assert.equal(f.view().hasHeldInput, false);
  assert.deepEqual(f.runtime.handoff.takeHeld('one'), []);
});

test('A33: 端末への貼り付けとして届いた入力は、ブラケット付きモードの有無によらず同じ印で預かる。打鍵・印のついた貼り付けは変えない', async () => {
  const f = await switching();
  f.runtime.handoff.holdInput('1', '一\r二\r三', { paste: true }); // モードが無効で、印が付かない貼り付け
  f.runtime.handoff.holdInput('1', '\x1b[200~一\r二\r三\x1b[201~', { paste: true }); // モードが有効（印つき）
  f.runtime.handoff.holdInput('1', '\r'); // 単独の Enter（貼り付けではない）
  f.runtime.handoff.holdInput('1', 'あ', {});
  assert.deepEqual(f.runtime.handoff.takeHeld('one'), ['\x1b[200~一\r二\r三\x1b[201~', '\x1b[200~一\r二\r三\x1b[201~', '\r', 'あ']);
  const g = await started();
  const gate = deferred();
  g.state.requestGate = gate.promise;
  g.state.requestSent = 'not-sent';
  const running = tick(g.runtime);
  await new Promise(resolve => setImmediate(resolve));
  g.runtime.handoff.noteUserInput('1', 'a');
  assert.equal(g.runtime.handoff.holdInput('1', 'x\ry', { paste: true }), 'dock');
  gate.release();
  await running;
  assert.deepEqual(g.runtime.handoff.takeHeld('one'), ['\x1b[200~x\ry\x1b[201~'], '依頼の間の貼り付けも、印で囲んで書く欄へ預ける');
});

test('配達: 受理を確認できた文だけを消し、送れていない文は残し、確認できない文は自動で再送しない', async () => {
  const f = await started();
  f.state.percent = 10;
  f.state.pending = [{ id: 'a', text: '一つ目', at: 1, state: 'queued' }, { id: 'b', text: '二つ目', at: 2, state: 'queued' }];
  f.state.deliver = 'not-sent';
  await tick(f.runtime);
  assert.deepEqual(f.view().pendingTexts.map(item => item.state), ['queued', 'queued'], '送れていない文は残す');
  f.state.deliver = 'unconfirmed';
  await tick(f.runtime);
  assert.equal(f.view().pendingTexts[0].state, 'unknown');
  assert.equal(f.state.pending[0].state, 'unknown', '状態を保存している');
  f.state.deliver = 'delivered';
  const before = f.calls.delivered.length;
  await tick(f.runtime);
  await tick(f.runtime);
  assert.equal(f.calls.delivered.length, before, '確認できない文がある間は、自動で再送せず、あとの文も送らない');
  f.runtime.handoff.removePending('one', 'a');
  await tick(f.runtime);
  assert.equal(f.calls.delivered.at(-1), '二つ目');
  assert.deepEqual(f.view().pendingTexts, []);
});

test('配達: 前回、送っている最中に終わった文は、届いたか不明として扱い、再送しない', async () => {
  const f = await started();
  f.state.percent = 10;
  f.state.pending = [{ id: 'a', text: '途中', at: 1, state: 'sending' }];
  await tick(f.runtime);
  await tick(f.runtime);
  assert.deepEqual(f.calls.delivered, []);
  assert.equal(f.view().pendingTexts[0].state, 'unknown');
});

test('配達: 送る前に「取り消す」で外された文は送らない', async () => {
  const f = await started();
  f.state.percent = 10;
  f.state.pending = [{ id: 'a', text: '取り消す文', at: 1, state: 'queued' }];
  const screen = f.state.screen;
  let removed = false;
  Object.defineProperty(f.state, 'screen', { get() { if (!removed) { removed = true; f.runtime.handoff.removePending('one', 'a'); } return screen; } });
  await tick(f.runtime);
  assert.deepEqual(f.calls.delivered, []);
});

test('送る: 二重に送らず、受理を確認できたときだけ成功を返す', async () => {
  const f = await started();
  f.state.percent = 10;
  await tick(f.runtime);
  const first = f.runtime.handoff.sendNow('one', 'こんにちは');
  const second = await f.runtime.handoff.sendNow('one', 'こんにちは');
  assert.equal(second.reason, 'busy-sending');
  assert.deepEqual(await first, { ok: true });
  assert.deepEqual(f.calls.delivered, ['こんにちは']);
  f.state.deliver = 'unconfirmed';
  assert.deepEqual(await f.runtime.handoff.sendNow('one', 'もう一度'), { ok: false, reason: 'unconfirmed' });
  assert.equal((await f.runtime.handoff.sendNow('one', '\x1b[31m')).reason, 'invalid', '制御文字を含む文は受け付けない');
  f.state.screen = idle('claude', { status: 'waiting' });
  assert.equal((await f.runtime.handoff.sendNow('one', '確認画面へは送らない')).reason, 'waiting');
});

test('測定待ちと停止の理由は会話 ID にひも付けて保存し、再起動後も最初の有効な測定を行う。基準を上げて下回れば停止を解く', async () => {
  const stored = { version: 1, id: 'one', engine: 'claude', stopped: false, status: 'running', termId: '1', conversationId: ORIGINAL, failures: 0, error: '', definitionHash: '', handoffGuardId: ORIGINAL };
  const restore = async () => ({ token: '55555555-5555-4555-8555-555555555555', termId: '1', engine: 'claude', conversationId: ORIGINAL, definitionHash: definitionHash(agent()), cwd: '/tmp' });
  const f = fixture({ stored, overrides: { restore } });
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  await tick(f.runtime);
  await tick(f.runtime);
  assert.equal(f.calls.requests.length, 0, '再起動後の最初の測定で基準を超えていれば、引き継がずに止める');
  assert.equal(f.records.get('one').handoffHalted, true);
  assert.equal(f.records.get('one').handoffHaltedId, ORIGINAL);
  f.state.threshold = 70;
  f.state.percent = 60;
  f.state.time += 20_000;
  await tick(f.runtime);
  assert.equal(f.records.get('one').handoffHalted, undefined, '基準を上げて下回れば、止めを解く');
  assert.equal(f.view().handoffNotice, null);
  f.state.percent = 80;
  f.state.time += 20_000;
  await tick(f.runtime);
  assert.equal(f.calls.requests.length, 1, '解いたあとの次の基準超えで始める');
  const other = fixture({ stored: { ...stored, handoffGuardId: undefined, handoffHalted: true, handoffHaltedId: CANDIDATE_ID }, overrides: { restore } });
  await other.runtime.reconcile({ agents: [agent()], error: '' });
  await tick(other.runtime);
  await tick(other.runtime);
  assert.equal(other.calls.requests.length, 1, '別の会話に対する停止は効かせない');
});

test('使わなかった要点は、候補の CLI が居なくなってから削除し、起動時に定義の無いファイルを回収する', async () => {
  const f = await switching();
  const requestId = f.records.get('one').handoff.requestId;
  const keptBefore = f.calls.removed.length;
  await f.runtime.stop('one');
  const after = f.calls.removed.slice(keptBefore);
  assert.ok(after.length >= 1, '停止のあとに掃除する');
  assert.equal(after.every(keep => !keep.includes(requestId)), true, '取りやめた依頼の要点は残さない');
  assert.deepEqual(f.calls.swept[0], ['one'], '定義の ID を渡して、定義の無い専用ファイルを回収する');
});

// ---- 2 回目のレビュー指摘（A1・A2・A3・A4・A5・A10・A14・A15）。状態ごとの表は docs/specification-resident-agents.md ----
const ROLLBACK_TOKEN = '88888888-8888-4888-8888-888888888888';
const deferred = () => { let release; const promise = new Promise(resolve => { release = resolve; }); return { promise, release }; };
const restoreAs = (token, conversationId) => async () => ({ token, termId: '1', engine: 'claude', conversationId, definitionHash: definitionHash(agent()), cwd: '/tmp' });

test('A1: 元の会話を開き直した CLI を復元したペインも、生存を確かめるまで復旧にせず、確かめたら復旧を終える', async () => {
  const f = fixture({ stored: switchingRecord({ rollback: true, rollbackToken: ROLLBACK_TOKEN }), overrides: { restore: restoreAs(ROLLBACK_TOKEN, ORIGINAL) } });
  f.state.percent = 10;
  f.state.live = null; // まだ CLI が見えない
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  await tick(f.runtime);
  assert.equal(f.view().handoff.phase, 'switching', '生存を確かめられるまでは復旧の途中');
  assert.equal(f.runtime.handoff.isHolding('1'), true);
  assert.equal(f.calls.launches.length, 0, '開き直した CLI をそのまま使い、起動し直さない');
  f.state.live = true;
  await tick(f.runtime);
  assert.equal(f.view().handoff, null, '開き直した CLI が生きていれば復旧を終える');
  assert.equal(f.view().handoffNotice, 'failed');
  assert.equal(f.runtime.handoff.isHolding('1'), false);
  assert.equal(f.view().conversationId, ORIGINAL);
});

test('A1: 開き直した CLI がすぐ終了したときは、復旧を終えず、続けて元の会話を開き直す', async () => {
  const f = await switching();
  f.state.screen = idle('claude', { status: 'waiting' });
  await tick(f.runtime); // 確認待ち → 戻す
  f.state.screen = idle('claude');
  f.state.live = false; // 開き直した CLI が、起動の直後に終了する
  await tick(f.runtime);
  assert.equal(f.records.get('one').handoff?.rollback, true, '生存を確かめられていないため、戻している途中のまま');
  assert.equal(f.runtime.handoff.isHolding('1'), true);
});

test('A2: 停止の要求と外す候補のトークンは保存され、アプリを閉じて再起動しても、その会話の ID を元の会話の ID にしない', async () => {
  const f = await switching({ engine: 'codex' });
  const token = f.calls.launches[1].token;
  f.state.stopFails = true; // 候補の CLI を終了できないまま、アプリが閉じる
  const stopping = f.runtime.stop('one');
  const saved = f.records.get('one'); // 停止の要求は、ペインの終了を待つ前に保存される
  assert.equal(saved.stopped, true, '停止の意図');
  assert.equal(saved.discardedTokens.length, 2, '破棄する候補のトークンと、終了を始めた旧 CLI のトークン');
  assert.ok(saved.discardedTokens.includes(token), '破棄する候補のトークン');
  assert.equal(saved.handoff, undefined);
  assert.equal(f.runtime.handoff.isHolding('1'), true, '候補の CLI が終了するまで、入力先は固定する');
  assert.equal(f.view().handoff.phase, 'switching', '欄も残す');
  await assert.rejects(stopping);
  // 次回の起動: 保持ペインが候補の会話のまま復元される。
  const restarted = fixture({ stored: saved, overrides: { restore: restoreAs(token, CANDIDATE_ID) } });
  await restarted.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal(restarted.view().conversationId, ORIGINAL, '復元した候補の会話の ID を採用しない');
  assert.equal(restarted.calls.stops.at(-1).preserveConversationId, true, '停止でも、その ID を取り直さない');
  assert.equal(restarted.runtime.rememberConversation('one', token, CANDIDATE_ID), false, '遅い通知も反映しない');
  assert.equal(restarted.records.get('one').discardedTokens, undefined, '候補の終了を確かめたあとに消す');
  await restarted.runtime.resume('one');
  assert.equal(restarted.calls.launches.at(-1).conversationId, ORIGINAL, '再開すると元の会話を開く');
});

test('A2: 編集で取りやめたあと、アプリが閉じて復元された候補のペインは使わず、元の会話で起動し直す', async () => {
  const stored = { ...switchingRecord({}, { ownerToken: CANDIDATE_TOKEN, discardedTokens: [CANDIDATE_TOKEN] }) };
  delete stored.handoff;
  const f = fixture({ stored, overrides: { restore: restoreAs(CANDIDATE_TOKEN, CANDIDATE_ID) } });
  f.state.percent = 10;
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal(f.view().conversationId, ORIGINAL);
  assert.equal(f.calls.launches.at(-1).conversationId, ORIGINAL);
  assert.equal(f.records.get('one').discardedTokens, undefined);
});

test('A2: 停止中の復元でも、記録の候補のトークンを持つペインの会話の ID を採用しない（rollback の途中も同じ）', async () => {
  const f = fixture({ stored: switchingRecord({ rollback: true }, { discardedTokens: [CANDIDATE_TOKEN] }), overrides: { restore: restoreAs(CANDIDATE_TOKEN, CANDIDATE_ID) } });
  f.state.percent = 10;
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal(f.view().conversationId, ORIGINAL);
  const rolled = await switching({ engine: 'codex' });
  const token = rolled.calls.launches[1].token;
  rolled.state.screen = idle('codex', { status: 'waiting' });
  await tick(rolled.runtime);
  assert.equal(rolled.records.get('one').handoff.rollback, true);
  assert.equal(rolled.runtime.rememberConversation('one', token, CANDIDATE_ID), false, '戻している間も、候補の会話の ID を元の会話の ID にしない');
  assert.equal(rolled.view().conversationId, ORIGINAL);
});

test('A3: 画面が取れないときは、完了印があっても確定しない。確認待ちは保持ペインの復旧でも先に調べる', async () => {
  const f = await switching();
  f.state.seen = true;
  f.state.screen = null;
  await tick(f.runtime);
  assert.equal(f.view().handoff.phase, 'switching', '画面が取れない間は確定しない');
  assert.equal(f.view().conversationId, ORIGINAL);
  f.state.screen = idle('claude');
  await tick(f.runtime);
  assert.equal(f.view().handoffNotice, 'done', '画面が取れれば確定する');
  // 保持ペインの復旧
  const waiting = fixture({ stored: switchingRecord(), overrides: { restore: restoreAs(CANDIDATE_TOKEN, ORIGINAL) } });
  waiting.state.seen = true;
  waiting.state.percent = 10;
  waiting.state.screen = idle('claude', { status: 'waiting' });
  await waiting.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal(waiting.view().conversationId, ORIGINAL, '確認待ちの候補は、完了印があっても確定しない');
  assert.equal(waiting.calls.launches.at(-1).conversationId, ORIGINAL);
  const unknown = fixture({ stored: switchingRecord(), overrides: { restore: restoreAs(CANDIDATE_TOKEN, ORIGINAL) } });
  unknown.state.seen = true;
  unknown.state.percent = 10;
  unknown.state.screen = null;
  await unknown.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal(unknown.view().conversationId, ORIGINAL, '画面が取れないときは、保持ペインを確定しない');
  assert.equal(unknown.records.get('one').handoff.phase, 'switching');
  assert.equal(unknown.records.get('one').handoff.rollback, undefined, '取りやめもしない（次の周期で調べ直す）');
});

test('依頼の貼り付け中の打鍵は、取りやめとして記録し、端末へは戻さず、順番どおり書く欄へ預ける', async () => {
  const f = await started();
  const gate = deferred();
  f.state.requestGate = gate.promise;
  f.state.requestSent = 'not-sent'; // 取りやめて自動で入れた分を除けた
  const running = tick(f.runtime);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.runtime.handoff.isHolding('1'), true);
  f.runtime.handoff.noteUserInput('1', 'a');
  assert.equal(f.runtime.handoff.holdInput('1', 'a'), 'dock');
  assert.equal(f.runtime.handoff.holdInput('1', 'b'), 'dock');
  assert.equal(f.view().hasHeldInput, true, '書く欄へ預ける');
  gate.release();
  await running;
  assert.equal(f.view().handoffNotice, 'cancelled');
  assert.equal(f.runtime.handoff.isHolding('1'), false);
  assert.deepEqual(f.runtime.handoff.takeHeld('one'), ['a', 'b'], '順番どおり、二重にならずに残る');
});

test('依頼を取り除けたと確かめられなかったときも、打鍵は書く欄に預け、確認を求める', async () => {
  const f = await started();
  f.state.requestSent = 'unconfirmed';
  const gate = deferred();
  f.state.requestGate = gate.promise;
  const running = tick(f.runtime);
  await new Promise(resolve => setImmediate(resolve));
  f.runtime.handoff.holdInput('1', 'x');
  gate.release();
  await running;
  assert.equal(f.view().hasHeldInput, true);
  assert.equal(f.view().handoffNotice, 'request-unconfirmed');
  // A5: 確かめるまで、自動では始めない。「今すぐやり直す」で戻る。
  f.state.time += 60_000;
  await tick(f.runtime);
  assert.equal(f.calls.requests.length, 1);
  f.runtime.handoff.retryNow('one');
  f.state.requestGate = null;
  f.state.requestSent = 'delivered';
  f.state.time += 60_000;
  await tick(f.runtime);
  assert.equal(f.calls.requests.length, 2);
});

test('A4: 旧 CLI を終了するまでは書く欄を開かず（段階 1/2 のまま）、終了へ進むことが確定した時点から段階 2/2 にする', async () => {
  const f = await started();
  await tick(f.runtime);
  f.state.summary = { ok: true, text: '要点' };
  const gate = deferred();
  f.state.beforeStopGate = gate.promise;
  const running = tick(f.runtime);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.view().handoff.phase, 'summarizing', '終了の確認の前に、欄を開いてフォーカスを移さない');
  assert.equal(f.runtime.handoff.isHolding('1'), false, '端末の入力経路を保つ');
  gate.release();
  await running;
  assert.equal(f.view().handoff.phase, 'switching');
  assert.equal(f.runtime.handoff.isHolding('1'), true);
});

test('A5: 預かった文を届けたあと、保存からの削除に失敗したら、項目を画面と配達順に残し、再送しない', async () => {
  const f = await started();
  f.state.percent = 10;
  f.state.pending = [{ id: 'p1', text: '一件目', at: 1 }, { id: 'p2', text: '二件目', at: 2 }];
  f.state.removeFails = true;
  f.state.time += 20_000;
  await tick(f.runtime);
  assert.deepEqual(f.calls.delivered, ['一件目']);
  assert.deepEqual(f.view().pendingTexts.map(item => [item.id, item.state]), [['p1', 'unknown'], ['p2', 'queued']], '残して、届いたか確認できない文として見せる');
  f.state.time += 20_000;
  await tick(f.runtime);
  assert.deepEqual(f.calls.delivered, ['一件目'], '再送せず、後続の文も順序を保って待つ');
});

test('A10: 終了シグナルの前に定義を編集して取りやめたときも、使わなかった要点を消す', async () => {
  const f = await started();
  await tick(f.runtime);
  const requestId = f.records.get('one').handoff.requestId;
  f.state.summary = { ok: true, text: '要点' };
  const gate = deferred();
  f.state.beforeStopGate = gate.promise;
  const running = tick(f.runtime);
  await new Promise(resolve => setImmediate(resolve));
  const before = f.calls.removed.length;
  const edited = f.runtime.reconcile({ agents: [{ ...agent(), role: '編集後' }], error: '' });
  gate.release();
  await Promise.all([running, edited]);
  assert.equal(f.calls.launches.some(request => request.handoffFile), false, '新しい会話は起動していない（旧 CLI は、編集後の定義で元の会話を開き直すだけ）');
  assert.ok(f.calls.removed.length > before, '要点の削除が呼ばれる');
  assert.equal(f.calls.removed.some(keep => keep.includes(requestId)), false, '取りやめた依頼の要点は残さない');
});

test('A14: 要点が見つかっていても、180 秒を過ぎたら元の CLI を止めず失敗の案内を出す。画面の照合が外れ続けても同じ', async () => {
  const late = await started();
  await tick(late.runtime);
  late.state.summary = { ok: true, text: '要点' };
  late.state.time += SUMMARY_TIMEOUT_MS;
  await tick(late.runtime);
  assert.equal(late.calls.terminated, undefined);
  assert.equal(late.view().handoffNotice, 'failed');
  const mismatch = await started();
  await tick(mismatch.runtime);
  mismatch.state.summary = { ok: true, text: '要点' };
  mismatch.state.screenCurrent = false;
  for (let index = 0; index < 8 && mismatch.view().handoffNotice !== 'failed'; index += 1) { mismatch.state.time += 30_000; await tick(mismatch.runtime); }
  assert.equal(mismatch.view().handoffNotice, 'failed', '期限を過ぎたら、繰り返さずに失敗を知らせる');
  assert.equal(mismatch.calls.terminated, undefined, '元の CLI は止めていない');
  const crossing = await started();
  await tick(crossing.runtime);
  crossing.state.summary = { ok: true, text: '要点' };
  const gate = deferred();
  crossing.state.beforeStopGate = gate.promise;
  const running = tick(crossing.runtime);
  await new Promise(resolve => setImmediate(resolve));
  crossing.state.time += SUMMARY_TIMEOUT_MS; // 終了の直前の確認までに期限を過ぎた
  gate.release();
  await running;
  assert.equal(crossing.calls.terminated, undefined, '終了の直前にも期限を確かめる');
  assert.equal(crossing.view().handoffNotice, 'failed');
});

test('A14: 画面の照合の不一致を明示的に返したときだけ、やり直す（それ以外の理由で起動しなかったときは繰り返さない）', async () => {
  const f = await started();
  await tick(f.runtime);
  f.state.summary = { ok: true, text: '要点' };
  f.state.screenCurrent = false;
  await tick(f.runtime);
  assert.equal(f.view().handoff.phase, 'summarizing');
  assert.equal(f.view().handoffNotice, null, '案内は出さない');
  const other = await started({ overrides: { launch: async () => undefined } });
  await tick(other.runtime);
  other.state.summary = { ok: true, text: '要点' };
  await tick(other.runtime);
  assert.equal(other.view().handoff, null, '明示的な不一致ではないため、やり直さない');
});

test('A15: スマートフォンの送信は本文と Enter を 1 つの送信として予約し、予約の間は引き継ぎの開始・デスクトップの送信を受け付けない', async () => {
  const f = await started();
  const reservation = f.runtime.handoff.reserveSend('1');
  assert.equal(reservation.ok, true);
  assert.equal(f.runtime.handoff.isHolding('1'), true);
  await tick(f.runtime);
  assert.equal(f.calls.requests.length, 0, '予約の間は引き継ぎを始めない');
  assert.deepEqual(await f.runtime.handoff.sendNow('one', '送る文'), { ok: false, reason: 'busy-sending' });
  assert.equal(f.runtime.handoff.reserveSend('1').ok, false, '二重の予約はできない');
  reservation.release();
  await tick(f.runtime);
  assert.equal(f.calls.requests.length, 1, '終わったら始められる');
  assert.equal(f.runtime.handoff.reserveSend('99'), null, '常駐ペインではない端末は予約の対象外');
});

// ---- 3 回目の指摘（入力先・確認待ち・予約・候補の生存を、保存した値から決める） ----
const settleLoop = async () => { for (let i = 0; i < 6; i += 1) await new Promise(resolve => setImmediate(resolve)); };

test('A2: 候補の停止に失敗したあと、アプリを閉じずに再開すると、破棄済みの候補を残さず元の会話を起動する', async () => {
  const f = await switching();
  f.state.stopFails = true;
  await assert.rejects(f.runtime.stop('one'));
  f.state.stopFails = false;
  f.state.percent = 10;
  const before = f.calls.launches.length;
  await f.runtime.resume('one');
  assert.equal(f.calls.launches.length, before + 1, '候補を残さず、起動し直す');
  assert.equal(f.calls.launches.at(-1).conversationId, ORIGINAL, '元の会話を開く');
  assert.equal(f.view().conversationId, ORIGINAL);
  assert.equal(f.records.get('one').discardedTokens, undefined, '候補は居なくなった');
  assert.equal(f.runtime.handoff.isHolding('1'), false);
});

test('A4: 旧 CLI の終了を待つ間に停止・編集しても、候補を除去するまで入力先は固定される（トークンの切り替えより前も）', async () => {
  for (const how of ['stop', 'edit']) {
    const f = await started();
    await tick(f.runtime);
    f.state.summary = { ok: true, text: '要点' };
    const gate = deferred();
    f.state.terminateGate = gate.promise;
    const running = tick(f.runtime);
    await settleLoop();
    assert.ok(f.records.get('one').handoff.candidateToken, '旧 CLI の終了を始めた');
    const requested = how === 'stop' ? f.runtime.stop('one') : f.runtime.reconcile({ agents: [{ ...agent(), role: 'レビュー' }], error: '' });
    assert.equal(f.runtime.handoff.isHolding('1'), true, `${how}: 終了処理中の旧 CLI へ入力を通さない`);
    assert.equal(f.runtime.handoff.holdInput('1', 'x'), 'dock', `${how}: 書く欄へ預かる`);
    assert.equal(f.runtime.handoff.reserveSend('1').ok, false, `${how}: スマートフォンの送信も通さない`);
    f.state.terminateGate = null;
    gate.release();
    await running;
    await requested.catch(() => {});
  }
});

test('A4: 候補の停止が失敗して異常の表示になっても、候補が残る間は入力先を固定する', async () => {
  const f = await switching();
  f.state.stopFails = true;
  await assert.rejects(f.runtime.stop('one'));
  assert.equal(f.view().status, 'error');
  assert.equal(f.runtime.handoff.isHolding('1'), true, '表示上の異常と関係なく固定');
  assert.equal(f.runtime.handoff.holdInput('1', 'x'), 'dock');
  assert.equal(f.runtime.handoff.reserveSend('1').ok, false);
});

test('A4: 段階 1/2 の貼り付け中のスマートフォン送信は、拒否する前に取りやめを記録し、後始末のあとで元の CLI へ渡す', async () => {
  const f = await started();
  const gate = deferred();
  f.state.requestGate = gate.promise;
  f.state.requestSent = 'not-sent';
  const running = tick(f.runtime);
  await settleLoop();
  const reservation = f.runtime.handoff.reserveSend('1');
  assert.equal(reservation?.ok, false);
  assert.equal(reservation?.reason, 'requesting-summary', '貼り付けの後始末を待たせる');
  gate.release();
  await running;
  assert.equal(await reservation?.settled, 'not-sent', '後始末が済んだ結果を返す');
  const next = f.runtime.handoff.reserveSend('1');
  assert.equal(next.ok, true, '後始末のあとは元の CLI へ渡せる');
  next.release();
  await tick(f.runtime);
  assert.equal(f.view().handoffNotice, 'cancelled', '取りやめは、拒否する前に記録している');
  assert.equal(f.view().handoff, null);
});

test('A4: 貼り付けた依頼を除けたか確かめられなかったときは、スマートフォンの送信を元の CLI へ渡さない', async () => {
  const f = await started();
  const gate = deferred();
  f.state.requestGate = gate.promise;
  f.state.requestSent = 'unconfirmed';
  const running = tick(f.runtime);
  await settleLoop();
  const reservation = f.runtime.handoff.reserveSend('1');
  gate.release();
  await running;
  assert.equal(await reservation?.settled, 'unconfirmed');
  assert.equal(f.view().handoffNotice, 'request-unconfirmed');
});

test('A5・U12: 依頼が残っているか未確認の値は、案内と別に貼り付けの直前から保存し、閉じる・再起動で消えず、自動の開始を止める', async () => {
  const f = await started();
  const gate = deferred();
  f.state.requestGate = gate.promise;
  f.state.requestSent = 'unconfirmed';
  const running = tick(f.runtime);
  await settleLoop();
  assert.ok(f.records.get('one').handoffRequestPending, '貼り付けの直前から保存する');
  const token = f.calls.launches[0].token;
  gate.release();
  await running;
  assert.equal(f.view().handoffNotice, 'request-unconfirmed');
  f.runtime.handoff.dismiss('one');
  assert.equal(f.view().handoffNotice, 'request-unconfirmed', '「閉じる」では消えない');
  f.state.time += 600_000;
  await tick(f.runtime);
  assert.equal(f.calls.requests.length, 1, '確かめるまで、自動では始めない');
  // アプリを閉じて再起動しても、同じ世代の CLI なら案内を出し、自動では始めない。
  const restarted = fixture({ stored: f.records.get('one'), overrides: { restore: restoreAs(token, ORIGINAL) } });
  await restarted.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal(restarted.view().handoffNotice, 'request-unconfirmed', '再起動後も案内を出す');
  await tick(restarted.runtime);
  assert.equal(restarted.calls.requests.length, 0);
  // 貼り付けの途中でアプリが終わった記録（段階 1/2）も、確認待ちを残す。
  const crashed = fixture({ stored: { ...f.records.get('one'), handoff: { phase: 'summarizing', requestId: REQUEST, previousConversationId: ORIGINAL, startedAt: 1 } }, overrides: { restore: restoreAs(token, ORIGINAL) } });
  await crashed.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal(crashed.view().handoffNotice, 'request-unconfirmed');
});

test('A5・U12: 依頼を受理した・除いたと確かめられたときは、確認待ちを残さない', async () => {
  for (const sent of ['delivered', 'not-sent']) {
    const f = await started();
    f.state.requestSent = sent;
    await tick(f.runtime);
    assert.equal(f.records.get('one').handoffRequestPending, undefined, sent);
    assert.equal(f.view().handoffNotice === 'request-unconfirmed', false);
  }
});

test('A5・U12: 「今すぐやり直す」は、同じ世代の入力欄が空と確かめられたときだけ解除して始め、確かめられなければ案内を残す', async () => {
  const f = await started();
  f.state.requestSent = 'unconfirmed';
  await tick(f.runtime);
  assert.equal(f.view().handoffNotice, 'request-unconfirmed');
  const withText = idle('claude', { cursorX: 6, cursorY: 1, lines: [{ text: '────' }, { text: '❯ 書きかけ' }, { text: '────' }, { text: '? for shortcuts' }] });
  f.state.screen = withText;
  const filled = await f.runtime.handoff.retryNow('one');
  assert.equal(filled?.ok, false, '入力欄に文字が残っている');
  assert.equal(filled?.reason, 'input-not-empty');
  assert.equal(f.view().handoffNotice, 'request-unconfirmed', '案内を残す');
  f.state.screen = null;
  const unknown = await f.runtime.handoff.retryNow('one');
  assert.equal(unknown?.ok, false, '画面が取れないときも解除しない');
  assert.equal(f.view().handoffNotice, 'request-unconfirmed');
  f.state.screen = idle('claude');
  f.state.screenCurrent = false;
  assert.equal((await f.runtime.handoff.retryNow('one'))?.ok, false, '照合できない画面では解除しない');
  f.state.screenCurrent = true;
  const empty = await f.runtime.handoff.retryNow('one');
  assert.equal(empty?.ok, true);
  assert.equal(f.view().handoffNotice, null);
  f.state.requestSent = 'delivered';
  f.state.time += 60_000;
  await tick(f.runtime);
  assert.equal(f.calls.requests.length, 2, '解除したあとは始める');
});

test('A16: 引き継ぎの開始は、最後の await のあとで送信の予約を確かめ直し、予約を解放できるのは取った処理だけ', async () => {
  const f = await started();
  const gate = deferred();
  f.state.measureGate = gate.promise;
  const running = tick(f.runtime);
  await settleLoop();
  const reservation = f.runtime.handoff.reserveSend('1');
  assert.equal(reservation.ok, true, '測っている間に、スマートフォンの送信が予約を取った');
  gate.release();
  await running;
  assert.equal(f.calls.requests.length, 0, '予約の間は要点を頼まない');
  assert.equal(f.runtime.handoff.reserveSend('1').ok, false, '開始処理が予約を解放していない');
  f.state.measureGate = null;
  reservation.release();
  reservation.release();
  f.state.time += 20_000;
  await tick(f.runtime);
  assert.equal(f.calls.requests.length, 1, '予約が済めば始められる');
  assert.equal(f.runtime.handoff.reserveSend('1').ok, true, '引き継ぎの開始処理が済んだあと、予約は空いている');
});

test('A16: 予約の持ち主でない処理が、別の予約を解放しない', async () => {
  const f = await started();
  const first = f.runtime.handoff.reserveSend('1');
  first.release();
  const second = f.runtime.handoff.reserveSend('1');
  first.release();
  assert.equal(f.runtime.handoff.reserveSend('1').ok, false, '古い予約の解放が、新しい予約を外さない');
  second.release();
  assert.equal(f.runtime.handoff.reserveSend('1').ok, true);
});

test('A17: 再起動で復元した候補の確認にも期限を設け、画面や状態を取れないまま超えたら元の会話へ戻す', async () => {
  const f = fixture({ stored: switchingRecord(), overrides: { restore: restoreAs(CANDIDATE_TOKEN, ORIGINAL) } });
  f.state.seen = true;
  f.state.percent = 10;
  f.state.screen = null;
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal(f.view().handoff.phase, 'switching', '期限内は、同じ所有者の CLI の画面を取り直して待つ');
  assert.equal(f.records.get('one').handoff.rollback, undefined);
  for (let i = 0; i < 5; i += 1) { f.state.time += CONFIRM_TIMEOUT_MS / 2; await tick(f.runtime); }
  assert.ok(f.calls.launches.length > 0, '期限を超えたら元の会話を開き直す');
  assert.equal(f.calls.launches.at(-1).conversationId, ORIGINAL);
  assert.equal(f.view().handoff, null, '開き直した CLI の生存を確かめて復旧を終える');
  assert.equal(f.view().handoffNotice, 'failed');
});

test('A19: 停止の保存に失敗したら、実行中の引き継ぎの確認と期限は保たれる（保存に成功してから戻す）', async () => {
  const f = await switching();
  f.state.seen = false;
  f.state.saveFailsStop = true;
  await assert.rejects(f.runtime.stop('one'));
  await tick(f.runtime);
  assert.equal(f.view().handoff.phase, 'switching', '候補の確認を続ける');
  assert.equal(f.records.get('one').handoff.rollback, undefined, '応答期限内の候補を巻き戻さない');
  f.state.saveFailsStop = false;
  f.state.seen = true;
  await tick(f.runtime);
  assert.equal(f.view().handoffNotice, 'done');
});

test('A3: 確定の直前に画面を照合し直し、古ければ取り直して、確かめられるまで確定しない', async () => {
  const f = await switching();
  f.state.seen = true;
  f.state.screenCurrent = false;
  await tick(f.runtime);
  assert.equal(f.view().handoff.phase, 'switching', '古い画面のままでは確定しない');
  assert.equal(f.view().conversationId, ORIGINAL);
  f.state.screenCurrent = true;
  await tick(f.runtime);
  assert.equal(f.view().handoffNotice, 'done');
});

// ---- 4 回目の指摘（A3・A4・A5・A17・A20）。全状態 × 割り込み × 失敗の組み合わせは tests/residentHandoffMatrix.test.js。ここは道筋ごとの確認 ----
test('A3（4 回目）: 画面から CLI の状態を判別できない間は確定せず、期限内に取り直す。期限を超えたら戻す', async () => {
  const f = await switching();
  f.state.seen = true;
  f.state.screen = idle('claude', { bracketedPaste: false }); // 状態を判別できない（target-state-unknown）
  await tick(f.runtime);
  assert.equal(f.view().handoff.phase, 'switching', '判別できない間は確定しない');
  assert.equal(f.view().conversationId, ORIGINAL);
  f.state.screen = idle('claude');
  await tick(f.runtime);
  assert.equal(f.view().handoffNotice, 'done', '判別できたら、期限内に確定する');
  const late = await switching();
  late.state.seen = true;
  late.state.screen = idle('claude', { bracketedPaste: false });
  late.state.time += CONFIRM_TIMEOUT_MS;
  await tick(late.runtime);
  assert.equal(late.records.get('one').handoff.rollback, true, '期限を超えたら元の会話へ戻す');
});

test('A3（4 回目）: 復元した候補も、画面から状態を判別できない間は確定しない', async () => {
  const f = fixture({ stored: switchingRecord(), overrides: { restore: restoreAs(CANDIDATE_TOKEN, ORIGINAL) } });
  f.state.seen = true;
  f.state.percent = 10;
  f.state.screen = idle('claude', { bracketedPaste: false });
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal(f.view().conversationId, ORIGINAL, '判別できない間は確定しない');
  assert.equal(f.view().handoff.phase, 'switching');
  f.state.screen = idle('claude');
  await tick(f.runtime);
  assert.equal(f.view().conversationId, CANDIDATE_ID, '判別できたら、期限内に確定する');
});

test('A3（4 回目）: 最初のターンが読み取りの上限まで読んでも終わらないときは、黙って待たず、元の会話へ戻して失敗の案内を出す', async () => {
  const f = await switching();
  f.state.seen = 'limit';
  await tick(f.runtime);
  assert.equal(f.records.get('one').handoff.rollback, true, '確かめられないため戻す（120 秒を待たない）');
  await tick(f.runtime);
  await tick(f.runtime);
  assert.equal(f.view().handoffNotice, 'failed');
  assert.equal(f.view().conversationId, ORIGINAL);
});

test('A4（4 回目）: 結果ファイルを読めない（生存確認が例外）だけでは、候補の CLI を固定したまま外さない', async () => {
  let unreadable = false;
  const f = await switching({ overrides: { alive: async () => { if (unreadable) throw new Error('result file unreadable'); return true; } } });
  assert.equal(f.runtime.handoff.isHolding('1'), true);
  unreadable = true;
  await tick(f.runtime);
  assert.equal(f.view().status, 'error', '表示は異常になる');
  assert.equal(f.runtime.handoff.isHolding('1'), true, '候補が終わったと確かめるまで、入力先は固定する');
  assert.equal(f.runtime.handoff.reserveSend('1').ok, false, 'スマートフォンの送信も通さない');
  assert.equal(f.view().handoff.phase, 'switching', '画面の欄も同じ判定');
  unreadable = false;
  await tick(f.runtime);
  assert.equal(f.view().status, 'running');
  assert.equal(f.runtime.handoff.isHolding('1'), true, '確定するまで固定を続ける');
});

test('A4（4 回目）: 所有権を復元できない間は、照合できた起動票のトークンで候補を見分ける（候補なら固定し、別の世代なら固定しない）', async () => {
  for (const [matched, expected] of [[CANDIDATE_TOKEN, true], ['99999999-9999-4999-8999-999999999999', false], [undefined, true]]) {
    const f = fixture({ stored: switchingRecord(), overrides: { restore: async () => { throw Object.assign(new Error('result unreadable'), { reason: 'restore-failed', matchedToken: matched }); } } });
    f.state.percent = 10;
    await f.runtime.reconcile({ agents: [agent()], error: '' });
    assert.equal(f.view().ownershipPending, true);
    assert.equal(f.runtime.handoff.isHolding('1'), expected, `照合できたトークン ${matched}`);
    assert.equal(f.runtime.handoff.reserveSend('1')?.ok === true, !expected);
    assert.equal(f.view().handoff?.phase === 'switching', expected, '欄の判定も同じ');
  }
});

test('A4（4 回目）: 定義の削除でも、候補の終了を確かめるまで入力先の判定の対象に残す', async () => {
  const gate = deferred();
  let gated = false;
  const f = await switching({ overrides: { stop: async () => { if (gated) await gate.promise; } } });
  gated = true;
  const deleting = f.runtime.reconcile({ agents: [], error: '' });
  await settleLoop();
  assert.equal(f.runtime.handoff.isHolding('1'), true, '終了を待つ間は固定');
  assert.equal(f.runtime.handoff.reserveSend('1')?.ok, false);
  assert.equal(f.runtime.handoff.holdInput('1', 'x'), 'dock');
  assert.deepEqual(f.runtime.handoff.takeHeld('one'), ['x'], '預かった文字を取り出せる');
  gate.release();
  await deleting;
  assert.equal(f.runtime.handoff.isHolding('1'), false, '終了したら対象から外れる');
});

test('A4（4 回目）: 起動の失敗が続いて止まったペインでも、固定の根拠の CLI が終了したと確かめるまで固定し、確かめたら外す', async () => {
  const f = await switching();
  f.state.seen = false;
  f.state.live = false; // 候補が終了した
  f.state.failAll = true; // 元の会話を開き直せない
  await tick(f.runtime);
  f.state.live = true; // 終了を確かめられない状態へ（起動し直しの試みは、生存確認を通らない）
  for (let i = 0; i < 8; i += 1) await tick(f.runtime);
  assert.equal(f.view().status, 'error', '起動の失敗が続いて異常になった');
  assert.equal(f.records.get('one').handoff?.rollback, true);
  f.state.live = true; // 終了を確かめられない（生きている）
  await tick(f.runtime);
  assert.equal(f.runtime.handoff.isHolding('1'), true, '終了を確かめるまで固定');
  assert.equal(f.view().handoff.phase, 'switching');
  f.state.live = false;
  await tick(f.runtime);
  assert.equal(f.runtime.handoff.isHolding('1'), false, '終了を確かめたら外す');
  assert.equal(f.records.get('one').handoff, undefined);
  assert.equal(f.view().handoffNotice, 'failed');
});

test('A5（4 回目）: 所有権の復元が済んでいない間の「今すぐやり直す」は unconfirmed を返し、確認待ちを外さない', async () => {
  const stored = { version: 1, id: 'one', engine: 'claude', stopped: false, status: 'running', termId: '1', conversationId: ORIGINAL, failures: 0, error: '', definitionHash: '',
    ownerToken: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', handoffRequestPending: { requestId: REQUEST, token: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', at: 1 } };
  const f = fixture({ stored, overrides: { restore: async () => { throw Object.assign(new Error('unreadable'), { reason: 'restore-failed', matchedToken: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }); } } });
  f.state.percent = 10;
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  const result = await f.runtime.handoff.retryNow('one');
  assert.deepEqual(result, { ok: false, reason: 'unconfirmed' });
  assert.ok(f.records.get('one').handoffRequestPending, '確認待ちを外さない');
  // 別の世代と確かめられたとき（復元済み・トークンが違う）は外す。
  const g = fixture({ stored, overrides: { restore: restoreAs('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', ORIGINAL) } });
  g.state.percent = 10;
  await g.runtime.reconcile({ agents: [agent()], error: '' });
  await tick(g.runtime);
  assert.equal(g.records.get('one').handoffRequestPending, undefined, '別の世代の CLI なら、入力欄は新しくなっている');
  const unknown = await f.runtime.handoff.retryNow('nobody');
  assert.deepEqual(unknown, { ok: false, reason: 'unavailable' });
});

test('A17（4 回目）: 復元した CLI の状態を取れない周期は、所有トークンと世代を照合し直し、状態の復元をやり直してから画面を取る', async () => {
  let restores = 0;
  let lifecycle = false;
  const f = fixture({ stored: switchingRecord(), overrides: {
    restore: async () => { restores += 1; lifecycle = restores >= 2; return { token: CANDIDATE_TOKEN, termId: '1', engine: 'claude', conversationId: ORIGINAL, definitionHash: definitionHash(agent()), cwd: '/tmp' }; },
    screen: async () => (lifecycle ? idle('claude') : null),
  } });
  f.state.seen = true;
  f.state.percent = 10;
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  assert.ok(restores >= 2, '状態を取れない周期に、同じ CLI の状態の復元をやり直した');
  assert.equal(f.view().conversationId, CANDIDATE_ID, '期限内に確定する（巻き戻さない）');
  assert.equal(f.calls.launches.length, 0);
});

test('A20（4 回目）: 依頼の貼り付けの前に、確認待ちを保存する。保存できなければ貼り付けない', async () => {
  const holder = {};
  const savedBeforePaste = [];
  const f = await started({ deps: { requestSummary: async () => { savedBeforePaste.push(!!holder.f.records.get('one')?.handoffRequestPending); return 'delivered'; } } });
  holder.f = f;
  let failing = true;
  f.options.files.save = record => { if (failing && record.handoff) throw new Error('disk full'); f.records.set(record.id, JSON.parse(JSON.stringify(record))); };
  f.state.time += 20_000;
  await tick(f.runtime);
  assert.deepEqual(savedBeforePaste, [], '保存できなければ依頼を貼り付けない');
  assert.equal(f.view().handoff, null);
  failing = false;
  f.state.time += 20_000;
  await tick(f.runtime);
  assert.deepEqual(savedBeforePaste, [true], '保存できれば次の周期で始め、貼り付けの前に確認待ちが保存されている');
});

test('A20（4 回目）: 確定・巻き戻しを保存できなければ保留を続け、次の周期でやり直す', async () => {
  for (const [name, setup] of [['確定', f => { f.state.seen = true; }], ['巻き戻し', f => { f.state.screen = idle('claude', { status: 'waiting' }); }]]) {
    const f = await switching();
    let failing = true;
    f.options.files.save = record => { if (failing) throw new Error('disk full'); f.records.set(record.id, JSON.parse(JSON.stringify(record))); };
    setup(f);
    const before = JSON.stringify(f.records.get('one'));
    await tick(f.runtime);
    assert.equal(f.runtime.handoff.isHolding('1'), true, `${name}: 保留を続ける`);
    assert.equal(f.view().conversationId, ORIGINAL, `${name}: 進めない`);
    assert.equal(JSON.stringify(f.records.get('one')), before, `${name}: 保存した記録は変わらない`);
    failing = false;
    await tick(f.runtime);
    await tick(f.runtime);
    await tick(f.runtime);
    assert.equal(f.runtime.handoff.isHolding('1'), false, `${name}: 保存できたら、次の周期で進む`);
  }
});

test('A20（4 回目）: 編集・削除の取りやめも、保存できるまで実行中の値と入力先を変えず、次の周期でやり直す', async () => {
  const f = await switching();
  let failing = true;
  f.options.files.save = record => { if (failing) throw new Error('disk full'); f.records.set(record.id, JSON.parse(JSON.stringify(record))); };
  await f.runtime.reconcile({ agents: [{ ...agent(), role: '編集後' }], error: '' });
  assert.equal(f.runtime.handoff.isHolding('1'), true);
  assert.ok(f.records.get('one').handoff.candidateToken, '保存した記録はそのまま');
  f.state.seen = true;
  await tick(f.runtime);
  assert.equal(f.view().conversationId, ORIGINAL, '編集を受けたあとは、保存できるまでも、候補を確定しない');
  failing = false;
  await tick(f.runtime);
  assert.equal(f.records.get('one').handoff, undefined, '保存できたら取りやめる');
  assert.equal(f.calls.launches.at(-1).conversationId, ORIGINAL, '元の会話で起動し直す');
  assert.equal(f.view().conversationId, ORIGINAL);
});

test('A20（4 回目）: 「今すぐやり直す」は、保存できなければ何も変えず save-failed を返す', async () => {
  const f = await started();
  f.state.requestSent = 'unconfirmed';
  await tick(f.runtime);
  let failing = true;
  f.options.files.save = record => { if (failing) throw new Error('disk full'); f.records.set(record.id, JSON.parse(JSON.stringify(record))); };
  assert.deepEqual(await f.runtime.handoff.retryNow('one'), { ok: false, reason: 'save-failed' });
  assert.equal(f.view().handoffNotice, 'request-unconfirmed', '案内を残す');
  failing = false;
  assert.equal((await f.runtime.handoff.retryNow('one')).ok, true);
});

test('入力の預かり: 上限（64 KiB）を超える 1 回の入力は途中で切らず預からず、拒否の出来事を連番で渡す（表示と解除は画面が決める）。上限内の入力は預かれる', async () => {
  const f = await switching();
  assert.equal(f.runtime.handoff.holdInput('1', 'a'.repeat(40_000)), 'dock');
  assert.equal(f.view().heldInputRejections, 0);
  assert.equal(f.runtime.handoff.holdInput('1', 'b'.repeat(40_000)), 'overflow', '入りきらない 1 回は丸ごと預からない');
  assert.equal(f.view().heldInputRejections, 1, '預かれなかった出来事を連番で渡す');
  const held = f.runtime.handoff.takeHeld('one');
  assert.deepEqual(held, ['a'.repeat(40_000)], '途中までは預からない');
  assert.equal(f.runtime.handoff.holdInput('1', 'c'), 'dock', '上限内ならそのあとも預かれる');
  assert.equal(f.view().heldInputRejections, 1, '連番は拒否のときだけ進む');
  f.state.seen = true;
  await tick(f.runtime);
  assert.equal(f.view().handoffNotice, 'done');
  assert.equal(f.view().heldInputRejections, 1, '本体は連番を戻さない（消すのは画面の共有の入れ物）');
  assert.equal('heldInputOverflow' in f.view(), false, '真偽値の状態は廃止');
});

test('入力の預かり: 依頼の貼り付け中に上限を超えても、同じく知らせる', async () => {
  const f = await started();
  const gate = deferred();
  f.state.requestGate = gate.promise;
  f.state.time += 20_000;
  const running = tick(f.runtime);
  await settleLoop();
  assert.equal(f.runtime.handoff.holdInput('1', 'x'.repeat(70_000)), 'overflow', '依頼の貼り付け中でも、黙って捨てない');
  assert.equal(f.view().heldInputRejections, 1);
  gate.release();
  await running;
});

// ---- 6 回目の指摘（A20・A23・A24・A25）----
const edited = { ...agent(), name: 'one-edited' }; // 定義（definitionHash）が変わる編集

test('A20（6 回目）: 候補を起動する前に、候補の定義の指紋を保存する。再起動のとき、ペインが残っていなくても、いまの定義と違えば、その候補を確定しない', async () => {
  const f = await switching();
  const saved = f.records.get('one');
  assert.equal(saved.handoff.candidateDefinitionHash, definitionHash(agent()), '候補の定義の指紋を、候補の起動の保存と一緒に残す');
  for (const withPane of [true, false]) {
    const restart = fixture({ stored: JSON.parse(JSON.stringify(f.records.get('one'))), overrides: withPane ? { restore: restoreAs(CANDIDATE_TOKEN, ORIGINAL) } : {} });
    restart.state.seen = true; restart.state.percent = 10;
    await restart.runtime.reconcile({ agents: [edited], error: '' }); // 再起動の前に、定義が編集されていた
    assert.notEqual(restart.view().conversationId, saved.handoff.candidateId || CANDIDATE_ID, `${withPane ? 'ペインあり' : 'ペインなし'}: 編集前の定義で起動した候補を確定しない`);
    assert.equal(restart.view().handoffNotice === 'done', false);
  }
});

test('A23（6 回目）: Codex の候補の会話 ID がまだ分からない間は、応答が無いのとは別に扱い、期限までは待って、期限が来たら元の会話へ戻る', async () => {
  const f = fixture({ stored: switchingRecord({ candidateId: undefined }, { engine: 'codex', status: 'running' }), overrides: { restore: async () => ({ token: CANDIDATE_TOKEN, termId: '1', engine: 'codex', conversationId: null, definitionHash: definitionHash(agent('codex')), cwd: '/tmp' }) } });
  f.state.seen = true; f.state.percent = 10;
  await f.runtime.reconcile({ agents: [agent('codex')], error: '' });
  assert.equal(f.view().conversationId, ORIGINAL);
  assert.equal(f.calls.launches.length, 0, '会話 ID が分からない間は、元の会話へ戻さず、候補をそのまま待つ');
  assert.ok(f.records.get('one').handoff, '引き継ぎを保つ');
  f.state.time += CONFIRM_TIMEOUT_MS + 1000;
  await tick(f.runtime); await tick(f.runtime);
  assert.equal(f.calls.launches.at(-1)?.conversationId, ORIGINAL, '期限が来たら元の会話を開き直す');
});

test('A24（6 回目）: 取りやめた候補のペインを元の会話で起動し直せないまま、その CLI の終了を確かめたら、入力の固定を外す。終了を確かめたことを覚える（discardedGone）ときは起動票も残し、遅れて届く通知で候補の会話の ID を採用しない（組み合わせは通し番号の I10・I11 が受け持つ）', async () => {
  const stored = { ...switchingRecord({}, { ownerToken: CANDIDATE_TOKEN, discardedTokens: [CANDIDATE_TOKEN] }) };
  delete stored.handoff;
  const f = fixture({ stored, overrides: { restore: restoreAs(CANDIDATE_TOKEN, CANDIDATE_ID) } });
  f.state.percent = 10;
  f.state.failAll = true; // 元の会話を開き直せない（ペインは取りやめた候補のまま）
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  f.state.live = false; // 候補の CLI が終了した
  for (let i = 0; i < 3; i += 1) await tick(f.runtime);
  const record = f.records.get('one');
  assert.equal(f.runtime.handoff.isHolding('1'), false, '終了を確かめたら入力の固定は外れる');
  assert.equal(record.discardedGone === true ? Array.isArray(record.discardedTokens) && record.discardedTokens.includes(CANDIDATE_TOKEN) : true, true, '終了を確かめたことを覚えるときは、起動票も残す（ペインを手放すまで）');
  assert.equal(f.runtime.rememberConversation('one', CANDIDATE_TOKEN, CANDIDATE_ID), false, '遅れて届く通知で、候補の会話の ID を採用しない');
  assert.equal(f.view().conversationId, ORIGINAL);
});

test('A25（6 回目）: 送信待ちの一覧を読めなかった間は「読み込み済み」にせず、次の周期で読み直し、読めたら 1 度だけ配達する', async () => {
  const f = await started();
  let failing = true;
  let listCalls = 0;
  const list = f.options.handoff.pending.list;
  f.options.handoff.pending.list = (...args) => { listCalls += 1; if (failing) throw new Error('read error'); return list(...args); };
  f.state.pending = [{ id: 'item-1', text: '預けた文', at: 1, state: 'queued' }];
  f.state.percent = 10;
  await tick(f.runtime);
  assert.equal(f.calls.delivered.length, 0, '一覧を読めない間は配達しない');
  const failedCalls = listCalls;
  failing = false;
  f.state.time += 20_000;
  await tick(f.runtime);
  assert.ok(listCalls > failedCalls, '次の周期で読み直す');
  f.state.time += 20_000;
  await tick(f.runtime); await tick(f.runtime);
  assert.deepEqual(f.calls.delivered, ['預けた文'], '読めたら 1 度だけ配達する（再送しない）');
});

// ---- 7 回目の指摘（A27）----
test('A27: いまの会話の記録を信頼できる場所で読めない間は、要点の依頼を始めない。元の会話はそのまま使え、失敗の案内も出さない。読めれば始める', async () => {
  for (const located of ['no', 'throw']) {
    let state = located;
    const f = await started({ deps: { canStart: async () => { if (state === 'throw') throw new Error('boom'); return state === 'ok'; } } });
    for (let i = 0; i < 3; i += 1) { f.state.time += 20_000; await tick(f.runtime); }
    assert.equal(f.calls.requests.length, 0, `${located}: 要点の依頼を始めない`);
    assert.equal(f.calls.stops.length, 0, `${located}: 元の CLI を止めない`);
    assert.equal(f.view().handoff, null);
    assert.equal(f.view().handoffNotice ?? null, null, `${located}: 失敗の案内を出さない`);
    assert.equal(f.view().conversationId, ORIGINAL, '元の会話のまま');
    assert.equal(f.runtime.handoff.isHolding('1'), false, '入力の固定が入らない');
    state = 'ok';
    f.state.time += 20_000;
    await tick(f.runtime);
    assert.equal(f.calls.requests.length, 1, `${located}: 始めてよくなったら始める`);
  }
});

// ---- 相談ルーム（#734）の新着の配達 ----------------------------------------------------------

test('deliverRoom: 待機中で入力欄が空のときだけ、引き継ぎと同じ貼り付けの経路で届ける。結果は 3 つに分かれる', async () => {
  const f = await started();
  f.state.percent = 10;
  await tick(f.runtime);
  const delivered = await f.runtime.deliverRoom('one', '【相談ルームからの新着】\nこんにちは');
  assert.deepEqual(delivered, { status: 'delivered' });
  assert.deepEqual(f.calls.delivered, ['【相談ルームからの新着】\nこんにちは']);
  f.state.deliver = 'unconfirmed';
  assert.deepEqual(await f.runtime.deliverRoom('one', '二通目'), { status: 'unconfirmed' });
  f.state.deliver = 'not-sent';
  assert.deepEqual(await f.runtime.deliverRoom('one', '三通目'), { status: 'not-sent' });
  assert.deepEqual(await f.runtime.deliverRoom('missing', 'x'), { status: 'not-sent', reason: 'not-found' });
  assert.deepEqual(await f.runtime.deliverRoom(undefined, 'x'), { status: 'not-sent', reason: 'not-found' });
});

test('deliverRoom: 処理中・裏作業・入力待ち・書きかけ・変換中・入力欄不明では何も書かない（引き継ぎの預かった文と違い、処理中にも割り込まない）', async () => {
  const f = await started();
  f.state.percent = 10;
  await tick(f.runtime);
  const cases = [
    [idle('claude', { status: 'running' }), 'busy'], [idle('claude', { backgroundWorkRunning: true }), 'busy'],
    [idle('claude', { status: 'waiting' }), 'waiting'], [idle('claude', { composing: true }), 'input-not-empty'],
    [{ ...idle('claude'), cursorX: 6, lines: [{ text: '────' }, { text: '❯ 書きかけ' }, { text: '────' }, { text: '? for shortcuts' }] }, 'input-not-empty'],
    [null, 'unknown'], [idle('claude', { bracketedPaste: false }), 'unknown'],
  ];
  for (const [screen, reason] of cases) {
    f.state.screen = screen;
    const result = await f.runtime.deliverRoom('one', '新着');
    assert.deepEqual(result, { status: 'not-sent', reason }, reason);
  }
  assert.equal(f.calls.delivered.length, 0, '何も書いていない');
});

test('deliverRoom: 使えない本文（空・制御文字・4,000 文字超）は書かない。呼び出し側の事情（スレッドの停止など）で続けられないときも、書かない', async () => {
  const f = await started();
  f.state.percent = 10;
  await tick(f.runtime);
  for (const text of ['  ', 'a\u001bb', 'a\u200bb', 'a'.repeat(4001), 5]) assert.deepEqual(await f.runtime.deliverRoom('one', text), { status: 'not-sent', reason: 'invalid' });
  assert.deepEqual(await f.runtime.deliverRoom('one', '新着', { shouldContinue: () => false }), { status: 'not-sent' });
  assert.equal(f.calls.delivered.length, 0);
  assert.deepEqual(await f.runtime.deliverRoom('one', '新着', { shouldContinue: () => true }), { status: 'delivered' });
});

test('deliverRoom: 引き継ぎ中・停止中・異常は書かない', async () => {
  const f = await started();
  await tick(f.runtime); // 量が基準に達していて、引き継ぎの段階 1/2 に入る
  assert.equal(f.view().handoff.phase, 'summarizing');
  assert.deepEqual(await f.runtime.deliverRoom('one', '新着'), { status: 'not-sent', reason: 'handoff' });
  await f.runtime.stop('one');
  assert.deepEqual(await f.runtime.deliverRoom('one', '新着'), { status: 'not-sent', reason: 'stopped' });
  assert.equal(f.calls.delivered.length, 0);
});

test('deliverRoom: 配達の間は送信の予約を取り、POST /api/send・引き継ぎ・別の配達と混ざらない。終わったら必ず外す（例外でも）', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = await started({ overrides: {}, deps: { deliverText: async () => { await gate; return 'delivered'; } } });
  f.state.percent = 10;
  await tick(f.runtime);
  const first = f.runtime.deliverRoom('one', '新着');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.runtime.handoff.reserveSend('1').ok, false, '配達の最中は、/api/send の予約を取れない');
  assert.equal(f.runtime.handoff.isHolding('1'), true);
  assert.deepEqual(await f.runtime.deliverRoom('one', '別の配達'), { status: 'not-sent', reason: 'busy' });
  assert.equal((await f.runtime.canDeliver('one')).reason, 'busy');
  release();
  assert.deepEqual(await first, { status: 'delivered' });
  assert.equal(f.runtime.handoff.reserveSend('1').ok, true, '終わったら予約を外す');
  const thrown = await started({ deps: { deliverText: async () => { throw new Error('boom'); } } });
  thrown.state.percent = 10;
  await tick(thrown.runtime);
  assert.deepEqual(await thrown.runtime.deliverRoom('one', '新着'), { status: 'unconfirmed' });
  assert.equal(thrown.runtime.handoff.isHolding('1'), false);
});

// ---- 相談ルームの配達と、定義の反映・停止・利用者の入力との直列化 -------------------------------

test('deliverRoom: 定義が編集されたあとの旧 CLI へは、配達を始めない（定義の反映と配達が同じ予約で直列になる）', async () => {
  const live = { definition: agent() };
  const f = await started({ overrides: { latestDefinition: () => live.definition } });
  f.state.percent = 10;
  await tick(f.runtime);
  assert.deepEqual(await f.runtime.deliverRoom('one', '新着'), { status: 'delivered' }, '定義が一致していれば届ける');
  live.definition = { ...agent(), role: '編集後の役割' };
  assert.deepEqual(await f.runtime.deliverRoom('one', '新着'), { status: 'not-sent', reason: 'definition-changed' });
  assert.equal(f.calls.delivered.length, 1, '編集後は何も書かない');
});

test('deliverRoom: 画面を確かめている間・貼り付けたあとに、定義の編集・停止が起きたら、貼り付けと Enter の直前の照合で続けない', async () => {
  const live = { definition: agent(), hook: null };
  const f = await started({ overrides: { latestDefinition: () => live.definition, screen: async () => { live.hook?.(); return f.state.screen; } } });
  f.state.percent = 10;
  await tick(f.runtime);
  live.hook = () => { live.definition = { ...agent(), role: '画面の確認中に編集' }; };
  assert.deepEqual(await f.runtime.deliverRoom('one', '新着'), { status: 'not-sent', reason: 'definition-changed' });
  assert.equal(f.calls.delivered.length, 0, '画面の確認の待ちの間に変わったら、貼り付けない');
  live.hook = null;
  live.definition = agent();
  // 貼り付けのあと（Enter の直前の確認）に編集が起きる。
  const g = await started({ deps: { deliverText: async ({ shouldContinue }) => { live.definition = { ...agent(), role: '貼り付け後に編集' }; return shouldContinue() ? 'delivered' : 'not-sent'; } },
    overrides: { latestDefinition: () => live.definition } });
  g.state.percent = 10;
  await tick(g.runtime);
  assert.deepEqual(await g.runtime.deliverRoom('one', '新着'), { status: 'not-sent', reason: 'definition-changed' }, '貼り付け後の照合で続けない（自動挿入分の取り除きは貼り付けの経路が行う）。中止の理由も返す');
});

test('deliverRoom: 配達の最中は、定義の編集による起動し直しを始めない。配達が終わった次の周期で起動し直す', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = await started({ deps: { deliverText: async () => { await gate; return 'delivered'; } } });
  f.state.percent = 10;
  await tick(f.runtime);
  const before = f.calls.launches.length;
  const running = f.runtime.deliverRoom('one', '新着');
  await new Promise(resolve => setImmediate(resolve));
  await f.runtime.reconcile({ agents: [{ ...agent(), role: '配達中に編集' }], error: '' });
  f.state.time += 20_000;
  await tick(f.runtime);
  assert.equal(f.calls.launches.length, before, '配達中は旧 CLI を起動し直さない');
  assert.equal(f.calls.stops.length, 0);
  release();
  assert.deepEqual(await running, { status: 'delivered' });
  f.state.percent = 10;
  await tick(f.runtime);
  assert.equal(f.calls.launches.length, before + 1, '配達が終わったあとは、定義の反映で起動し直す');
});

test('deliverRoom: 画面を確かめている間に利用者が打鍵・貼り付けを始めたら、書かない。その打鍵は書く欄に預ける', async () => {
  const input = { revision: 0 };
  const f = await started({ deps: { userInputRevision: () => input.revision }, overrides: { screen: async () => { input.revision += 1; f.runtime.handoff.holdInput('1', 'abc'); return f.state.screen; } } });
  f.state.percent = 10;
  await tick(f.runtime);
  assert.deepEqual(await f.runtime.deliverRoom('one', '新着'), { status: 'not-sent', reason: 'input-not-empty' });
  assert.equal(f.calls.delivered.length, 0);
  assert.equal(f.view().handoff, null);
  assert.deepEqual(f.runtime.handoff.takeHeld('one'), ['abc'], '配達の間の打鍵は、端末へは戻さず、書く欄に預ける');
});

test('deliverRoom: 貼り付けたあとに利用者が入力を始めたら、Enter の前に取りやめる。取り除けたか確かめられなくても、打鍵は書く欄に預ける', async () => {
  const input = { revision: 0 };
  let outcome = 'not-sent';
  const f = await started({ deps: { userInputRevision: () => input.revision,
    deliverText: async ({ shouldContinue }) => { input.revision += 1; f.runtime.handoff.holdInput('1', 'xyz'); return shouldContinue() ? 'delivered' : outcome; } } });
  f.state.percent = 10;
  await tick(f.runtime);
  assert.deepEqual(await f.runtime.deliverRoom('one', '新着'), { status: 'not-sent', reason: 'input-not-empty' }, '入力が来たら続けない');
  assert.deepEqual(f.runtime.handoff.takeHeld('one'), ['xyz'], '取りやめたときも、書く欄に預ける');
  outcome = 'unconfirmed';
  assert.deepEqual(await f.runtime.deliverRoom('one', '新着'), { status: 'unconfirmed' });
  assert.deepEqual(f.runtime.handoff.takeHeld('one'), ['xyz'], '取り除けたか分からないときも、書く欄に預ける');
});

test('deliverRoom: 配達の最初の画面確認の間に、停止と再開が済んだときは、書かず、停止があったことを理由として返す', async () => {
  const hook = { run: null };
  const f = await started({ overrides: { screen: async () => { hook.run?.(); return f.state.screen; } } });
  f.state.percent = 10;
  await tick(f.runtime);
  hook.run = () => { f.runtime.stop('one').catch(() => {}); f.runtime.resume('one').catch(() => {}); };
  assert.deepEqual(await f.runtime.deliverRoom('one', '新着'), { status: 'not-sent', reason: 'stopped' });
  assert.equal(f.calls.delivered.length, 0);
  assert.equal(f.runtime.stopRevision('one') > 0, true, '停止を受け付けた回数が進む');
});

test('deliverRoom: 貼り付けたあと（Enter の前）に、停止と再開が済んだときも、続けず、停止があったことを理由として返す', async () => {
  const hook = { run: null };
  const f = await started({ deps: { deliverText: async ({ shouldContinue }) => { hook.run?.(); return shouldContinue() ? 'delivered' : 'not-sent'; } } });
  f.state.percent = 10;
  await tick(f.runtime);
  hook.run = () => { f.runtime.stop('one').catch(() => {}); f.runtime.resume('one').catch(() => {}); };
  assert.deepEqual(await f.runtime.deliverRoom('one', '新着'), { status: 'not-sent', reason: 'stopped' });
});

test('停止を受け付けた回数は運用記録に永続化する。再開では変えず、再起動のあとも引き継ぐ。再開は、相談ルームの保存を待たない', async () => {
  const f = await started();
  assert.equal(f.runtime.stopRevision('one'), 0);
  await f.runtime.stop('one');
  assert.equal(f.runtime.stopRevision('one'), 1);
  await f.runtime.resume('one');
  assert.equal(f.runtime.stopRevision('one'), 1, '再開では変えない');
  await f.runtime.stop('one');
  assert.equal(f.runtime.stopRevision('one'), 2);
  assert.equal(f.records.get('one').stopCount, 2, '運用記録に保存される');
  const restarted = fixture({ stored: f.records.get('one') });
  await restarted.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal(restarted.runtime.stopRevision('one'), 2, '再起動のあとも引き継ぐ');
});

test('停止の保存に失敗したときは、停止を受け付けた回数を進めない', async () => {
  const f = await started();
  f.state.saveFailsStop = true;
  await assert.rejects(f.runtime.stop('one'), /disk full/);
  assert.equal(f.runtime.stopRevision('one'), 0);
});

for (const outcome of ['delivered', 'not-sent', 'unconfirmed', 'throw']) {
  test(`deliverRoom: 配達が ${outcome} で終わっても、配達の間に預かった打鍵は端末へ戻さず、順番どおり書く欄に預ける（貼り付けは改行を保つ印で囲む）`, async () => {
    const f = await started({ deps: { deliverText: async ({ shouldContinue }) => {
      f.runtime.handoff.holdInput('1', 'abc');
      f.runtime.handoff.holdInput('1', '一行目\n二行目', { paste: true });
      f.runtime.handoff.holdInput('1', 'def');
      if (outcome === 'throw') throw new Error('write failed');
      return outcome === 'delivered' ? (shouldContinue() ? 'delivered' : 'not-sent') : outcome;
    } } });
    f.state.percent = 10;
    await tick(f.runtime);
    await f.runtime.deliverRoom('one', '新着');
    assert.deepEqual(f.runtime.handoff.takeHeld('one'), ['abc', '\x1b[200~一行目\n二行目\x1b[201~', 'def']);
  });

  test(`要点の依頼が ${outcome} で終わっても、依頼の間に預かった打鍵は端末へ戻さず、順番どおり書く欄に預ける（貼り付けは改行を保つ印で囲む）`, async () => {
    const f = await started();
    const gate = deferred();
    f.state.requestGate = gate.promise;
    f.state.requestSent = outcome === 'throw' ? 'unconfirmed' : outcome;
    const running = tick(f.runtime);
    await new Promise(resolve => setImmediate(resolve));
    f.runtime.handoff.holdInput('1', 'abc');
    f.runtime.handoff.holdInput('1', '一行目\n二行目', { paste: true });
    gate.release();
    await running;
    assert.deepEqual(f.runtime.handoff.takeHeld('one'), ['abc', '\x1b[200~一行目\n二行目\x1b[201~']);
  });
}

test('見守り: 複数画面のまとめ文は内部指定の上限で、相談ルームと同じ配達経路を通る', async () => {
  const f = await started();
  f.state.percent = 10;
  await tick(f.runtime);
  const text = '【見守りの知らせ】\n' + '画面の末尾\n'.repeat(1000);
  assert.deepEqual(await f.runtime.deliverRoom('one', text), { status: 'not-sent', reason: 'invalid' });
  assert.deepEqual(await f.runtime.deliverRoom('one', text, { maxChars: 2 * 1024 * 1024 }), { status: 'delivered' });
  assert.deepEqual(f.calls.delivered, [text]);
});

for (const [patch, expected] of [
  [{ status: 'running' }, 'busy'],
  [{ structuralWaiting: true, waiting: true }, 'waiting'],
  [{ waiting: true }, 'waiting'],
  [{ structuralWaiting: false, externalWaiting: true, waiting: true }, 'waiting'],
  [{ structuralWaiting: false, waiting: true, status: 'waiting', displayStatus: 'waiting' }, null],
]) test('#764 retryNow の確認待ちと本文由来の待機を区別する: ' + JSON.stringify(patch), async () => {
  const f = await started();
  f.state.requestSent = 'unconfirmed';
  await tick(f.runtime);
  f.state.screen = idle('claude', patch);
  const result = await f.runtime.handoff.retryNow('one');
  assert.deepEqual(result, expected ? { ok: false, reason: expected } : { ok: true });
});

for (const kind of ['text', 'background', 'quiet', 'unsettled', 'generation', 'running']) test('#764 review 手動解除: ' + kind, async () => {
  let waits = 0;
  const f = await started({ deps: { retryWait: async () => {
    waits++;
    f.state.time += 100;
    if (kind === 'unsettled') f.state.screen.lastOutputTime = f.state.time;
    if (kind === 'generation') await f.runtime.stop('one');
  } } });
  f.state.requestSent = 'unconfirmed';
  await tick(f.runtime);
  f.state.screen = idle('claude', { waiting: true, structuralWaiting: false, status: 'waiting', lastOutputTime: f.state.time });
  if (kind === 'text') { f.state.screen.lines[1].text = '❯ draft'; f.state.screen.cursorX = 7; }
  if (kind === 'background') f.state.screen.backgroundWorkRunning = true;
  if (kind === 'running') f.state.screen.displayStatus = 'running';
  const result = await f.runtime.handoff.retryNow('one');
  const expected = { text: 'input-not-empty', background: 'busy', running: 'busy', unsettled: 'unsettled', generation: 'unconfirmed' }[kind];
  assert.deepEqual(result, expected ? { ok: false, reason: expected } : { ok: true });
  assert.equal(waits > 0, ['quiet', 'unsettled', 'generation', 'running'].includes(kind));
});

// 表1〜11と、取得の空振り・描き直しの後の変化を偽時計で確認する。
const { deriveStatus } = require('../renderer/statusState');
for (const kind of [
  'status-redraw', 'display-redraw', 'both-redraw', 'running-between-1000-1500', 'running-forever',
  'missing-first', 'missing-middle', 'stale-once', 'missing-forever', 'slow-screens', 'slow-running-screens', 'frozen-clock',
  'generation-change', 'owner-change', 'pending-change', 'handoff-change',
  'text-arrives', 'composition-starts', 'background-starts', 'background-immediate',
  'structural', 'unknown-structural', 'external', 'prose-text', 'plain-text', 'composition',
  'invalid-time', 'no-field', 'no-paste', 'empty', 'recent-forever',
  'running-then-missing-at-deadline', 'recent-then-running-at-deadline',
]) test('#764 判定表: ' + kind, async () => {
  let reads = 0;
  let waits = 0;
  let enabled = false;
  const f = await started({
    overrides: { screen: async () => {
      if (!enabled) return f.state.screen;
      reads++;
      if (kind === 'slow-screens' || kind === 'slow-running-screens') f.state.time += 700;
      if (kind === 'missing-forever' || kind === 'slow-screens' || (kind === 'missing-first' && reads === 1)
        || (kind === 'missing-middle' && reads === 2)
        || (kind === 'running-then-missing-at-deadline' && f.state.time - began >= 2900)) return null;
      const elapsed = f.state.time - began;
      const patch = { structuralWaiting: false };
      if (['status-redraw', 'display-redraw', 'both-redraw', 'running-between-1000-1500'].includes(kind)) {
        // 実際の renderer と同じ1500msの判定から通常の running を作る。
        const status = deriveStatus({ now: f.state.time, lastOutputTime: outputAt, lastInputTime: 0,
          runningIdleTimeoutMs: 1500, runningInputGuardMs: 0 });
        patch.lastOutputTime = outputAt;
        if (kind !== 'display-redraw') patch.status = status;
        if (kind !== 'status-redraw') patch.displayStatus = status;
      }
      if (kind === 'running-forever' || kind === 'slow-running-screens' || kind === 'frozen-clock' || kind === 'running-then-missing-at-deadline'
        || (kind === 'recent-then-running-at-deadline' && elapsed >= 2900)) patch.status = 'running';
      if (['missing-middle', 'generation-change', 'owner-change', 'pending-change', 'handoff-change',
        'text-arrives', 'composition-starts', 'background-starts'].includes(kind) && reads === 1) patch.status = 'running';
      if (kind === 'recent-forever' || kind === 'recent-then-running-at-deadline') patch.lastOutputTime = f.state.time;
      if ((kind === 'composition-starts' && waits) || kind === 'composition') patch.composing = true;
      if ((kind === 'background-starts' && waits) || kind === 'background-immediate') {
        patch.backgroundWorkRunning = true; patch.status = 'running';
      }
      if (kind === 'structural') { patch.structuralWaiting = true; patch.waiting = true; }
      if (kind === 'unknown-structural') { delete patch.structuralWaiting; patch.waiting = true; }
      if (kind === 'external') patch.externalWaiting = true;
      if (kind === 'invalid-time') patch.lastOutputTime = NaN;
      if (kind === 'no-field') patch.lines = [];
      if (kind === 'no-paste') patch.bracketedPaste = false;
      if (kind === 'prose-text') { patch.waiting = true; patch.status = 'running'; }
      if (['prose-text', 'plain-text'].includes(kind) || (kind === 'text-arrives' && waits)) {
        patch.lines = [{ text: '────' }, { text: '❯ draft' }, { text: '────' }]; patch.cursorX = 7;
      }
      return idle('claude', patch);
    }, isScreenCurrent: () => kind === 'owner-change' ? waits === 0 : !(kind === 'stale-once' && reads === 1) },
    deps: { retryWait: async ms => {
      waits++;
      if (kind !== 'frozen-clock') f.state.time += ms;
      if (kind === 'generation-change') await f.runtime.stop('one');
      const entry = f.runtime.handoff.byTermId('1');
      if (kind === 'owner-change') entry.token = 'new-owner';
      if (kind === 'pending-change') entry.record.handoffRequestPending = { ...entry.record.handoffRequestPending };
      if (kind === 'handoff-change') entry.record.handoff = { phase: 'summarizing' };
    } },
  });
  f.state.requestSent = 'unconfirmed';
  await tick(f.runtime);
  const began = f.state.time;
  const outputAt = began - (kind === 'running-between-1000-1500' ? 1200 : 0);
  enabled = true;
  const result = await f.runtime.handoff.retryNow('one');
  const reason = {
    'running-forever': 'busy', 'frozen-clock': 'busy', 'missing-forever': 'unconfirmed', 'slow-screens': 'unconfirmed', 'slow-running-screens': 'busy',
    'generation-change': 'unconfirmed', 'owner-change': 'unconfirmed', 'pending-change': 'unconfirmed', 'handoff-change': 'unconfirmed',
    'text-arrives': 'input-not-empty', 'composition-starts': 'input-not-empty', 'background-starts': 'busy',
    'background-immediate': 'busy', structural: 'waiting', 'unknown-structural': 'waiting', external: 'waiting',
    'prose-text': 'input-not-empty', 'plain-text': 'input-not-empty', composition: 'input-not-empty',
    'invalid-time': 'unconfirmed', 'no-field': 'unconfirmed', 'no-paste': 'unconfirmed', 'recent-forever': 'unsettled',
    'running-then-missing-at-deadline': 'unconfirmed', 'recent-then-running-at-deadline': 'busy',
  }[kind];
  assert.deepEqual(result, reason ? { ok: false, reason } : { ok: true });
  if (kind === 'slow-screens' || kind === 'slow-running-screens') { assert.equal(reads, 4); assert.equal(waits, 3); }
  if (['frozen-clock', 'running-forever', 'missing-forever'].includes(kind)) assert.equal(reads, 30);
  if (['status-redraw', 'display-redraw', 'both-redraw'].includes(kind)) assert.ok(f.state.time - began > 1500);
  if (kind === 'running-between-1000-1500') assert.ok(waits > 0);
  if (kind === 'background-immediate') assert.equal(waits, 0);
  if (['generation-change', 'owner-change', 'pending-change', 'handoff-change', 'text-arrives', 'composition-starts', 'background-starts'].includes(kind)) assert.equal(waits, 1);
  if (reason && kind !== 'generation-change' && kind !== 'owner-change') assert.equal(f.view().handoffNotice, 'request-unconfirmed');
});

// 報告文が残る画面でも、安全条件を個別に確かめて配達する。
for (const engine of ['claude', 'codex']) {
  for (const prose of ['引き続きお返事をお待ちしています。', 'お返事待ちは、次の 2 点です', '植草の返信を待っています。']) {
    test(engine + ': 報告文だけの入力待ちには配達する: ' + prose, async () => {
      const f = await started({ engine });
      f.state.percent = 10;
      await tick(f.runtime);
      const screen = idle(engine, { structuralWaiting: false, status: 'waiting' });
      screen.lines.unshift({ text: prose }); screen.cursorY++;
      f.state.screen = screen;
      const { paneActivity, targetReason } = require('../utils/paneSend');
      assert.equal(paneActivity(screen), 'waiting');
      assert.equal(targetReason(screen, f.state.time), 'target-waiting');
      assert.equal((await f.runtime.canDeliver('one')).ok, true);
      assert.equal((await f.runtime.deliverRoom('one', '新着')).status, 'delivered');
      for (const patch of [
        { structuralWaiting: true }, { structuralWaiting: undefined }, { externalWaiting: true },
        { composing: true }, { backgroundWorkRunning: true }, { status: 'running' },
        { displayStatus: 'running' }, { lastOutputTime: f.state.time - 999 },
        { bracketedPaste: false }, { lastOutputTime: NaN }, { lines: [] },
        { lines: screen.lines.map(line => line.text.startsWith(engine === 'claude' ? '❯' : '›') ? { text: line.text + '書きかけ' } : line), cursorX: 7 },
      ]) {
        f.state.screen = { ...screen, ...patch };
        assert.equal((await f.runtime.canDeliver('one')).ok, false, JSON.stringify(patch));
        assert.equal((await f.runtime.deliverRoom('one', '新着')).status, 'not-sent');
      }
      assert.equal(f.calls.delivered.length, 1);
      // 見守りも実際のランタイムの判定と配達を経由させる。
      f.state.screen = screen;
      const { createResidentPaneWatch } = require('../utils/residentPaneWatch');
      const work = { termId: '6', status: 'running' };
      const watch = createResidentPaneWatch({
        files: { load: () => [], save: () => {} }, getStates: () => [work],
        isOpen: () => true, isResident: () => false, isStopped: () => false, stopMark: () => 0,
        canDeliver: id => f.runtime.canDeliver(id),
        deliver: (id, text, options) => f.runtime.deliverRoom(id, text, options),
      });
      watch.register('one', '6');
      work.status = 'idle'; watch.observe(); await watch.pump();
      assert.equal(f.calls.delivered.length, 2);
      assert.match(f.calls.delivered[1], /ペイン 6/);
    });
  }
}

// #744（A174）: 停止を待つ間の保存で引き継いだ停止の失敗は、やり直しに進めないか、やり直しも失敗したら、必ず stop-failed にする。
// 常駐 two は、調停を待たせる別の常駐の削除用。停止の呼び出しは、常駐と回数ごとに止めて、テストから成否を決める。
async function heldStopFixture() {
  const two = { ...agent(), id: 'two', name: 'two' };
  const stops = [];
  const gates = new Map();
  const hold = new Set(['one:1']);
  const f = fixture({ overrides: { stop: async request => {
    stops.push(request.id);
    const key = `${request.id}:${stops.filter(id => id === request.id).length}`;
    if (hold.has(key)) await new Promise((resolve, reject) => gates.set(key, { resolve, reject }));
  } } });
  await f.runtime.reconcile({ agents: [two, agent()], error: '' });
  const idleLoop = async () => { for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve)); };
  const save = f.options.files.save;
  const edit = (role, others = [two]) => f.runtime.reconcile({ agents: [...others, { ...agent(), role }], error: '' }, { retryId: 'one' });
  const stopping = f.runtime.stop('one').then(value => value, error => error.message);
  await idleLoop();
  f.calls.notifications.length = 0;
  return {
    f, two, edit, hold, stopping, idleLoop,
    fail: key => gates.get(key).reject(Object.assign(new Error('cannot stop'), { residentStopFailed: true })),
    release: key => gates.get(key).resolve(),
    breakWrites: () => { f.options.files.save = () => { throw new Error('disk full'); }; },
    failNextWrite: () => { f.options.files.save = () => { f.options.files.save = save; throw new Error('disk full'); }; },
    restoreWrites: () => { f.options.files.save = save; },
    result: () => {
      const view = f.runtime.states().find(state => state.id === 'one');
      return {
        state: view && [view.status, view.reason, view.termId],
        notices: f.calls.notifications.filter(note => note.id === 'one' && note.reason === 'stop-failed').length,
        attempts: stops.filter(id => id === 'one').length,
      };
    },
  };
}
const HELD = ['error', 'stop-failed', '1'];
const STOPPED = ['stopped', '', null];
// 待たされる調停を作る: two を削除して one を編集し、one の最初の停止を失敗させると、調停は two の停止で待つ。
async function waitBehindOtherDeletion(h) {
  h.hold.add('two:1');
  const saving = h.edit('変更', []);
  h.fail('one:1');
  await h.idleLoop();
  return saving;
}
async function waitDuringRetry(h) {
  h.hold.add('one:2');
  const saving = h.edit('変更');
  h.fail('one:1');
  await h.idleLoop();
  return saving;
}

for (const [label, run, expected] of [
  ['保存がずっと書けない', async h => {
    h.breakWrites();
    const saving = h.edit('変更');
    h.fail('one:1');
    await saving;
  }, { state: HELD, notices: 1, attempts: 1 }],
  ['保存時の書き込みの失敗が1回だけ', async h => {
    h.failNextWrite();
    const saving = h.edit('変更');
    h.fail('one:1');
    await saving;
  }, { state: STOPPED, notices: 0, attempts: 2 }],
  ['別の常駐の削除で待たされる間の再編集で書けない', async h => {
    const saving = waitBehindOtherDeletion(h);
    await h.idleLoop();
    h.breakWrites();
    const again = h.edit('再変更', []);
    h.release('two:1');
    await saving; await again;
  }, { state: HELD, notices: 1, attempts: 1 }],
  ['別の常駐の削除で待たされる間に定義を読めなくなる', async h => {
    const saving = waitBehindOtherDeletion(h);
    await h.idleLoop();
    const broken = h.f.runtime.reconcile({ agents: [], error: 'broken definitions' });
    h.release('two:1');
    await saving; await broken;
  }, { state: HELD, notices: 1, attempts: 1 }],
  ['保存のあとで定義を読めなくなる（調停が始まる前）', async h => {
    const saving = h.edit('変更');
    const broken = h.f.runtime.reconcile({ agents: [], error: 'broken definitions' });
    h.fail('one:1');
    await saving; await broken;
  }, { state: HELD, notices: 1, attempts: 1 }],
  ['やり直し中の再編集で書けず、やり直しも失敗する', async h => {
    const saving = waitDuringRetry(h);
    await h.idleLoop();
    h.breakWrites();
    const again = h.edit('再変更');
    h.fail('one:2');
    await saving; await again;
  }, { state: HELD, notices: 1, attempts: 2 }],
]) {
  test(`A174 判定表: ${label}`, async () => {
    const h = await heldStopFixture();
    await run(h);
    assert.deepEqual(await h.stopping, { superseded: true });
    await h.idleLoop();
    assert.deepEqual(h.result(), expected);
    // 書き込みが直って定義が読めれば、やり直して止まり、同じ失敗を重ねて通知しない。
    h.restoreWrites();
    await h.edit('復旧', label.startsWith('別の常駐') ? [] : [h.two]);
    await tick(h.f.runtime);
    assert.deepEqual(h.result().state, STOPPED);
    assert.equal(h.result().notices, expected.notices);
  });
}

test('A174 判定表: 順番待ちの間に停止の要求が2回重なったら、先の要求の失敗は出さず、後の要求の停止に任せる', async () => {
  const two = { ...agent(), id: 'two', name: 'two' };
  let releaseTwo;
  let attempts = 0;
  const f = fixture({ overrides: { stop: async request => {
    if (request.id === 'two') await new Promise(resolve => { releaseTwo = resolve; });
    else if (++attempts === 1) throw Object.assign(new Error('cannot stop'), { residentStopFailed: true });
  } } });
  await f.runtime.reconcile({ agents: [two, agent()], error: '' });
  f.calls.notifications.length = 0;
  const blocking = f.runtime.stop('two'); // 順番待ちを作る（two の停止が終わるまで、one の停止は始まらない）
  const first = f.runtime.stop('one').catch(error => error.message);
  const second = f.runtime.stop('one');
  for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve));
  releaseTwo();
  assert.equal(await first, 'cannot stop');
  await second; await blocking;
  assert.equal(f.calls.notifications.filter(note => note.reason === 'stop-failed').length, 0);
  assert.deepEqual([f.view().status, f.view().reason, f.view().termId], ['stopped', '', null]);
});

// 引き継いだ失敗を持ったまま、再開・削除・別の停止の要求に切り替わったら、古い失敗は出さない。
for (const [label, interrupt] of [
  ['再開', h => h.f.runtime.resume('one')],
  ['削除', h => h.f.runtime.reconcile({ agents: [], error: '' })],
  ['別の停止の要求', h => h.f.runtime.stop('one')],
]) {
  test(`A174 判定表: 待たされる間の${label}のあとは、古い失敗を出さない`, async () => {
    const h = await heldStopFixture();
    const saving = waitBehindOtherDeletion(h);
    await h.idleLoop();
    const next = interrupt(h);
    const broken = label === '削除' ? null : h.f.runtime.reconcile({ agents: [], error: 'broken definitions' });
    h.release('two:1');
    await saving; await next; await broken;
    assert.equal(h.result().notices, 0);
  });

  test(`A174 判定表: やり直し中の${label}のあと、やり直しが失敗しても古い失敗を出さない`, async () => {
    const h = await heldStopFixture();
    const saving = waitDuringRetry(h);
    await h.idleLoop();
    const next = interrupt(h);
    h.fail('one:2');
    await saving; await next;
    assert.equal(h.result().notices, 0);
  });
}

// 起動の失敗が上限に達したペインの固定は、終了が確定した場合だけ外す。
for (const [label, probe, held] of [
  ['true', () => true, true],
  ['null', () => null, true],
  ['例外', () => { throw new Error('result file unreadable'); }, true],
  ['false', () => false, false],
  ['exited', () => ({ exited: true, reason: 'cli-exited' }), false],
]) {
  test(`#827 上限に達したペインの固定は、生存確認が ${label} のとき${held ? '保つ' : '外す'}`, async () => {
    let outcome = null;
    let f;
    f = await switching({ overrides: { alive: async () => (outcome ? outcome() : f?.state.live ?? true) } });
    f.state.seen = false;
    f.state.live = false;
    f.state.failAll = true;
    await tick(f.runtime);
    f.state.live = true;
    for (let i = 0; i < 8; i += 1) await tick(f.runtime);
    assert.equal(f.view().status, 'error');
    assert.equal(f.runtime.handoff.isHolding('1'), true);
    outcome = probe;
    await tick(f.runtime);
    assert.equal(f.runtime.handoff.isHolding('1'), held);
  });
}

test('A8: 引き継ぎで終了を始めた CLI を復元したら、復旧が新しい起動を採用するまで道具を保留する', async () => {
  const OLD = '88888888-8888-4888-8888-888888888888';
  const stopMarks = createResidentPaneStop();
  stopMarks.markStarted('1', OLD); // 旧 CLI へ終了の指示を始めた印。
  const f = fixture({ stored: switchingRecord({ terminatingToken: OLD }), overrides: { stopMarks, restore: async () => ({ token: OLD, termId: '1', engine: 'claude', conversationId: ORIGINAL, definitionHash: definitionHash(agent()), cwd: '/tmp' }) } });
  const allowed = options => f.runtime.isPaneAccessAllowed({ residentId: 'one', ownerToken: OLD, termId: '1' }, options);
  f.state.seen = 'reading';
  f.state.percent = 10;
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  for (let cycle = 0; cycle < 3; cycle += 1) {
    await tick(f.runtime);
    assert.equal(allowed(), false);
    assert.equal(allowed({ ignoreHold: true }), false, '接続情報の更新もしない');
  }
  assert.equal(f.calls.launches.length, 0, '復旧の判断を持ち越している');
  f.state.seen = true;
  await tick(f.runtime);
  await tick(f.runtime);
  assert.equal(f.calls.launches.length, 1, '確定したあと、起動し直す');
});

test('#839 A17: 引き継ぎの起動の準備でペインが消えても、起動の情報を手放す前に最新の会話 ID を保存する', async () => {
  const latest = '55555555-5555-4555-8555-555555555555';
  let saved; let released;
  let records;
  const f = await started({ engine: 'codex', overrides: {
    readLaunchConversation: () => ({ state: 'valid', conversationId: latest, paneGone: true }),
    launch: async request => {
      if (!request.handoffFile) { request.onPane?.(request.termId || '1'); return { termId: request.termId || '1', conversationId: ORIGINAL }; }
      released = request.beforePaneRelease();
      saved = records.get('one').conversationId;
      return { cancelled: true };
    },
  } });
  records = f.records;
  await tick(f.runtime);
  f.state.summary = { ok: true, text: '決まったこと: A' };
  await tick(f.runtime);
  assert.deepEqual([released, saved], [true, latest]);
});

test('A21: 定義を読めなかったあとに抜けた常駐は、引き継ぎの途中でも終了の指示を出さずに手放す（新しい会話の起動後・旧い会話の終了の前）', async () => {
  const unreadThenWithout = runtime => {
    runtime.observeDefinitions({ agents: [], error: '読めません' });
    return runtime.reconcile({ agents: [], error: '' }, { recovered: true });
  };
  const after = await switching({ overrides: { forget: () => ['1'] } });
  const stops = after.calls.stops.length;
  await unreadThenWithout(after.runtime);
  await tick(after.runtime);
  assert.equal(after.calls.stops.length, stops);
  assert.equal(after.runtime.states().length, 0);
  assert.equal(after.runtime.handoff.isHolding('1'), false);

  const gate = deferred();
  const before = await started({ overrides: { forget: () => ['1'] } });
  before.state.beforeStopGate = gate.promise;
  await tick(before.runtime);
  before.state.summary = { ok: true, text: '要点' };
  const switchingRun = before.runtime.tick();
  await settleLoop();
  const recovering = unreadThenWithout(before.runtime);
  gate.release();
  await Promise.all([switchingRun, recovering]);
  await tick(before.runtime);
  assert.equal(before.calls.stops.length, 0);
  assert.equal(before.calls.launches.length, 1);
  assert.equal(before.runtime.states().length, 0);
});

test('A22: 手放しの候補は、引き継ぎをやめても要点を確定まで残す', async () => {
  const f = await started({ overrides: { forget: () => ['1'] } });
  await tick(f.runtime);
  const removed = f.calls.removed.length;
  f.runtime.observeDefinitions({ agents: [], error: '読めません' });
  const recovering = f.runtime.reconcile({ agents: [], error: '' }, { recovered: true });
  assert.equal(f.calls.removed.length, removed);
  await recovering;
  assert.equal(f.runtime.states().length, 0);
});

test('エンジンの切り替えで新しい AI の起動を待つ間にアプリ内で削除したら、起動した AI を終了して記録を消す', async () => {
  let release;
  const launching = new Promise(resolve => { release = resolve; });
  const launched = [];
  const f = fixture({ overrides: { launch: async request => {
    launched.push(request.agent.engine);
    if (request.agent.engine === 'claude') { request.onPane?.('1'); return { termId: '1', conversationId: ORIGINAL }; }
    assert.equal(request.beforeTerminate(), true);
    request.onPane?.(request.termId);
    await launching;
    return { termId: request.termId, conversationId: NEW_CONVERSATION };
  } } });
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  const switching = f.runtime.reconcile({ agents: [agent('codex')], error: '' });
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(launched, ['claude', 'codex']);
  const token = f.records.get('one').ownerToken;
  const removed = f.runtime.reconcile({ agents: [], error: '' }, { removedId: 'one' });
  release();
  await switching;
  await removed;
  await tick(f.runtime);
  assert.equal(f.calls.stops.at(-1).token, token);
  assert.equal(f.runtime.states().length, 0);
  assert.equal(f.records.has('one'), false);
  assert.equal(f.calls.notifications.at(-1).deleted, true);
  assert.deepEqual(launched, ['claude', 'codex']);
});
