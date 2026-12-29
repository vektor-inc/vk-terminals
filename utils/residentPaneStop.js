'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite, privateDirectory, readPrivateJson } = require('./residentAgentFiles');
const { isValidConversationId } = require('../renderer/claudeModel');
const { serverProcessEnded } = require('./paneHolder');

// 定義を削除しても残るよう、常駐ごとのファイルとは別の1つのファイルに置く。
const recordsFile = dataDirectory => path.join(dataDirectory, 'resident-agents', 'stops.json');
const positive = value => Number.isInteger(value) && value > 1;

const serverRecord = value => (value && positive(value.pid) && Number.isInteger(value.startTime)
  ? { pid: value.pid, startTime: value.startTime, ...Object.fromEntries(['socket', 'executable'].filter(key => typeof value[key] === 'string').map(key => [key, value[key]])) } : null);
// 引き渡し先のペインの場所。揃っていなければ持たない。
const paneLocation = value => (value && /^%\d+$/.test(value.paneId) && positive(value.pid) ? { paneId: value.paneId, pid: value.pid } : {});

// ── 保存した内容の検証。書き込み側が出す形だけを正しいとする。 ──
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const isText = (value, pattern) => typeof value === 'string' && pattern.test(value);
const isPaneNumber = value => isText(value, /^\d+$/);
const isPaneId = value => isText(value, /^%\d+$/);
const isServer = value => value === null || (isObject(value) && !!serverRecord(value)
  && ['socket', 'executable'].every(key => value[key] === undefined || typeof value[key] === 'string'));
const isPaneRow = item => isObject(item) && isPaneNumber(item.id) && isPaneId(item.paneId) && positive(item.pid) && isServer(item.server)
  && (item.token === null || isValidConversationId(item.token))
  && Array.isArray(item.children) && item.children.length > 0
  && item.children.every(child => Array.isArray(child) && child.length === 2 && positive(child[0]) && typeof child[1] === 'string');
const isHandoverRow = item => isObject(item) && isValidConversationId(item.token) && isServer(item.server)
  && ((item.paneId === undefined && item.pid === undefined) || (isPaneId(item.paneId) && positive(item.pid)));
// 印は 2 つの形だけ: 移行が書く「トークンだけの行」と、停止が書く「ペインの場所付きの行」。
const isMarkRow = item => {
  if (!isObject(item) || !isValidConversationId(item.token)) return false;
  const keys = Object.keys(item).sort().join();
  return keys === 'token'
    || (keys === 'id,paneId,pid,server,token' && isPaneNumber(item.id) && isPaneId(item.paneId) && positive(item.pid) && isServer(item.server));
};
const isStopRecords = saved => isObject(saved) && (saved.server === undefined || isServer(saved.server))
  && [['panes', isPaneRow], ['handovers', isHandoverRow], ['marks', isMarkRow]].every(([key, valid]) => Array.isArray(saved[key]) && saved[key].every(valid))
  && saved.legacy === undefined;

/**
 * 保存した控えを読む。読めなければ警告して空にする。
 *
 * @returns {{server: object|null, panes: object[], handovers: object[], marks: object[], legacy: boolean}}
 *   server: 最後に接続した tmux サーバー。panes: 終了を確かめていない配下のあるペイン。handovers: 通常のペインへの引き渡しを終えていないもの。
 *   marks: 終了の指示を始めた起動（持ち主のトークンと、ペインの場所）。legacy: 停止の記録を正しく読めていない（変更前のアプリの保存を含む）か、その移行を終えていない。
 */
function readStopRecords(dataDirectory) {
  let saved = null; let found = false; let unreadable = false;
  try { saved = readPrivateJson(recordsFile(dataDirectory), 1024 * 1024); found = true; }
  catch (error) { if (error.code !== 'ENOENT') { unreadable = true; console.warn('Resident stop records:', error.message); } }
  const list = value => (Array.isArray(value) ? value : []);
  // ファイルがあるのに、どれか 1 つでも形が合わない内容は、正しく読めたと扱わない（使える行は使う）。移行を終えていない内容（legacy）も同じ。
  const incomplete = found && !isStopRecords(saved);
  return {
    server: serverRecord(saved?.server),
    panes: list(saved?.panes).filter(item => item && /^\d+$/.test(item.id) && /^%\d+$/.test(item.paneId)
      && positive(item.pid) && Array.isArray(item.children) && item.children.length && item.children.every(child => Array.isArray(child) && positive(child[0]) && typeof child[1] === 'string')),
    handovers: list(saved?.handovers).filter(item => item && typeof item.token === 'string' && item.token)
      .map(item => ({ token: item.token, server: serverRecord(item.server), ...paneLocation(item) })),
    // 持ち主のトークンが正しい印は、場所の形が違っても落とさない（トークンだけの行にする）。
    marks: list(saved?.marks).filter(item => isValidConversationId(item?.token)).map(item => (isMarkRow(item) ? item : { token: item.token })),
    legacy: unreadable || incomplete,
  };
}
function writeStopRecords(dataDirectory, records) {
  const file = recordsFile(dataDirectory);
  privateDirectory(path.dirname(file));
  if (records.server || records.panes.length || records.handovers.length || records.marks?.length || records.legacy) atomicWrite(file, JSON.stringify(records));
  else fs.rmSync(file, { force: true });
}

/**
 * 前のアプリで控えたペインを、停止の確認に使う形にする。実物は、控えたときの tmux サーバーで照合する。
 *
 * @param {object} saved readStopRecords の1件
 * @param {Function} getHolder いまの保持役（無ければ null）
 */
function restoredStopPane(saved, getHolder) {
  const holder = () => (getHolder()?.active ? getHolder() : null);
  const pane = {
    isTmuxPane: true, paneId: saved.paneId, pid: saved.pid, server: saved.server || undefined, residentToken: saved.token || null,
    exit() {},
    holder: {
      async hasPane(target, options = {}) {
        if (holder()) return holder().hasPane(target, options);
        if (await serverProcessEnded(target.server, options)) return false;
        throw new Error('tmux holder is not connected');
      },
      async killPaneConfirmed(target, options) {
        if (!holder()) throw new Error('tmux holder is not connected');
        return holder().killPaneConfirmed(target, options);
      },
    },
  };
  return pane;
}

/**
 * 保持役（tmux）の常駐ペインを終了し、ペインと配下のプロセスの両方が消えたことを確かめる。
 * 制御クライアントが落ちると、実物が残っていてもペインの一覧（ptys）から外れるため、消えたと確かめるまで別に控える。
 * 控えは、ペインが消えて、終了の指示を始めた配下の終了も確かめるまで外さない。配下は記録し、次の起動へ引き継ぐ。
 *
 * @param {object} [deps] processStartedAt(pid, { signal }): そのプロセスの起動時刻（ps の lstart の値）。
 *   save(records): readStopRecords の形の控えを保存する。
 * 終了の指示を始めた事実（印）は、この控えにだけ持つ。最初の指示の直前に、終了の対象の配下と 1 回の書き込みで保存する。
 */
function createResidentPaneStop({ processStartedAt = async () => undefined, save = () => {} } = {}) {
  const panes = new Map(); // id → { pane, token, children: Map(pid → 起動時刻) }。children は停止の指示を始めて、終了を確かめていない配下。
  const controller = new AbortController();
  const { signal } = controller;
  const handovers = new Map(); // 起動の持ち主のトークン → { server, paneId?, pid? }（そのペインがある場所）
  let server = null; // 最後に接続した tmux サーバー
  const marks = new Map(); // 終了の指示を始めた起動の持ち主のトークン → ペインの場所（保存しないものは null。指示を送った事実はメモリに残る）
  let legacy = false; // 停止の記録を正しく読めていない。移行を終えるまで、その旨も保存する。
  let migrated = false; // このアプリで移行を行った。
  const deferred = () => [...handovers].map(([token, place]) => ({ token, ...place }));
  // 保存・復元の対象にする配下。指示を 1 つも送らずに終わった停止で見つけた分（baseline に無いもの）は、メモリで追うだけにする。
  const kept = ({ children, baseline }) => [...children].filter(([pid]) => !baseline || baseline.has(pid));
  // 配下を控えているペインだけを保存する。
  const snapshot = () => ({
    server,
    panes: [...panes].map(([id, item]) => (
      { id, paneId: item.pane.paneId, pid: item.pane.pid, server: item.pane.server || item.pane.holder?.server || null, token: item.token, children: kept(item) }
    )).filter(record => record.children.length),
    handovers: deferred(),
    marks: [...marks].filter(([, place]) => place).map(([token, place]) => ({ token, ...place })),
    ...(legacy ? { legacy: true } : {}),
  });
  let saved = JSON.stringify(snapshot()); // 保存に成功した内容。
  let unsaved = false; // 直前の書き込みに失敗し、ファイルが控えより古い。
  const persist = () => {
    const records = snapshot();
    const serialized = JSON.stringify(records);
    if (serialized !== saved) {
      try { save(records); } catch (error) { unsaved = true; throw error; }
      saved = serialized;
    }
    unsaved = false;
  };
  // ファイルへ保存できたかを返す。
  const persistQuietly = () => {
    try { persist(); return true; } catch (error) { console.warn('Resident stop records:', error.message); return false; }
  };
  // 終了の指示を送る直前に呼ぶ。見つけた配下もすべて保存できたときだけ戻る。保存できなければ、対象を戻して例外にし、指示は送らせない。
  const commit = (item, undo = () => {}) => {
    const { baseline } = item;
    item.baseline = null;
    try { persist(); } catch (error) { item.baseline = baseline; undo(); throw error; }
  };
  const commitTargets = item => () => commit(item);
  // 保存に使う持ち主。終了を確かめていない配下がある間は、控えた持ち主を tmux の値で書き換えない。
  const ownerToken = (item, pane) => (item.children.size ? item.token : pane.residentToken || item.token);
  const forget = (id, item) => {
    if (panes.get(String(id)) !== item) return;
    panes.delete(String(id));
    // ペインの終了を確かめたので、そのペインの印も消す。
    for (const [token, place] of marks) if (place?.paneId && place.paneId === item.pane.paneId && place.pid === item.pane.pid) marks.set(token, null);
    persistQuietly();
  };
  // 確かめられないときの例外（residentPaneUnconfirmed。アプリの終了で打ち切ったときは residentStopAborted も付ける）。
  const unconfirmed = error => Object.assign(new Error(error.message), { residentPaneUnconfirmed: true, residentStopAborted: signal.aborted });
  return {
    /** 前のアプリが保存した、サーバーの記録と引き渡し待ちを戻す。 */
    load(records) {
      server = records.server;
      legacy = records.legacy === true;
      for (const { token, ...place } of records.marks || []) marks.set(token, place);
      for (const { token, ...place } of records.handovers) handovers.set(token, place);
      saved = null;
    },
    /** 接続した tmux サーバーを控え、ファイルへ保存できたかを返す。 */
    rememberServer(value) {
      if (!value) return false;
      const same = server?.pid === value.pid && server.startTime === value.startTime && server.socket === value.socket;
      const executable = value.executable || (same ? server.executable : undefined);
      server = { pid: value.pid, startTime: value.startTime, socket: value.socket, ...(executable ? { executable } : {}) };
      return persistQuietly();
    },
    server: () => server,
    /**
     * この持ち主の起動へ、最初の終了の指示を送る直前に呼ぶ。印と、控えている配下を、1 回の書き込みで保存する。
     * 保持役のペインで保存できなければ例外（呼び出し側は指示を送らない）。それ以外のペインは開き直すと残らないため、メモリにだけ持つ。
     */
    markStarted(id, token) {
      if (!token) return;
      const item = panes.get(String(id));
      const before = marks.get(token);
      marks.set(token, item ? { id: String(id), paneId: item.pane.paneId, pid: item.pane.pid, server: item.pane.server || item.pane.holder?.server || null } : before || null);
      if (!item) return;
      // 配下の記録も、印と同じ持ち主で保存する（開き直したアプリは、この持ち主で停止を引き継ぐ）。
      const owner = item.token;
      item.token = token;
      commit(item, () => {
        item.token = owner;
        if (before === undefined) marks.delete(token); else marks.set(token, before);
      });
    },
    isStarted: token => marks.has(token),
    /** 終了の指示を始めていないと確かめられないときは true（印があるか、停止の記録を正しく読めていない）。 */
    mayHaveStarted: token => legacy || marks.has(token),
    /** 終了を確かめたか、新しい起動を採用した。保存した印は消し、指示を送った事実はアプリの実行中だけ残す。 */
    clearStarted(token) { if (marks.get(token)) { marks.set(token, null); persistQuietly(); } },
    /**
     * 停止の記録を正しく読めていないときだけ、終了を始めた可能性のあるトークンを印にする（安全側に扱う）。
     * complete（トークンをすべて集められた）のときに移行を終え、そうでなければ次の起動で続ける。
     */
    settleLegacy(tokens, complete = true) {
      if (!legacy || migrated) return;
      migrated = true;
      for (const token of tokens) if (token) marks.set(token, marks.get(token) || {});
      legacy = !complete;
      persistQuietly();
    },
    /** 書き込みに失敗したままの内容が無ければ true。 */
    persisted: () => !unsaved,
    /** 控えを保存し直し、保存できたかを返す。 */
    flush: persistQuietly,
    /** 通常のペインへ戻す相手を控える。保存できなければ例外（呼び出し側は、起動票を消さない）。 */
    defer(token, paneServer = null) {
      const added = !handovers.has(token);
      if (added) handovers.set(token, { server: paneServer || server });
      try { persist(); } catch (error) { if (added) handovers.delete(token); throw error; }
    },
    deferred,
    /**
     * 引き渡し待ちの相手に、見つけたペインの場所を足して保存する。トークンを消す前に呼ぶ。保存できなければ例外。
     * 引き渡し待ちでないトークンでは何もしない。
     */
    locateDeferred(token, { server: paneServer, paneId, pid }) {
      const before = handovers.get(token);
      if (!before) return;
      handovers.set(token, { server: paneServer || before.server, ...paneLocation({ paneId, pid }) });
      try { persist(); } catch (error) { handovers.set(token, before); throw error; }
    },
    resolveDeferred(token) { if (handovers.delete(token)) persistQuietly(); },
    /** 常駐のペインを控える。保持役のペインでないものは控えない。同じペインを別の番号で控えていれば、引き継ぐ。 */
    track(id, pane) {
      if (!pane?.isTmuxPane) return;
      const key = String(id);
      const item = panes.get(key);
      if (item?.pane === pane) { item.token = ownerToken(item, pane); return; }
      const carried = pane.paneId ? [...panes].find(([, other]) => other.pane.paneId === pane.paneId && other.pane.pid === pane.pid) : undefined;
      if (carried) panes.delete(carried[0]);
      const previous = carried?.[1] || item;
      panes.set(key, { pane, token: previous ? ownerToken(previous, pane) : pane.residentToken || null, children: previous?.children || new Map(), baseline: previous?.baseline });
      if (carried) persistQuietly();
    },
    /** 前のアプリの記録を控えに戻す。 */
    carry(record, pane) {
      panes.set(String(record.id), { pane, token: record.token || null, children: new Map(record.children) });
      saved = null;
    },
    /** 控えているペインが同じもので、終了を確かめていない配下が無いときだけ、控えを外す。 */
    untrack(id, pane) {
      const item = panes.get(String(id));
      if (item && item.pane === pane && !item.children.size) forget(id, item);
    },
    /** ペインの終了が確定した。終了を確かめていない配下が残っている控えは保つ。 */
    exited(id, pane) { this.untrack(id, pane); },
    get: id => panes.get(String(id))?.pane,
    tracks: id => panes.has(String(id)),
    hasChildren: id => !!panes.get(String(id))?.children.size,
    /** 終了を確かめていない配下がある控えの [番号, 起動の持ち主のトークン]。 */
    pending: () => [...panes].filter(([, item]) => kept(item).length).map(([id, item]) => [id, item.token]),
    signal,
    /** アプリの終了が始まった。以後の確認は待たずに失敗にする。 */
    abort: () => controller.abort(),
    /**
     * 残っていれば、配下の終了（stopChildren(pid, 起動時刻, { targets, onTargets, rootGone, signal })）とペインの終了を行う。
     * ペインが消えていても、終了を確かめていない配下があれば、その終了を続ける。両方が消えたと確かめたときだけ成功にする。
     * 配下は、終了の指示を送る前に保存する（保存できなければ送らない）。
     * guard は、ペインを終了する指示の直前に killPaneConfirmed が確かめる。偽なら何も終了せず、控えを呼ぶ前のまま残して 'deferred' を返す
     * （配下への最初の指示の直前の確認は、stopChildren が行い、'deferred' を返す）。
     * confirmed は、呼び出し側が確かめた起動の持ち主。保存した配下が無いときは、新しく控える配下をこの持ち主で保存する
     * （ペインの持ち主を元へ戻せなかったときも、開き直したアプリが停止を引き継げる）。
     */
    async stop(id, stopChildren = async () => {}, { guard = () => true, ownerToken: confirmed = null } = {}) {
      const item = panes.get(String(id));
      if (!item) return;
      const { pane, children } = item;
      const before = item.token;
      item.token = (!kept(item).length && confirmed) || ownerToken(item, pane);
      // 配下を 1 回も保存できなければ、持ち主も呼ぶ前へ戻す。
      let committed = false;
      const onTargets = () => {
        commit(item, () => { if (!committed) item.token = before; });
        committed = true;
      };
      const exists = () => pane.holder.hasPane(pane, { signal });
      const recorded = new Map(children);
      // この回に指示を送らなければ、保存の対象は呼ぶ前の控えのまま。
      item.baseline ||= recorded;
      let deferred = false;
      try {
        signal.throwIfAborted();
        // 起動時刻は、ペインの照会より前に控える。取得の失敗で、ペインの照会を止めない。
        let startedAt;
        try { startedAt = await processStartedAt(pane.pid, { signal }); }
        catch (error) { console.warn('Resident shell start time:', error.message); }
        let present = await exists();
        if (present || children.size) {
          try {
            signal.throwIfAborted();
            // 起点を照合できる値が無いときは、配下への指示を保留する。
            if (present && !Number.isFinite(Date.parse(startedAt))) throw new Error('Resident shell start time is unavailable');
            const result = await stopChildren(pane.pid, startedAt, { targets: children, onTargets, rootGone: !present, signal });
            deferred = result === 'deferred';
            if (!deferred) {
              children.clear();
              persistQuietly();
              if (present) deferred = await pane.holder.killPaneConfirmed(pane, { signal, beforeSignal: guard }) === 'deferred';
            }
            if (deferred) {
              // 指示を送っていない配下は、停止の確認の対象にしない。
              children.clear();
              for (const [pid, value] of recorded) children.set(pid, value);
              persistQuietly();
            }
          } catch (error) {
            if (signal.aborted) throw error;
            present = await exists();
            if (present || children.size) throw error;
          }
        }
      } catch (error) {
        throw unconfirmed(error);
      }
      if (deferred) return 'deferred';
      pane.exit();
      forget(id, item);
    },
    /**
     * ペインは残したまま、控えている配下だけの終了を確かめる（同じペインで起動し直す前）。
     * stopChildren が 'deferred' を返したら（指示を送っていない）、控えを呼ぶ前のまま残して 'deferred' を返す。
     */
    async stopRecorded(id, stopChildren) {
      const item = panes.get(String(id));
      if (!item?.children.size) return;
      // この回に指示を送らなければ、保存の対象は呼ぶ前の控えのまま。
      item.baseline ||= new Map(item.children);
      try {
        signal.throwIfAborted();
        if (await stopChildren(item.pane.pid, undefined, { targets: item.children, onTargets: commitTargets(item), rootGone: true, signal }) === 'deferred') return 'deferred';
      } catch (error) {
        throw unconfirmed(error);
      }
      item.children.clear();
      persistQuietly();
    },
  };
}
module.exports = { createResidentPaneStop, readStopRecords, writeStopRecords, restoredStopPane };
