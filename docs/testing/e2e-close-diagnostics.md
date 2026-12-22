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
`ps` は500ms上限で、PID/PPID/PGID/状態/累積CPU時間（time）/実行ファイル名だけ取得する。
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

## CPU時間と追加観測

終了開始直前に基準値 `baseline` を1回、10秒の時間切れに `snapshot` を1回取得する。
`cpuTime` は ps の time、`cpuTimeMs` はミリ秒換算、`cpuDeltaMs` は同じPIDの基準値との差。
基準値は quit / process-exit 自体の瞬間ではなく、終了開始直前なので終了処理のCPUも含む。
不在・取得失敗は差分を null にし、CPUを使わなかったとは判定しない。

quit と process-exit の両方が記録済みで child-close が未観測の場合に限り、
強制終了前に最大30秒だけ追加観測する。child-exit 後も child-close まで待つ。
`observation` に待ったms、自然終了の有無、終了開始から exit / close までのms、
観測終了時のプロセス一覧とCPU時間を残す。消滅済みプロセスの最終CPU時間は取得できないため、
その場合は時間切れ時の snapshot を参照する。追加観測中のポーリングや ps 起動は行わない。
自然終了しても元の10秒タイムアウトは投げ直す。残存時のみ既存の強制終了へ進む。

出力例（説明用）: `"cpuTime":"0:01.25","cpuTimeMs":1250,"cpuDeltaMs":20`、
`"observation":{"waitedMs":1520,"naturalExit":true,"childExitAfterCloseStartMs":11525,"childCloseAfterCloseStartMs":11530,"processes":[]}`。

終了ヘルパーの上限は、準備0.5秒＋基準ps 0.5秒＋close 10秒＋時間切れps 0.5秒＋
追加観測30秒＋終了ps 0.5秒で約42秒（OSのスケジューリング遅延は別）。
playwright.config.js の各フック120秒より短い。同じフックで他の長い処理を行う場合は
その処理も合算する必要がある。設定の120秒や合否判定は変更しない。
