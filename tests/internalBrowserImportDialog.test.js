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
const result = (statuses, extra = {}) => ({ ok: true, ...extra, results: Object.entries(statuses)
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
    // 未対応の形式は、読み直しても直らないためボタンを出さない。
    assert.equal(Boolean(button('もう一度読み込む')), profiles.reason !== 'unsupported');
    await click('キャンセル');
    assert.equal($('.confirm-overlay'), null);
  }
});

// 画面の切り替えと状態の変化は、常に残る 1 つの要素で読み上げる。
const spoken = $ => $('[role=status]').textContent;

test('読み込み・絞り込み 0 件・確認・取り込み中・結果を読み上げる', async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const { window, $, check, click, button } = setup({ imports: [pending] });
  const live = $('[role=status]');
  assert.match(spoken($), /読み込んでいます/);
  await settle();
  assert.equal(spoken($), 'サイトの一覧を読み込みました。');
  const search = $('.chrome-import-search');
  const type = value => { search.value = value; search.dispatchEvent(new window.Event('input')); };
  type('zzz');
  assert.equal(spoken($), '一致するサイトがありません。');
  type('');
  assert.equal(spoken($), '');
  await check('example.com');
  await click('次へ（1 サイト）');
  assert.equal(spoken($), '取り込む内容の確認');
  button('取り込む').click();
  assert.equal(spoken($), '取り込んでいます…');
  release(result({ 'example.com': 'imported' }));
  await settle();
  assert.equal(spoken($), '取り込みの結果。1 サイトを取り込みました。');
  assert.equal($('[role=status]'), live);
});

test('読めないときと 0 件のときも読み上げる', async () => {
  for (const [sites, expected] of [
    [{ ok: false, reason: 'unreadable' }, /^読み込めません。Chrome の保存ファイルを読めませんでした/],
    [{ ok: true, sites: [] }, /取り込めるサイトがありません/],
  ]) {
    const { $ } = setup({ sites: [sites] });
    await settle();
    assert.match(spoken($), expected);
  }
});

test('「もう一度読み込む」の後は、成功なら検索欄、また失敗なら新しいボタンへフォーカスを移す', async () => {
  const failed = { ok: false, reason: 'unreadable' };
  const { document, $, click, button } = setup({ sites: [failed, failed, SITES] });
  await settle();
  const first = button('もう一度読み込む');
  first.focus();
  await click('もう一度読み込む');
  assert.notEqual(button('もう一度読み込む'), first);
  assert.equal(document.activeElement, button('もう一度読み込む'));
  await click('もう一度読み込む');
  assert.equal(document.activeElement, $('.chrome-import-search'));
});

test('プロファイルの読み直しの後も、フォーカスは画面の中の次の操作先へ移る', async () => {
  const { document, $, click, button } = setup({ profiles: { ok: false, reason: 'unreadable' } });
  await settle();
  await click('もう一度読み込む');
  assert.equal(document.activeElement, button('もう一度読み込む'));
  assert.ok($('.chrome-import-modal').contains(document.activeElement));
});

test('一覧の段階でプロファイルが無くなっていたら、プロファイルの一覧から読み直す', async () => {
  const { document, $, calls, click } = setup({ sites: [{ ok: false, reason: 'profile-not-found' }, SITES] });
  await settle();
  calls.length = 0;
  await click('もう一度読み込む');
  assert.deepEqual(calls.map(([channel]) => channel),
    ['internal-browser:chrome-profiles', 'internal-browser:chrome-sites']);
  assert.ok($('select').contains(document.activeElement) || document.activeElement === $('.chrome-import-search'));
});

const failImport = async reason => {
  const context = setup({ imports: [{ ok: false, reason }] });
  await settle();
  await context.check('example.com');
  await context.click('次へ（1 サイト）');
  await context.click('取り込む');
  return context;
};
const primaries = $ => [...$('.chrome-import-actions').querySelectorAll('.chrome-import-primary')].map(node => node.textContent);

test('一覧が古くなった失敗では、取り込み直さずに読み直して選び直す', async () => {
  for (const [reason, label, channels] of [
    ['sites-changed', 'サイトを選び直す', ['internal-browser:chrome-sites']],
    ['profile-not-found', 'プロファイルを選び直す', ['internal-browser:chrome-profiles', 'internal-browser:chrome-sites']],
  ]) {
    for (const pressed of [label, '戻る']) {
      const { $, calls, click, boxes, document } = await failImport(reason);
      assert.deepEqual(primaries($), [label], reason);
      calls.length = 0;
      await click(pressed);
      assert.deepEqual(calls.map(([channel]) => channel), channels, `${reason} ${pressed}`);
      assert.equal(boxes().some(box => box.checked), false);
      assert.ok($('.chrome-import-modal').contains(document.activeElement));
    }
  }
});

test('押し直しても直らない失敗では、主ボタンも macOS の確認の手順も出さない', async () => {
  for (const reason of ['unsupported', 'restart', 'storage', 'encryption-unavailable']) {
    const { $, button, text } = await failImport(reason);
    assert.deepEqual(primaries($), [], reason);
    assert.ok(button('戻る'));
    assert.doesNotMatch(text(), /このあと macOS の確認が出ます/);
    if (reason === 'encryption-unavailable') {
      assert.match(text(), /Cookie の暗号化を使えないため、取り込みを中止しました。アプリを再起動してから、もう一度お試しください。/);
    }
  }
});

test('鍵以外の理由で中止した場合は、macOS の確認の手順を残す', async () => {
  for (const reason of ['unreadable', 'in-use', 'busy', 'clearing', 'cancelled', 'failed']) {
    const { text, $ } = await failImport(reason);
    assert.match(text(), /「常に許可」ではなく「許可」を押します/, reason);
    assert.match(text(), /「もう一度取り込む」を押すと内容をもう一度確認し、そのあと macOS の確認が出ます。/);
    assert.match(spoken($), /^中止しました。/);
  }
  for (const reason of ['key-denied', 'key-timeout']) {
    const { text } = await failImport(reason);
    assert.doesNotMatch(text(), /このあと macOS の確認が出ます/, reason);
  }
});

test('確認の画面は、アプリの確認の後に macOS の確認が出ることを伝える', async () => {
  const { check, click, text } = setup();
  await settle();
  await check('example.com');
  await click('次へ（1 サイト）');
  assert.match(text(), /「取り込む」を押すと内容をもう一度確認し、そのあと macOS の確認が出ます。/);
});

test('失敗があるときだけ、次の行動を添える', async () => {
  for (const status of ['imported', 'failed', 'no-cookies']) {
    const { check, click, text } = setup({ imports: [result({ 'example.com': status })] });
    await settle();
    await check('example.com');
    await click('次へ（1 サイト）');
    await click('取り込む');
    assert.equal(text().includes('取り込めなかったサイトは、この画面を開き直して取り込むか、アプリ内でログインしてください。'), status === 'failed');
  }
});

test('AI エージェントの注意には、選ばないでほしいサイトを続ける', async () => {
  const { text } = setup();
  await settle();
  assert.match(text(), /AI エージェントが使える可能性があります。AI に使われて困るサイトは選ばないでください。/);
});

test('上限に達したら、分けて取り込むことを表示して読み上げ、ほかのサイトは選べない', async () => {
  const { $, check, boxes, click, text } = setup({ sites: [{ ...SITES, maxSites: 2 }] });
  await settle();
  assert.match(text(), /0 サイトを選択中（全 3 サイト・1 回に 2 まで）/);
  const note = $('.chrome-import-max');
  assert.equal(note.hidden, true);
  await check('example.com', 'google.com');
  assert.equal(note.hidden, false);
  assert.match(note.textContent, /2 サイトまで.*分けて取り込んでください/);
  assert.equal(spoken($), note.textContent);
  assert.ok($('.chrome-import-list').compareDocumentPosition(note) & 4);
  assert.deepEqual(boxes().map(box => box.disabled), [true, false, false]);
  await check('google.com');
  assert.equal(note.hidden, true);
  assert.equal(spoken($), '');
  assert.deepEqual(boxes().map(box => box.disabled), [false, false, false]);
  await check('google.com');
  await click('選択を解除');
  assert.equal(note.hidden, true);
  assert.deepEqual(boxes().map(box => box.disabled), [false, false, false]);
  assert.doesNotMatch(text(), /undefined/);
});

test('サイトの総数が上限ちょうどなら、分けて取り込む案内は出さない', async () => {
  const { $, check } = setup({ sites: [{ ...SITES, maxSites: 3 }] });
  await settle();
  await check('wiki.test', 'example.com', 'google.com');
  assert.equal($('.chrome-import-max').hidden, true);
});

test('確認のサイト一覧は、名前を持ち、キーボードでスクロールできる。結果の一覧には付けない', async () => {
  const { $, check, click } = setup({ imports: [result({ 'example.com': 'imported' })] });
  await settle();
  await check('example.com');
  await click('次へ（1 サイト）');
  const list = $('.chrome-import-confirm-list');
  assert.equal(list.getAttribute('tabindex'), '0');
  assert.equal(list.getAttribute('aria-label'), '取り込むサイトの一覧');
  await click('取り込む');
  assert.equal($('.chrome-import-confirm-list'), null);
});

test('保存を確認できなかった結果は、明細・要約・読み上げのどれも言い切らず、再起動してから確かめてもらう', async () => {
  const { check, click, text, $, document } = setup({
    imports: [result({ 'example.com': 'save-unconfirmed', 'google.com': 'restore-unconfirmed' })],
  });
  await settle();
  await check('example.com', 'google.com');
  await click('次へ（2 サイト）');
  await click('取り込む');
  assert.equal(spoken($), '取り込みの結果。2 サイトは保存を確認できませんでした。');
  assert.doesNotMatch(text(), /サイトを取り込みました|サイトは取り込めませんでした|取り込みましたが|戻しましたが|元の Cookie に戻しました/);
  const rows = [...document.querySelectorAll('.chrome-import-failed')].map(node => node.textContent);
  assert.deepEqual(rows.map(row => row.split('。').slice(0, -1).join('。')), [
    '取り込んだ Cookie の保存を確認できませんでした',
    '取り込めませんでした。元の Cookie の状態が保存されたか確認できませんでした',
  ]);
  for (const row of rows) assert.match(row, /アプリを再起動してから開いて、ログイン状態を確かめ、ログインできていなければ/);
});

test('保存を確認できないサイトは「開く」を押せず、取り込んだサイトは開ける', async () => {
  for (const status of ['save-unconfirmed', 'restore-unconfirmed']) {
    const { check, click, urls, $, document } = setup({
      imports: [result({ 'example.com': status, 'google.com': 'imported' })],
    });
    await settle();
    await check('example.com', 'google.com');
    await click('次へ（2 サイト）');
    await click('取り込む');
    const open = site => document.querySelector(`[aria-label="${site} を開く"]`);
    assert.equal(open('example.com').disabled, true, status);
    open('example.com').click();
    await settle();
    assert.deepEqual(urls, [], status);
    assert.ok($('.confirm-overlay'));
    assert.equal(open('google.com').disabled, false);
    open('google.com').click();
    await settle();
    assert.deepEqual(urls, ['https://google.com/'], status);
  }
});

// 結果画面の期待結果の表。状態の記号は I=imported、N=no-cookies、F=failed、R=restore-failed、
// S=save-unconfirmed、U=restore-unconfirmed。
// R、S、U はどれかが出ると以降のサイトを書き換えないため、同時には出ない。
// restart は書き込みの応答が無かった結果（F、R、U）があるときだけで、それより後は書き換えないため S とは並ばない。
// interrupted は残りのサイトを failed にするため、F があるときだけ。
// retry は一覧の下の再試行の案内（all=全体、rest=保存を確認できなかったサイトを除く）、
// hint は「開いてもログイン済みにならない…」の案内の有無。
const RESULT_TABLE = [
  // 状態, retry, hint
  ['I', '', true],
  ['N', '', true],
  ['F', 'all', true],
  ['IN', '', true],
  ['IF', 'all', true],
  ['NF', 'all', true],
  ['INF', 'all', true],
  ['R', 'all', true],
  ['IR', 'all', true],
  ['NR', 'all', true],
  ['FR', 'all', true],
  ['INR', 'all', true],
  ['IFR', 'all', true],
  ['NFR', 'all', true],
  ['INFR', 'all', true],
  ['S', '', false],
  ['IS', '', true],
  ['NS', '', true],
  ['FS', 'rest', false],
  ['INS', '', true],
  ['IFS', 'rest', true],
  ['NFS', 'rest', true],
  ['INFS', 'rest', true],
  ['U', '', false],
  ['IU', '', true],
  ['NU', '', true],
  ['FU', 'rest', false],
  ['INU', '', true],
  ['IFU', 'rest', true],
  ['NFU', 'rest', true],
  ['INFU', 'rest', true],
];

test('結果の画面は、状態の組み合わせと再起動・中断の有無ごとに、表のとおりの行・「開く」・案内を出す', async () => {
  const statusOf = {
    I: 'imported', N: 'no-cookies', F: 'failed', R: 'restore-failed', S: 'save-unconfirmed', U: 'restore-unconfirmed',
  };
  const restoreFailed = '取り込めませんでした。アプリ内の Cookie を元に戻せなかった可能性があります。';
  const unconfirmed = 'アプリを再起動してから開いて、ログイン状態を確かめ、ログインできていなければ';
  // 行の文面と、再起動が要らないときに「開く」を押せるか。
  const rowOf = {
    I: ['取り込みました', true],
    N: ['取り込める Cookie がありませんでした。アプリ内の Cookie は変えていません', true],
    F: ['取り込めませんでした。アプリ内の Cookie は変えていません', true],
    R: [`${restoreFailed}このサイトではログインし直してください`, true],
    S: [`取り込んだ Cookie の保存を確認できませんでした。${unconfirmed}、この画面を開き直して取り込んでください`, false],
    U: [`取り込めませんでした。元の Cookie の状態が保存されたか確認できませんでした。${unconfirmed}、この画面を開き直して取り込むか、ログインし直してください`, false],
  };
  const restartRestoreFailed = `${restoreFailed}このサイトでは、アプリを再起動してからログインし直してください`;
  const except = '保存を確認できなかったサイトを除き、';
  const retry = '取り込めなかったサイトは、この画面を開き直して取り込むか、アプリ内でログインしてください。';
  const retryAfterRestart = '取り込めなかったサイトは、アプリを再起動してから、この画面を開いて取り込むか、アプリ内でログインしてください。';
  const hint = '開いてもログイン済みにならないサイトは、アプリ内でログインしてください。';
  const hintAfterRestart = 'アプリを再起動して開いてもログイン済みにならないサイトは、アプリ内でログインしてください。';
  const interruptedText = '途中で問題が起きたため、残りのサイトは取り込んでいません。';
  const restartText = 'アプリ内ブラウザのページを開くには、アプリを再起動してください。';

  for (const [codes, retryKind, hasHint] of RESULT_TABLE) {
    const restarts = /[FRU]/.test(codes) && !codes.includes('S') ? [false, true] : [false];
    const interrupts = codes.includes('F') ? [false, true] : [false];
    for (const restart of restarts) {
      for (const interrupted of interrupts) {
        const label = `${codes} restart=${restart} interrupted=${interrupted}`;
        const { check, click, document, $ } = setup({
          imports: [result(Object.fromEntries([...codes].map(code => [`${code}.test`, statusOf[code]])),
            { ...(restart ? { restart } : {}), ...(interrupted ? { interrupted } : {}) })],
        });
        await settle();
        await check('example.com');
        await click('次へ（1 サイト）');
        await click('取り込む');
        const rows = [...document.querySelectorAll('.chrome-import-rows .chrome-import-row')].map(row => [
          row.querySelector('.chrome-import-site-text').lastElementChild.textContent,
          !row.querySelector('button').disabled,
        ]);
        assert.deepEqual(rows, [...codes].map(code => [
          restart && code === 'R' ? restartRestoreFailed : rowOf[code][0],
          !restart && rowOf[code][1],
        ]), label);
        const below = [];
        if (interrupted) below.push(interruptedText);
        if (retryKind) below.push((retryKind === 'rest' ? except : '') + (restart ? retryAfterRestart : retry));
        if (hasHint) below.push(restart ? hintAfterRestart : hint);
        assert.deepEqual([...$('.chrome-import-rows').parentNode.querySelectorAll(':scope > p.chrome-import-sub')]
          .map(node => node.textContent), below, label);
        assert.equal($('.chrome-import-body .chrome-import-notice.is-warning')?.textContent,
          restart ? `注意${restartText}` : undefined, label);
        assert.equal(spoken($).includes(interruptedText), interrupted, label);
        assert.equal(spoken($).includes(restartText), restart, label);
      }
    }
  }
});

test('途中で中断した結果は、残りのサイトを取り込んでいないことを一覧の下に出して読み上げる', async () => {
  const interruptedText = '途中で問題が起きたため、残りのサイトは取り込んでいません。';
  for (const interrupted of [true, false]) {
    const { check, click, text, $ } = setup({
      imports: [result({ 'example.com': 'restore-failed', 'google.com': 'failed' }, interrupted ? { interrupted } : {})],
    });
    await settle();
    await check('example.com', 'google.com');
    await click('次へ（2 サイト）');
    await click('取り込む');
    assert.equal(text().includes(interruptedText), interrupted);
    assert.equal(spoken($).includes(interruptedText), interrupted);
    if (interrupted) {
      const list = $('.chrome-import-rows');
      const note = [...list.parentNode.children].find(node => node.textContent === interruptedText);
      assert.ok(list.compareDocumentPosition(note) & 4);
      assert.match(note.nextElementSibling.textContent, /^取り込めなかったサイトは/);
    }
  }
});

test('確認の一覧は注意の印が付くサイトを先頭に並べ、取り込む順は変えない', async () => {
  const { check, click, calls, $ } = setup({ imports: [result({ 'example.com': 'imported' })] });
  await settle();
  await check('wiki.test', 'example.com', 'google.com');
  await click('次へ（3 サイト）');
  assert.deepEqual([...$('.chrome-import-confirm-list').querySelectorAll('.chrome-import-site-name')].map(node => node.textContent),
    ['google.com', 'example.com', 'wiki.test']);
  await click('取り込む');
  assert.deepEqual(calls.at(-1)[1].sites, ['example.com', 'google.com', 'wiki.test']);
});

test('一覧に無い理由は、もう一度試す案内にする', async () => {
  const { text } = await failImport('failed');
  assert.match(text(), /うまく処理できませんでした。もう一度お試しください。直らない場合は、アプリを再起動してください。/);
});
