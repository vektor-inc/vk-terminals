# 相談ルームの応答記録

2026-12-24 に担当者自身が `/tmp/vk-room-786.*` で新しく作った、ツールを使わず OK とだけ返す会話から必要な構造を抽出した。Claude Code は `-p --setting-sources '' --tools '' --system-prompt ... --session-id <新規UUID>`、Codex は `exec --ignore-user-config --skip-git-repo-check --sandbox read-only` で実行した。

元記録の主系列の入力・attachment の連結・assistant の終了理由と、Codex の開始/終了イベント・利用者入力の構造だけを採用した。ID・本文をダミーに置換し、その他のフィールド・attachment の本文・環境情報・アカウント情報は含めない。利用者の既存会話からは採取していない。

追加の合流・圧縮・中断・サブ系列のケースは単体テストでこの形を変形したものであり、実機で各操作を再現した記録とは区別する。対話TUIの貼り付け表示は未検証。

C1 の思考行 → 本文行は、司が実記録150ファイルで数えた並び（本文のみ993件、思考→本文327件、思考のみ50件）をもとにダミーで作った。同じ message.id と end_turn を持つ行のケースは単体テストの受理表に保持する。実記録の本文は採取・表示・保存していない。

A22 の思考のみ（end_turn）→attachment:hook_success→system:stop_hook_summary→別ID本文は、司が最近の400ファイルで実測した並びをもとにダミーで作成した。実際の会話本文は含めない。
