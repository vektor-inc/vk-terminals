// スマホ画面の相談ルーム（issue #825）の、DOM を使わない計算。ブラウザと単体テストで共有する。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.VKMobileRoomState = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';
  const THREAD_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
  const isCount = value => Number.isSafeInteger(value) && value >= 0;

  /** 通知や履歴から受け取った移動先。確かめられないものは null。 */
  function target(thread, seq) {
    if (typeof thread !== 'string' || !THREAD_ID.test(thread)) return null;
    const number = typeof seq === 'string' && /^[1-9][0-9]{0,5}$/.test(seq) ? Number(seq) : seq;
    return Number.isSafeInteger(number) && number > 0 && number < 1000000 ? { thread, seq: number } : null;
  }
  function targetFromSearch(search) {
    const params = new URLSearchParams(search);
    return target(params.get('room'), params.get('seq'));
  }

  // 既読は「そのスレッドで読んだ、利用者以外の発言の数」。保存値が無いか壊れていれば null。
  function parseRead(text) {
    let value;
    try { value = JSON.parse(text); } catch (_) { return null; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return Object.fromEntries(Object.entries(value).filter(([id, count]) => THREAD_ID.test(id) && isCount(count)));
  }
  /** 一覧の 1 件の新着数。初回より後にできたスレッドは、記録が無いので全件が新着になる。 */
  const unreadOf = (thread, read) => (read ? Math.max(0, thread.otherCount - (read[thread.id] || 0)) : 0);

  const isThreadRow = t => !!t && typeof t.id === 'string' && THREAD_ID.test(t.id) && typeof t.title === 'string' && Number.isFinite(t.updatedAt)
    && [t.otherCount, t.replyCount, t.deliveryWaitCount, t.noReplyCount].every(isCount);
  /** 一覧の応答が、画面に使える形か。 */
  function isThreadList(data) {
    if (!data || typeof data !== 'object' || typeof data.hasAgents !== 'boolean') return false;
    if (data.available === false) return typeof data.reason === 'string';
    return data.available === true && isCount(data.total) && isCount(data.replyTotal) && isCount(data.unreadable)
      && Array.isArray(data.threads) && data.threads.every(isThreadRow);
  }
  const isStrings = list => Array.isArray(list) && list.every(item => typeof item === 'string');
  const isMessage = m => !!m && Number.isSafeInteger(m.seq) && m.seq > 0 && Number.isFinite(m.at) && typeof m.text === 'string' && typeof m.name === 'string'
    && ['human', 'resident', 'system'].includes(m.kind) && isStrings(m.mentions) && isStrings(m.notes) && isStrings(m.noReply)
    && Array.isArray(m.waits) && m.waits.every(w => w && typeof w.text === 'string')
    && Array.isArray(m.images) && m.images.every(i => i && THREAD_ID.test(i.id) && typeof i.name === 'string');
  /** 会話の応答が、指定したスレッドのもので、画面に使える形か。 */
  function isThreadPage(data, id) {
    return !!data && !!data.thread && data.thread.id === id && typeof data.thread.title === 'string' && isCount(data.thread.otherCount)
      && isCount(data.thread.messageCount) && typeof data.rev === 'string' && Array.isArray(data.messages) && data.messages.every(isMessage);
  }

  /** 一覧の時刻。今日は時刻、昨日は「昨日 時刻」、それより前は「月/日 時刻」。 */
  function listTime(at, now) {
    const date = new Date(at), today = new Date(now);
    const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
    if (date.toDateString() === today.toDateString()) return time;
    const yesterday = new Date(now);
    yesterday.setDate(today.getDate() - 1);
    if (date.toDateString() === yesterday.toDateString()) return `昨日 ${time}`;
    const year = date.getFullYear() === today.getFullYear() ? '' : `${date.getFullYear()}/`;
    return `${year}${date.getMonth() + 1}/${date.getDate()} ${time}`;
  }

  return { target, targetFromSearch, parseRead, unreadOf, isThreadList, isThreadPage, listTime };
});
