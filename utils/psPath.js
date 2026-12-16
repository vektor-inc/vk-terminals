'use strict';

const fs = require('node:fs');
let psPath;

// PATH の各候補で起動を繰り返さないよう、最初の確認結果を共有する。
function getPsPath() {
  psPath ??= ['/bin/ps', '/usr/bin/ps'].find((candidate) => fs.existsSync(candidate)) || 'ps';
  return psPath;
}

module.exports = { getPsPath };
