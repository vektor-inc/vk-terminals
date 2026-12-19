'use strict';
// 常駐エージェントの会話の引き継ぎ（#731）を、常駐ランタイムの周期の確認（tick）として通して確かめる。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createResidentRuntime, definitionHash, MAX_FAILURES } = require('../utils/residentAgentRuntime');
const { MAX_HANDOFF_FAILURES, VISIBLE_QUIET_MS, SUMMARY_TIMEOUT_MS, CONFIRM_TIMEOUT_MS } = require('../utils/residentHandoffPolicy');

const ORIGINAL = '11111111-1111-4111-8111-111111111111';
const NEW_CONVERSATION = '33333333-3333-4333-8333-333333333333';
const agent = (engine = 'claude') => ({ id: 'one', engine, model: '', name: 'one', role: '実装', persona: '', knowledge: [] });
const idle = (engine = 'claude', extra = {}) => ({ engine, status: 'idle', lastOutputTime: 0, lastInputTime: 0, visible: false, bracketedPaste: true, cursorX: 2, cursorY: 0,
  lines: [{ text: `${engine === 'claude' ? '❯' : '›'} ` }, { text: '────' }, { text: '? for shortcuts' }], ...extra });
const tick = runtime => runtime.tick();

function fixture({ engine = 'claude', stored = null, overrides = {}, deps = {} } = {}) {
  const records = new Map(stored ? [[stored.id, { ...stored }]] : []);
  const calls = { launches: [], stops: [], requests: [], saved: [], removed: [], delivered: [], notifications: [] };
  const state = { time: 200_000, live: true, screen: idle(engine), percent: 60, summary: { ok: false, reason: 'missing' }, seen: false,
    threshold: 50, screenCurrent: true, launchFails: false, failAll: false, pending: [], deliver: true, requestSent: true };
  const handoff = {
    threshold: () => state.threshold,
    measure: async () => (state.percent === null ? null : { percent: state.percent, source: 'test' }),
    requestSummary: async request => { calls.requests.push(request); return state.requestSent; },
    readSummary: async () => state.summary,
    saveSummary: (id, requestId, text) => { calls.saved.push(text); return `/data/${id}-${requestId}.handoff`; },
    removeSummaries: (id, keep) => calls.removed.push(keep),
    firstResponseSeen: async () => state.seen,
    deliverPending: async ({ item }) => { calls.delivered.push(item.text); return state.deliver; },
    pending: {
      list: () => state.pending.map(item => ({ ...item })),
      add: (id, text) => { const item = { id: `item-${state.pending.length + 1}`, text, at: 1 }; state.pending.push(item); return { ok: true, item }; },
      remove: (id, itemId) => { state.pending = state.pending.filter(item => item.id !== itemId); },
    },
    ...deps,
  };
  const options = {
    files: { read: id => (records.has(id) ? { ...records.get(id) } : null), save: record => records.set(record.id, JSON.parse(JSON.stringify(record))), remove: id => records.delete(id) },
    launch: async request => {
      if (request.termId) {
        if (request.canRestart && !request.canRestart()) return { cancelled: true };
        await options.stop({ termId: request.termId });
        request.afterStop?.();
        if (!request.isCurrent()) return { termId: request.termId, conversationId: request.conversationId };
      }
      calls.launches.push(request);
      if (state.failAll) throw Object.assign(new Error('cannot reopen'), { reason: 'launch-failed' });
      if (state.launchFails && request.handoffFile) throw Object.assign(new Error('launch failed'), { residentCliStopped: true });
      return { termId: request.termId || '1', conversationId: request.handoffFile ? NEW_CONVERSATION : request.conversationId || ORIGINAL };
    },
    stop: async request => { calls.stops.push(request); },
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
    { ...idle('claude'), cursorX: 6, lines: [{ text: '❯ 書きかけ' }, { text: '────' }, { text: '? for shortcuts' }] },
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
  assert.equal(f.view().conversationId, NEW_CONVERSATION);
  assert.equal(f.records.get('one').handoff.previousConversationId, ORIGINAL, '元の会話 ID は別に持つ');
  f.state.seen = true;
  await tick(f.runtime);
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

test('元の会話の終了の直前に画面が変わっていたら、終了せずに取りやめる', async () => {
  const f = await started();
  await tick(f.runtime);
  f.state.summary = { ok: true, text: '要点' };
  f.state.screenCurrent = false;
  await tick(f.runtime);
  assert.equal(f.calls.stops.length, 0);
  assert.equal(f.view().handoff, null);
  assert.equal(f.view().handoffNotice, 'cancelled');
  assert.equal(f.view().conversationId, ORIGINAL);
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
  f.state.screen = idle('claude', { cursorX: 6, lines: [{ text: '❯ 書きかけ' }, { text: '────' }, { text: '? for shortcuts' }] });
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
  assert.equal(f.view().handoff, null);
  assert.equal(f.view().handoffNotice, 'failed');
  assert.equal(f.view().failures, 0);
  assert.equal(f.view().conversationId, ORIGINAL);
  f.state.launchFails = false;
  await tick(f.runtime);
  const reopened = f.calls.launches.at(-1);
  assert.equal(reopened.conversationId, ORIGINAL, '元の会話を開き直す');
  assert.equal(reopened.handoffFile, null);
  assert.equal(f.view().status, 'running');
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
    assert.equal(f.view().handoff, null, name);
    assert.equal(f.view().handoffNotice, 'failed', name);
    assert.equal(f.view().conversationId, ORIGINAL, name);
    assert.equal(f.view().failures, 0, `${name}: 起動の失敗に数えない`);
    f.state.live = true;
    f.state.summary = { ok: false, reason: 'missing' };
    await tick(f.runtime);
    assert.equal(f.calls.launches.at(-1).conversationId, ORIGINAL, `${name}: 元の会話を開き直す`);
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
  assert.equal(f.view().conversationId, NEW_CONVERSATION);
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

test('アプリの終了をまたぐ: 段階 2/2 は、新しい会話の最初の応答が残っていれば確定し、無ければ元の会話へ戻す', async () => {
  for (const seen of [true, false]) {
    const stored = { version: 1, id: 'one', engine: 'claude', stopped: false, status: 'running', termId: '1', conversationId: NEW_CONVERSATION, failures: 0, error: '', definitionHash: '',
      handoff: { phase: 'switching', requestId: '44444444-4444-4444-8444-444444444444', previousConversationId: ORIGINAL, startedAt: 1 } };
    const f = fixture({ stored, overrides: { restore: async () => ({ token: '55555555-5555-4555-8555-555555555555', termId: '1', engine: 'claude', conversationId: NEW_CONVERSATION, definitionHash: definitionHash(agent()), cwd: '/tmp' }) } });
    f.state.seen = seen;
    f.state.percent = 10;
    await f.runtime.reconcile({ agents: [agent()], error: '' });
    await tick(f.runtime);
    await tick(f.runtime);
    if (seen) {
      assert.equal(f.view().conversationId, NEW_CONVERSATION);
      assert.equal(f.view().handoffNotice, 'done');
    } else {
      assert.equal(f.view().handoffNotice, 'failed');
      await tick(f.runtime);
      assert.equal(f.calls.launches.at(-1).conversationId, ORIGINAL);
    }
    assert.equal(f.view().handoff, null);
  }
});

test('要点の依頼を届けられなかったとき（画面が変わった）は、失敗に数えず、しばらく待つ', async () => {
  const f = await started();
  f.state.requestSent = false;
  await tick(f.runtime);
  assert.equal(f.view().handoff, null);
  assert.equal(f.records.get('one').handoffFailures, undefined);
  f.state.requestSent = true;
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
    [{ ...idle('claude'), cursorX: 6, lines: [{ text: '❯ 書きかけ' }, { text: '────' }, { text: '? for shortcuts' }] }, 'input-not-empty'],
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
