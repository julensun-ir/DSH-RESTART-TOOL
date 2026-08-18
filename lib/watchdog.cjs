// dsh-restart-tool watchdog — optional detached supervisor.
// Usage: node watchdog.cjs '<jsonSpec>'
// jsonSpec: { port, indexPath, flagPath, stopFlagPath, logFile, cooldownMs, pollMs }
//
// Polls the web port; if it is down and no deliberate restart is in flight
// (a fresh dsh-restarting.flag) and the cooldown has elapsed, relaunches the
// host from the process index written by the plugin at apply time. Exits when
// dsh-stopped.flag exists (the user shut the service down on purpose). The
// polling loop itself keeps the event loop alive, so the async spawn on
// Windows always completes.
'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');

const spec = JSON.parse(process.argv[2]);
const { port, indexPath, flagPath, stopFlagPath, logFile, cooldownMs, pollMs } = spec;

const log = (m) => {
  try { fs.appendFileSync(logFile, `${new Date().toISOString()} ${m}\n`); } catch { /* ignore */ }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function portDown() {
  return new Promise((resolve) => {
    const s = net.createConnection({ host: '127.0.0.1', port });
    s.once('connect', () => { s.destroy(); resolve(false); });
    s.once('error', () => { s.destroy(); resolve(true); });
  });
}

(async () => {
  log(`watchdog up pid=${process.pid} port=${port}`);
  let lastRelaunch = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    await sleep(pollMs);
    if (stopFlagPath) {
      try {
        fs.accessSync(stopFlagPath);
        log('stop flag present — shutting the watchdog down');
        return;
      } catch { /* no stop flag */ }
    }
    if (!(await portDown())) continue;

    // Deliberate restart in flight? The flag is fresh for 120s after
    // restart_dsh runs; the new host clears it at apply. A corrupt/partial
    // flag (e.g. a write cut short by the old host dying) is treated as
    // deliberate too: relaunching while the helper is also relaunching would
    // produce two hosts. The 120s window still bounds the wait.
    let deliberate = false;
    try {
      const t = Number(fs.readFileSync(flagPath, 'utf8'));
      deliberate = !Number.isFinite(t) || Date.now() - t < 120000;
    } catch { /* no flag */ }
    if (deliberate) {
      log('port down but a deliberate restart is in flight; waiting');
      continue;
    }
    if (Date.now() - lastRelaunch < cooldownMs) {
      log('port down but cooldown active; waiting');
      continue;
    }

    lastRelaunch = Date.now();
    log('port ' + port + ' down; relaunching');

    let idx;
    try {
      idx = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    } catch (e) {
      log('process index read failed: ' + e.message);
      continue;
    }

    let out;
    try {
      out = fs.openSync(logFile, 'a');
    } catch (e) {
      // Do not let a log failure take the supervisor down: log() below fails
      // silently, and the watchdog keeps polling (it may recover next cycle).
      log('log open failed: ' + e.message);
      continue;
    }
    let file = idx.file;
    let args = idx.args;
    let detached = true;
    if (process.platform === 'win32') {
      const quote = (p) => `'${String(p).replace(/'/g, "''")}'`;
      file = 'powershell.exe';
      args = ['-NoProfile', '-WindowStyle', 'Hidden', '-Command',
        [`& ${quote(idx.file)}`, ...idx.args.map(quote)].join(' ')];
      detached = false;
    }
    const child = spawn(file, args, {
      cwd: idx.cwd,
      detached,
      stdio: ['ignore', out, out],
      env: process.env,
      windowsHide: true,
    });
    const ok = await new Promise((resolve) => {
      child.once('spawn', () => resolve(true));
      child.once('error', () => resolve(false));
    });
    try { fs.closeSync(out); } catch { /* child holds its own copy */ }
    if (ok) {
      child.unref();
      log('relaunched pid=' + child.pid);
    } else {
      log('relaunch spawn failed');
    }
    await sleep(5000); // settle before the next check
  }
})();
