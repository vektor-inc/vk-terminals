'use strict';

const electron = require('electron');
const { buildLinkContextMenu } = require('./internalBrowserContextMenu');
const fs = require('node:fs');
const { safeFilename, reserveDownloadPath, ensureQuarantine } = require('./internalBrowserDownload');
const { pathToFileURL } = require('node:url');
const { isSafeHelpDocument } = require('./helpFeature');
const { PARTITION, HELP_URL, isHelpUrl, validateBrowserBounds, isBrowserUrl, isNavigationUrl, isAllowedFrameNavigation, isAllowedBrowserPermission } = require('./internalBrowserPolicy');
const { MAX_TABS, toTabMatchKey, pickTabAfterClose, shouldForegroundOpenedTab } = require('./internalBrowserTabPolicy');
const { pickFaviconUrl, fetchFaviconDataUrl, isAllowedFaviconTarget } = require('./internalBrowserFavicon');
const { isCloseShortcut } = require('./windowLifecycle');

const { findShortcut, createPageFind } = require('./internalBrowserFind');

const isSameDocumentUrl = (left, right) => {
  try {
    const a = new URL(left);
    const b = new URL(right);
    a.hash = '';
    b.hash = '';
    return a.href === b.href;
  } catch (_error) {
    return false;
  }
};

// 開き直す URL から除く項目の名前。名前全体で判定し、大文字と小文字は区別しない。
const LOGIN_PARAM_NAMES = new Set([
  'token', 'access_token', 'id_token', 'refresh_token', 'auth_token',
  // OAuth 1.0、OpenID Connect、JWT
  'oauth_token', 'id_token_hint', 'jwt',
  // GitLab
  'private_token', 'job_token', 'feed_token',
  // サーバーや製品が URL で受け取るセッションとトークン
  'jsessionid', 'phpsessid', 'cgisessid', 'cftoken', 'wstoken', 'x-amz-security-token',
  'zenid', 'oscsid',
]);

// frontdoor.jsp では、クエリの sid を値の形を問わず除く。
// ほかのパスでは、値が 32 桁の 16 進数の sid がある場合に、クエリの sid を除く。
const FRONTDOOR_PATH = /\/secur\/frontdoor\.jsp$/i;
const HEX_32 = /^[0-9a-f]{32}$/i;
const UUID_VALUE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// パスの tokenpluginfile.php の直後にキーがあり、ファイルのパスが続く形。
const PATH_FILE_KEY = /(\/)token(pluginfile\.php)\/[0-9a-f]{32}(?=\/[^/])/i;
// スラッシュ引数を使わない形。キーはクエリの token にあり、ファイルのパスは file にある。
const QUERY_FILE_KEY_PATH = /(\/)token(pluginfile\.php)$/i;

// 署名付き URL の V4 で必須の項目と、値の形。独自のドメインでも使うため、ホストは条件にしない。
function signedV4Fields(prefix, algorithm, scope, signature) {
  return {
    [`${prefix}-algorithm`]: algorithm,
    [`${prefix}-credential`]: scope,
    [`${prefix}-date`]: /^\d{8}T\d{6}Z$/,
    [`${prefix}-expires`]: /^\d{1,7}$/,
    [`${prefix}-signedheaders`]: /^(?:[a-z0-9_.-]+;)*host(?:;[a-z0-9_.-]+)*$/,
    [`${prefix}-signature`]: signature,
  };
}
const AWS_SCOPE = /^[^/]+\/\d{8}\/[^/]+\/[^/]+\/aws4_request$/;
const GOOG_SCOPE = /^[^/]+\/\d{8}\/[^/]+\/storage\/goog4_request$/;
const CDN_SIGNATURE = /^[A-Za-z0-9~-]{86,684}_{0,2}$/;
const CDN_KEY_ID = /^[A-Z0-9]{10,32}$/;
const CDN_EXPIRES = /^\d{9,19}$/;

/**
 * 配信用の鍵のカスタムポリシーを復号し、対象のリソースと期限の構造を確かめる。
 *
 * @param {string} value Policy の値
 * @returns {boolean} 文が 1 つで、期限が数値、対象が省略されているか URL の形なら true
 */
function isCdnPolicy(value) {
  if (!/^[A-Za-z0-9~-]{80,}_{0,2}$/.test(value)) return false;
  // URL で使えない文字は、+ を -、= を _、/ を ~ に置き換えてある。
  const base64 = value.replace(/-/g, '+').replace(/_/g, '=').replace(/~/g, '/');
  try {
    const statements = JSON.parse(Buffer.from(base64, 'base64').toString('utf8'))?.Statement;
    if (!Array.isArray(statements) || statements.length !== 1) return false;
    const { Resource: resource, Condition: condition } = statements[0] ?? {};
    const expires = condition?.DateLessThan?.['AWS:EpochTime'];
    return Number.isInteger(expires) && expires > 0
      && (resource === undefined || (typeof resource === 'string' && /^(?:(?:https?|\*):\/\/|\*)/.test(resource)));
  } catch (_error) {
    return false;
  }
}

// 旧形式の必須の項目と、値の形。
const AWS_V2_FIELDS = { awsaccesskeyid: /^[A-Z0-9]{16,128}$/, expires: /^\d{9,11}$/, signature: /^[A-Za-z0-9+/]{27}=$/ };
// 一時的な鍵の ID の形。
const AWS_TEMPORARY_KEY_ID = /^ASIA[A-Z0-9]{12,124}$/;

// 署名付き URL の形。fields の項目が 1 つずつあり、すべての値の形が合う場合に、署名付きとする。
const SIGNED_QUERY_FORMS = [
  { fields: signedV4Fields('x-amz', /^AWS4-HMAC-SHA256$/, AWS_SCOPE, /^[0-9a-f]{64}$/) },
  // 非対称鍵の署名は、資格情報のスコープに地域を含まず、署名の長さが一定でない。
  {
    fields: {
      ...signedV4Fields('x-amz', /^AWS4-ECDSA-P256-SHA256$/, /^[^/]+\/\d{8}\/[^/]+\/aws4_request$/, /^[0-9a-f]{136,144}$/),
      'x-amz-region-set': /^[a-z0-9*-]+(?:,[a-z0-9*-]+)*$/,
    },
  },
  { fields: signedV4Fields('x-goog', /^GOOG4-HMAC-SHA256$/, GOOG_SCOPE, /^[0-9a-f]{64}$/) },
  { fields: signedV4Fields('x-goog', /^GOOG4-RSA-SHA256$/, GOOG_SCOPE, /^[0-9a-f]{512,1024}$/) },
  // 旧形式は値の形だけでは判別しにくいため、ホストも条件にする。
  { host: /(?:^|\.)amazonaws\.com(?:\.cn)?$/, fields: AWS_V2_FIELDS },
  { fields: { 'key-pair-id': CDN_KEY_ID, expires: CDN_EXPIRES, signature: CDN_SIGNATURE } },
  { fields: { 'key-pair-id': CDN_KEY_ID, policy: { test: isCdnPolicy }, signature: CDN_SIGNATURE } },
];

// 1 つのファイルや画像を開くための値で、ログインの状態を持たないもの。
// ホスト・パス・値の形がすべて合う場合に限り、name の項目を残す。
const JWT_VALUE = /^eyJ[\w-]*\.[\w-]+\.[\w-]+$/;
const PUBLIC_FILE_VALUES = [
  {
    host: /^firebasestorage\.googleapis\.com$/, path: /^\/v0\/b\/[^/]+\/o\/[^/]+$/,
    name: 'token', value: UUID_VALUE, requires: ['alt', 'media'],
  },
  // 地図の画像・タイル・スプライト・フォント。
  ...[
    /^\/styles\/v1\/[^/]+\/[^/]+\/static\//,
    /^\/styles\/v1\/[^/]+\/[^/]+\/tiles\/(?:\d+\/)?\d+\/\d+\/\d+(?:@2x)?(?:\.\w+)?$/,
    /^\/v4\/[^/]+\/\d+\/\d+\/\d+(?:@2x)?\.(?:grid\.json|vector\.pbf|mvt|webp|png(?:32|64|128|256)?|jpg(?:70|80|90)?)$/,
    /^\/styles\/v1\/[^/]+\/[^/]+\/(?:[^/]+\/)?sprite(?:@[\d.]+x)?(?:\.(?:png|json))?$/,
    /^\/fonts\/v1\/[^/]+\/[^/]+\/\d+-\d+\.pbf$/,
  ].map(path => ({ host: /^api\.mapbox\.com$/, path, name: 'access_token', value: /^pk\.[\w.-]+$/ })),
  { host: /^raw\.githubusercontent\.com$/, path: /^\/[^/]+\/[^/]+\/[^/]+\/./, name: 'token', value: /^[A-Z0-9]{20,}$/ },
  { host: /^image\.mux\.com$/, path: /^\/[^/]+\/(?:thumbnail|animated|storyboard)\.\w+$/, name: 'token', value: JWT_VALUE },
  // 再生リスト、静的配信の動画と音声、字幕と文字起こし。
  { host: /^stream\.mux\.com$/, path: /^\/[^/]+(?:\.m3u8|\/[\w-]+\.(?:mp4|m4a)|\/text\/[^/]+\.(?:vtt|txt))$/, name: 'token', value: JWT_VALUE },
  { host: /^[a-z0-9-]+(?:\.storage)?\.supabase\.co$/, path: /^\/storage\/v1\/(?:object|render\/image)\/sign\/[^/]+\/./, name: 'token', value: JWT_VALUE },
];

// Jakarta Servlet の URL 書き換えで、パスの区切りに付く項目。
const PATH_SESSION_PARAM = /;jsessionid(?=[=;]|$)[^;]*/gi;
// ASP.NET の Cookie を使わない形式。区切り全体が (S(…)) (A(…)F(…)) などの場合を指す。
const ASPNET_TICKET_SEGMENT = /^\((?:x\([^()]*\))*[saf]\([^()]*\)(?:[safx]\([^()]*\))*\)$/i;

// パスから対象の項目と区切りを除く。ほかの区切りの並びと符号化は変えない。
function removeLoginPathParts(path) {
  const segments = path.split('/').flatMap(segment => {
    const kept = segment.replace(PATH_SESSION_PARAM, '');
    if (ASPNET_TICKET_SEGMENT.test(kept.replace(/%28/gi, '(').replace(/%29/gi, ')'))) return [];
    // 項目を除いて . や .. になる区切りは、上の階層の指定と解釈されないように ; を残す。
    return kept !== segment && /^(?:\.|%2e){1,2}$/i.test(kept) ? [`${kept};`] : [kept];
  });
  return segments.join('/') || '/';
}

// & でつないだ項目から対象の名前の項目だけを抜く。残る項目の並びと符号化は変えない。
// 対象が無ければ null を返す。requireValue は「名前=値」の形の項目だけを対象にする指定。
function removeLoginParams(params, { requireValue = false, names = LOGIN_PARAM_NAMES } = {}) {
  const items = params.split('&');
  const kept = items.filter(item => {
    if (requireValue && !item.includes('=')) return true;
    // 先頭の & は、項目の先頭の ? を URLSearchParams が読み飛ばさないために付ける。
    const [name] = new URLSearchParams(`&${item}`).keys();
    return !names.has(name?.toLowerCase());
  });
  return kept.length === items.length ? null : kept.join('&');
}

// & でつないだ項目を、名前を小文字にした [名前, 値] の並びにする。
function readParams(params) {
  return [...new URLSearchParams(`&${params}`)].map(([name, value]) => [name.toLowerCase(), value]);
}

// fields の項目が 1 つずつあり、すべての値の形が合うか。
function hasFields(fields, entries) {
  return Object.entries(fields).every(([field, pattern]) => {
    const values = entries.filter(([name]) => name === field);
    return values.length === 1 && pattern.test(values[0][1]);
  });
}

function isSignedQuery({ hostname }, entries) {
  return SIGNED_QUERY_FORMS.some(({ host, fields }) => (!host || host.test(hostname)) && hasFields(fields, entries));
}

// 一時的な鍵の旧形式で、セッションの項目が 1 つあるか。独自のドメインでは、この項目だけを残す。
function hasTemporaryKeySession(entries) {
  return hasFields(AWS_V2_FIELDS, entries)
    && entries.some(([name, value]) => name === 'awsaccesskeyid' && AWS_TEMPORARY_KEY_ID.test(value))
    && entries.filter(([name]) => name === 'x-amz-security-token').length === 1;
}

// 公開のファイルを開く値として残す項目の名前。同じ名前が複数あれば、すべての値の形が合う場合に残す。
function publicFileNames({ hostname, pathname }, entries) {
  return PUBLIC_FILE_VALUES.filter(({ host, path, name, value, requires }) => host.test(hostname) && path.test(pathname)
    && (!requires || entries.some(entry => entry[0] === requires[0] && entry[1] === requires[1]))
    && entries.filter(entry => entry[0] === name).every(entry => value.test(entry[1])))
    .map(({ name }) => name);
}

// 項目の並びに応じて、除く名前を決める。cfid は、値が UUID の形か、cftoken と組の場合に除く。
function loginParamNames(entries) {
  const names = new Set(LOGIN_PARAM_NAMES);
  if (entries.some(([name, value]) => name === 'cftoken' || (name === 'cfid' && UUID_VALUE.test(value)))) names.add('cfid');
  return names;
}

// パスとクエリから対象の項目を除く。query は先頭の ? を含み、無ければ undefined。
// 除くものが無い部分は、受け取った文字列のまま返す。
function removeLoginRequestParts(parsed, path, query) {
  const entries = query === undefined ? [] : readParams(query.slice(1));
  // 署名付き URL は、パスやクエリを変えると開けなくなるため、そのまま返す。
  if (isSignedQuery(parsed, entries)) return { path, query };
  let keptPath = path ? removeLoginPathParts(path).replace(PATH_FILE_KEY, '$1$2') : path;
  if (query === undefined) return { path: keptPath, query };
  const names = loginParamNames(entries);
  if (hasTemporaryKeySession(entries)) names.delete('x-amz-security-token');
  if (FRONTDOOR_PATH.test(keptPath) || entries.some(([name, value]) => name === 'sid' && HEX_32.test(value))) names.add('sid');
  for (const name of publicFileNames(parsed, entries)) names.delete(name);
  if (entries.some(([name]) => name === 'file') && entries.some(([name, value]) => name === 'token' && HEX_32.test(value))) {
    keptPath = keptPath.replace(QUERY_FILE_KEY_PATH, '$1$2');
  }
  const kept = removeLoginParams(query.slice(1), { names });
  return { path: keptPath, query: kept === null ? query : kept && `?${kept}` };
}

// URL に書かれたユーザー名・パスワードと、パス・クエリ・フラグメントの対象の項目を除く。
// 除くものが無い URL と HTTP(S) 以外は、文字列を変えずに返す。
function removeUrlCredentials(url) {
  let parsed;
  try { parsed = new URL(url); }
  catch (_error) { return url; }
  if (!['http:', 'https:'].includes(parsed.protocol)) return url;
  let result = url;
  if (parsed.username || parsed.password) {
    parsed.username = '';
    parsed.password = '';
    result = parsed.href;
  }
  const [, base, query, fragment] = /^([^?#]*)(\?[^#]*)?(#.*)?$/s.exec(result);
  // origin はスキームからホスト・ポートまで。パスが // で始まっても、ホストは変わらない。
  const [, origin, path] = /^([^:]*:[/\\]*[^/\\]*)(.*)$/s.exec(base);
  const { path: keptPath, query: keptQuery } = removeLoginRequestParts(parsed, path, query);
  // フラグメントは、#/path?名前=値 のようなパスを除いた残りを項目の並びとして扱う。
  const [, route = '', params] = /^([^=&]*[?#]|!?\/)?(.*)$/s.exec(fragment?.slice(1) ?? '');
  const keptParams = removeLoginParams(params, { requireValue: true, names: loginParamNames(readParams(params)) });
  if (keptPath === path && keptQuery === query && keptParams === null) return result;
  const nextQuery = keptQuery ?? '';
  let nextFragment = fragment ?? '';
  if (keptParams !== null) {
    const body = keptParams ? route + keptParams : route.replace(/[?#]$/, '');
    nextFragment = body && `#${body}`;
  }
  return origin + keptPath + nextQuery + nextFragment;
}

/**
 * タブ 1 つ分のページ（WebContentsView 1 つ）と、その表示状態・遷移の追跡を作る。
 * 表示位置・表示可否・セッション単位の検査はタブ全体の管理層（createInternalBrowser）が持つ。
 *
 * @param {number} id タブ番号
 * @param {object} host 管理層から渡す依存
 * @param {object} host.win 親の BrowserWindow
 * @param {Function} host.WebContentsView Electron の WebContentsView
 * @param {object} host.dialog Electron の dialog
 * @param {string|null} host.helpDocumentPath 外部ブラウザで開く案内ファイルのパス
 * @param {Function} host.nextOperationId タブ全体で通しの操作番号を払い出す
 * @param {Function} host.sendState (tab, state) 状態を画面へ送る
 * @param {Function} host.syncBounds 選んでいるタブのページを表示位置へ付け外しする
 * @param {Function} host.releaseView (view) 画面に付いていれば外す
 * @param {Function} host.openFromPage (tab, url, disposition) ページの新しいタブ要求を開く
 * @param {Function} host.sendTabs タブの一覧（タイトル・ファビコンなど）を画面へ送る
 * @param {Function} host.fetchFavicon (url, pageUrl) ファビコンを data URL にして返す
 * @param {Function} host.requestCloseShortcut (tab) ページで押した ⌘ + W を画面へ知らせる
 * @returns {object} タブの操作
 */
function createBrowserTab(id, host) {
  const { win, WebContentsView, dialog, helpDocumentPath = null } = host;
  let view = null;
  const pageFind = createPageFind(() => view?.webContents, payload => host.sendFind(tab, payload));
  let currentUrl = '';
  let pendingUrl = '';
  let failedUrl = '';
  let github404Url = '';
  // 進行中の遷移が表示を切り替えるまで、画面に出ている文書の URL。
  let shownUrl = '';
  let navigationResult = null;
  let navigationRequestId = null;
  let navigationOperationId = 0;
  let mainFrameId = null;
  let documentLoaderId = null;
  let document404Url = '';
  let helpReturnUrl = '';
  let helpForwardUrl = '';
  // タブの行に出すページタイトルとファビコン（data URL）。文書が替わったら消す。
  let title = '';
  let favicon = '';
  let faviconSourceUrl = '';
  const retiredLoaders = new Set();
  let debuggerAvailable = true;
  // Electron 44.3 の loadURL Promise も ID のないイベントを監視するため、
  // CDP Page.navigate が返す loaderId と Page.lifecycleEvent を相関する。
  let activeLoad = null;
  let navigationReady = null;
  let navigationInitialized = false;
  // 後で読み込むページ（ログイン情報を消すために閉じたページと、保存領域の共有を待っているページ）。
  let suspended = null;
  function syncBounds() {
    host.syncBounds();
  }

  /**
   * 状態を画面へ送る。selected はタブを選んだときの送り直しで、画面はこの通知をそのタブの正として扱う。
   *
   * @param {object} [options]
   * @param {boolean} [options.selected] タブを選んだときの送り直しか
   */
  function publish({ selected = false } = {}) {
    const contents = view?.webContents;
    const available = contents && !contents.isDestroyed?.();
    const history = available ? contents.navigationHistory : null;
    host.sendState(tab, {
      url: currentUrl,
      pendingUrl,
      failedUrl,
      github404Url,
      navigationResult,
      navigationRequestId,
      navigationOperationId,
      // 保存し直しや消去の終了を待っている読み込みも、読み込み中として表示する。
      loading: isWaitingStorage() || (!!available && (contents.isLoading() || !!(activeLoad?.waiting && !activeLoad.done))),
      canGoBack: !!available && (canUseHelpReturn() || canMoveHistory(history, -1, 'canGoBack')),
      canGoForward: !!available && (canUseHelpForward() || canMoveHistory(history, 1, 'canGoForward')),
      ...(selected === true ? { selected: true } : {}),
    });
  }

  // 開き直せる形式の URL だけを返す（空の文書などは使わない）。
  function getDocumentUrl() {
    const contents = view?.webContents;
    if (!contents || contents.isDestroyed?.()) return '';
    const url = contents.getURL();
    return isNavigationUrl(url) ? url : '';
  }

  // 遷移が終わったか、遷移先のメイン文書が確定して表示が切り替わったか。
  function isDocumentSettled() {
    const load = activeLoad;
    if (!load || load.done) return true;
    // URL を指定した読み込みは、コマンドの応答より先に確定の通知が届くことがある。
    return load.started && (load.loaderId ? load.commits.has(load.loaderId) : load.commits.size > 0);
  }

  function supersedeNavigation(nextUrl) {
    // 次の遷移が始まる前に、画面に出ている文書の URL を覚える。
    if (isDocumentSettled()) shownUrl = failedUrl || getDocumentUrl();
    activeLoad?.cancelHelp?.(nextUrl);
    // 旧操作の終了だけを通知し、既に始まったページ起点の新遷移は止めない。
    if (activeLoad && !activeLoad.done && navigationResult === null) {
      navigationResult = 'superseded';
      publish();
    }
    navigationRequestId = null;
    navigationResult = null;
    pendingUrl = '';
    const previous = activeLoad;
    if (previous?.loaderId) retiredLoaders.add(previous.loaderId);
    for (const loaderId of previous?.commits.keys() || []) retiredLoaders.add(loaderId);
    for (const request of previous?.requests.values() || []) retiredLoaders.add(request.loaderId);
    activeLoad = null;
    return previous;
  }

  function ensureView() {
    if (!view) {
      view = new WebContentsView({ webPreferences: {
        partition: PARTITION, sandbox: true, nodeIntegration: false, contextIsolation: true,
        webSecurity: true, allowRunningInsecureContent: false,
      } });
      const contents = view.webContents;
      contents.on('found-in-page', (_event, result) => pageFind.result(contents, result));
      contents.on('did-navigate', (_event, url) => pageFind.navigation(url));
      // 同一文書の URL を覚え、再読み込みを別ページへの遷移と誤認しない。
      contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
        if (isMainFrame) pageFind.navigation(url, true);
      });
      // この専用ビューの CDP 接続は遷移追跡だけに使う。
      contents.debugger?.on('message', (_event, method, params) => {
        const load = activeLoad;
        if (load?.help) return;
        if (method === 'Page.navigatedWithinDocument') {
          if (params.frameId === mainFrameId) syncCurrentDocumentUrl(contents);
          return;
        }
        if (!load || (load.done && navigationResult !== 'completed')) return;
        if (method === 'Page.frameStartedNavigating' && load.native && !load.done
          && params.frameId === mainFrameId) {
          // ページ起点の移動は同じ操作のまま次の文書へ進むため、ここでも表示中の URL を覚える。
          if (isDocumentSettled()) shownUrl = getDocumentUrl();
          load.loaderId = params.loaderId;
          load.frameId = params.frameId;
          load.url = params.url;
          load.sameDocument = ['sameDocument', 'historySameDocument'].includes(params.navigationType);
          retiredLoaders.delete(params.loaderId);
        } else if (method === 'Network.requestWillBeSent' && params.type === 'Document'
          && (!mainFrameId || params.frameId === mainFrameId) && !retiredLoaders.has(params.loaderId)) {
          if (load.native && !load.loaderId && !load.done) {
            load.loaderId = params.loaderId;
            load.frameId = params.frameId;
            load.url = params.request.url;
          }
          // redirectResponse の URL は直前の送信元。再利用される requestId を
          // request.url で更新し、コマンド応答より先に届く最終遷移先も保持する。
          load.requests.set(params.requestId, {
            loaderId: params.loaderId, frameId: params.frameId, url: params.request.url,
          });
        } else if (method === 'Network.loadingFailed') {
          const request = load.requests.get(params.requestId);
          if (request) request.error = new Error(params.canceled ? 'ERR_ABORTED' : params.errorText);
        } else if (method === 'Network.responseReceived' && params.type === 'Document') {
          // WebRequest の request id は CDP の requestId と互換ではない。
          if (!load.responses.has(params.loaderId)) load.responses.set(params.loaderId, new Map());
          load.responses.get(params.loaderId).set(params.frameId, params.response);
          load.updateGithub404();
        } else if (method === 'Page.frameNavigated' && !params.frame.parentId) {
          if (!isNavigationUrl(params.frame.url)) return;
          if (load.native && !load.loaderId && params.type === 'BackForwardCacheRestore') {
            load.loaderId = params.frame.loaderId;
            load.frameId = params.frame.id;
            retiredLoaders.delete(load.loaderId);
          }
          if (retiredLoaders.has(params.frame.loaderId)) return;
          if (load.loaderId && load.loaderId !== params.frame.loaderId) return;
          load.commits.set(params.frame.loaderId, {
            frameId: params.frame.id, url: params.frame.url + (params.frame.urlFragment || ''),
          });
          if (load.native && params.type === 'BackForwardCacheRestore') {
            load.loaded.set(params.frame.loaderId, params.frame.id);
          }
        } else if (method === 'Page.lifecycleEvent' && params.name === 'load') {
          if (retiredLoaders.has(params.loaderId)) return;
          if (load.loaderId && load.loaderId !== params.loaderId) return;
          load.loaded.set(params.loaderId, params.frameId);
        } else return;
        load.completeIfLoaded();
      });
      contents.debugger?.on('detach', () => {
        // 閉じたページの切断は、作り直すページの状態に反映しない。
        if (view?.webContents !== contents) return;
        debuggerAvailable = false;
        if (!activeLoad?.help) activeLoad?.finish?.(new Error('Navigation debugger detached'));
      });

      contents.on('will-navigate', event => {
        if (!isNavigationUrl(event.url)) { event.preventDefault(); return; }
        // back/forward が起こす will-navigate は action() で開始済みの操作に属する。
        // ここで置き換えると custom scheme から戻る際の did-stop 補完が失われる。
        if (activeLoad?.native && !activeLoad.done
          && (activeLoad.acceptsHistoryUrl(event.url)
            || (isHelpUrl(activeLoad.historyTarget) && isHelpUrl(event.url)))) return;
        if (activeLoad?.syntheticHelpBack && !activeLoad.done && activeLoad.url === event.url) return;
        helpForwardUrl = '';
        if (isHelpUrl(event.url)) {
          event.preventDefault();
          loadHelp(event.url).catch(() => {});
          return;
        }
        if (!navigationReady || host.pendingPageLoad()) {
          event.preventDefault();
          navigate(event.url, true);
          return;
        }
        // ページ起点の新遷移は既に始まっているので stop しない。
        beginLoad(event.url, true, undefined, { native: true });
      });
      contents.on('will-frame-navigate', event => {
        let parentOrigin;
        // 破棄済みフレームの情報を読めなくても、blob 移動を許可しない。
        try {
          parentOrigin = event.frame?.parent?.origin;
        } catch {
          parentOrigin = undefined;
        }
        if (!isAllowedFrameNavigation({ url: event.url, isMainFrame: event.isMainFrame,
          parentOrigin })) event.preventDefault();
      });
      contents.on('will-redirect', event => {
        if (!isNavigationUrl(event.url)) event.preventDefault();
      });
      contents.on('will-prevent-unload', event => {
        const choice = dialog.showMessageBoxSync(win, { type: 'warning', title: 'このページを離れますか？', message: 'このページを離れますか？', detail: '入力中の内容は保存されない可能性があります。', buttons: ['移動する', 'このページにとどまる'], defaultId: 1, cancelId: 1 });
        if (choice === 0) event.preventDefault();
        else if (!activeLoad?.done && (activeLoad || navigationRequestId === null)) {
          activeLoad?.cancelHelp?.();
          activeLoad?.finish(new Error('ERR_ABORTED'));
        }
      });
      // target="_blank" と window.open は新しいウィンドウを作らず、新しいタブで開く（issue #644）。
      contents.setWindowOpenHandler(({ url: destination, disposition }) => {
        if (isNavigationUrl(destination)) host.openFromPage(tab, destination, disposition);
        return { action: 'deny' };
      });
      // リンクがある位置だけ、OS 標準のメニューでリンク操作を選べるようにする。
      contents.on('context-menu', (_event, { linkURL }) => {
        const template = buildLinkContextMenu(linkURL, {
          openTab: (url, disposition) => host.openFromPage(tab, url, disposition),
          shell: host.shell, clipboard: host.clipboard,
        });
        if (template.length) host.Menu.buildFromTemplate(template).popup({ window: win });
      });
      // ページで押した ⌘ + W は、ウィンドウを閉じずにこのタブを閉じる（issue #649）。
      // メニューのアクセラレータより先に届くこの段階で止めるため、組み込み元のメニューに ⌘ + W があっても閉じない。
      contents.on('before-input-event', (event, input) => {
        // ページへの利用者の入力は画面側の pointerdown / keydown に届かないため、操作があったことだけを知らせる（キーの中身は送らない）。
        // 押しっぱなしの繰り返しも利用者の操作（繰り返しの間も表示の切り替えを止める）。通知は中身の無い1通で、検索・閉じるの isAutoRepeat の扱いは変えない。
        if (input.type === 'keyDown') host.notifyUserInput(tab);
        const shortcut = findShortcut(input, process.platform);
        if (shortcut && (shortcut === 'open' || pageFind.isActive())) {
          event.preventDefault();
          if (!input.isAutoRepeat) host.sendFind(tab, { shortcut });
          return;
        }
        if (!isCloseShortcut(input)) return;
        event.preventDefault();
        if (!input.isAutoRepeat) host.requestCloseShortcut(tab);
      });
      contents.on('input-event', (_event, inputEvent) => {
        if (inputEvent?.type === 'mouseDown' || inputEvent?.type === 'touchStart') host.notifyUserInput(tab);
      });
      contents.on('page-title-updated', (_event, nextTitle) => {
        const value = typeof nextTitle === 'string' ? nextTitle.slice(0, 300) : '';
        if (value === title) return;
        title = value;
        host.sendTabs();
      });
      contents.on('page-favicon-updated', (_event, favicons) => updateFavicon(pickFaviconUrl(favicons)));
      // 別の文書へ移ったら、前のページのタイトルとファビコンを残さない。
      contents.on('did-navigate', () => {
        if (!title && !favicon && !faviconSourceUrl) return;
        title = '';
        updateFavicon('');
      });
      contents.on('did-start-loading', () => publish());
      // hash 移動でも読み込み停止が届くため、文書の読み込み完了時だけ再検索する。
      contents.on('did-finish-load', () => pageFind.restart());
      contents.on('did-stop-loading', () => {
        publish();
        const load = activeLoad;
        const url = contents.getURL();
        // カスタムスキームを含む履歴復帰では did-navigate と CDP lifecycleEvent の
        // どちらも欠ける場合がある。停止時の実文書 URL を最後の確定経路にする。
        if (load?.native && load.historyTarget && !load.done
          && load.acceptsHistoryUrl(url) && isNavigationUrl(url)) load.finish(null, url);
      });
      contents.on('did-navigate', (_event, url) => {
        if (activeLoad?.help && isHelpUrl(url) && contents.getURL() === url) {
          currentUrl = url;
          failedUrl = '';
          publish();
        } else if (activeLoad?.native && activeLoad.historyTarget && !activeLoad.done && activeLoad.acceptsHistoryUrl(url)
          && isNavigationUrl(url) && contents.getURL() === url) {
          // 履歴復帰では CDP の lifecycleEvent が届かないことがあるため、Electron が
          // メイン文書の commit を通知した時点で操作とアドレスを確定する。
          activeLoad.finish(null, url);
        }
      });
      contents.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
        if (isMainFrame) syncCurrentDocumentUrl(contents);
      });
    }
  }

  // 取得中に別のアイコンへ替わった場合は、古い取得結果を使わない。
  function updateFavicon(url) {
    if (url === faviconSourceUrl) { host.sendTabs(); return; }
    faviconSourceUrl = url;
    favicon = '';
    host.sendTabs();
    if (!url) return;
    Promise.resolve(host.fetchFavicon(url, currentUrl)).then(dataUrl => {
      if (faviconSourceUrl !== url || !view) return;
      favicon = typeof dataUrl === 'string' ? dataUrl : '';
      host.sendTabs();
    }, () => {});
  }

  function initializeNavigation() {
    if (navigationReady) return;
    const contents = view.webContents;
    contents.on('destroyed', () => {
      // 閉じたページの終了は、作り直すページの状態に反映しない。
      if (view?.webContents !== contents) return;
      debuggerAvailable = false;
      activeLoad?.finish?.(new Error('Navigation contents destroyed'));
    });
    const initializeCommand = (method, params) => {
      if (!debuggerAvailable || contents.isDestroyed?.()) return Promise.reject(new Error('Navigation debugger unavailable'));
      return contents.debugger.sendCommand(method, params);
    };
    try {
      // 新規 WebContentsView にはまだ renderer がない。先にローカルの空文書を
      // 作らないと renderer 側の CDP 初期化応答を待ったまま Page.navigate に進めない。
      // 対象 URL は全ドメインの監視準備後にだけ開き、Network の先着イベントも拾う。
      navigationReady = (contents.getURL() ? Promise.resolve() : contents.loadURL('about:blank')).then(() => {
        if (!debuggerAvailable || contents.isDestroyed?.()) throw new Error('Navigation debugger unavailable');
        contents.debugger.attach('1.3');
        return initializeCommand('Page.enable');
      })
        .then(() => initializeCommand('Page.setLifecycleEventsEnabled', { enabled: true }))
        .then(() => initializeCommand('Network.enable'))
        .then(() => initializeCommand('Page.getFrameTree'))
        .then(({ frameTree }) => {
          if (frameTree) mainFrameId = frameTree.frame.id;
          navigationInitialized = true;
        });
      // 初期化中に閉じても未処理の rejection を残さない。
      navigationReady.catch(() => { if (view?.webContents === contents) debuggerAvailable = false; });
    } catch (error) {
      debuggerAvailable = false;
      navigationReady = Promise.reject(error);
      navigationReady.catch(() => {});
    }
  }

  // restore は閉じたページを開き直すときだけの指定（openSuspended）。一度開いた URL には入力の長さ制限を掛けない。
  function navigate(url, fromPage = false, requestId, { syntheticHelpBack = false, restore = false } = {}) {
    if (!(fromPage || restore ? isNavigationUrl(url) : isBrowserUrl(url))) return false;
    if (requestId !== undefined && (!Number.isSafeInteger(requestId) || requestId <= 0)) return false;
    if (isHelpUrl(url)) { loadHelp(url).catch(() => {}); return true; }
    dropSuspended();
    if (!view && !host.storageReady()) return holdLoad(url, fromPage, requestId);
    if (!syntheticHelpBack) helpForwardUrl = '';
    ensureView();
    initializeNavigation();
    const load = beginLoad(url, fromPage, requestId, { syntheticHelpBack });
    const contents = view.webContents;
    const pendingPageLoad = host.pendingPageLoad();
    load.waiting = !!pendingPageLoad;
    const ready = pendingPageLoad ? Promise.all([navigationReady, pendingPageLoad]) : navigationReady;
    ready.then(async () => {
      load.waiting = false;
      if (activeLoad !== load || load.done) return;
      if (!debuggerAvailable) throw new Error('Navigation debugger unavailable');
      load.started = true;
      const result = await contents.debugger.sendCommand('Page.navigate', { url });
      load.downloadResponsePending = false;
      if (activeLoad !== load || load.done) {
        if (result.loaderId) retiredLoaders.add(result.loaderId);
        return;
      }
      load.loaderId = result.loaderId;
      load.frameId = result.frameId;
      if (result.isDownload) { load.finishDownload(); return; }
      if (result.errorText) { load.finish(new Error(result.errorText)); return; }
      // 同一文書内の遷移は loaderId を返さず、コマンド応答時に反映済みとなる。
      if (!result.loaderId) {
        const committedUrl = contents.getURL();
        load.finish(isNavigationUrl(committedUrl) ? null : new Error('Navigation URL unavailable'), committedUrl);
        return;
      }
      load.completeIfLoaded();
    }).catch(error => { load.finish(error); });
    syncBounds();
    publish();
    return true;
  }

  function navigateFromHelp(url) {
    if (!isNavigationUrl(url) || isHelpUrl(url)) return false;
    // 読み込みを止めている間は、終了を待つ通常の開き方にする。
    if (host.pendingPageLoad()) return navigate(url, true, undefined, { syntheticHelpBack: true });
    ensureView();
    initializeNavigation();
    const contents = view.webContents;
    const load = beginLoad(url, true, undefined, {
      native: true, stopPrevious: true, historyTarget: url, syntheticHelpBack: true,
    });
    load.started = true;
    try {
      Promise.resolve(contents.loadURL(url)).then(() => {
        if (activeLoad !== load || load.done) return;
        const committedUrl = contents.getURL();
        load.finish(isNavigationUrl(committedUrl) ? null : new Error('Navigation URL unavailable'), committedUrl);
      }).catch(error => load.finish(error));
    } catch (error) {
      load.finish(error);
    }
    syncBounds();
    return true;
  }

  function openHelp() { return loadHelp(HELP_URL); }

  function loadHelp(url) {
    if (!isHelpUrl(url)) return false;
    if (isNavigationUrl(currentUrl) && !isHelpUrl(currentUrl)) helpReturnUrl = currentUrl;
    helpForwardUrl = '';
    dropSuspended();
    if (!view && !host.storageReady()) return Promise.resolve(holdLoad(url, true));
    ensureView();
    const load = beginLoad(url, false, undefined, { help: true });
    const contents = view.webContents;
    const completed = new Promise((resolve, reject) => {
      const cleanup = () => {
        contents.removeListener('did-finish-load', finish);
        contents.removeListener('did-fail-load', fail);
        contents.removeListener('did-stop-loading', stop);
        contents.removeListener('destroyed', destroyed);
        load.cancelHelp = null;
        load.rejectHelp = null;
      };
      const finish = () => {
        if (!load.started || activeLoad !== load || !isHelpUrl(contents.getURL())) return;
        cleanup();
        load.finish(null, contents.getURL());
        resolve(true);
      };
      const rejectLoad = error => {
        cleanup();
        load.finish(error);
        reject(error);
      };
      load.rejectHelp = rejectLoad;
      const fail = (_event, code, description, destination, isMainFrame) => {
        if (!load.started || !isMainFrame || code === -3 || !isHelpUrl(destination) || activeLoad !== load) return;
        rejectLoad(new Error(`Help document load failed (${code}): ${description}`));
      };
      const stop = () => {
        if (!load.started || activeLoad !== load) return;
        if (isHelpUrl(contents.getURL())) finish();
        else rejectLoad(new Error('Help document load interrupted'));
      };
      const destroyed = () => rejectLoad(new Error('Help document webContents destroyed'));
      load.cancelHelp = nextUrl => {
        cleanup();
        // Reopening a committed guide preserves the original wait contract.
        if (isHelpUrl(nextUrl) && isHelpUrl(contents.getURL())) resolve(true);
        else reject(new Error('Help document load interrupted'));
      };
      contents.on('did-finish-load', finish);
      contents.on('did-fail-load', fail);
      contents.on('did-stop-loading', stop);
      contents.on('destroyed', destroyed);
    });
    // Electron may reject the previous loadURL promise on a reload. The guide's
    // main-frame events above decide this operation's result.
    const start = () => {
      load.waiting = false;
      if (activeLoad !== load || load.done) return;
      load.started = true;
      try { contents.loadURL(url).catch(() => {}); }
      catch (error) { load.rejectHelp(error); }
    };
    // Do not abort the initial about:blank/CDP handshake with the guide load.
    const waits = [host.pendingPageLoad()];
    load.waiting = !!waits[0];
    if (navigationReady && !navigationInitialized) waits.push(navigationReady.catch(() => {}));
    if (waits.some(Boolean)) Promise.all(waits).then(start);
    else start();
    syncBounds();
    publish();
    return completed;
  }

  // 保存領域の共有を取るまではページを作らず、読み込む内容を覚えて resume() で始める。
  function holdLoad(url, fromPage, requestId) {
    suspended = { url, fromPage, requestId, pending: true };
    failedUrl = '';
    pendingUrl = url;
    navigationResult = null;
    navigationRequestId = fromPage ? null : requestId ?? null;
    navigationOperationId = host.nextOperationId();
    publish();
    return true;
  }

  // 終わっていない読み込みを別の操作に置き換えるときは、元の要求番号のまま終了を知らせる。
  function dropSuspended() {
    const held = suspended;
    suspended = null;
    if (!held?.pending) return;
    navigationResult = 'superseded';
    publish();
  }

  // 後で読み込むページを、元の要求番号のまま読み込む。
  function openSuspended() {
    const { url, fromPage, requestId } = suspended;
    suspended = null;
    if (!isHelpUrl(url)) return navigate(url, fromPage, requestId, { restore: true });
    loadHelp(url).catch(() => {});
    return true;
  }

  function isWaitingStorage() {
    return !!suspended && !view && !host.storageReady();
  }

  function syncCurrentDocumentUrl(contents) {
    if (contents.isDestroyed?.()) return;
    const load = activeLoad;
    const url = contents.getURL();
    const clearedHelpForward = !!helpForwardUrl && !(load?.syntheticHelpBack && !load.done);
    if (clearedHelpForward) helpForwardUrl = '';
    if (load?.help) {
      if (isHelpUrl(url) && load.done) { currentUrl = url; publish(); }
      else if (clearedHelpForward) publish();
      return;
    }
    if (!debuggerAvailable || !load || !isNavigationUrl(url)) {
      if (clearedHelpForward) publish();
      return;
    }
    if (load.native && !load.done && (!load.loaderId || load.sameDocument)) {
      // loader を相関できない履歴補完だけは開始時の対象 URL と照合する。
      // sameDocument の loader が一致する場合は replaceState 後の実 URL を採用する。
      if (load.historyTarget && !load.loaderId && !load.acceptsHistoryUrl(url)) return;
      load.finish(null, url);
    } else if (load.done && url !== currentUrl) {
      // 終了結果とは独立して、残った現在文書の変更を新しい操作として公開する。
      // 両イベントの二重配送は、確定済み URL との比較で抑止する。
      beginLoad(url, true, undefined, { native: true });
      activeLoad.finish(null, url);
    } else {
      // 次の文書を待つ間に、表示中の文書の URL が書き換わった場合。
      if (!load.done) shownUrl = url;
      if (clearedHelpForward) publish();
    }
  }

  function beginLoad(url, fromPage, requestId, {
    native = false, stopPrevious = !native, help = false, historyTarget = '', syntheticHelpBack = false,
  } = {}) {
    const previous = supersedeNavigation(url);
    // アプリが次の遷移を開始する場合だけ、旧ロードを事前に止める。
    if (stopPrevious && previous?.started && !previous.done) view.webContents.stop?.();
    failedUrl = ''; github404Url = '';
    pendingUrl = fromPage ? '' : url;
    navigationRequestId = fromPage ? null : requestId ?? null;
    // 画面が古い通知を捨てる判定に使うため、番号はタブ全体で通しにする。
    navigationOperationId = host.nextOperationId();
    const contents = view.webContents;
    const load = {
      url, sourceUrl: currentUrl, native, help, historyTarget, syntheticHelpBack,
      done: false, started: native,
      downloadResponsePending: !native && !help,
      commits: new Map(), loaded: new Map(),
      requests: new Map(), responses: new Map(),
    };
    load.acceptsHistoryUrl = candidate => !load.historyTarget || candidate === load.historyTarget;
    activeLoad = load;
    load.updateGithub404 = () => {
      if (activeLoad !== load || !documentLoaderId) return;
      const isCurrentDocument = load.loaderId === documentLoaderId && load.frameId === mainFrameId;
      if (!isCurrentDocument && !(load.done && navigationResult === 'completed' && !load.loaderId)) return;
      const response = load.responses.get(documentLoaderId)?.get(mainFrameId);
      if (!response) return;
      const { status, url: responseUrl } = response;
      const next404Url = status === 404 && isNavigationUrl(responseUrl)
        && new URL(responseUrl).hostname === 'github.com' ? responseUrl : '';
      document404Url = next404Url;
      if (github404Url !== next404Url) { github404Url = next404Url; publish(); }
    };
    load.finish = (error, committedUrl) => {
      if (activeLoad !== load || load.done) return;
      if (!error && !isNavigationUrl(committedUrl)) error = new Error('Navigation URL unavailable');
      load.done = true;
      pendingUrl = '';
      if (error) {
        navigationResult = error.message.includes('ERR_ABORTED') ? 'cancelled' : 'failed';
        if (navigationResult === 'failed') {
          const destination = load.documentRequest()?.url || load.url;
          failedUrl = isNavigationUrl(destination) ? destination : '';
        }
      } else {
        currentUrl = committedUrl;
        if (load.help || (load.historyTarget && !load.loaderId
          && !isSameDocumentUrl(load.sourceUrl, committedUrl))) {
          documentLoaderId = null;
          document404Url = '';
        }
        if (!load.loaderId || load.sameDocument) github404Url = document404Url;
        failedUrl = '';
        navigationResult = 'completed';
      }
      publish();
    };
    load.finishDownload = () => {
      if (activeLoad !== load || load.done) return;
      load.done = true;
      pendingUrl = '';
      navigationResult = load.downloadRejected ? 'cancelled' : 'download-started';
      publish();
    };
    // loader とメインフレームの両方が確定するまで、先着イベントを採用しない。
    // download 候補照合・完了 URL にはこの暫定文書 URL を使わない。
    load.documentRequest = () => {
      if (!load.loaderId || load.frameId !== mainFrameId) return null;
      return [...load.requests.values()].reverse().find(request => request.loaderId === load.loaderId
        && request.frameId === load.frameId && isNavigationUrl(request.url));
    };
    load.completeIfLoaded = () => {
      if (activeLoad !== load || !load.loaderId) return;
      const request = load.documentRequest();
      // Page.navigate の応答前の ERR_ABORTED は download の可能性もある。
      if (request?.error && (load.native || !load.downloadResponsePending)) {
        load.finish(request.error); return;
      }
      const commit = load.commits.get(load.loaderId);
      if (!commit || commit.frameId !== load.frameId) return;
      mainFrameId = load.frameId;
      if (documentLoaderId !== load.loaderId) document404Url = '';
      documentLoaderId = load.loaderId;
      load.updateGithub404();
      if (load.loaded.get(load.loaderId) === load.frameId) {
        // load 前の canonical/hash 更新を現在の文書から確定する。旧イベント URL は使わない。
        const actualUrl = contents.getURL();
        load.finish(null, isNavigationUrl(actualUrl) ? actualUrl : commit.url);
      }
    };
    publish();
    if (!help && !debuggerAvailable) load.finish(new Error('Navigation debugger unavailable'));
    return load;
  }

  function action(name) {
    // 停止の解除を待っている読み込みがあれば、再読み込みで置き換えずに待ち続ける。
    if (name === 'reload' && activeLoad?.waiting && !activeLoad.done) return true;
    // ページを閉じている間の再読み込みは、同じページを開き直す（消去が終わってから読み込む）。
    if (name === 'reload' && !view && suspended) return isWaitingStorage() ? true : openSuspended();
    if (!view || view.webContents.isDestroyed?.()) return false;
    const history = view.webContents.navigationHistory;
    if (name === 'back') {
      // The guide is loaded through loadURL, so Electron's active history index
      // can lag after several same-document and cross-document Back operations.
      // At the guide base, use the page captured when the guide was opened.
      if (canUseHelpReturn()) {
        const forwardUrl = currentUrl;
        helpForwardUrl = forwardUrl;
        const started = navigateFromHelp(helpReturnUrl);
        if (!started) helpForwardUrl = '';
        return started;
      }
      if (history.canGoBack()) {
        const target = getHistoryTarget(history, -1);
        if (target !== null) {
          const historyTarget = target?.url || '';
          beginLoad(historyTarget || currentUrl, true, undefined, { native: true, stopPrevious: true, historyTarget });
          moveHistory(history, 'goBack', target);
          return true;
        }
      }
      return false;
    } else if (name === 'forward') {
      if (history.canGoForward()) {
        const target = getHistoryTarget(history, 1);
        if (target !== null) {
          const historyTarget = target?.url || '';
          beginLoad(historyTarget || currentUrl, true, undefined, { native: true, stopPrevious: true, historyTarget });
          moveHistory(history, 'goForward', target);
          return true;
        }
      }
      if (!canUseHelpForward()) return false;
      const url = helpForwardUrl;
      loadHelp(url).catch(() => {});
      return true;
    } else if (name === 'reload') {
      // 初期化待ちの要求を native reload で置換すると Page.navigate が失われる。
      // HTTP(S) 文書がまだない間は元の URL と Enter の requestId を保持して拒否する。
      if (failedUrl) {
        if (!isNavigationUrl(failedUrl)) return false;
        if (isHelpUrl(failedUrl)) { loadHelp(failedUrl).catch(() => {}); return true; }
        return navigate(failedUrl, true);
      }
      if (isHelpUrl(currentUrl)) { loadHelp(currentUrl).catch(() => {}); return true; }
      if (!isNavigationUrl(currentUrl)) return false;
      beginLoad(currentUrl, true, undefined, { native: true, stopPrevious: true });
      view.webContents.reload();
    } else return false;
    return true;
  }

  function canUseHelpReturn() {
    return currentUrl === HELP_URL && isNavigationUrl(helpReturnUrl) && !isHelpUrl(helpReturnUrl);
  }

  function canUseHelpForward() {
    return isHelpUrl(helpForwardUrl) && currentUrl === helpReturnUrl;
  }

  function getHistoryTarget(history, offset) {
    try {
      const entries = history.getAllEntries?.();
      const activeIndex = history.getActiveIndex?.();
      if (!Number.isInteger(activeIndex) || !Array.isArray(entries)) return undefined;
      const activeUrl = entries[activeIndex]?.url;
      if (typeof activeUrl !== 'string') return undefined;
      const documentUrl = view?.webContents.getURL?.();
      const referenceUrl = isNavigationUrl(documentUrl) ? documentUrl : activeUrl;
      let index = activeIndex + offset;
      if (!entries[index]) return undefined;
      while (entries[index]?.url === referenceUrl) index += offset;
      const url = entries[index]?.url;
      // 最初に作る空文書（about:blank）は利用者が見たページではない。戻る・進む先にしない（null は「移動先なし」）。
      if (url === 'about:blank') return null;
      return isNavigationUrl(url) ? { url, index, adjacentIndex: activeIndex + offset } : undefined;
    } catch (_error) {
      return undefined;
    }
  }

  function canMoveHistory(history, offset, fallbackMethod) {
    const target = getHistoryTarget(history, offset);
    return target === undefined ? history[fallbackMethod]() : !!target;
  }

  function moveHistory(history, method, target) {
    if (target && target.index !== target.adjacentIndex && typeof history.goToIndex === 'function') {
      history.goToIndex(target.index);
    } else {
      history[method]();
    }
  }

  // タブを代表する URL。読み込み中なら読み込み先、失敗なら失敗先、それ以外は表示中の URL。
  function getTabUrl() {
    return pendingUrl || failedUrl || currentUrl;
  }

  function isEmpty() {
    return !currentUrl && !pendingUrl && !failedUrl && !(activeLoad && !activeLoad.done);
  }

  function destroy() {
    pageFind.stop();
    faviconSourceUrl = '';
    activeLoad?.cancelHelp?.();
    activeLoad = null;
    if (!view) return;
    debuggerAvailable = false;
    host.releaseView(view);
    if (!view.webContents.isDestroyed?.()) view.webContents.close({ waitForBeforeUnload: false });
    view = null;
  }

  /**
   * ページを閉じる。タブの並びと URL は残し、resume() で読み込み直す。
   *
   * @returns {boolean} 読み込み直すページがあったか
   */
  function suspend() {
    if (!view) return false;
    // 応答を待っている読み込みは、要求番号を残して読み込み直す。
    const pending = !!activeLoad && !activeLoad.done;
    const requestId = pending ? navigationRequestId ?? undefined : undefined;
    // 消す直前に表示していたページを開き直す。表示が切り替わる前の URL 指定の読み込みは、その指定先にする。
    // 表示したページがまだ無いタブは、読み込み先を開き直す。
    const url = removeUrlCredentials((isDocumentSettled() ? failedUrl || getDocumentUrl() : pendingUrl || shownUrl)
      || getTabUrl() || (pending ? activeLoad.url : ''));
    // 使い方ガイドの戻る・進むの行き先は、開き直すページへ持ち越さない。
    helpReturnUrl = '';
    helpForwardUrl = '';
    destroy();
    navigationReady = null;
    navigationInitialized = false;
    debuggerAvailable = true;
    mainFrameId = null;
    documentLoaderId = null;
    document404Url = '';
    retiredLoaders.clear();
    pendingUrl = pending ? url : '';
    failedUrl = '';
    github404Url = '';
    navigationResult = null;
    navigationRequestId = requestId ?? null;
    currentUrl = url;
    suspended = { url, fromPage: requestId === undefined, requestId, pending };
    publish();
    return !!url;
  }

  function resume() {
    // 閉じている間に別のページを開いた場合は、そのページを残す。
    if (suspended && !view && host.storageReady()) openSuspended();
  }

  const tab = {
    id,
    navigate, openHelp, action, destroy, publish, pageFind, suspend, resume,
    externalUrl(source) {
      if (source !== 'current' && source !== 'failed') return null;
      const url = source === 'failed' ? failedUrl : currentUrl;
      if (!isHelpUrl(url)) return null;
      if (!isSafeHelpDocument(helpDocumentPath)) return null;
      return pathToFileURL(helpDocumentPath).href + new URL(url).hash;
    },
    getView() { return view; },
    /**
     * タブの行に出す情報。url はタブを代表する URL（getTabUrl）。
     *
     * @returns {object} { id, title, url, favicon, loading, empty }
     */
    getSummary() {
      const contents = view?.webContents;
      const available = contents && !contents.isDestroyed?.();
      return {
        id, title, favicon,
        url: getTabUrl(),
        loading: isWaitingStorage() || (!!available && (contents.isLoading() || !!(activeLoad?.waiting && !activeLoad.done))),
        empty: isEmpty(),
      };
    },
    // 一度も開いていない新規タブか（読み込み中・失敗・ダウンロードの停止を含めて何も起きていない）。
    isEmpty,
    /**
     * 「アプリ内で開く」の対象と、タブを代表する URL（getTabUrl）が同じページか。
     *
     * @param {string} key toTabMatchKey で作った比較用の文字列
     * @returns {boolean} 同じページか
     */
    matchesUrl(key) {
      return !!key && toTabMatchKey(getTabUrl()) === key;
    },
    matchesDownload(item) {
      const load = activeLoad;
      if (!load || load.downloadAccepted || (load.done && navigationResult !== 'download-started')) return false;
      const urls = [load.url, ...[...load.requests.values()].map(request => request.url)];
      let chain;
      try { chain = item?.getURLChain?.(); } catch (_) { return false; }
      return Array.isArray(chain) && chain.some(candidate => urls.some(url => isSameDocumentUrl(candidate, url)));
    },
    acceptDownload(item) {
      if (tab.matchesDownload(item)) activeLoad.downloadAccepted = true;
    },
    rejectDownload(item) {
      // 対象操作を特定できない要求で、別のダウンロードの表示を変更しない。
      if (!tab.matchesDownload(item)) return;
      activeLoad.downloadRejected = true;
      if (navigationResult !== 'download-started') return;
      navigationResult = 'cancelled';
      publish();
    },
  };
  return tab;
}

/**
 * アプリ内ブラウザ全体（タブの一覧と並び・選んでいるタブ・表示位置・表示可否・モーダル数）を管理する。
 * セッション単位の検査（権限・リクエスト・ダウンロード）はここで 1 回だけ設定する。
 * 作成時にタブを 1 つ作って選んだ状態にする。tabId を省略した操作は選んでいるタブが対象になる。
 * タブは常に 1 つ以上あり、最後のタブを閉じると空の新しいタブ 1 つに置き換える。
 *
 * @param {object} win 親の BrowserWindow
 * @param {object} deps Electron の依存（WebContentsView・session・dialog）と案内ファイルのパス。
 *   fetchFavicon はファビコンの取得（省略時はアプリ内ブラウザのセッションで取得する）
 * @returns {object} アプリ内ブラウザの操作
 */
function createInternalBrowser(win, { WebContentsView, session, dialog, app = electron.app, shell = electron.shell, Menu = electron.Menu, clipboard = electron.clipboard, helpDocumentPath = null, fetchFavicon = null, quarantine = ensureQuarantine, requestGuard = null } = electron) {
  // 専用のセッション。保存領域の共有を取ってから用意する（issue #847）。
  let browserSession = null;
  const tabs = new Map();
  // 画面のタブの行と同じ並び（左から）。
  const tabOrder = [];
  let activeTab = null;
  let nextTabId = 1;
  let navigationOperationId = 0;
  let attachedView = null;
  let bounds = null;
  let visible = false;
  let sessionOpen = false;
  let sessionHidden = false;
  let sessionGeneration = 0;
  let modalCount = 0;
  let lastTabsPayload = '';
  let destroyed = false;
  // 同じアイコンを読み直さないよう、取得結果を少数だけ覚えておく（古いものから捨てる）。
  const faviconCache = new Map();
  const FAVICON_CACHE_LIMIT = 64;
  // 名前解決した後のアドレスを確かめ、そのアドレスに固定して接続するため、セッションの fetch ではなく専用の取得処理を使う。
  const loadFavicon = fetchFavicon || ((url, pageUrl) => fetchFaviconDataUrl(url, { pageUrl }));

  const host = {
    win, WebContentsView, dialog, helpDocumentPath, shell, Menu, clipboard,
    nextOperationId: () => ++navigationOperationId,
    // Cookie の保存し直しと消去が終わるまで、ページの読み込みを始めない。
    pendingPageLoad: () => requestGuard?.pageLoad() || null,
    storageReady: () => !requestGuard || requestGuard.storageReady(),
    sendFind(tab, payload) {
      if (!destroyed && !win.isDestroyed()) win.webContents.send('internal-browser:find-result', { ...payload, tabId: tab.id });
    },
    // 画面はタブの一覧の通知で表示するタブを切り替えるため、一覧を状態より先に送る。
    sendState(tab, state) {
      sendTabs();
      if (!win.isDestroyed()) win.webContents.send('internal-browser:state', { ...state, tabId: tab.id, active: tab === activeTab });
    },
    sendDownloadResult(result) {
      if (!destroyed && !win.isDestroyed()) win.webContents.send('internal-browser:download', result);
    },
    syncBounds,
    releaseView(view) {
      if (attachedView !== view) return;
      // closed 後はウィンドウ本体が破棄済みなので、ビューの取り外しだけ省く（issue #686）。
      if (!win.isDestroyed()) win.contentView.removeChildView(view);
      attachedView = null;
    },
    openFromPage,
    sendTabs,
    // ページで利用者が押した・タッチした・キーを打ったことを画面へ知らせる。中身は送らない。
    notifyUserInput(tab) {
      if (destroyed || win.isDestroyed() || tabs.get(tab.id) !== tab) return;
      win.webContents.send('internal-browser:user-input');
    },
    // 最後のタブを閉じたときのサイドバーの閉じ方をタブの × と揃えるため、閉じる処理は画面に任せる。
    requestCloseShortcut(tab) {
      if (destroyed || win.isDestroyed() || tabs.get(tab.id) !== tab) return;
      win.webContents.send('app:close-shortcut', { tabId: tab.id });
    },
    fetchFavicon(url, pageUrl) {
      // 取得してよいかは、覚えた結果を使う場合も含めて毎回ページとの関係で確かめる。
      if (!isAllowedFaviconTarget(url, pageUrl)) return Promise.resolve('');
      if (faviconCache.has(url)) return faviconCache.get(url);
      const request = Promise.resolve(loadFavicon(url, pageUrl)).catch(() => '');
      faviconCache.set(url, request);
      if (faviconCache.size > FAVICON_CACHE_LIMIT) faviconCache.delete(faviconCache.keys().next().value);
      // 取得に失敗したアイコンは覚えず、次に知らされたときに取り直す。
      request.then(dataUrl => { if (!dataUrl && faviconCache.get(url) === request) faviconCache.delete(url); });
      return request;
    },
  };

  function detachView() {
    const view = attachedView;
    const restoreFocus = !view.webContents.isDestroyed?.() && view.webContents.isFocused();
    win.contentView.removeChildView(view);
    attachedView = null;
    if (restoreFocus && win.isFocused()) win.webContents.focus();
  }

  function syncBounds() {
    const view = activeTab?.getView();
    // 選んでいないタブのページは画面に付けない。
    if (attachedView && attachedView !== view) detachView();
    if (!view || view.webContents.isDestroyed?.()) return;
    // 0 サイズでも描画が残るため、非表示時は親ビューから外す。
    if (!visible || modalCount > 0 || !bounds) {
      if (attachedView) detachView();
      return;
    }
    view.setBounds(bounds);
    if (!attachedView) { win.contentView.addChildView(view); attachedView = view; }
  }

  /**
   * タブの一覧（並び順・タイトル・ファビコン・読み込み中）と選んでいるタブを画面へ送る。
   * 前回と同じ内容なら送らない。
   */
  function getTabsState() {
    return {
      tabs: tabOrder.map(id => tabs.get(id).getSummary()),
      activeTabId: activeTab?.id ?? null,
      maxTabs: MAX_TABS,
      // ページを開くのを待たせている理由を画面へ知らせる。
      ...(requestGuard?.stalled() ? { stalled: requestGuard.stalled() } : {}),
    };
  }

  function sendTabs() {
    if (destroyed || win.isDestroyed()) return;
    const payload = getTabsState();
    const serialized = JSON.stringify(payload);
    if (serialized === lastTabsPayload) return;
    lastTabsPayload = serialized;
    win.webContents.send('internal-browser:tabs', payload);
  }

  // ダウンロードの保存先は専用セッションの will-download で設定する。
  const seenDownloadItems = new WeakSet();
  const completedDownloads = new Map();
  const activeDownloads = new Map();
  // main が予約した保存先だけを削除し、残存した部分ファイルを通知できるようにする。
  const cleanupDownload = savePath => {
    try { fs.unlinkSync(savePath); return true; }
    catch (error) { return error.code === 'ENOENT'; }
  };
  const MAX_ACTIVE_DOWNLOADS = 3;
  let automaticDownloadUsed = false;
  let confirmationOpen = false;
  let additionalDownloadsRejected = false;
  let nextDownloadId = 0;
  const saveDownload = (event, item, contents) => {
    const downloadTab = contents
      ? [...tabs.values()].find(tab => tab.getView()?.webContents === contents) : activeTab;
    let filename = 'download';
    try { filename = safeFilename(item?.getFilename?.()); } catch (_) {}
    // 拒否した要求の操作だけを終了させる。ポップアップなど所属不明の要求は保存しない。
    const reject = ({ notify = false, latch = false } = {}) => {
      event.preventDefault();
      downloadTab?.rejectDownload(item);
      if (latch) additionalDownloadsRejected = true;
      if (notify && !destroyed && !win.isDestroyed()) host.sendDownloadResult(latch
        ? { status: 'blocked', filename } : { status: 'failed', filename });
    };
    if (destroyed || win.isDestroyed() || !sessionOpen || !downloadTab) { reject(); return; }
    if (!item || typeof item.setSavePath !== 'function' || typeof item.once !== 'function' || !app?.getPath) {
      reject({ notify: true }); return;
    }
    if (seenDownloadItems.has(item)) return;
    seenDownloadItems.add(item);
    if (additionalDownloadsRejected) { reject(); return; }
    if (confirmationOpen || activeDownloads.size >= MAX_ACTIVE_DOWNLOADS) { reject({ notify: true }); return; }
    if (automaticDownloadUsed) {
      const currentSession = sessionGeneration;
      confirmationOpen = true;
      let accepted = false;
      try {
        accepted = dialog.showMessageBoxSync(win, {
          type: 'question', title: '追加のダウンロード',
          message: `${filename} をダウンロードしますか？`,
          detail: 'アプリ内ブラウザから追加のダウンロードが要求されました。',
          buttons: ['ダウンロード', 'キャンセル'], defaultId: 1, cancelId: 1,
        }) === 0;
      } catch (_) {
        accepted = false;
      } finally { confirmationOpen = false; }
      if (!sessionOpen || currentSession !== sessionGeneration || destroyed || win.isDestroyed()) { reject(); return; }
      if (!accepted) { reject({ notify: true, latch: true }); return; }
    }
    let savePath;
    let downloadId;
    try {
      savePath = reserveDownloadPath(app.getPath('downloads'), filename);
      item.setSavePath(savePath);
      automaticDownloadUsed = true;
      downloadTab.acceptDownload(item);
      downloadId = ++nextDownloadId;
      activeDownloads.set(item, { savePath, filename, downloadId });
      host.sendDownloadResult({ status: 'started', filename, id: downloadId });
    } catch (_) {
      if (savePath) { try { fs.unlinkSync(savePath); } catch (_) {} }
      reject({ notify: true }); return;
    }
    item.once('done', async (_doneEvent, state) => {
      if (!activeDownloads.has(item)) return;
      activeDownloads.delete(item);
      if (state !== 'completed') {
        const cleanupFailed = !cleanupDownload(savePath);
        host.sendDownloadResult({ status: 'failed', filename, id: downloadId, ...(cleanupFailed ? { cleanupFailed } : {}) });
        return;
      }
      try {
        await quarantine(savePath);
        if (destroyed) return;
        completedDownloads.set(downloadId, savePath);
        const evictedId = completedDownloads.size > 30 ? completedDownloads.keys().next().value : null;
        if (evictedId !== null) completedDownloads.delete(evictedId);
        host.sendDownloadResult({ status: 'completed', filename, id: downloadId, evictedId });
      } catch (_) {
        const cleanupFailed = !cleanupDownload(savePath);
        host.sendDownloadResult({ status: 'failed', filename, id: downloadId, ...(cleanupFailed ? { cleanupFailed } : {}) });
      }
    });
  };
  function setupSession() {
    browserSession = session.fromPartition(PARTITION);
    browserSession.setPermissionRequestHandler((_contents, permission, callback) => callback(isAllowedBrowserPermission(permission)));
    browserSession.setPermissionCheckHandler((_contents, permission) => isAllowedBrowserPermission(permission));
    browserSession.webRequest.onBeforeRequest((details, callback) => {
      const decide = () => {
        // ログイン情報を消している間（issue #847）は、新しい通信を止める。
        if (requestGuard?.blocked()) return callback({ cancel: true });
        requestGuard?.sent(details.id);
        return callback({ cancel: details.resourceType === 'mainFrame' && !isNavigationUrl(details.url) });
      };
      // Cookie の保存し直しの間は通信を待たせ、サイトが更新した値を古い値で上書きしないようにする。
      const pending = requestGuard?.pending();
      if (pending) pending.then(decide);
      else decide();
    });
    if (requestGuard) {
      // 消す前に送った通信の応答からは、Set-Cookie を取り除く。
      browserSession.webRequest.onHeadersReceived((details, callback) => {
        if (!requestGuard.stripsCookies(details.id)) return callback({});
        return callback({ responseHeaders: Object.fromEntries(Object.entries(details.responseHeaders || {})
          .filter(([name]) => name.toLowerCase() !== 'set-cookie')) });
      });
      browserSession.webRequest.onCompleted(details => requestGuard.finished(details.id));
      browserSession.webRequest.onErrorOccurred(details => requestGuard.finished(details.id));
    }
    browserSession.on('will-download', saveDownload);
  }

  /**
   * タブを 1 つ作って一覧に足す（選びはしない）。上限に達しているときは作らない。
   * タブの一覧は、このあと選ぶ・開く処理の中で送る（前に出すタブが後ろに開いたように一瞬見える通知を送らない）。
   *
   * @param {object} [options]
   * @param {number} [options.afterTabId] このタブのすぐ右に置く（省略時は末尾）
   * @returns {number|null} 作ったタブの番号（上限のときは null）
   */
  function addTab({ afterTabId } = {}) {
    if (tabs.size >= MAX_TABS) return null;
    const id = nextTabId++;
    tabs.set(id, createBrowserTab(id, host));
    const index = afterTabId === undefined ? -1 : tabOrder.indexOf(afterTabId);
    if (index < 0) tabOrder.push(id);
    else tabOrder.splice(index + 1, 0, id);
    return id;
  }

  /**
   * 指定したタブを選び、そのタブのページを画面に付け替えて、タブの一覧と状態を送り直す。
   * 画面はタブの一覧の通知で表示するタブを切り替えるため、一覧を状態より先に送る。
   *
   * @param {number} tabId タブ番号
   * @returns {boolean} 選べたか
   */
  function selectTab(tabId) {
    const tab = resolveTab(tabId);
    if (!tab) return false;
    if (tab === activeTab) return true;
    activeTab?.pageFind.stop();
    activeTab = tab;
    syncBounds();
    sendTabs();
    tab.publish({ selected: true });
    return true;
  }

  /**
   * 空の新しいタブを末尾に作って選ぶ（タブの行の「＋」）。
   *
   * @returns {number|null} 作ったタブの番号（上限のときは null）
   */
  function newTab() {
    const id = addTab();
    if (id !== null) selectTab(id);
    return id;
  }

  /**
   * タブを閉じる。選んでいるタブを閉じたときは右隣（無ければ左隣）を選ぶ。
   * 最後の 1 つを閉じたときは、空の新しいタブ 1 つに置き換えて closedLast を返す（画面はサイドバーごと閉じる）。
   *
   * @param {number} tabId タブ番号
   * @returns {object|false} { closedLast } または閉じられなかったとき false
   */
  function closeTab(tabId) {
    if (tabId === undefined) return false;
    const tab = resolveTab(tabId);
    if (!tab) return false;
    const nextId = pickTabAfterClose(tabOrder, tab.id);
    tabs.delete(tab.id);
    tabOrder.splice(tabOrder.indexOf(tab.id), 1);
    const wasActive = tab === activeTab;
    // ページで ⌘ + W を押して閉じたとき（issue #649）は、続けて押せるよう次に選んだタブのページへフォーカスを移す。
    const closedView = tab.getView();
    const pageHadFocus = !!closedView && !closedView.webContents.isDestroyed?.() && closedView.webContents.isFocused?.() === true;
    if (wasActive) activeTab = null;
    tab.destroy();
    if (nextId === null) {
      selectTab(addTab());
      return { closedLast: true };
    }
    if (wasActive) selectTab(nextId);
    else sendTabs();
    const nextView = activeTab?.getView();
    if (pageHadFocus && nextView && attachedView === nextView) nextView.webContents.focus();
    return { closedLast: false };
  }

  /**
   * ペインの URL・issue タイトル・PR ボタンの「アプリ内で開く」。
   * 同じページのタブがあればそのタブを選ぶだけにし（読み込み直さない）、選んでいるタブが空の新規タブならそこに開き、
   * それ以外は新しいタブを末尾に開いて選ぶ。上限に達しているときは開かない。
   *
   * @param {string} url 開く URL（HTTP(S) のみ）
   * @returns {object|false} { result: 'switched' | 'opened' | 'limit', tabId } または受け付けないとき false
   */
  function openUrl(url) {
    if (!isBrowserUrl(url)) return false;
    const key = toTabMatchKey(url);
    const candidates = tabOrder.map(id => tabs.get(id)).filter(tab => tab.matchesUrl(key));
    const matched = candidates.includes(activeTab) ? activeTab : candidates[0];
    if (matched) {
      selectTab(matched.id);
      return { result: 'switched', tabId: matched.id };
    }
    if (activeTab?.isEmpty()) {
      return activeTab.navigate(url) ? { result: 'opened', tabId: activeTab.id } : false;
    }
    const id = addTab();
    if (id === null) return { result: 'limit', tabId: activeTab?.id ?? null };
    selectTab(id);
    tabs.get(id).navigate(url);
    return { result: 'opened', tabId: id };
  }

  /**
   * ページの target="_blank"・window.open の要求を、要求したタブのすぐ右の新しいタブで開く。
   * 上限のときは開かず、要求したタブに上限の案内を送る。
   *
   * @param {object} sourceTab 要求したタブ
   * @param {string} url 開く URL
   * @param {string} disposition Electron の disposition（background-tab なら後ろに開く）
   */
  function openFromPage(sourceTab, url, disposition) {
    if (destroyed || tabs.get(sourceTab.id) !== sourceTab) return;
    const id = addTab({ afterTabId: sourceTab.id });
    if (id === null) {
      if (!win.isDestroyed()) win.webContents.send('internal-browser:tab-limit', { tabId: sourceTab.id, url, active: sourceTab === activeTab });
      return;
    }
    if (shouldForegroundOpenedTab(disposition)) selectTab(id);
    // HTTP(S) は読み込み先を URL 欄に出す通常の開き方、組み込みの案内ページはページ起点の開き方にする。
    tabs.get(id).navigate(url, !isBrowserUrl(url));
  }

  /**
   * tabId から対象のタブを引く。省略時は選んでいるタブ、不正・未知の番号は null。
   *
   * @param {number|undefined} tabId タブ番号
   * @returns {object|null} タブ
   */
  function resolveTab(tabId) {
    if (tabId === undefined) return activeTab;
    if (!Number.isSafeInteger(tabId) || tabId <= 0) return null;
    return tabs.get(tabId) || null;
  }

  function cancelActiveDownloads() {
    // 完了通知と競合しないよう先に追跡を外し、main が予約したパスだけを削除する。
    for (const [item, { savePath, filename, downloadId }] of activeDownloads) {
      activeDownloads.delete(item);
      try { item.cancel?.(); } catch (_) {}
      if (!cleanupDownload(savePath)) host.sendDownloadResult({ status: 'failed', filename, id: downloadId, cleanupFailed: true });
    }
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    browserSession?.removeListener('will-download', saveDownload);
    cancelActiveDownloads();
    for (const tab of tabs.values()) tab.destroy();
  }

  activeTab = tabs.get(addTab());

  function resumeTabs() {
    if (destroyed) return;
    for (const id of tabOrder) tabs.get(id).resume();
    syncBounds();
    sendTabs();
  }

  if (!requestGuard) setupSession();
  else {
    requestGuard.onStorageReady(() => {
      if (destroyed) return;
      setupSession();
      // 共有を待っている間に開こうとしたページを読み込む。
      resumeTabs();
    });
  }

  return {
    navigate(url, fromPage = false, requestId, { tabId } = {}) {
      const tab = resolveTab(tabId);
      return tab ? tab.navigate(url, fromPage, requestId) : false;
    },
    openHelp({ tabId } = {}) {
      const tab = resolveTab(tabId);
      return tab ? tab.openHelp() : false;
    },
    action(name, { tabId } = {}) {
      const tab = resolveTab(tabId);
      return tab ? tab.action(name) : false;
    },
    externalUrl(source, { tabId } = {}) {
      const tab = resolveTab(tabId);
      return tab ? tab.externalUrl(source) : null;
    },
    publish({ tabId } = {}) { resolveTab(tabId)?.publish(); },
    addTab(options) {
      const id = addTab(options);
      if (id !== null) sendTabs();
      return id;
    },
    find(tabId, operation) {
      const tab = resolveTab(tabId);
      if (!tab || tab !== activeTab || tab.isEmpty()) return false;
      if (operation?.focus === true) { tab.getView()?.webContents.focus(); return true; }
      return tab.pageFind.run(operation);
    },
    selectTab,
    newTab,
    closeTab,
    openUrl,
    // 画面の起動時に、その時点のタブの一覧を渡す（作成時の通知は画面の読み込み前で届かないため）。
    getTabsState,
    refreshTabs: sendTabs,
    getTabIds() { return [...tabOrder]; },
    // ログイン情報を消す前に、全タブのページを閉じる。戻り値は、後で読み込み直すタブの数。
    suspendTabs() {
      return tabOrder.filter(id => tabs.get(id).suspend()).length;
    },
    resumeTabs,
    getActiveTabId() { return activeTab?.id ?? null; },
    destroy,
    showDownload(id) {
      if (!Number.isSafeInteger(id) || !completedDownloads.has(id)) return false;
      shell.showItemInFolder(completedDownloads.get(id));
      return true;
    },
    releaseDownload(id) {
      if (!Number.isSafeInteger(id) || id <= 0) return false;
      return completedDownloads.delete(id);
    },
    setBounds(rect) { bounds = validateBrowserBounds(rect, win.getContentBounds()); syncBounds(); return !!bounds; },
    setVisible(value) { visible = value === true; syncBounds(); },
    setSessionOpen(value) {
      if (typeof value !== 'boolean' && value !== 'hidden') return;
      const open = value === true;
      const hidden = value === 'hidden';
      if (sessionOpen === open && sessionHidden === hidden) return;
      sessionOpen = open;
      sessionHidden = hidden;
      sessionGeneration++;
      // 確認中の要求は世代で無効化し、既に始まった保存は明示的な終了まで保つ。
      if (value === false) {
        for (const tab of tabs.values()) tab.pageFind.stop();
        cancelActiveDownloads();
        automaticDownloadUsed = false;
        additionalDownloadsRejected = false;
        host.sendDownloadResult({ status: 'session-closed' });
      }
    },
    setModalCount(value) { if (!Number.isInteger(value) || value < 0) return; modalCount = value; syncBounds(); },
  };
}

module.exports = { createInternalBrowser, createBrowserTab };
