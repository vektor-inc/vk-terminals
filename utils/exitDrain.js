'use strict';

/**
 * 終了の直前の待ち合わせ。期限つきで待つ処理と、終わるまで待つ処理を分けて待つ。
 * 片方が失敗しても、もう片方の待ちは打ち切らない。戻り値は reject しない。
 *
 * @param {object} deps
 * @param {Function} deps.limited limitMs を超えたら待つのをやめる処理
 * @param {Function} deps.unlimited 終わるまで待つ処理（自身が有限の時間で終わること）
 * @param {number} deps.limitMs
 * @param {Function} deps.onError 失敗の通知
 * @returns {Promise<void>}
 */
async function drainForExit({ limited, unlimited, limitMs, onError }) {
  const start = async work => work();
  const waiting = start(unlimited).catch(onError);
  const limit = new Promise(resolve => { setTimeout(resolve, limitMs).unref?.(); });
  await Promise.all([waiting, Promise.race([start(limited), limit]).catch(onError)]);
}

module.exports = { drainForExit };
