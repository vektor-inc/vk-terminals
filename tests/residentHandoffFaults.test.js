'use strict';
// 常駐エージェントの会話の引き継ぎ（#731）の「外部呼び出しの通し番号 × 失敗・終了」の組み合わせテスト。
// 引き継ぎの開始から落ち着くまでの流れ（正常に確定・応答が無く巻き戻す・起動に失敗する・停止／編集／削除・人の入力・スマートフォンの送信 など）ごとに、
// 全部の外部呼び出し（保存・起動票の書き込み・結果ファイルの読み取り・会話の記録の読み取り・画面の取得と照合・プロセス表・終了シグナル・起動・生存の確認・配達）に通し番号を振り、
//   - N 番目だけを失敗させる / N 番目から続けて失敗させる（同じ種類だけ・全部）
//   - N 番目の直前・直後でアプリを終了し、保存された記録と残っている CLI だけから起動し直す
// を全部の N で回す。二重の失敗（起動の失敗 × 保存の失敗・終了の失敗 × 再起動・編集 × 保存の失敗 × 再起動）も回す。
// 旧 CLI（終了中を含む）・候補・元の会話を開き直した CLI は別々の相手として持ち、どの相手に何が書かれたかで判定する。
// 判定に使う関数（targetReason・screenVerdict・会話の記録の読み取りなど）は本物を使い、差し替えた部品は、本物が返しうる値（null・読み途中・状態不明・例外）を返す。
// 保存と読み戻しは、実物の保存時の検証（validateRecord。sanitizeHandoff を含む）と、送信待ちの実物の保存（createHandoffFiles）を通す。実物が捨てる項目は、再起動後に残らない。
// 再起動は、CLI とペインが残る場合と、どちらも残らない場合（lose）の両方を回す。入力が消えることを許すのは、まだ「済んだら送る」を押していない文が、アプリの終了の時点で
// 欄・本体が預かっている分のどれかに実際に残っていたときだけ（lostAtExit。そこへ入る前に消えたものは、許さない）。
// 不変条件:
//   I1 確定前の候補・終了中の旧 CLI・戻している途中の CLI へ、人の文字・スマホの文・預かった文が届かない（入力を通す判定と、相手の状態が一致する）
//   I2 打った文字・送った文・預けた文が消えない / I8 画面の欄へ反映された全文か、知らせのどちらかが必ずある
//   I3 保存された記録だけから再起動しても、同じ側の会話へ落ち着く / I4 失敗が収まれば、期限内に保留が終わる（入力の固定が残らない）
//   I5 完了の証拠（印と、状態を判別できた画面）が無いまま確定しない / I6 依頼の貼り付けより前に確認待ちを保存している
//   I10 落ち着いたあと、保存された会話の CLI が 1 つ生きている / I11 編集・停止を受けたあとに、編集前の定義で起動した候補を確定しない
//   I12 保存された会話 ID は、元の会話か、確定した候補のどちらかだけ（確定していない・破棄した候補の ID を採用しない。起動の失敗が続いて止まったあとも同じ）
//   I13 預けた文（「済んだら送る」を押した文）は、1 度しか届けない（再送しない）。引き継ぎが済めば、届くか、確認できない文として残る
// 偽の時計と偽の CLI を使い、実際の待ちは入れない。環境変数 FAULT_FILTER（流れ・失敗の名前の一部）で絞り込める。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createResidentRuntime, definitionHash } = require('../utils/residentAgentRuntime');
const { validateRecord } = require('../utils/residentAgentFiles');
const { createResidentPaneStop } = require('../utils/residentPaneStop');
const { createHandoffFiles } = require('../utils/residentHandoffFiles');
const policy = require('../utils/residentHandoffPolicy');
const { createHandoffReaders } = require('../utils/residentHandoffReaders');
const View = require('../renderer/residentHandoffView');

const ORIGINAL = '11111111-1111-4111-8111-111111111111';
const CODEX_CANDIDATE = '33333333-3333-4333-8333-333333333333'; // Codex の候補の会話 ID（起動したあとで分かる）
const agentDef = (role = '実装', engine = 'claude') => ({ id: 'one', engine, model: '', name: 'one', role, persona: '', knowledge: [] });
const idle = (extra = {}, engine = 'claude') => ({ engine, status: 'idle', lastOutputTime: 0, lastInputTime: 0, visible: false, bracketedPaste: true, cursorX: 2, cursorY: engine === 'claude' ? 1 : 0,
  lines: [...(engine === 'claude' ? [{ text: '────' }] : []), { text: `${engine === 'claude' ? '❯' : '›'} ` }, { text: '────' }, { text: '? for shortcuts' }], ...extra });
const flush = async () => { for (let i = 0; i < 40; i += 1) await Promise.resolve(); };
const neverResolves = () => new Promise(() => {});

// 失敗の種類。本物が返しうる値（null・読み途中・状態不明・例外）を、種類ごとに用意する。
const VARIANTS = {
  save: ['throw'], ticket: ['throw'], readResult: ['throw'], procTable: ['throw'], signal: ['throw'], start: ['throw'], stopPane: ['throw'], restore: ['throw'],
  // transcript: 例外・ファイルが開けない・記録の探索（フォルダの一覧・ファイル情報の取得）の失敗
  screen: ['null', 'throw', 'unknown', 'unknownRecent'], isCurrent: ['false', 'throw'], transcript: ['throw', 'unreadable', 'discoverList', 'discoverStat'], summary: ['unreadable', 'throw'],
  pendingList: ['throw'], pendingAdd: ['throw'], pendingSetState: ['throw'], pendingRemove: ['throw'],
  saveSummary: ['throw'], request: ['unconfirmed', 'not-sent', 'throw'], measure: ['null', 'throw'], deliver: ['unconfirmed', 'not-sent', 'throw'],
  alive: ['throw', 'null'],
};

// ---- 世界（保存先・OS・CLI。アプリが終了しても残る部分）----
function createUniverse(flow, caseDir) {
  const U = {
    flow, caseDir, configDir: path.join(caseDir, 'claude'), time: 200_000, records: new Map(), tickets: new Map(), clis: new Map(), pane: { owner: null }, seq: 0,
    n: 0, log: [], plan: [], muted: 0, armed: false, dead: false, onDeath: null, violations: [], writes: [], typed: [], lostAtExit: new Set(), loseCli: false,
    humanRev: 0, requested: false, noticeUnits: new Set(), percent: 60, def: null, abortAccepted: false, gates: {}, lastScreenKind: 'ok', screenOverride: null, launchFails: false,
    candidateAcked: false, lastConfirm: null, requestResult: 'delivered', draft: freshDraft(), rt: null, rejectedLive: false, phone: [], deleted: false,
  };
  U.violate = (kind, detail) => { if (!U.dead) U.violations.push({ kind, detail }); };
  U.codexDir = path.join(caseDir, 'codex', 'sessions');
  U.removedTexts = new Set();
  U.dataDir = path.join(caseDir, 'data');
  // 実物の保存時の検証（validateRecord。sanitizeHandoff を含む）を通す。保存先は、速さのためメモリ（ファイルの読み書きそのものは、送信待ちの実物の保存で通す）。
  U.stored = new Map();
  let viewed = { raw: null, value: null }; // 点検用の読み取りは、同じ保存内容なら検証の結果を使い回す（実行中の値へ渡す読み取りは、毎回、検証し直す）
  U.resident = {
    save: record => { U.stored.set(record.id, JSON.stringify(validateRecord(record, record.id))); },
    read: id => (U.stored.has(id) ? validateRecord(JSON.parse(U.stored.get(id)), id) : null),
    view: id => {
      const raw = U.stored.get(id);
      if (raw === undefined) return null;
      if (viewed.raw !== raw) viewed = { raw, value: validateRecord(JSON.parse(raw), id) };
      return viewed.value;
    },
    remove: id => { U.stored.delete(id); },
  };
  const pendingFiles = createHandoffFiles(U.dataDir); // 実物の送信待ちの保存（触れたら、件の終わりに片付ける）
  U.pendingFiles = new Proxy(pendingFiles, { get: (target, key) => { U.pendingTouched = true; return target[key]; } });
  U.def = agentDef('実装', flow.engine || 'claude');
  if (flow.umask !== undefined) { U.previousUmask = process.umask(flow.umask); }
  U.written = []; // この件で CLI が書いた会話の記録（件の終わりに消す。置き場のフォルダは、流れごとに 1 回だけ作って使い回す）
  U.ensureTranscriptDir = () => {
    if (flowDirectories.has(caseDir)) return;
    flowDirectories.add(caseDir);
    const directory = path.join(U.configDir, 'projects', 'p');
    fs.mkdirSync(directory, { recursive: true });
    if (flow.groupWritable) fs.chmodSync(directory, 0o775);
  };
  return U;
}
const savedRecord = U => U.resident.view('one');
const pendingTexts = U => U.pendingFiles.listPending('one').map(item => item.text);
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
  if (U.removedTexts.has(text)) U.violate('I13', `取り消した預けた文「${text}」が届いた`);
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
// Codex の rollout（task_started から、同じ turn_id の task_complete まで）。
function codexTranscriptLines(requestId, mode) {
  const line = value => `${JSON.stringify(value)}\n`;
  const body = mode === 'noAck' ? '読みました' : `読みました\n${policy.ackMark(requestId)}`;
  return line({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } }) + line({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1', last_agent_message: body } });
}
const transcriptPath = (U, conv) => (U.def.engine === 'codex'
  ? path.join(U.codexDir, '2026', '12', '20', `rollout-2026-12-20T10-00-00-${conv}.jsonl`)
  : path.join(U.configDir, 'projects', 'p', `${conv}.jsonl`));
// 候補の CLI が、時間がたてば会話の記録を書く（記録を読む側の呼び出しとは関係なく、CLI が書く）。
function materializeTranscripts(U) {
  if (U.dead || !U.lastRequestId) return;
  for (const cli of U.clis.values()) {
    if (cli.kind !== 'cand' || cli.wrote || U.time < cli.startedAt + (U.flow.ackDelay ?? 3000) || U.flow.ack === 'never' || cliState(U, cli) === 'dead') continue;
    cli.wrote = true;
    const file = transcriptPath(U, cli.conv);
    U.ensureTranscriptDir();
    if (U.def.engine === 'codex') fs.mkdirSync(path.dirname(file), { recursive: true });
    U.written.push(file);
    const mode = U.flow.ack === 'noAck' ? 'noAck' : 'ack';
    fs.writeFileSync(file, U.def.engine === 'codex' ? codexTranscriptLines(U.lastRequestId, mode) : transcriptLines(U, U.lastRequestId, mode));
    if (U.flow.ack !== 'noAck') U.candidateAcked = true;
  }
}
// 会話の ID が、起動票・結果ファイルに現れているか（Claude Code は先に決める。Codex はランナーが起動したあとで反映する）。
const conversationVisible = (U, cli) => U.def.engine !== 'codex' || cli.kind !== 'cand' || U.time >= cli.startedAt + (U.flow.idDelay ?? 0);

function snapshotFor(U) {
  const cli = currentCli(U);
  if (!cli || cliState(U, cli) === 'dead') return null;
  if (cli.kind === 'cand' && U.flow.candScreen === 'waiting') return idle({ status: 'waiting', lines: [{ text: 'Do you want to proceed? (y/n)' }] }, U.def.engine);
  return idle({}, U.def.engine);
}

function buildRuntime(U) {
  U.restoredRequests = new Set([U.resident.read('one')?.handoff?.requestId].filter(Boolean)); // 引き継ぎの途中の記録を持って再起動した（その依頼）
  const f = U.flow;
  const readers = createHandoffReaders({ claudeConfigDir: () => U.configDir, codexSessionsDir: () => U.codexDir, firstTurnStepBytes: f.stepBytes || 4 * 1024 * 1024 });
  const files = {
    read: id => U.resident.read(id),
    save: record => extSync(U, 'save', () => {
      // I5: 候補の会話で確定する記録を保存するとき、完了の証拠（印と、状態を判別できた画面）がそろっていること。I11: 編集前の定義で起動した候補を確定しない。
      const before = U.resident.read(record.id);
      const candidate = before?.handoff?.candidateToken;
      if (before?.handoff && candidate && record.conversationId && record.conversationId !== before.conversationId && !record.handoff) {
        if (!U.candidateAcked || U.lastScreenKind !== 'ok') U.violate('I5', `証拠が無いまま確定した（ack=${U.candidateAcked} screen=${U.lastScreenKind}）`);
        const ticket = U.tickets.get(candidate);
        if (ticket && ticket.definitionHash !== definitionHash(U.def)) U.violate('I11', '編集前の定義で起動した候補を確定した');
        if (record.stopped || before.stopped) U.violate('I11', '停止を求められているのに候補を確定した');
        U.lastConfirm = record.conversationId;
      }
      U.resident.save(record); // 保存時の検証を通る（検証で落ちる項目は、保存されない）
    }, () => { throw new Error('disk full'); }),
    remove: id => { if (!U.dead) U.resident.remove(id); },
    list: () => [],
  };
  const handoff = {
    threshold: () => 50,
    measure: async () => extAsync(U, 'measure', async () => (U.percent === null ? null : { percent: U.percent, source: 'test' }), mode => { if (mode === 'throw') throw new Error('measure failed'); return null; }),
    requestSummary: async ({ requestId }) => extAsync(U, 'request', async () => {
      U.lastRequestId = requestId;
      const saved = savedRecord(U);
      if (!saved?.handoffRequestPending) U.violate('I6', '依頼を貼り付ける前に確認待ちが保存されていない');
      U.requested = true;
      return U.requestResult;
    }, mode => { if (mode === 'throw') throw new Error('paste failed'); return mode; }),
    readSummary: async () => extAsync(U, 'summary', async () => (U.requested ? { ok: true, text: '要点' } : { ok: false, reason: 'missing' }),
      mode => { if (mode === 'throw') throw new Error('read failed'); return { ok: false, reason: 'unreadable' }; }),
    saveSummary: (id, requestId) => extSync(U, 'saveSummary', () => `/data/${id}-${requestId}.handoff`, () => { throw new Error('write failed'); }, null),
    removeSummaries: () => {},
    // いまの会話の記録を読めるか（引き継ぎを始める前の確認）。元の会話の記録は、CLI が書いた形で、最初に置く。
    canStart: async record => extAsync(U, 'transcriptState', async () => {
      const file = transcriptPath(U, record.conversationId);
      if (!fs.existsSync(file) && !U.writtenOriginal) {
        U.writtenOriginal = true;
        // 今の記録のフォルダは、umask の設定に関わらず 0755 で置く（記録そのものは開けるが、アプリの umask だけが理由で始めない、を確かめるため）。
        if (U.flow.umask !== undefined) process.umask(0o022);
        try {
          U.ensureTranscriptDir();
          if (U.def.engine === 'codex') fs.mkdirSync(path.dirname(file), { recursive: true });
          U.written.push(file);
          fs.writeFileSync(file, '', { mode: 0o600 });
        } finally { if (U.flow.umask !== undefined) process.umask(U.flow.umask); }
      }
      return readers.canStart(record);
    }, async () => { throw new Error('transcript state failed'); }),
    completionSeen: async ({ record, requestId }) => extAsync(U, 'transcript', async () => {
      materializeTranscripts(U);
      return readers.completionSeen(record, requestId);
    }, async mode => {
      if (mode === 'throw') throw new Error('transcript failed');
      materializeTranscripts(U);
      // 読み取れない。本物の読み取りがその値を返す。探索の失敗は、フォルダの権限で起こす（一覧を読めない: 000 / フォルダの中の情報を取得できない: 600）。
      const file = transcriptPath(U, record.conversationId);
      const codex = U.def.engine === 'codex';
      const guarded = mode === 'discoverList' ? (codex ? U.codexDir : path.join(U.configDir, 'projects')) : mode === 'discoverStat' ? (codex ? path.dirname(path.dirname(file)) : path.dirname(file)) : file;
      const exists = fs.existsSync(guarded);
      const original = exists ? fs.statSync(guarded).mode & 0o777 : 0;
      if (exists) fs.chmodSync(guarded, mode === 'discoverStat' ? 0o600 : 0o000);
      try { return readers.completionSeen(record, requestId); } finally { if (exists) fs.chmodSync(guarded, original); }
    }),
    // 配達は CLI へ書くだけ。預かった項目を消すのは、本体（pending.remove）。
    deliverText: async ({ text, shouldContinue }) => extAsync(U, 'deliver', async () => {
      if (!shouldContinue()) return 'not-sent';
      write(U, text, '預けた文の配達');
      return 'delivered';
    }, mode => { if (mode === 'throw') throw new Error('deliver failed'); return mode; }),
    // 静穏待ちも、この世界の偽の時計で進める。
    retryWait: async ms => { U.time += ms; },
    humanInput: { mark: () => U.humanRev, changedSince: (id, mark) => U.humanRev !== mark },
    sweepOrphans: () => {},
    // 実物の保存（createHandoffFiles）。呼び出しごとに通し番号を振り、失敗・終了を当てる。
    pending: {
      list: id => extSync(U, 'pendingList', () => U.pendingFiles.listPending(id), () => { throw new Error('pending list failed'); }, []),
      add: (id, text) => extSync(U, 'pendingAdd', () => U.pendingFiles.addPending(id, text, U.time), () => { throw new Error('pending add failed'); }, { ok: false, reason: 'failed' }),
      remove: (id, itemId) => extSync(U, 'pendingRemove', () => U.pendingFiles.removePending(id, itemId), () => { throw new Error('pending remove failed'); }, undefined),
      setState: (id, itemId, state) => extSync(U, 'pendingSetState', () => U.pendingFiles.setPendingState(id, itemId, state), () => { throw new Error('pending state failed'); }, false),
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
    const conv = isCandidate ? request.candidateSessionId || CODEX_CANDIDATE : request.conversationId || ORIGINAL; // Codex の候補は、起動前に会話 ID を決められない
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
      if (U.launchFails && isCandidate) throw Object.assign(new Error('launch failed'), { reason: 'restriction-unconfirmed' });
      await extAsync(U, 'start', async () => { addCli(U, isCandidate ? 'cand' : 'orig', request.token, conv); }, throwing('start failed'));
      if (!request.isCurrent()) return { termId: '1', conversationId: isCandidate && U.def.engine === 'codex' ? null : conv };
      return { termId: '1', conversationId: isCandidate && U.def.engine === 'codex' ? null : conv, cwd: '/work' };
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
      const cli = U.clis.get(ticket.token);
      return { token: ticket.token, termId: '1', engine: U.def.engine, definitionHash: ticket.definitionHash, conversationId: cli && !conversationVisible(U, cli) ? null : ticket.conv, cwd: '/work' };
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
      // Codex の会話 ID は、ランナーが結果ファイルへ反映したあと、生存の確認（alive）がランタイムへ伝える。
      if (U.def.engine === 'codex' && conversationVisible(U, cli)) U.rt.rememberConversation('one', record.token, cli.conv);
      let exited = false;
      try { await extAsync(U, 'procTable', async () => { exited = cliState(U, cli) === 'dead'; }, throwing('ps failed')); } catch (_) { return null; }
      return !exited;
    }, mode => { if (mode === 'throw') throw new Error('alive failed'); return null; }),
    now: () => U.time,
    notify: () => {},
    handoff,
  };
  return createResidentRuntime({ ...options, stopMarks: stopMarksFor(U) });
}
// 終了の指示を始めた印は、本体と同じ台帳（stops.json）に保存し、開き直したアプリが読む。書き込みも、記録の保存と同じく失敗・終了の注入の対象にする。
// 開き直したあとは、終了したアプリの台帳に書かせない。
function stopMarksFor(U) {
  const instance = (U.instances = (U.instances || 0) + 1);
  const ledger = createResidentPaneStop({ save: records => {
    if (instance !== U.instances) return;
    extSync(U, 'save', () => { U.stops = JSON.stringify(records); }, () => { throw new Error('disk full'); });
  } });
  if (U.stops) ledger.load(JSON.parse(U.stops));
  ledger.track('1', { isTmuxPane: true, paneId: '%1', pid: 100, holder: {} });
  return ledger;
}
const memState = U => U.rt.states()[0];
// 画面の共有の入れ物。最初に見た連番は基準にする（本体の連番 0 を見たところから始める）。
function freshDraft() { const store = View.createDraftStore(); store.absorbRejections(0); return store; }

// ---- 入力（本体の ipcMain.on('terminal:input') と同じ分岐）----
// 本体が預かった入力を、画面の欄へ移す（takeResidentHeldInput と同じ）。入りきらない入力は、欄の知らせになる。
function renderTake(U) {
  if (U.dead) return;
  const chunks = U.rt.handoff.takeHeld('one');
  for (const chunk of chunks) {
    const result = U.draft.addInput(chunk);
    if (result === 'too-long') U.noticeUnits.add(chunk);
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
    if (destination === 'overflow') { U.draft.absorbRejections(memState(U)?.heldInputRejections); if (U.draft.tooLong) { U.noticeUnits.add(text); U.rejectedLive = true; } else U.violate('I8', `上限を超えた入力「${text.slice(0, 12)}…」を預かれなかったのに、知らせが出ていない`); }
    else if (!destination) U.violate('I2', `打った文字「${text.slice(0, 12)}」を預けられない`);
    else if (destination === 'dock') renderTake(U);
  } else write(U, text, '人の入力');
}
function phoneSend(U) {
  const rt = U.rt;
  const text = `phone${U.phone.length}`;
  U.phone.push((async () => {
    let reserved = rt.handoff.reserveSend('1');
    if (!reserved) return 'refused'; // その番号のペインが無い
    if (!reserved.ok && reserved.settled) { const settled = await reserved.settled; if (settled === 'unconfirmed') return 'refused'; reserved = rt.handoff.reserveSend('1'); }
    if (!reserved?.ok) return 'refused';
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
const tick = async (U, ms = 2000) => { U.time += ms; materializeTranscripts(U); await U.rt.tick(); probeSync(U, 'tick のあと'); };
// 終了の待ち（gate）で止まる周期の確認。待たずに、止まっている間の操作を差し込む。
const tickBg = (U, ms = 2000) => { U.time += ms; materializeTranscripts(U); return U.rt.tick(); };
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
  // 入りきらない入力: 本体の上限（64 KiB）を超える入力・欄に入る入力・足すと収まらない入力（預からない）。
  longInput: { steps: async U => {
    await tick(U); await tick(U); await tick(U);
    type(U, 'x'.repeat(4001)); type(U, 'あ'.repeat(22_000)); type(U, 'a'.repeat(3000)); type(U, 'b'.repeat(2000)); type(U, 'あ'.repeat(21_000)); type(U, 'short');
    await tick(U); await tick(U);
  } },
  // 4,000 文字を超える 1 回の貼り付けは預からず知らせ、そのあとに打った短い文は欄に入る。
  longPasteThenShort: { steps: async U => {
    await tick(U); await tick(U); await tick(U);
    const holding = U.rt.handoff.isHolding('1');
    type(U, 'x'.repeat(4001)); type(U, 'short');
    if (holding && !U.dead && !U.draft.text.includes('short')) U.violate('I8', '4,000 文字を超える貼り付けのあとに打った短い文が、欄に入っていない');
    if (holding && !U.dead && !U.draft.hasNotice()) U.violate('I8', '預からなかった貼り付けの知らせが出ていない');
    await tick(U); await tick(U);
  } },
  // 「済んだら送る」で預けた文: 引き継ぎが済んだら 1 度だけ届け（再送しない）、取り消した文は届けない。
  pendingDelivery: { expect: 'confirmed', trackPending: true, steps: async U => {
    await tick(U); await tick(U); await tick(U);
    const add = text => { if (U.dead) return null; try { const result = U.rt.handoff.addPending('one', text); if (result.ok) return result.item; } catch (_) { /* 預けられなかった */ } return null; };
    const kept = add('p1'); const removed = add('p2'); const last = add('p3');
    for (const item of [kept, last]) if (item) U.typed.push(item.text);
    if (removed) { try { U.rt.handoff.removePending('one', removed.id); U.removedTexts.add('p2'); } catch (_) { /* 取り消せなかった文は、一覧に残る。届いてよい */ } }
    for (let i = 0; i < 8; i += 1) await tick(U);
  } },
  // Codex は候補の会話 ID が起動したあとで分かる（完了印が、会話 ID の反映より先に記録へ書かれる）。
  codexDelayed: { engine: 'codex', idDelay: 7000, ackDelay: 3000, expect: 'confirmed', steps: async U => { for (let i = 0; i < 9; i += 1) await tick(U); } },
  // グループ書き込みの権限のフォルダ（umask 002 の Linux の標準）は、グループの所属によらず信頼しない。記録を読めないため、要点の依頼を始める前に、引き継ぎを始めない。元の会話は、そのまま使える。
  groupWritable: { groupWritable: true, expect: 'not-started', steps: async U => { for (let i = 0; i < 8; i += 1) await tick(U); } },
  // 今の記録は開けても、アプリの umask が、グループの書き込みを許す値（002）なら、日付が変わって CLI が作る新しいフォルダを読めない。始めない。
  unsafeUmask: { umask: 0o002, expect: 'not-started', steps: async U => { for (let i = 0; i < 8; i += 1) await tick(U); } },
  // Codex で、元の日付のフォルダは 0755、umask 002 の環境では次の日付のフォルダが 0775 になる構成。同じく始めない。
  unsafeUmaskCodex: { engine: 'codex', umask: 0o002, expect: 'not-started', steps: async U => { for (let i = 0; i < 8; i += 1) await tick(U); } },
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
    materializeTranscripts(U);
    U.settleTicks = i + 1;
    if (!String(label).endsWith('再起動')) U.firstTicks = i + 1;
    try { await U.rt.tick(); } catch (error) { U.violate('I4', `${label}: 周期の確認が例外になった: ${error.message}`); }
    await flush();
    probeSync(U, `${label} 収束 ${i}`);
    if (process.env.FAULT_TRACE) console.log('TRACE', i, JSON.stringify({ h: memState(U)?.handoff, hold: U.rt.handoff.isHolding('1'), saved: savedRecord(U)?.handoff && { p: savedRecord(U).handoff.phase, c: !!savedRecord(U).handoff.candidateToken, r: !!savedRecord(U).handoff.rollback }, log: U.log.slice(-6) }));
    renderTake(U);
    const state = memState(U);
    if (!state) break;
    // 預けた文を追う流れでは、引き継ぎが済んだあとの配達（1 周期に 1 件）まで回す。
    const items = U.flow.trackPending && !U.dead ? U.pendingFiles.listPending('one') : [];
    const blockedBy = items.findIndex(item => item.state === 'unknown' || item.state === 'sending');
    const queued = items.some((item, index) => item.state === 'queued' && (blockedBy < 0 || index < blockedBy));
    if (!state.handoff && !U.rt.handoff.isHolding('1') && !queued && (state.status === 'stopped' || (state.status === 'running' && state.liveConfirmed === true))) break;
  }
}
function finalChecks(U, label, side) {
  const state = memState(U);
  const saved0 = savedRecord(U);
  if (U.deleted) return;
  if (!state) { U.violate('I4', `${label}: 常駐の状態が消えた`); return; }
  // I12: 保存された会話 ID は、元の会話か、確定した候補のどちらかだけ（起動の失敗が続いて止まったあとも、確定していない候補の ID を採用しない）。
  if (saved0 && saved0.conversationId !== ORIGINAL && saved0.conversationId !== U.lastConfirm) U.violate('I12', `${label}: 確定していない会話の ID を採用した（${saved0.conversationId}）`);
  // I15: 記録を信頼できる場所で読めない構成では、要点の依頼を始める前に、引き継ぎを始めない（元の CLI を止めない・要点を頼まない・失敗の案内を出さない）。
  if (U.flow.expect === 'not-started') {
    if (U.log.includes('request')) U.violate('I15', `${label}: 読めない構成なのに、要点の依頼を始めた`);
    if (saved0 && saved0.conversationId !== ORIGINAL) U.violate('I15', `${label}: 元の会話から離れた`);
    if (saved0?.handoffNotice) U.violate('I15', `${label}: 始めていないのに、失敗の案内を出した（${saved0.handoffNotice}）`);
  }
  // 起動の失敗が上限（3 回）に達した常駐は、自動の起動を止めて利用者の操作を待つ（既存の仕様）。収束は、止めた原因の CLI が居なくなったことを確かめたあとで求める。
  const stopped3 = state.status === 'error' && saved0?.failures >= 3;
  const cli0 = currentCli(U);
  const livePinned = stopped3 && !!cli0 && cliState(U, cli0) !== 'dead'; // 止めた原因の CLI（候補・終了中の旧 CLI）が、まだ動いている間は、入力の固定が残ってよい
  // I4: 失敗が収まれば、保留が終わり、入力の固定が残らない。
  if (U.cleanSettle && U.settleTicks > CLEAN_SETTLE_TICKS) U.violate('I4', `${label}: 失敗を当てていない再起動なのに、落ち着くまでに ${U.settleTicks} 周期かかった（上限 ${CLEAN_SETTLE_TICKS}）`);
  if (!livePinned && (U.rt.handoff.isHolding('1') || state.handoff)) U.violate('I4', `${label}: 収束しない（handoff=${JSON.stringify(state.handoff)} holding=${U.rt.handoff.isHolding('1')} status=${state.status}）`);
  if (stopped3) { U.finalSide = saved0?.conversationId; return; }
  const saved = savedRecord(U);
  // I13: 引き継ぎが済んで落ち着いたら、預けた文は、届くか、確認できない文として残る（届かないまま「待ち」で残らない）。
  if (U.flow.trackPending && !state.stopped && saved && !saved.stopped && state.status === 'running' && state.liveConfirmed === true) {
    const items = U.pendingFiles.listPending('one');
    const blockedBy = items.findIndex(item => item.state === 'unknown' || item.state === 'sending'); // 届いたか確認できない文があれば、あとの文は（順序を保つため）待つ
    const queued = items.filter((item, index) => item.state === 'queued' && (blockedBy < 0 || index < blockedBy));
    if (queued.length) U.violate('I13', `${label}: 預けた文が届かないまま残った（${queued.map(item => item.text).join(',')}）一覧 ${items.map(item => `${item.text}:${item.state}`).join(',')} 届いた ${U.writes.map(w => w.text).join(',')}`);
  }
  // I10: 落ち着いたあと、保存された会話の CLI が 1 つ生きている。
  if (!state.stopped && saved && !saved.stopped) {
    const cli = currentCli(U);
    if (!cli || cliState(U, cli) !== 'alive' || cli.conv !== saved.conversationId) U.violate('I10', `${label}: 保存された会話の CLI が生きていない（${describe(U, cli)} conv=${cli?.conv} 保存=${saved.conversationId}）`);
    if (!U.dead && state.status === 'running' && saved.conversationId !== (side ?? saved.conversationId)) U.violate('I3', `${label}: 再起動すると別の側の会話へ落ち着く（${side} → ${saved.conversationId}）`);
  }
  U.finalSide = saved?.conversationId;
}
// 打った文字・送った文・預けた文が消えていない。消えてよいのは、アプリの終了の時点で、まだ「済んだら送る」を押していない文が、
// 欄・本体が預かっている分・まとめている途中の貼り付けのどれかに実際に残っていたとき（lostAtExit）だけ。
function accountInputs(U, label) {
  if (U.deleted) return;
  // 本体が渡した拒否の連番を、画面と同じく取り込む。拒否された入力の知らせは、利用者が次の入力をするまで出続ける（この試験の利用者は欄を編集しない）。
  // 画面の状態の更新（band.update）と同じ順で、段階・帯の種類を共有の入れ物へ渡し、拒否の連番を取り込む。段階 2/2 から抜けたとき、知らせは setNotice が下ろす。
  if (!U.dead && memState(U)) {
    const shown = memState(U);
    const wasSwitching = U.draft.inSwitching;
    const nowSwitching = View.info(shown)?.phase === 'switching';
    U.draft.setNotice(View.bandModel(shown)?.kind || null, { switching: nowSwitching });
    U.draft.absorbRejections(shown.heldInputRejections);
    if (wasSwitching && !nowSwitching) { U.rejectedLive = false; if (U.draft.tooLong) U.violate('I8', `${label}: 段階 2/2 から抜けたのに、預からなかった入力の知らせが残っている`); } // 2/2 から実際に抜けた 1 回で、知らせが下りる。
  }
  if (U.rejectedLive && !U.dead && !U.draft.tooLong) U.violate('I8', `${label}: 預からなかった入力の知らせが、次の入力の前に消えた`);
  const leftover = memState(U) ? U.rt.handoff.takeHeld('one') : [];
  const pendingSet = new Set([...pendingTexts(U), ...(memState(U)?.pendingTexts || []).map(item => item.text)]);
  const written = new Set(U.writes.map(item => item.text));
  const draftText = U.draft.text;
  const delivered = new Map();
  for (const item of U.writes) if (item.source === '預けた文の配達') delivered.set(item.text, (delivered.get(item.text) || 0) + 1);
  for (const text of U.typed) {
    if (U.lostAtExit.has(text)) continue;
    if (written.has(text) || pendingSet.has(text) || leftover.includes(text) || draftText.includes(text) || U.noticeUnits.has(text)) continue;
    U.violate(text.length > 100 ? 'I8' : 'I2', `${label}: 「${text.slice(0, 12)}…」（${text.length} 文字）が消えた（欄にも知らせにも無い）`);
  }
  // I13: 預けた文は、1 度しか届けない。
  for (const [text, count] of delivered) if (count > 1) U.violate('I13', `${label}: 預けた文「${text}」を ${count} 回届けた（再送）`);
}
// アプリの終了。実行中の値・画面の下書きは失われる。保存された記録・起動票・預けた文・（lose でなければ）動いている CLI とペインだけが残る。
function crashAndRestart(U) {
  // 終了の時点で、まだ押していない文がどこかに残っていた分だけ、消えてよい文にする（それ以前に消えた文は、許さない）。
  const dead = U.dead;
  U.dead = false;
  renderTake(U);
  U.dead = dead;
  const written = new Set(U.writes.map(item => item.text));
  const pendingNow = new Set(pendingTexts(U));
  for (const text of U.typed) {
    if (written.has(text) || pendingNow.has(text) ) continue;
    if (U.draft.text.includes(text)) U.lostAtExit.add(text);
  }
  const cli = currentCli(U);
  if (cli?.kind === 'cand' && cliState(U, cli) === 'alive') U.candidateRetainedAtCrash = U.candidateAcked === true; // 完了印を書き終えた候補が動いたまま、アプリが終了した（まだ応答の無い候補は、仕様どおり元の会話へ戻してよい）。
  if (U.loseCli) { // CLI もペインも残らない（端末の保持役ごと終了した）。起動票・結果ファイルは残るが、対応するペインが無い。
    for (const value of U.clis.values()) { value.signaled = true; value.dieAt = U.time; }
    U.pane.owner = null;
    U.candidateRetainedAtCrash = false;
  }
  U.dead = false; U.onDeath = null; U.plan = U.plan.filter(f => f.after === true); U.draft = freshDraft(); U.rejectedLive = false; // 再起動のあとに当てる失敗（after）だけは残す
  U.gates = {}; U.openGate = null; U.screenOverride = null;
}
const timeBudget = 4000;
// 保存先・OS・CLI の状態を変える呼び出し。終了の注入は、この呼び出しの直前・直後だけでよい（読み取りだけの呼び出しの前後は、保存された状態が同じため、同じ再起動の結果になる）。
const MUTATING = new Set(['save', 'ticket', 'signal', 'start', 'stopPane', 'saveSummary', 'request', 'deliver']);
const AFTER_RESTART_FLOWS = new Set(['confirm', 'codexDelayed', 'pendingDelivery']);
const DOUBLE_FLOWS = new Set(['confirm', 'launchFails', 'edit', 'humanWhileTerminating', 'editWhileTerminating', 'editBeforeStop', 'codexDelayed', 'pendingDelivery']);
async function runCase(flowName, plan, { restartAfter = false } = {}) {
  const caseDir = path.join(ROOT, flowName); // 流れごとの置き場（件ごとには作らない）
  const U = createUniverse({ ...FLOWS[flowName], name: flowName }, caseDir);
  U.loseCli = plan.some(f => f.lose === true);
  const label = `${flowName} / ${plan.map(f => `${f.mode}${f.n}${f.kind ? `:${f.kind}` : ''}${f.variant !== undefined ? `#${f.variant}` : ''}${f.lose ? ':lose' : ''}`).join(' + ') || 'none'}`;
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
        await flush();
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
        if (U.loseCli) { for (const value of U.clis.values()) { value.signaled = true; value.dieAt = U.time; } U.pane.owner = null; } // 端末の保持役ごと終了した場合も、同じ側へ落ち着く
        U.rt = buildRuntime(U); installBoundary(U);
        await U.rt.reconcile({ agents: [U.def], error: '' });
        await settle(U, `${label} 再起動`);
        finalChecks(U, `${label} 再起動`, side);
      }
    })();
    const outcome = await Promise.race([body.then(() => 'done'), hang]);
    if (outcome === 'hang') U.violate('CRASH', '終わらない（待ちが外れない）');
  } catch (error) { U.violate('CRASH', error.stack); } finally {
    clearTimeout(timer);
    if (U.previousUmask !== undefined) process.umask(U.previousUmask);
    for (const file of U.written) fs.rmSync(file, { force: true });
    if (U.pendingTouched) fs.rmSync(path.join(U.dataDir, 'resident-agents'), { recursive: true, force: true });
  }
  return { label, violations: U.violations, log: U.log.slice(), n: U.n, ticks: U.firstTicks, finalConversation: savedRecord(U)?.conversationId, holding: U.rt?.handoff.isHolding('1'), notice: savedRecord(U)?.handoffNotice, delivered: U.writes.filter(item => item.source === '預けた文の配達').map(item => item.text) };
}

// ---- 全件の実行 ----
let ROOT = null;
const flowDirectories = new Set();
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
          // 終了の注入は、CLI とペインが残る場合と、どちらも残らない場合（lose）の両方。
          if (MUTATING.has(kind)) for (const lose of [false, true]) plans.push([{ mode: 'crashBefore', n, lose }], [{ mode: 'crashAfter', n, lose }]);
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
        // 再起動のあとの失敗: 保存した記録と残った CLI から起動し直した直後の呼び出し（会話の記録の探索・読み取り・預かった文の一覧など）に 1 回だけ失敗を当てる。
        if (AFTER_RESTART_FLOWS.has(flow)) {
          const kinds = ['save', 'ticket', 'signal', 'start'];
          for (const crash of base.log.map((value, index) => ({ kind: value, n: index + 1 })).filter(item => kinds.includes(item.kind))) {
            for (const mode of ['crashBefore', 'crashAfter']) {
              const crashFault = { mode, n: crash.n, lose: false };
              const second = await runCase(flow, [crashFault]);
              for (let m = crash.n + 1; m <= Math.min(second.n, crash.n + 8); m += 1) {
                const kind = second.log[m - 1];
                const variants = VARIANTS[kind] || ['throw'];
                for (let variant = 0; variant < variants.length; variant += 1) { const outcome = await run(flow, [crashFault, { mode: 'once', n: m, kind, variant, after: true }]); if (outcome) results.doubles += 1; }
              }
            }
          }
        }
        // 編集 × 保存の失敗 × 再起動: 編集を受けた流れでは、全部の保存を（そこから続けて）失敗させたうえで、終了させる。
        if (flow === 'edit' || flow === 'editWhileTerminating' || flow === 'editBeforeStop') base.log.forEach((kind, index) => { if (kind === 'save') firsts.push({ n: index + 1, kind, mode: 'fromKind' }); });
        for (const first of firsts) {
          const firstFault = { mode: first.mode || 'once', n: first.n, kind: first.kind, variant: 0 };
          const second = await runCase(flow, [firstFault]);
          for (let m = 1; m <= second.n; m += 1) {
            if (m === first.n || !MUTATING.has(second.log[m - 1])) continue;
            for (const mode of ['crashBefore', 'crashAfter']) { const outcome = await run(flow, [firstFault, { mode, n: m, lose: m % 2 === 0 }]); if (outcome) results.doubles += 1; }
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

// 実行時間の上限は、待ちが止まったり件数が膨らんだりしたことに気づくためのもの。速さを測るものではないので、
// 負荷の高い PC での並列実行（単独で約 40 秒、並列で約 85 秒）でも届かない値にする。
test('外部呼び出しの通し番号 × 失敗・終了: 流れの数・件数・実行時間（偽の時計。全テストの並列実行でも 180 秒以内）', { timeout: 240_000 }, async () => {
  await runAll();
  console.log(`# 通し番号の組み合わせテスト: 流れ ${results.flows}、${results.cases} 件（二重の失敗 ${results.doubles} 件）、${Math.round(results.ms)} ms`);
  assert.ok(process.env.FAULT_FILTER || process.env.FAULT_FLOWS || results.cases >= 1000, `件数 ${results.cases}`);
  assert.ok(results.ms < 180_000 || process.env.FAULT_FILTER || process.env.FAULT_FLOWS, `${results.ms} ms`);
});
test('再起動: 失敗を当てていない再起動で、新しい会話の返答が無ければ、数周期のうちに元の会話へ戻り、入力の固定が外れる（120 秒の期限を待たない。CLI とペインが残る場合も、残らない場合も）', async () => {
  ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-faults-'));
  try {
  for (const flow of ['noResponse', 'noAck']) {
    const base = await runCase(flow, []);
    const started = base.log.indexOf('start') + 1; // 候補の起動（その保存の直後も）で、アプリが終了する
    for (const n of [started, started + 1]) {
      for (const mode of ['crashAfter', 'crashBefore']) {
        for (const lose of [false, true]) {
          const outcome = await runCase(flow, [{ mode, n, lose }]);
          const name = `${flow} ${mode}${n} ${lose ? 'ペインも残らない' : 'ペインが残る'}`;
          assert.deepEqual(outcome.violations.map(v => v.message || String(v)), [], name);
          assert.ok(outcome.ticks <= CLEAN_SETTLE_TICKS, `${name}: ${outcome.ticks} 周期`);
          assert.equal(outcome.finalConversation, ORIGINAL, `${name}: 元の会話へ戻る`);
          assert.equal(outcome.holding, false, `${name}: 入力の固定が外れる`);
        }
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
test('通し番号 I12: 確定していない会話の ID を採用しない（起動の失敗が続いて止まったあとも）', () => expectNone('I12'));
test('通し番号 I15: 記録を信頼できる場所で読めない構成では、引き継ぎを始めない', () => expectNone('I15'));
test('通し番号 I13: 預けた文は 1 度しか届かず、取り消した文は届かない', () => expectNone('I13'));
test('A27・A32: 記録のフォルダがグループ書き込み・アプリの umask が 002 の構成（Claude Code・Codex）では、引き継ぎを始めず、元の会話がそのまま使える', async () => {
  ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-faults-'));
  try {
    for (const flow of ['groupWritable', 'unsafeUmask', 'unsafeUmaskCodex']) {
      const refused = await runCase(flow, []);
      assert.deepEqual(refused.violations.map(v => v.message || String(v)), [], flow);
      assert.equal(refused.finalConversation, ORIGINAL, `${flow}: 元の会話のまま`);
      assert.equal(refused.notice, undefined, `${flow}: 失敗の案内を出さない`);
      assert.equal(refused.log.includes('request'), false, `${flow}: 要点の依頼を始めない`);
      assert.equal(refused.log.includes('signal'), false, `${flow}: 元の CLI を止めない`);
      assert.equal(refused.holding, false, `${flow}: 入力の固定が入らない`);
    }
  } finally { fs.rmSync(ROOT, { recursive: true, force: true }); ROOT = null; }
});
