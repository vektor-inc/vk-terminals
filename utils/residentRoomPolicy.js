'use strict';
// 相談ルーム（#734）の、往復の上限の設定値。状態は持たない。
// 設定は residentHandoffThresholdPercent（utils/residentHandoffPolicy.js）と同じ形: 選択肢の値だけを受け付け、不正な値は既定として扱う。

const ROUNDS_CHOICES = Object.freeze([3, 5, 10, 20, 30]);
const DEFAULT_MAX_ROUNDS = 10;

/**
 * 設定値を、往復の上限の選択肢へ丸める。選択肢にない値・数でない値は既定の 10。
 * @param {*} value 設定の値（数、または数字だけの文字列）
 * @returns {number}
 */
function normalizeMaxRounds(value) {
  const number = typeof value === 'string' && /^\d{1,3}$/.test(value) ? Number(value) : value;
  return ROUNDS_CHOICES.includes(number) ? number : DEFAULT_MAX_ROUNDS;
}

/**
 * 1 往復は、常駐のメンション付き発言 2 件。上限に当たるまでに記録できる、そのような発言の件数を返す。
 * @param {*} rounds 往復の上限（設定値）
 * @returns {number}
 */
function maxCountedMessages(rounds) {
  return normalizeMaxRounds(rounds) * 2;
}

module.exports = { ROUNDS_CHOICES, DEFAULT_MAX_ROUNDS, normalizeMaxRounds, maxCountedMessages };
