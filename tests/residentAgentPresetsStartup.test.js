'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../main'), 'utf8');
const startup = source.slice(source.indexOf('const residentPresetApi ='), source.indexOf('\nconst SETUP_SHELL'));
const resolver = source.match(/^function resolveSettingsDescriptor\([^]*?^}/m)[0];

for (const failure of ['read', 'json', 'descriptor', 'absent']) test(`起動時の一括定義のログは本文を含まず重複しない（${failure}）`, () => {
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
  assert.equal(errors.length, failure === 'descriptor' ? 1 : 0);
  for (const warning of warnings) assert.doesNotMatch(warning, /SECRET|[\r\n]/);
});
