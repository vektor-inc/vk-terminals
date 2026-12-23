'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

let activeElement = null;
function element() {
  const classes = new Set();
  return {
    children: [], dataset: {}, hidden: false, textContent: '', isConnected: true, scrolls: 0,
    classList: { toggle(name, active) { if (active) classes.add(name); else classes.delete(name); } },
    setAttribute(name, value) { this[name] = value; },
    appendChild(child) { child.parent = this; this.children.push(child); },
    remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); this.isConnected = false; },
    scrollIntoView() { this.scrolls++; },
    contains(target) { return this === target || this.children.some(child => child.contains(target)); },
    focus() { activeElement = this; },
    addEventListener(name, listener) { this[`${name}Listener`] = listener; },
    click(detail = 0) { return this.clickListener?.({ detail }); },
    querySelector(selector) {
      for (const child of this.children) {
        if (child.className?.split(' ').includes(selector.slice(1))) return child;
        const nested = child.querySelector(selector);
        if (nested) return nested;
      }
      return undefined;
    },
  };
}

function setup(showDownload = async () => true) {
  activeElement = null;
  const source = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  const handler = source.slice(source.indexOf('const internalBrowserDownloadNotices = new Map();'), source.indexOf('// ─── タブ（issue #644）'));
  const layer = element();
  const updates = [];
  const invokes = [];
  let layoutSyncs = 0;
  const toolbar = element();
  const context = {
    document: { createElement: element, querySelector: () => null, get activeElement() { return activeElement; } },
    externalUrlToastLayerEl: layer,
    requestAnimationFrame(callback) { callback(); },
    ensureExternalUrlToast: () => element(),
    syncInternalBrowserLayout() { layoutSyncs++; },
    setInternalBrowserNavigationStatus(message) { updates.push(message); },
    focusInternalBrowserToolbar() { toolbar.focus(); },
    VKIpc: { on(_channel, listener) { context.notify = listener; }, invoke: async (...args) => { invokes.push(args); return args[0] === 'internal-browser:show-download' ? showDownload() : true; } },
  };
  vm.runInNewContext(handler, context);
  return { context, layer, updates, invokes, toolbar, getLayoutSyncs: () => layoutSyncs };
}

test('並行保存は別々の通知を保ち、開始から結果へ同じ箱を更新する', () => {
  const { context, layer } = setup();
  context.notify({ status: 'started', filename: 'a'.repeat(180) + '.zip', id: 1 });
  context.notify({ status: 'started', filename: 'two.txt', id: 2 });
  context.notify({ status: 'started', filename: 'three.txt', id: 3 });
  assert.equal(layer.children.length, 3);
  assert.equal(layer.children[0].querySelector('.vk-toast-message').textContent.includes('ダウンロード中'), true);
  assert.equal(layer.children[0].querySelector('.vk-toast-show-download').hidden, true);
  assert.equal(layer.children[0].querySelector('.vk-toast-close').hidden, true);
  const first = layer.children[0];
  context.notify({ status: 'completed', filename: 'a'.repeat(180) + '.zip', id: 1 });
  context.notify({ status: 'failed', filename: 'two.txt', id: 2 });
  assert.equal(layer.children[0], first);
  assert.equal(first.querySelector('.vk-toast-show-download').hidden, false);
  assert.equal(first.querySelector('.vk-toast-close').hidden, false);
  const actions = first.querySelector('.vk-download-notice-actions');
  assert.deepEqual(actions.children.map(child => child.textContent), ['Finder で表示', '閉じる']);
  assert.equal(actions.hidden, false);
  assert.equal(layer.children[2].querySelector('.vk-download-notice-actions').hidden, true);
  assert.equal(first.dataset.downloadId, '1');
  assert.equal(layer.children[1].querySelector('.vk-toast-show-download').hidden, true);
  assert.equal(layer.children[2].querySelector('.vk-toast-message').textContent, 'three.txt をダウンロード中です。');
  first.querySelector('.vk-toast-close').click();
  assert.equal(layer.children.length, 2);
});

test('31件目は main が破棄した通知だけを画面から外し、明示的な閉じるで ID を解放する', async () => {
  const { context, layer, invokes } = setup();
  for (let id = 1; id <= 30; id++) context.notify({ status: 'completed', filename: `${id}.txt`, id });
  context.notify({ status: 'completed', filename: '31.txt', id: 31, evictedId: 1 });
  assert.equal(layer.children.length, 30);
  assert.equal(layer.children[0].dataset.downloadId, '2');
  layer.children[0].querySelector('.vk-toast-close').click(1);
  assert.equal(layer.children.length, 29);
  assert.deepEqual(invokes[0], ['internal-browser:release-download', 2]);
});

test('キーボードで閉じると隣の操作へ、最後は操作列へ移り、マウスでは動かない', () => {
  const { context, layer, toolbar } = setup();
  for (let id = 1; id <= 3; id++) context.notify({ status: 'completed', filename: `${id}.txt`, id });
  const first = layer.children[0];
  const middle = layer.children[1];
  const last = layer.children[2];
  middle.querySelector('.vk-toast-close').focus();
  middle.querySelector('.vk-toast-close').click();
  assert.equal(activeElement, last.querySelector('.vk-toast-show-download'));
  last.querySelector('.vk-toast-close').focus();
  last.querySelector('.vk-toast-close').click();
  assert.equal(activeElement, first.querySelector('.vk-toast-show-download'));
  first.querySelector('.vk-toast-close').focus();
  first.querySelector('.vk-toast-close').click();
  assert.equal(activeElement, toolbar);
  context.notify({ status: 'completed', filename: 'mouse.txt', id: 4 });
  const mouseClose = layer.children[0].querySelector('.vk-toast-close');
  mouseClose.focus();
  layer.children[0].querySelector('.vk-toast-close').click(1);
  assert.equal(activeElement, mouseClose);
});

test('拒否状態は回復操作を読み上げ、閉じると進行中だけ片付ける', () => {
  const { context, layer } = setup();
  context.notify({ status: 'started', filename: 'one.txt', id: 1 });
  context.notify({ status: 'completed', filename: 'one.txt', id: 1 });
  context.notify({ status: 'started', filename: 'two.txt', id: 2 });
  context.notify({ status: 'blocked', filename: 'three.txt' });
  assert.equal(layer.children.length, 3);
  assert.match(layer.children[2].querySelector('.vk-toast-message').textContent, /閉じて開き直してください/);
  assert.equal(layer.children[2].querySelector('.vk-toast-close').hidden, true);
  assert.equal(layer.children[2].role, 'status');
  assert.equal(layer.children[2]['aria-live'], 'polite');
  context.notify({ status: 'session-closed' });
  assert.equal(layer.children.length, 1);
  assert.equal(layer.children[0].dataset.status, 'completed');
});

test('削除できなかった部分ファイルはフォルダ確認を案内して読み上げる', () => {
  const { context, layer } = setup();
  context.notify({ status: 'started', filename: 'partial.txt', id: 1 });
  context.notify({ status: 'failed', filename: 'partial.txt', id: 1, cleanupFailed: true });
  const notice = layer.children[0];
  assert.match(notice.querySelector('.vk-toast-message').textContent, /部分ファイルを削除できませんでした。ダウンロードフォルダを確認してください/);
  assert.equal(notice.role, 'status');
  assert.equal(notice['aria-live'], 'polite');
  assert.equal(notice.querySelector('.vk-download-notice-actions').hidden, false);
  assert.equal(notice.querySelector('.vk-toast-show-download').hidden, true);
});

test('IDのない失敗は理由ごとに集約し、停止表示と保存中は残す', () => {
  const { context, layer } = setup();
  context.notify({ status: 'started', filename: 'working.txt', id: 1 });
  context.notify({ status: 'blocked' });
  for (let index = 0; index < 50; index++) context.notify({ status: 'failed', filename: `bad-${index}.txt` });
  context.notify({ status: 'failed', filename: 'partial.txt', cleanupFailed: true });
  context.notify({ status: 'failed', filename: 'second.txt', cleanupFailed: true });
  assert.equal(layer.children.length, 4);
  assert.match(layer.children[2].querySelector('.vk-toast-message').textContent, /bad-49/);
  assert.match(layer.children[3].querySelector('.vk-toast-message').textContent, /2件.*すべて確認.*second.txt/);
  assert.equal(layer.children[3].role, 'status');
  assert.equal(layer.children[3]['aria-live'], 'polite');
  context.notify({ status: 'session-closed' });
  assert.equal(layer.children.length, 2);
  layer.children[1].querySelector('.vk-toast-close').click(1);
  context.notify({ status: 'failed', filename: 'again.txt', cleanupFailed: true });
  assert.equal(layer.children[1].dataset.failureCount, '1');
  assert.match(layer.children[1].querySelector('.vk-toast-message').textContent, /again.txt/);
});

test('IDの有無が混在する部分ファイルの削除失敗を一つの通知に集約する', () => {
  const { context, layer, invokes } = setup();
  context.notify({ status: 'failed', filename: 'one.txt', cleanupFailed: true });
  const notice = layer.children[0];
  const close = notice.querySelector('.vk-toast-close');
  close.focus();
  context.notify({ status: 'started', filename: 'two.txt', id: 2 });
  context.notify({ status: 'failed', filename: 'two.txt', id: 2, cleanupFailed: true });
  assert.deepEqual(layer.children, [notice]);
  assert.match(notice.querySelector('.vk-toast-message').textContent, /2件.*ダウンロードフォルダ.*すべて確認.*two.txt/);
  assert.equal(activeElement, close);
  assert.deepEqual(invokes, []);
});

test('ブラウザを閉じる際に残った複数のID付き部分ファイルを集約し、完了IDを保持する', async () => {
  const { context, layer, invokes } = setup();
  context.notify({ status: 'completed', filename: 'saved.txt', id: 1 });
  context.notify({ status: 'started', filename: 'two.txt', id: 2 });
  context.notify({ status: 'started', filename: 'three.txt', id: 3 });
  context.notify({ status: 'started', filename: 'removed.txt', id: 4 });
  context.notify({ status: 'failed', filename: 'two.txt', id: 2, cleanupFailed: true });
  context.notify({ status: 'failed', filename: 'three.txt', id: 3, cleanupFailed: true });
  context.notify({ status: 'session-closed' });
  assert.equal(layer.children.length, 2);
  const [completed, cleanup] = layer.children;
  assert.match(cleanup.querySelector('.vk-toast-message').textContent, /2件.*ダウンロードフォルダ.*すべて確認.*three.txt/);
  assert.equal(cleanup.querySelector('.vk-toast-show-download').hidden, true);
  assert.equal(cleanup.dataset.downloadId, '');
  const finder = completed.querySelector('.vk-toast-show-download');
  const close = cleanup.querySelector('.vk-toast-close');
  close.focus();
  close.click();
  assert.equal(activeElement, finder);
  await finder.click();
  assert.deepEqual(invokes, [['internal-browser:show-download', 1]]);
});

test('Finder の失敗は該当通知に対処を表示し、閉じたブラウザでも再試行できる', async () => {
  for (const result of [false, new Error('Finder unavailable')]) {
    let attempts = 0;
    const { context, layer, updates, invokes, getLayoutSyncs } = setup(async () => {
      attempts++;
      if (attempts === 1) { if (result instanceof Error) throw result; return false; }
      return true;
    });
    context.notify({ status: 'completed', filename: 'one.txt', id: 1 });
    context.notify({ status: 'completed', filename: 'two.txt', id: 2 });
    context.notify({ status: 'session-closed' });
    const finder = layer.children[0].querySelector('.vk-toast-show-download');
    const beforeFailureSyncs = getLayoutSyncs();
    finder.focus();
    finder.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.match(layer.children[0].querySelector('.vk-toast-message').textContent, /Finder で表示できませんでした.*もう一度お試しください/);
    assert.equal(layer.children[0].role, 'status');
    assert.equal(layer.children[0]['aria-live'], 'polite');
    assert.equal(layer.children[0].dataset.downloadId, '1');
    assert.equal(layer.children[1].querySelector('.vk-toast-message').textContent, 'two.txt をダウンロードしました。');
    assert.equal(activeElement, finder);
    assert.equal(getLayoutSyncs(), beforeFailureSyncs + 1);
    assert.deepEqual(updates, []);
    finder.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(attempts, 2);
    assert.equal(layer.children[0].querySelector('.vk-toast-message').textContent, 'one.txt をダウンロードしました。');
    assert.equal(layer.children[1].querySelector('.vk-toast-message').textContent, 'two.txt をダウンロードしました。');
    assert.equal(getLayoutSyncs(), beforeFailureSyncs + 2);
    assert.equal(activeElement, finder);
    assert.equal(invokes.some(([channel]) => channel === 'internal-browser:release-download'), false);
  }
});

test('Finder の応答が逆順でも最新操作の結果を表示する', async () => {
  for (const earlierFails of [true, false]) {
    const replies = [];
    const { context, layer, getLayoutSyncs } = setup(() => new Promise((resolve, reject) => replies.push({ resolve, reject })));
    context.notify({ status: 'completed', filename: 'saved.txt', id: 1 });
    const notice = layer.children[0];
    const finder = notice.querySelector('.vk-toast-show-download');
    finder.focus();
    const earlier = finder.click();
    const later = finder.click();
    replies[1].resolve(earlierFails);
    await later;
    const label = notice.querySelector('.vk-toast-message');
    if (earlierFails) assert.equal(label.textContent, 'saved.txt をダウンロードしました。');
    else assert.match(label.textContent, /Finder で表示できませんでした/);
    const latestMessage = label.textContent;
    const syncs = getLayoutSyncs();
    if (earlierFails) replies[0].reject(new Error('Finder unavailable'));
    else replies[0].resolve(true);
    await earlier;
    assert.equal(label.textContent, latestMessage);
    assert.equal(getLayoutSyncs(), syncs);
    assert.equal(finder.hidden, false);
    assert.equal(activeElement, finder);
  }
});

test('閉じた通知への Finder の遅延応答を無視する', async () => {
  let reply;
  const { context, layer, invokes, getLayoutSyncs } = setup(() => new Promise(resolve => { reply = resolve; }));
  context.notify({ status: 'completed', filename: 'saved.txt', id: 1 });
  const notice = layer.children[0];
  const pending = notice.querySelector('.vk-toast-show-download').click();
  notice.querySelector('.vk-toast-close').click();
  const syncs = getLayoutSyncs();
  reply(false);
  await pending;
  assert.equal(layer.children.length, 0);
  assert.equal(notice.querySelector('.vk-toast-message').textContent, 'saved.txt をダウンロードしました。');
  assert.equal(getLayoutSyncs(), syncs);
  assert.deepEqual(invokes, [['internal-browser:show-download', 1], ['internal-browser:release-download', 1]]);
});

test('結果通知の上限は30件で、古い完了IDを解放し重要案内を優先する', async () => {
  const { context, layer, invokes } = setup();
  context.notify({ status: 'failed', filename: 'partial.txt', cleanupFailed: true });
  for (let id = 1; id <= 31; id++) context.notify({ status: 'completed', filename: `${id}.txt`, id });
  assert.equal(layer.children.length, 30);
  assert.match(layer.children[0].querySelector('.vk-toast-message').textContent, /ダウンロードフォルダを確認/);
  assert.deepEqual(invokes.slice(0, 2).map(([, id]) => id), [1, 2]);
  assert.equal(layer.children.at(-1).dataset.downloadId, '31');
});

test('最新通知だけを見せ、古い通知の操作中はスクロールを奪わない', () => {
  const { context, layer } = setup();
  context.notify({ status: 'completed', filename: 'one.txt', id: 1 });
  assert.equal(layer.children[0].scrolls, 1);
  layer.children[0].querySelector('.vk-toast-show-download').focus();
  context.notify({ status: 'completed', filename: 'two.txt', id: 2 });
  assert.equal(layer.children[1].scrolls, 0);
  activeElement = null;
  context.notify({ status: 'failed', filename: 'bad.txt' });
  assert.equal(layer.children[2].scrolls, 1);
});

test('モーダル中の最新更新を保持し、取り除かれたら残った通知へ戻す', () => {
  const { context, layer } = setup();
  activeElement = null;
  context.document.querySelector = () => ({});
  context.notify({ status: 'started', filename: 'one.txt', id: 1 });
  context.notify({ status: 'completed', filename: 'two.txt', id: 2 });
  context.notify({ status: 'completed', filename: 'one.txt', id: 1 });
  assert.deepEqual(layer.children.map(notice => notice.scrolls), [0, 0]);
  assert.equal(vm.runInNewContext('latestInternalBrowserDownloadKey', context), 'download-1');
  layer.children[0].querySelector('.vk-toast-close').click(1);
  assert.equal(vm.runInNewContext('latestInternalBrowserDownloadKey', context), 'download-2');
});

// 集約と Finder 失敗の共存を実装の通知描画で確かめ、寸法・操作は E2E に残す。
test('集約された削除失敗と Finder の失敗を同じ通知で読み上げる', async () => {
  const { context, layer } = setup(async () => false);
  context.notify({ status: 'failed', filename: 'first.txt', cleanupFailed: true });
  context.notify({ status: 'failed', filename: 'second.txt', cleanupFailed: true });
  context.notify({ status: 'completed', filename: 'saved.txt', id: 1 });
  assert.equal(layer.children.length, 2);
  const [cleanup, completed] = layer.children;
  assert.match(cleanup.querySelector('.vk-toast-message').textContent, /2件/);
  assert.match(cleanup.querySelector('.vk-toast-message').textContent, /すべて確認してください/);
  context.notify({ status: 'session-closed' });
  const finder = completed.querySelector('.vk-toast-show-download');
  finder.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(completed.querySelector('.vk-toast-message').textContent, /Finder で表示できませんでした/);
  assert.match(completed.querySelector('.vk-toast-message').textContent, /もう一度お試しください/);
  assert.equal(completed['aria-live'], 'polite');
  assert.equal(finder.hidden, false);
  assert.equal(completed.querySelector('.vk-download-notice-actions').hidden, false);
  assert.equal(layer.children.length, 2);
  assert.equal(layer.children[0], cleanup);
});
