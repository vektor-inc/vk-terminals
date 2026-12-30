'use strict';
// 常駐エージェントの会話の引き継ぎ（#731）の段階の進め方。常駐ランタイムの周期の確認（tick）から 1 件ずつ呼ばれ、直列のキューの中で待たない。
//
// 状態の流れ（記録の handoff に保存する。元の会話の ID（record.conversationId）は、確定するまで一度も書き換えない）:
//   summarizing（段階 1/2）: 元の会話へ要点を頼み、会話の記録から受け取る。入力があれば取りやめる。
//   switching（段階 2/2）  : 要点を保存 → 旧 CLI を終了する直前に、候補（トークン・会話 ID）を保存して入力を止める（保存に失敗したら終了しない）
//                            → 新しい会話を起動 → 完了印が候補の会話の返答に出たら確定（confirm）。
//   rollback（switching の中の印）: 確定できなかった。元の会話を開き直して確かめるまで、入力を止めたまま保つ（finishRollback）。
// アプリの再起動をまたいだ段階 2/2 は、通常の起動より先に recover が候補の返答を確かめ、確定か元の会話への復旧を決める。
// 状態ごとの「保存・入力の行き先・フォーカス・各イベントの行き先」の表は docs/specification-resident-agents.md にある。変えるときは表・テストとそろえる。
// 取りやめた候補の起動票のトークンは record.discardedTokens に残し、候補の CLI が終了するまで、その会話の ID を元の会話の ID にしない（再起動をまたぐ）。
// 保存の順は、全ての遷移で「次の記録を組み立てる → 保存に成功する → 実行中の値と画面を変える」（commit）。保存に失敗した遷移は進まず、保留を続けて次の周期でやり直す。
const { randomUUID } = require('node:crypto');
const policy = require('./residentHandoffPolicy');
const { targetReason, inputField, normalizeDeliveryText } = require('./paneSend');

// 「いま届けてよいか」で返す、だめな理由。見回り（#733）・相談ルーム（#734）が、待ち行列を持たずに届ける・見送るを決めるための値。
const DELIVERY_REASONS = Object.freeze({
  'not-found': '指定した常駐エージェントは定義されていません。',
  stopped: '常駐エージェントは停止の指示を受けています。',
  error: '常駐エージェントで異常が起きています。',
  starting: '常駐エージェントは起動中です。',
  handoff: '常駐エージェントは会話を新しい会話へ引き継いでいます。',
  busy: '常駐エージェントは処理中、または文を送っている最中です。',
  waiting: '常駐エージェントは確認操作を待っています。',
  'input-not-empty': '常駐エージェントの入力欄に書きかけの文字があります。',
  unknown: '常駐エージェントの状態を確認できません。',
});
const deliveryResult = reason => (reason ? { ok: false, reason, message: DELIVERY_REASONS[reason] } : { ok: true, reason: null, message: '' });

// 「いま届けてよいか」の、画面の状態による判定。画面を取れない・入力欄に文字がある・処理中・構造的な確認待ち・外部指定の入力待ちなら、その理由。よければ reason は null。
// 文章だけの入力待ちは、入力欄が空などの安全条件を満たせば届ける。
// 配達と、定義・制限の版を反映する起動し直し（ランタイムの settle）で共用する。
// detail は、1 つの理由にまとまる複数の条件を、記録（residentDeliveryLog）で見分けるためのコード。
function screenDeliveryCheck(snapshot, checkedAt) {
  const verdict = (reason, detail) => ({ reason, detail });
  if (!snapshot) return verdict('unknown', 'screen-unavailable');
  if (snapshot.composing === true) return verdict('input-not-empty', 'composing');
  const reason = targetReason(snapshot, checkedAt);
  const field = inputField(snapshot);
  if (isProseWaiting(snapshot, reason, field)) {
    // paneActivity は待ちを先に返すため、隠れていた安全条件を全て検査する。
    if (snapshot.backgroundWorkRunning) return verdict('busy', 'background-work');
    if (snapshot.status === 'running' || snapshot.displayStatus === 'running') return verdict('busy', 'running');
    if (!Number.isFinite(checkedAt) || !Number.isFinite(snapshot.lastOutputTime)) return verdict('unknown', 'output-time');
    if (checkedAt - snapshot.lastOutputTime < 1000) return verdict('busy', 'recent-output');
    if (!['idle', 'waiting'].includes(snapshot.status)) return verdict('unknown', 'status');
    if (snapshot.bracketedPaste !== true) return verdict('unknown', 'bracketed-paste');
    return field.text === '' ? verdict(null) : verdict('input-not-empty', 'field-text');
  }
  if (!reason) return verdict(null);
  if (reason === 'target-waiting') {
    return verdict('waiting', snapshot.externalWaiting === true ? 'external' : snapshot.structuralWaiting !== false ? 'structural' : 'field-unreadable');
  }
  if (reason === 'target-busy') {
    return verdict('busy', snapshot.backgroundWorkRunning ? 'background-work' : snapshot.status === 'running' || snapshot.displayStatus === 'running' ? 'running' : 'recent-output');
  }
  if (reason === 'target-input-not-empty') return verdict('input-not-empty', 'field-text');
  return verdict('unknown', !['claude', 'codex'].includes(snapshot.engine) ? 'engine'
    : !Number.isFinite(snapshot.lastOutputTime) ? 'output-time'
      : !['idle', 'waiting'].includes(snapshot.status) ? 'status'
        : snapshot.bracketedPaste !== true ? 'bracketed-paste' : 'field-unreadable');
}

const HANDOFF_KEYS = Object.freeze(['handoff', 'discardedTokens', 'discardedGone', 'handoffRequestPending', 'handoffFailures', 'handoffRetryAt', 'handoffNotice', 'handoffHalted', 'handoffHaltedId', 'handoffGuardId', 'handoffSummaryId', 'handoffNoticeAt']);
// 測る間隔。statusline のファイルが無いとき、会話の記録の末尾を毎回読まないための間引き。
const MEASURE_INTERVAL_MS = 10_000;
// 止めた入力の預かりの上限（UTF-8 のバイト数。文字数では数えない: 日本語は 1 文字 3 バイト）。
const MAX_HELD_BYTES = 64 * 1024;
const byteLength = text => Buffer.byteLength(text, 'utf8');
// 貼り付けは、開始と終了の印（ブラケット付き貼り付け）の間を 1 回の入力として扱う。印の終わりが届かないまま、これだけ経ったら、そこまでを 1 回の入力として閉じる。

const isDiscardedToken = (record, token) => !!token && Array.isArray(record.discardedTokens) && record.discardedTokens.includes(token);
function addDiscardedToken(record, token) {
  if (!token) return;
  delete record.discardedGone;
  record.discardedTokens = [...(record.discardedTokens || []).filter(value => value !== token), token].slice(-4);
}

// 構造的な確認が無く、入力欄を読める場合だけ文章による待ちと区別する。
function isProseWaiting(snapshot, target, field) {
  return target === 'target-waiting' && snapshot.structuralWaiting === false
    && snapshot.externalWaiting !== true && !!field;
}

// 手動再確認専用。仕様書の表2〜11を順に評価し、待ち／拒否理由／解除（null）を返す。
function retryScreenDecision(snapshot, currentScreen, checkedAt) {
  if (!snapshot || !currentScreen) return { wait: 'unconfirmed' };
  if (snapshot.composing === true) return { reason: 'input-not-empty' };
  const target = targetReason(snapshot, checkedAt);
  const field = inputField(snapshot);
  const proseWaiting = snapshot.engine === 'claude' && isProseWaiting(snapshot, target, field);
  if (snapshot.externalWaiting === true || (target === 'target-waiting' && !proseWaiting)) return { reason: 'waiting' };
  if (snapshot.backgroundWorkRunning) return { reason: 'busy' };
  if (proseWaiting && field.text !== '') return { reason: 'input-not-empty' };
  if (snapshot.status === 'running' || snapshot.displayStatus === 'running') return { wait: 'busy' };
  if (Number.isFinite(snapshot.lastOutputTime) && checkedAt - snapshot.lastOutputTime < 1000) return { wait: 'unsettled' };
  if (field && field.text !== '') return { reason: 'input-not-empty' };
  if (!field || snapshot.bracketedPaste !== true || !Number.isFinite(checkedAt)
    || !Number.isFinite(snapshot.lastOutputTime) || !['idle', 'waiting'].includes(snapshot.status)
    || !['claude', 'codex'].includes(snapshot.engine)) return { reason: 'unconfirmed' };
  return { reason: null };
}

/**
 * @param {object} context
 * @param {object} context.deps 本体（main）が注入する外部との境界
 *   measure・canStart（任意。引き継ぎを始めてよいか）・requestSummary・readSummary・saveSummary・removeSummaries・completionSeen・deliverText・pending・humanInput・threshold
 * @param {() => number} context.now
 * @param {(termId: string) => Promise<object|null>} context.screen
 * @param {(termId: string, snapshot: object) => boolean} context.isScreenCurrent
 * @param {(entry: object) => void} context.publishSafe 保存と通知（失敗しても続ける）
 * @param {(entry: object) => void} context.saveStrict 保存だけ（失敗は例外。旧 CLI を終了する前の保存に使う）
 * @param {(entry: object, revision: number) => boolean} context.current
 * @param {Function} context.start ランタイムの start（戻り値 'ok' | 'failed' | 'cancelled' | undefined）
 * @param {number} context.maxFailures 起動の失敗の上限
 * @param {(agent: object) => string} [context.definitionHash] 定義の内容の識別値（復元した候補の起動票と、いまの定義を照合する）
 * @param {(entry: object, agent: object) => boolean} [context.runsDefinition] 起動した AI の定義の内容が、指定の定義と同じか（預かった文の配達を始める条件）
 */
function createHandoffSteps({ deps, now, screen, isScreenCurrent, publishSafe, saveStrict, current, start, maxFailures, definitionHash = null, deliveryAccess = null, turns, restartHold = () => null, mayHaveStarted = () => false, isRestarting = () => false, runsDefinition = () => true }) {
  const eligible = entry => !!entry.desired && !entry.record.stopped && !!entry.record.termId && entry.record.status === 'running'
    && entry.liveConfirmed === true && !entry.needsRestart && entry.record.failures < maxFailures && !entry.restorePending && !isRestarting(entry);
  const human = {
    mark: termId => { try { return deps.humanInput.mark(termId); } catch (_) { return null; } },
    changed: (termId, mark) => { try { return deps.humanInput.changedSince(termId, mark) === true; } catch (_) { return true; } },
  };

  // 入力先と「いま送れるか」を決めるのは、ここ（pinned・isHolding）だけ。根拠は、記録に保存した値（旧 CLI の終了を始めたか・破棄する候補が残っているか・元の会話へ戻す途中か）と、送信の予約。
  // 端末の入力・/api/send・ペイン間の送信・sendNow・預かった文の配達・書く欄とフォーカス（view）は、すべてこの結果を使う。表示上の異常（error・restoreError）やトークンの切り替えでは外れない。
  // 外れるのは、根拠の値が消えたとき（確定・巻き戻しの完了・候補の CLI の終了を確かめた＝confirmCliGone・ペインの解放）と、所有権を復元できていない間にペインのトークンが候補のものでないと確かめられたときだけ。
  // 所有権の復元が済んでいない間・照合できていない間は、候補かもしれないものとして固定する（出口は、周期ごとの再照合の成功・ペインを閉じること）。
  const pinTokens = record => new Set([...(Array.isArray(record.discardedTokens) ? record.discardedTokens : []), record.handoff?.candidateToken, record.handoff?.terminatingToken, record.handoff?.rollbackToken].filter(Boolean));
  // 破棄した候補の CLI が終了したと確かめたあと（discardedGone）も、その起動票は残る。トークンは覚えておき（会話の ID を採用しない）、入力の固定の根拠からは外す。
  const hasDiscarded = record => Array.isArray(record.discardedTokens) && record.discardedTokens.length > 0 && record.discardedGone !== true;
  const hasPinFacts = record => hasDiscarded(record) || (record.handoff?.phase === 'switching' && (!!record.handoff.candidateToken || record.handoff.rollback === true));
  const otherGeneration = entry => !!entry.restoreError && !!entry.restoreToken && !pinTokens(entry.record).has(entry.restoreToken);
  const pinnable = entry => !!entry.record.termId && !otherGeneration(entry);
  // 取りやめた候補（破棄すると決めた起動票）が、まだ除かれていないか。
  const discardedRunning = entry => pinnable(entry) && hasDiscarded(entry.record);
  const pinned = entry => pinnable(entry) && hasPinFacts(entry.record);

  // 送信の予約。取った処理だけが、自分の予約を解放できる（別の処理の予約を外さない）。取れなければ null。
  // 利用者の入力の改訂番号（打鍵・貼り付けのたびに進む）。取れなければ null（照合しない）。
  function readInputRevision(termId) {
    if (typeof deps.userInputRevision !== 'function') return null;
    try { const value = deps.userInputRevision(termId); return Number.isSafeInteger(value) ? value : null; } catch (_) { return null; }
  }

  // 画面を取る前に呼ぶ。返した関数は、CLI を終了する直前までに、画面に出ないまま変わりうる状態を確かめ直し、終了できない理由（無ければ null）を返す。
  function watchForStop(termId) {
    const imeMark = human.mark(termId);
    const inputMark = readInputRevision(termId);
    return () => {
      if (imeMark !== null && human.changed(termId, imeMark)) return { reason: 'input-not-empty', detail: 'composing' };
      if (inputMark !== null && readInputRevision(termId) !== inputMark) return { reason: 'input-not-empty', detail: 'user-input' };
      const held = restartHold(termId);
      return held ? { reason: held === 'external' ? 'waiting' : 'busy', detail: held } : null;
    };
  }

  function acquireSend(entry) {
    if (entry.sendLock) return null;
    const lock = {};
    entry.sendLock = lock;
    return { release: () => { if (entry.sendLock !== lock) return false; entry.sendLock = null; return true; } };
  }

  // 「いま届けてよいか」の、画面を見る前の判定（canDeliver と相談ルームの配達が共用する）。だめな理由を返す。よければ reason は null。
  function earlyDeliveryCheck(entry) {
    const record = entry.record;
    const verdict = (reason, detail) => ({ reason, detail });
    if (!entry.desired) return verdict('not-found');
    if (record.stopped) return verdict('stopped');
    if (record.status === 'error') return verdict('error');
    // restarting: 起動し直しを進めている間は、終了する CLI（やその後のシェル）へ書かない。
    const starting = !record.termId ? 'no-pane' : record.status !== 'running' ? 'not-running' : entry.liveConfirmed !== true ? 'live-unconfirmed'
      : entry.needsRestart ? 'restart-pending' : entry.restorePending ? 'restore-pending' : entry.restarting || isRestarting(entry) ? 'restarting' : null;
    if (starting) return verdict('starting', starting);
    if (record.handoff) return verdict('handoff', 'in-progress');
    if (entry.sendLock) return verdict('busy', 'send-lock');
    if (pinned(entry)) return verdict('handoff', 'pinned');
    return verdict(null);
  }
  const snapshotCheck = snapshot => screenDeliveryCheck(snapshot, now());

  // 利用者の入力を止めている間か。文を送っている間（予約を含む）と、pinned の間。
  // 段階 1/2・旧 CLI の終了の直前までは止めず、旧 CLI へそのまま届ける（取りやめのきっかけとして覚える）。
  const isHolding = entry => !!entry.sendLock || pinned(entry);

  // 要点のファイルを掃除する。いまの引き継ぎの要点と、確定した要点だけ残す。候補の CLI が居なくなってから呼ぶ。
  function cleanup(entry) {
    const record = entry.record;
    const keep = [record.handoff?.requestId, record.handoffSummaryId].filter(Boolean);
    try { deps.removeSummaries(record.id, keep); } catch (error) { console.warn('Resident handoff cleanup:', error.message); }
  }

  // 引き継ぎが無く、取りやめた候補の CLI も居ないときに、使われていない要点を片付ける（定義の編集で取りやめた依頼の要点も、ここで消える）。
  function cleanupIfIdle(entry) {
    if (!entry.record.handoff && !discardedRunning(entry)) cleanup(entry);
  }

  /**
   * 次の記録を組み立て、保存に成功してから、実行中の記録へ反映する。保存に失敗したら何も変えず false を返す（呼び出し側は、保留を続けて次の周期でやり直す）。
   * 定義が無くなった（削除を受けた）常駐は、保存先が無くなるため、保存せずに反映する。
   */
  function commit(entry, mutate) {
    const next = JSON.parse(JSON.stringify(entry.record));
    mutate(next);
    if (entry.desired && !entry.corrupt) {
      try { saveStrict(entry, next); } catch (error) {
        console.warn('Resident handoff state could not be saved:', error.message);
        return false;
      }
    }
    for (const key of Object.keys(entry.record)) if (!(key in next)) delete entry.record[key];
    Object.assign(entry.record, next);
    if (entry.desired && !entry.corrupt) entry.published = JSON.stringify(entry.record);
    return true;
  }
  // 保存に失敗した「引き継ぎを終える」「元の会話へ戻し始める」の判断を保持し、周期の先頭でやり直す。保存できるまで、通常の起動・確認へ進めない（入力先の固定も保つ）。
  function holdOutcome(entry, outcome) { entry.heldOutcome = { ...outcome, requestId: entry.record.handoff?.requestId }; }
  function retryHeldOutcome(entry) {
    const held = entry.heldOutcome;
    if (!held) return true;
    if (held.requestId !== entry.record.handoff?.requestId) { entry.heldOutcome = null; return true; } // 取りやめ・別の引き継ぎになった。古い判断は捨てる。
    entry.heldOutcome = null;
    return held.kind === 'rollback' ? beginRollback(entry) : end(entry, held.options);
  }
  /**
   * 固定の根拠だった CLI が居なくなったと確かめたあとの、破棄した候補のトークンの扱い。
   *   'clear': 破棄した候補はこのペインから外れた（元の会話を開き直した CLI の生存を確かめた）。トークンも消す。
   *   'gone' : ペインの持ち主が、終了した破棄済みの候補の起動票のままなら、トークンは残して入力の固定だけを外す（その候補の会話の ID を元の会話の ID にしない。ペインの解放か世代の交代まで残す）。
   */
  function releaseDiscarded(next, token, mode) {
    if (mode === 'gone' && isDiscardedToken(next, token) && next.termId) { next.discardedGone = true; return; }
    delete next.discardedTokens;
    delete next.discardedGone;
  }
  const clearOutcomeKeys = record => { delete record.handoffFailures; delete record.handoffRetryAt; delete record.handoffHalted; delete record.handoffHaltedId; };

  // 引き継ぎを終える。failed は連続の失敗として数え、次の自動のやり直しの時刻を決める。保存に失敗したら false（何も変えない）。
  // notice: 'done' / 'cancelled' / 'failed' は案内を替え、null は案内を消し、undefined は今の案内のまま。
  function end(entry, { notice, failed = false, backoff = false, discarded = null }) {
    const saved = commit(entry, next => {
      delete next.handoff;
      if (discarded) releaseDiscarded(next, entry.token, discarded);
      if (failed) {
        const failures = Math.min(policy.MAX_HANDOFF_FAILURES, (next.handoffFailures || 0) + 1);
        next.handoffFailures = failures;
        const retryAt = policy.nextRetryAt(failures, now());
        if (retryAt === null) delete next.handoffRetryAt; else next.handoffRetryAt = retryAt;
      }
      if (notice === null) delete next.handoffNotice; else if (notice) { next.handoffNotice = notice; next.handoffNoticeAt = now(); }
    });
    if (!saved) { holdOutcome(entry, { kind: 'end', options: { notice, failed, backoff, discarded } }); return false; }
    entry.heldOutcome = null;
    entry.handoffRun = null;
    entry.handoffCancel = null;
    if (backoff) entry.handoffBackoffUntil = now() + policy.VISIBLE_QUIET_MS;
    cleanup(entry);
    publishSafe(entry);
    return true;
  }

  // 依頼の貼り付けが、受理または除去と確かめられた。確認待ちを外す。保存に失敗したら、次の周期でやり直す（step）。
  function clearRequestPending(entry, requestId) {
    if (entry.record.handoffRequestPending?.requestId !== requestId) { if (entry.pendingToClear === requestId) entry.pendingToClear = null; return true; }
    const saved = commit(entry, next => { if (next.handoffRequestPending?.requestId === requestId) delete next.handoffRequestPending; });
    entry.pendingToClear = saved ? null : requestId;
    if (saved) publishSafe(entry);
    return saved;
  }

  // 候補の応答を確かめた。候補の会話を、この定義の会話にする（元の会話の ID を書き換えるのは、ここだけ）。保存に失敗したら確定しない（保留を続け、次の周期でやり直す）。
  function confirm(entry, handoff) {
    const saved = commit(entry, next => {
      next.conversationId = handoff.candidateId;
      const folder = deps.candidateFolder?.(entry.record, handoff.candidateToken); // 会話とフォルダは、組で書き換える。
      if (folder) next.cwd = folder;
      delete next.handoff;
      clearOutcomeKeys(next);
      next.handoffNotice = 'done';
      next.handoffNoticeAt = now();
      delete next.discardedTokens;
      delete next.discardedGone;
      next.handoffSummaryId = handoff.requestId;
      next.handoffGuardId = handoff.candidateId; // 引き継いだ直後から基準を超えていないか、この会話の最初の測定で確かめる（再起動をまたぐ）。
    });
    if (!saved) return false;
    entry.handoffRun = null;
    entry.handoffCancel = null;
    cleanup(entry);
    publishSafe(entry);
    return true;
  }

  // 新しい会話を使わず、元の会話へ戻す。元の会話を開き直して確かめるまで、記録に rollback を残して入力を止めたままにする。保存に失敗したら戻し始めない（保留を続け、次の周期でやり直す）。
  function beginRollback(entry) {
    const handoff = entry.record.handoff;
    if (!handoff) return true;
    const saved = commit(entry, next => {
      next.handoff = { ...next.handoff, phase: 'switching', rollback: true };
      addDiscardedToken(next, handoff.candidateToken); // 元の会話へ戻す間も、候補の会話の ID を元の会話の ID にしない。
    });
    if (!saved) { holdOutcome(entry, { kind: 'rollback' }); if (entry.record.termId) entry.needsRestart = true; return false; }
    entry.heldOutcome = null;
    entry.handoffRun = null;
    entry.handoffCancel = null;
    if (entry.record.termId) entry.needsRestart = true;
    publishSafe(entry);
    return true;
  }

  // 元の会話を開き直した CLI の生存を確かめた。ここで初めて、入力を止めるのをやめ、引き継ぎの失敗として数える。
  function finishRollback(entry) {
    if (!entry.record.handoff?.rollback) return false;
    return end(entry, { notice: 'failed', failed: true, discarded: 'clear' }); // 候補の CLI はこのペインから外れた。
  }

  // 元の会話へ戻す途中で定義のエンジンが変わった復旧は、生存確認の結果で確定させる前に取りやめる（引き継ぎの失敗に数えない）。
  // 切り替える前の会話の控えは、通常の切り替えの終了の直前の確認が残す。取りやめを保存できなければ false（次の周期でやり直す）。
  function abortOnEngineChange(entry) {
    if (!entry.record.handoff?.rollback || !entry.desired || entry.desired.engine === entry.record.engine) return true;
    entry.abortPending = true;
    return flushAbort(entry);
  }

  // 固定の根拠だった CLI（候補・終了中・戻している途中）が終了したと、生存確認で確かめた。固定を解く。保存に失敗したら固定を続け、次の周期でやり直す。
  function confirmCliGone(entry) {
    if (!abortOnEngineChange(entry)) return false;
    if (!hasPinFacts(entry.record)) return false;
    const handoff = entry.record.handoff;
    const wasHandoff = handoff?.phase === 'switching' && (!!handoff.candidateToken || handoff.rollback === true);
    if (wasHandoff) return end(entry, { notice: 'failed', failed: true, discarded: 'gone' });
    const saved = commit(entry, next => releaseDiscarded(next, entry.token, 'gone'));
    if (saved) publishSafe(entry);
    return saved;
  }

  // 生存確認が「生きている」だった CLI が、元の会話を開き直した起動票のものなら、復旧を終える（復元したペインも同じ判定）。
  function onLiveConfirmed(entry) {
    if (!abortOnEngineChange(entry)) return false;
    const handoff = entry.record.handoff;
    if (!handoff?.rollback || !handoff.rollbackToken || entry.token !== handoff.rollbackToken) return false;
    return finishRollback(entry);
  }

  async function begin(entry) {
    const record = entry.record;
    if (entry.sendLock || pinned(entry)) return false; // 文を送っている最中（スマートフォンの送信を含む）・取りやめた候補が残っている間は始めない。
    // 定義の変更の反映を待つ間は、始めない（起動し直しを先に済ませる）。
    if (typeof definitionHash === 'function' && record.definitionHash !== definitionHash(entry.desired)) return false;
    if (record.handoffRequestPending) return false; // 前回の依頼が入力欄に残っているか確認できていない。利用者が確かめるまで、自動では始めない。
    if ((record.handoffFailures || 0) >= policy.MAX_HANDOFF_FAILURES) return false;
    if (!record.handoffHalted) {
      if (record.handoffRetryAt && now() < record.handoffRetryAt) return false;
      if (entry.handoffBackoffUntil && now() < entry.handoffBackoffUntil) return false;
    }
    if (entry.handoffMeasuredAt && now() - entry.handoffMeasuredAt < MEASURE_INTERVAL_MS) return false;
    const revision = entry.revision;
    const conversationId = record.conversationId;
    entry.handoffMeasuredAt = now();
    let measured = null;
    try { measured = await deps.measure({ ...record }); } catch (error) { console.warn('Resident handoff measure:', error.message); }
    if (!measured || !current(entry, revision) || record.conversationId !== conversationId) return false;
    if (entry.sendLock || pinned(entry) || record.handoffRequestPending) return false; // 測っている間に、送信の予約・取りやめた候補・確認待ちができた。
    const reached = policy.reachesThreshold(measured.percent, deps.threshold());
    if (record.handoffHalted) {
      // 止めた理由は会話 ID にひも付ける。別の会話になった・基準を上げて下回った場合は、止めを解いて続ける。
      if (record.handoffHaltedId === conversationId && reached) return false;
      delete record.handoffHalted;
      delete record.handoffHaltedId;
      if (record.handoffNotice === 'halted') delete record.handoffNotice;
      publishSafe(entry);
    }
    if (record.handoffGuardId) {
      const guarded = record.handoffGuardId === conversationId;
      delete record.handoffGuardId;
      if (guarded && reached) { // 引き継いだ直後から基準を超えている（常に読み込む知識が大きいなど）。繰り返さずに止めて知らせる。
        record.handoffHalted = true;
        record.handoffHaltedId = conversationId;
        record.handoffNotice = 'halted';
        publishSafe(entry);
        return false;
      }
      publishSafe(entry);
    }
    if (!reached) return false;
    // 始めてよいかの判定（元の CLI を止める前・要点を依頼する前に、1 か所で行う）。始められない構成・一時的に読めない間は、何も出さず、元の会話をそのまま続ける（次の周期で見直す）。
    if (deps.canStart) {
      let allowed = false;
      try { allowed = (await deps.canStart({ ...record })) === true; } catch (error) { console.warn('Resident handoff start check:', error.message); }
      if (!current(entry, revision) || record.conversationId !== conversationId) return false;
      if (!allowed) return false;
    }
    const snapshot = await screen(record.termId);
    // 最後の await のあとで、予約・取りやめた候補・確認待ちを確かめ直す（待つ間に、スマートフォンの送信などが予約を取りうる）。確かめてから予約を取るまで、await しない。
    if (!current(entry, revision) || !policy.startGate(snapshot, now()).ok) return false;
    const lock = entry.sendLock || pinned(entry) || record.handoffRequestPending ? null : acquireSend(entry);
    if (!lock) return false;
    const requestId = randomUUID();
    // 依頼を貼り付ける前に、確認待ち（貼り付けの直前から、受理か除去を確かめるまで保つ。案内の表示とは別の値。閉じる・アプリの再起動で消えない）を保存する。保存できなければ貼り付けない。
    const saved = commit(entry, next => {
      next.handoff = { phase: 'summarizing', requestId, previousConversationId: next.conversationId, startedAt: now() };
      next.handoffRequestPending = { requestId, ...(entry.token ? { token: entry.token } : {}), at: now() };
      delete next.handoffNotice;
    });
    if (!saved) { lock.release(); return false; }
    entry.handoffRun = { requestId, launched: false };
    entry.handoffCancel = null;
    publishSafe(entry);
    let status = 'not-sent';
    let settleRequest = () => {};
    entry.requestSettled = new Promise(resolve => { settleRequest = resolve; }); // 貼り付けの後始末が済むのを待つ側（スマートフォンの送信）へ知らせる。
    entry.requestingSummary = true; // この間の打鍵は取りやめとして記録し、端末へは渡さず、書く欄に預かる。
    try {
      status = await deps.requestSummary({ record: { ...record }, requestId, text: policy.summaryRequestText(requestId), snapshot,
        isScreenCurrent: () => isScreenCurrent(record.termId, snapshot),
        shouldContinue: () => current(entry, revision) && record.handoff?.requestId === requestId && !entry.handoffCancel });
    } catch (error) { console.warn('Resident handoff request:', error.message); status = 'unconfirmed'; } finally { lock.release(); entry.requestingSummary = false; }
    try {
      // 受理された・取り除けたと確かめられたら、確認待ちを外す（保存できなければ、次の周期でやり直す）。確かめられなかったとき（unconfirmed）だけ残す。
      if (status === 'delivered' || status === 'not-sent') clearRequestPending(entry, requestId);
      if (record.handoff?.requestId !== requestId) { publishSafe(entry); return true; } // 依頼を入れている間に取りやめられた（編集・停止など）。
      // 取り除けたと確かめられなかった。確認待ちを残し（案内は、その値から出す）、確かめられるまで自動では始めない。
      if (status === 'unconfirmed') { end(entry, { notice: null }); return true; }
      if (status !== 'delivered') end(entry, { notice: entry.handoffCancel ? 'cancelled' : null, backoff: true }); // 届かなかった。要点は頼んでいないため、失敗には数えない。
      else publishSafe(entry);
      return true;
    } finally { entry.requestSettled = null; settleRequest(status); }
  }

  async function summarizing(entry, handoff) {
    const record = entry.record;
    if (!entry.handoffRun) return end(entry, { notice: null }); // アプリの終了をまたいだ段階 1/2 は破棄し、元の会話を続ける。
    const revision = entry.revision;
    const stillThis = () => current(entry, revision) && record.handoff?.requestId === handoff.requestId;
    if (entry.handoffCancel) return end(entry, { notice: 'cancelled', backoff: true });
    const mark = human.mark(record.termId); // 画面を取る前に控える。これ以降の変換の開始は、旧 CLI を終了する直前に照合する。
    const snapshot = await screen(record.termId);
    if (!stillThis()) return true;
    if (entry.handoffCancel || snapshot?.composing === true) return end(entry, { notice: 'cancelled', backoff: true });
    if (entry.sendLock) return true; // 文を送っている間（スマートフォンの送信など）は、旧 CLI を終了へ進めない。次の周期に回す。
    if (snapshot && targetReason(snapshot, now()) === 'target-waiting') return end(entry, { notice: null, backoff: true }); // 元の会話が確認を求めてきた。「入力待ち」の表示に任せる。
    // 期限は要点が見つかったかより前に判定する（画面の照合が外れ続けても、180 秒を過ぎたら元の CLI を止めず失敗の案内を出す）。
    if (now() - handoff.startedAt >= policy.SUMMARY_TIMEOUT_MS) return end(entry, { notice: 'failed', failed: true });
    let found;
    try { found = await deps.readSummary({ record: { ...record }, requestId: handoff.requestId, since: handoff.startedAt }); } catch (error) { found = { ok: false, reason: 'unreadable' }; }
    if (!stillThis()) return true;
    if (found.ok && !entry.sendLock && policy.canStopOriginal(snapshot, now())) {
      let file;
      try { file = deps.saveSummary(record.id, handoff.requestId, found.text); deps.removeRequest?.(record.id, handoff.requestId); } catch (error) {
        console.warn('Resident handoff summary:', error.message);
        return end(entry, { notice: 'failed', failed: true });
      }
      return switching(entry, handoff, snapshot, file, mark);
    }
    if (found.reason === 'too-large') return end(entry, { notice: 'failed', failed: true }); // 元の会話は止めていない。
    return true;
  }

  async function switching(entry, handoff, snapshot, file, mark) {
    const record = entry.record;
    const candidateId = record.engine === 'claude' ? randomUUID() : null; // Claude は候補の会話 ID を先に決め、保存できるようにする。Codex は起動後に分かる。
    record.handoff = { ...handoff, phase: 'switching' };
    // screenMismatch: 画面の照合が外れたと、照合が明示的に返した。入力・期限・保存の失敗とは区別して、やり直すのは画面の照合の不一致のときだけ。
    const run = { requestId: handoff.requestId, launched: false, file, candidateId, saveFailed: false, screenMismatch: false, timedOut: false,
      // 旧 CLI へ最初の終了シグナルを送る直前に、本体から同期で呼ばれる。保存に成功したときだけ終了してよい（true）。
      beforeStop: (token, candidateDefinitionHash) => {
        if (record.handoff?.requestId !== handoff.requestId || record.handoff.phase !== 'switching') return false;
        if (entry.handoffCancel || (mark !== null && human.changed(record.termId, mark))) { entry.handoffCancel = entry.handoffCancel || 'input'; return false; }
        if (now() - handoff.startedAt >= policy.SUMMARY_TIMEOUT_MS) { run.timedOut = true; return false; } // 終了の直前にも期限を確かめる。
        run.candidateToken = token;
        // 候補を保存できたときだけ終了へ進む（保存に失敗したら、旧 CLI を終了しない）。
        const saved = commit(entry, next => { next.handoff = { ...next.handoff, candidateToken: token, ...(candidateDefinitionHash ? { candidateDefinitionHash } : {}), ...(entry.token ? { terminatingToken: entry.token } : {}), ...(candidateId ? { candidateId } : {}) }; });
        if (!saved) { run.saveFailed = true; return false; }
        run.candidateSaved = true; // 終了の段階を書かない起動の失敗だけで使う。
        publishSafe(entry); // 終了へ進むことが確定した。ここで初めて、画面の欄を開いてフォーカスを移す（旧 CLI を終了するまで、端末の入力経路は変えない）。
        return true; // この時点から入力を止める（isHolding）。
      } };
    entry.handoffRun = run;
    publishSafe(entry);
    // 外部指定の入力待ち・裏の作業が始まったときも、画面の照合の不一致と同じく、要点の確認へ戻してやり直す。
    const screenCurrent = () => { const ok = isScreenCurrent(record.termId, snapshot) && !restartHold(record.termId); if (!ok) run.screenMismatch = true; return ok; };
    const status = await start(entry, true, screenCurrent, run);
    // 旧 CLI へ終了の指示を送ったか、終了させた。
    const stopSent = run.stage === 'unconfirmed' || run.stage === 'confirmed' || (run.stage === null && run.candidateSaved === true);
    if (record.handoff?.requestId !== handoff.requestId) {
      // 起動の途中で編集・停止が届いて取りやめられた。起動してしまった新しい会話は使わず、元の会話を開き直す（元の会話の ID は変えていない）。
      if (status === 'ok') { addDiscardedToken(record, entry.token); entry.needsRestart = true; publishSafe(entry); }
      else if (stopSent && !entry.needsRestart && entry.record.termId) {
        // 終了シグナルを送ったかもしれない（終了不明）。旧 CLI が終了中かもしれないため、入力は固定したまま、元の会話で開き直す。
        entry.needsRestart = true;
        publishSafe(entry);
      } else if (!entry.needsRestart && run.candidateToken && isDiscardedToken(record, run.candidateToken) && entry.token !== run.candidateToken) {
        // 終了へ進んだあとで取りやめられたが、旧 CLI は終了せず、候補も起動しなかった。破棄する候補はもう居ない。
        record.discardedTokens = record.discardedTokens.filter(value => value !== run.candidateToken);
        if (!record.discardedTokens.length) delete record.discardedTokens;
        publishSafe(entry);
      }
      return true;
    }
    if (status === 'exhausted') return end(entry, { notice: 'failed', failed: true }); // 元の起動の失敗で上限に達した。代わりは起動しない。
    if (status === 'ok') {
      run.launched = true;
      run.launchedAt = now();
      publishSafe(entry);
      return true;
    }
    // 新しい会話が起動しなかった。起動の失敗の回数には数えない。
    // 旧 CLI の終了を確かめた（そのあとの取りやめを含む）・終了の指示を送って確かめられていないときは、元の会話を開き直して確かめるまで戻し続ける（固定したまま）。
    if (run.action?.handoff === 'rollback' || (status === 'failed' && run.stage === null && (entry.needsRestart || run.candidateSaved))) {
      if (entry.record.termId) entry.needsRestart = true;
      return beginRollback(entry);
    }
    if (status === 'failed') return end(entry, { notice: 'failed', failed: true });
    if (run.saveFailed || run.timedOut) return end(entry, { notice: 'failed', failed: true }); // 状態を保存できなかった・期限を過ぎた。旧 CLI は終了していない。
    if (!entry.handoffCancel && !(mark !== null && human.changed(record.termId, mark))) {
      if (!run.screenMismatch) return end(entry, { notice: null, backoff: true }); // 画面の照合の不一致ではない理由で起動しなかった。繰り返さず、元の会話を続ける。
      // 入力ではなく、画面の取り直し（ペインの表示・サイズの変更など）で照合が外れた。元の会話は止めておらず、利用者も何もしていないため、
      // 取りやめの案内は出さず、要点の確認へ戻して、次の調停で画面を取り直してやり直す。要点の待ちの上限（startedAt から）は変えず、超えていれば次の確認で失敗にする。
      record.handoff = handoff;
      entry.handoffRun = { requestId: handoff.requestId, launched: false };
      publishSafe(entry);
      return true;
    }
    return end(entry, { notice: 'cancelled', backoff: true }); // 入力・変換で外れた。元の会話はそのまま。
  }

  // 候補の最初のターンの最終応答に、完了印があるか。
  //   'ack': 印がある / 'no-ack': 最初のターンが終わり、印が無い / 'reading': まだ読み途中（続きを次の周期で読む）
  //   'unanswered': 記録を探し終えて無い・記録の終わりまで読んでも最初のターンが終わっていない（今ある記録に応答は無い）
  //   'no-id': 候補の会話 ID がまだ分からない（Codex は起動したあとで分かる。記録を探せない）
  //   'unreadable': 記録を探せない・読めない（一時的かもしれない） / 'limit': 読み取りの上限まで読んでも最初のターンが終わらない。
  // 旧い形の値（true / false / null）も同じ意味に直す。例外は 'unreadable'。
  async function candidateResponded(entry, handoff) {
    const record = entry.record;
    if (!handoff.candidateId) return 'no-id';
    let value;
    try { value = await deps.completionSeen({ record: { ...record, conversationId: handoff.candidateId }, requestId: handoff.requestId }); } catch (error) {
      console.warn('Resident handoff confirm:', error.message);
      return 'unreadable';
    }
    if (value === true) return 'ack';
    if (value === false) return 'no-ack';
    if (value === 'pending') return 'reading'; // 旧い名前
    return ['ack', 'no-ack', 'reading', 'unanswered', 'limit'].includes(value) ? value : 'unreadable';
  }

  // 最初のターンが読み取りの上限まで読んでも終わらない。確かめられないため、黙って待たず、ここで元の会話へ戻す（帯に失敗を出す）。
  function candidateReadLimit(entry) {
    console.warn('Resident handoff: the first turn of the new conversation is longer than the read limit; returning to the original conversation');
    return beginRollback(entry);
  }

  // 画面を取る。復元した CLI の状態を取れなかった周期は、所有トークンと起動の世代を照合し直し、同じ CLI の状態の復元をやり直してから、もう一度取る。
  async function takeScreen(entry) {
    const termId = entry.record.termId;
    let snapshot = null;
    try { snapshot = await screen(termId); } catch (error) { console.warn('Resident handoff screen:', error.message); }
    if (snapshot || entry.restored !== true || typeof deps.reverify !== 'function') return snapshot;
    let same = false;
    try { same = await deps.reverify(entry) === true; } catch (error) { console.warn('Resident handoff reverify:', error.message); }
    if (!same) return null;
    try { snapshot = await screen(termId); } catch (error) { console.warn('Resident handoff screen:', error.message); }
    return snapshot;
  }

  // 確定してよい画面の状態か。'rollback': 新しい会話が確認を求めている。'wait': 画面が取れない・状態を判別できない（確定せず、期限内に取り直す）。'ok': 判別できた。
  function screenVerdict(snapshot) {
    if (!snapshot) return 'wait';
    // 出力の新しさ（直前 1 秒以内の出力は target-busy になる）で、状態不明を隠さない。時刻を無限遠にして、状態の判別だけを見る。
    const reason = targetReason(snapshot, Infinity);
    if (reason === 'target-waiting') return 'rollback';
    if (reason === 'target-state-unknown') return 'wait';
    return 'ok';
  }

  // 同じプロセスの段階 2/2: 確認待ちを先に判定し、そのあとで完了印を確かめる。状態を判別できない間は確定せず、期限（120 秒）内に取り直す。
  async function confirming(entry, handoff) {
    const record = entry.record;
    const run = entry.handoffRun;
    const revision = entry.revision;
    const stillThis = () => current(entry, revision) && record.handoff?.requestId === handoff.requestId && !record.handoff.rollback;
    if (!run || !run.launched || handoff.rollback) return true;
    const snapshot = await takeScreen(entry);
    if (!stillThis()) return true;
    const timedOut = now() - run.launchedAt >= policy.CONFIRM_TIMEOUT_MS;
    const verdict = screenVerdict(snapshot);
    if (verdict === 'rollback') return beginRollback(entry); // 新しい会話が確認を求めた。元の会話へ戻す。
    if (verdict === 'wait') return timedOut ? beginRollback(entry) : true;
    const seen = await candidateResponded(entry, record.handoff);
    if (!stillThis()) return true;
    if (seen === 'limit') return candidateReadLimit(entry);
    if (seen === 'ack') {
      // 確定の直前に、画面を同じ世代の最新の状態へ照合し直す（完了印を読む間に、確認待ちになっていないか）。古ければ取り直す。
      const fresh = await freshScreen(entry, snapshot);
      if (!stillThis()) return true;
      const freshVerdict = screenVerdict(fresh);
      if (freshVerdict === 'rollback') return beginRollback(entry);
      if (freshVerdict === 'wait') return timedOut ? beginRollback(entry) : true;
      return confirm(entry, record.handoff);
    }
    if (timedOut) return beginRollback(entry); // 新しい会話が要点を読んで返さない。
    return true;
  }

  // 画面が今も最新の状態ならそのまま、古ければ取り直して照合する。確かめられなければ null。
  async function freshScreen(entry, snapshot) {
    const termId = entry.record.termId;
    try { if (snapshot && isScreenCurrent(termId, snapshot)) return snapshot; } catch (_) { /* 取り直す */ }
    let next = null;
    try { next = await screen(termId); } catch (error) { console.warn('Resident handoff screen:', error.message); }
    try { return next && isScreenCurrent(termId, next) ? next : null; } catch (_) { return null; }
  }

  /**
   * アプリの再起動をまたいだ段階 2/2 の復旧。通常の起動（settle）より先に呼ぶ。
   * 候補の返答に完了印があれば確定し、なければ元の会話へ戻す。保存した元の ID・候補の ID・トークンだけを根拠にする。
   */
  async function recover(entry) {
    const record = entry.record;
    const handoff = record.handoff;
    if (!handoff || entry.handoffRun) return false;
    if (handoff.phase === 'summarizing') { end(entry, { notice: null }); return true; }
    // 元の会話へ戻す途中で定義のエンジンが変わった。復旧はやめ、通常の切り替えへ渡す。
    if (handoff.rollback && entry.desired.engine !== record.engine) return abortOnEngineChange(entry) ? true : 'wait';
    if (handoff.rollback) {
      // 元の会話を開き直す途中で終わった。開き直した CLI を復元したペインは、生存確認で復旧を終える。候補の CLI が残っているペインは、使わずに元の会話で起動し直す。
      if (record.termId && handoff.rollbackToken && entry.token === handoff.rollbackToken) return false;
      if (record.termId) entry.needsRestart = true; // 候補・終了中かもしれない旧 CLI のどちらのペインも、元の会話で開き直す（入力は固定のまま）。
      return false;
    }
    const revision = entry.revision;
    // 旧 CLI を終了する前に止まった（候補が無いか、旧 CLI へ指示を送っていない）。元の会話はそのまま。
    const unsent = !!entry.token && entry.token === handoff.terminatingToken && !mayHaveStarted(entry.token);
    if (!handoff.candidateToken || unsent) { end(entry, { notice: null }); return true; }
    const retained = !!record.termId && entry.token === handoff.candidateToken; // 候補の CLI が動いているペインを復元した。
    const stale = () => !entry.desired || entry.revision !== revision || record.handoff?.requestId !== handoff.requestId;
    // 候補を起動してから定義が編集されていたら（編集の取りやめを保存できないまま再起動した）、ペインの有無によらず、確定せず、取りやめを保存して元の会話へ戻す。
    if (typeof definitionHash === 'function' && handoff.candidateDefinitionHash && handoff.candidateDefinitionHash !== definitionHash(entry.desired)) {
      entry.abortPending = true;
      return flushAbort(entry) ? true : 'wait';
    }
    // 復元した候補の確認にも期限を設ける（再起動後に最初に見た時刻から、起動後の確認と同じ長さ）。画面や状態を取れないまま超えたら、元の会話へ戻す。
    if (entry.recoverSince?.requestId !== handoff.requestId) entry.recoverSince = { requestId: handoff.requestId, at: now() };
    const expired = now() - entry.recoverSince.at >= policy.CONFIRM_TIMEOUT_MS;
    // 確かめられない間（画面を取れない・状態を判別できない・記録の読み途中・一時的に読めない）は、確定も取りやめもせず、期限までは次の周期で取り直す。保存できなければ保留を続ける。
    const waitOrRollback = () => (expired ? (beginRollback(entry) ? true : 'wait') : 'wait');
    let snapshot = null;
    if (retained) {
      // 保持ペインがあれば、確認待ち（新しい会話が確認を求めている）を先に調べる。
      snapshot = await takeScreen(entry);
      if (stale()) return true;
      const verdict = screenVerdict(snapshot);
      if (verdict === 'rollback') return beginRollback(entry) ? true : 'wait';
      if (verdict === 'wait') {
        // 画面の状態を判別できなくても、新しい会話に応答が無いと確かめられたなら、確定できる材料は無い。元の会話へ戻す（戻す間も入力は固定のまま）。
        const early = await candidateResponded(entry, handoff);
        if (stale()) return true;
        if (early === 'unanswered' || early === 'no-ack') return beginRollback(entry) ? true : 'wait'; // 'no-id' は、ID が分かるまで期限内に待つ。
        return waitOrRollback();
      }
    }
    const seen = await candidateResponded(entry, handoff);
    if (stale()) return true;
    // 会話 ID がまだ分からない: 候補の CLI が動いているなら、ID が分かるまで（周期ごとの確認が取り直す）期限まで待ち、分かってから読んだ結果で決める。候補の CLI が居ないなら、ID は分からないため戻す。
    if (seen === 'no-id') return retained ? waitOrRollback() : (beginRollback(entry) ? true : 'wait');
    if (seen === 'limit') { candidateReadLimit(entry); return true; }
    if (seen === 'ack') {
      if (retained) {
        const fresh = await freshScreen(entry, snapshot); // 確定の直前に画面を照合し直す。
        if (stale()) return true;
        const verdict = screenVerdict(fresh);
        if (verdict === 'rollback') return beginRollback(entry) ? true : 'wait';
        if (verdict === 'wait') return waitOrRollback();
      }
      return confirm(entry, record.handoff) ? true : 'wait'; // 保存できなければ確定せず、次の周期でやり直す。
    }
    // アプリの再起動をまたいだ復旧では、応答が無い（unanswered）なら、仕様どおり待たずに元の会話へ戻す。読み途中・一時的に読めないときだけ期限まで読み直す。
    if (seen === 'reading' || seen === 'unreadable') return waitOrRollback();
    // 最初のターンが終わっても印が無い。候補の起動票がペインに付いている、またはペインが無い: 旧 CLI はもう居ない。元の会話を開き直す。
    // 別のトークンのペイン（終了中かもしれない旧 CLI）も、終了を確かめられないため、同じく元の会話で開き直す（入力は固定したまま）。
    return beginRollback(entry) ? true : 'wait';
  }

  // 引き継ぎが終わっている間に、預かった文を 1 件ずつ届ける。書きかけがある・変換中・処理中は届けない。
  // 送信の状態は項目ごとに保存する。受理を確認できなかった文は、確認が取れるまで自動で再送しない。
  // 一覧を読めて反映してから、読み込み済みにする（読めなかったときは、次に呼ばれたときに読み直す）。
  function loadPending(entry) {
    if (entry.pendingLoaded) return;
    try {
      // 前回、送っている最中に終わった文（sending）は、届いたか分からない。
      const items = deps.pending.list(entry.record.id).map(item => (item.state === 'sending' ? { ...item, state: 'unknown' } : item));
      entry.pendingItems = items;
      entry.pendingLoaded = true;
      for (const item of items) if (item.state === 'unknown') { try { deps.pending.setState(entry.record.id, item.id, 'unknown'); } catch (_) { /* 次の機会に書く */ } }
    } catch (error) { console.warn('Resident handoff pending:', error.message); }
  }
  function setItemState(entry, itemId, state) {
    entry.pendingItems = (entry.pendingItems || []).map(item => (item.id === itemId ? { ...item, state } : item));
    try { deps.pending.setState(entry.record.id, itemId, state); } catch (error) { console.warn('Resident handoff pending:', error.message); }
  }

  async function deliverPending(entry) {
    const record = entry.record;
    loadPending(entry);
    if (!entry.pendingItems?.length || entry.sendLock || pinned(entry)) return;
    if (entry.pendingItems.some(item => item.state === 'unknown')) return; // 届いたか確認できない文がある間は、あとの文も届けない（順序を保つ）。
    // 最後に保存した定義で起動した AI へ届ける。定義の反映が済むまでは、キューに残す。
    const definitionApplied = () => runsDefinition(entry, entry.desired);
    if (!definitionApplied()) return;
    const revision = entry.revision;
    const item = entry.pendingItems[0];
    const snapshot = await screen(record.termId);
    const stillQueued = () => current(entry, revision) && !record.handoff && !pinned(entry) && definitionApplied() && (entry.pendingItems || []).some(value => value.id === item.id && value.state !== 'unknown');
    if (!snapshot || !stillQueued() || entry.sendLock || !policy.canStopOriginal(snapshot, now())) return;
    try { deps.pending.setState(record.id, item.id, 'sending'); } catch (error) { console.warn('Resident handoff pending:', error.message); return; } // 状態を書けないときは送らない。
    entry.pendingItems = entry.pendingItems.map(value => (value.id === item.id ? { ...value, state: 'sending' } : value));
    const lock = acquireSend(entry); // 上の確認から、ここまで await しない。
    if (!lock) return;
    publishSafe(entry);
    let status = 'unconfirmed';
    const onSubmitted = turns.prepare(entry);
    try {
      status = await deps.deliverText({ record: { ...record }, text: item.text, snapshot, onSubmitted, shouldContinue: () => stillQueued() });
    } catch (error) { console.warn('Resident handoff delivery:', error.message); } finally { lock.release(); }
    if (status === 'delivered') {
      // 届いた。保存からの削除に失敗したときは、項目を画面と配達順に残す（届いたか確認できない文として、再送しない）。
      let removed = true;
      try { deps.pending.remove(record.id, item.id); } catch (error) { removed = false; console.warn('Resident handoff pending:', error.message); }
      if (removed) entry.pendingItems = (entry.pendingItems || []).filter(value => value.id !== item.id);
      else setItemState(entry, item.id, 'unknown');
    } else if (status === 'not-sent') setItemState(entry, item.id, 'queued');
    else setItemState(entry, item.id, 'unknown');
    publishSafe(entry);
  }

  // 編集・削除の取りやめ。次の記録（引き継ぎを外し、候補を discardedTokens へ移す）を保存してから、実行中の値を変える。
  function flushAbort(entry) {
    if (!entry.abortPending) return true;
    const record = entry.record;
    const handoff = record.handoff;
    const candidateToken = handoff?.phase === 'switching' ? handoff.candidateToken : null;
    const saved = commit(entry, next => {
      if (candidateToken) addDiscardedToken(next, candidateToken);
      if (candidateToken && handoff.terminatingToken && mayHaveStarted(handoff.terminatingToken)) addDiscardedToken(next, handoff.terminatingToken); // 終了を始めた旧 CLI（終了したか分からない）も、確かめるまで固定の根拠に残す。
      delete next.handoff;
      clearOutcomeKeys(next);
    });
    if (!saved) return false;
    entry.abortPending = false;
    if (record.termId && isDiscardedToken(record, entry.token)) entry.needsRestart = true; // 取りやめた候補・終了中の旧 CLI のペイン。使わず、元の会話で起動し直す。
    entry.handoffRun = null; entry.handoffCancel = null; entry.handoffBackoffUntil = 0;
    if (handoff && !handoff.candidateToken) cleanup(entry);
    publishSafe(entry);
    return true;
  }

  // 1 回の入力を預ける。上限は、預かっている全体のバイト数で数え、超える 1 回の入力は途中で切らず丸ごと預からない（画面の欄の近くで知らせる）。
  function storeInput(entry, text) {
    const held = entry.heldInput || [];
    const total = held.reduce((sum, chunk) => sum + byteLength(chunk), 0);
    if (total + byteLength(text) > MAX_HELD_BYTES) {
      entry.heldRejections = (entry.heldRejections || 0) + 1; // 預からなかった出来事の連番。表示するか・いつ消すかは、画面の共有の入れ物だけが決める。
      publishSafe(entry);
      return 'overflow';
    }
    entry.heldInput = [...held, text];
    publishSafe(entry);
    return 'dock';
  }

  return {
    watchForStop,
    HANDOFF_KEYS,
    /** 引き継ぎ・文の送信の間か。入力の入口がこれを見て入力を止める。 */
    isHolding,
    /** 入力先を候補・終了中・戻している途中の CLI に固定しているか（画面の欄とフォーカスも、この結果を使う）。 */
    isPinned: pinned,
    isDiscarded: (entry, token) => isDiscardedToken(entry.record, token),
    /** 復元したペインの持ち主が、破棄した候補・終了中の旧 CLI のどれでもない（あとの世代に置き換わっている）なら、それらの CLI はもう居ない。固定の根拠を外す。 */
    releaseStaleDiscarded(entry) {
      const record = entry.record;
      if (record.handoff || !Array.isArray(record.discardedTokens) || !record.discardedTokens.length || !entry.token || isDiscardedToken(record, entry.token)) return;
      delete record.discardedTokens;
      delete record.discardedGone;
    },
    cleanup,
    cleanupIfIdle,
    recover,
    finishRollback,
    onLiveConfirmed,
    confirmCliGone,
    /**
     * 取りやめの要求（編集・削除）を保存できていないとき、保存をやり直す。保存できるまで、引き継ぎの確認・起動し直しへ進まない。
     * @returns {boolean} 保存できた（または要求が無い）なら true
     */
    flushAbort,
    /** 編集・削除の取りやめと、保存できなかった「終える・戻し始める」判断を、保存し直す。保存できるまで false（通常の起動へ進めない）。 */
    flushPending: entry => flushAbort(entry) && retryHeldOutcome(entry),
    /** 周期の確認から呼ぶ。true なら、この回は引き継ぎが進めたので、通常の調停へ進まない。 */
    async step(entry) {
      if (entry.abortPending && !flushAbort(entry)) return true; // 編集・削除の取りやめを保存できるまで、確認も起動し直しも進めない。
      if (!retryHeldOutcome(entry)) return true; // 保存できなかった「終える・戻し始める」判断を、保存できるまでやり直す。通常の起動へは進めない。
      if (entry.pendingToClear) clearRequestPending(entry, entry.pendingToClear);
      if (!eligible(entry)) return false;
      const pending = entry.record.handoffRequestPending;
      if (pending && (!entry.record.termId || (pending.token && entry.token && pending.token !== entry.token))) {
        delete entry.record.handoffRequestPending; // CLI が起動し直された。入力欄は新しくなっているため、確認待ちは外す。
        publishSafe(entry);
      }
      const handoff = entry.record.handoff;
      if (handoff?.phase === 'summarizing') { await summarizing(entry, handoff); return true; }
      if (handoff?.phase === 'switching') { if (!entry.handoffRun) return false; await confirming(entry, handoff); return true; }
      await deliverPending(entry);
      return begin(entry);
    },
    /**
     * 生存確認が「終了」だったとき。段階 1/2 の元の会話が終わったなら引き継ぎを捨て、通常の失敗の流れへ進む（false）。
     * 段階 2/2 の新しい会話が終わったなら、起動の失敗に数えず元の会話へ戻して true を返す。元の会話を開き直す途中で終わったなら通常の失敗（false）。
     */
    onLiveFailed(entry) {
      if (!abortOnEngineChange(entry)) return 'deferred';
      const handoff = entry.record.handoff;
      if (!handoff) return false;
      if (handoff.phase === 'summarizing') { end(entry, { notice: null }); return false; }
      if (handoff.rollback) return false;
      return beginRollback(entry) ? true : 'deferred'; // 保存できなければ、起動し直さず保留を続け、次の周期でやり直す。
    },
    /**
     * 定義の編集・削除の受け付けで呼ぶ（同期）。引き継ぎを取りやめ、元の会話を保つ。失敗の回数・止めた印も戻す。
     * 取りやめた記録を保存してから、実行中の値を変える。保存できなければ、実行中の引き継ぎはそのまま（入力先の固定も保つ）、次の周期でやり直す（flushAbort）。
     * 候補の起動票のトークンは discardedTokens に残し、その CLI が終了するまで、会話の ID を元の会話の ID にしない。
     * 旧 CLI の終了の前の取りやめなら、使わない要点を直ちに消す。候補を起動したあとの要点は、その CLI の終了のあと（cleanupIfIdle）に消す。
     */
    abortForChange(entry) {
      entry.abortPending = true;
      return flushAbort(entry);
    },
    /**
     * 停止・再開の要求を保存する候補（複製した記録）へ適用する。引き継ぎをやめ、元の会話を保つ。外す候補の起動票のトークンも、同じ保存で残す（アプリを閉じても保たれる）。
     * 実行中の値（entry）は変えない。保存に成功してから commitAbort で戻す（保存に失敗したら、引き継ぎの確認と期限はそのまま続く）。
     */
    abortForStop(entry, candidate, { resume }) {
      const handoff = candidate.handoff;
      if (handoff?.phase === 'switching' && handoff.candidateToken) {
        addDiscardedToken(candidate, handoff.candidateToken);
        if (handoff.terminatingToken && mayHaveStarted(handoff.terminatingToken)) addDiscardedToken(candidate, handoff.terminatingToken);
      }
      delete candidate.handoff;
      if (resume) { delete candidate.handoffFailures; delete candidate.handoffRetryAt; delete candidate.handoffHalted; delete candidate.handoffHaltedId; }
    },
    /** 停止・再開の要求の保存に成功したあとで、実行中の引き継ぎの値を戻す。 */
    commitAbort(entry) {
      entry.handoffRun = null;
      entry.handoffCancel = null;
      entry.abortPending = false; // 停止・再開の保存が、編集・削除の取りやめも含めて、引き継ぎを外した。
    },
    /** 端末への入力の入口から呼ぶ（同期）。取りやめるきっかけを覚え、次に文を送ったら案内を消す。 */
    noteUserInput(entry, data, { paste = false } = {}) {
      const record = entry.record;
      const handoff = record.handoff;
      const cancellable = handoff?.phase === 'summarizing' || (handoff?.phase === 'switching' && !handoff.candidateToken && !handoff.rollback);
      if (cancellable && (paste || policy.cancelsSummarizing(data))) entry.handoffCancel = 'input';
      if (['done', 'cancelled'].includes(record.handoffNotice) && typeof data === 'string' && /[\r\n]/.test(data)) {
        delete record.handoffNotice;
        publishSafe(entry);
      }
    },
    /** 変換（IME）の開始・終了の通知。開始は、旧 CLI を終了する前の段階を取りやめる。 */
    noteComposition(entry, composing) {
      const handoff = entry.record.handoff;
      const cancellable = handoff?.phase === 'summarizing' || (handoff?.phase === 'switching' && !handoff.candidateToken && !handoff.rollback);
      if (composing === true && cancellable) entry.handoffCancel = 'input';
    },
    /**
     * 止めている間に届いた入力を、定義にひも付けて預かる（画面の有無によらず残る）。
     * 要点の依頼・相談ルームの配達の間の打鍵も、端末へは渡さず、同じように書く欄へ預ける。
     * @returns {'dock'|'overflow'|null} 書く欄へ預けたか・上限を超えて預かれなかったか（知らせを出す）
     */
    holdInput(entry, data, options = {}) {
      if (typeof data !== 'string' || !data) return null;
      // 端末への貼り付け（画面が貼り付けイベントの出所で識別したもの）は、ブラケット付き貼り付けモードの有無によらず、同じ印で囲んで預ける（書く欄で改行を保つ）。
      if (options.paste === true && !data.startsWith('\x1b[200~')) return storeInput(entry, `\x1b[200~${data}\x1b[201~`);
      // 画面から本体へは、1 回の貼り付け（xterm の onData 1 回）が 1 通の入力（terminal:input）で届く。その 1 通を 1 回の入力として扱う。
      return storeInput(entry, data);
    },
    /** 預かった入力を取り出す（取り出すと空になる）。 */
    takeHeld(entry) {
      const held = entry.heldInput || [];
      entry.heldInput = [];
      if (held.length) publishSafe(entry);
      return held;
    },
    /**
     * スマートフォンの送信（/api/send）の予約。本文と Enter を 1 つの送信として扱い、終わる（release）まで、引き継ぎの開始・デスクトップの送信・預かった文の配達を始めさせない。
     * 依頼の貼り付け中（段階 1/2）は、拒否する前に取りやめを記録し、貼り付けの後始末が済んだ結果（settled）を待たせる。呼び出し側は、結果が unconfirmed なら元の CLI へ渡さず、それ以外なら予約を取り直す。
     * 予約を解放できるのは、取った処理だけ（release は 1 回だけ有効で、別の処理の予約を外さない）。
     * @returns {{ok: true, release: () => void}|{ok: false, reason: string, settled?: Promise<string>}}
     */
    reserveSend(entry) {
      if (entry.requestingSummary === true) {
        if (entry.record.handoff?.phase === 'summarizing') entry.handoffCancel = entry.handoffCancel || 'input';
        return { ok: false, reason: 'requesting-summary', settled: entry.requestSettled || Promise.resolve('not-sent') };
      }
      // 起動し直しの間の理由は、送信の予約や残った固定より先に返す。引き継ぎ中の理由は変えない。
      if (isRestarting(entry) && !entry.record.handoff) return { ok: false, reason: 'restarting' };
      if (isHolding(entry)) return { ok: false, reason: 'holding' };
      const lock = acquireSend(entry);
      if (!lock) return { ok: false, reason: 'holding' };
      return { ok: true, release: () => { if (lock.release()) publishSafe(entry); } };
    },
    /**
     * いま文を届けてよいか（見回り・相談ルーム向けの入口。待ち行列は作らず、見た時点の答えだけを返す）。
     * @returns {Promise<{ok: boolean, reason: string|null, message: string}>}
     */
    async canDeliver(entry, { onDetail = () => {} } = {}) {
      const answer = ({ reason, detail }) => { if (detail) onDetail(detail); return deliveryResult(reason); };
      const early = earlyDeliveryCheck(entry);
      if (early.reason) return answer(early);
      const record = entry.record;
      const revision = entry.revision;
      let snapshot = null;
      try { snapshot = await screen(record.termId); } catch (error) { console.warn('Resident delivery check:', error.message); }
      if (!current(entry, revision) || entry.record.handoff || entry.sendLock || pinned(entry)) {
        return answer(entry.record.handoff || pinned(entry) ? { reason: 'handoff', detail: 'started-during-check' }
          : entry.sendLock ? { reason: 'busy', detail: 'send-lock' } : { reason: 'unknown', detail: 'changed-during-check' });
      }
      return answer(snapshotCheck(snapshot));
    },
    /**
     * 相談ルーム（#734）の新着を、待機中の常駐のペインへ届ける。canDeliver と同じ条件を、送信の予約を取ったうえで確かめ直し、満たすときだけ、引き継ぎの預かった文と同じ貼り付けの経路で送る。
     * 処理中・構造的な確認待ち・外部指定の入力待ち・書きかけ・変換中・引き継ぎ中・別の送信の最中には、何も書かない（sendNow と違い、処理中でも送らない）。
     * 文章だけの入力待ちは、入力欄が空などの安全条件を満たせば届ける。
     * 届いたか確認できないとき（unconfirmed）は、呼び出し側が自動で送り直さない。書き込む前に断ったとき（not-sent）は、理由を返す。
     * @param {object} entry 常駐の entry
     * @param {string} text 届ける文
     * @param {() => boolean} shouldContinue 本文を書く直前と Enter の直前に確かめる、続けてよいか（スレッドの停止など、呼び出し側の事情）
     * @param {number} [maxChars] 内部で組み立てた配達文の文字数上限（最大 2 Mi 文字）
     * @param {() => void} [onSubmitted] Enter を書いたとき
     * @param {(detail: string, logReason?: string) => void} [onDetail] 見送った条件の内部コード（記録用。結果には載せない）。貼り付けの中止では、中止を決めた時点の記録用の理由も渡す
     * @returns {Promise<{status: 'delivered'|'not-sent'|'unconfirmed', reason?: string}>}
     */
    async deliverRoomText(entry, text, shouldContinue = () => true, maxChars = 4000, onSubmitted = () => {}, onDetail = () => {}) {
      const refused = (reason, detail) => { if (detail) onDetail(detail); return { status: 'not-sent', reason }; };
      // 見守りは複数ペインの末尾20行をまとめるため、内部の呼び出し元が上限を指定する。
      const checked = normalizeDeliveryText(text, Number.isSafeInteger(maxChars) ? Math.min(maxChars, 2 * 1024 * 1024) : 4000);
      if (!checked.ok) return { status: 'not-sent', reason: 'invalid' };
      const early = earlyDeliveryCheck(entry);
      if (early.reason) return refused(early.reason, early.detail);
      // 認可の番号と、配達ログ用の分類を、まとめて読む。
      const readAccess = () => (deliveryAccess ? deliveryAccess(entry) : { epoch: null, definitionChanged: true });
      // 配達ログの詳細。定義の内容が変わっていないのに許可だけが外れた場合は、access-changed にする（呼び出し側へ返す reason は変えない）。
      const accessDetail = (detail, accessState) => (accessState.definitionChanged ? detail : 'access-changed');
      // 配達の開始時に、宛先の定義・所有トークン・CLI の世代・停止の改訂を固定する（ペイン間の送信と同じ、入口の認可の改訂番号）。貼り付けと Enter の直前にも照合する。
      const started = readAccess();
      if (deliveryAccess && started.epoch === null) return refused('definition-changed', accessDetail('access-denied', started));
      const revision = entry.revision;
      const termId = entry.record.termId;
      const stopMark = entry.record.stopCount || 0; // 最初の画面確認より前に控える。配達の間に停止と再開が済んでも、停止があったことを理由として返す。
      const inputMark = readInputRevision(termId);
      // 配達を続けられない理由。definition-changed のときは、その判断に使った読み取り（accessState）も返す。
      const staleCheck = () => {
        if (!entry.desired) return { reason: 'not-found' };
        if (entry.record.stopped || (entry.record.stopCount || 0) !== stopMark) return { reason: 'stopped' };
        const replaced = !current(entry, revision);
        const accessState = readAccess();
        return replaced || accessState.epoch !== started.epoch ? { reason: 'definition-changed', accessState } : null;
      };
      const inputChanged = () => inputMark !== null && readInputRevision(termId) !== inputMark;
      const lock = acquireSend(entry); // 検査から受理の確認まで、二重の送信・引き継ぎの開始・定義の反映による起動し直しを止め、打鍵は端末へ渡さず書く欄に預かる。
      if (!lock) return refused('busy', 'send-lock');
      let status = 'unconfirmed';
      let result = { status };
      try {
        let snapshot = null;
        try { snapshot = await screen(termId); } catch (error) { console.warn('Resident room delivery check:', error.message); }
        const stale = staleCheck();
        if (stale) result = refused(stale.reason, stale.accessState ? accessDetail('revision-changed', stale.accessState) : undefined);
        else if (entry.record.handoff || pinned(entry)) result = refused('handoff', 'started-during-check');
        else if (inputChanged()) result = refused('input-not-empty', 'user-input'); // 画面を確かめている間に、利用者が打鍵・貼り付けを始めた。
        else {
          const check = snapshotCheck(snapshot);
          if (check.reason) result = refused(check.reason, check.detail);
          else {
            const submitted = turns.prepare(entry);
            // 中止の後片付けを待つ間に状況が変わるため、配達ログの理由は、最初に続けないと判断した時点で控える。
            let abortLog = null;
            const abortCause = () => {
              const stale = staleCheck();
              if (stale?.accessState) {
                const detail = accessDetail('paste-aborted', stale.accessState);
                return { reason: detail === 'access-changed' ? 'unknown' : stale.reason, detail };
              }
              const reason = stale?.reason || (entry.record.handoff || pinned(entry) ? 'handoff' : inputChanged() ? 'input-not-empty' : shouldContinue() !== true ? 'not-sent' : null);
              return reason && { reason, detail: 'paste-aborted' };
            };
            status = await deps.deliverText({ record: { ...entry.record }, text: checked.text, snapshot, onSubmitted: () => { submitted(); onSubmitted(); },
              shouldContinue: () => { const cause = abortCause(); abortLog = abortLog || cause; return !cause; } });
            // 書き込み前に中止したときは、中止の理由も返す（呼び出し側が、停止などをまたいだ分を届けない記録にできる）。
            // 続けない判断をせずに断られた（貼り付けた文を照合できないなど）ときは、後片付け中の変化を理由にしない。
            if (status === 'not-sent') onDetail(abortLog?.detail || 'paste-aborted', abortLog?.reason || 'not-sent');
            const after = status === 'not-sent' ? staleCheck() : null;
            result = status === 'not-sent' ? { status, ...(after ? { reason: after.reason } : entry.record.handoff || pinned(entry) ? { reason: 'handoff' } : inputChanged() ? { reason: 'input-not-empty' } : {}) } : { status };
          }
        }
      } catch (error) {
        console.warn('Resident room delivery:', error.message);
        result = { status: 'unconfirmed' };
      } finally {
        lock.release();
        publishSafe(entry);
      }
      return result;
    },
    /** 利用者が引き継ぎ中に預ける文。段階 2/2 のときだけ預かる。 */
    addPending(entry, text) {
      if (entry.record.handoff?.phase !== 'switching' && !pinned(entry) && !isRestarting(entry)) return { ok: false, reason: 'not-switching' };
      loadPending(entry);
      const result = deps.pending.add(entry.record.id, text);
      if (result.ok) { entry.pendingItems = [...(entry.pendingItems || []), result.item]; publishSafe(entry); }
      return result;
    },
    removePending(entry, itemId) {
      loadPending(entry);
      deps.pending.remove(entry.record.id, itemId);
      entry.pendingItems = (entry.pendingItems || []).filter(item => item.id !== itemId);
      publishSafe(entry);
    },
    /**
     * 引き継ぎが終わっているときの「送る」。本体が入力欄の状態を確かめ、貼り付けと Enter の受理を確認できたときだけ ok を返す。
     * @returns {Promise<{ok: boolean, reason?: string}>}
     */
    async sendNow(entry, text) {
      const record = entry.record;
      const checked = normalizeDeliveryText(text);
      if (!checked.ok) return { ok: false, reason: 'invalid' };
      if (!entry.desired || record.stopped || !record.termId || record.status !== 'running' || entry.liveConfirmed !== true || entry.needsRestart || isRestarting(entry)) return { ok: false, reason: 'unavailable' };
      if (record.handoff || pinned(entry)) return { ok: false, reason: 'handoff' };
      if (entry.sendLock) return { ok: false, reason: 'busy-sending' };
      const revision = entry.revision;
      const lock = acquireSend(entry); // 検査から受理の確認まで、二重の送信と利用者の入力を止める。
      if (!lock) return { ok: false, reason: 'busy-sending' };
      try {
        const snapshot = await screen(record.termId);
        if (!current(entry, revision) || record.handoff || pinned(entry)) return { ok: false, reason: 'unavailable' };
        const reason = snapshot ? targetReason(snapshot, now()) : 'target-state-unknown';
        if (!snapshot || snapshot.composing === true || reason === 'target-input-not-empty') return { ok: false, reason: snapshot ? 'input-not-empty' : 'unavailable' };
        if (reason === 'target-waiting') return { ok: false, reason: 'waiting' };
        if (reason && reason !== 'target-busy') return { ok: false, reason: 'unavailable' };
        const onSubmitted = turns.prepare(entry);
        const status = await deps.deliverText({ record: { ...record }, text: checked.text, snapshot, onSubmitted, shouldContinue: () => current(entry, revision) && !record.handoff && !pinned(entry) });
        return status === 'delivered' ? { ok: true } : { ok: false, reason: status === 'not-sent' ? 'not-sent' : 'unconfirmed' };
      } catch (error) {
        console.warn('Resident send now:', error.message);
        return { ok: false, reason: 'unconfirmed' };
      } finally { lock.release(); publishSafe(entry); }
    },
    /**
     * 「今すぐやり直す」。失敗の回数・待ち時間・止めた印・案内を戻し、次の周期の確認から始められるようにする。結果（理由つき）は、そのまま画面へ返す。
     * 依頼が入力欄に残っているか未確認のとき（handoffRequestPending）は、確認待ちを外してよいと確かめられた場合だけ外す:
     *   別の世代の CLI だと確かめられた（確認待ちに残した起動票のトークンと、今のトークンが違う）か、同じ世代の入力欄が空と確かめられたとき。
     *   所有権の復元が済んでいない間（今の CLI の世代を確かめられない）は、確かめられないため unconfirmed を返し、何も変えない。
     * 変更を保存できなければ、何も変えず save-failed を返す。
     * @returns {Promise<{ok: boolean, reason?: string}>}
     */
    async retryNow(entry) {
      const pressedAt = now();
      const record = entry.record;
      if (record.handoff) return { ok: false, reason: 'handoff' };
      const pending = record.handoffRequestPending;
      let clearPending = false;
      if (pending) {
        if (entry.restorePending || entry.restoreError || !entry.token) return { ok: false, reason: 'unconfirmed' }; // 今の CLI の世代を確かめられない。
        const otherGeneration = !!record.termId && !!pending.token && pending.token !== entry.token;
        if (!otherGeneration && record.termId) {
          const revision = entry.revision;
          const token = entry.token;
          const termId = record.termId;
          for (let attempt = 1; ; attempt++) {
            let snapshot = null;
            try { snapshot = await screen(termId); } catch (error) { console.warn('Resident handoff retry screen:', error.message); }
            // 表1: 取得や待機の間に、所有権・世代・保留が変われば終了する。
            const unchanged = current(entry, revision) && !record.handoff && record.handoffRequestPending === pending
              && entry.token === token && record.termId === termId && !entry.restorePending && !entry.restoreError;
            if (!unchanged) return { ok: false, reason: 'unconfirmed' };
            let currentScreen = false;
            try { currentScreen = !!snapshot && isScreenCurrent(termId, snapshot) === true; }
            catch (error) { console.warn('Resident handoff retry identity:', error.message); }
            const checkedAt = now();
            const decision = retryScreenDecision(snapshot, currentScreen, checkedAt);
            if (decision.wait) {
              // 取得の時間も数え、時計が進まなくても30回で必ず終える。
              if (checkedAt - pressedAt >= 3000 || attempt >= 30) return { ok: false, reason: decision.wait };
              await (deps.retryWait || (ms => new Promise(resolve => setTimeout(resolve, ms))))(100);
              continue;
            }
            if (decision.reason) return { ok: false, reason: decision.reason };
            break; // 最新の画面で空と確かめた直後だけ解除へ進む。
          }
        }
        clearPending = true; // 別の世代の CLI なら、入力欄は新しくなっている。
      }
      const saved = commit(entry, next => {
        if (clearPending) delete next.handoffRequestPending;
        clearOutcomeKeys(next);
        delete next.handoffNotice;
      });
      if (!saved) return { ok: false, reason: 'save-failed' };
      entry.handoffBackoffUntil = 0; entry.handoffMeasuredAt = 0;
      publishSafe(entry);
      return { ok: true };
    },
    dismissNotice(entry) {
      if (!entry.record.handoffNotice) return; // 依頼が残っているか未確認の案内は、記録の別の値から出しており、閉じられない（「今すぐやり直す」だけが出口）。
      delete entry.record.handoffNotice;
      publishSafe(entry);
    },
    /**
     * 画面へ出す値。記録の生の項目（依頼の識別子など）は出さず、段階と預かった文だけを出す。
     * 書く欄とフォーカスを決める段階 2/2 は、入力先の判定（pinned）と同じ結果から出す（異常の表示の間も、入力を止めている間は欄を出す）。
     */
    view(entry) {
      const record = entry.record;
      let handoff = null;
      if (pinned(entry)) handoff = { phase: 'switching', startedAt: record.handoff?.startedAt ?? null };
      // 旧 CLI を終了する前（候補をまだ保存していない）は、段階 1/2 のまま見せる。書く欄を開く・フォーカスを移すのは、終了へ進むことが確定した時点から。
      else if (record.handoff && record.status !== 'error') handoff = { phase: record.handoff.phase === 'switching' ? 'summarizing' : record.handoff.phase, startedAt: record.handoff.startedAt };
      return {
        handoff,
        handoffNotice: record.handoffRequestPending ? 'request-unconfirmed' : record.handoffNotice || null,
        handoffNoticeAt: Number.isFinite(record.handoffNoticeAt) ? record.handoffNoticeAt : null,
        handoffAutoStopped: (record.handoffFailures || 0) >= policy.MAX_HANDOFF_FAILURES,
        pendingTexts: (entry.pendingItems || []).map(({ id, text, state }) => ({ id, text, state: state || 'queued' })),
        hasHeldInput: (entry.heldInput || []).length > 0,
        // 上限を超えて預かれなかった入力の出来事の連番（真偽値ではなく、出来事の回数。画面が新しい連番を 1 回だけ取り込む）。
        heldInputRejections: entry.heldRejections || 0,
      };
    },
  };
}

module.exports = { createHandoffSteps, HANDOFF_KEYS, MEASURE_INTERVAL_MS, DELIVERY_REASONS, screenDeliveryCheck };
