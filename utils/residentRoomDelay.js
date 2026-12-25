// 配達待ちの時刻・理由・操作条件を本体と画面で共有する。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.VKResidentRoomDelay = factory();
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';
  const GRACE = 3000, LONG = 300000;
  const reasons = Object.freeze({
    busy: 'は処理中のため、まだ届いていません。',
    waiting: 'は入力待ちのため、まだ届いていません。常駐ペインで確認してください。',
    'input-not-empty': 'の入力欄に書きかけの文字があるため、まだ届いていません。',
    handoff: 'は準備中のため、まだ届いていません。',
    starting: 'は準備中のため、まだ届いていません。',
    'not-found': 'は準備中のため、まだ届いていません。',
    error: 'は異常で停止しているため、まだ届いていません。',
    unknown: 'の状態を確認できないため、まだ届いていません。',
  });
  const reasonOf = reason => Object.hasOwn(reasons, reason) ? reason : null;
  const start = d => d.deliveryWaitAt || (d.noReply?.attempt > 1 ? d.noReply.requestedAt : d.at);
  const elapsed = (d, now) => Math.max(0, now - start(d));
  const long = (d, now) => elapsed(d, now) > LONG;
  const actionable = (reason, delayed) => ['waiting', 'error'].includes(reason) || (delayed && ['input-not-empty', 'unknown'].includes(reason));
  const automatic = reason => !reason || ['busy', 'handoff', 'starting', 'not-found'].includes(reason);
  function label(d, now) {
    if (!long(d, now)) return '配達待ち';
    const minutes = Math.floor(elapsed(d, now) / 60000);
    return `配達待ち（${minutes >= 60 ? `${Math.floor(minutes / 60)}時間` : ''}${minutes % 60}分経過）`;
  }
  const text = (name, reason) => `@${name} ${reasons[reasonOf(reason)] || 'にはまだ届いていません。'}`;
  return { GRACE, LONG, reasonOf, start, elapsed, long, actionable, automatic, label, text };
});
