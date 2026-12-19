'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const policy = require('../utils/residentHandoffPolicy');

test('設定値は 30〜70 の 10 刻みの選択肢に丸め、不正な値は 50 にする', () => {
  for (const value of [30, 40, 50, 60, 70, '30', '70']) assert.equal(policy.normalizeThresholdPercent(value), Number(value));
  for (const value of [0, 29, 35, 71, 100, -50, 50.5, NaN, Infinity, null, undefined, '', 'abc', '5e1', [], {}, true]) {
    assert.equal(policy.normalizeThresholdPercent(value), 50, String(value));
  }
});

test('量の計算: 使用量と上限が正の有限な数のときだけ割合を出す', () => {
  assert.equal(policy.percentFromTokens(100_000, 200_000), 50);
  for (const [tokens, limit] of [[0, 100], [-1, 100], [100, 0], [NaN, 100], [100, NaN], [null, 100], ['100', 100], [Infinity, 100]]) {
    assert.equal(policy.percentFromTokens(tokens, limit), null);
  }
});

test('Claude Code は statusline の使用率を優先し、無ければ会話の記録の使用量と仮の上限 20 万で計算する', () => {
  assert.deepEqual(policy.claudePercent({ statusPercent: 33, transcriptTokens: 190_000 }), { percent: 33, source: 'statusline' });
  assert.deepEqual(policy.claudePercent({ statusPercent: 0, transcriptTokens: 190_000 }), { percent: 0, source: 'statusline' });
  assert.deepEqual(policy.claudePercent({ transcriptTokens: 100_000 }), { percent: 50, source: 'transcript' });
  assert.deepEqual(policy.claudePercent({ statusPercent: null, transcriptTokens: 100_000 }), { percent: 50, source: 'transcript' });
  assert.equal(policy.claudePercent({ statusPercent: 'x' }), null);
  assert.equal(policy.claudePercent({}), null);
});

test('Codex は直近の使用量とモデルの上限から計算し、取れない回・使用量 0（圧縮の直後）は判定しない', () => {
  assert.deepEqual(policy.codexPercent({ lastTokens: 129_200, contextWindow: 258_400 }), { percent: 50, source: 'rollout' });
  assert.equal(policy.codexPercent({ lastTokens: 0, contextWindow: 258_400 }), null);
  assert.equal(policy.codexPercent({ lastTokens: 100 }), null);
  assert.equal(policy.codexPercent({ contextWindow: 100 }), null);
});

test('割合の境界: 基準ちょうどは達したものとし、わずかに下は達していない', () => {
  assert.equal(policy.reachesThreshold(50, 50), true);
  assert.equal(policy.reachesThreshold(49.99, 50), false);
  assert.equal(policy.reachesThreshold(50.01, 50), true);
  assert.equal(policy.reachesThreshold(null, 50), false);
  assert.equal(policy.reachesThreshold(NaN, 50), false);
  assert.equal(policy.reachesThreshold(30, 30), true);
  assert.equal(policy.reachesThreshold(69, 70), false);
  assert.equal(policy.reachesThreshold(50, 'broken'), true, '不正な設定値は 50 として比べる');
  assert.equal(policy.reachesThreshold(49, 'broken'), false);
});

test('失敗のあとのやり直しの時刻: 1 回目は 10 分後、2 回目は 30 分後、3 回目で止める', () => {
  assert.equal(policy.nextRetryAt(1, 1000), 1000 + 10 * 60_000);
  assert.equal(policy.nextRetryAt(2, 1000), 1000 + 30 * 60_000);
  assert.equal(policy.nextRetryAt(3, 1000), null);
});

test('固定文: 依頼文は依頼ごとの識別子で囲ませ、新しい会話の最初の発言は固定文とパスだけ', () => {
  const request = policy.summaryRequestText('abc-1');
  assert.ok(request.includes('<<<VK_HANDOFF_BEGIN abc-1>>>') && request.includes('<<<VK_HANDOFF_END abc-1>>>'));
  assert.equal(request.includes('\n'), false);
  const first = policy.firstMessageText('/data/resident-agents/x.handoff');
  assert.ok(first.includes('/data/resident-agents/x.handoff'));
  assert.equal(first.includes('\n'), false);
});

test('取りやめる入力: 文字・変換の確定・貼り付け・Enter は取りやめ、矢印・スクロール・端末の通知は取りやめない', () => {
  for (const input of ['a', 'あ', '\r', '\x7f', '\x03', '\x1b[200~x\x1b[201~', '\x1b[200~\x1b[201~', 'a\x1b[A']) assert.equal(policy.cancelsSummarizing(input), true, JSON.stringify(input));
  for (const input of ['\x1b[A', '\x1b[1;5C', '\x1bOA', '\x1b[5~', '\x1b[<64;1;1M', '\x1b[I', '\x1b[O', '\x1b[12;5R', '', null, undefined, 5]) assert.equal(policy.cancelsSummarizing(input), false, JSON.stringify(input));
});
