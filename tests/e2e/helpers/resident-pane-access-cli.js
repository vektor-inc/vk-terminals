const fs = require('node:fs');
const path = require('node:path');

// 常駐エージェントの「ほかのペインの入口」（#732）の E2E で使う偽の CLI（claude / codex）を、隔離した HOME へ置く。
// 同じ偽 CLI が 2 つの役を演じる。
//   - 常駐（--append-system-prompt-file か developer_instructions を受け取った起動）:
//     起動引数から入口の MCP サーバーの設定を読み、本物の CLI と同じように MCP サーバーを起動して、JSON-RPC でツールを呼ぶ。
//     呼び出しの手順は HOME の trigger.json（{steps: [{tool, args, retry}]}）で渡し、結果は HOME の pane-access-results.json に残す。
//   - 作業ペイン（それ以外の起動）: Claude Code と同じ形の入力枠を描く。貼り付けを入力欄へ映し、Enter で受け取った文を work-received.jsonl に残して欄を空にする。
const SOURCE = `#!${process.execPath}
const fs = require('fs'), path = require('path'), crypto = require('crypto'), cp = require('child_process');
const args = process.argv.slice(2), engine = path.basename(process.argv[1]), home = process.env.HOME;
if (args.includes('--help')) { console.log('--system-prompt-snapshot'); process.exit(0); }
if (args[0] === 'app-server') {
  require('readline').createInterface({input:process.stdin}).on('line', line => { const v=JSON.parse(line); if(v.id) console.log(JSON.stringify({id:v.id,result:v.id===2?{model:'gpt-5.4',activePermissionProfile:{id:JSON.parse(args.find(a=>a.startsWith('default_permissions=')).split('=').slice(1).join('=')),extends:null},sandbox:{type:'readOnly'},approvalPolicy:'never'}:{}})); });
} else {
const resident = args.includes('--append-system-prompt-file') || args.some(a=>a.startsWith('developer_instructions='));
fs.appendFileSync(path.join(home,'launches.jsonl'),JSON.stringify({role:resident?'resident':'work',engine,args,pid:process.pid,cwd:process.cwd()})+'\\n');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
const sleep = ms => new Promise(r => setTimeout(r, ms));
if (resident) {
  const id = args.includes('--resume') ? args[args.indexOf('--resume')+1] : args[0]==='resume' ? args[1] : args.includes('--session-id') ? args[args.indexOf('--session-id')+1] : crypto.randomUUID();
  if (engine === 'claude') { const dir=path.join(home,'.claude/projects',process.cwd().replace(/[^a-zA-Z0-9]/g,'-'));fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,id+'.jsonl'),'{}'); }
  else { const dir=path.join(home,'.codex/sessions/2026/12/18');fs.mkdirSync(dir,{recursive:true});const fd=fs.openSync(path.join(dir,'rollout-2026-12-18T00-00-00-'+id+'.jsonl'),'a');fs.writeSync(fd,JSON.stringify({type:'session_meta',payload:{id,source:'cli'}})+'\\n'); }
  const draw = () => process.stdout.write('\\x1b[?2004h\\x1b[2J\\x1b[HFAKE-RESIDENT '+id+(engine === 'claude' ? '\\x1b[2;1H────────────────────' : '')+'\\x1b[3;1H❯ '+(engine === 'claude' ? '\\x1b[4;1H────────────────────\\x1b[5;1H? for shortcuts\\x1b[3;3H' : ''));
  draw(); process.stdout.on('resize', draw);
  process.stdin.on('data', data => { if (data.includes(3)) process.exit(0); });
  // 本物の CLI と同じく、起動引数の MCP サーバー設定から、MCP サーバーを起動する。
  function serverConfig() {
    if (engine === 'claude') {
      const raw = args.find(a => a.startsWith('--mcp-config='));
      return raw ? Object.values(JSON.parse(raw.slice('--mcp-config='.length)).mcpServers)[0] : null;
    }
    const get = key => { const raw = args.find((a, i) => args[i-1] === '-c' && a.startsWith('mcp_servers.vk_terminals_panes.' + key + '=')); return raw ? raw.slice(raw.indexOf('=') + 1) : null; };
    const command = get('command'), list = get('args'), env = get('env');
    return command ? { command: JSON.parse(command), args: JSON.parse(list), env: { ELECTRON_RUN_AS_NODE: '1' } } : null;
  }
  async function runSteps(steps) {
    const config = serverConfig();
    const results = [];
    if (!config) { fs.writeFileSync(path.join(home,'pane-access-results.json'), JSON.stringify({ noServer: true })); return; }
    const child = cp.spawn(config.command, config.args, { env: { ...process.env, ...config.env }, stdio: ['pipe','pipe','inherit'] });
    let buffer = ''; const waiting = new Map();
    child.stdout.on('data', chunk => { buffer += chunk; let end; while ((end = buffer.indexOf('\\n')) >= 0) { const msg = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1); waiting.get(msg.id)?.(msg); } });
    let next = 1;
    const call = (method, params) => new Promise(resolve => { const id = next++; waiting.set(id, resolve); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n'); });
    await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '1' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\\n');
    const tools = (await call('tools/list', {})).result.tools.map(tool => tool.name);
    results.push({ tools });
    for (const step of steps) {
      let value;
      for (let attempt = 0; attempt < (step.retry ? 40 : 1); attempt += 1) {
        const reply = await call('tools/call', { name: step.tool, arguments: step.args });
        value = { tool: step.tool, isError: reply.result?.isError, body: reply.result ? JSON.parse(reply.result.content[0].text) : reply.error };
        if (!step.retry || value.body.result === 'delivered' || !['target-busy','target-state-unknown','target-external-send'].includes(value.body.reason)) break;
        await sleep(1000);
      }
      results.push(value);
    }
    child.stdin.end(); child.kill();
    fs.writeFileSync(path.join(home,'pane-access-results.json'), JSON.stringify(results));
  }
  // 自分の名前は、起動引数が指す指示ファイルから読む（常駐が複数いても、呼び出しの手順を受け取るのは名前の合うものだけ）。
  function myName() {
    let file;
    if (engine === 'claude') file = args[args.indexOf('--append-system-prompt-file') + 1];
    else { const text = JSON.parse(args.find(a => a.startsWith('developer_instructions=')).slice('developer_instructions='.length)); file = JSON.parse(text.match(/is in (".*?[^\\\\]")\\./)[1]); }
    return (fs.readFileSync(file, 'utf8').match(/^名前: (.*)$/m) || [])[1];
  }
  setInterval(() => {
    const trigger = path.join(home, 'trigger.json');
    if (!fs.existsSync(trigger)) return;
    const request = JSON.parse(fs.readFileSync(trigger, 'utf8'));
    if (request.as !== myName()) return;
    const { steps } = request; fs.rmSync(trigger);
    runSteps(steps).catch(error => fs.writeFileSync(path.join(home,'pane-access-results.json'), JSON.stringify({ error: String(error) })));
  }, 300);
} else {
  let typed = ''; let pasting = null;
  // 入力枠は画面の下に固定する（本物の CLI と同じく、枠の下の区切り線と案内は動かず、入力が増えると枠が上へ伸びる）。
  const draw = () => {
    const cols = Math.max(1, (process.stdout.columns || 80) - 2);
    const wrap = line => { const rows = ['']; let width = 0; for (const ch of line) { const w = ch.charCodeAt(0) > 0x2e80 ? 2 : 1; if (width + w > cols) { rows.push(''); width = 0; } rows[rows.length - 1] += ch; width += w; } return rows; };
    let rows = typed ? typed.split('\\n').flatMap(wrap) : [''];
    const total = process.stdout.rows || 24;
    rows = rows.slice(-Math.max(1, total - 3));
    const start = total - 1 - rows.length;
    let out = '\\x1b[?2004h\\x1b[2J\\x1b[HFAKE-WORK ' + process.pid;
    // 作業ペインは Claude Code の上下の罫線を持つ入力欄を描く。
    out += '\\x1b[' + (start - 1) + ';1H\\x1b[2K' + '─'.repeat(Math.min(24, process.stdout.columns || 80));
    out += '\\x1b[' + start + ';1H❯\\u00a0' + rows[0];
    rows.slice(1).forEach((row, i) => { out += '\\x1b[' + (start + 1 + i) + ';1H' + row; });
    out += '\\x1b[' + (total - 1) + ';1H' + '─'.repeat(Math.min(24, process.stdout.columns || 80)) + '\\x1b[' + total + ';1H  ⏵⏵ bypass permissions on (shift+tab to cycle)';
    const last = rows[rows.length - 1];
    out += '\\x1b[' + (start + rows.length - 1) + ';' + ((rows.length === 1 ? 3 : 1) + [...last].reduce((n, c) => n + (c.charCodeAt(0) > 0x2e80 ? 2 : 1), 0)) + 'H';
    process.stdout.write(out);
  };
  draw(); process.stdout.on('resize', draw);
  process.stdin.on('data', data => {
    let text = data.toString();
    if (data.includes(3)) process.exit(0);
    while (text) {
      if (pasting !== null) {
        const end = text.indexOf('\\x1b[201~');
        if (end < 0) { pasting += text; text = ''; } else { typed += pasting + text.slice(0, end); pasting = null; text = text.slice(end + 6); }
        continue;
      }
      const start = text.indexOf('\\x1b[200~');
      if (start >= 0) { typed += text.slice(0, start); pasting = ''; text = text.slice(start + 6); continue; }
      for (const ch of text) {
        if (ch === '\\r') { if (typed) fs.appendFileSync(path.join(home,'work-received.jsonl'), JSON.stringify({ pid: process.pid, text: typed }) + '\\n'); typed = ''; }
        else if (ch >= ' ') typed += ch;
      }
      text = '';
    }
    draw();
  });
}
setInterval(()=>{},1000);
}
`;

/**
 * 偽の CLI と常駐の定義を置く。claude と codex の両方の名前で同じ偽 CLI を置き、PATH の先頭へ通す。
 * @param {{tmpHome: string, configDir: string}} home 隔離した HOME と設定の置き場
 * @param {object[]} definitions 常駐エージェントの定義
 */
function seedPaneAccess({ tmpHome, configDir }, definitions) {
  const bin = path.join(tmpHome, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  for (const name of ['claude', 'codex']) fs.writeFileSync(path.join(bin, name), SOURCE, { mode: 0o755 });
  fs.writeFileSync(path.join(tmpHome, '.zshenv'), `export PATH='${bin}':$PATH\n`);
  fs.writeFileSync(path.join(configDir, 'resident-agents.json'), JSON.stringify({ version: 1, agents: definitions }));
}

function readJsonLines(file) {
  try { return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)); } catch { return []; }
}

module.exports = { seedPaneAccess, readJsonLines };
