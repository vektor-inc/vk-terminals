'use strict';
// 端末への入力を固定している間に、端末へ通してよい「端末が自動で返す文字」の形。起動し直しの固定（#840）と引き継ぎの固定（#731）が使う。
// 利用者の入力と区別できるように、中身の形まで確かめる。固定していない入口が使う判定（terminalUserInput.js）とは分ける。

// 端末の問い合わせへの返事。
const REPLY = [
  '\\x1b\\[\\??\\d+;\\d+R',
  '\\x1b\\[\\??\\d+;\\d+\\$y',
  '\\x1b\\[0n',
  '\\x1b\\[[?>=][0-9;]*c',
  '\\x1b\\[\\?[0-9;]*u',
  '\\x1b\\](?:10|11);rgb:[0-9a-fA-F]{1,4}(?:/[0-9a-fA-F]{1,4}){2}(?:\\x07|\\x1b\\\\)',
].join('|');
// フォーカス・マウスの通知。
const NOTIFICATION = [
  '\\x1b\\[[IO]',
  '\\x1b\\[<\\d+;\\d+;\\d+[Mm]',
  '\\x1b\\[M[^\\x00-\\x1f\\x7f]{3}',
].join('|');

/**
 * 入力の全部が端末の返事と通知だけなら、1 つずつに分けて返す。ほかの文字が 1 つでも混ざっていれば null。
 * @param {string} data 端末への入力
 * @returns {{text: string, reply: boolean}[]|null}
 */
function splitTerminalReports(data) {
  const pattern = new RegExp(`(${REPLY})|(${NOTIFICATION})`, 'y');
  const reports = [];
  for (let at = 0; at < data.length; at = pattern.lastIndex) {
    pattern.lastIndex = at;
    const match = pattern.exec(data);
    if (!match) return null;
    reports.push({ text: match[0], reply: match[1] !== undefined });
  }
  return reports;
}

module.exports = { splitTerminalReports };
