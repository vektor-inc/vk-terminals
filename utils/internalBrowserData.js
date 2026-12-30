'use strict';

// アプリ内ブラウザが保存したログイン情報の扱い（issue #847）。
// まとめて消す処理と、保存済み Cookie の保存し直し（暗号化を有効にした版で一度だけ）を持つ。
// どちらも Cookie の値を扱うため、ログには件数と工程名だけを出し、例外の中身は出さない。

const fs = require('node:fs');
const path = require('node:path');

const RESAVE_MARKER_FILE = 'vk-terminals-cookie-resave.json';
const RESAVE_TIMEOUT_MS = 10_000;
const CLEAR_TIMEOUT_MS = 30_000;
// 「downloads」はログイン情報ではないうえ、ダウンロード中の処理へ影響しうるため指定しない。
const CLEAR_DATA_TYPES = ['backgroundFetch', 'cache', 'cookies', 'fileSystems', 'indexedDB', 'localStorage', 'serviceWorkers', 'webSQL'];

/**
 * CDP の Network.getAllCookies が返した Cookie を、同じ属性で登録し直す Network.setCookie の引数にする。
 *
 * @param {object} cookie CDP の Cookie
 * @returns {object} Network.setCookie の引数
 */
function toSetCookieParams(cookie) {
  const host = cookie.domain.replace(/^\./, '');
  // https の URL を渡すと Secure が勝手に付くため、URL の方式は Secure 属性に合わせる。
  const params = {
    url: `${cookie.secure ? 'https' : 'http'}://${host}${cookie.path}`,
    name: cookie.name,
    value: cookie.value,
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    priority: cookie.priority,
  };
  // ドメイン無しで登録すると、そのホストだけに送る Cookie（hostOnly）のままになる。
  if (cookie.domain.startsWith('.')) params.domain = cookie.domain;
  if (cookie.sameSite) params.sameSite = cookie.sameSite;
  if (!cookie.session) params.expires = cookie.expires;
  // 埋め込み先ごとに分かれる Cookie（CHIPS）は、区切りを渡さないと区切りの無い別の Cookie が増える。
  if (cookie.partitionKey) params.partitionKey = cookie.partitionKey;
  // Secure なのに保存元が http の組は Chromium が受け付けないため、保存元の記録は引き継がない。
  if (!(cookie.secure && cookie.sourceScheme === 'NonSecure')) {
    params.sourceScheme = cookie.sourceScheme;
    params.sourcePort = cookie.sourcePort;
  }
  return params;
}

// 指定した時間で打ち切る。打ち切ったときは onTimeout の戻り値で解決する。
function withTimeout(promise, ms, onTimeout) {
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(onTimeout()), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * アプリ内ブラウザの保存データの操作を作る。
 *
 * @param {object} deps
 * @param {Function} deps.getSession アプリ内ブラウザのセッションを返す（app の ready 後にだけ呼ぶ）
 * @param {Function} deps.WebContentsView Electron の WebContentsView
 * @param {string} deps.partition アプリ内ブラウザの保存領域の名前
 * @param {object} [deps.log] warn を持つログ出力先
 * @returns {object} { startCookieResave, pendingCookieResave, clear }
 */
function createInternalBrowserData({
  getSession, WebContentsView, partition, log = console,
  resaveTimeoutMs = RESAVE_TIMEOUT_MS, clearTimeoutMs = CLEAR_TIMEOUT_MS,
}) {
  let resaving = null;
  let cancelResave = () => {};
  let clearing = null;

  /**
   * 保存済みの Cookie を読み出して、同じ内容で登録し直す。
   * session.cookies は区切り（CHIPS）や保存元の情報を返さないため、画面に出さないページ経由の CDP を使う。
   */
  async function resave(state, markerPath) {
    const view = new WebContentsView({ webPreferences: { partition } });
    state.close = () => {
      if (!view.webContents.isDestroyed?.()) view.webContents.close({ waitForBeforeUnload: false });
    };
    try {
      await view.webContents.loadURL('about:blank');
      view.webContents.debugger.attach('1.3');
      const send = (method, params) => view.webContents.debugger.sendCommand(method, params);
      const { cookies } = await send('Network.getAllCookies');
      let failed = 0;
      for (const cookie of cookies) {
        if (state.cancelled) return;
        // 区切りを復元できない Cookie はメモリー上だけにあるもの。期限切れは登録すると消える。
        if (cookie.partitionKeyOpaque || (!cookie.session && cookie.expires * 1000 <= Date.now())) continue;
        try {
          const result = await send('Network.setCookie', toSetCookieParams(cookie));
          if (result?.success !== true) failed++;
        } catch (_) { failed++; }
      }
      if (state.cancelled) return;
      // ディスクへの書き込みを待ってから、完了を記録する。
      await getSession().cookies.flushStore();
      if (failed > 0) {
        log.warn(`[vk-terminals] internal browser cookie re-save incomplete (${failed} of ${cookies.length}); will retry on next start`);
        return;
      }
      fs.mkdirSync(path.dirname(markerPath), { recursive: true });
      fs.writeFileSync(markerPath, `${JSON.stringify({ version: 1 })}\n`);
    } finally {
      state.close();
    }
  }

  /**
   * 保存し直しがまだなら始める。終わるまで pendingCookieResave() が Promise を返し、
   * 呼び出し側はその間ページの通信を止める（読み出した後にサイトが更新した値を、古い値で上書きしないため）。
   *
   * @returns {Promise<void>} 終了（失敗・打ち切りを含む）で解決する
   */
  function startCookieResave() {
    if (resaving) return resaving;
    let markerPath;
    try {
      const storagePath = getSession().storagePath;
      if (!storagePath) return Promise.resolve();
      markerPath = path.join(storagePath, RESAVE_MARKER_FILE);
      if (fs.existsSync(markerPath)) return Promise.resolve();
    } catch (_) {
      // 保存領域の場所が分からないときは何も書き換えず、次の起動でやり直す。
      log.warn('[vk-terminals] internal browser cookie re-save skipped; will retry on next start');
      return Promise.resolve();
    }

    const state = { cancelled: false, close: () => {} };
    cancelResave = () => { state.cancelled = true; };
    const work = resave(state, markerPath).catch(() => {
      log.warn('[vk-terminals] internal browser cookie re-save failed; will retry on next start');
    });
    // 応答が返らないときは、ページを閉じて書き込みを止めてから通信を再開する。
    resaving = withTimeout(work, resaveTimeoutMs, () => {
      state.cancelled = true;
      try { state.close(); } catch (_) {}
      log.warn('[vk-terminals] internal browser cookie re-save timed out; will retry on next start');
    }).finally(() => { resaving = null; });
    return resaving;
  }

  // 保存し直しの途中なら、終了を待つ Promise を返す。
  function pendingCookieResave() { return resaving; }

  async function runClear() {
    // 消した後に古い Cookie が登録し直されないよう、保存し直しを止めて終了を待つ。
    cancelResave();
    if (resaving) await resaving;
    const browserSession = getSession();
    const steps = [
      ['clearData', () => browserSession.clearData({ dataTypes: CLEAR_DATA_TYPES })],
      ['clearStorageData', () => browserSession.clearStorageData()],
      ['clearAuthCache', () => browserSession.clearAuthCache()],
      ['clearCache', () => browserSession.clearCache()],
      ['closeAllConnections', () => browserSession.closeAllConnections()],
      ['flushStore', () => browserSession.cookies.flushStore()],
      ['flushStorageData', () => browserSession.flushStorageData()],
    ];
    let ok = true;
    // 1 つ失敗しても、残りは消す。
    for (const [name, step] of steps) {
      try { await step(); }
      catch (_) { ok = false; log.warn(`[vk-terminals] internal browser data clear failed at ${name}`); }
    }
    return { ok };
  }

  /**
   * 全サイトの Cookie・保存データ・HTTP 認証の記憶・キャッシュを消す。
   *
   * @returns {Promise<{ok: boolean}>} 消し残した可能性があれば ok: false
   */
  function clear() {
    if (clearing) return clearing;
    clearing = withTimeout(runClear().catch(() => ({ ok: false })), clearTimeoutMs, () => ({ ok: false }))
      .finally(() => { clearing = null; });
    return clearing;
  }

  return { startCookieResave, pendingCookieResave, clear };
}

module.exports = { createInternalBrowserData, toSetCookieParams, RESAVE_MARKER_FILE, CLEAR_DATA_TYPES };
