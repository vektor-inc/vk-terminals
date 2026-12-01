'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { safeFilename, reserveDownloadPath, ensureQuarantine } = require('../utils/internalBrowserDownload');

test('サーバー由来の名前をフォルダ内のファイル名に限定する', () => {
  assert.equal(safeFilename('../../evil.zip'), 'evil.zip');
  assert.equal(safeFilename('..\\evil.zip'), 'evil.zip');
  assert.equal(safeFilename('..'), 'download');
  assert.equal(safeFilename('safe\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069.zip'), 'safe.zip');
});

test('同じ名前を上書きせず、連続保存にも別名を確保する', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-download-test-'));
  try {
    fs.writeFileSync(path.join(directory, 'file.zip'), 'original');
    const first = reserveDownloadPath(directory, 'file.zip');
    const second = reserveDownloadPath(directory, 'file.zip');
    assert.equal(path.basename(first), 'file (1).zip');
    assert.equal(path.basename(second), 'file (2).zip');
    assert.equal(fs.readFileSync(path.join(directory, 'file.zip'), 'utf8'), 'original');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('macOS では既存の quarantine を保持し、無いファイルには付ける', { skip: process.platform !== 'darwin' }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-quarantine-test-'));
  try {
    const file = path.join(directory, 'file.txt');
    fs.writeFileSync(file, 'test');
    await ensureQuarantine(file);
    assert.match(execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', file], { encoding: 'utf8' }), /^0083;/);
    execFileSync('/usr/bin/xattr', ['-w', 'com.apple.quarantine', '0001;existing;test;', file]);
    await ensureQuarantine(file);
    assert.equal(execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', file], { encoding: 'utf8' }).trim(), '0001;existing;test;');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
