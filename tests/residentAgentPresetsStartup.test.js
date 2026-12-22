'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../main'), 'utf8');
const startup = source.slice(source.indexOf('const residentPresetApi ='), source.indexOf('\nconst SETUP_SHELL'));
const resolver = source.match(/^function resolveSettingsDescriptor\([^]*?^}/m)[0];

for (const failure of ['read', 'json', 'descriptor', 'absent']) test(`起動時の一括定義の警告は本文・パスを含まず、設定エラーは記録する（${failure}）`, () => {
  const warnings = [], errors = [];
  const context = {
    require: require('node:module').createRequire(require.resolve('../main')), settingsDescriptorPath: () => '/descriptor.json',
    fs: { readFileSync() {
      if (failure === 'read') throw new Error('SECRET\nread error');
      return failure === 'json' ? 'SECRET\ninvalid JSON' : '{}';
    }, existsSync: () => true },
    isValidSettingsDescriptor: () => failure === 'absent',
    descriptorFields: () => [], addBrowserHomeSettings: d => d,
    builtinSettingsDescriptor: () => ({}), LOG_PREFIX: '[vk-terminals]',
    console: { warn: value => warnings.push(value), error: (...args) => errors.push(args) },
  };
  vm.runInNewContext(`${startup}\n${resolver}\nresolveSettingsDescriptor();`, context);
  assert.equal(warnings.length, ['read', 'json'].includes(failure) ? 1 : 0);
  assert.equal(errors.length, failure === 'absent' ? 0 : 1);
  for (const warning of warnings) assert.doesNotMatch(warning, /SECRET|\/descriptor\.json|[\r\n]/);
  if (failure !== 'absent') assert.ok(errors[0][0].includes('/descriptor.json'));

  // 読み取り・解析の詳細と、その後に繰り返す同じ失敗もログに残す。
  if (['read', 'json'].includes(failure)) {
    assert.match(errors[0][0], /Failed to parse settings descriptor/);
    assert.equal(errors[0][1].name, failure === 'read' ? 'Error' : 'SyntaxError');
    assert.ok(errors[0][1].message);
    if (failure === 'read') assert.equal(errors[0][1].message, 'SECRET\nread error');
    vm.runInNewContext('resolveSettingsDescriptor();', context);
    assert.equal(errors.length, 2);
    assert.ok(errors[1][0].includes('/descriptor.json'));
    assert.equal(errors[1][1].message, errors[0][1].message);
    assert.equal(warnings.length, 1);
  }
});
