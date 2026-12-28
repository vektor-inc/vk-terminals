const fs = require('node:fs');
const path = require('node:path');
const { readJsonLines } = require('./resident-pane-access-cli');

// 常駐エージェント同士の相談ルーム（#734）の E2E で使う偽の CLI（claude / codex）を、隔離した HOME へ置く。
// resident-pane-access-cli.js（#732）の常駐の動きに、入力欄を足したもの。
//   - 起動引数の MCP サーバー設定から MCP サーバーを起動し、HOME の trigger.json（{as: 常駐の名前, steps: [{tool, args}]}）の手順で、ツールを呼ぶ。結果は HOME の room-results.json（先頭の pid は、呼び出した CLI のプロセス）。
//   - room-received.jsonl の display は、Enter の直前の入力欄の見え方（plain: そのまま・clipped: Codex の縦スクロール・folded: 1 行に折り畳み）。
//   - 入力欄を描く（Claude Code は ❯ と罫線とフッター、Codex は › と下 2 行）。貼り付けを入力欄へ映し、Enter で受け取った文を room-received.jsonl（{name, text}）に残して欄を空にする。
//     本物の CLI と同じく、アプリが貼り付けた文だけが入力欄に入る。偽 CLI 同士が互いのペインへ書き込むことはない。
const SOURCE = `#!${process.execPath}
const fs = require('fs'), path = require('path'), crypto = require('crypto'), cp = require('child_process');
const args = process.argv.slice(2), engine = path.basename(process.argv[1]), home = process.env.HOME;
if (args.includes('--help')) { console.log('--system-prompt-snapshot'); process.exit(0); }
if (args[0] === 'app-server') {
  require('readline').createInterface({input:process.stdin}).on('line', line => { const v=JSON.parse(line); if(v.id) console.log(JSON.stringify({id:v.id,result:v.id===2?{model:'gpt-5.4',activePermissionProfile:{id:JSON.parse(args.find(a=>a.startsWith('default_permissions=')).split('=').slice(1).join('=')),extends:null},sandbox:{type:'readOnly'},approvalPolicy:'never'}:{}})); });
} else {
fs.appendFileSync(path.join(home,'launches.jsonl'),JSON.stringify({engine,args,pid:process.pid})+'\\n');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
const id = args.includes('--resume') ? args[args.indexOf('--resume')+1] : args[0]==='resume' ? args[1] : args.includes('--session-id') ? args[args.indexOf('--session-id')+1] : crypto.randomUUID();
if (engine === 'claude') { const dir=path.join(home,'.claude/projects',process.cwd().replace(/[^a-zA-Z0-9]/g,'-'));fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,id+'.jsonl'),'{}'); }
else { const dir=path.join(home,'.codex/sessions/2026/12/18');fs.mkdirSync(dir,{recursive:true});const fd=fs.openSync(path.join(dir,'rollout-2026-12-18T00-00-00-'+id+'.jsonl'),'a');fs.writeSync(fd,JSON.stringify({type:'session_meta',payload:{id,source:'cli'}})+'\\n'); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
${createInputReader}
// 自分の名前は、起動引数が指す指示ファイルから読む（常駐が複数いても、呼び出しの手順を受け取るのは名前の合うものだけ）。
function myName() {
  let file;
  if (engine === 'claude') file = args[args.indexOf('--append-system-prompt-file') + 1];
  else { const text = JSON.parse(args.find(a => a.startsWith('developer_instructions=')).slice('developer_instructions='.length)); file = JSON.parse(text.match(/is in (".*?[^\\\\]")\\./)[1]); }
  return (fs.readFileSync(file, 'utf8').match(/^名前: (.*)$/m) || [])[1];
}
const name = myName();
let typed = ''; let folded = null; let pasteCount = 0; let display = 'plain';
// 入力枠は画面の下に固定する。Claude Code は枠の下に罫線と案内、Codex は枠の下に空行と案内（最後の 2 行）。
const widthOf = text => [...text].reduce((n, c) => n + (c.charCodeAt(0) > 0x2e80 ? 2 : 1), 0);
// 貼り付けを 1 行に折り畳む基準。
//   Claude Code: 3 行を超える（4 行以上）か、800 文字を超えたら折り畳む（公式の端末設定 https://code.claude.com/docs/en/terminal-config#paste-large-content）。採取記録とも合う（3 行の claude-paste.json は展開、+24 lines の claude-long-paste.json は折り畳み）。行は、改行で分けた行の数。
//   Codex: 1,000 文字を超えたら折り畳む（codex-rs/tui の chat_composer.rs の基準。記録は 2,225・2,915 文字の折り畳みと短い本文の展開まで）。
const foldsPaste = text => engine === 'claude' ? text.split('\\n').length > 3 || [...text].length > 800 : [...text].length > 1000;
const asking = () => fs.existsSync(path.join(home, 'prose-waiting'));
let asked = asking();
setInterval(() => { if (asked !== asking()) { asked = asking(); draw(); } }, 300);
const draw = () => {
  // 貼り付けの表示は、採取記録（tests/fixtures/pane-send。説明は docs/specification-pane-send.md）に合わせる。折り畳まない文は、画面の幅で折り返す。
  const cols = process.stdout.columns || 80;
  const wrap = line => { const out = ['']; let width = 0; for (const c of line) { const w = widthOf(c); if (width + w > cols - 3) { out.push(''); width = 0; } out[out.length - 1] += c; width += w; } return out; };
  let rows = folded ? [folded] : typed ? typed.split('\\n').flatMap(wrap) : [''];
  const total = process.stdout.rows || 24;
  // Codex は、入力欄の高さに収まらない分を縦にスクロールし、見えている先頭行の右端に ↑ を出して末尾側だけを見せる（codex-envelope-paste.json）。
  // 入力欄の高さは、記録の 35 行の端末で 19 行（13〜31 行目）。端末の行数との関係は記録が 1 点だけで未確認のため、端末が低くなった分だけ入力欄も低くなる（行数 - 16 行、最大 19 行、最小 3 行）と仮置きする。
  const codexMax = Math.max(3, Math.min(19, total - 16));
  const clipped = engine === 'codex' && rows.length > codexMax;
  if (clipped) rows = rows.slice(-codexMax);
  display = folded ? 'folded' : clipped ? 'clipped' : 'plain';
  // Claude Code の入力欄は上へ伸びる。画面に収まらない分の見え方は記録が無く未確認のため、末尾側だけを描く。
  if (engine === 'claude') rows = rows.slice(-(total - 3));
  let out = '\\x1b[?2004h\\x1b[2J\\x1b[HFAKE-ROOM ' + name;
  // HOME に prose-waiting があるあいだは、入力欄の上に文章の問いかけを出す（アプリは「入力待ち」と判定する。選択肢や許可の確認ではない）。
  // 入力欄が上へ伸びても重ならない行に描く（重なると問いかけの文字が入力欄の中に残り、アプリが貼り付けた文を照合できない）。
  // 本物の CLI の返答と同じく、行頭に返答の印（Claude Code は ⏺、Codex は •）を付ける。印が無いと、起動し直したあとに前の画面と描き直した画面が
  // 並んだとき、前の画面の入力欄の案内文や書きかけが最後の利用者の発言と読まれ、問いかけが返答に数えられない（どちらが先に届くかで、結果が変わる）。
  if (asking()) out += '\\x1b[' + Math.max(2, Math.min(total - 6, total - rows.length - 4)) + ';1H' + (engine === 'claude' ? '⏺' : '•') + ' 続行しますか？';
  let cursorRow; let cursorColumn;
  if (engine === 'claude') {
    const start = total - 1 - rows.length;
    // 上枠は、複数行入力でもプロンプトの直上へ追従させる。
    out += '\\x1b[' + (start - 1) + ';1H\\x1b[2K' + '─'.repeat(Math.min(24, cols));
    out += '\\x1b[' + start + ';1H❯\\u00a0' + rows[0];
    rows.slice(1).forEach((row, i) => { out += '\\x1b[' + (start + 1 + i) + ';1H' + row; });
    out += '\\x1b[' + (total - 1) + ';1H' + '─'.repeat(Math.min(24, cols)) + '\\x1b[' + total + ';1H' + (folded ? '  paste again to expand' : '  ⏵⏵ bypass permissions on (shift+tab to cycle)');
    cursorRow = start + rows.length - 1; cursorColumn = (rows.length === 1 ? 3 : 1) + widthOf(rows[rows.length - 1]);
  } else {
    const start = total - 2 - rows.length;
    // 空の入力欄には、本物の Codex と同じく薄字の案内文を出す（tests/fixtures/pane-send/codex-empty.json）。行末の空白だけでは、起動し直したあとの画面の描き直しで残らず、書きかけと読まれる。
    out += '\\x1b[' + start + ';1H› ' + (rows.length === 1 && !rows[0] ? '\\x1b[2mAsk Codex to do anything\\x1b[22m' : rows[0]);
    if (clipped) out += '\\x1b[' + start + ';' + cols + 'H↑';
    rows.slice(1).forEach((row, i) => { out += '\\x1b[' + (start + 1 + i) + ';3H' + row; });
    out += '\\x1b[' + total + ';1H  100% context left';
    cursorRow = start + rows.length - 1; cursorColumn = 3 + widthOf(rows[rows.length - 1]);
  }
  process.stdout.write(out + '\\x1b[' + cursorRow + ';' + cursorColumn + 'H');
  // 入力欄へ描いた文。テストは、書きかけが描かれたことをここで確かめる。
  fs.writeFileSync(path.join(home,'room-input.txt'), typed);
};
draw(); process.stdout.on('resize', draw);
// 端末からの入力は、チャンクの境界で多バイト文字や貼り付けの印が分かれても壊さずに読む（本物の CLI と同じ）。
const readInput = createInputReader({
  onPaste: added => { const empty = !typed; typed += added; if (empty && foldsPaste(added)) folded = engine === 'claude' ? '[Pasted text #' + (++pasteCount) + ' +' + (added.split('\\n').length - 1) + ' lines]' : '[Pasted Content ' + [...added].length + ' chars]'; },
  onKey: ch => {
    if (ch === '\\r') { if (typed) fs.appendFileSync(path.join(home,'room-received.jsonl'), JSON.stringify({ name, engine, text: typed, display }) + '\\n'); typed = ''; folded = null; }
    else if (ch >= ' ') typed += ch;
  },
});
process.stdin.on('data', data => {
  if (data.includes(3)) process.exit(0);
  readInput(data);
  draw();
});
// 本物の CLI と同じく、起動引数の MCP サーバー設定から、MCP サーバーを起動する。
function serverConfig() {
  if (engine === 'claude') {
    const raw = args.find(a => a.startsWith('--mcp-config='));
    return raw ? Object.values(JSON.parse(raw.slice('--mcp-config='.length)).mcpServers)[0] : null;
  }
  const get = key => { const raw = args.find((a, i) => args[i-1] === '-c' && a.startsWith('mcp_servers.vk_terminals_panes.' + key + '=')); return raw ? raw.slice(raw.indexOf('=') + 1) : null; };
  const command = get('command'), list = get('args');
  return command ? { command: JSON.parse(command), args: JSON.parse(list), env: { ELECTRON_RUN_AS_NODE: '1' } } : null;
}
async function runSteps(steps) {
  const config = serverConfig();
  if (!config) { fs.writeFileSync(path.join(home,'room-results.json'), JSON.stringify({ noServer: true })); return; }
  const results = [];
  const child = cp.spawn(config.command, config.args, { env: { ...process.env, ...config.env }, stdio: ['pipe','pipe','inherit'] });
  let buffer = ''; const waiting = new Map();
  child.stdout.on('data', chunk => { buffer += chunk; let end; while ((end = buffer.indexOf('\\n')) >= 0) { const msg = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1); waiting.get(msg.id)?.(msg); } });
  let next = 1;
  const call = (method, params) => new Promise(resolve => { const id = next++; waiting.set(id, resolve); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n'); });
  await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '1' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\\n');
  results.push({ pid: process.pid, tools: (await call('tools/list', {})).result.tools.map(tool => tool.name) });
  for (const step of steps) {
    const reply = await call('tools/call', { name: step.tool, arguments: step.args });
    results.push({ tool: step.tool, isError: reply.result?.isError, body: reply.result ? JSON.parse(reply.result.content[0].text) : reply.error });
  }
  child.stdin.end(); child.kill();
  fs.writeFileSync(path.join(home,'room-results.json'), JSON.stringify(results));
}
setInterval(() => {
  const trigger = path.join(home, 'trigger.json');
  if (!fs.existsSync(trigger)) return;
  const request = JSON.parse(fs.readFileSync(trigger, 'utf8'));
  if (request.as !== name) return;
  fs.rmSync(trigger);
  runSteps(request.steps).catch(error => fs.writeFileSync(path.join(home,'room-results.json'), JSON.stringify({ error: String(error) })));
}, 300);
setInterval(() => {}, 1000);
}
`;

/**
 * 端末からの入力を読む。多バイト文字がチャンクの途中で分かれても、貼り付けの開始・終了の印（ESC [ 200 ~ / ESC [ 201 ~）が分かれても、元どおりに読む。
 * 待っている印の先頭に一致する末尾は、次のチャンクまで持ち越す。印に見えて違う並び（Esc だけ・矢印キーなど）は、次のチャンクで印でないと分かった時点で、ふつうのキーとして流す。
 * 偽 CLI のソースへ埋め込むため、この関数は外の変数を使わない。
 * @param {{onPaste: (text: string) => void, onKey: (char: string) => void}} handlers 貼り付けは 1 回分をまとめて、そのほかは 1 文字ずつ渡す
 * @returns {(data: Buffer|string) => void}
 */
function createInputReader({ onPaste, onKey }) {
  const START = '\x1b[200~';
  const END = '\x1b[201~';
  const decoder = new (require('string_decoder').StringDecoder)('utf8');
  let pasting = null;
  let held = '';
  const heldLength = (text, mark) => { for (let n = Math.min(mark.length - 1, text.length); n > 0; n -= 1) if (mark.startsWith(text.slice(-n))) return n; return 0; };
  return data => {
    let text = held + (typeof data === 'string' ? data : decoder.write(data));
    held = '';
    while (text) {
      if (pasting !== null) {
        const end = text.indexOf(END);
        if (end < 0) { const keep = heldLength(text, END); pasting += text.slice(0, text.length - keep); held = text.slice(text.length - keep); text = ''; }
        else { const body = pasting + text.slice(0, end); pasting = null; text = text.slice(end + END.length); onPaste(body); }
      } else {
        const start = text.indexOf(START);
        if (start < 0) { const keep = heldLength(text, START); for (const ch of text.slice(0, text.length - keep)) onKey(ch); held = text.slice(text.length - keep); text = ''; }
        else { for (const ch of text.slice(0, start)) onKey(ch); pasting = ''; text = text.slice(start + START.length); }
      }
    }
  };
}

/**
 * 偽の CLI と常駐の定義を置く。claude と codex の両方の名前で同じ偽 CLI を置き、PATH の先頭へ通す。
 * @param {{tmpHome: string, configDir: string}} home 隔離した HOME と設定の置き場
 * @param {object[]} definitions 常駐エージェントの定義
 */
function seedRoom({ tmpHome, configDir }, definitions) {
  const bin = path.join(tmpHome, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  for (const name of ['claude', 'codex']) fs.writeFileSync(path.join(bin, name), SOURCE, { mode: 0o755 });
  fs.writeFileSync(path.join(tmpHome, '.zshenv'), `export PATH='${bin}':$PATH\n`);
  fs.writeFileSync(path.join(configDir, 'resident-agents.json'), JSON.stringify({ version: 1, agents: definitions }));
}

/**
 * 偽 CLI の起動のうち、常駐の分。launches.jsonl には、launchAi で開く通常ペインの AI も残るため、常駐にだけ渡す指示の指定で見分ける。
 * @param {string} tmpHome 隔離した HOME
 * @returns {{engine: string, args: string[], pid: number}[]}
 */
function residentLaunches(tmpHome) {
  return readJsonLines(path.join(tmpHome, 'launches.jsonl'))
    .filter(item => item.args.includes('--append-system-prompt-file') || item.args.some(arg => arg.startsWith('developer_instructions=')));
}

module.exports = { seedRoom, createInputReader, residentLaunches };
