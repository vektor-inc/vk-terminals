'use strict';
// ランナーを実際の子プロセスとして動かし、PATH 上の偽の codex と、最初の取得だけ失敗するプロセス表で
// 「最初のプロセス表の取得が失敗 → 既定モデルの問い合わせ（app-server）の応答待ち → 本体の起動」を再現する。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const RUNNER = path.resolve(__dirname, '../utils/residentAgentRunner.js');
const UUID = '11111111-1111-4111-8111-111111111111';

// 最初の listProcessTable だけ失敗させる（本物の ps は PATH ではなく絶対パスで呼ばれるため、モジュールの差し替えで再現する）。
const PRELOAD = `
const fs = require('node:fs');
const lifecycle = require(${JSON.stringify(path.resolve(__dirname, '../utils/agentLifecycle.js'))});
const original = lifecycle.listProcessTable;
const counter = process.env.FAKE_DIR + '/ps-calls';
lifecycle.listProcessTable = async () => {
  fs.appendFileSync(counter, 'x');
  if (fs.statSync(counter).size === 1) throw new Error('ps timeout');
  return original();
};
`;

// 偽の codex。app-server は、結果ファイルが書かれる（書かれなければ一定時間たつ）まで応答を止め、そのときの結果ファイルの有無を記録する。
const FAKE_CODEX = `#!/usr/bin/env node
const fs = require('node:fs');
const dir = process.env.FAKE_DIR;
const result = process.env.FAKE_RESULT;
const calls = () => { try { return fs.statSync(dir + '/ps-calls').size; } catch { return 0; } };
if (process.argv[2] === 'app-server') {
  let buffer = '';
  process.stdin.on('data', data => {
    buffer += data;
    let end;
    while ((end = buffer.indexOf('\\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
      if (message.id === 1) {
        const started = Date.now();
        const timer = setInterval(() => {
          if (fs.existsSync(result) || Date.now() - started > 2500) {
            clearInterval(timer);
            fs.writeFileSync(dir + '/app-server.json', JSON.stringify({ resultExists: fs.existsSync(result), psCalls: calls() }));
            process.stdout.write(JSON.stringify({ id: 1, result: {} }) + '\\n');
          }
        }, 10);
      }
      if (message.id === 2) process.stdout.write(JSON.stringify({ id: 2, result: { model: 'gpt-5', activePermissionProfile: { id: JSON.parse(process.argv.find(a => a.startsWith('default_permissions=')).slice('default_permissions='.length)), extends: null }, sandbox: { type: 'readOnly' }, approvalPolicy: 'never' } }) + '\\n');
    }
  });
} else {
  fs.writeFileSync(dir + '/main-started', String(process.pid));
  const timer = setInterval(() => { if (fs.existsSync(dir + '/stop')) { clearInterval(timer); process.exit(0); } }, 10);
}
`;

const until = async (condition, label, ms = 20000) => {
  const limit = Date.now() + ms;
  while (Date.now() < limit) { const value = condition(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('timeout: ' + label);
};
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

test('最初のプロセス表の取得が失敗しても、CLI の起動前には結果ファイルを書かず、起動後に起動時刻を保存する', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-runner-')));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'codex'), FAKE_CODEX, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'preload.js'), PRELOAD);
  const file = path.join(dir, 'launch.json');
  const result = file + '.result';
  fs.writeFileSync(file, JSON.stringify({ engine: 'codex', model: '', conversationId: UUID, token: 'token-1', instructionsFile: path.join(dir, 'instructions.md') }), { mode: 0o600 });
  const child = spawn(process.execPath, ['-r', path.join(dir, 'preload.js'), RUNNER, file], {
    env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, FAKE_DIR: dir, FAKE_RESULT: result }, stdio: 'ignore',
  });
  const exited = new Promise(resolve => child.on('exit', resolve));
  try {
    await until(() => fs.existsSync(path.join(dir, 'main-started')), '本体の CLI の起動');
    // 一時的な app-server がランナーの子として動いている間は、結果ファイルが無い（生存と判定されない）。
    assert.deepEqual(readJson(path.join(dir, 'app-server.json')).resultExists, false);
    // 起動後は、ランナーが取り直して起動時刻を保存する。
    const saved = await until(() => { const value = readJson(result); return value?.lstart ? value : null; }, '起動時刻の保存');
    assert.equal(saved.pid, child.pid);
    assert.equal(saved.exited, false);
    assert.equal(saved.token, 'token-1');
    assert.equal(saved.conversationId, UUID);
    fs.writeFileSync(path.join(dir, 'stop'), '');
    await exited;
    assert.equal(readJson(result).exited, true);
  } finally {
    child.kill('SIGKILL');
    try { process.kill(Number(fs.readFileSync(path.join(dir, 'main-started'), 'utf8')), 'SIGKILL'); } catch { /* 終了済み */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 結果ファイルの保存が一時的に失敗する（ディスク容量不足など）状況を、rename の失敗で再現する。
// 実行中（CLI の起動後）と、CLI の終了を書く段階で、それぞれ2回だけ失敗させる。
const FAILING_SAVE_PRELOAD = PRELOAD + `
const renameSync = fs.renameSync;
const bump = name => { const file = process.env.FAKE_DIR + '/fail-' + name; fs.appendFileSync(file, 'x'); return fs.statSync(file).size; };
fs.renameSync = (from, to) => {
  if (String(to).endsWith('.result')) {
    const phase = fs.existsSync(process.env.FAKE_DIR + '/stop') ? 'exit' : fs.existsSync(process.env.FAKE_DIR + '/main-started') ? 'run' : null;
    if (phase && bump(phase) <= 2) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
  }
  return renameSync(from, to);
};
`;

test('結果ファイルの保存が一時的に失敗しても、起動時刻と終了の記録を書き終えるまで再試行し、ランナーは落ちない', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-runner-')));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'codex'), FAKE_CODEX, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'preload.js'), FAILING_SAVE_PRELOAD);
  const file = path.join(dir, 'launch.json');
  const result = file + '.result';
  fs.writeFileSync(file, JSON.stringify({ engine: 'codex', model: '', conversationId: UUID, token: 'token-2', instructionsFile: path.join(dir, 'instructions.md') }), { mode: 0o600 });
  const child = spawn(process.execPath, ['-r', path.join(dir, 'preload.js'), RUNNER, file], {
    env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, FAKE_DIR: dir, FAKE_RESULT: result }, stdio: 'ignore',
  });
  const exited = new Promise(resolve => child.on('exit', code => resolve(code)));
  try {
    await until(() => fs.existsSync(path.join(dir, 'main-started')), '本体の CLI の起動');
    // 起動時刻は取れていても、保存に失敗した周期のあとも、書き込みだけを再試行して保存し終える。
    const saved = await until(() => { const value = readJson(result); return value?.lstart ? value : null; }, '起動時刻の保存', 15000);
    assert.equal(saved.pid, child.pid);
    assert.equal(fs.statSync(path.join(dir, 'fail-run')).size, 3);
    // CLI の終了の記録が保存に失敗しても、ランナーは落ちず、再試行して exited を書く。
    fs.writeFileSync(path.join(dir, 'stop'), '');
    assert.equal(await exited, 0);
    const final = readJson(result);
    assert.equal(final.exited, true);
    assert.equal(final.reason, 'cli-exited');
    assert.equal(fs.statSync(path.join(dir, 'fail-exit')).size, 3);
  } finally {
    child.kill('SIGKILL');
    try { process.kill(Number(fs.readFileSync(path.join(dir, 'main-started'), 'utf8')), 'SIGKILL'); } catch { /* 終了済み */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// #784: 全経路で、確認できた権限だけを本体の起動へ渡す。
const CHECK_CODEX = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2), dir = process.env.FAKE_DIR, mode = process.env.CHECK_MODE;
const record = { args, cwd: process.cwd(), pid: process.pid, tmux: process.env.TMUX, electron: process.env.ELECTRON_RUN_AS_NODE };
if (args[0] !== 'app-server') { fs.writeFileSync(dir + '/main.json', JSON.stringify(record)); process.exit(0); }
fs.writeFileSync(dir + '/check.json', JSON.stringify(record));
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (mode === 'exit') return process.exit(0);
  if (mode === 'timeout') return;
  if (mode === 'error' || (mode === 'thread-error' && request.id === 2)) return console.log(JSON.stringify({ id: request.id, error: { code: -1, message: 'unavailable' } }));
  if (mode === 'non-json-only') return console.log('{');
  if (mode === 'non-json-then-ok') console.log('startup notice');
  if (mode === 'malformed') return console.log('null');
  if (request.id === 1) return console.log(JSON.stringify({ id: 1, result: {} }));
  if (request.id !== 2) return;
  fs.writeFileSync(dir + '/request.json', JSON.stringify(request));
  const profile = JSON.parse(args.find(a => a.startsWith('default_permissions=')).slice('default_permissions='.length));
  const result = { activePermissionProfile: { id: profile, extends: null }, sandbox: { type: 'readOnly' }, approvalPolicy: 'never', model: 'gpt-5.4' };
  if (mode === 'id') result.activePermissionProfile.id = 'other';
  if (mode === 'extends') result.activePermissionProfile.extends = ':read-only';
  if (mode === 'sandbox') result.sandbox.type = 'workspaceWrite';
  if (mode === 'approval') result.approvalPolicy = 'on-request';
  if (mode === 'missing') delete result.activePermissionProfile;
  if (mode === 'model') delete result.model;
  console.log(JSON.stringify({ id: 2, result }));
});
`;
async function checkedLaunch(t, route, mode) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-launch-check-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'codex'), CHECK_CODEX, { mode: 0o755 });
  // タイムアウトの境界だけを短縮し、本体と同じエラー経路を通す。
  fs.writeFileSync(path.join(dir, 'timer.js'), "const original = global.setTimeout; global.setTimeout = (fn, ms, ...args) => original(fn, ms === 15000 && ['timeout', 'non-json-only'].includes(process.env.CHECK_MODE) ? 1500 : ms, ...args);");
  const file = path.join(dir, 'launch.json');
  const config = { engine: 'codex', model: route === 'new' ? 'gpt-5.4' : '', instructionsFile: path.join(dir, 'role.md'), token: UUID,
    conversationId: ['resume', 'definition', 'summary', 'rollback'].includes(route) ? UUID : null,
    definitionChanged: route === 'definition', handoffFile: route === 'handoff' ? path.join(dir, 'text.handoff') : null };
  fs.writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  const child = spawn(process.execPath, ['-r', path.join(dir, 'timer.js'), RUNNER, file], {
    cwd: dir, env: { ...process.env, PATH: dir + path.delimiter + process.env.PATH, FAKE_DIR: dir, CHECK_MODE: mode, TMUX: 'unused', TMUX_PANE: 'unused' }, stdio: 'ignore',
  });
  t.after(() => child.kill('SIGKILL'));
  await new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', resolve); });
  const checked = readJson(path.join(dir, 'check.json'));
  assert.ok(checked);
  assert.throws(() => process.kill(checked.pid, 0), { code: 'ESRCH' });
  assert.equal(checked.cwd, dir);
  assert.equal(checked.tmux, undefined);
  assert.equal(checked.electron, undefined);
  assert.ok(!checked.args.some(a => a.includes('mcp_servers')));
  return { dir, file, checked, state: readJson(file + '.result'), main: readJson(path.join(dir, 'main.json')) };
}
for (const route of ['new', 'resume', 'definition', 'summary', 'handoff', 'rollback']) {
  for (const mode of ['ok', 'id', 'extends', 'sandbox', 'approval', 'error', 'thread-error', 'exit', 'timeout', 'malformed', 'non-json-only', 'non-json-then-ok', 'missing']) {
    test(`Codex 起動前確認: ${route} / ${mode}`, async t => {
      const result = await checkedLaunch(t, route, mode);
      if (!['ok', 'non-json-then-ok'].includes(mode)) {
        assert.equal(result.main, null);
        assert.equal(result.state.reason, 'restriction-unconfirmed');
        return;
      }
      assert.ok(result.main);
      const permissionArguments = result.checked.args.slice(1);
      for (let i = 0; i < permissionArguments.length; i += 2) assert.ok(result.main.args.some((arg, n, args) => arg === permissionArguments[i] && args[n + 1] === permissionArguments[i + 1]));
      assert.equal(readJson(path.join(result.dir, 'request.json')).params.ephemeral, true);
      assert.equal(readJson(result.file).permissionProfile, undefined);
      const next = await checkedLaunch(t, route, mode);
      assert.notEqual(next.checked.args[2], result.checked.args[2]);
    });
  }
}
for (const route of ['new', 'resume', 'handoff']) {
  test(`既定モデルの確認: ${route}`, async t => {
    const result = await checkedLaunch(t, route, 'model');
    assert.equal(Boolean(result.main), route !== 'resume');
  });
}

for (const exists of [true, false]) {
  test(`#839: 起動票の resumeFolder が${exists ? 'あれば、起動前の確認と CLI をそのフォルダで開く' : '無ければ、CLI が見つからない失敗にせず起動しない'}`, async t => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-resume-folder-')));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'codex'), CHECK_CODEX, { mode: 0o755 });
    const folder = path.join(dir, 'work');
    if (exists) fs.mkdirSync(folder);
    const file = path.join(dir, 'launch.json');
    fs.writeFileSync(file, JSON.stringify({ engine: 'codex', model: 'gpt-5.4', instructionsFile: path.join(dir, 'role.md'), token: UUID, conversationId: null, resumeFolder: folder }), { mode: 0o600 });
    const child = spawn(process.execPath, [RUNNER, file], { cwd: dir, env: { ...process.env, PATH: dir + path.delimiter + process.env.PATH, FAKE_DIR: dir, CHECK_MODE: 'ok' }, stdio: 'ignore' });
    t.after(() => child.kill('SIGKILL'));
    await new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', resolve); });
    if (!exists) {
      assert.equal(readJson(file + '.result').reason, 'launch-failed');
      assert.equal(readJson(path.join(dir, 'main.json')), null);
      return;
    }
    assert.equal(readJson(path.join(dir, 'check.json')).cwd, folder);
    assert.equal(readJson(path.join(dir, 'main.json')).cwd, folder);
  });
}

test('Codex が見つからない場合は CLI の案内を保つ', async () => {
  const { checkCodexLaunch } = require('../utils/residentAgentRunner');
  await assert.rejects(checkCodexLaunch({ cwd: os.tmpdir(), env: { PATH: '/nonexistent' }, permissionArguments: [], permissionProfile: 'vkt_resident_' + 'a'.repeat(32) }), { code: 'ENOENT' });
});

// 控えのフォルダから起動する経路。偽の CLI は、cwd を書き残す。vanish の段階では、起動の直前に控えのフォルダを消す。
const FAKE_RESUME_CLI = `#!/usr/bin/env node
const fs = require('node:fs');
const dir = process.env.FAKE_DIR;
const vanish = () => {
  if (process.env.VANISH === '1') fs.rmSync(dir + '/work', { recursive: true, force: true });
  // 'link' は、フォルダを移し、同じ場所に移し先へのリンクを置く。
  if (process.env.VANISH === 'link' && !fs.lstatSync(dir + '/work').isSymbolicLink()) { fs.renameSync(dir + '/work', dir + '/moved'); fs.symlinkSync(dir + '/moved', dir + '/work'); }
};
const args = process.argv.slice(2);
if (args[0] === '--help') { vanish(); process.stdout.write('--system-prompt-snapshot'); }
else if (args[0] === 'app-server') {
  let buffer = '';
  process.stdin.on('data', data => {
    buffer += data;
    let end;
    while ((end = buffer.indexOf('\\n')) >= 0) {
      const message = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
      if (message.id === 1) process.stdout.write(JSON.stringify({ id: 1, result: {} }) + '\\n');
      if (message.id === 2) { vanish(); process.stdout.write(JSON.stringify({ id: 2, result: { model: 'gpt-5', activePermissionProfile: { id: JSON.parse(args.find(a => a.startsWith('default_permissions=')).slice('default_permissions='.length)), extends: null }, sandbox: { type: 'readOnly' }, approvalPolicy: 'never' } }) + '\\n'); }
    }
  });
} else fs.writeFileSync(dir + '/main.json', JSON.stringify({ cwd: process.cwd(), command: process.argv[1], path: process.env.PATH }));
`;

async function launchResume(t, { engine, install, searchPath, vanish = false, resume = true, linked = false, movedBefore = false }) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vk-resume-cli-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const folder = path.join(dir, 'work');
  fs.mkdirSync(path.join(folder, 'bin'), { recursive: true });
  // install: 'folder' は作業フォルダの bin、'root' は作業フォルダ直下、'outside' は作業フォルダの外の bin。
  if (install) {
    const target = install === 'root' ? folder : path.join(install === 'folder' ? folder : dir, 'bin');
    fs.mkdirSync(target, { recursive: true });
    const file = path.join(target, engine);
    if (linked) {
      const real = path.join(dir, 'real-cli');
      fs.writeFileSync(real, FAKE_RESUME_CLI, { mode: 0o755 });
      fs.symlinkSync(real, file);
    } else fs.writeFileSync(file, FAKE_RESUME_CLI, { mode: 0o755 });
  }
  const file = path.join(dir, 'launch.json');
  fs.writeFileSync(file, JSON.stringify({ engine, model: engine === 'codex' ? 'gpt-5.4' : '', instructionsFile: path.join(dir, 'role.md'), token: UUID, conversationId: null, sessionId: engine === 'claude' ? UUID : null, resumeFolder: resume ? folder : undefined }), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'role.md'), 'role');
  if (movedBefore) { fs.renameSync(folder, path.join(dir, 'moved')); fs.symlinkSync(path.join(dir, 'moved'), folder); }
  const PATH = [...(searchPath === undefined ? [path.join(dir, 'bin')] : [searchPath.replace('@BIN@', path.join(dir, 'bin'))]), path.dirname(process.execPath)].join(path.delimiter);
  const child = spawn(process.execPath, [RUNNER, file], { cwd: resume ? dir : folder, env: { ...process.env, PATH, FAKE_DIR: dir, VANISH: vanish === 'link' ? 'link' : vanish ? '1' : '' }, stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  await new Promise((resolve, reject) => { child.on('error', reject); child.on('exit', resolve); });
  let main = null;
  try { main = JSON.parse(fs.readFileSync(path.join(dir, 'main.json'), 'utf8')); } catch { /* 起動していない。 */ }
  return { folder, main, result: JSON.parse(fs.readFileSync(file + '.result', 'utf8')) };
}

for (const engine of ['claude', 'codex']) {
  for (const [searchPath, install] of [['', 'root'], ['.', 'root'], ['./bin', 'folder']]) {
    for (const resume of [true, false]) {
      test(`#839: PATH の要素「${searchPath}」だけから見つかる ${engine} は cli-missing（${resume ? '控えのフォルダ' : '現在のフォルダ'}）`, { skip: process.platform === 'win32' }, async t => {
        const { main, result } = await launchResume(t, { engine, install, searchPath, resume });
        assert.equal(main, null);
        assert.equal(result.reason, 'cli-missing');
      });
    }
  }
  test(`#839: ${engine} は PATH の絶対パスのフォルダのシンボリックリンクから起動し、子の PATH は絶対パスの要素だけにする`, { skip: process.platform === 'win32' }, async t => {
    const searchPath = ['', '.', './bin', path.join(os.tmpdir(), 'vk-none'), '@BIN@'].join(path.delimiter);
    const { folder, main, result } = await launchResume(t, { engine, install: 'outside', linked: true, searchPath });
    assert.equal(result.reason, 'cli-exited');
    assert.equal(main.cwd, folder);
    assert.ok(main.path.split(path.delimiter).every(item => path.isAbsolute(item)), main.path);
  });
}

for (const engine of ['claude', 'codex']) {
  test(`#839: ${engine} の事前確認のあとに控えのフォルダが無くなったら、再試行できる起動の失敗にする`, { skip: process.platform === 'win32' }, async t => {
    const { main, result } = await launchResume(t, { engine, install: 'outside', vanish: true });
    assert.equal(main, null);
    assert.equal(result.reason, 'launch-failed');
  });
}

for (const engine of ['claude', 'codex']) {
  for (const [when, options] of [['起動の前', { movedBefore: true }], ['起動前の確認を待つ間', { vanish: 'link' }]]) {
    test(`#839 A65: ${when}に控えのフォルダが別の実パスへ向いたら、${engine} を起動せず launch-failed にする`, { skip: process.platform === 'win32' }, async t => {
      const { main, result } = await launchResume(t, { engine, install: 'outside', ...options });
      assert.equal(main, null);
      assert.equal(result.reason, 'launch-failed');
    });
  }
}
