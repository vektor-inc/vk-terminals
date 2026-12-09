// 外部リンクに使う URL の安全判定を共有する。
//
// Node（require）とブラウザ（mobile.html の <script>）の両方から使える UMD 形式。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.VKUrlSafety = api;
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MAX_SAFE_HTTP_URL_LENGTH = 2048;

  // href / shell.openExternal に渡せる URL を http(s) のみに制限する。
  function isHttpUrl(url) {
    if (typeof url !== 'string' || !url) return false;
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch (_e) {
      return false;
    }
  }

  function isSafeHttpUrl(url) {
    return typeof url === 'string' && url.length <= MAX_SAFE_HTTP_URL_LENGTH && isHttpUrl(url);
  }

  // Tailscale 経由の HTTP はトンネル側で暗号化されるため、平文通信の注意から除く。
  // URL パーサーで IPv6 の省略表記・大文字小文字を正規化してから範囲を調べる。
  function isUnencryptedPublicUrl(origin) {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (host.endsWith('.ts.net') || host.startsWith('fd7a:115c:a1e0:')) return false;
    const ipv4 = host.split('.');
    const tailscaleIpv4 = ipv4.length === 4 && ipv4[0] === '100'
      && Number(ipv4[1]) >= 64 && Number(ipv4[1]) <= 127;
    return !tailscaleIpv4;
  }

  // 保存する URL は HTTP(S) の絶対 URL に限定し、空欄と不正入力を区別する。
  function normalizeOptionalHttpUrl(input) {
    if (input == null) return '';
    if (typeof input !== 'string') return null;
    const value = input.trim();
    if (!value) return '';
    if (!/^https?:\/\/[^/?#]/i.test(value) || /[\\\u0000-\u0020\u007f]/.test(value) || !isSafeHttpUrl(value)) return null;
    const parsed = new URL(value);
    if (parsed.username || parsed.password || !isSafeHttpUrl(parsed.href)) return null;
    return parsed.href;
  }

  // アドレス欄の入力を URL または検索先に変換し、開けない入力は渡さない。
  function resolveBrowserAddress(input) {
    if (typeof input !== 'string') return { url: null, error: 'empty' };
    const value = input.trim();
    if (!value) return { url: null, error: 'empty' };

    let url;
    if (/^https?:\/\//i.test(value)) url = value;
    else if (/^(?:localhost|127\.0\.0\.1)(?::\d{1,5})?(?:[/?#][^\s]*)?$/i.test(value)) url = `http://${value}`;
    // 社内・ローカルのアドレスを外部の検索サービスへ送らないよう、IPv4 アドレスと
    // ポート番号付きの 1 語のホスト名は http:// を補って開く。
    // 1 語のホスト名は英字を 1 字以上含むものに限り、「16:9」「10:30」などの数字だけの入力は検索語として扱う。
    else if (/^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?::\d{1,5})?(?:[/?#][^\s]*)?$/.test(value)
      || /^(?=[a-z\d-]*[a-z])[a-z\d](?:[a-z\d-]*[a-z\d])?:\d{1,5}(?:[/?#][^\s]*)?$/i.test(value)) url = `http://${value}`;
    else if (!/\s/.test(value) && /^[^:/?#@]+(?::\d{1,5})?(?:[/?#].*)?$/.test(value)) {
      // URL パーサーの IDN 正規化後にホストを判定し、検索語をドメインと誤認しない。
      const authority = value.split(/[/?#]/, 1)[0];
      const host = /^([^:/?#@]+)(?::\d{1,5})?$/.exec(authority)?.[1];
      try {
        const hostname = new URL(`https://${host}`).hostname;
        url = /^(?:[a-z\d-]+\.)+[a-z][a-z\d-]+$/i.test(hostname)
          ? `https://${value}` : `https://www.google.com/search?q=${encodeURIComponent(value)}`;
      } catch (_e) {
        url = `https://www.google.com/search?q=${encodeURIComponent(value)}`;
      }
    }
    else url = `https://www.google.com/search?q=${encodeURIComponent(value)}`;

    // URL 候補は候補そのものを、検索語はエンコード後の検索 URL を検査する。
    // 形式が不正な URL を、検索 URL の長さだけで長すぎると案内しない。
    if (!isHttpUrl(url)) return { url: null, error: 'invalid' };
    if (url.length > MAX_SAFE_HTTP_URL_LENGTH) return { url: null, error: 'too-long' };
    return { url, error: null };
  }

  function normalizeBrowserAddress(input) {
    return resolveBrowserAddress(input).url;
  }

  return {
    MAX_SAFE_HTTP_URL_LENGTH,
    isHttpUrl,
    isSafeHttpUrl,
    isUnencryptedPublicUrl,
    normalizeOptionalHttpUrl,
    resolveBrowserAddress,
    normalizeBrowserAddress,
  };
});
