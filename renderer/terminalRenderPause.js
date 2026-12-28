(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.VKTerminalRenderPause = factory()
})(typeof self !== 'undefined' ? self : this, function () {
  const guardedServices = new WeakSet()

  // xterm.js 6.0.0 の非表示中の全行描画と、再表示時の寸法同期漏れを補正する（issue #800）。
  // 内部 API のため、更新時は配布版 lib/xterm.js と単体・E2E テストで再確認する。
  // 本家の修正を取り込んだら、この回避処理を外す。
  function installSelectionPauseGuard(term) {
    const service = term?._core?._renderService
    const state = service?._selectionState
    // open 前や内部構造が変わった版では、元の描画処理に任せる。
    if (!service || typeof service.handleSelectionChanged !== 'function'
      || typeof service._handleIntersectionChange !== 'function'
      || typeof service._renderRows !== 'function'
      || typeof service._isPaused !== 'boolean'
      || typeof service._needsFullRefresh !== 'boolean'
      || typeof service._needsSelectionRefresh !== 'boolean'
      || !state || typeof state !== 'object'
      || !('start' in state) || !('end' in state)
      || typeof state.columnSelectMode !== 'boolean') return false
    if (guardedServices.has(service)) return true

    const handleSelectionChanged = service.handleSelectionChanged
    service.handleSelectionChanged = function (start, end, columnSelectMode) {
      if (!this._isPaused) return handleSelectionChanged.call(this, start, end, columnSelectMode)

      // 選択解除も含めて最新状態を保存し、再開時の全行・選択更新へ渡す。
      this._selectionState.start = start
      this._selectionState.end = end
      this._selectionState.columnSelectMode = columnSelectMode
      this._needsFullRefresh = true
      this._needsSelectionRefresh = true
    }
    installResizePauseGuard(term)
    guardedServices.add(service)
    return true
  }

  // 保留したリサイズの反映後に、旧行数のままのスクロール領域を同期する。
  function installResizePauseGuard(term) {
    const service = term._core._renderService
    const viewport = term._core._viewport
    if (typeof term.onResize !== 'function' || typeof term.scrollToBottom !== 'function'
      || typeof viewport?.queueSync !== 'function'
      || typeof service.addRefreshCallback !== 'function') return

    let pendingResize = false
    let followBottom = false
    let syncQueued = false
    term.onResize(() => {
      if (!service._isPaused) return
      if (!pendingResize) {
        const buffer = term.buffer.active
        followBottom = buffer.viewportY === buffer.baseY
      }
      pendingResize = true
    })
    const handleIntersectionChange = service._handleIntersectionChange
    service._handleIntersectionChange = function (entry) {
      const result = handleIntersectionChange.call(this, entry)
      if (!this._isPaused && pendingResize && !syncQueued) {
        syncQueued = true
        // 寸法の同期を先に予約し、その後で末尾への追従を戻す。履歴閲覧中は動かさない。
        viewport.queueSync()
        this.addRefreshCallback(() => {
          syncQueued = false
          // 描画前に再び格納されたときは要求を残し、次の表示でやり直す。
          if (this._isPaused) return
          pendingResize = false
          if (followBottom) term.scrollToBottom()
        })
      }
      return result
    }
  }

  return { installSelectionPauseGuard }
})
