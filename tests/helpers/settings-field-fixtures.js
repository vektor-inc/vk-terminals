// 同じ初期値と条件定義を使い、表示・検証・保存の単体テスト間で条件をそろえる。
async function installVisibilityDescriptor(win) {
  await win.evaluate(() => {
    const vkIpc = window.VKIpc;
    const desc = {
      available: true,
      title: 'テスト設定',
      note: '',
      targetPath: '/tmp/mock-settings.json',
      appVersion: '0.0.0-test',
      groups: [{
        label: '基本',
        fields: [
          // 制御フィールド（select）。この値に応じて依存行の表示が切り替わる。
          {
            key: 'confirmClose',
            label: 'ペインを閉じる時の確認ダイアログ',
            type: 'select',
            options: [
              { value: 'busy', label: '実行中・入力待ちの場合は表示（既定）' },
              { value: 'always', label: '常に表示' },
              { value: 'never', label: '確認なし' },
            ],
          },
          // 依存フィールド1（text）。confirmClose が never のとき隠れる。
          {
            key: 'initialCommand',
            label: '初期コマンド',
            type: 'text',
            visibleWhen: { key: 'confirmClose', value: 'never', hide: true },
          },
          // 依存フィールド2（pattern 付き text）。confirmClose が never のとき隠れる。
          // 非表示時は pattern 検証がスキップされることの確認用。
          {
            key: 'depPattern',
            label: 'owner/repo 形式',
            type: 'text',
            pattern: '^[^/\\s]+/[^/\\s]+$',
            invalidMessage: 'owner/repo の形式で入力してください',
            visibleWhen: { key: 'confirmClose', value: 'never', hide: true },
          },
          // combo と disabledWhen の統合確認用。Codex 選択中は値を保持したまま無効化する。
          {
            key: 'engine',
            label: 'AI エンジン',
            type: 'select',
            options: [
              { value: 'claude', label: 'Claude Code' },
              { value: 'codex', label: 'Codex' },
            ],
          },
          {
            key: 'model',
            label: 'モデル',
            type: 'combo',
            placeholder: '例: gpt-5.6-sol',
            options: [
              // 不正候補が混ざっても datalist 描画を止めず、候補一覧から除外する。
              null,
              { value: '', label: '' },
              { value: 'auto', label: '自動' },
              { value: 'gpt-5.6-sol', label: 'GPT-5.6 Sol' },
              { value: 'gpt-5.5', label: 'GPT-5.5' },
            ],
            pattern: '^[A-Za-z0-9][A-Za-z0-9._\\-]{0,63}$',
            invalidMessage: 'モデル名の形式が正しくありません',
            disabledWhen: { key: 'engine', value: 'codex' },
            disabledReason: 'Codex のモデル設定は現在の構成では変更できません。',
          },
          {
            // select の無効状態でも選択変更キーを遮断できることの確認用。
            key: 'preset',
            label: '実行プリセット',
            type: 'select',
            options: [
              { value: 'compact', label: 'コンパクト' },
              { value: 'balanced', label: 'バランス' },
              { value: 'thorough', label: '詳細' },
            ],
            disabledWhen: { key: 'engine', value: 'codex' },
            disabledReason: 'Codex では実行プリセットを変更できません。',
          },
        ],
      }],
      values: {
        confirmClose: 'busy',
        initialCommand: '',
        depPattern: '',
        engine: 'codex',
        model: '保存済み value',
        preset: 'balanced',
      },
    };
    window.__savedPayloads = [];
    vkIpc.invoke = (channel, payload) => {
      if (channel === 'settings:describe') return Promise.resolve(desc);
      if (channel === 'settings:save') {
        window.__savedPayloads.push(payload);
        Object.assign(desc.values, payload);
        return Promise.resolve({ ok: true, writtenKeys: Object.keys(payload) });
      }
      return Promise.resolve(null);
    };
  });
}

function descriptorWithLinesFields(targetPath) {
  return {
    available: true,
    title: 'lines フィールド文字列値の検証',
    note: '保存後に反映されます。',
    targetPath,
    appVersion: '0.0.0-test',
    groups: [{
      label: '検索パス',
      fields: [
        { key: 'stringPaths', label: '文字列で保存された検索パス', type: 'lines' },
        { key: 'arrayPaths', label: '配列で保存された検索パス', type: 'lines' },
        { key: 'xssPaths', label: 'エスケープ確認用パス', type: 'lines' },
      ],
    }],
    values: {
      // 設定ファイルに workspace.search_paths を文字列で直接書いたケースの再現。
      stringPaths: '/a\n/b',
      arrayPaths: ['/x', '/y'],
      // textarea を早期に閉じて後続の <script> をノードとして生やそうとする値。
      xssPaths: '</textarea><script>1</script>',
    },
  };
}

module.exports = { installVisibilityDescriptor, descriptorWithLinesFields };
