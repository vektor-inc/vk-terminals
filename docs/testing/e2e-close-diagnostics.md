# E2E 終了待ちの記録（issue #770・第1段階）

`closeApp` は `app.close()` の10秒上限と3秒のログ閾値を維持する。
計測は `tests/e2e/helpers/close-diagnostics.js` に閉じ、製品コードには追加しない。

メインプロセスへ500msを上限にイベント記録を準備した後、終了の時計を開始する。
メインの before-quit / will-quit / quit / process-exit、テスト側の child-exit /
child-close / app.close-resolved はすべて閉じ始めからのms。未観測は `not observed`。
`process-exit` は登録したリスナーの実行時点であり、他の終了リスナーの完了保証ではない。
準備失敗は `unavailable (記録を準備できなかった)` とする。準備の最大500msは終了の10秒予算とは別。

時間切れでは、エラー本文と既存のstderr行に同じ区間の記録を付ける。
PID、終了コード、シグナル、負荷平均、空きメモリbytesと `ps` の結果も付ける。
`ps` は500ms上限で、PID/PPID/PGID/状態/実行ファイル名だけ取得する。
対象PIDのグループと子孫だけ出力し、引数・環境・画面本文は取得しない。
対象PIDが既に消えた場合は、Playwrightが作るPGID=PIDのグループを探す。
子のexitのみ観測されcloseが未観測なら、パイプを継承した子孫の残存を調べる。
準備・OS情報取得の失敗で終了判定を変えない。一時記録はHOME削除より前に読み、削除する。

全件の収集例（このworktreeで実行）:

```sh
npx playwright test > /tmp/vk-terminals-e2e-close.log 2>&1
rg 'closeApp|before-quit|child-exit' /tmp/vk-terminals-e2e-close.log
```

`mobile-assignee-filter` / `widget-declarative` の独自の終了待ち、および
`resident-*` の直接 `app.close()` は今回の計測対象外。これらもclose待ちの影響を受け得る。
UI変更はなく、デザインルール照合は対象外。
