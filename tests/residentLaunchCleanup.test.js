'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { checkCodexLaunch } = require('../utils/residentAgentRunner');
const { listProcessTable } = require('../utils/agentLifecycle');

// #784: 偽の確認用 CLI と孫だけを起動し、終了後の残存を実際の PID で調べる。
const fake = `#!${process.execPath}
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const dir = process.env.FAKE_DIR, shape = process.env.SHAPE;
fs.appendFileSync(dir + '/pids', process.pid + '\\n');
if (shape !== 'direct') {
  const c = spawn(process.execPath, ['-e', "require('fs').appendFileSync(process.env.FAKE_DIR+'/pids',process.pid+'\\\\n');setInterval(()=>{},1000)"], {stdio:'inherit'});
  if (shape === 'wrapper') process.on('SIGTERM', () => { c.kill(); setTimeout(()=>process.exit(), 30); });
  if (shape === 'early') process.on('SIGTERM', () => process.exit());
}
if (shape === 'stubborn') process.on('SIGTERM', () => {});
if (process.env.WAIT_FOR_RETRY) process.on('SIGTERM', () => {
  const wait = setInterval(() => { if (fs.existsSync(dir+'/retried')) process.exit(); }, 5);
});
// 孫の準備後に応答するため、固定の起動時間に依存させない。
const ready = setInterval(() => {
  const pids = fs.readFileSync(dir + '/pids','utf8').trim().split(/\\s+/);
  if (shape !== 'direct' && pids.length < 2) return;
  clearInterval(ready); fs.writeFileSync(dir+'/ready','');
  if (process.env.OUTCOME === 'exit') process.exit();
}, 5);
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line);
  const wait = setInterval(() => {
    if (!fs.existsSync(dir+'/ready')) return;
    clearInterval(wait);
    if (process.env.OUTCOME === 'timeout' || process.env.OUTCOME === 'signal') return;
    if (process.env.OUTCOME === 'large') return console.log('x'.repeat(1024*1024+1));
    if (process.env.OUTCOME === 'error') return console.log(JSON.stringify({id:m.id,error:{code:1}}));
    if(m.id===1) console.log(JSON.stringify({id:1,result:{}}));
    if(m.id===2) console.log(JSON.stringify({id:2,result:{activePermissionProfile:{id:process.env.OUTCOME==='mismatch'?'other':'test',extends:null},sandbox:{type:'readOnly'},approvalPolicy:'never'}}));
  },5);
});
setInterval(()=>{},1000);
`;
function setup(t, shape, outcome) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-cleanup-'));
  fs.writeFileSync(path.join(dir,'codex'), fake, {mode:0o755});
  const pids = () => { try { return fs.readFileSync(path.join(dir,'pids'),'utf8').trim().split(/\s+/).map(Number); } catch { return []; } };
  t.after(() => {
    for (const pid of pids()) { try { process.kill(pid,'SIGKILL'); } catch {} }
    fs.rmSync(dir,{recursive:true,force:true});
  });
  return {dir,pids, options:{cwd:dir,env:{PATH:dir,FAKE_DIR:dir,SHAPE:shape,OUTCOME:outcome},permissionArguments:[],permissionProfile:'test',timeout:3000,grace:80,cleanupTimeout:2500}};
}
async function assertGone(pids) {
  const table = await listProcessTable();
  for (const pid of pids) assert.ok(!table.has(pid) || table.get(pid).stat.startsWith('Z'), `remaining pid ${pid}`);
}
for (const shape of ['direct','wrapper','stubborn','holder','early']) {
  for (const outcome of ['ok', 'timeout', ...(shape === 'early' ? ['mismatch','error','large','exit'] : [])]) {
    test(`確認プロセスの回収: ${shape} / ${outcome}`, {timeout:8000}, async t => {
      const f = setup(t,shape,outcome);
      const listeners = ['SIGHUP','SIGTERM','SIGINT'].map(signal => process.listenerCount(signal));
      const started = Date.now();
      if(outcome === 'ok') await checkCodexLaunch(f.options);
      else await assert.rejects(checkCodexLaunch(f.options), {reason:'restriction-unconfirmed'});
      assert.ok(Date.now()-started < 6000);
      assert.deepEqual(['SIGHUP','SIGTERM','SIGINT'].map(signal => process.listenerCount(signal)), listeners);
      await assertGone(f.pids());
    });
  }
}
for (const signal of ['SIGHUP','SIGTERM','SIGINT']) {
  test(`確認中の中断を回収後に伝える: ${signal}`, {timeout:8000}, async t => {
    const f = setup(t,'early','signal');
    const driver = spawn(process.execPath,['-e',`require(${JSON.stringify(path.resolve(__dirname,'../utils/residentAgentRunner'))}).checkCodexLaunch(${JSON.stringify(f.options)}).then(()=>require('fs').writeFileSync(${JSON.stringify(path.join(f.dir,'main'))},''))`],{detached:true,stdio:'ignore'});
    t.after(()=>driver.kill('SIGKILL'));
    const exit = new Promise(resolve=>driver.on('exit',(code, sig)=>resolve(sig)));
    const until = Date.now()+4000;
    while(!fs.existsSync(path.join(f.dir,'ready'))) {
      assert.ok(Date.now()<until); await new Promise(r=>setTimeout(r,10));
    }
    process.kill(-driver.pid,signal);
    assert.equal(await exit,signal);
    assert.equal(fs.existsSync(path.join(f.dir,'main')),false);
    await assertGone(f.pids());
  });
}

test('プロセス表の取得障害でも期限内に決着する', {timeout:5000}, async t => {
  const f = setup(t,'direct','ok');
  f.options.cleanupTimeout = 250;
  let calls = 0;
  f.options.list = async () => { calls++; throw new Error('unavailable'); };
  await assert.rejects(checkCodexLaunch(f.options), /cleanup timed out/);
  assert.ok(calls > 1);
});

test('途中からプロセス表を取得できない場合も期限内に失敗する', {timeout:5000}, async t => {
  const f = setup(t,'wrapper','ok');
  f.options.cleanupTimeout = 250;
  let calls = 0;
  f.options.list = async () => {
    if (++calls > 1) throw new Error('unavailable');
    return listProcessTable();
  };
  await assert.rejects(checkCodexLaunch(f.options), /cleanup timed out/);
  assert.ok(calls > 2);
});

// #784: 初回と途中の取得障害を、実際の子孫の回収まで確かめる。
for (const [shape, failedCall] of [['direct',1],['direct',2],['direct',4],['wrapper',1],['wrapper',2]]) {
  test(`一時的なプロセス表の取得障害から回復する: ${shape} / ${failedCall}`, {timeout:5000}, async t => {
    const f = setup(t,shape,'ok');
    // 途中の取得まで子を保持し、実行速度によって検証が抜けるのを防ぐ。
    if (failedCall === 4) { f.options.env.WAIT_FOR_RETRY = '1'; f.options.grace = 1000; }
    let calls = 0;
    f.options.list = async () => {
      if (++calls === failedCall) {
        fs.writeFileSync(path.join(f.dir,'retried'), '');
        throw new Error('temporarily unavailable');
      }
      return listProcessTable();
    };
    await checkCodexLaunch(f.options);
    assert.ok(calls > failedCall, `取得回数 ${calls}`);
    await assertGone(f.pids());
  });
}

test('取得の再試行中も通常終了の猶予は延長しない', {timeout:5000}, async t => {
  const f = setup(t,'stubborn','ok');
  let retryUntil;
  let terminatedAt;
  let forcedAt;
  let calls = 0;
  let recoveredCall;
  let forcedCall;
  f.options.kill = (pid, signal) => {
    if (signal === 'SIGKILL' && pid === f.pids()[0]) { forcedAt ||= Date.now(); forcedCall ||= calls; }
    process.kill(pid, signal);
  };
  f.options.list = async () => {
    calls++;
    if (retryUntil && Date.now() < retryUntil) throw new Error('temporarily unavailable');
    const table = await listProcessTable();
    if (!retryUntil) {
      terminatedAt = Date.now();
      retryUntil = terminatedAt + 180;
    } else recoveredCall ||= calls;
    return table;
  };
  await checkCodexLaunch(f.options);
  assert.ok(forcedAt - terminatedAt >= 180);
  assert.equal(forcedCall, recoveredCall);
  await assertGone(f.pids());
});

test('取得後の予期しない例外は取得の再試行に含めない', {timeout:5000}, async t => {
  const f = setup(t,'direct','ok');
  f.options.cleanupTimeout = 250;
  const failure = new Error('unexpected process table operation');
  let calls = 0;
  f.options.list = async () => { calls++; return { get() { throw failure; } }; };
  await assert.rejects(checkCodexLaunch(f.options), error => error === failure);
  assert.equal(calls, 1);
});

// 記録した起動時刻と違う PID には、通常終了も強制終了も送らない。
test('記録後にプロセスの同一性が変わった場合は送信対象から外す', {timeout:5000}, async t => {
  const f = setup(t,'early','ok');
  const sent = [];
  let calls = 0;
  let descendant;
  f.options.list = async () => {
    const table = await listProcessTable();
    descendant ||= f.pids()[1];
    if (++calls > 1 && table.has(descendant)) table.set(descendant, {...table.get(descendant), lstart:'Thu Dec 24 01:00:00 2020'});
    return table;
  };
  f.options.kill = (pid, signal) => { sent.push(pid); process.kill(pid, signal); };
  await checkCodexLaunch(f.options);
  assert.ok(descendant);
  assert.equal(sent.includes(descendant), false);
});
