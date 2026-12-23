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
    module.exports = { outputFilter, outputCut, visits: () => visits };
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


// 入力の並び → 残す文字・伏せる文字・除く文字の表。
// 一致途中の不可視文字と一般トークン直後の不可視文字を伏せ、それ以外は表示する。
// 4096 を超える候補は保留部分を伏せる。残りが不一致なら不可視文字も表記して残す。
const preservationCases = [
  ['"ghp_dummyA"', 'unused', '"ghp_dummyB"', '"[redacted]"'],
  ['"ghp_dummyA"', 'unused', '"ghp_dummyA\n', '"[redacted]\n'],
  [' ghp_dummyA', 'unused', ' ghp_dummyB', ' [redacted]'],
  ['"plainDummy1"', 'plainDummy1', '"plainDummy1!', '"[redacted]!'],
  ['plainDummy1', '"plainDummy1"', '"plainDummy1!', '"[redacted]!'],
  ['ghp_dummyA.ghp_q', 'unused', 'ghp_dummyA.ghp_z!', '[redacted].[redacted]!'],
  ['ghp_dummy', 'unused', '+prefix = ghp_\n-removed line\n', '+prefix = [redacted]\n-removed line\n'],
  ...['\n', '\t', '日本語', '😀', '!', 'g!', 'gho_next!'].map(after =>
    ['ghp_dummy', 'unused', 'ghp_dummy' + after, '[redacted]' + (['g!', 'gho_next!'].includes(after) ? '!' : after)]),
  ['dummy', 'unused', 'dummy\u200b!', '[redacted]<U+200B>!'],
  ['ghp_', 'unused', 'ghp_\u200b!', '[redacted]!'],
  ['abg', 'unused', 'abg\n日本語', '[redacted]\n日本語'],
  ['abg', 'unused', 'abghX', '[redacted]hX'],
  ['x', 'unused', 'x\nx!x', '[redacted]\n[redacted]![redacted]'],
  ['dummyABC', 'ABCsecret', 'dummyABCsecret\n', '[redacted]\n'],
  ['dummy', 'dummyLong', 'dummyLong\n', '[redacted]\n'],
  ['ghp_dummy!secret', 'unused', 'ghp_dummy!secret\n', '[redacted]\n'],
  ['dummy', 'unused', 'g\nhp_\tgithub_pat', 'g\nhp_\tgithub_pat'],
  ['dummy', 'unused', 'g\u200bX\x1b\x7f\n\t', 'g<U+200B>X\n\t'],
  ['dummy', 'unused', 'g' + '\u200b'.repeat(5000) + 'X\n', '[redacted]' + '<U+200B>'.repeat(905) + 'X\n'],
];
function withSecrets(t, first, second) {
  const originals = [process.env.GH_TOKEN, process.env.GITHUB_TOKEN];
  process.env.GH_TOKEN = first; process.env.GITHUB_TOKEN = second;
  t.after(() => ['GH_TOKEN', 'GITHUB_TOKEN'].forEach((key, i) => {
    if (originals[i] === undefined) delete process.env[key]; else process.env[key] = originals[i];
  }));
}
for (const [index, [first, second, input, expected]] of preservationCases.entries()) {
  test(`issue #783: 文字保持表 ${index + 1}`, t => {
    withSecrets(t, first, second);
    const { outputFilter } = loadFilter();
    for (const size of [1, 2, 7, 4096, input.length]) assert.equal(render(outputFilter, input, size), expected);
  });
}

test('issue #783: 既知の値の文字保持表を全境界で確認する', t => {
  const secrets = ['S3cr3t-Dummy.ghValue_xyz', 'Other-Dummy.Value_123'];
  withSecrets(t, ...secrets);
  const { outputFilter } = loadFilter();
  for (const prefix of ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_']) {
    for (const secret of secrets) {
      for (const gap of ['', '\u200b', '\x1b']) {
        for (const after of ['', '日本語', '😀', '\n', '\t', '!']) {
          const input = '本文 ' + prefix + gap + secret + after;
          const expected = '本文 [redacted]' + after;
          for (const size of [1, 2, 7, 4096, input.length]) assert.equal(render(outputFilter, input, size), expected);
          for (let boundary = 0; boundary <= input.length; boundary++) {
            const filter = outputFilter();
            assert.equal(filter(input.slice(0, boundary)) + filter(input.slice(boundary), true), expected);
          }
        }
      }
    }
  }
});

// 一括処理の基準実装。照合位置を集め、重なる範囲をまとめて置き換える。
function referenceOutput(input, secrets) {
  const ignored = /[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Default_Ignorable_Code_Point}\u2028\u2029]/u;
  const visible = text => text.replace(new RegExp(ignored.source, 'gu'), c =>
    c <= '\x1f' || c === '\x7f' ? '' : `<U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}>`);
  let clean = ''; const positions = [];
  for (let i = 0; i < input.length; i++) if (!ignored.test(input[i])) { positions.push(i); clean += input[i]; }
  positions.push(input.length);
  const ranges = [];
  const cover = (start, end, tail = false) => ranges.push([positions[start], tail ? positions[end] : positions[end - 1] + 1]);
  for (const match of clean.matchAll(/(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]*/g)) cover(match.index, match.index + match[0].length, true);
  for (const secret of secrets.flatMap(s => [s.replace(new RegExp(ignored.source, 'gu'), ''), visible(s)]).filter(Boolean)) {
    for (let i = clean.indexOf(secret); i !== -1; i = clean.indexOf(secret, i + 1)) cover(i, i + secret.length);
  }
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last && range[0] < last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([...range]);
  }
  let output = ''; let offset = 0;
  for (const [start, end] of merged) {
    output += visible(input.slice(offset, start)) + '[redacted]'; offset = end;
  }
  return output + visible(input.slice(offset));
}

test('issue #783: 固定種の入力で一括の基準実装と分割処理が一致し改行を保持する', t => {
  // 上限超過の候補は基準比較から除外し、文字保持表で伏せる範囲を固定する。
  withSecrets(t, 'abg', 'bgh');
  const { outputFilter } = loadFilter();
  let seed = 783;
  const random = n => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return (seed >>> 8) % n; };
  for (const secrets of [
    ['abg', 'bgh'], ['S3cr3t-Dummy.ghValue_xyz', 'Other-Dummy.Value_123'],
    ['"ghp_dummyA"', 'unused'], [' ghp_dummyA', 'unused'],
    ['"plainDummy1"', 'plainDummy1'], ['plainDummy1', '"plainDummy1"'],
    ['ghp_dummyA.ghp_q', 'unused'],
  ]) {
    [process.env.GH_TOKEN, process.env.GITHUB_TOKEN] = secrets;
    const pieces = ['"', ' ', 'plainDummy1', 'ghp_dummyB', 'ghp_dummyA.ghp_z', 'g', 'gh', 'ghp_', 'ghp_dummy', 'github_pat_dummy', 'abg', 'bgh', 'abgh', '日本語', '😀', 'g\u200bX', 'a\u200bbg', 'gh\x1bp_dummy', '\u200b', '\x1b', '\x7f',
      ...secrets, ...['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_'].flatMap(prefix => secrets.map(secret => prefix + secret))];
    const separators = ['', '\n', '\t', '!', '日本語', '😀', ' '];
    for (let i = 0; i < 3000; i++) {
      let input = '';
      for (let n = random(20) + 1; n > 0; n--) input += pieces[random(pieces.length)] + separators[random(separators.length)];
      const expected = referenceOutput(input, secrets);
      const actual = render(outputFilter, input, random(13) + 1);
      assert.equal(actual.replace(/(?:\[redacted\])+/g, '[redacted]'), expected.replace(/(?:\[redacted\])+/g, '[redacted]'), `case ${i}: ${JSON.stringify(input)}`);
      assert.equal(actual, render(outputFilter, input, input.length));
      assert.equal(actual.split('\n').length, input.split('\n').length);
    }
  }
});

test('issue #783: コードポイント表記の全境界でページを割らない', () => {
  const { outputCut } = loadFilter();
  for (const marker of ['<U+200B>', '<U+FE0F>', '<U+E0000>']) {
    for (let position = 1; position < marker.length; position++) {
      const prefix = 'a'.repeat(12000 - position);
      const input = prefix + marker + '日本語😀';
      const cut = outputCut(input);
      assert.equal(cut, prefix.length);
      assert.equal(input.slice(0, cut) + input.slice(cut), input);
    }
  }
});
