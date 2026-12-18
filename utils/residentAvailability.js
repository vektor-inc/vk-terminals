'use strict';

/**
 * 常駐エージェントの処理がこの起動で動くかを返す。
 * 動かない起動では、画面が偽の「停止中」「起動中」を出さないよう理由も返す。
 *
 * @param {{platform: string, plain: boolean, setupShell: boolean}} env 起動環境
 * @returns {{supported: boolean, reason: ('windows'|'plain'|'setup-shell'|null)}} 動くか・動かない理由
 */
function residentAvailability({ platform, plain, setupShell }) {
  if (platform === 'win32') return { supported: false, reason: 'windows' };
  if (plain) return { supported: false, reason: 'plain' };
  if (setupShell) return { supported: false, reason: 'setup-shell' };
  return { supported: true, reason: null };
}

module.exports = { residentAvailability };
