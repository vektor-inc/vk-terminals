const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
// 起動〜初期描画待ちは共通ヘルパーへ集約している（issue #263）。
const { closeApp, getFreePort, launchAppAndWait } = require('./helpers/electron-app');

// HTTP API のアクセストークン認証（issue #313）の統合テスト。
//
// tests/apiAuth.test.js は utils/apiAuth.js の純粋関数だけを検証しており、
// main.js の httpServer に実際に配線されているかどうかは誰も確認していなかった
// （レビュー指摘・重大-1: preload.js への配線忘れが単体テスト 408 件が緑のまま
// 素通りした実例）。ここでは実際に Electron アプリを起動し、生の HTTP リクエストで
// 認証ゲートの配線を確かめる。
//
// apiRequireAuthAlways: true で起動する。apiHost は既定の 127.0.0.1 のままだが、
// この設定により待ち受けアドレスに関わらず認証が必須になる（shouldRequireAuth の
// requireAlways 分岐）。

// 起動前に権限を緩め、有効な既存トークンの再利用経路で修復されることを確認する。
test('既存 API トークンの設定権限を起動時に修復する', async () => {
  test.skip(process.platform === 'win32', 'POSIX 権限のみ対象');
  let launched;
  try {
    launched = await launchAppAndWait({
      port: await getFreePort(),
      prefix: 'vk-terminals-e2e-token-permissions-',
      config: { apiToken: 'a'.repeat(64) },
      seedHome: ({ configDir }) => fs.chmodSync(path.join(configDir, 'config.json'), 0o644),
    });
    const configPath = path.join(launched.tmpHome, '.vk-terminals', 'config.json');
    expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
    // 再発行で偶然 600 になったケースを区別する。値は失敗ログにも出さない。
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).apiToken === 'a'.repeat(64)).toBe(true);
  } finally {
    if (launched) await closeApp(launched);
  }
});

test.describe.serial('HTTP API のアクセストークン認証（issue #313）', () => {
  let app;
  let win;
  let tmpRoot;
  let tmpHome;
  let apiPort;
  let token;

  test.beforeAll(async () => {
    apiPort = await getFreePort();
    ({ app, win, tmpRoot, tmpHome } = await launchAppAndWait({
      port: apiPort,
      prefix: 'vk-terminals-e2e-api-token-auth-',
      config: { apiRequireAuthAlways: true },
    }));

    // ensureApiToken() は app.whenReady() より前（モジュール読み込み時）に走るため、
    // 初期描画（#sidebar 待ち）が終わった時点で ~/.vk-terminals/config.json への
    // 書き込みも完了している。ヘルパーが事前にこのファイルを作成しているため、
    // resolveTokenConfigPath() の探索候補（DATA_DIR/config.json が最優先）はこの
    // ファイルに一致し、トークンもここへ書き戻される。
    const configPath = path.join(tmpHome, '.vk-terminals', 'config.json');
    const raw = fs.readFileSync(configPath, 'utf8');
    const config = JSON.parse(raw);
    token = config.apiToken;
    expect(typeof token, `config.json に apiToken が無い: ${raw}`).toBe('string');
    expect(token.length).toBe(64);

    // persistApiToken（main.js）が明示的に 0600（所有者のみ読み書き可）を強制する
    // 実装になっている（issue #313 レビュー対応・中-4 の対応時）が、これまで
    // どのテストも実際のファイル権限を確認していなかった（PR #315 安藤のセキュリティ
    // レビュー指摘・必須-8）。トークンはパスワード相当の秘密情報のため、ここで担保する。
    const mode = fs.statSync(configPath).mode & 0o777;
    expect(mode, `config.json の権限が 0600 でない: ${mode.toString(8)}`).toBe(0o600);
  });

  test.afterAll(async () => {
    await closeApp({ app, tmpRoot });
  });

  test('1. トークン無しの GET /api/states は 401', async () => {
    const res = await fetch(`http://127.0.0.1:${apiPort}/api/states`);
    expect(res.status).toBe(401);
    const json = await res.json();
    expect(json.error).toBe('unauthorized');
  });

  test('2. Authorization: Bearer <正しいトークン> 付きの GET /api/states は 200', async () => {
    const res = await fetch(`http://127.0.0.1:${apiPort}/api/states`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toHaveProperty('terminals');
  });

  test('3-4. GET /?token=<正しいトークン> は 302 + Set-Cookie を返し、Location にトークンが残らない', async () => {
    const res = await fetch(`http://127.0.0.1:${apiPort}/?token=${token}`, {
      redirect: 'manual',
    });
    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toBe('/');
    // リダイレクト先にトークンそのものが含まれない（issue #313 必須条件）。
    expect(location.includes(token)).toBe(false);
    expect(location.includes('token')).toBe(false);
    const setCookie = res.headers.get('set-cookie');
    expect(setCookie).toBeTruthy();
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    // Cookie の値はトークン本体ではなく導出値（PR #315 レビュー指摘・必須-5）。
    // ポートを区別しない Cookie の性質上、トークン本体をそのまま載せると、
    // 同じホストの別ポートで動く別サービスへ平文で漏れうるため。
    expect(setCookie.startsWith(`vk_terminals_token=${token};`)).toBe(false);
  });

  // 初回登録経路は `/` だけでなく `/index.html?token=...` で開かれた場合も成立する
  // 必要がある（PR #315 レビュー指摘・必須-6）。ここが抜けると、登録が成立せず
  // アドレスバーにトークンが残ったままになる。
  test('4-2. GET /index.html?token=<正しいトークン> も 302 + Set-Cookie を返す', async () => {
    const res = await fetch(`http://127.0.0.1:${apiPort}/index.html?token=${token}`, {
      redirect: 'manual',
    });
    expect(res.status).toBe(302);
    const location = res.headers.get('location');
    expect(location).toBe('/');
    expect(location.includes(token)).toBe(false);
    const setCookie = res.headers.get('set-cookie');
    expect(setCookie).toBeTruthy();
  });

  test('5. GET /api/health は認証なしで 200', async () => {
    const res = await fetch(`http://127.0.0.1:${apiPort}/api/health`);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.ok).toBe(true);
  });

  test('6. 認証必須の状態でも GET / は認証なしで 200 を返し mobile.html を配信する（重大-2 の回帰チェック）', async () => {
    // トークンも Cookie も付けない。ページ本体は静的ファイルとして誰でも読める必要がある
    // （画面側の JS が /api/* の 401 を検知して確定文言を出す設計そのものが、ページ自体を
    // 読み込めなければ成立しないため）。
    const res = await fetch(`http://127.0.0.1:${apiPort}/`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('<html');
    expect(body.toLowerCase()).toContain('auth-expired');
  });

  test('7. GET /mobile.js も認証なしで 200 を返す（ページ本体を構成する静的ファイル）', async () => {
    const res = await fetch(`http://127.0.0.1:${apiPort}/mobile.js`);
    expect(res.status).toBe(200);
  });

  test('8. 誤ったトークンの GET /?token=... は 401', async () => {
    const res = await fetch(`http://127.0.0.1:${apiPort}/?token=wrong-token-value`, {
      redirect: 'manual',
    });
    expect(res.status).toBe(401);
  });

  test('9. Cookie 経由でも認証を通過できる', async () => {
    const registerRes = await fetch(`http://127.0.0.1:${apiPort}/?token=${token}`, {
      redirect: 'manual',
    });
    const setCookie = registerRes.headers.get('set-cookie');
    const cookiePair = setCookie.split(';')[0]; // "vk_terminals_token=<value>"
    const res = await fetch(`http://127.0.0.1:${apiPort}/api/states`, {
      headers: { Cookie: cookiePair },
    });
    expect(res.status).toBe(200);
  });

  // issue #313 完了条件（PR #315 レビュー指摘）: POST /api/send は「401 が返る」だけでは
  // 不十分で、ターミナルへの書き込みそのものが起きていないことまで確認する必要がある。
  // main.js の認証ゲートはルーティングより手前で弾いているため実害は無いはずだが、
  // 「401 を返しつつ内部では書き込んでしまう」実装崩れは HTTP ステータスだけでは
  // 検出できない。実画面のペイン内容に送信文字列が現れないことまで見る。
  test('10. トークン無しの POST /api/send は 401 を返し、ターミナルへ書き込まれない', async () => {
    const marker = `UNAUTHORIZED_SEND_MARKER_${Date.now()}`;
    const res = await fetch(`http://127.0.0.1:${apiPort}/api/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ termId: '1', input: marker }),
    });
    expect(res.status).toBe(401);
    const json = await res.json();
    expect(json.error).toBe('unauthorized');

    // 401 直後に一定時間待ち、PTY への書き込みがあれば表示に現れるはずのマーカーが
    // 実際に現れないことを確認する（「返り値は 401 だが内部では書き込んでいた」を防ぐ）。
    await win.waitForTimeout(500);
    const paneText = await win.locator('.pane .xterm-rows').first().innerText();
    expect(paneText).not.toContain(marker);
  });

  // 誤ったトークンの拒否は 3-4 / 8 で「?token= クエリ」経路（初回登録用 URL）だけを
  // 確認しており、通常の API 呼び出しで使う Authorization: Bearer 経路は未検証だった
  // （PR #315 レビュー指摘）。isAuthorizedRequest は経路によらず同じ
  // timingSafeEqualStrings で比較しているが、それを実際の HTTP 応答で裏付ける。
  test('11. 誤った Authorization: Bearer トークンの GET /api/states は 401', async () => {
    const res = await fetch(`http://127.0.0.1:${apiPort}/api/states`, {
      headers: { Authorization: 'Bearer wrong-token-value' },
    });
    expect(res.status).toBe(401);
    const json = await res.json();
    expect(json.error).toBe('unauthorized');
  });
});

// 検出を停止した隔離 HOME で、実機の Tailscale 構成に依存せず確認する。
test('登録 URL の作成元・注意・保存直後の公開 URL を表示する', async () => {
  let launched;
  try {
    launched = await launchAppAndWait({
      port: await getFreePort(),
      prefix: 'vk-terminals-e2e-mobile-url-',
      env: { VK_TERMINALS_DISABLE_TAILSCALE_DETECTION: '1' },
    });
    const { win } = launched;
    await win.evaluate(() => window.openSettingsModal());
    await win.locator('#settings-tab-1').click();
    const panel = win.locator('[data-apitoken-panel]');
    await expect(panel.locator('[data-mobile-url-source]')).toHaveText('作成元: 待ち受けアドレス（127.0.0.1）');
    const warning = panel.locator('[data-mobile-url-warning]');
    await expect(warning).toContainText('このパソコンでしか開けません');
    await expect(panel.locator('[data-apitoken-url-copy]')).toBeEnabled();
    await warning.getByRole('button', { name: '公開 URL の設定へ移動' }).click();
    const input = win.getByRole('textbox', { name: 'モバイルページの公開 URL', exact: true });
    await expect(input).toBeFocused();
    await input.fill('https://mac.tail1234.ts.net/path?q=x');
    await win.locator('.settings-save').click();
    // 保存中のタブ移動は既存の自動クローズを取り消す。
    await win.locator('#settings-tab-1').click();
    await expect(panel.locator('[data-mobile-url-source]')).toHaveText('作成元: 公開 URL の設定（https://mac.tail1234.ts.net）');
    await expect(warning).toContainText('有効にして vk-terminals を再起動');
    await expect(warning.locator('[role="status"]')).toHaveCount(1);
    await panel.locator('[data-apitoken-url-reveal]').click();
    // トークンを失敗ログに出さず、オリジンだけを検証する。
    expect(await panel.locator('[data-apitoken-url-value]').evaluate(el => new URL(el.textContent).origin)).toBe('https://mac.tail1234.ts.net');
    const source = await win.evaluate(() => window.VKIpc.invoke('settings:mobile-url-source'));
    expect(Object.keys(source).some(key => /token/i.test(key))).toBe(false);
    await warning.getByRole('button').click();
    await expect(win.getByRole('checkbox', { name: '常にアクセストークン認証を必須にする', exact: true })).toBeFocused();
    // 不正値は保存させず、認証設定の保存後は再起動を案内する。
    expect(await win.evaluate(async () => (await window.VKIpc.invoke('settings:save', { mobilePublicUrl: 'ftp://invalid.example' })).ok)).toBe(false);
    await win.getByRole('checkbox', { name: '常にアクセストークン認証を必須にする', exact: true }).check();
    await win.locator('.settings-save').click();
    await win.locator('#settings-tab-1').click();
    await expect(panel.locator('[data-mobile-url-source]')).toContainText('公開 URL の設定');
    await expect(warning).toContainText('まだ反映されていません');
    const afterSave = await win.evaluate(() => window.VKIpc.invoke('settings:mobile-url-source'));
    expect(afterSave.apiRequireAuthAlways).toBe(true);
    expect(afterSave.apiRequireAuthAlwaysRuntime).toBe(false);
    expect(await win.evaluate(async () => new URL((await window.VKIpc.invoke('settings:reissue-api-token')).registrationUrl).origin)).toBe('https://mac.tail1234.ts.net');
    // HTTP の注意は認証の案内と同時に表示し、ループバックと Tailscale には出さない。
    for (const [origin, insecure] of [
      ['http://mac.example', true], ['http://192.168.1.1', true],
      ['http://127.0.0.1', false], ['http://100.64.0.1', false],
      ['http://[fd7a:115c:a1e0::1]', false], ['http://mac.tail1234.ts.net', false],
    ]) {
      await win.evaluate(origin => window.VKIpc.invoke('settings:save', { mobilePublicUrl: origin }), origin);
      await win.locator('#settings-tab-0').click();
      await win.locator('#settings-tab-1').click();
      await expect(warning).toContainText('まだ反映されていません');
      await expect(warning.locator('[data-tone="warning"]')).toHaveCount(insecure ? 2 : 1);
      if (insecure) {
        await expect(warning).toContainText('アクセストークンが盗み見られるおそれがあります');
        // 狭いダイアログでも、注意のグループ間は内部より広く、ボタンは1行に保つ。
        await win.setViewportSize({ width: 390, height: 844 });
        const spacing = await panel.evaluate(el => {
          const notices = [...el.querySelectorAll('.settings-content-apitoken-notice')];
          const rect = node => node.getBoundingClientRect();
          const first = notices[0];
          const callout = first.querySelector('.settings-content-callout');
          const button = first.querySelector('button');
          return {
            inside: rect(button).top - rect(callout).bottom,
            between: rect(notices[1]).top - rect(button).bottom,
            source: rect(callout).top - rect(el.querySelector('[data-mobile-url-source]')).bottom,
            nowrap: notices.every(n => getComputedStyle(n.querySelector('button')).whiteSpace === 'nowrap'),
          };
        });
        expect(spacing.inside).toBe(12);
        expect(spacing.between).toBe(24);
        expect(spacing.source).toBeGreaterThan(spacing.inside);
        expect(spacing.nowrap).toBe(true);

        await warning.getByRole('button', { name: '公開 URL の設定へ移動', exact: true }).click();
        await expect(win.getByRole('textbox', { name: 'モバイルページの公開 URL', exact: true })).toBeFocused();
        await win.locator('#settings-tab-1').click();
      }
    }
  } finally {
    if (launched) await closeApp(launched);
  }
});

// 実行中に認証が必要な構成では、設定変更を促す注意を表示しない。
for (const config of [
  { apiRequireAuthAlways: true },
  { apiHost: '0.0.0.0', apiRequireAuthAlways: false },
]) {
  test(`公開 URL の認証案内は実行中の構成に合わせる（${config.apiHost || 'loopback'}）`, async () => {
    let launched;
    try {
      launched = await launchAppAndWait({
        port: await getFreePort(),
        prefix: 'vk-terminals-e2e-mobile-auth-',
        config: { ...config, mobilePublicUrl: 'https://mac.tail1234.ts.net' },
      });
      await launched.win.evaluate(() => window.openSettingsModal());
      await launched.win.locator('#settings-tab-1').click();
      const panel = launched.win.locator('[data-apitoken-panel]');
      await expect(panel.locator('[data-mobile-url-source]')).toContainText('公開 URL の設定');
      await expect(panel.locator('[data-mobile-url-warning]')).toBeHidden();
      const info = await launched.win.evaluate(() => window.VKIpc.invoke('settings:mobile-url-source'));
      expect(info.apiRequireAuthAlwaysRuntime).toBe(!!config.apiRequireAuthAlways);
      expect(info.loopback).toBe(!config.apiHost);
    } finally {
      if (launched) await closeApp(launched);
    }
  });
}

// 不正な設定から自動検出へ戻った場合も、補足から設定を修正できる。
test('不正な公開 URL の補足から公開 URL の設定へ移動できる', async () => {
  let launched;
  try {
    launched = await launchAppAndWait({
      port: await getFreePort(),
      prefix: 'vk-terminals-e2e-invalid-mobile-url-',
      config: { apiRequireAuthAlways: true },
      env: { VK_TERMINALS_DISABLE_TAILSCALE_DETECTION: '1' },
    });
    // 検出済みの応答を固定し、実機の Tailscale や不正な設定の保存に依存させない。
    await launched.app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('settings:mobile-url-source');
      ipcMain.handle('settings:mobile-url-source', () => ({
        source: 'tailscale', origin: 'https://mac.tail1234.ts.net',
        invalidPublicUrl: true, loopback: true,
        apiRequireAuthAlways: true, apiRequireAuthAlwaysRuntime: true,
      }));
    });
    const { win } = launched;
    await win.evaluate(() => window.openSettingsModal());
    await win.locator('#settings-tab-1').click();
    const source = win.locator('[data-mobile-url-source]');
    await expect(source).toContainText('モバイルページの公開 URL を確認してください');
    await expect(win.locator('[data-mobile-url-warning]')).toBeHidden();
    await source.getByRole('button', { name: '公開 URL の設定へ移動', exact: true }).click();
    await expect(win.getByRole('textbox', { name: 'モバイルページの公開 URL', exact: true })).toBeFocused();
  } finally {
    if (launched) await closeApp(launched);
  }
});
