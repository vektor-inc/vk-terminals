'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createResidentRuntime, STABLE_RUNNING_MS } = require('../utils/residentAgentRuntime');
const UUID = '11111111-1111-4111-8111-111111111111';
const OTHER_UUID = '22222222-2222-4222-8222-222222222222';
const agent = (id = 'one') => ({ id, engine: 'claude', model: '', name: id, role: '実装', persona: '', knowledge: [] });
function fixture(overrides = {}) {
  const stored = new Map();
  const launches = [];
  const stops = [];
  const notifications = [];
  let time = 2000;
  let live = true;
  let idle = null;
  const options = {
    files: { read: id => stored.has(id) ? { ...stored.get(id) } : null,
      save: record => stored.set(record.id, { ...record }), remove: id => stored.delete(id) },
    launch: async request => {
      if (request.termId) {
        await options.stop({ termId: request.termId });
        if (!request.isCurrent()) return { termId: request.termId, conversationId: request.conversationId };
      }
      launches.push(request);
      return { termId: request.termId || String(launches.length), conversationId: request.conversationId || UUID };
    },
    stop: async request => { stops.push(request); },
    restore: async () => null,
    screen: async () => idle,
    isScreenCurrent: () => true,
    alive: async () => live,
    now: () => time,
    notify: value => notifications.push(value),
    ...overrides,
  };
  const runtime = createResidentRuntime(options);
  return { runtime, stored, launches, stops, options, notifications,
    setTime: value => { time = value; }, setLive: value => { live = value; }, setScreen: value => { idle = value; } };
}
function idleScreen(text = '', engine = 'claude') {
  return { engine, status: 'idle', lastOutputTime: 0, bracketedPaste: true, cursorX: 2 + text.length, cursorY: engine === 'claude' ? 1 : 0,
    lines: [...(engine === 'claude' ? [{ text: '────' }] : []), { text: `${engine === 'claude' ? '❯' : '›'} ${text}` }, { text: '────' }, { text: '? for shortcuts' }] };
}

test('定義ごとに一度だけ起動し、停止と会話はランタイムを作り直しても残る', async () => {
  const f = fixture();
  await f.runtime.reconcile({ agents: [agent(), agent('two')], error: '' });
  await f.runtime.reconcile({ agents: [agent(), agent('two')], error: '' });
  assert.equal(f.launches.length, 2);
  await f.runtime.stop('one');
  assert.equal(f.stored.get('one').stopped, true);
  assert.equal(f.stops.length, 1);
  await f.runtime.close();
  const next = fixture({ files: f.options.files });
  await next.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal(next.launches.length, 0);
  await next.runtime.resume('one');
  assert.equal(next.launches[0].conversationId, UUID);
  assert.equal(next.runtime.states()[0].status, 'running');
});

test('編集は待機と空の入力枠を待ち、最新の定義だけを同じ会話へ反映する', async () => {
  const f = fixture();
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  f.setScreen(idleScreen('書きかけ'));
  await f.runtime.reconcile({ agents: [{ ...agent(), role: '変更1' }], error: '' });
  await f.runtime.reconcile({ agents: [{ ...agent(), role: '変更2' }], error: '' });
  assert.equal(f.stops.length, 0);
  for (const state of [null, { ...idleScreen(), status: 'running' }, { ...idleScreen(), status: 'waiting' },
    { ...idleScreen(), backgroundWorkRunning: true }, { ...idleScreen(), bracketedPaste: false }]) {
    f.setScreen(state);
    await f.runtime.tick();
    assert.equal(f.launches.length, 1);
  }
  f.setScreen(idleScreen());
  await f.runtime.tick();
  assert.equal(f.stops.length, 1);
  assert.equal(f.launches.length, 2);
  assert.equal(f.launches[1].agent.role, '変更2');
  assert.equal(f.launches[1].conversationId, UUID);
});

test('エンジンを切り替えると会話を捨て、ほかの定義の変更だけでは再起動しない', async () => {
  const f = fixture();
  f.setScreen(idleScreen());
  await f.runtime.reconcile({ agents: [agent(), agent('two')], error: '' });
  await f.runtime.reconcile({ agents: [{ ...agent(), engine: 'codex' }, agent('two')], error: '' });
  assert.equal(f.launches.length, 3);
  assert.equal(f.launches[2].conversationId, null);
  assert.equal(f.stops.length, 1);
  assert.equal(f.launches[2].agents.length, 2);
});

test('正常終了コード相当も予期しない終了は数え、3 回で止めて再開で回数を戻す', async () => {
  const f = fixture();
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  f.setLive(false);
  for (let index = 0; index < 3; index++) await f.runtime.tick();
  assert.equal(f.launches.length, 3);
  assert.equal(f.runtime.states()[0].status, 'error');
  assert.equal(f.runtime.states()[0].failures, 3);
  assert.equal(f.runtime.states()[0].termId, '1');
  await f.runtime.tick();
  assert.equal(f.launches.length, 3);
  f.setLive(true);
  await f.runtime.resume('one');
  assert.equal(f.launches.length, 4);
  assert.equal(f.runtime.states()[0].failures, 0);
  assert.equal(f.launches[3].conversationId, UUID);
});

test('安定稼働後に連続回数を戻し、生存が不明なときは再起動しない', async () => {
  const f = fixture();
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  f.setLive(false);
  await f.runtime.tick();
  assert.equal(f.runtime.states()[0].failures, 1);
  f.setLive(null);
  f.setTime(2000 + STABLE_RUNNING_MS);
  await f.runtime.tick();
  assert.equal(f.runtime.states()[0].failures, 1);
  f.setLive(true);
  await f.runtime.tick();
  assert.equal(f.runtime.states()[0].failures, 0);
});

test('起動自体の失敗も3 回で止まり、定義が壊れても状態とペインを削除しない', async () => {
  let count = 0;
  const f = fixture({ launch: async () => { count++; throw new Error('launch unavailable'); } });
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  await f.runtime.reconcile({ agents: [], error: 'broken' });
  await f.runtime.tick();
  assert.equal(count, 1);
  assert.equal(f.stored.size, 1);
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  await f.runtime.tick();
  assert.equal(count, 3);
  assert.equal(f.runtime.states()[0].status, 'error');
  assert.match(f.runtime.states()[0].error, /定義を確かめて保存/);
});

test('起動待ち中に停止・削除が届いても遅れた起動を残さない', async () => {
  let complete;
  let started;
  const barrier = new Promise(resolve => { started = resolve; });
  const f = fixture({ launch: () => { started(); return new Promise(resolve => { complete = resolve; }); } });
  const reconciling = f.runtime.reconcile({ agents: [agent()], error: '' });
  await barrier;
  const stopping = f.runtime.stop('one');
  const deleting = f.runtime.reconcile({ agents: [], error: '' });
  complete({ termId: '42', conversationId: UUID });
  await Promise.all([reconciling, stopping, deleting]);
  assert.equal(f.stops.length, 1);
  assert.equal(f.stops[0].termId, '42');
  assert.deepEqual(f.runtime.states(), []);
  assert.equal(f.stored.size, 0);
});

test('保持役から照合済みのペインを復元し、重複起動せず、削除はそのペインを止める', async () => {
  const f = fixture();
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  await f.runtime.close();
  const next = fixture({ files: f.options.files, restore: async () => ({ token: 'verified-owner' }) });
  await next.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal(next.launches.length, 0);
  assert.equal(next.runtime.states()[0].termId, '1');
  assert.equal(next.runtime.rememberConversation('one', 'wrong-owner', OTHER_UUID), false);
  assert.equal(next.runtime.rememberConversation('one', 'verified-owner', OTHER_UUID), true);
  await next.runtime.reconcile({ agents: [], error: '' });
  assert.equal(next.stops[0].token, 'verified-owner');
  assert.equal(next.stored.size, 0);
});

test('終了待ちに次の編集と停止が届いたら、次の起動を取りやめる', async () => {
  let stopping;
  let complete;
  const barrier = new Promise(resolve => { stopping = resolve; });
  let stops = 0;
  const f = fixture({ stop: () => {
    if (stops++ > 0) return Promise.resolve();
    stopping(); return new Promise(resolve => { complete = resolve; });
  } });
  f.setScreen(idleScreen());
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  const editing = f.runtime.reconcile({ agents: [{ ...agent(), role: '変更' }], error: '' });
  await barrier;
  const stopped = f.runtime.stop('one');
  complete();
  await Promise.all([editing, stopped]);
  assert.equal(f.launches.length, 1);
  assert.equal(f.runtime.states()[0].status, 'stopped');
});

for (const engine of ['claude', 'codex']) {
  test(`${engine}: 同じエンジンのモデル編集は会話を保ち、終了開始後は起動しない`, async () => {
    const f = fixture();
    f.setScreen(idleScreen('', engine));
    const definition = { ...agent(), engine };
    await f.runtime.reconcile({ agents: [definition], error: '' });
    await f.runtime.reconcile({ agents: [{ ...definition, model: engine === 'claude' ? 'sonnet' : 'gpt-5.4' }], error: '' });
    assert.equal(f.launches.length, 2);
    assert.equal(f.launches[1].conversationId, UUID);
    await f.runtime.close();
    await f.runtime.tick();
    await f.runtime.reconcile({ agents: [definition], error: '' });
    assert.equal(f.launches.length, 2);
  });
}

test('停止に失敗したペインがあるときは二重に起動しない', async () => {
  const f = fixture({ stop: async () => { throw new Error('stop failed'); } });
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  await assert.rejects(f.runtime.stop('one'), /stop failed/);
  assert.equal(f.stored.get('one').stopped, true);
  await f.runtime.resume('one');
  assert.equal(f.launches.length, 1);
  assert.equal(f.runtime.states()[0].termId, '1');
});


test('入力枠の確認後に画面が変わったら編集の反映を待つ', async () => {
  const f = fixture({ isScreenCurrent: () => false });
  f.setScreen(idleScreen());
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  await f.runtime.reconcile({ agents: [{ ...agent(), role: '変更' }], error: '' });
  assert.equal(f.stops.length, 0);
  assert.equal(f.launches.length, 1);
});

test('状態が変わらない停止中の tick は保存・通知しない', async () => {
  const f = fixture();
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  await f.runtime.stop('one');
  const count = f.notifications.length;
  for (let i = 0; i < 5; i++) await f.runtime.tick();
  assert.equal(f.notifications.length, count);
});

test('壊れた1件の記録はほかの起動を妨げず、破損内容を上書きしない', async () => {
  const saved = [];
  const f = fixture({ files: {
    read: id => { if (id === 'one') throw new Error('broken record'); return null; },
    save: record => saved.push(record.id), remove: () => {},
  } });
  await f.runtime.reconcile({ agents: [agent(), agent('two')], error: '' });
  assert.equal(f.runtime.states()[0].status, 'error');
  assert.equal(f.launches.length, 1);
  assert.ok(!saved.includes('one'));
});

test('生存確認と停止の例外は同じ tick の別エージェントへ波及しない', async () => {
  const checked = [];
  const f = fixture({ alive: async record => { checked.push(record.id); if (record.id === 'one') throw new Error('probe failed'); return false; } });
  await f.runtime.reconcile({ agents: [agent(), agent('two')], error: '' });
  await f.runtime.tick();
  assert.deepEqual(checked, ['one', 'two']);
  assert.equal(f.launches.length, 3);
});

test('再試行中はペイン無しの running として通知しない', async () => {
  const f = fixture({ launch: async () => { throw new Error('unavailable'); } });
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal(f.runtime.states()[0].status, 'starting');
  assert.equal(f.runtime.states()[0].termId, null);
});

test('起動準備中に画面が変わった編集は、失敗として数えず待機へ戻す', async () => {
  let current = true;
  let attempts = 0;
  const f = fixture({ isScreenCurrent: () => current, launch: async request => {
    attempts++;
    if (request.termId) {
      current = false;
      if (!request.canRestart()) return { cancelled: true };
    }
    return { termId: '1', conversationId: UUID };
  } });
  f.setScreen(idleScreen());
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  await f.runtime.reconcile({ agents: [{ ...agent(), role: 'edited' }], error: '' });
  assert.equal(attempts, 2);
  assert.equal(f.runtime.states()[0].status, 'running');
  assert.equal(f.runtime.states()[0].failures, 0);
  assert.equal(f.runtime.states()[0].termId, '1');
});

test('A3: 所有権の一時的な復元失敗は停止・再開・削除の前に再試行する', async () => {
  for (const action of ['stop', 'resume', 'delete']) {
    let recover = false;
    const f = fixture({ restore: async () => { if (!recover) throw new Error('ps timeout'); return { termId: '8', token: UUID }; } });
    await f.runtime.reconcile({ agents: [agent()], error: '' });
    assert.equal(f.launches.length, 0);
    recover = true;
    if (action === 'delete') await f.runtime.reconcile({ agents: [], error: '' });
    else {
      // 復元に失敗している間の停止・再開は拒否する（A38）。周期の再照合で復元してから受け付ける。
      await assert.rejects(f.runtime[action]('one'), /ownership/);
      await f.runtime.tick();
      assert.equal(f.runtime.states()[0].termId, '8');
      if (action === 'resume') { assert.equal(f.launches.length, 0); continue; }
      await f.runtime.stop('one');
    }
    if (action === 'delete') {
      assert.equal(f.stops.length, 0); // 復元に失敗中のペインは所有していないため、再照合も終了もせず手放す
      assert.deepEqual(f.runtime.states(), []);
    } else assert.equal(f.stops[0].termId, '8');
  }
});

test('A10/U2: 3回失敗後も同じペインを残し、編集保存で同じペインを起動し直す', async () => {
  const reasons = [];
  const f = fixture({ showError: record => reasons.push(record.error) });
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  f.setLive({ exited: true, reason: 'cli-exited' });
  for (let i = 0; i < 3; i++) await f.runtime.tick();
  assert.equal(f.runtime.states()[0].termId, '1');
  assert.ok(reasons.some(text => text.includes('定義を直して保存')));
  assert.ok(f.launches.slice(1).every(request => request.termId === '1'));
  await f.runtime.reconcile({ agents: [{ ...agent(), model: 'sonnet' }], error: '' });
  assert.equal(f.launches.at(-1).termId, '1');
  assert.equal(f.runtime.states()[0].failures, 0);
});

test('A4: 終了待ちの生存確認結果は失敗を加算しない', async () => {
  let finish;
  const f = fixture({ alive: () => new Promise(resolve => { finish = resolve; }) });
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  const tick = f.runtime.tick();
  await new Promise(resolve => setImmediate(resolve));
  const closing = f.runtime.close();
  finish(false);
  await Promise.all([tick, closing]);
  assert.equal(f.runtime.states()[0].failures, 0);
  assert.equal(f.launches.length, 1);
});

test('U2/A16: 保持役なしでアプリを起動し直すと失敗回数を戻して起動する', async () => {
  const f = fixture();
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  f.setLive(false);
  for (let i = 0; i < 3; i++) await f.runtime.tick();
  const next = fixture({ files: f.options.files, retainErrorPane: async () => ({ termId: '9', token: UUID }) });
  await next.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal(next.runtime.states()[0].status, 'running');
  assert.equal(next.runtime.states()[0].termId, '1');
  assert.equal(next.launches.length, 1);
  await next.runtime.stop('one');
  assert.equal(next.stops[0].termId, '1');
});

// A179: 保持役を使わない起動では、アプリの終了でペインも終わる（保持役のペインのように裏で動き続けない）。次の起動では、停止していない常駐が、記録の会話 ID で会話の続きから起動し直す。
test('A179: 保持役なしでアプリを終了して起動し直すと、停止していない常駐は記録の会話 ID を使って続きから起動し直し、停止中のものは起動しない', async () => {
  const f = fixture();
  await f.runtime.reconcile({ agents: [agent(), agent('two')], error: '' });
  assert.equal(f.runtime.rememberConversation('one', f.runtime.states()[0].token ?? f.launches[0].token, OTHER_UUID), true);
  await f.runtime.stop('two');
  await f.runtime.close(); // 定義が残る常駐は、ランタイムの終了では止めない（ペインを終わらせるのはアプリの終了処理）
  assert.equal(f.stored.get('one').conversationId, OTHER_UUID);
  assert.equal(f.stored.get('one').stopped, false);
  // 次の起動: 保持役が無く、前回のペインはどこにも残っていない（restore が何も見つけない）。
  const next = fixture({ files: f.options.files, restore: async () => null });
  await next.runtime.reconcile({ agents: [agent(), agent('two')], error: '' });
  assert.deepEqual(next.launches.map(launch => launch.agent.id), ['one']); // 停止していない常駐だけを起動する
  assert.equal(next.launches[0].conversationId, OTHER_UUID); // 記録の会話 ID を渡す（会話の続き）
  assert.equal(next.launches[0].termId, null); // 前回のペイン番号は引き継がず、新しいペインを作る
  assert.equal(next.runtime.states().find(state => state.id === 'one').status, 'running');
  assert.equal(next.runtime.states().find(state => state.id === 'two').status, 'stopped');
});

// レビュー4回目: 操作と復旧の入口ごとに、同じ状態の組を検証する。
test('A15: 稼働中の再開の連打は応答や書きかけに触れない', async () => {
  const f = fixture(); await f.runtime.reconcile({ agents: [agent()] });
  f.setScreen(idleScreen('入力中'));
  await Promise.all([f.runtime.resume('one'), f.runtime.resume('one'), f.runtime.resume('one')]);
  assert.equal(f.launches.length, 1); assert.equal(f.stops.length, 0);
});
for (const reason of ['cli-exited', 'launch-failed', 'launcher-timeout', 'cli-missing', 'claude-outdated', 'ownership-mismatch', 'restore-failed', 'unknown']) {
  test(`A16/U4: ${reason} はアプリ再起動と同内容の保存で3回まで再試行する`, async () => {
    const f = fixture(); await f.runtime.reconcile({ agents: [agent()] });
    const record = { ...f.stored.get('one'), status: 'error', failures: 3, reason, error: 'error' };
    f.stored.set('one', record);
    const next = fixture({ files: f.options.files });
    await next.runtime.reconcile({ agents: [agent()] });
    assert.equal(next.launches.length, 1); assert.equal(next.runtime.states()[0].failures, 0);
    next.setLive(false); for (let i = 0; i < 3; i++) await next.runtime.tick();
    assert.equal(next.runtime.states()[0].failures, 3);
    const count = next.launches.length;
    await next.runtime.reconcile({ agents: [agent()] }, { retryId: 'one' }); // 同じ内容のまま保存した定義だけを再試行する
    assert.equal(next.launches.length, count + 1); assert.equal(next.runtime.states()[0].failures, 0);
    await next.runtime.stop('one');
    const stopped = fixture({ files: f.options.files }); await stopped.runtime.reconcile({ agents: [agent()] });
    assert.equal(stopped.launches.length, 0);
  });
}
test('A18: 異常ペインの作成失敗は同じ起動中に繰り返さず、ウィンドウ無しと記録破損は作らない', async () => {
  let attempts = 0, window = false;
  const f = fixture({ canLaunch: () => window, retainErrorPane: async () => { attempts++; throw new Error('write failed'); } });
  await f.runtime.reconcile({ agents: [agent()] });
  window = true; await f.runtime.tick(); f.setLive(false);
  for (let i = 0; i < 3; i++) await f.runtime.tick();
  const broken = fixture({ files: { read() { throw new Error('corrupt'); }, save() { throw new Error('must not save'); } }, retainErrorPane: async () => { attempts++; } });
  await broken.runtime.reconcile({ agents: [agent()] }); await broken.runtime.tick();
  assert.equal(attempts, 0);
  const missing = fixture({ launch: async () => { throw new Error('no CLI'); }, retainErrorPane: f.options.retainErrorPane, canLaunch: () => window });
  await missing.runtime.reconcile({ agents: [agent()] }); await missing.runtime.tick();
  window = false; await missing.runtime.tick(); assert.equal(attempts, 0);
  window = true; await missing.runtime.tick();
  for (let i = 0; i < 4; i++) await missing.runtime.tick();
  assert.equal(attempts, 1);
});
test('A19: 所有権の復元と一時的な生存確認例外の回復は保存・通知からも理由を消す', async () => {
  let fail = true;
  const f = fixture({ restore: async () => { if (fail) throw new Error('temporary'); return { termId: '9', token: UUID }; } });
  await f.runtime.reconcile({ agents: [agent()] });
  fail = false; await f.runtime.tick();
  for (const value of [f.runtime.states()[0], f.stored.get('one'), f.notifications.at(-1)]) {
    assert.equal(value.status, 'running'); assert.equal(value.error, ''); assert.equal(value.reason, '');
  }
  // 一時的な生存確認エラーが消えた場合も保存と通知を確かめる。
  const g = fixture({ alive: async () => { if (fail) throw new Error('temporary'); return true; } });
  await g.runtime.reconcile({ agents: [agent()] }); fail = true; await g.runtime.tick();
  fail = false; await g.runtime.tick();
  assert.equal(g.stored.get('one').status, 'running'); assert.equal(g.notifications.at(-1).reason, '');
});


test('A16: 上限後の所有権復元が一時的に失敗しても、回復したら試行回数を戻す', async () => {
  const f = fixture(); await f.runtime.reconcile({ agents: [agent()] });
  f.stored.set('one', { ...f.stored.get('one'), failures: 3, status: 'error', reason: 'cli-exited', error: 'error' });
  let fail = true;
  const g = fixture({ files: f.options.files, restore: async () => { if (fail) throw new Error('temporary'); return { termId: '9', token: UUID }; } });
  await g.runtime.reconcile({ agents: [agent()] }); fail = false; await g.runtime.tick();
  assert.equal(g.launches.length, 1); assert.equal(g.runtime.states()[0].failures, 0);
});


test('A19: 起動時の復元成功も最初の問い合わせ前に正常状態を保存・通知する', async () => {
  const f = fixture(); await f.runtime.reconcile({ agents: [agent()] });
  f.stored.set('one', { ...f.stored.get('one'), status: 'error', reason: 'restore-failed', error: 'error' });
  const next = fixture({ files: f.options.files, restore: async record => ({ ...record, token: UUID, termId: '9' }) });
  await next.runtime.reconcile({ agents: [agent()] });
  assert.equal(f.stored.get('one').status, 'running');
  assert.equal(next.notifications.at(-1).reason, ''); assert.equal(next.notifications.at(-1).status, 'running');
});


for (const reason of ['record-corrupt', 'duplicate-panes']) {
  test(`A16: ${reason} はアプリ起動でも自動再試行しない`, async () => {
    const f = fixture(); await f.runtime.reconcile({ agents: [agent()] });
    f.stored.set('one', { ...f.stored.get('one'), failures: 3, status: 'error', reason, error: 'error' });
    const next = fixture({ files: f.options.files }); await next.runtime.reconcile({ agents: [agent()] });
    await next.runtime.tick(); assert.equal(next.launches.length, 0); assert.equal(next.runtime.states()[0].failures, 3);
  });
}


test('U5: 壊れた実行記録は案内どおり定義を削除・作り直すと起動する', async t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { createResidentFiles, agentKey } = require('../utils/residentAgentFiles');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-corrupt-recovery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = createResidentFiles(root);
  files.writeInstructions('one', 'role');
  const stateFile = path.join(root, 'resident-agents', agentKey('one') + '.json');
  fs.writeFileSync(stateFile, '{broken', { mode: 0o600 });
  const f = fixture({ files });
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  const state = f.runtime.states()[0];
  assert.equal(state.reason, 'record-corrupt');
  assert.equal(f.launches.length, 0);
  assert.equal(fs.readFileSync(stateFile, 'utf8'), '{broken');
  assert.equal(state.error, '常駐エージェントの実行記録が壊れています。この定義を削除して、作り直してください。');
  // 案内された操作で、実ファイルの削除から新規起動までを通す。
  await f.runtime.reconcile({ agents: [], error: '' });
  assert.equal(fs.existsSync(stateFile), false);
  assert.deepEqual(f.runtime.states(), []);
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal(f.launches.length, 1);
  assert.equal(f.runtime.states()[0].status, 'running');
  assert.equal(files.read('one').status, 'running');
  await f.runtime.close();
});

test('生存の確認の印は、起動直後は無く、tick の生存確認で付き、失敗・停止・再起動で下りる。起動票には保存しない', async () => {
  const f = fixture();
  f.setLive(null);
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  // 起動の成功を通知した時点（CLI の起動結果が出る前）では、running でも印は無い。
  assert.equal(f.runtime.states()[0].status, 'running');
  assert.equal(f.runtime.states()[0].liveConfirmed, false);
  assert.equal(f.notifications.at(-1).liveConfirmed, false);
  // 生存を確かめられない（不明）あいだは付かない。
  await f.runtime.tick();
  assert.equal(f.runtime.states()[0].liveConfirmed, false);
  // 生存を確かめたら付き、通知にも載る。記録（起動票）の形は変えない。
  f.setLive(true);
  await f.runtime.tick();
  assert.equal(f.runtime.states()[0].liveConfirmed, true);
  assert.equal(f.notifications.at(-1).liveConfirmed, true);
  assert.equal('liveConfirmed' in f.stored.get('one'), false);
  // CLI が終了していたら、失敗として下りる。
  f.setLive({ exited: true, reason: 'cli-missing' });
  await f.runtime.tick();
  assert.equal(f.runtime.states()[0].liveConfirmed, false);
  assert.equal(f.notifications.at(-1).liveConfirmed, false);
  // 再び確認できたあと、停止でも下りる。
  f.setLive(true);
  await f.runtime.resume('one');
  await f.runtime.tick();
  await f.runtime.stop('one');
  assert.equal(f.runtime.states()[0].liveConfirmed, false);
  // 再開した新しい起動は、確認するまで未確認。
  f.setLive(null);
  await f.runtime.resume('one');
  assert.equal(f.runtime.states()[0].status, 'running');
  assert.equal(f.runtime.states()[0].liveConfirmed, false);
});

test('復元で所有権を照合した直後に生存確認を1回行い、確かめられたときだけ印を付ける。一度付いた印は不明になっても下ろさない', async () => {
  const stored = { version: 1, id: 'one', engine: 'claude', stopped: false, status: 'running', termId: '5', conversationId: UUID, failures: 0, error: '', definitionHash: '' };
  const restoredFixture = (live, alive) => {
    const f = fixture({ restore: async record => ({ ...record, termId: '5', token: UUID }), ...(alive ? { alive } : {}) });
    f.stored.set('one', { ...stored });
    f.setLive(live);
    return { f };
  };
  // CLI が動いている: 最初の生存確認（tick）を待たずに、復元の直後で印が付き、通知にも載る。
  const confirmed = restoredFixture(true);
  await confirmed.f.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal(confirmed.f.runtime.states()[0].status, 'running');
  assert.equal(confirmed.f.runtime.states()[0].liveConfirmed, true);
  assert.equal(confirmed.f.notifications.at(-1).liveConfirmed, true);
  assert.equal('liveConfirmed' in confirmed.f.stored.get('one'), false);
  // 起動し直しの復元では新しい起動をしない。
  assert.equal(confirmed.f.launches.length, 0);
  // 不明（null）のときは付けない。確認は通常の周期（tick）に任せ、付いたあとの不明では下ろさない。
  const unknown = restoredFixture(null);
  await unknown.f.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal(unknown.f.runtime.states()[0].liveConfirmed, false);
  unknown.f.setLive(true);
  await unknown.f.runtime.tick();
  assert.equal(unknown.f.runtime.states()[0].liveConfirmed, true);
  unknown.f.setLive(null);
  await unknown.f.runtime.tick();
  assert.equal(unknown.f.runtime.states()[0].liveConfirmed, true);
  assert.equal(unknown.f.notifications.at(-1).liveConfirmed, true);
  // 生存確認が例外でも、復元と調停は止めない（次の周期でやり直す）。
  const failing = restoredFixture(true, async () => { throw new Error('ps timeout'); });
  await failing.f.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal(failing.f.runtime.states()[0].status, 'running');
  assert.equal(failing.f.runtime.states()[0].liveConfirmed, false);
  await unknown.f.runtime.close(); await confirmed.f.runtime.close(); await failing.f.runtime.close();
});

test('A14: 復元直後の生存確認が遅くても、後続の定義の登録・停止を塞がず、確認の間の変更で古い結果の印を付けない', { timeout: 5000 }, async () => {
  const record = (id, termId) => ({ version: 1, id, engine: 'claude', stopped: false, status: 'running', termId, conversationId: UUID, failures: 0, error: '', definitionHash: '' });
  const stored = new Map([['one', record('one', '5')], ['two', record('two', '6')], ['gone', record('gone', '7')]]);
  const aliveCalls = [];
  let releaseFirst;
  const f = fixture({
    files: { read: id => stored.has(id) ? { ...stored.get(id) } : null, list: () => [...stored.values()].map(value => ({ ...value })),
      save: value => stored.set(value.id, { ...value }), remove: id => stored.delete(id) },
    restore: async request => ({ ...request, token: UUID }),
    // 'one' の最初の確認だけ、解放されるまで終わらない。
    alive: request => {
      aliveCalls.push(request.id);
      return request.id === 'one' && aliveCalls.filter(id => id === 'one').length === 1 ? new Promise(resolve => { releaseFirst = resolve; }) : Promise.resolve(true);
    },
  });
  const stateOf = id => f.runtime.states().find(state => state.id === id);
  // 先頭の定義の確認が終わらなくても、reconcile は完了し、後続の定義が登録される。
  await f.runtime.reconcile({ agents: [agent('one'), agent('two')], error: '' });
  assert.deepEqual(f.runtime.states().map(state => state.id).sort(), ['one', 'two']);
  assert.equal(stateOf('one').liveConfirmed, false);
  // 後続のカードの停止は「見つからない」で失敗せず、キューも塞がれていない。
  await f.runtime.stop('two');
  assert.equal(stateOf('two').status, 'stopped');
  // 起動時に定義に無い記録は、ペインに触れず記録だけが片付き、生存確認もされない。
  assert.equal(aliveCalls.includes('gone'), false);
  assert.equal(stored.has('gone'), false);
  // 確認の間に停止・再開が来たら、古い確認の結果で印を付けない（再開した新しい起動は、確認するまで未確認）。
  await f.runtime.stop('one');
  f.setLive(null);
  await f.runtime.resume('one');
  releaseFirst(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stateOf('one').liveConfirmed, false);
  await f.runtime.close();
});

// 復元（restore）を ID ごとに止められるランタイム。保存済みの記録は「動いている」状態で始める。
function pendingRestoreFixture(overrides = {}) {
  const record = (id, termId, extra = {}) => ({ version: 1, id, engine: 'claude', stopped: false, status: 'running', termId, conversationId: UUID, failures: 0, error: '', definitionHash: '', ...extra });
  const stored = new Map([['one', record('one', '5')], ['two', record('two', '6')]]);
  const gates = new Map();
  const restored = [];
  const f = fixture({
    files: { read: id => stored.has(id) ? { ...stored.get(id) } : null, list: () => [...stored.values()].map(value => ({ ...value })),
      save: value => stored.set(value.id, { ...value }), remove: id => stored.delete(id) },
    restore: async request => {
      restored.push(request.id);
      if (gates.has(request.id)) await gates.get(request.id);
      return { ...request, token: UUID };
    },
    ...overrides,
  });
  const hold = id => { let release; gates.set(id, new Promise(resolve => { release = resolve; })); return release; };
  return { f, stored, hold, restored, stateOf: id => f.runtime.states().find(state => state.id === id) };
}

test('A14: 復元が済むまで restoring を通知と states() に載せ、停止・再開は何も変えずに失敗する。済んだら印が下り、停止できる', { timeout: 5000 }, async () => {
  const { f, stored, hold, restored, stateOf } = pendingRestoreFixture();
  const releaseOne = hold('one');
  const reconciling = f.runtime.reconcile({ agents: [agent('one'), agent('two')], error: '' });
  await new Promise(resolve => setImmediate(resolve)); // 調停が復元で止まるところまで進める
  // 先頭の復元が止まっている間も、全定義は登録され、復元前の古い status・termId を「動いている」と見せない。
  assert.deepEqual(f.runtime.states().map(state => state.id), ['one', 'two']);
  for (const id of ['one', 'two']) {
    assert.equal(stateOf(id).restoring, true);
    assert.equal(stateOf(id).status, 'starting');
    assert.equal(stateOf(id).termId, null);
    assert.equal(stateOf(id).liveConfirmed, false);
  }
  assert.equal(f.notifications.every(value => value.restoring === true && value.status !== 'running' && value.termId === null), true);
  assert.equal(JSON.stringify(stored.get('two')).includes('restoring'), false); // 記録には保存しない
  // 復元待ちへの停止・再開は、記録も revision も変えずに失敗する。
  const before = JSON.stringify(stored.get('two'));
  const savesBefore = f.notifications.length;
  await assert.rejects(f.runtime.stop('two'), /restoring/);
  await assert.rejects(f.runtime.resume('two'), /restoring/);
  assert.equal(JSON.stringify(stored.get('two')), before);
  assert.equal(f.notifications.length, savesBefore);
  assert.equal(stateOf('two').restoring, true);
  assert.deepEqual(restored, ['one']);
  releaseOne();
  await reconciling;
  assert.deepEqual(restored, ['one', 'two']);
  for (const id of ['one', 'two']) {
    assert.equal(stateOf(id).restoring, false);
    assert.equal(stateOf(id).status, 'running');
    assert.equal(f.notifications.filter(value => value.id === id).at(-1).restoring, false); // 下りたことを必ず通知する
  }
  // 復元が済んだら停止できる。所有権を照合したペインを片付けて止まる。
  await f.runtime.stop('two');
  assert.equal(stateOf('two').status, 'stopped');
  assert.equal(stored.get('two').stopped, true);
  assert.deepEqual(f.stops.map(request => request.termId), ['6']);
  await f.runtime.close();
});

test('A14: 復元を止めている間に追加した定義は、登録されるまで停止が失敗し、記録を作らない。済んだら復元して停止できる', { timeout: 5000 }, async () => {
  const { f, stored, hold, stateOf } = pendingRestoreFixture();
  const releaseOne = hold('one');
  const reconciling = f.runtime.reconcile({ agents: [agent('one'), agent('two')], error: '' });
  await new Promise(resolve => setImmediate(resolve));
  const adding = f.runtime.reconcile({ agents: [agent('one'), agent('two'), agent('three')], error: '' });
  assert.equal(stateOf('three'), undefined); // 登録は復元のあと
  await assert.rejects(f.runtime.stop('three'), /not found/);
  assert.equal(stored.has('three'), false);
  releaseOne();
  await reconciling; await adding;
  assert.equal(stateOf('three').restoring, false);
  assert.equal(stateOf('three').status, 'running');
  await f.runtime.stop('three');
  assert.equal(stateOf('three').status, 'stopped');
  await f.runtime.close();
});

test('A14: 復元待ちの間に届いた編集・削除は、復元のあとに正しく扱われる', { timeout: 5000 }, async () => {
  const { f, hold, stateOf } = pendingRestoreFixture();
  const releaseOne = hold('one');
  const reconciling = f.runtime.reconcile({ agents: [agent('one'), agent('two')], error: '' });
  await new Promise(resolve => setImmediate(resolve));
  const edited = f.runtime.reconcile({ agents: [{ ...agent('one'), role: '変更後' }, agent('two')], error: '' });
  releaseOne();
  await reconciling; await edited;
  assert.equal(stateOf('one').status, 'running');
  assert.equal(stateOf('one').termId, '5'); // 復元で所有権を照合した既存のペインを使う
  // 削除が復元の前に届いたものは、復元せず、終了もせず手放して記録を消す（削除を受けた時点で所有していないため）。
  const second = pendingRestoreFixture();
  const release = second.hold('one');
  const reconcilingSecond = second.f.runtime.reconcile({ agents: [agent('one'), agent('two')], error: '' });
  await new Promise(resolve => setImmediate(resolve));
  const deleting = second.f.runtime.reconcile({ agents: [agent('one')], error: '' });
  release();
  await reconcilingSecond; await deleting;
  assert.equal(second.stored.has('two'), false);
  assert.deepEqual(second.f.stops.map(request => request.termId), []);
  assert.deepEqual(second.f.runtime.states().map(state => state.id), ['one']);
  // 終了は復元の待ちの間に届いても、復元を終えてから受け付ける。
  const third = pendingRestoreFixture();
  const releaseThird = third.hold('one');
  const reconcilingThird = third.f.runtime.reconcile({ agents: [agent('one'), agent('two')], error: '' });
  await new Promise(resolve => setImmediate(resolve));
  const closing = third.f.runtime.close();
  releaseThird();
  await reconcilingThird; await closing;
  assert.equal(third.f.launches.length, 0);
  await f.runtime.close(); await second.f.runtime.close();
});

test('A14: 1件の保存の失敗は、ほかの定義の登録・復元を止めない。復元は進み、印は下り、保存は次の機会にやり直す', { timeout: 5000 }, async () => {
  let failing = 2; // 登録時と復元後の保存を1回ずつ失敗させる
  const base = pendingRestoreFixture();
  const f = fixture({
    files: { read: id => base.stored.has(id) ? { ...base.stored.get(id) } : null, list: () => [],
      save: value => { if (failing > 0 && value.id === 'one') { failing--; throw new Error('ENOSPC'); } base.stored.set(value.id, { ...value }); }, remove: () => {} },
    restore: async request => ({ ...request, token: UUID }),
  });
  await f.runtime.reconcile({ agents: [agent('one'), agent('two')], error: '' }); // 保存の失敗では reject しない
  const stateOf = id => f.runtime.states().find(state => state.id === id);
  assert.deepEqual(f.runtime.states().map(state => state.id), ['one', 'two']);
  // 失敗した 'one' も復元は進み、restoring が下りたことは画面へ通知される。
  assert.equal(stateOf('one').restoring, false);
  assert.equal(f.notifications.filter(value => value.id === 'one').at(-1).restoring, false);
  assert.equal(stateOf('two').restoring, false);
  assert.equal(stateOf('two').status, 'running');
  // reconcile() を呼び直さず、tick() だけで保存がやり直され、停止できる。
  await f.runtime.tick();
  assert.equal(failing, 0);
  assert.equal(base.stored.get('one').status, 'running');
  await f.runtime.stop('one');
  assert.equal(stateOf('one').status, 'stopped');
  assert.equal(base.stored.get('one').stopped, true);
  await f.runtime.close();
});

test('A18: 復元の失敗・例外が1件あっても、ほかの定義は復元され、失敗した定義の印も下りる。次の tick で復元をやり直す', { timeout: 5000 }, async () => {
  const base = pendingRestoreFixture();
  let failOne = 2; // 復元の1回目と、調停内の再試行の両方を失敗させる
  const f = fixture({
    files: { read: id => base.stored.has(id) ? { ...base.stored.get(id) } : null, list: () => [], save: value => base.stored.set(value.id, { ...value }), remove: () => {} },
    restore: async request => {
      if (request.id === 'one' && failOne > 0) { failOne--; throw new Error('process table unavailable'); }
      return { ...request, token: UUID };
    },
  });
  await f.runtime.reconcile({ agents: [agent('one'), agent('two')], error: '' });
  const stateOf = id => f.runtime.states().find(state => state.id === id);
  assert.equal(stateOf('one').restoring, false);
  assert.equal(stateOf('one').status, 'error');
  assert.equal(stateOf('two').restoring, false);
  assert.equal(stateOf('two').status, 'running');
  await f.runtime.tick(); // 所有権の復元をやり直す
  assert.equal(stateOf('one').status, 'running');
  await f.runtime.close();
});

test('A23: 停止の保存に失敗したら何も変えず、周期の確認でも停止されない。次の停止は成功する', { timeout: 5000 }, async () => {
  let failing = false;
  const stored = new Map();
  const f = fixture({ files: { read: id => stored.has(id) ? { ...stored.get(id) } : null,
    save: value => { if (failing) throw new Error('ENOSPC'); stored.set(value.id, { ...value }); }, remove: id => stored.delete(id) } });
  await f.runtime.reconcile({ agents: [agent('one')], error: '' });
  const before = JSON.stringify(f.runtime.states());
  const savedBefore = JSON.stringify(stored.get('one'));
  failing = true;
  await assert.rejects(f.runtime.stop('one'), /ENOSPC/);
  assert.equal(JSON.stringify(f.runtime.states()), before);
  failing = false; // 空きが戻る
  await f.runtime.tick();
  assert.equal(JSON.stringify(stored.get('one')), savedBefore);
  assert.equal(f.stops.length, 0);
  assert.equal(f.runtime.states()[0].status, 'running');
  await f.runtime.stop('one');
  assert.equal(f.runtime.states()[0].status, 'stopped');
  assert.equal(stored.get('one').stopped, true);
  await f.runtime.close();
});

test('A23: 再開の保存に失敗したら何も変えず、周期の確認でも起動されない。次の再開は成功する', { timeout: 5000 }, async () => {
  let failing = false;
  const stored = new Map();
  const f = fixture({ files: { read: id => stored.has(id) ? { ...stored.get(id) } : null,
    save: value => { if (failing) throw new Error('ENOSPC'); stored.set(value.id, { ...value }); }, remove: id => stored.delete(id) } });
  await f.runtime.reconcile({ agents: [agent('one')], error: '' });
  await f.runtime.stop('one');
  const before = JSON.stringify(f.runtime.states());
  const launchesBefore = f.launches.length;
  failing = true;
  await assert.rejects(f.runtime.resume('one'), /ENOSPC/);
  assert.equal(JSON.stringify(f.runtime.states()), before);
  failing = false;
  await f.runtime.tick();
  assert.equal(f.launches.length, launchesBefore);
  assert.equal(f.runtime.states()[0].status, 'stopped');
  assert.equal(stored.get('one').stopped, true);
  await f.runtime.resume('one');
  assert.equal(f.runtime.states()[0].status, 'running');
  assert.equal(stored.get('one').stopped, false);
  await f.runtime.close();
});

test('A23: 停止の後段（ペインを片付けたあと）の保存の失敗は、停止の失敗として返さず、保存は次の機会にやり直す', { timeout: 5000 }, async () => {
  let failing = false;
  const stored = new Map();
  const f = fixture({ files: { read: id => stored.has(id) ? { ...stored.get(id) } : null,
    save: value => { if (failing && value.status === 'stopped') { failing = false; throw new Error('ENOSPC'); } stored.set(value.id, { ...value }); }, remove: id => stored.delete(id) } });
  await f.runtime.reconcile({ agents: [agent('one')], error: '' });
  failing = true;
  await f.runtime.stop('one'); // ペインは実際に止まったので、成功として返す
  assert.equal(f.runtime.states()[0].status, 'stopped');
  assert.equal(f.stops.length, 1);
  await f.runtime.tick(); // 保存をやり直す
  assert.equal(stored.get('one').status, 'stopped');
  await f.runtime.close();
});

test('A23: 周期の所有権の再照合のあとの保存の失敗は、異常にも操作の失敗にもせず、保存は次の周期でやり直す', { timeout: 5000 }, async () => {
  let armed = false;
  let recovered = false;
  const stored = new Map();
  stored.set('one', { version: 1, id: 'one', engine: 'claude', stopped: false, status: 'running', termId: '7', conversationId: null, failures: 0, error: '', definitionHash: '' });
  const f = fixture({
    files: { read: id => stored.has(id) ? { ...stored.get(id) } : null, list: () => [],
      save: value => { if (armed) throw new Error('ENOSPC'); stored.set(value.id, { ...value }); }, remove: id => stored.delete(id) },
    restore: async () => {
      if (!recovered) throw new Error('lsof failed');
      return { token: UUID, termId: '7', engine: 'claude', conversationId: null };
    },
  });
  await f.runtime.reconcile({ agents: [agent('one')], error: '' }); // 復元に失敗して所有権が未確定
  armed = true; recovered = true;
  await f.runtime.tick(); // 再照合に成功し、そのあとの保存だけが失敗する
  assert.notEqual(f.runtime.states()[0].status, 'error');
  assert.equal(f.runtime.states()[0].failures, 0);
  assert.equal(f.runtime.states()[0].ownershipPending, false);
  armed = false;
  await f.runtime.tick();
  assert.equal(stored.get('one').ownerToken, UUID);
  assert.equal(stored.get('one').status, 'running');
  await f.runtime.close();
});

test('A23: CLI の起動直後の保存の失敗（異常の保存も失敗する場合を含む）は、起動の失敗として数えず、保存は次の周期でやり直す', { timeout: 5000 }, async () => {
  let failing = true;
  const stored = new Map();
  const f = fixture({ files: { read: id => stored.has(id) ? { ...stored.get(id) } : null,
    save: value => { if (failing && value.termId) throw new Error('ENOSPC'); stored.set(value.id, { ...value }); }, remove: id => stored.delete(id) } });
  await f.runtime.reconcile({ agents: [agent('one')], error: '' }); // 起動した直後の保存が失敗する
  assert.equal(f.launches.length, 1);
  let state = f.runtime.states()[0];
  assert.equal(state.status, 'running');
  assert.equal(state.failures, 0);
  failing = false;
  await f.runtime.tick();
  assert.equal(f.launches.length, 1); // 起動し直さない
  assert.equal(stored.get('one').status, 'running');
  assert.equal(stored.get('one').failures, 0);
  await f.runtime.close();
});

function ownershipFailureFixture() {
  let recovered = false;
  const stored = new Map();
  stored.set('one', { version: 1, id: 'one', engine: 'claude', stopped: false, status: 'running', termId: '7', conversationId: null, failures: 0, error: '', definitionHash: '' });
  const f = fixture({
    files: { read: id => stored.has(id) ? { ...stored.get(id) } : null, list: () => [],
      save: value => stored.set(value.id, { ...value }), remove: id => stored.delete(id) },
    restore: async () => {
      if (!recovered) throw new Error('lsof failed');
      return { token: UUID, termId: '7', engine: 'claude', conversationId: null };
    },
  });
  return { ...f, stored, recover: () => { recovered = true; } };
}

test('A38: 所有権の復元に失敗している間は、停止も再開も保存の前に拒否し、あとの周期で実行されない。復元できれば受け付ける', { timeout: 5000 }, async () => {
  const f = ownershipFailureFixture();
  await f.runtime.reconcile({ agents: [agent('one')], error: '' });
  let state = f.runtime.states()[0];
  assert.equal(state.ownershipPending, true); // 状態は異常のまま見せ、操作できない印だけを載せる
  assert.equal(state.status, 'error');
  assert.equal(f.notifications.at(-1).ownershipPending, true);
  const before = JSON.stringify(f.stored.get('one'));
  const revision = JSON.stringify(f.runtime.states());
  await assert.rejects(f.runtime.stop('one'), /ownership/);
  await assert.rejects(f.runtime.resume('one'), /ownership/);
  assert.equal(JSON.stringify(f.stored.get('one')), before);
  assert.equal(JSON.stringify(f.runtime.states()), revision);
  await f.runtime.tick(); // まだ復元できない。拒否した要求は実行されない
  assert.equal(f.stored.get('one').stopped, false);
  assert.equal(f.stops.length, 0);
  f.recover();
  await f.runtime.tick(); // 周期の再照合に成功
  assert.equal(f.runtime.states()[0].ownershipPending, false);
  await f.runtime.stop('one');
  assert.equal(f.runtime.states()[0].status, 'stopped');
  await f.runtime.close();
});

test('A38: 復元の失敗が続いても、最初の通知から複数回の tick まで理由は変わらず、「再開」を案内せず、監視・起動へ進まず、失敗回数に数えない。回復すれば理由が消えて操作できる', { timeout: 5000 }, async () => {
  const f = ownershipFailureFixture();
  await f.runtime.reconcile({ agents: [agent('one')], error: '' });
  const reasons = [f.runtime.states()[0].reason];
  for (let i = 0; i < 4; i++) { await f.runtime.tick(); reasons.push(f.runtime.states()[0].reason); }
  assert.deepEqual(reasons, Array(5).fill('restore-failed'));
  const state = f.runtime.states()[0];
  assert.equal(state.failures, 0);
  assert.equal(state.ownershipPending, true);
  assert.equal(state.error.includes('「再開」'), false);
  assert.equal(f.launches.length, 0);
  assert.equal(f.notifications.some(item => item.reason === 'launch-failed'), false);
  f.recover();
  await f.runtime.tick();
  const recovered = f.runtime.states()[0];
  assert.equal(recovered.reason, '');
  assert.equal(recovered.ownershipPending, false);
  assert.equal(recovered.status, 'running');
  await f.runtime.close();
});

test('A38: 復元の失敗の元の理由（duplicate-panes など）も、周期の再照合で別の理由に置き換えない', { timeout: 5000 }, async () => {
  const stored = new Map();
  stored.set('one', { version: 1, id: 'one', engine: 'claude', stopped: false, status: 'running', termId: '7', conversationId: null, failures: 0, error: '', definitionHash: '' });
  const f = fixture({
    files: { read: id => stored.has(id) ? { ...stored.get(id) } : null, list: () => [],
      save: value => stored.set(value.id, { ...value }), remove: id => stored.delete(id) },
    restore: async () => { throw Object.assign(new Error('many'), { reason: 'duplicate-panes' }); },
  });
  await f.runtime.reconcile({ agents: [agent('one')], error: '' });
  await f.runtime.tick(); await f.runtime.tick();
  assert.equal(f.runtime.states()[0].reason, 'duplicate-panes');
  assert.equal(f.launches.length, 0);
  await f.runtime.close();
});

test('A38: 所有権の復元の失敗が続いても、定義の編集と削除はできる（削除は再照合せず手放す）', { timeout: 5000 }, async () => {
  const f = ownershipFailureFixture();
  await f.runtime.reconcile({ agents: [agent('one')], error: '' });
  await f.runtime.reconcile({ agents: [{ ...agent('one'), role: '編集' }], error: '' });
  assert.equal(f.runtime.states().length, 1);
  await f.runtime.reconcile({ agents: [], error: '' });
  assert.equal(f.notifications.some(item => item.deleted), true);
  assert.equal(f.runtime.states().length, 0);
  assert.equal(f.stops.length, 0);
  await f.runtime.close();
});

test('A38: 復元の失敗の理由は、あとの周期で別の理由の例外が続いても、最初に付いた理由のまま変わらない', { timeout: 5000 }, async () => {
  let calls = 0;
  const stored = new Map([['one', { version: 1, id: 'one', engine: 'claude', stopped: false, status: 'running', termId: '7', conversationId: null, failures: 0, error: '', definitionHash: '' }]]);
  const f = fixture({
    files: { read: id => stored.has(id) ? { ...stored.get(id) } : null, list: () => [], save: value => stored.set(value.id, { ...value }), remove: id => stored.delete(id) },
    restore: async () => { calls++; throw calls === 1 ? Object.assign(new Error('many'), { reason: 'duplicate-panes' }) : new Error('lsof failed'); },
  });
  await f.runtime.reconcile({ agents: [agent('one')], error: '' });
  const first = JSON.stringify([f.runtime.states()[0].reason, f.runtime.states()[0].error, f.runtime.states()[0].failures]);
  assert.equal(f.runtime.states()[0].reason, 'duplicate-panes');
  for (let i = 0; i < 3; i++) await f.runtime.tick();
  assert.ok(calls >= 3); // 再照合は続けている
  assert.equal(JSON.stringify([f.runtime.states()[0].reason, f.runtime.states()[0].error, f.runtime.states()[0].failures]), first);
  assert.equal(f.launches.length, 0);
  await f.runtime.close();
});

// 定義の無くなった常駐の扱い: 定義が無くなった時点でアダプターが所有しているペインだけを終了し、所有していない・終了できなかったものは手放す。
function deletionFixture(overrides = {}) {
  const forgotten = [];
  const removed = [];
  const stored = new Map();
  const f = fixture({
    files: { read: id => stored.has(id) ? { ...stored.get(id) } : null, list: () => [...stored.values()].map(value => ({ ...value })),
      save: value => stored.set(value.id, { ...value }), remove: id => { removed.push(id); stored.delete(id); } },
    forget: id => { forgotten.push(id); return ['p-' + id]; }, ...overrides, // 手放した、まだ動いているペインの番号を返す
  });
  return { ...f, stored, forgotten, removed };
}

test('定義の無い常駐ペインの扱いを揃える: 所有しているペインは終了し、手放しの通知も出る', async () => {
  const f = deletionFixture();
  await f.runtime.reconcile({ agents: [agent('one')], error: '' });
  await f.runtime.reconcile({ agents: [], error: '' });
  assert.deepEqual(f.stops.map(stop => stop.termId), ['1']);
  assert.deepEqual(f.forgotten, ['one']);
  assert.deepEqual(f.removed, ['one']);
  assert.equal(f.notifications.at(-1).deleted, true);
  assert.deepEqual(f.runtime.states(), []);
  await f.runtime.close();
});

test('定義の無い常駐ペインを手放す処理を揃える: 削除の通知に、手放した動いているペインの番号を載せる。手放しが例外でも削除は終える', async () => {
  const f = deletionFixture();
  await f.runtime.reconcile({ agents: [agent('one')], error: '' });
  await f.runtime.reconcile({ agents: [], error: '' });
  assert.deepEqual(f.notifications.at(-1).demoted, ['p-one']);
  await f.runtime.close();
  const failing = deletionFixture({ forget: () => { throw new Error('boom'); } });
  const warn = console.warn; console.warn = () => {};
  try {
    await failing.runtime.reconcile({ agents: [agent('one')], error: '' });
    await failing.runtime.reconcile({ agents: [], error: '' });
  } finally { console.warn = warn; }
  assert.deepEqual(failing.notifications.at(-1).demoted, []);
  assert.equal(failing.notifications.at(-1).deleted, true);
  assert.deepEqual(failing.runtime.states(), []);
  await failing.runtime.close();
});

test('定義の無い常駐ペインの扱いを揃える: 復元に失敗中のペインは、再照合も終了もせず手放す', async () => {
  let restoreCalls = 0;
  const f = deletionFixture({ restore: async () => { restoreCalls++; throw new Error('lsof failed'); } });
  f.stored.set('one', { version: 1, id: 'one', engine: 'claude', stopped: false, status: 'running', termId: '7', conversationId: null, failures: 0, error: '', definitionHash: '' });
  await f.runtime.reconcile({ agents: [agent('one')], error: '' });
  const before = restoreCalls;
  await f.runtime.reconcile({ agents: [], error: '' });
  assert.equal(restoreCalls, before);
  assert.equal(f.stops.length, 0);
  assert.deepEqual(f.forgotten, ['one']);
  assert.equal(f.notifications.at(-1).deleted, true);
  await f.runtime.tick(); await f.runtime.tick();
  assert.equal(restoreCalls, before); // 手放したあとは触らない
  await f.runtime.close();
});

test('復元待ちの間に定義が無くなった常駐ペインの扱いを揃える: 復元も停止も呼ばずに手放す', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const restored = [];
  const f = deletionFixture({ restore: async request => { restored.push(request.id); if (request.id === 'one') await gate; return { token: UUID, termId: request.termId, engine: 'claude', conversationId: null }; } });
  for (const [id, termId] of [['one', '5'], ['two', '6']]) f.stored.set(id, { version: 1, id, engine: 'claude', stopped: false, status: 'running', termId, conversationId: null, failures: 0, error: '', definitionHash: '' });
  const first = f.runtime.reconcile({ agents: [agent('one'), agent('two')], error: '' });
  await new Promise(resolve => setImmediate(resolve)); // 先頭の復元で止まり、two は復元待ちのまま
  const second = f.runtime.reconcile({ agents: [agent('one')], error: '' }); // two の削除が届く
  release();
  await Promise.all([first, second]);
  assert.deepEqual(restored, ['one']); // two は復元を呼ばない
  assert.equal(f.stops.length, 0);
  assert.deepEqual(f.forgotten, ['two']);
  assert.equal(f.notifications.some(state => state.id === 'two' && state.deleted === true), true);
  assert.deepEqual(f.runtime.states().map(state => state.id), ['one']);
  await f.runtime.close();
});

test('復元待ちの間に定義が無くなった常駐ペインの扱いを揃える: 復元の処理の途中に削除が届いても、終了せず手放す', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = deletionFixture({ restore: async () => { await gate; return { token: UUID, termId: '5', engine: 'claude', conversationId: null }; } });
  f.stored.set('one', { version: 1, id: 'one', engine: 'claude', stopped: false, status: 'running', termId: '5', conversationId: null, failures: 0, error: '', definitionHash: '' });
  const first = f.runtime.reconcile({ agents: [agent('one')], error: '' });
  await new Promise(resolve => setImmediate(resolve)); // 復元の待ちに入るまで進める
  const second = f.runtime.reconcile({ agents: [], error: '' }); // 復元の待ちの間に削除が届く
  assert.equal(f.stops.length, 0);
  release();
  await Promise.all([first, second]);
  assert.equal(f.stops.length, 0); // 削除を受けた時点で所有していなかったので、終了しない
  assert.deepEqual(f.forgotten, ['one']);
  assert.deepEqual(f.runtime.states(), []);
  await f.runtime.close();
});

test('定義の無い常駐ペインの扱いを揃える: 終了に失敗したら所有を外して手放し、周期ごとに終了をやり直さない', async () => {
  let attempts = 0;
  const f = deletionFixture({ stop: async () => { attempts++; throw new Error('cannot stop'); } });
  await f.runtime.reconcile({ agents: [agent('one')], error: '' });
  await f.runtime.reconcile({ agents: [], error: '' });
  assert.equal(attempts, 1);
  assert.deepEqual(f.forgotten, ['one']);
  assert.equal(f.notifications.at(-1).deleted, true);
  for (let i = 0; i < 3; i++) await f.runtime.tick();
  assert.equal(attempts, 1);
  assert.deepEqual(f.runtime.states(), []);
  await f.runtime.close();
});

test('定義の無い常駐ペインの扱いを揃える: 記録・起動票の削除に失敗しても、手放しと通知は終える', async () => {
  const f = deletionFixture();
  f.options.files.remove = () => { throw new Error('EACCES'); };
  await f.runtime.reconcile({ agents: [agent('one')], error: '' });
  await f.runtime.reconcile({ agents: [], error: '' });
  assert.deepEqual(f.forgotten, ['one']);
  assert.equal(f.notifications.at(-1).deleted, true);
  assert.deepEqual(f.runtime.states(), []);
  await f.runtime.close();
});

test('定義の無い常駐ペインの扱いを揃える: 起動時に記録はあるが定義が無いものは、ペインに触れず記録と起動票だけを片付ける。定義を読めないときは何も片付けない', async () => {
  let restoreCalls = 0;
  const f = deletionFixture({ restore: async () => { restoreCalls++; return null; } });
  f.stored.set('gone', { version: 1, id: 'gone', engine: 'claude', stopped: false, status: 'running', termId: '9', conversationId: null, failures: 0, error: '', definitionHash: '' });
  await f.runtime.reconcile({ agents: [], error: '定義を読み込めませんでした。' });
  assert.deepEqual(f.removed, []);
  await f.runtime.reconcile({ agents: [], error: '' });
  assert.deepEqual(f.removed, ['gone']);
  assert.equal(restoreCalls, 0);
  assert.equal(f.stops.length, 0);
  assert.deepEqual(f.forgotten, []);
  assert.deepEqual(f.runtime.states(), []);
  await f.runtime.tick();
  assert.equal(f.stops.length, 0);
  await f.runtime.close();
});

// 復元の途中に定義が無くなった常駐ペインの扱いを揃える: 復元の結果は、戻った時点で定義が無ければ採用せず、手放す調停に任せる。
const tick = () => new Promise(resolve => setImmediate(resolve));
function midRestoreFixture(restore, stored = [], overrides = {}) {
  const saves = [];
  const f = deletionFixture({ restore, ...overrides });
  const save = f.options.files.save;
  f.options.files.save = value => { saves.push({ ...value }); save(value); };
  for (const record of stored) f.stored.set(record.id, { version: 1, engine: 'claude', stopped: false, status: 'starting', termId: '5', conversationId: null, failures: 0, error: '', definitionHash: '', ...record });
  return { ...f, saves, deletedCount: id => f.notifications.filter(state => state.id === id && state.deleted === true).length };
}
const gateOf = () => { let open; const promise = new Promise(resolve => { open = resolve; }); return { promise, open }; };

for (const outcome of ['result', 'exception']) {
  test(`復元の途中に定義が無くなった常駐ペインの扱いを揃える: 初回の復元の途中に削除が届いたら、結果も例外も採用せず手放す (${outcome})`, async () => {
    const gate = gateOf();
    const second = gateOf();
    const warn = console.warn; console.warn = () => {};
    const f = midRestoreFixture(async request => {
      if (request.id === 'one') { await gate.promise; if (outcome === 'exception') throw new Error('lsof failed'); return { ...request, token: UUID }; }
      await second.promise; return null; // 後続の復元は保留
    }, [{ id: 'one' }, { id: 'two', termId: '6' }]);
    try {
      const first = f.runtime.reconcile({ agents: [agent('one'), agent('two')], error: '' });
      await tick();
      const deleting = f.runtime.reconcile({ agents: [agent('two')], error: '' });
      gate.open();
      await tick(); await tick();
      // 後続の復元が保留のまま: 削除済みの常駐は、動作中として返らず、保存も通知もされていない。
      assert.notEqual(f.runtime.states().find(state => state.id === 'one')?.status, 'running');
      assert.equal(f.notifications.some(state => state.id === 'one' && ['running', 'error'].includes(state.status)), false);
      assert.equal(f.saves.some(record => record.id === 'one' && ['running', 'error'].includes(record.status)), false);
      second.open();
      await Promise.all([first, deleting]);
      assert.equal(f.stops.length, 0);
      assert.deepEqual(f.forgotten, ['one']);
      assert.equal(f.deletedCount('one'), 1);
      assert.equal(f.notifications.some(state => state.id === 'one' && ['running', 'error'].includes(state.status)), false);
      assert.equal(f.saves.some(record => record.id === 'one' && ['running', 'error'].includes(record.status)), false);
      assert.deepEqual(f.runtime.states().map(state => state.id), ['two']);
    } finally { console.warn = warn; }
    await f.runtime.close();
  });
}

for (const outcome of ['result', 'exception']) {
  test(`復元の途中に定義が無くなった常駐ペインの扱いを揃える: 停止済みの記録の再照合の途中に削除が届いたら、終了せず手放す (${outcome})`, async () => {
    const gate = gateOf();
    let calls = 0;
    const warn = console.warn; console.warn = () => {};
    const f = midRestoreFixture(async request => {
      calls++;
      if (calls === 1) throw new Error('lsof failed'); // 最初の復元は失敗し、同じ調停の中の再照合で止まる
      await gate.promise;
      if (outcome === 'exception') throw new Error('lsof failed again');
      return { ...request, token: UUID };
    }, [{ id: 'one', stopped: true, status: 'stopped' }]);
    try {
      const reconciling = f.runtime.reconcile({ agents: [agent('one')], error: '' });
      await tick();
      const deleting = f.runtime.reconcile({ agents: [], error: '' });
      gate.open();
      await Promise.all([reconciling, deleting]);
      assert.equal(calls, 2);
      assert.equal(f.stops.length, 0);
      assert.deepEqual(f.forgotten, ['one']);
      assert.equal(f.deletedCount('one'), 1);
      assert.deepEqual(f.runtime.states(), []);
      await f.runtime.tick();
      assert.equal(calls, 2); // 手放したあとは触らない
    } finally { console.warn = warn; }
    await f.runtime.close();
  });
}

test('復元の途中に定義が無くなった常駐ペインの扱いを揃える: 周期の確認の再照合の途中でも、終了せず手放す', async () => {
  const gate = gateOf();
  let calls = 0;
  const f = midRestoreFixture(async request => {
    calls++;
    if (calls <= 2) throw new Error('lsof failed');
    await gate.promise; return { ...request, token: UUID };
  }, [{ id: 'one', status: 'running' }]);
  await f.runtime.reconcile({ agents: [agent('one')], error: '' });
  const ticking = f.runtime.tick();
  await tick();
  const deleting = f.runtime.reconcile({ agents: [], error: '' });
  gate.open();
  await Promise.all([ticking, deleting]);
  assert.equal(f.stops.length, 0);
  assert.deepEqual(f.forgotten, ['one']);
  assert.equal(f.deletedCount('one'), 1);
  await f.runtime.close();
});

test('復元の途中に定義が無くなった常駐ペインの扱いを揃える: 削除のあと調停の前に同じ ID の定義が戻ったら、復元待ちのまま残らず、通常どおり復元・起動される', async () => {
  const gate = gateOf();
  const second = gateOf();
  let oneCalls = 0;
  const f = midRestoreFixture(async request => {
    if (request.id === 'one') { oneCalls++; if (oneCalls === 1) await gate.promise; return null; } // 復元しても所有するペインは無い
    await second.promise; return null;
  }, [{ id: 'one' }, { id: 'two', termId: '6' }]);
  const first = f.runtime.reconcile({ agents: [agent('one'), agent('two')], error: '' });
  await tick();
  const deleting = f.runtime.reconcile({ agents: [agent('two')], error: '' });
  gate.open();
  await tick(); await tick(); // one の復元の結果は捨てられ、two の復元で止まる
  const returning = f.runtime.reconcile({ agents: [agent('one'), agent('two')], error: '' }); // 調停の前に戻る
  second.open();
  await Promise.all([first, deleting, returning]);
  assert.equal(oneCalls, 2);
  assert.equal(f.deletedCount('one'), 0);
  assert.deepEqual(f.forgotten, []);
  const state = f.runtime.states().find(value => value.id === 'one');
  assert.equal(state.restoring, false);
  assert.equal(state.status, 'running');
  assert.equal(f.launches.length, 2); // one と two が起動される
  await f.runtime.close();
});

test('復元の途中に定義が無くなった常駐ペインの扱いを揃える: 生存確認の途中に削除が届いたら、確認の結果を通知せず手放す', async () => {
  const gate = gateOf();
  const f = midRestoreFixture(async request => ({ ...request, token: UUID }), [{ id: 'one', status: 'running' }], { alive: async () => { await gate.promise; return true; } });
  await f.runtime.reconcile({ agents: [agent('one')], error: '' });
  const ticking = f.runtime.tick(); // 生存確認の待ちに入る
  await tick();
  const deleting = f.runtime.reconcile({ agents: [], error: '' });
  gate.open();
  await Promise.all([ticking, deleting]);
  assert.equal(f.notifications.some(state => state.id === 'one' && state.liveConfirmed === true), false);
  assert.equal(f.deletedCount('one'), 1);
  assert.deepEqual(f.forgotten, ['one']);
  await f.runtime.close();
});

// 異常表示用のペインの作成・生存確認の途中に定義が無くなった常駐の扱いを揃える。
function retainFixture(retainErrorPane, overrides = {}) {
  const f = midRestoreFixture(async () => null, [], { launch: async () => { throw Object.assign(new Error('no CLI'), { reason: 'launch-failed' }); }, retainErrorPane, ...overrides });
  return f;
}
async function driveToRetain(f) {
  await f.runtime.reconcile({ agents: [agent('one')], error: '' });
  for (let i = 0; i < 2; i++) await f.runtime.tick();
  const ticking = f.runtime.tick(); // 失敗が上限に届いたあとの調停で、異常表示用のペインの作成に入る
  await tick();
  return { ticking };
}
for (const timing of ['before-callback', 'between-callback-and-return']) {
  test(`異常表示用のペインの作成の途中に定義が無くなった常駐の扱いを揃える: 保存・通知せず、作ったペインを1回だけ終了する (${timing})`, async () => {
    const g1 = gateOf(); const g2 = gateOf();
    const warn = console.warn; console.warn = () => {};
    const f = retainFixture(async (record, onPane) => {
      await g1.promise; onPane({ termId: '9', token: UUID });
      await g2.promise; return { termId: '9', token: UUID };
    });
    try {
      const { ticking } = await driveToRetain(f);
      let deleting;
      const markers = () => ({ n: f.notifications.length, s: f.saves.length });
      let before;
      if (timing === 'before-callback') { before = markers(); deleting = f.runtime.reconcile({ agents: [], error: '' }); g1.open(); await tick(); g2.open(); }
      else { g1.open(); await tick(); before = markers(); deleting = f.runtime.reconcile({ agents: [], error: '' }); g2.open(); }
      await Promise.all([ticking, deleting]);
      assert.equal(f.stops.filter(stop => stop.termId === '9').length, 1);
      assert.equal(f.deletedCount('one'), 1);
      assert.deepEqual(f.notifications.slice(before.n).map(state => state.deleted), [true]); // 削除の通知のほかに、作成の結果の通知は出ない
      assert.equal(f.notifications.slice(before.n).some(state => state.status === 'running'), false);
      assert.equal(f.saves.slice(before.s).length, 0);
      assert.deepEqual(f.runtime.states(), []);
    } finally { console.warn = warn; }
    await f.runtime.close();
  });
}

test('異常表示用のペインの作成の途中に定義が無くなった常駐の扱いを揃える: 作成が例外で終わっても、異常として保存・通知しない', async () => {
  const gate = gateOf();
  const warn = console.warn; console.warn = () => {};
  const f = retainFixture(async () => { await gate.promise; throw Object.assign(new Error('write failed'), { reason: 'cli-missing' }); });
  try {
    const { ticking } = await driveToRetain(f);
    const before = { n: f.notifications.length, s: f.saves.length };
    const deleting = f.runtime.reconcile({ agents: [], error: '' });
    gate.open();
    await Promise.all([ticking, deleting]);
    assert.deepEqual(f.notifications.slice(before.n).map(state => state.deleted), [true]);
    assert.equal(f.saves.slice(before.s).length, 0);
    assert.equal(f.deletedCount('one'), 1);
    assert.equal(f.stops.length, 0); // 作られたペインは無い
  } finally { console.warn = warn; }
  await f.runtime.close();
});

test('生存確認の途中に定義が無くなった常駐の扱いを揃える: 生存確認が例外で終わっても、異常として保存・通知しない', async () => {
  const gate = gateOf();
  const warn = console.warn; console.warn = () => {};
  const f = midRestoreFixture(async () => null, [], { alive: async () => { await gate.promise; throw Object.assign(new Error('ps failed'), { reason: 'cli-missing' }); } });
  try {
    await f.runtime.reconcile({ agents: [agent('one')], error: '' });
    const ticking = f.runtime.tick();
    await tick();
    const before = { n: f.notifications.length, s: f.saves.length };
    const deleting = f.runtime.reconcile({ agents: [], error: '' });
    gate.open();
    await Promise.all([ticking, deleting]);
    assert.equal(f.notifications.slice(before.n).some(state => state.status === 'error'), false);
    assert.equal(f.saves.slice(before.s).length, 0);
    assert.equal(f.deletedCount('one'), 1);
    assert.equal(f.stops.length, 1); // 削除を受けた時点で所有していたペインは終了する
  } finally { console.warn = warn; }
  await f.runtime.close();
});

// 定義が無くなった常駐は、削除の要求を受けたあと、ランタイムの外へ出る口（保存・通知・異常表示・状態の取得・会話の記録・起動）から何も出さない。
// 出てよいのは「削除の通知1回」と、規則で決めた終了・手放し（stops と forgotten で数える）だけ。場面ごとの違いは、表の drive に書く。
function exitHarness(factory) {
  const h = { showErrors: [], mark: null, seen: [], sessions: [], gates: { a: gateOf(), b: gateOf() } };
  const options = factory(h);
  h.f = midRestoreFixture(options.restore || (async () => null), options.stored || [], { showError: record => h.showErrors.push(record), ...(options.overrides || {}) });
  h.deleteNow = () => {
    h.mark = { saves: h.f.saves.length, notifications: h.f.notifications.length, showErrors: h.showErrors.length, stops: h.f.stops.length, launches: h.f.launches.length };
    return h.f.runtime.reconcile({ agents: [], error: '' });
  };
  h.probe = () => { if (h.f.runtime.states().some(state => state.id === 'one')) h.seen.push('states'); };
  h.session = token => h.sessions.push(h.f.runtime.rememberConversation('one', token, OTHER_UUID));
  return h;
}
function assertOnlyDeletion(h, { stops, forgotten = ['one'] }) {
  const { f, mark } = h;
  assert.deepEqual(f.notifications.slice(mark.notifications).map(state => state.deleted), [true], '削除の通知1回のほかに通知が出た');
  assert.equal(f.saves.length, mark.saves, '保存が出た');
  assert.equal(h.showErrors.length, mark.showErrors, '異常表示が出た');
  assert.equal(f.launches.length, mark.launches, '起動が出た');
  assert.equal(f.stops.length - mark.stops, stops, '終了の回数');
  assert.deepEqual(h.seen, [], '状態の取得に載った');
  assert.deepEqual(h.sessions.filter(result => result !== false), [], '会話の記録を受け付けた');
  assert.deepEqual(f.runtime.states(), []);
  assert.deepEqual(f.forgotten, forgotten);
  assert.equal(f.deletedCount('one'), 1);
}
const runningStop = h => async request => { h.f.stops.push(request); if (h.stopGate) await h.stopGate.promise; if (h.stopFails) throw new Error('stop failed'); };
const launchWithPane = h => async request => {
  h.f.launches.push(request);
  await h.gates.a.promise; request.onPane('9');
  await h.gates.b.promise; h.session(request.token);
  return { termId: '9', conversationId: UUID };
};
const failingLaunch = h => async request => { h.f.launches.push(request); throw Object.assign(new Error('no CLI'), { reason: 'launch-failed' }); };
// 失敗が上限に届いたあとの調停で、異常表示用のペインの作成に入るところまで進める。
async function driveToRetainPane(h) {
  await h.f.runtime.reconcile({ agents: [agent('one')], error: '' });
  for (let i = 0; i < 2; i++) await h.f.runtime.tick();
  const ticking = h.f.runtime.tick();
  await tick();
  return { ticking };
}
const retainScenario = (name, retainErrorPane, stops) => ({ name, stops,
  build: h => ({ overrides: { launch: failingLaunch(h), retainErrorPane: retainErrorPane(h) } }),
  drive: async h => {
    const { ticking } = await driveToRetainPane(h);
    const deleting = h.deleteNow(); h.probe(); h.gates.a.open(); await tick(); h.probe(); h.gates.b.open();
    return [ticking, deleting];
  } });
const deleteScenarios = [
  ...['before-onPane', 'after-onPane'].map(when => ({ name: `AI の起動の途中 (${when})`, stops: 1, // 起動し終えたペインは、削除の要求より前に作っていたので、起動の側が回収する
    build: h => ({ overrides: { launch: launchWithPane(h), stop: runningStop(h) } }),
    drive: async h => {
      const reconciling = h.f.runtime.reconcile({ agents: [agent('one')], error: '' });
      await tick();
      let deleting;
      if (when === 'before-onPane') { deleting = h.deleteNow(); h.probe(); h.gates.a.open(); await tick(); }
      else { h.gates.a.open(); await tick(); deleting = h.deleteNow(); h.probe(); }
      h.gates.b.open();
      return [reconciling, deleting];
    } })),
  retainScenario('異常表示用のペインの作成: 作成の途中に削除（コールバックの前）', h => async (record, onPane) => { await h.gates.a.promise; onPane({ termId: '9', token: UUID }); await h.gates.b.promise; return { termId: '9', token: UUID }; }, 1),
  retainScenario('異常表示用のペインの作成: 作成の途中に削除（コールバックと戻りの間）', h => async (record, onPane) => { onPane({ termId: '9', token: UUID }); await h.gates.a.promise; return { termId: '9', token: UUID }; }, 1),
  retainScenario('異常表示用のペインの作成: ペインを作れずに失敗', h => async () => { await h.gates.a.promise; throw Object.assign(new Error('no pane'), { reason: 'cli-missing' }); }, 0),
  retainScenario('異常表示用のペインの作成: 作成に失敗し、片付けの終了も失敗（終了をやり直さず手放す）', h => async (record, onPane) => { onPane({ termId: '9', token: UUID }); await h.gates.a.promise; throw Object.assign(new Error('stop failed'), { residentStopFailed: true }); }, 0),
  ...[false, true].map(fails => ({ name: `カードからの停止の終了待ち（その間にセッションの通知）${fails ? '、終了が失敗しても呼び出し元へは返さず、手放す' : ''}`, stops: 0, // 終了は削除の要求より前に始まっている。削除は二重に終了しない
    build: h => ({ overrides: { stop: runningStop(h) } }),
    drive: async h => {
      await h.f.runtime.reconcile({ agents: [agent('one')], error: '' });
      h.stopFails = fails; h.stopGate = gateOf();
      const stopping = h.f.runtime.stop('one');
      await tick();
      const deleting = h.deleteNow(); h.probe(); h.session(h.f.launches[0].token);
      h.stopGate.open();
      return [stopping, deleting];
    } })),
  { name: '削除の終了待ちの間のセッションの通知', stops: 1,
    build: h => ({ overrides: { stop: runningStop(h) } }),
    drive: async h => {
      await h.f.runtime.reconcile({ agents: [agent('one')], error: '' });
      h.stopGate = gateOf();
      const deleting = h.deleteNow();
      await tick(); h.probe(); h.session(h.f.launches[0].token); h.probe();
      h.stopGate.open();
      return [deleting];
    } },
  ...[false, true].map(fails => ({ name: `周期の確認からの片付けの途中${fails ? '（終了が失敗）' : ''}`, stops: 0, // 片付けの終了は削除の要求より前に始まっている
    build: h => ({ stored: [{ id: 'one', status: 'running', termId: '5', failures: 2 }], restore: async request => ({ ...request, token: UUID }),
      overrides: { alive: async () => ({ exited: true, paneLost: true, reason: 'cli-exited' }), stop: runningStop(h) } }),
    drive: async h => {
      await h.f.runtime.reconcile({ agents: [agent('one')], error: '' });
      h.stopFails = fails; h.stopGate = gateOf();
      const ticking = h.f.runtime.tick();
      await tick();
      const deleting = h.deleteNow(); h.probe(); h.stopGate.open();
      return [ticking, deleting];
    } })),
  { name: '起動の回収の終了が失敗（終了をやり直さず手放す）', stops: 1,
    build: h => { h.stopFails = true; return { overrides: { launch: launchWithPane(h), stop: runningStop(h) } }; },
    drive: async h => {
      const reconciling = h.f.runtime.reconcile({ agents: [agent('one')], error: '' });
      await tick(); h.gates.a.open(); await tick();
      const deleting = h.deleteNow(); h.probe(); h.gates.b.open();
      return [reconciling, deleting];
    } },
  { name: 'アダプターの起動の失敗の片付けの終了も失敗（終了をやり直さず手放す）', stops: 0,
    build: h => ({ overrides: { launch: async request => { h.f.launches.push(request); await h.gates.a.promise; request.onPane('9'); await h.gates.b.promise; throw Object.assign(new Error('stop failed'), { residentStopFailed: true }); } } }),
    drive: async h => {
      const reconciling = h.f.runtime.reconcile({ agents: [agent('one')], error: '' });
      await tick(); h.gates.a.open(); await tick();
      const deleting = h.deleteNow(); h.probe(); h.gates.b.open();
      return [reconciling, deleting];
    } },
  ...['result', 'exception'].map(outcome => ({ name: `初回の復元の途中 (${outcome})`, stops: 0,
    build: h => ({ stored: [{ id: 'one' }], restore: async request => { await h.gates.a.promise; if (outcome === 'exception') throw new Error('lsof failed'); return { ...request, token: UUID }; } }),
    drive: async h => {
      const reconciling = h.f.runtime.reconcile({ agents: [agent('one')], error: '' });
      await tick();
      const deleting = h.deleteNow(); h.probe(); h.gates.a.open(); await tick(); h.probe();
      return [reconciling, deleting];
    } })),
  { name: '復元に失敗したあとの再照合の途中', stops: 0,
    build: h => { let calls = 0; return { stored: [{ id: 'one', stopped: true, status: 'stopped' }], restore: async request => { if (++calls === 1) throw new Error('lsof failed'); await h.gates.a.promise; return { ...request, token: UUID }; } }; },
    drive: async h => {
      const reconciling = h.f.runtime.reconcile({ agents: [agent('one')], error: '' });
      await tick();
      const deleting = h.deleteNow(); h.probe(); h.gates.a.open();
      return [reconciling, deleting];
    } },
  ...['result', 'exception'].map(outcome => ({ name: `周期の確認の生存確認の途中 (${outcome})`, stops: 1, // 削除を受けた時点で所有していたペインは終了する
    build: h => ({ stored: [{ id: 'one', status: 'running' }], restore: async request => ({ ...request, token: UUID }),
      overrides: { alive: async () => { await h.gates.a.promise; if (outcome === 'exception') throw new Error('ps failed'); return true; } } }),
    drive: async h => {
      await h.f.runtime.reconcile({ agents: [agent('one')], error: '' });
      const ticking = h.f.runtime.tick();
      await tick();
      const deleting = h.deleteNow(); h.probe(); h.gates.a.open();
      return [ticking, deleting];
    } })),
];
for (const scenario of deleteScenarios) {
  test(`定義が無くなった常駐は外へ何も出さない: ${scenario.name}`, async () => {
    const warn = console.warn; console.warn = () => {};
    const h = exitHarness(scenario.build);
    try {
      await Promise.all(await scenario.drive(h));
      await tick(); h.probe();
      assertOnlyDeletion(h, { stops: scenario.stops });
    } finally { console.warn = warn; }
    await h.f.runtime.close();
  });
}

test('定義が無くなった常駐は外へ何も出さない: 削除のあと調停の前に同じ ID の定義が戻ったら、状態が保存と通知へ出し直される', async () => {
  const h = exitHarness(h => ({ overrides: { launch: launchWithPane(h), stop: runningStop(h) } }));
  const first = h.f.runtime.reconcile({ agents: [agent('one')], error: '' });
  await tick();
  const deleting = h.f.runtime.reconcile({ agents: [], error: '' });
  h.gates.a.open(); await tick(); // 削除の間に出したペインの状態は、保存も通知もされない
  assert.deepEqual(h.f.runtime.states(), []);
  assert.equal(h.f.saves.some(record => record.termId === '9'), false);
  const returning = h.f.runtime.reconcile({ agents: [agent('one')], error: '' });
  assert.equal(h.f.runtime.states().length, 1); // 戻った定義は、また状態の取得に載る
  h.gates.b.open();
  await Promise.all([first, deleting, returning]);
  assert.equal(h.f.deletedCount('one'), 0);
  assert.equal(h.f.saves.at(-1).termId, '9');
  assert.equal(h.f.notifications.at(-1).termId, '9');
  assert.equal(h.f.runtime.states()[0].termId, '9');
  assert.equal(h.f.runtime.rememberConversation('one', h.f.launches[0].token, OTHER_UUID), true);
  await h.f.runtime.close();
});

// 保存した定義だけを再試行する。ほかの常駐の保存・削除・追加では、異常のままの常駐の失敗回数を戻さない。
function retryFixture() {
  const attempts = [];
  const f = fixture({ launch: async request => {
    attempts.push(request.agent.id + ':' + request.agent.role);
    if (request.agent.id === 'a') throw Object.assign(new Error('no CLI'), { reason: 'launch-failed' });
    return { termId: String(10 + attempts.length), conversationId: UUID };
  } });
  return { ...f, attempts, count: id => attempts.filter(value => value.startsWith(id + ':')).length };
}
async function failToError(f) {
  await f.runtime.reconcile({ agents: [agent('a'), agent('b')], error: '' });
  for (let i = 0; i < 3; i++) await f.runtime.tick();
  assert.equal(f.runtime.states().find(state => state.id === 'a').status, 'error');
  return f.count('a');
}
for (const [label, state, options] of [
  ['別の常駐の保存', [agent('a'), { ...agent('b'), role: '変更' }], { retryId: 'b' }],
  ['別の常駐の追加', [agent('a'), agent('b'), agent('c')], { retryId: 'c' }],
  ['別の常駐の削除', [agent('a')], {}],
  ['読み直し・回復', [agent('a'), agent('b')], {}],
]) {
  test(`異常の常駐は、保存した定義だけを再試行する: ${label}では異常のまま`, async () => {
    const f = retryFixture();
    const before = await failToError(f);
    await f.runtime.reconcile({ agents: state, error: '' }, options);
    await f.runtime.tick();
    assert.equal(f.count('a'), before);
    const a = f.runtime.states().find(value => value.id === 'a');
    assert.equal(a.status, 'error');
    assert.equal(a.failures, 3);
    await f.runtime.close();
  });
}
for (const [label, role] of [['同じ内容のまま保存', ''], ['内容を変えて保存', '変更']]) {
  test(`異常の常駐は、保存した定義だけを再試行する: ${label}すると再試行する`, async () => {
    const f = retryFixture();
    const before = await failToError(f);
    await f.runtime.reconcile({ agents: [{ ...agent('a'), role: role || agent('a').role }, agent('b')], error: '' }, { retryId: 'a' });
    assert.equal(f.count('a'), before + 1);
    assert.equal(f.runtime.states().find(value => value.id === 'a').failures, 1); // 回数を 0 に戻して再試行し、1 回失敗した
    await f.runtime.close();
  });
}

// 起動待ちに改訂が変わる（編集・停止・削除して戻す）と、取り消した古い起動の結果は、失敗にも異常にもならない。
function launchOutcomeFixture(mode) {
  const gate = gateOf();
  const launches = [];
  const f = fixture({ launch: async request => {
    launches.push(request);
    if (launches.length === 1) { await gate.promise; if (mode === 'null') return null; throw Object.assign(new Error('boom'), { reason: 'launch-failed' }); }
    return { termId: '7', conversationId: UUID };
  } });
  return { ...f, launches, gate };
}
const noErrorSeen = f => {
  assert.equal(f.notifications.some(state => state.status === 'error'), false);
  assert.equal([...f.stored.values()].some(record => record.status === 'error'), false);
};
for (const mode of ['null', 'exception']) {
  test(`起動待ちに定義を編集して保存しても、取り消した古い起動の結果は異常にならず、新しい定義で起動し直される (${mode})`, async () => {
    const warn = console.warn; console.warn = () => {};
    const f = launchOutcomeFixture(mode);
    try {
      const first = f.runtime.reconcile({ agents: [agent('one')], error: '' });
      await tick();
      const editing = f.runtime.reconcile({ agents: [{ ...agent('one'), role: '変更' }], error: '' });
      f.gate.open();
      await Promise.all([first, editing]);
      noErrorSeen(f);
      assert.equal(f.launches.length, 2);
      assert.equal(f.launches[1].agent.role, '変更');
      const state = f.runtime.states()[0];
      assert.deepEqual([state.status, state.failures, state.termId], ['running', 0, '7']);
    } finally { console.warn = warn; }
    await f.runtime.close();
  });
  test(`起動待ちに削除して同じ ID で戻しても、取り消した古い起動の結果は異常にならない (${mode})`, async () => {
    const warn = console.warn; console.warn = () => {};
    const f = launchOutcomeFixture(mode);
    try {
      const first = f.runtime.reconcile({ agents: [agent('one')], error: '' });
      await tick();
      const deleting = f.runtime.reconcile({ agents: [], error: '' });
      const returning = f.runtime.reconcile({ agents: [agent('one')], error: '' });
      f.gate.open();
      await Promise.all([first, deleting, returning]);
      noErrorSeen(f);
      const state = f.runtime.states()[0];
      assert.deepEqual([state.status, state.failures], ['running', 0]);
    } finally { console.warn = warn; }
    await f.runtime.close();
  });
}

test('起動待ちに停止が届き、古い起動の回収の終了が失敗したら、後続の停止の処理がもう一度終了を試み、失敗は利用者へ返り、失敗回数には数えない', async () => {
  const warn = console.warn; console.warn = () => {};
  const a = gateOf(); const b = gateOf();
  const f = fixture({ launch: async request => { await a.promise; request.onPane('9'); await b.promise; return { termId: '9', conversationId: UUID }; },
    stop: async request => { f.stops.push(request); throw new Error('stop failed'); } });
  try {
    const reconciling = f.runtime.reconcile({ agents: [agent('one')], error: '' });
    await tick(); a.open(); await tick();
    const stopping = f.runtime.stop('one');
    const result = assert.rejects(stopping, /stop failed/);
    b.open();
    await Promise.all([reconciling, result]);
    assert.equal(f.stops.length, 2); // 回収の終了と、停止の処理の終了
    assert.deepEqual(f.notifications.filter(state => state.status === 'error').map(state => state.reason), ['stop-failed']); // 起動の失敗ではなく、停止の失敗として伝える
    assert.equal(f.runtime.states()[0].failures, 0);
  } finally { console.warn = warn; }
  await f.runtime.close();
});

// 起動が取り消されたときの扱い（A75 の残り・A77・A78）。
// 起動・復元・画面の関数は、あとから f.impl で差し替える（ランタイムは作成時の関数を持つため、間接で呼ぶ）。
const cancelFixture = (overrides = {}, seed = null) => {
  const impl = {};
  const f = fixture({ launch: request => impl.launch(request), restore: record => impl.restore ? impl.restore(record) : Promise.resolve(null),
    screen: () => impl.screen ? impl.screen() : Promise.resolve(null), ...overrides });
  f.impl = impl;
  if (seed) f.stored.set('one', { version: 1, id: 'one', engine: 'claude', stopped: false, status: 'starting', termId: null,
    conversationId: UUID, failures: 0, error: '', definitionHash: '', ...seed });
  return f;
};
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

for (const stoppedCli of [true, false]) {
  test(`A75: 再起動の途中でもう一度保存して取り消されたとき、旧 CLI を終了したあとなら入力枠を待たず最新の定義を起動する (終了後=${stoppedCli})`, async () => {
    let screens = 0; let nextEdit;
    const f = cancelFixture();
    let mode = 'normal';
    f.impl.launch = async request => {
      if (mode === 'cancel') {
        request.onPane(request.termId);
        void f.runtime.reconcile({ agents: [nextEdit], error: '' });
        mode = 'normal';
        const error = new Error('Resident launch cancelled');
        if (stoppedCli) error.residentCliStopped = true;
        throw error;
      }
      f.launches.push(request);
      return { termId: request.termId || '1', conversationId: request.conversationId || UUID };
    };
    await f.runtime.reconcile({ agents: [agent()], error: '' });
    nextEdit = { ...agent(), role: '変更2' };
    mode = 'cancel';
    f.impl.screen = async () => { screens++; return screens > 1 ? { ...idleScreen(), status: 'running' } : idleScreen(); };
    await f.runtime.reconcile({ agents: [{ ...agent(), role: '変更1' }], error: '' }).catch(() => {});
    await flush(); await f.runtime.tick();
    assert.ok(stoppedCli ? screens === 1 : screens >= 2); // 終了後の取り消しでは、画面の確認を呼ばない
    const state = f.runtime.states()[0];
    assert.equal(state.failures, 0);
    assert.notEqual(state.status, 'error');
    assert.equal(state.error, '');
    if (stoppedCli) {
      assert.equal(f.launches.length, 2);
      assert.equal(f.launches[1].agent.role, '変更2');
    } else assert.equal(f.launches.length, 1); // 旧 CLI は居るため、入力枠を待つ（画面は空きでないと返す）
  });
}

for (const via of ['throw', 'cancelled', 'newPane']) {
  test(`A77: エンジンを切り替えた起動を取り消して元のエンジンへ戻すと、元の会話 ID が最後の起動へ渡る (${via})`, async () => {
    const fresh = via === 'newPane';
    const f = cancelFixture({}, fresh ? {} : { termId: '5', status: 'running', definitionHash: 'old' });
    f.impl.restore = async record => (fresh ? null : { token: UUID, termId: '5', engine: 'claude', conversationId: UUID, definitionHash: 'old' });
    f.impl.screen = async () => idleScreen();
    let first = true;
    f.impl.launch = async request => {
      if (first) {
        first = false;
        request.onPane(request.termId || '7');
        f.runtime.rememberConversation('one', request.token, OTHER_UUID); // 取り消された起動の途中で届いた会話 ID
        void f.runtime.reconcile({ agents: [{ ...agent(), role: '戻す' }], error: '' });
        if (via === 'cancelled') return { cancelled: true };
        const error = new Error('Resident launch cancelled');
        if (fresh) error.residentPaneReleased = true; else error.residentCliStopped = true;
        throw error;
      }
      f.launches.push(request);
      return { termId: request.termId || '8', conversationId: request.conversationId || OTHER_UUID };
    };
    await f.runtime.reconcile({ agents: [{ ...agent(), engine: 'codex' }], error: '' });
    await flush();
    await f.runtime.tick();
    assert.equal(f.launches.length, 1);
    assert.equal(f.launches[0].agent.engine, 'claude');
    assert.equal(f.launches[0].conversationId, UUID);
    assert.equal(f.stored.get('one').engine, 'claude');
  });
}

test('A77: 内容の違う同じエンジンへ続けて保存した起動は、元の会話 ID を渡さない', async () => {
  const f = cancelFixture({}, {});
  let first = true;
  f.impl.launch = async request => {
    if (first) {
      first = false;
      request.onPane('7');
      void f.runtime.reconcile({ agents: [{ ...agent(), engine: 'codex', role: 'B' }], error: '' });
      const error = new Error('Resident launch cancelled'); error.residentPaneReleased = true; throw error;
    }
    f.launches.push(request);
    return { termId: '8', conversationId: request.conversationId || OTHER_UUID };
  };
  await f.runtime.reconcile({ agents: [{ ...agent(), engine: 'codex', role: 'A' }], error: '' });
  await flush();
  assert.equal(f.launches.length, 1);
  assert.equal(f.launches[0].agent.role, 'B');
  assert.equal(f.launches[0].conversationId, null);
});

test('A77: 起動の準備中に停止し、あとで元のエンジンへ戻して再開すると、元の会話 ID が渡る', async () => {
  const f = cancelFixture({}, {});
  let first = true; let stopping;
  f.impl.launch = async request => {
    if (first) {
      first = false;
      request.onPane('7');
      stopping = f.runtime.stop('one');
      const error = new Error('Resident launch cancelled'); error.residentPaneReleased = true; throw error;
    }
    f.launches.push(request);
    return { termId: '8', conversationId: request.conversationId || OTHER_UUID };
  };
  await f.runtime.reconcile({ agents: [{ ...agent(), engine: 'codex' }], error: '' });
  await stopping;
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  await f.runtime.resume('one');
  assert.equal(f.launches.length, 1);
  assert.equal(f.launches[0].agent.engine, 'claude');
  assert.equal(f.launches[0].conversationId, UUID);
});

test('A78: 異常表示用ペインの作成待ちに同じ内容で保存すると、古い失敗の理由は通知されない', async () => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  let called = false;
  const f = cancelFixture({ retainErrorPane: async () => { called = true; await gate; const error = new Error('late'); error.reason = 'cli-missing'; throw error; } });
  f.impl.launch = async () => { throw new Error('boom'); };
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  await f.runtime.tick(); await f.runtime.tick();
  assert.equal(f.runtime.states()[0].status, 'error');
  const pending = f.runtime.tick();
  await flush();
  assert.equal(called, true);
  f.impl.launch = async request => { f.launches.push(request); return { termId: '9', conversationId: UUID }; };
  const saved = f.runtime.reconcile({ agents: [agent()], error: '' }, { retryId: 'one' });
  release();
  await Promise.all([pending, saved]);
  assert.equal(f.notifications.some(view => view.reason === 'cli-missing'), false);
  assert.equal(f.runtime.states()[0].status, 'running');
});

// 差し戻し: 失敗でも旧 CLI の終了後は入力枠を待たない・起動したペインの会話 ID・同じエンジンの会話 ID を戻さない。
const existingSeed = { termId: '5', status: 'running', definitionHash: 'old' };
const adoptExisting = async () => ({ token: UUID, termId: '5', engine: 'claude', conversationId: UUID, definitionHash: 'old' });

test('A75: 改訂が変わらない失敗でも、旧 CLI の終了後なら入力枠を待たずに起動し直し、失敗は1回ずつ数えて3回で異常にする', async () => {
  const f = cancelFixture({}, existingSeed);
  f.impl.restore = adoptExisting;
  let screens = 0; const seen = [];
  f.impl.screen = async () => { screens++; return idleScreen(); };
  f.impl.launch = async request => {
    seen.push(request.agent.role);
    request.onPane(request.termId);
    const error = new Error('write failed'); error.residentCliStopped = true; throw error;
  };
  await f.runtime.reconcile({ agents: [{ ...agent(), role: '変更' }], error: '' });
  assert.equal(screens, 1);
  assert.equal(f.runtime.states()[0].failures, 1);
  await f.runtime.tick();
  assert.equal(seen.length, 2);
  assert.equal(f.runtime.states()[0].failures, 2);
  await f.runtime.tick();
  assert.equal(seen.length, 3);
  assert.equal(screens, 1); // 画面の確認は最初の1回だけ
  assert.equal(f.runtime.states()[0].status, 'error');
});

test('A77: 新しい会話で起動した直後に編集が届いても、起動したペインの会話 ID を記録し、次の再起動へ渡す', async () => {
  const f = cancelFixture({}, { conversationId: null });
  f.impl.screen = async () => idleScreen();
  let first = true;
  f.impl.launch = async request => {
    if (first) {
      first = false;
      request.onPane('7');
      void f.runtime.reconcile({ agents: [{ ...agent(), role: '変更' }], error: '' });
      return { termId: '7', conversationId: OTHER_UUID, cwd: '/tmp' };
    }
    f.launches.push(request);
    return { termId: request.termId || '8', conversationId: request.conversationId };
  };
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  await flush(); await f.runtime.tick();
  assert.equal(f.stored.get('one').conversationId, OTHER_UUID);
  assert.equal(f.launches.length, 1);
  assert.equal(f.launches[0].conversationId, OTHER_UUID);
});

test('A77: 同じエンジンのままの起動待ちに届いた会話 ID は、その起動が取り消されても残る', async () => {
  const f = cancelFixture({}, existingSeed);
  f.impl.restore = adoptExisting;
  f.impl.screen = async () => idleScreen();
  let first = true;
  f.impl.launch = async request => {
    if (first) {
      first = false;
      request.onPane('5');
      f.runtime.rememberConversation('one', request.token, OTHER_UUID);
      void f.runtime.reconcile({ agents: [{ ...agent(), role: '変更2' }], error: '' });
      const error = new Error('Resident launch cancelled'); error.residentCliStopped = true; throw error;
    }
    f.launches.push(request);
    return { termId: '5', conversationId: request.conversationId };
  };
  await f.runtime.reconcile({ agents: [{ ...agent(), role: '変更1' }], error: '' });
  await flush();
  assert.equal(f.launches.length, 1);
  assert.equal(f.launches[0].conversationId, OTHER_UUID);
});

// A162: アプリの終了（close）は、受け付けた削除のうち、まだ終了を試みていない常駐のペインを終了してから完了する。
async function closeWhileStoppingFixture({ failB = false, forget } = {}) {
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  const f = fixture({ ...(forget ? { forget } : {}), stop: async request => { f.stops.push(request); if (request.termId === '1') await hold; if (failB && request.termId === '2') throw new Error('cannot stop b'); } });
  await f.runtime.reconcile({ agents: [agent('a'), agent('b'), agent('c')], error: '' });
  assert.deepEqual(f.launches.map(launch => launch.agent.id), ['a', 'b', 'c']);
  const stoppingA = f.runtime.stop('a'); // a の停止の終了を待つ間に、調停のキューが止まる
  return { f, stoppingA, release };
}

test('A162: 常駐 A の停止を待つ間に常駐 B を削除してアプリを終了すると、B のペインを終了してから完了する。定義が残る C は止めない', async () => {
  const { f, stoppingA, release } = await closeWhileStoppingFixture();
  const deleting = f.runtime.reconcile({ agents: [agent('a'), agent('c')], error: '' });
  const closing = f.runtime.close();
  release();
  await stoppingA; await deleting; await closing;
  assert.deepEqual(f.stops.map(request => request.termId).sort(), ['1', '2']); // a（停止の要求）と b（削除）だけ。c は止めない
  assert.equal(f.runtime.states().some(state => state.id === 'b'), false);
  assert.equal(f.stored.has('b'), true); // 記録は消さない（次の起動の片付けが、定義の無い記録として引き取る）
});

test('A162: アプリの終了を2回呼んでも、B のペインの終了は1回だけ。終了のあとは新しい起動・監視をしない', async () => {
  const { f, stoppingA, release } = await closeWhileStoppingFixture();
  const deleting = f.runtime.reconcile({ agents: [agent('a'), agent('c')], error: '' });
  const first = f.runtime.close(); const second = f.runtime.close();
  release();
  await stoppingA; await deleting; await first; await second;
  assert.equal(f.stops.filter(request => request.termId === '2').length, 1);
  const launches = f.launches.length;
  f.setLive(false);
  await f.runtime.tick();
  assert.equal(f.launches.length, launches);
});

test('A162: 定義の読み込みに失敗しているときの終了は、削除と取り違えず、どのペインも終了しない', async () => {
  const { f, stoppingA, release } = await closeWhileStoppingFixture();
  const failing = f.runtime.reconcile({ agents: [], error: 'broken definitions' });
  const closing = f.runtime.close();
  release();
  await stoppingA; await failing; await closing;
  assert.deepEqual(f.stops.map(request => request.termId), ['1']); // a の停止の要求だけ
});

test('A162: 削除したペインの終了に失敗しても、アプリの終了は完了し、終了のやり直しも手放しもしない', async () => {
  const handedOff = [];
  const { f, stoppingA, release } = await closeWhileStoppingFixture({ failB: true, forget: id => { handedOff.push(id); return []; } });
  const deleting = f.runtime.reconcile({ agents: [agent('a'), agent('c')], error: '' });
  const closing = f.runtime.close();
  release();
  await stoppingA; await deleting; await closing;
  assert.equal(f.stops.filter(request => request.termId === '2').length, 1);
  assert.deepEqual(handedOff, []); // 終了では手放しも記録の削除もしない（終了に失敗したペインは、通常のペインとして残る）
  assert.equal(f.stored.has('b'), true);
});

// A153: 停止に失敗して CLI が残っているときの「再開」は、動いている CLI を確認なしで終了しない。次の生存確認で決める。
async function stopFailedFixture() {
  let failStop = true;
  const f = fixture({ stop: async request => { if (failStop) throw new Error('cannot stop'); f.stops.push(request); } });
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal(f.launches.length, 1);
  await assert.rejects(f.runtime.stop('one'), /cannot stop/);
  await f.runtime.tick(); // 周期のやり直しも失敗し、停止の失敗（stop-failed）の異常として状態に出る
  const failed = f.runtime.states()[0];
  assert.equal(failed.status, 'error');
  assert.equal(failed.reason, 'stop-failed');
  assert.equal(failed.stopped, true);
  assert.ok(failed.termId);
  return { f, allowStop: () => { failStop = false; } };
}

test('A153: 停止に失敗したあとの「再開」は、CLI が生きていれば終了も起動もせず、起動中から実行中へ戻る', async () => {
  const { f } = await stopFailedFixture();
  const stopsBefore = f.stops.length;
  f.notifications.length = 0;
  f.setLive(true);
  await f.runtime.resume('one');
  assert.equal(f.launches.length, 1);
  assert.equal(f.stops.length, stopsBefore);
  const resumed = f.runtime.states()[0];
  assert.equal(resumed.status, 'starting'); // 生存確認までは起動中。印も理由も残さない
  assert.equal(resumed.stopped, false);
  assert.equal(resumed.reason, '');
  assert.equal(resumed.liveConfirmed, false);
  await f.runtime.tick();
  assert.equal(f.launches.length, 1);
  assert.equal(f.stops.length, stopsBefore);
  const running = f.runtime.states()[0];
  assert.equal(running.status, 'running');
  assert.equal(running.liveConfirmed, true);
  assert.equal(running.termId, resumed.termId);
  await f.runtime.tick();
  // カードの表示は、起動中（未確認）→ 実行中（確認済み）を1回ずつだけ通る。読み上げの条件（実行中かつ確認済み）が満たされるのは1回。
  const seen = f.notifications.map(state => `${state.status}:${state.liveConfirmed}`);
  assert.deepEqual(seen.filter((value, index) => value !== seen[index - 1]), ['starting:false', 'running:true']);
  assert.equal(f.notifications.filter(state => state.status === 'running' && state.liveConfirmed === true).length, 1);
});

test('A153: 停止に失敗したあとの「再開」で CLI が終了していれば、今までどおり生存確認の失敗から起動し直す', async () => {
  const { f, allowStop } = await stopFailedFixture();
  allowStop();
  f.setLive(false);
  await f.runtime.resume('one');
  assert.equal(f.launches.length, 1); // まだ起動し直さない（生存確認で決める）
  await f.runtime.tick();
  assert.equal(f.launches.length, 2);
  assert.equal(f.runtime.states()[0].status, 'running');
});

test('A153: 停止の失敗中に同じ内容で保存しても、そのあとの「再開」は CLI が生きていれば起動も終了も増やさない', async () => {
  const { f } = await stopFailedFixture();
  const stopsBefore = f.stops.length;
  await f.runtime.reconcile({ agents: [agent()], error: '' }, { retryId: 'one' }); // 同じ内容のまま保存
  assert.equal(f.runtime.states()[0].reason, 'stop-failed'); // 停止のやり直しが続いている
  f.setLive(true);
  await f.runtime.resume('one');
  assert.equal(f.runtime.states()[0].status, 'starting');
  await f.runtime.tick();
  assert.equal(f.launches.length, 1);
  assert.equal(f.stops.length, stopsBefore);
  assert.equal(f.runtime.states()[0].status, 'running');
  assert.equal(f.runtime.states()[0].liveConfirmed, true);
});

test('A153: 停止の失敗中に内容を変えて保存し、そのあとの「再開」では、すぐに終了せず、入力枠を待って起動し直す', async () => {
  const { f, allowStop } = await stopFailedFixture();
  const stopsBefore = f.stops.length;
  await f.runtime.reconcile({ agents: [{ ...agent(), role: '変更' }], error: '' }, { retryId: 'one' });
  f.setLive(true);
  await f.runtime.resume('one');
  await f.runtime.tick();
  assert.equal(f.launches.length, 1); // 入力枠が空くまで、終了も起動もしない
  assert.equal(f.stops.length, stopsBefore);
  assert.equal(f.runtime.states()[0].status, 'running');
  allowStop();
  f.setScreen(idleScreen());
  f.setTime(60 * 60 * 1000);
  await f.runtime.tick();
  await f.runtime.tick();
  assert.equal(f.launches.length, 2); // 入力枠が空いたので、今までどおり起動し直す
});

// 最初の停止の終了を待っている間（理由がまだ stop-failed でない）の保存でも、起動し直す印を立てない。
async function pendingStopFixture() {
  let mode = 'hold'; let release;
  const hold = new Promise(resolve => { release = resolve; });
  const f = fixture({ stop: async request => { f.stops.push(request); if (mode === 'hold') await hold; if (mode !== 'ok') throw new Error('cannot stop'); } });
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal(f.launches.length, 1);
  const stopping = f.runtime.stop('one');
  stopping.catch(() => {});
  return { f, stopping, release: next => { mode = next; release(); }, setMode: next => { mode = next; } };
}

test('A153: 最初の停止を待つ間に内容を変えて保存し、停止とやり直しが失敗したあとの「再開」は、生きている CLI をすぐに終了も起動もしない', async () => {
  const { f, stopping, release } = await pendingStopFixture();
  const saving = f.runtime.reconcile({ agents: [{ ...agent(), role: '変更' }], error: '' }, { retryId: 'one' });
  release('fail');
  assert.deepEqual(await stopping, { superseded: true }); // 保存のあとのやり直しへ引き継がれる（#744）
  await saving;
  await f.runtime.tick(); // やり直しも失敗する
  assert.equal(f.runtime.states()[0].reason, 'stop-failed');
  const stopsBefore = f.stops.length;
  f.setLive(true);
  await f.runtime.resume('one');
  await f.runtime.tick();
  assert.equal(f.launches.length, 1);
  assert.equal(f.stops.length, stopsBefore); // 入力枠も生存も確かめずに終了しない
  assert.equal(f.runtime.states()[0].status, 'running');
  assert.equal(f.runtime.states()[0].liveConfirmed, true);
});

test('A153: 最初の停止を待つ間に保存した内容の差は、停止の失敗のあとの「再開」で、入力枠が空いてから起動し直す', async () => {
  const { f, stopping, release, setMode } = await pendingStopFixture();
  const saving = f.runtime.reconcile({ agents: [{ ...agent(), role: '変更' }], error: '' }, { retryId: 'one' });
  release('fail');
  assert.deepEqual(await stopping, { superseded: true }); // 保存のあとのやり直しへ引き継がれる（#744）
  await saving;
  await f.runtime.tick();
  f.setLive(true);
  await f.runtime.resume('one');
  await f.runtime.tick();
  assert.equal(f.launches.length, 1);
  setMode('ok');
  f.setScreen(idleScreen());
  f.setTime(60 * 60 * 1000);
  await f.runtime.tick();
  await f.runtime.tick();
  assert.equal(f.launches.length, 2); // 入力枠が空いたので、定義の差で今までどおり起動し直す
});

test('A153: 最初の停止を待つ間に保存しても、停止が成功すれば今までどおり、「再開」で起動し直す', async () => {
  const { f, stopping, release } = await pendingStopFixture();
  const saving = f.runtime.reconcile({ agents: [{ ...agent(), role: '変更' }], error: '' }, { retryId: 'one' });
  release('ok');
  await stopping; await saving;
  assert.equal(f.runtime.states()[0].status, 'stopped');
  await f.runtime.resume('one');
  assert.equal(f.launches.length, 2);
});

test('A153: 最初の停止を待つ間に同じ内容で保存しても、停止の失敗のあとの「再開」は CLI が生きていれば起動も終了もしない', async () => {
  const { f, stopping, release } = await pendingStopFixture();
  const saving = f.runtime.reconcile({ agents: [agent()], error: '' }, { retryId: 'one' });
  release('fail');
  assert.deepEqual(await stopping, { superseded: true }); // 保存のあとのやり直しへ引き継がれる（#744）
  await saving;
  await f.runtime.tick();
  const stopsBefore = f.stops.length;
  f.setLive(true);
  await f.runtime.resume('one');
  await f.runtime.tick();
  assert.equal(f.launches.length, 1);
  assert.equal(f.stops.length, stopsBefore);
  assert.equal(f.runtime.states()[0].status, 'running');
});

test('A153: 停止が完了したあとの「再開」は、今までどおり起動し直す', async () => {
  const done = fixture();
  await done.runtime.reconcile({ agents: [agent()], error: '' });
  await done.runtime.stop('one');
  await done.runtime.resume('one');
  assert.equal(done.launches.length, 2);
});

// A167・A168: アプリの終了は、削除済みで所有しているペインの終了だけを、まとめて同時に始め、全部の結果を待つ。記録・起動票・通知・トークンには触れない。
test('A167: アプリの終了は、削除した複数のペインの終了を同時に始め、全部の結果を待って完了する。通知も記録の削除もしない', async () => {
  const holds = new Map();
  const f = fixture({ stop: request => new Promise(resolve => { f.stops.push(request); holds.set(request.termId, resolve); }) });
  await f.runtime.reconcile({ agents: [agent('a'), agent('b'), agent('c')], error: '' });
  const stoppingA = f.runtime.stop('a'); // a の停止を待つ間に、調停のキューが止まる
  await tickOnce();
  const deleting = f.runtime.reconcile({ agents: [agent('a')], error: '' }); // b・c を削除する
  f.stops.length = 0; f.notifications.length = 0;
  let done = false;
  const closing = f.runtime.close().then(() => { done = true; });
  holds.get('1')(); // a の停止が終わる。削除の調停は closed で戻り、終了の処理が進む
  await stoppingA; await deleting;
  await tickOnce();
  assert.deepEqual(f.stops.map(request => request.termId).sort(), ['2', '3']); // 2体の終了を、どちらの結果も待たずに始めている
  assert.equal(done, false);
  holds.get('2')();
  await tickOnce();
  assert.equal(done, false); // 全部の結果を待つ
  holds.get('3')();
  await closing;
  assert.equal(f.notifications.some(state => state.id === 'b' || state.id === 'c'), false); // 画面への通知はしない（削除の通知も出さない）
  assert.equal(f.stored.has('b') && f.stored.has('c'), true);
});

test('A167: 削除の処理がすでに終わっているペインは、アプリの終了で重ねて終了しない', async () => {
  const f = fixture();
  await f.runtime.reconcile({ agents: [agent('a'), agent('b')], error: '' });
  await f.runtime.reconcile({ agents: [agent('a')], error: '' });
  const stopsBefore = f.stops.length;
  assert.equal(stopsBefore, 1); // b は削除の調停で1回終了した
  await f.runtime.close();
  assert.equal(f.stops.length, stopsBefore);
});

// A169: アプリの終了が始まったら、周期の確認・復元後の生存確認は、次の常駐へ進まず、新しい ps・tmux の呼び出しを始めない。
test('A169: 周期の確認の途中でアプリを終了すると、次の常駐の生存確認を始めない', async () => {
  let release; const holdAlive = new Promise(resolve => { release = resolve; });
  const checked = [];
  const f = fixture({ alive: async record => { checked.push(record.id); await holdAlive; return true; } });
  await f.runtime.reconcile({ agents: [agent('a'), agent('b')], error: '' });
  checked.length = 0;
  const ticking = f.runtime.tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(checked, ['a']);
  const closing = f.runtime.close();
  release();
  await ticking; await closing;
  assert.deepEqual(checked, ['a']);
});

test('A169: 復元の待ちの間にアプリを終了すると、復元後の生存確認を始めない', async () => {
  let release; const holdRestore = new Promise(resolve => { release = resolve; });
  let checks = 0;
  const base = fixture();
  await base.runtime.reconcile({ agents: [agent()], error: '' });
  const f = fixture({ files: base.options.files, restore: async () => { await holdRestore; return { termId: '1', token: UUID }; }, alive: async () => { checks++; return true; } });
  const reconciling = f.runtime.reconcile({ agents: [agent()], error: '' });
  await new Promise(resolve => setImmediate(resolve));
  const closing = f.runtime.close();
  release();
  await reconciling; await closing;
  assert.equal(checks, 0);
});

// 再開の判定（A153）: 停止を求められていて、所有しているペインがあり、起動し直す印がもともと無い常駐の「再開」は、理由によらず起動し直す印を立てない。
// 先の停止が終わったあとにペインが消えていれば起動し、残っていれば次の生存確認に任せる。
// 想定した回数（expected）を超える終了の呼び出しは、待たずに成功させる（想定外の終了があったとき、止まらず件数の不一致として失敗させる）。
function controlledStopFixture(expected = 1) {
  const pending = []; let free = false;
  const f = fixture({ stop: request => {
    f.stops.push(request);
    if (free || pending.length >= expected) return Promise.resolve();
    return new Promise((resolve, reject) => pending.push({ resolve, reject, request }));
  } });
  return { f, pending, setFree: value => { free = value; } };
}
const tickOnce = () => new Promise(resolve => setImmediate(resolve));

test('A153: 停止の待ちの間に「再開」し、停止が成功すれば、起動は1回だけ', async () => {
  const { f, pending } = controlledStopFixture();
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  const stopping = f.runtime.stop('one');
  await tickOnce();
  const resuming = f.runtime.resume('one');
  pending[0].resolve();
  await stopping; await resuming;
  assert.equal(f.launches.length, 2);
  assert.equal(f.stops.length, 1);
  await f.runtime.tick();
  assert.equal(f.launches.length, 2);
  assert.equal(f.runtime.states()[0].status, 'running');
});

test('A153: 停止の待ちの間に「再開」し、停止が失敗しても、生きている CLI は終了も起動もされず、異常にも見えない', async () => {
  const { f, pending } = controlledStopFixture(1);
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  const stopping = f.runtime.stop('one');
  await tickOnce();
  const resuming = f.runtime.resume('one');
  pending[0].reject(new Error('cannot stop'));
  await assert.rejects(stopping, /cannot stop/);
  await resuming;
  assert.equal(f.launches.length, 1);
  assert.equal(f.stops.length, 1);
  assert.notEqual(f.runtime.states()[0].status, 'error'); // 再開が先に届いたので、古い停止の失敗を異常として採用しない
  await f.runtime.tick();
  assert.equal(f.launches.length, 1);
  assert.equal(f.stops.length, 1);
  assert.equal(f.runtime.states()[0].status, 'running');
  assert.equal(f.runtime.states()[0].liveConfirmed, true);
});

test('A153: 停止の失敗を内容の変更つきの保存で引き継いだやり直しの途中の「再開」も、生きている CLI をすぐに終了も起動もしない。定義の差は入力枠が空いてから', async () => {
  const { f, pending, setFree } = controlledStopFixture(2);
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  const stopping = f.runtime.stop('one');
  await tickOnce();
  const saving = f.runtime.reconcile({ agents: [{ ...agent(), role: '変更' }], error: '' }, { retryId: 'one' });
  pending[0].reject(new Error('cannot stop'));
  assert.deepEqual(await stopping, { superseded: true }); // 保存のあとのやり直しへ引き継がれる（#744）
  await tickOnce();
  assert.equal(pending.length, 2); // 保存の調停が、停止のやり直しを始めている
  const resuming = f.runtime.resume('one'); // やり直しの途中（理由はまだ空）
  pending[1].reject(new Error('cannot stop'));
  await saving; await resuming;
  assert.equal(f.launches.length, 1);
  assert.equal(f.stops.length, 2);
  await f.runtime.tick();
  assert.equal(f.launches.length, 1);
  assert.equal(f.stops.length, 2);
  assert.equal(f.runtime.states()[0].status, 'running');
  setFree(true);
  f.setScreen(idleScreen());
  f.setTime(60 * 60 * 1000);
  await f.runtime.tick();
  await f.runtime.tick();
  assert.equal(f.launches.length, 2); // 入力枠が空いてから、定義の差で起動し直す
});

test('A153: 再開の途中で保存に失敗したときは、記録も状態も何も変えない', async () => {
  const { f, pending } = controlledStopFixture();
  let failSave = false;
  const save = f.options.files.save;
  f.options.files.save = record => { if (failSave) throw new Error('disk full'); save(record); };
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  const stopping = f.runtime.stop('one');
  stopping.catch(() => {});
  await tickOnce();
  const before = JSON.stringify(f.runtime.states());
  failSave = true;
  await assert.rejects(f.runtime.resume('one'), /disk full/);
  assert.equal(JSON.stringify(f.runtime.states()), before);
  failSave = false;
  pending[0].resolve();
  await stopping;
  assert.equal(f.runtime.states()[0].status, 'stopped'); // 先の停止は、再開の失敗に影響されず完了する
});

test('A153: アプリを起動し直したあと、前回の停止が終わらず残ったペインの「再開」は、生きていれば起動し直さず、ペインが無ければ1回起動する', async () => {
  const first = fixture({ stop: async () => { throw new Error('cannot stop'); } });
  await first.runtime.reconcile({ agents: [agent()], error: '' });
  await assert.rejects(first.runtime.stop('one'), /cannot stop/);
  await first.runtime.close();
  assert.equal(first.stored.get('one').stopped, true);
  assert.ok(first.stored.get('one').termId);
  const alive = fixture({ files: first.options.files, restore: async () => ({ termId: '1', token: UUID }), stop: async () => { throw new Error('cannot stop'); } }); // 起動し直したあとの停止も終わらない
  await alive.runtime.reconcile({ agents: [agent()], error: '' });
  await alive.runtime.resume('one');
  assert.equal(alive.launches.length, 0); // 動いている CLI は、確認なしで終了も起動もしない
  assert.equal(alive.stops.length, 0);
  await alive.runtime.tick();
  assert.equal(alive.runtime.states()[0].status, 'running');
  const gone = fixture({ files: first.options.files, restore: async () => null });
  await gone.runtime.reconcile({ agents: [agent()], error: '' });
  await gone.runtime.resume('one');
  assert.equal(gone.launches.length, 1); // ペインが無ければ、再開した常駐が起動しないまま残らない
  assert.equal(gone.runtime.states()[0].status, 'running');
});

// A153: 停止の失敗は、応答を返す前に状態へ反映する（周期の確認と同じ形）。
test('A153: 最初の停止が失敗したら、応答の時点で状態が停止の失敗（error・stop-failed）になる。次の周期で通知が重ならない', async () => {
  const f = fixture({ stop: async () => { throw new Error('cannot stop'); } });
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  f.notifications.length = 0;
  await assert.rejects(f.runtime.stop('one'), /cannot stop/);
  const state = f.runtime.states()[0];
  assert.equal(state.status, 'error');
  assert.equal(state.reason, 'stop-failed');
  assert.match(state.error, /停止できませんでした/);
  await f.runtime.tick();
  const errors = f.notifications.filter(value => value.status === 'error' && value.reason === 'stop-failed');
  assert.equal(errors.length, 1); // 周期の確認が同じ状態を重ねて通知しない（読み上げが2回にならない）
  assert.equal(f.stored.get('one').reason, 'stop-failed');
});

// A168: アプリの終了の停止は、アダプターの終了専用の停止（stopForShutdown）を使い、ふだんの停止の後処理を通さない。
test('A168: 終了は、終了専用の停止があればそれを使い、なければふだんの停止を使う。終了の開始は isClosed で分かる', async () => {
  const shutdown = [];
  const f = fixture({ stopForShutdown: async request => { shutdown.push(request.termId); } });
  await f.runtime.reconcile({ agents: [agent('a'), agent('b')], error: '' });
  assert.equal(f.runtime.isClosed(), false);
  const stopsBefore = f.stops.length;
  const deleting = f.runtime.reconcile({ agents: [agent('a')], error: '' });
  const closing = f.runtime.close();
  assert.equal(f.runtime.isClosed(), true);
  await deleting; await closing;
  assert.deepEqual(shutdown, ['2']);
  assert.equal(f.stops.length, stopsBefore); // ふだんの停止は呼ばない
});

// #784: 起動前確認の失敗も既存の上限と案内に乗せる。
test('権限を確認できない起動は3回で止まり、再開で確認をやり直す', async () => {
  const f = fixture();
  await f.runtime.reconcile({ agents: [{ ...agent(), engine: 'codex' }], error: '' });
  f.setLive({ exited: true, reason: 'restriction-unconfirmed' });
  for (let i = 0; i < 4; i++) await f.runtime.tick();
  assert.equal(f.launches.length, 3);
  const state = f.runtime.states()[0];
  assert.equal(state.status, 'error');
  assert.equal(state.failures, 3);
  assert.equal(state.reason, 'restriction-unconfirmed');
  assert.match(state.error, /Codex の操作の制限を確認できない/);
  assert.match(state.error, /サイドバーの「再開」/);
  f.setLive(true);
  await f.runtime.resume('one');
  assert.equal(f.launches.length, 4);
  assert.equal(f.runtime.states()[0].failures, 0);
  await f.runtime.close();
});

// #744（A174）: 停止を待つ間に同じ定義を保存すると、最初の停止の失敗は、保存のあとのやり直しに引き継がれる。
async function supersededStopFixture({ retryFails = false } = {}) {
  let rejectFirst;
  let attempts = 0;
  const f = fixture({ stop: async request => {
    f.stops.push(request);
    attempts += 1;
    if (attempts === 1) await new Promise((_, reject) => { rejectFirst = reject; });
    else if (retryFails) throw new Error('cannot stop');
  } });
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  f.notifications.length = 0;
  const stopping = f.runtime.stop('one');
  stopping.catch(() => {}); // 失敗は各テストで確かめる。
  await new Promise(resolve => setImmediate(resolve));
  return { f, stopping, fail: () => rejectFirst(new Error('cannot stop')) };
}
const errorNotes = f => f.notifications.filter(note => note.status === 'error');

for (const [label, next] of [['内容を変えた保存', { ...agent(), role: '変更' }], ['同じ内容の保存', agent()]]) {
  test(`A174: 停止を待つ間の${label}のあと最初の停止が失敗しても、引き継ぎとして返し、異常にしない。やり直しで止まる`, async () => {
    const { f, stopping, fail } = await supersededStopFixture();
    const saving = f.runtime.reconcile({ agents: [next], error: '' }, { retryId: 'one' });
    fail();
    assert.deepEqual(await stopping, { superseded: true });
    await saving;
    assert.deepEqual(errorNotes(f), []);
    assert.equal(f.stops.length, 2);
    const [view] = f.runtime.states();
    assert.deepEqual([view.status, view.stopped, view.termId], ['stopped', true, null]);
  });

  test(`A174: 停止を待つ間の${label}のあと、やり直しも失敗したら、停止の失敗（stop-failed）になる`, async () => {
    const { f, stopping, fail } = await supersededStopFixture({ retryFails: true });
    const saving = f.runtime.reconcile({ agents: [next], error: '' }, { retryId: 'one' });
    fail();
    assert.deepEqual(await stopping, { superseded: true });
    await saving;
    assert.deepEqual(errorNotes(f).map(note => note.reason), ['stop-failed']);
    const [view] = f.runtime.states();
    assert.deepEqual([view.status, view.reason, view.stopped, view.termId], ['error', 'stop-failed', true, '1']);
  });
}

test('A174: 保存を挟まない停止の失敗は、今までどおり例外を返す', async () => {
  const { f, stopping, fail } = await supersededStopFixture();
  fail();
  await assert.rejects(stopping, /cannot stop/);
  assert.deepEqual(errorNotes(f).map(note => note.reason), ['stop-failed']);
});

test('A174: 保存のあとに再開された停止の失敗は、停止の要求が残っていないため、引き継ぎにしない', async () => {
  const { f, stopping, fail } = await supersededStopFixture();
  const saving = f.runtime.reconcile({ agents: [{ ...agent(), role: '変更' }], error: '' }, { retryId: 'one' });
  const resuming = f.runtime.resume('one');
  fail();
  await assert.rejects(stopping, /cannot stop/);
  await saving; await resuming;
  assert.equal(f.runtime.states()[0].stopped, false);
});

test('A174: 保存のあとに定義の読み込みに失敗していて、やり直しが始まらないときは、状態を停止の失敗にする', async () => {
  const { f, stopping, fail } = await supersededStopFixture();
  const saving = f.runtime.reconcile({ agents: [{ ...agent(), role: '変更' }], error: '' }, { retryId: 'one' });
  const broken = f.runtime.reconcile({ agents: [], error: 'broken definitions' });
  fail();
  assert.deepEqual(await stopping, { superseded: true });
  await saving; await broken;
  const [view] = f.runtime.states();
  assert.deepEqual([view.status, view.reason, view.stopped, view.termId], ['error', 'stop-failed', true, '1']);
});

// A177: 削除による停止を待つ間にアプリの終了が始まったら、手放し・記録の削除・通知へ進まない。
for (const failing of [false, true]) {
  test(`A177: 削除による停止を待つ間にアプリを終了すると、停止が${failing ? '失敗' : '成功'}しても片付けず、ペインを止め直さない`, async () => {
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    const handedOff = [];
    const shutdownStops = [];
    const f = fixture({
      stop: async request => { f.stops.push(request); await hold; if (failing) throw new Error('cannot stop'); },
      stopForShutdown: async request => { shutdownStops.push(request); },
      forget: id => { handedOff.push(id); return []; },
    });
    await f.runtime.reconcile({ agents: [agent()], error: '' });
    const deleting = f.runtime.reconcile({ agents: [], error: '' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.stops.length, 1);
    f.notifications.length = 0;
    const closing = f.runtime.close();
    release();
    await deleting; await closing;
    assert.deepEqual(handedOff, []);
    assert.equal(f.stored.has('one'), true);
    assert.deepEqual(f.notifications, []);
    assert.equal(f.stops.length, 1);
    assert.deepEqual(shutdownStops, []);
  });
}

// 停止を確かめていない間に「停止中」（status: 'stopped'）とペイン番号が同時に出た通知を返す。
const shownAsStopped = notifications => notifications.filter(note => note.status === 'stopped' && note.termId);

test('停止の確認を待つ間に定義を保存しても、確かめ終えるまで「停止中」にしない（最初の停止が失敗してやり直す場合も）', async () => {
  for (const firstFails of [false, true]) {
    const gates = [];
    const f = fixture({ stop: () => new Promise((resolve, reject) => gates.push({ resolve, reject })) });
    await f.runtime.reconcile({ agents: [agent()], error: '' });
    const warn = console.warn; console.warn = () => {};
    try {
      const stopping = f.runtime.stop('one').catch(() => {});
      await tick();
      const saving = f.runtime.reconcile({ agents: [{ ...agent(), role: '変更' }], error: '' }, { retryId: 'one' });
      assert.equal(f.runtime.states()[0].status, 'stopping');
      if (firstFails) { gates[0].reject(new Error('cannot stop')); await tick(); await tick(); }
      assert.deepEqual(shownAsStopped(f.notifications), []);
      gates.at(-1).resolve();
      await stopping; await saving;
    } finally { console.warn = warn; }
    assert.equal(f.runtime.states()[0].status, 'stopped');
    assert.equal(f.runtime.states()[0].termId, null);
  }
});

test('停止でペインが残ったままアプリを起動し直しても、確かめ終えるまで「停止中」にしない', async () => {
  const saved = { version: 1, id: 'one', engine: 'claude', stopped: true, status: 'stopped', termId: '1', ownerToken: UUID, conversationId: null, failures: 0, error: '', definitionHash: 'x' };
  let finish;
  const f = fixture({ restore: async () => ({ termId: '1', token: UUID }), stop: () => new Promise(resolve => { finish = resolve; }) });
  f.stored.set('one', saved);
  const running = f.runtime.reconcile({ agents: [agent()], error: '' });
  await tick();
  assert.equal(f.runtime.states()[0].status, 'stopping');
  assert.deepEqual(shownAsStopped(f.notifications), []);
  finish(); await running;
  assert.equal(f.runtime.states()[0].status, 'stopped');
});

test('アプリの終了は、停止の確認の打ち切りを最初に指示し、打ち切った削除は終了専用の停止で扱う', async () => {
  let abort; const shutdownStops = []; const removed = [];
  const f = fixture({
    stop: () => new Promise((_, reject) => { abort = () => reject(Object.assign(new Error('aborted'), { residentPaneUnconfirmed: true, residentStopAborted: true })); }),
    abortStopChecks: () => abort?.(),
    stopForShutdown: async record => { shutdownStops.push(record.termId); },
  });
  f.options.files.remove = id => removed.push(id);
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  const warn = console.warn; console.warn = () => {};
  try {
    const deleting = f.runtime.reconcile({ agents: [], error: '' });
    await tick();
    const closing = f.runtime.close();
    await Promise.race([closing, new Promise((_, reject) => setTimeout(() => reject(new Error('close did not finish')), 1000).unref())]);
    await deleting;
  } finally { console.warn = warn; }
  assert.deepEqual(shutdownStops, ['1']);
  assert.deepEqual(removed, []); // 記録は次の起動へ残す
});

test('停止を求めていない片付けの失敗は stop-failed にせず、前のペインを確かめられない起動は回数に数えずやり直す', async () => {
  const unconfirmed = () => Object.assign(new Error('unknown'), { residentPaneUnconfirmed: true });
  let lost = false; let failStop = true;
  const f = fixture({ alive: async () => lost ? { exited: true, paneLost: true } : true, stop: async () => { if (failStop) throw unconfirmed(); } });
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  const warn = console.warn; console.warn = () => {};
  try {
    lost = true;
    await f.runtime.tick();
    assert.equal(f.runtime.states()[0].reason, 'pane-unconfirmed');
    assert.equal(f.launches.length, 1);
    lost = false;
    let blocked = true;
    const launch = f.options.launch;
    const g = fixture({ launch: async request => { if (blocked) throw Object.assign(new Error('pending'), { reason: 'pane-unconfirmed' }); return launch(request); } });
    await g.runtime.reconcile({ agents: [agent()], error: '' });
    for (let i = 0; i < 4; i++) await g.runtime.tick();
    assert.equal(g.runtime.states()[0].reason, 'pane-unconfirmed');
    assert.equal(g.runtime.states()[0].failures, 0);
    blocked = false;
    await g.runtime.tick();
    assert.equal(g.runtime.states()[0].status, 'running');
  } finally { console.warn = warn; }
});

test('異常表示用のペインの作成が失敗しても、カードの起動の失敗の理由を保つ', async () => {
  for (const failure of [{ residentStopFailed: true }, { reason: 'pane-unconfirmed' }]) {
    const f = fixture({
      launch: async () => { throw Object.assign(new Error('missing'), { reason: 'cli-missing' }); },
      retainErrorPane: async () => { throw Object.assign(new Error('pane creation failed'), failure); },
    });
    const warn = console.warn; console.warn = () => {};
    try {
      await f.runtime.reconcile({ agents: [agent()], error: '' });
      for (let i = 0; i < 4; i++) await f.runtime.tick();
    } finally { console.warn = warn; }
    assert.equal(f.runtime.states()[0].reason, 'cli-missing');
  }
});

test('旧ペインの回収の知らせを受けたら、代わりの起動に失敗しても古い番号を残さず、停止できる', async t => {
  const warn = console.warn; console.warn = () => {}; t.after(() => { console.warn = warn; });
  let fail = false;
  const f = fixture({ launch: async request => {
    if (fail) { request.onPaneReleased('1', first); throw new Error('no pane'); }
    first = request.token; request.onPane('1');
    return { termId: '1', conversationId: UUID };
  }, alive: async () => ({ exited: true, reason: 'cli-exited' }) });
  let first;
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  fail = true;
  await f.runtime.tick();
  assert.equal(f.runtime.states()[0].termId, null);
  await f.runtime.stop('one');
  assert.equal(f.runtime.states()[0].status, 'stopped');
  assert.equal(f.stops.length, 0);
  await f.runtime.close();
});

test('照会できないサーバーの常駐は、理由を出して停止・再開を受け付けず、確かめられたら起動する', async t => {
  const warn = console.warn; console.warn = () => {}; t.after(() => { console.warn = warn; });
  let unreachable = true;
  const f = fixture({ restore: async () => { if (unreachable) throw Object.assign(new Error('x'), { reason: 'holder-unreachable' }); return null; } });
  f.stored.set('one', { id: 'one', engine: 'claude', conversationId: UUID, status: 'running', termId: '3', reason: '', failures: 0, error: '', stopped: false, stopCount: 0, definitionHash: '', cwd: '/tmp', ownerToken: OTHER_UUID });
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  await f.runtime.tick();
  assert.equal(f.runtime.states()[0].reason, 'holder-unreachable');
  assert.match(f.runtime.states()[0].error, /ほかのペインの作業を終えてから、アプリを起動し直してください。直らないときは、パソコンを再起動してください。$/);
  await assert.rejects(f.runtime.stop('one'));
  await assert.rejects(f.runtime.resume('one'));
  assert.equal(f.launches.length, 0);
  unreachable = false;
  await f.runtime.tick();
  assert.equal(f.launches.length, 1);
  await f.runtime.close();
});

test('停止を求めて確かめられていない間だけ、停止未確認とする', async t => {
  const warn = console.warn; console.warn = () => {}; t.after(() => { console.warn = warn; });
  let fail = true;
  const f = fixture({ stop: async () => { if (fail) throw new Error('cannot confirm'); } });
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  assert.equal(f.runtime.isStopUnconfirmed('one'), false);
  await f.runtime.stop('one').catch(() => {});
  assert.equal(f.runtime.isStopped('one'), true);
  assert.equal(f.runtime.isStopUnconfirmed('one'), true);
  fail = false;
  await f.runtime.tick();
  assert.equal(f.runtime.isStopUnconfirmed('one'), false);
  await f.runtime.close();
});

test('受け付けた定義の一覧は戻る前に渡し、読めない定義と断る定義では渡さない', async () => {
  const f = fixture();
  const accepted = [];
  const onAccept = agents => accepted.push(agents.map(item => item.id));
  const first = f.runtime.reconcile({ agents: [agent()], error: '' }, { onAccept });
  assert.deepEqual(accepted, [['one']]);
  await first;
  await f.runtime.reconcile({ agents: [], error: '読めません' }, { onAccept });
  await assert.rejects(f.runtime.reconcile({ agents: [agent(), agent()], error: '' }, { onAccept }), /invalid resident definitions/);
  assert.equal(accepted.length, 1);
  await f.runtime.close();
});

// A21: 定義を読めなかったあとの一覧で抜けた常駐は、どの段階にあっても終了の指示を出さずに手放す。
const unreadThenWithout = runtime => {
  runtime.observeDefinitions({ agents: [], error: '読めません' });
  return runtime.reconcile({ agents: [], error: '' }, { recovered: true });
};

test('定義を読めなかったあとに抜けた常駐: 起動の途中なら、起動したペインを終了せず手放す', async () => {
  const gate = gateOf();
  const forgotten = [];
  const f = fixture({ forget: id => { forgotten.push(id); return ['1']; }, launch: async () => { await gate.promise; return { termId: '1', conversationId: UUID }; } });
  const starting = f.runtime.reconcile({ agents: [agent()], error: '' });
  await new Promise(resolve => setImmediate(resolve));
  const recovering = unreadThenWithout(f.runtime);
  gate.open();
  await Promise.all([starting, recovering]);
  assert.equal(f.stops.length, 0);
  assert.deepEqual(forgotten, ['one']);
  assert.deepEqual(f.notifications.at(-1).demoted, ['1']);
  assert.equal(f.runtime.states().length, 0);
});

test('定義を読めなかったあとに抜けた常駐: 復元した停止待ちの終了は、指示の直前に見送る', async () => {
  const gate = gateOf();
  const stops = [];
  const token = '33333333-3333-4333-8333-333333333333';
  const stored = { version: 1, id: 'one', engine: 'claude', stopped: false, status: 'running', termId: '1', ownerToken: token, conversationId: UUID, failures: 0, error: '', definitionHash: 'x' };
  const f = fixture({
    files: { read: () => ({ ...stored }), save() {}, remove() {} },
    restore: async () => ({ termId: '1', token, stopPending: true }),
    stop: async (request, { beforeSignal } = {}) => { await gate.promise; if (beforeSignal && beforeSignal() !== true) return 'deferred'; stops.push(request); },
  });
  const restoring = f.runtime.reconcile({ agents: [agent()], error: '' });
  await new Promise(resolve => setImmediate(resolve));
  const recovering = unreadThenWithout(f.runtime);
  gate.open();
  await Promise.all([restoring, recovering]);
  assert.equal(stops.length, 0);
  assert.equal(f.runtime.states().length, 0);
});

test('定義を読めなかったあとに抜けた常駐: 復元待ちなら、復元も終了もせず手放す', async () => {
  const gate = gateOf();
  let restored = 0;
  const f = fixture({ files: { read: () => null, save() {}, remove() {} }, restore: async () => { restored++; await gate.promise; return null; } });
  const first = f.runtime.reconcile({ agents: [agent(), agent('two')], error: '' });
  await new Promise(resolve => setImmediate(resolve));
  const recovering = unreadThenWithout(f.runtime);
  gate.open();
  await Promise.all([first, recovering]);
  assert.equal(restored, 1);
  assert.equal(f.stops.length, 0);
  assert.equal(f.runtime.states().length, 0);
});

test('定義を読めなかったあとに抜けた常駐: 利用者が停止を求めていたら、停止を進める', async () => {
  const gate = gateOf();
  let waiting = false;
  const f = fixture({ alive: async () => { if (waiting) await gate.promise; return true; } });
  await f.runtime.reconcile({ agents: [agent()], error: '' });
  waiting = true;
  const busy = f.runtime.tick();
  await new Promise(resolve => setImmediate(resolve));
  const stopping = f.runtime.stop('one');
  const recovering = unreadThenWithout(f.runtime);
  gate.open();
  await Promise.all([busy, stopping, recovering]);
  assert.equal(f.stops.length, 1);
});
