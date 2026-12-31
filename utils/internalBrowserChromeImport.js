'use strict';

// Chrome のログイン状態をアプリ内ブラウザへ取り込む（issue #848）。
// Cookie の値と鍵はこのプロセスの中だけで扱い、戻り値、ログ、例外には含めない。

const { toSetCookieParams } = require('./internalBrowserData');
const {
  createChromeCookieReader, deriveCookieKey, toCookie, isKnownEncryption, ChromeReadError,
} = require('./chromeCookieReader');
const { siteOfHost, cautionOfSite, CAUTION_LABELS } = require('./siteDomain');

// 1 回に選べるサイトの数の上限。実行の直前の OS 標準の確認に、全サイトの名前を出せる数にする。
const MAX_SITES = 20;

// 置き換えるのは、区切り（CHIPS）の無い Cookie だけ。区切りのある Cookie は消さず、書き換えない。
const isReplaceable = cookie => !cookie.partitionKey && !cookie.partitionKeyOpaque;
const sameIdentity = (a, b) => a.name === b.name && a.domain === b.domain && a.path === b.path;
const isAlive = cookie => cookie.session || cookie.expires * 1000 > Date.now();
// Secure でない Cookie は、同じ名前の Secure な Cookie があると登録できないため、先に登録する。
const insecureFirst = (a, b) => Number(a.secure) - Number(b.secure);

async function siteCookies(send, site) {
  const { cookies } = await send('Network.getAllCookies');
  return cookies.filter(cookie => isReplaceable(cookie) && siteOfHost(cookie.domain) === site);
}

// partitionKey を渡さない削除は、区切りの無い Cookie だけを消す（Electron 44 の実物で確認。CHIPS は残る）。
async function removeCookies(send, cookies) {
  for (const { name, domain, path } of cookies) await send('Network.deleteCookies', { name, domain, path });
}

async function addCookies(send, cookies) {
  for (const cookie of [...cookies].sort(insecureFirst)) {
    const result = await send('Network.setCookie', toSetCookieParams(cookie));
    if (result?.success !== true) throw new Error('cookie rejected');
  }
}

// 元に戻したと言えるのは、控えた Cookie が属性まで同じ内容で入っているとき。
function isRestored(current, saved) {
  const found = current.find(cookie => sameIdentity(cookie, saved));
  if (!found) return false;
  const keys = ['value', 'secure', 'httpOnly', 'sameSite', 'priority', 'session', 'sourcePort'];
  // Secure で保存元が http の組は登録できないため、保存元の方式は https になる。
  if (!(saved.secure && saved.sourceScheme === 'NonSecure')) keys.push('sourceScheme');
  return keys.every(key => found[key] === saved[key])
    && (saved.session || Math.abs(found.expires - saved.expires) < 1);
}

/**
 * 1 サイトの Cookie を置き換える。登録して保存を終えた後に読み戻し、そろっていなければ元に戻す。
 * 保存を終えた後の読み戻しを最後の照合とし、その後に開いているページが書く Cookie は判定の対象にしない。
 *
 * @param {Function} send CDP の呼び出し
 * @param {string} site
 * @param {object[]} cookies 取り込む Cookie（同じ名前・ドメイン・パスは 1 件）
 * @param {Function} flush 保存ファイルへの書き込み。拒否か時間切れなら reject する
 * @param {Function} [onImported] imported を返すときに、登録した予定の一覧を渡す
 * @returns {Promise<'imported'|'no-cookies'|'failed'|'restore-failed'|'save-unconfirmed'|'restore-unconfirmed'>}
 *   no-cookies と failed は元のまま、restore-failed は元に戻せたと確かめられない。
 *   save-unconfirmed は取り込んだ内容、restore-unconfirmed は元の内容と一致したが、保存を確認できない
 */
async function replaceSiteCookies(send, site, cookies, flush, onImported) {
  let saved;
  try { saved = await siteCookies(send, site); }
  catch (_) { return 'failed'; }
  // 登録する予定は削除の直前に確定する。有効なものが無ければ、今の Cookie に触れない。
  const planned = cookies.filter(isAlive);
  if (!planned.length) return 'no-cookies';
  let written = false;
  const write = (method, params) => {
    written = true;
    return send(method, params);
  };
  // 書き換えた内容を保存し、保存できたかを返す。何も書き換えていなければ、保存の確認は要らない。
  const persist = async () => {
    if (!written) return true;
    try { await flush(); return true; }
    catch (_) { return false; }
  };
  try {
    await removeCookies(write, saved);
    // 消し残すと、別のアカウントの Cookie が混ざる。
    if ((await siteCookies(send, site)).length) throw new Error('cookie not removed');
    await addCookies(write, planned);
    // 保存を待つ間に開いているページが Cookie を足すことがあるため、読み戻しは保存の後にする。
    const persisted = await persist();
    const current = await siteCookies(send, site);
    // 登録は成功を返しても保存されないことがある。読み戻して、予定の全件とちょうど一致することを確かめる。
    // 途中で期限が切れて欠けた場合や、開いているページが Cookie を足した場合も、元に戻す。
    const matched = current.length === planned.length
      && planned.every(cookie => current.some(found => sameIdentity(found, cookie) && found.value === cookie.value));
    if (!matched) throw new Error('cookie mismatch');
    if (!persisted) return 'save-unconfirmed';
    onImported?.(planned);
    return 'imported';
  } catch (_) {
    try {
      await removeCookies(write, await siteCookies(send, site));
      await addCookies(write, saved.filter(isAlive));
      const persisted = await persist();
      // 件数もそろえる。取り込み途中の Cookie が残っていれば、元に戻せたことにしない。
      const restored = (await siteCookies(send, site)).filter(isAlive);
      const originals = saved.filter(isAlive);
      if (restored.length !== originals.length || !originals.every(cookie => isRestored(restored, cookie))) {
        return 'restore-failed';
      }
      return persisted ? 'failed' : 'restore-unconfirmed';
    } catch (_error) {
      // 途中まで書き換えた内容も保存しておく。
      await persist();
      return 'restore-failed';
    }
  }
}

/**
 * 実行の直前の確認に出す本文。全サイトの名前を、注意の印が付くサイトを先頭にして 1 行ずつ並べる。
 *
 * @param {string[]} sites
 * @returns {string}
 */
function buildConfirmDetail(sites) {
  const listed = sites.map(site => ({ site, kind: cautionOfSite(site) }))
    .sort((a, b) => Boolean(b.kind) - Boolean(a.kind) || (a.site < b.site ? -1 : 1))
    .map(({ site, kind }) => (kind ? `${site}（${CAUTION_LABELS[kind]}）` : site));
  return [...listed, '', 'アプリ内ブラウザにある同じサイトの Cookie は置き換わります。'].join('\n');
}

// 選んだサイトの行を復号する。復号できない Cookie があるサイトは、何も書き換えずに失敗にする。
function decryptSites({ hostHash, sites }, key) {
  // 知らない暗号化の方式があれば、どのサイトも書き換える前に中止する。
  for (const { rows } of sites.values()) {
    if (!rows.every(isKnownEncryption)) throw new ChromeReadError('unsupported');
  }
  return [...sites].map(([site, { rows, expired, partitioned }]) => {
    const excluded = { expired, partitioned };
    if (!rows.length) return { site, excluded, status: 'no-cookies' };
    // 保存元の違いで同じ Cookie が 2 行あるときは、後に更新した方を使う。
    const latest = new Map();
    for (const row of [...rows].sort((a, b) => a.updated - b.updated)) {
      latest.set(JSON.stringify([row.host, row.name, row.path]), row);
    }
    try {
      // 更新時刻は「開く」のアドレスを決めるのに使う。登録の命令には含まれない。
      const cookies = [...latest.values()].map(row => ({ ...toCookie(row, key, hostHash), updated: row.updated }));
      return { site, excluded, cookies };
    } catch (error) {
      if (error.reason !== 'decrypt-failed') throw error;
      return { site, excluded, status: 'failed' };
    }
  });
}

// 先頭に . がある Cookie はそのホストとサブドメインへ、無い Cookie はそのホストだけへ送られる。
const isSentTo = (domain, host) => (domain.startsWith('.')
  ? host === domain.slice(1) || host.endsWith(domain) : host === domain);

// Cloudflare の bot 対策の Cookie。ログインと関係なくサイト全体へ付くため、「開く」のアドレスの手がかりにしない。
const BOT_COOKIE_NAMES = ['__cf_bm', '_cfuvid'];

// 自分の端末を指すホスト。開発サーバーは http のまま Secure の Cookie を発行することがある。
const isLoopback = host => host === 'localhost' || host.endsWith('.localhost') || host === '[::1]'
  || /^127(\.\d+){3}$/.test(host);

/**
 * 結果の「開く」が開くアドレス。取り込んだ Cookie が使われるホストの先頭のページにする。
 *
 * @param {string} site
 * @param {object[]} cookies 取り込んだ Cookie。無ければサイト名から決める
 * @returns {string}
 */
function siteUrl(site, cookies = []) {
  // ホストは、ログインに使われることが多い HttpOnly を手がかりにする。解析用の Cookie に引かれないようにする。
  const others = cookies.filter(cookie => !BOT_COOKIE_NAMES.includes(cookie.name));
  const usable = others.length ? others : cookies;
  const httpOnly = usable.filter(cookie => cookie.httpOnly);
  const clues = httpOnly.length ? httpOnly : usable;
  const sentTo = (list, host) => list.filter(cookie => isSentTo(cookie.domain, host));
  let host = site;
  if (clues.length && !sentTo(clues, site).length) {
    // 送られる Cookie が多いホスト、同数なら短いホスト名、それも同じなら名前順。
    [{ name: host }] = [...new Set(clues.map(cookie => cookie.domain.replace(/^\./, '')))]
      .map(name => ({ name, count: sentTo(clues, name).length }))
      .sort((a, b) => b.count - a.count || a.name.length - b.name.length || (a.name < b.name ? -1 : 1));
  }
  // 通信方式は、選んだホストで使う取り込み済みの Cookie 全体で決める。
  // ループバックは、開発サーバーを http で開けるように、手がかりで決める。
  const sent = sentTo(cookies, host);
  const sentClues = sentTo(clues, host);
  const judged = isLoopback(host) ? sentClues : sent;
  // IP アドレスや 1 語のホスト名は、方式の手がかりが無ければ http で開く。
  const local = !host.includes('.') || host.startsWith('[') || /^[\d.]+$/.test(host);
  const hasSource = scheme => judged.some(cookie => cookie.sourceScheme === scheme);
  let secure = hasSource('Secure') || judged.some(cookie => cookie.secure);
  if (!hasSource('Secure')) {
    // ループバックは、Secure の有無より保存元の http を優先する。
    if (hasSource('NonSecure')) secure = secure && !isLoopback(host);
    else secure = secure || !local;
  }
  // ポートは、開く方式と同じ保存元のうち、最後に更新した Cookie のものを使う。手がかりに無ければ全体から選ぶ。
  const source = secure ? 'Secure' : 'NonSecure';
  const withPort = list => list.filter(cookie => cookie.sourceScheme === source && cookie.sourcePort > 0);
  const fromClues = withPort(sentClues);
  const [latest] = (fromClues.length ? fromClues : withPort(sent)).sort((a, b) => b.updated - a.updated);
  const port = latest && latest.sourcePort !== (secure ? 443 : 80) ? `:${latest.sourcePort}` : '';
  return `${secure ? 'https' : 'http'}://${host}${port}/`;
}

/**
 * @param {object} deps
 * @param {boolean} deps.available 使える環境か（macOS で、Cookie の暗号化が有効な同梱版）
 * @param {object} deps.sources resolveChromeImportSources() の戻り値
 * @param {object} deps.data createInternalBrowserData() の戻り値
 * @param {Function} deps.getSession アプリ内ブラウザのセッションを返す
 * @param {Function} deps.getOpenUrls タブで開いている URL の一覧を返す
 * @param {Function} deps.confirm 実行の直前の確認。{ profileName, sites } を受け、進めるなら true を返す
 * @param {object} [deps.log]
 * @returns {object} { listProfiles, listSites, run }。どれも { ok: false, reason } か ok: true を返す
 */
function createChromeImport({ available, sources, data, getSession, getOpenUrls, confirm, log = console }) {
  const reader = createChromeCookieReader({ chromeDir: available ? sources.chromeDir : null });
  const unavailable = { ok: false, reason: 'unavailable' };
  // 例外の中身は画面へもログへも出さず、理由の符号だけにする。
  const failure = error => ({ ok: false, reason: error?.reason || 'failed' });
  // 保存領域の共有を取れていない間は、専用のセッションを使わない。
  const storageReady = () => !!data.requestGuard.storageReady();

  async function listProfiles() {
    if (!available) return unavailable;
    try {
      const profiles = reader.listProfiles();
      return profiles.length ? { ok: true, profiles } : { ok: false, reason: 'no-profiles' };
    } catch (error) { return failure(error); }
  }

  async function listSites(profileId) {
    if (!available) return unavailable;
    if (!storageReady()) return { ok: false, reason: 'in-use' };
    try {
      const names = await reader.listSites(profileId);
      const inApp = new Set((await getSession().cookies.get({})).map(cookie => siteOfHost(cookie.domain)));
      const open = new Set();
      for (const url of getOpenUrls()) {
        try {
          const { protocol, hostname } = new URL(url);
          if (protocol === 'https:' || protocol === 'http:') open.add(siteOfHost(hostname));
        } catch (_) { /* URL でないタブは数えない */ }
      }
      const sites = names.map(site => ({
        site, caution: cautionOfSite(site), inApp: inApp.has(site), open: open.has(site),
      })).sort((a, b) => b.open - a.open || (a.site < b.site ? -1 : 1));
      return { ok: true, sites, maxSites: MAX_SITES };
    } catch (error) { return failure(error); }
  }

  async function replaceAll(job, plans) {
    return job.replace(async ({ send, flush, writeUnknown }) => {
      let stopped = false;
      // 途中で問題が起きて、取り込まずに残したサイトがあるか。
      let interrupted = false;
      const results = [];
      for (const plan of plans) {
        let { status } = plan;
        // 「開く」のアドレスに使うのは、取り込めたと確かめたサイトの、登録した Cookie だけ。
        let importedCookies = [];
        // 中止は、サイトの区切りで行う（書き換え中のサイトは最後まで進める）。
        if (!status && (stopped || job.signal.aborted)) {
          status = 'failed';
          if (stopped) interrupted = true;
        }
        if (!status) {
          status = await replaceSiteCookies(send, plan.site, plan.cookies, async () => {
            try { await flush(); }
            catch (error) {
              log.warn('[vk-terminals] chrome import could not flush cookies');
              // 保存を確認できないときは、残りのサイトを書き換えない。
              stopped = true;
              throw error;
            }
          }, registered => { importedCookies = registered; });
          // 元に戻せなかったときは、残りのサイトを書き換えない。
          if (status === 'restore-failed' || writeUnknown()) stopped = true;
        }
        const url = siteUrl(plan.site, importedCookies);
        results.push({ site: plan.site, status, excluded: plan.excluded, url });
      }
      // 書き込みの結果が分からないときは、アプリの再起動まで通信が止まる。
      return { results, ...(interrupted ? { interrupted } : {}), ...(writeUnknown() ? { restart: true } : {}) };
    });
  }

  /**
   * 選んだサイトを取り込む。
   *
   * @param {{profileId: string, sites: string[]}} request 画面からの値（信用しない）
   * @returns {Promise<object>} { ok: true, results, interrupted?, restart? } か { ok: false, reason }
   */
  async function run(request) {
    if (!available) return unavailable;
    const { profileId, sites } = request || {};
    if (typeof profileId !== 'string' || !Array.isArray(sites) || !sites.length || sites.length > MAX_SITES
      || !sites.every(site => typeof site === 'string' && site !== '')) {
      return { ok: false, reason: 'invalid' };
    }
    const job = data.beginImport();
    if (job.reason) return { ok: false, reason: job.reason };
    try {
      if (!storageReady()) return { ok: false, reason: 'in-use' };
      const profile = reader.listProfiles().find(candidate => candidate.id === profileId);
      if (!profile) return { ok: false, reason: 'profile-not-found' };
      const selected = [...new Set(sites)];
      // 画面からの名前は、確認の文面に出す前に Chrome 側の一覧と照合する。
      const known = new Set(await reader.listSites(profileId));
      if (!selected.every(site => known.has(site))) return { ok: false, reason: 'sites-changed' };
      // 取り込みの前に、Cookie の暗号化が使えることを確かめる。
      if (!await job.encryptionReady()) return { ok: false, reason: 'encryption-unavailable' };
      if (job.signal.aborted) return { ok: false, reason: 'cancelled' };
      if (await confirm({ profileName: profile.name, sites: [...selected] }) !== true) {
        return { ok: false, reason: 'declined' };
      }
      if (job.signal.aborted) return { ok: false, reason: 'cancelled' };
      const password = await sources.readKey({ signal: job.signal });
      const plans = decryptSites(await reader.readCookies(profileId, selected), deriveCookieKey(password));
      const replaced = await replaceAll(job, plans);
      if (replaced.reason) return { ok: false, reason: replaced.reason };
      const { results, ...state } = replaced.value;
      results.sort((a, b) => (a.status === 'imported') - (b.status === 'imported')
        || (a.site < b.site ? -1 : 1));
      const count = status => results.filter(result => result.status === status).length;
      log.warn(`[vk-terminals] chrome import finished (imported ${count('imported')}, of ${results.length})`);
      return { ok: true, results, ...state };
    } catch (error) {
      log.warn(`[vk-terminals] chrome import failed (${error?.reason || 'unexpected'})`);
      return failure(error);
    } finally {
      job.end();
    }
  }

  return { listProfiles, listSites, run };
}

module.exports = { createChromeImport, replaceSiteCookies, buildConfirmDetail, siteUrl, MAX_SITES };
