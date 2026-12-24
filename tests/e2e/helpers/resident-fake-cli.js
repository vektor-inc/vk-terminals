const fs = require('node:fs');
const path = require('node:path');

// 常駐エージェントの E2E で使う偽の CLI（claude / codex）と定義ファイルを、隔離した HOME へ置く。
// 偽 CLI は、起動の記録（launches.jsonl）を残し、入力に応じて画面を描く。
//   - 'work' を受け取ると、約 6 秒のあいだ出力を続ける（処理中の状態を作る）
//   - 'draft' を受け取ると、入力枠に書きかけを残す
//   - 'kill-shell' を受け取ると、親のシェルを終了させる（常駐ペインの終了と復旧を作る）
// 入力待ちは偽の画面ではなく、POST /api/set-status の外部権威フラグで作る。
const SOURCE = `#!${process.execPath}
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const args = process.argv.slice(2), engine = path.basename(process.argv[1]);
if (args.includes('--help')) { console.log('--system-prompt-snapshot'); process.exit(0); }
if (args[0] === 'app-server') {
  require('readline').createInterface({input:process.stdin}).on('line', line => { const v=JSON.parse(line); if(v.id) console.log(JSON.stringify({id:v.id,result:v.id===2?{model:'gpt-5.4',activePermissionProfile:{id:JSON.parse(args.find(a=>a.startsWith('default_permissions=')).split('=').slice(1).join('=')),extends:null},sandbox:{type:'readOnly'},approvalPolicy:'never'}:{}})); });
} else {
const resident = args.includes('--append-system-prompt-file') || args.some(a=>a.startsWith('developer_instructions='));
if (!resident) { setInterval(()=>{},1000); } else {
let id = args.includes('--resume') ? args[args.indexOf('--resume')+1] : args.includes('--session-id') ? args[args.indexOf('--session-id')+1] : crypto.randomUUID();
const dir=path.join(process.env.HOME,'.claude/projects',process.cwd().replace(/[^a-zA-Z0-9]/g,'-'));fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,id+'.jsonl'),'{}');
fs.appendFileSync(path.join(process.env.HOME,'launches.jsonl'),JSON.stringify({engine,args,id,pid:process.pid,cwd:process.cwd(),name:process.env.RESIDENT_NAME||''})+'\\n');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let typed = '';
function draw(text='') { process.stdout.write('\\x1b[?2004h\\x1b[2J\\x1b[H' + 'FAKE-RESIDENT id=' + id + ' cols=' + process.stdout.columns + (engine === 'claude' ? '\\x1b[2;1H────────────────────' : '') + '\\x1b[3;1H❯ ' + (text || '\\x1b[2mAsk anything\\x1b[22m') + '\\r\\n────────────────────\\r\\n? for shortcuts\\x1b[3;' + (3+text.length) + 'H'); }
process.stdout.on('resize',()=>draw(typed));
draw();
process.stdin.on('data',data=>{
  const text = data.toString();
  if (data.includes(3)) process.exit(0);
  if (text.includes('kill-shell')) { const parent = Number(require('child_process').execFileSync('ps', ['-p', String(process.ppid), '-o', 'ppid='], { encoding: 'utf8' }).trim()); process.kill(parent, 'SIGKILL'); }
  if (text.includes('draft')) { typed = 'draft'; draw(typed); }
  if (text.includes('clear')) { typed = ''; draw(); }
  if (text.includes('work')) { let n = 0; const timer = setInterval(() => { process.stdout.write('\\r\\nworking ' + (++n)); if (n >= 30) clearInterval(timer); }, 200); }
});
setInterval(()=>{},1000);
}}
`;

/**
 * 偽の CLI と定義ファイルを置く。claude と codex の両方の名前で同じ偽 CLI を置き、PATH の先頭へ通す。
 *
 * @param {{tmpHome: string, configDir: string}} home 隔離した HOME と設定の置き場
 * @param {object[]} definitions 常駐エージェントの定義（engine は claude を使う）
 * @returns {void}
 */
function seedResidents({ tmpHome, configDir }, definitions) {
  const bin = path.join(tmpHome, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  for (const name of ['claude', 'codex']) fs.writeFileSync(path.join(bin, name), SOURCE, { mode: 0o755 });
  fs.writeFileSync(path.join(tmpHome, '.zshenv'), `export PATH='${bin}':$PATH\n`);
  fs.writeFileSync(path.join(configDir, 'resident-agents.json'), JSON.stringify({ version: 1, agents: definitions }));
}

/** 定義 1 件分。名前と役割だけ変えて使う。 */
function residentDefinition(id, name, role = '') {
  return { id, engine: 'claude', model: '', name, role, persona: '', knowledge: [] };
}

/** 偽 CLI が残した起動の記録を読む。 */
function readLaunches(home) {
  try { return fs.readFileSync(path.join(home, 'launches.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)); } catch { return []; }
}

module.exports = { seedResidents, residentDefinition, readLaunches };
