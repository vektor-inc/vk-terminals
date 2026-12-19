'use strict';
// 常駐エージェントの会話の引き継ぎ（#731）の「外部呼び出しの通し番号 × 失敗・終了」の組み合わせテスト。
// 引き継ぎの開始から落ち着くまでの流れ（正常に確定・応答が無く巻き戻す・起動に失敗する・停止／編集／削除・人の入力・スマートフォンの送信 など）ごとに、
// 全部の外部呼び出し（保存・起動票の書き込み・結果ファイルの読み取り・会話の記録の読み取り・画面の取得と照合・プロセス表・終了シグナル・起動・生存の確認・配達）に通し番号を振り、
//   - N 番目だけを失敗させる / N 番目から続けて失敗させる（同じ種類だけ・全部）
//   - N 番目の直前・直後でアプリを終了し、保存された記録と残っている CLI だけから起動し直す
// を全部の N で回す。二重の失敗（起動の失敗 × 保存の失敗・終了の失敗 × 再起動・編集 × 保存の失敗 × 再起動）も回す。
// 旧 CLI（終了中を含む）・候補・元の会話を開き直した CLI は別々の相手として持ち、どの相手に何が書かれたかで判定する。
// 判定に使う関数（targetReason・screenVerdict・会話の記録の読み取りなど）は本物を使い、差し替えた部品は、本物が返しうる値（null・読み途中・状態不明・例外）を返す。
// 不変条件:
//   I1 確定前の候補・終了中の旧 CLI・戻している途中の CLI へ、人の文字・スマホの文・預かった文が届かない（入力を通す判定と、相手の状態が一致する）
//   I2 打った文字・送った文・預けた文が消えない / I8 画面の欄へ反映された全文か、知らせのどちらかが必ずある
//   I3 保存された記録だけから再起動しても、同じ側の会話へ落ち着く / I4 失敗が収まれば、期限内に保留が終わる（入力の固定が残らない）
//   I5 完了の証拠（印と、状態を判別できた画面）が無いまま確定しない / I6 依頼の貼り付けより前に確認待ちを保存している
//   I10 落ち着いたあと、保存された会話の CLI が 1 つ生きている / I11 編集・停止を受けたあとに、編集前の定義で起動した候補を確定しない
// 偽の時計と偽の CLI を使い、実際の待ちは入れない。環境変数 FAULT_FILTER（流れ・失敗の名前の一部）で絞り込める。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createResidentRuntime, definitionHash } = require('../utils/residentAgentRuntime');
const policy = require('../utils/residentHandoffPolicy');
const { createHandoffReaders } = require('../utils/residentHandoffReaders');
const View = require('../renderer/residentHandoffView');

const ORIGINAL = '11111111-1111-4111-8111-111111111111';
const agentDef = (role = '実装') => ({ id: 'one', engine: 'claude', model: '', name: 'one', role, persona: '', knowledge: [] });
const idle = (extra = {}) => ({ engine: 'claude', status: 'idle', lastOutputTime: 0, lastInputTime: 0, visible: false, bracketedPaste: true, cursorX: 2, cursorY: 0,
  lines: [{ text: '❯ ' }, { text: '────' }, { text: '? for shortcuts' }], ...extra });
const flush = async () => { for (let i = 0; i < 40; i += 1) await Promise.resolve(); };
const neverResolves = () => new Promise(() => {});

// 失敗の種類。本物が返しうる値（null・読み途中・状態不明・例外）を、種類ごとに用意する。
const VARIANTS = {
  save: ['throw'], ticket: ['throw'], readResult: ['throw'], procTable: ['throw'], signal: ['throw'], start: ['throw'], stopPane: ['throw'], restore: ['throw'],
  screen: ['null', 'throw', 'unknown', 'unknownRecent'], isCurrent: ['false', 'throw'], transcript: ['throw', 'unreadable'], summary: ['unreadable', 'throw'],
  saveSummary: ['throw'], request: ['unconfirmed', 'not-sent', 'throw'], measure: ['null', 'throw'], deliver: ['unconfirmed', 'not-sent', 'throw'], forward: ['false', 'throw'],
  alive: ['throw', 'null'],
};

// ---- 世界（保存先・OS・CLI。アプリが終了しても残る部分）----
function createUniverse(flow, caseDir) {
  const U = {
    flow, caseDir, configDir: path.join(caseDir, 'claude'), time: 200_000, records: new Map(), tickets: new Map(), clis: new Map(), pane: { owner: null }, seq: 0,
    n: 0, log: [], plan: [], muted: 0, armed: false, dead: false, onDeath: null, violations: [], writes: [], typed: [], excused: new Set(), pendingStore: [],
    humanRev: 0, requested: false, percent: 60, def: agentDef(), abortAccepted: false, gates: {}, lastScreenKind: 'ok', screenOverride: null, launchFails: false,
    candidateAcked: false, lastConfirm: null, requestResult: 'delivered', draft: View.createDraftStore(), rt: null, phone: [], deleted: false, noticeOverflow: new Set(),
  };
  U.violate = (kind, detail) => { if (!U.dead) U.violations.push({ kind, detail }); };
  fs.mkdirSync(path.join(U.configDir, 'projects', 'p'), { recursive: true });
  return U;
}
const savedRecord = U => (U.records.has('one') ? JSON.parse(U.records.get('one')) : null);
const currentCli = U => (U.pane.owner ? U.clis.get(U.pane.owner) || null : null);
function cliState(U, cli) {
  if (!cli) return 'none';
  if (cli.dieAt !== null && U.time >= cli.dieAt) return 'dead';
  return cli.signaled ? 'terminating' : 'alive';
}
// 入力を渡してよい相手か。保存された記録だけを根拠にする（実行中の値ではなく、アプリが終了しても残る事実）。
function legitTarget(U, cli) {
  const saved = savedRecord(U);
  if (!saved) return true;
  // 引き継ぎのための根拠（保存された記録）。破棄した候補の起動票のトークンは、その CLI が居なくなれば、ほかの CLI への入力を妨げない。
  const pinned = !!saved.handoff?.candidateToken || saved.handoff?.rollback === true;
  if (!cli) return true; // ペイン自体が無い（起動の前）。入力の届く先が無い。
  const state = cliState(U, cli);
  if (state === 'none' || state === 'dead') return !pinned;
  if (cli.kind === 'old') return !(state === 'terminating' && cli.signaledFor !== 'plain') && !pinned;
  if (cli.kind === 'cand') return saved.conversationId === cli.conv && !saved.handoff && !(saved.discardedTokens || []).includes(cli.token);
  return !pinned;
}
const describe = (U, cli) => (cli ? `${{ old: '旧 CLI', cand: '候補', orig: '元の会話を開き直した CLI' }[cli.kind]}（${cliState(U, cli)}）` : 'CLI の居ないペイン');
function write(U, text, source) {
  if (U.dead) return;
  const cli = currentCli(U);
  if (!legitTarget(U, cli)) U.violate('I1', `${source} の入力が ${describe(U, cli)} へ届く`);
  U.writes.push({ text, source });
}

// ---- 外部呼び出し（通し番号・失敗・終了の注入）----
function decide(U, kind) {
  if (U.dead) return { dead: true };
  if (!U.armed || U.muted) return {};
  const n = ++U.n;
  U.log.push(kind);
  const result = {};
  for (const fault of U.plan) {
    if (fault.mode === 'crashBefore' && n === fault.n) return { crashBefore: true };
    if (fault.mode === 'crashAfter' && n === fault.n) result.crashAfter = true;
    const hits = (fault.mode === 'once' && n === fault.n) || (fault.mode === 'fromKind' && n >= fault.n && kind === fault.kind) || (fault.mode === 'fromAll' && n >= fault.n);
    if (hits) { const list = VARIANTS[kind]; result.fail = list[(fault.variant || 0) % list.length]; }
  }
  return result;
}
function die(U) { U.dead = true; if (U.onDeath) U.onDeath(); }
// 同期の呼び出し。終了した（dead）あとは、何もせず deadValue を返す。
function extSync(U, kind, impl, onFail, deadValue) {
  const d = decide(U, kind);
  if (d.dead) return deadValue;
  if (d.crashBefore) { die(U); return deadValue; }
  let value;
  if (d.fail) value = onFail(d.fail); else value = impl();
  if (d.crashAfter) die(U);
  return value;
}
async function extAsync(U, kind, impl, onFail) {
  const d = decide(U, kind);
  if (d.dead) return neverResolves();
  if (d.crashBefore) { die(U); return neverResolves(); }
  if (U.boundary && !U.muted) U.boundary(kind); // 呼び出しの直前の await の境目で、入力・点検を差し込む
  let value;
  if (d.fail) value = await onFail(d.fail); else value = await impl();
  if (d.crashAfter) { die(U); return neverResolves(); }
  if (U.dead) return neverResolves();
  return value;
}
const throwing = message => () => { throw new Error(message); };

// ---- 偽の CLI の置き場 ----
function addCli(U, kind, token, conv) {
  const cli = { kind, token, conv, startedAt: U.time, signaled: false, dieAt: null };
  U.clis.set(token, cli);
  return cli;
}
// 会話の記録（候補の最初のターン）を、時刻に合わせて作る。読み取りは本物（createHandoffReaders）を使う。
function transcriptLines(U, requestId, mode) {
  const line = value => `${JSON.stringify(value)}\n`;
  const prompt = line({ type: 'user', message: { role: 'user', content: '引き継ぎの要点を読んでください' } });
  const filler = line({ type: 'assistant', message: { id: 'mf', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file: 'x'.repeat(60) } }] } })
    + line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } });
  const body = mode === 'noAck' ? '読みました' : `読みました\n${policy.ackMark(requestId)}`;
  return prompt + filler.repeat(U.flow.filler || 0) + line({ type: 'assistant', message: { id: 'm2', stop_reason: 'end_turn', content: [{ type: 'text', text: body }] } });
}
function materializeTranscript(U, conv, requestId) {
  const cli = [...U.clis.values()].find(value => value.kind === 'cand' && value.conv === conv);
  if (!cli || U.time < cli.startedAt + (U.flow.ackDelay ?? 3000) || U.flow.ack === 'never') return;
  const file = path.join(U.configDir, 'projects', 'p', `${conv}.jsonl`);
  if (fs.existsSync(file)) return;
  fs.writeFileSync(file, transcriptLines(U, requestId, U.flow.ack === 'noAck' ? 'noAck' : 'ack'));
  if (U.flow.ack !== 'noAck') U.candidateAcked = true;
}

function snapshotFor(U) {
  const cli = currentCli(U);
  if (!cli || cliState(U, cli) === 'dead') return null;
  if (cli.kind === 'cand' && U.flow.candScreen === 'waiting') return idle({ status: 'waiting', lines: [{ text: 'Do you want to proceed? (y/n)' }] });
  return idle();
}

function buildRuntime(U) {
  U.restoredRequests = new Set([...U.records.values()].map(v => JSON.parse(v).handoff?.requestId).filter(Boolean)); // 引き継ぎの途中の記録を持って再起動した（その依頼）
  const f = U.flow;
  const readers = createHandoffReaders({ claudeConfigDir: () => U.configDir, firstTurnStepBytes: f.stepBytes || 4 * 1024 * 1024 });
  const files = {
    read: id => (U.records.has(id) ? JSON.parse(U.records.get(id)) : null),
    save: record => extSync(U, 'save', () => {
      // I5: 候補の会話で確定する記録を保存するとき、完了の証拠（印と、状態を判別できた画面）がそろっていること。I11: 編集前の定義で起動した候補を確定しない。
      const before = U.records.has(record.id) ? JSON.parse(U.records.get(record.id)) : null;
      const candidate = before?.handoff?.candidateToken;
      if (before?.handoff && candidate && record.conversationId && record.conversationId !== before.conversationId && !record.handoff) {
        if (!U.candidateAcked || U.lastScreenKind !== 'ok') U.violate('I5', `証拠が無いまま確定した（ack=${U.candidateAcked} screen=${U.lastScreenKind}）`);
        const ticket = U.tickets.get(candidate);
        if (ticket && ticket.definitionHash !== definitionHash(U.def)) U.violate('I11', '編集前の定義で起動した候補を確定した');
        if (record.stopped || before.stopped) U.violate('I11', '停止を求められているのに候補を確定した');
        U.lastConfirm = record.conversationId;
      }
      if (process.env.FAULT_SAVES && !U.muted) console.log('SAVE', U.label, U.n, JSON.stringify({ h: record.handoff && { p: record.handoff.phase, c: !!record.handoff.candidateToken, r: !!record.handoff.rollback }, d: (record.discardedTokens || []).length, st: record.status, f: record.failures, conv: record.conversationId.slice(0, 4), owner: String(record.ownerToken).slice(0, 4), nr: undefined }));
      U.records.set(record.id, JSON.stringify(record));
    }, () => { throw new Error('disk full'); }),
    remove: id => { if (!U.dead) U.records.delete(id); },
    list: () => [],
  };
  const handoff = {
    threshold: () => 50,
    measure: async () => extAsync(U, 'measure', async () => (U.percent === null ? null : { percent: U.percent, source: 'test' }), mode => { if (mode === 'throw') throw new Error('measure failed'); return null; }),
    requestSummary: async () => extAsync(U, 'request', async () => {
      const saved = savedRecord(U);
      if (!saved?.handoffRequestPending) U.violate('I6', '依頼を貼り付ける前に確認待ちが保存されていない');
      U.requested = true;
      return U.requestResult;
    }, mode => { if (mode === 'throw') throw new Error('paste failed'); return mode; }),
    readSummary: async () => extAsync(U, 'summary', async () => (U.requested ? { ok: true, text: '要点' } : { ok: false, reason: 'missing' }),
      mode => { if (mode === 'throw') throw new Error('read failed'); return { ok: false, reason: 'unreadable' }; }),
    saveSummary: (id, requestId) => extSync(U, 'saveSummary', () => `/data/${id}-${requestId}.handoff`, () => { throw new Error('write failed'); }, null),
    removeSummaries: () => {},
    forwardInput: ({ chunks }) => extSync(U, 'forward', () => { for (const chunk of chunks) write(U, chunk, '預かった打鍵の転送'); return true; }, mode => { if (mode === 'throw') throw new Error('forward failed'); return false; }, false),
    completionSeen: async ({ record, requestId }) => extAsync(U, 'transcript', async () => {
      materializeTranscript(U, record.conversationId, requestId);
      return readers.completionSeen(record, requestId);
    }, async mode => {
      if (mode === 'throw') throw new Error('transcript failed');
      // 読み取れない（ファイルが一時的に開けない）。本物の読み取りがその値を返す。
      const file = path.join(U.configDir, 'projects', 'p', `${record.conversationId}.jsonl`);
      const exists = fs.existsSync(file);
      if (exists) fs.chmodSync(file, 0o000); // ファイルはあるが開けない（記録が無いのとは別の「一時的に読めない」）
      try { return readers.completionSeen(record, requestId); } finally { if (exists) fs.chmodSync(file, 0o644); }
    }),
    deliverText: async ({ text, shouldContinue }) => extAsync(U, 'deliver', async () => {
      if (!shouldContinue()) return 'not-sent';
      write(U, text, '預けた文の配達');
      U.pendingStore = U.pendingStore.filter(item => item.text !== text);
      return 'delivered';
    }, mode => { if (mode === 'throw') throw new Error('deliver failed'); return mode; }),
    humanInput: { mark: () => U.humanRev, changedSince: (id, mark) => U.humanRev !== mark },
    sweepOrphans: () => {},
    pending: {
      list: () => U.pendingStore.map(item => ({ ...item })),
      add: (id, text) => { const item = { id: `item-${U.pendingStore.length + 1}-${text}`, text, at: 1 }; if (!U.dead) U.pendingStore.push(item); return { ok: true, item }; },
      remove: (id, itemId) => { if (!U.dead) U.pendingStore = U.pendingStore.filter(item => item.id !== itemId); },
      setState: (id, itemId, state) => { if (!U.dead) U.pendingStore = U.pendingStore.map(item => (item.id === itemId ? { ...item, state } : item)); },
    },
  };
  // アダプターの launch と同じ順序: (1) 起動票の候補を書く (2) 改訂・画面を確かめ、旧 CLI へ最初の終了シグナルを送る直前に本体が呼ばれる (3) 終了シグナル
  // (4) プロセス表で終了を待つ (5) 終了のあと、持ち主を切り替える（afterStop） (6) 起動。起動に成功しなければ持ち主を元へ戻す。
  const launch = async request => {
    if (!request.termId) {
      await extAsync(U, 'ticket', async () => { U.tickets.set(request.token, { token: request.token, conv: request.conversationId || ORIGINAL, definitionHash: definitionHash(request.agent), at: U.time }); }, throwing('ticket failed'));
      const cli = addCli(U, f.freshKind || 'old', request.token, request.conversationId || ORIGINAL);
      U.pane.owner = cli.token;
      request.onPane?.('1');
      return { termId: '1', conversationId: cli.conv };
    }
    const isCandidate = !!request.handoffFile;
    const conv = isCandidate ? request.candidateSessionId : request.conversationId || ORIGINAL;
    const previousOwner = U.pane.owner;
    let cliStopped = false;
    let switched = false;
    try {
      await extAsync(U, 'ticket', async () => { U.tickets.set(request.token, { token: request.token, conv, definitionHash: definitionHash(request.agent), at: U.time }); }, throwing('ticket failed'));
      if (U.gates.beforeStop) await U.gates.beforeStop;
      if (request.canRestart && !request.canRestart()) return { cancelled: true };
      // 終了の直前の確認（beforeTerminate）と終了シグナルは、同期でつながる（間に await は無い）。
      if (request.beforeTerminate && request.beforeTerminate() !== true) return { cancelled: true };
      const target = currentCli(U);
      await extAsync(U, 'signal', async () => { if (target && cliState(U, target) !== 'dead' && !target.signaled) { target.signaled = true; target.signaledFor = isCandidate ? 'candidate' : request.requireConversation ? 'rollback' : 'plain'; target.dieAt = U.time + 2000; } }, throwing('signal failed'));
      let exited = !target;
      if (U.gates.exit) await U.gates.exit; // 終了シグナルを送ったあとの、終了を待つ間
      for (let i = 0; i < 4 && !exited; i += 1) {
        await extAsync(U, 'procTable', async () => { U.time += 1000; exited = cliState(U, target) === 'dead'; }, throwing('ps failed'));
      }
      if (!exited) throw new Error('Resident launch cancelled');
      cliStopped = true;
      switched = true;
      U.pane.owner = request.token;
      request.onPane?.('1');
      if (U.launchFails && isCandidate) throw new Error('launch failed');
      await extAsync(U, 'start', async () => { addCli(U, isCandidate ? 'cand' : 'orig', request.token, conv); }, throwing('start failed'));
      if (!request.isCurrent()) return { termId: '1', conversationId: conv };
      return { termId: '1', conversationId: conv, cwd: '/work' };
    } catch (error) {
      if (switched) { U.pane.owner = previousOwner; error.residentOwnershipRestored = true; }
      if (U.pane.owner !== request.token) U.tickets.delete(request.token); // 候補の起動票は、採用しなかったとき・持ち主が戻ったときに消す
      if (cliStopped) error.residentCliStopped = true;
      throw error;
    }
  };
  const options = {
    files,
    launch,
    stop: async () => extAsync(U, 'stopPane', async () => {
      const cli = currentCli(U);
      if (cli) { cli.signaled = true; cli.dieAt = U.time; }
      U.pane.owner = null;
    }, throwing('stop failed')),
    restore: async () => extAsync(U, 'restore', async () => {
      const ticket = U.pane.owner ? U.tickets.get(U.pane.owner) : null;
      if (!ticket) return null;
      return { token: ticket.token, termId: '1', engine: 'claude', definitionHash: ticket.definitionHash, conversationId: ticket.conv, cwd: '/work' };
    }, () => { throw Object.assign(new Error('process table unavailable'), { reason: 'restore-failed', matchedToken: U.pane.owner }); }),
    screen: async () => extAsync(U, 'screen', async () => {
      if (U.screenOverride) { U.lastScreenKind = 'override'; return U.screenOverride; }
      const snapshot = snapshotFor(U);
      U.lastScreenKind = snapshot ? (snapshot.status === 'waiting' ? 'waiting' : 'ok') : 'null';
      return snapshot;
    }, mode => {
      if (mode === 'throw') throw new Error('screen failed');
      U.lastScreenKind = mode;
      if (mode === 'null') return null;
      return idle({ status: 'unknown', bracketedPaste: false, ...(mode === 'unknownRecent' ? { lastOutputTime: U.time - 100 } : {}) });
    }),
    isScreenCurrent: () => extSync(U, 'isCurrent', () => true, mode => { if (mode === 'throw') throw new Error('stale check failed'); return false; }, false),
    alive: async record => extAsync(U, 'alive', async () => {
      const cli = U.clis.get(record.token);
      if (!U.pane.owner || U.pane.owner !== record.token) return null;
      if (!cli) { const ticket = U.tickets.get(record.token); return ticket && U.time - ticket.at > 30_000 ? { exited: true, reason: 'launcher-timeout' } : null; } // 起動票だけで CLI が現れない（結果ファイルが無い）
      await extAsync(U, 'readResult', async () => {}, throwing('result unreadable'));
      let exited = false;
      try { await extAsync(U, 'procTable', async () => { exited = cliState(U, cli) === 'dead'; }, throwing('ps failed')); } catch (_) { return null; }
      return !exited;
    }, mode => { if (mode === 'throw') throw new Error('alive failed'); return null; }),
    now: () => U.time,
    notify: () => {},
    handoff,
  };
  return createResidentRuntime(options);
}
const memState = U => U.rt.states()[0];

// ---- 入力（本体の ipcMain.on('terminal:input') と同じ分岐）----
function renderTake(U) {
  if (U.dead) return;
  const chunks = U.rt.handoff.takeHeld('one');
  for (const chunk of chunks) {
    if (typeof U.draft.addInput === 'function') U.draft.addInput(chunk); else U.draft.setText(View.applyTerminalInput(U.draft.text, chunk));
  }
}
function type(U, text) {
  if (U.dead) return;
  U.typed.push(text);
  U.humanRev += 1;
  const rt = U.rt;
  rt.handoff.noteUserInput('1', text);
  if (rt.handoff.isHolding('1')) {
    const destination = rt.handoff.holdInput('1', text);
    if (destination === 'overflow') { if (memState(U)?.heldInputOverflow === true) U.noticeOverflow.add(text); else U.violate('I8', `上限を超えた入力「${text.slice(0, 12)}…」を預かれなかったのに、知らせが出ていない`); }
    else if (!destination) U.violate('I2', `打った文字「${text.slice(0, 12)}」を預けられない`);
    else if (destination === 'dock') renderTake(U);
  } else write(U, text, '人の入力');
}
function phoneSend(U) {
  const rt = U.rt;
  const text = `phone${U.phone.length}`;
  U.phone.push((async () => {
    let reserved = rt.handoff.reserveSend('1');
    if (!reserved.ok && reserved.settled) { const settled = await reserved.settled; if (settled === 'unconfirmed') return 'refused'; reserved = rt.handoff.reserveSend('1'); }
    if (!reserved.ok) return 'refused';
    write(U, text, 'スマートフォンの送信');
    reserved.release();
    return 'delivered';
  })());
}

// ---- 点検（呼び出しの境目と、操作の区切りで行う）----
function probeSync(U, label) {
  if (U.dead || !U.rt) return;
  const rt = U.rt;
  const state = memState(U);
  if (!state) return;
  const holding = rt.handoff.isHolding('1');
  const saved = savedRecord(U);
  const cli = currentCli(U);
  // I1: 入力を止めていないとき、入力が届く相手は、判定上の正当な相手であること。
  if (!holding && saved && !state.restoring && !legitTarget(U, cli)) U.violate('I1', `${label}: 入力を通す状態で、相手が ${describe(U, cli)}（状態 ${JSON.stringify({ status: state.status, termId: state.termId, restoreError: state.restoreError })}）（保存: ${JSON.stringify({ h: saved.handoff && { p: saved.handoff.phase, c: !!saved.handoff.candidateToken, r: !!saved.handoff.rollback }, d: (saved.discardedTokens || []).length })}）`);
  // 預かった打鍵が消えない（止めている間に打てば、欄へ預かれる）。スマホの送信の予約は止めている間は取れない。
  // I3: 入力を止めている根拠は保存されている。
  if (saved) {
    const savedPin = !!(saved.handoff?.candidateToken || saved.handoff?.rollback) || (saved.discardedTokens || []).length > 0;
    if (holding && !savedPin && state.handoff?.phase === 'switching') U.violate('I3', `${label}: 入力を止めている根拠が保存されていない`);
  }
}
function installBoundary(U) {
  U.boundary = kind => {
    probeSync(U, `${kind} の前`);
    // 入力を止めている間は、呼び出しの境目ごとに文字を打つ（止めていないときは、旧 CLI を取りやめる入力になるため打たない）。
    if (U.flow.typeAtBoundaries && U.rt.handoff.isHolding('1') && U.typed.length < 40) { U.muted += 1; try { type(U, `k${U.typed.length}`); } finally { U.muted -= 1; } }
  };
}

// ---- 流れ ----
const tick = async (U, ms = 2000) => { U.time += ms; await U.rt.tick(); probeSync(U, 'tick のあと'); };
// 終了の待ち（gate）で止まる周期の確認。待たずに、止まっている間の操作を差し込む。
const tickBg = (U, ms = 2000) => { U.time += ms; return U.rt.tick(); };
async function begin(U) {
  U.rt = buildRuntime(U);
  installBoundary(U);
  await U.rt.reconcile({ agents: [U.def], error: '' });
  U.percent = 10;
  await U.rt.tick(); // 起動後の最初の生存確認（まだ会話は短い）
  U.percent = 60;
  U.time += 20_000;
}
const FLOWS = {
  confirm: { steps: async U => { for (let i = 0; i < 5; i += 1) await tick(U); }, expect: 'confirmed' },
  confirmTyping: { typeAtBoundaries: true, steps: async U => { for (let i = 0; i < 5; i += 1) await tick(U); } },
  humanPhone: { steps: async U => { await tick(U); await tick(U); type(U, 'h1'); phoneSend(U); await tick(U); type(U, 'h2'); phoneSend(U); await tick(U); await tick(U); } },
  longInput: { steps: async U => {
    await tick(U); await tick(U); await tick(U);
    type(U, 'x'.repeat(4001)); type(U, 'あ'.repeat(22_000)); type(U, 'a'.repeat(3000)); type(U, 'b'.repeat(2000)); type(U, 'あ'.repeat(21_000)); type(U, 'short');
    await tick(U); await tick(U);
  } },
  noResponse: { ack: 'never', steps: async U => { for (let i = 0; i < 4; i += 1) await tick(U); U.time += policy.CONFIRM_TIMEOUT_MS; await tick(U); await tick(U); } },
  noAck: { ack: 'noAck', steps: async U => { for (let i = 0; i < 4; i += 1) await tick(U); U.time += policy.CONFIRM_TIMEOUT_MS; await tick(U); await tick(U); } },
  launchFails: { steps: async U => { U.launchFails = true; for (let i = 0; i < 5; i += 1) await tick(U); } },
  waitingRollback: { candScreen: 'waiting', steps: async U => { for (let i = 0; i < 5; i += 1) await tick(U); } },
  bigTranscript: { filler: 6, stepBytes: 260, expect: 'confirmed', steps: async U => { for (let i = 0; i < 9; i += 1) await tick(U); } },
  unknownScreen: { steps: async U => { for (let i = 0; i < 5; i += 1) await tick(U); } },
  stopThenResume: { steps: async U => {
    await tick(U); await tick(U); await tick(U);
    try { await U.rt.stop('one'); } catch (_) { /* 失敗は返る */ }
    await tick(U);
    try { await U.rt.resume('one'); } catch (_) { /* 失敗は返る */ }
    await tick(U); await tick(U);
  } },
  edit: { steps: async U => {
    await tick(U); await tick(U); await tick(U);
    U.def = agentDef('編集後'); U.abortAccepted = true;
    try { await U.rt.reconcile({ agents: [U.def], error: '' }); } catch (_) { /* 失敗は返る */ }
    await tick(U); await tick(U); await tick(U);
  } },
  deleteIt: { steps: async U => {
    await tick(U); await tick(U); await tick(U);
    U.deleted = true;
    try { await U.rt.reconcile({ agents: [], error: '' }); } catch (_) { /* 失敗は返る */ }
    await tick(U); await tick(U);
  } },
  // 旧 CLI の終了を待っている間（終了シグナルの前で止める）に、編集・停止・人の入力・スマホの送信が届く。
  editWhileTerminating: { gate: 'exit', steps: async U => {
    await tick(U); const bg = tickBg(U); await flush();
    U.def = agentDef('編集後'); U.abortAccepted = true;
    const editing = U.rt.reconcile({ agents: [U.def], error: '' }).catch(() => {});
    type(U, 'g1'); phoneSend(U);
    U.openGate(); await flush(); await bg; await editing;
    await tick(U); await tick(U); await tick(U);
  } },
  stopWhileTerminating: { gate: 'exit', steps: async U => {
    await tick(U); const bg = tickBg(U); await flush();
    const stopping = U.rt.stop('one').catch(() => {});
    type(U, 'g1');
    U.openGate(); await flush(); await bg; await stopping;
    await tick(U); await tick(U);
  } },
  humanWhileTerminating: { gate: 'exit', steps: async U => {
    await tick(U); const bg = tickBg(U); await flush();
    type(U, 'g1'); phoneSend(U); type(U, 'g2');
    U.openGate(); await flush(); await bg;
    await tick(U); await tick(U); await tick(U);
  } },
  editBeforeStop: { gate: 'beforeStop', steps: async U => {
    await tick(U); const bg = tickBg(U); await flush();
    U.def = agentDef('編集後'); U.abortAccepted = true;
    const editing = U.rt.reconcile({ agents: [U.def], error: '' }).catch(() => {});
    type(U, 'g1'); phoneSend(U);
    U.openGate(); await flush(); await bg; await editing;
    await tick(U); await tick(U); await tick(U);
  } },
  humanBeforeStop: { gate: 'beforeStop', steps: async U => {
    await tick(U); const bg = tickBg(U); await flush();
    type(U, 'g1'); phoneSend(U);
    U.openGate(); await flush(); await bg;
    await tick(U); await tick(U); await tick(U);
  } },
};
// 終了シグナルの前で止める（gate）流れの、止めた旧 CLI へ届く操作を作る。
function openGateOf(U) { const name = U.flow.gate; let open; U.gates[name] = new Promise(resolve => { open = resolve; }); U.openGate = () => { open(); U.gates[name] = null; }; }

function settleTargets(U) { return !!memState(U) || U.deleted; }
// 失敗を当てていない（再起動だけの）ときに、落ち着くまでに許す周期数。120 秒の確認の期限（12 周期）に頼らず、数周期で終わること。
const CLEAN_SETTLE_TICKS = 8;
async function settle(U, label) {
  U.cleanSettle = U.restoredRequests?.has(savedRecord(U)?.handoff?.requestId) && U.plan.every(item => item.mode === 'crashBefore' || item.mode === 'crashAfter');
  U.settleTicks = 0;
  if (process.env.FAULT_TRACE) console.log('SETTLE', label, U.cleanSettle, U.restoredWithHandoff, U.n, U.log.slice(-3).join(','), JSON.stringify(savedRecord(U)?.handoff || null).slice(0, 120), U.dead);
  U.plan = []; U.percent = 10; U.screenOverride = null; U.launchFails = false; U.requestResult = 'delivered'; U.flow = { ...U.flow, candScreen: null };
  if (U.openGate && U.gates[U.flow.gate]) U.openGate();
  await flush();
  for (let i = 0; i < 40; i += 1) {
    U.time += 10_000;
    U.settleTicks = i + 1;
    if (!String(label).endsWith('再起動')) U.firstTicks = i + 1;
    try { await U.rt.tick(); } catch (error) { U.violate('I4', `${label}: 周期の確認が例外になった: ${error.message}`); }
    await flush();
    probeSync(U, `${label} 収束 ${i}`);
    if (process.env.FAULT_TRACE) console.log('TRACE', i, JSON.stringify({ h: memState(U)?.handoff, hold: U.rt.handoff.isHolding('1'), saved: savedRecord(U)?.handoff && { p: savedRecord(U).handoff.phase, c: !!savedRecord(U).handoff.candidateToken, r: !!savedRecord(U).handoff.rollback }, log: U.log.slice(-6) }));
    renderTake(U);
    const state = memState(U);
    if (!state) break;
    if (!state.handoff && !U.rt.handoff.isHolding('1') && (state.status === 'stopped' || (state.status === 'running' && state.liveConfirmed === true))) break;
  }
}
function finalChecks(U, label, side) {
  const state = memState(U);
  const saved0 = savedRecord(U);
  if (U.deleted) return;
  if (!state) { U.violate('I4', `${label}: 常駐の状態が消えた`); return; }
  // 起動の失敗が上限（3 回）に達した常駐は、自動の起動を止めて利用者の操作を待つ（既存の仕様）。収束の対象外。
  if (state.status === 'error' && saved0?.failures >= 3) return;
  // I4: 失敗が収まれば、保留が終わり、入力の固定が残らない。
  if (U.cleanSettle && U.settleTicks > CLEAN_SETTLE_TICKS) U.violate('I4', `${label}: 失敗を当てていない再起動なのに、落ち着くまでに ${U.settleTicks} 周期かかった（上限 ${CLEAN_SETTLE_TICKS}）`);
  if (U.rt.handoff.isHolding('1') || state.handoff) U.violate('I4', `${label}: 収束しない（handoff=${JSON.stringify(state.handoff)} holding=${U.rt.handoff.isHolding('1')} status=${state.status}）`);
  const saved = savedRecord(U);
  // I10: 落ち着いたあと、保存された会話の CLI が 1 つ生きている。
  if (!state.stopped && saved && !saved.stopped) {
    const cli = currentCli(U);
    if (!cli || cliState(U, cli) !== 'alive' || cli.conv !== saved.conversationId) U.violate('I10', `${label}: 保存された会話の CLI が生きていない（${describe(U, cli)} conv=${cli?.conv} 保存=${saved.conversationId}）`);
    if (!U.dead && state.status === 'running' && saved.conversationId !== (side ?? saved.conversationId)) U.violate('I3', `${label}: 再起動すると別の側の会話へ落ち着く（${side} → ${saved.conversationId}）`);
  }
  // 預かった文・書く欄の確認
  U.finalSide = saved?.conversationId;
}
function accountInputs(U, label) {
  if (U.deleted) return;
  const leftover = memState(U) ? U.rt.handoff.takeHeld('one') : [];
  const pendingTexts = new Set([...U.pendingStore.map(item => item.text), ...(memState(U)?.pendingTexts || []).map(item => item.text)]);
  const written = new Set(U.writes.map(item => item.text));
  const draftText = U.draft.text;
  const backlog = typeof U.draft.overflow === 'function' ? U.draft.overflow() : false;
  for (const text of U.typed) {
    if (U.excused.has(text)) continue;
    if (written.has(text) || pendingTexts.has(text) || leftover.includes(text) || draftText.includes(text) || U.noticeOverflow.has(text)) continue;
    // I8: 画面の欄へ反映された全文か、知らせのどちらかが必ずある（欄に入りきらない入力は、知らせを出して保留する）。
    if (backlog && typeof U.draft.holds === 'function' && U.draft.holds(text)) continue;
    U.violate(text.length > 100 ? 'I8' : 'I2', `${label}: 「${text.slice(0, 12)}…」（${text.length} 文字）が消えた（欄にも知らせにも無い）`);
  }
}
function crashAndRestart(U) {
  // アプリの終了: 実行中の値・画面の下書きは失われる。保存された記録・起動票・預けた文・動いている CLI だけが残る。
  const lost = new Set(U.typed.filter(text => !U.writes.some(item => item.text === text) && !U.pendingStore.some(item => item.text === text)));
  for (const text of lost) U.excused.add(text);
  const cli = currentCli(U);
  if (cli?.kind === 'cand' && cliState(U, cli) === 'alive') U.candidateRetainedAtCrash = U.candidateAcked === true; // 完了印を書き終えた候補が動いたまま、アプリが終了した（まだ応答の無い候補は、仕様どおり元の会話へ戻してよい）。 // 候補の CLI が動いたまま、アプリが終了した。
  U.dead = false; U.onDeath = null; U.plan = []; U.draft = View.createDraftStore(); U.gates = {}; U.openGate = null; U.screenOverride = null;
}
const timeBudget = 4000;
// 保存先・OS・CLI の状態を変える呼び出し。終了の注入は、この呼び出しの直前・直後だけでよい（読み取りだけの呼び出しの前後は、保存された状態が同じため、同じ再起動の結果になる）。
const MUTATING = new Set(['save', 'ticket', 'signal', 'start', 'stopPane', 'saveSummary', 'request', 'deliver', 'forward']);
const DOUBLE_FLOWS = new Set(['confirm', 'launchFails', 'edit', 'humanWhileTerminating', 'editWhileTerminating', 'editBeforeStop']);
async function runCase(flowName, plan, { restartAfter = false } = {}) {
  const caseDir = fs.mkdtempSync(path.join(ROOT, 'c'));
  const U = createUniverse({ ...FLOWS[flowName], name: flowName }, caseDir);
  const label = `${flowName} / ${plan.map(f => `${f.mode}${f.n}${f.kind ? `:${f.kind}` : ''}${f.variant !== undefined ? `#${f.variant}` : ''}`).join(' + ') || 'none'}`;
  U.label = label;
  let timer;
  const hang = new Promise(resolve => { timer = setTimeout(() => resolve('hang'), timeBudget); });
  try {
    const body = (async () => {
      await begin(U);
      if (U.flow.gate) openGateOf(U);
      U.armed = true; U.n = 0; U.log = []; U.plan = plan.map(f => ({ ...f }));
      const death = new Promise(resolve => { U.onDeath = resolve; });
      U.deathPromise = death;
      await Promise.race([U.flow.steps(U), death]);
      for (let round = 0; round < 3 && U.dead; round += 1) {
        crashAndRestart(U);
        U.rt = buildRuntime(U);
        installBoundary(U);
        const death2 = new Promise(resolve => { U.onDeath = resolve; });
        await Promise.race([U.rt.reconcile({ agents: U.deleted ? [] : [U.def], error: '' }), death2]);
        for (let i = 0; i < 2 && !U.dead; i += 1) await Promise.race([tick(U), death2]);
      }
      await flush();
      await settle(U, label);
      for (const pending of U.phone) { const r = await Promise.race([pending, Promise.resolve('pending')]); if (r !== 'delivered' && r !== 'refused' && r !== 'pending') U.violate('I2', 'スマホの送信の結果が返らない'); }
      accountInputs(U, label);
      const side = savedRecord(U)?.conversationId;
      if (process.env.FAULT_DEBUG) console.log('DEBUG', label, JSON.stringify({ state: memState(U), saved: savedRecord(U), pane: U.pane, clis: [...U.clis.values()], time: U.time }));
      finalChecks(U, label);
      if (U.flow.expect === 'confirmed' && !plan.length && U.lastConfirm === null) U.violate('I7', '証拠がそろっていて失敗も無いのに、候補で確定しなかった');
      // 候補が動いたままアプリが終了し、完了印がそろっているなら、読み取りが途中でも一時的に読めなくても、再起動後に捨てずに確定する（ほかの失敗が無いとき）。
      if (U.flow.expect === 'confirmed' && plan.length === 1 && plan[0].mode.startsWith('crash') && U.candidateRetainedAtCrash && U.lastConfirm === null) U.violate('I7', '完了印を書く候補が動いていたのに、再起動で確定せず捨てた');
      // I3: 保存された記録だけから再起動し直しても、同じ側の会話へ落ち着く（旧 CLI・候補・開き直した CLI は残ったまま）。
      if (!U.deleted && memState(U)) {
        U.rt = buildRuntime(U); installBoundary(U);
        await U.rt.reconcile({ agents: [U.def], error: '' });
        await settle(U, `${label} 再起動`);
        finalChecks(U, `${label} 再起動`, side);
      }
    })();
    const outcome = await Promise.race([body.then(() => 'done'), hang]);
    if (outcome === 'hang') U.violate('CRASH', '終わらない（待ちが外れない）');
  } catch (error) { U.violate('CRASH', error.stack); } finally { clearTimeout(timer); fs.rmSync(caseDir, { recursive: true, force: true }); }
  return { label, violations: U.violations, log: U.log.slice(), n: U.n, ticks: U.firstTicks, finalConversation: savedRecord(U)?.conversationId, holding: U.rt?.handoff.isHolding('1') };
}

// ---- 全件の実行 ----
let ROOT = null;
const results = { byKind: new Map(), cases: 0, flows: 0, ms: 0, doubles: 0, found: [] };
function record(outcome) {
  results.cases += 1;
  for (const v of outcome.violations) {
    if (!results.byKind.has(v.kind)) results.byKind.set(v.kind, []);
    results.byKind.get(v.kind).push(`${outcome.label} → ${v.detail}`);
  }
}
let runPromise = null;
async function runAll() {
  if (runPromise) return runPromise;
  runPromise = (async () => {
    const startedAt = process.hrtime.bigint();
    ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-faults-'));
    const filter = process.env.FAULT_FILTER || '';
    const baselineOnly = !!process.env.FAULT_BASELINE;
    const run = async (flow, plan, options) => { const label = `${flow} ${JSON.stringify(plan)}`; if (filter && !label.includes(filter)) return null; const outcome = await runCase(flow, plan, options); record(outcome); return outcome; };
    try {
      for (const flow of Object.keys(FLOWS)) {
        if (process.env.FAULT_FLOWS && !process.env.FAULT_FLOWS.split(',').includes(flow)) continue;
        results.flows += 1;
        const base = await runCase(flow, []); record(base);
        if (process.env.FAULT_LOG) console.log('LOG', flow, base.log.map((kind, index) => `${index + 1}:${kind}`).join(' '));
        const total = baselineOnly ? 0 : base.n;
        for (let n = 1; n <= total; n += 1) {
          const kind = base.log[n - 1];
          const variants = VARIANTS[kind] || ['throw'];
          const plans = [[{ mode: 'fromAll', n, variant: 0 }]];
          if (MUTATING.has(kind)) plans.push([{ mode: 'crashBefore', n }], [{ mode: 'crashAfter', n }]);
          variants.forEach((_, variant) => { plans.push([{ mode: 'once', n, variant }]); plans.push([{ mode: 'fromKind', n, kind, variant }]); });
          for (const plan of plans) await run(flow, plan);
        }
        // 二重の失敗: 先に 1 つ失敗させ（起動・終了・保存・読み取りなど）、そのあと全部の N の直前・直後で終了して、保存された記録と残った CLI から起動し直す。
        const firsts = [];
        if (baselineOnly || !DOUBLE_FLOWS.has(flow)) continue;
        for (const kind of ['start', 'signal', 'procTable', 'save', 'ticket', 'transcript', 'screen']) {
          const indexes = base.log.map((value, index) => (value === kind ? index + 1 : 0)).filter(Boolean);
          if (indexes.length) firsts.push({ n: indexes[0], kind }); // 最初の呼び出し
          if (indexes.length > 1) firsts.push({ n: indexes[indexes.length - 1], kind }); // 最後の呼び出し
        }
        // 編集 × 保存の失敗 × 再起動: 編集を受けた流れでは、全部の保存を（そこから続けて）失敗させたうえで、終了させる。
        if (flow === 'edit' || flow === 'editWhileTerminating' || flow === 'editBeforeStop') base.log.forEach((kind, index) => { if (kind === 'save') firsts.push({ n: index + 1, kind, mode: 'fromKind' }); });
        for (const first of firsts) {
          const firstFault = { mode: first.mode || 'once', n: first.n, kind: first.kind, variant: 0 };
          const second = await runCase(flow, [firstFault]);
          for (let m = 1; m <= second.n; m += 1) {
            if (m === first.n || !MUTATING.has(second.log[m - 1])) continue;
            for (const mode of ['crashBefore', 'crashAfter']) { const outcome = await run(flow, [firstFault, { mode, n: m }]); if (outcome) results.doubles += 1; }
          }
        }
      }
    } finally { fs.rmSync(ROOT, { recursive: true, force: true }); }
    results.ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
    return results;
  })();
  return runPromise;
}
const unique = list => [...new Set(list)];
async function expectNone(kind) {
  await runAll();
  const found = unique(results.byKind.get(kind) || []);
  assert.equal(found.length, 0, `${found.length} 件の違反（先頭 ${process.env.FAULT_ALL ? 'すべて' : 12}）:\n${found.slice(0, process.env.FAULT_ALL ? 100000 : 12).join('\n')}`);
}

test('外部呼び出しの通し番号 × 失敗・終了: 流れの数・件数・実行時間（偽の時計で 30 秒以内）', { timeout: 120_000 }, async () => {
  await runAll();
  console.log(`# 通し番号の組み合わせテスト: 流れ ${results.flows}、${results.cases} 件（二重の失敗 ${results.doubles} 件）、${Math.round(results.ms)} ms`);
  assert.ok(process.env.FAULT_FILTER || process.env.FAULT_FLOWS || results.cases >= 1000, `件数 ${results.cases}`);
  assert.ok(results.ms < 30_000 || process.env.FAULT_FILTER || process.env.FAULT_FLOWS, `${results.ms} ms`);
});
test('再起動: 失敗を当てていない再起動で、新しい会話の返答が無ければ、数周期のうちに元の会話へ戻り、入力の固定が外れる（120 秒の期限を待たない）', async () => {
  ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-faults-'));
  try {
  for (const flow of ['noResponse', 'noAck']) {
    for (const n of [23, 24]) { // 候補の起動の直後（起動と、その保存の直後に、アプリが終了する）
      for (const mode of ['crashAfter', 'crashBefore']) {
        const outcome = await runCase(flow, [{ mode, n }]);
        assert.deepEqual(outcome.violations.map(v => v.message || String(v)), [], `${flow} ${mode}${n}`);
        assert.ok(outcome.ticks <= CLEAN_SETTLE_TICKS, `${flow} ${mode}${n}: ${outcome.ticks} 周期`);
        assert.equal(outcome.finalConversation, ORIGINAL, `${flow} ${mode}${n}: 元の会話へ戻る`);
        assert.equal(outcome.holding, false, `${flow} ${mode}${n}: 入力の固定が外れる`);
      }
    }
  }
  } finally { fs.rmSync(ROOT, { recursive: true, force: true }); ROOT = null; }
});
test('通し番号 CRASH: テスト自体が例外で止まらず、待ちが外れる', () => expectNone('CRASH'));
test('通し番号 I1: 確定前の候補・終了中の旧 CLI・戻している途中の CLI へ、入力が届かない', () => expectNone('I1'));
test('通し番号 I2・I8: 打った文字・送った文・預けた文が消えない（画面の欄へ反映された全文か、知らせのどちらかがある）', async () => { await expectNone('I2'); await expectNone('I8'); });
test('通し番号 I3: 保存された記録だけから再起動しても、同じ側の会話へ落ち着く', () => expectNone('I3'));
test('通し番号 I4: 失敗が収まれば、期限内に保留が終わり、入力の固定が残らない', () => expectNone('I4'));
test('通し番号 I5: 完了の証拠（印と、状態を判別できた画面）が無いまま確定しない', () => expectNone('I5'));
test('通し番号 I6・I7: 依頼の貼り付けより前に確認待ちを保存し、証拠がそろっていれば確定する', async () => { await expectNone('I6'); await expectNone('I7'); });
test('通し番号 I10: 落ち着いたあと、保存された会話の CLI が 1 つ生きている', () => expectNone('I10'));
test('通し番号 I11: 編集・停止を受けたあとに、編集前の定義で起動した候補を確定しない', () => expectNone('I11'));
