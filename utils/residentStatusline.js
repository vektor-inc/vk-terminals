'use strict';
// 常駐エージェントの Claude Code へ差し込む statusline（#731）。Claude Code から単独で起動されるため、標準モジュールだけに頼る。
// 会話の量（context_window.used_percentage）だけを、本人だけが読める小さなファイルへ書き、画面には何も出さない。
// 入力の本文・パス・モデル名などは、保存も表示もしない。
const fs = require('node:fs');
const path = require('node:path');

const MAX_INPUT_BYTES = 1024 * 1024;
let body = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { body += chunk; if (Buffer.byteLength(body) > MAX_INPUT_BYTES) process.exit(0); });
process.stdin.on('end', () => {
  try {
    const target = process.argv[2];
    if (typeof target !== 'string' || !path.isAbsolute(target) || path.basename(target) !== 'context.json') return;
    const input = JSON.parse(body);
    const percent = input?.context_window?.used_percentage;
    const value = { percent: Number.isFinite(percent) ? percent : null, sessionId: typeof input?.session_id === 'string' ? input.session_id.slice(0, 64) : null, at: Date.now() };
    const temporary = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: 'w' });
    fs.renameSync(temporary, target);
  } catch (_) { /* 画面を壊さないため、失敗しても何も出さない。会話の記録からの計算に切り替わる。 */ }
});
