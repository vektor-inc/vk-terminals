// 表の同じ定義を単体テストと実 IPC の確認で使い、検証条件のずれを防ぐ。
function tableDescriptor(targetPath) {
  return {
      title: 'issue #380 検証用',
      targetPath,
      tabs: [
        { id: 'ai', label: 'AI 設定' },
        {
          id: 'overview',
          label: '全体像',
          content: [
            { type: 'heading', text: '今の設定' },
            {
              type: 'table',
              caption: 'AI エンジン設定の現在値',
              columns: [
                { label: '今の入力値' },
                { label: '保存済みの値' },
                { label: '備考（横スクロール確認用）' },
              ],
              rows: [
                {
                  label: 'エンジン',
                  cells: [
                    { type: 'fieldValue', key: 'engine', map: [
                      { value: 'claude', label: 'Claude', tone: 'success' },
                      { value: 'codex', label: 'Codex', tone: 'info' },
                    ] },
                    { type: 'savedValue', key: 'engine' },
                  ],
                },
                {
                  label: 'モデル',
                  cells: [
                    { type: 'fieldValue', key: 'model' },
                    { type: 'savedValue', key: 'model' },
                  ],
                },
                {
                  label: 'API キー（マスク対象）',
                  cells: [
                    { type: 'fieldValue', key: 'apiKey' },
                    { type: 'savedValue', key: 'apiKey' },
                  ],
                },
                {
                  label: '隠し項目（常に非表示）',
                  cells: [
                    { type: 'fieldValue', key: 'hiddenNote' },
                    { type: 'savedValue', key: 'hiddenNote' },
                  ],
                },
                {
                  label: '同時実行数',
                  cells: [
                    { type: 'fieldValue', key: 'concurrency' },
                    { type: 'badge', tone: 'warning', text: '数値のみ' },
                  ],
                },
                {
                  label: '備考',
                  cells: [
                    'この行は常に同じ文字列です',
                    '',
                    // 列だけを意図的に長くして、表全体が .settings-tab-panel の実効幅
                    // （実測 522px）を超え、横スクロールが決定論的に発生するようにする。
                    'この列は横スクロールの動作確認用にわざと長くしてある説明テキストで、'
                      + '折り返さずに 1 行で表示されるため表全体の横幅を確実に広げます。',
                  ],
                },
              ],
            },
            {
              type: 'applyButton',
              label: 'すべて Claude に統一',
              confirmTemplate: '{count}件の設定を Claude 用の値に上書きします。今入力している内容は失われます。よろしいですか？',
              sets: [
                { key: 'engine', value: 'claude' },
                { key: 'model', value: 'claude-sonnet-5' },
                { key: 'apiKey', value: 'SHOULD-NOT-BE-WRITTEN' },
                { key: 'hiddenNote', value: 'SHOULD-NOT-BE-WRITTEN' },
                { key: 'concurrency', value: 'abc' },
              ],
            },
            {
              type: 'applyButton',
              label: 'すべて Codex に統一（危険色）',
              confirmTemplate: '{count}件の設定を Codex 用の値に上書きします。今入力している内容は失われます。よろしいですか？',
              danger: true,
              sets: [
                { key: 'engine', value: 'codex' },
                { key: 'model', value: 'gpt-5.5-codex' },
              ],
            },
          ],
        },
      ],
      groups: [
        {
          tab: 'ai',
          label: 'AI',
          fields: [
            { key: 'engine', label: 'エンジン', type: 'select', default: 'claude', options: [
              { value: 'claude', label: 'Claude' },
              { value: 'codex', label: 'Codex' },
            ] },
            { key: 'model', label: 'モデル', type: 'text', default: '',
              disabledWhen: { key: 'engine', value: 'codex' },
              disabledReason: 'Codex 選択中は変更できません。' },
            { key: 'apiKey', label: 'API キー', type: 'password', default: '' },
            { key: 'hiddenNote', label: '隠し項目', type: 'text', default: '',
              visibleWhen: { key: 'engine', value: '__never__' } },
            { key: 'concurrency', label: '同時実行数', type: 'number', default: '' },
          ],
        },
      ],
    };
}

function applyDescriptor(targetPath) {
  return {
      title: '一括切り替えボタンのテスト',
      targetPath,
      tabs: [
        {
          id: 'main',
          label: 'メイン',
          content: [
            { type: 'heading', text: '一括切り替え' },
            {
              type: 'applyButton',
              label: 'AB切替',
              confirmTemplate: '{count}件の設定を上書きします。よろしいですか？',
              sets: [
                { key: 'targetA', value: 'a-final' },
                { key: 'targetB', value: 'b-final' },
              ],
            },
            {
              type: 'applyButton',
              label: '対象外テスト切替',
              confirmTemplate: '{count}件の設定を上書きします。よろしいですか？',
              sets: [
                { key: 'targetA', value: 'excluded-test-a' },
                { key: 'targetDisabled', value: 'BAD' },
                { key: 'targetHidden', value: 'BAD' },
                { key: 'targetPassword', value: 'BAD' },
                { key: 'targetNumber', value: 'abc' },
              ],
            },
          ],
        },
      ],
      groups: [
        {
          tab: 'main',
          label: '項目',
          fields: [
            { key: 'controlField', label: '制御', type: 'select', default: 'x', options: [
              { value: 'x', label: 'X' },
              { value: 'y', label: 'Y' },
            ] },
            { key: 'targetA', label: '対象A', type: 'text', default: '' },
            { key: 'targetB', label: '対象B', type: 'text', default: '' },
            { key: 'targetDisabled', label: '無効化中の対象', type: 'text', default: '',
              disabledWhen: { key: 'controlField', value: 'x' },
              disabledReason: 'X 選択中は変更できません。' },
            { key: 'targetHidden', label: '非表示の対象', type: 'text', default: '',
              visibleWhen: { key: 'controlField', value: 'x', hide: true } },
            { key: 'targetPassword', label: 'パスワード対象', type: 'password', default: '' },
            { key: 'targetNumber', label: '数値対象', type: 'number', default: '' },
          ],
        },
      ],
    };
}

module.exports = { tableDescriptor, applyDescriptor };
