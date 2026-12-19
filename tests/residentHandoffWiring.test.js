'use strict';
// 会話の引き継ぎ（#731）の、部品どうしの接続（設定の読み替え・statusline・ペイン間送信の拒否）を確かめる。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { normalizeLiveConfig, changedLiveKeys } = require('../utils/configLiveReload');
const { prepareBackgroundWorkSettings } = require('../utils/claudeSettingsPreset');
const { createPaneSender } = require('../utils/paneSend');
const { readStatuslinePercent } = require('../utils/residentHandoffReaders');

test('引き継ぎの基準値は、数値・数字の文字列を選択肢に寄せ、不正なら 50 にする。変わったら差分に出る', () => {
  assert.equal(normalizeLiveConfig({}).residentHandoffThresholdPercent, 50);
  assert.equal(normalizeLiveConfig({ residentHandoffThresholdPercent: '30' }).residentHandoffThresholdPercent, 30);
  assert.equal(normalizeLiveConfig({ residentHandoffThresholdPercent: 70 }).residentHandoffThresholdPercent, 70);
  for (const bad of ['45', 0, -1, 'abc', null, 99, {}]) assert.equal(normalizeLiveConfig({ residentHandoffThresholdPercent: bad }).residentHandoffThresholdPercent, 50);
  assert.deepEqual(changedLiveKeys(normalizeLiveConfig({}), normalizeLiveConfig({ residentHandoffThresholdPercent: '60' })), ['residentHandoffThresholdPercent']);
});

function presetFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-handoff-preset-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const toolsDir = path.join(root, 'tools');
  const orchestratorRoot = path.join(root, 'vk-orchestrator');
  fs.mkdirSync(toolsDir);
  fs.mkdirSync(path.join(orchestratorRoot, 'src', 'engine'), { recursive: true });
  fs.mkdirSync(path.join(orchestratorRoot, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(orchestratorRoot, 'src', 'engine', 'sensitive-output-hook.js'), '// fixture\n');
  fs.writeFileSync(path.join(toolsDir, 'node'), '#!/bin/sh\n', { mode: 0o700 });
  fs.writeFileSync(path.join(orchestratorRoot, 'package.json'), '{"name":"vk-orchestrator"}\n');
  fs.writeFileSync(path.join(orchestratorRoot, 'bin', 'vk-orchestrator.js'), '#!/usr/bin/env node\n');
  fs.mkdirSync(path.join(root, 'data'));
  return { dataDir: path.join(root, 'data'), options: { nodeSearchDirs: [toolsDir], vkOrchestratorRoot: orchestratorRoot } };
}

test('statusline は常駐エージェントの設定にだけ差し込まれ、会話の量のファイルは設定の置き場の下にある', t => {
  const f = presetFixture(t);
  const plain = prepareBackgroundWorkSettings(f.dataDir, {}, null, f.options);
  assert.equal(JSON.parse(fs.readFileSync(plain.filename, 'utf8')).statusLine, undefined);
  assert.equal(plain.contextFile, undefined);
  const resident = prepareBackgroundWorkSettings(f.dataDir, {}, null, { ...f.options, residentStatusline: true });
  const settings = JSON.parse(fs.readFileSync(resident.filename, 'utf8'));
  assert.equal(settings.statusLine.type, 'command');
  assert.match(settings.statusLine.command, /residentStatusline\.js/);
  assert.equal(resident.contextFile, path.join(resident.directory, 'context.json'));
});

test('statusline は使用率だけを 0600 のファイルへ書き、画面には何も出さない。読み取りは本人所有・0600 だけ', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-handoff-line-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'context.json');
  const input = JSON.stringify({ session_id: 'abc', context_window: { used_percentage: 42, context_window_size: 1000000 }, transcript_path: '/secret/path', model: { display_name: 'M' } });
  const run = spawnSync(process.execPath, [path.join(__dirname, '../utils/residentStatusline.js'), target], { input, encoding: 'utf8' });
  assert.equal(run.stdout, '');
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  const saved = fs.readFileSync(target, 'utf8');
  assert.doesNotMatch(saved, /secret|display_name/);
  assert.equal(readStatuslinePercent(target, 'abc'), 42);
  assert.equal(readStatuslinePercent(target, 'other'), null, '別の会話の値は使わない');
  fs.chmodSync(target, 0o644);
  assert.equal(readStatuslinePercent(target, 'abc'), null);
  assert.equal(readStatuslinePercent(path.join(dir, 'missing.json'), 'abc'), null);
  // 使用率がまだ無い（最初の応答の前）は、数値ではなく null。
  spawnSync(process.execPath, [path.join(__dirname, '../utils/residentStatusline.js'), target], { input: JSON.stringify({ context_window: { used_percentage: null } }) });
  fs.chmodSync(target, 0o600);
  assert.equal(readStatuslinePercent(target, null), null);
});

test('引き継ぎ中の常駐ペインへは、ペイン間送信が target-handoff で断る（入力欄へ何も書かない）', async () => {
  const writes = [];
  const send = createPaneSender({ getPty: () => ({ write: text => writes.push(text) }), getGeneration: () => 1, guard: {}, getState: () => ({ engine: 'codex' }),
    requestScreen: async () => null, isTargetHeld: id => id === '2', audit() {}, getSourceName: () => '実装', getWriteVersion: () => 0, readFile: () => Buffer.from('msg'), now: () => 1, sleep: async () => {} });
  const result = await send({ termId: '1', generation: 1, cwd: '/w', name: '実装' }, '2', 'msg');
  assert.equal(result.reason, 'target-handoff');
  assert.deepEqual(writes, []);
});
