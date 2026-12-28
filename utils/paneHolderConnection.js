'use strict';

/**
 * 保持役（tmux）との接続の状態を持つ。状態は次の3つ。
 * - connected: つながっている。
 * - absent: このソケットの保持役のサーバーが無いと確かめた。
 * - unconfirmed: つながっておらず、サーバーが無いとも確かめられない。「無い」とは扱わない。
 * 接続を確かめるのは起動時（attach）とペインの作成時（open）だけで、周期の処理はつながない。
 * サーバーの有無は非同期で調べ、結果を直後の同期の接続へ渡す（main を止めるプロセスの一覧の取得はしない）。
 * 状態とは別に、ペインの作成からつないではいけない理由を持つ（どれかがあれば mayOpen が false）。
 * - startupBlocked: 起動時につなげなかった。サーバーが無いと確かめるまで下ろさない。
 * - reconnectBlocked: ペインの作成の接続が確かめられずに失敗した。応答があり制御クライアントが無いか、サーバーが無いと確かめたら下ろす。
 * - unavailable: サーバーが無いと確かめた結果を渡した接続が失敗した。起動中は下ろさず、新設も接続も繰り返さない。
 *
 * @param {object} deps
 *   getHolder()・setHolder(holder): 本体が持つ保持役。create(presence): サーバーの有無の結果を渡して TmuxHolder を作る。
 *   socket(): 保持役のソケット。env・tmux: 保持役と同じ環境と実行ファイル。
 *   enabled(): このアプリが保持役を使うか。record(): 控えているサーバーの記録。
 *   persisted(): 記録の書き込みに失敗したままでないか。flush(): 記録を保存し直し、保存できたかを返す。
 *   onConnect(holder): サーバーの記録を保存する。接続した直後と、記録が不完全な間の周期の処理で呼ぶ。
 */
function createHolderConnection({ getHolder, setHolder, create, socket, env = process.env, tmux = 'tmux', enabled = () => true, record = () => null, onConnect = () => {},
  persisted = () => true, flush = () => true, holder = require('./paneHolder') }) {
  let state = null; // まだ調べていなければ null。
  let probing = null; // { unchanged, done }
  let startupBlocked = false; // 起動時の接続が終わっていないか、確かめられずに終わった。
  let reconnectBlocked = false; // 応答の無い tmux への接続を、ペインの作成のたびに繰り返さないための印。
  let unavailable = false;
  let attempts = 0; // 接続を試した回数。
  let handed = null; // 直後の同期の処理の open() に渡す、照会の結果。
  let retrying = null;
  let noting = null; // 記録の保存の途中の { holder, done }
  let noted = { holder: null, delay: 0, retryAt: 0 };
  let writing = { delay: 0, retryAt: 0 };
  const connected = () => !!getHolder()?.active;
  const query = () => ({ env, record: record() });

  /** いまの接続（つながっている保持役と、接続を試した回数）を控え、変わっていないかを調べる関数を返す。 */
  function mark() {
    const live = () => (connected() ? getHolder() : null);
    const held = live();
    const count = attempts;
    return () => live() === held && attempts === count;
  }

  // やり直すたびに間隔を倍にする（2秒から、上限1分）。
  const paced = (pace, started) => {
    pace.delay = Math.min(pace.delay * 2 || 2000, 60000);
    pace.retryAt = started + pace.delay;
  };

  // 書き込みだけに失敗した記録は、照会し直さずに保存する。
  function saveUnsaved() {
    if (persisted()) { writing = { delay: 0, retryAt: 0 }; return; }
    const started = Date.now();
    if (started >= writing.retryAt && !flush()) paced(writing, started);
  }

  // 接続した保持役の識別情報が控えに揃っているか（書き込みの成否は saveUnsaved が扱う）。
  function identified(current) {
    const saved = record();
    return !!saved?.executable && saved.socket === current.socket
      && saved.pid === current.server?.pid && saved.startTime === current.server.startTime;
  }

  // 記録を控える（同じ保持役では同時に1件）。識別情報が揃わなければ、次に照会するまでの間隔を空ける。
  function note(current) {
    if (noting?.holder === current) return noting.done;
    if (noted.holder !== current) noted = { holder: current, delay: 0, retryAt: 0 };
    const started = Date.now();
    let saving;
    try { saving = Promise.resolve(onConnect(current)); } catch (error) { saving = Promise.reject(error); }
    const done = saving.catch(error => console.warn('tmux holder record:', error.message)).then(() => {
      if (noting?.done === done) noting = null;
      if (noted.holder !== current) return;
      if (identified(current)) noted.delay = noted.retryAt = 0;
      else paced(noted, started);
    });
    noting = { holder: current, done };
    return done;
  }

  function open(found = handed) {
    if (connected()) return getHolder();
    // 照会のあとに接続が試されていれば、その結果は使わない。
    const presence = found?.unchanged() ? found.presence : undefined;
    attempts++;
    try {
      const opened = create(presence);
      setHolder(opened);
      state = 'connected';
      startupBlocked = reconnectBlocked = false;
      note(opened);
      return opened;
    } catch (error) {
      const definite = !['HOLDER_UNCONFIRMED', 'ETIMEDOUT'].includes(error.code);
      // 無いと確かめたうえでの失敗は、起動中に繰り返さない。
      unavailable ||= presence === 'absent';
      // 時間切れや、サーバーを残したかもしれない失敗は、無いと言い切らず次の非同期の照会で確かめる。
      state = presence === 'absent' && definite && !error.serverMayRemain ? 'absent' : 'unconfirmed';
      reconnectBlocked = state === 'unconfirmed';
      throw error;
    }
  }
  const run = (args, timeout) => new Promise(resolve => {
    require('node:child_process').execFile(tmux, ['-S', socket(), ...args], { env: holder.serverEnvironment(env), encoding: 'utf8', timeout },
      (error, stdout, stderr) => resolve({ error, stdout: String(stdout), stderr: String(stderr) }));
  });
  // ソケットの応答。answer は 'answered'（応答した）・'none'（ソケットが無い・接続を拒まれた）・'failed'（応答を確かめられない）。
  async function ping(timeout) {
    if (!holder.isHolderSocketReady(socket())) return { answer: 'none' };
    const { error, stdout, stderr } = await run(['list-sessions', '-F', '#{session_name}'], timeout);
    if (!error) return { answer: 'answered', session: stdout.split('\n').find(name => /^vk-terminals-\d+$/.test(name)) };
    return { answer: /no server running|connection refused|error connecting to|failed to connect/i.test(stderr) ? 'none' : 'failed' };
  }
  // 一覧を取れないときは、残っているものとして扱う。
  async function hasClients(session, timeout) {
    if (!session) return false;
    const { error, stdout } = await run(['list-clients', '-t', session, '-F', '#{client_pid}'], timeout);
    return !!error || !!stdout.trim();
  }
  // ソケットの戻りと、直前の制御クライアントが離れるのを待ち、接続に渡す結果を返す（接続へ進まないなら null）。
  async function waitForServer({ intervalMs, commandMs, expired, startWaiting, stopWaiting }) {
    let probed = await ping(commandMs);
    let restoring = false;
    if (probed.answer === 'none' && !expired()) {
      startWaiting();
      restoring = await holder.recoverHolderSocket(socket(), { ...query(), env: holder.serverEnvironment(env) });
    }
    while (!expired() && !connected() && ((restoring && probed.answer === 'none') || (probed.answer === 'answered' && await hasClients(probed.session, commandMs)))) {
      startWaiting();
      await new Promise(resolve => setTimeout(resolve, intervalMs));
      probed = await ping(commandMs);
    }
    stopWaiting();
    if (expired()) return null;
    // 保持役が応答し、制御クライアントがいなければ、有無を調べずにつなぐ（absent でないので新設はしない）。
    if (probed.answer === 'answered' && probed.session) return { presence: 'unconfirmed', unchanged: mark() };
    const found = await ask();
    // 応答を確かめられないときは、残るサーバーが無い場合だけ、接続へ進んで本来の失敗理由を受け取る。
    return probed.answer !== 'failed' || found.presence === 'absent' ? found : null;
  }

  // サーバーの有無を調べ、直後の open() に渡す形で返す。
  async function ask() {
    const presence = await api.probe();
    return { presence, unchanged: mark() };
  }

  /**
   * 起動時の接続の前の確認。ソケットが無ければ作り直させ、戻るのと、直前のアプリの制御クライアントが離れるのを、
   * main を止めずに待つ。保持役の応答と制御クライアントの不在を確かめられないときは、サーバーの有無を調べる。
   * 全体は waitMs、そのうち戻りと離れるのを待つのは settleMs まで。
   * 打ち切ったときと、応答を確かめられないサーバーがあるときは null（同期の接続を始めない）。
   */
  async function ready({ waitMs = 10000, settleMs = 3000, commandMs = 5000, intervalMs = 50 } = {}) {
    const unchanged = mark();
    let expired = false;
    let giveUp;
    const timers = [];
    const deadline = new Promise(resolve => { giveUp = () => { expired = true; resolve(null); }; });
    timers.push(setTimeout(giveUp, waitMs));
    let settling = null;
    const startWaiting = () => { if (!settling && !expired) timers.push(settling = setTimeout(giveUp, settleMs)); };
    const waited = waitForServer({ intervalMs, commandMs, expired: () => expired, startWaiting, stopWaiting: () => clearTimeout(settling) });
    const found = await Promise.race([waited, deadline]).finally(() => timers.forEach(clearTimeout));
    if (found) return found;
    if (connected()) return { presence: 'connected', unchanged: mark() };
    if (unchanged()) state = 'unconfirmed';
    return null;
  }

  async function recheck() {
    if (!enabled()) return;
    saveUnsaved();
    const unchanged = mark();
    if (connected()) {
      const current = getHolder();
      await current.recoverSocket();
      if (unchanged() && !identified(current) && (noted.holder !== current || Date.now() >= noted.retryAt)) await note(current);
      return;
    }
    if (state !== 'unconfirmed') return;
    if (reconnectBlocked) {
      const { answer, session } = await ping(3000);
      if (answer === 'answered' && session && !await hasClients(session, 3000) && unchanged()) reconnectBlocked = false;
    }
    await api.probe();
  }

  const api = {
    open: () => open(),
    mark,
    /** 起動時の接続の前の確認だけを行い、接続へ進めるかを返す。 */
    prepare: async options => !!await ready(options),
    /** 起動時の接続。待っている間と、確かめられずに終わったあとは、ペインの作成からはつながない。 */
    async attach(options) {
      startupBlocked = true;
      try {
        const found = await ready(options);
        if (!found) throw new Error('tmux holder server is not answering');
        const opened = open(found);
        startupBlocked = false;
        return opened;
      } catch (error) {
        startupBlocked = state === 'unconfirmed';
        throw error;
      }
    },
    /**
     * ペインを作る同期の処理 create を、接続してよいかを確かめてから呼ぶ。
     * つなぐ必要が無ければその場で呼び、あればサーバーの有無を非同期で調べてから呼ぶ（戻り値は Promise）。
     */
    whenReady(create) {
      if (!enabled() || connected() || !api.mayOpen) return create();
      return ask().then(found => {
        handed = found;
        try { return create(); } finally { handed = null; }
      });
    },
    get mayOpen() { return !startupBlocked && !reconnectBlocked && !unavailable; },
    get unavailable() { return unavailable; },
    get state() { return connected() ? 'connected' : state === 'connected' ? null : state; },
    /** いまの状態を調べる。つながっていなければ、サーバーの有無だけを非同期で調べる（接続はしない）。 */
    async probe({ signal } = {}) {
      if (connected()) return 'connected';
      if (!probing?.unchanged()) {
        const unchanged = mark();
        const done = holder.holderServerPresence(socket(), { ...query(), signal }).then(found => {
          // 調べている間に接続が入れ替わったか、接続に失敗した結果は、使わない。
          if (connected()) return 'connected';
          if (!unchanged()) return 'unconfirmed';
          state = found;
          if (found === 'absent') startupBlocked = reconnectBlocked = false;
          return found;
        }).finally(() => { if (probing?.done === done) probing = null; });
        probing = { unchanged, done };
      }
      return probing.done;
    },
    /** 接続しているサーバー（except）のほかに、このソケットの保持役のサーバーが無いか。 */
    others: (except, { signal } = {}) => holder.holderServerPresence(socket(), { ...query(), except, signal }),
    /**
     * 周期の処理（同時に1件）。つながっていれば、消えたソケットを作り直させ、不完全な記録を補う。
     * 確かめられない状態なら、作成の接続を許せるか（応答があり制御クライアントが無い）と、サーバーの有無を調べる。接続はしない。
     */
    retry() {
      retrying ||= recheck().finally(() => { retrying = null; });
      return retrying;
    },
  };
  return api;
}

module.exports = { createHolderConnection };
