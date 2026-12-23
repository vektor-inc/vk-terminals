'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

// 内部のフィルターだけを取り出し、文字の分類回数を数える。
function loadFilter() {
  const filename = path.join(__dirname, '../utils/residentHistory.js');
  const mod = new Module(filename, module);
  mod.filename = filename; mod.paths = module.paths;
  mod._compile(fs.readFileSync(filename, 'utf8') + `
    let visits = 0;
    const originalTest = CONTROL.test.bind(CONTROL);
    CONTROL.test = value => { visits += value.length; return originalTest(value); };
    module.exports = { outputFilter, visits: () => visits };
  `, filename);
  return mod.exports;
}
function render(factory, content, size) {
  const filter = factory(); let output = '';
  for (let i = 0; i < content.length; i += size) output += filter(content.slice(i, i + size));
  return output + filter('', true);
}

test('issue #783: 文字の分類回数は入力に比例し、候補の表示用保留量は固定上限に収まる', () => {
  const observed = loadFilter(); const filter = observed.outputFilter();
  const before = observed.visits(); let output = '';
  for (let i = 0; i < 8192; i++) output += filter('\u200b');
  assert.equal(output + filter('', true), '<U+200B>'.repeat(8192));
  assert.ok(observed.visits() - before <= 8192 * 2);
  const candidate = observed.outputFilter();
  assert.equal(candidate('g' + '\u200b'.repeat(4096)), '[redacted]');
  assert.equal(candidate('\u200b'.repeat(20000)), '');
  assert.equal(candidate('hp_dummyValue!', true), '!');
});

test('issue #783: 不可視文字と C0 を含む伏せ字は分割方法によらず一致する', t => {
  const original = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'dummySecret';
  t.after(() => { if (original === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = original; });
  const { outputFilter } = loadFilter();
  for (const separator of ['\u200b', '\u{e0000}', '\x1b', '\x7f', '\u0085']) {
    for (const count of [1, 19, 5000]) {
      const gap = separator.repeat(count);
      for (const token of ['dummySecret', 'ghp_dummyValue', 'github_pat_dummyValue']) {
        for (const position of [1, 3, token.length - 1]) {
          const content = '日本語😀 ' + token.slice(0, position) + gap + token.slice(position) + '!';
          const expected = render(outputFilter, content, content.length);
          assert.equal(expected, '日本語😀 [redacted]!');
          for (const size of [1, 3, 31, 4096]) assert.equal(render(outputFilter, content, size), expected);
        }
      }
    }
  }
});

test('issue #783: 重なる既知の値と通常の候補不一致も分割方法によらず一致する', t => {
  const originals = [process.env.GH_TOKEN, process.env.GITHUB_TOKEN];
  process.env.GH_TOKEN = 'dummy'; process.env.GITHUB_TOKEN = 'dummyLongSecret';
  t.after(() => ['GH_TOKEN', 'GITHUB_TOKEN'].forEach((key, i) => {
    if (originals[i] === undefined) delete process.env[key]; else process.env[key] = originals[i];
  }));
  const { outputFilter } = loadFilter();
  const content = 'dummyLongSecret / g\u200bX / github_x / 日本語😀\u{e0000}';
  const expected = '[redacted] / g<U+200B>X / github_x / 日本語😀<U+E0000>';
  for (const size of [1, 2, 7, content.length]) assert.equal(render(outputFilter, content, size), expected);
});

test('issue #783: 既知の値の重なりと一般表記との重なりも伏せる', t => {
  const originals = [process.env.GH_TOKEN, process.env.GITHUB_TOKEN];
  t.after(() => ['GH_TOKEN', 'GITHUB_TOKEN'].forEach((key, i) => {
    if (originals[i] === undefined) delete process.env[key]; else process.env[key] = originals[i];
  }));
  const { outputFilter } = loadFilter();
  for (const [first, second, content] of [
    ['dummyABC', 'ABCsecret', 'dummyABCsecret!'],
    ['ghp_dummy!secret', 'unused', 'ghp_dummy!secret!'],
  ]) {
    process.env.GH_TOKEN = first; process.env.GITHUB_TOKEN = second;
    for (const size of [1, 3, content.length]) assert.equal(render(outputFilter, content, size), '[redacted]!');
  }
});
