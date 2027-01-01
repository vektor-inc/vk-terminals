# Changelog

- [ 機能追加 ] 組み込み側（VK Orchestrator）で Cookie の暗号化が有効な macOS 版に、Chrome のログイン状態を選んだサイトだけアプリ内ブラウザへ取り込む機能を追加（[#848](https://github.com/vektor-inc/vk-terminals/issues/848)）
- [ 機能追加 ] アプリ内ブラウザのタブの行に「⋯」メニューを追加し、ログイン情報（Cookie とサイトの保存データ）をまとめて消せる機能を追加（[#847](https://github.com/vektor-inc/vk-terminals/issues/847)）
- [ 仕様変更 ] 組み込み側（VK Orchestrator）で Cookie の暗号化が有効な場合に、アプリ内ブラウザの保存済み Cookie を暗号化して保存し直すように変更（[#847](https://github.com/vektor-inc/vk-terminals/issues/847)）
- [ 不具合修正 ] ペインのタイトル行のリンクを選んでいるときに、タスクや PR の情報が更新されると、選択が外れる問題を修正（[#743](https://github.com/vektor-inc/vk-terminals/issues/743)）
- [ 不具合修正 ] 常駐エージェントの操作、ペインの終了や確認ダイアログのあとに、キーボードの選択位置が失われたり、意図しない場所へ移ったりする問題を修正（[#743](https://github.com/vektor-inc/vk-terminals/issues/743)）
- [ 不具合修正 ] 常駐エージェントの読み上げで、削除後や次の操作のあとに古い完了の案内が読まれる問題、起動できなかったときに「異常で止まりました」と読まれる問題、時計が戻ると読み上げが遅れる問題を修正（[#743](https://github.com/vektor-inc/vk-terminals/issues/743)）
- [ 不具合修正 ] シェルの起動が遅いと起動コマンドが途中で切れて AI が起動しない問題を修正。準備ができてから起動し、15 秒待っても準備を確かめられないときは起動せず失敗として返します。zsh・bash・fish では起動の準備中の `/api/send` を 409 で断り、利用者がキー入力した場合は起動を取りやめてペインに案内を出します。`/api/restart-agent` は各段階の待ちを 25 秒の期限で打ち切り（同期のファイル操作は打ち切れません）、移動の成功を確かめてから AI を起動します。初期指示の送信と信頼確認への自動応答は、実際に起動した AI を対象にします。再起動後の初期指示は、起動完了の表示を検知したときに送ります（[#843](https://github.com/vektor-inc/vk-terminals/issues/843)）

## 1.122.1

- [ 仕様変更 ] 常駐エージェントの Claude Code と Codex の実行ファイルを、PATH の絶対パスのフォルダから探すように変更（[#839](https://github.com/vektor-inc/vk-terminals/issues/839)）
- [ 不具合修正 ] 常駐エージェントの引き継ぎや停止に失敗すると、動いている AI が「停止中」と表示されて見えなくなったり、同じ常駐エージェントが二重に起動したりする問題を修正。tmux で動く常駐エージェントの停止を確かめられないときは「異常」と表示し、自動でやり直します（[#740](https://github.com/vektor-inc/vk-terminals/issues/740)）
- [ 不具合修正 ] 常駐エージェントのエンジンを切り替えて起動に失敗すると元の会話を失う問題、終了時の失敗を多く数える問題、アプリを開き直すと元のペインを使えなくなる問題を修正（[#839](https://github.com/vektor-inc/vk-terminals/issues/839)）
- [ 不具合修正 ] 常駐エージェントの AI を起動し直している間に文字を打つと、コマンドとして実行されたり、新しい AI が起動しなかったりする問題を修正。打った文はペインの下の欄で預かります（[#840](https://github.com/vektor-inc/vk-terminals/issues/840)）
- [ 不具合修正 ] 常駐エージェントの引き継ぎの間の端末への貼り付けと自動の返事の扱いを、起動し直しの間とそろえるように修正（[#840](https://github.com/vektor-inc/vk-terminals/issues/840)）
- [ 不具合修正 ] 常駐エージェントのペインの案内や下の欄でボタン・入力欄を選んでいるときに、表示が切り替わると、キー入力がどこにも入らなくなる問題を修正（[#840](https://github.com/vektor-inc/vk-terminals/issues/840)）
- [ 不具合修正 ] 常駐エージェントの定義ファイルを直接直したり戻したりすると、AI のペインが画面に出てこなかったり、閉じたあとも動き続けたりする問題を修正（[#741](https://github.com/vektor-inc/vk-terminals/issues/741)）
- [ 不具合修正 ] ウィンドウを開き直している間に、API（`POST /api/set-lock`）で付けたペインのロックが反映されないことがある問題を修正（[#741](https://github.com/vektor-inc/vk-terminals/issues/741)）

## 1.122.0

- [ 機能追加 ] スマートフォンの相談ルームから、今あるスレッドへの返事と「返事をしない」「要返事に戻す」ができる機能を追加。あわせて要返事の通知文から「パソコンの相談ルームで返事をしてください」を削除（[#826](https://github.com/vektor-inc/vk-terminals/issues/826)）
- [ 機能追加 ] 追加リストのカードから作業ペインを開く確認画面で、アドオンが用意した選択肢を選んで起動できる機能を追加（VK Orchestrator 側の対応が必要）（[#836](https://github.com/vektor-inc/vk-terminals/issues/836)）
- [ 仕様変更 ] 相談ルームの発言が届かないときの理由を後から調べられるように、設定フォルダの `resident-delivery-log.jsonl` に記録するように変更（本文は記録しません）（[#827](https://github.com/vektor-inc/vk-terminals/issues/827)）
- [ 仕様変更 ] 常駐エージェントの応答が途中で切れにくくなるように、定義の編集などによる自動の起動し直しを、最後に文を送ってから 10 分たつまで待つように変更（[#827](https://github.com/vektor-inc/vk-terminals/issues/827)）
- [ 不具合修正 ] アプリを更新して起動し直すと、返事待ちで止まっている常駐エージェントに相談ルームの発言が届かず、常駐エージェントからも相談ルームを使えないままになる問題を修正（[#827](https://github.com/vektor-inc/vk-terminals/issues/827)）
- [ 不具合修正 ] サイドバーに格納したペインへ出力が流れるたびに、非表示の端末を描画して負荷がかかる問題と、開いたときに最新行まで表示されない問題を修正（[#800](https://github.com/vektor-inc/vk-terminals/issues/800)）
- [ 開発環境 ] git のバージョンや入れ方の違いで、Codex に許可した Git 操作の単体テスト 2 件が、コードを変えていなくても失敗する問題を修正（[#834](https://github.com/vektor-inc/vk-terminals/issues/834)）

## 1.121.0

- [ 機能追加 ] タスク編集画面で全件 E2E の「自動」「スキップする」を選んで保存できる機能を追加（VK Orchestrator 側の対応が必要）（[#828](https://github.com/vektor-inc/vk-terminals/issues/828)）
- [ 機能追加 ] スマートフォンのモバイルページで相談ルームのスレッド一覧・会話・添付画像を読める画面を追加し、相談ルームの通知を押すと該当の会話が開くように変更。利用には端末の登録が必要（[#825](https://github.com/vektor-inc/vk-terminals/issues/825)）
- [ 仕様変更 ] 相談ルームの通知を、登録済みの端末だけに送るように変更。これまで通知を受け取っていた端末は、更新後にスマホ画面を一度閉じて開き直すまで届きません（「通知を受け取る」の押し直しは不要）（[#825](https://github.com/vektor-inc/vk-terminals/issues/825)）
- [ 不具合修正 ] 常駐エージェントの停止中に定義を保存すると、自動のやり直しが続いていても停止の失敗が案内されることがある問題を修正（[#744](https://github.com/vektor-inc/vk-terminals/issues/744)）
- [ 不具合修正 ] 常駐エージェントの停止中に定義を保存すると、停止できていないのに異常が表示されないことがある問題を修正（[#744](https://github.com/vektor-inc/vk-terminals/issues/744)）
- [ 不具合修正 ] 常駐エージェントの削除中にアプリを終了すると、終了の開始後も片付けが続く問題を修正（[#744](https://github.com/vektor-inc/vk-terminals/issues/744)）

## 1.120.0

- [ 機能追加 ] 相談ルームの新しい相談・返事にPNG・JPEG画像をボタン・ドラッグ・貼り付けで添付し、縮小表示・拡大・常駐への共有ができる機能を追加。未送信画像は画面の再読み込みでも復元し、連続した添付を順に受け付ける（[#813](https://github.com/vektor-inc/vk-terminals/issues/813)）
- [ 機能追加 ] 常駐エージェントが相談ルームから担当者・既存ラベル付きの GitHub issue を作成し、同じスレッドの新しい発言へ URL を記録できる専用ツールを追加。作成中の投稿・停止と、日本語・絵文字の入力に対応（1スレッド10件まで）（[#797](https://github.com/vektor-inc/vk-terminals/issues/797)）
- [ 機能追加 ] 常駐エージェントが登録フォルダ内に作業ペインを開いて依頼し、完了・入力待ち・起動失敗・閉鎖を受け取り、相談ルームから状態を確認できるツールを追加（[#782](https://github.com/vektor-inc/vk-terminals/issues/782)）
- [ 機能追加 ] 常駐エージェントがコミット済みの変更履歴・差分・行の変更元と GitHub の issue・PR・CI 結果を読み取れる専用ツールを追加（[#783](https://github.com/vektor-inc/vk-terminals/issues/783)）
- [ 機能追加 ] 常駐エージェントからの確認を相談ルームの要返事として表示し、件数と通知から返事できる機能を追加（[#785](https://github.com/vektor-inc/vk-terminals/issues/785)）
- [ 機能追加 ] 相談ルームへ返事を投稿せず応答を終えた常駐の表示と、再依頼・最後の応答の確認機能を追加（[#786](https://github.com/vektor-inc/vk-terminals/issues/786)）
- [ 機能追加 ] 相談ルームの配達待ちの理由・経過時間と常駐ペインへの操作を表示し、5分を超えた未配達を一覧・サイドバーと通知で知らせる機能を追加（[#796](https://github.com/vektor-inc/vk-terminals/issues/796)）
- [ 仕様変更 ] 相談ルームの「スレッドを止める」を廃止し、会話タイトル横の「…」から選ぶ一時停止（再開可）と削除（記録を完全に消去）に変更（[#817](https://github.com/vektor-inc/vk-terminals/issues/817)）
- [ 仕様変更 ] 相談ルームをペインとアプリ内ブラウザの間の列に変更し、会話の横に作業ペインを1枚開く機能と、会話のタイトルから開くスレッド一覧を追加（[#816](https://github.com/vektor-inc/vk-terminals/issues/816)）
- [ 仕様変更 ] 相談ルームのやりとりを、自分と常駐エージェントの発言を左右に分けたチャット風の吹き出し表示に変更し、入力欄の上のボタンで宛先を付け外しできる機能を追加（[#814](https://github.com/vektor-inc/vk-terminals/issues/814)）
- [ 仕様変更 ] 常駐エージェントの起動元からの一括登録を廃止し、追加時に本体同梱の4人のテンプレートまたはゼロからの作成を選ぶ方式に変更（[#780](https://github.com/vektor-inc/vk-terminals/issues/780)）
- [ 仕様変更 ] 常駐エージェントのカードから相談ルームの新規入力と最近の相談を開き、常駐ペインは専用ボタンから表示する方式に変更（[#787](https://github.com/vektor-inc/vk-terminals/issues/787)）
- [ 仕様変更 ] 常駐ペインでは編集やサブエージェントの起動をせず、作業は作業ペインで行い、開始報告と結論を相談ルームへ投稿する方式に変更（[#784](https://github.com/vektor-inc/vk-terminals/issues/784)）
- [ 仕様変更 ] 常駐エージェントのモデルをエンジン別の候補から選択できるように変更（[#778](https://github.com/vektor-inc/vk-terminals/issues/778)）
- [ 仕様変更 ] 常駐エージェントの画面名に β を付けて実験段階であることを表示し、サイドバーの最小幅を 240px から 280px に拡大（[#809](https://github.com/vektor-inc/vk-terminals/issues/809)）
- [ 不具合修正 ] Codex が質問の回答を待っているのに処理中へ戻る問題を修正（[#784](https://github.com/vektor-inc/vk-terminals/issues/784)）
- [ 不具合修正 ] Codex で会話名や貼り付けた文が長いと、自動引き継ぎや相談の配達が止まる問題を修正（[#784](https://github.com/vektor-inc/vk-terminals/issues/784)）
- [ 不具合修正 ] 手の空いた常駐エージェントへの相談ルーム・見守りの知らせが、報告文や Claude Code の管理用プロセスによって届かなくなる問題を修正（[#788](https://github.com/vektor-inc/vk-terminals/issues/788)）
- [ 不具合修正 ] AI の作業中に過去の会話や利用者の発言へ反応して入力待ち表示と通知音が繰り返される問題を修正（[#789](https://github.com/vektor-inc/vk-terminals/issues/789)）
- [ 不具合修正 ] ペインの幅を縮めたときに右側へ古い文字や全角文字の断片が残る問題を修正（[#798](https://github.com/vektor-inc/vk-terminals/issues/798)）
- [ 不具合修正 ] 人の入力を待たないペインでも、流れた記録の「承認待ち」などの語で「入力待ち」の表示が付いたままになる問題を、ペインごとに入力待ちを出さない API 指定（`suppressWaiting`）を追加して修正（[#808](https://github.com/vektor-inc/vk-terminals/issues/808)）
- [ 開発環境 ] E2E のアプリ起動を使い回し、画面を起動せず確かめられる確認を単体テストへ移して、全件実行の起動回数を削減（[#791](https://github.com/vektor-inc/vk-terminals/issues/791)）
- [ 開発環境 ] Linux の protected-sync テストで能力 API の確認が失敗する問題を修正（[#775](https://github.com/vektor-inc/vk-terminals/issues/775)）

## 1.119.2

- [ 仕様変更 ] 常駐エージェントのカードから役割を省き、停止・再開ボタンを小型化。定義一覧の枠線と選択時の文字位置を調整（[#776](https://github.com/vektor-inc/vk-terminals/issues/776)）

## 1.119.1

- [ 仕様変更 ] 常駐エージェントのカードを1行に集約し、編集を見出しの歯車ボタンへ移動。タスク・格納ペインを含むカードの枠線を明瞭化（[#761](https://github.com/vektor-inc/vk-terminals/issues/761)）

- [ 不具合修正 ] Claude Code の入力欄の下に出る案内の違いで入力欄が空だと確認できず、常駐エージェントの「今すぐやり直す」を押しても赤い帯が消えない問題を修正（[#764](https://github.com/vektor-inc/vk-terminals/issues/764)）

## 1.119.0

- [ 機能追加 ] 起動元から渡された常駐エージェントを確認して停止した状態で一括追加するボタンを追加。一括追加が使えるときは「追加」も一覧列の幅いっぱいに表示（[#763](https://github.com/vektor-inc/vk-terminals/issues/763)）

- [ 機能追加 ] サイドバーの「設定」「使い方・ヘルプ」に上下の並べ替え矢印を追加（[#759](https://github.com/vektor-inc/vk-terminals/issues/759)）

- [ 不具合修正 ] 相談ルームの文字サイズを通常のペインに合わせて 13px に統一（[#765](https://github.com/vektor-inc/vk-terminals/issues/765)）

- [ 不具合修正 ] 引き継ぎの取りやめ時にペインのサイズが変わると、依頼文を消せず自動の引き継ぎが止まる問題を修正（[#769](https://github.com/vektor-inc/vk-terminals/issues/769)）

- [ 開発環境 ] E2E の終了処理とプロセス回収の判定を分け、高負荷時の終了待ちによる誤検出を修正（[#770](https://github.com/vektor-inc/vk-terminals/issues/770)）

## 1.118.0

- [ 機能追加 ] タスク編集で run-ci の設定と選択中の注意文の表示に対応（[#754](https://github.com/vektor-inc/vk-terminals/issues/754)）

- [ 機能追加 ] サイドバーのカードを上下の矢印で並べ替え、次回起動時も順序を保持する機能を追加（[#750](https://github.com/vektor-inc/vk-terminals/issues/750)）

- [ 機能追加 ] 相談ルームの画面を追加し、スレッドの閲覧・メンション付き投稿・停止・新着表示に対応（[#735](https://github.com/vektor-inc/vk-terminals/issues/735)）

- [ 機能追加 ] 常駐エージェントによる作業ペインの見守りに対応し、作業が止まったときやペインを閉じたときに一度だけ知らせ、見守り先をペインと常駐カードに表示（[#733](https://github.com/vektor-inc/vk-terminals/issues/733)）

- [ 機能追加 ] 常駐エージェント同士が `@名前` のメンションで相談できる相談ルームを追加し、往復の上限の設定と人によるスレッドの停止に対応。アプリが文を届けている間に打った文字は、書く欄に残すように変更（[#734](https://github.com/vektor-inc/vk-terminals/issues/734)）

- [ 機能追加 ] 常駐エージェントが PC 操作を使わずに、ほかのペインの一覧・状態と画面を読み、作業ペインへ指示を送れる入口を追加し、人が入力中・Orchestrator などが送信中のペインへは送らず理由を返すように変更（[#732](https://github.com/vektor-inc/vk-terminals/issues/732)）

- [ 機能追加 ] 常駐エージェントの会話が長くなったら、要点を渡した新しい会話へ自動で切り替える機能を追加し、切り替えるタイミングを設定で選べるように変更（[#731](https://github.com/vektor-inc/vk-terminals/issues/731)）

- [ 機能追加 ] サイドバーに「常駐エージェント」グループを追加し、状態の確認・ペインのエリアいっぱいの表示・停止・再開・編集をカードから操作できるように変更（[#730](https://github.com/vektor-inc/vk-terminals/issues/730)）

- [ 機能追加 ] 常駐エージェントの名前・役割・ペルソナ・知識の定義を追加・編集・複製・削除する画面を追加（[#728](https://github.com/vektor-inc/vk-terminals/issues/728)）

- [ 機能追加 ] 定義した常駐エージェントの専用ペイン起動・停止・会話を保った再開・定義更新・ペイン位置を保った異常復旧・アプリ再起動時の再試行に対応（Windows は常駐機能未対応）（[#729](https://github.com/vektor-inc/vk-terminals/issues/729)）

- [ 開発環境 ] 負荷の高い PC で全件テストを実行すると、常駐エージェントの引き継ぎの組み合わせテストが実行時間の上限を超えて失敗する問題を修正

## 1.117.0

- [ 機能追加 ] アプリ内ブラウザでページ内のキーワード検索と一致箇所の前後移動に対応（[#726](https://github.com/vektor-inc/vk-terminals/issues/726)）

## 1.116.1

- [ 開発環境 ] サイドバー使用量の取得とテスト描画の競合で、閉状態のはみ出しを確認する E2E テストが不安定になる問題を修正（[#720](https://github.com/vektor-inc/vk-terminals/issues/720)）

## 1.116.0

- [ 機能追加 ] Codex の自動タスクから GitHub Actions の失敗ステップ名とログを取得する操作を追加（[#718](https://github.com/vektor-inc/vk-terminals/issues/718)）

- [ 不具合修正 ] Tailscale の公開設定の確認が応答しないと、時間切れやアプリ終了後もコマンドの子プロセスが残る問題を修正（[#721](https://github.com/vektor-inc/vk-terminals/issues/721)）

- [ 不具合修正 ] AI の終了確認を共有し、プロセス一覧の取得回数とコマンド探索による Mac の負荷を軽減（[#723](https://github.com/vektor-inc/vk-terminals/issues/723)）

## 1.115.2

- [ 開発環境 ] 手元の Codex CLI が応答しないと、テスト（npm test）が止まったまま終わらない問題を修正（[#715](https://github.com/vektor-inc/vk-terminals/issues/715)）

## 1.115.1

- [ 開発環境 ] Codex 手順の操作一覧を確かめる補助テストが、vk-agents の手順書の行の移動で失敗しないように変更（[#712](https://github.com/vektor-inc/vk-terminals/issues/712)）

## 1.115.0

- [ 機能追加 ] 再起動 API（`POST /api/restart-agent`）で再開する会話の ID を指定できるようにし、同じ会話をモデルを切り替えて続けられるように変更（[#713](https://github.com/vektor-inc/vk-terminals/issues/713)）

## 1.114.0

- [ 機能追加 ] アプリ内ブラウザで、リンクを右クリックすると「新しいタブで開く」「既定のブラウザで開く」「リンクのアドレスをコピー」を選べるように変更（[#706](https://github.com/vektor-inc/vk-terminals/issues/706)）
- [ 不具合修正 ] スマートフォン版でペインの出力が縦に長く伸び、入力欄やキー操作までたどり着きにくい問題を修正（[#707](https://github.com/vektor-inc/vk-terminals/issues/707)）
- [ 不具合修正 ] アプリ内ブラウザで WordPress の投稿・固定ページの編集画面を開くと、本文の部分が灰色のまま表示されず編集できない問題を修正（[#710](https://github.com/vektor-inc/vk-terminals/issues/710)）
- [ セキュリティ修正 ] Codex に許可した Git の操作の安全対策を強化

## 1.113.9

- [ 不具合修正 ] 設定パネルで API ホストを変えて保存すると、保存に失敗したように読める注意が出て、再起動前に何をすればよいか分からない問題を修正（[#704](https://github.com/vektor-inc/vk-terminals/issues/704)）

## 1.113.8

- [ 不具合修正 ] 入力待ちのペインで、オーケストレーターやスマートフォン版へ渡す画面の入力欄に、打っていない「B」が表示される問題を修正（[#699](https://github.com/vektor-inc/vk-terminals/issues/699)）
- [ 開発環境 ] Codex 手順の操作一覧を確かめる補助テストを、vk-agents の手順書（codex/vk-kore/ の実装・レビュー・マーカーの各手順）の行の移動に追随
- [ 開発環境 ] 全件テストの負荷で、tmux の保持役を止めるテストの後片付けが一時フォルダを消せずに失敗することがある問題を修正

## 1.113.7

- [ 不具合修正 ] 作業が終わったペインが「実行中」と表示され続け、閉じようとすると作業中の警告が出る問題を修正（[#696](https://github.com/vektor-inc/vk-terminals/issues/696)）
- [ 開発環境 ] Codex 手順の操作一覧を確かめる補助テストを、vk-agents の手順書（codex/vk-kore/step-8-review-gate.md・step-8-7-e2e.md）の行の移動に追随

## 1.113.6

- [ 不具合修正 ] tailscale serve で公開していると、設定パネルの初回登録用 URL がスマートフォンで開けないアドレスになる問題を修正し、「モバイルページの公開 URL」の設定を追加（[#673](https://github.com/vektor-inc/vk-terminals/issues/673)）
- [ 不具合修正 ] AI がバックグラウンドの処理を待っているだけのペインに「入力待ち」が表示される問題を修正（[#690](https://github.com/vektor-inc/vk-terminals/issues/690)）
- [ 開発環境 ] Codex 手順の操作一覧を確かめる補助テストが、vk-agents v0.48.25 の手順書の行の移動に追随しておらず失敗する問題を修正

## 1.113.5

- [ 不具合修正 ] 再起動後に、Claude Code を全画面表示で動かしているペインの画面が崩れて見えなくなる問題を修正（[#691](https://github.com/vektor-inc/vk-terminals/issues/691)）

## 1.113.4

- [ 不具合修正 ] 組み込み先のアプリでウィンドウを閉じる操作をキャンセルすると、そのセッション中にアプリ内ブラウザが使えなくなる問題を修正（[#686](https://github.com/vektor-inc/vk-terminals/issues/686)）

## 1.113.3

- [ 仕様変更 ] Electron を 44.3.0 から 44.9.1 にアップデート
- [ 不具合修正 ] シェルの起動に時間がかかる環境で、入れてある Claude Code や GitHub CLI が「見つかりません」と表示される問題を修正し、原因をセットアップ画面に表示（[#674](https://github.com/vektor-inc/vk-terminals/issues/674)）
- [ 開発環境 ] Dependabot が作る依存ライブラリ更新の PR で、単体テストを自動で実行するように変更

## 1.113.2

- [ 不具合修正 ] アプリ内ブラウザで最初に開いたページでも「戻る」ボタンが押せ、押すと空白のページへ移動してしまう問題を修正（[#682](https://github.com/vektor-inc/vk-terminals/issues/682)）
- [ 不具合修正 ] ps の一時的な失敗や子孫プロセスの異常で AI 本体の見張りが止まり、裏のコマンド・サブエージェントの作業中に「実行中」が表示されなくなる問題を修正し、止めたときの理由をログに記録（[#1136](https://github.com/vektor-inc/vk-orchestrator/issues/1136)）
- [ 開発環境 ] 画面の変更に追従しておらず失敗していた E2E テストを、今の画面の動きに合わせて修正（[#682](https://github.com/vektor-inc/vk-terminals/issues/682)）
- [ 開発環境 ] tmux を実際に起動するペイン保持のテストが、出力がそろう前に照合していたため、負荷の高い環境でときどき失敗するのを修正（[#677](https://github.com/vektor-inc/vk-terminals/issues/677)）
- [ 開発環境 ] vk-agents の `/vk-kore` 手順書の変更に合わせて、Codex 操作一覧の出典の行番号を直し、再レビューで使う `git merge-base --is-ancestor` を固定入口が受けない操作として登録

## 1.113.1

- [ 仕様変更 ] アプリ内ブラウザからのダウンロードをフォルダへ保存し、連続保存を確認。保存中と結果を個別に通知し、部分ファイルの削除失敗が複数件なら件数と全件確認を案内。Finder 表示失敗は該当通知から再試行できる。横並びとブラウザを閉じた後も通知層の高さを制限し、古い通知は層内でスクロール。Finder 再試行成功時は完了文へ戻す。結果通知は30件まで保持（[#678](https://github.com/vektor-inc/vk-terminals/issues/678)）

- [ デザイン不具合修正 ] 狭いウィンドウでも空のペイン画面の説明と「新規ペインを追加」ボタンを表示（[#678](https://github.com/vektor-inc/vk-terminals/issues/678)）

## 1.113.0

- [ 機能追加 ] サイドバーに追加リストを表示し、カードから作業フォルダと初期プロンプトを指定した作業ペインを開ける機能を追加（[#675](https://github.com/vektor-inc/vk-terminals/issues/675)）

## 1.112.0

- [ 機能追加 ] スマートフォン版で、自動処理で起動した Codex ペインの会話もチャットの形で表示する機能を追加（手動で起動した Codex ペインは従来どおり端末表示）（[#668](https://github.com/vektor-inc/vk-terminals/issues/668)）
- [ 機能追加 ] スマートフォン版の Claude Code ペインで本文をチャットの形で表示し、入力待ちの質問に選択肢ボタンで答えられる機能を追加（[#667](https://github.com/vektor-inc/vk-terminals/issues/667)）
- [ 不具合修正 ] スマートフォン版の AI ペインで日本語の表示がずれ、履歴や本文が読みにくい問題を修正。古い出力を表示・折り畳みできるように変更（[#666](https://github.com/vektor-inc/vk-terminals/issues/666)）
- [ 開発環境 ] Codex 手順の操作一覧を確かめる補助テストが、vk-agents v0.48.12 の手順書の行の移動に追随しておらず失敗する問題を修正

## 1.111.0

- [ 機能追加 ] サイドバーのタスク一覧を番号・タイトル・リポジトリ名のキーワードで絞り込めるようにし、担当者の選択を一覧の直上へ移動（[#664](https://github.com/vektor-inc/vk-terminals/issues/664)）

## 1.110.1

- [ 仕様変更 ] WSL 3 以降では、GPU 起動モードが自動のとき GPU を使うように変更（WSL 2 以前・WSL の版を確認できない場合は従来どおり GPU を使わない）。設定パネルの「自動」には、今回の起動での結果を表示（[#661](https://github.com/vektor-inc/vk-terminals/issues/661)）
- [ 開発環境 ] Codex 手順の操作一覧を確かめる補助テストが、vk-agents v0.48.10 の手順書の行の移動に追随しておらず失敗する問題を修正

## 1.110.0

- [ 機能追加 ] 自動処理用の Codex を、初期指示と一体で起動して受領まで追跡できる API（`/api/launch-attempts`）を追加。同じ起動試行を送り直しても Codex は 1 つだけ起動（[#657](https://github.com/vektor-inc/vk-terminals/issues/657)）

## 1.109.0

- [ 機能追加 ] Codex の固定入口から、作成済みの issue を親 issue のサブ issue としてリンクできるように（許可された別リポジトリの子にも対応）（[#654](https://github.com/vektor-inc/vk-terminals/issues/654)）
- [ 不具合修正 ] 自動処理用ペインから通常ペインを追加すると、設定した既定エンジンと異なるエンジンが起動する問題を修正（[#653](https://github.com/vektor-inc/vk-terminals/issues/653)）
- [ 不具合修正 ] タスクカードのタイトルを押すと外部ブラウザが直接開き、アプリ内ブラウザを選べない問題を修正（[#651](https://github.com/vektor-inc/vk-terminals/issues/651)）

## 1.108.1

- [ 仕様変更 ] macOS の ⌘ + W でウィンドウを閉じないように変更。アプリ内ブラウザの操作中はタブを 1 つ閉じ、作業ペインの操作中は何もしない（[#649](https://github.com/vektor-inc/vk-terminals/issues/649)）
- [ 不具合修正 ] macOS でウィンドウを閉じると作業ペインが止まり、開き直しても前回のペインへ戻れない問題を修正（閉じてもペインは動き続け、Dock のアイコンで同じペインを表示）（[#649](https://github.com/vektor-inc/vk-terminals/issues/649)）

## 1.108.0

- [ 機能追加 ] アプリ内ブラウザにホームボタンを追加。設定したページを開き、移動先が未設定なら設定欄を案内（[#634](https://github.com/vektor-inc/vk-terminals/issues/634)）
- [ 機能追加 ] アプリ内ブラウザにタブを追加。タブの追加・切り替え・閉じる操作ができ、ページ内の「新しいタブで開く」リンクは新しいタブで開く（最大 10 個。アプリの再起動時はタブを復元しない）（[#644](https://github.com/vektor-inc/vk-terminals/issues/644)）
- [ 仕様変更 ] ペインから「アプリ内で開く」を選んだとき、表示中のページを置き換えず、同じページのタブがあればそのタブへ切り替え、無ければ新しいタブで開くように変更（[#644](https://github.com/vektor-inc/vk-terminals/issues/644)）
- [ 仕様変更 ] アプリ内ブラウザの操作列の ✕ の名前を「閉じる」から「アプリ内ブラウザを閉じる」に変更（タブを閉じる × と区別するため）（[#644](https://github.com/vektor-inc/vk-terminals/issues/644)）
- [ 不具合修正 ] 設定画面を閉じても予約済みの保存を完了し、ヘルプを開く途中の追加編集を保持（[#634](https://github.com/vektor-inc/vk-terminals/issues/634)）
- [ 不具合修正 ] 設定の連続保存や一部失敗後の再保存で、保存ボタンを押したときの値が正しく保存されない問題を修正（[#634](https://github.com/vektor-inc/vk-terminals/issues/634)）
- [ 不具合修正 ] 設定の保存中やヘルプの起動中に追加編集すると、設定画面が閉じて入力が失われる問題を修正（[#634](https://github.com/vektor-inc/vk-terminals/issues/634)）
- [ デザイン不具合修正 ] アプリ内ブラウザの幅が狭いとき、GitHub のプライベートリポジトリのページで出る案内のボタンが右端で切れる問題を修正（[#644](https://github.com/vektor-inc/vk-terminals/issues/644)）
- [ その他 ] アプリ内ブラウザのタブ対応に向けて、ページ表示の内部の作りをタブ単位に分割（表示・動作上の変化なし）（[#643](https://github.com/vektor-inc/vk-terminals/issues/643)）

## 1.107.1

- [ 不具合修正 ] アプリ内ブラウザで GitHub などのコピーボタンを押しても、クリップボードにコピーされない問題を修正（[#641](https://github.com/vektor-inc/vk-terminals/issues/641)）

## 1.107.0

- [ 機能追加 ] Codex の固定入口から、許可された別リポジトリの issue に担当者を追加できるように（[#636](https://github.com/vektor-inc/vk-terminals/issues/636)）
- [ 不具合修正 ] 自動処理の作業ペインで Codex を使っても、サイドバーとスマートフォン版の Codex 使用量に反映されない問題を修正（[#638](https://github.com/vektor-inc/vk-terminals/issues/638)）

## 1.106.0

- [ 機能追加 ] ペインの「このペインを広く表示」、アプリ内ブラウザの開閉と「広く表示」の切り替えにアニメーションを追加（[#629](https://github.com/vektor-inc/vk-terminals/issues/629)）
- [ 不具合修正 ] 入力待ちのペインに入力した後、アプリが画面を描き直さないと、画面に残っている確認画面が外部から見えなくなる問題を修正（[#623](https://github.com/vektor-inc/vk-terminals/issues/623)）
- [ 不具合修正 ] Codex のタスクで作業ペインを開くと、Codex が起動直後にエラーで終了し、ペインがプロンプトのまま止まることがある問題を修正（起動直後に終了したときは 1 回だけ起動し直す）（[#621](https://github.com/vektor-inc/vk-terminals/issues/621)）
- [ 開発環境 ] Codex 手順の操作一覧を確かめる補助テストが、vk-agents の手順書に追加された画像のアップロード操作（asset-upload）を一覧に持たず失敗する問題を修正

## 1.105.0

- [ 機能追加 ] 自動処理で開く Codex の作業ペインで、実行したコマンドとその出力を 1 行に畳んで表示する設定を設定パネルに追加（既定はオン）（[#627](https://github.com/vektor-inc/vk-terminals/issues/627)）

## 1.104.1

- [ 仕様変更 ] タスクカードの「開始」ボタンと歯車ボタンを小さくし、▶ アイコンを塗りの表示に変更（[#626](https://github.com/vektor-inc/vk-terminals/issues/626)）

## 1.104.0

- [ 機能追加 ] サイドバーとスマートフォン版のタスクカードに、承認待ちのタスクをすぐに実行へ進める「開始」ボタンを追加（[#622](https://github.com/vektor-inc/vk-terminals/issues/622)）
- [ 仕様変更 ] タスクカードの「編集」ボタンを歯車アイコンに変更（位置は右端のまま。ツールチップに「編集」と表示）（[#622](https://github.com/vektor-inc/vk-terminals/issues/622)）
- [ 開発環境 ] Codex 手順の操作一覧を確かめる補助テストが、vk-agents v0.48.1 の手順書の行の移動に追随しておらず失敗する問題を修正

## 1.103.0

- [ 機能追加 ] アプリ内ブラウザのアドレス欄から URL 入力と Google 検索でページを開く機能を追加（[#600](https://github.com/vektor-inc/vk-terminals/issues/600)）
- [ 機能追加 ] アプリ内ブラウザの操作列に、ペインを格納してブラウザをメインエリアの全幅で表示する「広く表示」ボタンを追加（[#613](https://github.com/vektor-inc/vk-terminals/issues/613)）
- [ 機能追加 ] サイドバーのタスク一覧の見出し行に、オーケストレーターへ最新のタスクの取り直しを依頼する再取得ボタンを追加（[#617](https://github.com/vektor-inc/vk-terminals/issues/617)）
- [ 仕様変更 ] アプリ内ブラウザの URL 表示ボタンによるコピー操作を廃止（[#600](https://github.com/vektor-inc/vk-terminals/issues/600)）
- [ 仕様変更 ] ウィンドウの幅が狭いときは、アプリ内ブラウザと左サイドバーを同時に開かず、後から開いた方を表示するように変更（[#600](https://github.com/vektor-inc/vk-terminals/issues/600)）
- [ 仕様変更 ] 表示を拡大してウィンドウがさらに狭いときは、アプリ内ブラウザをウィンドウ全体に重ねて表示するように変更（[#600](https://github.com/vektor-inc/vk-terminals/issues/600)）
- [ 仕様変更 ] ペインヘッダーの操作ボタンを、記号の文字からアイコンの表示に変更（[#618](https://github.com/vektor-inc/vk-terminals/issues/618)）
- [ 不具合修正 ] Codex の作業中に、ペインのタイトルや PR ラベルをクリックしても開き先メニューが出ず、ツールチップも表示されず、PR ラベルが点滅する問題を修正（[#614](https://github.com/vektor-inc/vk-terminals/issues/614)）

## 1.102.0

- [ 機能追加 ] 起動時に最初のペインを開く設定を追加（[#605](https://github.com/vektor-inc/vk-terminals/issues/605)）
- [ 仕様変更 ] 前回のペインが復元されない場合、既定では空の画面で起動し、起動時に最初のペインを開かなかった場合は後から作るペインへ initialCommand を送らないように変更（[#605](https://github.com/vektor-inc/vk-terminals/issues/605)）

## 1.101.1

- [ 仕様変更 ] 「ドキュメント」を右側のアプリ内ブラウザで開き、外部ブラウザへの切り替えにも対応（[#609](https://github.com/vektor-inc/vk-terminals/issues/609)）

## 1.101.0

- [ 機能追加 ] 組み込み起動で、コマンドを入力済みのシェルペインだけを開くセットアップ専用オプションを追加（[#607](https://github.com/vektor-inc/vk-terminals/issues/607)）
- [ 不具合修正 ] Codex のペイン内 URL が開き先メニューを通らず、アプリ内ブラウザを選べない問題を修正（[#602](https://github.com/vektor-inc/vk-terminals/issues/602)）
- [ 不具合修正 ] 狭いペインで箇条書きや文章中の URL が改行されると、リンクの前半だけが開かれる問題を修正（[#592](https://github.com/vektor-inc/vk-terminals/issues/592)）
- [ 不具合修正 ] Claude Code が起動した子プロセスの終了後、裏の作業が「実行中」と表示されなくなる問題を修正（[#597](https://github.com/vektor-inc/vk-terminals/issues/597)）

## 1.100.0

- [ 機能追加 ] ペイン内の URL・issue タイトル・PR ボタンから、右側のアプリ内ブラウザか外部ブラウザを選んで開ける機能を追加（[#590](https://github.com/vektor-inc/vk-terminals/issues/590)）
- [ 仕様変更 ] ペイン内の URL・issue タイトル・PR ボタンをクリックしたときの動作を、すぐに開くのではなく開き先の選択メニューを出す形に変更（[#590](https://github.com/vektor-inc/vk-terminals/issues/590)）

## 1.99.0

- [ 機能追加 ] 組み込み起動で tmux の実行ファイルを指定し、既存ペインの確認と保持役失敗時の切り替えを制御し、確認失敗時は新規作成を止めて案内する機能を追加（[#594](https://github.com/vektor-inc/vk-terminals/issues/594)）
- [ 仕様変更 ] トーストと空画面の日本語が語の途中で改行されないようにし、空画面の説明文の文字色を読みやすい明るさに変更（[#594](https://github.com/vektor-inc/vk-terminals/issues/594)）

## 1.98.0

- [ 機能追加 ] 起動オプション `--pane-holder=tmux` を付けたときだけ、ペインのシェルを専用の tmux の下で動かす機能を追加（tmux が無い、または 3.0 未満の場合は従来どおり動作）（[#585](https://github.com/vektor-inc/vk-terminals/issues/585)）
- [ 機能追加 ] 起動オプション `--pane-holder=tmux` を付けたとき、アプリを終了してもペインを動かし続け、次の起動で同じ順番・名前・番号のペインへ戻れる機能を追加（[#586](https://github.com/vektor-inc/vk-terminals/issues/586)）
- [ 機能追加 ] 起動オプション `--pane-holder=tmux` を付けたとき、アプリを起動し直したあとも作業ペインの Claude Code のサブエージェントの開始・終了の通知を受け付け、裏の作業の「実行中」表示を引き継ぐ機能を追加（[#587](https://github.com/vektor-inc/vk-terminals/issues/587)）
- [ 仕様変更 ] デスクトップ版のタスク一覧カードのタイトルの太さを、標準から少し太い 500 に変更

## 1.97.0

- [ 機能追加 ] ペインを一時的に広く表示し、格納したペインだけを戻す切替ボタンを追加（[#577](https://github.com/vektor-inc/vk-terminals/issues/577)）
- [ 仕様変更 ] タイトルバーのメニュー・設定ボタンを、OS やフォントに左右されない Lucide アイコンへ変更（[#582](https://github.com/vektor-inc/vk-terminals/issues/582)）
- [ 仕様変更 ] デスクトップ版のタスク一覧カードのタイトルを、文字サイズ 11px・太さ標準・行間 1.5 に変更（[#580](https://github.com/vektor-inc/vk-terminals/issues/580)）

## 1.96.1

- [ 不具合修正 ] Codex の固定入口で、`#` や `[ ]` を含むコミットメッセージが終了コード 78 で止まる不具合を、`git commit --message-file` の追加と 78 の案内の具体化で解消（[#578](https://github.com/vektor-inc/vk-terminals/issues/578)）

## 1.96.0

- [ 機能追加 ] Codex の固定入口から、許可された別リポジトリの issue に既存ラベルを追加できるように（[#575](https://github.com/vektor-inc/vk-terminals/issues/575)）

## 1.95.2

- [ 不具合修正 ] Node.js 未導入の Mac で、組み込みアプリ版の作業ペインに Claude Code のフックを設定できない不具合を修正（[#573](https://github.com/vektor-inc/vk-terminals/issues/573)）

## 1.95.1

- [ セキュリティ修正 ] アクセストークンを含む設定ファイルのアクセス権限とエラー表示を適正化（[#569](https://github.com/vektor-inc/vk-terminals/issues/569)）
- [ セキュリティ修正 ] 作業ペインの Claude Code が設定ファイル全体や GitHub トークンを表示する操作を実行前に止めるように変更（[#568](https://github.com/vektor-inc/vk-terminals/issues/568)）
- [ 開発環境 ] Codex 手順の操作一覧を確かめる補助テストが、vk-agents v0.45.3 の手順書の行の移動に追随しておらず失敗する問題を修正

## 1.95.0

- [ 機能追加 ] 制限付き Codex の固定入口から、空の入力欄を確認して別ペインへ依頼する操作を追加（[#510](https://github.com/vektor-inc/vk-terminals/issues/510)）
- [ 不具合修正 ] PowerShell のペインで Claude Code の起動に失敗することがある問題を修正

## 1.94.0

- [ 不具合修正 ] Claude Code の裏でコマンドやサブエージェントが動いていても「実行中」が消える不具合を修正（[#561](https://github.com/vektor-inc/vk-terminals/issues/561)）
- [ セキュリティ修正 ] ペインへドロップしたファイルのパスを、シェルの種類に合わせて入力するように変更（[#564](https://github.com/vektor-inc/vk-terminals/issues/564)）
- [ セキュリティ修正 ] `POST /api/restart-agent` の `cwd` を、シェルの種類に合わせて移動するように変更

## 1.93.0

- [ 機能追加 ] Codex の固定入口で保護されたスキル配布先の安全な同期と、利用可否を確認する API に対応（[#557](https://github.com/vektor-inc/vk-terminals/issues/557)）
- [ 不具合修正 ] 起動直後、更新の確認が終わるまで HTTP API に接続できなかった不具合を修正（[#546](https://github.com/vektor-inc/vk-terminals/issues/546)）
- [ 不具合修正 ] Codex の操作案内に issue 検索とリポジトリ確認がなく、重複確認で停止する不具合を修正（[#556](https://github.com/vektor-inc/vk-terminals/issues/556)）
- [ 不具合修正 ] Mac で Finder や Dock から起動したとき、ペインの日本語をコピーしても貼り付けられない不具合を修正（[#559](https://github.com/vektor-inc/vk-terminals/issues/559)）

## 1.92.0

- [ 機能追加 ] タスク欄のサブ issue を親の直下にインデント表示し、子自身の状態を確認できるように（[#549](https://github.com/vektor-inc/vk-terminals/issues/549)）
- [ 不具合修正 ] 詳細URL が狭いペインで改行されるとリンクの前半だけが開かれる不具合を修正（[#550](https://github.com/vektor-inc/vk-terminals/issues/550)）
- [ デザイン不具合修正 ] タスク欄の子カードにだけ左の線が付き、目立つ印のように見える問題を修正（[#553](https://github.com/vektor-inc/vk-terminals/issues/553)）

## 1.91.0

- [ 機能追加 ] Codex の固定入口で未コミット変更を保持した作業ブランチへの復帰と、メンバー終了時の自動復帰・前後の状態確認に対応（[#544](https://github.com/vektor-inc/vk-terminals/issues/544)）
- [ 開発環境 ] Codex 手順の操作一覧を確かめる補助テストが、vk-agents の手順書の変更（行の移動と作業ブランチ復帰操作の採用）に追随しておらず失敗する問題を修正

## 1.90.0

- [ 機能追加 ] 組み込みアプリからドキュメントと AI ガイドを開く「使い方・ヘルプ」を追加（[#542](https://github.com/vektor-inc/vk-terminals/issues/542)）
- [ 不具合修正 ] Codex の Folder access 画面でフォーカス通知後に画面が更新されず、自動確定が止まる不具合を修正（[#540](https://github.com/vektor-inc/vk-terminals/issues/540)）
- [ 開発環境 ] bash の既存 PROMPT_COMMAND 完了待ちを確かめる自動テストが、負荷の高い環境で固定待ち時間のずれにより不安定になるのを防止（[#516](https://github.com/vektor-inc/vk-terminals/issues/516)）

## 1.89.0

- [ 機能追加 ] `POST /api/set-title` の `paneNote` で、ペインのラベルに「見守り中」「完了」を表示できるように（ペイン本体・格納カード・スマートフォン版）（[#536](https://github.com/vektor-inc/vk-terminals/issues/536)）
- [ 機能追加 ] タスク一覧の表示データでカードごとに状態バッジの文言を指定できる `statusLabel` に対応（[#536](https://github.com/vektor-inc/vk-terminals/issues/536)）

## 1.88.1

- [ 開発環境 ] Codex 版の issue 対応手順が使う Git / GitHub 操作と、固定入口の許可操作の食い違いを検出する自動テストを追加（[#523](https://github.com/vektor-inc/vk-terminals/issues/523)）

## 1.88.0

- [ 機能追加 ] 自動処理用 Codex の固定入口で、issue 本文の更新（`--body-file`）・close・ラベルの削除ができるように（[#522](https://github.com/vektor-inc/vk-terminals/issues/522)）
- [ 機能追加 ] 自動処理用 Codex の固定入口で、分析とレビューのために PR の差分取得・マージベースの取得・issue 添付画像の保存ができるように（[#521](https://github.com/vektor-inc/vk-terminals/issues/521)）
- [ 機能追加 ] 自動処理用 Codex の固定入口で、起票前の確認用に issue 一覧の検索とリポジトリの公開範囲・デフォルトブランチの確認ができるように（[#520](https://github.com/vektor-inc/vk-terminals/issues/520)）
- [ 機能追加 ] 設定パネルの説明タブに置ける、指定したフォルダを Finder で開くボタンを追加（[#525](https://github.com/vektor-inc/vk-terminals/issues/525)）

## 1.87.0

- [ 機能追加 ] 設定画面で、必須なのに未入力の項目を赤枠で示し、条件によって必須になる項目（requiredWhen）にも対応（[#524](https://github.com/vektor-inc/vk-terminals/issues/524)）
- [ 機能追加 ] 自動処理用 Codex の固定入口で、issue・PR へのコメントと issue 作成の本文を、専用入出力フォルダ内のファイルから渡せるように（[#519](https://github.com/vektor-inc/vk-terminals/issues/519)）
- [ 機能追加 ] タスク一覧の表示データでカードごとに状態バッジの色を指定できる `statusTone` に対応（[#526](https://github.com/vektor-inc/vk-terminals/issues/526)）
- [ 不具合修正 ] 自動処理で Codex を起動したとき、「Folder access」画面（Open restricted / Quit の選択）に説明文が増えた新しい表示だと、自動で Enter が送られず止まる不具合を修正（[#517](https://github.com/vektor-inc/vk-terminals/issues/517)）
- [ 不具合修正 ] 画面出力を伴わない入力（端末の問い合わせへの自動応答など）の後、自動処理から送る条件付き Enter が受け付けられなくなり、作業が止まる不具合を修正（[#517](https://github.com/vektor-inc/vk-terminals/issues/517)）

## 1.86.0

- [ 機能追加 ] 新しいペインを開くフォルダやメニュー項目など一部の設定を、保存後にアプリを再起動せず反映し、反映したことと設定ファイルを読み込めなかったことを画面に表示（[#514](https://github.com/vektor-inc/vk-terminals/issues/514)）

## 1.85.0

- [ 機能追加 ] 設定の反映にアプリの再起動が必要なときの案内と、作業中のペインが閉じることを確認してから再起動するボタンを追加（[#512](https://github.com/vektor-inc/vk-terminals/issues/512)）
- [ 仕様変更 ] 作業ペイン下部の「返信文をコピー」ボタンを廃止（[#509](https://github.com/vektor-inc/vk-terminals/issues/509)）
- [ 不具合修正 ] 設定パネルで説明の直後に入力欄グループが続くと、両者の間に余白がなく接して表示される不具合を修正（[#507](https://github.com/vektor-inc/vk-terminals/issues/507)）

## 1.84.2

- [ 不具合修正 ] 回答用テンプレートに空行で区切った質問が複数あると、「返信文をコピー」で 1 問目までしかコピーされない不具合を修正（[#503](https://github.com/vektor-inc/vk-terminals/issues/503)）
- [ 不具合修正 ] コンボボックスの候補で表示名と保存値が異なる場合、保存後の入力欄に保存値が表示される不具合を修正（[#504](https://github.com/vektor-inc/vk-terminals/issues/504)）

## 1.84.1

- [ 不具合修正 ] 担当者フィルタが未設定だとタスクが取り込まれないのに、セットアップ状況パネルと設定パネルでそれが分からない不具合を修正（[#501](https://github.com/vektor-inc/vk-terminals/issues/501)）
- [ 不具合修正 ] Claude Code を公式インストーラーで導入した Mac で、シェル設定に `~/.local/bin` が無いと VK Orchestrator のセットアップで Claude Code が見つからず先へ進めない不具合を修正（[#498](https://github.com/vektor-inc/vk-terminals/issues/498)）
- [ 不具合修正 ] 環境変数 `SHELL` が渡らない状態で zsh の無い Linux（WSLg の Ubuntu など）から起動すると、ペインを開けない不具合を修正（[#464](https://github.com/vektor-inc/vk-terminals/issues/464)）

## 1.84.0

- [ 機能追加 ] ターミナルに表示された「ユーザー返信用」の文章をボタンでコピーできる機能を追加（[#494](https://github.com/vektor-inc/vk-terminals/issues/494)）
- [ 機能追加 ] 新規ペインとエージェント再起動で、VK Orchestrator 作業ペイン用の Claude Code 設定プリセットを指定可能に（[#495](https://github.com/vektor-inc/vk-terminals/issues/495)）

## 1.83.0

- [ 機能追加 ] 自動処理用 Codex の固定入口で、レビュー完了・CI 通過・マージ可能状態と head を読み戻してから PR を squash でマージする `gh pr merge` に対応（[#490](https://github.com/vektor-inc/vk-terminals/issues/490)）
- [ 不具合修正 ] VK Orchestrator 管理ペインで AI の説明文を入力待ちと誤判定し、実行中でも入力待ち表示や通知が出る不具合を修正（[#489](https://github.com/vektor-inc/vk-terminals/issues/489)）

## 1.82.1

- [ 仕様変更 ] Codex のタスク専用 worktree を編集可能な `.codex/worktrees/` に作成し、引き受け時は移行用の旧 `.claude/worktrees/` も受け付けるように（[#488](https://github.com/vektor-inc/vk-terminals/issues/488)）

## 1.82.0

- [ 機能追加 ] 設定ディスクリプタで、設定画面の見出し横に表示するバージョン表記を指定できるように（[#486](https://github.com/vektor-inc/vk-terminals/issues/486)）

## 1.81.0

- [ 機能追加 ] 自動処理用 Codex の固定入口で、起動前に作成済みのタスク専用 worktree を引き受けて作業ブランチへ切り替える `prepare adopt-worktree` に対応し、作成済み worktree でも Codex が Git 操作を求めて止まらないように（[#484](https://github.com/vektor-inc/vk-terminals/issues/484)）

## 1.80.1

- [ 不具合修正 ] mise で入れた node が見つからず自動処理用 Codex を起動できない不具合を修正し、見つからないときのエラー文に実行ファイル名と探した場所を表示（[#482](https://github.com/vektor-inc/vk-terminals/issues/482)）

## 1.80.0

- [ 機能追加 ] 自動処理用 Codex の固定入口で、GitHub のデフォルトブランチだけを取得する `git fetch` と、取得したデフォルトブランチを作業ブランチへ merge commit で取り込む `git merge`（どちらも引数なし）に対応し、競合時は Codex が解消して既存の `git add` / `git commit` で完成できるように（[#479](https://github.com/vektor-inc/vk-terminals/issues/479)）
- [ 機能追加 ] 自動処理用 Codex の固定入口で、レビュー合格ラベル（`agent-review-passed`）の存在確認・作成・PR への付与・付与後の再確認に対応し、レビュー完了後に人のラベル操作待ちで止まらないように（[#471](https://github.com/vektor-inc/vk-terminals/issues/471)）
- [ 機能追加 ] 自動処理用 Codex の固定入口で、空白・改行を含む PR のタイトル・本文をファイルで受け取って PR を作成できるようにし、作成済み PR のタイトル・本文の更新（`gh pr edit`）に対応（[#477](https://github.com/vektor-inc/vk-terminals/issues/477)）
- [ 機能追加 ] 自動処理用 Codex の固定入口で、許可済み owner 内の別リポジトリを明示した GitHub 操作に対応（[#467](https://github.com/vektor-inc/vk-terminals/issues/467)）
- [ 機能追加 ] 画面と AI の起動世代が確認時から変わっていない場合だけ Enter を送る条件付き入力に対応（[#469](https://github.com/vektor-inc/vk-terminals/issues/469)）
- [ 機能追加 ] 自動処理用 Codex の固定入口で、作成済み issue への担当者・既存ラベルの追加（`gh issue edit`）に対応（[#472](https://github.com/vektor-inc/vk-terminals/issues/472)）
- [ 機能追加 ] VK Orchestrator のタスク編集画面で、そのタスクを Claude Code と Codex のどちらで処理するか選べるようにする対応を追加（[#473](https://github.com/vektor-inc/vk-terminals/issues/473)）
- [ 開発環境 ] `restart-agent` の静的テストが、`main.js` のコメント中の「await」という語を処理の待機と誤判定して失敗していたため、コメントの文言を変更

## 1.79.2

- [ 不具合修正 ] 会話記録による指示の到達確認で、キー（`session-rotation-run-id=` / `vk-delivery-token=`）がない識別子や後ろに別の文字が付いた壊れた値を到達済みと誤判定する不具合を修正し、作業中に届いた入力も到達済みとして判定（完了通知は除外）（[#465](https://github.com/vektor-inc/vk-terminals/issues/465)）

## 1.79.1

- [ 仕様変更 ] 各ペインのヘッダーに表示しているペインの番号の表記を「ペインid : 6」から「ペイン 6」に変更（[#462](https://github.com/vektor-inc/vk-terminals/issues/462)）

## 1.79.0

- [ 機能追加 ] 各ペインのヘッダーのステータスバッジの左に、ペインの番号を「ペインid : 6」のように表示するように（[#460](https://github.com/vektor-inc/vk-terminals/issues/460)）

## 1.78.0

- [ 機能追加 ] VK Orchestrator のアプリで、セットアップが済んでいないときに、足りないものの一覧と「セットアップを始める」ボタンを画面に出し、サイドバーにも停止の理由を表示するように（[#456](https://github.com/vektor-inc/vk-terminals/issues/456)）
- [ 不具合修正 ] Finder やドックから開くと、ターミナルでは使える claude / gh / codex が見つからず、ペインで起動できなかった不具合を修正（[#454](https://github.com/vektor-inc/vk-terminals/issues/454)）

## 1.77.0

- [ 機能追加 ] 同じアプリや、以前の方法で開いた VK Orchestrator がすでに動いているときに開こうとすると、黙って失敗せず「すでに起動しています。終了してから開いてください。」と案内するように（`electron .` での起動は従来どおり案内しない）（[#455](https://github.com/vektor-inc/vk-terminals/issues/455)）
- [ 機能追加 ] VK Orchestrator のアプリに部品として組み込めるよう、表示名・資源の置き場所・更新方針・設定ファイルの場所を渡して起動できる組み込み用の入口 `embedded.js` を追加。アプリにまとめられて動くときは git による自己更新を行わず、同梱の `config.json` も読み込まない（[#455](https://github.com/vektor-inc/vk-terminals/issues/455)）

## 1.76.1

- [ 不具合修正 ] 自動処理用 Codex の起動完了表示から3秒を超えて `Folder access`（`Open restricted`）の確認画面が出ると、自動で確定されず利用者が Enter を押すまで作業が始まらなかった不具合を修正（信頼を与える画面への自動応答の条件は変更なし）（[#448](https://github.com/vektor-inc/vk-terminals/issues/448)）

## 1.76.0

- [ 機能追加 ] 自動処理用 Codex の起動前に GitHub への到達とログイン状態を確認し、接続できないまま作業ペインが開くことを防ぐ機能を追加（[#450](https://github.com/vektor-inc/vk-terminals/issues/450)）
- [ 仕様変更 ] 自動処理用 Codex の GitHub アプリ連携を無効化し、GitHub 操作は固定入口だけを通るように（[#449](https://github.com/vektor-inc/vk-terminals/issues/449)）
- [ 不具合修正 ] 自動処理用 Codex が固定入口をサンドボックスの中から呼び、GitHub 操作に失敗する問題を、サンドボックスの外で呼ぶ案内と、誤った呼び方の検出で修正（[#449](https://github.com/vektor-inc/vk-terminals/issues/449)）

## 1.75.0

- [ 機能追加 ] 自動処理用 Codex を起動する前に、実際に書き込める範囲（作業フォルダ・`/tmp`・`TMPDIR`・引き継ぎ先・固定入口が書き込むリポジトリと Git 管理領域・メンバーの入出力フォルダ）を、ペインを作らず AI も止めずに確認できる `POST /api/codex-policy-context` を追加（旧版では `404` になり、何も起動しない）（[#446](https://github.com/vektor-inc/vk-terminals/issues/446)）
- [ 不具合修正 ] 「承認待ち」などをタスクの状態名として書いた文言（「承認待ち」から「実行待ち」に変える説明など）にも入力待ちが点灯していた不具合を修正（[#444](https://github.com/vektor-inc/vk-terminals/issues/444)）

## 1.74.0

- [ 機能追加 ] 自動処理用 Codex の固定入口に `git push <ブランチ名>` と作業フォルダ（worktree）の準備 `prepare worktree <base> <issue番号> <ブランチ> <worktree名>` を追加し、push と準備で承認待ちにならないように（push 先は拘束した GitHub リポジトリに固定し、新規作成と早送りだけを許可。強制上書き・削除・タグ・任意の refspec・main / 既定ブランチへの push は拒否）（[#440](https://github.com/vektor-inc/vk-terminals/issues/440)）
- [ 機能追加 ] 自動処理用 Codex の固定入口に、メンバー（子の Codex）の起動 `member start` と状態確認 `member status` を追加し、親と同じ範囲の sandbox の中でメンバーを動かせるように（Codex のみ対応。囲いを外す指定・`--repo`・パス指定は拒否し、子では `member` を使えない）（[#441](https://github.com/vektor-inc/vk-terminals/issues/441)）

## 1.73.0

- [ 機能追加 ] 自動処理用 Codex の固定入口に `gh issue create` を追加し、作業中に見つけた別対応を対象リポジトリの issue として起票できるように（`--title` / `--body` 必須、`--assignee` / `--label` は複数指定可。`--repo`・`--body-file`・`--web` などは拒否）（[#431](https://github.com/vektor-inc/vk-terminals/issues/431)）
- [ 不具合修正 ] 自動処理用 Codex の固定入口が、拘束したリポジトリの worktree での `git add` / `git commit` / `gh pr create` を拒否していた不具合を修正。あわせて、既定ブランチ（main / master など）と detached HEAD への `git commit` を拒否（[#433](https://github.com/vektor-inc/vk-terminals/issues/433)）

## 1.72.0

- [ 機能追加 ] VK Terminals が無加工で起動した現在世代のメイン AI コマンドについて、restart 開始時の旧 launch 無効化、既存 prompt 処理後の取得開始、baseline ancestor を含む世代・launch token・前景グループ・process identity の照合状態を `GET /api/states` から取得可能に（[#434](https://github.com/vektor-inc/vk-terminals/issues/434)）
- [ 不具合修正 ] bash の既存 `PROMPT_COMMAND` を末尾構文に左右されず保持・復元し、`SHELL` 未設定時の restart でもペイン作成時に解決した shell で前景プロセスを監視するよう修正（[#434](https://github.com/vektor-inc/vk-terminals/issues/434)）
- [ 不具合修正 ] タスク用ポリシーで Codex を起動すると「Open restricted」画面で停止し、自動処理が始まらない不具合を修正（[#430](https://github.com/vektor-inc/vk-terminals/issues/430)）

## 1.71.0

- [ 機能追加 ] 自動処理用 Codex にタスク単位のポリシー（`codexPolicy`）を指定可能に。個人の Codex 設定を継承せず、検証付きの固定入口を通したタスクのリポジトリへの Git / GitHub 操作と会話整理先だけを承認なしで使える（[#428](https://github.com/vektor-inc/vk-terminals/issues/428)）
- [ 不具合修正 ] タスク用ポリシーの固定入口で、部分クローンの不足オブジェクトを参照しても通信や外部コマンドの起動が起きないよう、Git の自動取得を無効化し、部分クローンと非対応の Git バージョンを拒否（[#428](https://github.com/vektor-inc/vk-terminals/issues/428)）

## 1.70.0

- [ 機能追加 ] Codex の承認方針とサンドボックスを `POST /api/new-pane` と `POST /api/restart-agent` から安全な許可値で指定可能に（[#426](https://github.com/vektor-inc/vk-terminals/issues/426)）

## 1.69.2

- [ 不具合修正 ] 外部へ渡す各ペインの画面の文字（`lastLines`）に、色指定の断片が残ったりステータス行が何行も積み重なったりして、オーケストレーターが指示文を送信できたか判定できず、タスクが止まる不具合を修正（[#413](https://github.com/vektor-inc/vk-terminals/issues/413)）

## 1.69.1

- [ 不具合修正 ] Codex ペインの起動時に共有 daemon の設定と衝突し、選択画面で停止する不具合を修正（[#423](https://github.com/vektor-inc/vk-terminals/issues/423)）

## 1.69.0

- [ 機能追加 ] 設定ディスクリプタの項目に `section`（`{ label, description }`）を付けると、設定画面の 1 つのグループの中を小見出し付きの区分に分けて表示できるように追加（[#421](https://github.com/vektor-inc/vk-terminals/issues/421)）

## 1.68.0

- [ 機能追加 ] 起動時の最初のペインで使う AI エンジンを設定（`initialEngine`）で Claude Code か Codex から選べるように追加。Codex を選んだ場合は起動モデルも設定（`initialCodexModel`）で指定でき、そのペインから追加・分割したペインも Codex を引き継ぐ。未設定なら従来どおり Claude Code を起動（[#419](https://github.com/vektor-inc/vk-terminals/issues/419)）
- [ 不具合修正 ] Volta で導入した `codex` などのコマンドが、ペインのシェルの PATH に載らず `command not found` で起動できないことがある不具合を修正（[#419](https://github.com/vektor-inc/vk-terminals/issues/419)）

## 1.67.0

- [ 機能追加 ] 指示文がペインの Claude Code に届いたかを、会話記録から確認できる HTTP API（`GET /api/transcript-evidence`）を追加。あわせて `GET /api/states` の各ペインにエンジン名（`engine`）を追加（[#417](https://github.com/vektor-inc/vk-terminals/issues/417)）

## 1.66.3

- [ 不具合修正 ] サイドバー・モバイルのタスクカードの「PR」リンクが、PR の状態（マージ待ち・マージ済み）に関わらず常に水色で表示され、ペインの PR ボタンと色が食い違う不具合を修正（[#415](https://github.com/vektor-inc/vk-terminals/issues/415)）
- [ 開発環境 ] e2e の `escape-modal-layer-regression.smoke.spec.js` で、複数行に折り返した説明文をドラッグ選択する座標が行と行の隙間に落ち、毎回失敗していたのを修正（[#412](https://github.com/vektor-inc/vk-terminals/issues/412)）

## 1.66.2

- [ 不具合修正 ] ペインを開いたままアプリを終了すると、まれに「Electron が予期しない理由で終了しました」というクラッシュダイアログが表示される不具合を修正。終了時は各ペインのプロセスが完全に終わるのを待ってから終了処理を続けるよう変更（[#409](https://github.com/vektor-inc/vk-terminals/issues/409)）

## 1.66.1

- [ 不具合修正 ] ペイン内のターミナル出力で、日本語主体の長い行が折り返し直前まで全角文字で埋まると右端の文字が見切れて読めなくなる不具合を修正（[#408](https://github.com/vektor-inc/vk-terminals/issues/408)）

## 1.66.0

- [ 機能追加 ] タスクの編集画面で、UX・セキュリティー・e2e のレビューをタスクごとに「自動／スキップする」から選べるようにする対応を追加（実際に選択肢が表示されるのは VK Orchestrator 側の対応が入ってから）（[#404](https://github.com/vektor-inc/vk-terminals/issues/404)）
- [ 不具合修正 ] タスク保存後、VK Orchestrator 側の反映に時間がかかると誤ってエラーになり、再保存で同じ変更が二重送信される不具合を修正。反映待ちの間は保存中のタスクのパネルを閉じて他のタスクを操作でき、数分（既定5分）経っても反映されない場合だけエラーにするよう変更（[#406](https://github.com/vektor-inc/vk-terminals/issues/406)）

## 1.65.0

- [ 機能追加 ] タスクの編集画面で、そのタスクの仕様検討で使う AI モデルの重さ（高／中／低）を選べるようにする対応を追加（実際に選択肢が表示されるのは VK Orchestrator 側の対応が入ってから）（[#401](https://github.com/vektor-inc/vk-terminals/issues/401)）
- [ 機能追加 ] ペインが入力待ち・マージ待ちになった瞬間に、登録済みのスマートフォンへ Web Push（ブラウザが標準で持つ、ページを閉じていても通知を受け取れる仕組み）で通知を送れるように追加。モバイルページの「🔔 通知」カードから登録・停止が可能（[#396](https://github.com/vektor-inc/vk-terminals/issues/396)）
- [ 不具合修正 ] サイドバーの使用状況カードで、リセット予定時刻を過ぎても古い使用率と「まもなくリセット」が表示され続ける不具合を修正。リセット時刻を過ぎたら定期取得を待たず取り直すよう変更し、Codex で再取得しても確認できない区分は「未確認」表示にする（[#399](https://github.com/vektor-inc/vk-terminals/issues/399)）

## 1.64.0

- [ 仕様変更 ] 動作環境を Node.js 22.12.0 以上・macOS 13 (Ventura) 以上・Windows 64bit 版のみに変更（[#397](https://github.com/vektor-inc/vk-terminals/issues/397)）
- [ セキュリティ修正 ] Electron を 28.3.3 から 44.3.0 にアップデート（[#397](https://github.com/vektor-inc/vk-terminals/issues/397)）

## 1.63.1

- [ 不具合修正 ] Codex のペインから「ペインを追加」または分割操作をすると、新しいペインが Claude Code で起動してしまう不具合を修正。操作元または現在選択中のペインの AI エンジンを新しいペインへ引き継ぐよう変更（[#394](https://github.com/vektor-inc/vk-terminals/issues/394)）

## 1.63.0

- [ 機能追加 ] ペインを閉じずに AI の停止完了を確認して起動し直せる HTTP API を追加（実際に使われるのは VK Orchestrator 側の対応が入ってから）（[#392](https://github.com/vektor-inc/vk-terminals/issues/392)）

## 1.62.1

- [ デザイン不具合修正 ] タスク編集パネルの項目名の欄の幅が足りず「/code-review」が2行に折り返して読み取りづらくなる不具合を修正（[#391](https://github.com/vektor-inc/vk-terminals/issues/391)）

## 1.62.0

- [ 機能追加 ] タスク編集パネルのプルダウンを、宣言側が項目ごとに指定した見出し（`section`）でグループ化して描画できるよう対応を追加（実際に見出しが表示されるのは VK Orchestrator 側の宣言が対応してから）（[#389](https://github.com/vektor-inc/vk-terminals/issues/389)）

## 1.61.0

- [ 機能追加 ] タスクの編集画面で、そのタスクの CodeRabbit レビュー・コードレビューを実施するかスキップするかを選べるようにする対応を追加（実際に選択肢が表示されるのは VK Orchestrator 側の対応が入ってから）（[#387](https://github.com/vektor-inc/vk-terminals/issues/387)）

## 1.60.3

- [ 仕様変更 ] ペイン内 URL リンクの既定の開き方を修飾キー無しの単クリックへ変更（`terminalLinkClickMode` 設定で従来の ⌘/Ctrl+クリック必須の挙動にも戻せる）（[#385](https://github.com/vektor-inc/vk-terminals/issues/385)）

## 1.60.2

- [ 仕様変更 ] 設定パネルの各入力欄にある説明文を初期状態では隠し、ラベル横の `?` ボタンで開閉できるよう変更（[#383](https://github.com/vektor-inc/vk-terminals/issues/383)）

## 1.60.1

- [ 開発環境 ] e2e の `external-url-toast.smoke.spec.js` が PR バッジを `title` の完全一致で探しており、#364 の書式変更に追随できず失敗していたのを修正（[#379](https://github.com/vektor-inc/vk-terminals/issues/379)）

## 1.60.0

- [ 機能追加 ] 設定画面の説明ブロックに、今の入力値・保存済みの値を示す読み取り専用の表（`table`）と、複数の設定欄をまとめて切り替える一括切り替えボタン（`applyButton`）を追加（[#380](https://github.com/vektor-inc/vk-terminals/issues/380)）

## 1.59.1

- [ 開発環境 ] e2e の `stash-header` / `pr-badge-waiting-merge` / `new-pane-startup` spec で、同じ起動設定のテストが個別に Electron を起動していたのを1回の起動へ共有するよう変更し、全件実行時の Electron 起動回数を削減（[#377](https://github.com/vektor-inc/vk-terminals/issues/377)）

## 1.59.0

- [ 機能追加 ] VK Orchestrator の設定画面で条件に応じた項目の無効化と自由入力可能な候補選択欄を描画し、Codex のモデルを指定して新規ペインを起動できる機能を追加（[#374](https://github.com/vektor-inc/vk-terminals/issues/374)）
- [ 仕様変更 ] 1.58.0 で `engine` が `"codex"` のとき無視していた `POST /api/new-pane` の `model` を `codex --model` として渡すよう変更（不正な値はどちらのエンジンでも 400）（[#374](https://github.com/vektor-inc/vk-terminals/issues/374)）
- [ セキュリティ修正 ] ペイン起動時の確認プロンプトへの自動応答を意図した画面に限定（[#373](https://github.com/vektor-inc/vk-terminals/issues/373)）

## 1.58.0

- [ 機能追加 ] `POST /api/new-pane` に `engine`（`"claude"` / `"codex"`）パラメータを追加し、新規ペインで Codex を起動できるよう変更。`engine` が `"codex"` のときは `model` 指定を無視（警告ログを出力）し、未指定時は従来どおり claude を起動（[#367](https://github.com/vektor-inc/vk-terminals/issues/367)）
- [ 不具合修正 ] 罫線テーブル以外の通常のペイン出力で、URL がペイン幅ちょうどの位置で実改行により2行に割れると、1行目の断片だけがリンク化されクリックすると 404 になる不具合を修正。1行目がペイン幅いっぱいに埋まっている場合は次行の折り返し判定に関わらず連結するが、境界より前でホスト名を書き終えていない場合はホストのすり替わりを防ぐため断片も含め一切リンク化しないよう変更。なお URL がペイン最終列ちょうどで終わり次行が URL 構成文字で始まる場合に、無関係な次行の内容まで連結されうるのは意図して受け入れた副作用（[#368](https://github.com/vektor-inc/vk-terminals/issues/368)）
- [ 不具合修正 ] ペイン起動時の確認プロンプトへの自動応答が、意図した場面以外でも動きうる不具合を修正（[#371](https://github.com/vektor-inc/vk-terminals/issues/371)）

## 1.57.2

- [ 不具合修正 ] 罫線テーブルのセル内で URL がセル幅を超えて折り返されると、途中で切り詰められた断片だけがリンク化され、クリックすると 404 になる不具合を修正。あわせて、セル右端の URL の直後が縦線、または句読点（`.` `,` 等）だけを挟んだ縦線である場合は、切り詰めの有無に関わらずリンク化の対象外に変更（`(URL)` のように閉じ括弧で終わる場合は従来どおりリンク化）（[#361](https://github.com/vektor-inc/vk-terminals/issues/361)）
- [ 開発環境 ] devicePixelRatio が 1 以外の開発機だと Chromium の描画丸めで outline・border・要素サイズを固定値の完全一致で比較する e2e が 5 spec 同時に失敗する不具合を修正し、丸めを許容しつつ比較する共通ヘルパー `tests/e2e/helpers/focus-ring.js` を新設して対象 6 spec の比較方法を統一（[#357](https://github.com/vektor-inc/vk-terminals/issues/357)）

## 1.57.1

- [ 仕様変更 ] ペイン右上の PR ボタンからマージ待ちかどうかを読み取れず、サイドバーの「マージ待ち」表示と食い違っていたため、「PR が出ただけ（灰）／マージ待ち（青）／マージ済み（紫）」の3状態表示へ変更。これまで緑だった「PR が出ただけ」は灰色へ変更（[#363](https://github.com/vektor-inc/vk-terminals/issues/363)）
- [ デザイン不具合修正 ] サイドバーの格納カード内でマージ済みの PR ボタンが背景に沈み、文字を読み取りにくかったため、文字色・枠線を明るい色へ変更
- [ デザイン不具合修正 ] モバイル表示の PR ボタンの枠線が薄く、状態によって輪郭を視認しづらかったため、文字色と同じ濃さの枠線へ変更

## 1.57.0

- [ 機能追加 ] 設定パネルのタブに、入力欄グループより後ろへ描く説明ブロック（`tabs[].contentAfter`）を追加。入力欄を読み終えたあとに読ませたい補足を、タブの末尾へ置けるように変更

## 1.56.4

- [ 仕様変更 ] 設定パネルのタブ「外出先から確認」が、スマートフォンから見るためのタブだと名前から結び付きにくいため、「モバイルから確認」へ変更（あわせて他の設定項目の説明文・README の案内も新しいタブ名に更新）
- [ 仕様変更 ] 設定パネル「モバイルから確認」タブの「アクセストークン」欄で、設定に使う箇所が無いトークン本体が先頭に並び、実際に必要な「初回登録用の URL」が 1 クリック奥に隠れていたため、トークン本体の表示・コピーを廃止し、初回登録用 URL を伏せ字＋「表示」「コピー」の主役の欄へ変更
- [ デザイン不具合修正 ] 設定パネルの入力欄の説明文が、同じパネル内の「外出先から確認」タブの本文より暗く読み取りにくいため、本文と同じ明るさ（`#c9d1d9`）へ変更

## 1.56.3

- [ 仕様変更 ] 設定パネル「外出先から確認」タブの Tailscale IP の調べ方で、実際にはメニューバー / 通知領域のアイコンから確認できず場所が分からないため、案内を管理コンソール（Machines の一覧）と `tailscale ip -4` に整理
- [ 仕様変更 ] 設定パネル「外出先から確認」タブで、外出先から使うまでに必要な操作が Tailscale の概念説明や別の公開方法に挟まれて追いにくかったため、前半に手順 1〜4 だけを並べ、開けないときの確認点・Tailscale の説明・`tailscale serve` を使う方法・注意事項を後半へ移す構成へ変更

## 1.56.2

- [ 不具合修正 ] 数秒おきに1行だけ出力し続けるペインで「入力待ち」ラベルが誤って点くと、そのペインへ何か入力するまで消えず、本当に応答を待っているペインと見分けが付かない不具合を修正（[#352](https://github.com/vektor-inc/vk-terminals/issues/352)）

## 1.56.1

- [ 開発環境 ] e2e の spec を統合し、同じ起動条件のテストで Electron の起動を共有することで全件実行時の起動回数と壁時計時間を削減（[#348](https://github.com/vektor-inc/vk-terminals/issues/348)）

## 1.56.0

- [ 機能追加 ] ペイン内に表示された URL（http/https）を Cmd（macOS）・Ctrl（Windows / Linux）+クリックで既定のブラウザで開けるように追加（[#349](https://github.com/vektor-inc/vk-terminals/issues/349)）
- [ 開発環境 ] #343 の見出しアクセント撤廃・枠線色変更に e2e が追随できておらず 2 件失敗していたのを修正（[#344](https://github.com/vektor-inc/vk-terminals/issues/344)）
- [ 開発環境 ] e2e が高負荷時にアプリの起動待ちで詰まったとき、どの段で詰まったか分からない不具合を修正（[#347](https://github.com/vektor-inc/vk-terminals/issues/347)）

## 1.55.1

- [ 仕様変更 ] サイドバーの各セクション見出しから青い縦線のアクセントを外し、見出しの下とカード下端の余分な余白を詰めて表示するように変更
- [ 仕様変更 ] ボタン・セレクトボックス・入力欄の枠線色を、背景と見分けられる明るさを保ったまま一段落ち着いた色に変更

## 1.55.0

- [ 機能追加 ] `GET /api/states` の各ペイン情報に、そのペインでバックグラウンドに動いている Claude Code サブエージェント数を示す `backgroundAgents` を追加。画面から判定できない場合は `0` と区別して `null`（不明）を返す（[#340](https://github.com/vektor-inc/vk-terminals/issues/340)）
- [ 仕様変更 ] サイドバーの使用量・設定・見出し付きメニュー・タスク・格納したペインを見出しが判別しやすい共通カード表示に統一し、内容を持つカードを折り畳めるように変更（[#337](https://github.com/vektor-inc/vk-terminals/issues/337)）
- [ 不具合修正 ] 設定ファイルに文字列で書かれた項目（`workspace.search_paths` など）が設定画面のリスト欄で空欄に表示され、そのまま保存すると値が消えてしまう不具合を修正（[#339](https://github.com/vektor-inc/vk-terminals/issues/339)）

## 1.54.0

- [ 仕様変更 ] タスク一覧がサイドバーの地やペインと同じ色で領域の切れ目を読み取れなかったため、タスク一覧のセクションだけ背景を一段明るくして区別できるように変更（サイドバー・スマホ用ページの両方）

## 1.53.2

- [ 仕様変更 ] タスク一覧の「orchestrator 停止中」表示が製品名の表記と揃っていなかったため、頭文字を大文字にして「Orchestrator 停止中」に統一
- [ セキュリティ修正 ] HTTP API（スマホ用ページ・外部連携の窓口）が、認証不要時に接続先を示す Host ヘッダを待ち受け先と照合し、想定外の名前を経由したアクセスを拒否するように修正（[#322](https://github.com/vektor-inc/vk-terminals/issues/322)）

## 1.53.1

- [ 開発環境 ] 設定パネルの説明部品に未対応の種別名が指定されたとき、該当するタブ・位置・種別名をテストで検出する仕組みを追加（[#333](https://github.com/vektor-inc/vk-terminals/issues/333)）

## 1.53.0

- [ 仕様変更 ] 外部ブラウザを開けなかったときに、画面右下のトーストで知らせて URL のコピー操作を提供するように変更（[#326](https://github.com/vektor-inc/vk-terminals/issues/326)）
- [ 仕様変更 ] 起動に必要なファイルの読み込みに失敗したとき、原因（場所を特定できない／読み込み失敗／表示スタイルを読み込めない）ごとに案内文を出し分けるように変更（[#326](https://github.com/vektor-inc/vk-terminals/issues/326)）
- [ 不具合修正 ] 設定パネルのチェックボックスをキーボードで選んだときにフォーカス位置を示す枠が表示されない不具合を修正（[#291](https://github.com/vektor-inc/vk-terminals/issues/291)）
- [ 不具合修正 ] タイトルバー右端の ⚙（設定を開く）ボタンやペインヘッダーの操作ボタンなど、キーボードで選んだときにフォーカス位置を示す枠が表示されない対話部品があった不具合を修正。今後追加する部品にも自動で枠が付くよう仕組みを変更（[#302](https://github.com/vektor-inc/vk-terminals/issues/302)）
- [ セキュリティ修正 ] HTTP API（スマホ用ページ・外部連携の窓口）にアクセストークンによる認証を追加。既定の `127.0.0.1` で待ち受けている場合の動作は従来どおりで、外出先から使う設定にしたときのみ認証が必須（[#313](https://github.com/vektor-inc/vk-terminals/issues/313)）
- [ セキュリティ修正 ] 起動時に必要なファイル（xterm 本体・xterm.css・エージェントルームのスプライト）の読み取りをアプリ本体（main プロセス）側へ集約し、画面表示側の OS レベルのサンドボックスを有効化（[#323](https://github.com/vektor-inc/vk-terminals/issues/323)）
- [ セキュリティ修正 ] 画面表示側に CSP（コンテンツセキュリティポリシー）を設定し、注入されたスクリプトが実行されないこと・外部サイトを iframe で枠内に埋め込めないことを追加で保護。スマホ用ページ（外出先から確認）には、他サイトからの iframe 埋め込みを拒否する設定も追加（[#324](https://github.com/vektor-inc/vk-terminals/issues/324)）
- [ 開発環境 ] 設定パネル系 e2e のスタブが、保存・設定定義の読み込み以外のやり取りをアプリの実装へ委譲するか選べていた設定（`passthroughOtherChannels`）を廃止。設定定義を差し替えたかどうかで自動的に決まる規則へ統一し、あわせて委譲が必要な spec に「委譲が壊れると検知できる」検証を追加（[#304](https://github.com/vektor-inc/vk-terminals/issues/304)）
- [ その他 ] クリップボードへコピーしてよい文字数の上限が preload.js と main.js に別々に定義されていたのを、`utils/clipboardLimits.js` の 1 箇所へ集約（表示・動作上の変化なし）（[#325](https://github.com/vektor-inc/vk-terminals/issues/325)）

## 1.52.0

- [ 機能追加 ] `POST /api/new-pane` で新規ペインを開くとき、そのペインで起動する Claude Code のモデルを呼び出し側から指定できる `model` を追加（[#310](https://github.com/vektor-inc/vk-terminals/issues/310)）

## 1.51.0

- [ 不具合修正 ] 設定パネルやペインを閉じる確認の表示中に Tab キーで背後のペインの ✕ やメニューボタンを操作できてしまう不具合を修正。あわせて設定パネルを開いたときにパネル内へフォーカスが入るように変更（[#282](https://github.com/vektor-inc/vk-terminals/issues/282)）
- [ 開発環境 ] e2e の背景クリック抑止テストが、マシン負荷によってラベル上のドラッグが範囲選択にならず失敗することがあったのを、モーダル内の mousedown が抑止されていないことを直接確かめる形へ変更（[#294](https://github.com/vektor-inc/vk-terminals/issues/294)）
- [ 開発環境 ] 設定パネル系 e2e の設定データ差し込み処理を共通ヘルパーへ集約（[#293](https://github.com/vektor-inc/vk-terminals/issues/293)）
- [ 開発環境 ] 「入力待ち」バッジが出力の停止から一定時間後に点灯することを確かめる e2e が、マシン負荷が高いときに画面表示の遅れで時間差を実際より短く測って失敗することがあったのを、画面に表示された時刻ではなく点灯時に記録した時刻どうしを比べる形へ変更（[#270](https://github.com/vektor-inc/vk-terminals/issues/270)）
- [ その他 ] キーボードで選んだときに表示される青い枠について、内部の指定方法を CSS 変数へ集約（表示上の変化なし）（[#292](https://github.com/vektor-inc/vk-terminals/issues/292)）

## 1.50.0

- [ 仕様変更 ] 設定パネルの「キャンセル」「閉じる」「保存」・ヘッダーの ✕・パスワードの表示切替ボタン・タブの内容領域で、キーボードで選んだときの枠が OS 標準の枠になっていたのを、アプリ内の他の部分と同じ青い枠に統一（[#280](https://github.com/vektor-inc/vk-terminals/issues/280)）
- [ 仕様変更 ] 設定パネルの説明タブで、押した先に表示できる内容が無い移動ボタンを表示しないように変更（[#275](https://github.com/vektor-inc/vk-terminals/issues/275)）
- [ 不具合修正 ] 設定パネルで注記だけを表示するタブに「このタブに表示できる設定項目はありません。」の案内が併記され、注記に書いた代わりの設定方法が無効な情報のように見える不具合を修正（[#275](https://github.com/vektor-inc/vk-terminals/issues/275)）
- [ 不具合修正 ] 設定パネルで設定項目が無いグループだけを持つタブを開くと、グループ名も案内も表示されず枠線だけが表示される不具合を修正（[#275](https://github.com/vektor-inc/vk-terminals/issues/275)）
- [ 開発環境 ] e2e の全 spec を共通の Electron 起動ヘルパーへ移行し、マシン負荷が高いときの起動待ちタイムアウトによる失敗と、起動に失敗した際の一時ディレクトリ・Electron プロセスの取り残しを解消（[#269](https://github.com/vektor-inc/vk-terminals/issues/269)）

## 1.49.0

- [ セキュリティ修正 ] 画面表示側から Node.js・Electron の機能へ直接アクセスできない構成に変更し、ターミナル出力や外部から受け取った文字列の表示処理に不備があってもパソコン上で任意のコマンドが実行されない状態に修正（[#268](https://github.com/vektor-inc/vk-terminals/issues/268)）
- [ セキュリティ修正 ] 設定項目のキーに `__proto__` などの特別な名前を含む設定を読み込むと、設定の保存処理でアプリ内部のあらゆるデータが書き換わりうる問題を修正（[#273](https://github.com/vektor-inc/vk-terminals/issues/273)）

## 1.48.0

- [ 機能追加 ] 設定パネルの「外出先から確認」に、API サーバーが実際に待ち受けているアドレスと起動エラーを表示する機能を追加（[#261](https://github.com/vektor-inc/vk-terminals/issues/261)）
- [ 仕様変更 ] 設定パネルで説明コンテンツも設定グループも無いタブに、表示できる設定項目が無いことを示すメッセージを追加（[#258](https://github.com/vektor-inc/vk-terminals/issues/258)）
- [ 不具合修正 ] 設定項目のキーが重複したとき、移動ボタンで案内された欄への入力ではなく別の欄の値が保存される不具合を修正（[#258](https://github.com/vektor-inc/vk-terminals/issues/258)）
- [ 不具合修正 ] 設定パネルの描画中にエラーが起きると、アプリを再起動するまで設定を開けなくなる不具合を修正（[#259](https://github.com/vektor-inc/vk-terminals/issues/259)）
- [ 不具合修正 ] 設定パネルやペインを閉じる確認を Escape キーで閉じると、背後のサイドバーまで閉じてメニューボタンへフォーカスが移る不具合を修正。あわせて、これらを閉じたときは開くのに使ったボタンへフォーカスが戻るように変更（[#257](https://github.com/vektor-inc/vk-terminals/issues/257)）
- [ デザイン不具合修正 ] 設定パネルのコードブロックで長いコマンドが横スクロールになり、ポインタを使えない場合にはみ出した部分を読めない問題を、枠内で折り返して全文を読めるように修正（[#267](https://github.com/vektor-inc/vk-terminals/issues/267)）
- [ デザイン不具合修正 ] 設定パネルの「キャンセル」「閉じる」とパスワード表示切替ボタンの枠線が背景と近く、ボタンの範囲が分かりにくい問題を修正（[#267](https://github.com/vektor-inc/vk-terminals/issues/267)）
- [ デザイン不具合修正 ] 設定パネルの「保存」ボタンに緑の枠線が表示されず、ボタンの輪郭がぼやけて見える問題を修正（[#267](https://github.com/vektor-inc/vk-terminals/issues/267)）
- [ 開発環境 ] e2e を全件連続実行するとマシン負荷が高いときに一部のテストがタイムアウトで落ちる問題を修正（[#263](https://github.com/vektor-inc/vk-terminals/issues/263)）

## 1.47.0

- [ 機能追加 ] 設定パネルの説明コンテンツのコードブロックに、コマンドを手打ちせずに貼り付けられるコピーボタンを追加（[#262](https://github.com/vektor-inc/vk-terminals/issues/262)）
- [ 機能追加 ] 設定パネルの説明コンテンツ（`tabs[].content`）の見出しに `level`（3 または 4）を指定できるようにし、親セクションと子セクションの階層を表現できるように追加（[#260](https://github.com/vektor-inc/vk-terminals/issues/260)）
- [ 仕様変更 ] 設定パネル「外出先から確認」タブの「方法 1」「方法 2」を「外出先から開く 2 つの方法」の子見出しにし、見出しの大きさと余白で親子関係が分かるように変更（[#260](https://github.com/vektor-inc/vk-terminals/issues/260)）
- [ デザイン不具合修正 ] 設定パネルの説明タブで、別タブへの移動ボタンの直後に来る見出しだけ上の余白が広くなり、余白で示している見出しの階層が崩れる問題を修正（[#260](https://github.com/vektor-inc/vk-terminals/issues/260)）

## 1.46.0

- [ 仕様変更 ] ペインの「入力待ち」判定を、出力のたびではなく出力が止まった時点で行うように変更（点灯まで最大数秒遅れる代わりに、作業中の誤検知が減り作業再開で自動解除）（[vektor-inc/vk-orchestrator#212](https://github.com/vektor-inc/vk-orchestrator/issues/212)）
- [ 不具合修正 ] AI が作業中でも進捗報告の「〜を待っています」という文言に反応してペインが「入力待ち」になり、作業が再開しても表示が張り付いたままになる不具合を修正（[vektor-inc/vk-orchestrator#212](https://github.com/vektor-inc/vk-orchestrator/issues/212)）

## 1.45.0

- [ 機能追加 ] 設定パネルに、Tailscale 経由で外出先のスマートフォンからモバイルページを開く手順を案内する読み取り専用タブ「外出先から確認」を追加（[#245](https://github.com/vektor-inc/vk-terminals/issues/245)）
- [ 機能追加 ] 設定ディスクリプタのタブに、入力欄を持たない説明コンテンツ（`tabs[].content`）を定義できるように追加（[#245](https://github.com/vektor-inc/vk-terminals/issues/245)）
- [ 仕様変更 ] 設定パネルの保存が入力内容の問題で止まったとき、対象の入力欄を画面の端ではなく中央に寄せて表示するように変更（[#245](https://github.com/vektor-inc/vk-terminals/issues/245)）
- [ 仕様変更 ] 設定パネルの保存後にタブ移動や入力を続けている間は自動で閉じず、操作中にパネルが消えないように変更（[#245](https://github.com/vektor-inc/vk-terminals/issues/245)）
- [ 不具合修正 ] 設定パネルの保存後に残った自動クローズ処理が、開き直した後のパネルに作用して二重オープンの抑止を解除し、設定パネルが 2 枚重なって開いてしまう不具合を修正（[#245](https://github.com/vektor-inc/vk-terminals/issues/245)）
- [ デザイン不具合修正 ] 設定パネルのグループ見出しがリンクと同じ青で表示され、押せる要素に見えてしまう問題を修正（[#245](https://github.com/vektor-inc/vk-terminals/issues/245)）

## 1.44.0

- [ 機能追加 ] タスク編集フォームの自動マージ選択を宣言的ウィジェットで受け付けるように追加（[#254](https://github.com/vektor-inc/vk-terminals/issues/254)）

## 1.43.0

- [ 機能追加 ] モバイル版タスク一覧に GitHub モード時の担当者フィルタ（デフォルト「自分のみ」）と表示/全体の件数表示を追加（[#232](https://github.com/vektor-inc/vk-terminals/issues/232)）

## 1.42.0

- [ 仕様変更 ] サイドバー・モバイルのタスクカードでステータスをカード先頭バッジに戻し、Issue チップを廃止してタイトルリンクへ変更（[#251](https://github.com/vektor-inc/vk-terminals/issues/251)）

## 1.41.0

- [ 仕様変更 ] サイドバーのタスク編集を、プルダウンを選ぶと即反映する方式から、編集ボタンで展開し保存/キャンセルでまとめて確定する方式に変更（[#248](https://github.com/vektor-inc/vk-terminals/issues/248)）

## 1.40.0

- [ 仕様変更 ] モバイル版の実行中ステータス色をサイドバーと同じ緑系に統一（[#238](https://github.com/vektor-inc/vk-terminals/issues/238)）
- [ その他 ] サイドバー・モバイルのステータス属性と宣言的ウィジェットの tone CSS トークンを共通化（[#238](https://github.com/vektor-inc/vk-terminals/issues/238)）
- [ その他 ] PR バッジの表示ロジック（アイコン・aria・merged 判定）をサイドバーとモバイルで共有モジュール化（[#239](https://github.com/vektor-inc/vk-terminals/issues/239)）

## 1.39.0

- [ 機能追加 ] 設定パネルのタブごとに保存後の反映タイミングの案内文（note）を出し分けるように追加（[#240](https://github.com/vektor-inc/vk-terminals/issues/240)）
- [ 仕様変更 ] サイドバー／モバイルのタスク一覧を、vk-orchestrator が書き出す宣言（tasks-widget.json）を描画する汎用ウィジェット方式に刷新（[#229](https://github.com/vektor-inc/vk-terminals/issues/229)）
- [ 仕様変更 ] サイドバー・モバイルのターミナル表示制御、URL 安全判定、ステータス表示を共有モジュールへ集約（[#237](https://github.com/vektor-inc/vk-terminals/issues/237)）
- [ その他 ] モバイルページのインライン JS を外部ファイル（renderer/mobile.js・mobilePreviewText.js）に分離し、プレビュー整形関数のテストを正規表現抽出から require に変更（[#230](https://github.com/vektor-inc/vk-terminals/issues/230)）

## 1.38.0

- [ 機能追加 ] サイドバーのタスク一覧に GitHub モード時の担当者フィルタ（デフォルト「自分のみ」）を追加（[#226](https://github.com/vektor-inc/vk-terminals/issues/226)）
- [ 機能追加 ] サイドバーのタスク一覧の見出しを、GitHub モード時に task-queue の issue 一覧ページへのリンクにするように追加（[#233](https://github.com/vektor-inc/vk-terminals/issues/233)）
- [ 仕様変更 ] サイドバーのタスク一覧の開閉を、見出し右端の独立トグルボタンに変更（[#226](https://github.com/vektor-inc/vk-terminals/issues/226)）

## 1.37.0

- [ 機能追加 ] モバイル版に Codex CLI の使用量（使用率%・トークン数）を表示する機能を追加（[#218](https://github.com/vektor-inc/vk-terminals/issues/218)）
- [ 機能追加 ] モバイル版のタスク一覧に優先度・実行方式（直列/並列）の編集機能を追加（[#219](https://github.com/vektor-inc/vk-terminals/issues/219)）
- [ 機能追加 ] モバイル版のペイン一覧下部に、新規ペインを開く「ペインを追加」ボタンを追加（[#217](https://github.com/vektor-inc/vk-terminals/issues/217)）
- [ 機能追加 ] サイドバーのタスク一覧で GitHub モード時に issue 名から task-queue の issue へのリンクを表示するように追加（[vk-orchestrator#177](https://github.com/vektor-inc/vk-orchestrator/issues/177)）
- [ 仕様変更 ] モバイル版のタスク一覧のステータス編集を、PC 版と同じ編集パネル方式（保存で変更をまとめて反映）に統一（[#219](https://github.com/vektor-inc/vk-terminals/issues/219)）
- [ 仕様変更 ] 設定保存時のメッセージと注記を、設定が次回の起動から反映される旨が伝わる文言に変更（[#222](https://github.com/vektor-inc/vk-terminals/issues/222)）
- [ 開発環境 ] e2e テストを非表示ウィンドウ・並列実行で高速化し、実行中の PC 操作を妨げないように改善（[#227](https://github.com/vektor-inc/vk-terminals/issues/227)）

## 1.36.0

- [ 機能追加 ] サイドバーに Codex CLI の使用量（使用率%・トークン数）を表示する機能を追加（[#215](https://github.com/vektor-inc/vk-terminals/issues/215)）

## 1.35.0

- [ 機能追加 ] 設定フォームに他の設定値へ応じて項目の表示を切り替える汎用機能（visibleWhen）を追加（[#213](https://github.com/vektor-inc/vk-terminals/issues/213)）

## 1.34.0

- [ 仕様変更 ] サイドバーのタスク一覧でステータスをラベル表示にし、編集パネルの保存で変更をまとめて反映するように変更（[#211](https://github.com/vektor-inc/vk-terminals/issues/211)）

## 1.33.0

- [ 仕様変更 ] VK Terminals 単独起動時はサイドバー・モバイルのタスク一覧を表示しないように変更（[#208](https://github.com/vektor-inc/vk-terminals/issues/208)）

## 1.32.0

- [ 仕様変更 ] タスク一覧のステータス操作を操作ボタンからステータス名のプルダウン選択へ変更（[#207](https://github.com/vektor-inc/vk-terminals/issues/207)）

## 1.31.0

- [ 機能追加 ] タスク一覧で優先度・直列/並列の表示とデスクトップ版の編集 UI、差し戻し操作を追加（[#205](https://github.com/vektor-inc/vk-terminals/issues/205)）
- [ 仕様変更 ] 未着手タスクのステータス操作ボタンを編集パネル内へ集約するように変更（[#205](https://github.com/vektor-inc/vk-terminals/issues/205)）
- [ 仕様変更 ] タスク操作の反映待ち表示を、反映確認まで維持し反映されない場合は再試行案内を表示するように変更（[#205](https://github.com/vektor-inc/vk-terminals/issues/205)）

## 1.30.0

- [ 機能追加 ] サイドバー・モバイルのタスク一覧を見出しクリックで折り畳めるようにし、折り畳み状態を保持する機能を追加
- [ 仕様変更 ] サイドバー・モバイルのタスク一覧からグループ見出し（ステータス名）と経過時間の表示を削除
- [ 開発環境 ] タスク一覧の折り畳み動作を検証する e2e テストを追加

## 1.29.0

- [ 機能追加 ] サイドバーに `tasks-view.json` を読み取り専用で表示するタスク一覧セクションを追加
- [ 機能追加 ] サイドバーのタスク一覧に承認・保留・完了・リトライ・取り下げの操作ボタンを追加し、ステータス変更依頼を vk-orchestrator の commands.jsonl へ追記できる機能を追加
- [ 機能追加 ] モバイルページに `GET /api/tasks` を追加し、タスク一覧（ステータス・担当・経過時間）を表示するセクションを追加
- [ 機能追加 ] モバイルページからステータス変更依頼（承認・保留・完了・リトライ・取り下げ）を commands.jsonl へ追記できる `POST /api/tasks/set-status` と操作 UI を追加
- [ 開発環境 ] `GET /api/tasks`・`POST /api/tasks/set-status` のモバイル向け e2e スモークテストを追加

## 1.28.0

- [ 不具合修正 ] 起動時の初回ペインが「新規ペインを開く時の初期ディレクトリ」（newPaneStartupDir）設定を参照せず常にホームディレクトリで開く問題を修正（[#196](https://github.com/vektor-inc/vk-terminals/issues/196)）

## 1.27.0

- [ 仕様変更 ] 設定画面のサイドバーメニュー項目の説明文に用途の説明を追加し、例と改行して表示するように変更
- [ 仕様変更 ] 設定画面の追加ペイン項目の説明文に用途・cwd・noClaude の説明を追加
- [ 仕様変更 ] 入力待ち判定から除外する cwd パターン設定（waitingExcludeCwdPatterns）を設定 GUI から外し、config.json 直編集専用に変更（[#192](https://github.com/vektor-inc/vk-terminals/issues/192)）
- [ 開発環境 ] waitingExcludeCwdPatterns の GUI 表示を検証する e2e テストを「GUI に表示されないこと」の確認へ変更（[#192](https://github.com/vektor-inc/vk-terminals/issues/192)）

## 1.26.0

- [ 仕様変更 ] 設定パネルの組み込み項目定義を `settings-schema.json` に切り出し、外部起動側から再利用できるように変更（[#189](https://github.com/vektor-inc/vk-terminals/issues/189)）
- [ デザイン不具合修正 ] 設定モーダルのタブ付き表示で保存ヒント文言が語の途中で不自然に改行される問題を修正（[#187](https://github.com/vektor-inc/vk-terminals/issues/187)）

## 1.25.0

- [ 機能追加 ] ペインの cwd パターン指定でローカル入力待ち判定から除外できる設定を追加（[#183](https://github.com/vektor-inc/vk-terminals/issues/183)）
- [ 機能追加 ] 実行中・入力待ちのペインを誤って閉じないよう、ペインを閉じる時に確認ダイアログを表示する機能を追加（設定 `confirmClose`: 実行中・入力待ちのみ確認（既定）／常に確認／確認なし。HTTP API 経由の自動クローズは対象外）（[#184](https://github.com/vektor-inc/vk-terminals/issues/184)）
- [ 開発環境 ] cwd パターン指定によるローカル入力待ち判定除外のユニットテストを追加（[#183](https://github.com/vektor-inc/vk-terminals/issues/183)）
- [ 開発環境 ] cwd パターン除外の動作と設定画面の入力欄表示を検証する e2e スモークテストを追加（[#183](https://github.com/vektor-inc/vk-terminals/issues/183)）
- [ 開発環境 ] ペインを閉じる確認ダイアログ（confirmClose）の never / busy / always を検証する e2e テストを追加（[#184](https://github.com/vektor-inc/vk-terminals/issues/184)）

## 1.24.0

- [ 仕様変更 ] モバイル版ターミナル下部のクイック入力コントロール（1/2/3/Enter/Yes/No/Esc/Ctrl-C）を使わないため削除（[#181](https://github.com/vektor-inc/vk-terminals/issues/181)）
- [ 開発環境 ] モバイル版ターミナル下部のクイック入力コントロール削除（#181）を検証する e2e 回帰テストを追加（[#181](https://github.com/vektor-inc/vk-terminals/issues/181)）

## 1.23.0

- [ 機能追加 ] 設定パネル descriptor に改行区切りテキストエリアから文字列配列を保存できる `lines` 入力型を追加（[#179](https://github.com/vektor-inc/vk-terminals/issues/179)）

## 1.22.0

- [ 機能追加 ] 呼び出し元が環境変数 `VK_TERMINALS_INSTANCE_ID` を渡すと、`GET /api/health` のレスポンスに起動インスタンス識別子（`instanceId`）を含める機能を追加（未指定時は従来どおり `instanceId` を含めない）（[#177](https://github.com/vektor-inc/vk-terminals/issues/177)）

## 1.21.0

- [ 機能追加 ] HTTP API から指定ペインを閉じられないよう保護するペインのロック機能を追加（[#173](https://github.com/vektor-inc/vk-terminals/issues/173)）
- [ 不具合修正 ] モバイル版でペインのタイトルをタップしても元のリンクに遷移せずターミナルが開閉する不具合を修正（[#174](https://github.com/vektor-inc/vk-terminals/issues/174)）
- [ 開発環境 ] ペインのロック機能（閉じる保護）を検証する e2e テストを追加（[#173](https://github.com/vektor-inc/vk-terminals/issues/173)）

## 1.20.0

- [ 仕様変更 ] 新規起動時にサイドバー（メニュー）を開いた状態で起動するように変更（[#169](https://github.com/vektor-inc/vk-terminals/issues/169)）
- [ 開発環境 ] サイドバーの起動時表示状態と閉状態の漏れ防止を検証する e2e テストを追加・更新（[#169](https://github.com/vektor-inc/vk-terminals/issues/169)）
- [ 開発環境 ] リリース（タグ push）時に vk-orchestrator へ依存追従を通知する repository_dispatch ステップを追加（PAT シークレット未設定時は no-op）

## 1.19.0

- [ 機能追加 ] 本体 config の `port` を API サーバーの待受ポートとして利用できる設定を追加（環境変数 `VK_TERMINALS_API_PORT` 指定時は従来どおり優先）
- [ 機能追加 ] 設定ディスクリプタの `tabs` 定義に対応し、設定パネルをタブ UI で表示できる機能を追加（[#167](https://github.com/vektor-inc/vk-terminals/issues/167)）

## 1.18.1

- [ デザイン不具合修正 ] ペインタイトルと PR ボタンが余白なく密着してしまう表示崩れを、両者の間に 10px の余白を確保して修正（[#161](https://github.com/vektor-inc/vk-terminals/issues/161)）
- [ 開発環境 ] ペインタイトルと PR ボタンの余白（#161）が密着に戻るのを検知する e2e 回帰テストを追加（[#161](https://github.com/vektor-inc/vk-terminals/issues/161)）
- [ 開発環境 ] タグ push をトリガーに GitHub Release（リリースノート＝CHANGELOG 抽出、リリースファイル＝ソース zip 自動添付）を自動生成する Workflow を追加（[#162](https://github.com/vektor-inc/vk-terminals/issues/162)）

## 1.18.0

- [ 機能追加 ] 呼び出し元が環境変数 `VK_TERMINALS_APP_TITLE` を渡すと、デスクトップとモバイル双方のヘッダー／タイトルのアプリ名を任意の名称に上書きできる機能を追加（未指定時は従来どおり `VK Terminals`）
- [ 機能追加 ] 設定パネルをセクション（group）ごとに別ファイルへ読み書きできるようマルチターゲット対応（[#158](https://github.com/vektor-inc/vk-terminals/issues/158)）

- [ デザイン不具合修正 ] モバイル版のターミナルカード開閉インジケータを、展開／折りたたみ状態に応じた表示と枠付きデザインに調整（[#154](https://github.com/vektor-inc/vk-terminals/issues/154)）

- [ 開発環境 ] 設定ラベル簡略化（#156）に伴い更新漏れしていた新規ペイン起動設定の e2e テスト期待値を現行ラベルに合わせて修正

## 1.17.1

- [ 開発環境 ] モバイルプレビュー高さ縮小（#141）に伴い更新漏れしていた e2e テストの期待値を現行仕様（min-height 140px）に合わせて修正（[#145](https://github.com/vektor-inc/vk-terminals/issues/145)）
- [ 開発環境 ] モバイル版の外部 CSS 化のデグレ（`/mobile.css` の 404 による無スタイル化）を検知する e2e 回帰テストを追加（[#152](https://github.com/vektor-inc/vk-terminals/issues/152)）
- [ その他 ] モバイル版のインライン CSS を外部ファイル（mobile.css）へ分離しメンテナンス性を向上（[#152](https://github.com/vektor-inc/vk-terminals/issues/152)）

## 1.17.0

- [ 機能追加 ] UI から開く新規ペインの初期ディレクトリと Claude Code 自動起動有無を設定できる項目を追加（[#143](https://github.com/vektor-inc/vk-terminals/issues/143)）
- [ 仕様変更 ] モバイル版のペイン上下入れ替えアイコンを ▲▼ から ↑↓ に変更（[#148](https://github.com/vektor-inc/vk-terminals/issues/148)）
- [ デザイン不具合修正 ] モバイル版のターミナルカード開閉インジケータが小さく気づきにくい問題を、サイズと色の調整で視認しやすく修正（[#146](https://github.com/vektor-inc/vk-terminals/issues/146)）

## 1.16.0

- [ 機能追加 ] モバイル版の最下部に VK Terminals のバージョンを表示（[#135](https://github.com/vektor-inc/vk-terminals/issues/135)）
- [ 機能追加 ] 設定ダイアログのテキスト入力に形式チェックを追加し、`<owner>/<repo>` 等の不正な形式のまま保存されるのを防止（[#140](https://github.com/vektor-inc/vk-terminals/issues/140)）
- [ 仕様変更 ] モバイル版のペインプレビュー表示領域の高さを約70%に縮小（[#139](https://github.com/vektor-inc/vk-terminals/issues/139)）
- [ デザイン不具合修正 ] サイドバー格納時とモバイル版でマージ済み PR ラベルが紫にならず緑のままになる不具合を修正（[#137](https://github.com/vektor-inc/vk-terminals/issues/137)）

## 1.15.5

- [ 不具合修正 ] モバイル版のペインプレビューで Claude Code の位置指定再描画により直近の本文行が表示されない不具合を修正（[#132](https://github.com/vektor-inc/vk-terminals/issues/132)）
- [ 不具合修正 ] モバイル版のペインプレビューで出力が少ないと表示領域が1行分に潰れて内容が読めない不具合を、最低表示高さ（約10行分）を確保して修正（[#134](https://github.com/vektor-inc/vk-terminals/issues/134)）

## 1.15.4

- [ 仕様変更 ] モバイル版のペインプレビュー表示領域を拡大し、展開時・新着時に最新位置を見やすいように変更（[#130](https://github.com/vektor-inc/vk-terminals/issues/130)）
- [ 不具合修正 ] モバイル版のペインプレビューで末尾の罫線再描画により直近の出力がほとんど表示されない不具合を修正（[#130](https://github.com/vektor-inc/vk-terminals/issues/130)）
- [ その他 ] モバイルページの閲覧・操作のセットアップ手順（apiHost 設定・スマートフォンからのアクセス方法・セキュリティ注意）を README に追記（[#128](https://github.com/vektor-inc/vk-terminals/issues/128)）

## 1.15.3

- [ デザイン不具合修正 ] 設定ダイアログ入力欄のプレースホルダー文字色をダーク背景で読める配色に調整（[#116](https://github.com/vektor-inc/vk-terminals/issues/116)）
- [ デザイン不具合修正 ] 設定ダイアログの文字サイズ・コントラストをダーク背景で読みやすいように調整（[#125](https://github.com/vektor-inc/vk-terminals/issues/125)）

## 1.15.2

- [ 不具合修正 ] モバイル版のペインプレビューでターミナルの再描画が改行として残り、日本語出力が数文字ごとに分断されて表示される不具合を修正（[#121](https://github.com/vektor-inc/vk-terminals/issues/121)）
- [ デザイン不具合修正 ] ペインタイトルの暗背景化で見えづらくなった PR / マージ済みラベルの文字・境界色を暗背景で視認できる配色に調整

## 1.15.1

- [ デザイン不具合修正 ] ペインのタスクタイトルリンクのホバー時の文字色がダーク背景で黒く沈んで読みづらい問題を、白に変更して修正
- [ その他 ] README を現行実装に同期。Node.js 要件を 20 以上に修正し、HTTP API の `POST /api/menu`・`POST /api/close-pane`・`/api/set-title` の `prMerged`・`/api/states` の `usage` を追記、サイドバー格納／サイドバーメニュー・Claude 使用量表示・モバイルページの節を追加、エージェントルームが β 無効化中である旨を明記

## 1.15.0

- [ 機能追加 ] サイドバーに格納したペインのツールバー（ヘッダー）にも、メインエリアのペイン同様 PR リンク（およびタイトルリンク）を表示するように追加（[#112](https://github.com/vektor-inc/vk-terminals/issues/112)）
- [ 機能追加 ] モバイル版でペインの並び順を ▲▼ ボタンで手動変更できるように変更。ステータス変化による自動並び替えを廃止し、指定順を localStorage に保存して維持（[#106](https://github.com/vektor-inc/vk-terminals/issues/106)）
- [ 機能追加 ] HTTP API `POST /api/set-title` に `prMerged` を追加し、マージ済み PR のラベルを紫で表示できるように（[#113](https://github.com/vektor-inc/vk-terminals/issues/113)）
- [ 仕様変更 ] サイドバーに格納したペインのヘッダーを、メインエリアのペイン同様タイトル行と操作アイコン行の2段表示に変更（[#112](https://github.com/vektor-inc/vk-terminals/issues/112)）
- [ 仕様変更 ] Claude 使用量表示をサイドバー最上部の常時表示に統合し、クリックで開く使用量モーダルを廃止（[#109](https://github.com/vektor-inc/vk-terminals/issues/109)）
- [ デザイン不具合修正 ] 設定ダイアログの入力欄の境界線色をダーク背景で WCAG 2.1 AA（3:1）を満たす明度（#6e7681）に変更（[#86](https://github.com/vektor-inc/vk-terminals/issues/86)）
- [ デザイン不具合修正 ] ペイン上部のタスク表示行が明るいグレー背景で周囲のダーク UI から浮く問題を、背景・文字色をダークテーマに整合させて修正

## 1.14.0

- [ 機能追加 ] モバイル版でペインのタイトルをタップすると、リンク指定（PR URL）がある場合に別タブで開くように変更（[#103](https://github.com/vektor-inc/vk-terminals/issues/103)）
- [ 機能追加 ] モバイル版で各ターミナル（ペイン）を終了するボタンを追加（[#100](https://github.com/vektor-inc/vk-terminals/issues/100)）
- [ 仕様変更 ] モバイル版でペインヘッダーをタイトル行と操作行の2段表示に変更（[#105](https://github.com/vektor-inc/vk-terminals/issues/105)）
- [ 不具合修正 ] モバイル版のペインプレビューにスピナー記号や数字断片だけの意味がない行が表示される不具合を修正（[#102](https://github.com/vektor-inc/vk-terminals/issues/102)）
- [ 開発環境 ] Playwright + Electron による e2e スモークテスト基盤を追加し、`POST /api/set-status` から renderer のステータス反映までを実行時に検証

## 1.13.0

- [ 機能追加 ] HTTP API `POST /api/set-status` を追加し、オーケストレーター等が入力待ち状態を外部から権威的に設定/解除できるように。外部権威フラグは自動入力・リサイズ・再描画では解除されず、明示 push でのみ解除（[#95](https://github.com/vektor-inc/vk-terminals/issues/95)）

## 1.12.0

- [ 機能追加 ] HTTP API `POST /api/new-pane` に `stashed` オプションを追加し、`stashed: true` で生成ペインをサイドバー格納＋折りたたみ状態で開けるように（[#93](https://github.com/vektor-inc/vk-terminals/issues/93)）

## 1.11.1

- [ 不具合修正 ] ペインをリサイズすると「🟡 入力待ち」インジケータが消える不具合を修正。入力待ち状態を入力まで保持し、リサイズ起因の再描画（確認文の折り返し変化）による誤解除を防止（[#91](https://github.com/vektor-inc/vk-terminals/issues/91)）

## 1.11.0

- [ 機能追加 ] グリッドのペインをサイドバーに格納して表示エリアを空け、必要なときにグリッドへ戻せる機能を追加。格納中もターミナルは稼働を継続し、サイドバー幅のドラッグ変更にも対応（[#89](https://github.com/vektor-inc/vk-terminals/issues/89)）
- [ 仕様変更 ] ペインヘッダの上下移動ボタン（▲▼）を削除。Flex Grid レイアウトで上下移動が機能しないため（[#87](https://github.com/vektor-inc/vk-terminals/issues/87)）

## 1.10.1

- [ デザイン不具合修正 ] 設定ダイアログの select がダークテーマで白地に浮く問題・boolean 行のフォーム様式の不揃い・ラベルの語中改行・余白のグルーピングを修正（[vektor-inc/vk-orchestrator#48](https://github.com/vektor-inc/vk-orchestrator/issues/48)）

## 1.10.0

- [ 仕様変更 ] Claude の使用量表示を設定モーダルのタブから切り離し、サイドバーに独立項目「Claude使用量」と専用モーダルを追加。使用率の警告ドットは歯車ボタンから ☰ メニューボタンとサイドバー項目へ移動（[#84](https://github.com/vektor-inc/vk-terminals/pull/84)）

## 1.9.1

- [ 不具合修正 ] vk-terminals を依存として組み込んだ際、npm ホイスティングでネストした node_modules に electron-rebuild が無く postinstall が ENOENT で失敗する不具合を修正（bin 解決を上方探索で堅牢化）（[#82](https://github.com/vektor-inc/vk-terminals/issues/82)）

## 1.9.0

- [ 機能追加 ] Claude Desktop 風のサイドバーメニューを追加。設定項目・config.json の `menuItems`・HTTP API `POST /api/menu` から外部リンクや設定モーダル起動項目を表示可能に（[#80](https://github.com/vektor-inc/vk-terminals/issues/80)）
- [ 不具合修正 ] Claude使用状況の公式表示が一時的な取得失敗のたびにトークン集計表示へ切り替わり不安定になる問題を修正（直近の公式値を一定時間保持してフォールバックへの頻繁な切替を防止）（[vektor-inc/vk-orchestrator#31](https://github.com/vektor-inc/vk-orchestrator/issues/31)）
- [ 不具合修正 ] postinstall が bash 前提のシェル構文だったため Windows で `node-pty` の自動ビルドが失敗する不具合を修正（Node スクリプトに切り出し OS ごとに分岐）（[#76](https://github.com/vektor-inc/vk-terminals/issues/76)）
- [ その他 ] Windows で `NoDefaultCurrentDirectoryInExePath` 有効時に `node-pty`（winpty）のビルドが失敗する件と回避策を README に追記（[#76](https://github.com/vektor-inc/vk-terminals/issues/76)）
- [ その他 ] Windows の `claude` 導入手順をネイティブインストーラ推奨に更新（Volta シムのスペースバグ回避）（[#76](https://github.com/vektor-inc/vk-terminals/issues/76)）

## 1.8.1

- [ その他 ] WSLg で `off` でも出る Dawn(WebGPU) 由来の `vkCreateInstance: Found no drivers` / `Failed to load libEGL.so` 警告が無害である旨の説明を README に追記

## 1.8.0

- [ 機能追加 ] GUI の GPU 起動モード（`off` / `default`）を環境変数 `VK_TERMINALS_GPU`・`config.json` の `gpu`・設定パネルのいずれからも選択可能に（既定は非 macOS で `off`＝エラー抑制）
- [ 機能追加 ] 設定パネルのフィールドに選択式（`select`）型を追加し、許可された値のみ選べる制約付きピッカーに対応
- [ 機能追加 ] Windows でのデフォルトシェル（`/bin/zsh` 固定）フォールバックに対応し、Windows / WSLg 環境向けのセットアップ手順を README に追記
- [ 不具合修正 ] macOS 以外（WSLg 等）で Chromium の GPU 初期化失敗により起動時に `Exiting GPU process` / `kTransientFailure` 等のエラーログが大量に出る不具合を修正（既定で GPU を無効化して抑制）

## 1.7.0

- [ 機能追加 ] Claude の利用状況（セッション%・週間制限%・リセット時刻）を公式 usage API から取得し、設定モーダルの「Claude使用状況」タブに表示。取得不可時は従来のトランスクリプト集計表示へ自動フォールバック（[#73](https://github.com/vektor-inc/vk-terminals/issues/73)）
- [ 機能追加 ] 使用率が 80% を超えたとき、歯車ボタンに警告ドットバッジを表示（[#73](https://github.com/vektor-inc/vk-terminals/issues/73)）
- [ 仕様変更 ] タイトルバー左の使用量表示を廃止し、設定モーダルを「Claude使用状況｜設定」のタブ構成に変更（歯車ボタンは常時表示・モバイルページも公式データの2バー表示に対応）（[#73](https://github.com/vektor-inc/vk-terminals/issues/73)）

## 1.6.0

- [ 機能追加 ] Claude のトークン使用量（5 時間ブロックの消費状況・リセット時刻・過去最大比の目安）をタイトルバーとモバイルステータスページに表示（[#69](https://github.com/vektor-inc/vk-terminals/issues/69)）
- [ 仕様変更 ] エージェントルーム（β）を一旦無効化。設定項目とペイン表示の両方を非表示に（[#70](https://github.com/vektor-inc/vk-terminals/issues/70)）

## 1.5.2

- [ 不具合修正 ] npm 依存としてインストールして起動した場合（vk-orchestrator 経由など）に xterm.css が読み込まれず、日本語入力（IME）の変換候補ウィンドウがペイン左上に表示され合成中の文字列がペイン上部に見えてしまう不具合を修正

## 1.5.1

- [ 不具合修正 ] 日本語入力（IME）の変換候補ウィンドウがペイン左上に表示される不具合を修正。orchestrator 起動時などペイン生成直後にビューポートがカーソル行からずれると発生

## 1.5.0

- [ 機能追加 ] 動作中の vk-terminals のバージョン番号を設定パネルのヘッダに表示するように変更

## 1.4.2

- [ 不具合修正 ] 起動時の自動アップデートが最新版を検出できず更新されない不具合を修正。バージョンタグ検出が `v` 付き（例: `v1.1.0`）のみを対象にしており、`v` なしのリリースタグ（例: `1.4.1`）を無視していたため

## 1.4.1

- [ 不具合修正 ] エージェントルームの開閉でターミナルが再フィットされず、Claude の入力欄が可視領域外へ押し出されたり IME 合成中の入力欄が左上に表示される不具合を修正

## 1.4.0

- [ 仕様変更 ] ペインのレイアウトを入れ子分割の二分木方式から、全ペインが常に最上位に並ぶ自動折返しグリッド方式に変更。ペインが他ペインの内側に入れ子にならなくなり、折り畳み機能は撤去
- [ 機能追加 ] タイトルバー右端の ⚙ ボタンから設定を GUI 上で編集・保存できる設定パネルを追加。単体起動時は vk-terminals 自身の `config.json`（`apiHost`／`initialCommand`／`agentroom`／`additionalPanes`）を編集し、環境変数 `VK_TERMINALS_SETTINGS` に「設定ディスクリプタ JSON」を渡すとその対象ファイル（呼び出し側の任意の config）を編集する。text／password／number／boolean／json に対応し、未知のキーは保持したまま書き戻す
- [ 機能追加 ] サブエージェント（司／和田／安藤／麗美／植草）の稼働状況をドット絵キャラで可視化する「エージェントルーム」を追加。`config.json` の `agentroom: true` で各ペイン下部に開閉表示し、状態は `POST /api/agentroom` か PTY 出力から取得（[#58](https://github.com/vektor-inc/vk-terminals/issues/58)）
- [ 不具合修正 ] `POST /api/send` で「本文 + 末尾 Enter（`\r`）」を 1 リクエストで受け取ると、Claude Code の TUI がペースト扱いして末尾 `\r` を入力欄の改行として吸収し Enter 確定にならず入力待ちのまま止まる不具合を修正（URL など長い入力で特に再現）。サーバ側で本文と Enter を分割し、本文を送って `150ms` 待ってから Enter を送るよう変更。スマホUI・terminal-monitor 等の全送信経路に適用
- [ 不具合修正 ] モバイルページでテキスト入力中にポーリングが走るたびに DOM が移動されソフトキーボードが消える不具合を修正。`render()` 内の `list.appendChild()` による DOM 移動をやめ、CSS `order` プロパティで視覚的な並び替えのみを行うよう変更（[#55](https://github.com/vektor-inc/vk-terminals/issues/55)）

- [ 機能追加 ] モバイルページ（`renderer/mobile.html`）の各ターミナルカードのヘッダに PR リンク（PR ↗）を表示できるように変更。`apiPrUrl` が設定され安全な http(s) URL のときだけ表示し、タップで GitHub の PR を新規タブで開く（[#53](https://github.com/vektor-inc/vk-terminals/issues/53)）
- [ 機能追加 ] モバイルページ（`renderer/mobile.html`）の各ターミナルカードを、ヘッダをタップして折り畳めるように変更。折り畳むと出力・操作ボタンが隠れ、状態は再読込をまたいで保持（[#49](https://github.com/vektor-inc/vk-terminals/issues/49)）
- [ セキュリティ修正 ] HTTP API の更新系エンドポイント（`POST /api/send`・`POST /api/set-title`・`POST /api/new-pane`）に Origin 検証を追加。ブラウザが cross-origin POST 時に必ず送る `Origin` ヘッダと `Host` を突き合わせ、不一致なら `403` を返す。悪意あるサイトから `http://<apiHost>:13847/api/send` へ CSRF でターミナルへ任意入力を流す攻撃を防ぐ。`Origin` ヘッダを持たない非ブラウザクライアント（curl 等）や同一オリジンのモバイルページは従来どおり素通り（後方互換）
- [ 機能追加 ] スマホ等のリモート端末から状態確認・応答するためのモバイルページを追加。HTTP API に `GET /`（`/index.html` も同義）を追加し、`renderer/mobile.html` を配信する。ページは既存の `GET /api/states` を 2 秒ごとにポーリングして各ターミナルをカード表示（`status` を `idle`／`running`／`waiting` で色分け・ドット表示、`waiting` を点滅、`waiting` > `running` > `idle` の順でソート）、`lastLines` は ANSI 制御コードを除去して末尾を表示する。各カードに quick ボタン（`1`／`2`／`3`／`↵`／`Yes(y↵)`／`No(n↵)`／`Esc`／`Ctrl-C`）と自由入力欄（末尾改行トグル付き）を備え、`POST /api/send` で応答できる
- [ 機能追加 ] HTTP API のバインド先ホストを `config.json` の `apiHost` で変更できるように追加（既定 `127.0.0.1`）。Tailscale IP（`100.x.x.x`）を指定すると tailnet 内からのみ到達可能になり、スマホ等から `http://<apiHost>:13847/`（上記モバイルページ）で状態確認・応答できる（LAN や公開インターネットには出さない）。`0.0.0.0` 指定で全 I/F 待ち受けも可。指定ホストが未割り当て（`EADDRNOTAVAIL`、例: Tailscale 未接続）の場合は `127.0.0.1` にフォールバックして API を起動し続ける。`config.example.json` に `apiHost` の既定値を追記
- [ 不具合修正 ] Claude Code の AskUserQuestion（「❯ 1. … / 2. … / Enter to select」形式の数字選択肢 UI）で「🟡 入力待ち」が点灯しない不具合を修正。`WAITING_PATTERNS` に AskUserQuestion フッター文言（`Enter to select` / `↑/↓ to navigate` / `Esc to cancel`）、数字選択肢（`❯ 1. ラベル`）、バッファ末尾が全角「？」で終わる質問文の検知パターンを追加（[#46](https://github.com/vektor-inc/vk-terminals/issues/46)）
- [ 機能追加 ] ペイン上部のタスクタイトル行の右側に独立した [ PR ↗ ] ボタンを表示できる機能を追加。`POST /api/set-title` に `prUrl` フィールド（任意・`http(s):` のみ・2048 文字以内・`new URL()` で parse 可）を追加し、`prUrl` が設定されているときに限り、タイトル行の右端に GitHub PR グリーン系の `[ PR ↗ ]` ボタン（`.pane-badge` 共通基底 / 共通バッジ規格 h18 / font-size 10 / radius 3px / padding 0 6px）を表示する。クリックすると `shell.openExternal()` で OS の既定ブラウザを開く（renderer 側でも `http(s):` を再チェックする二段構え）。表示条件は `apiTitle` / `taskTitle` のいずれが表示中でも常時表示（OSC タイトル表示中で issue リンクが消える場面でも PR ボタンは独立に出る）。`prUrl` を省略すると PR ボタンなし、空文字 `""` で既存 `prUrl` をクリア。`prUrl` のバリデーション違反は `400` を返す（`url` と完全同一規約）。`states.json` および `GET /api/states` のレスポンスに `apiPrUrl` フィールドを追加（後方互換のため既存フィールドは維持）（[#44](https://github.com/vektor-inc/vk-terminals/issues/44)）
- [ 機能追加 ] ペインのタスクタイトル行をドラッグして他ペインの上下左右にドロップすると、その方向に再分割して挿入できる機能を追加（タスクタイトル行に `cursor: grab` / `grabbing`、ドロップ予定領域を半透明アクセントカラーで塗りつぶす視覚フィードバック、中央 20% はデッドゾーンとして無効化、ペイン1枚状態ではドラッグ不可）（[#40](https://github.com/vektor-inc/vk-terminals/issues/40)）
- [ セキュリティ修正 ] `renderer/app.js` の `renderLeaf()` で `innerHTML` テンプレートリテラル経由でペインヘッダを組み立てる際、`cwd`（OS ファイルシステム由来）や `statusAriaLabel` などの動的文字列を属性値・テキスト内容にエスケープせず挿入していたため、ディレクトリ名に `"` や `<` を含むパスでヘッダ DOM が壊れ任意の HTML が注入されうる問題を修正（属性値用 `escAttr` / テキスト用 `escText` のエスケープヘルパーを導入し、`data-status` / `aria-label` / `pane-cwd` の `title` 属性とテキストノードに適用）（[#39](https://github.com/vektor-inc/vk-terminals/issues/39)）
- [ 不具合修正 ] 自動入力バッジ（`🤖 自動入力`）の自動非表示用 `setTimeout` のタイマー ID を保持していなかったため、短時間に複数回 `terminal:auto-input` イベントが発火すると先発タイマーが残ったままになり、後発の表示が想定の 3 秒より早く消える不具合を修正（[#38](https://github.com/vektor-inc/vk-terminals/issues/38)）
- [ 仕様変更 ] ペインを角丸カード状デザインに変更（`margin: 6px` ＋ `border-radius` を `.pane` / `.term-container` に付与、body 背景を `#333` に変更）。あわせて共通利用想定の CSS カスタムプロパティ `--vktm--border-radius--md` を導入
- [ デザイン不具合修正 ] ペイン下部に body 背景が透けて白い余白が表示される不具合を修正（xterm.js が文字グリッド整数倍でしか描画できないために `.term-container` の下端に残る隙間を、`.term-container` の背景にターミナルテーマ色 `#0d1117` を当てることで隠す）
- [ 不具合修正 ] 入力待ち（🟡 入力待ち）の検知漏れを修正。Claude Code の TUI 再描画や recap メッセージ、ウィンドウリサイズ起因のプロンプト枠再描画によって、確認文（例: 「ご確認をお願いします」）が直近行バッファ（旧: 15 行）から押し出されインジケータが点灯しなくなる不具合を修正（バッファを 80 行／8000 文字に拡張）。あわせて WAITING_PATTERNS に recap で多用される確認待ち表現（「承認待ち」「ご判断ください」「お待ちしています」「いただけたら〜委任/お願い」等）を追加
- [ デザイン不具合修正 ] ペイン上部ステータスインジケータ（issue #27）について、`.pane.drag-over` の緑（#3fb950）と衝突していた running 色を同系統に統一、idle ↔ 表示の切替で発生していた cwd 位置のジッタを `visibility: hidden` + `min-width` 予約で解消、`role="status" aria-live="polite"` と `aria-label` 動的更新で SR 対応、絵文字（🟢🟡）を `::before` で描画する 6×6 の currentColor ドットに置換、`.pane-badge` 共通クラスへ `.pane-status` / `.auto-input-badge` の共通プロパティを集約、`badge-pulse` の周期を `1.5s` に揃え `.pane.waiting` 枠と位相を同期するよう修正
- [ 機能追加 ] 入力待ち判定（WAITING_PATTERNS）に日本語パターンを追加。vk-kore など Claude が確認を求めて中断するケース（「ご確認をお願いします」「続行しますか」「進めてよろしい」「〜よろしいでしょうか」）と、PR 作成後のマージ判断委譲（「マージ判断」「マージ〜ご判断/お任せ/お願い」等）で「🟡 入力待ち」インジケータが点灯するように
- [ 機能追加 ] ペイン上部のタスクタイトル行に外部リンクを指定できるように変更。`POST /api/set-title` に `url` フィールド（任意・`http(s):` のみ・2048 文字以内）を追加し、API 由来タイトル（`apiTitle`）表示時かつ `url` が設定されているときに限り、タイトル全体を `<a>` 化（末尾に外部リンクマーク `↗` を表示）。クリックすると `shell.openExternal()` で OS の既定ブラウザを開く。`url` を省略すると従来通り URL なし表示、空文字 `""` で既存 URL をクリア。`url` のバリデーション違反は `400` を返す。`states.json` および `GET /api/states` のレスポンスに `apiUrl` フィールドを追加（後方互換のため既存フィールドは維持）
- [ その他 ] `main.js` と `renderer/app.js` に重複していた `stripAnsi` を `utils/stripAnsi.js` に共通化（用途別に表示用 `stripAnsiForDisplay` とパターンマッチング用 `stripAnsiForPattern` の 2 関数をエクスポート。正規表現は両方の意図を維持したまま据え置き）
- [ 機能追加 ] ペイン上部のヘッダ左側に動作ステータスインジケータ（🟢 実行中／🟡 入力待ち）を追加。PTY 出力中は緑、入力待ち（既存の WAITING_PATTERNS ヒット時）は黄、それ以外は非表示。`states.json` および `GET /api/states` のレスポンスに `status` フィールド（`'idle' | 'running' | 'waiting'`）を追加（既存 `waiting` フィールドは後方互換のため維持）
- [ 仕様変更 ] 旧 `.waiting-badge`（⚠ 待機中）を新ステータスインジケータに統合して削除。入力待ち表示は `🟡 入力待ち` バッジに一本化（`.pane.waiting` 枠の点滅アニメーションは引き続き動作）
- [ 機能追加 ] 上下分割されたペインを折り畳めるように変更。ヘッダの ▾ ボタン（折り畳み中は ▴）で展開・折り畳みを切り替え。折り畳み中はタスクタイトル行とヘッダのみ表示し、xterm 領域を隠して兄弟ペインを広げる（PTY プロセスは生存し続けるため、出力や waiting バッジは継続）
- [ 機能追加 ] 各ペイン上部に「タスクタイトル行」を追加。OSC 0 / OSC 2 のターミナルタイトル変更（例: `printf '\033]0;ビルド中\007'`）と HTTP API（`POST /api/set-title { termId, title }`）の両方から設定可能。空のときはタイトル行を非表示にして xterm 表示領域を圧迫しない
- [ 機能追加 ] ペインヘッダに上下左右の移動ボタン（◀ ▼ ▲ ▶）を追加。クリックで該当方向にある隣接ペインと位置を入れ替え（PTY セッションは維持・termId 紐付けも変わらない）
- [ 機能追加 ] 起動時 CLI フラグ `--no-claude`（`--plain` も同義）を追加。指定すると新規ペインで claude を自動起動せず素のシェルとして開く（`initialCommand` も送信しない）。`additionalPanes` 設定で個別に `noClaude: true` も指定可能
- [ 機能追加 ] HTTP API（`POST /api/new-pane`）のリクエストボディで `noClaude: true` を指定できるように変更（指定された場合、新規ペインで claude を自動起動せず素のシェルとして開く）
- [ 機能追加 ] HTTP API（`POST /api/new-pane`）のリクエストボディで `cwd` を指定できるように変更（指定があればそのディレクトリ、未指定ならホームディレクトリで新規ペインを開く）
- [ 仕様変更 ] ペインを分割した際、分割元のカレントディレクトリを継承せず常にホームディレクトリで開くよう変更（API 経由で `cwd` が明示された場合のみその場所で開く）
- [ 仕様変更 ] HTTP API（`POST /api/new-pane`）経由で新規ペインを作成する際、フォーカス中ペインではなく表示面積が一番大きいペインを対象に分割するよう変更
- [ 機能追加 ] 設定ファイル（`config.json`）に `additionalPanes` を追加。起動時に追加で開くペインを `cwd` 指定で複数枚作成できる（各ペインは指定ディレクトリで claude が立ち上がる）
- [ 仕様変更 ] HTTP API（`POST /api/new-pane`）経由で新規ペインを作成する際、対象ペインの長辺方向に分割するよう変更（横にだけ広がらず、縦横バランスよくグリッド状に増える挙動に）
- [ 不具合修正 ] 2 つ目以降のターミナルで信頼確認プロンプトが自動承認されず待機状態のままになる不具合を修正（Claude Code の新 UI 文言 "Enter to confirm" にも対応）
- [ 不具合修正 ] Claude Code フッターの "bypass permissions on" 表示によってターミナルが入力待ち状態として誤判定される不具合を修正
- [ 機能追加 ] HTTP API に `POST /api/new-pane` エンドポイントを追加（新規ペインを作成して termId を返す）
- [ 不具合修正 ] Claude の初期化が 4 秒以内に終わらない場合に initialCommand（起動時自動実行コマンド）が無視されてしまう不具合を、Claude のプロンプト（`? for shortcuts`）検知方式に変更して修正
- [ 不具合修正 ] 新規ディレクトリで起動した際の信頼確認プロンプト（`Do you trust the files in this folder?`）で待機して initialCommand が送信されない不具合を修正（Enter を自動送信して承認）
- [ 仕様変更 ] アプリ名を claude-terminals から vk-terminals に変更
- [ 仕様変更 ] 設定・データディレクトリを `~/.vk-terminals/` に変更（旧パス `~/.claude/terminals-config.json` も後方互換で読み込み）
- [ 機能追加 ] 各ターミナルの状態を `~/.vk-terminals/states.json` に定期書き出しする機能を追加
- [ 機能追加 ] ローカル HTTP API（port 13847）を追加し、外部からターミナルの状態取得・コマンド送信が可能に

## 1.3.0

- [ 機能追加 ] ファイル・フォルダをターミナルペインにドラッグ&ドロップするとカーソル位置に絶対パスを挿入する機能を追加（複数ファイルはスペース区切り、スペースを含むパスはシングルクォートで囲む）

## 1.2.0
- [ 機能追加 ] Shift+Enter で改行を送信できる機能を追加（Claude Code の keybindings.json 対応）

## 1.1.0
- [ 機能追加 ] 起動時に新バージョン（git タグ）があるか確認し、あれば自動で `git pull` して再起動を促す機能を追加
- [ デザイン不具合修正 ] ボタンのサイズ・文字サイズ・色を調整

## 1.0.0
- [ 機能追加 ] 起動時に自動実行するコマンドをユーザー設定ファイル（`~/.vk-terminals/config.json` または `config.json`）で指定できる機能を追加
