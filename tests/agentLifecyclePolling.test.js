'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAgentLifecycleStore, inspectLifecycle, PS_FAILURE_LIMIT, MARKER_PREFIX, READY_MARKER_PREFIX } = require('../utils/agentLifecycle');

const START = 'Fri Oct 16 10:00:00 2026';
const row = (pid, ppid, pgid, tpgid) => ({ pid, ppid, pgid, tpgid, stat: 'S', lstart: START });
const table = (...rows) => new Map(rows.map((process) => [process.pid, process]));
const flush = () => new Promise(setImmediate);

// 実時間を待たず、予約・実行中の ps と各種期限を別々に操作する。
function fixture(t, options = {}) {
  let time = 0;
  let nextTimer = 0;
  let calls = 0;
  let read;
  let processes = table(row(10, 1, 10, 10));
  const timers = new Map();
  const logs = [];
  const store = createAgentLifecycleStore({
    ...options, platform: 'darwin', now: () => time,
    listProcesses: () => { calls += 1; return read ? read() : Promise.resolve(processes); },
    setTimer: (callback, delay) => { const id = ++nextTimer; timers.set(id, { callback, at: time + delay, delay }); return id; },
    clearTimer: (id) => timers.delete(id), log: (message) => logs.push(message),
  });
  t.after(() => store.close());
  const next = () => [...timers].sort((a, b) => a[1].at - b[1].at)[0];
  const start = () => {
    const [id, timer] = next();
    timers.delete(id);
    time = timer.at;
    return timer.callback();
  };
  const add = (id = 'pane', shellPid = 10, saved = processes) => {
    store.initialize(id, 1);
    assert.equal(store.restore(id, 1, shellPid, saved, [[shellPid + 10, START]]), true);
  };
  return {
    store, timers, logs, add, start, next,
    tick: async () => { await start(); },
    sleep: (delay) => new Promise((resolve) => { timers.set(++nextTimer, { callback: resolve, at: time + delay, delay }); }),
    advance: async (until) => {
      let failure;
      while (next() && next()[1].at <= until) {
        const pending = start();
        if (pending?.then) pending.catch((error) => { failure = error; });
        await flush();
        if (failure) throw failure;
      }
      time = until;
      await flush();
    },
    calls: () => calls, now: () => time, setTime: (value) => { time = value; },
    setTable: (value) => { processes = value; }, setRead: (value) => { read = value; },
    delay: () => next()?.[1].at - time,
  };
}

const alive = () => table(row(10, 1, 10, 20), row(20, 10, 20, 20));
const ready = (f) => f.store.filterOutput('pane', `${READY_MARKER_PREFIX}${f.store.getEntry('pane', 1).marker}:ok\x07`);
const complete = (f) => f.store.filterOutput('pane', `${MARKER_PREFIX}${f.store.getEntry('pane', 1).marker}\x07`);
async function activate(f) {
  const token = f.store.initialize('pane', 1);
  await f.store.prepare('pane', 1, token, 10, 'claude', '/bin/zsh');
  ready(f);
  assert.equal(await f.store.activate('pane', 1, token), true);
  f.setTable(alive());
  return token;
}
async function reachNormal(f) {
  await activate(f);
  while (f.now() < 5000) await f.tick();
  assert.equal(f.delay(), 500);
}

test('共有監視: 1・4・8ペインでも10秒のps回数は20回', async (t) => {
  for (const count of [1, 4, 8]) {
    const f = fixture(t);
    const rows = Array.from({ length: count }, (_, i) => [row(10 + i * 100, 1, 10 + i * 100, 20 + i * 100), row(20 + i * 100, 10 + i * 100, 20 + i * 100, 20 + i * 100)]).flat();
    f.setTable(table(...rows));
    for (let i = 0; i < count; i += 1) f.add(String(i), 10 + i * 100, table(...rows));
    assert.equal(f.timers.size, 1);
    for (let i = 0; i < 20; i += 1) await f.tick();
    assert.equal(f.calls(), 20);
    assert.equal(f.now(), 10000);
  }
});

test('共有監視: ps実行中に追加したペインには古い表を使わず、psを重ねない', async (t) => {
  const f = fixture(t); f.setTable(alive()); f.add();
  let resolve;
  f.setRead(() => new Promise((done) => { resolve = done; }));
  const pending = f.start(); await flush();
  f.add('new', 110, table(row(110, 1, 110, 120), row(120, 110, 120, 120)));
  assert.equal(f.timers.size, 0);
  assert.equal(f.calls(), 1);
  resolve(table()); await pending;
  assert.equal(f.store.get('new', 1), 'running');
  assert.equal(f.store.getEntry('new', 1).cancelled, false);
  f.setRead(null);
  f.setTable(table(row(110, 1, 110, 120), row(120, 110, 120, 120)));
  await f.tick();
  assert.equal(f.calls(), 2);
  assert.equal(f.store.get('new', 1), 'running');
});

test('共有監視: 固定間隔でもペイン数に比例してpsを増やさない', async (t) => {
  const f = fixture(t, { pollIntervalMs: 100 }); f.setTable(alive());
  for (let i = 0; i < 8; i += 1) f.add(String(i));
  assert.equal(f.timers.size, 1);
  for (let i = 0; i < 100; i += 1) await f.tick();
  assert.equal(f.now(), 10000);
  assert.equal(f.calls(), 100);
});

for (const action of ['prepare', 'activate', 'restore', 'initialize']) {
  for (const failed of [false, true]) {
    test(`共有監視: ps取得中の${action}に古い${failed ? '失敗' : '表'}を適用しない`, async (t) => {
      const f = fixture(t);
      const token = await activate(f); await f.tick();
      const entry = f.store.getEntry('pane', 1);
      let resolve; let reject;
      f.setRead(() => new Promise((done, fail) => { resolve = done; reject = fail; }));
      const pending = f.start(); await flush();
      // 同じentry・世代・launchTokenでの再利用も含む。
      let changed;
      if (action === 'prepare') changed = f.store.prepare('pane', 1, token, 10, 'claude', '/bin/zsh');
      if (action === 'activate') changed = f.store.activate('pane', 1, token);
      if (action === 'restore') assert.equal(f.store.restore('pane', 1, 10, alive(), [[20, START]]), true);
      if (action === 'initialize') f.store.initialize('pane', 2);
      await flush();
      assert.equal(f.calls(), 4);
      f.setRead(null);
      f.setTable(table(row(10, 1, 10, 10)));
      if (failed) reject(new Error('ps failed')); else resolve(table());
      await pending;
      if (changed) {
        const result = await changed;
        assert.equal(action === 'prepare' ? result.status : result, action === 'prepare' ? 'ready' : true);
      }
      const current = f.store.getEntry('pane', action === 'initialize' ? 2 : 1);
      assert.equal(current.cancelled, false);
      assert.equal(current.psFailures, 0);
      assert.deepEqual(f.logs, []);
      if (action !== 'initialize') assert.equal(current, entry);
    });
  }
}

test('共有監視: 起動後5秒とwaitForEarlyExit待機中は100ms、通常は500ms', async (t) => {
  const f = fixture(t); const token = await activate(f);
  while (f.now() < 5000) { assert.equal(f.delay(), 100); await f.tick(); }
  assert.equal(f.delay(), 500);
  const waiter = f.store.waitForEarlyExit('pane', 1, token, 1000);
  assert.equal(f.delay(), 100);
  while (f.now() < 6000) await f.tick();
  assert.equal(await waiter, false);
  // 期限直前に予約された100msの確認を終えれば通常に戻る。
  if (f.delay() < 500) await f.tick();
  assert.equal(f.delay(), 500);
});

test('共有監視: 早い完了の合図でもactivate後5秒の高速監視を短くしない', async (t) => {
  const f = fixture(t); await activate(f); await f.tick(); complete(f);
  while (f.now() < 5000) { assert.equal(f.delay(), 100); await f.tick(); }
  assert.equal(f.delay(), 500);
});

test('共有監視: 後継取得期限の間は100ms、取得後は500ms', async (t) => {
  const f = fixture(t); await reachNormal(f);
  f.setTable(table(row(10, 1, 10, 10))); await f.tick();
  assert.equal(f.delay(), 100);
  assert.ok(f.store.getEntry('pane', 1).acquisitionTimer);
  f.setTable(table(row(10, 1, 10, 30), row(30, 10, 30, 30))); await f.tick();
  assert.equal(f.store.get('pane', 1), 'running');
  assert.equal(f.store.getEntry('pane', 1).acquisitionTimer, null);
  assert.equal(f.delay(), 500);
});

test('共有監視: 合図が500msの待ちを短縮し、3秒後と復元後は500ms', async (t) => {
  const f = fixture(t); await reachNormal(f);
  f.setTime(5100); complete(f);
  assert.equal(f.delay(), 100);
  while (f.now() < 8100) { assert.equal(f.delay(), 100); await f.tick(); }
  assert.equal(f.store.getEntry('pane', 1).completionReceived, true);
  assert.equal(f.delay(), 500);
  // 復元では完了受信フラグが立つが、短い間隔を継続しない。
  f.store.restore('pane', 1, 10, alive(), [[20, START]]);
  await f.tick();
  assert.equal(f.delay(), 500);
});

test('共有監視: 1ペインの高速監視が全ペインの500ms待ちを短縮する', async (t) => {
  const f = fixture(t); f.add('restored', 110, table(row(110, 1, 110, 120), row(120, 110, 120, 120)));
  assert.equal(f.delay(), 500);
  await activate(f);
  f.setTable(table(...alive().values(), row(110, 1, 110, 120), row(120, 110, 120, 120)));
  assert.equal(f.delay(), 100);
  await f.tick();
  assert.equal(f.store.get('restored', 1), 'running');
  assert.equal(f.store.get('pane', 1), 'running');
  assert.equal(f.calls(), 3);
});

test('共有監視: 合図より前に取得を始めた表は使わず次のpsで終了を判定', async (t) => {
  const f = fixture(t); await reachNormal(f);
  let resolve;
  f.setRead(() => new Promise((done) => { resolve = done; }));
  const pending = f.start(); await flush(); complete(f);
  resolve(table(row(10, 1, 10, 10))); await pending;
  assert.equal(f.store.get('pane', 1), 'running');
  f.setRead(null); f.setTable(table(row(10, 1, 10, 10))); await f.tick();
  assert.equal(f.store.get('pane', 1), 'exited');
  assert.equal(f.timers.size, 0);
});

test('共有監視: 1ペインの判定例外でも他のペインを監視し続ける', async (t) => {
  const f = fixture(t); f.setTable(alive()); f.add('bad'); f.add('good');
  f.store.getEntry('bad', 1).trackedGroups = { [Symbol.iterator]() { throw new Error('broken identities'); } };
  await f.tick();
  assert.equal(f.store.get('bad', 1), null);
  assert.equal(f.store.get('good', 1), 'running');
  assert.match(f.logs[0], /pane bad reason=inspection-failed/);
  assert.equal(f.timers.size, 1);
  await f.tick(); assert.equal(f.calls(), 2);
});

test('共有監視: ps連続失敗は各ペインで数え、後から加わったペインを止めない', async (t) => {
  const f = fixture(t); f.setTable(alive()); f.add('old');
  f.setRead(() => Promise.reject(new Error('temporary failure')));
  for (let i = 0; i < PS_FAILURE_LIMIT - 1; i += 1) await f.tick();
  f.add('new', 10, alive()); await f.tick();
  assert.equal(f.store.get('old', 1), null);
  assert.equal(f.store.get('new', 1), 'running');
  assert.equal(f.store.getEntry('new', 1).psFailures, 1);
  assert.match(f.logs[0], /pane old reason=ps-failed-consecutively count=20/);
  f.setRead(null); await f.tick();
  assert.equal(f.store.getEntry('new', 1).psFailures, 0);
});

test('共有監視: 対象なし・delete・close後はタイマーもpsも動かない', async (t) => {
  const f = fixture(t);
  assert.equal(f.timers.size, 0); assert.equal(f.calls(), 0);
  f.store.initialize('unused', 1); assert.equal(f.timers.size, 0);
  f.setTable(alive()); f.add(); f.store.delete('pane');
  assert.equal(f.timers.size, 0); assert.equal(f.calls(), 0);
  f.add();
  let resolve;
  f.setRead(() => new Promise((done) => { resolve = done; }));
  const pending = f.start(); await flush();
  const token = f.store.getEntry('pane', 1).launchToken;
  const queued = f.store.prepare('pane', 1, token, 10, 'claude', '/bin/zsh');
  await f.store.close(); resolve(alive()); await pending;
  assert.equal((await queued).status, 'cancelled');
  assert.equal(f.timers.size, 0); assert.equal(f.calls(), 1);
});

test('共有監視: pollIntervalMsのみの指定は起動・通常・合図でも固定間隔', async (t) => {
  const f = fixture(t, { pollIntervalMs: 37 }); await activate(f);
  assert.equal(f.delay(), 37); await f.tick();
  while (f.now() < 6000) await f.tick();
  assert.equal(f.delay(), 37);
  complete(f); assert.equal(f.delay(), 37);
  f.store.restore('pane', 1, 10, alive(), [[20, START]]); await f.tick();
  assert.equal(f.delay(), 37);
});

test('観測の制約: 親の終了前に未観測の別グループの子が孤児化すると終了判定が変わり得る', () => {
  const snapshot = { shellPid: 10, shellLstart: START, trackedGroups: new Map([[20, new Map([[20, START]])]]) };
  const observed = inspectLifecycle(snapshot, table(row(10, 1, 10, 20), row(20, 10, 20, 20), row(30, 20, 30, 20)));
  const orphaned = table(row(10, 1, 10, 10), row(30, 1, 30, 10));
  assert.equal(inspectLifecycle({ ...snapshot, trackedGroups: observed.trackedGroups, descendantGroupPgids: observed.descendantGroupPgids, completionReceived: true }, orphaned).state, 'running');
  assert.equal(inspectLifecycle({ ...snapshot, completionReceived: true }, orphaned).state, 'exited');
});


for (const found of [true, false]) {
  test(`共有監視: 取得期限が最初の確認より先でも${found ? 'runningを保つ' : 'AI不在の最初の結果で打ち切る'}`, async (t) => {
    const f = fixture(t); await activate(f);
    let resolve;
    f.setRead(() => new Promise((done) => { resolve = done; }));
    const pending = f.start(); await flush();
    await f.advance(750);
    const entry = f.store.getEntry('pane', 1);
    assert.equal(entry.cancelled, false);
    assert.equal(entry.acquisitionDeadline.expired, true);
    resolve(found ? alive() : table(row(10, 1, 10, 10))); await pending;
    assert.equal(f.store.get('pane', 1), found ? 'running' : null);
    assert.equal(entry.cancelled, !found);
    assert.equal(entry.acquisitionDeadline, null);
  });
}

for (const found of [true, false]) {
  test(`共有監視: 後継期限が最初の確認より先でも${found ? '後継を取得する' : '後継不在の最初の結果で打ち切る'}`, async (t) => {
    const f = fixture(t); await reachNormal(f);
    f.setTable(table(row(10, 1, 10, 10))); await f.tick();
    let resolve;
    f.setRead(() => new Promise((done) => { resolve = done; }));
    const pending = f.start(); await flush();
    await f.advance(6250);
    assert.equal(f.store.get('pane', 1), 'running');
    assert.equal(f.store.getEntry('pane', 1).acquisitionDeadline.expired, true);
    resolve(found ? table(row(10, 1, 10, 30), row(30, 10, 30, 30)) : table(row(10, 1, 10, 10)));
    await pending;
    assert.equal(f.store.get('pane', 1), found ? 'running' : null);
    assert.equal(f.store.getEntry('pane', 1).acquisitionDeadline, null);
    if (found) assert.equal(f.delay(), 500);
  });
}

test('共有監視: 期限開始前のps結果だけでは後継待ちを打ち切らない', async (t) => {
  const f = fixture(t); await reachNormal(f);
  // 後継待ちを始めた結果自身は、期限開始後の確認には数えない。
  f.setTable(table(row(10, 1, 10, 10))); await f.tick();
  const entry = f.store.getEntry('pane', 1);
  f.setRead(() => Promise.reject(new Error('ps failed')));
  await f.advance(6250);
  assert.equal(entry.cancelled, false);
  assert.equal(entry.acquisitionDeadline.expired, true);
  assert.equal(f.delay(), 50);
  await f.advance(6300);
  assert.equal(f.delay(), 100);
  // 期限切れの印があっても20回の連続失敗で確実に止まる。
  while (!entry.cancelled) await f.tick();
  assert.equal(entry.psFailures, PS_FAILURE_LIMIT);
  assert.equal(entry.acquisitionDeadline, null);
  assert.equal(f.timers.size, 0);
});

test('共有監視: 一度確認した初回取得待ちは期限で打ち切る', async (t) => {
  const f = fixture(t); await activate(f);
  f.setTable(table(row(10, 1, 10, 10)));
  await f.advance(750);
  assert.equal(f.store.getEntry('pane', 1).cancelled, true);
  assert.equal(f.timers.size, 0);
});

for (const action of ['complete', 'delete', 'prepare', 'restore', 'close']) {
  test(`共有監視: 期限切れの印は${action}で消え、待機中の古い結果で戻らない`, async (t) => {
    const f = fixture(t); const token = await activate(f);
    let resolve;
    f.setRead(() => new Promise((done) => { resolve = done; }));
    const pending = f.start(); await flush(); await f.advance(750);
    const entry = f.store.getEntry('pane', 1);
    assert.equal(entry.acquisitionDeadline.expired, true);
    let changed;
    if (action === 'complete') complete(f);
    if (action === 'delete') f.store.delete('pane');
    if (action === 'prepare') changed = f.store.prepare('pane', 1, token, 10, 'claude', '/bin/zsh');
    if (action === 'restore') f.store.restore('pane', 1, 10, alive(), [[20, START]]);
    if (action === 'close') await f.store.close();
    assert.equal(entry.acquisitionDeadline, null);
    f.setRead(null); f.setTable(table(row(10, 1, 10, 10)));
    resolve(table()); await pending;
    if (changed) assert.equal((await changed).status, 'ready');
    assert.equal(entry.acquisitionDeadline, null);
  });
}

// 各ペインのAIはactivateが返った直後に現れる。psの表は開始時点の写しにする。
function launchFixture(t, duration, count) {
  const f = fixture(t);
  const launched = new Set();
  const processes = () => table(...Array.from({ length: count }, (_, i) => {
    const pid = 10 + i * 100;
    return launched.has(i) ? [row(pid, 1, pid, pid + 10), row(pid + 10, pid, pid + 10, pid + 10)] : [row(pid, 1, pid, pid)];
  }).flat());
  let concurrent = 0; let maximum = 0;
  const launchTimes = [];
  f.setRead(async () => {
    const snapshot = processes();
    maximum = Math.max(maximum, ++concurrent);
    await f.sleep(duration);
    concurrent -= 1;
    return snapshot;
  });
  const launch = async (i) => {
    const started = f.now();
    const id = String(i);
    const token = f.store.initialize(id, 1);
    const prepared = await f.store.prepare(id, 1, token, 10 + i * 100, 'claude', '/bin/zsh');
    assert.equal(prepared.status, 'ready');
    f.store.filterOutput(id, `${READY_MARKER_PREFIX}${f.store.getEntry(id, 1).marker}:ok\x07`);
    assert.equal(await f.store.activate(id, 1, token), true);
    launched.add(i);
    launchTimes.push(f.now() - started);
  };
  return { ...f, launch, maximum: () => maximum, launchTimes };
}

test('共有監視: 8ペイン同時起動の待機要求を次のpsにまとめ待ちをペイン数に比例させない', async (t) => {
  const f = launchFixture(t, 2000, 8);
  const launches = Array.from({ length: 8 }, (_, i) => f.launch(i));
  await f.advance(8000);
  assert.equal(f.launchTimes.length, 8);
  await Promise.all(launches);
  assert.equal(f.maximum(), 1);
  assert.ok(Math.max(...f.launchTimes) <= 8000);
  // prepare・activateの4回と、待っていた定期確認の1回だけ。
  assert.equal(f.calls(), 5);
  await f.advance(14000);
  for (let i = 0; i < 8; i += 1) assert.equal(f.store.get(String(i), 1), 'running');
});

for (const [count, interval, duration] of [[4, 1000, 300], [8, 100, 200], [8, 100, 100]]) {
  test(`共有監視: 実測条件${count}ペイン・${interval}ms間隔・ps${duration}msでも全ペインrunning`, async (t) => {
    const f = launchFixture(t, duration, count);
    const launches = [];
    for (let i = 0; i < count; i += 1) {
      await f.advance(i * interval);
      launches.push(f.launch(i));
      // 失敗は最後のPromise.allまで保持して未処理の拒否にしない。
      launches.at(-1).catch(() => {});
    }
    await f.advance(count * interval + duration * count * 3 + 6000);
    await Promise.all(launches);
    for (let i = 0; i < count; i += 1) {
      assert.equal(f.store.get(String(i), 1), 'running', `pane ${i}`);
      assert.equal(f.store.getEntry(String(i), 1).cancelled, false);
    }
    assert.equal(f.maximum(), 1);
  });
}

test('共有監視: 実行中の古い結果は待機したprepareとactivateへ使わない', async (t) => {
  const f = fixture(t);
  let resolve;
  f.setRead(() => new Promise((done) => { resolve = done; }));
  const first = f.store.initialize('first', 1);
  const second = f.store.initialize('second', 1);
  const firstPrepare = f.store.prepare('first', 1, first, 10, 'claude', '/bin/zsh');
  const secondPrepare = f.store.prepare('second', 1, second, 110, 'claude', '/bin/zsh');
  assert.equal(f.calls(), 1);
  resolve(table(row(10, 1, 10, 10))); await firstPrepare; await flush();
  assert.equal(f.calls(), 2);
  resolve(table(row(110, 1, 110, 110))); assert.equal((await secondPrepare).status, 'ready');
  for (const id of ['first', 'second']) f.store.filterOutput(id, `${READY_MARKER_PREFIX}${f.store.getEntry(id, 1).marker}:ok\x07`);
  const firstActivate = f.store.activate('first', 1, first);
  const secondActivate = f.store.activate('second', 1, second);
  resolve(table(row(10, 1, 10, 10))); assert.equal(await firstActivate, true); await flush();
  assert.equal(f.calls(), 4);
  resolve(table(row(110, 1, 110, 110))); assert.equal(await secondActivate, true);
});

test('共有監視: まとめたpsの失敗を全員に返し次の要求を止めない', async (t) => {
  const f = fixture(t);
  const reads = [];
  f.setRead(() => new Promise((resolve, reject) => reads.push({ resolve, reject })));
  const tokens = ['a', 'b', 'c'].map((id) => f.store.initialize(id, 1));
  const prepares = ['a', 'b', 'c'].map((id, i) => f.store.prepare(id, 1, tokens[i], 10, 'claude', '/bin/zsh'));
  reads[0].resolve(table(row(10, 1, 10, 10))); await prepares[0]; await flush();
  assert.equal(f.calls(), 2);
  reads[1].reject(new Error('shared ps failure'));
  await flush();
  assert.equal(f.calls(), 2);
  // 追跡できなくても、準備の合図は待つ（issue #843）。
  assert.equal((await prepares[1]).status, 'ready');
  assert.equal((await prepares[2]).status, 'ready');
  const next = f.store.prepare('b', 1, tokens[1], 10, 'claude', '/bin/zsh');
  assert.equal(f.calls(), 3);
  reads[2].resolve(table(row(10, 1, 10, 10))); assert.equal((await next).status, 'ready');
});

test('共有監視: 待機要求がすべて取消済みなら次のpsを開始しない', async (t) => {
  const f = fixture(t);
  let resolve;
  f.setRead(() => new Promise((done) => { resolve = done; }));
  const tokens = ['a', 'b', 'c'].map((id) => f.store.initialize(id, 1));
  const prepares = ['a', 'b', 'c'].map((id, i) => f.store.prepare(id, 1, tokens[i], 10, 'claude', '/bin/zsh'));
  f.store.delete('b'); f.store.delete('c');
  resolve(table(row(10, 1, 10, 10))); await Promise.all(prepares);
  assert.equal(f.calls(), 1);
  assert.deepEqual((await Promise.all(prepares)).map((value) => value.status), ['ready', 'cancelled', 'cancelled']);
});
