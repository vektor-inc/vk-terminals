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
 * 1 サイトの Cookie を置き換える。登録した後に読み戻し、そろっていなければ元に戻す。
 *
 * @param {Function} send CDP の呼び出し
 * @param {string} site
 * @param {object[]} cookies 取り込む Cookie（同じ名前・ドメイン・パスは 1 件）
 * @returns {Promise<'imported'|'no-cookies'|'failed'|'restore-failed'>} no-cookies と failed は元のまま、
 *   restore-failed は元に戻せたと確かめられない
 */
async function replaceSiteCookies(send, site, cookies) {
  let saved;
  try { saved = await siteCookies(send, site); }
  catch (_) { return 'failed'; }
  // 登録する予定は削除の直前に確定する。有効なものが無ければ、今の Cookie に触れない。
  const planned = cookies.filter(isAlive);
  if (!planned.length) return 'no-cookies';
  try {
    await removeCookies(send, saved);
    // 消し残すと、別のアカウントの Cookie が混ざる。
    if ((await siteCookies(send, site)).length) throw new Error('cookie not removed');
    await addCookies(send, planned);
    const current = await siteCookies(send, site);
    // 登録は成功を返しても保存されないことがある。読み戻して、予定の全件とちょうど一致することを確かめる。
    // 途中で期限が切れて欠けた場合や、開いているページが Cookie を足した場合も、元に戻す。
    const matched = current.length === planned.length
      && planned.every(cookie => current.some(found => sameIdentity(found, cookie) && found.value === cookie.value));
    if (!matched) throw new Error('cookie mismatch');
    return 'imported';
  } catch (_) {
    try {
      await removeCookies(send, await siteCookies(send, site));
      await addCookies(send, saved.filter(isAlive));
      // 件数もそろえる。取り込み途中の Cookie が残っていれば、元に戻せたことにしない。
      const restored = (await siteCookies(send, site)).filter(isAlive);
      const originals = saved.filter(isAlive);
      return restored.length === originals.length && originals.every(cookie => isRestored(restored, cookie))
        ? 'failed' : 'restore-failed';
    } catch (_error) {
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

// 保存を確認できなかったときの結果。restore-failed は、そのままにする。
const UNCONFIRMED = { imported: 'save-unconfirmed', failed: 'restore-unconfirmed' };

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
      return { site, excluded, cookies: [...latest.values()].map(row => toCookie(row, key, hostHash)) };
    } catch (error) {
      if (error.reason !== 'decrypt-failed') throw error;
      return { site, excluded, status: 'failed' };
    }
  });
}

// IP アドレスや 1 語のホスト名は、Secure な Cookie が無ければ http で開く。
function siteUrl(site, cookies = []) {
  const local = !site.includes('.') || site.startsWith('[') || /^[\d.]+$/.test(site);
  return `${local && !cookies.some(cookie => cookie.secure) ? 'http' : 'https'}://${site}/`;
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
      const results = [];
      for (const plan of plans) {
        let { status } = plan;
        // 中止は、サイトの区切りで行う（書き換え中のサイトは最後まで進める）。
        if (!status && (stopped || job.signal.aborted)) status = 'failed';
        if (!status) {
          let written = false;
          status = await replaceSiteCookies((method, params) => {
            if (method !== 'Network.getAllCookies') written = true;
            return send(method, params);
          }, plan.site, plan.cookies);
          // 何も書き換えていないサイトは、保存の確認が要らない。
          if (written) {
            try { await flush(); }
            catch (_) {
              log.warn('[vk-terminals] chrome import could not flush cookies');
              // 保存を確認できないものは、取り込んだとも元に戻したとも表示せず、残りのサイトを書き換えない。
              status = UNCONFIRMED[status] || status;
              stopped = true;
            }
          }
          // 元に戻せなかったときは、残りのサイトを書き換えない。
          if (status === 'restore-failed' || writeUnknown()) stopped = true;
        }
        results.push({ site: plan.site, status, excluded: plan.excluded, url: siteUrl(plan.site, plan.cookies) });
      }
      // 書き込みの結果が分からないときは、アプリの再起動まで通信が止まる。
      return { results, ...(writeUnknown() ? { restart: true } : {}) };
    });
  }

  /**
   * 選んだサイトを取り込む。
   *
   * @param {{profileId: string, sites: string[]}} request 画面からの値（信用しない）
   * @returns {Promise<object>} { ok: true, results, restart? } か { ok: false, reason }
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
      if (await confirm({ profileName: profile.name, sites: [...selected] }) !== true) {
        return { ok: false, reason: 'declined' };
      }
      if (job.signal.aborted) return { ok: false, reason: 'cancelled' };
      const password = await sources.readKey({ signal: job.signal });
      const plans = decryptSites(await reader.readCookies(profileId, selected), deriveCookieKey(password));
      const replaced = await replaceAll(job, plans);
      if (replaced.reason) return { ok: false, reason: replaced.reason };
      const { results, restart } = replaced.value;
      results.sort((a, b) => (a.status === 'imported') - (b.status === 'imported')
        || (a.site < b.site ? -1 : 1));
      const count = status => results.filter(result => result.status === status).length;
      log.warn(`[vk-terminals] chrome import finished (imported ${count('imported')}, of ${results.length})`);
      return { ok: true, results, ...(restart ? { restart } : {}) };
    } catch (error) {
      log.warn(`[vk-terminals] chrome import failed (${error?.reason || 'unexpected'})`);
      return failure(error);
    } finally {
      job.end();
    }
  }

  return { listProfiles, listSites, run };
}

module.exports = { createChromeImport, replaceSiteCookies, buildConfirmDetail, MAX_SITES };
