const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { closeApp, getFreePort, launchAppAndWait } = require('./helpers/electron-app');
const { restartApp } = require('./helpers/restart-app');

const definition = engine => ({ id: 'resident-one', engine, model: engine === 'claude' ? 'sonnet' : 'gpt-5.4', name: 'Resident', role: 'ROLE_ALPHA $(touch sentinel)', persona: '丁寧', knowledge: [] });
const ipc = (win, action, value) => win.evaluate(([action, value]) => window.VKIpc.invoke(`resident-agents:${action}`, value), [action, value]);
const states = win => ipc(win, 'states');
function seed({ tmpHome, configDir }, engine) {
  const bin = path.join(tmpHome, 'bin'); fs.mkdirSync(bin);
  const source = `#!${process.execPath}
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
process.stdout.on('resize',()=>{ if(shown)draw(typed); });
if(shown)draw(); else { const waiting=setInterval(()=>{ if(!fs.existsSync(path.join(process.env.HOME,'slow'))){clearInterval(waiting);shown=true;draw();} },100); }
// 貼り付けた本文は入力欄に反映し、Enter で確定した文だけを起動（pid）ごとに記録する。
let typed='', paste=null;
function input(text) {
  for (let at=0; at<text.length;) {
    if (paste===null && text.startsWith('\\x1b[200~',at)) { paste=''; at+=6; continue; }
    if (paste!==null && text.startsWith('\\x1b[201~',at)) { typed+=paste; paste=null; at+=6; draw(typed); continue; }
    if (paste!==null) paste+=text[at];
    else if (text[at]==='\\r' && typed) { fs.appendFileSync(path.join(process.env.HOME,'submitted.jsonl'),JSON.stringify({pid:process.pid,text:typed})+'\\n'); typed=''; draw(); }
    at++;
  }
}
process.stdin.on('data',data=>{ fs.appendFileSync(path.join(process.env.HOME,'stdin.log'),data); input(data.toString()); if(data.includes(3))process.exit(0); if(data.toString().includes('kill-shell')) { const parent=Number(require('child_process').execFileSync('ps',['-p',String(process.ppid),'-o','ppid='],{encoding:'utf8'}).trim()); process.kill(parent,'SIGKILL'); } if(data.toString().includes('draft'))draw('draft'); if(data.toString().includes('clear'))draw(); });
setInterval(()=>{},1000);
}}
`;
  for (const name of ['claude', 'codex']) fs.writeFileSync(path.join(bin, name), source, { mode: 0o755 });
  fs.writeFileSync(path.join(tmpHome, '.zshenv'), `export PATH='${bin}':$PATH\n`);
  fs.writeFileSync(path.join(configDir, 'resident-agents.json'), JSON.stringify({ version: 1, agents: [definition(engine)] }));

}
function launches(home) {
  try { return fs.readFileSync(path.join(home, 'launches.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)); } catch { return []; }
}
for (const engine of ['claude', 'codex']) {
  // @title 常駐 CLI の起動・停止・会話継続・異常復旧
  // @check 偽 CLI を実ペインで動かし、両エンジンの所有権と永続状態を確認する。
  test(`${engine}: 常駐起動から停止・再開・異常復旧・削除まで`, async () => {
    let running;
    try {
      const port = await getFreePort();
      running = await launchAppAndWait({ port, prefix: 'resident-runtime-', launchAi: true,
        env: { SHELL: '/bin/zsh' }, config: ({ tmpHome }) => ({ newPaneStartupDir: tmpHome }), seedHome: home => seed(home, engine) });
      let { win, tmpHome } = running;
      await expect.poll(() => launches(tmpHome).length, { timeout: 30000 }).toBe(1);
      await expect.poll(async () => (await states(win))[0]?.conversationId, { timeout: 15000 }).toBe(launches(tmpHome)[0].id);
      // A15: 稼働中の再開を連打しても会話とプロセスを維持する。
      await Promise.all([ipc(win, 'resume', 'resident-one'), ipc(win, 'resume', 'resident-one')]);
      expect(launches(tmpHome)).toHaveLength(1);
      const launchArgs = launches(tmpHome)[0].args;
      if (engine === 'claude') expect(launchArgs).toContain('--tools=Read,Glob,Grep,WebFetch,WebSearch,AskUserQuestion,ToolSearch');
      else expect(launchArgs).toEqual(expect.arrayContaining([expect.stringMatching(/^default_permissions="vkt_resident_[a-f0-9]{32}"$/), '--ask-for-approval', 'never', 'agents.enabled=false', 'multi_agent', 'multi_agent_v2']));
      const first = (await states(win))[0];
      expect(first.status).toBe('running');
      const instructionName = fs.readdirSync(path.join(tmpHome, '.vk-terminals/resident-agents')).find(name => name.endsWith('.md'));
      const instruction = fs.readFileSync(path.join(tmpHome, '.vk-terminals/resident-agents', instructionName), 'utf8');
      expect(instruction).toContain('ROLE_ALPHA $(touch sentinel)');
      expect(instruction).toContain('丁寧');
      expect(launches(tmpHome)[0].args.join(' ')).not.toContain('ROLE_ALPHA');
      expect(launches(tmpHome)[0].cwd).toBe(fs.realpathSync(tmpHome));
      const termId = first.termId;
      // A1: 常駐ペインだけは HTTP からも閉じる・保護解除を拒否する。
      for (const [endpoint, body, expected] of [
        ['close-pane', { termId }, 409], ['set-lock', { termId, lock: null }, 409],
        ['set-lock', { termId, lock: { close: true } }, 409], ['set-lock', { termId, lock: { close: false } }, 200],
      ]) {
        const response = await fetch(`http://127.0.0.1:${port}/api/${endpoint}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        expect(response.status).toBe(expected);
      }
      // 閉じる要求を直接送ってもプロセスは残る。
      await win.evaluate(id => window.VKIpc.send('terminal:kill', id), termId);
      expect((await states(win))[0].termId).toBe(termId);
      // 書きかけを消さず、最新の定義だけを待機後に反映する。
      await win.evaluate(id => window.VKIpc.send('terminal:input', id, 'draft'), termId);
      await ipc(win, 'save', { ...definition(engine), role: 'ROLE_BETA' });
      await ipc(win, 'save', { ...definition(engine), role: 'ROLE_GAMMA', model: '' });
      await win.waitForTimeout(2500);
      expect(launches(tmpHome).length).toBe(1);
      await win.evaluate(id => window.VKIpc.send('terminal:input', id, 'clear'), termId);
      await expect.poll(() => launches(tmpHome).length, { timeout: 25000 }).toBe(2);
      expect(launches(tmpHome)[1].id).toBe(first.conversationId);
      expect((await states(win))[0].termId).toBe(termId);
      expect(launches(tmpHome)[1].args).toContain('--model');
      if (engine === 'codex') expect(launches(tmpHome)[1].args).toContain('The role definition file has been updated. Read it again now and follow its latest contents.');
      // 停止と再開は同じ会話を引き継ぐ。
      await ipc(win, 'stop', 'resident-one');
      expect((await states(win))[0].status).toBe('stopped');
      await ipc(win, 'resume', 'resident-one');
      await expect.poll(() => launches(tmpHome).length, { timeout: 20000 }).toBe(3);
      expect(launches(tmpHome)[2].id).toBe(first.conversationId);
      const recoveryTermId = (await states(win))[0].termId;
      // 外部から CLI を3回終え、同じ会話での復旧と連続失敗の上限を確認する。
      for (let index = 3; index <= 5; index++) {
        process.kill(launches(tmpHome)[index - 1].pid, 'SIGTERM');
        if (index < 5) {
          await expect.poll(() => launches(tmpHome).length, { timeout: 20000 }).toBe(index + 1);
          expect(launches(tmpHome)[index].id).toBe(first.conversationId);
        }
      }
      await expect.poll(async () => (await states(win))[0]?.status, { timeout: 15000 }).toBe('error');
      expect((await states(win))[0].failures).toBe(3);
      expect((await states(win))[0].termId).toBe(recoveryTermId);
      expect((await states(win))[0].reason).toBe('cli-exited');
      expect((await states(win))[0].error).toContain('定義を直して保存');
      // A16/U4: アプリの再起動で回数を戻し、再び上限に達した後は同内容の保存でも復旧する。
      await restartApp(running); win = running.win;
      await expect.poll(() => launches(tmpHome).length, { timeout: 20000 }).toBe(6);
      await expect.poll(async () => (await states(win))[0]?.status).toBe('running');
      expect((await states(win))[0].failures).toBe(0);
      for (let index = 6; index <= 8; index++) {
        process.kill(launches(tmpHome)[index - 1].pid, 'SIGTERM');
        if (index < 8) await expect.poll(() => launches(tmpHome).length, { timeout: 20000 }).toBe(index + 1);
      }
      await expect.poll(async () => (await states(win))[0]?.status).toBe('error');
      const retainedTermId = (await states(win))[0].termId;
      expect(retainedTermId).not.toBeNull();
      await ipc(win, 'save', { ...definition(engine), role: 'ROLE_GAMMA', model: '' });
      await expect.poll(() => launches(tmpHome).length, { timeout: 20000 }).toBe(9);
      expect((await states(win))[0].termId).toBe(retainedTermId);
      const deadPid = launches(tmpHome)[8].pid;
      const shellTerm = (await states(win))[0].termId;
      await win.evaluate(id => window.VKIpc.send('terminal:input', id, 'kill-shell'), shellTerm);
      await expect.poll(() => launches(tmpHome).length, { timeout: 20000 }).toBe(10);
      expect(launches(tmpHome)[9].id).toBe(first.conversationId);
      await expect.poll(() => { try { process.kill(deadPid, 0); return true; } catch { return false; } }).toBe(false);
      await ipc(win, 'remove', 'resident-one');
      await expect.poll(() => states(win)).toEqual([]);
      expect(fs.existsSync(path.join(tmpHome, 'sentinel'))).toBe(false);
    } finally { if (running) await closeApp(running); }
  });
}

for (const engine of ['claude', 'codex']) {
  // @title アプリとウィンドウの再作成後の停止状態と保護
  // @check 停止状態・会話ID・閉じる保護が再起動後も維持される。
  test(`${engine}: 停止状態をアプリの再起動後も保つ`, async () => {
    let running;
    try {
      running = await launchAppAndWait({ port: await getFreePort(), prefix: 'resident-runtime-persist-', launchAi: true,
        env: { SHELL: '/bin/zsh' }, config: ({ tmpHome }) => ({ newPaneStartupDir: tmpHome }), seedHome: home => seed(home, engine) });
      const home = running.tmpHome;
      await expect.poll(() => launches(home).length, { timeout: 20000 }).toBe(1);
      await expect.poll(async () => (await states(running.win))[0]?.conversationId, { timeout: 15000 }).toBe(launches(home)[0].id);
      await ipc(running.win, 'stop', 'resident-one');
      await restartApp(running);
      await expect.poll(async () => (await states(running.win))[0]?.status).toBe('stopped');
      expect(launches(home).length).toBe(1);
      await ipc(running.win, 'resume', 'resident-one');
      await expect.poll(() => launches(home).length, { timeout: 20000 }).toBe(2);
      expect(launches(home)[1].id).toBe(launches(home)[0].id);
      const before = (await states(running.win))[0];
      if (process.platform === 'darwin') {
        await expect.poll(() => running.win.evaluate(id => { const t = Object.values(terminals).find(t => t.termId === id); return !!t && t.resident === true && t.lock === null && isCloseLocked(t); }, before.termId)).toBe(true);
        await running.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
        await expect.poll(() => running.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(0);
        const [win] = await Promise.all([running.app.waitForEvent('window'), running.app.evaluate(({ app }) => { app.emit('activate'); })]);
        running.win = win;
        await win.waitForSelector('#sidebar', { state: 'attached' });
        await expect.poll(async () => (await states(win))[0]?.termId).toBe(before.termId);
        await expect.poll(() => win.evaluate(id => { const t = Object.values(terminals).find(t => t.termId === id); return !!t && t.resident === true && t.lock === null && isCloseLocked(t); }, before.termId)).toBe(true);
        expect(launches(home).length).toBe(2);
      }
      await ipc(running.win, 'remove', 'resident-one');
      await expect.poll(() => states(running.win)).toEqual([]);
    } finally { if (running) await closeApp(running); }
  });

  // @title 保持役からの所有権復元とオフライン編集・削除
  // @check 同じ保持ペインを復元し、変更は一度だけ反映し、消えた定義の記録だけを片付けてペインは終了せず通常のペインとして残す。
  test(`${engine}: tmux 復元とアプリ終了中の定義変更を整合する`, async () => {
    const { execFileSync } = require('node:child_process');
    const holderDir = fs.realpathSync(fs.mkdtempSync('/tmp/vr-'));
    const entry = path.resolve(__dirname, '../fixtures/embeddedHolderLauncher.js');
    let running;
    try {
      running = await launchAppAndWait({ port: await getFreePort(), prefix: 'resident-runtime-holder-', entry, launchAi: true,
        env: { SHELL: '/bin/zsh', VK_TERMINALS_HOLDER_RUN_DIR: holderDir }, config: ({ tmpHome }) => ({ newPaneStartupDir: tmpHome }), seedHome: home => seed(home, engine) });
      running.holderDir = holderDir;
      const home = running.tmpHome;
      await expect.poll(() => launches(home).length, { timeout: 30000 }).toBe(1);
      await expect.poll(async () => (await states(running.win))[0]?.conversationId, { timeout: 15000 }).toBe(launches(home)[0].id);
      const before = (await states(running.win))[0];
      await restartApp(running, entry);
      await expect.poll(async () => (await states(running.win))[0]?.termId).toBe(before.termId);
      expect(launches(home).length).toBe(1);
      await running.app.close(); running.closed = true;
      fs.writeFileSync(path.join(home, '.vk-terminals/resident-agents.json'), JSON.stringify({ version: 1, agents: [{ ...definition(engine), role: 'OFFLINE_UPDATE' }] }));
      await restartApp(running, entry);
      await expect.poll(() => launches(home).length, { timeout: 30000 }).toBe(2);
      expect(launches(home)[1].id).toBe(launches(home)[0].id);
      await running.app.close(); running.closed = true;
      fs.writeFileSync(path.join(home, '.vk-terminals/resident-agents.json'), JSON.stringify({ version: 1, agents: [] }));
      await restartApp(running, entry);
      await expect.poll(() => states(running.win)).toEqual([]);
      // 起動時に定義の無い記録・起動票は片付くが、ペインには触れず、通常のペインのまま残る。
      const recordDir = path.join(home, '.vk-terminals/resident-agents');
      // stops.json は接続先の控えのため、数に含めない。
      await expect.poll(() => fs.readdirSync(recordDir).filter(name => name !== 'stops.json' && /\.(json|launch)$/.test(name)).length, { timeout: 20000 }).toBe(0);
      const alive = () => { try { process.kill(launches(home)[1].pid, 0); return true; } catch { return false; } };
      expect(alive()).toBe(true);
      expect(await running.win.evaluate(() => Object.values(terminals).filter(t => t.resident).length)).toBe(0);
      await running.win.waitForTimeout(5000); // 周期の確認（2 秒ごと）を数回またぐ間も、終了されない
      expect(alive()).toBe(true);
    } finally {
      if (running) await closeApp(running);
      try { execFileSync('tmux', ['-S', path.join(holderDir, 'tmux.sock'), 'kill-server'], { stdio: 'ignore' }); } catch { /* 自分の保持役が既に終了 */ }
      fs.rmSync(holderDir, { recursive: true, force: true });
    }
  });
}

for (const mode of ['no-claude', 'plain', 'setup']) {
  // @title 素のシェルとセットアップでは常駐起動を除外
  // @check 定義を残したまま、常駐用プロセス・記録を作らない。
  test(`${mode}: 常駐エージェントを起動しない`, async () => {
    let running;
    try {
      running = await launchAppAndWait({ port: await getFreePort(), prefix: 'resident-runtime-exclude-', launchAi: mode === 'setup',
        entry: mode === 'setup' ? path.resolve(__dirname, '../fixtures/embeddedSetupShellLauncher.js') : '.',
        env: { SHELL: '/bin/zsh' }, seedHome: home => seed(home, 'claude') });
      if (mode === 'plain') {
        await running.app.close(); running.closed = true;
        const { _electron } = require('@playwright/test');
        running.app = await _electron.launch({ args: ['.', '--plain'], cwd: path.resolve(__dirname, '../..'), env: {
          ...process.env, HOME: running.tmpHome, USERPROFILE: running.tmpHome, VK_TERMINALS_E2E: '1',
          VK_TERMINALS_API_PORT: String(await getFreePort()), VK_TERMINALS_DISABLE_TAILSCALE_DETECTION: '1', SHELL: '/bin/zsh',
        } });
        running.closed = false;
        running.win = await running.app.firstWindow();
        await running.win.waitForSelector('#sidebar', { state: 'attached' });
      }
      await running.win.waitForTimeout(2200);
      expect(await states(running.win)).toEqual([]);
      expect((await ipc(running.win, 'read')).agents).toHaveLength(1);
      if (mode !== 'plain') expect(launches(running.tmpHome)).toEqual([]);
    } finally { if (running) await closeApp(running); }
  });
}

// @title 同じフォルダの Codex 会話を取り違えない
// @check 各ランナーが自分の子の rollout だけを記録する。
test('同じフォルダの Codex 2件を別々の会話として追跡する', async () => {
  let running;
  try {
    running = await launchAppAndWait({ port: await getFreePort(), prefix: 'resident-runtime-owners-', launchAi: true,
      env: { SHELL: '/bin/zsh' }, config: ({ tmpHome }) => ({ newPaneStartupDir: tmpHome }),
      seedHome: home => { seed(home, 'codex'); fs.writeFileSync(path.join(home.configDir, 'resident-agents.json'), JSON.stringify({version: 1, agents: [definition('codex'), { ...definition('codex'), id: 'two', name: 'Other' }] })); } });
    await expect.poll(() => launches(running.tmpHome).length, { timeout: 30000 }).toBe(2);
    await expect.poll(async () => (await states(running.win)).filter(state => state.conversationId).length, { timeout: 15000 }).toBe(2);
    const current = await states(running.win);
    expect(new Set(current.map(state => state.conversationId)).size).toBe(2);
    expect(current.map(state => state.conversationId).sort()).toEqual(launches(running.tmpHome).map(item => item.id).sort());
    await ipc(running.win, 'stop', 'resident-one');
    expect((await states(running.win)).find(state => state.id === 'two').status).toBe('running');
  } finally { if (running) await closeApp(running); }
});

for (const engine of ['claude', 'codex']) {
  // @title 壊れた実行記録の復旧案内
  // @check 案内どおり定義を削除して作り直すと記録が消えて起動する。
  test(`${engine}: 壊れた実行記録から定義の削除・作り直しで復旧する`, async () => {
    let running;
    let record;
    try {
      running = await launchAppAndWait({ port: await getFreePort(), prefix: 'resident-corrupt-', launchAi: true,
        env: { SHELL: '/bin/zsh' }, config: ({ tmpHome }) => ({ newPaneStartupDir: tmpHome }),
        seedHome: home => {
          seed(home, engine);
          const { agentKey } = require('../../utils/residentAgentFiles');
          const directory = path.join(home.configDir, 'resident-agents');
          fs.mkdirSync(directory, { mode: 0o700 });
          record = path.join(directory, agentKey('resident-one') + '.json');
          fs.writeFileSync(record, '{broken', { mode: 0o600 });
        } });
      await expect.poll(async () => (await states(running.win))[0]?.reason).toBe('record-corrupt');
      expect((await states(running.win))[0].error).toBe('常駐エージェントの実行記録が壊れています。この定義を削除して、作り直してください。');
      expect(launches(running.tmpHome)).toHaveLength(0);
      await ipc(running.win, 'remove', 'resident-one');
      await expect.poll(() => fs.existsSync(record)).toBe(false);
      await ipc(running.win, 'save', definition(engine));
      await expect.poll(() => launches(running.tmpHome).length, { timeout: 30000 }).toBe(1);
      await expect.poll(async () => (await states(running.win))[0]?.status).toBe('running');
    } finally { if (running) await closeApp(running); }
  });
}

const received = home => { try { return fs.readFileSync(path.join(home, 'stdin.log'), 'utf8'); } catch { return ''; } };
// Enter で確定した文を、何回目の起動の AI が受け取ったか（0 始まり）と組で返す。
function submitted(home) {
  let lines;
  try { lines = fs.readFileSync(path.join(home, 'submitted.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)); } catch { return []; }
  const pids = launches(home).map(item => item.pid);
  return lines.map(line => [pids.indexOf(line.pid), line.text]);
}
async function startRestartScenario(engine) {
  const port = await getFreePort();
  const running = await launchAppAndWait({ port, prefix: 'resident-restart-input-', launchAi: true,
    env: { SHELL: '/bin/zsh' }, config: ({ tmpHome }) => ({ newPaneStartupDir: tmpHome }), seedHome: home => seed(home, engine) });
  await expect.poll(() => launches(running.tmpHome).length, { timeout: 30000 }).toBe(1);
  await expect.poll(async () => (await states(running.win))[0]?.conversationId, { timeout: 15000 }).toBe(launches(running.tmpHome)[0].id);
  await running.win.locator('.resident-card-pane').click();
  return { ...running, port };
}
const typeAtTerminal = async (win, data) => win.evaluate(([id, data]) => window.VKIpc.send('terminal:input', id, data), [(await states(win))[0].termId, data]);

// 承認済みの送信（固定の間に「済んだら送る」）と、未承認の下書き（欄に残して、済んでから「送る」）を、エンジンごとに 1 つずつ確かめる。
for (const [engine, approved] of [['claude', true], ['codex', false]]) {
  // @title 常駐エージェントの起動し直しの間の入力
  // @check 起動し直す間に打った文と Enter はシェルへ届かず下の欄に残り、/api/send は 409。「済んだら送る」を押した文は起動できた AI に届き、押していない文は欄の「送る」まで届かない。
  test(`${engine}: 起動し直しの間の文字と Enter はシェルへ届かず、下の欄で預かり、${approved ? '「済んだら送る」で届く' : '押さなければ欄に残る'}`, async () => {
    let running;
    try {
      running = await startRestartScenario(engine);
      const { win, tmpHome, port } = running;
      const slow = path.join(tmpHome, 'slow');
      fs.writeFileSync(slow, ''); // 次に起動する偽 CLI は、このファイルがある間、画面を出さない。
      await ipc(win, 'save', { ...definition(engine), role: 'ROLE_BETA' });
      const band = win.locator('.resident-handoff-band');
      await expect(band.locator('.resident-handoff-title')).toHaveText('起動し直しています', { timeout: 20000 });
      await expect(win.locator('.resident-card-status')).toHaveText('- 起動し直し中 -');
      await typeAtTerminal(win, 'touch leaked-file');
      await typeAtTerminal(win, '\r');
      await expect(win.locator('.resident-handoff-draft')).toHaveValue('touch leaked-file');
      const termId = (await states(win))[0].termId;
      const response = await fetch(`http://127.0.0.1:${port}/api/send`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ termId, input: 'touch leaked-file' }) });
      expect(response.status).toBe(409);
      expect((await response.json()).error).toBe('resident-restart-in-progress');
      await expect.poll(() => launches(tmpHome).length, { timeout: 20000 }).toBe(2);
      if (approved) {
        await win.getByRole('button', { name: '済んだら送る', exact: true }).click();
        expect(submitted(tmpHome)).toEqual([]);
      }
      fs.rmSync(slow);
      await expect(band).toBeHidden({ timeout: 15000 });
      expect(fs.existsSync(path.join(tmpHome, 'leaked-file'))).toBe(false);
      if (!approved) {
        await expect(win.locator('.resident-handoff-draft')).toHaveValue('touch leaked-file');
        expect(received(tmpHome)).not.toContain('touch leaked-file');
        await win.getByRole('button', { name: '送る', exact: true }).click();
      }
      // 2 回目に起動した AI が、Enter で確定した文として 1 回だけ受け取る。
      await expect.poll(() => submitted(tmpHome), { timeout: 30000 }).toEqual([[1, 'touch leaked-file']]);
    } finally { if (running) await closeApp(running); }
  });
}

// @title 常駐エージェントの起動し直しの失敗と入力
// @check 3 回起動できず「異常」になったら帯に理由を出し、預かった文はシェルへ書かず、以後の端末への入力はシェルへ戻る。
test('起動し直せず異常になったら、預かった文は欄に残り、端末への入力はシェルへ戻る', async () => {
  let running;
  try {
    running = await startRestartScenario('claude');
    const { win, tmpHome } = running;
    const fail = path.join(tmpHome, 'fail');
    fs.writeFileSync(fail, '');
    await ipc(win, 'save', { ...definition('claude'), role: 'ROLE_BETA' });
    const title = win.locator('.resident-handoff-band .resident-handoff-title');
    await expect(title).toHaveText('起動し直しています', { timeout: 20000 });
    await typeAtTerminal(win, 'touch leaked-file\r');
    await expect(title).toHaveText('起動し直せませんでした', { timeout: 40000 });
    expect(fs.existsSync(path.join(tmpHome, 'leaked-file'))).toBe(false);
    await expect(win.locator('.resident-handoff-draft')).toHaveValue(/touch leaked-file/);
    await typeAtTerminal(win, '\x03');
    await typeAtTerminal(win, 'touch shell-is-back\r');
    await expect.poll(() => fs.existsSync(path.join(tmpHome, 'shell-is-back')), { timeout: 15000 }).toBe(true);
  } finally { if (running) await closeApp(running); }
});
