'use strict';
// nativeImage は utilityProcess では使えないため、画像だけを扱う独立した Electron プロセスで復号する。
const { app, nativeImage } = require('electron');
const { inspectImage } = require('./residentRoomImageHeader');
app.setPath('userData', process.argv[2]);
app.setPath('sessionData', process.argv[2]);
if (process.platform === 'darwin') app.dock?.hide();
app.disableHardwareAcceleration();
const chunks = [];
let size = 0;
process.stdin.on('data', chunk => {
  size += chunk.length;
  if (size > 10 * 1024 * 1024) process.exit(1);
  chunks.push(chunk);
});
process.stdin.on('end', async () => {
  try {
    await app.whenReady();
    const bytes = Buffer.concat(chunks);
    const header = inspectImage(bytes);
    const image = nativeImage.createFromBuffer(bytes);
    if (image.isEmpty()) throw new Error('画像を復号できませんでした。');
    const dimensions = image.getSize();
    // JPEG の回転情報による縦横入れ替えは許す。
    if (dimensions.width * dimensions.height !== header.width * header.height) throw new Error('画像の寸法が一致しません。');
    const ratio = Math.min(1, 400 / dimensions.width, 256 / dimensions.height);
    const thumbnail = image.resize({ width: Math.max(1, Math.round(dimensions.width * ratio)), height: Math.max(1, Math.round(dimensions.height * ratio)) }).toPNG();
    process.stdout.write(JSON.stringify({ ...header, thumbnail: thumbnail.toString('base64') }), () => app.exit(0));
  } catch { app.exit(1); }
});
