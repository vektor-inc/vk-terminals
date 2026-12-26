'use strict';

// HTTP API（既定 13847 番ポート）へのアクセストークン認証（issue #313）に関する
// 純粋関数群。main.js から Electron 依存を切り離してテストしやすくするため、
// このファイルは Node 標準の crypto と、同じく Electron 非依存の utils/loopbackHost.js /
// utils/staticRoutes.js にのみ依存する。

const crypto = require('crypto');
const { isLoopbackHost } = require('./loopbackHost');
// 認証を免除する静的ファイルの一覧は utils/staticRoutes.js を正とする（issue #396
// 安藤のセキュリティレビュー指摘・LOW-9。「配信する表」と「免除する集合」が別々の
// 2つのリストだと、新しい静的ファイルを追加する際に片方だけ書き足す事故が起こりうるため）。
const { allExemptStaticPaths } = require('./staticRoutes');

// トークンは crypto.randomBytes で生成する暗号論的に安全な乱数（32byte = 256bit）を
// 16進文字列（64文字固定長）にしたもの。固定長にしておくことで、
// timingSafeEqualStrings の「長さが違う場合の扱い」の判断がシンプルになる。
const API_TOKEN_BYTES = 32;

// Cookie 認証で使う Cookie 名。
const AUTH_COOKIE_NAME = 'vk_terminals_token';

// Cookie の有効期限（365日）。認証が通るたびに付け直す（ローリング更新）。
const AUTH_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;

/**
 * アクセストークンを新規生成する。
 * crypto.randomBytes（暗号論的に安全な乱数）を使い、利用者に安全な文字列を
 * 考えさせない。
 * @returns {string} 64文字の16進文字列（256bit相当）
 */
function generateApiToken() {
  return crypto.randomBytes(API_TOKEN_BYTES).toString('hex');
}

// generateApiToken() の出力形式（16進 64 文字）に一致する文字列だけを判定する。
const API_TOKEN_FORMAT_PATTERN = new RegExp(`^[0-9a-f]{${API_TOKEN_BYTES * 2}}$`);

/**
 * 文字列が generateApiToken() の出力形式（16進 64 文字）に一致するかを判定する。
 * config.json の apiToken は利用者が直接編集できる設定キーのため、「1234」のような
 * 短く推測しやすい値に書き換えられていても、空文字でなければそのまま採用してしまう
 * 実装は総当たりで突破されうる（issue #313 レビュー対応・中-4）。既存トークンを
 * 読み込む際はこの関数で形式を確認し、一致しない場合は再生成すべきと判断する。
 * @param {unknown} token
 * @returns {boolean}
 */
function isValidApiTokenFormat(token) {
  return typeof token === 'string' && API_TOKEN_FORMAT_PATTERN.test(token);
}

// タイミングセーフ比較を行う前の長さ上限。トークン自体は 64 文字固定だが、
// リクエスト側（Authorization ヘッダ・Cookie・?token= クエリ）は攻撃者が任意長の
// 文字列を送れるため、上限を設けずに Buffer 変換すると無駄に大きな割り当てを
// 強いられうる（軽微な DoS 耐性）。長さそのものは公開情報同然のため、上限超過を
// 理由にした早期 return はタイミング上の情報漏えいにならない。
const MAX_COMPARABLE_TOKEN_LENGTH = 256;

/**
 * トークン同士を、文字列長に関わらず同じ時間で比較する。
 * 通常の `===` 比較は不一致箇所までの時間差でトークンを推測されうるため使わない。
 * crypto.timingSafeEqual は長さが異なる Buffer を渡すと throw するため、
 * 長さ違いの場合は同じ長さのダミー比較を行ってから false を返す（早期 return で
 * 分岐時間が短くなることを避ける）。トークン長は generateApiToken の出力で固定
 * されており公開情報同然のため、長さの一致有無だけが分かることは実質的な
 * 情報漏えいにならない。
 * @param {string} a
 * @param {string} b
 * @returns {boolean} 完全一致すれば true
 */
function timingSafeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a === '' || b === '') return false;
  if (a.length > MAX_COMPARABLE_TOKEN_LENGTH || b.length > MAX_COMPARABLE_TOKEN_LENGTH) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA); // 分岐後も同程度の時間を使う
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

// ループバックアドレスの判定は utils/loopbackHost.js（isLoopbackHost）に集約している。
// renderer/app.js の `apiHost` 入力欄の即時案内（getApiHostAuthNotice）とここで
// 判定基準が分かれていると、画面上の案内と実際の認証要否がずれるため（issue #313
// レビュー対応・PR #315 指摘）、両方が同じ関数を参照する。

/**
 * 現在の状況から認証を必須にするかどうかを判定する。
 * 判定は「設定ファイルに書かれた値」ではなく「実際に待ち受けに成功したアドレス」
 * （actualHost）で行う（必須条件・issue #313）。理由:
 *   (a) 設定を保存しても待ち受け先は再起動するまで切り替わらない
 *   (b) Tailscale の IP に繋げない場合、127.0.0.1 へ自動フォールバックする仕組みがある
 * 待ち受け開始前で actualHost が未確定（空文字）の間は、安全側に倒して認証必須とする。
 * requireAlways（config.json の apiRequireAuthAlways）が true の場合は、
 * `tailscale serve --bg` のように apiHost が 127.0.0.1 のまま外部公開される
 * ケースに対応するため、待ち受けアドレスに関わらず認証必須にする。
 * @param {{ actualHost?: string, requireAlways?: boolean }} params
 * @returns {boolean} 認証必須なら true
 */
function shouldRequireAuth({ actualHost, requireAlways } = {}) {
  if (requireAlways) return true;
  const host = typeof actualHost === 'string' ? actualHost.trim() : '';
  if (!host) return true; // 未確定（起動直後の一瞬）は認証必須側に倒す
  return !isLoopbackHost(host);
}

/**
 * `Cookie:` ヘッダを `{ name: value }` のオブジェクトへ分解する。
 * @param {string|undefined} cookieHeader
 * @returns {Record<string, string>}
 */
function parseCookieHeader(cookieHeader) {
  // __proto__ 等のキーが渡っても Object.prototype を汚染しないよう、プロトタイプの
  // 無いオブジェクトを器にする（settingsTargets.js の hasUnsafeKeySegment と同じ考え方）。
  const cookies = Object.create(null);
  if (typeof cookieHeader !== 'string' || !cookieHeader) return cookies;
  cookieHeader.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx === -1) return;
    const name = part.slice(0, idx).trim();
    const rawValue = part.slice(idx + 1).trim();
    if (!name) return;
    try {
      cookies[name] = decodeURIComponent(rawValue);
    } catch (_e) {
      cookies[name] = rawValue;
    }
  });
  return cookies;
}

/**
 * リクエストからトークンを取り出す。
 * `Authorization: Bearer <token>` ヘッダ（curl・スクリプト経路）を優先し、
 * 無ければ Cookie（スマホのブラウザ経路）を見る。
 * @param {import('http').IncomingMessage} req
 * @returns {{ token: string, source: 'header'|'cookie'|'none' }}
 */
function extractTokenFromRequest(req) {
  const headers = (req && req.headers) || {};
  const authHeader = headers['authorization'];
  if (typeof authHeader === 'string') {
    const m = authHeader.match(/^Bearer\s+(.+)$/i);
    if (m && m[1].trim()) return { token: m[1].trim(), source: 'header' };
  }
  const cookies = parseCookieHeader(headers['cookie']);
  if (cookies[AUTH_COOKIE_NAME]) return { token: cookies[AUTH_COOKIE_NAME], source: 'cookie' };
  return { token: '', source: 'none' };
}

// Cookie に載せる値は、トークン本体ではなくここから導出した値にする（PR #315
// 安藤のセキュリティレビュー指摘・必須-5）。Cookie はポートを区別しない
// （RFC 6265）ため、apiHost を Tailscale IP にしてスマホを登録すると、ブラウザは
// `vk_terminals_token=<値>` をそのホスト全体（他のポートで動く別サービスも含む）に
// 対して送ってしまう。
//
// 【この導出値化が守るもの・守らないもの（PR #315 再レビュー指摘・修正-2）】
// 導出値は isAuthorizedRequest が Authorization: Bearer 経由でもそのまま受理する
// （下記参照）ため、本体トークンと同じ権限を持つ完全な資格情報である。ポート違いの
// 別サービスへ Cookie が漏れた場合、その受け取り側のログに残る値で新規ペイン作成・
// コマンド送信など何でもできてしまう点は、トークン本体を直接 Cookie に載せていた
// 場合と変わらない。
// この導出値化が守るのは、その漏えい経路で「マスター値」（設定パネルに表示され、
// AirDrop 等でスマホへ運ぶ本体トークン。これが漏れると再発行しない限り無効化
// できない）まで一緒に読まれることだけである。HMAC の鍵に本体トークンを使うことで、
// 導出値からトークン本体を逆算できないようにしている。'cookie-v1' は用途を固定する
// ためのドメイン分離用文字列で、将来 Cookie 以外の派生値が必要になった場合に
// 別の文字列を使えば値が衝突しない。
//
// この構造（暗号化されない HTTP ＋ ホスト単位で送られる Cookie）では、上記の
// ポート違い漏えいそのものは構造的に防げない（`__Host-` プレフィックスは HTTPS が
// 必須で使えず、`tailscale serve` 経由かどうかもアプリ側から判別できない）。
// 運用上の回避策は README の「セキュリティ上の注意」に記載している。
// 導出値を「秘密ではない値」として扱わないこと（ログ・画面・URL に出さない）。
function deriveCookieToken(apiToken) {
  return crypto.createHmac('sha256', apiToken).update('cookie-v1').digest('hex');
}

/**
 * リクエストが正しいトークンを提示しているか判定する（timing-safe）。
 * トークン本体（Authorization ヘッダ経由で送られる想定）と、Cookie 用に導出した
 * 値（deriveCookieToken）のどちらでも通す。Cookie にはトークン本体ではなく
 * 導出値だけを載せる設計（buildAuthCookieHeader）にしたため、Cookie 経由で送られて
 * くるのは導出値である。
 * @param {import('http').IncomingMessage} req
 * @param {string} expectedToken 現在有効なアクセストークン（本体）
 * @returns {boolean}
 */
function isAuthorizedRequest(req, expectedToken) {
  if (typeof expectedToken !== 'string' || !expectedToken) return false;
  const { token } = extractTokenFromRequest(req);
  if (!token) return false;
  if (timingSafeEqualStrings(token, expectedToken)) return true;
  return timingSafeEqualStrings(token, deriveCookieToken(expectedToken));
}

/**
 * 認証 Cookie の `Set-Cookie` ヘッダ値を組み立てる。
 * HttpOnly・SameSite=Strict を付け、有効期限は 365 日（呼び出す都度、この関数を
 * 使って付け直すことでローリング更新になる）。値はトークン本体ではなく
 * deriveCookieToken() で導出した値にする（PR #315 レビュー指摘・上の解説を参照）。
 * @param {string} token 現在有効なアクセストークン（本体）
 * @returns {string}
 */
function buildAuthCookieHeader(token) {
  const encoded = encodeURIComponent(deriveCookieToken(token));
  return `${AUTH_COOKIE_NAME}=${encoded}; Max-Age=${AUTH_COOKIE_MAX_AGE_SECONDS}; Path=/; HttpOnly; SameSite=Strict`;
}

/**
 * このリクエストが、初回登録を済ませた端末からのものかを判定する（相談ルームの入口。issue #825）。
 * 登録済みを示すのは初回登録で発行した Cookie だけとする。認証が不要な接続元かどうか・Authorization ヘッダは見ない。
 * 呼ぶたびに現在のトークンと照合するため、再発行すると登録済みだった端末はすぐに通らなくなる。
 * @param {import('http').IncomingMessage} req
 * @param {string} expectedToken 現在有効なアクセストークン（本体）
 * @returns {boolean} 確かめられないときは false
 */
function isRegisteredDevice(req, expectedToken) {
  if (!isValidApiTokenFormat(expectedToken)) return false;
  const cookie = parseCookieHeader(req?.headers?.cookie)[AUTH_COOKIE_NAME];
  return timingSafeEqualStrings(cookie, deriveCookieToken(expectedToken));
}

/**
 * 端末の登録の世代。通知の宛先に記録し、今の登録の宛先かどうかを照合する（issue #825）。
 * Cookie 用の値とは用途を分けて導出するため、この値は認証に使えない。
 * @param {string} apiToken 現在有効なアクセストークン（本体）
 * @returns {string} 確かめられないときは空文字
 */
function deriveRegistrationGeneration(apiToken) {
  if (!isValidApiTokenFormat(apiToken)) return '';
  return crypto.createHmac('sha256', apiToken).update('push-registration-v1').digest('hex');
}

/** Cookie の有効期限を付け直すのは、登録の Cookie で通った要求だけにする。 */
function shouldRefreshAuthCookie(req, expectedToken) {
  return extractTokenFromRequest(req).source === 'cookie' && isRegisteredDevice(req, expectedToken);
}

// 認証を課さない GET パス（issue #313 レビュー対応・重大-2）。
//   - `/api/health`: ヘルスチェック用途。ここだけこのファイルで直接管理する
//     （utils/staticRoutes.js は「静的ファイル」の一覧であり、動的な /api/* は含めない）。
//   - それ以外（utils/staticRoutes.js の allExemptStaticPaths()）はいずれも
//     「ページ本体を構成する静的ファイル」で、アプリに同梱された固定の内容のみを返し、
//     利用者データを一切含まない（誰が読んでも実害が無い）。ここを免除しないと、
//     未登録・Cookie 失効の端末がブラウザでモバイルページを開いた際にページの
//     HTML/CSS/JS 自体が読み込めず、`{"error":"unauthorized"}` という生の JSON しか
//     出せない（画面側の JS が 401 を検知して確定文言を出す、という設計そのものが
//     成立しない）。データを返す `/api/*` はここに載せず、引き続きすべて認証対象のまま。
//     一覧の実体（パスとファイルの対応）は utils/staticRoutes.js を正としており
//     （issue #396 安藤のセキュリティレビュー指摘・LOW-9）、ここでは免除集合として
//     取り込むだけにする。
const AUTH_EXEMPT_GET_PATHS = new Set([
  '/api/health',
  ...allExemptStaticPaths(),
]);

/**
 * このメソッド・パスの組が認証不要かどうかを判定する。main.js の認証ゲートはこの
 * 関数だけを見て免除可否を決める。「免除はここだけ」という前提をこの 1 か所（と
 * 対応するテスト）だけで担保する。
 * @param {string} method
 * @param {string} pathname
 * @returns {boolean}
 */
function isAuthExemptPath(method, pathname) {
  return method === 'GET' && AUTH_EXEMPT_GET_PATHS.has(pathname);
}

/**
 * `GET /?token=<トークン>`（スマホ初回登録経路）を評価する。
 * 正しいトークンなら「トークンを取り除いた `/` へリダイレクトする」判定を返す
 * （ブックマーク・履歴にトークンが残らないようにするため）。誤ったトークンなら
 * 認証失敗を返す。main.js のルーティングとこの関数のテストの両方が同じ実装を
 * 参照することで、リダイレクト先にトークンが残らないことを保証する。
 * @param {string} providedToken リクエストの `?token=` クエリ値
 * @param {string} expectedToken 現在有効なアクセストークン
 * @returns {{ authorized: true, redirectLocation: string } | { authorized: false, redirectLocation: null }}
 */
function evaluateTokenRegistration(providedToken, expectedToken) {
  if (timingSafeEqualStrings(providedToken, expectedToken)) {
    return { authorized: true, redirectLocation: '/' };
  }
  return { authorized: false, redirectLocation: null };
}

module.exports = {
  API_TOKEN_BYTES,
  AUTH_COOKIE_NAME,
  AUTH_COOKIE_MAX_AGE_SECONDS,
  generateApiToken,
  isValidApiTokenFormat,
  timingSafeEqualStrings,
  isLoopbackHost,
  shouldRequireAuth,
  parseCookieHeader,
  extractTokenFromRequest,
  isAuthorizedRequest,
  isRegisteredDevice,
  deriveRegistrationGeneration,
  shouldRefreshAuthCookie,
  deriveCookieToken,
  buildAuthCookieHeader,
  isAuthExemptPath,
  evaluateTokenRegistration,
  // テスト専用の公開（安藤のセキュリティレビュー再指摘・A-4）。utils/staticRoutes.js の
  // 表が増えるだけで静かに認証免除が広がらないよう、tests/apiAuth.test.js が
  // 「免除パスの集合 === 明示列挙したパス」の完全一致を確認するために使う。
  // アプリ本体（main.js）はこの値を直接参照せず isAuthExemptPath() 経由で使うこと。
  AUTH_EXEMPT_GET_PATHS,
};
