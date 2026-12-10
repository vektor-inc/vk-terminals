// API サーバーの実行状態を、設定パネルで表示する文言へ変換する。
//
// Node（単体テスト）と renderer の両方から使えるよう、画面・IPC・ファイル I/O に
// 依存しない純粋関数だけを置く。
'use strict';

// Node（require）とブラウザ（<script>）の両方から使える UMD 形式（issue #268）。
// renderer は nodeIntegration 無効のため require が無く、index.html が <script> で読む。
// ※ 差分を追いやすいよう、factory の中身は元のインデントのままにしている。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.VKApiServerStatus = api;
  }
})(typeof self !== 'undefined' ? self : this, function () {

function normalizeHost(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '127.0.0.1';
}

function formatApiUrl(host, port) {
  const normalizedHost = normalizeHost(host);
  const urlHost = normalizedHost.includes(':') && !normalizedHost.startsWith('[')
    ? `[${normalizedHost}]`
    : normalizedHost;
  return `http://${urlHost}:${port}/`;
}

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === '::1';
}

function isWildcardHost(host) {
  return host === '0.0.0.0' || host === '::';
}

function isAlwaysAvailableHost(host) {
  return isLoopbackHost(host) || isWildcardHost(host) || host === 'localhost';
}

function getHostPreparationNote(host) {
  // API ホストの許可リストは main プロセス専用で renderer から参照できないため、表示用の分類をここに置く。
  if (isAlwaysAvailableHost(host)) return '';
  if (/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.(?:\d{1,3})\.(?:\d{1,3})$/.test(host)) {
    return '再起動する前に、このパソコンを Tailscale に接続してください。';
  }
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) || /^\[?[0-9a-f:]+\]?$/i.test(host) && host.includes(':')) {
    return '再起動する前に、このアドレスがこのパソコンに割り当てられていることを確かめてください。';
  }
  return '再起動する前に、この名前でこのパソコンに接続できることを確かめてください。';
}

function getRestartMessage(host, actualHost, currentNote) {
  const preparationNote = getHostPreparationNote(host);
  return `API ホストの変更（${host}）は保存済みです。vk-terminals を再起動すると反映されます。今は起動時のアドレス ${actualHost} で待ち受けています。${currentNote}${preparationNote}`;
}

function getApiServerStatusPresentation(status) {
  const safeStatus = status && typeof status === 'object' ? status : {};
  const port = Number.isInteger(safeStatus.port) ? safeStatus.port : 13847;

  if (safeStatus.phase === 'unavailable') {
    return {
      tone: 'warning',
      label: '注意',
      message: 'API サーバーの起動を確認できませんでした。起動処理中の可能性があります。しばらくしてから設定パネルを開き直してください。',
      address: '',
      copy: false,
    };
  }

  if (safeStatus.phase !== 'listening' && safeStatus.phase !== 'error') {
    return {
      tone: 'neutral',
      label: '確認中',
      message: 'API サーバーの起動を確認しています。',
      address: '',
      copy: false,
    };
  }

  if (safeStatus.phase === 'error') {
    if (safeStatus.errorCode === 'EADDRINUSE') {
      return {
        tone: 'error',
        label: 'エラー',
        message: `API サーバーが使うポート番号 ${port} を別のプログラムが使用しているため、API サーバーを起動できませんでした。vk-terminals を二重に起動している場合は片方を終了し、vk-terminals を再起動してください。他のプログラムが使っている場合は、起動時の設定値（環境変数）VK_TERMINALS_API_PORT に別のポート番号を指定してから、vk-terminals を再起動してください。`,
        address: '',
        copy: false,
      };
    }
    const errorCode = typeof safeStatus.errorCode === 'string' && safeStatus.errorCode
      ? safeStatus.errorCode
      : '不明';
    return {
      tone: 'error',
      label: 'エラー',
      message: `API サーバーの起動に失敗しました（エラーコード: ${errorCode}）。「設定」タブの「API ホスト」の値を確認してください。`,
      address: '',
      copy: false,
      showApiHostLink: true,
    };
  }

  const startupHost = normalizeHost(safeStatus.startupHost);
  const savedHost = normalizeHost(safeStatus.savedHost);
  const actualHost = normalizeHost(safeStatus.actualHost);
  const address = formatApiUrl(actualHost, port);

  // 保存値が実際の待ち受け先と一致していれば、フォールバック後に実アドレスへ設定を
  // 直したケースなので「未反映」とは案内しない。起動時設定との一致も見ることで、
  // localhost → ::1 のような正常な名前解決を未反映と誤認しない。
  if (savedHost !== actualHost && savedHost !== startupHost) {
    const currentNote = isLoopbackHost(actualHost)
      ? 'この状態ではスマートフォンからは開けません。'
      : 'この状態では、このアドレスに届く端末からはまだ開けます。';
    return {
      tone: 'warning',
      label: '注意',
      message: getRestartMessage(savedHost, actualHost, currentNote),
      address,
      copy: !isWildcardHost(actualHost),
    };
  }

  if (safeStatus.fellBack === true && savedHost !== actualHost) {
    return {
      tone: 'warning',
      label: '注意',
      message: `起動時の API ホスト（${startupHost}）を使えなかったため、${actualHost} で待ち受けています。${isLoopbackHost(actualHost) ? 'この状態ではスマートフォンからは開けません。' : 'このアドレスに届く端末からは開けます。'}vk-terminals を再起動すると保存済みの設定が反映されます。${getHostPreparationNote(savedHost)}`,
      address,
      copy: !isWildcardHost(actualHost),
    };
  }

  if (isWildcardHost(actualHost)) {
    return {
      tone: 'info',
      label: '補足',
      message: `${actualHost} は、このパソコンのすべてのネットワークで待ち受ける指定です。アドレスの ${actualHost} の部分をこのパソコンのアドレスに置き換えて開いてください。Tailscale IP の調べ方は、上の「手順 2: パソコンの Tailscale IP を調べる」を確認してください。`,
      address,
      copy: false,
    };
  }

  if (isLoopbackHost(actualHost)) {
    return {
      tone: 'info',
      label: '補足',
      // 「再起動」までは書かない。ここは保存待ちが無い（＝今の設定どおりに動けている）
      // 状態なので、再起動を促すと保存待ち・フォールバックの警告と読み分けられなくなる。
      // 反映の手順は上の「手順 3」の本文に任せる。
      message: 'このパソコンからのみ開けます。外出先から開くには、上の「手順 3」で API ホストに Tailscale IP を指定してください。',
      address,
      copy: true,
    };
  }

  return {
    tone: 'success',
    label: '正常',
    message: 'スマートフォンがこのアドレスに届くネットワークにつながっていれば、このアドレスで開けます。Tailscale を使う場合は、パソコンとスマートフォンを同じプライベートネットワーク（tailnet）に接続してください。',
    address,
    copy: true,
  };
}

return {
  formatApiUrl,
  getApiServerStatusPresentation,
};
});
