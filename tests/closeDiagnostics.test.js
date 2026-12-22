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

test('準備の例外でも終了でき、一時 HOME を削除する', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { closeApp } = require('./e2e/helpers/electron-app');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vkt-close-unit-'));
  const app = fakeApp(async () => { throw new Error('secret'); });
  let closed = false;
  app.close = async () => { closed = true; };
  await closeApp({ app, tmpRoot });
  assert.equal(closed, true);
  assert.equal(fs.existsSync(tmpRoot), false);
  assert.equal(app.child.listenerCount('exit'), 0);
});

test('メイン消滅後も残存プロセスグループを記録する', () => {
  assert.deepEqual(selectProcesses('11 1 10 S 0:01.25 /bin/helper\n12 1 12 S 0:01.25 /bin/other', 10).map(row => row.pid), [11]);
});

// 実際の終了や高負荷を起こさず、イベント記録だけで延長条件を確かめる。
for (const outcome of ['close', 'exit', 'timeout', 'incomplete']) {
  test(`追加観測: ${outcome}`, async () => {
    const fs = require('node:fs');
    let file;
    const app = fakeApp(async (_, destination) => { file = destination; });
    const diagnostics = await prepareCloseDiagnostics(app);
    await diagnostics.start();
    fs.appendFileSync(file, `quit ${Date.now()}\n`);
    if (outcome !== 'incomplete') fs.appendFileSync(file, `process-exit ${Date.now()}\n`);
    let timer;
    try {
      if (outcome === 'close' || outcome === 'exit') {
        timer = setTimeout(() => {
          app.child.emit('exit');
          if (outcome === 'close') app.child.emit('close');
        }, 5);
      }
      await diagnostics.observeAfterTimeout(25);
      const report = JSON.parse(await diagnostics.report(false));
      if (outcome === 'incomplete') assert.equal(report.observation, undefined);
      else {
        assert.equal(report.observation.naturalExit, outcome === 'close' || outcome === 'exit');
        assert.equal(report.observation.childCloseAfterCloseStartMs !== null, outcome === 'close');
        if (outcome === 'timeout') assert.ok(report.observation.waitedMs >= 20);
      }
    } finally {
      clearTimeout(timer);
      diagnostics.dispose();
    }
    assert.equal(app.child.listenerCount('close'), 0);
  });
}

test('累積CPU時間は分・時・日と小数秒を扱う', () => {
  assert.equal(parseCpuTime('0:01.25'), 1250);
  assert.equal(parseCpuTime('01:02:03'), 3723000);
  assert.equal(parseCpuTime('2-01:02:03'), 176523000);
  assert.equal(parseCpuTime('unknown'), null);
  assert.equal(selectProcesses('10 1 10 R 0:01.25 /bin/app', 10)[0].cpuTimeMs, 1250);
});

test('追加観測で自然終了しても10秒超過の失敗は保持する', async () => {
  const helperPath = require.resolve('./e2e/helpers/electron-app');
  const diagnosticsModule = require('./e2e/helpers/close-diagnostics');
  const original = diagnosticsModule.prepareCloseDiagnostics;
  let observed = false;
  let disposed = false;
  diagnosticsModule.prepareCloseDiagnostics = async () => ({
    start() {}, markResolved() {},
    report: async () => '{"observation":{"naturalExit":true}}',
    observeAfterTimeout: async () => { observed = true; },
    dispose() { disposed = true; },
  });
  delete require.cache[helperPath];
  try {
    const { closeApp } = require(helperPath);
    const app = fakeApp(async () => {});
    app.child.pid = undefined;
    app.close = () => new Promise(() => {});
    await assert.rejects(closeApp({ app }), /did not resolve within 10000ms.*naturalExit/);
    assert.equal(observed, true);
    assert.equal(disposed, true);
  } finally {
    diagnosticsModule.prepareCloseDiagnostics = original;
    delete require.cache[helperPath];
  }
});
