const path = require('node:path');
const { getFreePort } = require('./electron-app');

// 同じ隔離 HOME と保持役のフォルダ（running.holderDir）のまま、アプリだけを起動し直す。
async function restartApp(running, entry = '.') {
  if (!running.closed) await running.app.close();
  const { _electron } = require('@playwright/test');
  const { tmpHome } = running;
  const env = { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome, SHELL: '/bin/zsh',
    VK_TERMINALS_E2E: '1', VK_TERMINALS_API_PORT: String(await getFreePort()), VK_TERMINALS_DISABLE_TAILSCALE_DETECTION: '1',
    VK_TERMINALS_HOLDER_RUN_DIR: running.holderDir || '', PATH: path.join(tmpHome, 'bin') + path.delimiter + process.env.PATH };
  delete env.CLAUDE_CONFIG_DIR; delete env.CODEX_HOME; delete env.ELECTRON_RUN_AS_NODE;
  running.app = await _electron.launch({ args: [entry], cwd: path.resolve(__dirname, '../../..'), env });
  running.closed = false;
  running.win = await running.app.firstWindow();
  await running.win.waitForSelector('#sidebar', { state: 'attached' });
}

module.exports = { restartApp };
