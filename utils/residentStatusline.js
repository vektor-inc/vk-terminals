'use strict';
// 常駐エージェントの Claude Code へ差し込む statusline（#731）。Claude Code から単独で起動されるため、標準モジュールだけに頼る。
// 会話の量（context_window.used_percentage）だけを、本人だけが読める小さなファイルへ書き、画面には何も出さない。
// 入力の本文・パス・モデル名などは、保存も表示もしない。
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const trusted = require('./trustedPath');

const MAX_INPUT_BYTES = 1024 * 1024;

/**
 * 値を target へ書く。専用フォルダとその親が信頼できる実体であることを確かめ、確かめた実体のパスの下へ、予測できない名前の一時ファイルを排他的に作って置き換える。
 * 置き換え先が通常ファイル以外（リンクなど）なら書かない。
 * @returns {boolean} 書いたか
 */
function writeContext(target, value) {
  if (typeof target !== 'string' || !path.isAbsolute(target) || path.basename(target) !== 'context.json') return false;
  const directory = trusted.trustedDirectory(path.dirname(path.dirname(target)), [path.basename(path.dirname(target))]);
  if (!directory) return false;
  const real = path.join(directory, 'context.json');
  try { if (!fs.lstatSync(real).isFile()) return false; } catch (error) { if (error.code !== 'ENOENT') return false; }
  const temporary = path.join(directory, `.context-${crypto.randomUUID()}.tmp`);
  let created = false;
  try {
    const descriptor = fs.openSync(temporary, 'wx', 0o600);
    created = true;
    try { fs.writeFileSync(descriptor, JSON.stringify(value)); } finally { fs.closeSync(descriptor); }
    fs.renameSync(temporary, real);
    created = false;
    return true;
  } finally { if (created) fs.rmSync(temporary, { force: true }); }
}

function main() {
  let body = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { body += chunk; if (Buffer.byteLength(body) > MAX_INPUT_BYTES) process.exit(0); });
  process.stdin.on('end', () => {
    try {
      const input = JSON.parse(body);
      const percent = input?.context_window?.used_percentage;
      writeContext(process.argv[2], { percent: Number.isFinite(percent) ? percent : null, sessionId: typeof input?.session_id === 'string' ? input.session_id.slice(0, 64) : null, at: Date.now() });
    } catch (_) { /* 画面を壊さないため、失敗しても何も出さない。会話の記録からの計算に切り替わる。 */ }
  });
}

if (require.main === module) main();
module.exports = { writeContext };
