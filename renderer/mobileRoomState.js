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

  // ─── 返事の送信 ───────────────────────────────────────────────────────────
  /** 本体が二重送信を見分ける識別番号（UUID）。http の画面でも使えるように、getRandomValues だけで作る。 */
  function requestId(random) {
    const bytes = random.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  /** 今回の送信の文と番号。直前に送った文と同じなら同じ番号にする（実は届いていた場合に、二重にならない）。 */
  const sendAttempt = (previous, text, random) => (previous && previous.text === text ? previous : { text, id: requestId(random) });
  /**
   * 送信の結果。本体が断ったと分かるものだけを失敗にし、応答が届かない・本体の中で失敗したものは、届いたか分からないとする。
   * full はスレッドが記録の上限（何度送っても入らない）、deleted はスレッドが削除済み。登録が無い場合（not-registered）はここへ来ない。
   * @returns {'sent'|'failed'|'full'|'deleted'|'too-large'|'invalid'|'unknown'}
   */
  function sendOutcome(result) {
    if (result.data && result.data.ok === true) return 'sent';
    if (result.status === 413 || result.code === 'message-too-large') return 'too-large';
    if (result.code === 'message-invalid') return 'invalid';
    if (result.code === 'thread-full') return 'full';
    if (result.code === 'thread-not-found') return 'deleted';
    return result.status >= 400 && result.status < 500 ? 'failed' : 'unknown';
  }
  // 本体が受け付ける文の上限（utils/paneSend.js の validateMessage）。
  const MAX_TEXT_CHARS = 4000;
  const MAX_TEXT_BYTES = 8192;
  /** 本体に送る前に分かる、長すぎる文。文字はコードポイントで、大きさは UTF-8 のバイト数で数える。 */
  function tooLong(text) {
    let chars = 0, bytes = 0;
    for (const char of text) {
      const code = char.codePointAt(0);
      chars += 1;
      bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    }
    return chars > MAX_TEXT_CHARS || bytes > MAX_TEXT_BYTES;
  }
  /**
   * 返事の入力欄を出せない理由。出せるなら null。一時停止と往復の上限はパソコンの相談ルームと同じ条件で、
   * 加えて、届けられる常駐エージェントがいないとき（定義が無い・全員停止中）も出さない。
   * @returns {null|'paused'|'limit'|'no-agents'|'all-stopped'|'all-stop-unconfirmed'}
   */
  function blockedReason(thread, agents) {
    if (thread.paused) return 'paused';
    if (thread.limitReached && !thread.replyCount) return 'limit';
    if (!agents) return null; // 定義を読めないときは、本体の判断に任せる
    if (!agents.length) return 'no-agents';
    if (!agents.every(agent => agent.stopped)) return null;
    // 停止を確かめられていない常駐があるときは、「停止中」と言い切らない。
    return agents.some(agent => agent.stopUnconfirmed) ? 'all-stop-unconfirmed' : 'all-stopped';
  }
  /** 本体に聞かずに決まる案内。聞く必要があれば null（条件はパソコンの相談ルームと同じ）。 */
  function localHint(text, replyCount, agentCount) {
    if (replyCount || text.includes('@')) return null;
    if (text) return 'この発言には @名前 がないため、誰にも届きません。';
    return agentCount ? '届けたい相手を選んでください。' : '届けたい相手に @名前 を付けてください。';
  }
  /** 本体に届く相手を聞いた結果の案内。data は応答の本文（取得できなければ undefined）。 */
  function previewHint(data) {
    if (!data || !Array.isArray(data.recipients)) return '宛先を確認できません。';
    if (!data.recipients.length) return 'この発言は誰にも届きません。名前や停止状態を確認してください。';
    return `${data.recipients.join(' と ')} に届きます。${data.count ? `${data.count} 件が返事済みになります。` : ''}`;
  }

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
    reply: oneOf(null, 'waiting', 'answered', 'dismissed', 'paused', 'ended'), replyName: value => value === null || isText(value), limit: isFlag, notes: listOf(isText),
    waits: listOf(shape({ text: isText, automatic: isFlag, highlight: isFlag })), noReply: listOf(isText),
    images: listOf(shape({ id: isId, name: isText })) });
  const isPage = shape({ rev: isRev, previewRev: isRev, messages: listOf(isMessage),
    agents: value => value === null || listOf(shape({ name: isText, stopped: isFlag }))(value),
    thread: shape({ id: isId, title: isText, paused: isFlag, limitReached: isFlag, messageCount: isCount, otherCount: isCount, replyCount: isCount }) });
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

  return { requestId, sendAttempt, sendOutcome, tooLong, blockedReason, localHint, previewHint, target, targetFromSearch, parseRead, unreadOf, isThreadList, isThreadPage, judgeThreadResponse, mergeOlder, atBottom, listTime };
});
