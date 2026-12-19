'use strict';
// 常駐エージェントの会話の引き継ぎ（#731）の段階の進め方。常駐ランタイムの周期の確認（tick）から 1 件ずつ呼ばれ、直列のキューの中で待たない。
//
// 状態の流れ（記録の handoff に保存する。元の会話の ID（record.conversationId）は、確定するまで一度も書き換えない）:
//   summarizing（段階 1/2）: 元の会話へ要点を頼み、会話の記録から受け取る。入力があれば取りやめる。
//   switching（段階 2/2）  : 要点を保存 → 旧 CLI を終了する直前に、候補（トークン・会話 ID）を保存して入力を止める（保存に失敗したら終了しない）
//                            → 新しい会話を起動 → 完了印が候補の会話の返答に出たら確定（confirm）。
//   rollback（switching の中の印）: 確定できなかった。元の会話を開き直して確かめるまで、入力を止めたまま保つ（finishRollback）。
// アプリの再起動をまたいだ段階 2/2 は、通常の起動より先に recover が候補の返答を確かめ、確定か元の会話への復旧を決める。
const { randomUUID } = require('node:crypto');
const policy = require('./residentHandoffPolicy');
const { targetReason, normalizeDeliveryText } = require('./paneSend');

// 「いま届けてよいか」で返す、だめな理由。見回り（#733）・相談ルーム（#734）が、待ち行列を持たずに届ける・見送るを決めるための値。
const DELIVERY_REASONS = Object.freeze({
  'not-found': '指定した常駐エージェントは定義されていません。',
  stopped: '常駐エージェントは停止中です。',
  error: '常駐エージェントは異常で止まっています。',
  starting: '常駐エージェントは起動中です。',
  handoff: '常駐エージェントは会話を新しい会話へ引き継いでいます。',
  busy: '常駐エージェントは処理中、または文を送っている最中です。',
  waiting: '常駐エージェントは確認操作を待っています。',
  'input-not-empty': '常駐エージェントの入力欄に書きかけの文字があります。',
  unknown: '常駐エージェントの状態を確認できません。',
});
const deliveryResult = reason => (reason ? { ok: false, reason, message: DELIVERY_REASONS[reason] } : { ok: true, reason: null, message: '' });

const HANDOFF_KEYS = Object.freeze(['handoff', 'handoffFailures', 'handoffRetryAt', 'handoffNotice', 'handoffHalted', 'handoffHaltedId', 'handoffGuardId', 'handoffSummaryId', 'handoffNoticeAt']);
// 測る間隔。statusline のファイルが無いとき、会話の記録の末尾を毎回読まないための間引き。
const MEASURE_INTERVAL_MS = 10_000;
// 止めた入力の預かりの上限（文字数）。
const MAX_HELD_CHARS = 64 * 1024;

/**
 * @param {object} context
 * @param {object} context.deps 本体（main）が注入する外部との境界
 *   measure・requestSummary・readSummary・saveSummary・removeSummaries・completionSeen・deliverText・pending・humanInput・threshold
 * @param {() => number} context.now
 * @param {(termId: string) => Promise<object|null>} context.screen
 * @param {(termId: string, snapshot: object) => boolean} context.isScreenCurrent
 * @param {(entry: object) => void} context.publishSafe 保存と通知（失敗しても続ける）
 * @param {(entry: object) => void} context.saveStrict 保存だけ（失敗は例外。旧 CLI を終了する前の保存に使う）
 * @param {(entry: object, revision: number) => boolean} context.current
 * @param {Function} context.start ランタイムの start（戻り値 'ok' | 'failed' | 'cancelled' | undefined）
 * @param {number} context.maxFailures 起動の失敗の上限
 */
function createHandoffSteps({ deps, now, screen, isScreenCurrent, publishSafe, saveStrict, current, start, maxFailures }) {
  const eligible = entry => !!entry.desired && !entry.record.stopped && !!entry.record.termId && entry.record.status === 'running'
    && entry.liveConfirmed === true && !entry.needsRestart && entry.record.failures < maxFailures && !entry.restorePending;
  const human = {
    mark: termId => { try { return deps.humanInput.mark(termId); } catch (_) { return null; } },
    changed: (termId, mark) => { try { return deps.humanInput.changedSince(termId, mark) === true; } catch (_) { return true; } },
  };

  // 利用者の入力を止めている間か。旧 CLI を終了する直前に候補を保存した時点から、確定または元の会話の復旧確認まで。文を送っている間も止める。
  const isHolding = entry => {
    if (entry.delivering === true) return true;
    const handoff = entry.record.handoff;
    return handoff?.phase === 'switching' && (!!handoff.candidateToken || handoff.rollback === true) && entry.record.status !== 'error';
  };

  // 要点のファイルを掃除する。いまの引き継ぎの要点と、確定した要点だけ残す。候補の CLI が居なくなってから呼ぶ。
  function cleanup(entry) {
    const record = entry.record;
    const keep = [record.handoff?.requestId, record.handoffSummaryId].filter(Boolean);
    try { deps.removeSummaries(record.id, keep); } catch (error) { console.warn('Resident handoff cleanup:', error.message); }
  }

  // 引き継ぎを終える。failed は連続の失敗として数え、次の自動のやり直しの時刻を決める。
  // notice: 'done' / 'cancelled' / 'failed' は案内を替え、null は案内を消し、undefined は今の案内のまま。
  function end(entry, { notice, failed = false, backoff = false }) {
    const record = entry.record;
    delete record.handoff;
    entry.handoffRun = null;
    entry.handoffCancel = null;
    if (failed) {
      const failures = Math.min(policy.MAX_HANDOFF_FAILURES, (record.handoffFailures || 0) + 1);
      record.handoffFailures = failures;
      const retryAt = policy.nextRetryAt(failures, now());
      if (retryAt === null) delete record.handoffRetryAt; else record.handoffRetryAt = retryAt;
    }
    if (notice === null) delete record.handoffNotice; else if (notice) { record.handoffNotice = notice; record.handoffNoticeAt = now(); }
    if (backoff) entry.handoffBackoffUntil = now() + policy.VISIBLE_QUIET_MS;
    cleanup(entry);
    publishSafe(entry);
    return true;
  }

  // 候補の応答を確かめた。候補の会話を、この定義の会話にする（元の会話の ID を書き換えるのは、ここだけ）。
  function confirm(entry, handoff) {
    const record = entry.record;
    record.conversationId = handoff.candidateId;
    delete record.handoff;
    delete record.handoffFailures;
    delete record.handoffRetryAt;
    delete record.handoffHalted;
    delete record.handoffHaltedId;
    record.handoffNotice = 'done';
    record.handoffNoticeAt = now();
    record.handoffSummaryId = handoff.requestId;
    record.handoffGuardId = handoff.candidateId; // 引き継いだ直後から基準を超えていないか、この会話の最初の測定で確かめる（再起動をまたぐ）。
    entry.handoffRun = null;
    entry.handoffCancel = null;
    cleanup(entry);
    publishSafe(entry);
    return true;
  }

  // 新しい会話を使わず、元の会話へ戻す。元の会話を開き直して確かめるまで、記録に rollback を残して入力を止めたままにする。
  function beginRollback(entry) {
    const record = entry.record;
    const handoff = record.handoff;
    if (!handoff) return true;
    record.handoff = { ...handoff, phase: 'switching', rollback: true };
    entry.handoffRun = null;
    entry.handoffCancel = null;
    if (record.termId) entry.needsRestart = true;
    publishSafe(entry);
    return true;
  }

  // 元の会話を開き直せた（ランタイムの通常の起動が成功した）。ここで初めて、引き継ぎの失敗として数える。
  function finishRollback(entry) {
    if (!entry.record.handoff?.rollback) return false;
    return end(entry, { notice: 'failed', failed: true });
  }

  async function begin(entry) {
    const record = entry.record;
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
    const snapshot = await screen(record.termId);
    if (!current(entry, revision) || !policy.startGate(snapshot, now()).ok) return false;
    const requestId = randomUUID();
    record.handoff = { phase: 'summarizing', requestId, previousConversationId: record.conversationId, startedAt: now() };
    delete record.handoffNotice;
    entry.handoffRun = { requestId, launched: false };
    entry.handoffCancel = null;
    publishSafe(entry);
    let status = 'not-sent';
    entry.delivering = true; // 依頼の文を入力欄へ入れている間は、利用者の入力を止める（自動の文と混ざらないように）。止めた文字は書く欄へ渡す。
    try {
      status = await deps.requestSummary({ record: { ...record }, requestId, text: policy.summaryRequestText(requestId), snapshot,
        isScreenCurrent: () => isScreenCurrent(record.termId, snapshot),
        shouldContinue: () => current(entry, revision) && record.handoff?.requestId === requestId && !entry.handoffCancel });
    } catch (error) { console.warn('Resident handoff request:', error.message); status = 'unconfirmed'; } finally { entry.delivering = false; }
    if (record.handoff?.requestId !== requestId) return true; // 依頼を入れている間に取りやめられた（編集・停止など）。
    if (status !== 'delivered') end(entry, { notice: entry.handoffCancel ? 'cancelled' : null, backoff: true }); // 届かなかった。要点は頼んでいないため、失敗には数えない。
    return true;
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
    if (snapshot && targetReason(snapshot, now()) === 'target-waiting') return end(entry, { notice: null, backoff: true }); // 元の会話が確認を求めてきた。「入力待ち」の表示に任せる。
    let found;
    try { found = await deps.readSummary({ record: { ...record }, requestId: handoff.requestId, since: handoff.startedAt }); } catch (error) { found = { ok: false, reason: 'unreadable' }; }
    if (!stillThis()) return true;
    if (found.ok && policy.canStopOriginal(snapshot, now())) {
      let file;
      try { file = deps.saveSummary(record.id, handoff.requestId, found.text); } catch (error) {
        console.warn('Resident handoff summary:', error.message);
        return end(entry, { notice: 'failed', failed: true });
      }
      return switching(entry, handoff, snapshot, file, mark);
    }
    if (found.reason === 'too-large' || now() - handoff.startedAt >= policy.SUMMARY_TIMEOUT_MS) return end(entry, { notice: 'failed', failed: true }); // 元の会話は止めていない。
    return true;
  }

  async function switching(entry, handoff, snapshot, file, mark) {
    const record = entry.record;
    const candidateId = record.engine === 'claude' ? randomUUID() : null; // Claude は候補の会話 ID を先に決め、保存できるようにする。Codex は起動後に分かる。
    record.handoff = { ...handoff, phase: 'switching' };
    const run = { requestId: handoff.requestId, launched: false, file, candidateId, saveFailed: false,
      // 旧 CLI へ最初の終了シグナルを送る直前に、本体から同期で呼ばれる。保存に成功したときだけ終了してよい（true）。
      beforeStop: token => {
        if (record.handoff?.requestId !== handoff.requestId || record.handoff.phase !== 'switching') return false;
        if (entry.handoffCancel || (mark !== null && human.changed(record.termId, mark))) { entry.handoffCancel = entry.handoffCancel || 'input'; return false; }
        const previous = record.handoff;
        record.handoff = { ...previous, candidateToken: token, ...(candidateId ? { candidateId } : {}) };
        try { saveStrict(entry); } catch (error) {
          console.warn('Resident handoff state could not be saved before switching:', error.message);
          record.handoff = previous;
          run.saveFailed = true;
          return false;
        }
        return true; // この時点から入力を止める（isHolding）。
      } };
    entry.handoffRun = run;
    publishSafe(entry);
    const status = await start(entry, true, () => isScreenCurrent(record.termId, snapshot), run);
    if (record.handoff?.requestId !== handoff.requestId) {
      // 起動の途中で編集・停止が届いて取りやめられた。起動してしまった新しい会話は使わず、元の会話を開き直す（元の会話の ID は変えていない）。
      if (status === 'ok') { entry.frozenToken = entry.token; entry.needsRestart = true; publishSafe(entry); }
      return true;
    }
    if (status === 'ok') {
      run.launched = true;
      run.launchedAt = now();
      publishSafe(entry);
      return true;
    }
    if (status === 'failed') {
      // 新しい会話が起動しなかった。起動の失敗の回数には数えない。旧 CLI を終了したあとなら、元の会話を開き直して確かめるまで戻し続ける。
      if (entry.needsRestart) return beginRollback(entry);
      return end(entry, { notice: 'failed', failed: true });
    }
    if (run.saveFailed) return end(entry, { notice: 'failed', failed: true }); // 状態を保存できず、旧 CLI は終了していない。
    if (!entry.handoffCancel && !(mark !== null && human.changed(record.termId, mark))) {
      // 入力ではなく、画面の取り直し（ペインの表示・サイズの変更など）で照合が外れた。元の会話は止めておらず、利用者も何もしていないため、
      // 取りやめの案内は出さず、要点の確認へ戻して、次の調停で画面を取り直してやり直す。要点の待ちの上限（startedAt から）は変えない。
      record.handoff = handoff;
      entry.handoffRun = { requestId: handoff.requestId, launched: false };
      publishSafe(entry);
      return true;
    }
    return end(entry, { notice: 'cancelled', backoff: true }); // 入力・変換で外れた。元の会話はそのまま。
  }

  async function candidateResponded(entry, handoff) {
    const record = entry.record;
    if (!handoff.candidateId) return null;
    try { return await deps.completionSeen({ record: { ...record, conversationId: handoff.candidateId }, requestId: handoff.requestId }); } catch (error) {
      console.warn('Resident handoff confirm:', error.message);
      return null;
    }
  }

  // 同じプロセスの段階 2/2: 確認待ちを先に判定し、そのあとで完了印を確かめる。
  async function confirming(entry, handoff) {
    const record = entry.record;
    const run = entry.handoffRun;
    const revision = entry.revision;
    const stillThis = () => current(entry, revision) && record.handoff?.requestId === handoff.requestId && !record.handoff.rollback;
    if (!run || !run.launched || handoff.rollback) return true;
    const snapshot = await screen(record.termId);
    if (!stillThis()) return true;
    if (snapshot && targetReason(snapshot, now()) === 'target-waiting') return beginRollback(entry); // 新しい会話が確認を求めた。元の会話へ戻す。
    const seen = await candidateResponded(entry, record.handoff);
    if (!stillThis()) return true;
    if (seen === true) return confirm(entry, record.handoff);
    if (now() - run.launchedAt >= policy.CONFIRM_TIMEOUT_MS) return beginRollback(entry); // 新しい会話が要点を読んで返さない。
    return true;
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
    if (handoff.rollback) {
      // 元の会話を開き直す途中で終わった。候補の CLI が残っているペインは、使わずに元の会話で起動し直す。通常の起動が続ける。
      if (record.termId && entry.token === handoff.candidateToken) entry.needsRestart = true;
      return false;
    }
    const revision = entry.revision;
    if (!handoff.candidateToken) { end(entry, { notice: null }); return true; } // 旧 CLI を終了する前に止まった。元の会話はそのまま。
    const seen = await candidateResponded(entry, handoff);
    if (!entry.desired || entry.revision !== revision || record.handoff?.requestId !== handoff.requestId) return true;
    if (seen === true) { confirm(entry, record.handoff); return true; }
    // 候補の起動票がペインに付いている、またはペインが無い: 旧 CLI はもう居ない。元の会話を開き直す。別のトークンのペインは、旧 CLI が残っている。
    if (!record.termId || entry.token === handoff.candidateToken) { beginRollback(entry); return true; }
    end(entry, { notice: null });
    return true;
  }

  // 引き継ぎが終わっている間に、預かった文を 1 件ずつ届ける。書きかけがある・変換中・処理中は届けない。
  // 送信の状態は項目ごとに保存する。受理を確認できなかった文は、確認が取れるまで自動で再送しない。
  function loadPending(entry) {
    if (entry.pendingLoaded) return;
    entry.pendingLoaded = true;
    try {
      // 前回、送っている最中に終わった文（sending）は、届いたか分からない。
      entry.pendingItems = deps.pending.list(entry.record.id).map(item => (item.state === 'sending' ? { ...item, state: 'unknown' } : item));
      for (const item of entry.pendingItems) if (item.state === 'unknown') { try { deps.pending.setState(entry.record.id, item.id, 'unknown'); } catch (_) { /* 次の機会に書く */ } }
    } catch (error) { console.warn('Resident handoff pending:', error.message); entry.pendingItems = []; }
  }
  function setItemState(entry, itemId, state) {
    entry.pendingItems = (entry.pendingItems || []).map(item => (item.id === itemId ? { ...item, state } : item));
    try { deps.pending.setState(entry.record.id, itemId, state); } catch (error) { console.warn('Resident handoff pending:', error.message); }
  }

  async function deliverPending(entry) {
    const record = entry.record;
    loadPending(entry);
    if (!entry.pendingItems?.length || entry.delivering) return;
    if (entry.pendingItems.some(item => item.state === 'unknown')) return; // 届いたか確認できない文がある間は、あとの文も届けない（順序を保つ）。
    const revision = entry.revision;
    const item = entry.pendingItems[0];
    const snapshot = await screen(record.termId);
    const stillQueued = () => current(entry, revision) && !record.handoff && (entry.pendingItems || []).some(value => value.id === item.id && value.state !== 'unknown');
    if (!snapshot || !stillQueued() || entry.delivering || !policy.canStopOriginal(snapshot, now())) return;
    try { deps.pending.setState(record.id, item.id, 'sending'); } catch (error) { console.warn('Resident handoff pending:', error.message); return; } // 状態を書けないときは送らない。
    entry.pendingItems = entry.pendingItems.map(value => (value.id === item.id ? { ...value, state: 'sending' } : value));
    entry.delivering = true;
    publishSafe(entry);
    let status = 'unconfirmed';
    try {
      status = await deps.deliverText({ record: { ...record }, text: item.text, snapshot, shouldContinue: () => stillQueued() });
    } catch (error) { console.warn('Resident handoff delivery:', error.message); } finally { entry.delivering = false; }
    if (status === 'delivered') {
      entry.pendingItems = (entry.pendingItems || []).filter(value => value.id !== item.id);
      try { deps.pending.remove(record.id, item.id); } catch (error) { console.warn('Resident handoff pending:', error.message); } // 残っても sending のまま。再起動後は届いたか不明として扱い、再送しない。
    } else if (status === 'not-sent') setItemState(entry, item.id, 'queued');
    else setItemState(entry, item.id, 'unknown');
    publishSafe(entry);
  }

  return {
    HANDOFF_KEYS,
    /** 引き継ぎ・文の送信の間か。入力の入口がこれを見て入力を止める。 */
    isHolding,
    cleanup,
    recover,
    finishRollback,
    /** 周期の確認から呼ぶ。true なら、この回は引き継ぎが進めたので、通常の調停へ進まない。 */
    async step(entry) {
      if (!eligible(entry)) return false;
      const handoff = entry.record.handoff;
      if (handoff?.phase === 'summarizing') return summarizing(entry, handoff);
      if (handoff?.phase === 'switching') return entry.handoffRun ? confirming(entry, handoff) : false;
      await deliverPending(entry);
      return begin(entry);
    },
    /**
     * 生存確認が「終了」だったとき。段階 1/2 の元の会話が終わったなら引き継ぎを捨て、通常の失敗の流れへ進む（false）。
     * 段階 2/2 の新しい会話が終わったなら、起動の失敗に数えず元の会話へ戻して true を返す。元の会話を開き直す途中で終わったなら通常の失敗（false）。
     */
    onLiveFailed(entry) {
      const handoff = entry.record.handoff;
      if (!handoff) return false;
      if (handoff.phase === 'summarizing') { end(entry, { notice: null }); return false; }
      if (handoff.rollback) return false;
      beginRollback(entry);
      return true;
    },
    /** 定義の編集・削除の受け付けで呼ぶ（同期）。引き継ぎを取りやめ、元の会話を保つ。失敗の回数・止めた印も戻す。 */
    abortForChange(entry) {
      const record = entry.record;
      const handoff = record.handoff;
      if (handoff?.phase === 'switching' && handoff.candidateToken && record.termId && entry.token === handoff.candidateToken) {
        entry.needsRestart = true; // 新しい会話が動いている。元の会話で起動し直す。
        entry.frozenToken = entry.token; // その会話の ID を、元の会話の ID として書かない。
      }
      delete record.handoff;
      delete record.handoffFailures; delete record.handoffRetryAt; delete record.handoffHalted; delete record.handoffHaltedId;
      entry.handoffRun = null; entry.handoffCancel = null; entry.handoffBackoffUntil = 0;
    },
    /** 停止・再開の要求を保存する候補（複製した記録）へ適用する。引き継ぎをやめ、元の会話を保つ。停止で外す新しい会話の ID は書かない印を返す。 */
    abortForStop(entry, candidate, { resume }) {
      const handoff = candidate.handoff;
      const preserve = handoff?.phase === 'switching' && !!handoff.candidateToken;
      delete candidate.handoff;
      if (resume) { delete candidate.handoffFailures; delete candidate.handoffRetryAt; delete candidate.handoffHalted; delete candidate.handoffHaltedId; }
      entry.handoffRun = null; entry.handoffCancel = null;
      return { preserveConversationId: preserve };
    },
    /** 端末への入力の入口から呼ぶ（同期）。取りやめるきっかけを覚え、次に文を送ったら案内を消す。 */
    noteUserInput(entry, data) {
      const record = entry.record;
      const handoff = record.handoff;
      const cancellable = handoff?.phase === 'summarizing' || (handoff?.phase === 'switching' && !handoff.candidateToken && !handoff.rollback);
      if (cancellable && policy.cancelsSummarizing(data)) entry.handoffCancel = 'input';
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
    /** 止めている間に届いた入力を、定義にひも付けて預かる（画面の有無によらず残る）。 */
    holdInput(entry, data) {
      if (typeof data !== 'string' || !data) return;
      const held = entry.heldInput || [];
      const total = held.reduce((sum, chunk) => sum + chunk.length, 0);
      if (total + data.length > MAX_HELD_CHARS) return;
      entry.heldInput = [...held, data];
      publishSafe(entry);
    },
    /** 預かった入力を取り出す（取り出すと空になる）。 */
    takeHeld(entry) {
      const held = entry.heldInput || [];
      entry.heldInput = [];
      if (held.length) publishSafe(entry);
      return held;
    },
    /**
     * いま文を届けてよいか（見回り・相談ルーム向けの入口。待ち行列は作らず、見た時点の答えだけを返す）。
     * @returns {Promise<{ok: boolean, reason: string|null, message: string}>}
     */
    async canDeliver(entry) {
      const record = entry.record;
      if (!entry.desired) return deliveryResult('not-found');
      if (record.stopped) return deliveryResult('stopped');
      if (record.status === 'error') return deliveryResult('error');
      if (!record.termId || record.status !== 'running' || entry.liveConfirmed !== true || entry.needsRestart || entry.restorePending) return deliveryResult('starting');
      if (record.handoff) return deliveryResult('handoff');
      if (entry.delivering) return deliveryResult('busy');
      const revision = entry.revision;
      let snapshot = null;
      try { snapshot = await screen(record.termId); } catch (error) { console.warn('Resident delivery check:', error.message); }
      if (!current(entry, revision) || entry.record.handoff) return deliveryResult(entry.record.handoff ? 'handoff' : 'unknown');
      if (!snapshot) return deliveryResult('unknown');
      if (snapshot.composing === true) return deliveryResult('input-not-empty');
      const reason = targetReason(snapshot, now());
      const map = { 'target-waiting': 'waiting', 'target-busy': 'busy', 'target-input-not-empty': 'input-not-empty' };
      return deliveryResult(reason ? map[reason] || 'unknown' : null);
    },
    /** 利用者が引き継ぎ中に預ける文。段階 2/2 のときだけ預かる。 */
    addPending(entry, text) {
      if (entry.record.handoff?.phase !== 'switching') return { ok: false, reason: 'not-switching' };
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
      if (!entry.desired || record.stopped || !record.termId || record.status !== 'running' || entry.liveConfirmed !== true || entry.needsRestart) return { ok: false, reason: 'unavailable' };
      if (record.handoff) return { ok: false, reason: 'handoff' };
      if (entry.delivering) return { ok: false, reason: 'busy-sending' };
      const revision = entry.revision;
      entry.delivering = true; // 検査から受理の確認まで、二重の送信と利用者の入力を止める。
      try {
        const snapshot = await screen(record.termId);
        if (!current(entry, revision) || record.handoff) return { ok: false, reason: 'unavailable' };
        const reason = snapshot ? targetReason(snapshot, now()) : 'target-state-unknown';
        if (!snapshot || snapshot.composing === true || reason === 'target-input-not-empty') return { ok: false, reason: snapshot ? 'input-not-empty' : 'unavailable' };
        if (reason === 'target-waiting') return { ok: false, reason: 'waiting' };
        if (reason && reason !== 'target-busy') return { ok: false, reason: 'unavailable' };
        const status = await deps.deliverText({ record: { ...record }, text: checked.text, snapshot, shouldContinue: () => current(entry, revision) && !record.handoff });
        return status === 'delivered' ? { ok: true } : { ok: false, reason: status === 'not-sent' ? 'not-sent' : 'unconfirmed' };
      } catch (error) {
        console.warn('Resident send now:', error.message);
        return { ok: false, reason: 'unconfirmed' };
      } finally { entry.delivering = false; publishSafe(entry); }
    },
    /** 「今すぐやり直す」。失敗の回数・待ち時間・止めた印・案内を戻し、次の周期の確認から始められるようにする。 */
    retryNow(entry) {
      const record = entry.record;
      if (record.handoff) return;
      delete record.handoffFailures; delete record.handoffRetryAt; delete record.handoffHalted; delete record.handoffHaltedId; delete record.handoffNotice;
      entry.handoffBackoffUntil = 0; entry.handoffMeasuredAt = 0;
      publishSafe(entry);
    },
    dismissNotice(entry) {
      if (!entry.record.handoffNotice) return;
      delete entry.record.handoffNotice;
      publishSafe(entry);
    },
    /** 画面へ出す値。記録の生の項目（依頼の識別子など）は出さず、段階と預かった文だけを出す。異常で止まっている間は段階を出さない。 */
    view(entry) {
      const record = entry.record;
      const showPhase = record.handoff && record.status !== 'error';
      return {
        handoff: showPhase ? { phase: record.handoff.phase, startedAt: record.handoff.startedAt } : null,
        handoffNotice: record.handoffNotice || null,
        handoffNoticeAt: Number.isFinite(record.handoffNoticeAt) ? record.handoffNoticeAt : null,
        handoffAutoStopped: (record.handoffFailures || 0) >= policy.MAX_HANDOFF_FAILURES,
        pendingTexts: (entry.pendingItems || []).map(({ id, text, state }) => ({ id, text, state: state || 'queued' })),
        hasHeldInput: (entry.heldInput || []).length > 0,
      };
    },
  };
}

module.exports = { createHandoffSteps, HANDOFF_KEYS, MEASURE_INTERVAL_MS, DELIVERY_REASONS };
