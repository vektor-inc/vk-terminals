const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { prepareCloseDiagnostics, selectProcesses, parseCpuTime } = require('./e2e/helpers/close-diagnostics');

function fakeApp(evaluate) {
  const child = new EventEmitter();
  child.pid = process.pid;
  return { child, process: () => child, evaluate };
}

test('プロセス一覧は対象グループ・子孫に絞り、コマンド名だけを残す', () => {
  const rows = selectProcesses('1 0 1 S 0:01.25 /sbin/launchd\n10 1 10 S 0:01.25 /Applications/Electron\n11 10 20 S 0:01.25 /bin/helper\n12 1 10 S 0:01.25 /bin/pty\n13 1 13 S 0:01.25 /bin/other', 10);
  assert.deepEqual(rows.map(row => row.pid), [10, 11, 12]);
  assert.equal(rows[0].command, 'Electron');
});

test('メインの終了イベントと子の exit / close、close 解決を独立して記録する', async () => {
  const previousExitListeners = process.listeners('exit');
  const main = new EventEmitter();
  const app = fakeApp(async (fn, file) => fn({ app: main }, file));
  const diagnostics = await prepareCloseDiagnostics(app);
  try {
    await diagnostics.start();
    main.emit('before-quit');
    main.emit('will-quit');
    main.emit('quit');
    app.child.emit('exit');
    let report = JSON.parse(await diagnostics.report(false));
    assert.match(report.stages['before-quit'], /^\d+ms$/);
    assert.match(report.stages['quit'], /^\d+ms$/);
    assert.match(report.stages['child-exit'], /^\d+ms$/);
    assert.equal(report.stages['child-close'], 'not observed');
    assert.equal(report.stages['app.close-resolved'], 'not observed');
    app.child.emit('close');
    diagnostics.markResolved();
    report = JSON.parse(await diagnostics.report(false));
    assert.match(report.stages['child-close'], /^\d+ms$/);
    assert.match(report.stages['app.close-resolved'], /^\d+ms$/);
  } finally {
    diagnostics.dispose();
    // 偽メインの exit ハンドラをテストプロセスに残さない。
    for (const listener of process.listeners('exit')) {
      if (!previousExitListeners.includes(listener)) process.removeListener('exit', listener);
    }
  }
  assert.equal(app.child.listenerCount('exit'), 0);
});

test('準備が応答しなくても上限で戻り、失敗の詳細や秘密を出さない', async () => {
  const app = fakeApp(() => new Promise(() => {}));
  const diagnostics = await prepareCloseDiagnostics(app, 10);
  try {
    await diagnostics.start();
    const report = JSON.parse(await diagnostics.report(true));
    assert.match(report.preparation, /unavailable/);
    assert.equal(report.snapshot.pid, process.pid);
    assert.equal(typeof report.snapshot.freeMemoryBytes, 'number');
  } finally {
    diagnostics.dispose();
  }
});

test('メイン消滅後も残存プロセスグループを記録する', () => {
  assert.deepEqual(selectProcesses('11 1 10 S 0:01.25 /bin/helper', 10).map(row => row.pid), [11]);
});

for (const outcome of ['unfinished', 'delayed', 'stuck', 'exit-only', 'preparation-failed', 'close-error']) {
  test(`closeApp: ${outcome}`, async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const { closeApp } = require('./e2e/helpers/electron-app');
    let file;
    const app = fakeApp(async (_, destination) => {
      if (outcome === 'preparation-failed') throw new Error('secret');
      file = destination;
    });
    const originalKill = process.kill;
    const forceCleanup = ['stuck', 'exit-only'].includes(outcome);
    let killed = false;
    app.child.pid = forceCleanup ? 987654 : undefined;
    app.child.exitCode = null;
    app.child.signalCode = null;
    // 回収期限後の強制終了と消滅確認も、実プロセスへ送信せず検証する。
    if (forceCleanup) process.kill = (_, signal) => {
      if (killed) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      if (signal === 'SIGKILL') killed = true;
    };
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vkt-close-unit-'));
    let timer;
    app.close = () => {
      if (outcome === 'close-error') return Promise.reject(new Error('close failed'));
      if (file && outcome !== 'unfinished') fs.appendFileSync(file, `quit ${Date.now()}\nprocess-exit ${Date.now()}\n`);
      return new Promise(resolve => {
        if (outcome === 'delayed' || outcome === 'exit-only') timer = setTimeout(() => {
          app.child.emit('exit');
          if (outcome === 'delayed') app.child.emit('close');
          resolve();
        }, 50);
      });
    };
    try {
      const closing = closeApp({ app, tmpRoot }, { appTimeoutMs: 30, processTimeoutMs: 80 });
      if (outcome === 'delayed') await closing;
      else await assert.rejects(closing, outcome === 'close-error' ? /close failed/ :
        ['stuck', 'exit-only'].includes(outcome) ? /process cleanup/ : /application shutdown/);
      if (forceCleanup) assert.equal(killed, true);
      assert.equal(fs.existsSync(tmpRoot), false);
      assert.equal(app.child.listenerCount('close'), 0);
    } finally { clearTimeout(timer); process.kill = originalKill; }
  });
}

for (const exited of [false, true]) {
  test(`強制終了後はグループ消滅を確認する: leader exited=${exited}`, async () => {
    const { closeApp } = require('./e2e/helpers/electron-app');
    const originalKill = process.kill;
    const calls = [];
    const app = fakeApp(async () => { throw new Error('unavailable'); });
    app.child.pid = 987654;
    app.child.exitCode = exited ? 0 : null;
    app.child.signalCode = null;
    app.close = () => new Promise(() => {});
    let killed = false;
    let transientProbe = true;
    process.kill = (pid, signal) => {
      calls.push([pid, signal]);
      if (pid < 0 && signal === 0 && killed && transientProbe) {
        transientProbe = false;
        throw Object.assign(new Error('reaping'), { code: 'EPERM' });
      }
      if ((pid > 0 && (exited || killed)) || (pid < 0 && signal === 0 && killed)) {
        throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      }
      if (signal === 'SIGKILL') killed = true;
    };
    try {
      await assert.rejects(closeApp({ app }, { appTimeoutMs: 10, processTimeoutMs: 50 }), exited ? /process cleanup/ : /application shutdown/);
      assert.ok(calls.some(([pid, signal]) => pid === -987654 && signal === 'SIGKILL'));
      assert.ok(calls.some(([pid, signal]) => pid === -987654 && signal === 0));
    } finally { process.kill = originalKill; }
  });
}

test('終了済み PID の再利用先へ SIGKILL を送らない', async () => {
  const { closeApp } = require('./e2e/helpers/electron-app');
  const originalKill = process.kill;
  const app = fakeApp(async () => { throw new Error('unavailable'); });
  app.child.pid = 987654;
  app.child.exitCode = 0;
  app.child.signalCode = null;
  app.close = async () => { throw new Error('close failed'); };
  const signals = [];
  process.kill = (_, signal) => { signals.push(signal); };
  try {
    await assert.rejects(closeApp({ app }), /close failed/);
    assert.deepEqual(signals, [0]);
  } finally { process.kill = originalKill; }
});

// 終了後に Playwright の process 登録が消えても元の診断を失わない。
test('closeApp: 終了後の process() の例外で close の失敗を上書きしない', async () => {
  const { closeApp } = require('./e2e/helpers/electron-app');
  const app = fakeApp(async () => {});
  app.child.pid = undefined;
  app.close = async () => {
    app.process = () => { throw new TypeError('registration removed'); };
    throw new Error('original close error');
  };
  await assert.rejects(closeApp({ app }), /original close error.*stages/);
  await assert.rejects(closeApp({ app }), /original close error/);
});

test('準備タイムアウト後の遅延登録と再試行は重複せず、終了記録で判定する', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vkt-retry-unit-'));
  const previous = process.listeners('exit');
  const main = new EventEmitter();
  let late;
  let destination;
  let calls = 0;
  const app = fakeApp((fn, file) => {
    destination = file;
    if (++calls === 1) return new Promise(resolve => { late = () => { fn({ app: main }, file); resolve(); }; });
    return Promise.resolve(fn({ app: main }, file));
  });
  const diagnostics = await prepareCloseDiagnostics(app, 1, root);
  try {
    assert.equal(diagnostics.ready, false);
    late();
    await diagnostics.start();
    main.emit('quit');
    fs.appendFileSync(destination, `process-exit ${Date.now()}\n`);
    assert.equal(diagnostics.completedWithin(1000), true);
    // 再試行前に終了済みなら once は消えるため、新しい偽メインで登録重複も検査する。
    await diagnostics.prepare(20);
    assert.equal(main.listenerCount('before-quit'), 1);
    assert.equal(main.listenerCount('quit'), 0);
    assert.equal(diagnostics.ready, true);
    assert.ok(destination.startsWith(root + path.sep));
    assert.equal(fs.readFileSync(destination, 'utf8').match(/quit /g).length, 1);
  } finally {
    diagnostics.dispose();
    assert.deepEqual(fs.readdirSync(root), []);
    fs.rmSync(root, { recursive: true, force: true });
    for (const listener of process.listeners('exit')) if (!previous.includes(listener)) process.removeListener('exit', listener);
  }
});

// 同じ HOME で起動し直しても、前の終了記録を次のアプリへ流用しない。
test('同じ tmpRoot の再起動では記録先を分離し、親の削除で全て回収する', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vkt-restart-unit-'));
  const files = [];
  const diagnostics = [];
  try {
    for (let i = 0; i < 2; i++) {
      const app = fakeApp(async (_, file) => { files.push(file); });
      diagnostics.push(await prepareCloseDiagnostics(app, 20, root));
      await diagnostics[i].start();
    }
    assert.notEqual(files[0], files[1]);
    fs.appendFileSync(files[0], `quit ${Date.now()}\nprocess-exit ${Date.now()}\n`);
    assert.equal(diagnostics[0].completedWithin(1000), true);
    assert.equal(diagnostics[1].completedWithin(1000), false);
    fs.rmSync(root, { recursive: true, force: true });
    assert.ok(files.every(file => !fs.existsSync(file)));
  } finally {
    for (const item of diagnostics) item.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// 起動済み診断の登録だけを差し替え、実際の診断と closeApp を組み合わせる。
function closeAppWithDiagnostics(app, diagnostics) {
  const fs = require('node:fs');
  const filename = require.resolve('./e2e/helpers/electron-app');
  const loaded = { exports: {} };
  require('node:vm').runInNewContext(fs.readFileSync(filename, 'utf8'), {
    require: require('node:module').createRequire(filename), module: loaded,
    __dirname: require('node:path').dirname(filename), process, setTimeout,
    WeakMap: class extends WeakMap {
      constructor() { super(); this.set(app, diagnostics); }
    },
  });
  return loaded.exports.closeApp;
}

for (const state of ['exit', 'signal', 'undefined', 'throws']) {
  for (const pending of [false, true]) {
    test(`終了済みアプリ: ${state}, close pending=${pending}`, async () => {
      const fs = require('node:fs');
      const root = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'vkt-exited-'));
      const app = fakeApp(async () => {});
      app.child.pid = undefined;
      let diagnostics;
      if (['exit', 'signal'].includes(state)) {
        diagnostics = await prepareCloseDiagnostics(app, 20, root);
        app.child.exitCode = state === 'exit' ? 1 : null;
        app.child.signalCode = state === 'signal' ? 'SIGTERM' : null;
        app.child.emit('exit');
        app.child.emit('close');
        // 控えた子を使い、準備の再試行はしない。
        app.process = () => { throw new Error('removed'); };
      } else app.process = () => {
        if (state === 'throws') throw new Error('removed');
        return undefined;
      };
      app.evaluate = async () => { assert.fail('再準備しない'); };
      app.close = () => pending ? new Promise(() => {}) : Promise.resolve();
      const closeApp = closeAppWithDiagnostics(app, diagnostics);
      try {
        const closing = closeApp({ app, tmpRoot: root }, { appTimeoutMs: 40, processTimeoutMs: 30 });
        if (pending) await assert.rejects(closing, /process cleanup/);
        else await closing;
        assert.equal(fs.existsSync(root), false);
      } finally { diagnostics?.dispose(); fs.rmSync(root, { recursive: true, force: true }); }
    });
  }
}

test('閉じ始めた後の記録なしの終了は成功にしない', async () => {
  const app = fakeApp(async () => {});
  app.child.pid = undefined;
  app.child.exitCode = null;
  app.child.signalCode = null;
  app.close = async () => {
    app.child.exitCode = 1;
    app.child.emit('exit');
    app.child.emit('close');
  };
  await assert.rejects(require('./e2e/helpers/electron-app').closeApp({ app }, {
    appTimeoutMs: 20, processTimeoutMs: 30,
  }), /application shutdown/);
});
