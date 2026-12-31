'use strict';
// Chrome のログイン状態を取り込む画面（issue #848）。
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { createImportDialog } = require('../renderer/internalBrowserImportDialog');
const { createEscapeLayerStack } = require('../renderer/escapeLayer');

const settle = () => new Promise(resolve => setImmediate(resolve));
const PROFILES = { ok: true, profiles: [{ id: 'Default', name: '仕事用' }, { id: 'Profile 1', name: '個人用' }] };
const SITES = { ok: true, sites: [
  { site: 'wiki.test', caution: null, inApp: false, open: true },
  { site: 'example.com', caution: null, inApp: true, open: false },
  { site: 'google.com', caution: 'sso', inApp: false, open: false },
] };
const result = statuses => ({ ok: true, results: Object.entries(statuses)
  .map(([site, status]) => ({ site, status, url: `https://${site}/` })) });

function setup({ profiles = PROFILES, sites = [SITES], imports = [], opened = [{ result: 'opened' }] } = {}) {
  const { window } = new JSDOM('<button id="opener">⋯</button>');
  const { document } = window;
  const calls = [];
  const urls = [];
  const open = createImportDialog({
    document,
    focusTraps: { activate: (_modal, { initialFocus }) => { initialFocus.focus(); return () => {}; } },
    escapeLayers: createEscapeLayerStack(document),
    canRestoreFocus: element => element.isConnected,
    maxTabs: () => 10,
    openUrl: async url => { urls.push(url); return opened.shift(); },
    invoke: async (channel, argument) => {
      calls.push([channel, argument]);
      if (channel === 'internal-browser:chrome-profiles') return profiles;
      if (channel === 'internal-browser:chrome-sites') return sites.length > 1 ? sites.shift() : sites[0];
      return imports.shift();
    },
  });
  open(document.getElementById('opener'));
  const $ = selector => document.querySelector(selector);
  const text = () => $('.chrome-import-modal').textContent;
  const button = label => [...document.querySelectorAll('button')].find(node => node.textContent === label);
  const click = async label => { button(label).click(); await settle(); };
  const boxes = () => [...document.querySelectorAll('.chrome-import-list input[type=checkbox]')];
  const check = async (...names) => {
    for (const box of boxes()) if (names.includes(box.value)) box.click();
    await settle();
  };
  const escape = () => document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  return { window, document, calls, urls, $, text, button, click, boxes, check, escape };
}

test('最初はどれも選ばれず、すべて選択は置かない。注意文と AI エージェントの注意を一覧の上に出す', async () => {
  const { text, boxes, button, $ } = setup();
  await settle();
  assert.deepEqual(boxes().map(box => box.checked), [false, false, false]);
  assert.equal(button('すべて選択'), undefined);
  assert.equal(button('次へ').disabled, true);
  assert.match(text(), /銀行・メール・共通ログインのサイトは/);
  assert.match(text(), /ペインで動く AI エージェントが使える可能性があります/);
  assert.match(text(), /0 サイトを選択中（全 3 サイト）/);
  assert.match(text(), /注意: 共通ログイン/);
  assert.match(text(), /アプリ内に Cookie あり/);
  const notice = $('.chrome-import-notice');
  assert.ok(notice.compareDocumentPosition($('.chrome-import-list')) & 4);
  assert.deepEqual([...$('.chrome-import-list').querySelectorAll('[role=group]')].map(node => node.getAttribute('aria-label')),
    ['アプリ内ブラウザで開いているサイト', 'そのほかのサイト（名前順）']);
});

test('絞り込みと「選択中だけ表示」で選択は変わらず、解除できる', async () => {
  const { window, $, boxes, check, click, button, text } = setup();
  await settle();
  await check('google.com');
  const search = $('.chrome-import-search');
  search.value = 'EXAM';
  search.dispatchEvent(new window.Event('input'));
  const shown = () => boxes().filter(box => !box.closest('label').hidden).map(box => box.value);
  assert.deepEqual(shown(), ['example.com']);
  assert.match(text(), /1 サイトを選択中（全 3 サイト）/);
  search.value = '';
  search.dispatchEvent(new window.Event('input'));
  await click('選択中だけ表示');
  assert.deepEqual(shown(), ['google.com']);
  await click('選択を解除');
  assert.deepEqual(shown(), ['wiki.test', 'example.com', 'google.com']);
  assert.equal(button('次へ').disabled, true);
});

test('プロファイルを変えると選択を解除し、そのプロファイルの一覧を読む', async () => {
  const { window, $, calls, check, button } = setup({ sites: [SITES, { ok: true, sites: [] }] });
  await settle();
  await check('google.com');
  const select = $('select');
  select.value = 'Profile 1';
  select.dispatchEvent(new window.Event('change'));
  await settle();
  assert.deepEqual(calls.at(-1), ['internal-browser:chrome-sites', 'Profile 1']);
  assert.match($('.chrome-import-modal').textContent, /このプロファイルには、取り込めるサイトがありません/);
  assert.equal(button('次へ').disabled, true);
});

test('確認の画面に置き換わるサイトと手順を出し、戻っても選択が残る', async () => {
  const { check, click, text, boxes, calls } = setup();
  await settle();
  await check('google.com', 'example.com');
  await click('次へ（2 サイト）');
  assert.match(text(), /仕事用 から取り込む 2 サイト/);
  assert.match(text(), /注意: 共通ログイン。ほかのサイトにもログインできる状態になります/);
  assert.match(text(), /アプリ内の今のログイン状態は置き換わります/);
  assert.match(text(), /「常に許可」ではなく「許可」を押します/);
  assert.equal(calls.some(([channel]) => channel === 'internal-browser:chrome-import'), false);
  await click('戻る');
  assert.deepEqual(boxes().filter(box => box.checked).map(box => box.value), ['example.com', 'google.com']);
});

test('取り込んでいる間は閉じられず、結果を 1 回だけ受け取る', async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const { check, click, escape, $, calls, button, text } = setup({ imports: [pending] });
  await settle();
  await check('example.com');
  await click('次へ（1 サイト）');
  button('取り込む').click();
  button('取り込んでいます…').click();
  escape();
  assert.ok($('.confirm-overlay'));
  assert.equal(button('戻る').disabled, true);
  assert.equal($('.chrome-import-close').disabled, true);
  release(result({ 'example.com': 'imported' }));
  await settle();
  assert.deepEqual(calls.filter(([channel]) => channel === 'internal-browser:chrome-import'),
    [['internal-browser:chrome-import', { profileId: 'Default', sites: ['example.com'] }]]);
  assert.match(text(), /1 サイトを取り込みました。/);
  assert.doesNotMatch(text(), /ログインしました/);
  assert.equal(button('ログイン情報を消す'), undefined);
  escape();
  assert.equal($('.confirm-overlay'), null);
});

test('拒否されたら理由とやり直し方を出し、もう一度取り込める', async () => {
  for (const [reason, expected] of [['key-denied', /使用が許可されなかった/], ['key-timeout', /応答がなかった/]]) {
    const { check, click, text, button, calls } = setup({ imports: [{ ok: false, reason }, result({ 'example.com': 'imported' })] });
    await settle();
    await check('example.com');
    await click('次へ（1 サイト）');
    await click('取り込む');
    assert.match(text(), /中止しました/);
    assert.match(text(), expected);
    assert.match(text(), /「もう一度取り込む」を押し/);
    assert.ok(button('戻る'));
    await click('もう一度取り込む');
    assert.match(text(), /1 サイトを取り込みました/);
    assert.equal(calls.filter(([channel]) => channel === 'internal-browser:chrome-import').length, 2);
  }
});

test('OS の確認で取りやめたら、何も知らせずに確認の画面に戻る', async () => {
  const { check, click, text, button } = setup({ imports: [{ ok: false, reason: 'declined' }] });
  await settle();
  await check('example.com');
  await click('次へ（1 サイト）');
  await click('取り込む');
  assert.doesNotMatch(text(), /中止しました/);
  assert.ok(button('取り込む'));
});

test('一部が失敗した結果は件数とサイトごとの理由を出し、開けないときは案内する', async () => {
  const { check, click, text, document, urls, $ } = setup({
    imports: [result({ 'example.com': 'failed', 'google.com': 'imported' })], opened: [{ result: 'limit' }, { result: 'opened' }],
  });
  await settle();
  await check('example.com', 'google.com');
  await click('次へ（2 サイト）');
  await click('取り込む');
  assert.match(text(), /1 サイトを取り込みました。1 サイトは取り込めませんでした。/);
  assert.match(text(), /取り込めませんでした。アプリ内の Cookie は変えていません/);
  assert.match(text(), /アプリ内でログインしてください/);
  const open = () => document.querySelector('[aria-label="google.com を開く"]');
  open().click();
  await settle();
  assert.match($('.chrome-import-limit').textContent, /タブは 10 個まで/);
  assert.ok($('.confirm-overlay'));
  open().click();
  await settle();
  assert.deepEqual(urls, ['https://google.com/', 'https://google.com/']);
  assert.equal($('.confirm-overlay'), null);
});

test('再起動が必要な結果では案内を出し、「開く」は押せない', async () => {
  const { check, click, text, document, urls } = setup({ imports: [{ ...result({ 'example.com': 'restore-failed' }), restart: true }] });
  await settle();
  await check('example.com');
  await click('次へ（1 サイト）');
  await click('取り込む');
  assert.match(text(), /アプリを再起動してください/);
  const open = document.querySelector('[aria-label="example.com を開く"]');
  assert.equal(open.disabled, true);
  open.click();
  assert.deepEqual(urls, []);
});

test('Chrome が無い・読めないときは理由と読み直しを出し、閉じられる', async () => {
  for (const [profiles, expected] of [
    [{ ok: false, reason: 'chrome-not-found' }, /Chrome のデータが見つかりません/],
    [{ ok: false, reason: 'unsupported' }, /対応していないため/],
    [{ ok: false, reason: 'unreadable' }, /Chrome を終了してから/],
  ]) {
    const { text, button, click, $ } = setup({ profiles });
    await settle();
    assert.match(text(), expected);
    assert.ok(button('もう一度読み込む'));
    await click('キャンセル');
    assert.equal($('.confirm-overlay'), null);
  }
});
