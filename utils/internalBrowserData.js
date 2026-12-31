'use strict';

// アプリ内ブラウザが保存したログイン情報の扱い（issue #847）。
// まとめて消す処理と、保存済み Cookie の保存し直し（暗号化を有効にした版で一度だけ）を持つ。
// どちらも Cookie の値を扱うため、ログには件数と工程名だけを出し、例外の中身は出さない。

const fs = require('node:fs');
const path = require('node:path');

const RESAVE_MARKER_FILE = 'vk-terminals-cookie-resave.json';
// 同じ保存領域を使うプロセスの間で、共有と占有を取るためのファイル。中身は書かない。
const STORAGE_LOCK_FILE = 'vk-terminals-internal-browser.lock';
// 共有を取れないときに、取り直す間隔。
const STORAGE_WAIT_MS = 200;
// 別のプロセスの処理を待っていることを画面に出すまでの時間。
const STORAGE_NOTICE_MS = 3_000;
// 鍵の準備の確認で、暗号化して戻す文字列。
const ENCRYPTION_PROBE = 'vk-terminals-encryption-probe';
// 通信とページの読み込みを待たせる時間。期限の手前で保存し直しを取り消し、残りで発行済みの書き込みを待つ。
// 発行済みの書き込みが返っていなければ、返るまで待たせる。
const RESAVE_TIMEOUT_MS = 10_000;
const RESAVE_CANCEL_RATIO = 0.8;
// 画面へ結果を返すまでの時間。
const CLEAR_TIMEOUT_MS = 30_000;
// この時間を過ぎても終わらない消去は、画面の案内をアプリの再起動に切り替える。
const CLEAR_RESTART_AFTER_MS = 5 * 60_000;
// 消した後に Cookie が残っていたときに、消し直す回数の上限。
const CLEAR_COOKIE_RETRIES = 3;
// Chrome からの取り込みで、ブラウザの内部の呼び出し 1 回を待つ時間。
const IMPORT_COMMAND_TIMEOUT_MS = 10_000;
// ページと Service Worker の停止を待つ時間。
const PAGE_STOP_TIMEOUT_MS = 3_000;
// Chromium の Cookie の保存ファイルの場所（保存領域からの相対パス）。OS と版で異なる。
const COOKIE_STORE_PATHS = [['Network', 'Cookies'], ['Cookies']];
// Chromium の時刻（1601 年からのマイクロ秒）と UNIX 時刻の差（秒）。
const CHROMIUM_EPOCH_OFFSET_SECONDS = 11_644_473_600;
// 保存元の方式の、CDP の値と保存ファイルの値の対応。
const SOURCE_SCHEMES = { Unset: 0, NonSecure: 1, Secure: 2 };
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

// Cookie を見分ける項目（ホスト、名前、パス、区切り、保存元の方式とポート）。値は含めない。
function cookieKey(host, name, cookiePath, topLevelSite, hasCrossSiteAncestor, sourceScheme, sourcePort) {
  return JSON.stringify([host, name, cookiePath, topLevelSite || '', topLevelSite ? !!hasCrossSiteAncestor : null,
    Number(sourceScheme), Number(sourcePort)]);
}
const keyWithScheme = (cookie, sourceScheme) => cookieKey(cookie.domain, cookie.name, cookie.path,
  cookie.partitionKey?.topLevelSite, cookie.partitionKey?.hasCrossSiteAncestor,
  SOURCE_SCHEMES[sourceScheme], cookie.sourcePort);
// 登録した後に保存ファイルへ入る値にそろえる。保存元の方式を渡さない Cookie は、登録先（https）の方式になる。
const keyOfCookie = cookie => keyWithScheme(cookie, toSetCookieParams(cookie).sourceScheme ?? 'Secure');

/**
 * 登録し直す Cookie を、順に並べて返す。行が暗号化されていないか、行が無い Cookie を選ぶ。
 * 暗号化されていない行のうち、対応する Cookie が分からないものがあれば、残りの Cookie も後に続ける。
 *
 * @param {object[]} cookies 登録できる Cookie
 * @param {string[]} missing 行があるはずなのに無い Cookie を見分ける項目
 * @param {Set<string>} plainKeys 暗号化されていない行を見分ける項目
 * @returns {object[]} 登録する順の Cookie
 */
function cookiesToResave(cookies, missing, plainKeys) {
  const lost = new Set(missing);
  const unmatched = new Set(plainKeys);
  const selected = [];
  const rest = [];
  for (const cookie of cookies) {
    // 行は登録し直す前の保存元の方式を持つ。登録した後の方式の行も同じ Cookie とする。
    const keys = [keyWithScheme(cookie, cookie.sourceScheme), keyOfCookie(cookie)];
    const plain = keys.filter(key => plainKeys.has(key));
    for (const key of plain) unmatched.delete(key);
    (plain.length || lost.has(keys[1]) ? selected : rest).push(cookie);
  }
  return unmatched.size ? [...selected, ...rest] : selected;
}

/**
 * Cookie の保存ファイルを読み取り専用で開き、件数と Cookie を見分ける項目を読む。値の列は取り出さない。
 *
 * @param {string} storagePath 保存領域のフォルダ
 * @returns {{valid: number, plain: number, keys: Set<string>, plainKeys: Set<string>}|null} 期限内の行数、
 *   暗号化されていない行数、期限内の永続 Cookie の行を見分ける項目、暗号化されていない行を見分ける項目。
 *   ファイルが無ければ null
 * @throws 読めないとき
 */
function inspectCookieStore(storagePath) {
  const file = COOKIE_STORE_PATHS.map(parts => path.join(storagePath, ...parts)).find(candidate => fs.existsSync(candidate));
  if (!file) return null;
  const { DatabaseSync } = require('node:sqlite');
  const database = new DatabaseSync(file, { readOnly: true, timeout: 1000 });
  try {
    const now = BigInt(Math.floor(Date.now() / 1000) + CHROMIUM_EPOCH_OFFSET_SECONDS) * 1_000_000n;
    // 暗号化されていない行の条件。値の列は長さだけを調べる。
    const unencrypted = 'length(value) > 0 OR length(encrypted_value) = 0';
    const counts = database.prepare(`SELECT
      coalesce(sum(has_expires = 0 OR expires_utc > ?), 0) AS valid,
      coalesce(sum(${unencrypted}), 0) AS plain
      FROM cookies`).get(now);
    const keysWhere = (condition, ...values) => new Set(database.prepare(`SELECT host_key, name, path,
      top_frame_site_key, has_cross_site_ancestor, source_scheme, source_port FROM cookies WHERE ${condition}`)
      .all(...values).map(row => cookieKey(row.host_key, row.name, row.path,
        row.top_frame_site_key, row.has_cross_site_ancestor, row.source_scheme, row.source_port)));
    return {
      valid: Number(counts.valid),
      plain: Number(counts.plain),
      keys: keysWhere('has_expires <> 0 AND expires_utc > ?', now),
      plainKeys: keysWhere(unencrypted),
    };
  } finally {
    database.close();
  }
}

// ロックに使う SQLite のファイル 1 つ分。取引を開いたままにすることで、ロックを持ち続ける。
function createSqliteHold(getPath) {
  let database = null;
  const end = () => {
    try { database?.exec('ROLLBACK'); } catch (_) { /* 取引が無いときは何もしない */ }
  };
  const close = () => {
    end();
    try { database?.close(); } catch (_) { /* 開けなかったときは何もしない */ }
    database = null;
  };
  const take = statements => {
    try {
      if (!database) {
        const file = getPath();
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const { DatabaseSync } = require('node:sqlite');
        database = new DatabaseSync(file);
      }
      for (const statement of statements) database.exec(statement);
      return 'ok';
    } catch (error) {
      const busy = error?.errcode === 5 || /locked|busy/i.test(error?.message);
      // 使用中以外の失敗は、次に開き直せるように閉じる。
      if (busy) end();
      else close();
      return busy ? 'busy' : 'error';
    }
  };
  return { take, end, close };
}

/**
 * 保存領域の共有と占有を扱う。共有はアプリ内ブラウザを使う間、占有は保存し直しと消去の間に持つ。
 * 共有と占有の切り替えは、切り替え用のファイルを占有できたプロセスだけが行う。
 * 取ったプロセスが終了すると OS が解放する。
 *
 * @param {Function} getPath 排他に使うファイルのパスを返す
 * @returns {object} share() と occupy() は 'ok' / 'busy'（別のプロセスが持っている） / 'error' を返す。
 *   held() は持っている種類、close() はすべて手放す
 */
function createStorageLock(getPath) {
  const storage = createSqliteHold(getPath);
  const switching = createSqliteHold(() => `${getPath()}.switch`);
  let mode = null;
  const share = () => {
    if (mode) return 'ok';
    const result = storage.take(['BEGIN', 'SELECT count(*) FROM sqlite_master']);
    if (result === 'ok') {
      mode = 'shared';
      switching.end();
    }
    return result;
  };
  // 切り替え用は、共有を取り直せたときに share() が放す。
  const restore = () => {
    storage.end();
    mode = null;
    return share();
  };
  return {
    share,
    // 切り替え用を取れなければ、共有を保ったまま占有をあきらめる。
    occupy() {
      if (mode === 'exclusive') return 'ok';
      const shared = share();
      if (shared !== 'ok') return shared;
      const turn = switching.take(['BEGIN EXCLUSIVE']);
      if (turn !== 'ok') return turn;
      storage.end();
      mode = null;
      const result = storage.take(['BEGIN EXCLUSIVE']);
      if (result === 'ok') mode = 'exclusive';
      else restore();
      return result;
    },
    // 占有を手放して共有に戻る。
    unoccupy: () => (mode === 'exclusive' ? restore() : share()),
    held: () => mode,
    close() {
      mode = null;
      storage.close();
      switching.close();
    },
  };
}

/**
 * Cookie の暗号化に使う鍵が使えるかを、固定の文字列を暗号化して戻して確かめる。
 *
 * @param {object} safeStorage Electron の safeStorage
 * @returns {Promise<boolean>} 戻した文字列が一致したら true
 */
async function canEncrypt(safeStorage) {
  try {
    const encrypted = await safeStorage.encryptStringAsync(ENCRYPTION_PROBE);
    const { result } = await safeStorage.decryptStringAsync(encrypted);
    return result === ENCRYPTION_PROBE;
  } catch (_) {
    return false;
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

// 条件が満たされるまで待つ。時間内に満たされなければ例外にする。
async function waitUntil(condition, ms) {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error('timeout');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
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
 * @param {object} [deps.tabs] タブのページを閉じる suspend()（開いていた数を返す）と、読み込み直す resume()
 * @param {Function} [deps.getPages] アプリ内ブラウザの保存領域を使っている webContents の一覧を返す
 * @param {Function} [deps.inspectStore] 保存ファイルの中身を確かめる
 * @param {Function} deps.getLockPath 共有と占有に使うファイルのパスを返す（セッションを作らずに呼べること）
 * @param {Function} [deps.onStalledChange] 画面の案内の種類が変わったときに呼ぶ
 * @param {Function} [deps.onClearStateChange] 途中経過を返した消去の状態が変わったときに呼ぶ。
 *   引数は clear() の戻り値の形に実行の番号（runId）を加えたもの
 * @param {object} [deps.log] warn を持つログ出力先
 * @returns {object} { onStorageReady, startCookieResave, pendingCookieResave, clear, beginImport, stopImport, requestGuard }
 */
function createInternalBrowserData({
  getSession, WebContentsView, partition, isEncryptionAvailable, inspectStore = inspectCookieStore, log = console,
  tabs = { suspend: () => 0, resume: () => {} }, getPages = () => [],
  resaveTimeoutMs = RESAVE_TIMEOUT_MS, clearTimeoutMs = CLEAR_TIMEOUT_MS, clearRestartAfterMs = CLEAR_RESTART_AFTER_MS,
  pageStopTimeoutMs = PAGE_STOP_TIMEOUT_MS, storageWaitMs = STORAGE_WAIT_MS, storageNoticeMs = STORAGE_NOTICE_MS,
  getLockPath, onStalledChange = () => {}, onClearStateChange = () => {},
  importCommandTimeoutMs = IMPORT_COMMAND_TIMEOUT_MS,
}) {
  // このプロセスが専用のセッションを使ってよいかは、ここの状態だけで決める。
  // ページの読み込み・通信・画面の案内は、すべてこの状態を見る。
  const lock = createStorageLock(getLockPath);
  // 保存し直しを実行している間の Promise と、実行中の消去（期限切れの応答を返した後も、終わるまで残す）。
  let resaving = null;
  let cancelResave = () => {};
  let clearing = null;
  // Chrome からの取り込み（issue #848）。受け付けてから終わるまでと、Cookie を書き換えている間。
  let importJob = null;
  let importing = false;
  let quitting = false;
  // 消去の実行ごとの番号。画面は、表示中の実行の状態だけを受け取る。
  let clearRuns = 0;
  // 応答を待っている Cookie の書き込み（同時に 1 件）と、結果が分からなくなった書き込みがあるか。
  let writing = null;
  let writeUnknown = false;
  const writeReturned = () => Promise.resolve(writing).catch(() => {});
  // 保存し直しが期限を過ぎても、書き込みの応答を待っているか。
  let overdue = false;
  // 共有の取り直し。取り直しに失敗した理由と、待ちが長引いているか。
  let poll = null;
  let noticeTimer = null;
  let waitedLong = false;
  let lockFailed = false;
  // 共有を取れた後に呼ぶ処理（登録の順）と、それを呼んでいる間か。
  const readyQueue = [];
  let preparing = false;

  // 画面に出す案内の種類。'restart'（再起動してほしい） / 'waiting'（別のアプリの処理待ち） / null。
  const notice = () => {
    if (writeUnknown || (overdue && writing)) return 'restart';
    if (lock.held()) return null;
    if (lockFailed) return 'restart';
    return waitedLong ? 'waiting' : null;
  };
  let shownNotice = null;
  let changed;
  let wake = () => {};
  // 状態を変えたら呼ぶ。待っている側に確かめ直させ、案内が変われば画面へ知らせる。
  function update() {
    const previous = wake;
    changed = new Promise(resolve => { wake = resolve; });
    previous();
    const current = notice();
    if (current === shownNotice) return;
    shownNotice = current;
    try { onStalledChange(); }
    catch (_) { log.warn('[vk-terminals] internal browser state notification failed'); }
  }
  update();

  // 通信を待たせるのは、共有が無い間と保存し直しの間、Chrome からの取り込みの間、書き込みの結果が分からない間。
  const networkHeld = () => !lock.held() || !!resaving || importing || writeUnknown;
  // ページの読み込みは、消去の間も待たせる。
  const pageHeld = () => networkHeld() || !!clearing;
  async function until(held) {
    while (held()) await changed;
  }

  // 共有を取る。取れなければ、取れるまで取り直し続ける。
  function acquire() {
    const result = lock.share();
    lockFailed = result === 'error';
    if (result === 'ok') {
      clearInterval(poll);
      clearTimeout(noticeTimer);
      poll = null;
      waitedLong = false;
      // 待っている読み込みと通信を確かめ直させる前に、準備を済ませる。
      prepare();
    } else if (!poll) {
      poll = setInterval(acquire, storageWaitMs);
      poll.unref?.();
      noticeTimer = setTimeout(() => { waitedLong = true; update(); }, storageNoticeMs);
      noticeTimer.unref?.();
    }
    update();
    return result;
  }

  // 共有を持っている間だけ順に進め、途中で失ったら残りは取り直すまで待つ。
  function prepare() {
    if (preparing) return;
    preparing = true;
    while (lock.held() && readyQueue.length) {
      const ready = readyQueue.shift();
      try { ready(); }
      catch (_) { log.warn('[vk-terminals] internal browser setup failed'); }
    }
    preparing = false;
  }

  // 専用のセッションを作る処理は、ここへ渡す。共有を持っていればすぐ呼び、無ければ取れた後に登録の順で呼ぶ。
  function onStorageReady(ready) {
    readyQueue.push(ready);
    acquire();
  }

  // 保存し直しと消去の前に占有を取る。共有を持っていないときは、占有を試みない。
  function occupyStorage() {
    const shared = acquire();
    if (shared !== 'ok') return shared;
    const result = lock.occupy();
    if (!lock.held()) acquire();
    else update();
    return result;
  }

  // 処理が終わり、結果の分からない書き込みが無ければ、共有に戻る。
  function leaveStorage() {
    if (!resaving && !importing && !clearing && !writeUnknown && lock.held() === 'exclusive') {
      lock.unoccupy();
      acquire();
    } else update();
  }

  // 保存し直しに使う画面に出さないページ（消すときに閉じる対象から外す）。
  let resaveContents = null;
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
    const contents = view.webContents;
    resaveContents = contents;
    try {
      await contents.loadURL('about:blank');
      contents.debugger.attach('1.3');
      const send = (method, params) => contents.debugger.sendCommand(method, params);
      const { cookies } = await send('Network.getAllCookies');
      // 区切りを復元できない Cookie はメモリー上だけにあるもの。期限切れは登録すると消える。
      const alive = cookie => !cookie.partitionKeyOpaque && (cookie.session || cookie.expires * 1000 > Date.now());
      // 保存ファイルに行があるはずの Cookie のうち、行が無いもの。
      const missing = stored => cookies.filter(cookie => alive(cookie) && !cookie.session)
        .map(keyOfCookie).filter(key => !stored?.keys.has(key));

      // 保存ファイルを読めることを確かめてから書き換える。
      await getSession().cookies.flushStore();
      if (state.cancelled) return;
      const before = inspectStore(storagePath);
      if (!before && cookies.some(cookie => alive(cookie) && !cookie.session)) {
        throw new Error('Cookie store unavailable');
      }

      let failed = 0;
      // 打ち切りでやめるときは、そこまでの登録を書き込み、次の起動で残りから進めるようにする。
      const stop = async () => {
        if (state.expired) await getSession().cookies.flushStore();
        return null;
      };
      // 登録して書き込み、保存ファイルの中身を返す。取り消されたら null。
      const register = async targets => {
        for (const cookie of targets) {
          if (state.cancelled) return stop();
          writing = send('Network.setCookie', toSetCookieParams(cookie));
          try {
            const result = await writing;
            if (result?.success !== true) failed++;
          } catch (error) {
            failed++;
            // 接続が切れたときの書き込みは、結果が不明なものとして扱う。
            if (contents.isDestroyed?.() || contents.debugger.isAttached?.() === false
              || /closed|detached|destroyed/i.test(error?.message)) {
              writeUnknown = true;
              update();
              log.warn('[vk-terminals] internal browser cookie re-save interrupted; will retry on next start');
              return null;
            }
          } finally { writing = null; }
        }
        if (state.cancelled) return stop();
        await getSession().cookies.flushStore();
        if (state.cancelled) return null;
        return { stored: inspectStore(storagePath) };
      };

      let result = await register(cookiesToResave(cookies.filter(alive), missing(before), before?.plainKeys ?? new Set()));
      if (!result) return;
      let lost = missing(result.stored);
      // 保存ファイルに無い Cookie は、読み出しておいた内容でもう一度登録する。
      if (lost.length) {
        const again = new Set(lost);
        result = await register(cookies.filter(cookie => alive(cookie) && again.has(keyOfCookie(cookie))));
        if (!result) return;
        lost = missing(result.stored);
      }
      const plain = result.stored?.plain ?? 0;
      if (failed > 0 || lost.length || plain > 0) {
        log.warn(`[vk-terminals] internal browser cookie re-save incomplete (failed ${failed}, missing ${lost.length}, not encrypted ${plain}, of ${cookies.length}); will retry on next start`);
        return;
      }
      // 永続 Cookie の行が無いときは確かめる対象が無いため、記録せず次の起動でもう一度確かめる。
      if (!result.stored?.keys.size) return;
      recordResave(markerPath);
    } finally {
      if (!contents.isDestroyed?.()) contents.close({ waitForBeforeUnload: false });
      if (resaveContents === contents) resaveContents = null;
    }
  }

  /**
   * 保存し直しがまだなら始める。終わるまで pendingCookieResave() が Promise を返し、
   * 呼び出し側はその間ページの読み込みと通信を止める。
   *
   * @returns {Promise<void>} 終了（失敗・打ち切りを含む）で解決する
   */
  function startCookieResave() {
    if (resaving) return resaving;
    if (clearing || importing || writeUnknown) return Promise.resolve();
    if (acquire() !== 'ok') {
      log.warn('[vk-terminals] internal browser cookie re-save skipped (storage in use); will retry on next start');
      return Promise.resolve();
    }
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
    if (occupyStorage() !== 'ok') {
      log.warn('[vk-terminals] internal browser cookie re-save skipped (storage in use); will retry on next start');
      return Promise.resolve();
    }

    // expired は時間切れによる取り消し。消去による取り消しでは立てない。
    const state = { cancelled: false, expired: false };
    cancelResave = () => { state.cancelled = true; };
    const expire = () => { state.expired = true; cancelResave(); };
    const cancelTimer = setTimeout(expire, resaveTimeoutMs * RESAVE_CANCEL_RATIO);
    const work = resave(state, markerPath, storagePath).catch(() => {
      log.warn('[vk-terminals] internal browser cookie re-save failed; will retry on next start');
    }).finally(() => clearTimeout(cancelTimer));
    // 期限が来たら通信を再開する。発行済みの書き込みが返っていなければ、返ってから再開する。
    let timer;
    const timedOut = new Promise(resolve => {
      timer = setTimeout(() => {
        expire();
        log.warn('[vk-terminals] internal browser cookie re-save timed out; will retry on next start');
        overdue = !!writing;
        update();
        writeReturned().then(resolve);
      }, resaveTimeoutMs);
    });
    resaving = Promise.race([work, timedOut]).finally(() => {
      clearTimeout(timer);
      resaving = null;
      overdue = false;
      leaveStorage();
    });
    update();
    return resaving;
  }

  // 保存し直しのために待たせている間は、終了を待つ Promise を返す。
  function pendingCookieResave() { return resaving; }

  // 保存領域を使ってサイトの内容を読み込んでいるページ。
  const openPages = () => getPages().filter(contents => contents !== resaveContents && !contents.isDestroyed?.()
    && !['', 'about:blank'].includes(contents.getURL()));

  // 取り込みの Cookie の書き換えに使う、画面に出さないページ経由の呼び出し。
  async function runImport(work) {
    const view = new WebContentsView({ webPreferences: { partition } });
    const contents = view.webContents;
    let timer;
    const limited = promise => Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), importCommandTimeoutMs);
    })]).finally(() => clearTimeout(timer));
    try {
      await limited(contents.loadURL('about:blank'));
      contents.debugger.attach('1.3');
      const send = async (method, params) => {
        const command = contents.debugger.sendCommand(method, params);
        const write = method !== 'Network.getAllCookies';
        try { return await limited(command); }
        catch (error) {
          // 応答が無いか接続が切れた書き込みは、結果が不明なものとして扱い、再起動まで通信を止める。
          if (write && (error?.message === 'timeout' || contents.isDestroyed?.()
            || contents.debugger.isAttached?.() === false || /closed|detached|destroyed/i.test(error?.message))) {
            writeUnknown = true;
            update();
          }
          // 例外の文面には引数（Cookie の値）が含まれうるため、呼び出し元へ渡さない。
          throw new Error('cookie command failed');
        }
      };
      return await work({
        send,
        flush: () => limited(getSession().cookies.flushStore()),
        writeUnknown: () => writeUnknown,
      });
    } finally {
      if (!contents.isDestroyed?.()) contents.close({ waitForBeforeUnload: false });
    }
  }

  // 保存し直しを待ち、占有を取ってから、Cookie を書き換える処理を実行する。
  async function replaceCookies(job, work) {
    if (resaving) await resaving;
    if (job.signal.aborted) return { reason: 'cancelled' };
    if (clearing) return { reason: 'clearing' };
    if (writeUnknown) return { reason: 'restart' };
    const occupied = occupyStorage();
    if (occupied !== 'ok') {
      if (occupied === 'busy') return { reason: 'in-use' };
      return { reason: lock.held() ? 'storage' : 'restart' };
    }
    importing = true;
    // 書き換える前に送った通信の応答が、取り込んだ Cookie を上書きしないようにする。
    for (const id of inFlight) stale.add(id);
    update();
    const written = runImport(work);
    // 終了は、ここから先（書き換え）だけを待つ。
    job.writing = written.catch(() => {});
    try { return { value: await written }; }
    finally {
      importing = false;
      leaveStorage();
    }
  }

  /**
   * Chrome からの取り込みを 1 件だけ受け付ける。
   * 消去を始めたときと終了するときは signal で中止を知らせる。
   *
   * @returns {{reason: string}|{signal: AbortSignal, encryptionReady: Function, replace: Function, end: Function}}
   *   受け付けないときは reason。encryptionReady() は Cookie の暗号化が使えるかを返す。
   *   replace(work) は、通信とページの読み込みを待たせ、占有を取ってから
   *   work({ send, flush, writeUnknown }) を呼んで { value } を返す（呼べなければ { reason }）。
   *   end() は必ず呼ぶ。
   */
  function beginImport() {
    if (quitting) return { reason: 'cancelled' };
    if (clearing) return { reason: 'clearing' };
    if (importJob) return { reason: 'busy' };
    if (writeUnknown) return { reason: 'restart' };
    const controller = new AbortController();
    const job = {
      controller,
      signal: controller.signal,
      writing: null,
      // 取り込みの前に、Cookie の暗号化が使えることを確かめる。
      async encryptionReady() {
        try { return await isEncryptionAvailable() === true; }
        catch (_) { return false; }
      },
      replace(work) { return replaceCookies(job, work); },
      end() { if (importJob === job) importJob = null; },
    };
    importJob = job;
    return job;
  }

  // 終了の直前に呼ぶ。新しい取り込みを受け付けず、書き換え中のサイトが終わるのを待つ。
  // 書き換える前の待ち（確認・鍵・保存し直し）は、中止で何も書き換えないため待たない。
  // 書き換えの命令はすべて打ち切りがあり、応答が無ければ残りのサイトをやめるので、有限の時間で終わる。
  function stopImport() {
    quitting = true;
    importJob?.controller.abort();
    return Promise.resolve(importJob?.writing);
  }

  async function runClear(run) {
    // 取り込みを中止し、書き換え中のサイトが終わるのを待ってから消す。書き換える前の取り込みは待たない。
    importJob?.controller.abort();
    await importJob?.writing;
    // 保存し直しを取り消し、発行済みの書き込みが返るのを待つ。返らないか結果が不明なら、何も閉じず消さない。
    cancelResave();
    if (writing) await withTimeout(writeReturned(), resaveTimeoutMs, () => {});
    if (writing || writeUnknown) return { ok: false, restart: true };
    const occupied = occupyStorage();
    if (occupied !== 'ok') {
      log.warn('[vk-terminals] internal browser data clear skipped (storage unavailable)');
      if (occupied === 'busy') return { ok: false, inUse: true };
      return { ok: false, ...(lock.held() ? {} : { restart: true }) };
    }
    const browserSession = getSession();
    for (const id of inFlight) stale.add(id);
    let ok = true;
    let restart = false;
    // 1 つ失敗しても、残りは消す。
    const attempt = async (name, step) => {
      try { return await step(); }
      catch (_) {
        ok = false;
        log.warn(`[vk-terminals] internal browser data clear failed at ${name}`);
        return undefined;
      }
    };
    // 先にページと Service Worker を止めてから消す。
    await attempt('suspendTabs', () => { run.tabs = tabs.suspend() || 0; });
    await attempt('closePages', async () => {
      for (const contents of openPages()) contents.close({ waitForBeforeUnload: false });
      await waitUntil(() => openPages().length === 0, pageStopTimeoutMs);
    });
    await attempt('unregisterServiceWorkers', () => browserSession.clearData({ dataTypes: ['serviceWorkers'] }));
    await attempt('stopServiceWorkers', () => waitUntil(
      () => Object.keys(browserSession.serviceWorkers.getAllRunning()).length === 0, pageStopTimeoutMs,
    ));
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
    // 起動中の Cookie と保存ファイルの両方に残っていないことを確かめてから結果を返す。
    for (let retry = 0; ; retry++) {
      await attempt('flushStore', () => browserSession.cookies.flushStore());
      const left = await attempt('verify', () => browserSession.cookies.get({}));
      const stored = await attempt('inspect', () => {
        const result = inspectStore(browserSession.storagePath);
        if (!result) throw new Error('Cookie store unavailable');
        return result;
      });
      if (!left || !stored || (left.length === 0 && stored.valid === 0)) break;
      if (retry === CLEAR_COOKIE_RETRIES) {
        ok = false;
        // 保存ファイルにだけ行が残る場合は、アプリを再起動してから消すことを案内する。
        restart = left.length === 0;
        log.warn(`[vk-terminals] internal browser data clear left cookies (${left.length} in memory, ${stored.valid} on disk)`);
        break;
      }
      await attempt('clearData', () => browserSession.clearData({ dataTypes: ['cookies'] }));
    }
    return { ok, ...(restart ? { restart: true } : {}) };
  }

  /**
   * 開いているページを閉じ、全サイトの Cookie・保存データ・HTTP 認証の記憶・キャッシュを消して、タブを読み込み直す。
   * 消す処理がすべて終わるまで、新しいページの読み込みと通信を止める。
   *
   * @returns {Promise<{ok: boolean, tabs: number, runId?: number, pending?: boolean, restart?: boolean, inUse?: boolean}>}
   *   消し残した可能性があれば ok: false。tabs はページを閉じたタブの数。
   *   処理がまだ終わっていなければ pending: true、アプリの再起動が必要なら restart: true、
   *   別のプロセスが使っていて消していなければ inUse: true。
   *   pending: true の応答には runId を付け、その後の変化は onClearStateChange へ渡す
   */
  function clear() {
    const unfinished = run => ({
      ok: false, pending: true, runId: run.id, tabs: run.tabs, ...(run.overdue ? { restart: true } : {}),
    });
    if (clearing) return clearing.expired ? Promise.resolve(unfinished(clearing)) : clearing.response;
    const run = { id: ++clearRuns, expired: false, overdue: false, tabs: 0, response: null };
    clearing = run;
    update();
    // 期限が来ても画面へ途中経過を返すだけで、処理は続け、読み込みと通信も止めたままにする。
    const notify = state => {
      try { onClearStateChange(state); }
      catch (_) { log.warn('[vk-terminals] internal browser data clear state notification failed'); }
    };
    const restartTimer = setTimeout(() => {
      run.overdue = true;
      run.expired = true;
      notify(unfinished(run));
    }, clearRestartAfterMs);
    restartTimer.unref?.();
    // 読み込みと通信を再開するのは、処理が終わったときだけ。タブはここで（成否によらず）読み込み直す。
    const resume = () => {
      try { tabs.resume(); }
      catch (_) { log.warn('[vk-terminals] internal browser tab reload failed'); }
    };
    const release = () => {
      clearTimeout(restartTimer);
      clearing = null;
      leaveStorage();
      onStorageReady(resume);
    };
    const work = runClear(run).catch(() => ({ ok: false })).finally(release)
      .then(result => {
        const finished = { ...result, tabs: run.tabs };
        // 途中経過を返した後に終わった場合は、結果を画面へ知らせる。
        if (run.expired) notify({ ...finished, runId: run.id });
        return finished;
      });
    run.response = withTimeout(work, clearTimeoutMs, () => { run.expired = true; return unfinished(run); });
    return run.response;
  }

  // アプリ内ブラウザの通信と読み込みを扱う側（utils/internalBrowser.js）へ渡す。
  const requestGuard = {
    pending: () => (networkHeld() ? until(networkHeld) : null),
    pageLoad: () => (pageHeld() ? until(pageHeld) : null),
    blocked: () => !!clearing,
    stalled: notice,
    storageReady: () => !!lock.held(),
    onStorageReady,
    sent: id => { inFlight.add(id); },
    stripsCookies: id => stale.has(id),
    finished: id => { inFlight.delete(id); stale.delete(id); },
  };

  return { onStorageReady, startCookieResave, pendingCookieResave, clear, beginImport, stopImport, requestGuard };
}

module.exports = {
  createInternalBrowserData, toSetCookieParams, inspectCookieStore, createStorageLock, canEncrypt,
  RESAVE_MARKER_FILE, STORAGE_LOCK_FILE, CLEAR_DATA_TYPES,
};
