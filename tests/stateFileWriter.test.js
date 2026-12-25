'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

// #808 A2: 書き込み完了を手動で進め、並行要求と途中の更新破棄を確かめる。
test('状態ファイルは直列化し、書き込み中の更新は最後の1件だけ残す', () => {
  const { createLatestStateWriter } = require('../utils/stateFileWriter');
  const writes = [];
  const write = createLatestStateWriter((payload, done) => writes.push({ payload, done }));
  write('{"value":1}');
  write('{"value":2}');
  write('{"value":3}');
  assert.deepEqual(writes.map(item => JSON.parse(item.payload)), [{ value: 1 }]);
  writes[0].done();
  assert.deepEqual(writes.map(item => JSON.parse(item.payload)), [{ value: 1 }, { value: 3 }]);
  write('{"value":4}');
  writes[1].done(new Error('disk failure'));
  assert.equal(JSON.parse(writes[2].payload).value, 4);
  writes[2].done();
  write('{"value":5}');
  assert.equal(JSON.parse(writes[3].payload).value, 5);
  writes[3].done();
});
