// dsh-restart-tool watchdog (FIXED) — optional detached supervisor, one per port.
// Usage: node watchdog.cjs '<jsonSpec>'
// Spec: { gen, port, indexPath, flagPath, stopFlagPath, retireFlagPath,
//         logFile, cooldownMs, pollMs }
//
// Polls the web port; if it is down and no deliberate restart is in flight
// (a fresh deliberate-restart flag) and the cooldown has elapsed, relaunches
// the host from the process index written by the plugin at apply time. Exits
// when this port's dsh-stopped flag exists (the user shut the service down on
// purpose). The polling loop itself keeps the event loop alive, so the async
// spawn on Windows always completes.
//
// Fixes on top of upstream v0.3.0:
//  - GENERATION RETIREMENT: every watchdog owns a random generation that must
//    keep matching the shared retire flag. The host writes a fresh generation
//    before spawning a replacement, so plugin reloads / config changes can no
//    longer accumulate several competing watchdogs for the same port — the
//    elders see the mismatch and exit on their next poll. (The old design had
//    no owner token at all: detached supervisors were invisible and immortal.)
//  - EXPONENTIAL BACKOFF: repeated failed recoveries stretch the cooldown
//    (cooldown * 2^n, capped), instead of relaunching into the same crash
//    every poll forever;
//  - RECOVERY VERIFICATION: after each relaunch the watchdog actually waits
//    for the port to come up; only a verified recovery resets the backoff;
//  - per-port state files and a size-capped log round out the hygiene.
'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const {
	T,
	classifyConnectError,
	readJsonBestEffort,
	writeJsonBestEffort,
} = require('./core.cjs');

let spec;
try { spec = JSON.parse(process.argv[2]); } catch { spec = undefined; }
// `gen` is optional for legacy callers (e.g. the upstream test suite): without
// it the watchdog runs in standalone mode with generation retirement disabled.
if (!spec || typeof spec !== 'object') process.exit(2);
const { port, indexPath, flagPath, stopFlagPath, retireFlagPath, logFile, cooldownMs, pollMs } = spec;
const gen = typeof spec.gen === 'string' ? spec.gen : null;

const log = (m) => {
	try { fs.appendFileSync(logFile, `${new Date().toISOString()} ${m}\n`); } catch { /* ignore */ }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Rotate our own log at ~5MB so a chatty supervisor cannot grow unbounded. */
function rotateLogIfNeeded() {
	try {
		if (fs.statSync(logFile).size < 5 * 1024 * 1024) return;
		try { fs.unlinkSync(logFile + '.old'); } catch { /* no previous */ }
		fs.renameSync(logFile, logFile + '.old');
	} catch { /* best effort */ }
}

function portDown() {
	return new Promise((resolve) => {
		const s = net.createConnection({ host: '127.0.0.1', port });
		s.once('connect', () => { s.destroy(); resolve(false); });
		s.once('error', (err) => { s.destroy(); resolve(classifyConnectError(err) === 'free'); });
	});
}
function portUp() {
	return new Promise((resolve) => {
		const s = net.createConnection({ host: '127.0.0.1', port });
		s.once('connect', () => { s.destroy(); resolve(true); });
		s.once('error', () => { s.destroy(); resolve(false); });
	});
}

(async () => {
	log(`watchdog up pid=${process.pid} gen=${gen === null ? '(legacy)' : gen.slice(0, 8)} port=${port}`);

	// Startup guard: if the retire flag already names a different generation,
	// a newer supervisor owns this port — do not even start looping.
	if (gen !== null) {
		const initial = readJsonBestEffort(retireFlagPath);
		if (initial !== undefined && initial !== null && initial.gen !== gen) {
			log('superseded before start — exiting');
			return;
		}
	}

	let lastRelaunch = 0;
	let consecutiveFailures = 0;

	while (true) {
		await sleep(pollMs);
		rotateLogIfNeeded();

		// Generation retirement (fix): mismatch means a newer watchdog exists.
		if (gen !== null) {
			const retire = readJsonBestEffort(retireFlagPath);
			if (retire !== undefined && retire !== null && retire.gen !== gen) {
				log('retire flag carries a newer generation — exiting');
				return;
			}
		}

		// User-requested stop for THIS port.
		if (stopFlagPath) {
			let stopped = false;
			try { fs.accessSync(stopFlagPath); stopped = true; } catch { /* no stop flag */ }
			if (stopped) {
				log('stop flag present — shutting the watchdog down');
				return;
			}
		}

		if (!(await portDown())) continue;

		// Deliberate restart in flight? A present flag means a restart was
		// requested — even if its content is corrupt/partial (upstream edge fix,
		// kept): treat unreadable stamps as deliberate rather than racing the
		// helper with a second relaunch. Fresh numeric stamps within the window
		// are the normal signal.
		let deliberate = false;
		try {
			const raw = fs.readFileSync(flagPath, 'utf8');
			const ts = Number(raw.trim());
			deliberate = !Number.isFinite(ts) || Date.now() - ts < T.WATCHDOG_DELIBERATE_WINDOW_MS;
		} catch { /* no flag */ }
		if (deliberate) {
			log('port down but a deliberate restart is in flight; waiting');
			continue;
		}

		// Exponential backoff between recovery attempts (fix: fixed cooldown
		// used to relaunch into the same crash every cycle).
		const backoff = Math.min(cooldownMs * Math.pow(2, consecutiveFailures), T.WATCHDOG_BACKOFF_CAP_MS);
		if (Date.now() - lastRelaunch < backoff) {
			log(`port down but cooldown active (backoff ${Math.round(backoff / 1000)}s); waiting`);
			continue;
		}

		lastRelaunch = Date.now();
		log(`port ${port} down; relaunching (attempt ${consecutiveFailures + 1}, next-backoff ${Math.round(backoff / 1000)}s)`);

		const idx = readJsonBestEffort(indexPath);
		if (idx === undefined || idx === null || typeof idx.file !== 'string' || !Array.isArray(idx.args)) {
			log('process index missing/malformed: ' + JSON.stringify(idx)?.slice(0, 200));
			consecutiveFailures += 1;
			continue;
		}

		let file = idx.file;
		let args = idx.args;
		let detached = true;
		if (process.platform === 'win32') {
			const { winWrapperSpawnArgs } = require('./core.cjs');
			file = 'powershell.exe';
			args = winWrapperSpawnArgs(idx.file, idx.args);
			detached = false;
		}

		let out;
		try {
			out = fs.openSync(logFile, 'a');
		} catch (e) {
			log('log open failed: ' + e.message);
			consecutiveFailures += 1;
			continue;
		}

		const child = spawn(file, args, {
			cwd: idx.cwd,
			detached,
			stdio: ['ignore', out, out],
			env: process.env,
			windowsHide: true,
		});
		const spawnOk = await new Promise((resolve) => {
			child.once('spawn', () => resolve(true));
			child.once('error', () => resolve(false));
		});
		if (!spawnOk) {
			log('relaunch spawn failed');
			try { fs.closeSync(out); } catch { /* already closed */ }
			consecutiveFailures += 1;
			continue;
		}
		child.unref();
		log('relaunched pid=' + child.pid);
		// The child owns its inherited handle now — drop ours (upstream edge fix).
		try { fs.closeSync(out); } catch { /* already closed */ }

		// Recovery verification (fix): confirm the port really comes back;
		// only then reset the backoff ladder. The verify window scales with the
		// polling cadence (poll×10, floor 5s) so it can never stall the
		// supervisor's decision loop — a replacement that has not bound the
		// port by then simply counts as a failed recovery and backs off.
		const verifyMs = Math.max(1000, Math.min(T.WATCHDOG_RECOVERY_VERIFY_MS, Math.max(pollMs * 10, 5000)));
		let recovered = false;
		const deadline = Date.now() + verifyMs;
		while (Date.now() < deadline) {
			await sleep(1000);
			if (await portUp()) { recovered = true; break; }
		}
		if (recovered) {
			log(`recovery verified: port ${port} is up`);
			consecutiveFailures = 0;
		} else {
			log(`relaunched pid ${child.pid} did not bring port ${port} up within ${verifyMs}ms — backing off`);
			consecutiveFailures += 1;
		}
		// No extra settle sleep: the verification window above already paces
		// the loop; a long fixed sleep delayed the next decision past
		// reasonable supervisor budgets.
	}
})().catch((e) => {
	log('watchdog crashed: ' + (e && e.stack ? e.stack : String(e)));
	writeJsonBestEffort(logFile + '.crash', { error: String(e && e.message ? e.message : e), at: new Date().toISOString() });
});
