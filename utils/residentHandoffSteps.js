'use strict';
// 常駐エージェントの会話の引き継ぎ（#731）の段階の進め方。常駐ランタイムの周期の確認（tick）から 1 件ずつ呼ばれ、直列のキューの中で待たない。
// 段階 1/2（summarizing）: 元の会話へ要点を頼み、会話の記録から受け取る。段階 2/2（switching）: 元の会話を終了し、新しい会話を起動して最初の応答を確かめる。
// 改訂番号・needsRestart・取り消しは、ランタイムの既存の仕組みに乗せる（start の戻り値と記録の handoff の項目だけで連携する）。
const { randomUUID } = require('node:crypto');
const policy = require('./residentHandoffPolicy');
const { targetReason } = require('./paneSend');

// 「いま届けてよいか」で返す、だめな理由。見回り（#733）・相談ルーム（#734）が、待ち行列を持たずに届ける・見送るを決めるための値。
const DELIVERY_REASONS = Object.freeze({
  'not-found': '指定した常駐エージェントは定義されていません。',
  stopped: '常駐エージェントは停止中です。',
  error: '常駐エージェントは異常で止まっています。',
  starting: '常駐エージェントは起動中です。',
  handoff: '常駐エージェントは会話を新しい会話へ引き継いでいます。',
  busy: '常駐エージェントは処理中です。',
  waiting: '常駐エージェントは確認操作を待っています。',
  'input-not-empty': '常駐エージェントの入力欄に書きかけの文字があります。',
  unknown: '常駐エージェントの状態を確認できません。',
});
const deliveryResult = reason => (reason ? { ok: false, reason, message: DELIVERY_REASONS[reason] } : { ok: true, reason: null, message: '' });

const HANDOFF_KEYS = Object.freeze(['handoff', 'handoffFailures', 'handoffRetryAt', 'handoffNotice', 'handoffHalted', 'handoffSummaryId', 'handoffNoticeAt']);
// 測る間隔。statusline のファイルが無いとき、会話の記録の末尾を毎回読まないための間引き。
const MEASURE_INTERVAL_MS = 10_000;

/**
 * @param {object} context
 * @param {object} context.deps 本体（main）が注入する外部との境界（measure・requestSummary・readSummary・saveSummary・removeSummaries・firstResponseSeen・deliverPending・pending・threshold）
 * @param {() => number} context.now
 * @param {(termId: string) => Promise<object|null>} context.screen
 * @param {(termId: string, snapshot: object) => boolean} context.isScreenCurrent
 * @param {(entry: object) => void} context.publishSafe
 * @param {(entry: object, revision: number) => boolean} context.current
 * @param {Function} context.start ランタイムの start（戻り値 'ok' | 'failed' | 'cancelled' | undefined）
 * @param {number} context.maxFailures 起動の失敗の上限（この回数の起動の失敗は、引き継ぎの失敗に数えない）
 */
function createHandoffSteps({ deps, now, screen, isScreenCurrent, publishSafe, current, start, maxFailures }) {
  const eligible = entry => !!entry.desired && !entry.record.stopped && !!entry.record.termId && entry.record.status === 'running'
    && entry.liveConfirmed === true && !entry.needsRestart && entry.record.failures < maxFailures && !entry.restorePending;

  // 引き継ぎを終える。failed は連続の失敗として数え、次の自動のやり直しの時刻を決める。revert は会話 ID を元へ戻す（新しい会話を使わない）。
  // notice: 'done' / 'cancelled' / 'failed' は案内を替え、null は案内を消し、undefined は今の案内のまま。
  function end(entry, { notice, failed = false, revert = false, backoff = false }) {
    const record = entry.record;
    const handoff = record.handoff;
    if (revert && handoff) record.conversationId = handoff.previousConversationId;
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
    // 使わなかった要点は、いまの会話が参照している要点（直近に確定した依頼のもの）だけ残して消す。
    try { deps.removeSummaries(record.id, record.handoffSummaryId || null); } catch (error) { console.warn('Resident handoff cleanup:', error.message); }
    publishSafe(entry);
    return true;
  }

  function confirm(entry, handoff) {
    const record = entry.record;
    delete record.handoff;
    delete record.handoffFailures;
    delete record.handoffRetryAt;
    record.handoffNotice = 'done';
    record.handoffNoticeAt = now();
    record.handoffSummaryId = handoff.requestId;
    entry.handoffRun = null;
    entry.handoffCancel = null;
    entry.handoffGuard = true; // 引き継いだ直後から基準を超えていないか、最初に測れた回で確かめる。
    try { deps.removeSummaries(record.id, handoff.requestId); } catch (error) { console.warn('Resident handoff cleanup:', error.message); }
    publishSafe(entry);
    return true;
  }

  // 新しい会話を使わず、元の会話へ戻す。新しい会話の CLI が動いているなら起動し直す印を立て、次の調停で元の会話を開き直す。
  function revertToOriginal(entry) {
    if (entry.record.termId) entry.needsRestart = true;
    return end(entry, { notice: 'failed', failed: true, revert: true });
  }

  async function begin(entry) {
    const record = entry.record;
    if (record.handoffHalted || (record.handoffFailures || 0) >= policy.MAX_HANDOFF_FAILURES) return false;
    if (record.handoffRetryAt && now() < record.handoffRetryAt) return false;
    if (entry.handoffBackoffUntil && now() < entry.handoffBackoffUntil) return false;
    if (entry.handoffMeasuredAt && now() - entry.handoffMeasuredAt < MEASURE_INTERVAL_MS) return false;
    const revision = entry.revision;
    entry.handoffMeasuredAt = now();
    let measured = null;
    try { measured = await deps.measure({ ...record }); } catch (error) { console.warn('Resident handoff measure:', error.message); }
    if (!measured || !current(entry, revision)) return false;
    const reached = policy.reachesThreshold(measured.percent, deps.threshold());
    if (entry.handoffGuard) {
      entry.handoffGuard = false;
      if (reached) { // 引き継いだ直後から基準を超えている（常に読み込む知識が大きいなど）。繰り返さずに止めて知らせる。
        record.handoffHalted = true;
        record.handoffNotice = 'halted';
        publishSafe(entry);
        return false;
      }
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
    let sent = false;
    try {
      sent = await deps.requestSummary({ record: { ...record }, requestId, text: policy.summaryRequestText(requestId), snapshot,
        isScreenCurrent: () => isScreenCurrent(record.termId, snapshot) });
    } catch (error) { console.warn('Resident handoff request:', error.message); }
    if (record.handoff?.requestId !== requestId) return true; // 依頼を入れている間に取りやめられた（編集・停止など）。
    if (!sent) end(entry, { notice: null, backoff: true }); // 画面が変わって届けなかった。要点は頼んでいないため、失敗には数えない。
    return true;
  }

  async function summarizing(entry, handoff) {
    const record = entry.record;
    if (!entry.handoffRun) return end(entry, { notice: null }); // アプリの終了をまたいだ段階 1/2 は破棄し、元の会話を続ける。
    const revision = entry.revision;
    const stillThis = () => current(entry, revision) && record.handoff?.requestId === handoff.requestId;
    if (entry.handoffCancel) return end(entry, { notice: 'cancelled', backoff: true });
    const snapshot = await screen(record.termId);
    if (!stillThis()) return true;
    if (entry.handoffCancel || snapshot?.composing === true) return end(entry, { notice: 'cancelled', backoff: true });
    if (snapshot && require('./paneSend').targetReason(snapshot, now()) === 'target-waiting') return end(entry, { notice: null, backoff: true }); // 元の会話が確認を求めてきた。「入力待ち」の表示に任せる。
    let found;
    try { found = await deps.readSummary({ record: { ...record }, requestId: handoff.requestId, since: handoff.startedAt }); } catch (error) { found = { ok: false, reason: 'unreadable' }; }
    if (!stillThis()) return true;
    if (found.ok && policy.canStopOriginal(snapshot, now())) {
      let file;
      try { file = deps.saveSummary(record.id, handoff.requestId, found.text); } catch (error) {
        console.warn('Resident handoff summary:', error.message);
        return end(entry, { notice: 'failed', failed: true });
      }
      return switching(entry, handoff, snapshot, file);
    }
    if (found.reason === 'too-large' || now() - handoff.startedAt >= policy.SUMMARY_TIMEOUT_MS) return end(entry, { notice: 'failed', failed: true }); // 元の会話は止めていない。
    return true;
  }

  async function switching(entry, handoff, snapshot, file) {
    const record = entry.record;
    record.handoff = { ...handoff, phase: 'switching' };
    entry.handoffRun = { requestId: handoff.requestId, launched: false, file };
    publishSafe(entry);
    const status = await start(entry, true, () => isScreenCurrent(record.termId, snapshot), { file, requestId: handoff.requestId });
    if (record.handoff?.requestId !== handoff.requestId) {
      // 起動の途中で編集・停止が届いて取りやめられた。起動してしまった新しい会話は使わず、元の会話を開き直す。
      if (status === 'ok') { record.conversationId = handoff.previousConversationId; entry.needsRestart = true; publishSafe(entry); }
      return true;
    }
    if (status === 'ok') {
      entry.handoffRun.launched = true;
      entry.handoffRun.launchedAt = now();
      publishSafe(entry);
      return true;
    }
    if (status === 'failed') return end(entry, { notice: 'failed', failed: true, revert: true }); // 新しい会話が起動しなかった。起動の失敗の回数には数えない。
    return end(entry, { notice: 'cancelled', backoff: true }); // 終了の直前の確認で外れた。元の会話はそのまま。
  }

  async function confirming(entry, handoff) {
    const record = entry.record;
    const run = entry.handoffRun;
    const revision = entry.revision;
    const stillThis = () => current(entry, revision) && record.handoff?.requestId === handoff.requestId;
    let seen = null;
    try { seen = await deps.firstResponseSeen({ record: { ...record } }); } catch (error) { console.warn('Resident handoff confirm:', error.message); }
    if (!stillThis()) return true;
    if (seen === true) return confirm(entry, handoff);
    if (!run || !run.launched) return revertToOriginal(entry); // アプリの終了をまたいだ段階 2/2 で、新しい会話の最初の応答が無い。元の会話へ戻す。
    const snapshot = await screen(record.termId);
    if (!stillThis()) return true;
    const waiting = snapshot && require('./paneSend').targetReason(snapshot, now()) === 'target-waiting';
    if (waiting || now() - run.launchedAt >= policy.CONFIRM_TIMEOUT_MS) return revertToOriginal(entry); // 新しい会話が確認を求めた・応答しない。
    return true;
  }

  // 引き継ぎが終わっている間に、預かった文を 1 件ずつ届ける。書きかけがある・変換中・処理中は届けない。
  async function deliverPending(entry) {
    const record = entry.record;
    if (!entry.pendingLoaded) {
      entry.pendingLoaded = true;
      try { entry.pendingItems = deps.pending.list(record.id); } catch (error) { console.warn('Resident handoff pending:', error.message); entry.pendingItems = []; }
    }
    if (!entry.pendingItems?.length) return;
    const revision = entry.revision;
    const item = entry.pendingItems[0];
    const snapshot = await screen(record.termId);
    if (!current(entry, revision) || record.handoff || !snapshot || !policy.canStopOriginal(snapshot, now())) return;
    let delivered = false;
    try { delivered = await deps.deliverPending({ record: { ...record }, item, snapshot, isScreenCurrent: () => isScreenCurrent(record.termId, snapshot) }); } catch (error) { console.warn('Resident handoff delivery:', error.message); }
    if (!delivered) return;
    try { deps.pending.remove(record.id, item.id); } catch (error) { console.warn('Resident handoff pending:', error.message); }
    entry.pendingItems = entry.pendingItems.filter(value => value.id !== item.id);
    publishSafe(entry);
  }

  return {
    HANDOFF_KEYS,
    /** 周期の確認から呼ぶ。true なら、この回は引き継ぎが進めたので、通常の調停へ進まない。 */
    async step(entry) {
      if (!eligible(entry)) return false;
      const handoff = entry.record.handoff;
      if (handoff?.phase === 'summarizing') return summarizing(entry, handoff);
      if (handoff?.phase === 'switching') return confirming(entry, handoff);
      await deliverPending(entry);
      return begin(entry);
    },
    /**
     * 生存確認が「終了」だったとき。段階 1/2 の元の会話が終わったなら引き継ぎを捨て、通常の失敗の流れへ進む（false）。
     * 段階 2/2 の新しい会話が終わったなら、起動の失敗に数えず元の会話へ戻して true を返す（呼び出し側は失敗の回数を進めない）。
     */
    onLiveFailed(entry) {
      const handoff = entry.record.handoff;
      if (!handoff) return false;
      if (handoff.phase === 'summarizing') { end(entry, { notice: null }); return false; }
      revertToOriginal(entry);
      return true;
    },
    /** 定義の編集・削除の受け付けで呼ぶ（同期）。引き継ぎを取りやめ、元の会話を保つ。失敗の回数・止めた印も戻す。 */
    abortForChange(entry) {
      const record = entry.record;
      const handoff = record.handoff;
      if (handoff?.phase === 'switching') {
        record.conversationId = handoff.previousConversationId;
        if (entry.handoffRun?.launched) entry.needsRestart = true;
      }
      delete record.handoff;
      delete record.handoffFailures; delete record.handoffRetryAt; delete record.handoffHalted;
      entry.handoffRun = null; entry.handoffCancel = null; entry.handoffBackoffUntil = 0;
    },
    /** 停止・再開の要求を保存する候補（複製した記録）へ適用する。引き継ぎをやめ、元の会話を保つ。 */
    abortForStop(entry, candidate, { resume }) {
      const handoff = candidate.handoff;
      if (handoff?.phase === 'switching') candidate.conversationId = handoff.previousConversationId;
      delete candidate.handoff;
      if (resume) { delete candidate.handoffFailures; delete candidate.handoffRetryAt; delete candidate.handoffHalted; }
      entry.handoffRun = null; entry.handoffCancel = null;
    },
    /** 端末への入力の入口から呼ぶ（同期）。段階 1/2 を取りやめるきっかけを覚え、次に文を送ったら案内を消す。 */
    noteUserInput(entry, data) {
      const record = entry.record;
      if (record.handoff?.phase === 'summarizing' && policy.cancelsSummarizing(data)) entry.handoffCancel = 'input';
      if (['done', 'cancelled'].includes(record.handoffNotice) && typeof data === 'string' && /[\r\n]/.test(data)) {
        delete record.handoffNotice;
        publishSafe(entry);
      }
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
    /** 引き継ぎ中（段階 2/2）か。入力の入口がこれを見て入力を止める。 */
    isHolding: entry => entry.record.handoff?.phase === 'switching',
    /** 利用者が引き継ぎ中に預ける文。段階 2/2 のときだけ預かる。 */
    addPending(entry, text) {
      if (entry.record.handoff?.phase !== 'switching') return { ok: false, reason: 'not-switching' };
      const result = deps.pending.add(entry.record.id, text);
      if (result.ok) { entry.pendingLoaded = true; entry.pendingItems = [...(entry.pendingItems || []), result.item]; publishSafe(entry); }
      return result;
    },
    removePending(entry, itemId) {
      deps.pending.remove(entry.record.id, itemId);
      entry.pendingItems = (entry.pendingItems || []).filter(item => item.id !== itemId);
      publishSafe(entry);
    },
    /** 「今すぐやり直す」。失敗の回数・待ち時間・止めた印・案内を戻し、次の周期の確認から始められるようにする。 */
    retryNow(entry) {
      const record = entry.record;
      if (record.handoff) return;
      delete record.handoffFailures; delete record.handoffRetryAt; delete record.handoffHalted; delete record.handoffNotice;
      entry.handoffBackoffUntil = 0; entry.handoffMeasuredAt = 0;
      publishSafe(entry);
    },
    dismissNotice(entry) {
      if (!entry.record.handoffNotice) return;
      delete entry.record.handoffNotice;
      publishSafe(entry);
    },
    /** 画面へ出す値。記録の生の項目（依頼の識別子など）は出さず、段階と預かった文だけを出す。 */
    view(entry) {
      const record = entry.record;
      return {
        handoff: record.handoff ? { phase: record.handoff.phase, startedAt: record.handoff.startedAt } : null,
        handoffNotice: record.handoffNotice || null,
        handoffNoticeAt: Number.isFinite(record.handoffNoticeAt) ? record.handoffNoticeAt : null,
        handoffAutoStopped: (record.handoffFailures || 0) >= policy.MAX_HANDOFF_FAILURES,
        pendingTexts: (entry.pendingItems || []).map(({ id, text }) => ({ id, text })),
      };
    },
  };
}

module.exports = { createHandoffSteps, HANDOFF_KEYS, MEASURE_INTERVAL_MS, DELIVERY_REASONS };
