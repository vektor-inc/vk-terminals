'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// OS の配置を差し替え、同じモジュールで探索を繰り返さないことも確かめる。
for (const [name, present, expected, checked] of [
  ['macOS', ['/bin/ps', '/usr/bin/ps'], '/bin/ps', ['/bin/ps']],
  ['/usr/bin/ps のみ', ['/usr/bin/ps'], '/usr/bin/ps', ['/bin/ps', '/usr/bin/ps']],
  ['どちらも無い', [], 'ps', ['/bin/ps', '/usr/bin/ps']],
]) {
  test(`ps の場所: ${name}・探索結果を保持`, () => {
    const calls = [];
    const context = {
      module: { exports: {} },
      require: (name) => {
        assert.equal(name, 'node:fs');
        return { existsSync: (candidate) => { calls.push(candidate); return present.includes(candidate); } };
      },
    };
    vm.runInNewContext(fs.readFileSync(require.resolve('../utils/psPath'), 'utf8'), context);
    for (let i = 0; i < 10; i += 1) assert.equal(context.module.exports.getPsPath(), expected);
    assert.deepEqual(calls, checked);
  });
}
