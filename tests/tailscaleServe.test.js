const { test } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeMobilePublicUrl, parseTailscaleServeStatus, createTailscaleServeDetector } = require('../utils/tailscaleServe');
const { coerceFieldValue } = require('../settingsTargets');

function status(proxy = 'http://127.0.0.1:13847', port = 443, route = '/', https = true) {
  return { TCP: { [port]: { HTTPS: https } }, Web: { [`mac.tail1234.ts.net:${port}`]: { Handlers: { [route]: { Proxy: proxy } } } } };
}

test('公開 URL は HTTP(S) のオリジンに正規化し、不正な値を保存しない', () => {
  assert.equal(normalizeMobilePublicUrl(' https://mac.example:8443/path?q=x#hash '), 'https://mac.example:8443');
  for (const input of ['javascript:alert(1)', 'invalid', {}, null, '']) assert.equal(normalizeMobilePublicUrl(input), '');
  const field = { key: 'mobilePublicUrl', type: 'text' };
  assert.equal(coerceFieldValue(field, 'ftp://example.com').ok, false);
  assert.deepEqual(coerceFieldValue(field, '  '), { ok: true, value: '' });
  assert.deepEqual(coerceFieldValue(field, 'https://mac.example/path'), { ok: true, value: 'https://mac.example' });
});

test('典型 JSON と localhost・ポート単体の転送から公開アドレスを取得する', () => {
  for (const proxy of ['http://127.0.0.1:13847', 'http://localhost:13847', '127.0.0.1:13847', '13847', 'http://[::1]:13847']) {
    assert.equal(parseTailscaleServeStatus(JSON.stringify(status(proxy)), 13847), 'https://mac.tail1234.ts.net');
  }
});

test('該当なし・別ポート・ルート以外・不正 JSON・危険なホストは検出しない', () => {
  for (const input of ['invalid', null, {}, status('13848'), status('13847', 443, '/app'), status('http://remote.example:13847'), status('http://127.0.0.1:13847/path'), { Web: { 'evil@mac.example:443': {} } }]) {
    assert.equal(parseTailscaleServeStatus(input, 13847), '');
  }
});

test('443 以外と HTTP のポートを JSON に従って扱う', () => {
  assert.equal(parseTailscaleServeStatus(status('13847', 8443), 13847), 'https://mac.tail1234.ts.net:8443');
  assert.equal(parseTailscaleServeStatus(status('13847', 8080, '/', false), 13847), 'http://mac.tail1234.ts.net:8080');
  assert.equal(parseTailscaleServeStatus(status('13847', 443, '/', false), 13847), 'http://mac.tail1234.ts.net:443');
});

test('検出は固定引数とタイムアウトを使い、同時要求と失敗をキャッシュする', async () => {
  let calls = 0;
  let clock = 0;
  const detect = createTailscaleServeDetector({ now: () => clock, run: (command, args, options, callback) => {
    calls++;
    assert.equal(command, 'tailscale');
    assert.deepEqual(args, ['serve', 'status', '--json']);
    assert.equal(options.timeout, 3000);
    callback(new Error('timeout'));
  } });
  assert.deepEqual(await Promise.all([detect(13847), detect(13847)]), ['', '']);
  assert.equal(calls, 1);
  clock = 45001;
  await detect(13847);
  assert.equal(calls, 2);
  const disabled = createTailscaleServeDetector({ disabled: true, run: () => assert.fail('実行しない') });
  assert.equal(await disabled(13847), '');
});

test('不正な転送先が先にあっても、後続の有効な公開先を探す', () => {
  const input = status();
  input.Web = { 'broken.example:443': { Handlers: { '/': { Proxy: 'invalid:port' } } }, ...input.Web };
  assert.equal(parseTailscaleServeStatus(input, 13847), 'https://mac.tail1234.ts.net');
});

test('成功結果をキャッシュし、PATH に無い場合だけアプリ同梱コマンドを試す', async () => {
  const commands = [];
  const detect = createTailscaleServeDetector({ exists: () => true, run: (command, _args, _options, callback) => {
    commands.push(command);
    if (commands.length === 1) callback(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    else callback(null, JSON.stringify(status()));
  } });
  assert.equal(await detect(13847), process.platform === 'darwin' ? 'https://mac.tail1234.ts.net' : '');
  await detect(13847);
  assert.deepEqual(commands, process.platform === 'darwin' ? ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'] : ['tailscale']);
});

// 保存時と読み込み時に同じ検証を適用する。
test('公開 URL の検証を既存の URL 検証にそろえる', () => {
  const field = { key: 'mobilePublicUrl', type: 'text' };
  for (const input of ['https://good.example\\@other.example', 'https://good.example@other.example', 'https://user:pass@mac.example', 'https://mac.exa\nmple', 'https://mac.example/a b', 'https://mac.example/\u007f', 'https:mac.example', 'http:///mac.example']) {
    assert.equal(normalizeMobilePublicUrl(input), '');
    assert.equal(coerceFieldValue(field, input).ok, false);
  }
});

test('Funnel のホストを除外し、後続の serve ホストを探す', () => {
  const input = status();
  input.AllowFunnel = { 'mac.tail1234.ts.net:443': true };
  assert.equal(parseTailscaleServeStatus(input, 13847), '');
  input.Web['private.tail1234.ts.net:443'] = input.Web['mac.tail1234.ts.net:443'];
  assert.equal(parseTailscaleServeStatus(input, 13847), 'https://private.tail1234.ts.net');
  input.AllowFunnel['mac.tail1234.ts.net:443'] = false;
  assert.equal(parseTailscaleServeStatus(input, 13847), 'https://mac.tail1234.ts.net');
});

// 実コマンドを使わずに、出力上限と終了後の PID 保護を確かめる。
test('実行器は出力を返し、完了後の中止で終了済み PID に送信しない', async () => {
  const { runTailscaleCommand } = require('../utils/tailscaleServe');
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const controller = new AbortController();
  const child = new EventEmitter();
  Object.assign(child, { pid: 123, stdout: new PassThrough(), stderr: new PassThrough() });
  const result = new Promise(resolve => runTailscaleCommand('tailscale', ['serve', 'status', '--json'], {
    timeout: 3000, maxBuffer: 1024, signal: controller.signal,
  }, (error, stdout) => resolve({ error, stdout }), {
    spawnProcess: (_command, _args, options) => {
      assert.equal(options.detached, true);
      return child;
    }, platform: 'darwin', kill: () => assert.fail('終了済み PID へ送らない'),
  }));
  child.stdout.write('公開設定');
  child.emit('exit', 0);
  child.emit('close', 0);
  assert.deepEqual(await result, { error: null, stdout: '公開設定' });
  controller.abort();
});

test('実行器は stdout と stderr の上限超過でグループを停止する', async () => {
  const { runTailscaleCommand } = require('../utils/tailscaleServe');
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  for (const output of ['stdout', 'stderr']) {
    const child = new EventEmitter();
    Object.assign(child, { pid: 123, stdout: new PassThrough(), stderr: new PassThrough() });
    const signals = [];
    const result = new Promise(resolve => runTailscaleCommand('tailscale', [], {
      timeout: 3000, maxBuffer: 4,
    }, error => resolve(error), {
      spawnProcess: () => child, platform: 'darwin', kill: (...args) => signals.push(args),
    }));
    child[output].write('12345');
    assert.match((await result).message, /output too large/);
    assert.deepEqual(signals, [[-123, 'SIGKILL']]);
  }
});

test('Windows の中止はプロセス自身を終了し、POSIX グループへ送信しない', async () => {
  const { runTailscaleCommand } = require('../utils/tailscaleServe');
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const controller = new AbortController();
  const child = new EventEmitter();
  let killed = 0;
  Object.assign(child, { pid: 123, stdout: new PassThrough(), stderr: new PassThrough(), kill: signal => {
    assert.equal(signal, 'SIGKILL');
    killed++;
  } });
  const result = new Promise(resolve => runTailscaleCommand('tailscale', [], {
    timeout: 3000, maxBuffer: 1024, signal: controller.signal,
  }, error => resolve(error), {
    spawnProcess: (_command, _args, options) => {
      assert.equal(options.detached, false);
      return child;
    }, platform: 'win32', kill: () => assert.fail('グループには送らない'),
  }));
  controller.abort();
  assert.match((await result).message, /aborted/);
  assert.equal(killed, 1);
});

test('中止済みの検出器はコマンドを起動しない', async () => {
  const controller = new AbortController();
  controller.abort();
  const detect = createTailscaleServeDetector({ signal: controller.signal, run: () => assert.fail('起動しない') });
  assert.equal(await detect(13847), '');
});

test('exit 済みで close 待ちでも、終了済み PID のグループへ送信しない', async () => {
  const { runTailscaleCommand } = require('../utils/tailscaleServe');
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const controller = new AbortController();
  const child = new EventEmitter();
  Object.assign(child, { pid: 123, stdout: new PassThrough(), stderr: new PassThrough() });
  const result = new Promise(resolve => runTailscaleCommand('tailscale', [], {
    timeout: 3000, maxBuffer: 1024, signal: controller.signal,
  }, error => resolve(error), {
    spawnProcess: () => child, platform: 'darwin', kill: () => assert.fail('終了済み PID へ送らない'),
  }));
  // 子が出力パイプを保持する場合も、exit を受け取った PID は再利用しない。
  child.emit('exit', 0);
  controller.abort();
  assert.match((await result).message, /aborted/);
});
