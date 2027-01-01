'use strict';

// POST /api/restart-agent の会話の再開（resumeConversationId。issue #713）の入力検証と起動コマンドの組み立て。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { validateRestartAgentRequest } = require('../utils/restartAgent');
const { validateClaudeSettingsPresetForEngine } = require('../utils/claudeSettingsPreset');
const {
  isValidConversationId,
  buildClaudeLaunchCommand,
  buildCodexLaunchCommand,
  buildEngineAwareLaunchCommand,
  validateCodexLaunchOptions,
  isValidModelForEngine,
  isValidEngine,
} = require('../renderer/claudeModel');
const { describeRestartAgentResumeCapability } = require('../utils/resumeConversation');

const ID = '0429d088-232a-4a61-8254-d12fb9a8f526';
const CODEX_ID = '01a22ac6-a5f0-7c53-b95e-eb8aa8b3fb6b';

const validators = {
  isValidEngine,
  isValidModelForEngine,
  validateCodexLaunchOptions,
  validateClaudeSettingsPresetForEngine,
  isValidConversationId,
};
const base = { termId: '1', expectedGeneration: 1 };

test('会話 ID は小文字の UUID 形式だけを受け付ける', () => {
  assert.equal(isValidConversationId(ID), true);
  assert.equal(isValidConversationId(CODEX_ID), true);
  for (const bad of [
    '', 'abc', ID.toUpperCase(), `${ID} `, ` ${ID}`, `${ID}\n`, `${ID};id`, `$(id)${ID}`, `--help`,
    `${ID}'`, `${ID}\u0000`, ID.slice(1), `${ID}0`, '../../etc/passwd', 123, null, {}, [ID],
  ]) {
    assert.equal(isValidConversationId(bad), false, JSON.stringify(bad));
  }
});

test('resumeConversationId を指定してモデルを省くと 400 相当のエラーになる', () => {
  assert.deepEqual(
    validateRestartAgentRequest({ ...base, resumeConversationId: ID }, validators),
    { ok: false, error: 'model required when resumeConversationId is specified' },
  );
});

test('不正な resumeConversationId は invalid resumeConversationId になる', () => {
  for (const bad of ['x', `${ID};id`, 5, null, '']) {
    assert.deepEqual(
      validateRestartAgentRequest({ ...base, model: 'sonnet', resumeConversationId: bad }, validators),
      { ok: false, error: 'invalid resumeConversationId' },
    );
  }
});

test('会話 ID とモデルが揃うと検証結果へ会話 ID が載る', () => {
  const result = validateRestartAgentRequest({ ...base, engine: 'codex', model: 'gpt-5.6-sol', resumeConversationId: CODEX_ID }, validators);
  assert.equal(result.ok, true);
  assert.equal(result.resumeConversationId, CODEX_ID);
  assert.equal(result.model, 'gpt-5.6-sol');
});

test('会話 ID を指定しない要求の検証結果は従来から変わらない（会話 ID は undefined）', () => {
  const result = validateRestartAgentRequest({ ...base, model: 'sonnet' }, validators);
  assert.equal(result.ok, true);
  assert.equal(result.resumeConversationId, undefined);
  assert.equal(result.model, 'sonnet');
});

test('Claude Code の再開コマンドは --resume と --model を引数として渡す', () => {
  assert.equal(
    buildClaudeLaunchCommand('sonnet', { resumeConversationId: ID }),
    `claude --resume '${ID}' --model 'sonnet'`,
  );
});

test('Claude Code の再開でも設定プリセットの引数を従来どおり付ける', () => {
  const command = buildClaudeLaunchCommand('sonnet', {
    resumeConversationId: ID,
    claudeSettingsPreset: 'x',
    claudeSettingsPath: '/tmp/s.json',
    buildClaudeSettingsArgument: () => "--settings '/tmp/s.json'",
  });
  assert.equal(command, `claude --resume '${ID}' --model 'sonnet' --settings '/tmp/s.json'`);
});

test('Codex の再開コマンドは codex resume <ID> の後ろへ既存オプションを並べる', () => {
  assert.equal(
    buildCodexLaunchCommand('gpt-5.6-sol', { resumeConversationId: CODEX_ID, approvalPolicy: 'never', sandboxMode: 'workspace-write' }),
    `codex --no-daemon resume '${CODEX_ID}' --model 'gpt-5.6-sol' --ask-for-approval 'never' --sandbox 'workspace-write'`,
  );
});

test('Codex のタスク用ポリシー付き再開は専用 CODEX_HOME を向けたまま resume する', () => {
  const home = '/Users/x/.vk-terminals/codex-task-policy/orchestrated-task/0123456789abcdef01234567';
  const command = buildCodexLaunchCommand('gpt-5.6-sol', {
    resumeConversationId: CODEX_ID,
    codexPolicy: { preset: 'orchestrated-task' },
    codexPolicyHome: home,
    codexPolicyTmpdir: '/tmp/vk-task',
  });
  assert.ok(command.startsWith(`TMPDIR='/tmp/vk-task' CODEX_HOME='${home}' codex --no-daemon resume '${CODEX_ID}' --model 'gpt-5.6-sol'`), command);
  assert.match(command, /--sandbox 'workspace-write'$/);
});

test('ビルダーは不正な会話 ID・モデル無しの再開を、新規起動へ倒さず例外で止める', () => {
  for (const build of [buildClaudeLaunchCommand, buildCodexLaunchCommand]) {
    assert.throws(() => build('sonnet', { resumeConversationId: `${ID};id` }), /Invalid resume conversation id/);
    assert.throws(() => build(undefined, { resumeConversationId: ID }), /Resume requires a valid model/);
    assert.throws(() => build("bad model'", { resumeConversationId: ID }), /Resume requires a valid model/);
  }
});

test('buildEngineAwareLaunchCommand は再開の指定をエンジンごとのビルダーへ渡す', () => {
  assert.equal(buildEngineAwareLaunchCommand('claude', 'sonnet', { resumeConversationId: ID }).command, `claude --resume '${ID}' --model 'sonnet'`);
  assert.match(buildEngineAwareLaunchCommand('codex', 'gpt-5.6-sol', { resumeConversationId: CODEX_ID }).command, /^codex --no-daemon resume '/);
});

test('会話 ID を指定しない起動コマンドは従来と同じ', () => {
  assert.equal(buildClaudeLaunchCommand('sonnet', {}), "claude --model 'sonnet'");
  assert.equal(buildClaudeLaunchCommand(undefined, {}), 'claude');
  assert.equal(buildCodexLaunchCommand(undefined, {}), 'codex --no-daemon');
  assert.equal(
    buildCodexLaunchCommand('gpt-5.6-sol', { approvalPolicy: 'never' }),
    "codex --no-daemon --model 'gpt-5.6-sol' --ask-for-approval 'never'",
  );
});

test('能力応答の restartAgentResume は対応エンジン・モデル必須・フィールド名を示す', () => {
  assert.deepEqual(describeRestartAgentResumeCapability(), {
    available: true,
    requestField: 'resumeConversationId',
    engines: ['claude', 'codex'],
    modelRequired: true,
    idFormat: 'uuid',
  });
});

test('main.js は能力応答の両方の分岐へ restartAgentResume を載せ、再開の事前確認を停止前に行う', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.equal(source.split('restartAgentResume: resumeConversation.describeRestartAgentResumeCapability()').length - 1, 2);
  // 会話の所在確認は、AI を止める restartAgentInTerminal の呼び出しより前にある。
  assert.ok(source.indexOf('await locateResumeConversation(request)') < source.indexOf('operation = restartAgentInTerminal('));
  // 再開に失敗したときの新規起動へのフォールバックを作らない。
  assert.doesNotMatch(source, /--resume[^\n]*\|\|\s*claude/);
});

test('会話ファイルの複製は AI の停止の後・世代を進める前に行い、失敗したら 500 で起動も世代更新もしない', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const start = source.indexOf('async function restartAgentInTerminal(');
  const body = source.slice(start, source.indexOf('// ─── HTTP API', start));
  const stopAt = body.indexOf('await stopAgentChildren(');
  const afterStopAt = body.indexOf('lifecycleLaunch.afterStop()');
  const beforeWriteAt = body.indexOf('lifecycleLaunch.beforeWrite()');
  assert.ok(stopAt !== -1 && stopAt < afterStopAt && afterStopAt < beforeWriteAt);
  // 失敗時は起動コマンドを書く前に戻る。
  assert.match(body, /let handedOver = lifecycleLaunch\.afterStop\(\);[\s\S]*?if \(!handedOver\) return RESTART_HANDOVER_FAILED;/);
  // 複製は停止前の同期区間では行わない（複製の呼び出しは afterStop の中だけ）。
  assert.equal(source.split('copyRolloutIntoPolicyHome(').length - 1, 1);
  assert.ok(source.indexOf('copyRolloutIntoPolicyHome(') > source.indexOf('afterStop() {'));
  // 受け側: 500 を返して世代の更新・専用フォルダの採用（launchHomeInUse）より前に終わる。
  const receiver = source.slice(source.indexOf('const stopped = await operation;'));
  const failAt = receiver.indexOf('if (stopped === RESTART_HANDOVER_FAILED)');
  const inUseAt = receiver.indexOf('launchHomeInUse = true;');
  assert.ok(failAt !== -1 && failAt < inUseAt);
  assert.match(receiver.slice(failAt, inUseAt), /res\.writeHead\(500[\s\S]*conversation could not be handed over[\s\S]*return;/);
});

// 直列化用 Map に入れる Promise は、ハンドラーの完了（finally）で解決するものでなければならない。
// 停止処理の Promise（operation）を入れると、早期終了待ちの間に来た後発の待機ループが
// 解決済み Promise との Promise.race をマイクロタスクだけで回り続け、イベントループが止まる。
test('直列化: 先発の早期終了待ち中に来た後発はイベントループを止めず、先発の完了後に進む', async () => {
  const operations = new Map();
  const log = [];

  async function handler(id, earlyExitMs) {
    // main.js のハンドラーと同じ形の待機ループ（Promise.race に実タイマーを含む）。
    const deadline = Date.now() + 2000;
    let previous;
    while ((previous = operations.get('t'))) {
      const remaining = deadline - Date.now();
      assert.ok(remaining > 0, `${id} timed out`);
      let timerId;
      try {
        await Promise.race([
          previous.catch(() => {}),
          new Promise((resolve) => { timerId = setTimeout(resolve, remaining); }),
        ]);
      } finally {
        clearTimeout(timerId);
      }
    }
    const operation = Promise.resolve('stopped'); // 停止・起動書き込みは即解決する
    let releaseSlot;
    const slot = new Promise((resolve) => { releaseSlot = resolve; });
    operations.set('t', slot);
    try {
      await operation;
      log.push(`${id}:start`);
      await new Promise((resolve) => setTimeout(resolve, earlyExitMs)); // waitForEarlyExit 相当
      log.push(`${id}:end`);
    } finally {
      if (operations.get('t') === slot) operations.delete('t');
      releaseSlot();
    }
  }

  let ticks = 0;
  const ticker = setInterval(() => { ticks += 1; }, 5);
  const first = handler('a', 100);
  await new Promise((resolve) => setImmediate(resolve));
  const second = handler('b', 0);
  await Promise.all([first, second]);
  clearInterval(ticker);

  assert.deepEqual(log, ['a:start', 'a:end', 'b:start', 'b:end']);
  // 待機中もタイマーが動いている（マイクロタスクで空回りしていない）。
  assert.ok(ticks >= 5, `timer ticks: ${ticks}`);
});

test('main.js は直列化用 Map へハンドラー完了で解決する slot を入れ、finally で解放する', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(source, /restartAgentOperations\.set\(termId, slot\);/);
  assert.match(source, /const \{ slot, release: releaseSlot \} = claimPaneRestartSlot\(request\.termId\)/);
  assert.doesNotMatch(source, /restartAgentOperations\.set\(request\.termId, operation\)/);
  assert.match(source, /restartAgentOperations\.get\(request\.termId\) === slot\) \{\s*restartAgentOperations\.delete\(request\.termId\);\s*\}\s*releaseSlot\(\);/);
});
