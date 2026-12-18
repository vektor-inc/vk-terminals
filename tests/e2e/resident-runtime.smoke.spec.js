const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { closeApp, getFreePort, launchAppAndWait } = require('./helpers/electron-app');

const definition = engine => ({ id: 'resident-one', engine, model: engine === 'claude' ? 'sonnet' : 'gpt-5.4', name: 'Resident', role: 'ROLE_ALPHA $(touch sentinel)', persona: '丁寧', knowledge: [] });
const ipc = (win, action, value) => win.evaluate(([action, value]) => window.VKIpc.invoke(`resident-agents:${action}`, value), [action, value]);
const states = win => ipc(win, 'states');
function seed({ tmpHome, configDir }, engine, saved) {
  const bin = path.join(tmpHome, 'bin'); fs.mkdirSync(bin);
  const source = `#!${process.execPath}
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const args = process.argv.slice(2), engine = path.basename(process.argv[1]);
if (args.includes('--help')) { console.log('--system-prompt-snapshot'); process.exit(0); }
if (args[0] === 'app-server') {
  require('readline').createInterface({input:process.stdin}).on('line', line => { const v=JSON.parse(line); if(v.id) console.log(JSON.stringify({id:v.id,result:v.id===2?{model:'gpt-5.4'}:{}})); });
} else {
const resident = args.includes('--append-system-prompt-file') || args.some(a=>a.startsWith('developer_instructions='));
if (!resident) { setInterval(()=>{},1000); } else {
let id = args.includes('--resume') ? args[args.indexOf('--resume')+1] : args[0]==='resume' ? args[1] : args.includes('--session-id') ? args[args.indexOf('--session-id')+1] : crypto.randomUUID();
let fd;
if(engine==='codex') {
const dir=path.join(process.env.HOME,'.codex/sessions/2026/12/18');fs.mkdirSync(dir,{recursive:true});fd=fs.openSync(path.join(dir,'rollout-2026-12-18T00-00-00-'+id+'.jsonl'),'a');
} else {
const dir=path.join(process.env.HOME,'.claude/projects',process.cwd().replace(/[^a-zA-Z0-9]/g,'-'));fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,id+'.jsonl'),'{}');
}
fs.appendFileSync(path.join(process.env.HOME,'launches.jsonl'),JSON.stringify({engine,args,id,pid:process.pid,cwd:process.cwd()})+'\\n');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
function draw(text='') { process.stdout.write('\\x1b[?2004h\\x1b[2J\\x1b[H'+(engine==='claude'?'Claude Code':'OpenAI Codex')+'\\r\\n'+(engine==='claude'?'❯':'›')+' '+text+'\\r\\n────────────────────\\r\\n? for shortcuts\\x1b[2;'+(3+text.length)+'H'); }
draw();process.stdin.on('data',data=>{ if(data.includes(3))process.exit(0); if(data.toString().includes('draft'))draw('draft'); if(data.toString().includes('clear'))draw(); });
setInterval(()=>{},1000);
}}
`;
  for (const name of ['claude', 'codex']) fs.writeFileSync(path.join(bin, name), source, { mode: 0o755 });
  fs.writeFileSync(path.join(tmpHome, '.zshenv'), `export PATH='${bin}':$PATH\n`);
  fs.writeFileSync(path.join(configDir, 'resident-agents.json'), JSON.stringify({ version: 1, agents: [definition(engine)] }));
  if (saved) for (const [name, contents] of saved) {
    const file = path.join(tmpHome, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, contents, { mode: 0o600 });
  }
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
      running = await launchAppAndWait({ port: await getFreePort(), prefix: 'resident-runtime-', launchAi: true,
        env: { SHELL: '/bin/zsh' }, config: ({ tmpHome }) => ({ newPaneStartupDir: tmpHome }), seedHome: home => seed(home, engine) });
      let { win, tmpHome } = running;
      await expect.poll(() => launches(tmpHome).length, { timeout: 30000 }).toBe(1);
      await expect.poll(async () => (await states(win))[0]?.conversationId, { timeout: 15000 }).toBe(launches(tmpHome)[0].id);
      const first = (await states(win))[0];
      expect(first.status).toBe('running');
      expect(launches(tmpHome)[0].cwd).toBe(fs.realpathSync(tmpHome));
      const termId = first.termId;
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
      expect(launches(tmpHome)[1].args).toContain('--model');
      if (engine === 'codex') expect(launches(tmpHome)[1].args).toContain('The role definition file has been updated. Read it again now and follow its latest contents.');
      // 停止と再開は同じ会話を引き継ぐ。
      await ipc(win, 'stop', 'resident-one');
      expect((await states(win))[0].status).toBe('stopped');
      await ipc(win, 'resume', 'resident-one');
      await expect.poll(() => launches(tmpHome).length, { timeout: 20000 }).toBe(3);
      expect(launches(tmpHome)[2].id).toBe(first.conversationId);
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
      await ipc(win, 'resume', 'resident-one');
      await expect.poll(() => launches(tmpHome).length, { timeout: 20000 }).toBe(6);
      await ipc(win, 'remove', 'resident-one');
      await expect.poll(() => states(win)).toEqual([]);
      expect(fs.existsSync(path.join(tmpHome, 'sentinel'))).toBe(false);
    } finally { if (running) await closeApp(running); }
  });
}
