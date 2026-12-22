const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

// ps の macOS/Linux の累積時間をミリ秒へそろえる。
function parseCpuTime(value) {
  const match = value.match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/);
  return match ? ((+(match[1] || 0) * 86400 + +(match[2] || 0) * 3600 + +match[3] * 60 + +match[4]) * 1000) : null;
}

// 引数や環境を取得せず、対象のグループと子孫だけを残す。
function selectProcesses(output, pid) {
  const rows = output.trim().split('\n').map(line => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/);
    return match && { pid: +match[1], ppid: +match[2], pgid: +match[3], state: match[4], cpuTime: match[5], cpuTimeMs: parseCpuTime(match[5]), command: path.basename(match[6]) };
  }).filter(Boolean);
  const group = rows.find(row => row.pid === pid)?.pgid ?? pid;
  const selected = new Set([pid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (!selected.has(row.pid) && (selected.has(row.ppid) || (group && row.pgid === group))) {
        selected.add(row.pid);
        changed = true;
      }
    }
  }
  return rows.filter(row => selected.has(row.pid));
}

function processSnapshot(pid) {
  return new Promise(resolve => {
    execFile('ps', ['-axo', 'pid=,ppid=,pgid=,stat=,time=,comm='], { timeout: 500, maxBuffer: 2 * 1024 * 1024 }, (error, stdout) => {
      resolve(error ? { unavailable: 'ps failed or timed out' } : { processes: selectProcesses(stdout, pid) });
    });
  });
}

// 固まったメインプロセスを待たずに終了操作へ進む。
async function prepareCloseDiagnostics(app, preparationTimeoutMs = 500) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vkt-close-'));
  const file = path.join(directory, 'events');
  fs.writeFileSync(file, '');
  const child = app.process();
  let startedAt;
  let baseline;
  let observation;
  const events = {};
  const record = name => { events[name] = Date.now(); };
  const onExit = () => record('child-exit');
  const onClose = () => record('child-close');
  child.on('exit', onExit);
  child.on('close', onClose);
  let preparation = 'ready';
  let timer;
  try {
    await Promise.race([
      app.evaluate(({ app }, destination) => {
        const fs = process.getBuiltinModule('fs');
        // 遅れて届いた準備要求は、削除済みの置き場を再作成しない。
        if (!fs.existsSync(destination)) return;
        const record = event => {
          try { fs.appendFileSync(destination, `${event} ${Date.now()}\n`); } catch (_) { /* 終了を妨げない。 */ }
        };
        for (const event of ['before-quit', 'will-quit', 'quit']) app.once(event, () => record(event));
        process.once('exit', () => record('process-exit'));
      }, file),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error()), preparationTimeoutMs); }),
    ]);
  } catch (_) {
    preparation = 'unavailable (記録を準備できなかった)';
    process.stderr.write('[boot] closeApp: 記録を準備できなかった\n');
  } finally {
    clearTimeout(timer);
  }
  return {
    async start() {
      baseline = { capturedAt: Date.now(), ...await processSnapshot(child.pid) };
      startedAt = Date.now();
    },
    markResolved() { record('app.close-resolved'); },
    // 10秒の判定後だけ延長し、終了済みならイベントを待ち損ねない。
    async observeAfterTimeout(timeoutMs = 30_000) {
      const report = JSON.parse(await this.report(false));
      if (report.stages['quit'] === 'not observed' || report.stages['process-exit'] === 'not observed'
          || events['child-close'] !== undefined) return;
      const began = Date.now();
      await new Promise(resolve => {
        let timer;
        const done = () => {
          clearTimeout(timer);
          child.removeListener('close', done);
          resolve();
        };
        child.once('close', done);
        timer = setTimeout(done, timeoutMs);
      });
      observation = {
        waitedMs: Date.now() - began,
        naturalExit: events['child-exit'] !== undefined,
        childExitAfterCloseStartMs: events['child-exit'] === undefined ? null : events['child-exit'] - startedAt,
        childCloseAfterCloseStartMs: events['child-close'] === undefined ? null : events['child-close'] - startedAt,
        ...await processSnapshot(child.pid),
      };
    },
    async report(includeSystem) {
      for (const line of fs.readFileSync(file, 'utf8').trim().split('\n')) {
        const [name, time] = line.split(' ');
        if (time && !Object.hasOwn(events, name)) events[name] = Number(time);
      }
      const stages = {};
      for (const name of ['before-quit', 'will-quit', 'quit', 'process-exit', 'child-exit', 'child-close', 'app.close-resolved']) {
        stages[name] = events[name] === undefined ? 'not observed' : `${events[name] - startedAt}ms`;
      }
      const snapshot = includeSystem ? {
        pid: child.pid, exitCode: child.exitCode, signalCode: child.signalCode,
        loadavg: os.loadavg(), freeMemoryBytes: os.freemem(),
        ...await processSnapshot(child.pid),
      } : undefined;
      if (snapshot?.processes) {
        for (const row of snapshot.processes) {
          const previous = baseline?.processes?.find(item => item.pid === row.pid);
          row.cpuDeltaMs = previous?.cpuTimeMs != null && row.cpuTimeMs != null
            ? row.cpuTimeMs - previous.cpuTimeMs : null;
        }
      }
      return JSON.stringify({ preparation, stages, baseline: includeSystem ? baseline : undefined, snapshot, observation });
    },
    dispose() {
      child.removeListener('exit', onExit);
      child.removeListener('close', onClose);
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

module.exports = { prepareCloseDiagnostics, selectProcesses, parseCpuTime };
