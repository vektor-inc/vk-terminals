'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createAgentGenerationStore,
  mergeAgentGenerations,
  validateRestartAgentRequest,
  parseProcessTable,
  collectDescendantPids,
  stopSignalForElapsed,
  isSameProcessStart,
  quoteShellArgument,
  stopAgentChildren,
  STOP_GUARDED,
} = require('../utils/restartAgent');
const { validateClaudeSettingsPresetForEngine } = require('../utils/claudeSettingsPreset');

// cwd の実在確認（fs.promises.stat）は非同期のため、validateRestartAgentRequest の
// 検証対象ではない（main.js 側で await して別途確認する）。ここでは engine / model の
// 検証だけを注入する。
const validators = {
  isValidEngine: (value) => value === 'claude' || value === 'codex',
  isValidModelForEngine: (engine, value) => (
    (engine === 'claude' && value === 'sonnet') || (engine === 'codex' && value === 'gpt-5.6-sol')
  ),
  validateCodexLaunchOptions: (engine, value) => {
    if ((value.approvalPolicy !== undefined || value.sandboxMode !== undefined) && engine !== 'codex') {
      return { ok: false, error: 'Codex options require engine "codex"' };
    }
    if (value.approvalPolicy !== undefined && !['untrusted', 'on-failure', 'on-request', 'never'].includes(value.approvalPolicy)) {
      return { ok: false, error: 'invalid approvalPolicy' };
    }
    if (value.sandboxMode !== undefined && !['read-only', 'workspace-write'].includes(value.sandboxMode)) {
      return { ok: false, error: 'invalid sandboxMode' };
    }
    return { ok: true, approvalPolicy: value.approvalPolicy, sandboxMode: value.sandboxMode, codexPolicy: value.codexPolicy };
  },
  validateClaudeSettingsPresetForEngine,
};

test('世代番号: AI 起動ペインは 1、素のシェルは 0 で始まり、成功時だけ増やせる', () => {
  const store = createAgentGenerationStore();
  store.initialize('1', true);
  store.initialize('2', false);
  assert.equal(store.get('1'), 1);
  assert.equal(store.get('2'), 0);
  assert.equal(store.increment('1'), 2);
  assert.equal(store.get('1'), 2);
  store.delete('1');
  assert.equal(store.get('1'), 0);
});

test('状態マージ: renderer のキーと値を維持し、termId に対応する世代番号だけ追加する', () => {
  const states = {
    'pane-1': { termId: '1', status: 'running' },
    'pane-2': { termId: '2', status: 'idle', agentGeneration: 99 },
  };
  assert.deepEqual(mergeAgentGenerations(states, (termId) => Number(termId) + 10), {
    'pane-1': { termId: '1', status: 'running', agentGeneration: 11 },
    'pane-2': { termId: '2', status: 'idle', agentGeneration: 12 },
  });
  assert.equal(states['pane-1'].agentGeneration, undefined);
});

test('restart-agent 検証: 必須値を正規化し、engine 省略時は claude にする', () => {
  assert.deepEqual(validateRestartAgentRequest({ termId: 1, expectedGeneration: 0 }, validators), {
    ok: true,
    termId: '1',
    expectedGeneration: 0,
    cwd: undefined,
    engine: 'claude',
    model: undefined,
    claudeSettingsPreset: undefined,
    approvalPolicy: undefined,
    sandboxMode: undefined,
    codexPolicy: undefined,
  });
  assert.deepEqual(validateRestartAgentRequest({
    termId: '2', expectedGeneration: 3, cwd: '/valid dir', engine: 'codex', model: 'gpt-5.6-sol',
    approvalPolicy: 'never', sandboxMode: 'workspace-write',
  }, validators), {
    ok: true,
    termId: '2',
    expectedGeneration: 3,
    cwd: '/valid dir',
    engine: 'codex',
    model: 'gpt-5.6-sol',
    claudeSettingsPreset: undefined,
    approvalPolicy: 'never',
    sandboxMode: 'workspace-write',
    codexPolicy: undefined,
  });
});

test('restart-agent 検証: 不正値をペイン操作前に拒否する', () => {
  const cases = [
    [{ expectedGeneration: 0 }, 'termId required'],
    [{ termId: '1' }, 'expectedGeneration required'],
    [{ termId: '1', expectedGeneration: -1 }, 'expectedGeneration required'],
    [{ termId: '1', expectedGeneration: 1.5 }, 'expectedGeneration required'],
    [{ termId: '1', expectedGeneration: Number.MAX_SAFE_INTEGER + 1 }, 'expectedGeneration required'],
    [{ termId: '1', expectedGeneration: 0, engine: 'gemini' }, 'invalid engine'],
    [{ termId: '1', expectedGeneration: 0, approvalPolicy: 'never' }, 'Codex options require engine "codex"'],
    [{ termId: '1', expectedGeneration: 0, engine: 'codex', approvalPolicy: 'always' }, 'invalid approvalPolicy'],
    [{ termId: '1', expectedGeneration: 0, engine: 'codex', sandboxMode: 'danger-full-access' }, 'invalid sandboxMode'],
    [{ termId: '1', expectedGeneration: 0, model: 'opus; whoami' }, 'invalid model'],
    [{ termId: '1', expectedGeneration: 0, claudeSettingsPreset: '../x' }, 'invalid claudeSettingsPreset'],
    [{ termId: '1', expectedGeneration: 0, engine: 'codex', claudeSettingsPreset: 'vk-orchestrator-work-pane' }, 'claudeSettingsPreset requires engine "claude"'],
    [{ termId: '1', expectedGeneration: 0, cwd: '' }, 'invalid cwd'],
    [{ termId: '1', expectedGeneration: 0, cwd: '/tmp/a\rb' }, 'invalid cwd'],
    [{ termId: '1', expectedGeneration: 0, cwd: '/tmp/a\x15b' }, 'invalid cwd'],
    [{ termId: [1], expectedGeneration: 0 }, 'termId required'],
    [{ termId: {}, expectedGeneration: 0 }, 'termId required'],
  ];
  for (const [input, error] of cases) {
    assert.deepEqual(validateRestartAgentRequest(input, validators), { ok: false, error });
  }
});

test('restart-agent 検証: Claude 設定プリセットを再起動要求へ保持する', () => {
  const result = validateRestartAgentRequest({
    termId: '1',
    expectedGeneration: 2,
    engine: 'claude',
    claudeSettingsPreset: 'vk-orchestrator-work-pane',
  }, validators);
  assert.equal(result.ok, true);
  assert.equal(result.claudeSettingsPreset, 'vk-orchestrator-work-pane');
});

// 以下のテストで使う ps 出力は `pid ppid lstart` の3列。lstart は日時としては解釈されず、
// 同一プロセスかどうかを見分けるための不透明な識別子として使われるため、テストでは
// "T0" / "T1" のような単純なプレースホルダで代用する。
test('プロセス表: PTY シェル配下の全子孫だけを列挙する', () => {
  const { childrenByParent } = parseProcessTable(
    '  10     1  T0\n  20    10  T0\n  30    20  T0\n  40     1  T0\ninvalid\n'
  );
  assert.deepEqual(new Set(collectDescendantPids(10, childrenByParent)), new Set([20, 30]));
  assert.equal(collectDescendantPids(10, childrenByParent).includes(10), false);
  assert.equal(collectDescendantPids(10, childrenByParent).includes(40), false);
});

test('停止段階: 猶予内は SIGTERM、猶予後は SIGKILL', () => {
  assert.equal(stopSignalForElapsed(1499, 1500), 'SIGTERM');
  assert.equal(stopSignalForElapsed(1500, 1500), 'SIGKILL');
});

test('cwd のシェル引数化: 空白・シングルクォート・改行をコマンドとして解釈させない', () => {
  assert.equal(quoteShellArgument('/tmp/a b'), "'/tmp/a b'");
  assert.equal(quoteShellArgument("/tmp/a'b"), "'/tmp/a'\\''b'");
  assert.equal(quoteShellArgument('/tmp/a\nwhoami'), "'/tmp/a\nwhoami'");
});

test('子プロセス停止: SIGTERM 後に残る PID を SIGKILL へ上げ、消滅確認後に成功する', async () => {
  let clock = 0;
  let reads = 0;
  const signals = [];
  const processTables = [
    '10 1 T0\n20 10 T0\n30 20 T0\n',
    '10 1 T0\n20 10 T0\n30 20 T0\n',
    '10 1 T0\n20 10 T0\n30 20 T0\n',
    '10 1 T0\n',
  ];
  const stopped = await stopAgentChildren(10, {
    platform: 'darwin',
    now: () => clock,
    wait: async (ms) => { clock += ms; },
    listProcesses: async () => processTables[Math.min(reads++, processTables.length - 1)],
    killProcess: (pid, signal) => signals.push([pid, signal]),
  }, { termGraceMs: 100, timeoutMs: 300, pollIntervalMs: 50 });

  assert.equal(stopped, true);
  assert.equal(signals.some(([, signal]) => signal === 'SIGTERM'), true);
  assert.equal(signals.some(([, signal]) => signal === 'SIGKILL'), true);
  assert.equal(signals.some(([pid]) => pid === 10), false);
});

test('子プロセス停止: 全体タイムアウトでは false を返し、Windows は明示的に失敗する', async () => {
  let clock = 0;
  const stopped = await stopAgentChildren(10, {
    platform: 'linux',
    now: () => clock,
    wait: async (ms) => { clock += ms; },
    listProcesses: async () => '10 1 T0\n20 10 T0\n',
    killProcess: () => {},
  }, { termGraceMs: 10, timeoutMs: 20, pollIntervalMs: 10 });
  assert.equal(stopped, false);

  await assert.rejects(() => stopAgentChildren(10, {
    platform: 'win32',
    listProcesses: async () => '',
    killProcess: () => {},
  }), /not supported on Windows/);
});

test('子プロセス停止: shellPid が 0 / 非整数のときは fail-closed で throw する', async () => {
  const dependencies = {
    platform: 'darwin',
    listProcesses: async () => '10 1 T0\n',
    killProcess: () => {},
  };
  await assert.rejects(() => stopAgentChildren(0, dependencies), /invalid shell pid/);
  await assert.rejects(() => stopAgentChildren(1, dependencies), /invalid shell pid/);
  await assert.rejects(() => stopAgentChildren(1.5, dependencies), /invalid shell pid/);
  await assert.rejects(() => stopAgentChildren('not-a-pid', dependencies), /invalid shell pid/);
});

test('子プロセス停止: ps が空／書式違いの出力しか返さないときは true を返さない（fail-closed）', async () => {
  const emptyOutput = stopAgentChildren(10, {
    platform: 'darwin',
    listProcesses: async () => '',
    killProcess: () => {},
  });
  await assert.rejects(() => emptyOutput, /failed to read process table/);

  const malformedOutput = stopAgentChildren(10, {
    platform: 'darwin',
    // pid/ppid の書式（数字 2 つ）に一致しない行しかない状態を模す。
    listProcesses: async () => 'not-a-pid-line\nanother garbage line\n',
    killProcess: () => {},
  });
  await assert.rejects(() => malformedOutput, /failed to read process table/);
});

test('プロセス表: 循環する親子関係を与えても root（シェル自身）は子孫に含まれない', () => {
  // 20 の「子」として誤って root(10) が記録されている壊れたプロセス表を模す。
  const table = parseProcessTable('10 1 T0\n20 10 T0\n30 20 T0\n');
  table.childrenByParent.set(20, [...(table.childrenByParent.get(20) || []), 10]);
  const descendants = collectDescendantPids(10, table.childrenByParent);
  assert.equal(descendants.includes(10), false);
  assert.deepEqual(new Set(descendants), new Set([20, 30]));
});

// PID の同一性は「PID + 起動時刻（lstart）」で判定する（親 PID の一致や、決め打ちの
// reaper PID には頼らない）。以下2本は、その判定が「起動時刻が変わった＝別プロセス」
// と「起動時刻が同じ＝同一プロセス（親が変わっただけ）」を正しく区別できることを確認する。

// isSameProcessStart は Date.parse で比較するため（安藤の指摘・MEDIUM-A）、以下のテストは
// 単純な文字列プレースホルダ（旧 "T0"/"T1"）ではなく、LC_ALL=C の ps が返す実際の lstart
// 書式（例: "Wed Sep 10 18:20:00 2026"）に合わせた値を使う。プレースホルダのままだと
// 両方とも Date.parse に失敗して fail-closed（常に「同一」）になり、区別の検証にならない。
const LSTART_T0 = 'Wed Sep 10 18:20:00 2026';
// 以下のテストは許容幅を明示的に 5000ms で渡す（既定の DEFAULT_LSTART_TOLERANCE_MS とは
// 独立。安藤の指摘・LOW-2）。5分後の時刻はその 5000ms を明確に超える。
const LSTART_T1_FAR = 'Wed Sep 10 18:25:00 2026';
// 許容幅（5000ms）以内の、2秒だけ後ろにずれた時刻。Linux で lstart を計算し直した際の
// システム時刻補正の揺れを模す。
const LSTART_T0_DRIFTED = 'Wed Sep 10 18:20:02 2026';

test('子プロセス停止: PID 再利用（発見時と起動時刻が許容幅を超えて変わった PID）は kill 対象から外れる', async () => {
  let reads = 0;
  let clock = 0;
  const signals = [];
  // 1 回目: pid 20（起動時刻 LSTART_T0）は shell(10) の子として発見され、その場で SIGTERM が
  // 送られる。2 回目以降: pid 20 はまだ存在するが起動時刻が5分後（許容幅を大きく超える）に
  // 変わっている（= 元のプロセスは終了し、OS が同じ PID を無関係な別プロセスへ再利用した）。
  // 親 PID は変わっていなくても、起動時刻が許容幅を超えて一致しない以上、以後は追跡対象から
  // 外れなければならない。
  const processTables = [
    `10 1 ${LSTART_T0}\n20 10 ${LSTART_T0}\n`,
    `10 1 ${LSTART_T0}\n20 10 ${LSTART_T1_FAR}\n`,
    `10 1 ${LSTART_T0}\n20 10 ${LSTART_T1_FAR}\n`,
  ];
  const stopped = await stopAgentChildren(10, {
    platform: 'darwin',
    now: () => clock,
    wait: async (ms) => { clock += ms; },
    listProcesses: async () => processTables[Math.min(reads++, processTables.length - 1)],
    killProcess: (pid, signal) => signals.push([pid, signal]),
  }, { termGraceMs: 50, timeoutMs: 300, pollIntervalMs: 100 });

  assert.equal(stopped, true);
  const signalsToPid20 = signals.filter(([pid]) => pid === 20);
  assert.equal(signalsToPid20.length, 1);
  assert.equal(signalsToPid20[0][1], 'SIGTERM');
});

test('子プロセス停止: 起動時刻が同じまま孤児化（親だけ変化）した場合は、reaper の PID が 1 でなくても追跡を続ける', async () => {
  let reads = 0;
  let clock = 0;
  const signals = [];
  // pid 20（起動時刻 LSTART_T0）は shell(10) の子として発見された後、親を失って
  // reaper（Linux の `systemd --user` セッション等を想定した pid 900。あえて 1 以外にする）
  // に引き取られる。起動時刻は LSTART_T0 のまま変わらないため、親 PID が 1 でなくても
  // 同一プロセスとして追跡・停止を継続し、最終的に消滅を確認できなければならない。
  const processTables = [
    `10 1 ${LSTART_T0}\n20 10 ${LSTART_T0}\n`,
    `10 1 ${LSTART_T0}\n20 900 ${LSTART_T0}\n900 1 ${LSTART_T0}\n`,
    `10 1 ${LSTART_T0}\n20 900 ${LSTART_T0}\n900 1 ${LSTART_T0}\n`,
    `10 1 ${LSTART_T0}\n900 1 ${LSTART_T0}\n`,
  ];
  const stopped = await stopAgentChildren(10, {
    platform: 'darwin',
    now: () => clock,
    wait: async (ms) => { clock += ms; },
    listProcesses: async () => processTables[Math.min(reads++, processTables.length - 1)],
    killProcess: (pid, signal) => signals.push([pid, signal]),
  }, { termGraceMs: 100, timeoutMs: 300, pollIntervalMs: 50 });

  assert.equal(stopped, true);
  const signalsToPid20 = signals.filter(([pid]) => pid === 20);
  // 親が 900（reaper）に変わった後も SIGTERM・SIGKILL が送られ続けていること
  // （= 親 PID の変化だけで追跡から外れていないこと）を確認する。
  assert.equal(signalsToPid20.length >= 2, true);
  assert.equal(signalsToPid20.some(([, signal]) => signal === 'SIGKILL'), true);
  // reaper 自身（900）は shell の子孫ではないため、kill 対象にならない。
  assert.equal(signals.some(([pid]) => pid === 900), false);
});

// ─── lstart 比較の許容幅（issue #392 の追加対応・安藤の指摘・MEDIUM-A）─────────────
// Linux の procps は lstart を呼び出しのたびに /proc/stat の btime から計算し直すため、
// システム時刻の補正が起きると起動時刻の文字列がわずかにずれることがある。
// isSameProcessStart は厳密一致ではなく、この許容幅以内かどうかで比較する。

test('isSameProcessStart: 差が許容幅以内なら同一プロセスとみなす（NTP 補正等での揺れを吸収）', () => {
  assert.equal(isSameProcessStart(LSTART_T0, LSTART_T0_DRIFTED, 5000), true);
});

test('isSameProcessStart: 差が許容幅を超えたら別プロセスとみなす', () => {
  assert.equal(isSameProcessStart(LSTART_T0, LSTART_T1_FAR, 5000), false);
});

test('isSameProcessStart: どちらか一方でもパースできない場合は fail-closed（同一の可能性を否定しない）', () => {
  assert.equal(isSameProcessStart('not a date', LSTART_T0, 5000), true);
  assert.equal(isSameProcessStart(LSTART_T0, 'not a date', 5000), true);
  assert.equal(isSameProcessStart('garbage-a', 'garbage-b', 5000), true);
});

test('isSameProcessStart: パース失敗の警告は（何回パース失敗しても）1回だけ出す（安藤の指摘・LOW-3）', () => {
  // ps の書式が想定外になると fail-closed（常に「同一」）へ倒れ、起動時刻による同一性
  // 判定が実質的に無効化される。ログが一切出ないと気づけないため console.warn するが、
  // ポーリングのたびに呼ばれうる関数のため、ログが溢れないよう最初の1回だけに絞る。
  //
  // 「最初の1回だけ」の判定はモジュール読み込み単位（require キャッシュ）で状態を持つため、
  // 他のテストが先に isSameProcessStart のパース失敗を経験しているとここでの呼び出しが
  // 2回目以降になってしまい、実行順に依存した壊れやすいテストになる。それを避けるため、
  // require キャッシュを一度破棄して、このテスト専用のまっさらなモジュールインスタンスを
  // 読み込み直す。
  const modulePath = require.resolve('../utils/restartAgent');
  delete require.cache[modulePath];
  const fresh = require(modulePath);
  // 以後の require（他のテストファイルを含む）に影響しないよう、使い終わったら
  // キャッシュを元の状態（このファイル冒頭の require で入った状態）へ戻しておく。
  delete require.cache[modulePath];
  require(modulePath);

  const originalWarn = console.warn;
  const warnCalls = [];
  console.warn = (...args) => { warnCalls.push(args); };
  try {
    assert.equal(fresh.isSameProcessStart('not a date', LSTART_T0, 5000), true);
    assert.equal(fresh.isSameProcessStart(LSTART_T0, 'not a date', 5000), true);
    assert.equal(fresh.isSameProcessStart('garbage-a', 'garbage-b', 5000), true);
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(warnCalls.length, 1);
});

test('子プロセス停止: 起動時刻の差が許容幅内（クロックのわずかな揺れ）なら追跡を続け、消滅確認後に成功する', async () => {
  let reads = 0;
  let clock = 0;
  const signals = [];
  // 2 回目の読み取りで pid 20 の起動時刻が2秒だけ後ろにずれる（許容幅 5000ms 以内）。
  // 厳密な文字列一致だとここで別プロセス扱いされ「停止済み」と誤認してしまう。
  const processTables = [
    `10 1 ${LSTART_T0}\n20 10 ${LSTART_T0}\n`,
    `10 1 ${LSTART_T0}\n20 10 ${LSTART_T0_DRIFTED}\n`,
    `10 1 ${LSTART_T0}\n`,
  ];
  const stopped = await stopAgentChildren(10, {
    platform: 'darwin',
    now: () => clock,
    wait: async (ms) => { clock += ms; },
    listProcesses: async () => processTables[Math.min(reads++, processTables.length - 1)],
    killProcess: (pid, signal) => signals.push([pid, signal]),
  }, { termGraceMs: 100, timeoutMs: 300, pollIntervalMs: 50 });

  assert.equal(stopped, true);
  const signalsToPid20 = signals.filter(([pid]) => pid === 20);
  // 許容幅内のずれで誤って追跡から外れていれば signal は1度も送られない。
  // ここでは実際に SIGTERM が送られ、その後 pid 20 が消えたことで停止成功している。
  assert.equal(signalsToPid20.length >= 1, true);
});

test('子プロセス停止: 起動時刻がパースできない値でも追跡対象から外さず（fail-closed）、消滅確認後に成功する', async () => {
  let reads = 0;
  let clock = 0;
  const signals = [];
  // ps の出力形式が想定と異なる等で lstart がパースできない値になった場合でも、
  // 「別プロセス」と誤認して追跡から外さない（安全側の既定）。
  const processTables = [
    '10 1 unparsable-value\n20 10 unparsable-value\n',
    '10 1 unparsable-value\n20 10 still-unparsable\n',
    '10 1 unparsable-value\n',
  ];
  const stopped = await stopAgentChildren(10, {
    platform: 'darwin',
    now: () => clock,
    wait: async (ms) => { clock += ms; },
    listProcesses: async () => processTables[Math.min(reads++, processTables.length - 1)],
    killProcess: (pid, signal) => signals.push([pid, signal]),
  }, { termGraceMs: 100, timeoutMs: 300, pollIntervalMs: 50 });

  assert.equal(stopped, true);
  const signalsToPid20 = signals.filter(([pid]) => pid === 20);
  assert.equal(signalsToPid20.length >= 1, true);
});

test('直列化: 同一 termId への3件以上の並行要求は先行処理の完了を待ち、後発が先発の起動を止めない', async () => {
  // main.js の /api/restart-agent ハンドラと同じ形（呼び出し側スコープに直接書いた while
  // ループ）を再現する。while ループを別の async 関数へ切り出すと、ループを抜けてから
  // 呼び出し元へ制御が戻るまでに 1 microtask 分の隙間ができ、3件以上が同じ先行処理を
  // 待っている場合にその隙間で複数の待機者が同時に「Map が空」と誤認して並走できてしまう
  // （切り出し版では 20/20 試行で再現することを別途確認済み）。このテストはインライン版が
  // その隙間を作らないことを検証する。
  const operations = new Map();
  const timeline = [];

  async function simulateRequest(id) {
    let previousOperation;
    while ((previousOperation = operations.get('term-1'))) {
      try { await previousOperation; } catch (_error) {}
    }
    // while を抜けてから Map への登録までは await を挟まない（本番コードと同じ不可分区間）。
    if (timeline.some((entry) => entry.active)) {
      throw new Error(`${id} started while another request for the same termId was still active`);
    }
    const entry = { id, active: true };
    timeline.push(entry);
    const operation = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return id;
    })();
    operations.set('term-1', operation);
    try {
      await operation;
    } finally {
      entry.active = false;
      if (operations.get('term-1') === operation) operations.delete('term-1');
    }
  }

  // 実際の HTTP サーバでは、別々の接続の readJsonBody コールバックが別々の I/O イベントとして
  // 起動される（Node は各コールバックの後にマイクロタスクを掃き出してから次の I/O を処理する）。
  // Promise.all で3件を同一の同期区間から起動すると、この分離が再現できないため、
  // setImmediate で開始タイミングを分ける。
  function scheduleRequest(id) {
    return new Promise((resolve, reject) => {
      setImmediate(() => {
        simulateRequest(id).then(resolve, reject);
      });
    });
  }

  await Promise.all([scheduleRequest('a'), scheduleRequest('b'), scheduleRequest('c')]);
  assert.deepEqual(timeline.map((entry) => entry.id), ['a', 'b', 'c']);
});

// main.js の /api/restart-agent ハンドラが持つ、待ち行列全体のタイムアウト（504）を
// そのままの形で再現する。直列化ロジック本体と同じく main.js から export されていないため
// 再現実装での検証になるが、待ち行列に積まれたまま無期限に待たせないことを確認する。
async function waitForPreviousOperationWithTimeout(operations, termId, queueTimeoutMs) {
  const queueDeadline = Date.now() + queueTimeoutMs;
  let previousOperation;
  while ((previousOperation = operations.get(termId))) {
    const remainingMs = queueDeadline - Date.now();
    if (remainingMs <= 0) {
      return { timedOut: true };
    }
    await Promise.race([
      previousOperation.catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, remainingMs)),
    ]);
  }
  return { timedOut: false };
}

test('直列化のキュー待ちタイムアウト: 上限を超えたら打ち切り、世代を進めない結果を返す', async () => {
  const operations = new Map();
  // タイムアウトの上限より確実に長く先行処理を保留させておく。
  let releasePrevious;
  const previousOperation = new Promise((resolve) => { releasePrevious = resolve; });
  operations.set('term-1', previousOperation);

  const result = await waitForPreviousOperationWithTimeout(operations, 'term-1', 30);
  assert.equal(result.timedOut, true);

  // 後片付け: 保留していた先行処理を解放する。
  releasePrevious();
  await previousOperation;
});

test('直列化のキュー待ちタイムアウト: 上限内に先行処理が終われば打ち切らずに進む', async () => {
  const operations = new Map();
  let releasePrevious;
  const previousOperation = new Promise((resolve) => { releasePrevious = resolve; });
  operations.set('term-1', previousOperation);
  // 本番の finally 相当: 先行処理が完了したら Map から自分の分を消す。
  previousOperation.then(() => {
    if (operations.get('term-1') === previousOperation) operations.delete('term-1');
  });
  setTimeout(() => releasePrevious(), 5);

  const result = await waitForPreviousOperationWithTimeout(operations, 'term-1', 1000);
  assert.equal(result.timedOut, false);
});

test('子プロセス停止: beforeFirstSignal は最初のシグナルの前に1回だけ呼ばれ、偽なら何も送らず STOP_GUARDED を返す（成功・失敗とは区別できる）', async () => {
  for (const allow of [false, true]) {
    let clock = 0;
    let reads = 0;
    const events = [];
    const tables = ['10 1 T0\n20 10 T0\n', '10 1 T0\n20 10 T0\n', '10 1 T0\n'];
    const result = await stopAgentChildren(10, {
      platform: 'darwin', now: () => clock, wait: async (ms) => { clock += ms; },
      listProcesses: async () => tables[Math.min(reads++, tables.length - 1)],
      killProcess: (pid, signal) => events.push(['signal', pid, signal]),
      beforeFirstSignal: () => { events.push(['guard']); return allow; },
    }, { termGraceMs: 100, timeoutMs: 300, pollIntervalMs: 50 });
    if (!allow) {
      assert.equal(result, STOP_GUARDED);
      assert.notEqual(result, true);
      assert.notEqual(result, false);
      assert.deepEqual(events, [['guard']]); // シグナルは1つも送られない
    } else {
      assert.equal(result, true);
      assert.deepEqual(events[0], ['guard']); // 最初のシグナルより前
      assert.equal(events.filter(event => event[0] === 'guard').length, 1); // 1回だけ（2回目以降のポーリングでは呼ばない）
      assert.ok(events.some(event => event[0] === 'signal'));
    }
  }
});

test('子プロセス停止: 終了の対象が居ないときは beforeFirstSignal を呼ばない。渡さない呼び出しの挙動は変わらない', async () => {
  let called = 0;
  const stopped = await stopAgentChildren(10, {
    platform: 'darwin', listProcesses: async () => '10 1 T0\n', killProcess: () => {},
    beforeFirstSignal: () => { called++; return false; },
  });
  assert.equal(stopped, true);
  assert.equal(called, 0);
});
