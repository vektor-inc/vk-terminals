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
  return !!field && !(engine === 'codex' && isCodexChoiceMenu(snapshot, field.text));
}

// Codex は、ログインなどの番号付きの選択肢にも、入力欄と同じ「›」の印を出す。番号で始まる入力文と区別するため、
// 「›」の行が番号で始まり、前後にほかの番号の選択肢か、選択画面の操作案内があるときだけ、選択画面と扱う。
// 番号付きの複数行の入力は区別できないため、選択画面の側（確かめられていない）にする。
function isCodexChoiceMenu(snapshot, text) {
  const number = Number(/^(\d+)\.\s/.exec(text)?.[1]);
  if (!number) return false;
  const lines = snapshot.lines.map(line => line.text);
  const at = lines.findLastIndex(line => line.startsWith('›'));
  const previous = new RegExp(`^\\s+${number - 1}\\.\\s`);
  const below = /^\s+\d+\.\s|^\s*(?:press\s+)?(?:enter|esc)\s+to\s+(?:continue|confirm|select|submit|cancel|exit|go back)\b/i;
  return lines.slice(at + 1).some(line => below.test(line)) || (number > 1 && lines.slice(0, at).some(line => previous.test(line)));
}

/** ペインの画面を取って確かめる。画面を取れないときは false。 */
async function checkInputAccepted({ screen, termId, engine }) {
  try { return isInputAccepted(await screen(termId), engine); } catch (error) {
    console.warn('Resident input check:', error.message);
    return false;
  }
}

module.exports = { isInputAccepted, checkInputAccepted };
