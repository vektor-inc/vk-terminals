'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { spawn, execFile } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { createRestartApplication } = require('../utils/restartApplication');
const { createTailscaleServeDetector, runTailscaleCommand } = require('../utils/tailscaleServe');

async function waitFor(check, message, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(20);
  }
  assert.fail(message);
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

// main.js の実際の結線を実行し、検出器へ同じ signal が渡ることも検証する。
function mainLifecycle(run) {
  const source = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8');
  const app = new EventEmitter();
  let detect;
  const context = vm.createContext({ app, AbortController, process: { env: {} }, createTailscaleServeDetector: options => {
    detect = createTailscaleServeDetector({ ...options, run });
    return detect;
  } });
  vm.runInContext(source.match(/const shellPathAbort = new AbortController\(\);[\s\S]*?(?=\n\n)/)[0], context);
  vm.runInContext(source.match(/const detectTailscaleServe = createTailscaleServeDetector\([\s\S]*?\n\}\);/)[0], context);
  const directExits = [...source.matchAll(/[^\n]*app\.exit\(0\);/g)];
  return { app, detect, directExits, source, context };
}

for (const wrapper of [false, true]) {
  for (const ending of ['timeout', 'before-quit', 'will-quit', 'app.exit', 'restart']) {
    test(`応答しない ${wrapper ? 'シェル経由' : '本体'} を ${ending} で子ごと終了する`, { skip: process.platform === 'win32', timeout: 15000 }, async (t) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vkt-tailscale-process-'));
      const pidFile = path.join(dir, 'pid');
      const binary = path.join(dir, 'fake');
      const script = path.join(dir, 'wrapper');
      fs.writeFileSync(binary, `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);\n`, { mode: 0o755 });
      fs.writeFileSync(script, `#!/bin/sh\n"${binary}"\nwait\n`, { mode: 0o755 });
      let child;
      let pid;
      // red 検証では旧実装の既定 execFile に同じ偽コマンドを渡す。
      const run = (_command, args, options, callback) => {
        const command = wrapper ? script : binary;
        if (runTailscaleCommand) {
          runTailscaleCommand(command, args, options, callback, { spawnProcess: (...values) => {
            child = spawn(...values);
            return child;
          } });
        } else child = execFile(command, args, options, callback);
      };
      const lifecycle = mainLifecycle(run);
      t.after(async () => {
        // このテストが生成した PID だけを片付ける。red 時の残存も回収する。
        lifecycle.app.emit('before-quit');
        if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
        if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        if (child) await new Promise(resolve => {
          if (child.exitCode !== null || child.signalCode !== null) resolve();
          else child.once('close', resolve);
        });
        fs.rmSync(dir, { recursive: true, force: true });
      });
      const result = lifecycle.detect(13847);
      await waitFor(() => fs.existsSync(pidFile), '偽コマンドが起動しない');
      pid = Number(fs.readFileSync(pidFile, 'utf8'));
      assert.ok(alive(pid));
      if (ending === 'restart') {
        // main.js の結線と共有の再起動処理を通し、別ファイルの直接終了も検証する。
        const calls = [];
        Object.assign(lifecycle.context, {
          createRestartApplication,
          ptyShutdownGate: { state: 'idle', markShuttingDown() {} },
          cleanupPtys: async () => {},
          internalBrowser: null,
          saveStopRecordsBeforeExit: () => {},
          LOG_PREFIX: 'test',
          console,
        });
        lifecycle.app.relaunch = () => calls.push('relaunch');
        lifecycle.app.exit = code => calls.push(`exit:${code}`);
        vm.runInContext(lifecycle.source.match(/const restartApplication = createRestartApplication\([\s\S]*?\n\}\);/)[0], lifecycle.context);
        await vm.runInContext('restartApplication()', lifecycle.context);
        assert.deepEqual(calls, ['relaunch', 'exit:0']);
      } else if (ending === 'app.exit') {
        assert.equal(lifecycle.directExits.length, 2);
        for (const match of lifecycle.directExits) {
          const before = lifecycle.source.slice(0, match.index).trimEnd().split('\n').at(-1).trim();
          assert.equal(before, 'shellPathAbort.abort();', '直接終了も検出を中止する');
        }
        // app.exit の直前に実行される中止処理を、タイムアウト前に実行する。
        vm.runInContext('shellPathAbort.abort();', lifecycle.context);
      } else if (ending !== 'timeout') lifecycle.app.emit(ending);
      // 終了要求の後は3秒のタイマーを待たずに本体を停止する。
      if (ending !== 'timeout') await waitFor(() => !alive(pid), '終了要求後も本体が動いている', 1500);
      assert.equal(await result, '');
      await waitFor(() => !alive(pid), `本体 PID ${pid} が残っている`);
      await waitFor(() => !alive(child.pid), `起動プロセス PID ${child.pid} が残っている`);
      if (ending !== 'timeout') {
        assert.equal(await lifecycle.detect(13848), '', '終了開始後は再起動しない');
      }
    });
  }
}
