// dsh-restart-tool helper — spawned detached by the host plugin.
// Usage: node restart-helper.cjs '<jsonSpec>'
// jsonSpec: { oldPid, port, markerPath, logOut, logErr, relaunch: { file, args, cwd } }
//
// It waits for the old process to release the port, relaunches the host with
// the same command line, confirms the new process actually exists (awaiting
// the child's 'spawn' event — this also keeps the event loop referenced, so
// the async spawn on Windows cannot be cut short by an early exit), records
// the new PID in the marker, verifies HTTP 200, and exits.
'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');

const spec = JSON.parse(process.argv[2]);
const { oldPid, port, markerPath, logOut, logErr, relaunch } = spec;

const note = (m) => {
  try { fs.appendFileSync(logOut, `${new Date().toISOString()} ${m}\n`); } catch { /* ignore */ }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function portFree() {
  return new Promise((resolve) => {
    const s = net.createConnection({ host: '127.0.0.1', port });
    s.once('connect', () => { s.destroy(); resolve(false); });
    s.once('error', () => { s.destroy(); resolve(true); });
  });
}
function httpOk() {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/', timeout: 3000 }, (res) => {
      res.destroy();
      resolve(res.statusCode === 200);
    });
    req.once('error', () => resolve(false));
    req.once('timeout', () => { req.destroy(); resolve(false); });
  });
}

(async () => {
  note(`helper up pid=${process.pid} oldPid=${oldPid} port=${port}`);

  // 1) Wait for the old process to release the port (graceful dispose closes
  //    it; a hard-kill backstop frees it instantly). Up to 90s.
  let freed = false;
  for (let i = 0; i < 180; i++) {
    if (await portFree()) { freed = true; break; }
    await sleep(500);
  }
  if (!freed) { note('TIMEOUT: port ' + port + ' never freed'); return; }
  note(`port ${port} free, relaunching`);

  // 2) Relaunch. On Windows wrap in a hidden powershell console so the new
  //    host's own console children inherit a hidden console instead of
  //    popping visible windows. POSIX spawns detached.
  let file = relaunch.file;
  let args = relaunch.args;
  let detached = true;
  if (process.platform === 'win32') {
    const quote = (p) => `'${String(p).replace(/'/g, "''")}'`;
    file = 'powershell.exe';
    args = ['-NoProfile', '-WindowStyle', 'Hidden', '-Command',
      [`& ${quote(relaunch.file)}`, ...relaunch.args.map(quote)].join(' ')];
    detached = false;
  }

  let out;
  let err;
  try {
    out = fs.openSync(logOut, 'a');
    err = fs.openSync(logErr, 'a');
  } catch (e) { note('log open failed: ' + e.message); return; }

  // 3) Spawn and CONFIRM the process exists (await 'spawn', retry on error).
  //    The awaited promise keeps the event loop alive — no spawn race.
  let spawnedPid = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    let child;
    try {
      child = spawn(file, args, {
        cwd: relaunch.cwd,
        detached,
        stdio: ['ignore', out, err],
        env: process.env,
        windowsHide: true,
      });
    } catch (e) {
      note('spawn threw (attempt ' + attempt + '): ' + e.message);
      await sleep(attempt * 800);
      continue;
    }
    const ok = await new Promise((resolve) => {
      child.once('spawn', () => resolve(true));
      child.once('error', () => resolve(false));
    });
    if (ok) {
      spawnedPid = child.pid;
      child.unref();
      note(`spawned pid=${child.pid} (attempt ${attempt})`);
      break;
    }
    note('spawn error (attempt ' + attempt + '), retrying');
    await sleep(attempt * 800);
  }
  if (spawnedPid === null) {
    note('relaunch FAILED after 3 attempts');
    return;
  }

  // 4) Record the confirmed new PID in the marker: the new host reads this at
  //    apply time and reports restarted:true on /dsh-restart/status.
  try {
    const m = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    m.newPid = spawnedPid;
    m.spawnedAt = new Date().toISOString();
    fs.writeFileSync(markerPath, JSON.stringify(m, null, 2));
    note('marker updated with newPid=' + spawnedPid);
  } catch (e) {
    note('marker update failed: ' + e.message);
  }

  // 5) Verify the new host answers HTTP (keeps the loop alive while booting).
  for (let i = 0; i < 60; i++) {
    await sleep(1000);
    if (await httpOk()) {
      note(`http200=true at ${new Date().toISOString()}`);
      return;
    }
  }
  note('http verify timed out (new host may still be booting)');
})();
