'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite, privateDirectory, readPrivateJson, createResidentFiles } = require('./residentAgentFiles');
const { serverProcessEnded } = require('./paneHolder');

// 定義を削除しても残るよう、常駐ごとのファイルとは別の1つのファイルに置く。
const recordsFile = dataDirectory => path.join(dataDirectory, 'resident-agents', 'stops.json');
const positive = value => Number.isInteger(value) && value > 1;

const serverRecord = value => (value && positive(value.pid) && Number.isInteger(value.startTime)
  ? { pid: value.pid, startTime: value.startTime, ...Object.fromEntries(['socket', 'executable'].filter(key => typeof value[key] === 'string').map(key => [key, value[key]])) } : null);
// 引き渡し先のペインの場所。揃っていなければ持たない。
const paneLocation = value => (value && /^%\d+$/.test(value.paneId) && positive(value.pid) ? { paneId: value.paneId, pid: value.pid } : {});

/**
 * 保存した控えを読む。読めなければ警告して空にする。
 *
 * @returns {{server: object|null, panes: object[], handovers: object[]}}
 *   server: 最後に接続した tmux サーバー。panes: 終了を確かめていない配下のあるペイン。handovers: 通常のペインへの引き渡しを終えていないもの。
 */
function readStopRecords(dataDirectory) {
  let saved = null;
  try { saved = readPrivateJson(recordsFile(dataDirectory), 1024 * 1024); }
  catch (error) { if (error.code !== 'ENOENT') console.warn('Resident stop records:', error.message); }
  const list = value => (Array.isArray(value) ? value : []);
  const children = value => list(value).filter(child => Array.isArray(child) && positive(child[0]) && typeof child[1] === 'string');
  // 準備の分は、常駐の記録に終了を始めた印がある起動のものだけを、指示を送ったあとのものとして戻す。
  let marked = null;
  const started = token => {
    if (!marked) {
      let records = [];
      try { records = createResidentFiles(dataDirectory).list(); } catch (error) { console.warn('Resident records:', error.message); }
      marked = new Set(records.flatMap(record => [record.restartToken, record.handoff?.terminatingToken, ...(Array.isArray(record.discardedTokens) ? record.discardedTokens : [])]));
    }
    return !!token && marked.has(token);
  };
  return {
    server: serverRecord(saved?.server),
    panes: list(saved?.panes).filter(item => item && /^\d+$/.test(item.id) && /^%\d+$/.test(item.paneId)
      && positive(item.pid) && Array.isArray(item.children) && item.children.every(child => Array.isArray(child) && positive(child[0]) && typeof child[1] === 'string'))
      .map(({ prepared, ...item }) => (prepared && started(item.token) ? { ...item, children: [...item.children, ...children(prepared)] } : item)).filter(item => item.children.length),
    handovers: list(saved?.handovers).filter(item => item && typeof item.token === 'string' && item.token)
      .map(item => ({ token: item.token, server: serverRecord(item.server), ...paneLocation(item) })),
  };
}
function writeStopRecords(dataDirectory, records) {
  const file = recordsFile(dataDirectory);
  privateDirectory(path.dirname(file));
  if (records.server || records.panes.length || records.handovers.length) atomicWrite(file, JSON.stringify(records));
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
 */
function createResidentPaneStop({ processStartedAt = async () => undefined, save = () => {}, committed = () => false } = {}) {
  const panes = new Map(); // id → { pane, token, children: Map(pid → 起動時刻) }。children は停止の指示を始めて、終了を確かめていない配下。
  const controller = new AbortController();
  const { signal } = controller;
  const handovers = new Map(); // 起動の持ち主のトークン → { server, paneId?, pid? }（そのペインがある場所）
  let server = null; // 最後に接続した tmux サーバー
  const deferred = () => [...handovers].map(([token, place]) => ({ token, ...place }));
  // 保存・復元の対象にする配下。指示を 1 つも送らずに終わった停止で見つけた分（baseline に無いもの）は、メモリで追うだけにする。
  const kept = ({ children, baseline }) => [...children].filter(([pid]) => !baseline || baseline.has(pid));
  // 指示を送る準備をしている間に書く、まだ指示を送っていない配下。pending() は使わず、復元は常駐の記録に終了を始めた印があるときだけ使う。
  const prepared = ({ children, baseline, preparing }) => (preparing && baseline ? [...children].filter(([pid]) => !baseline.has(pid)) : []);
  // 配下を控えているペインだけを保存する。
  const snapshot = () => ({
    server,
    panes: [...panes].map(([id, item]) => {
      const staged = prepared(item);
      return { id, paneId: item.pane.paneId, pid: item.pane.pid, server: item.pane.server || item.pane.holder?.server || null, token: item.token, children: kept(item),
        ...(staged.length ? { prepared: staged } : {}) };
    }).filter(record => record.children.length || record.prepared),
    handovers: deferred(),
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
  // 終了の直前の確認より前に、指示を送る対象を準備の控えとして保存する。保存できなければ例外（確認へ進まず、何も送らない）。
  const prepare = item => () => {
    item.baseline ||= new Map(item.children);
    item.preparing = true;
    persist();
    item.staged = new Set(item.children.keys());
  };
  // 配下へ終了の指示を送る直前に呼ぶ。見つけた配下もすべて保存できたときだけ戻る（保存できなければ、指示は送られない）。
  // 直前の確認が常駐の記録に終了の開始を保存していれば、ここで保存できなくても、準備の控えから次の起動で戻せるため、指示を送る。
  const commitTargets = item => () => {
    const { baseline } = item;
    item.baseline = null;
    try { persist(); } catch (error) {
      if (item.staged && [...item.children.keys()].every(pid => item.staged.has(pid)) && committed(item.token)) {
        console.warn('Resident stop records:', error.message);
        return;
      }
      item.baseline = baseline;
      throw error;
    }
  };
  // 準備を終える。指示を送らなかった回は、準備の分を消す。指示を送ったあとは、控えた配下として保存し直す。
  const settle = item => {
    item.preparing = false;
    delete item.staged;
    persistQuietly();
  };
  const forget = (id, item) => {
    if (panes.get(String(id)) !== item) return;
    panes.delete(String(id));
    persistQuietly();
  };
  // 確かめられないときの例外（residentPaneUnconfirmed。アプリの終了で打ち切ったときは residentStopAborted も付ける）。
  const unconfirmed = error => Object.assign(new Error(error.message), { residentPaneUnconfirmed: true, residentStopAborted: signal.aborted });
  return {
    /** 前のアプリが保存した、サーバーの記録と引き渡し待ちを戻す。 */
    load(records) {
      server = records.server;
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
      if (item?.pane === pane) { item.token = pane.residentToken || item.token; return; }
      const carried = pane.paneId ? [...panes].find(([, other]) => other.pane.paneId === pane.paneId && other.pane.pid === pane.pid) : undefined;
      if (carried) panes.delete(carried[0]);
      const previous = carried?.[1] || item;
      panes.set(key, { pane, token: pane.residentToken || carried?.[1].token || null, children: previous?.children || new Map(), baseline: previous?.baseline });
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
     */
    async stop(id, stopChildren = async () => {}, { guard = () => true } = {}) {
      const item = panes.get(String(id));
      if (!item) return;
      const { pane, children } = item;
      item.token = pane.residentToken || item.token;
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
            const result = await stopChildren(pane.pid, startedAt, { targets: children, onPrepare: prepare(item), onTargets: commitTargets(item), rootGone: !present, signal });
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
      } finally {
        if (panes.get(String(id)) === item && item.preparing) settle(item);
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
      item.token = item.pane.residentToken || item.token;
      try {
        signal.throwIfAborted();
        // 対象は控えた配下に決まっているため、終了の直前の確認より前に、メモリだけで追う分も含めて準備の控えを保存する。
        prepare(item)();
        if (await stopChildren(item.pane.pid, undefined, { targets: item.children, onTargets: commitTargets(item), rootGone: true, signal }) === 'deferred') return 'deferred';
      } catch (error) {
        throw unconfirmed(error);
      } finally {
        settle(item);
      }
      item.children.clear();
      persistQuietly();
    },
  };
}
module.exports = { createResidentPaneStop, readStopRecords, writeStopRecords, restoredStopPane };
