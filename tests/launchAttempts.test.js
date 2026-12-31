// 起動試行（attemptId）の帳簿と受領判定（utils/launchAttempts.js。issue #657）の検証。
// 仕様は docs/specification-launch-attempts.md を正とする。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const la = require('../utils/launchAttempts');
const { scheduleLaunchCommand } = require('../utils/delayedLaunch');

const PROMPT = 'Codex への初期指示\n"double" \'single\' $HOME `bt` !! \ttab \\backslash';

function tmpBase(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-launch-attempts-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return path.join(root, 'launch-attempts');
}

function validCwd(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-launch-attempts-cwd-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const deps = {
  validateCodexLaunchOptions: (_engine, options) => {
    if (options.codexPolicy !== undefined && (typeof options.codexPolicy !== 'object' || options.codexPolicy.preset !== 'orchestrated-task')) {
      return { ok: false, error: 'invalid codexPolicy preset' };
    }
    return { ok: true, codexPolicy: options.codexPolicy, approvalPolicy: options.approvalPolicy, sandboxMode: options.sandboxMode };
  },
  isValidModelForEngine: (_engine, model) => typeof model === 'string' && /^[a-z0-9.-]+$/.test(model),
  isDirectory: (dir) => { try { return fs.statSync(dir).isDirectory(); } catch (_) { return false; } },
};

function makeRequest(t, overrides = {}) {
  const body = { attemptId: crypto.randomUUID(), agent: 'codex', cwd: validCwd(t), prompt: PROMPT, codexPolicy: { preset: 'orchestrated-task' }, ...overrides };
  const result = la.validateLaunchAttemptRequest(body, deps);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.request;
}

function clock(start = 1_700_000_000_000) {
  let current = start;
  return { now: () => current, advance: (ms) => { current += ms; } };
}

// 偽の専用 CODEX_HOME に rollout を書く。
function writeRollout(home, lines, { name = 'rollout-a.jsonl', trailingNewline = true } = {}) {
  const dir = path.join(home, 'sessions', '2026', '11', '24');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + (trailingNewline ? '\n' : ''));
}
const meta = (id = 'session-1') => ({ type: 'session_meta', payload: { id, cwd: '/x', cli_version: '0.171.0' } });
const newUserItem = (text) => ({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text }] } } });
const responseUser = (text) => ({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
const oldUserMessage = (text) => ({ type: 'event_msg', payload: { type: 'user_message', message: text } });

// 受け付け → ペイン作成 → 書く直前の意図 → 書いた、までを進める。
function launch(ledger, request, { termId = '7', codexHome } = {}) {
  assert.equal(ledger.accept(request).status, 'accepted');
  const claim = ledger.claimPane(request.attemptId);
  ledger.bindPane(claim, { termId, paneGeneration: 1, codexHome });
  assert.equal(ledger.noteLaunchIntent(claim), true);
  ledger.markLaunchWritten(claim);
  return claim;
}
const alive = () => 'alive';

test('要求の検証: 未知の項目・不正な attemptId・未対応のエージェント・codexPolicy 無しを固定コードで拒否する', (t) => {
  const cwd = validCwd(t);
  const base = { attemptId: crypto.randomUUID(), agent: 'codex', cwd, prompt: 'x', codexPolicy: { preset: 'orchestrated-task' } };
  const codeOf = (body) => la.validateLaunchAttemptRequest(body, deps).error?.code;
  assert.equal(codeOf({ ...base, noClaude: false }), 'UNKNOWN_FIELD');
  assert.equal(codeOf({ ...base, engine: 'codex' }), 'UNKNOWN_FIELD');
  assert.equal(codeOf({ ...base, attemptId: 'not-a-uuid' }), 'INVALID_ATTEMPT_ID');
  assert.equal(codeOf({ ...base, attemptId: base.attemptId.toUpperCase() }), 'INVALID_ATTEMPT_ID');
  assert.equal(codeOf({ ...base, agent: 'claude' }), 'UNSUPPORTED_AGENT');
  assert.equal(codeOf({ ...base, cwd: 'relative/dir' }), 'INVALID_CWD');
  assert.equal(codeOf({ ...base, cwd: path.join(cwd, 'missing') }), 'INVALID_CWD');
  assert.equal(codeOf({ ...base, prompt: '  \n ' }), 'INVALID_PROMPT');
  assert.equal(codeOf({ ...base, prompt: 'a\0b' }), 'INVALID_PROMPT');
  assert.equal(codeOf({ ...base, prompt: 'あ'.repeat(Math.floor(la.MAX_PROMPT_BYTES / 3) + 1) }), 'PROMPT_TOO_LARGE');
  assert.equal(codeOf({ ...base, codexPolicy: undefined }), 'CODEX_POLICY_REQUIRED');
  assert.equal(codeOf({ ...base, codexPolicy: { preset: 'full-access' } }), 'INVALID_LAUNCH_OPTIONS');
  assert.equal(codeOf({ ...base, model: 'bad model' }), 'INVALID_LAUNCH_OPTIONS');
  assert.equal(codeOf({ ...base, stashed: 'yes' }), 'INVALID_LAUNCH_OPTIONS');
  assert.equal(codeOf([]), 'INVALID_JSON');
  // 拒否の retry は、送り直しても通らない not-useful。
  assert.equal(la.validateLaunchAttemptRequest({ ...base, extra: 1 }, deps).error.retry, 'not-useful');
  // 上限ちょうど（UTF-8 で 64KiB）は受け付ける。
  assert.equal(la.validateLaunchAttemptRequest({ ...base, prompt: 'a'.repeat(la.MAX_PROMPT_BYTES) }, deps).ok, true);
});

test('要約値: 改行を LF にそろえ前後の空白を除いた本文の UTF-8 SHA-256 で、本文を含まない', (t) => {
  const request = makeRequest(t, { prompt: `\r\n  ${PROMPT}\r\n\n` });
  const expected = `sha256:${crypto.createHash('sha256').update(Buffer.from(PROMPT, 'utf8')).digest('hex')}`;
  assert.equal(request.prompt, PROMPT);
  assert.equal(request.promptDigest, expected);
  assert.equal(la.computePromptDigest(PROMPT), expected);
  assert.equal(la.normalizePrompt('a\r\nb\rc'), 'a\nb\nc');
});

test('起動引数の断片: `--` の後ろで本文ファイルを読み、引用符や制御文字を含むパスは使わない', () => {
  assert.equal(la.buildPromptArgument('/home/u/.vk-terminals/launch-attempts/x/prompt.txt'), `-- "$(cat '/home/u/.vk-terminals/launch-attempts/x/prompt.txt')"`);
  assert.throws(() => la.buildPromptArgument("/home/o'neil/prompt.txt"));
  assert.throws(() => la.buildPromptArgument('/home/u/a\nb'));
  assert.throws(() => la.buildPromptArgument('relative/prompt.txt'));
  assert.equal(la.isSupportedLaunchShell('/bin/zsh', 'darwin'), true);
  assert.equal(la.isSupportedLaunchShell('/bin/bash', 'linux'), true);
  assert.equal(la.isSupportedLaunchShell('/bin/sh', 'linux'), true);
  assert.equal(la.isSupportedLaunchShell('/usr/bin/fish', 'linux'), false);
  assert.equal(la.isSupportedLaunchShell('C:\\Windows\\System32\\cmd.exe', 'win32'), false);
});

test('rollout の新しい形式（item_completed / response_item）と古い形式（user_message）で受領を判定する', () => {
  const digest = la.computePromptDigest(PROMPT);
  const text = (lines, tail = '\n') => lines.map((line) => JSON.stringify(line)).join('\n') + tail;
  // 先頭に AGENTS.md などの文脈が入っても、一致する発言があれば受領とみなす。
  assert.deepEqual(la.findPromptReceiptInRollout(text([meta('s-new'), responseUser('# AGENTS.md ...'), newUserItem(PROMPT)]), digest), { status: 'matched', sessionId: 's-new' });
  assert.deepEqual(la.findPromptReceiptInRollout(text([meta('s-resp'), responseUser(PROMPT)]), digest), { status: 'matched', sessionId: 's-resp' });
  assert.deepEqual(la.findPromptReceiptInRollout(text([meta('s-old'), oldUserMessage(PROMPT)]), digest), { status: 'matched', sessionId: 's-old' });
  // 一致しない・まだ書かれていない。
  assert.deepEqual(la.findPromptReceiptInRollout(text([meta(), newUserItem(`${PROMPT} `)]), digest), { status: 'pending' });
  assert.deepEqual(la.findPromptReceiptInRollout('', digest), { status: 'pending' });
  // 書きかけの最後の行は無視する。
  assert.deepEqual(la.findPromptReceiptInRollout(`${JSON.stringify(meta())}\n{"type":"event_msg","pay`, digest), { status: 'pending' });
  // 知らない形式（先頭が session_meta でない・途中の行が壊れている）。
  assert.deepEqual(la.findPromptReceiptInRollout(text([{ id: 'x', instructions: '' }, oldUserMessage(PROMPT)]), digest), { status: 'unrecognized' });
  assert.deepEqual(la.findPromptReceiptInRollout(`${JSON.stringify(meta())}\nnot json\n${JSON.stringify(newUserItem(PROMPT))}\n`, digest), { status: 'unrecognized' });
});

test('状態の移り変わり: 受け付け → 書いた → 受領で received になり、本文ファイルを消して要約値を残す', (t) => {
  const base = tmpBase(t);
  const c = clock();
  const ledger = la.createLaunchAttemptLedger({ baseDir: base, now: c.now });
  const request = makeRequest(t);
  const home = path.join(path.dirname(base), 'codex-home');
  assert.equal(ledger.accept(request).status, 'accepted');
  const promptFile = path.join(base, request.attemptId, 'prompt.txt');
  assert.equal(fs.readFileSync(promptFile, 'utf8'), PROMPT);
  assert.equal(fs.statSync(promptFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(base, request.attemptId)).mode & 0o777, 0o700);
  let response = ledger.toResponse(ledger.refresh(request.attemptId, { paneState: alive }));
  assert.equal(response.phase, 'awaiting-receipt');
  assert.equal(response.milestones.launchWritten, null);
  assert.equal(response.ledgerId, ledger.ledgerId);

  const claim = ledger.claimPane(request.attemptId);
  ledger.bindPane(claim, { termId: '7', paneGeneration: 1, codexHome: home });
  assert.equal(ledger.noteLaunchIntent(claim), true);
  ledger.markLaunchWritten(claim);
  response = ledger.toResponse(ledger.refresh(request.attemptId, { paneState: alive }));
  assert.equal(response.phase, 'awaiting-receipt');
  assert.ok(response.milestones.launchWritten);

  writeRollout(home, [meta('sess-1'), responseUser('ctx'), newUserItem(PROMPT)]);
  c.advance(1000);
  response = ledger.toResponse(ledger.refresh(request.attemptId, { paneState: alive }));
  assert.equal(response.phase, 'received');
  assert.equal(response.binding.sessionId, 'sess-1');
  assert.equal(response.binding.termId, '7');
  assert.equal(response.binding.paneGeneration, 1);
  assert.equal(response.binding.promptDigest, request.promptDigest);
  assert.equal(response.receipt.method, 'codex-rollout-v1');
  assert.ok(response.milestones.receiptConfirmed);
  assert.equal(response.error, undefined);
  assert.equal(fs.existsSync(promptFile), false);
  // 応答に本文・パスを含めない。
  assert.equal(JSON.stringify(response).includes('Codex への初期指示'), false);
  assert.equal(JSON.stringify(response).includes(base), false);
  // 受領の後にペインを閉じても received のまま。
  assert.equal(ledger.refresh(request.attemptId, { paneState: () => 'closed' }).phase, 'received');
});

test('同じ要求の送り直しは同じ記録を返し、本文や起動オプションが違えば衝突にする', (t) => {
  const ledger = la.createLaunchAttemptLedger({ baseDir: tmpBase(t) });
  const request = makeRequest(t);
  assert.equal(ledger.accept(request).status, 'accepted');
  const again = la.validateLaunchAttemptRequest({ attemptId: request.attemptId, agent: 'codex', cwd: request.options.cwd, prompt: `${PROMPT}\n`, codexPolicy: { preset: 'orchestrated-task' } }, deps).request;
  assert.equal(ledger.accept(again).status, 'existing');
  const otherPrompt = { ...again, prompt: 'other', promptDigest: la.computePromptDigest('other') };
  assert.equal(ledger.accept(otherPrompt).status, 'conflict');
  const otherOptions = la.validateLaunchAttemptRequest({ attemptId: request.attemptId, agent: 'codex', cwd: request.options.cwd, prompt: PROMPT, codexPolicy: { preset: 'orchestrated-task' }, stashed: true }, deps).request;
  assert.equal(ledger.accept(otherOptions).status, 'conflict');
});

test('同時に届いた 2 つの要求でも、ペインの作成（claimPane）は 1 回だけ通る', async (t) => {
  const ledger = la.createLaunchAttemptLedger({ baseDir: tmpBase(t) });
  const request = makeRequest(t);
  const results = await Promise.all([0, 1].map(() => Promise.resolve().then(() => ledger.accept(request).status)));
  assert.deepEqual(results.sort(), ['accepted', 'existing']);
  const claims = [0, 1, 2].map(() => { try { return ledger.claimPane(request.attemptId); } catch (_) { return null; } });
  assert.equal(claims.filter(Boolean).length, 1);
  // 別インスタンスの帳簿が同じフォルダを使っても、記録フォルダの排他作成で 2 本目は受け付けない。
  const fresh = makeRequest(t);
  const other = la.createLaunchAttemptLedger({ baseDir: ledger.baseDir });
  assert.equal(ledger.accept(fresh).status, 'accepted');
  assert.equal(other.accept(fresh).status, 'unavailable');
});

test('時間切れの後に遅れて届いたペインの作成は弾き、rejected（Codex 未起動）にする', (t) => {
  const c = clock();
  const ledger = la.createLaunchAttemptLedger({ baseDir: tmpBase(t), now: c.now });
  const request = makeRequest(t);
  ledger.accept(request);
  c.advance(la.PANE_CREATION_TIMEOUT_MS);
  assert.throws(() => ledger.claimPane(request.attemptId), /not pending/);
  const response = ledger.toResponse(ledger.get(request.attemptId));
  assert.equal(response.phase, 'rejected');
  assert.deepEqual([response.error.code, response.error.retry], ['PANE_CREATION_TIMEOUT', 'not-useful']);
});

test('保存に失敗したら受け付けを取り消し、同じ attemptId で送り直せる', (t) => {
  let fail = true;
  const ledger = la.createLaunchAttemptLedger({ baseDir: tmpBase(t), hooks: { failPersist: () => fail } });
  const request = makeRequest(t);
  assert.equal(ledger.accept(request).status, 'unavailable');
  assert.equal(ledger.get(request.attemptId), null);
  assert.equal(fs.existsSync(path.join(ledger.baseDir, request.attemptId)), false);
  fail = false;
  assert.equal(ledger.accept(request).status, 'accepted');
});

test('書く直前の意図を保存できなければ書かず、rejected（Codex 未起動）にする', (t) => {
  let fail = false;
  const ledger = la.createLaunchAttemptLedger({ baseDir: tmpBase(t), hooks: { failPersist: () => fail } });
  const request = makeRequest(t);
  ledger.accept(request);
  const claim = ledger.claimPane(request.attemptId);
  fail = true;
  assert.equal(ledger.noteLaunchIntent(claim), false);
  const record = ledger.get(request.attemptId);
  assert.equal(record.phase, 'rejected');
  assert.equal(record.error.code, 'LEDGER_WRITE_FAILED');
});

test('受領の前にペインが閉じた・入れ替わった・起動直後に終了した・時間切れは unknown（forbidden）', (t) => {
  const c = clock();
  const ledger = la.createLaunchAttemptLedger({ baseDir: tmpBase(t), now: c.now });
  const home = path.join(path.dirname(ledger.baseDir), 'empty-home');
  const cases = [
    [(id) => ledger.refresh(id, { paneState: () => 'closed' }), 'PANE_CLOSED'],
    [(id) => ledger.refresh(id, { paneState: () => 'replaced' }), 'PANE_REPLACED'],
    [(id, claim) => { ledger.markEarlyExit(claim); return ledger.refresh(id, { paneState: alive }); }, 'AGENT_EXITED_EARLY'],
    [(id) => { c.advance(la.RECEIPT_TIMEOUT_MS); return ledger.refresh(id, { paneState: alive }); }, 'RECEIPT_TIMEOUT'],
  ];
  for (const [act, code] of cases) {
    const request = makeRequest(t);
    const claim = launch(ledger, request, { codexHome: home });
    const record = act(request.attemptId, claim);
    assert.equal(record.phase, 'unknown', code);
    assert.deepEqual([record.error.code, record.error.retry], [code, 'forbidden']);
    assert.equal(fs.existsSync(path.join(ledger.baseDir, request.attemptId, 'prompt.txt')), false);
  }
});

test('起動直後に終了しても、受領の記録があれば received にする', (t) => {
  const ledger = la.createLaunchAttemptLedger({ baseDir: tmpBase(t) });
  const home = path.join(path.dirname(ledger.baseDir), 'home-early');
  const request = makeRequest(t);
  const claim = launch(ledger, request, { codexHome: home });
  ledger.markEarlyExit(claim);
  writeRollout(home, [meta('s-early'), oldUserMessage(PROMPT)]);
  assert.equal(ledger.refresh(request.attemptId, { paneState: () => 'closed' }).phase, 'received');
});

test('rollout を読めない・形式を判別できない場合は unknown（forbidden）', (t) => {
  const ledger = la.createLaunchAttemptLedger({ baseDir: tmpBase(t) });
  const home = path.join(path.dirname(ledger.baseDir), 'home-bad');
  const request = makeRequest(t);
  launch(ledger, request, { codexHome: home });
  writeRollout(home, [{ legacy: true }, 'x']);
  const record = ledger.refresh(request.attemptId, { paneState: alive });
  assert.deepEqual([record.phase, record.error.code, record.error.retry], ['unknown', 'ROLLOUT_UNRECOGNIZED', 'forbidden']);

  const unreadableHome = path.join(path.dirname(ledger.baseDir), 'home-unreadable');
  fs.mkdirSync(path.join(unreadableHome, 'sessions'), { recursive: true });
  fs.chmodSync(path.join(unreadableHome, 'sessions'), 0o000);
  const second = makeRequest(t);
  launch(ledger, second, { codexHome: unreadableHome });
  const unreadable = ledger.refresh(second.attemptId, { paneState: alive });
  fs.chmodSync(path.join(unreadableHome, 'sessions'), 0o700);
  if (process.getuid && process.getuid() === 0) return; // root では権限で読み取りを止められない
  assert.deepEqual([unreadable.phase, unreadable.error.code], ['unknown', 'ROLLOUT_UNREADABLE']);
});

test('再起動からの復帰: 書く前に止まったものは rejected、書いた後はペインが生きていれば確認を続ける', (t) => {
  const base = tmpBase(t);
  const first = la.createLaunchAttemptLedger({ baseDir: base });
  const home = path.join(path.dirname(base), 'home-restart');
  const beforeLaunch = makeRequest(t);
  first.accept(beforeLaunch);
  const afterLaunchAlive = makeRequest(t);
  launch(first, afterLaunchAlive, { termId: '3', codexHome: home });
  const afterLaunchGone = makeRequest(t);
  launch(first, afterLaunchGone, { termId: '4', codexHome: path.join(path.dirname(base), 'home-gone') });

  // アプリを再起動したのと同じく、同じフォルダから帳簿を読み直す。
  const second = la.createLaunchAttemptLedger({ baseDir: base });
  assert.equal(second.ledgerId, first.ledgerId);
  const rejected = second.get(beforeLaunch.attemptId);
  assert.deepEqual([rejected.phase, rejected.error.code, rejected.error.retry], ['rejected', 'APP_RESTARTED_BEFORE_LAUNCH', 'not-useful']);
  assert.equal(fs.existsSync(path.join(base, beforeLaunch.attemptId, 'prompt.txt')), false);
  // 再起動前の試行のペインは作り直さない。
  assert.throws(() => second.claimPane(afterLaunchAlive.attemptId));

  const paneState = (termId) => (termId === '3' ? 'alive' : 'closed');
  assert.equal(second.refresh(afterLaunchAlive.attemptId, { paneState }).phase, 'awaiting-receipt');
  writeRollout(home, [meta('s-restart'), newUserItem(PROMPT)]);
  assert.equal(second.refresh(afterLaunchAlive.attemptId, { paneState }).phase, 'received');
  const gone = second.refresh(afterLaunchGone.attemptId, { paneState });
  assert.deepEqual([gone.phase, gone.error.code, gone.error.retry], ['unknown', 'APP_RESTARTED', 'forbidden']);
});

test('帳簿に無い attemptId は attempt-not-found、帳簿を作り直すと ledgerId が変わる', (t) => {
  const base = tmpBase(t);
  const ledger = la.createLaunchAttemptLedger({ baseDir: base });
  const id = crypto.randomUUID();
  assert.equal(ledger.refresh(id, { paneState: alive }), null);
  assert.deepEqual(ledger.notFoundResponse(id), { attemptId: id, ledgerId: ledger.ledgerId, phase: 'unknown', reason: 'attempt-not-found', error: { code: 'ATTEMPT_NOT_FOUND', retry: 'forbidden', message: 'attempt not found in this ledger' } });
  fs.rmSync(base, { recursive: true, force: true });
  const rebuilt = la.createLaunchAttemptLedger({ baseDir: base });
  assert.notEqual(rebuilt.ledgerId, ledger.ledgerId);
  const capability = la.describeLaunchAttemptCapability(rebuilt);
  assert.deepEqual(capability, { available: true, contractVersion: 1, agents: ['codex'], maxPromptBytes: 65536, receiptMethods: ['codex-rollout-v1'], ledgerId: rebuilt.ledgerId });
  assert.equal(la.describeLaunchAttemptCapability(null).available, false);
});

test('保持期間: 7 日で要約値だけの記録にし、期限切れの attemptId が届いたら拒否する。30 日で消す', (t) => {
  const c = clock();
  const base = tmpBase(t);
  const ledger = la.createLaunchAttemptLedger({ baseDir: base, now: c.now });
  const request = makeRequest(t);
  ledger.accept(request);
  ledger.markNotLaunched(request.attemptId, 'PANE_CREATION_FAILED');
  c.advance(la.RECORD_RETENTION_MS);
  const other = makeRequest(t);
  assert.equal(ledger.accept(other).status, 'accepted'); // 受け付けのたびに整理する
  assert.equal(ledger.accept(request).status, 'expired');
  assert.equal(ledger.toResponse(ledger.get(request.attemptId)).reason, 'attempt-expired');
  const stored = JSON.parse(fs.readFileSync(path.join(base, request.attemptId, 'record.json'), 'utf8'));
  assert.deepEqual(Object.keys(stored).sort(), ['attemptId', 'expiresAt', 'promptDigest', 'tombstone', 'version']);
  c.advance(la.TOMBSTONE_RETENTION_MS);
  la.createLaunchAttemptLedger({ baseDir: base, now: c.now });
  assert.equal(fs.existsSync(path.join(base, request.attemptId)), false);
});

test('帳簿の件数の上限を超えたら full で拒否する', (t) => {
  const ledger = la.createLaunchAttemptLedger({ baseDir: tmpBase(t) });
  const cwd = validCwd(t);
  for (let index = 0; index < la.MAX_LIVE_RECORDS; index++) {
    const request = la.validateLaunchAttemptRequest({ attemptId: crypto.randomUUID(), agent: 'codex', cwd, prompt: `p${index}`, codexPolicy: { preset: 'orchestrated-task' } }, deps).request;
    assert.equal(ledger.accept(request).status, 'accepted');
  }
  assert.equal(ledger.accept(makeRequest(t)).status, 'full');
});

test('帳簿のフォルダが他人にも開いていたら作らない（LEDGER_UNAVAILABLE の元）', (t) => {
  const base = tmpBase(t);
  fs.mkdirSync(base, { mode: 0o755 });
  fs.chmodSync(base, 0o755);
  assert.throws(() => la.createLaunchAttemptLedger({ baseDir: base }), /private/);
});

test('waitForLaunchOutcome は書いた・最終状態で解け、時間切れなら false を返す', async (t) => {
  const ledger = la.createLaunchAttemptLedger({ baseDir: tmpBase(t) });
  const request = makeRequest(t);
  ledger.accept(request);
  const waiting = ledger.waitForLaunchOutcome(request.attemptId, 5000);
  const claim = ledger.claimPane(request.attemptId);
  ledger.noteLaunchIntent(claim);
  ledger.markLaunchWritten(claim);
  assert.equal(await waiting, true);
  const second = makeRequest(t);
  ledger.accept(second);
  assert.equal(await ledger.waitForLaunchOutcome(second.attemptId, 10), false);
});

// 遅延起動（utils/delayedLaunch.js）に足した起動試行向けの口。
function createTimers() {
  const pending = [];
  return { setTimer: (callback) => { pending.push(callback); return pending.length; }, fire: () => pending.shift()(), pending };
}

test('遅延起動: beforeLaunchWrite が false なら書かずに回収し、true なら書いてから通知する', async () => {
  for (const allowed of [false, true]) {
    const timers = createTimers();
    const written = [];
    const events = [];
    const ptyProcess = { write: (data) => written.push(data) };
    scheduleLaunchCommand({
      ptys: new Map([['1', ptyProcess]]), id: '1', ptyProcess, command: 'codex', delayMs: 0, setTimer: timers.setTimer,
      discard: () => events.push('discard'),
      beforeLaunchWrite: () => { events.push('intent'); return allowed; },
      onWriteSuccess: () => events.push('written'),
    });
    timers.fire();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(written, allowed ? ['codex\r'] : []);
    assert.deepEqual(events, allowed ? ['intent', 'written'] : ['intent', 'discard']);
  }
});

test('遅延起動: onEarlyExit を渡すと、起動直後に終了しても起動し直さず通知だけする', async () => {
  const timers = createTimers();
  const written = [];
  let earlyExits = 0;
  const ptyProcess = { write: (data) => written.push(data) };
  scheduleLaunchCommand({
    ptys: new Map([['1', ptyProcess]]), id: '1', ptyProcess, command: 'codex', delayMs: 0, setTimer: timers.setTimer,
    discard: () => {}, waitForEarlyExit: async () => true, onEarlyExit: () => { earlyExits += 1; },
  });
  timers.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(earlyExits, 1);
  assert.equal(timers.pending.length, 0);
  assert.deepEqual(written, ['codex\r']);
});

test('遅延起動: 起動コマンドの書き込みが例外になったら onLaunchWriteFailed を呼ぶ', async () => {
  const timers = createTimers();
  const events = [];
  const ptyProcess = { write: () => { throw new Error('EIO'); } };
  scheduleLaunchCommand({
    ptys: new Map([['1', ptyProcess]]), id: '1', ptyProcess, command: 'codex', delayMs: 0, setTimer: timers.setTimer,
    discard: () => events.push('discard'), onLaunchWriteFailed: () => events.push('write-failed'),
  });
  timers.fire();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ['write-failed', 'discard']);
});

// ─── レビュー指摘（AND-657-01〜05）への対応の確認 ───────────────────────────────

// 記録フォルダに record.json を 0600 で直接置く（壊れた記録・食い違う記録の再現用）。
function writeStoredRecord(base, attemptId, record) {
  const dir = path.join(base, attemptId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const file = path.join(dir, 'record.json');
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
}

function storedAwaiting(attemptId, overrides = {}) {
  const at = 1_700_000_000_000;
  return {
    version: 1, attemptId, agent: 'codex', promptDigest: la.computePromptDigest('p'), fingerprint: la.computePromptDigest('f'), phase: 'awaiting-receipt',
    milestones: { requestAccepted: at, launchWritten: null, receiptConfirmed: null },
    binding: { termId: null, paneGeneration: null, sessionId: null },
    requestAcceptedAt: at, launchIntentAt: null, earlyExitAt: null, codexHome: null, error: null, updatedAt: at,
    ...overrides,
  };
}

test('AND-657-01: 必須項目・型・状態どうしが食い違う記録は、復帰時に unknown（RECORD_UNREADABLE・forbidden）にする', (t) => {
  const base = tmpBase(t);
  la.createLaunchAttemptLedger({ baseDir: base });
  const at = 1_700_000_000_000;
  const written = { milestones: { requestAccepted: at, launchWritten: at + 10, receiptConfirmed: null } };
  const bound = { binding: { termId: '3', paneGeneration: 1, sessionId: null } };
  const broken = {
    // 起動コマンドを書いたのに、書く意図の記録が無い（指摘の例）。
    writtenWithoutIntent: storedAwaiting(crypto.randomUUID(), { ...written, ...bound }),
    intentWithoutBinding: storedAwaiting(crypto.randomUUID(), { launchIntentAt: at + 5 }),
    awaitingWithError: storedAwaiting(crypto.randomUUID(), { error: la.makeError('RECEIPT_TIMEOUT') }),
    rejectedAfterIntent: storedAwaiting(crypto.randomUUID(), { ...bound, phase: 'rejected', launchIntentAt: at + 5, error: la.makeError('PANE_CREATION_FAILED'), finalAt: at + 20 }),
    rejectedForbidden: storedAwaiting(crypto.randomUUID(), { phase: 'rejected', error: { ...la.makeError('PANE_CREATION_FAILED'), retry: 'forbidden' }, finalAt: at + 20 }),
    receivedWithoutSession: storedAwaiting(crypto.randomUUID(), { ...bound, ...written, launchIntentAt: at + 5, phase: 'received', milestones: { requestAccepted: at, launchWritten: at + 10, receiptConfirmed: at + 30 }, finalAt: at + 30 }),
    unknownWithoutError: storedAwaiting(crypto.randomUUID(), { ...bound, ...written, launchIntentAt: at + 5, phase: 'unknown', finalAt: at + 30 }),
    unknownPhase: storedAwaiting(crypto.randomUUID(), { phase: 'launched' }),
    wrongType: storedAwaiting(crypto.randomUUID(), { launchIntentAt: '2026-11-24' }),
    missingMilestones: (() => { const r = storedAwaiting(crypto.randomUUID()); delete r.milestones; return r; })(),
    extraKey: storedAwaiting(crypto.randomUUID(), { prompt: 'leak' }),
    badDigest: storedAwaiting(crypto.randomUUID(), { promptDigest: 'sha256:xyz' }),
    earlyExitWithoutLaunch: storedAwaiting(crypto.randomUUID(), { earlyExitAt: at + 1 }),
    tombstoneBadExpiry: { version: 1, attemptId: crypto.randomUUID(), tombstone: true, promptDigest: null, expiresAt: 'soon' },
    tombstoneExtraKey: { version: 1, attemptId: crypto.randomUUID(), tombstone: true, promptDigest: null, expiresAt: at, phase: 'received' },
    tombstoneNotTrue: { version: 1, attemptId: crypto.randomUUID(), tombstone: 'yes', promptDigest: null, expiresAt: at },
  };
  for (const record of Object.values(broken)) writeStoredRecord(base, record.attemptId, record);
  const reloaded = la.createLaunchAttemptLedger({ baseDir: base, now: () => at + 60_000 });
  for (const [name, record] of Object.entries(broken)) {
    const response = reloaded.toResponse(reloaded.refresh(record.attemptId, { paneState: alive }));
    assert.equal(response.phase, 'unknown', name);
    assert.deepEqual([response.error.code, response.error.retry], ['RECORD_UNREADABLE', 'forbidden'], name);
    // 送り直しでは第二のペインを作らない（照合は衝突）。
    assert.equal(reloaded.match({ attemptId: record.attemptId, promptDigest: record.promptDigest, fingerprint: record.fingerprint }).status, 'conflict', name);
  }
});

test('AND-657-06: 文字列のはずの項目に配列やオブジェクトが入った記録は、その 1 件だけを unknown（RECORD_UNREADABLE）にする', (t) => {
  const base = tmpBase(t);
  la.createLaunchAttemptLedger({ baseDir: base });
  const at = 1_700_000_000_000;
  const digest = la.computePromptDigest('p');
  const unknownBase = (id) => storedAwaiting(id, {
    phase: 'unknown', launchIntentAt: at + 5, binding: { termId: '3', paneGeneration: 1, sessionId: null },
    milestones: { requestAccepted: at, launchWritten: at + 10, receiptConfirmed: null }, error: la.makeError('RECEIPT_TIMEOUT'), finalAt: at + 30,
  });
  const receivedBase = (id) => storedAwaiting(id, {
    phase: 'received', launchIntentAt: at + 5, binding: { termId: '3', paneGeneration: 1, sessionId: 's-1' },
    milestones: { requestAccepted: at, launchWritten: at + 10, receiptConfirmed: at + 30 }, finalAt: at + 30,
  });
  const tombstoneBase = (id) => ({ version: 1, attemptId: id, tombstone: true, promptDigest: digest, expiresAt: at + 10 * 86_400_000 });
  // 項目ごとに「正常な値 1 つを入れた配列」と「toString を持たないオブジェクト」を入れる。
  const fields = [
    ['promptDigest', storedAwaiting, (r, v) => { r.promptDigest = v(r.promptDigest); }],
    ['fingerprint', storedAwaiting, (r, v) => { r.fingerprint = v(r.fingerprint); }],
    ['tombstone.promptDigest', tombstoneBase, (r, v) => { r.promptDigest = v(r.promptDigest); }],
    ['agent', storedAwaiting, (r, v) => { r.agent = v(r.agent); }],
    ['phase', storedAwaiting, (r, v) => { r.phase = v(r.phase); }],
    ['error.code', unknownBase, (r, v) => { r.error.code = v(r.error.code); }],
    ['error.retry', unknownBase, (r, v) => { r.error.retry = v(r.error.retry); }],
    ['error.message', unknownBase, (r, v) => { r.error.message = v(r.error.message); }],
    ['binding.termId', unknownBase, (r, v) => { r.binding.termId = v(r.binding.termId); }],
    ['binding.sessionId', receivedBase, (r, v) => { r.binding.sessionId = v(r.binding.sessionId); }],
    ['codexHome', storedAwaiting, (r, v) => { r.codexHome = v('/tmp/codex-home'); }],
  ];
  const variants = { array: (value) => [value], noToString: () => ({ toString: null }) };
  const broken = [];
  for (const [field, make, mutate] of fields) {
    for (const [kind, wrap] of Object.entries(variants)) {
      const record = make(crypto.randomUUID());
      mutate(record, wrap);
      writeStoredRecord(base, record.attemptId, record);
      broken.push({ name: `${field}:${kind}`, record });
    }
  }
  // 記録の外側（prototype 上の名前）を ERRORS の添字にしても通らない。
  for (const code of ['toString', 'constructor', '__proto__']) {
    const record = unknownBase(crypto.randomUUID());
    record.error = { code, message: 'x' };
    writeStoredRecord(base, record.attemptId, record);
    broken.push({ name: `error.code:${code}`, record });
  }
  // 壊れた記録と並べた正常な記録は、そのまま読める（帳簿全体は使える）。
  // 各項目の土台にした記録そのものは正常であることも確かめる（土台が壊れていると検査が素通りする）。
  const healthy = unknownBase(crypto.randomUUID());
  const healthyBases = { awaiting: storedAwaiting(crypto.randomUUID()), received: receivedBase(crypto.randomUUID()), tombstone: tombstoneBase(crypto.randomUUID()) };
  for (const record of [healthy, ...Object.values(healthyBases)]) writeStoredRecord(base, record.attemptId, record);
  const reloaded = la.createLaunchAttemptLedger({ baseDir: base, now: () => at + 60_000 });
  for (const { name, record } of broken) {
    const response = reloaded.toResponse(reloaded.refresh(record.attemptId, { paneState: alive }));
    assert.equal(response.phase, 'unknown', name);
    assert.deepEqual([response.error.code, response.error.retry], ['RECORD_UNREADABLE', 'forbidden'], name);
  }
  const ok = reloaded.toResponse(reloaded.refresh(healthy.attemptId, { paneState: alive }));
  assert.deepEqual([ok.phase, ok.error.code], ['unknown', 'RECEIPT_TIMEOUT']);
  assert.deepEqual([reloaded.toResponse(reloaded.refresh(healthyBases.awaiting.attemptId, { paneState: alive })).error.code], ['APP_RESTARTED_BEFORE_LAUNCH']);
  assert.equal(reloaded.toResponse(reloaded.refresh(healthyBases.received.attemptId, { paneState: alive })).phase, 'received');
  assert.equal(reloaded.match({ attemptId: healthyBases.tombstone.attemptId, promptDigest: digest, fingerprint: digest }).status, 'expired');
  // 正常な値の配列は、検証を直す前なら素通りしていた（値そのものは正しい形）。
  assert.equal(Array.isArray(broken[0].record.promptDigest) && /^sha256:[0-9a-f]{64}$/.test(broken[0].record.promptDigest), true);
});

test('AND-657-07: Date で扱えない範囲の時刻を持つ記録だけを unknown（RECORD_UNREADABLE）にし、正常な記録は照会できる', (t) => {
  const base = tmpBase(t);
  la.createLaunchAttemptLedger({ baseDir: base });
  const at = 1_700_000_000_000;
  const digest = la.computePromptDigest('p');
  const receivedBase = (id) => storedAwaiting(id, {
    phase: 'received', launchIntentAt: at + 5, binding: { termId: '3', paneGeneration: 1, sessionId: 's-1' },
    milestones: { requestAccepted: at, launchWritten: at + 10, receiptConfirmed: at + 30 }, finalAt: at + 30,
  });
  const unknownBase = (id) => storedAwaiting(id, {
    phase: 'unknown', launchIntentAt: at + 5, earlyExitAt: at + 20, binding: { termId: '3', paneGeneration: 1, sessionId: null },
    milestones: { requestAccepted: at, launchWritten: at + 10, receiptConfirmed: null }, error: la.makeError('AGENT_EXITED_EARLY'), finalAt: at + 30,
  });
  const tombstoneBase = (id) => ({ version: 1, attemptId: id, tombstone: true, promptDigest: digest, expiresAt: at + 10 * 86_400_000 });
  // isTime を使う時刻の項目すべて。
  const fields = [
    ['milestones.requestAccepted', receivedBase, (r, v) => { r.milestones.requestAccepted = v; r.requestAcceptedAt = v; }],
    ['milestones.launchWritten', receivedBase, (r, v) => { r.milestones.launchWritten = v; }],
    ['milestones.receiptConfirmed', receivedBase, (r, v) => { r.milestones.receiptConfirmed = v; }],
    ['launchIntentAt', receivedBase, (r, v) => { r.launchIntentAt = v; }],
    ['earlyExitAt', unknownBase, (r, v) => { r.earlyExitAt = v; }],
    ['updatedAt', receivedBase, (r, v) => { r.updatedAt = v; }],
    ['finalAt', receivedBase, (r, v) => { r.finalAt = v; }],
    ['tombstone.expiresAt', tombstoneBase, (r, v) => { r.expiresAt = v; }],
  ];
  const broken = [];
  for (const [field, make, mutate] of fields) {
    for (const value of [1e20, 8.64e15 + 1]) {
      const record = make(crypto.randomUUID());
      mutate(record, value);
      writeStoredRecord(base, record.attemptId, record);
      broken.push({ name: `${field}:${value}`, record });
    }
  }
  const healthy = { received: receivedBase(crypto.randomUUID()), unknown: unknownBase(crypto.randomUUID()), tombstone: tombstoneBase(crypto.randomUUID()) };
  // Date で扱える上限ちょうどの時刻は正常な値として読める。
  const atLimit = receivedBase(crypto.randomUUID());
  atLimit.milestones.receiptConfirmed = 8.64e15;
  for (const record of [...Object.values(healthy), atLimit]) writeStoredRecord(base, record.attemptId, record);
  const reloaded = la.createLaunchAttemptLedger({ baseDir: base, now: () => at + 60_000 });
  for (const { name, record } of broken) {
    const response = reloaded.toResponse(reloaded.refresh(record.attemptId, { paneState: alive }));
    assert.equal(response.phase, 'unknown', name);
    assert.deepEqual([response.error.code, response.error.retry], ['RECORD_UNREADABLE', 'forbidden'], name);
  }
  const received = reloaded.toResponse(reloaded.refresh(healthy.received.attemptId, { paneState: alive }));
  assert.equal(received.phase, 'received');
  assert.equal(received.milestones.launchWritten, new Date(at + 10).toISOString());
  assert.equal(reloaded.toResponse(reloaded.refresh(healthy.unknown.attemptId, { paneState: alive })).error.code, 'AGENT_EXITED_EARLY');
  assert.equal(reloaded.match({ attemptId: healthy.tombstone.attemptId, promptDigest: digest, fingerprint: digest }).status, 'expired');
  assert.equal(reloaded.toResponse(reloaded.refresh(atLimit.attemptId, { paneState: alive })).milestones.receiptConfirmed, new Date(8.64e15).toISOString());
});

test('AND-657-01: 正しく保存された各状態の記録は、復帰時にそのまま読める', (t) => {
  const c = clock();
  const base = tmpBase(t);
  const ledger = la.createLaunchAttemptLedger({ baseDir: base, now: c.now });
  const home = path.join(path.dirname(base), 'home-roundtrip');
  const received = makeRequest(t);
  launch(ledger, received, { codexHome: home });
  writeRollout(home, [meta('s-rt'), newUserItem(PROMPT)]);
  ledger.refresh(received.attemptId, { paneState: alive });
  const rejected = makeRequest(t);
  ledger.accept(rejected);
  ledger.markNotLaunched(rejected.attemptId, 'PANE_CREATION_FAILED');
  const unknown = makeRequest(t);
  launch(ledger, unknown, { codexHome: path.join(path.dirname(base), 'home-none') });
  ledger.refresh(unknown.attemptId, { paneState: () => 'closed' });
  const awaiting = makeRequest(t);
  launch(ledger, awaiting, { codexHome: path.join(path.dirname(base), 'home-wait') });
  const writeFailed = makeRequest(t);
  ledger.accept(writeFailed);
  const claim = ledger.claimPane(writeFailed.attemptId);
  ledger.bindPane(claim, { termId: '9', paneGeneration: 1, codexHome: home });
  ledger.noteLaunchIntent(claim);
  ledger.markLaunchWriteFailed(claim);
  const reloaded = la.createLaunchAttemptLedger({ baseDir: base, now: c.now });
  assert.equal(reloaded.get(received.attemptId).phase, 'received');
  assert.equal(reloaded.get(rejected.attemptId).error.code, 'PANE_CREATION_FAILED');
  assert.equal(reloaded.get(unknown.attemptId).error.code, 'PANE_CLOSED');
  assert.equal(reloaded.get(writeFailed.attemptId).error.code, 'LAUNCH_WRITE_FAILED');
  assert.equal(reloaded.get(awaiting.attemptId).phase, 'awaiting-receipt');
  assert.equal(reloaded.get(awaiting.attemptId).recovered, true);
  // 要約値だけの記録も読める。
  c.advance(la.RECORD_RETENTION_MS);
  reloaded.refresh(received.attemptId, { paneState: alive });
  const again = la.createLaunchAttemptLedger({ baseDir: base, now: c.now });
  assert.equal(again.get(received.attemptId).tombstone, true);
});

test('AND-657-02: 初期化の後に帳簿のルートの権限が変わる・差し替えられると、受け付けと起動直前の記録を止める', (t) => {
  const base = tmpBase(t);
  const ledger = la.createLaunchAttemptLedger({ baseDir: base });
  const pending = makeRequest(t);
  ledger.accept(pending);
  const claim = ledger.claimPane(pending.attemptId);

  // 権限を広げると、受け付けない（LEDGER_UNAVAILABLE の元）。起動直前の意図も記録せず、書かない。
  fs.chmodSync(base, 0o755);
  assert.equal(ledger.accept(makeRequest(t)).status, 'unavailable');
  assert.equal(ledger.noteLaunchIntent(claim), false);
  assert.equal(ledger.get(pending.attemptId).error.code, 'LEDGER_WRITE_FAILED');
  fs.chmodSync(base, 0o700);
  assert.equal(ledger.accept(makeRequest(t)).status, 'accepted');

  // 親フォルダを他人が書き込めるようにしても止める。
  const parent = path.dirname(base);
  const parentMode = fs.statSync(parent).mode & 0o777;
  fs.chmodSync(parent, 0o777);
  assert.equal(ledger.accept(makeRequest(t)).status, 'unavailable');
  fs.chmodSync(parent, parentMode);

  // 同じ権限の別のフォルダへ差し替えた（dev/ino が違う）場合も止める。
  fs.renameSync(base, `${base}-moved`);
  fs.mkdirSync(base, { mode: 0o700 });
  fs.chmodSync(base, 0o700);
  t.after(() => fs.rmSync(`${base}-moved`, { recursive: true, force: true }));
  assert.equal(ledger.accept(makeRequest(t)).status, 'unavailable');
});

test('AND-657-03: 期限切れの照会は unknown・forbidden、送り直し（POST）は expired（409 の not-useful）', (t) => {
  const c = clock();
  const ledger = la.createLaunchAttemptLedger({ baseDir: tmpBase(t), now: c.now });
  const request = makeRequest(t);
  ledger.accept(request);
  ledger.markNotLaunched(request.attemptId, 'PANE_CREATION_FAILED');
  c.advance(la.RECORD_RETENTION_MS);
  const response = ledger.toResponse(ledger.refresh(request.attemptId, { paneState: alive }));
  assert.deepEqual([response.phase, response.reason, response.error.code, response.error.retry], ['unknown', 'attempt-expired', 'ATTEMPT_EXPIRED', 'forbidden']);
  assert.equal(ledger.accept(request).status, 'expired');
  // HTTP の 409 は makeError('ATTEMPT_EXPIRED') をそのまま使う（処理前の拒否なので not-useful）。
  assert.equal(la.makeError('ATTEMPT_EXPIRED').retry, 'not-useful');
});

test('AND-657-04: 同じ attemptId の送り直し・照会だけでも、7 日で要約値だけになり 30 日で消える', (t) => {
  const c = clock();
  const base = tmpBase(t);
  const ledger = la.createLaunchAttemptLedger({ baseDir: base, now: c.now });
  // 照会だけの経路。
  const viaGet = makeRequest(t);
  ledger.accept(viaGet);
  ledger.markNotLaunched(viaGet.attemptId, 'PANE_CREATION_FAILED');
  // 送り直しだけの経路。
  const viaPost = makeRequest(t);
  ledger.accept(viaPost);
  ledger.markNotLaunched(viaPost.attemptId, 'PANE_CREATION_FAILED');
  c.advance(la.RECORD_RETENTION_MS - 1);
  assert.equal(ledger.refresh(viaGet.attemptId, { paneState: alive }).phase, 'rejected');
  assert.equal(ledger.accept(viaPost).status, 'existing');
  c.advance(1);
  assert.equal(ledger.refresh(viaGet.attemptId, { paneState: alive }).tombstone, true);
  assert.equal(ledger.accept(viaPost).status, 'expired');
  const stored = JSON.parse(fs.readFileSync(path.join(base, viaPost.attemptId, 'record.json'), 'utf8'));
  assert.equal(stored.tombstone, true);
  c.advance(la.TOMBSTONE_RETENTION_MS);
  assert.equal(ledger.refresh(viaGet.attemptId, { paneState: alive }), null);
  assert.equal(fs.existsSync(path.join(base, viaGet.attemptId)), false);
  assert.equal(ledger.match(viaPost).status, 'none');
  assert.equal(fs.existsSync(path.join(base, viaPost.attemptId)), false);
});

test('AND-657-05: ledger.json があるのに識別子が欠落・null・UUID でない場合は、作り直さず利用不可にする', (t) => {
  for (const content of [{}, { ledgerId: null }, { ledgerId: 'not-a-uuid' }, { ledgerId: crypto.randomUUID().toUpperCase() }, [], null]) {
    const base = tmpBase(t);
    fs.mkdirSync(base, { mode: 0o700 });
    fs.chmodSync(base, 0o700);
    const file = path.join(base, 'ledger.json');
    fs.writeFileSync(file, JSON.stringify(content), { mode: 0o600 });
    assert.throws(() => la.createLaunchAttemptLedger({ baseDir: base }), /ledger identity is unreadable/, JSON.stringify(content));
    assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(content));
  }
  // ファイルが無いときだけ作る。
  const fresh = tmpBase(t);
  const ledger = la.createLaunchAttemptLedger({ baseDir: fresh });
  assert.equal(JSON.parse(fs.readFileSync(path.join(fresh, 'ledger.json'), 'utf8')).ledgerId, ledger.ledgerId);
});

// 自動処理の受領が確定した現世代だけ、モバイル表示へ紐付ける。
test('Codex mobile binding is explicit and generation-scoped', (t) => {
  const ledger = la.createLaunchAttemptLedger({ baseDir: tmpBase(t) });
  const request = makeRequest(t);
  const home = validCwd(t);
  assert.equal(ledger.findSessionForPane('7', 1), null);
  launch(ledger, request, { termId: '7', codexHome: home });
  assert.equal(ledger.findSessionForPane('7', 1), null);
  writeRollout(home, [meta('session-new'), responseUser(PROMPT)]);
  ledger.refresh(request.attemptId, { paneState: alive });
  assert.deepEqual(ledger.findSessionForPane('7', 1), { session: 'session-new', codexHome: home });
  assert.equal(ledger.findSessionForPane('7', 2), null);
  assert.equal(ledger.findSessionForPane('8', 1), null);
});

test('Codex mobile binding does not reuse a received record after ledger reload', (t) => {
  const baseDir = tmpBase(t);
  const ledger = la.createLaunchAttemptLedger({ baseDir });
  const request = makeRequest(t);
  const home = validCwd(t);
  launch(ledger, request, { termId: '7', codexHome: home });
  writeRollout(home, [meta('session-old'), responseUser(PROMPT)]);
  ledger.refresh(request.attemptId, { paneState: alive });
  assert.ok(ledger.findSessionForPane('7', 1));
  assert.equal(la.createLaunchAttemptLedger({ baseDir }).findSessionForPane('7', 1), null);
});

test('Codex mobile binding selects the latest receipt for the same pane generation', (t) => {
  const timer = clock();
  const ledger = la.createLaunchAttemptLedger({ baseDir: tmpBase(t), now: timer.now });
  const homeA = validCwd(t);
  const homeB = validCwd(t);
  const first = makeRequest(t);
  launch(ledger, first, { termId: '7', codexHome: homeA });
  writeRollout(homeA, [meta('session-first'), responseUser(PROMPT)]);
  ledger.refresh(first.attemptId, { paneState: alive });
  timer.advance(1000);
  const second = makeRequest(t);
  launch(ledger, second, { termId: '7', codexHome: homeB });
  writeRollout(homeB, [meta('session-second'), responseUser(PROMPT)]);
  ledger.refresh(second.attemptId, { paneState: alive });
  assert.deepEqual(ledger.findSessionForPane('7', 1), { session: 'session-second', codexHome: homeB });
});

test('シェルの準備を確かめられなかった起動試行は、起動していない rejected になる（#843）', (t) => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-launch-shell-'));
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));
  const ledger = la.createLaunchAttemptLedger({ baseDir: path.join(fs.realpathSync(baseDir), 'ledger') });
  const attemptId = crypto.randomUUID();
  assert.equal(ledger.accept({ attemptId, prompt: 'task', fingerprint: 'f'.repeat(64), promptDigest: la.computePromptDigest('task'), options: {} }).status, 'accepted');
  const claim = ledger.claimPane(attemptId);
  ledger.markNotLaunched(attemptId, 'SHELL_NOT_READY', claim);
  ledger.markNotLaunched(attemptId, 'LAUNCH_CANCELLED', claim);
  const response = ledger.toResponse(ledger.get(attemptId));
  assert.deepEqual([response.phase, response.error.code, response.error.retry], ['rejected', 'SHELL_NOT_READY', 'not-useful']);
  assert.equal(ledger.noteLaunchIntent(claim), false);
});
