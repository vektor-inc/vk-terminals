'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { validateWorkPaneRequest, readWorkspaceSearchPaths, resolveWorkPaneDirectory, workPaneRequestFingerprint } = require('../utils/residentWorkPaneRequest');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vkt-work-pane-request-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, 'repo');
  fs.mkdirSync(root);
  return { home, root, request: { cwd: root, engine: 'claude', text: '変更を確認してください', purpose: '変更の確認', requestId: 'review-1' } };
}

test('六つの引数だけを受理し、エンジンとモデルを既存の条件で検証する', t => {
  const { request } = fixture(t);
  for (const engine of ['claude', 'codex']) {
    assert.deepEqual(validateWorkPaneRequest({ ...request, engine, model: 'model-v2[1m]' }), { ...request, engine, model: 'model-v2[1m]' });
  }
  for (const key of ['command', 'permissions', 'thread', 'residentId', 'ownerToken', 'approvalPolicy', 'sandboxMode']) {
    assert.equal(validateWorkPaneRequest({ ...request, [key]: 'value' }), null);
  }
  for (const value of [null, [], {}, { ...request, engine: 'shell' }, { ...request, model: 'a; exit' }, { ...request, requestId: '../x' }, { ...request, cwd: 'relative' }]) {
    assert.equal(validateWorkPaneRequest(value), null);
  }
  for (const key of ['cwd', 'engine', 'text', 'purpose', 'requestId']) {
    const value = { ...request }; delete value[key];
    assert.equal(validateWorkPaneRequest(value), null);
  }
});

test('本文をシェル用に書き換えず、制御文字・空・長さだけを送信と同じ水準で拒否する', t => {
  const { request } = fixture(t);
  for (const text of ['--option', '/review', '!command', '引用「\'」と "引用"\n$(touch /tmp/unused)\n続き']) {
    assert.equal(validateWorkPaneRequest({ ...request, text }).text, text);
  }
  for (const text of ['', '  ', 'x\x1b[0m', 'x\u202ey', 'a'.repeat(4001), 'あ'.repeat(3000)]) {
    assert.equal(validateWorkPaneRequest({ ...request, text }), null);
  }
});

test('目的は一行80文字以内とし、方向制御文字を拒否する', t => {
  const { request } = fixture(t);
  for (const purpose of ['x\ny', 'x\ty', 'x\u202ey', '\u200b', 'a'.repeat(81), '']) {
    assert.equal(validateWorkPaneRequest({ ...request, purpose }), null);
  }
  // HTML の出力処理ではないため本文を削らない。表示側は textContent を使う必要がある。
  assert.equal(validateWorkPaneRequest({ ...request, purpose: '<img src=x>' }).purpose, '<img src=x>');
});

test('登録した実体とその子だけを許可し、隣接名・外向きリンク・未存在・ファイルを拒否する', t => {
  const { home, root } = fixture(t);
  const child = path.join(root, 'child'); fs.mkdirSync(child);
  const neighbor = path.join(home, 'repo-other'); fs.mkdirSync(neighbor);
  const inward = path.join(home, 'inward'); fs.symlinkSync(child, inward);
  const outward = path.join(root, 'outward'); fs.symlinkSync(neighbor, outward);
  const registered = path.join(home, 'registered'); fs.symlinkSync(root, registered);
  const file = path.join(root, 'file'); fs.writeFileSync(file, 'x');
  for (const cwd of [root, child, inward]) {
    const result = resolveWorkPaneDirectory(cwd, { searchPaths: [registered] });
    assert.equal(result.ok, true);
    assert.equal(result.directory.path, fs.realpathSync(cwd));
    assert.equal(result.directory.ino, fs.statSync(cwd).ino);
  }
  for (const cwd of [neighbor, outward, path.join(root, 'missing'), file]) {
    assert.equal(resolveWorkPaneDirectory(cwd, { searchPaths: [registered] }).ok, false);
  }
  assert.equal(resolveWorkPaneDirectory(child, { newPaneStartupDir: root }).ok, true);
});

test('登録が無い・読めない・ファイルだけの場合はホームへ倒さず登録の案内を返す', t => {
  const { home, root } = fixture(t);
  const file = path.join(home, 'file'); fs.writeFileSync(file, 'x');
  for (const options of [{}, { searchPaths: [file, path.join(home, 'missing')] }, { newPaneStartupDir: '' }]) {
    const result = resolveWorkPaneDirectory(root, options);
    assert.equal(result.reason, 'no-registered-directory');
    assert.match(result.message, /登録/);
  }
});

test('設定から検索先だけを返し、不正な形・大きさ・特殊ファイルを登録なしとして扱う', t => {
  const { home, root } = fixture(t);
  const config = path.join(home, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ workspace: { search_paths: [root] }, credential: 'private-value' }));
  assert.deepEqual(readWorkspaceSearchPaths(config), [root]);
  for (const text of ['{', 'null', '{}', JSON.stringify({ workspace: { search_paths: [root, 3] } }), 'x'.repeat(1024 * 1024 + 1)]) {
    fs.writeFileSync(config, text);
    assert.deepEqual(readWorkspaceSearchPaths(config), []);
  }
  assert.deepEqual(readWorkspaceSearchPaths(home), []);
  assert.deepEqual(readWorkspaceSearchPaths(path.join(home, 'missing')), []);
});

test('指紋は引数順に依存せず、依頼の内容の違いを区別する', t => {
  const { request } = fixture(t);
  const fingerprint = workPaneRequestFingerprint(request);
  assert.equal(workPaneRequestFingerprint(Object.fromEntries(Object.entries(request).reverse())), fingerprint);
  for (const [key, value] of Object.entries({ cwd: '/other', engine: 'codex', model: 'test-model', text: '別の依頼', purpose: '別の目的', requestId: 'another' })) {
    assert.notEqual(workPaneRequestFingerprint({ ...request, [key]: value }), fingerprint);
  }
  assert.throws(() => workPaneRequestFingerprint({ ...request, command: 'x' }), /invalid/);
});

test('検査後のリンク差し替えでパス文字列だけの起動を安全と判断しない', t => {
  const { home, root } = fixture(t);
  const target = path.join(root, 'target'); fs.mkdirSync(target);
  const outside = path.join(home, 'outside'); fs.mkdirSync(outside);
  const first = resolveWorkPaneDirectory(target, { searchPaths: [root] });
  fs.renameSync(target, path.join(root, 'original'));
  fs.symlinkSync(outside, target);
  assert.equal(first.ok, true);
  assert.equal(require('../utils/residentWorkPaneRequest').revalidateWorkPaneDirectory(first.directory), false);
  assert.equal(resolveWorkPaneDirectory(target, { searchPaths: [root] }).ok, false);
});

test('既存の送信と同じく CRLF を改行へ正規化してから起動へ渡す', t => {
  const { request } = fixture(t);
  assert.equal(validateWorkPaneRequest({ ...request, text: '一行目\r\n二行目' }).text, '一行目\n二行目');
});

test('フォルダを断る応答には次に行う確認や登録を案内する', t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'work-response-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const result of [resolveWorkPaneDirectory('/missing', { searchPaths: [root] }), resolveWorkPaneDirectory(os.tmpdir(), { searchPaths: [root] }), resolveWorkPaneDirectory(root)]) {
    assert.equal(result.ok, false); assert.ok(result.message.length > 10);
  }
});

test('登録の ~ と ~/ は両方の設定でホームへ展開し、~user は拒否する', t => {
  const { home } = fixture(t);
  const file = path.join(home, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ workspace: { search_paths: ['~', '~/Documents', '~user'] } }));
  assert.deepEqual(readWorkspaceSearchPaths(file), [os.homedir(), path.join(os.homedir(), 'Documents'), null]);
  for (const value of ['~', os.homedir()]) assert.equal(resolveWorkPaneDirectory(os.homedir(), { newPaneStartupDir: value }).ok, true);
  assert.equal(resolveWorkPaneDirectory(os.homedir(), { newPaneStartupDir: '~user' }).ok, false);
});
