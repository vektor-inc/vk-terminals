'use strict';

// Cookie をまとめる単位（サイト）と、注意の印を付ける代表的なサイト（issue #848）。

const { parse } = require('tldts');

/**
 * ホスト名をサイトにまとめる。区切りが決まらないホスト（IP アドレス、localhost などの 1 語のホスト名、
 * 公開サフィックスそのもの）は、ホスト名をそのままサイトにし、ほかのホストとまとめない。
 *
 * @param {string} host Cookie の host_key / domain（先頭の . があってもよい）
 * @returns {string} サイト名
 */
function siteOfHost(host) {
  const name = String(host).replace(/^\./, '').toLowerCase();
  // github.io のような共有ドメインの利用者どうしをまとめないよう、非公開のサフィックスも区切りにする。
  const { domain } = parse(name, { allowPrivateDomains: true, extractHostname: false, validateHostname: false });
  return domain || name;
}

// 代表的なサイトだけに印を付ける。漏れがあることは、画面の注意文で伝える。
const CAUTION_SITES = {
  sso: [
    'google.com', 'microsoftonline.com', 'microsoft.com', 'live.com', 'apple.com', 'github.com', 'facebook.com',
    'okta.com', 'onelogin.com', 'auth0.com', 'google.co.jp', 'youtube.com',
  ],
  mail: [
    'outlook.com', 'office.com', 'office365.com', 'yahoo.co.jp', 'yahoo.com', 'icloud.com', 'proton.me', 'zoho.com',
    'cloud.microsoft',
  ],
  bank: [
    'mufg.jp', 'smbc.co.jp', 'mizuhobank.co.jp', 'resonabank.co.jp', 'japanpost.jp', 'rakuten-bank.co.jp',
    'netbk.co.jp', 'sonybank.co.jp', 'paypay-bank.co.jp', 'sbisec.co.jp', 'rakuten-sec.co.jp', 'monex.co.jp',
    'smbc-card.com', 'rakuten-card.co.jp', 'jcb.co.jp', 'saisoncard.co.jp', 'paypay.ne.jp', 'paypal.com',
    'stripe.com', 'wise.com', 'amazon.co.jp', 'amazon.com', 'rakuten.co.jp', 'jibunbank.co.jp', 'aeon.co.jp',
    'americanexpress.com', 'matsui.co.jp', 'nomura.co.jp',
  ],
};

const CAUTION_LABELS = { sso: '共通ログイン', mail: 'メール', bank: '銀行・決済' };

/**
 * 注意の印の種類を返す。
 *
 * @param {string} site siteOfHost() の戻り値
 * @returns {'sso'|'mail'|'bank'|null}
 */
function cautionOfSite(site) {
  return Object.keys(CAUTION_SITES).find(kind => CAUTION_SITES[kind].includes(site)) || null;
}

module.exports = { siteOfHost, cautionOfSite, CAUTION_LABELS };
