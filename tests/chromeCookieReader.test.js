'use strict';
// Chrome の保存ファイルの読み取りと復号（issue #848）。データはすべて合成したもの。
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createChromeCookieReader, deriveCookieKey, toCookie, isKnownEncryption } = require('../utils/chromeCookieReader');
const { siteOfHost, cautionOfSite } = require('../utils/siteDomain');
const { PASSWORD, encrypt, writeChromeFolder } = require('./helpers/chrome-fixture');

function setup(t, profiles) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-terminals-chrome-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeChromeFolder(root, profiles);
  return { root, reader: createChromeCookieReader({ chromeDir: root }), file: path.join(root, 'Default', 'Network', 'Cookies') };
}
const one = (cookies, extra = {}) => ({ Default: { name: '仕事用', cookies, ...extra } });
const rejects = (promise, reason) => assert.rejects(promise, error => error.reason === reason);

// フォルダ内の全ファイルの中身と更新時刻。
const snapshot = directory => fs.readdirSync(directory, { recursive: true }).sort().flatMap(name => {
  const file = path.join(directory, name);
  const stat = fs.statSync(file);
  if (stat.isDirectory()) return [];
  return [[name, stat.size, stat.mtimeMs, crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')]];
});

// Chrome の代わりに、保存ファイルを開いたままにする別のプロセス。
async function holdOpen(t, file, statements) {
  const child = spawn(process.execPath, ['--experimental-sqlite', '--no-warnings', '-e', `
    const { DatabaseSync } = require('node:sqlite');
    const database = new DatabaseSync(process.argv[1]);
    database.exec(process.argv[2]);
    process.stdout.write('ready');
    setInterval(() => {}, 1000);
  `, file, statements]);
  t.after(() => child.kill('SIGKILL'));
  await new Promise((resolve, reject) => {
    child.stdout.once('data', resolve);
    child.once('exit', code => reject(new Error(`writer exited ${code}`)));
  });
}

test('読み取り先を渡さなければ、利用者の Chrome へは届かない', () => {
  assert.throws(() => createChromeCookieReader({}).listProfiles(), error => error.reason === 'chrome-not-found');
});

test('プロファイルはフォルダ名と表示名だけを返し、同じ表示名にはフォルダ名を添える', t => {
  const { reader } = setup(t, { 'Profile 1': { name: '個人用' }, Default: { name: '仕事用' }, 'Profile 2': { name: '個人用' } });
  assert.deepEqual(reader.listProfiles(), [
    { id: 'Default', name: '仕事用' },
    { id: 'Profile 1', name: '個人用（Profile 1）' },
    { id: 'Profile 2', name: '個人用（Profile 2）' },
  ]);
});

test('一覧に無いプロファイル名と、外へ出るパスは開かない', async t => {
  const { reader, root } = setup(t, one([{ host: 'a.example', name: 'id' }]));
  // Local State に外へ出る名前が書かれていても、一覧に出さない。
  const state = JSON.parse(fs.readFileSync(path.join(root, 'Local State'), 'utf8'));
  Object.assign(state.profile.info_cache, { '..': { name: 'x' }, '../Default': { name: 'y' }, 'a\\b': { name: 'z' } });
  fs.writeFileSync(path.join(root, 'Local State'), JSON.stringify(state));
  assert.deepEqual(reader.listProfiles().map(profile => profile.id), ['Default']);
  for (const id of ['..', '../Default', 'Default/../Default', 'Default/', 'Missing', '', undefined]) {
    await rejects(reader.listSites(id), 'profile-not-found');
    await rejects(reader.readCookies(id, ['a.example']), 'profile-not-found');
  }
});

test('サイトの一覧は値の列を読まず、期限切れと CHIPS だけのサイトを出さない', async t => {
  const { reader } = setup(t, one([
    { host: '.example.com', name: 'a' }, { host: 'accounts.example.com', name: 'b' },
    { host: 'session.net', name: 's', session: true },
    { host: 'old.org', name: 'o', expires: 1 },
    { host: 'chip.org', name: 'c', partition: 'https://top.example' },
  ]));
  const { DatabaseSync } = require('node:sqlite');
  const prepare = DatabaseSync.prototype.prepare;
  const queries = [];
  DatabaseSync.prototype.prepare = function (sql) { queries.push(sql); return prepare.call(this, sql); };
  t.after(() => { DatabaseSync.prototype.prepare = prepare; });
  assert.deepEqual((await reader.listSites('Default')).sort(), ['example.com', 'session.net']);
  assert.ok(queries.length);
  assert.doesNotMatch(queries.join('\n'), /encrypted_value|\bvalue\b(?! FROM meta)|\*/);
});

test('選んだサイトの行だけを読み、期限切れと CHIPS は対象外として数える', async t => {
  const { reader } = setup(t, one([
    { host: '.example.com', name: 'keep' }, { host: 'www.example.com', name: 'keep2' },
    { host: 'example.com', name: 'old', expires: 1 },
    { host: 'example.com', name: 'chip', partition: 'https://top.example' },
    { host: 'other.com', name: 'no' }, { host: 'example.com.evil.net', name: 'no2' },
  ]));
  const result = await reader.readCookies('Default', ['example.com']);
  assert.deepEqual([...result.sites.keys()], ['example.com']);
  const entry = result.sites.get('example.com');
  assert.deepEqual(entry.rows.map(row => row.name), ['keep', 'keep2']);
  assert.deepEqual([entry.expired, entry.partitioned], [1, 1]);
});

test('復号して属性を引き継ぐ。版 24 はホスト名の一致を確かめる', async t => {
  const expires = Math.floor(Date.now() / 1000) + 1000;
  const { reader } = setup(t, one([{
    host: '.example.com', name: 'id', value: 'synthetic-value', expires, sameSite: 1, priority: 2, sourceScheme: 1, sourcePort: 80,
    secure: false, httpOnly: false, cookiePath: '/p',
  }]));
  const { hostHash, sites } = await reader.readCookies('Default', ['example.com']);
  const row = sites.get('example.com').rows[0];
  const key = deriveCookieKey(PASSWORD);
  assert.deepEqual(toCookie(row, key, hostHash), {
    domain: '.example.com', name: 'id', value: 'synthetic-value', path: '/p', secure: false, httpOnly: false,
    priority: 'High', sameSite: 'Lax', session: false, expires, sourceScheme: 'NonSecure', sourcePort: 80,
  });
  const failed = error => error.reason === 'decrypt-failed' && !/synthetic/.test(`${error.message}${error.stack}${error.cause}`);
  // 別のホスト名で暗号化された値は読まない。
  const swapped = { ...row, encrypted: encrypt('synthetic-value', '.example.com', { hashedHost: '.other.com' }) };
  assert.throws(() => toCookie(swapped, key, hostHash), failed);
  assert.throws(() => toCookie(row, deriveCookieKey('wrong'), hostHash), failed);
});

test('更新時刻はマイクロ秒で読み、記録の無い行は 0 にする', async t => {
  const { reader, file } = setup(t, one([
    { host: 'a.example', name: 'a', updated: 100.000001 }, { host: 'a.example', name: 'b' },
  ]));
  const { DatabaseSync } = require('node:sqlite');
  const database = new DatabaseSync(file);
  database.exec("UPDATE cookies SET last_update_utc = 0 WHERE name = 'b'");
  database.close();
  const { sites } = await reader.readCookies('Default', ['a.example']);
  assert.deepEqual(sites.get('a.example').rows.map(row => row.updated), [100000001, 0]);
});

test('版 23 はハッシュの無い値を読み、知らない版は読まない', async t => {
  const { reader } = setup(t, one([{ host: 'a.example', name: 'id', value: 'synthetic-23' }], { version: 23 }));
  const { hostHash, sites } = await reader.readCookies('Default', ['a.example']);
  assert.equal(hostHash, false);
  assert.equal(toCookie(sites.get('a.example').rows[0], deriveCookieKey(PASSWORD), hostHash).value, 'synthetic-23');
  for (const version of [22, 25]) {
    const unknown = setup(t, one([{ host: 'a.example', name: 'id' }], { version }));
    await rejects(unknown.reader.listSites('Default'), 'unsupported');
    await rejects(unknown.reader.readCookies('Default', ['a.example']), 'unsupported');
  }
});

test('知らない暗号化の接頭辞と属性の値は、推測で読まない', () => {
  const row = { host: 'a.example', name: 'id', value: '', priority: 1, samesite: -1, sourceScheme: 2, path: '/' };
  const key = deriveCookieKey(PASSWORD);
  const unsupported = error => error.reason === 'unsupported';
  for (const prefix of ['v11', 'v20']) {
    const encrypted = encrypt('x', 'a.example', { prefix });
    assert.equal(isKnownEncryption({ encrypted }), false);
    assert.throws(() => toCookie({ ...row, encrypted }, key, true), unsupported);
  }
  const encrypted = encrypt('x', 'a.example');
  for (const broken of [{ priority: 9 }, { samesite: 9 }, { sourceScheme: 9 }]) {
    assert.throws(() => toCookie({ ...row, encrypted, ...broken }, key, true), unsupported);
  }
});

test('Chrome が無い・Local State が壊れている・保存ファイルが SQLite でないときは、理由を分ける', async t => {
  assert.throws(() => createChromeCookieReader({ chromeDir: path.join(os.tmpdir(), 'vk-terminals-no-such-chrome') }).listProfiles(),
    error => error.reason === 'chrome-not-found');
  const { reader, root, file } = setup(t, one([{ host: 'a.example', name: 'id' }]));
  fs.writeFileSync(file, 'synthetic broken file contents');
  await rejects(reader.listSites('Default'), 'unsupported');
  fs.writeFileSync(path.join(root, 'Local State'), '{broken');
  assert.throws(() => reader.listProfiles(), error => error.reason === 'unreadable');
});

test('Cookie の保存ファイルが無いプロファイルは、サイトが 0 件', async t => {
  const { reader } = setup(t, { Default: { name: '空' } });
  assert.deepEqual(await reader.listSites('Default'), []);
});

// Chrome 側のファイルは、本体も付随ファイルも変えない。
for (const [title, journal, statements, readable] of [
  ['Chrome が起動していないとき', 'DELETE', null, true],
  ['rollback journal で開かれているとき', 'DELETE', 'SELECT count(*) FROM cookies', true],
  ['排他ロックされているとき', 'DELETE', 'BEGIN EXCLUSIVE', false],
  ['WAL で終了しているとき', 'WAL', null, true],
  ['WAL で書き込み中のとき', 'WAL', 'PRAGMA wal_autocheckpoint=0; UPDATE cookies SET priority = 2', true],
  ['WAL を排他で開き、反映前の内容があるとき', 'WAL',
    'PRAGMA wal_autocheckpoint=0; PRAGMA locking_mode=EXCLUSIVE; UPDATE cookies SET priority = 2', false],
]) {
  test(`${title}、読んでもファイルを変えず、コピーも作らない`, async t => {
    const { reader, root, file } = setup(t, one([{ host: 'a.example', name: 'id' }], { journal }));
    if (statements) await holdOpen(t, file, statements);
    const before = snapshot(root);
    if (readable) {
      assert.deepEqual(await reader.listSites('Default'), ['a.example']);
      assert.equal((await reader.readCookies('Default', ['a.example'])).sites.get('a.example').rows.length, 1);
    } else {
      await rejects(reader.listSites('Default'), 'unreadable');
    }
    assert.deepEqual(snapshot(root), before);
  });
}

test('サイトは登録できるドメインでまとめ、区切りの無いホストはそのままにする', () => {
  for (const [host, site] of [
    ['accounts.example.com', 'example.com'], ['.example.com', 'example.com'], ['EXAMPLE.com', 'example.com'],
    ['a.github.io', 'a.github.io'], ['b.github.io', 'b.github.io'], ['github.io', 'github.io'],
    ['bk.mufg.jp', 'mufg.jp'], ['localhost', 'localhost'], ['intranet', 'intranet'],
    ['127.0.0.1', '127.0.0.1'], ['192.168.0.1', '192.168.0.1'], ['[::1]', '[::1]'], ['.co.jp', 'co.jp'],
  ]) assert.equal(siteOfHost(host), site, host);
});

test('注意の印は、代表的なサイトにだけ付ける', () => {
  assert.equal(cautionOfSite('google.com'), 'sso');
  assert.equal(cautionOfSite('outlook.com'), 'mail');
  assert.equal(cautionOfSite('mufg.jp'), 'bank');
  assert.equal(cautionOfSite('example.com'), null);
});
