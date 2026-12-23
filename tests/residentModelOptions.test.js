'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readCodexModelOptions } = require('../utils/residentModelOptions');
const fallback = ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-5.6-sol'];
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-models-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, 'models_cache.json') };
}
test('公開された有効 slug を優先度順・元の順で重複なく返す', t => {
  const { dir, file } = fixture(t);
  const model = (slug, priority, visibility = 'list') => ({ slug, priority, visibility });
  fs.writeFileSync(file, JSON.stringify({ models: [
    model('last'), model('second', 2), model('first', 1), model('tie', 2),
    model('first', 3), model('hidden', 0, 'hide'), model('invalid slug', 0),
    null, model('missing'), model('string-priority', '0'),
  ] }));
  assert.deepEqual(readCodexModelOptions(dir), ['first', 'second', 'tie', 'last', 'missing', 'string-priority']);
  // 編集画面を開き直す際にキャッシュの更新を取り込む。
  fs.writeFileSync(file, JSON.stringify({ models: [model('updated')] }));
  assert.deepEqual(readCodexModelOptions(dir), ['updated']);
});
for (const kind of ['missing', 'broken', 'large', 'empty', 'shape', 'null', 'directory']) {
  test('予備候補に戻る: ' + kind, t => {
    const { dir, file } = fixture(t);
    if (kind === 'broken') fs.writeFileSync(file, '{');
    if (kind === 'large') fs.writeFileSync(file, ' '.repeat(1024 * 1024 + 1));
    if (kind === 'empty') fs.writeFileSync(file, '{"models":[]}');
    if (kind === 'shape') fs.writeFileSync(file, '{"models":{}}');
    if (kind === 'null') fs.writeFileSync(file, 'null');
    if (kind === 'directory') fs.mkdirSync(file);
    assert.deepEqual(readCodexModelOptions(dir), fallback);
  });
}
test('候補は50件までに制限する', t => {
  const { dir, file } = fixture(t);
  fs.writeFileSync(file, JSON.stringify({ models: Array.from({ length: 60 }, (_, i) => ({ slug: 'model-' + i, visibility: 'list' })) }));
  assert.equal(readCodexModelOptions(dir).length, 50);
  assert.equal(readCodexModelOptions(dir)[49], 'model-49');
});
