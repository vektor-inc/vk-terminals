'use strict';

/**
 * 保持役（tmux）との接続の状態を持つ。状態は次の3つ。
 * - connected: つながっている。
 * - absent: このソケットの保持役のサーバーが無いと確かめた。
 * - unconfirmed: つながっておらず、サーバーが無いとも確かめられない。「無い」とは扱わない。
 * 接続を確かめるのは起動時（attach）とペインの作成時（open）だけで、周期の処理はつながない。
 * 状態とは別に、ペインの作成からつないではいけない理由を2つ持つ（どちらかがあれば mayOpen が false）。
 * - startupBlocked: 起動時につなげなかった。サーバーが無いと確かめるまで下ろさない。
 * - reconnectBlocked: ペインの作成の接続が確かめられずに失敗した。応答があり制御クライアントが無いか、サーバーが無いと確かめたら下ろす。
 *
 * @param {object} deps
 *   getHolder()・setHolder(holder): 本体が持つ保持役。create(): TmuxHolder を作る。
 *   socket(): 保持役のソケット。env・tmux: 保持役と同じ環境と実行ファイル。
 *   enabled(): このアプリが保持役を使うか。record(): 保存してあるサーバーの記録。onConnect(holder): 接続した直後に呼ぶ。
 */
function createHolderConnection({ getHolder, setHolder, create, socket, env = process.env, tmux = 'tmux', enabled = () => true, record = () => null, onConnect = () => {},
  holder = require('./paneHolder') }) {
  let state = null; // まだ調べていなければ null。
  let probing = null;
  let startupBlocked = false; // 起動時の接続が終わっていないか、確かめられずに終わった。
  let reconnectBlocked = false; // 応答の無い tmux への接続を、ペインの作成のたびに繰り返さないための印。
  let attempts = 0; // 接続を試した回数。照会の間に接続を試していたら、古い結果で印を下ろさない。
  let retrying = null;
  const connected = () => !!getHolder()?.active;
  const query = () => ({ env, record: record() });

  function open() {
    if (connected()) return getHolder();
    attempts++;
    try {
      const opened = create();
      setHolder(opened);
      state = 'connected';
      startupBlocked = reconnectBlocked = false;
      try { onConnect(opened); } catch (error) { console.warn('tmux holder record:', error.message); }
      return opened;
    } catch (error) {
      // 応答が時間切れのときは、プロセスの一覧を同期で調べて main を重ねて止めない。
      state = ['HOLDER_UNCONFIRMED', 'ETIMEDOUT'].includes(error.code) ? 'unconfirmed' : holder.holderServerPresenceSync(socket(), query());
      reconnectBlocked = state === 'unconfirmed';
      throw error;
    }
  }
  const run = args => new Promise(resolve => {
    require('node:child_process').execFile(tmux, ['-S', socket(), ...args], { env: holder.serverEnvironment(env), encoding: 'utf8', timeout: 3000 },
      (error, stdout, stderr) => resolve({ error, stdout: String(stdout), stderr: String(stderr) }));
  });
  // ソケットの応答。answer は 'answered'（応答した）・'none'（ソケットが無い・接続を拒まれた）・'failed'（応答を確かめられない）。
  async function ping() {
    if (!holder.isHolderSocketReady(socket())) return { answer: 'none' };
    const { error, stdout, stderr } = await run(['list-sessions', '-F', '#{session_name}']);
    if (!error) return { answer: 'answered', session: stdout.split('\n').find(name => /^vk-terminals-\d+$/.test(name)) };
    return { answer: /no server running|connection refused|error connecting to|failed to connect/i.test(stderr) ? 'none' : 'failed' };
  }
  // 一覧を取れないときは、残っているものとして扱う。
  async function hasClients(session) {
    if (!session) return false;
    const { error, stdout } = await run(['list-clients', '-t', session, '-F', '#{client_pid}']);
    return !!error || !!stdout.trim();
  }
  async function waitForServer(intervalMs, expired) {
    let probed = await ping();
    const restoring = probed.answer === 'none' && await holder.recoverHolderSocket(socket(), { ...query(), env: holder.serverEnvironment(env) });
    while (!expired() && !connected() && ((restoring && probed.answer === 'none') || (probed.answer === 'answered' && await hasClients(probed.session)))) {
      await new Promise(resolve => setTimeout(resolve, intervalMs));
      probed = await ping();
    }
    // 残るサーバーが無ければ、接続へ進んで本来の失敗理由を受け取る。
    return probed.answer !== 'failed' || await holder.holderServerPresence(socket(), query()) === 'absent';
  }
  /**
   * 起動時の接続の前に呼ぶ。ソケットが無ければ作り直させ、戻るのと、直前のアプリの制御クライアントが離れるのを、
   * main を止めずに待つ。照会・復旧・待機の全体を waitMs で打ち切る。
   * 打ち切ったときと、応答を確かめられないサーバーがあるときは false（同期の接続を始めない）。
   */
  async function prepare({ waitMs = 3000, intervalMs = 50 } = {}) {
    let timer; let expired = false;
    const deadline = new Promise(resolve => { timer = setTimeout(() => { expired = true; resolve(false); }, waitMs); });
    const ready = await Promise.race([waitForServer(intervalMs, () => expired), deadline]).finally(() => clearTimeout(timer));
    if (ready || connected()) return true;
    state = 'unconfirmed';
    return false;
  }

  async function recheck() {
    if (!enabled()) return;
    if (connected()) { await getHolder().recoverSocket(); return; }
    if (state !== 'unconfirmed') return;
    if (reconnectBlocked) {
      const before = attempts;
      const { answer, session } = await ping();
      if (answer === 'answered' && session && !await hasClients(session) && attempts === before) reconnectBlocked = false;
    }
    await api.probe();
  }

  const api = {
    open,
    prepare,
    /** 起動時の接続。待っている間と、確かめられずに終わったあとは、ペインの作成からはつながない。 */
    async attach(options) {
      startupBlocked = true;
      try {
        if (!await prepare(options)) throw new Error('tmux holder server is not answering');
        const opened = open();
        startupBlocked = false;
        return opened;
      } catch (error) {
        startupBlocked = state === 'unconfirmed';
        throw error;
      }
    },
    get mayOpen() { return !startupBlocked && !reconnectBlocked; },
    get state() { return connected() ? 'connected' : state === 'connected' ? null : state; },
    /** いまの状態を調べる。つながっていなければ、サーバーの有無だけを非同期で調べる（接続はしない）。 */
    async probe({ signal } = {}) {
      if (connected()) return 'connected';
      if (!probing) {
        const before = getHolder();
        probing = holder.holderServerPresence(socket(), { ...query(), signal }).then(found => {
          // 調べている間に接続が入れ替わった結果は、使わない。
          if (connected()) return 'connected';
          if (getHolder() !== before) return 'unconfirmed';
          state = found;
          if (found === 'absent') startupBlocked = reconnectBlocked = false;
          return found;
        }).finally(() => { probing = null; });
      }
      return probing;
    },
    /** 接続しているサーバー（except）のほかに、このソケットの保持役のサーバーが無いか。 */
    others: (except, { signal } = {}) => holder.holderServerPresence(socket(), { ...query(), except, signal }),
    /**
     * 周期の処理（同時に1件）。つながっていれば消えたソケットを作り直させる。確かめられない状態なら、
     * 作成の接続を許せるか（応答があり制御クライアントが無い）と、サーバーの有無を調べる。接続はしない。
     */
    retry() {
      retrying ||= recheck().finally(() => { retrying = null; });
      return retrying;
    },
  };
  return api;
}

module.exports = { createHolderConnection };
