'use strict';
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_PIXELS = 32000000;

/** 復号前に形式と寸法を制限する。拡張子・申告 MIME は使わない。 */
function inspectImage(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_IMAGE_BYTES) throw new Error('画像は1枚10 MBまでです。縮小してから添付してください。');
  let width, height, format;
  if (bytes.length >= 33 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) && bytes.toString('ascii', 12, 16) === 'IHDR') {
    width = bytes.readUInt32BE(16); height = bytes.readUInt32BE(20); format = 'png';
  } else if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    format = 'jpeg';
    let offset = 2;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset++] !== 0xff) break;
      while (bytes[offset] === 0xff) offset++;
      const marker = bytes[offset++];
      if (marker === 0xda || marker === 0xd9) break;
      if (marker === 1 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      const size = bytes.readUInt16BE(offset);
      if (size < 2 || offset + size > bytes.length) break;
      if ([0xc0, 0xc1, 0xc2].includes(marker) && size >= 8) { height = bytes.readUInt16BE(offset + 3); width = bytes.readUInt16BE(offset + 5); break; }
      offset += size;
    }
  }
  if (!format || !width || !height) throw new Error('PNG・JPEGの画像を選んでください。');
  if (width * height > MAX_PIXELS) throw new Error('画像は3,200万画素までです。縮小してから添付してください。');
  return { width, height, format };
}

// ファイル名は表示用の情報だけにし、配達文・パスには使わない。
const imageName = value => (typeof value === 'string' ? value.slice(0, 240) : '画像').normalize('NFC').replace(/[\p{C}\p{Zl}\p{Zp}<>|`/\\]/gu, '').slice(0, 120) || '画像';
module.exports = { inspectImage, imageName, MAX_IMAGE_BYTES, MAX_PIXELS };
