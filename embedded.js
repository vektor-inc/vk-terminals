'use strict';

// 組み込み用の入口。VK Orchestrator のように VK Terminals を部品として .app に含めるアプリが、
//   require('<vk-terminals>/embedded').start({ appTitle: 'VK Orchestrator', resourceRoot, ... })
// と呼んで起動する。electron . で起動するときは従来どおり main.js が入口になる。
//
// パッケージ済みの組み込み起動では、信頼検証した process.execPath をフックの起動元に使う。
// /usr/bin/env ELECTRON_RUN_AS_NODE=1 経由で起動し、ペインの環境変数には追加しない。
// 通常起動・開発起動では信頼できる node を探索する。HTTP API から起動元は指定できない。
//
// options:
//   appTitle               ウィンドウタイトル・ヘッダーの表示名（ドックの表示名は呼び出し側のアプリの Info.plist で決まる）
//   resourceRoot           renderer / preload.js / settings-schema.json / アイコン等の置き場所（絶対パス）
//   selfUpdate             git による自己更新をするか（既定 false。app.isPackaged のときは true でも行わない）
//   settingsDescriptorPath 追加の設定画面ディスクリプタのパス（絶対パス）
//   singleInstance         二重起動を検知して知らせるか（既定 true）
//   internalBrowserCookieEncryption
//                          呼び出し側のアプリで Cookie の暗号化が有効なときに true を渡す（既定 false）。
//                          true のときだけ、アプリ内ブラウザの保存済み Cookie を一度だけ登録し直して暗号化する。
//                          macOS では、Chrome のログイン状態を取り込むメニューも出す。
//   paneHolder             'tmux' の場合だけ保持役を使う
//   tmuxPath               保持役に使う tmux 実行ファイルの絶対パス
//   verifyPaneHolder       既存サーバー接続直前と各ペイン復元直前に同期で呼ぶ確認関数
//   paneHolderWarning      確認失敗時に表示する通知文
//   paneHolderFallback     'node-pty'（既定）または 'error'。確認失敗時はどちらも新規ペインを作らない
//   onPaneHolderError      保持役失敗時の通知関数 ({ reason, socket })
//   tmuxEnv                tmux サーバーへ渡す TERMINFO / TERMINFO_DIRS
//   getSetupStatus         セットアップ状況の一覧を出すための非同期関数。VK Orchestrator の doctor の結果
//                          { requirements, summary } を返す（引数に { signal } を渡す。20 秒で abort するので、signal を受けて処理を止めること。
//                          止まらない間は、新しい確認は始まらず時間切れとして返る）。
//                          Claude Code の有無は、requirements のうち id が 'claude' の行で判定する。
//                          その行が無いときは Claude Code が無いものとして扱う。
//                          別プロセスで動かすかは呼び出し側が決める（画面を固めないため）。
//   setupPane              セットアップ用ペインの { cwd, prompt }。cwd は実在する絶対パス、
//                          prompt は /^\/[a-z0-9-]+$/ に一致するスキル名（例 '/vk-orchestrator-setup'）。
//                          getSetupStatus と必ず対で渡す。どちらも渡さなければ一覧は出ない。
//   setupShell             初回に素のシェルだけを開く { command, cwd? }。command は入力済みにするだけで実行しない。
//                          cwd は実在する絶対パス。setupPane と異なり getSetupStatus は不要。
//
//   help                   { documentPath, cwd, prompts: { claude, codex } }（docs/specification-help-entry.md）。
//   getHelpStatus          ガイド用エンジンの利用状況を返す関数。help と必ず対で渡す。
//
// 注意: 組み込み時は呼び出し側（VK Orchestrator）と同じプロセスで動くため、起動時にログインシェルの PATH を
// 取り込む処理（issue #454）による process.env.PATH の書き換えはホスト側にも及ぶ。また Codex の制限付き実行へ
// 渡す「起動時の PATH」は、この入口を require した時点のホストの PATH になる。
//
// main.js は require した時点で起動処理を登録する作りのため、オプションを先に保存してから require する。
const { setEmbeddedOptions, prepareForExit } = require('./utils/runtimeOptions');

let started = false;

function start(options) {
  if (started) throw new Error('VK Terminals is already started');
  setEmbeddedOptions(options);
  started = true;
  require('./main');
}

/**
 * 呼び出し側（ホスト）が、アプリを直接終了する（app.exit・process.exit など、before-quit を通らない経路）直前に、await して呼ぶ。
 * 相談ルームの受け付け済みの保存と、始めた配達の結果の保存が終わるのを待つ（最長 5 秒）。呼んだあとは、相談ルームは新しい発言を受け付けない。
 * 通常の終了（app.quit）と、VK Terminals の設定・自己更新からの再起動は、この呼び出しなしで同じ待ちを行う。
 * @returns {Promise<void>}
 */
function prepareForExitOfHost() { return prepareForExit(); }

module.exports = { start, prepareForExit: prepareForExitOfHost };
