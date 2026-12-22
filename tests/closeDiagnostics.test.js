const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { prepareCloseDiagnostics, selectProcesses } = require('./e2e/helpers/close-diagnostics');

function fakeApp(evaluate) {
  const child = new EventEmitter();
  child.pid = process.pid;
  return { child, process: () => child, evaluate };
}

test('プロセス一覧は対象グループ・子孫に絞り、コマンド名だけを残す', () => {
  const rows = selectProcesses('1 0 1 S /sbin/launchd\n10 1 10 S /Applications/Electron\n11 10 20 S /bin/helper\n12 1 10 S /bin/pty\n13 1 13 S /bin/other', 10);
  assert.deepEqual(rows.map(row => row.pid), [10, 11, 12]);
  assert.equal(rows[0].command, 'Electron');
});

test('メインの終了イベントと子の exit / close、close 解決を独立して記録する', async () => {
  const previousExitListeners = process.listeners('exit');
  const main = new EventEmitter();
  const app = fakeApp(async (fn, file) => fn({ app: main }, file));
  const diagnostics = await prepareCloseDiagnostics(app);
  try {
    diagnostics.start();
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
    diagnostics.start();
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
  assert.deepEqual(selectProcesses('11 1 10 S /bin/helper\n12 1 12 S /bin/other', 10).map(row => row.pid), [11]);
});
