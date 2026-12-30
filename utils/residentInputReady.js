'use strict';
// 起動した AI が入力を受け付けたかを、ペインの画面から確かめる（#839。起動し直しの間の入力を扱う #840 でも使う）。
const { inputField } = require('./paneSend');

// Codex は、ログインなどの番号付きの選択肢にも、入力欄と同じ「›」の印を出す。画面の形からは番号で始まる入力文と
// 見分けきれないため、番号で始まる内容は、すべて確かめられていない側にする。入力欄が番号で始まらなくなれば確かめられる。
// どの行が入力欄かは inputField の判定だけを使い、ここでは画面の行を読み直さない。
const CODEX_NUMBERED_INPUT = /^\s*\d+\.(?:\s|$)/;

/**
 * 画面に、指定のエンジンの入力欄が出ているか。欄に文字があってもよい（Codex は番号で始まる内容を除く）。
 * エンジンの違う画面・貼り付けモードが無効・確認待ちの画面・読めない画面は false。
 * false は「受け付けていないと分かった」ではなく「確かめられていない」を表すため、呼び出し側は、あとで確かめ直す。
 * @param {object|null} snapshot requestPaneScreen の戻り値
 * @param {'claude'|'codex'} engine 起動した AI のエンジン
 */
function isInputAccepted(snapshot, engine) {
  if (!snapshot || snapshot.engine !== engine || snapshot.bracketedPaste !== true) return false;
  if (snapshot.structuralWaiting === true || snapshot.externalWaiting === true) return false;
  const field = inputField(snapshot);
  return !!field && !(engine === 'codex' && CODEX_NUMBERED_INPUT.test(field.text));
}

/**
 * 利用者が入力できる画面か（入力欄か、確認の選択肢が出ている）。起動し直しの間の入力を戻す判定に使う。
 * @param {object|null} snapshot requestPaneScreen の戻り値
 * @param {'claude'|'codex'} engine 起動した AI のエンジン
 */
function isInputOrChoiceShown(snapshot, engine) {
  return isInputAccepted(snapshot, engine) || (!!snapshot && snapshot.engine === engine && snapshot.structuralWaiting === true);
}

/** ペインの画面を取って確かめる。画面を取れないときは false。 */
async function checkInputAccepted({ screen, termId, engine }) {
  try { return isInputAccepted(await screen(termId), engine); } catch (error) {
    console.warn('Resident input check:', error.message);
    return false;
  }
}

module.exports = { isInputAccepted, isInputOrChoiceShown, checkInputAccepted };
