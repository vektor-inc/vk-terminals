const fs = require('node:fs');
const path = require('node:path');
const { createInputReader } = require('./fake-input-reader');

// 会話の引き継ぎ（#731）の E2E で使う偽の Claude CLI。resident-fake-cli.js との違いは、会話の記録（assistant の応答と使用量）を書くこと。
//   - 'bigturn' を送ると、使用量の大きい応答を会話の記録へ書く（会話が長くなった状態を作る）
//   - 要点の依頼の固定文を送ると、依頼ごとの識別子で囲んだ要点を応答として書く（HANDOFF_MODE=silent なら何も書かない）。HANDOFF_SUMMARY_HOLD を指定すると、ホームに release-summary が置かれるまで返答を待つ（指定しなければ、すぐ返す）
//   - 起動の最後の引数が要点のファイルを指す最初の発言なら、要点のファイルの末尾の完了印を末尾に付けた小さな応答を書く（HANDOFF_FIRST_DELAY_MS で遅らせる。HANDOFF_FIRST_TOKENS で応答の使用量を変える。HANDOFF_FIRST_EXIT_MS を指定すると、応答せずにその時間後に終了する）
// 送られた文は submitted.jsonl、起動は launches.jsonl に残す。
const SOURCE = `#!${process.execPath}
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const args = process.argv.slice(2);
if (args.includes('--help')) { console.log('--system-prompt-snapshot'); process.exit(0); }
const home = process.env.HOME;
const resident = args.includes('--append-system-prompt-file');
if (!resident) { setInterval(()=>{},1000); } else {
const id = args.includes('--resume') ? args[args.indexOf('--resume')+1] : args.includes('--session-id') ? args[args.indexOf('--session-id')+1] : crypto.randomUUID();
const dir = path.join(home,'.claude/projects',process.cwd().replace(/[^a-zA-Z0-9]/g,'-')); fs.mkdirSync(dir,{recursive:true});
const file = path.join(dir,id+'.jsonl');
if (!fs.existsSync(file)) fs.writeFileSync(file,'{}\\n');
const last = args[args.length-1];
const first = typeof last === 'string' && /\\.handoff /.test(last) ? last : null;
fs.appendFileSync(path.join(home,'launches.jsonl'),JSON.stringify({args,id,pid:process.pid,first})+'\\n');
function reply(text, tokens) {
  fs.appendFileSync(file, JSON.stringify({type:'assistant',message:{id:crypto.randomUUID(),role:'assistant',content:[{type:'text',text}],stop_reason:'end_turn',usage:{input_tokens:tokens,cache_creation_input_tokens:0,cache_read_input_tokens:0}}})+'\\n');
}
if (first) {
  // 実際の記録と同じく、最初のターンは利用者の発言（要点を読む指示）から始まる。
  fs.appendFileSync(file, JSON.stringify({type:'user',message:{role:'user',content:[{type:'text',text:first}]}})+'\\n');
  // 新しい会話の最初の応答を遅らせる・応答せずに終了する（段階 2/2 の時間を作る）。
  if (process.env.HANDOFF_FIRST_EXIT_MS) setTimeout(() => process.exit(1), Number(process.env.HANDOFF_FIRST_EXIT_MS));
  else setTimeout(() => {
    // 要点のファイルを読み、末尾にある完了印の行を、最後の返答の末尾にそのまま書く（HANDOFF_NO_ACK なら、読んだふりだけで印は書かない）。
    let mark = '';
    try {
      const file = first.split(' ').find(part => part.endsWith('.handoff'));
      mark = (new RegExp('（引き継ぎ済み [0-9a-f]{8}）').exec(fs.readFileSync(file, 'utf8')) || [''])[0];
    } catch (error) { mark = ''; }
    reply('引き継ぎました。' + (process.env.HANDOFF_NO_ACK ? '' : String.fromCharCode(10) + mark), Number(process.env.HANDOFF_FIRST_TOKENS || 20000));
  }, Number(process.env.HANDOFF_FIRST_DELAY_MS || 0));
}
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let typed = '';
let frozen = false;
// 実際の Claude Code と同じ並び（入力枠・罫線・フッター）で描き、入力の判定が使えるようにする。長い入力は、全角を 2 桁として折り返した行ごとに置く。
function draw() {
  const terminalCols = process.stdout.columns || 80;
  const cols = Math.max(1, terminalCols - 3);
  let rows = [''];
  let width = 0;
  for (const ch of typed) { if (ch === '\\n') { rows.push(''); width = 0; continue; } const w = ch.charCodeAt(0) > 0x2e7f ? 2 : 1; if (width + w > cols) { rows.push(''); width = 0; } rows[rows.length - 1] += ch; width += w; }
  // 実際の CLI と同じく、罫線とフッターは画面の下に固定し、入力が増えると上へ伸ばす（本文の照合が、フッターの位置の違いで外れないように）。
  const total = process.stdout.rows || 24;
  rows = rows.slice(-Math.max(1, total - 3));
  const first = total - 1 - rows.length;
  let out = '\x1b[?2004h\x1b[2J\x1b[H' + 'FAKE-HANDOFF id=' + id;
  // 入力域の直上にも罫線を置き、会話本文と区別する。
  out += '\x1b[' + (first - 1) + ';1H\x1b[2K' + '─'.repeat(terminalCols);
  rows.forEach((row, index) => { out += '\x1b[' + (first + index) + ';1H' + (index === 0 ? '❯ ' : '  ') + (typed ? row : '\x1b[2mAsk anything\x1b[22m'); });
  out += '\x1b[' + (total - 1) + ';1H' + '─'.repeat(terminalCols) + '\x1b[' + total + ';1H  ? for shortcuts';
  out += '\x1b[' + (total - 2) + ';' + (3 + width) + 'H';
  process.stdout.write(out);
}
draw();
process.stdout.on('resize', draw);
// 貼り付けの印や多バイト文字が data イベントをまたいでも読めるように、相談ルームの偽 CLI と同じ読み取りを使う。
${createInputReader}
function type(ch) {
  if (ch === '\\x15') typed = '';
  else if (ch === '\\r') {
    let sent = typed; typed = '';
    // アプリが書いた依頼を読み、実 CLI と同じ内容を処理する。
    if (sent.startsWith('次のファイルの依頼に従ってください: ')) {
      sent = fs.readFileSync(JSON.parse(sent.slice('次のファイルの依頼に従ってください: '.length)), 'utf8');
    }
    fs.appendFileSync(path.join(home,'submitted.jsonl'), JSON.stringify({id, text: sent})+'\\n');
    const request = /<<<VK_HANDOFF_BEGIN ([0-9a-f-]+)>>>/.exec(sent);
    if (request && process.env.HANDOFF_MODE !== 'silent') {
      const summarize = () => reply('<<<VK_HANDOFF_BEGIN ' + request[1] + '>>>\\n進行中: テスト用の要点です。\\n<<<VK_HANDOFF_END ' + request[1] + '>>>', 150000);
      // テストが段階 1/2 の間に画面を操作できるように、合図のファイルが置かれるまで返答を待つ。
      if (!process.env.HANDOFF_SUMMARY_HOLD) summarize();
      else { const timer = setInterval(() => { if (fs.existsSync(path.join(home, 'release-summary'))) { clearInterval(timer); summarize(); } }, 100); }
    } else if (sent.includes('bigturn')) reply('長い応答', 150000);
  } else if (ch >= ' ') typed += ch;
}
const readInput = createInputReader({ onPaste: text => { for (const ch of text) type(ch); }, onKey: type });
let tail = '';
process.stdin.on('data', data => {
  if (data.includes(3)) process.exit(0);
  // 依頼の貼り付け途中に入力が止まった状態を再現する。開始の印は、data イベントをまたいでも見つける。
  const seen = tail + data.toString('latin1'); tail = seen.slice(-5);
  if (!fs.existsSync(path.join(home, 'freeze-handoff'))) frozen = false;
  if (frozen) return;
  if (fs.existsSync(path.join(home, 'freeze-handoff')) && seen.includes('\\x1b[200~')) frozen = true;
  readInput(data);
  // 停止が始まった data イベントの分までを画面に映す。貼り付けの途中の状態を残すと、停止を解いた後の打鍵が画面に出ない。
  if (frozen) readInput.interrupt();
  draw();
});
setInterval(()=>{},1000);
}
`;

/** 偽の Claude CLI と定義ファイルを置く。 */
function seedHandoffResident({ tmpHome, configDir }, definition) {
  const bin = path.join(tmpHome, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'claude'), SOURCE, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'codex'), SOURCE, { mode: 0o755 });
  fs.writeFileSync(path.join(tmpHome, '.zshenv'), `export PATH='${bin}':$PATH\n`);
  fs.writeFileSync(path.join(configDir, 'resident-agents.json'), JSON.stringify({ version: 1, agents: [definition] }));
}

function readJsonLines(file) {
  try { return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); } catch { return []; }
}

module.exports = { seedHandoffResident, readJsonLines };
