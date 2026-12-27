'use strict';

// 宣言的ウィジェット（tasks-widget.json）契約の共有ロジック（utils/widgetContract.js）の単体テスト。
// docs/tasks-widget-schema.md（vk-orchestrator）に対する描画側の純粋ロジックを検証する。

const test = require('node:test');
const assert = require('node:assert/strict');

const contract = require('../utils/widgetContract');

// 最小限の正常系ウィジェット（raw 相当）を組み立てるヘルパー。
function baseRawWidget(overrides) {
  return Object.assign({
    schemaVersion: 1,
    kind: 'task-list',
    lang: 'ja',
    updatedAt: '2026-07-21T00:00:00.000Z',
    viewer: 'octocat',
    staleThresholdMs: 120000,
    emptyText: 'タスクはありません',
    groups: [],
  }, overrides || {});
}

test('sanitizeWidget: kind が task-list 以外なら null（描画しない）', () => {
  assert.equal(contract.sanitizeWidget(baseRawWidget({ kind: 'other' })), null);
  assert.equal(contract.sanitizeWidget(null), null);
  assert.equal(contract.sanitizeWidget([]), null);
});

test('sanitizeWidget: トップレベルを正規化し既定を補う', () => {
  const w = contract.sanitizeWidget(baseRawWidget({ staleThresholdMs: 0, viewer: '  ' }));
  assert.equal(w.kind, 'task-list');
  assert.equal(w.lang, 'ja');
  // 0 は不正としてフォールバック既定へ寄せる。
  assert.equal(w.staleThresholdMs, contract.DEFAULT_STALE_THRESHOLD_MS);
  // 空白のみ viewer は null。
  assert.equal(w.viewer, null);
});

test('sanitizeWidget: 未知 tone はそのまま保持し、描画側で toneOrDefault が neutral へ寄せる', () => {
  const w = contract.sanitizeWidget(baseRawWidget({
    groups: [{ id: 'x', label: 'X', tone: 'bogus', items: [] }],
  }));
  assert.equal(w.groups[0].tone, 'bogus');
  assert.equal(contract.toneOrDefault(w.groups[0].tone), 'neutral');
  assert.equal(contract.toneOrDefault('warning'), 'warning');
});

test('sanitizeWidget: 未知フィールド（action/field/rel）は落とす（前方互換）', () => {
  const w = contract.sanitizeWidget(baseRawWidget({
    groups: [{
      id: 'in-progress', label: '実行中', tone: 'progress', items: [{
        id: '10', title: 'T', editable: true,
        links: [
          { rel: 'queue', url: 'https://example.com/issues/10', label: 'queue' },
          { rel: 'unknown', url: 'https://example.com/x', label: 'x' },
        ],
        controls: [
          { type: 'select', field: 'status', label: 'ステータス', current: 'in-progress', options: [
            { value: 'in-progress', label: '実行中' },
            { value: 'done', label: '完了', command: { action: 'set-status', taskId: '10', to: 'done', expected: 'in-progress' } },
          ] },
          { type: 'select', field: 'bogus', label: 'x', current: 'a', options: [{ value: 'a', label: 'a' }] },
          { type: 'menu', field: 'status', label: 'x', current: 'a', options: [{ value: 'a', label: 'a' }] },
        ],
      }],
    }],
  }));
  const item = w.groups[0].items[0];
  // 未知 rel のリンクは落ちる。
  assert.equal(item.links.length, 1);
  assert.equal(item.links[0].rel, 'queue');
  // 未知 field / 未知 type のコントロールは落ちる。
  assert.equal(item.controls.length, 1);
  assert.equal(item.controls[0].field, 'status');
});

test('sanitizeWidget: http(s) 以外の URL は落とす（二重防御）', () => {
  const w = contract.sanitizeWidget(baseRawWidget({
    groups: [{ id: 'g', label: 'G', tone: 'info', items: [{
      id: '1', title: 'T', editable: false, links: [
        { rel: 'queue', url: 'javascript:alert(1)', label: 'x' },
        { rel: 'pr', url: 'https://example.com/pr/1', label: 'pr' },
      ],
    }] }],
  }));
  const item = w.groups[0].items[0];
  assert.equal(item.links.length, 1);
  assert.equal(item.links[0].url, 'https://example.com/pr/1');
});

test('sanitizeWidget: editable=false のアイテムは controls を持たない', () => {
  const w = contract.sanitizeWidget(baseRawWidget({
    groups: [{ id: 'done', label: '完了', tone: 'neutral', items: [{
      id: '2', title: 'done task', editable: false,
      controls: [{ type: 'select', field: 'status', label: 's', current: 'done', options: [{ value: 'done', label: '完了' }] }],
    }] }],
  }));
  assert.equal(w.groups[0].items[0].controls.length, 0);
});

test('sanitizeWidget: automerge の select コントロールを保持する', () => {
  const w = contract.sanitizeWidget(baseRawWidget({
    groups: [{ id: 'ready', label: '準備完了', tone: 'info', items: [{
      id: '254', title: 'automerge task', editable: true,
      controls: [{
        type: 'select',
        field: 'automerge',
        label: '自動マージ',
        ariaLabel: '自動マージを選択',
        current: 'disabled',
        options: [
          { value: 'disabled', label: 'しない' },
          { value: 'enabled', label: 'する', command: { action: 'set-automerge', taskId: '254', to: 'enabled', expected: 'disabled' } },
        ],
      }],
    }] }],
  }));
  const control = w.groups[0].items[0].controls[0];
  assert.equal(control.field, 'automerge');
  assert.equal(control.type, 'select');
  assert.equal(control.options[1].command.action, 'set-automerge');
});

test('sanitizeWidget: reviewCoderabbit / reviewCodeReview の select コントロールを保持する', () => {
  const w = contract.sanitizeWidget(baseRawWidget({
    groups: [{ id: 'ready', label: '準備完了', tone: 'info', items: [{
      id: '254', title: 'review task', editable: true,
      controls: [
        {
          type: 'select',
          field: 'reviewCoderabbit',
          label: 'CodeRabbit レビュー',
          ariaLabel: 'CodeRabbit レビューを選択',
          current: 'disabled',
          options: [
            { value: 'disabled', label: 'しない' },
            { value: 'enabled', label: 'する', command: { action: 'set-review-coderabbit', taskId: '254', to: 'enabled', expected: 'disabled' } },
          ],
        },
        {
          type: 'select',
          field: 'reviewCodeReview',
          label: 'コードレビュー',
          ariaLabel: 'コードレビューを選択',
          current: 'disabled',
          options: [
            { value: 'disabled', label: 'しない' },
            { value: 'enabled', label: 'する', command: { action: 'set-review-code-review', taskId: '254', to: 'enabled', expected: 'disabled' } },
          ],
        },
      ],
    }] }],
  }));
  const controls = w.groups[0].items[0].controls;
  assert.equal(controls[0].field, 'reviewCoderabbit');
  assert.equal(controls[0].type, 'select');
  assert.equal(controls[0].options[1].command.action, 'set-review-coderabbit');
  assert.equal(controls[1].field, 'reviewCodeReview');
  assert.equal(controls[1].type, 'select');
  assert.equal(controls[1].options[1].command.action, 'set-review-code-review');
});

test('sanitizeWidget: reviewUx / reviewSecurity / reviewE2e の select コントロールを保持する', () => {
  const reviewFields = [
    ['reviewUx', 'set-review-ux'],
    ['reviewSecurity', 'set-review-security'],
    ['reviewE2e', 'set-review-e2e'],
  ];
  const w = contract.sanitizeWidget(baseRawWidget({
    groups: [{ id: 'ready', label: '準備完了', tone: 'info', items: [{
      id: '404', title: 'review task', editable: true,
      controls: reviewFields.map(([field, action]) => ({
        type: 'select',
        field,
        label: field,
        current: 'auto',
        options: [
          { value: 'auto', label: '自動' },
          { value: 'skip', label: 'スキップする', command: { action, taskId: '404', to: 'skip', expected: 'auto' } },
        ],
      })),
    }] }],
  }));
  const controls = w.groups[0].items[0].controls;
  assert.deepEqual(controls.map((control) => control.field), reviewFields.map(([field]) => field));
  assert.deepEqual(controls.map((control) => control.options[1].command.action), reviewFields.map(([, action]) => action));
  assert.deepEqual(controls.map((control) => control.options.map((option) => option.value)), [
    ['auto', 'skip'],
    ['auto', 'skip'],
    ['auto', 'skip'],
  ]);
});

test('sanitizeWidget: 実際に使う 10 件のコントロールをすべて保持する', () => {
  const fields = ['status', 'priority', 'sequential', 'automerge', 'specModel', 'reviewUx', 'reviewSecurity', 'reviewE2e', 'reviewCodeReview', 'reviewCoderabbit'];
  const w = contract.sanitizeWidget(baseRawWidget({
    groups: [{ id: 'ready', label: '準備完了', tone: 'info', items: [{
      id: '404', title: 'controls task', editable: true,
      controls: fields.map((field) => ({
        type: 'select', field, label: field, current: 'auto',
        options: [{ value: 'auto', label: '自動' }],
      })),
    }] }],
  }));
  assert.deepEqual(w.groups[0].items[0].controls.map((control) => control.field), fields);
});

test('sanitizeWidget: controls は上限 20 件まで保持し超過分を捨てる', () => {
  assert.equal(contract.LIMITS.controls, 20);
  const controls = Array.from({ length: contract.LIMITS.controls + 1 }, (_, index) => ({
    type: 'select', field: 'status', label: `control-${index}`, current: 'ready',
    options: [{ value: 'ready', label: '実行待ち' }],
  }));
  const w = contract.sanitizeWidget(baseRawWidget({
    groups: [{ id: 'ready', label: '準備完了', tone: 'info', items: [{
      id: '404', title: 'controls limit task', editable: true, controls,
    }] }],
  }));
  const sanitizedControls = w.groups[0].items[0].controls;
  assert.equal(sanitizedControls.length, contract.LIMITS.controls);
  assert.deepEqual(
    sanitizedControls.map((control) => control.label),
    controls.slice(0, contract.LIMITS.controls).map((control) => control.label),
  );
});

test('sanitizeWidget: specModel の select コントロールを保持する', () => {
  const w = contract.sanitizeWidget(baseRawWidget({
    groups: [{ id: 'ready', label: '準備完了', tone: 'info', items: [{
      id: '254', title: 'spec model task', editable: true,
      controls: [{
        type: 'select',
        field: 'specModel',
        label: '仕様検討モデル',
        ariaLabel: '仕様検討モデルを選択',
        current: 'inherit',
        options: [
          { value: 'inherit', label: '継承' },
          { value: 'high', label: '高', command: { action: 'set-spec-model', taskId: '254', to: 'high', expected: 'inherit' } },
          { value: 'mid', label: '中', command: { action: 'set-spec-model', taskId: '254', to: 'mid', expected: 'inherit' } },
          { value: 'low', label: '低', command: { action: 'set-spec-model', taskId: '254', to: 'low', expected: 'inherit' } },
        ],
      }],
    }] }],
  }));
  const control = w.groups[0].items[0].controls[0];
  assert.equal(control.field, 'specModel');
  assert.equal(control.type, 'select');
  assert.equal(control.options[1].command.action, 'set-spec-model');
});

test('sanitizeWidget: mainEngine の select コントロールを保持する（disabled + disabledReason 付きの選択肢を含む）', () => {
  const w = contract.sanitizeWidget(baseRawWidget({
    groups: [{ id: 'ready', label: '準備完了', tone: 'info', items: [{
      id: '473', title: 'main engine task', editable: true,
      controls: [{
        type: 'select',
        field: 'mainEngine',
        label: 'メイン',
        ariaLabel: 'エージェントエンジン（メイン）を選択',
        current: 'inherit',
        options: [
          { value: 'inherit', label: '継承' },
          { value: 'claude', label: 'Claude Code', command: { action: 'set-main-engine', taskId: '473', to: 'claude', expected: 'inherit' } },
          { value: 'codex', label: 'Codex', disabled: true, disabledReason: 'Codex は現在の構成では使えません。', command: { action: 'set-main-engine', taskId: '473', to: 'codex', expected: 'inherit' } },
        ],
      }],
    }] }],
  }));
  const control = w.groups[0].items[0].controls[0];
  assert.equal(control.field, 'mainEngine');
  assert.equal(control.type, 'select');
  assert.equal(control.options[1].command.action, 'set-main-engine');
  assert.equal(control.options[2].disabled, true);
  assert.equal(control.options[2].disabledReason, 'Codex は現在の構成では使えません。');
  // disabled の選択肢には command が付かない契約。
  assert.equal(control.options[2].command, undefined);
});

test('sanitizeWidget: control.section は id / label を保持する（issue #389）', () => {
  const w = contract.sanitizeWidget(baseRawWidget({
    groups: [{ id: 'ready', label: '準備完了', tone: 'info', items: [{
      id: '254', title: 'review task', editable: true,
      controls: [{
        type: 'select',
        field: 'reviewCodeReview',
        label: 'コードレビュー',
        current: 'disabled',
        section: { id: 'review', label: 'レビュー' },
        options: [{ value: 'disabled', label: 'しない' }],
      }],
    }] }],
  }));
  const control = w.groups[0].items[0].controls[0];
  assert.deepEqual(control.section, { id: 'review', label: 'レビュー' });
});

test('sanitizeWidget: control.section.id が無い／文字列でない場合は section 自体を無視する', () => {
  const w = contract.sanitizeWidget(baseRawWidget({
    groups: [{ id: 'ready', label: '準備完了', tone: 'info', items: [{
      id: '254', title: 'review task', editable: true,
      controls: [
        {
          type: 'select', field: 'status', label: 'ステータス', current: 'ready',
          section: { label: 'id なし' },
          options: [{ value: 'ready', label: '実行待ち' }],
        },
        {
          type: 'select', field: 'priority', label: '優先度', current: 'medium',
          section: { id: 42, label: 'id が数値' },
          options: [{ value: 'medium', label: '中' }],
        },
      ],
    }] }],
  }));
  const controls = w.groups[0].items[0].controls;
  assert.equal(Object.prototype.hasOwnProperty.call(controls[0], 'section'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(controls[1], 'section'), false);
});

test('sanitizeWidget: control.section が無い宣言（旧 VK Orchestrator）では section を持たない', () => {
  const w = contract.sanitizeWidget(baseRawWidget({
    groups: [{ id: 'ready', label: '準備完了', tone: 'info', items: [{
      id: '254', title: 'task', editable: true,
      controls: [{ type: 'select', field: 'status', label: 'ステータス', current: 'ready', options: [{ value: 'ready', label: '実行待ち' }] }],
    }] }],
  }));
  assert.equal(Object.prototype.hasOwnProperty.call(w.groups[0].items[0].controls[0], 'section'), false);
});

test('sanitizeWidget: emphasis は attention のみ、それ以外は無視', () => {
  const w = contract.sanitizeWidget(baseRawWidget({
    groups: [{ id: 'g', label: 'G', tone: 'warning', items: [
      { id: '1', title: 'a', editable: false, emphasis: 'attention' },
      { id: '2', title: 'b', editable: false, emphasis: 'loud' },
    ] }],
  }));
  assert.equal(w.groups[0].items[0].emphasis, 'attention');
  assert.equal(Object.prototype.hasOwnProperty.call(w.groups[0].items[1], 'emphasis'), false);
});

test('sanitizeWidget: 文字長を上限でクランプする', () => {
  const long = 'あ'.repeat(contract.LIMITS.text + 50);
  const w = contract.sanitizeWidget(baseRawWidget({
    groups: [{ id: 'g', label: long, tone: 'info', items: [] }],
  }));
  assert.equal(w.groups[0].label.length, contract.LIMITS.text);
});

test('isWidgetStale: null / updatedAt 無し / 閾値超過は true', () => {
  assert.equal(contract.isWidgetStale(null), true);
  assert.equal(contract.isWidgetStale({ updatedAt: null, staleThresholdMs: 1000 }), true);
  const now = Date.parse('2026-07-21T00:05:00.000Z');
  assert.equal(contract.isWidgetStale({ updatedAt: '2026-07-21T00:00:00.000Z', staleThresholdMs: 120000 }, { now }), true);
  assert.equal(contract.isWidgetStale({ updatedAt: '2026-07-21T00:04:59.000Z', staleThresholdMs: 120000 }, { now }), false);
});

test('buildCommandLine: 断片に id / requestedAt を付与する。不正断片は null', () => {
  const line = contract.buildCommandLine(
    { action: 'set-status', taskId: '139', to: 'awaiting-approval', expected: 'ready', id: 'IGNORED', requestedAt: 'IGNORED' },
    { id: 'uuid-1', requestedAt: '2026-07-21T00:00:00.000Z' },
  );
  assert.deepEqual(line, {
    id: 'uuid-1',
    taskId: '139',
    action: 'set-status',
    to: 'awaiting-approval',
    expected: 'ready',
    requestedAt: '2026-07-21T00:00:00.000Z',
  });
  // 未知 action は null。
  assert.equal(contract.buildCommandLine({ action: 'delete', taskId: '1', to: 'x', expected: 'y' }, { id: 'i', requestedAt: 'r' }), null);
  // taskId 欠落は null。
  assert.equal(contract.buildCommandLine({ action: 'set-status', to: 'x', expected: 'y' }, { id: 'i', requestedAt: 'r' }), null);
});

test('sanitizeCommand: set-automerge の単一コマンドを保持する', () => {
  assert.deepEqual(contract.sanitizeCommand({
    action: 'set-automerge',
    taskId: '254',
    to: 'enabled',
    expected: 'disabled',
  }), {
    action: 'set-automerge',
    taskId: '254',
    to: 'enabled',
    expected: 'disabled',
  });
});

test('sanitizeCommand: set-review-coderabbit / set-review-code-review の単一コマンドを保持する', () => {
  assert.deepEqual(contract.sanitizeCommand({
    action: 'set-review-coderabbit',
    taskId: '254',
    to: 'enabled',
    expected: 'disabled',
  }), {
    action: 'set-review-coderabbit',
    taskId: '254',
    to: 'enabled',
    expected: 'disabled',
  });
  assert.deepEqual(contract.sanitizeCommand({
    action: 'set-review-code-review',
    taskId: '254',
    to: 'enabled',
    expected: 'disabled',
  }), {
    action: 'set-review-code-review',
    taskId: '254',
    to: 'enabled',
    expected: 'disabled',
  });
});

test('sanitizeCommand: set-review-ux / set-review-security / set-review-e2e の単一コマンドを保持する', () => {
  for (const action of ['set-review-ux', 'set-review-security', 'set-review-e2e']) {
    assert.deepEqual(contract.sanitizeCommand({
      action,
      taskId: '404',
      to: 'skip',
      expected: 'auto',
    }), {
      action,
      taskId: '404',
      to: 'skip',
      expected: 'auto',
    });
  }
});

test('sanitizeCommand: set-spec-model の単一コマンドを保持する', () => {
  assert.deepEqual(contract.sanitizeCommand({
    action: 'set-spec-model',
    taskId: '254',
    to: 'high',
    expected: 'inherit',
  }), {
    action: 'set-spec-model',
    taskId: '254',
    to: 'high',
    expected: 'inherit',
  });
});

test('sanitizeCommand: set-main-engine の単一コマンドを保持する', () => {
  assert.deepEqual(contract.sanitizeCommand({
    action: 'set-main-engine',
    taskId: '473',
    to: 'codex',
    expected: 'inherit',
  }), {
    action: 'set-main-engine',
    taskId: '473',
    to: 'codex',
    expected: 'inherit',
  });
});

test('buildBatchCommandLine: apply-batch 断片に id / requestedAt を付与し ops を保持する', () => {
  const line = contract.buildBatchCommandLine(
    {
      action: 'apply-batch',
      taskId: '139',
      ops: [
        { action: 'set-priority', taskId: 'IGNORED', to: 'high', expected: 'medium' },
        { action: 'set-status', to: 'awaiting-approval', expected: 'ready' },
      ],
      id: 'IGNORED',
      requestedAt: 'IGNORED',
    },
    { id: 'uuid-batch', requestedAt: '2026-07-21T00:00:00.000Z' },
  );
  assert.deepEqual(line, {
    id: 'uuid-batch',
    taskId: '139',
    action: 'apply-batch',
    ops: [
      { action: 'set-priority', to: 'high', expected: 'medium' },
      { action: 'set-status', to: 'awaiting-approval', expected: 'ready' },
    ],
    requestedAt: '2026-07-21T00:00:00.000Z',
  });
});

test('sanitizeBatchCommand: apply-batch の ops に set-automerge を保持する', () => {
  assert.deepEqual(contract.sanitizeBatchCommand({
    action: 'apply-batch',
    taskId: '254',
    ops: [
      { action: 'set-status', to: 'awaiting-approval', expected: 'ready' },
      { action: 'set-automerge', to: 'enabled', expected: 'disabled' },
    ],
  }), {
    action: 'apply-batch',
    taskId: '254',
    ops: [
      { action: 'set-status', to: 'awaiting-approval', expected: 'ready' },
      { action: 'set-automerge', to: 'enabled', expected: 'disabled' },
    ],
  });
});

test('sanitizeBatchCommand: apply-batch の ops に set-review-coderabbit / set-review-code-review を保持する', () => {
  assert.deepEqual(contract.sanitizeBatchCommand({
    action: 'apply-batch',
    taskId: '254',
    ops: [
      { action: 'set-review-coderabbit', to: 'enabled', expected: 'disabled' },
      { action: 'set-review-code-review', to: 'enabled', expected: 'disabled' },
    ],
  }), {
    action: 'apply-batch',
    taskId: '254',
    ops: [
      { action: 'set-review-coderabbit', to: 'enabled', expected: 'disabled' },
      { action: 'set-review-code-review', to: 'enabled', expected: 'disabled' },
    ],
  });
});

test('sanitizeBatchCommand: apply-batch の ops に set-review-ux / set-review-security / set-review-e2e を保持する', () => {
  const ops = ['set-review-ux', 'set-review-security', 'set-review-e2e'].map((action) => ({
    action, to: 'skip', expected: 'auto',
  }));
  assert.deepEqual(contract.sanitizeBatchCommand({
    action: 'apply-batch',
    taskId: '404',
    ops,
  }), {
    action: 'apply-batch',
    taskId: '404',
    ops,
  });
});

test('sanitizeBatchCommand: apply-batch の ops に set-spec-model を含められる', () => {
  assert.deepEqual(contract.sanitizeBatchCommand({
    action: 'apply-batch',
    taskId: '254',
    ops: [
      { action: 'set-status', to: 'awaiting-approval', expected: 'ready' },
      { action: 'set-spec-model', to: 'mid', expected: 'inherit' },
    ],
  }), {
    action: 'apply-batch',
    taskId: '254',
    ops: [
      { action: 'set-status', to: 'awaiting-approval', expected: 'ready' },
      { action: 'set-spec-model', to: 'mid', expected: 'inherit' },
    ],
  });
});

test('sanitizeBatchCommand: apply-batch の ops に set-main-engine を含められる', () => {
  assert.deepEqual(contract.sanitizeBatchCommand({
    action: 'apply-batch',
    taskId: '473',
    ops: [
      { action: 'set-status', to: 'awaiting-approval', expected: 'ready' },
      { action: 'set-main-engine', to: 'claude', expected: 'inherit' },
    ],
  }), {
    action: 'apply-batch',
    taskId: '473',
    ops: [
      { action: 'set-status', to: 'awaiting-approval', expected: 'ready' },
      { action: 'set-main-engine', to: 'claude', expected: 'inherit' },
    ],
  });
});

test('sanitizeBatchCommand: ops 空・重複 action・未対応 action は null', () => {
  assert.equal(contract.sanitizeBatchCommand({ action: 'apply-batch', taskId: '1', ops: [] }), null);
  assert.equal(contract.sanitizeBatchCommand({ action: 'apply-batch', taskId: '1', ops: [
    { action: 'set-status', to: 'a', expected: 'b' },
    { action: 'set-status', to: 'c', expected: 'd' },
  ] }), null);
  assert.equal(contract.sanitizeBatchCommand({ action: 'apply-batch', taskId: '1', ops: [
    { action: 'delete', to: 'a', expected: 'b' },
  ] }), null);
});

test('sanitizeBatchCommand: op 内 taskId は無視し、prototype 経由の action は拒否する', () => {
  const sanitizedBatch = contract.sanitizeBatchCommand({
    action: 'apply-batch',
    taskId: '1',
    ops: [{ action: 'set-sequential', taskId: 'IGNORED', to: 'sequential', expected: 'parallel' }],
  });
  assert.deepEqual(sanitizedBatch, {
    action: 'apply-batch',
    taskId: '1',
    ops: [{ action: 'set-sequential', to: 'sequential', expected: 'parallel' }],
  });

  const inheritedOp = Object.create({ action: 'set-status' });
  inheritedOp.to = 'done';
  inheritedOp.expected = 'ready';
  assert.equal(contract.sanitizeBatchCommand({ action: 'apply-batch', taskId: '1', ops: [inheritedOp] }), null);
});

test('deriveAssigneeFilterOptions: 固定 self/all + 担当者ソート + 担当なし', () => {
  const w = contract.sanitizeWidget(baseRawWidget({
    groups: [{ id: 'g', label: 'G', tone: 'info', items: [
      { id: '1', title: 'a', editable: false, assignee: 'zoe' },
      { id: '2', title: 'b', editable: false, assignee: 'alice' },
      { id: '3', title: 'c', editable: false },
    ] }],
  }));
  const opts = contract.deriveAssigneeFilterOptions(w);
  assert.deepEqual(opts.map((o) => o.value), ['self', 'all', 'alice', 'zoe', 'none']);
});

test('resolveAssigneeFilterMode: 選択肢に無い値は fallback へ', () => {
  const opts = [{ value: 'self' }, { value: 'all' }];
  assert.equal(contract.resolveAssigneeFilterMode('all', opts), 'all');
  assert.equal(contract.resolveAssigneeFilterMode('ghost', opts, 'self'), 'self');
});

test('applyAssigneeFilter: モード別の絞り込み', () => {
  const items = [
    { id: '1', assignee: 'me' },
    { id: '2', assignee: 'you' },
    { id: '3' },
  ];
  assert.equal(contract.applyAssigneeFilter(items, 'all', 'me').length, 3);
  assert.deepEqual(contract.applyAssigneeFilter(items, 'self', 'me').map((i) => i.id), ['1']);
  assert.deepEqual(contract.applyAssigneeFilter(items, 'none', 'me').map((i) => i.id), ['3']);
  assert.deepEqual(contract.applyAssigneeFilter(items, 'you', 'me').map((i) => i.id), ['2']);
});

test('isGithubMode: rel:"queue" の外部リンクがあれば true', () => {
  const gh = contract.sanitizeWidget(baseRawWidget({
    groups: [{ id: 'g', label: 'G', tone: 'info', items: [{
      id: '1', title: 't', editable: false, links: [{ rel: 'queue', url: 'https://example.com/issues/1', label: 'q' }],
    }] }],
  }));
  const local = contract.sanitizeWidget(baseRawWidget({
    groups: [{ id: 'g', label: 'G', tone: 'info', items: [{ id: '1', title: 't', editable: false }] }],
  }));
  assert.equal(contract.isGithubMode(gh), true);
  assert.equal(contract.isGithubMode(local), false);
});

test('isHttpUrl: http(s) のみ true', () => {
  assert.equal(contract.isHttpUrl('https://example.com'), true);
  assert.equal(contract.isHttpUrl('http://example.com'), true);
  assert.equal(contract.isHttpUrl('javascript:alert(1)'), false);
  assert.equal(contract.isHttpUrl('data:text/html,x'), false);
  assert.equal(contract.isHttpUrl(''), false);
});

test('sanitizeWidget: rel="pr" の state は既知の3値だけ残し、それ以外は落とす（issue #415）', () => {
  const linkOf = (link) => contract.sanitizeWidget(baseRawWidget({
    groups: [{ id: 'g', label: 'G', tone: 'info', items: [{ id: '1', title: 'T', editable: false, links: [link] }] }],
  })).groups[0].items[0].links[0];
  for (const state of ['open', 'waiting-merge', 'merged']) {
    assert.equal(linkOf({ rel: 'pr', url: 'https://example.com/pr/1', label: 'pr', state }).state, state);
  }
  assert.equal('state' in linkOf({ rel: 'queue', url: 'https://example.com/issues/1', label: 'q', state: 'merged' }), false);
  assert.equal('state' in linkOf({ rel: 'pr', url: 'https://example.com/pr/1', label: 'pr', state: 1 }), false);
  assert.equal('state' in linkOf({ rel: 'pr', url: 'https://example.com/pr/1', label: 'pr', state: 'closed' }), false);
  assert.equal('state' in linkOf({ rel: 'pr', url: 'https://example.com/pr/1', label: 'pr' }), false);
});

test('sanitizeWidget: statusTone は tone 語彙に完全一致するときだけ残り、語彙外・非文字列は捨てる', () => {
  const items = [
    { id: '1', title: 'a', editable: false, statusTone: 'danger' },
    { id: '2', title: 'b', editable: false, statusTone: 'zzz' },
    { id: '3', title: 'c', editable: false, statusTone: 'Danger' },
    { id: '4', title: 'd', editable: false, statusTone: 5 },
    { id: '5', title: 'e', editable: false, statusTone: null },
    { id: '6', title: 'f', editable: false },
  ];
  const w = contract.sanitizeWidget(baseRawWidget({
    groups: [{ id: 'g', label: 'G', tone: 'warning', items }],
  }));
  const out = w.groups[0].items;
  assert.equal(out[0].statusTone, 'danger');
  for (const i of [1, 2, 3, 4, 5]) {
    assert.equal(Object.prototype.hasOwnProperty.call(out[i], 'statusTone'), false);
  }
});

test('sanitizeWidget: statusLabel は前後の空白を除いて上限で切り詰め、非文字列・空は捨てる', () => {
  const items = [
    { id: '1', title: 'a', editable: false, statusLabel: '  見守り中  ' },
    { id: '2', title: 'b', editable: false, statusLabel: 'あ'.repeat(50) },
    { id: '3', title: 'c', editable: false, statusLabel: '' },
    { id: '4', title: 'd', editable: false, statusLabel: '   ' },
    { id: '5', title: 'e', editable: false, statusLabel: 5 },
    { id: '6', title: 'f', editable: false, statusLabel: null },
    { id: '7', title: 'g', editable: false },
  ];
  const w = contract.sanitizeWidget(baseRawWidget({
    groups: [{ id: 'g', label: 'G', tone: 'warning', items }],
  }));
  const out = w.groups[0].items;
  assert.equal(out[0].statusLabel, '見守り中');
  assert.equal(out[1].statusLabel, 'あ'.repeat(20));
  for (const i of [2, 3, 4, 5, 6]) {
    assert.equal(Object.prototype.hasOwnProperty.call(out[i], 'statusLabel'), false);
  }
});

test('sanitizeWidget: statusLabel から改行・制御文字・双方向制御文字を除き、除去後に空なら捨てる', () => {
  const items = [
    { id: '1', title: 'a', editable: false, statusLabel: '見守り\n中' },
    { id: '2', title: 'b', editable: false, statusLabel: '完了\u202eevil\u2066x\u2069' },
    { id: '3', title: 'c', editable: false, statusLabel: '\n\t\u0000\u007f\u202e' },
    { id: '4', title: 'd', editable: false, statusLabel: ' \u202a ' },
    { id: '5', title: 'e', editable: false, statusLabel: '完了\u061c\u0085\u009f\u200e\u200f済' },
    { id: '6', title: 'f', editable: false, statusLabel: '\u061c\u0085' },
  ];
  const w = contract.sanitizeWidget(baseRawWidget({
    groups: [{ id: 'g', label: 'G', tone: 'warning', items }],
  }));
  const out = w.groups[0].items;
  assert.equal(out[0].statusLabel, '見守り中');
  assert.equal(out[1].statusLabel, '完了evilx');
  assert.equal(Object.prototype.hasOwnProperty.call(out[2], 'statusLabel'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(out[3], 'statusLabel'), false);
  assert.equal(out[4].statusLabel, '完了済');
  assert.equal(Object.prototype.hasOwnProperty.call(out[5], 'statusLabel'), false);
});

test('sanitizeWidget: statusTone に __proto__・constructor・前後に空白のある値を渡しても捨てられる', () => {
  const w = contract.sanitizeWidget(baseRawWidget({
    groups: [{ id: 'g', label: 'G', tone: 'warning', items: [
      { id: '1', title: 'a', editable: false, statusTone: '__proto__' },
      { id: '2', title: 'b', editable: false, statusTone: 'constructor' },
      { id: '3', title: 'c', editable: false, statusTone: ' danger' },
      { id: '4', title: 'd', editable: false, statusTone: 'danger ' },
    ] }],
  }));
  for (const item of w.groups[0].items) {
    assert.equal(Object.prototype.hasOwnProperty.call(item, 'statusTone'), false);
  }
});

test('sanitizeWidget: parentId は数値も文字列として保持し、不正値・自身を除く', () => {
  const values = ['123', 12, '', ' ', 'x'.repeat(201), 'self'];
  const items = values.map((parentId, index) => ({ id: index === 5 ? 'self' : String(index), parentId }));
  const widget = contract.sanitizeWidget(baseRawWidget({ groups: [{ id: 'g', items }] }));
  assert.equal(widget.groups[0].items[0].parentId, '123');
  assert.equal(widget.groups[0].items[1].parentId, '12');
  for (const item of widget.groups[0].items.slice(2)) assert.equal(Object.hasOwn(item, 'parentId'), false);
});

// ── 再取得の依頼（refreshCommand / refresh-tasks。issue #617）───────────────
test('sanitizeWidget: refreshCommand が refresh-tasks のときだけ断片を残す', () => {
  const w = contract.sanitizeWidget(baseRawWidget({ refreshCommand: { action: 'refresh-tasks', taskId: 'X' } }));
  assert.deepEqual(w.refreshCommand, { action: 'refresh-tasks' });
  // 無い・未知 action・配列・文字列のときはキーを付けない（ボタンを出さない）。
  for (const value of [undefined, { action: 'set-status' }, [], 'refresh-tasks', null]) {
    const other = contract.sanitizeWidget(baseRawWidget({ refreshCommand: value }));
    assert.equal(Object.prototype.hasOwnProperty.call(other, 'refreshCommand'), false);
  }
});

test('buildRefreshCommandLine: id / action / requestedAt だけの 1 行を組み立て、taskId 等は付けない', () => {
  const line = contract.buildRefreshCommandLine(
    { action: 'refresh-tasks', taskId: 'IGNORED', to: 'x', expected: 'y' },
    { id: 'refresh-abc', requestedAt: '2026-11-14T00:00:00.000Z' },
  );
  assert.deepEqual(line, { id: 'refresh-abc', action: 'refresh-tasks', requestedAt: '2026-11-14T00:00:00.000Z' });
  assert.equal(contract.buildRefreshCommandLine({ action: 'set-status' }, { id: 'a', requestedAt: 'b' }), null);
});

// ── 開始の依頼（startCommand / start-task。vk-orchestrator#979・issue #622）──────────

function rawStartCommand(overrides) {
  return Object.assign({
    label: '開始',
    ariaLabel: '「#322 サイドバーの…」を開始',
    title: '承認して、すぐに実行を始めます（自動マージ: オン）',
    command: { action: 'start-task', taskId: '139', expected: 'awaiting-approval' },
    confirm: {
      title: 'このタスクを開始しますか？',
      body: '自動マージがオンのため、レビューを通過すると PR のマージまで自動で進みます。',
      confirmLabel: '開始する',
    },
  }, overrides || {});
}

function itemWithStart(startCommand, itemOverrides) {
  const w = contract.sanitizeWidget(baseRawWidget({
    groups: [{ id: 'awaiting-approval', label: '承認待ち', tone: 'attention', items: [
      Object.assign({ id: '139', title: '#322 サイドバーの…', editable: true, controls: [], startCommand }, itemOverrides || {}),
    ] }],
  }));
  return w.groups[0].items[0];
}

test('sanitizeWidget: startCommand を宣言の完成文のまま保持し、confirmLabel も残す', () => {
  const item = itemWithStart(rawStartCommand());
  assert.deepEqual(item.startCommand, {
    label: '開始',
    ariaLabel: '「#322 サイドバーの…」を開始',
    title: '承認して、すぐに実行を始めます（自動マージ: オン）',
    command: { action: 'start-task', taskId: '139', expected: 'awaiting-approval' },
    confirm: {
      title: 'このタスクを開始しますか？',
      body: '自動マージがオンのため、レビューを通過すると PR のマージまで自動で進みます。',
      confirmLabel: '開始する',
    },
  });
});

test('sanitizeWidget: confirm の無い startCommand は confirm キーを持たない', () => {
  const item = itemWithStart(rawStartCommand({ confirm: undefined }));
  assert.equal(Object.prototype.hasOwnProperty.call(item.startCommand, 'confirm'), false);
  assert.equal(item.startCommand.label, '開始');
});

test('sanitizeWidget: 不正な startCommand は落とす（ボタンを出さない）', () => {
  const invalids = [
    undefined,
    null,
    'start',
    [],
    rawStartCommand({ label: '' }),
    rawStartCommand({ label: '   ' }),
    rawStartCommand({ label: 7 }),
    rawStartCommand({ command: undefined }),
    rawStartCommand({ command: { action: 'set-status', taskId: '139', to: 'ready', expected: 'awaiting-approval' } }),
    rawStartCommand({ command: { action: 'apply-batch', taskId: '139', ops: [] } }),
    rawStartCommand({ command: { action: 'start-task', taskId: '', expected: 'awaiting-approval' } }),
    rawStartCommand({ command: { action: 'start-task', taskId: '139' } }),
    rawStartCommand({ command: { action: 'start-task', taskId: '139', expected: '' } }),
    // 別のカードを指す依頼は発行させない。
    rawStartCommand({ command: { action: 'start-task', taskId: '999', expected: 'awaiting-approval' } }),
  ];
  for (const value of invalids) {
    const item = itemWithStart(value);
    assert.equal(Object.prototype.hasOwnProperty.call(item, 'startCommand'), false, JSON.stringify(value));
  }
});

test('sanitizeWidget: startCommand の文言は上限で切り詰め、to や未知のキーは落とす', () => {
  const long = 'あ'.repeat(contract.LIMITS.text + 10);
  const item = itemWithStart(rawStartCommand({
    label: long,
    ariaLabel: long,
    title: long,
    extra: 'drop',
    command: { action: 'start-task', taskId: '139', expected: 'awaiting-approval', to: 'ready', id: 'x', requestedAt: 'y' },
    confirm: { title: 'あ'.repeat(contract.LIMITS.confirmTitle + 1), body: 'い'.repeat(contract.LIMITS.confirmBody + 1), confirmLabel: long },
  }));
  const sc = item.startCommand;
  assert.equal(sc.label.length, contract.LIMITS.text);
  assert.equal(sc.ariaLabel.length, contract.LIMITS.text);
  assert.equal(sc.title.length, contract.LIMITS.text);
  assert.equal(sc.confirm.title.length, contract.LIMITS.confirmTitle);
  assert.equal(sc.confirm.body.length, contract.LIMITS.confirmBody);
  assert.equal(sc.confirm.confirmLabel.length, contract.LIMITS.text);
  assert.equal(Object.prototype.hasOwnProperty.call(sc, 'extra'), false);
  assert.deepEqual(sc.command, { action: 'start-task', taskId: '139', expected: 'awaiting-approval' });
});

test('sanitizeBatchCommand: start-task は一括確定の ops に入れられない', () => {
  assert.equal(contract.sanitizeBatchCommand({
    action: 'apply-batch',
    taskId: '139',
    ops: [{ action: 'start-task', to: 'ready', expected: 'awaiting-approval' }],
  }), null);
  assert.equal(contract.sanitizeCommand({ action: 'start-task', taskId: '139', to: 'ready', expected: 'awaiting-approval' }), null);
});

test('buildStartCommandLine: id / action / taskId / expected / requestedAt の 1 行を組み立て、to は付けない', () => {
  const line = contract.buildStartCommandLine(
    { action: 'start-task', taskId: '139', expected: 'awaiting-approval', to: 'IGNORED', id: 'IGNORED' },
    { id: 'start-abc', requestedAt: '2026-11-15T00:00:00.000Z' },
  );
  assert.deepEqual(line, {
    id: 'start-abc',
    action: 'start-task',
    taskId: '139',
    expected: 'awaiting-approval',
    requestedAt: '2026-11-15T00:00:00.000Z',
  });
  assert.equal(contract.buildStartCommandLine({ action: 'set-status', taskId: '139', to: 'ready', expected: 'x' }, { id: 'a', requestedAt: 'b' }), null);
  assert.equal(contract.buildStartCommandLine({ action: 'start-task', taskId: '139' }, { id: 'a', requestedAt: 'b' }), null);
});

test('キーワード: target リンクを保持し、番号・タイトル・リポジトリを正規化して AND 検索する', () => {
  const widget = contract.sanitizeWidget(baseRawWidget({ groups: [{ id: 'g', label: 'G', items: [{
    id: '123', title: '#123 ＡＢＣ 修正', links: [
      { rel: 'queue', url: 'https://github.com/meta/queue/issues/123' },
      { rel: 'target', url: 'https://github.com/Vektor-Inc/VK-Terminals/issues/123' },
    ],
  }] }] }));
  const item = widget.groups[0].items[0];
  assert.equal(item.links[1].rel, 'target');
  assert.equal(contract.matchesTaskKeyword(item, ''), true);
  assert.equal(contract.matchesTaskKeyword(item, ' １２３  abc  '), true);
  assert.equal(contract.matchesTaskKeyword(item, '#12 vektor-inc/vk-terminals'), true);
  assert.equal(contract.matchesTaskKeyword(item, 'queue'), false);
  assert.equal(contract.matchesTaskKeyword(item, 'abc 不一致'), false);
});

test('キーワード: 不正な target URL とリンクなしはタイトルのみ検索する', () => {
  for (const url of ['https://evil.test/a/b/issues/12', 'https://github.com/a/b/issues/not-number', 'httpx://github.com/a/b/issues/12']) {
    const item = { title: '#12 作業', links: [{ rel: 'target', url }] };
    assert.equal(contract.matchesTaskKeyword(item, 'a/b'), false);
    assert.equal(contract.matchesTaskKeyword(item, '#12'), true);
  }
  assert.equal(contract.matchesTaskKeyword({ title: '作業', links: [] }, 'meta/queue'), false);
});

test('run-ci: 単独・一括操作と項目、note の制限を受理する', () => {
  const op = { action: 'set-review-run-ci', to: 'skip', expected: 'inherit' };
  assert.deepEqual(contract.sanitizeCommand({ ...op, taskId: '10' }), { ...op, taskId: '10' });
  assert.deepEqual(contract.sanitizeBatchCommand({ action: 'apply-batch', taskId: '10', ops: [op] }).ops, [op]);
  for (const note of ['注意', 'x'.repeat(501), '', '  ', null, 12, {}, false]) {
    const widget = contract.sanitizeWidget(baseRawWidget({ groups: [{ id: 'g', items: [{ id: '10', editable: true, controls: [{
      type: 'select', field: 'reviewRunCi', label: 'run-ci', current: 'inherit',
      options: [{ value: 'inherit', note }, { value: 'run', disabled: true, note }, { value: 'skip', note, command: { ...op, taskId: '10' } }],
    }] }] }] }));
    const control = widget.groups[0].items[0].controls[0];
    assert.equal(control.field, 'reviewRunCi');
    for (const option of control.options) {
      assert.equal(option.note, typeof note === 'string' && note.trim() ? note.slice(0, 500) : undefined);
    }
  }
});

test('全件 E2E: reviewE2eFull の項目と単独・一括操作を受理する', () => {
  const op = { action: 'set-review-e2e-full', to: 'skip', expected: 'auto' };
  assert.deepEqual(contract.sanitizeCommand({ ...op, taskId: '10' }), { ...op, taskId: '10' });
  assert.deepEqual(contract.sanitizeBatchCommand({ action: 'apply-batch', taskId: '10', ops: [op] }), {
    action: 'apply-batch', taskId: '10', ops: [op],
  });
  const widget = contract.sanitizeWidget(baseRawWidget({ groups: [{ id: 'g', items: [{ id: '10', editable: true, controls: [{
    type: 'select', field: 'reviewE2eFull', label: '全件 E2E', current: 'auto',
    section: { id: 'review', label: 'レビュー' },
    options: [
      { value: 'auto', label: '自動' },
      { value: 'skip', label: 'スキップする', command: { ...op, taskId: '10' } },
    ],
  }] }] }] }));
  const [control] = widget.groups[0].items[0].controls;
  assert.equal(control.field, 'reviewE2eFull');
  assert.equal(control.label, '全件 E2E');
  assert.deepEqual(control.section, { id: 'review', label: 'レビュー' });
  assert.deepEqual(control.options.map((option) => option.value), ['auto', 'skip']);
  assert.deepEqual(control.options[1].command, { ...op, taskId: '10' });
});
