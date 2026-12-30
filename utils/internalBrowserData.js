'use strict';

// アプリ内ブラウザが保存したログイン情報の扱い（issue #847）。
// まとめて消す処理と、保存済み Cookie の保存し直し（暗号化を有効にした版で一度だけ）を持つ。
// どちらも Cookie の値を扱うため、ログには件数と工程名だけを出し、例外の中身は出さない。

const fs = require('node:fs');
const path = require('node:path');

const RESAVE_MARKER_FILE = 'vk-terminals-cookie-resave.json';
// 通信とページの読み込みを待たせる最長の時間。期限の手前で保存し直しを取り消し、残りで発行済みの書き込みを待つ。
const RESAVE_TIMEOUT_MS = 10_000;
const RESAVE_CANCEL_RATIO = 0.8;
// 画面へ結果を返すまでの時間。
const CLEAR_TIMEOUT_MS = 30_000;
// この時間を過ぎても終わらない消去は、残りの工程を打ち切ったうえで、次の消去を始められるようにする。
const CLEAR_ABANDON_MS = 5 * 60_000;
// 消した後に Cookie が残っていたときに、消し直す回数の上限。
const CLEAR_COOKIE_RETRIES = 3;
// Chromium の Cookie の保存ファイルの場所（保存領域からの相対パス）。OS と版で異なる。
const COOKIE_STORE_PATHS = [['Network', 'Cookies'], ['Cookies']];
// Chromium の時刻（1601 年からのマイクロ秒）と UNIX 時刻の差（秒）。
const CHROMIUM_EPOCH_OFFSET_SECONDS = 11_644_473_600;
// 保存し直しの間に期限を迎える Cookie は、件数の比較から外す。
const EXPIRY_MARGIN_SECONDS = 60;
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
  // Secure なのに保存元が http の組は Chromium が受け付けないため、保存元の方式だけは引き継がない。
  if (!(cookie.secure && cookie.sourceScheme === 'NonSecure')) params.sourceScheme = cookie.sourceScheme;
  params.sourcePort = cookie.sourcePort;
  return params;
}

/**
 * Cookie の保存ファイルを読み取り専用で開き、件数だけを数える。値の列は取り出さない。
 *
 * @param {string} storagePath 保存領域のフォルダ
 * @returns {{kept: number, plain: number}|null} 期限内の行数と、暗号化されていない行数。ファイルが無ければ null
 * @throws 読めないとき
 */
function inspectCookieStore(storagePath) {
  const file = COOKIE_STORE_PATHS.map(parts => path.join(storagePath, ...parts)).find(candidate => fs.existsSync(candidate));
  if (!file) return null;
  const { DatabaseSync } = require('node:sqlite');
  const database = new DatabaseSync(file, { readOnly: true, timeout: 1000 });
  try {
    const threshold = BigInt(Math.floor(Date.now() / 1000) + CHROMIUM_EPOCH_OFFSET_SECONDS + EXPIRY_MARGIN_SECONDS) * 1_000_000n;
    const row = database.prepare(`SELECT
      coalesce(sum(has_expires = 0 OR expires_utc > ?), 0) AS kept,
      coalesce(sum(length(value) > 0 OR length(encrypted_value) = 0), 0) AS plain
      FROM cookies`).get(threshold);
    return { kept: Number(row.kept), plain: Number(row.plain) };
  } finally {
    database.close();
  }
}

// 完了の記録が読める形で残っているか。空や壊れたファイルは未完了として扱う。
function isResaveRecorded(markerPath) {
  try { return JSON.parse(fs.readFileSync(markerPath, 'utf8'))?.version === 1; }
  catch (_) { return false; }
}

// 完了の記録は、一時ファイルに書いてから名前を変えて確定する。
function recordResave(markerPath) {
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  const temporary = `${markerPath}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify({ version: 1 })}\n`);
  fs.renameSync(temporary, markerPath);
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
 * @param {Function} deps.isEncryptionAvailable Cookie の暗号化に使う鍵が使えるかを返す（Promise 可）
 * @param {Function} [deps.inspectStore] 保存ファイルの件数を返す
 * @param {object} [deps.log] warn を持つログ出力先
 * @returns {object} { startCookieResave, pendingCookieResave, clear, requestGuard }
 */
function createInternalBrowserData({
  getSession, WebContentsView, partition, isEncryptionAvailable, inspectStore = inspectCookieStore, log = console,
  resaveTimeoutMs = RESAVE_TIMEOUT_MS, clearTimeoutMs = CLEAR_TIMEOUT_MS, clearAbandonMs = CLEAR_ABANDON_MS,
}) {
  // 通信を待たせている間の Promise。期限が来たら、保存し直しが終わっていなくても解決する。
  let resaving = null;
  // 保存し直しの処理そのものがまだ終わっていないか。
  let resaveUnsettled = false;
  let cancelResave = () => {};
  // 実行中の消去。期限切れの応答を返した後も、処理が終わるまで残す。
  let clearing = null;
  // 応答を待っている通信と、そのうち消去より前に送ったもの（応答の Set-Cookie を取り除く）。
  const inFlight = new Set();
  const stale = new Set();

  /**
   * 保存済みの Cookie を読み出して、同じ内容で登録し直す。
   * session.cookies は区切り（CHIPS）や保存元の情報を返さないため、画面に出さないページ経由の CDP を使う。
   */
  async function resave(state, markerPath, storagePath) {
    // 暗号化の鍵が使えることを確かめてから書き換える。
    const available = await isEncryptionAvailable();
    if (state.cancelled) return;
    if (available !== true) {
      log.warn('[vk-terminals] internal browser cookie re-save skipped (encryption unavailable); will retry on next start');
      return;
    }
    const view = new WebContentsView({ webPreferences: { partition } });
    state.close = () => {
      if (!view.webContents.isDestroyed?.()) view.webContents.close({ waitForBeforeUnload: false });
    };
    try {
      await view.webContents.loadURL('about:blank');
      view.webContents.debugger.attach('1.3');
      const send = (method, params) => view.webContents.debugger.sendCommand(method, params);
      const { cookies } = await send('Network.getAllCookies');
      // 区切りを復元できない Cookie はメモリー上だけにあるもの。期限切れは登録すると消える。
      const targets = () => cookies.filter(cookie => !cookie.partitionKeyOpaque
        && (cookie.session || cookie.expires * 1000 > Date.now()));
      // 書き込みを終えたら件数を返す。取り消されたら null。
      const rewrite = async () => {
        let failed = 0;
        for (const cookie of targets()) {
          if (state.cancelled) return null;
          try {
            const result = await send('Network.setCookie', toSetCookieParams(cookie));
            if (result?.success !== true) failed++;
          } catch (_) { failed++; }
        }
        if (state.cancelled) return null;
        await getSession().cookies.flushStore();
        if (state.cancelled) return null;
        return { failed, stored: inspectStore(storagePath) };
      };

      // 書き換える前の件数を数えられたときだけ書き換える。
      await getSession().cookies.flushStore();
      if (state.cancelled) return;
      const before = inspectStore(storagePath);
      if (!before && targets().some(cookie => !cookie.session)) throw new Error('Cookie store unavailable');

      // ここから先は、終わったと確かめられるまで消去を成功にしない。
      resaveUnsettled = true;
      let result = await rewrite();
      if (!result) return;
      const lost = stored => !!before && (!stored || stored.kept < before.kept);
      // 保存ファイルから行が欠けていれば、読み出しておいた Cookie でもう一度登録する。
      if (lost(result.stored)) result = await rewrite();
      if (!result) return;
      const { failed, stored } = result;
      if (failed > 0 || lost(stored) || (stored?.plain ?? 0) > 0) {
        log.warn(`[vk-terminals] internal browser cookie re-save incomplete (failed ${failed}, not encrypted ${stored?.plain ?? 'unknown'}, of ${cookies.length}); will retry on next start`);
        return;
      }
      recordResave(markerPath);
    } finally {
      state.close();
    }
  }

  /**
   * 保存し直しがまだなら始める。終わるまで pendingCookieResave() が Promise を返し、
   * 呼び出し側はその間ページの読み込みと通信を止める（読み出した後にサイトが更新した値を、古い値で上書きしないため）。
   *
   * @returns {Promise<void>} 終了（失敗・打ち切りを含む）で解決する
   */
  function startCookieResave() {
    if (resaving) return resaving;
    let storagePath;
    let markerPath;
    try {
      storagePath = getSession().storagePath;
      if (!storagePath) return Promise.resolve();
      markerPath = path.join(storagePath, RESAVE_MARKER_FILE);
      if (isResaveRecorded(markerPath)) return Promise.resolve();
    } catch (_) {
      // 保存領域の場所が分からないときは何も書き換えず、次の起動でやり直す。
      log.warn('[vk-terminals] internal browser cookie re-save skipped; will retry on next start');
      return Promise.resolve();
    }

    const state = { cancelled: false, close: () => {} };
    cancelResave = () => { state.cancelled = true; };
    const cancelTimer = setTimeout(cancelResave, resaveTimeoutMs * RESAVE_CANCEL_RATIO);
    const work = resave(state, markerPath, storagePath).catch(() => {
      log.warn('[vk-terminals] internal browser cookie re-save failed; will retry on next start');
    }).finally(() => {
      resaveUnsettled = false;
      clearTimeout(cancelTimer);
    });
    // 応答が返らないときは、ページを閉じてから通信を再開する。
    resaving = withTimeout(work, resaveTimeoutMs, () => {
      state.cancelled = true;
      try { state.close(); } catch (_) {}
      log.warn('[vk-terminals] internal browser cookie re-save timed out; will retry on next start');
    }).finally(() => { resaving = null; });
    return resaving;
  }

  // 保存し直しの途中なら、終了（または打ち切り）を待つ Promise を返す。
  function pendingCookieResave() { return resaving; }

  async function runClear(run) {
    for (const id of inFlight) stale.add(id);
    // 消した後に古い Cookie が登録し直されないよう、保存し直しを取り消して終了を待つ。
    cancelResave();
    if (resaving) await resaving;
    const browserSession = getSession();
    let ok = true;
    // 1 つ失敗しても、残りは消す。期限切れで打ち切った後は、次の工程へ進まない。
    const attempt = async (name, step) => {
      if (run.expired) { ok = false; return undefined; }
      try { return await step(); }
      catch (_) {
        ok = false;
        log.warn(`[vk-terminals] internal browser data clear failed at ${name}`);
        return undefined;
      }
    };
    const steps = [
      ['closeAllConnections', () => browserSession.closeAllConnections()],
      ['clearData', () => browserSession.clearData({ dataTypes: CLEAR_DATA_TYPES })],
      ['clearStorageData', () => browserSession.clearStorageData()],
      ['clearAuthCache', () => browserSession.clearAuthCache()],
      ['clearCache', () => browserSession.clearCache()],
      ['closeAllConnections', () => browserSession.closeAllConnections()],
      ['flushStorageData', () => browserSession.flushStorageData()],
    ];
    for (const [name, step] of steps) await attempt(name, step);
    // Cookie が無いことを確かめてから結果を返す。
    for (let retry = 0; ; retry++) {
      await attempt('flushStore', () => browserSession.cookies.flushStore());
      const left = await attempt('verify', () => browserSession.cookies.get({}));
      if (!left || left.length === 0) break;
      if (retry === CLEAR_COOKIE_RETRIES) {
        ok = false;
        log.warn(`[vk-terminals] internal browser data clear left cookies (${left.length})`);
        break;
      }
      await attempt('clearData', () => browserSession.clearData({ dataTypes: ['cookies'] }));
    }
    // 保存し直しの書き込みが終わったと確かめられないときは、成功にしない。
    if (resaveUnsettled) ok = false;
    return { ok };
  }

  /**
   * 全サイトの Cookie・保存データ・HTTP 認証の記憶・キャッシュを消す。消している間は新しい通信を止める。
   *
   * @returns {Promise<{ok: boolean, pending?: boolean}>} 消し残した可能性があれば ok: false。
   *   処理がまだ終わっていなければ pending: true
   */
  function clear() {
    const unfinished = { ok: false, pending: true };
    if (clearing) return clearing.expired ? Promise.resolve(unfinished) : clearing.response;
    const run = { expired: false, blocking: true, response: null };
    clearing = run;
    const expire = () => { run.expired = true; run.blocking = false; };
    const release = () => {
      run.blocking = false;
      if (clearing === run) clearing = null;
    };
    const abandonTimer = setTimeout(() => { expire(); release(); }, clearAbandonMs);
    abandonTimer.unref?.();
    const work = runClear(run).catch(() => ({ ok: false })).finally(() => {
      clearTimeout(abandonTimer);
      release();
    });
    run.response = withTimeout(work, clearTimeoutMs, () => { expire(); return unfinished; });
    return run.response;
  }

  // アプリ内ブラウザの通信を扱う側（utils/internalBrowser.js）へ渡す。
  const requestGuard = {
    pending: pendingCookieResave,
    blocked: () => !!clearing?.blocking,
    sent: id => { inFlight.add(id); },
    stripsCookies: id => stale.has(id),
    finished: id => { inFlight.delete(id); stale.delete(id); },
  };

  return { startCookieResave, pendingCookieResave, clear, requestGuard };
}

module.exports = { createInternalBrowserData, toSetCookieParams, inspectCookieStore, RESAVE_MARKER_FILE, CLEAR_DATA_TYPES };
