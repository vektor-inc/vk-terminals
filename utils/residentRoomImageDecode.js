'use strict';
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

/** 大きな画像の復号と縮小を本体のイベントループから分離する。 */
async function decodeImage(bytes, executable = process.execPath) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'vkt-room-image-'));
  try {
    return await new Promise((resolve, reject) => {
      const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
      const entry = require('electron').app?.isPackaged ? '--vkt-room-image-decoder' : path.join(__dirname, 'residentRoomImageDecoder.js');
      const child = spawn(executable, [entry, directory], { env, stdio: ['pipe', 'pipe', 'ignore'] });
      const output = []; let length = 0;
      const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
      child.stdout.on('data', chunk => { length += chunk.length; if (length > 2 * 1024 * 1024) child.kill('SIGKILL'); else output.push(chunk); });
      child.on('error', reject);
      child.stdin.on('error', () => { /* 終了コードで復号失敗を返す。 */ });
      child.on('close', code => {
        clearTimeout(timer);
        if (code !== 0) return reject(new Error('画像を読み込めませんでした。もう一度添付してください。'));
        try { resolve(JSON.parse(Buffer.concat(output).toString())); } catch (error) { reject(error); }
      });
      child.stdin.end(bytes);
    });
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}
module.exports = { decodeImage };
