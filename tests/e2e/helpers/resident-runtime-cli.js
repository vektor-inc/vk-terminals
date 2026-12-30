// resident-runtime.smoke.spec.js の偽 CLI と定義の置き方。入力の読み取りは tests/residentRuntimeFakeCli.test.js でも確かめる。
const fs = require('node:fs');
const path = require('node:path');
const { createInputReader } = require('./fake-input-reader');

const definition = engine => ({ id: 'resident-one', engine, model: engine === 'claude' ? 'sonnet' : 'gpt-5.4', name: 'Resident', role: 'ROLE_ALPHA $(touch sentinel)', persona: '丁寧', knowledge: [] });
const SOURCE = `#!${process.execPath}
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const args = process.argv.slice(2), engine = path.basename(process.argv[1]);
if (args.includes('--help')) { console.log('--system-prompt-snapshot'); process.exit(0); }
if (args[0] === 'app-server') {
  require('readline').createInterface({input:process.stdin}).on('line', line => { const v=JSON.parse(line); if(v.id) console.log(JSON.stringify({id:v.id,result:v.id===2?{model:'gpt-5.4',activePermissionProfile:{id:JSON.parse(args.find(a=>a.startsWith('default_permissions=')).split('=').slice(1).join('=')),extends:null},sandbox:{type:'readOnly'},approvalPolicy:'never'}:{}})); });
} else {
const resident = args.includes('--append-system-prompt-file') || args.some(a=>a.startsWith('developer_instructions='));
// 実ペインへ渡された引数に制限がなければ、偽 CLI も起動を拒否する。
if (resident && engine === 'claude' && !args.some(a=>a.startsWith('--tools=Read,Glob,Grep,WebFetch,WebSearch,AskUserQuestion,ToolSearch'))) process.exit(87);
if (resident && engine === 'codex' && (!args.some(a=>/^default_permissions="vkt_resident_[a-f0-9]{32}"$/.test(a)) || !args.includes('never') || !args.includes('agents.enabled=false') || !args.includes('multi_agent') || !args.includes('multi_agent_v2'))) process.exit(87);

if (!resident) { setInterval(()=>{},1000); } else {
let id = args.includes('--resume') ? args[args.indexOf('--resume')+1] : args[0]==='resume' ? args[1] : args.includes('--session-id') ? args[args.indexOf('--session-id')+1] : crypto.randomUUID();
let fd;
if(engine==='codex') {
const dir=path.join(process.env.HOME,'.codex/sessions/2026/12/18');fs.mkdirSync(dir,{recursive:true});fd=fs.openSync(path.join(dir,'rollout-2026-12-18T00-00-00-'+id+'.jsonl'),'a');fs.writeSync(fd,JSON.stringify({type:'session_meta',payload:{id,source:'cli',base_instructions:{text:'x'.repeat(24000)}}})+'\\n');
// 実 CLI の小文字 subagent 会話も開いたままにして親の照合を検証する。
const childId=crypto.randomUUID();const childFd=fs.openSync(path.join(dir,'rollout-2026-12-18T00-00-01-'+childId+'.jsonl'),'a');fs.writeSync(childFd,JSON.stringify({type:'session_meta',payload:{id:childId,source:{subagent:{thread_spawn:{parent_thread_id:id,depth:1,agent_path:'/child',agent_nickname:'Child',agent_role:null}}}}})+'\\n');
} else {
const dir=path.join(process.env.HOME,'.claude/projects',process.cwd().replace(/[^a-zA-Z0-9]/g,'-'));fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,id+'.jsonl'),'{}');
}
// HOME に fail があれば起動に失敗し、slow があれば消えるまで画面を出さない。
if (fs.existsSync(path.join(process.env.HOME,'fail'))) process.exit(1);
fs.appendFileSync(path.join(process.env.HOME,'launches.jsonl'),JSON.stringify({engine,args,id,pid:process.pid,cwd:process.cwd()})+'\\n');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
function draw(text='') { const row=engine==='codex'?Math.max(2,(process.stdout.rows||24)-2):3; process.stdout.write('\\x1b[?2004h\\x1b[2J\\x1b[H'+(engine==='claude'?'Claude Code':'OpenAI Codex')+(engine==='claude'?'\\x1b[2;1H────────────────────':'')+'\\x1b['+row+';1H'+(engine==='claude'?'❯':'›')+' '+(text || '\\x1b[2mAsk anything\\x1b[22m')+'\\r\\n────────────────────\\r\\n? for shortcuts\\x1b['+row+';'+(3+text.length)+'H'); }
let shown=!fs.existsSync(path.join(process.env.HOME,'slow'));
// 貼り付けた本文は入力欄に反映し、Enter で確定した文だけを起動（pid）ごとに記録する。
let typed='', keys='';
// 画面を出さない間に入力が届いても描かない（描くと、アプリが起動できたと判定する）。
const redraw=()=>{ if(shown)draw(typed); };
process.stdout.on('resize',redraw);
redraw(); if(!shown) { const waiting=setInterval(()=>{ if(!fs.existsSync(path.join(process.env.HOME,'slow'))){clearInterval(waiting);shown=true;redraw();} },100); }
${createInputReader}
// 貼り付けの印や多バイト文字が data イベントをまたいでも読めるように、相談ルームの偽 CLI と同じ読み取りを使う。
const input=createInputReader({
  onPaste: added => { typed+=added; redraw(); },
  onKey: ch => { keys+=ch; if (ch==='\\r' && typed) { fs.appendFileSync(path.join(process.env.HOME,'submitted.jsonl'),JSON.stringify({pid:process.pid,text:typed})+'\\n'); typed=''; redraw(); } },
});
// 合図（kill-shell・draft・clear）は、キーとして届いた文字だけを見る。貼り付けた本文に同じ語があっても反応しない。
process.stdin.on('data',data=>{
  fs.appendFileSync(path.join(process.env.HOME,'stdin.log'),data);
  keys=''; input(data);
  if(data.includes(3))process.exit(0);
  if(keys.includes('kill-shell')) { const parent=Number(require('child_process').execFileSync('ps',['-p',String(process.ppid),'-o','ppid='],{encoding:'utf8'}).trim()); process.kill(parent,'SIGKILL'); }
  if(keys.includes('draft')) { typed='draft'; redraw(); }
  if(keys.includes('clear')) { typed=''; redraw(); }
});
setInterval(()=>{},1000);
}}
`;

/** 偽の CLI と常駐の定義を置く。claude と codex の両方の名前で同じ偽 CLI を置き、PATH の先頭へ通す。 */
function seed({ tmpHome, configDir }, engine) {
  const bin = path.join(tmpHome, 'bin'); fs.mkdirSync(bin);
  for (const name of ['claude', 'codex']) fs.writeFileSync(path.join(bin, name), SOURCE, { mode: 0o755 });
  fs.writeFileSync(path.join(tmpHome, '.zshenv'), `export PATH='${bin}':$PATH\n`);
  fs.writeFileSync(path.join(configDir, 'resident-agents.json'), JSON.stringify({ version: 1, agents: [definition(engine)] }));
}

module.exports = { definition, seed };
