'use strict';

/** 状態には理由コードと行動できる文言を渡し、内部の例外はログだけに残す。 */
function residentMessage(reason, engine) {
  const name = engine === 'codex' ? 'Codex' : 'Claude Code';
  switch (reason) {
    case 'cli-missing': return `${name} が見つかりません。インストールと PATH を確認してから、サイドバーの「再開」を押してください。`;
    case 'restriction-unconfirmed': return 'Codex の操作の制限を確認できないため、起動しませんでした。Codex の設定（組織の管理設定を含む）と CLI の版を確かめてから、サイドバーの「再開」を押してください。';
    case 'claude-outdated': return 'Claude Code が古いため起動できません。最新版に更新してから、サイドバーの「再開」を押してください。';
    case 'duplicate-panes': return '同じ定義のペインが複数見つかりました。この定義を削除して保存し、アプリを起動し直してから定義を作り直してください。';
    case 'ticket-mismatch': return '前回のペインの記録が壊れているか食い違っているため、引き継げません。定義の役割などを控えてから削除して保存すると、残っているペインは通常のペインとして表示されます。そのあと、定義を作り直してください。';
    case 'holder-unreachable': return '前回のペインが残っている tmux に接続できないため、起動を待っています。ほかのペインの作業を終えてから、アプリを起動し直してください。直らないときは、パソコンを再起動してください。';
    case 'pane-unconfirmed': return '前のペインが終了したか確認できないため、起動を待っています。自動でやり直しています。しばらく待っても直らないときは、アプリを起動し直してください。';
    case 'record-corrupt': return '常駐エージェントの実行記録が壊れています。この定義を削除して、作り直してください。';
    case 'ownership-mismatch': return '前回のペインを確認できません。サイドバーの「再開」でもう一度確認し、直らないときはアプリを起動し直してください。';
    case 'restore-failed': return '前回のペインを引き継げませんでした。自動でやり直しています。しばらく待っても直らないときは、アプリを起動し直してください。定義の編集と削除はできます。';
    case 'stop-failed': return '停止できませんでした。自動でやり直しています。しばらく待っても直らないときは、アプリを起動し直してください。';
    case 'conversation-missing': return '会話を引き継げず、元の会話を開き直そうとしましたが、元の会話の記録が見つかりません。新しい会話で始めるときは、サイドバーの「再開」を押してください。';
    case 'cli-exited': return `${name} が終了しました。起動が繰り返し止まる場合は定義を直して保存するか、CLI を更新してから、サイドバーの「再開」を押してください。`;
    default: return '常駐エージェントの起動を確認できません。定義を確かめて保存するか、CLI を確認してから、サイドバーの「再開」を押してください。';
  }
}
function residentError(reason, detail) {
  return Object.assign(new Error(detail), { reason });
}
module.exports = { residentMessage, residentError };
