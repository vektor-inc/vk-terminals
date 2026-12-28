'use strict';

/**
 * 保持役（tmux）との接続の状態を持つ。状態は次の3つ。
 * - connected: つながっている。
 * - absent: このソケットの保持役のサーバーが無いと確かめた。
 * - unconfirmed: つながっておらず、サーバーが無いとも確かめられない。「無い」とは扱わず、接続をやり直す。
 *
 * @param {object} deps
 *   getHolder()・setHolder(holder): 本体が持つ保持役。
 *   create({ create }): TmuxHolder を作る。create が false なら、動いているサーバーへの接続だけを行う。
 *   socket(): 保持役のソケット。env・tmux: 保持役と同じ環境と実行ファイル。
 *   enabled(): このアプリが保持役を使うか。record(): 保存してあるサーバーの記録。onConnect(holder): 接続した直後に呼ぶ。
 */
function createHolderConnection({ getHolder, setHolder, create, socket, env = process.env, tmux = 'tmux', enabled = () => true, record = () => null, onConnect = () => {},
  holder = require('./paneHolder') }) {
  let state = null; // まだ調べていなければ null。
  let probing = null;
  const connected = () => !!getHolder()?.active;
  const query = () => ({ env, record: record() });

  function open(options = {}) {
    if (connected()) return getHolder();
    try {
      const opened = create({ create: options.create !== false });
      setHolder(opened);
      state = 'connected';
      try { onConnect(opened); } catch (error) { console.warn('tmux holder record:', error.message); }
      return opened;
    } catch (error) {
      state = error.code === 'HOLDER_UNCONFIRMED' ? 'unconfirmed' : holder.holderServerPresenceSync(socket(), query());
      throw error;
    }
  }
  // ソケットに応答があるか。'answered'（応答した）・'none'（ソケットが無い・接続を拒まれた）・'failed'（応答を確かめられない）。
  async function ping(signal) {
    if (!holder.isHolderSocketReady(socket())) return 'none';
    return new Promise(resolve => {
      require('node:child_process').execFile(tmux, ['-S', socket(), 'list-sessions'], { env: holder.serverEnvironment(env), encoding: 'utf8', timeout: 3000, signal },
        (error, _stdout, stderr) => resolve(!error ? 'answered' : /no server running|connection refused|error connecting to|failed to connect/i.test(String(stderr)) ? 'none' : 'failed'));
    });
  }
  const recover = () => holder.recoverHolderSocket(socket(), { ...query(), env: holder.serverEnvironment(env), tmux });

  async function investigate(signal) {
    if (enabled()) {
      const answer = await ping(signal);
      if (answer === 'answered') {
        try { open({ create: false }); return state; }
        catch (error) { console.warn('tmux holder could not be connected:', error.message); return state; }
      }
      if (answer === 'none') await recover();
    }
    state = await holder.holderServerPresence(socket(), { ...query(), signal });
    return state;
  }
  return {
    open,
    get state() { return connected() ? 'connected' : state === 'connected' ? null : state; },
    /** いまの状態を調べる。つながっていなければ接続をやり直す。新しいサーバーは作らない。 */
    async probe({ signal } = {}) {
      if (connected()) return 'connected';
      if (!probing) probing = investigate(signal).finally(() => { probing = null; });
      return probing;
    },
    /** 接続しているサーバー（except）のほかに、このソケットの保持役のサーバーが無いか。 */
    others: (except, { signal } = {}) => holder.holderServerPresence(socket(), { ...query(), except, signal }),
    /**
     * 起動時の接続の前に呼ぶ。ソケットが無ければ作り直させ、戻るまで main を止めずに待つ（上限 waitMs）。
     * 応答を確かめられないサーバーがあれば false（同期の接続を始めない）。
     */
    async prepare({ waitMs = 3000, intervalMs = 50 } = {}) {
      const answer = await ping();
      // 残るサーバーが無ければ、接続へ進んで本来の失敗理由を受け取る。
      if (answer === 'failed' && await holder.holderServerPresence(socket(), query()) !== 'absent') { state = 'unconfirmed'; return false; }
      if (answer === 'none' && await recover()) {
        for (let waited = 0; waited < waitMs && !holder.isHolderSocketReady(socket()); waited += intervalMs) {
          await new Promise(resolve => setTimeout(resolve, intervalMs));
        }
      }
      return true;
    },
    /** 周期の処理。消えたソケットを作り直させ、確かめられない状態なら接続をやり直す。 */
    async retry() {
      if (!enabled()) return;
      if (connected()) { await getHolder().recoverSocket(); return; }
      if (state === 'unconfirmed') await this.probe();
    },
  };
}

module.exports = { createHolderConnection };
