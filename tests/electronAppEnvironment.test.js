'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { _electron } = require('@playwright/test');
const { findRendererWindow, launchApp } = require('./e2e/helpers/electron-app');

test('共通起動は Tailscale 検出を停止し、必要なテストの env 指定だけで有効に戻せる', async () => {
  const original = _electron.launch;
  let launchEnv;
  _electron.launch = async options => {
    launchEnv = options.env;
    return { firstWindow: async () => ({}) };
  };
  try {
    // 実際の Electron は起動せず、共通ヘルパーが渡す環境を検証する。
    for (const [env, expected] of [[{}, '1'], [{ VK_TERMINALS_DISABLE_TAILSCALE_DETECTION: '0' }, '0']]) {
      const launched = await launchApp({ port: 0, prefix: 'vkt-tailscale-env-', env });
      try {
        assert.equal(launchEnv.VK_TERMINALS_DISABLE_TAILSCALE_DETECTION, expected);
      } finally {
        fs.rmSync(launched.tmpRoot, { recursive: true, force: true });
      }
    }
  } finally {
    _electron.launch = original;
  }
});

test('画面本体のページを待つ間にアプリが終了したら、待ち時間の上限を待たずに終了を示す', async () => {
  for (const [exit, expected] of [
    [{ exitCode: 1, signalCode: null }, /app exited before the renderer window was found \(code 1, signal null\)/],
    [{ exitCode: null, signalCode: 'SIGKILL' }, /code null, signal SIGKILL/],
  ]) {
    const process = { exitCode: null, signalCode: null };
    const app = { windows: () => [], process: () => process };
    setTimeout(() => Object.assign(process, exit), 10);
    await assert.rejects(findRendererWindow(app, 60_000), expected);
  }
});
