'use strict';
// 起動した AI が入力を受け付けたかを、ペインの画面から確かめる（#839。起動し直しの間の入力を扱う #840 でも使う）。
const { inputField } = require('./paneSend');

/**
 * 画面に、指定のエンジンの入力欄が出ているか。欄に文字があってもよい。
 * エンジンの違う画面・貼り付けモードが無効・確認の選択肢が出ている画面・読めない画面は false。
 * false は「受け付けていないと分かった」ではなく「確かめられていない」を表すため、呼び出し側は、あとで確かめ直す。
 * @param {object|null} snapshot requestPaneScreen の戻り値
 * @param {'claude'|'codex'} engine 起動した AI のエンジン
 */
function isInputAccepted(snapshot, engine) {
  if (!snapshot || snapshot.engine !== engine || snapshot.bracketedPaste !== true) return false;
  if (snapshot.structuralWaiting === true || snapshot.externalWaiting === true) return false;
  const field = inputField(snapshot);
  // Codex は、ログインなどの番号付きの選択肢にも、入力欄と同じ「›」の印を出す。
  return !!field && !(engine === 'codex' && /^\d+\.\s/.test(field.text));
}

/** ペインの画面を取って確かめる。画面を取れないときは false。 */
async function checkInputAccepted({ screen, termId, engine }) {
  try { return isInputAccepted(await screen(termId), engine); } catch (error) {
    console.warn('Resident input check:', error.message);
    return false;
  }
}

module.exports = { isInputAccepted, checkInputAccepted };
