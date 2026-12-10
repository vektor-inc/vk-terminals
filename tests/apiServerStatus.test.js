'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  formatApiUrl,
  getApiServerStatusPresentation,
} = require('../renderer/apiServerStatus');

const listening = (overrides = {}) => ({
  phase: 'listening',
  port: 13847,
  startupHost: '127.0.0.1',
  savedHost: '127.0.0.1',
  actualHost: '127.0.0.1',
  fellBack: false,
  ...overrides,
});

test('既定の 127.0.0.1 は、このパソコンだけで開ける補足として表示する', () => {
  assert.deepEqual(getApiServerStatusPresentation(listening()), {
    tone: 'info',
    label: '補足',
    message: 'このパソコンからのみ開けます。外出先から開くには、上の「手順 3」で API ホストに Tailscale IP を指定してください。',
    address: 'http://127.0.0.1:13847/',
    copy: true,
  });
});

test('指定したアドレスで待ち受けている場合は正常として表示する', () => {
  assert.deepEqual(getApiServerStatusPresentation(listening({
    startupHost: '100.101.102.103',
    savedHost: '100.101.102.103',
    actualHost: '100.101.102.103',
  })), {
    tone: 'success',
    label: '正常',
    message: 'スマートフォンがこのアドレスに届くネットワークにつながっていれば、このアドレスで開けます。Tailscale を使う場合は、パソコンとスマートフォンを同じプライベートネットワーク（tailnet）に接続してください。',
    address: 'http://100.101.102.103:13847/',
    copy: true,
  });
});

test('0.0.0.0 は置き換えが必要な補足として表示し、コピーさせない', () => {
  assert.deepEqual(getApiServerStatusPresentation(listening({
    startupHost: '0.0.0.0',
    savedHost: '0.0.0.0',
    actualHost: '0.0.0.0',
  })), {
    tone: 'info',
    label: '補足',
    message: '0.0.0.0 は、このパソコンのすべてのネットワークで待ち受ける指定です。アドレスの 0.0.0.0 の部分をこのパソコンのアドレスに置き換えて開いてください。Tailscale IP の調べ方は、上の「手順 2: パソコンの Tailscale IP を調べる」を確認してください。',
    address: 'http://0.0.0.0:13847/',
    copy: false,
  });
});

test('保存値が実待ち受け先にも起動時設定にも未反映なら再起動を案内する', () => {
  const result = getApiServerStatusPresentation(listening({
    savedHost: '100.101.102.103',
  }));
  assert.equal(result.tone, 'warning');
  assert.equal(result.label, '注意');
  assert.equal(result.address, 'http://127.0.0.1:13847/');
  assert.equal(result.copy, true);
  assert.match(result.message, /API ホストの変更（100\.101\.102\.103）は保存済みです/);
  assert.match(result.message, /反映するには、このパソコンを Tailscale に接続してから、vk-terminals を再起動してください。/);
  assert.match(result.message, /今は起動時のアドレス 127\.0\.0\.1 で待ち受けていて、スマートフォンからは開けません。/);
  assert.doesNotMatch(result.message, /この名前で|割り当てられていることを確かめて/);
});

test('ホスト名の保存待ちはホスト名向けの準備だけを案内する', () => {
  const result = getApiServerStatusPresentation(listening({ savedHost: 'my-pc.example.ts.net' }));
  assert.match(result.message, /反映するには、この名前でこのパソコンに接続できることを確かめてから、vk-terminals を再起動してください。/);
  assert.doesNotMatch(result.message, /Tailscale に接続/);
});

test('通常の IP アドレスの保存待ちは割り当て確認だけを案内する', () => {
  const result = getApiServerStatusPresentation(listening({ savedHost: '192.0.2.20' }));
  assert.match(result.message, /反映するには、このアドレスがこのパソコンに割り当てられていることを確かめてから、vk-terminals を再起動してください。/);
  assert.doesNotMatch(result.message, /Tailscale に接続|この名前で/);
});

test('Tailscale の IPv4 境界と IPv6 は接続案内に分類し、それ以外の IP は割り当て確認にする', () => {
  const cases = [
    ['100.63.255.255', false],
    ['100.64.0.1', true],
    ['100.127.255.255', true],
    ['100.128.0.1', false],
    ['fd7a:115c:a1e0::1', true],
    ['[FD7A:115C:A1E0::1]', true],
    ['fe80::1', false],
  ];
  for (const [host, isTailscale] of cases) {
    const result = getApiServerStatusPresentation(listening({ savedHost: host }));
    assert.equal(result.message.includes('このパソコンを Tailscale に接続してから'), isTailscale, host);
    assert.equal(result.message.includes('このアドレスがこのパソコンに割り当てられていることを確かめてから'), !isTailscale, host);
  }
});

test('角括弧付き大文字の Tailscale IPv6 は接続案内を出す', () => {
  const result = getApiServerStatusPresentation(listening({ savedHost: '[FD7A:115C:A1E0::1]' }));
  assert.match(result.message, /反映するには、このパソコンを Tailscale に接続してから、vk-terminals を再起動してください。/);
  assert.doesNotMatch(result.message, /割り当てられていることを確かめて|この名前で/);
});

test('常に使える保存値が未反映なら準備を求めず再起動だけを案内する', () => {
  for (const savedHost of ['127.0.0.1', '::1', '0.0.0.0', '::', 'localhost']) {
    const result = getApiServerStatusPresentation(listening({
      startupHost: '192.0.2.10',
      actualHost: '192.0.2.10',
      savedHost,
    }));
    assert.match(
      result.message,
      /API ホストの変更（[^）]+）は保存済みです。反映するには、vk-terminals を再起動してください。今は起動時のアドレス [^。]+で待ち受けていて、このアドレスに届く端末からは開けます。/
    );
    assert.doesNotMatch(result.message, /再起動する前に|Tailscale に接続|この名前で/);
  }
});

test('未反映でも実待ち受け先が外部到達可能ならスマートフォンから開けないと断定しない', () => {
  const result = getApiServerStatusPresentation(listening({
    startupHost: '0.0.0.0',
    savedHost: '127.0.0.1',
    actualHost: '0.0.0.0',
  }));
  assert.equal(result.tone, 'warning');
  assert.doesNotMatch(result.message, /スマートフォンからは開けません/);
  assert.match(result.message, /このアドレスに届く端末からは開けます/);
});

test('フォールバック事実がある場合だけ割り当てエラーとして案内する', () => {
  const result = getApiServerStatusPresentation(listening({
    startupHost: '100.101.102.103',
    savedHost: '100.101.102.103',
    actualHost: '127.0.0.1',
    fellBack: true,
  }));
  assert.equal(result.tone, 'warning');
  assert.equal(result.label, '注意');
  assert.equal(result.address, 'http://127.0.0.1:13847/');
  assert.match(result.message, /起動時の API ホスト（100\.101\.102\.103）が、このパソコンで使えなかったため、127\.0\.0\.1 で待ち受けています。/);
  assert.match(result.message, /Tailscale に接続してから vk-terminals を再起動すると、保存した API ホストで待ち受けます。/);
  assert.doesNotMatch(result.message, /この名前で|割り当てられていることを確かめて/);
});

test('ホスト名へフォールバックした場合はホスト名向けの準備だけを案内する', () => {
  const result = getApiServerStatusPresentation(listening({
    startupHost: 'my-pc.example.ts.net', savedHost: 'my-pc.example.ts.net',
    actualHost: '127.0.0.1', fellBack: true,
  }));
  assert.match(result.message, /この名前でこのパソコンに接続できることを確かめてから vk-terminals を再起動すると、保存した API ホストで待ち受けます。/);
  assert.doesNotMatch(result.message, /Tailscale に接続/);
});

test('フォールバック後に保存値を実待ち受け先へ直した場合は通常表示に戻す', () => {
  const result = getApiServerStatusPresentation(listening({
    startupHost: '100.101.102.103',
    savedHost: '127.0.0.1',
    actualHost: '127.0.0.1',
    fellBack: true,
  }));
  assert.equal(result.tone, 'info');
  assert.doesNotMatch(result.message, /再起動すると反映|起動時の API ホスト/);
});

test('localhost が ::1 に名前解決されてもフォールバック警告を出さない', () => {
  const result = getApiServerStatusPresentation(listening({
    startupHost: 'localhost',
    savedHost: 'localhost',
    actualHost: '::1',
    fellBack: false,
  }));
  assert.equal(result.tone, 'info');
  assert.equal(result.label, '補足');
  assert.equal(result.address, 'http://[::1]:13847/');
  assert.doesNotMatch(result.message, /割り当てられていな|再起動/);
});

test('MagicDNS 名が Tailscale IP へ解決されてもフォールバック警告を出さない', () => {
  const result = getApiServerStatusPresentation(listening({
    startupHost: 'my-pc.example.ts.net',
    savedHost: 'my-pc.example.ts.net',
    actualHost: '100.101.102.103',
    fellBack: false,
  }));
  assert.equal(result.tone, 'success');
  assert.equal(result.label, '正常');
  assert.equal(result.address, 'http://100.101.102.103:13847/');
  assert.doesNotMatch(result.message, /再起動すると反映|起動時の API ホスト|反映するには/);
});

test('ポート使用中は API サーバーが起動していないエラーを表示する', () => {
  const result = getApiServerStatusPresentation({
    phase: 'error',
    port: 13847,
    errorCode: 'EADDRINUSE',
  });
  assert.equal(result.tone, 'error');
  assert.equal(result.label, 'エラー');
  assert.equal(result.address, '');
  assert.equal(result.copy, false);
  assert.equal(
    result.message,
    'API サーバーが使うポート番号 13847 を別のプログラムが使用しているため、API サーバーを起動できませんでした。vk-terminals を二重に起動している場合は片方を終了し、vk-terminals を再起動してください。他のプログラムが使っている場合は、起動時の設定値（環境変数）VK_TERMINALS_API_PORT に別のポート番号を指定してから、vk-terminals を再起動してください。'
  );
});

test('その他の起動エラーはエラーコードと API ホスト確認を表示する', () => {
  assert.deepEqual(getApiServerStatusPresentation({
    phase: 'error',
    port: 13847,
    errorCode: 'EACCES',
  }), {
    tone: 'error',
    label: 'エラー',
    message: 'API サーバーの起動に失敗しました（エラーコード: EACCES）。「設定」タブの「API ホスト」の値を確認してください。',
    address: '',
    copy: false,
    showApiHostLink: true,
  });
});

test('確定前は中立の確認中を表示する', () => {
  assert.deepEqual(getApiServerStatusPresentation({ phase: 'pending', port: 13847 }), {
    tone: 'neutral',
    label: '確認中',
    message: 'API サーバーの起動を確認しています。',
    address: '',
    copy: false,
  });
});

test('確認を打ち切った状態は設定パネルを開き直す案内を表示する', () => {
  assert.deepEqual(getApiServerStatusPresentation({ phase: 'unavailable' }), {
    tone: 'warning',
    label: '注意',
    message: 'API サーバーの起動を確認できませんでした。起動処理中の可能性があります。しばらくしてから設定パネルを開き直してください。',
    address: '',
    copy: false,
  });
});

test('IPv6 の全アドレス指定 :: は 0.0.0.0 と同じく置き換えを案内してコピーさせない', () => {
  const result = getApiServerStatusPresentation(listening({
    startupHost: '::',
    savedHost: '::',
    actualHost: '::',
  }));
  assert.equal(result.tone, 'info');
  assert.equal(result.address, 'http://[::]:13847/');
  assert.equal(result.copy, false);
  assert.match(result.message, /すべてのネットワークで待ち受ける指定/);
  assert.match(result.message, /Tailscale IP を調べる/);
});

test('IPv6 アドレスは URL のホスト部分を角括弧で囲む', () => {
  assert.equal(formatApiUrl('::1', 13847), 'http://[::1]:13847/');
  assert.equal(
    getApiServerStatusPresentation(listening({
      startupHost: '::1',
      savedHost: '::1',
      actualHost: '::1',
    })).address,
    'http://[::1]:13847/'
  );
});
