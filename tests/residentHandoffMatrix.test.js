'use strict';
// 常駐エージェントの会話の引き継ぎ（#731）の「状態 × 割り込み × 失敗」の組み合わせテスト。
// docs/specification-resident-agents.md の状態の表の全状態に、割り込み（停止・編集・削除・アプリの再起動・人の入力・スマホの送信・時間切れ・「今すぐやり直す」）と
// 失敗（記録の保存・起動結果の読み取り・画面が取れない・画面の状態が不明・プロセス表・所有権の復元。1 回だけと続く場合）を機械的に組み合わせ、次の不変条件を確かめる。
//   I1 確定前の候補・終了中の CLI へ、人の文字・スマホの文・預かった文が届かない（届く先の判定と、画面の欄の判定が一致する）
//   I2 打った文字・送った文・預けた文が消えない（届く／欄に残る／預かりが残る／送信側へ失敗が返る）
//   I3 保存された記録だけから再起動しても、実行中と同じ側の会話へ落ち着く（保存に失敗した遷移は進んでいない）
//   I4 失敗が収まれば、期限内に保留が終わる
//   I5 完了の証拠が無いまま確定しない
//   I6 依頼の貼り付けより前に、確認待ちを保存している／「今すぐやり直す」は確かめられなければ確認待ちを外さない
//   I7 証拠がそろっていて、割り込みも続く失敗も無ければ、候補で確定する
// 偽の時計と偽の CLI を使い、実際の待ちは入れない。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createResidentRuntime, definitionHash } = require('../utils/residentAgentRuntime');
const { SUMMARY_TIMEOUT_MS, CONFIRM_TIMEOUT_MS } = require('../utils/residentHandoffPolicy');

const ORIGINAL = '11111111-1111-4111-8111-111111111111';
const agentDef = (role = '実装') => ({ id: 'one', engine: 'claude', model: '', name: 'one', role, persona: '', knowledge: [] });
const idle = (extra = {}) => ({ engine: 'claude', status: 'idle', lastOutputTime: 0, lastInputTime: 0, visible: false, bracketedPaste: true, cursorX: 2, cursorY: 0,
  lines: [{ text: '❯ ' }, { text: '────' }, { text: '? for shortcuts' }], ...extra });
const nonEmptyInput = () => idle({ cursorX: 6, lines: [{ text: '❯ 書きかけ' }, { text: '────' }, { text: '? for shortcuts' }] });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const flush = async () => { for (let i = 0; i < 40; i += 1) await Promise.resolve(); };

const STATES = ['REQ', 'UNCONF', 'SUMM', 'TERM', 'CAND', 'ROLL', 'ABORT'];
const CANDIDATE_STATES = new Set(['TERM', 'CAND', 'ROLL', 'ABORT']);
const INTERRUPTS = ['none', 'stop', 'edit', 'delete', 'restart', 'restartRetry', 'human', 'huge', 'phone', 'timeout', 'retry'];
// 失敗: 記録の保存・結果ファイルの読み取り・画面が取れない・画面の状態が不明・プロセス表・所有権の復元・起動後の状態の復元（再起動のあとの最初の 1 回だけ失敗）。
const FAILURES = [['none', 'none'], ['save', 'once'], ['save', 'persist'], ['read', 'once'], ['read', 'persist'], ['screenNull', 'once'], ['screenNull', 'persist'],
  ['screenUnknown', 'once'], ['screenUnknown', 'persist'], ['procTable', 'persist'], ['restore', 'once'], ['restore', 'persist'], ['lifecycle', 'once']];

function createWorld({ candidateAck }) {
  const w = { time: 200_000, records: new Map(), violations: [], pane: { cli: 'old', token: null, conv: ORIGINAL, hash: '' }, candidateId: null, candidateStarted: false,
    ack: candidateAck, lastScreen: 'ok', lifecycle: true, fail: {}, gates: {}, written: [], typed: [], taken: [], pendingStore: [], summary: { ok: false, reason: 'missing' },
    percent: 60, launchFails: false, requestResult: 'delivered', inRequest: false, screenOverride: null, stops: 0, phone: [], retry: null, def: agentDef() };
  w.violate = (kind, detail) => w.violations.push({ kind, detail });
  w.trip = name => { const entry = w.fail[name]; if (!entry) return false; if (entry === 'once') delete w.fail[name]; return true; };
  return w;
}
const memState = w => w.rt.states()[0];
// 候補の CLI へ入力を渡してよいか（確定した候補・元の会話・CLI の居ないペインは渡してよい）。
function mayWrite(w) {
  if (w.pane.cli !== 'cand-starting') return true;
  const state = memState(w);
  return !!state && state.conversationId === w.candidateId && !state.handoff;
}
function write(w, text, source) {
  if (!mayWrite(w)) w.violate('I1', `${source} の「${text}」が確定前の候補（終了中を含む）へ届く`);
  w.written.push(text);
}
const { validateRecord } = require('../utils/residentAgentFiles');
const savedRecord = w => (w.records.has('one') ? JSON.parse(w.records.get('one')) : null);

function buildRuntime(w) {
  const files = {
    read: id => (w.records.has(id) ? JSON.parse(w.records.get(id)) : null),
    save: record => {
      if (w.fail.save && (w.trip('save'))) throw new Error('disk full');
      // I5: 候補の会話で確定する記録を保存するとき、完了の証拠（印と、状態を判別できた画面）がそろっていること。
      if (w.candidateId && record.conversationId === w.candidateId && (!w.ack || w.lastScreen !== 'ok' || !w.candidateStarted)) w.violate('I5', `証拠が無いまま確定した（ack=${w.ack} screen=${w.lastScreen}）`);
      // 実物の保存時の検証（sanitizeHandoff を含む）を通し、保存できなかった・落とされた欄は、そのまま不変条件の違反として現れる。
      w.records.set(record.id, JSON.stringify(validateRecord(record, record.id)));
    },
    remove: id => w.records.delete(id), list: () => [],
  };
  const handoff = {
    threshold: () => 50,
    measure: async () => (w.percent === null ? null : { percent: w.percent, source: 'test' }),
    requestSummary: async () => {
      // I6: 依頼を貼り付ける前に、確認待ちを保存している。
      const saved = savedRecord(w);
      if (!saved?.handoffRequestPending) w.violate('I6', '依頼を貼り付ける前に確認待ちが保存されていない');
      w.inRequest = true;
      try { if (w.gates.request) await w.gates.request.promise; } finally { w.inRequest = false; }
      return w.requestResult;
    },
    readSummary: async () => w.summary,
    saveSummary: (id, requestId) => `/data/${id}-${requestId}.handoff`,
    removeSummaries: () => {},
    forwardInput: ({ chunks }) => { for (const chunk of chunks) write(w, chunk, '預かった打鍵の転送'); return true; },
    completionSeen: async ({ record }) => (record.conversationId === w.candidateId && w.candidateStarted ? w.ack : null),
    deliverText: async ({ text, shouldContinue }) => { if (!shouldContinue()) return 'not-sent'; write(w, text, '預けた文の配達'); return 'delivered'; }, // 配達は書くだけ。保存からの削除は、本体が行う。
    humanInput: { mark: () => 0, changedSince: () => false },
    sweepOrphans: () => {},
    pending: {
      list: () => w.pendingStore.map(item => ({ ...item })),
      add: (id, text) => { const item = { id: `item-${w.pendingStore.length + 1}-${text}`, text, at: 1 }; w.pendingStore.push(item); return { ok: true, item }; },
      remove: (id, itemId) => { w.pendingStore = w.pendingStore.filter(item => item.id !== itemId); },
      setState: (id, itemId, state) => { w.pendingStore = w.pendingStore.map(item => (item.id === itemId ? { ...item, state } : item)); },
    },
  };
  const options = {
    files,
    launch: async request => {
      if (request.termId) {
        if (request.canRestart && !request.canRestart()) return { cancelled: true };
        if (request.beforeTerminate && request.beforeTerminate() !== true) return { cancelled: true };
        if (request.handoffFile) { w.pane.cli = 'cand-starting'; w.candidateId = request.candidateSessionId; }
        if (w.gates.terminate) await w.gates.terminate.promise;
        w.stops += 1;
        w.pane = { cli: request.handoffFile ? 'cand-starting' : 'reopened', token: request.token, conv: request.handoffFile ? request.candidateSessionId : request.conversationId || ORIGINAL, hash: definitionHash(request.agent) };
        request.onPane?.(request.termId);
        if (request.handoffFile && w.launchFails) { w.pane.cli = 'none'; throw Object.assign(new Error('launch failed'), { residentCliStopped: true, residentOwnershipRestored: true }); }
        if (request.handoffFile) w.candidateStarted = true;
        if (!request.isCurrent()) return { termId: request.termId, conversationId: w.pane.conv };
      } else {
        w.pane = { cli: 'old', token: request.token, conv: request.conversationId || ORIGINAL, hash: definitionHash(request.agent) };
        request.onPane?.('1');
      }
      return { termId: request.termId || '1', conversationId: w.pane.conv };
    },
    stop: async () => { if (w.gates.stop) await w.gates.stop.promise; w.pane = { cli: 'none', token: null, conv: null, hash: '' }; },
    restore: async () => {
      if (w.fail.restore && w.trip('restore')) throw Object.assign(new Error('process table unavailable'), { reason: 'restore-failed', matchedToken: w.pane.token });
      if (!w.pane.token) return null;
      w.lifecycle = !(w.fail.lifecycle && w.trip('lifecycle'));
      return { token: w.pane.token, termId: '1', engine: 'claude', definitionHash: w.pane.hash, conversationId: w.pane.conv, cwd: '/work' };
    },
    screen: async () => {
      if (w.fail.screenNull && w.trip('screenNull')) { w.lastScreen = 'null'; return null; }
      if (!w.lifecycle) { w.lastScreen = 'null'; return null; }
      if (w.fail.screenUnknown && w.trip('screenUnknown')) { w.lastScreen = 'unknown'; return idle({ bracketedPaste: false }); }
      w.lastScreen = 'ok';
      return w.screenOverride || idle();
    },
    isScreenCurrent: () => true,
    alive: async record => {
      if (w.fail.read && w.trip('read')) throw new Error('result file unreadable');
      if (w.fail.procTable && w.trip('procTable')) return null;
      if (!w.pane.token) return { exited: true, paneLost: true, reason: 'cli-exited' };
      if (record.token !== w.pane.token) return null;
      return w.pane.cli === 'none' ? false : true;
    },
    now: () => w.time,
    notify: () => {},
    handoff,
  };
  return createResidentRuntime(options);
}

// ---- 状態へ進める ----
async function driveTo(w, state) {
  const rt = w.rt;
  const tick = () => rt.tick();
  if (state === 'REQ') { w.gates.request = deferred(); w.tickPromise = tick(); await flush(); return; }
  if (state === 'UNCONF') { w.requestResult = 'unconfirmed'; await tick(); w.requestResult = 'delivered'; return; }
  await tick(); // 要点の依頼（段階 1/2）
  if (state === 'SUMM') return;
  w.summary = { ok: true, text: '要点' };
  if (state === 'TERM') { w.gates.terminate = deferred(); w.tickPromise = tick(); await flush(); return; }
  if (state === 'ROLL') { w.launchFails = true; await tick(); w.launchFails = false; return; }
  await tick(); // 候補を起動（応答待ち）
  if (state === 'ABORT') { w.gates.terminate = deferred(); w.tickPromise = rt.reconcile({ agents: [agentDef('別の役割')], error: '' }); w.def = agentDef('別の役割'); await flush(); }
}
async function seedPending(w) { if (CANDIDATE_STATES.has(w.state)) { const r = w.rt.handoff.addPending('one', '預けた文'); if (r.ok) w.typed.push('預けた文'); } }

function armFailure(w, [kind, mode]) {
  if (kind === 'none') return;
  const key = { save: 'save', read: 'read', screenNull: 'screenNull', screenUnknown: 'screenUnknown', procTable: 'procTable', restore: 'restore', lifecycle: 'lifecycle' }[kind];
  w.fail[key] = mode === 'once' ? 'once' : 'persist';
}
function liftFailures(w) { w.fail = {}; } // 起動後の状態の復元（lifecycle）は、失敗が収まっても自然には戻らない。もう一度復元したときだけ戻る。
function releaseGates(w) { for (const key of Object.keys(w.gates)) { w.gates[key]?.resolve(); } w.gates = {}; }

// ---- 割り込み ----
function type(w, text) {
  const rt = w.rt;
  w.typed.push(text);
  rt.handoff.noteUserInput('1', text);
  if (rt.handoff.isHolding('1')) {
    const destination = rt.handoff.holdInput('1', text);
    if (!destination) w.violate('I2', `打った文字「${text}」を預けられない`);
  } else write(w, text, '人の入力');
}
// 上限（64 KiB）を超える 1 回の入力は、途中で切らずに預からず、預かれなかったことを画面へ知らせる（黙って捨てない）。
function typeHuge(w) {
  const rt = w.rt;
  const text = 'あ'.repeat(70_000);
  rt.handoff.noteUserInput('1', text);
  if (!rt.handoff.isHolding('1')) { write(w, text, '人の入力'); return; }
  const destination = rt.handoff.holdInput('1', text);
  if (destination !== 'overflow') w.violate('I2', `上限を超える入力を預かった・黙って捨てた（${destination}）`);
  else if (!((memState(w)?.heldInputRejections || 0) > 0)) w.violate('I2', '上限を超えて預かれなかった入力を、画面へ知らせていない');
  if (rt.handoff.takeHeld('one').some(chunk => chunk === text)) w.violate('I2', '上限を超える入力を途中まで預かった');
}
async function phoneSend(w) {
  const rt = w.rt;
  w.phone.push((async () => {
    let reserved = rt.handoff.reserveSend('1');
    if (!reserved.ok && reserved.settled) { const settled = await reserved.settled; if (settled === 'unconfirmed') return 'refused'; reserved = rt.handoff.reserveSend('1'); }
    if (!reserved.ok) return 'refused';
    write(w, 'スマホの文', 'スマホの送信');
    reserved.release();
    return 'delivered';
  })());
}
async function interrupt(w, kind) {
  const rt = w.rt;
  const guard = promise => promise.catch(error => { w.rejected = error; });
  if (kind === 'stop') { w.gates.stop = deferred(); w.op = guard(rt.stop('one')); }
  else if (kind === 'edit') { w.def = agentDef('編集後'); w.op = guard(rt.reconcile({ agents: [w.def], error: '' })); }
  else if (kind === 'delete') { w.gates.stop = deferred(); w.deleted = true; w.op = guard(rt.reconcile({ agents: [], error: '' })); }
  else if (kind === 'restart' || kind === 'restartRetry') {
    if (w.state === 'TERM') w.pane = { ...w.pane, cli: 'old' }; // 旧 CLI の終了の途中でアプリが終わった。旧 CLI はまだ動いている。
    if (w.state === 'ABORT' && w.pane.cli === 'cand-starting') w.pane = { ...w.pane };
    w.gates = {}; w.inRequest = false; w.lifecycle = true; w.tickPromise = null; // 終わったアプリの待ちは、二度と終わらない。
    w.rt = buildRuntime(w);
    w.op = w.rt.reconcile({ agents: [w.def], error: '' });
    if (kind === 'restartRetry') {
      await w.op;
      w.screenOverride = nonEmptyInput();
      const before = savedRecord(w)?.handoffRequestPending;
      try { w.retry = { before, result: await w.rt.handoff.retryNow('one') }; } catch (error) { w.retry = { before, error }; }
    }
  } else if (kind === 'human') { type(w, 't1'); type(w, 't2'); }
  else if (kind === 'huge') typeHuge(w);
  else if (kind === 'phone') await phoneSend(w);
  else if (kind === 'timeout') w.time += SUMMARY_TIMEOUT_MS + CONFIRM_TIMEOUT_MS;
  else if (kind === 'retry') {
    w.screenOverride = nonEmptyInput();
    const before = savedRecord(w)?.handoffRequestPending;
    try { w.retry = { before, result: await rt.handoff.retryNow('one') }; } catch (error) { w.retry = { before, error }; }
  }
  await flush();
}

// ---- 不変条件の点検 ----
async function probe(w, label) {
  const rt = w.rt;
  const state = memState(w);
  const holding = rt.handoff.isHolding('1');
  const where = `${label}`;
  // I1: 入力を止めていないとき、CLI が確定前の候補（終了中を含む）であってはならない。
  if (!holding && w.pane.cli === 'cand-starting' && !mayWrite(w)) w.violate('I1', `${where}: 確定前の候補（終了中を含む）の CLI へ入力が通る状態`);
  // 画面の欄（段階 2/2）と入力先の判定が一致する（依頼の貼り付け中・文の送信中を除く）。
  if (state && !w.inRequest) {
    const dock = state.handoff?.phase === 'switching';
    if (holding !== dock && !w.phoneBusy) w.violate('I1', `${where}: 入力を止める判定（${holding}）と画面の欄（${dock}）が食い違う`);
  }
  // 預かった打鍵が消えない（止めている間に打てば、欄へ預かれる）。
  if (holding && !w.inRequest) {
    const destination = rt.handoff.holdInput('1', 'probe');
    if (!destination) w.violate('I2', `${where}: 止めている間に打った文字を預けられない`);
    if (destination === 'dock') { const taken = rt.handoff.takeHeld('one'); if (!taken.includes('probe')) w.violate('I2', `${where}: 預けた文字が取り出せない`); w.taken.push(...taken.filter(text => text !== 'probe')); }
  }
  // スマホの送信は、止めている間は予約できない。
  if (!w.inRequest) {
    const reserved = rt.handoff.reserveSend('1');
    if (reserved?.ok) { if (!mayWrite(w)) w.violate('I1', `${where}: スマホの送信の予約が確定前の候補（終了中を含む）に通る`); reserved.release(); }
  }
  // 預けた文・見回り向けの入口が、確定前の候補へ届けない。
  if (state && !w.inRequest) {
    const delivery = await rt.canDeliver('one');
    if (delivery.ok && !mayWrite(w)) w.violate('I1', `${where}: canDeliver が確定前の候補を許す`);
  }
  // I3: 保存した記録と実行中の遷移の値が食い違わない（保存に失敗した遷移は進んでいない）。
  const saved = savedRecord(w);
  if (state && saved && !w.inRequest) {
    const mem = rt.states()[0];
    if (saved.conversationId !== mem.conversationId) w.violate('I3', `${where}: 会話 ID が保存と食い違う（実行中 ${mem.conversationId}・保存 ${saved.conversationId}）`);
    if (!!saved.stopped !== !!mem.stopped) w.violate('I3', `${where}: 停止の印が保存と食い違う`);
    // 実行中が入力を止めているなら、その根拠は保存されている。実行中が止めていないなら、保存に候補・戻し中の印が残っていない。
    const savedHandoffPin = !!(saved.handoff?.candidateToken || saved.handoff?.rollback);
    const savedAnyPin = savedHandoffPin || (saved.discardedTokens || []).length > 0;
    if (holding && !savedAnyPin) w.violate('I3', `${where}: 入力を止めている根拠が保存されていない`);
    // 所有権を復元できていない間は、ペインのトークンが候補でないと確かめられれば、入力を止めない（旧 CLI が残っているため）。
    if (!holding && savedHandoffPin && !mem.ownershipPending && !mem.restoring) w.violate('I3', `${where}: 実行中は止めていないのに、保存には候補・戻し中の印が残っている`);
    const savedDiscarded = new Set(saved.discardedTokens || []);
    for (const token of mem.discardedTokens || []) if (!savedDiscarded.has(token)) w.violate('I3', `${where}: 破棄した候補の記録が保存されていない`);
  }
}
async function settleAll(w) {
  // 失敗を収め、全ての待ちを外して、引き継ぎの新しい開始を止めたうえで、期限を超える時間まで周期の確認を回す。
  liftFailures(w);
  w.screenOverride = null; w.percent = 10; w.launchFails = false; w.requestResult = 'delivered';
  releaseGates(w);
  await Promise.allSettled([w.tickPromise, w.op].filter(Boolean));
  for (const pending of w.phone) await pending;
  for (let i = 0; i < 24; i += 1) {
    w.time += 10_000;
    try { await w.rt.tick(); } catch (error) { w.violate('I4', `周期の確認が例外になった: ${error.message}`); }
    await probe(w, `収束 ${i}`);
    const state = memState(w);
    if (!state || (!state.handoff && !w.rt.handoff.isHolding('1') && state.status !== 'starting')) break;
  }
}

async function runCase(spec) {
  const w = createWorld({ candidateAck: spec.ack });
  w.state = spec.state;
  w.rt = buildRuntime(w);
  await w.rt.reconcile({ agents: [w.def], error: '' });
  w.percent = 10;
  await w.rt.tick(); // 起動後の最初の生存確認（まだ会話は短い）
  w.percent = 60;
  w.time += 20_000; // 測る間隔（10 秒）を空ける。
  await driveTo(w, spec.state);
  await seedPending(w);
  if (process.env.MATRIX_DEBUG) console.log('STATE', spec.state, JSON.stringify({ pane: w.pane, saved: JSON.parse(w.records.get('one') || 'null')?.handoff, hold: w.rt.handoff.isHolding('1'), view: memState(w)?.handoff, pend: JSON.parse(w.records.get('one') || 'null')?.handoffRequestPending }));
  await probe(w, '状態に入った直後');
  armFailure(w, spec.failure);
  await interrupt(w, spec.interrupt);
  await probe(w, '割り込みの直後');
  // 失敗が続く間に、周期の確認を数回回す（時間は進めすぎない）。
  for (let i = 0; i < 3; i += 1) {
    w.time += 2_000;
    if (spec.interrupt !== 'timeout' || i > 0) { try { await Promise.race([w.rt.tick(), flush().then(() => null)]); } catch (error) { w.violate('I4', `周期の確認が例外になった: ${error.message}`); } }
    await flush();
    await probe(w, `失敗の間 ${i}`);
  }
  await settleAll(w);
  const state = memState(w);
  // I4: 失敗が収まれば、保留は期限内に終わる。
  if (state && (w.rt.handoff.isHolding('1') || state.handoff)) w.violate('I4', `収束しない（handoff=${JSON.stringify(state.handoff)} holding=${w.rt.handoff.isHolding('1')}）`);
  // I2: 打った文字・送った文・預けた文は、届いたか、欄に残っているか、失敗が返った。
  const leftover = state ? w.rt.handoff.takeHeld('one') : [];
  const kept = new Set([...w.written, ...w.taken, ...leftover, ...w.pendingStore.map(item => item.text), ...(state?.pendingTexts || []).map(item => item.text)]);
  for (const text of w.typed) if (!kept.has(text) && !spec.deletedKeepsNothing) w.violate('I2', `「${text}」が消えた`);
  for (const result of await Promise.all(w.phone)) if (result !== 'delivered' && result !== 'refused') w.violate('I2', 'スマホの送信の結果が返らない');
  if (process.env.MATRIX_DEBUG) console.log('DEBUG', labelOf(spec), JSON.stringify({ retry: w.retry, saved: savedRecord(w), state }));
  // I6: 「今すぐやり直す」は、入力欄に文字が残っているのに確認待ちを外さない。
  if (w.retry?.before && !w.retry.error) {
    const afterPending = savedRecord(w)?.handoffRequestPending;
    if (w.retry.result?.ok === true && w.retry.before) w.violate('I6', '入力欄に文字が残っているのに、確認待ちを外した');
    if (typeof w.retry.result?.ok !== 'boolean') w.violate('I6', '「今すぐやり直す」の結果が返らない');
    void afterPending;
  }
  // I7: 証拠がそろっていて、割り込みも続く失敗も無ければ、候補で確定する。
  const mild = (['none', 'human', 'phone', 'retry'].includes(spec.interrupt) || (['restart', 'restartRetry'].includes(spec.interrupt) && spec.state === 'CAND')) && ['none', 'once'].includes(spec.failure[1]) && !(spec.failure[0] === 'save' && spec.state === 'TERM');
  if (w.ack && w.candidateStarted && mild && ['TERM', 'CAND'].includes(spec.state) && state && state.conversationId !== w.candidateId) w.violate('I7', '証拠がそろっているのに、候補で確定しなかった');
  // I3: 保存された記録だけから再起動して、実行中と同じ側の会話へ落ち着く。
  await restartCheck(w, spec);
  return w.violations;
}

// 保存された記録だけから、新しい実行中を作り直して落ち着かせる（実行中の側が決まっているときだけ、側を比べる）。
async function restartCheck(w, spec) {
  const state = memState(w);
  if (!state) return;
  const settledSide = state.handoff ? null : (state.conversationId === w.candidateId ? 'candidate' : 'original');
  const clone = createWorld({ candidateAck: w.ack });
  clone.records = new Map(w.records);
  clone.candidateId = w.candidateId; clone.candidateStarted = w.candidateStarted; clone.time = w.time; clone.percent = 10; clone.def = w.def;
  clone.pane = { ...w.pane };
  clone.rt = buildRuntime(clone);
  try {
    await clone.rt.reconcile({ agents: [clone.def], error: '' });
    for (let i = 0; i < 24; i += 1) {
      clone.time += 10_000;
      await clone.rt.tick();
      const s = memState(clone);
      if (!s || (!s.handoff && !clone.rt.handoff.isHolding('1') && s.status !== 'starting')) break;
    }
  } catch (error) { w.violate('I3', `保存した記録からの再起動が例外になった: ${error.message}`); return; }
  const restarted = memState(clone);
  if (!restarted) return;
  for (const v of clone.violations) w.violations.push({ ...v, kind: v.kind === 'I1' ? 'I1' : v.kind });
  if (restarted.handoff || clone.rt.handoff.isHolding('1')) { w.violate('I4', '保存した記録からの再起動後に、保留が終わらない'); return; }
  const restartedSide = restarted.conversationId === clone.candidateId ? 'candidate' : 'original';
  if (settledSide && restartedSide !== settledSide) w.violate('I3', `実行中は ${settledSide} なのに、保存した記録から再起動すると ${restartedSide} になる`);
}

const labelOf = spec => `${spec.state}${spec.ack ? '+ack' : ''} / ${spec.interrupt} / ${spec.failure.join(':')}`;
function specs() {
  const list = [];
  for (const state of STATES) {
    for (const ack of CANDIDATE_STATES.has(state) ? [false, true] : [false]) {
      for (const interruptKind of INTERRUPTS) for (const failure of FAILURES) list.push({ state, ack, interrupt: interruptKind, failure });
    }
  }
  return list;
}

let resultsPromise = null;
async function runAll() {
  if (!resultsPromise) {
    resultsPromise = (async () => {
      const startedAt = process.hrtime.bigint();
      const byKind = new Map();
      const cases = specs().filter(spec => !process.env.MATRIX_FILTER || labelOf(spec).includes(process.env.MATRIX_FILTER));
      for (const spec of cases) {
        let violations;
        // 1 件が終わらないとき（待ちが外れない不具合）も、全体を止めずに違反として数える。
        let timer;
        const hang = new Promise(resolve => { timer = setTimeout(() => resolve([{ kind: 'CRASH', detail: '終わらない（待ちが外れない）' }]), 4000); });
        try { violations = await Promise.race([runCase(spec), hang]); } catch (error) { violations = [{ kind: 'CRASH', detail: error.stack }]; } finally { clearTimeout(timer); }
        for (const violation of violations) {
          const label = labelOf(spec);
          if (!byKind.has(violation.kind)) byKind.set(violation.kind, []);
          byKind.get(violation.kind).push(`${label} → ${violation.detail}`);
        }
      }
      return { byKind, count: cases.length, ms: Number(process.hrtime.bigint() - startedAt) / 1e6 };
    })();
  }
  return resultsPromise;
}
const unique = list => [...new Set(list)];
async function expectNone(kind) {
  const { byKind } = await runAll();
  const found = unique(byKind.get(kind) || []);
  assert.equal(found.length, 0, `${found.length} 件の違反（先頭 12 件）:\n${found.slice(0, process.env.MATRIX_ALL ? 100000 : 12).join('\n')}`);
}

test('組み合わせ: 全状態 × 割り込み × 失敗の件数と実行時間（偽の時計で 20 秒以内）', async () => {
  const { count, ms } = await runAll();
  assert.ok(process.env.MATRIX_FILTER || count >= 500, `組み合わせの件数 ${count}`);
  console.log(`# 組み合わせテスト: ${count} 件、${Math.round(ms)} ms`);
  assert.ok(ms < 20_000, `${ms} ms`);
});
test('組み合わせ: テスト自体が例外で止まらない', () => expectNone('CRASH'));
test('組み合わせ I1: 確定前の候補・終了中の CLI へ、人の文字・スマホの文・預かった文が届かない（画面の欄と入力先の判定が一致する）', () => expectNone('I1'));
test('組み合わせ I2: 打った文字・送った文・預けた文が消えない', () => expectNone('I2'));
test('組み合わせ I3: 保存された記録だけから再起動しても、実行中と同じ側の会話へ落ち着く（保存に失敗した遷移は進んでいない）', () => expectNone('I3'));
test('組み合わせ I4: 失敗が収まれば、期限内に保留が終わる', () => expectNone('I4'));
test('組み合わせ I5: 完了の証拠が無いまま確定しない', () => expectNone('I5'));
test('組み合わせ I6: 依頼の貼り付けより前に確認待ちを保存し、「今すぐやり直す」は確かめられなければ外さない', () => expectNone('I6'));
test('組み合わせ I7: 証拠がそろっていて、割り込みも続く失敗も無ければ、候補で確定する', () => expectNone('I7'));
