'use strict';
// 相談ルームの保存の、ワーカースレッド側（#734）。スレッドの本文の解析・保存・要約の再構築は、アプリの本体を止めないよう、ここで行う。
// 本体からは utils/residentRoomFiles.js が、依頼（{ id, op, args }）を送り、結果（{ id, ok, value | error }）を受け取る。
const { parentPort, workerData } = require('node:worker_threads');
const { createRoomCore } = require('./residentRoomCore');

const core = createRoomCore(workerData.dataDirectory);
const OPERATIONS = new Set(['loadIndex', 'loadOne', 'read', 'prepare', 'summarize']);

parentPort.on('message', ({ id, op, args }) => {
  try {
    if (!OPERATIONS.has(op)) throw new Error('unknown room operation');
    parentPort.postMessage({ id, ok: true, value: op === 'summarize' ? core.summarizeThread(...args) : core[op](...args) });
  } catch (error) {
    parentPort.postMessage({ id, ok: false, error: { message: error && error.message, code: error && error.code, kind: error && error.kind } });
  }
});
