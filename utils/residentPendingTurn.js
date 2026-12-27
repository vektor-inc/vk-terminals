'use strict';
// 常駐へ文を送ったあと、その応答が終わるまでを覚える（#827）。起動し直しは、覚えている間は始めない。
// 送った直後は入力欄が空になり、出力が無いまま前の画面が残ることがあるため、画面だけでは応答の完了を判断しない。
const { randomBytes } = require('node:crypto');

// 完了を観測できないまま待つ上限。直近の送信からの時間と、完了を確かめないまま送信が続いた場合の、最初の送信からの時間。
// 短くすると、会話の記録を読めない CLI の応答を途中で終了させる。無くすと、起動し直しが始まらなくなる。
const TURN_LIMIT_MS = 10 * 60_000;
const TURN_TOTAL_LIMIT_MS = 60 * 60_000;

/**
 * @param {object} context
 * @param {(record: object, text: string) => (() => boolean)|null} context.observe 送る前に呼び、応答の完了を確かめる関数を返す。観測できなければ null。
 * @param {() => number} context.now
 */
function createPendingTurns({ observe = () => null, now = Date.now } = {}) {
  // 応答を待っているか。起動（持ち主のトークン）が変わった・上限を超えた・完了を確かめたら、忘れて false。
  function pending(entry) {
    const turn = entry.pendingTurn;
    if (!turn) return false;
    let done = turn.token !== entry.token || now() - turn.at >= TURN_LIMIT_MS || now() - turn.since >= TURN_TOTAL_LIMIT_MS;
    if (!done && turn.completed) {
      try { done = turn.completed() === true; } catch (error) { console.warn('Resident turn observation:', error.message); }
    }
    if (done) entry.pendingTurn = null;
    return !done;
  }
  return {
    pending,
    /**
     * 文を書く前に呼ぶ。返した関数を、Enter を書いたときに呼ぶ（呼ばなければ、何も覚えない）。
     * @returns {() => void}
     */
    prepare(entry, text) {
      let completed = null;
      try { completed = observe(entry.record, text); } catch (error) { console.warn('Resident turn observation:', error.message); }
      return () => {
        const since = pending(entry) ? entry.pendingTurn.since : now();
        entry.pendingTurn = { token: entry.token, at: now(), since, completed };
      };
    },
  };
}

// 会話の記録と送った文の照合。貼り付けで変わりうる空白と改行は無視する。
const squish = value => String(value).replace(/\s+/g, '');

/**
 * 相談ルームの返事の見張り（residentRoomNoReply）と同じ読み取りで、送った文のターンが終わったかを確かめる。
 * @param {object} reader createResponseReader() の戻り値
 * @returns {(record: object, text: string) => (() => boolean)|null}
 */
function createTurnObserver(reader, { now = Date.now } = {}) {
  return (record, text) => {
    const observation = reader.prepare(record, randomBytes(6).toString('hex'), now());
    if (!observation) return null;
    const sent = squish(text);
    const match = input => squish(input).includes(sent);
    // 会話 ID が後から分かる CLI があるため、record は呼ぶたびに読む。
    return () => reader.read(observation, '', { match, conversationId: observation.conversationId || record.conversationId || '',
      at: now(), provisionalWaitMs: 5000 }).state === 'missing';
  };
}

module.exports = { createPendingTurns, createTurnObserver, TURN_LIMIT_MS, TURN_TOTAL_LIMIT_MS };
