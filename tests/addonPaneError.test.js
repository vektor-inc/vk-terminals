'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { addonPaneErrorMessage } = require('../renderer/addonPaneError');

test('IPC の前置き付きエラーを起動失敗の理由ごとに案内する', () => {
  const ipcError = (code) => ({ error: `Error invoking remote method 'terminal:create': Error: ${code}` });
  assert.equal(addonPaneErrorMessage(ipcError('ADDON_CWD_MISSING:/tmp/work')), '作業フォルダが見つかりません: /tmp/work');
  assert.equal(addonPaneErrorMessage(ipcError('ADDON_UNSUPPORTED_SHELL')), 'この機能は zsh・bash・sh で使えます');
  assert.equal(addonPaneErrorMessage({ error: 'shell-unsupported', shell: 'fish' }), 'この機能は zsh・bash・sh で使えます（現在のシェル: fish）');
  assert.equal(addonPaneErrorMessage(ipcError('ADDON_CHANGED')), '確認後に内容が変わったため、起動を中止しました。もう一度開いて確認してください');
  assert.equal(addonPaneErrorMessage(ipcError('ADDON_INVALID')), '宣言の内容に問題があるため、作業ペインを開けませんでした');
  assert.equal(addonPaneErrorMessage({ error: 'unknown' }), '作業ペインを開けませんでした');
});
