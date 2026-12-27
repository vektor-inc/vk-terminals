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
  /** URL の移動先。room=list は一覧。 */
  function targetFromSearch(search) {
    const params = new URLSearchParams(search);
    if (params.get('room') === 'list') return { list: true };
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

  // ─── 本体の応答の形 ───────────────────────────────────────────────────────
  // 描画と再取得で使う項目は、すべてここで型と範囲を定める。どれも値を文字列などへ変換せずに確かめ、欠けは受け付けない。
  // 本体が返す形は utils/residentRoomHttp.js。
  const MAX_SEQ = 1000; // 1 スレッドの発言の上限（utils/residentRoomCore.js の MAX_MESSAGES）
  const TONES = 8; // renderer/residentRoomModel.js の avatar() の色の数
  const REV = /^[a-f0-9]{40}$/;
  const isText = value => typeof value === 'string';
  const isFlag = value => typeof value === 'boolean';
  const isId = value => isText(value) && THREAD_ID.test(value);
  const isRev = value => isText(value) && REV.test(value);
  // 画面で日時として扱える数か（有限でも、範囲外の数は日時にできない）。
  const isDate = value => Number.isFinite(value) && Number.isFinite(new Date(value).getTime());
  const isSeq = value => Number.isSafeInteger(value) && value >= 1 && value <= MAX_SEQ;
  const oneOf = (...values) => value => values.includes(value);
  const listOf = check => value => Array.isArray(value) && value.every(check);
  const shape = fields => value => !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.entries(fields).every(([name, check]) => check(value[name]));

  const isThreadRow = shape({ id: isId, title: isText, updatedAt: isDate, otherCount: isCount, replyCount: isCount,
    deliveryWaitCount: isCount, noReplyCount: isCount, paused: isFlag, limitReached: isFlag });
  const isAvailableList = shape({ available: oneOf(true), hasAgents: isFlag, total: isCount, replyTotal: isCount,
    unreadable: isCount, threads: listOf(isThreadRow) });
  const isUnavailableList = shape({ available: oneOf(false), hasAgents: isFlag, reason: oneOf('owned-elsewhere', 'unavailable') });
  /** 一覧の応答が、画面に使える形か。 */
  const isThreadList = data => isAvailableList(data) || isUnavailableList(data);

  const isMessage = shape({ seq: isSeq, at: isDate, kind: oneOf('human', 'resident', 'system'), name: isText,
    tone: value => isCount(value) && value < TONES, text: isText, mentions: listOf(isText),
    reply: oneOf(null, 'waiting', 'answered', 'dismissed', 'paused', 'ended'), limit: isFlag, notes: listOf(isText),
    waits: listOf(shape({ text: isText, automatic: isFlag, highlight: isFlag })), noReply: listOf(isText),
    images: listOf(shape({ id: isId, name: isText })) });
  const isPage = shape({ rev: isRev, messages: listOf(isMessage),
    thread: shape({ id: isId, title: isText, paused: isFlag, limitReached: isFlag, messageCount: isCount, otherCount: isCount }) });
  /** 会話の応答が、指定したスレッドのもので、画面に使える形か。 */
  const isThreadPage = (data, id) => isPage(data) && data.thread.id === id;

  /**
   * 会話の応答の扱い。「変化なし」は、rev を送った差分取得で、同じ rev が返ったときだけ受け付ける。
   * それ以外は会話の本体が必要。
   * @returns {'unchanged'|'page'|'invalid'}
   */
  function judgeThreadResponse(data, id, sentRev) {
    if (data && data.unchanged === true && sentRev && data.rev === sentRev) return 'unchanged';
    return isThreadPage(data, id) ? 'page' : 'invalid';
  }
  /** 過去の分の応答は、持っていない発言を足すだけにする（持っている発言は、より新しい内容のため）。 */
  function mergeOlder(messages, older) {
    older.forEach(message => { if (!messages.has(message.seq)) messages.set(message.seq, message); });
  }
  /** 末尾まで見ているか（パソコンの相談ルームの既読の条件と同じ 48px）。 */
  const atBottom = box => box.scrollHeight - box.scrollTop - box.clientHeight <= 48;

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

  return { target, targetFromSearch, parseRead, unreadOf, isThreadList, isThreadPage, judgeThreadResponse, mergeOlder, atBottom, listTime };
});
