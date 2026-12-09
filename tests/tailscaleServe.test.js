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
