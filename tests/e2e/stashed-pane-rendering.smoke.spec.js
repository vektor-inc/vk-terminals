const { test, expect } = require('@playwright/test')
const { closeApp, getFreePort, launchAppAndWait } = require('./helpers/electron-app')

// 描画済みの全行をバッファと照合し、行の欠けや古い表示が無いことを確かめる。
async function expectRenderedBuffer(win, paneId) {
  await expect.poll(() => win.evaluate(id => {
    const term = terminals[id].term
    const buffer = term.buffer.active
    const actual = Array.from(term.element.querySelector('.xterm-rows').children, row => row.textContent.trimEnd())
    const expected = Array.from({ length: term.rows }, (_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true) || '')
    return {
      atBottom: buffer.viewportY === buffer.baseY,
      matches: actual.length === expected.length && actual.every((row, index) => row === expected[index])
    }
  }, paneId)).toEqual({ atBottom: true, matches: true })
}

// 実物の DOM レンダラで、非表示中の描画と幅測定を観測する（issue #800）。
test('一度も開いていない格納ペインの出力を描画せず、開閉・グリッド復帰で最新内容と選択を表示する', async () => {
  const port = await getFreePort()
  let app
  let tmpRoot
  try {
    const launched = await launchAppAndWait({ port, prefix: 'vk-terminals-e2e-render-pause-', env: { SHELL: '/bin/cat' }, config: { confirmClose: 'never' } })
    app = launched.app
    tmpRoot = launched.tmpRoot
    const win = launched.win
    await expect(win.locator('.pane')).toHaveCount(1)
    const response = await fetch(`http://127.0.0.1:${port}/api/new-pane`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ noClaude: true, stashed: true })
    })
    expect(response.status).toBe(200)
    const paneId = `pane-${(await response.json()).termId}`
    await win.waitForFunction(id => terminals[id]?.opened && terminals[id].term._core._renderService._isPaused, paneId)

    // 観測開始前のフレームを消化し、初期化時の描画を数えない。
    await win.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    await win.evaluate(id => {
      const term = terminals[id].term
      const renderer = term._core._renderService._renderer.value
      window.renderPauseCounts = { rows: 0, measure: 0 }
      const renderRows = renderer.renderRows
      renderer.renderRows = function (...args) {
        window.renderPauseCounts.rows++
        return renderRows.apply(this, args)
      }
      const measure = renderer._widthCache._measure
      renderer._widthCache._measure = function (...args) {
        window.renderPauseCounts.measure++
        return measure.apply(this, args)
      }
    }, paneId)
    await win.evaluate(id => new Promise(resolve => {
      const term = terminals[id].term
      const lines = Array.from({ length: 10000 }, (_, index) => `line-${index} ABCDEFG abcdefg 0123456789\r\n`).join('')
      term.write(lines + 'hidden-latest', resolve)
    }), paneId)
    // 選択更新は次のフレームに予約されるため、格納したまま実行を待ってから数える。
    await win.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    expect(await win.evaluate(() => window.renderPauseCounts)).toEqual({ rows: 0, measure: 0 })

    // 格納カードを開くと、バッファの最終行まで実際の DOM に現れる。
    await win.locator(`.stash-item[data-id="${paneId}"] .btn-stash-toggle`).click()
    await win.waitForFunction(id => !terminals[id].term._core._renderService._isPaused, paneId)
    await expect(win.locator(`.stash-item[data-id="${paneId}"] .xterm-rows`)).toContainText('hidden-latest')
    await expectRenderedBuffer(win, paneId)
    expect(await win.evaluate(() => window.renderPauseCounts.rows)).toBeGreaterThan(0)
    expect(await win.evaluate(() => window.renderPauseCounts.measure)).toBeGreaterThan(0)

    // グリッドで選択してから折り畳んで格納し、行数変更による選択解除を避ける。
    await win.locator(`.stash-item[data-id="${paneId}"] .btn-stash-restore`).click()
    await expect(win.locator(`.pane[data-id="${paneId}"] .xterm-rows`)).toContainText('hidden-latest')
    await expectRenderedBuffer(win, paneId)
    await win.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    await win.evaluate(id => {
      const term = terminals[id].term
      term.select(0, term.buffer.active.baseY + term.buffer.active.cursorY, 6)
    }, paneId)
    await expect(win.locator(`.pane[data-id="${paneId}"] .xterm-selection div`)).not.toHaveCount(0)
    await win.evaluate(id => stashPane(id), paneId)
    await win.waitForFunction(id => terminals[id].term._core._renderService._isPaused, paneId)
    await win.evaluate(id => {
      const term = terminals[id].term
      term.clearSelection()
      term.select(7, term.buffer.active.baseY + term.buffer.active.cursorY, 6)
    }, paneId)
    await win.locator(`.stash-item[data-id="${paneId}"] .btn-stash-restore`).click()
    await expect(win.locator(`.pane[data-id="${paneId}"] .xterm-rows`)).toContainText('hidden-latest')
    await expect.poll(() => win.evaluate(id => terminals[id].term.getSelection(), paneId)).toBe('latest')
    await expect(win.locator(`.pane[data-id="${paneId}"] .xterm-selection div`)).not.toHaveCount(0)

    // 選択解除だけでも再開時に古い選択表示が残らず、表示中の出力・スクロールも使える。
    await win.evaluate(id => stashPane(id), paneId)
    await win.waitForFunction(id => terminals[id].term._core._renderService._isPaused, paneId)
    await win.evaluate(id => terminals[id].term.clearSelection(), paneId)
    await win.locator(`.stash-item[data-id="${paneId}"] .btn-stash-toggle`).click()
    await win.waitForFunction(id => !terminals[id].term._core._renderService._needsSelectionRefresh, paneId)
    await expect(win.locator(`.stash-item[data-id="${paneId}"] .xterm-selection div`)).toHaveCount(0)
    await win.locator(`.stash-item[data-id="${paneId}"] .btn-stash-restore`).click()
    await win.evaluate(id => new Promise(resolve => terminals[id].term.write('\r\nvisible-latest', resolve)), paneId)
    await expect(win.locator(`.pane[data-id="${paneId}"] .xterm-rows`)).toContainText('visible-latest')
    await win.evaluate(id => terminals[id].term.scrollToTop(), paneId)
    await expect.poll(() => win.evaluate(id => terminals[id].term.buffer.active.viewportY, paneId)).toBe(0)
    await win.evaluate(id => terminals[id].term.scrollToBottom(), paneId)
    await expect(win.locator(`.pane[data-id="${paneId}"] .xterm-rows`)).toContainText('visible-latest')
  } finally {
    await closeApp({ app, tmpRoot })
  }
})

test('常駐の画面外置き場でも描画を保留し、再表示で選択を復元する', async () => {
  const port = await getFreePort()
  let app
  let tmpRoot
  try {
    const launched = await launchAppAndWait({ port, prefix: 'vk-terminals-e2e-resident-render-', env: { SHELL: '/bin/cat' }, config: { confirmClose: 'never' } })
    app = launched.app
    tmpRoot = launched.tmpRoot
    const win = launched.win
    await expect(win.locator('.pane')).toHaveCount(1)
    // CLI は起動せず、常駐の実際の取り付け経路へ新しい端末を渡す。
    await win.evaluate(() => {
      const element = document.createElement('div')
      const term = new Terminal({ cols: 40, rows: 5 })
      terminals['render-pause-resident'] = { resident: true, term, element, opened: false }
      attachHiddenResidents()
    })
    await win.waitForFunction(() => terminals['render-pause-resident'].term._core._renderService._isPaused)
    const paused = await win.evaluate(() => {
      const service = terminals['render-pause-resident'].term._core._renderService
      let selections = 0
      const renderer = service._renderer.value
      const original = renderer.handleSelectionChanged
      renderer.handleSelectionChanged = function (...args) {
        selections++
        return original.apply(this, args)
      }
      service.handleSelectionChanged([0, 0], [3, 0], false)
      return { selections, pending: service._needsSelectionRefresh }
    })
    expect(paused).toEqual({ selections: 0, pending: true })
    await win.evaluate(() => {
      const element = terminals['render-pause-resident'].element
      element.style.cssText = 'position:fixed;top:40px;left:40px;width:500px;height:200px'
      document.body.appendChild(element)
    })
    await win.waitForFunction(() => !terminals['render-pause-resident'].term._core._renderService._needsSelectionRefresh)
    await expect(win.locator('body > div > .xterm .xterm-selection div')).not.toHaveCount(0)
  } finally {
    await closeApp({ app, tmpRoot })
  }
})
