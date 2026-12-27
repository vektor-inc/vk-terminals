'use strict';
const path = require('node:path');
const { createJsonlLog } = require('./jsonlLog');

/** 本文を受け取らず、送信結果だけを上限付きのファイルへ保存する。 */
function createPaneSendLog(dataDir, { maxBytes = 1024 * 1024, fsImpl } = {}) {
  const write = createJsonlLog(path.join(dataDir, 'pane-send-log.jsonl'), { maxBytes, fsImpl, label: 'pane-send' });
  return ({ time, id, source, target, engine, result, reason }) => write({ time, id, source, target, engine, result, reason });
}
module.exports = { createPaneSendLog };
