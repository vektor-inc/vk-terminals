'use strict';
// CLI 本体の確認に使うプロセスの状態とコマンドを、実際のプロセス表から読めること（macOS と Linux）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { listProcessTable } = require('../utils/agentLifecycle');
const { listProcessCommands } = require('../utils/backgroundWork');

test('終了を回収していない子はゾンビの状態で読め、動いている子はコマンドを読める', { skip: process.platform === 'win32' }, async t => {
  // シェルを sleep に置き換えると、先に終わった子は回収されないまま残る。
  const parent = spawn('/bin/sh', ['-c', 'sleep 0.1 & sleep 30 & exec sleep 30'], { detached: true, stdio: 'ignore' });
  t.after(() => { try { process.kill(-parent.pid, 'SIGKILL'); } catch { /* 終了済み */ } });
  let children = [];
  for (let i = 0; i < 100; i++) {
    children = [...(await listProcessTable()).values()].filter(row => row.ppid === parent.pid);
    if (children.length === 2 && children.some(row => row.stat.startsWith('Z'))) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const alive = children.filter(row => !row.stat.startsWith('Z'));
  assert.equal(children.length, 2);
  assert.equal(alive.length, 1);
  const commands = await listProcessCommands([alive[0].pid]);
  assert.match(commands.get(alive[0].pid).command, /sleep 30$/);
  assert.equal(Date.parse(commands.get(alive[0].pid).lstart), Date.parse(alive[0].lstart));
});
