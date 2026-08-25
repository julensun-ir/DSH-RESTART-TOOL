// dsh-restart-tool helper (FIXED) — spawned detached by the host plugin.
// Usage: node restart-helper.cjs --spec-file <path>
//    or: node restart-helper.cjs '<inline jsonSpec>'   (legacy form)
// Spec: { expectedFrom, oldPid, port, markerPath, lastFailurePath,
//         logOut, logErr, relaunch: { file, args, cwd } }
//
// It waits for the old process to release the port, relaunches the host with
// the same command line, confirms the new process actually exists (awaiting
// the child's 'spawn' event — this also keeps the event loop referenced, so
// the async spawn on Windows cannot be cut short by an early exit), records
// the new PID in the marker, verifies HTTP 200, and exits.
//
// Fixes on top of upstream v0.3.0:
//  - spec arrives via a FILE (--spec-file), which is what makes the WMI launch
//    path possible (no quoting of JSON through Win32_Process.Create) and avoids
//    command-line length limits;
//  - port probing classifies errors: only ECONNREFUSED/ECONNRESET mean "free";
//    firewalled/permission errors keep the wait loop honest instead of
//    relaunching onto a live or unbindable port;
//  - EVERY terminal failure writes a durable record via writeLastFailure so
//    the next instance / status route can report WHY the service is down —
//    previously all failure paths just logged and left dsh dead silently;
//  - the marker update verifies `expectedFrom`, so a newer restart request
//    cannot be clobbered by a stale helper's write.
'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const {
	T,
	classifyConnectError,
	evaluateRestartMarker,
	readJsonBestEffort,
	unlinkBestEffort,
	writeJsonBestEffort,
	writeLastFailure,
} = require('./core.cjs');

function loadSpec(argv) {
	const flagIndex = argv.indexOf('--spec-file');
	if (flagIndex !== -1 && typeof argv[flagIndex + 1] === 'string') {
		return readJsonBestEffort(argv[flagIndex + 1]);
	}
	if (flagIndex !== -1) return undefined;
	// Legacy/inline form: the JSON is the first positional argument. Scan the
	// positionals until one parses (robust to future leading flags).
	for (const a of argv) {
		if (typeof a !== 'string' || a.startsWith('--')) continue;
		try { return JSON.parse(a); } catch { /* not the spec */ }
	}
	return undefined;
}

const spec = loadSpec(process.argv.slice(2));
if (spec === undefined || spec === null || typeof spec !== 'object') {
	// No log paths known — nothing better to do than exit nonzero.
	process.exit(2);
}
const { oldPid, port, markerPath, lastFailurePath, logOut, logErr, relaunch } = spec;
const expectedFrom = typeof spec.expectedFrom === 'string' ? spec.expectedFrom : null;

const note = (m) => {
	try { fs.appendFileSync(logOut, `${new Date().toISOString()} ${m}\n`); } catch { /* ignore */ }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function portFree() {
	return new Promise((resolve) => {
		const s = net.createConnection({ host: '127.0.0.1', port });
		s.once('connect', () => { s.destroy(); resolve(false); });
		s.once('error', (err) => { s.destroy(); resolve(classifyConnectError(err) === 'free'); });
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
	note(`helper up pid=${process.pid} oldPid=${oldPid} port=${port} spec=${typeof spec.expectedFrom === 'string' ? 'file-v2' : 'inline'}`);

	// 0) If a previous failure record exists, leave it — this attempt supersedes
	//    it only when we succeed. (Optimistic clear happens host-side.)

	// 1) Wait for the old process to release the port (graceful dispose closes
	//    it; a hard-kill backstop frees it instantly).
	let freed = false;
	for (let i = 0; i < T.HELPER_PORT_FREE_TIMEOUT_MS / 500; i++) {
		if (await portFree()) { freed = true; break; }
		await sleep(500);
	}
	if (!freed) {
		note(`TIMEOUT: port ${port} never freed within ${T.HELPER_PORT_FREE_TIMEOUT_MS}ms`);
		writeLastFailure(lastFailurePath, 'port-never-freed',
			`old pid ${oldPid} held port ${port} past ${T.HELPER_PORT_FREE_TIMEOUT_MS}ms — graceful exit and backstop both failed`);
		return;
	}
	note(`port ${port} free, relaunching`);

	// 2) Relaunch. On Windows wrap in a hidden powershell console so the new
	//    host's own console children inherit a hidden console instead of
	//    popping visible windows. POSIX spawns detached.
	let file = relaunch.file;
	let args = relaunch.args;
	let detached = true;
	if (process.platform === 'win32') {
		file = 'powershell.exe';
		args = (() => {
			// Shared, tested quoting from core.cjs.
			const { winWrapperSpawnArgs } = require('./core.cjs');
			return winWrapperSpawnArgs(relaunch.file, relaunch.args);
		})();
		detached = false;
	}

	let out;
	let err;
	try {
		out = fs.openSync(logOut, 'a');
		err = fs.openSync(logErr, 'a');
	} catch (e) {
		note('log open failed: ' + e.message);
		writeLastFailure(lastFailurePath, 'log-open-failed', e.message);
		return;
	}

	// 3) Spawn and CONFIRM the process exists (await 'spawn', retry on error).
	let spawnedPid = null;
	for (let attempt = 1; attempt <= T.HELPER_SPAWN_ATTEMPTS; attempt++) {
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
		note(`relaunch FAILED after ${T.HELPER_SPAWN_ATTEMPTS} attempts`);
		writeLastFailure(lastFailurePath, 'relaunch-spawn-failed',
			`all ${T.HELPER_SPAWN_ATTEMPTS} spawn attempts failed after port ${port} freed — service is DOWN, start dsh manually`);
		return;
	}

	// 4) Record the confirmed new PID in the marker — but only if no NEWER
	//    restart request has rewritten it since ours (fix: stale helpers used
	//    to clobber a successor's marker and point the confirmation at a loser).
	try {
		const m = readJsonBestEffort(markerPath);
		if (expectedFrom !== null && m !== undefined && m !== null && m.from !== expectedFrom) {
			note(`marker now owned by "${m.from}" — a newer restart superseded ours; leaving it untouched`);
		} else {
			const next = (m !== undefined && m !== null && typeof m === 'object') ? m : {};
			next.newPid = spawnedPid;
			next.spawnedAt = new Date().toISOString();
			writeJsonBestEffort(markerPath, next);
			note('marker updated with newPid=' + spawnedPid);
		}
	} catch (e) {
		note('marker update failed: ' + e.message);
	}

	// 5) Verify the new host answers HTTP (keeps the loop alive while booting).
	for (let i = 0; i < T.HELPER_HTTP_VERIFY_MS / 1000; i++) {
		await sleep(1000);
		if (await httpOk()) {
			note(`http200=true at ${new Date().toISOString()}`);
			// Success clears any stale failure record for this port.
			unlinkBestEffort(lastFailurePath);
			return;
		}
	}
	note(`http verify timed out after ${T.HELPER_HTTP_VERIFY_MS}ms (new host may still be booting, or crashed at boot)`);
	writeLastFailure(lastFailurePath, 'http-verify-timeout',
		`replacement pid ${spawnedPid} spawned but port ${port} never answered HTTP within ${T.HELPER_HTTP_VERIFY_MS}ms — check the .err log`);
})().catch((e) => {
	note('helper crashed: ' + (e && e.stack ? e.stack : String(e)));
	writeLastFailure(lastFailurePath, 'helper-crashed', String(e && e.message ? e.message : e));
});
