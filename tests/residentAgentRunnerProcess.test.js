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
      if (message.id === 2) process.stdout.write(JSON.stringify({ id: 2, result: { model: 'gpt-5' } }) + '\\n');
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
