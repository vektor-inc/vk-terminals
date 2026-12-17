'use strict';

// Electron の入力と DOM の入力で、修飾キーの判定を揃える。
function findShortcut(input, platform) {
  if (input.type && input.type !== 'keyDown') return null;
  const meta = input.meta ?? input.metaKey;
  const control = input.control ?? input.ctrlKey;
  const shift = input.shift ?? input.shiftKey;
  const alt = input.alt ?? input.altKey;
  const mac = platform === 'darwin';
  const key = String(input.key).toLowerCase();
  if (alt) return null;
  if ((mac ? meta && !control : control && !meta) && !shift && key === 'f') return 'open';
  if (mac ? meta && !control && key === 'g' : !meta && !control && key === 'f3') return shift ? 'previous' : 'next';
  return null;
}

function createPageFind(getContents, send) {
  let requestId = null;
  let operation = null;
  let query = '';
  let url = '';
  let opened = false;
  // タブ切替で検索処理を止めても、遷移で検索行を閉じる責務は保持する。
  let findRowOpen = false;
  function stop(mode = 'clearSelection') {
    requestId = null;
    operation = null;
    opened = false;
    const contents = getContents();
    if (contents && !contents.isDestroyed?.()) contents.stopFindInPage?.(mode);
  }
  function run(next) {
    const contents = getContents();
    if (!contents || contents.isDestroyed?.() || !next || !Number.isSafeInteger(next.serial)) return false;
    if (next.stop === true) { findRowOpen = false; stop('keepSelection'); return true; }
    if (typeof next.query !== 'string' || typeof next.forward !== 'boolean') return false;
    const fresh = next.query !== query || next.restart === true || operation === null;
    query = next.query;
    requestId = null;
    operation = next;
    url = contents.getURL();
    opened = true;
    findRowOpen = true;
    if (!query) { stop(); opened = true; return true; }
    requestId = contents.findInPage(query, { findNext: fresh, forward: next.forward });
    return true;
  }
  return {
    run, stop,
    isActive() { return opened; },
    restart() { if (operation && query) run({ ...operation, restart: true }); },
    navigation(nextUrl, sameDocument = false) {
      const previous = url.split('#')[0];
      if (!sameDocument && findRowOpen && previous && previous !== nextUrl.split('#')[0]) {
        findRowOpen = false;
        stop();
        send({ closed: true });
      }
      url = nextUrl;
    },
    result(source, result) {
      if (source !== getContents() || !operation || result.requestId !== requestId) return;
      send({ serial: operation.serial, matches: result.matches, activeMatchOrdinal: result.activeMatchOrdinal, finalUpdate: result.finalUpdate });
    },
  };
}
module.exports = { findShortcut, createPageFind };
