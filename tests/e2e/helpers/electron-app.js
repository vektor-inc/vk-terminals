// e2e 共通の Electron 起動ヘルパー（issue #263）。
//
// settings 系の 5 spec は「空きポート取得 → 一時 HOME を作る → Electron を起動 →
// #sidebar が描画されるまで待つ」という同じ手順を spec ごとに写して持っていた。
// 写しであるために待ち時間の指定が抜けやすく（実際に 5 spec すべてが
// waitForSelector にタイムアウトを渡しておらず既定値のままだった）、
// さらにこれを test.describe.serial の beforeAll でやっているため、起動待ちが
// 尽きると Playwright はそのエラーを serial グループの「1 番目のテスト」に紐づけて
// 報告し、残りは実行されない。原因の在り処が読み取りにくい落ち方になる。
//
// そこで起動と初期待機をこのファイルへ一本化し、待ち時間は既定値に頼らず
// 明示する。マシンが高負荷のときも「どこで待ち切れなかったか」がエラーに出る。
//
// issue #269 で残りの spec もすべてここへ移行した。写しを持っていた spec は明示
// タイムアウトが無く（高負荷時に既定 30 秒で落ちる）、起動途中で失敗すると一時
// ディレクトリと Electron プロセスを解放できずに os.tmpdir() へ取り残していた。
// あわせて、実環境の VK_TERMINALS_* を中和する既定もここへ集約している（launchApp の
// env コメント参照）。
//
// issue #347: 起動〜初期描画の 3 段（launch / firstWindow / #sidebar 待ち）を
// 単一の絶対予算（boot-budget.js の createBootBudget）で管理する。旧設計
// （各段が独立した固定 35 秒の相対タイマーを持つ）が「どの段で詰まったか」を
// 失っていた経緯・仕組みの詳細は boot-budget.js の冒頭コメントと
// tests/bootBudget.test.js の縮小再現を参照（ここでは重複させない）。
const { createBootBudget, runStage } = require('./boot-budget');
const { prepareCloseDiagnostics } = require('./close-diagnostics');
const closeDiagnostics = new WeakMap();

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { _electron } = require('@playwright/test');

const repoRoot = path.resolve(__dirname, '..', '..', '..');

// 起動シーケンス全体（launch → firstWindow → #sidebar 待ち）で使ってよい合計時間。
//
// 実測（8 論理コア、4 ワーカー）では launch + firstWindow が 443〜2,161ms、
// #sidebar 待ちが最大 4.67 秒（3 段合計で最大 ~7 秒）だった。60 秒はこれの 8 倍
// 以上の余裕を持たせつつ、beforeAll/テストの持ち時間 120 秒（playwright.config.js
// の timeout）の半分に留める。半分以下にしているのは、次の 2 点のため:
//   - 起動シーケンス以外にも待ちを積む spec（app-title-override.smoke.spec.js の
//     /api/states 応答待ち 20 秒＋表示確認 15 秒など）が同じ 120 秒の枠を共有している。
//   - この予算の時計は createBootBudget() が呼ばれた瞬間（= launchApp / launchAppAndWait
//     が呼ばれた瞬間）から動き出すため、それより前に spec が使った時間（getFreePort()
//     など）はこの予算から見えない。半分という余裕は、その見えない分を吸収するため。
// つまり保証できるのは「launchApp/launchAppAndWait 呼び出し以降、診断準備を含む起動処理の合計は
// 必ず 60 秒以下に収まる」であり、「呼び出し前にどれだけ時間を使っても構造的に
// 外側より先に発火する」という言い切りではない。この不変条件（60 秒が外側の
// 半分以下であること）は tests/bootBudget.test.js で固定している。
// なお getFreePort() 自身にも別途 GET_FREE_PORT_TIMEOUT_MS の上限を設けている
// （下記コメント参照。負荷試験で実際にここが伸びて 120 秒の汎用タイムアウトに
// つながった事例が見つかったため）。
const BOOT_TOTAL_BUDGET_MS = 60_000;

// getFreePort() は boot budget（launchApp/launchAppAndWait 呼び出し以降を管理）の
// 管轄外で、spec が launchApp 系を呼ぶ前に呼ぶ（BOOT_TOTAL_BUDGET_MS の
// コメント・MEDIUM-3 参照）。実測では常に数 ms だが、issue #347 の負荷試験で
// 「api-token-auth の beforeAll が、起動予算 60 秒のほかに時間を食う要素が
// getFreePort() しかないのに 120 秒の汎用タイムアウトで落ち、段名も出ない」
// 事例が実際に発生した。素の net.Server の listen/close はタイムアウトを持たないため、
// 極端な高負荷でイベントループの順番が回ってくるまでの時間が伸びると、この待ちが
// 無期限に近く伸び得る。伸びた場合の帰結は次の 2 通りで、どちらも「段名が残らない」:
//   (a) getFreePort が概ね 60 秒を超えて完了した場合。launchApp には到達するので
//       budget も段タイマーも作られるが、budget の絶対期限（作成時点 + 60 秒）が
//       フック開始からの外側の絶対期限（120 秒）を追い越すため、段の実行中に外側が
//       先に発火する。段の Promise チェーンは結果を返す前に放棄され、wrapStageError が
//       一度も走らないのでエラーに段名が載らない（それでも runStage の
//       STAGE_LOG_THRESHOLD_MS のログは、外側が打ち切る前に既に出ているため残る。
//       実際の負荷試験でこのログから "first-window" で詰まっていることを特定できた）。
//   (b) getFreePort が 120 秒近く戻らなかった場合。launchApp に到達しないため budget
//       自体が作られず、段タイマーも存在しない。
// ここに明示の上限を設け、超えた場合は何が起きたか分かるメッセージで早く失敗させる。
// 10 秒で頭打ちにすることで予算外の窓は最大 10 秒に収まり、起動シーケンスの絶対期限は
// フック開始から最大 70 秒（外側 120 秒に対して 50 秒の余裕）になる ＝ (a) は起こらない。
// (b) はこの上限自身が 10 秒で捕まえ、GET_FREE_PORT_LOG_THRESHOLD_MS の 1 行が残る。
const GET_FREE_PORT_TIMEOUT_MS = 10_000;
// この閾値を超えたら（正常に完了した場合でも）標準エラー出力（stderr）へ 1 行書く。
// boot budget の STAGE_LOG_THRESHOLD_MS と同じ考え方（issue #347）。
const GET_FREE_PORT_LOG_THRESHOLD_MS = 3_000;

// OS に空きポートを割り当てさせ、取得後に閉じて Electron 側で再利用する。
// spec ごとにポートを分けることで、並列実行時の固定ポート衝突を避ける。
async function getFreePort() {
  const startedAt = Date.now();
  let timer;
  let server = null; // 上限を踏んだ場合に finally から閉じるため、Promise の外へ出す。
  try {
    return await Promise.race([
      new Promise((resolve, reject) => {
        server = net.createServer();
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
          const address = server.address();
          const port = typeof address === 'object' && address ? address.port : null;
          server.close((err) => {
            if (err) { reject(err); return; }
            if (!port) { reject(new Error('failed to allocate a free port')); return; }
            resolve(port);
          });
        });
      }),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`getFreePort did not resolve within ${GET_FREE_PORT_TIMEOUT_MS}ms`));
        }, GET_FREE_PORT_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    // 上限に先に到達した場合、listen 中のサーバーは閉じられずに残る。閉じるのは
    // 「遅れた listen コールバックがいつか実行されたとき」に委ねられ、その保持時間は
    // 無制限になる。listening 中は libuv の active handle であり、既に苦しいプロセスに
    // 居座り続けて後続の負荷を押し上げる（Electron プロセス・一時ディレクトリの
    // 後始末と同じ基準で、ここも即座に閉じる）。成功経路では resolve 時点で既に
    // listening === false のため no-op。ここで close() した後に遅れた listen
    // コールバックが実行され二重に close() を呼んでも、ERR_SERVER_NOT_RUNNING は
    // 既決の Promise の reject へ渡って捨てられるだけで未処理例外にはならない。
    if (server && server.listening) server.close(() => {});
    const elapsed = Date.now() - startedAt;
    if (elapsed >= GET_FREE_PORT_LOG_THRESHOLD_MS) {
      process.stderr.write(`[boot] getFreePort に ${elapsed}ms かかった（boot budget の管轄外）\n`);
    }
  }
}

// 一時 HOME を用意して Electron を素のシェル（--no-claude）で起動する。
//
// prefix は一時ディレクトリ名の接頭辞（失敗時にどの spec のものか分かるようにする）。
//
// env / config は spec 側が調整するための口だが、ヘルパーが保証する範囲との境界がある。
//   - env: spec 固有の環境変数を追加できる。ただし隔離のための HOME / USERPROFILE /
//     VK_TERMINALS_API_PORT は spec から上書きできない（後述のとおり展開順で守る）。
//     spec が触るのは VK_TERMINALS_APP_TITLE / VK_TERMINALS_SETTINGS のような
//     アプリの挙動を変える変数だけ。
//   - unsetEnv: 未設定の環境変数を再現するため、env の展開後に指定キーを削除する。
//     HOME / USERPROFILE / VK_TERMINALS_API_PORT は隔離のため最後に再設定される。
//   - config: ~/.vk-terminals/config.json の内容を上書きできる。apiHost も含めて
//     spec 側が意図的に差し替えられる設計（例: バインドアドレスの挙動を確かめたい場合）。
//     既定は 127.0.0.1 で、上書きしなければテスト用 API がループバック外へ出ることはない。
//     一時ディレクトリのパスを設定値に使いたい場合（例: 自分の cwd に一致する除外パターンを
//     与えたい spec）は、パスが mkdtemp まで決まらないためオブジェクトの代わりに
//     ({ tmpRoot, tmpHome, configPath }) => ({ ... }) の関数を渡せる。
// entry: 起動する入口のパス（既定 '.'）。embedded.js を呼ぶ起動用ファイルを渡すと、組み込み用の入口から起動できる。
// launchAi: true を渡すと --no-claude を付けず、最初のペインで AI を実際に起動する（既定 false。
//   起動時の AI エンジン設定を確かめる spec だけが opt-in する。偽の claude / codex を PATH に置いて使う）。
// budget は起動シーケンス全体で共有する単一の予算。launchAppAndWait から呼ぶ場合は
// waitForAppReady と同じ budget を渡し、「electron-launch → firstWindow → sidebar-ready」
// の 3 段を 1 つの絶対予算で管理する。launchApp を単独で呼ぶ spec（#sidebar を
// 使わないものも多い）向けに、省略時はこの 2 段だけの新しい budget を作る。
//
// --force-device-scale-factor は付けない（issue #357 で一度試して撤回した）。
//
// 開発機の OS 表示倍率（例: macOS の「文字を拡大」設定で devicePixelRatio が 1.24 の
// ような非整数値になる）が Chromium にそのまま伝わると、outline-width /
// outline-offset / border-width の計算値がデバイスピクセル単位へ丸められ、CSS で
// 固定している 2px ちょうどではなく 1.6129px・1.99093px のような端数になる
// （太さは整数デバイスピクセルへ、オフセットは 1/64 デバイスピクセル刻みへ切り捨てる。
// ただし刻みは環境・Chromium のバージョンで揺れる。詳細は helpers/focus-ring.js の
// 冒頭コメントを参照）。フォーカスリング系の e2e は太さ・オフセットまで固定値の完全
// 一致で比較しており、この丸めが直接テスト失敗になる（倍率 1 の環境では発生しないため、
// 実装を変えていないのに手元だけ落ちる・CI では再現しない、掴みどころのない壊れ方をする）。
//
// 対策として一度 --force-device-scale-factor=1 を付け、Chromium 側のレンダリング倍率を
// 常に 1 へ固定する案を試した。フォーカスリング系の assertion 自体は救えたが、
// escape-modal-layer-regression.smoke.spec.js の「背景の preventDefault はモーダル内の
// 選択・クリックを妨げない」（win.mouse.move/down/up によるドラッグでのテキスト選択）が
// devicePixelRatio が 1 以外の実機（Retina 等）で確実に壊れることが分かった
// （実測: 同機で通常起動時は 3/3 成功、--force-device-scale-factor=1 を付けると 3/3
// 失敗）。Electron はマウス入力を OS のネイティブスケール（実機の実倍率）で解釈するため、
// Chromium の描画倍率だけを別の値へ強制すると、CSS ピクセル座標の変換に実機倍率と
// 強制倍率のズレが生じ、ドラッグの実際の到達座標が意図した位置からずれて選択が
// 成立しなくなる。これは pixel 値の assertion を弱めるだけでは直らない実際の入力挙動の
// 破壊であり、「他の e2e への影響が無いか確認する」を満たせなかったため撤回した。
//
// 代わりに、outline-width / outline-offset / border-width を固定値で比較している
// 側（テストの読み取り）で devicePixelRatio 由来の丸め誤差を許容する方式を採用した
// （helpers/focus-ring.js の expectPxClose 系）。Electron の起動そのものはどの機の
// 実表示倍率でも変えず、マウス入力の挙動に影響を与えない。この関数の下の
// _electron.launch() の args には --force-device-scale-factor を渡していない
// （＝上記の撤回を反映した現在の状態）。
//
// 【追記・issue #412】main で毎回再現した escape-modal-layer-regression の同じテストの
// 別の失敗は、devicePixelRatio 1 の環境でも再現しており上記とは無関係だった。原因と
// 対応（spec 側の座標計算のみで解決し、この関数・アプリ本体は無改造）は
// escape-modal-layer-regression.smoke.spec.js 側のコメントを参照。
// isolatedProfile: true なら Electron の userData（localStorage を含む）を一時フォルダ内の専用プロファイルにする（--user-data-dir）。
//   サイドバーの折りたたみなど localStorage へ書く操作をする spec が、開発用アプリと共有の保存先を書き換えないために使う。既定は false（従来どおり）。
// seedHome: 起動前に隔離した HOME へファイルを置くための関数 ({ tmpHome, configDir }) => void。
//   ~/.vk-terminals/ 配下に「2 回目以降の起動」の記録（setup-auto-open.json 等）を作っておきたい spec が使う。
async function launchApp({ port, prefix, env = {}, unsetEnv = [], config = {}, launchAi = false, entry = '.', executablePath = null, seedHome = null, isolatedProfile = false, budget = createBootBudget(BOOT_TOTAL_BUDGET_MS) }) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  let app = null;
  try {
    const tmpHome = path.join(tmpRoot, 'home');
    const configDir = path.join(tmpHome, '.vk-terminals');
    const configPath = path.join(configDir, 'config.json');
    fs.mkdirSync(configDir, { recursive: true });
    const resolvedConfig = typeof config === 'function'
      ? config({ tmpRoot, tmpHome, configPath })
      : config;
    // 戻り値がプレーンオブジェクトでなければここで落とす。null / undefined は展開しても
    // 無視されるだけなので、spec が意図した設定が入らないまま既定 config で静かに通り
    // （検証が黙って弱くなり気づけない）、文字列なら添字がキーとして混入する。
    if (!resolvedConfig || typeof resolvedConfig !== 'object' || Array.isArray(resolvedConfig)) {
      throw new Error('launchApp: config must be a plain object (or a function returning one)');
    }
    fs.writeFileSync(configPath, JSON.stringify({
      apiHost: '127.0.0.1',
      initialCommand: '',
      openInitialPane: true,
      agentroom: false,
      additionalPanes: [],
      ...resolvedConfig,
    }), 'utf8');
    if (typeof seedHome === 'function') seedHome({ tmpHome, configDir });

    // 実環境（開発者のシェル、vk-orchestrator 配下での起動）から継承される
    // VK_TERMINALS_* を既定で中和する。アプリ名が変わったり外部の設定ディスクリプタが
    // 使われたりすると、テストが見ている前提そのものが静かに変わってしまう。
    // spec の env より前に置いてあるので、意図して指定する spec は上書きで opt-in できる。
    //
    // 既定の中和で変数を delete せず空文字を置くのは、受け取る側の実装で結果が同じになるため。
    //   - main.js の APP_TITLE 解決: VK_TERMINALS_APP_TITLE が空白のみなら既定
    //     'VK Terminals' を使う（未設定と同じ）。
    //   - main.js の settingsDescriptorPath(): VK_TERMINALS_SETTINGS が空白のみなら
    //     null（指定なし）を返し、組み込みディスクリプタへフォールバックする（未設定と同じ）。
    //   - utils/instanceId.js の resolveInstanceId(): VK_TERMINALS_INSTANCE_ID が空白のみなら
    //     null を返し、/api/health に instanceId を含めない（未設定と同じ）。
    // 空文字ではなく「未設定」そのものの起動経路を再現したい spec は unsetEnv で指定する。
    const launchEnv = {
      ...process.env,
      VK_TERMINALS_APP_TITLE: '',
      VK_TERMINALS_SETTINGS: '',
      VK_TERMINALS_INSTANCE_ID: '',
      // 実機の Tailscale コマンドを起動しない。検出テストだけ env で '0' に戻す。
      VK_TERMINALS_DISABLE_TAILSCALE_DETECTION: '1',
      ...env,
    };
    // 空文字ではなく「未設定」の起動経路を再現する spec のため、指定キーを環境から外す。
    for (const key of unsetEnv) delete launchEnv[key];
    // 隔離用のキーは spec が渡す env と unsetEnv の後に置く。ここが spec に負けると
    // 実 HOME を読み書きしたり他の spec とポートを共有したりしてしまうため、
    // ヘルパーの保証として最後に必ず上書きする。
    launchEnv.HOME = tmpHome;
    launchEnv.USERPROFILE = tmpHome;
    launchEnv.VK_TERMINALS_API_PORT = String(port);

    app = await runStage(budget, 'electron-launch', (fnTimeoutMs) => _electron.launch({
      // --force-device-scale-factor を付けない理由は launchApp 冒頭のコメントを参照（issue #357）。
      // entry は起動する入口（既定は '.' ＝ main.js）。組み込み用の入口を試す spec だけが別のファイルを渡す。
      args: [...(launchAi ? [entry] : [entry, '--no-claude']), ...(isolatedProfile ? [`--user-data-dir=${path.join(tmpRoot, 'profile')}`] : [])],
      cwd: repoRoot,
      // 省略時は node_modules の Electron。複製したバイナリを試す spec だけが指定する。
      ...(executablePath ? { executablePath } : {}),
      timeout: fnTimeoutMs,
      env: launchEnv,
    }));
    await runStage(budget, 'close-diagnostics', async (timeoutMs) => {
      try { closeDiagnostics.set(app, await prepareCloseDiagnostics(app, Math.min(10_000, timeoutMs), tmpRoot)); }
      catch (_) { process.stderr.write('[boot] closeApp: 記録を準備できなかった\n'); }
    });
    const win = await runStage(budget, 'first-window', (fnTimeoutMs) => app.firstWindow({ timeout: fnTimeoutMs }));
    // tmpHome は HOME 隔離先そのもの。ペインの cwd や設定ファイルの場所を
    // expect で参照する spec があるため、tmpRoot と併せて返す。
    return { app, win, tmpRoot, tmpHome, budget };
  } catch (e) {
    // 起動途中で失敗した場合、掴んだ Electron プロセス（main / renderer / GPU / utility）と
    // 一時ディレクトリは呼び出し側に渡らないため afterAll の closeApp では解放されない。
    // そして失敗する状況とは高負荷そのものなので、残ったプロセスが後続 spec の負荷を
    // 押し上げて連鎖を招く。リソースを掴んだこの場所で解放しておく。
    //
    // 素の app.close() を待たず closeApp へ委ねる。ここで上限の無い close() を待つと、
    // 返ってこないまま fs.rmSync(tmpRoot) に到達できず一時ディレクトリが残る
    // （closeApp で直したのと同じ欠陥。しかもこの経路は定義上高負荷時にしか通らない
    // ため、closeApp で観測された取り残しと同じ現象がここでも起きる）。
    // 閉じる際のエラーは握り潰し、報告するのは元の起動失敗の方にする。
    await closeApp({ app, tmpRoot }, FAILED_BOOT_CLOSE_OPTIONS).catch(() => {});
    throw e;
  }
}

// レンダラーの初期描画が終わるまで待つ。#sidebar は app.js が起動時に組み立てるため、
// これが付いた時点でトップレベルの配線（設定モーダルを開く関数など）は済んでいる。
//
// 引数は launchApp の戻り値と同じ形（{ win, budget }）で受け取る。budget は
// launchApp と同じものを渡す想定（launchAppAndWait 参照）。現時点で launchApp と
// 対にせず単独で呼ぶ spec は無いが、直接呼ぶ場合に備えて budget は省略可能にし、
// その場合はこの 1 段だけの新しい budget を使う（MEDIUM-4: 呼び出し元が増えたときに
// うっかり (win) の位置引数で呼んでも、budget を渡し忘れて保証が壊れる、という
// 落とし穴を無くすため launchApp の戻り値をそのまま渡せる形に揃えている）。
//
// 引数なし呼び出し（旧形式 waitForAppReady(win) の呼び方を誤ってそのまま残した場合
// を含む）だと、分割代入前に落ちるか win が undefined のまま段の中まで進んでしまい、
// どちらも読み取りにくい失敗になる。既定値 {} で分割代入自体は落とさず、直後に
// win の有無を明示チェックして分かりやすいメッセージで落とす。
async function waitForAppReady({ win, budget = createBootBudget(BOOT_TOTAL_BUDGET_MS) } = {}) {
  if (!win) throw new Error('waitForAppReady: { win } が必要です（launchApp の戻り値をそのまま渡してください）');
  await runStage(budget, 'sidebar-ready', (fnTimeoutMs) => (
    win.waitForSelector('#sidebar', { state: 'attached', timeout: fnTimeoutMs })
  ));
}

// 画面本体（renderer/index.html）のページを返す。
// firstWindow は、本体より先に現れた画面に出さないページ（Cookie の保存し直しが作る about:blank）を返すことがある。
async function findRendererWindow(app, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = app.windows().find(page => page.url().endsWith('/renderer/index.html'));
    if (found) return found;
    const { exitCode, signalCode } = app.process();
    if (exitCode !== null || signalCode !== null) {
      throw new Error(`app exited before the renderer window was found (code ${exitCode}, signal ${signalCode})`);
    }
    if (Date.now() >= deadline) throw new Error('renderer window was not found');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

// 起動から初期描画待ちまでをまとめて行う（beforeAll から 1 行で呼べるように）。
// 診断準備を含む各段を 1 つの絶対予算で管理する。
// options.budget が渡されていればそれをそのまま使う（呼び出し元が既に budget を
// 持っている場合に黙って新しい budget へ差し替えない。MEDIUM-3）。
// options.findRenderer: true は、戻り値の win を画面本体のページに差し替える（保存し直しを有効にして起動する spec 用）。
async function launchAppAndWait(options) {
  const budget = options.budget ?? createBootBudget(BOOT_TOTAL_BUDGET_MS);
  const launched = await launchApp({ ...options, budget });
  try {
    if (options.findRenderer) {
      launched.win = await runStage(budget, 'renderer-window',
        (fnTimeoutMs) => findRendererWindow(launched.app, fnTimeoutMs));
    }
    await waitForAppReady(launched);
  } catch (e) {
    // 初期描画待ちで失敗した場合も、この時点では戻り値が呼び出し側へ渡っておらず
    // afterAll の closeApp が空振りする。launchApp と同じ理由でここで解放する。
    // 解放時のエラーは握り潰し、報告するのは元の待ち切れなかったエラーの方にする。
    await closeApp(launched, FAILED_BOOT_CLOSE_OPTIONS).catch(() => {});
    throw e;
  }
  return launched;
}

// 終了処理と OS のプロセス回収を別々の上限で判定する。
const APP_CLOSE_TIMEOUT_MS = 10_000;
const PROCESS_CLOSE_TIMEOUT_MS = 60_000;
// 起動予算を使い切った後も、外側の制限より先に回収を完了させる。
const FAILED_BOOT_CLOSE_OPTIONS = { processTimeoutMs: 30_000, retryPreparation: false };

async function closeApp({ app, tmpRoot }, {
  appTimeoutMs = APP_CLOSE_TIMEOUT_MS,
  processTimeoutMs = PROCESS_CLOSE_TIMEOUT_MS,
  killTimeoutMs = 5_000,
  retryPreparation = true,
} = {}) {
  let diagnostics;
  let closeError;
  let resolved = false;
  let rejected;
  const pause = () => new Promise(resolve => setTimeout(resolve, 10));
  try {
    if (!app) return;
    diagnostics = closeDiagnostics.get(app);
    // 準備や close の前の状態だけで、既に終了していたかを決める。
    let child = diagnostics?.child;
    if (!child) {
      try { child = app.process(); } catch (_) { /* 閉じ済みの登録は取得できない。 */ }
    }
    const alreadyExited = !child || child.exitCode != null || child.signalCode != null;
    if (alreadyExited) {
      process.stderr.write(`[boot] closeApp: application exited before close; exitCode=${child?.exitCode ?? 'unknown'} signalCode=${child?.signalCode ?? 'unknown'}\n`);
    }
    try {
      if (!alreadyExited && !diagnostics && retryPreparation) diagnostics = await prepareCloseDiagnostics(app, 10_000, tmpRoot);
      else if (!alreadyExited && diagnostics && !diagnostics.ready && retryPreparation) await diagnostics.prepare(10_000);
    } catch (_) { /* 記録が無ければ第一段階で失敗させる。 */ }
    diagnostics?.start();
    const began = Date.now();
    Promise.resolve().then(() => app.close()).then(() => {
      resolved = true;
      diagnostics?.markResolved();
    }, error => { rejected = error; });
    // 終了済み以外は、メインの記録が期限内に揃ってから回収待ちへ進む。
    while (!alreadyExited && !diagnostics?.completedWithin(appTimeoutMs)) {
      if (rejected) throw rejected;
      if (Date.now() - began >= appTimeoutMs) throw new Error(`closeApp: application shutdown did not complete within ${appTimeoutMs}ms`);
      await pause();
    }
    const shutdownMs = Date.now() - began;
    const cleanupBegan = Date.now();
    while (!resolved || (diagnostics ? !diagnostics.processesClosed() :
      (child && child.exitCode == null && child.signalCode == null) ||
      child?.stdio?.some(stream => stream && !stream.destroyed))) {
      if (rejected) throw rejected;
      if (Date.now() - cleanupBegan >= processTimeoutMs) throw new Error(`closeApp: process cleanup did not complete within ${processTimeoutMs}ms`);
      await pause();
    }
    if (rejected) throw rejected;
    if (diagnostics && Date.now() - began > appTimeoutMs) {
      process.stderr.write(`[boot] closeApp: delayed process cleanup; shutdown=${shutdownMs}ms cleanup=${Date.now() - cleanupBegan}ms; ${await diagnostics.report(false)}\n`);
    }
  } catch (error) {
    closeError = error;
    if (diagnostics) {
      try { closeError.message += `; ${await diagnostics.report(true)}`; }
      catch (_) { closeError.message += '; 記録を収集できなかった'; }
    }
    // 生存中のリーダー、またはリーダー不在の専用グループだけを対象にする。
    let child = diagnostics?.child;
    if (!child) {
      try { child = app?.process(); } catch (_) { /* 終了後の Playwright 登録は既に無い。 */ }
    }
    if (Number.isInteger(child?.pid) && child.pid > 0) {
      let leaderAbsent = false;
      try { process.kill(child.pid, 0); } catch (e) { leaderAbsent = e.code === 'ESRCH'; }
      if ((child.exitCode === null && child.signalCode === null) || leaderAbsent) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch (e) {
          if (e.code !== 'ESRCH') closeError.message += `; kill failed: ${e.code}`;
        }
        const deadline = Date.now() + killTimeoutMs;
        let remains = true;
        while (remains && Date.now() < deadline) {
          try { process.kill(-child.pid, 0); await pause(); } catch (e) {
            if (e.code === 'ESRCH') {
              try { process.kill(child.pid, 0); await pause(); }
              catch (leaderError) { if (leaderError.code === 'ESRCH') remains = false; }
            }
            // macOS の回収途中には一時的な EPERM が返る。
            else if (e.code === 'EPERM') await pause();
            else { closeError.message += `; probe failed: ${e.code}`; break; }
          }
        }
        if (remains) closeError.message += '; process group still present after forced cleanup';
      }
    }
  } finally {
    try { diagnostics?.dispose(); } finally {
      if (app) closeDiagnostics.delete(app);
      if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
  if (closeError) throw closeError;
}

module.exports = {
  BOOT_TOTAL_BUDGET_MS,
  FAILED_BOOT_CLOSE_OPTIONS,
  closeApp,
  findRendererWindow,
  getFreePort,
  launchApp,
  launchAppAndWait,
  waitForAppReady,
};
