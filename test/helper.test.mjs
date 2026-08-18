// Integration tests for lib/restart-helper.cjs — the detached supervisor that
// waits for the old host's port to free, relaunches a fresh instance, confirms
// the spawn, records the new pid in the marker, verifies HTTP 200, and exits.
// The helper is exercised as a REAL subprocess; assertions read the log/marker
// files it writes (the sandbox blocks capturing subprocess stdout via pipes).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { freePort, httpGetText, killPid, makeWorkDir, readJson, readText, removeDirEventually, sleep, spawnIgnore, waitFor, writeJson } from "./util.mjs";

const HELPER = fileURLToPath(new URL("../lib/restart-helper.cjs", import.meta.url));
const FAKE_HOST = fileURLToPath(new URL("./fixtures/fake-host.cjs", import.meta.url));

const spawned = [];
const workDirs = [];
after(async () => {
	for (const p of spawned) killPid(p);
	for (const dir of workDirs) await removeDirEventually(dir);
});

function helperSpec(work, port, overrides = {}) {
	return {
		oldPid: 999999,
		port,
		markerPath: join(work, "marker.json"),
		logOut: join(work, "out.log"),
		logErr: join(work, "err.log"),
		relaunch: { file: process.execPath, args: [FAKE_HOST, String(port), String(8000)], cwd: work },
		...overrides,
	};
}

test("helper: relaunches, records newPid, verifies HTTP 200, then exits", async () => {
	const work = makeWorkDir("hlp-");
	workDirs.push(work);
	const port = await freePort();
	const spec = helperSpec(work, port);
	writeJson(spec.markerPath, { from: "old-instance", oldPid: 999999, port, requestedAt: new Date().toISOString() });

	const child = spawnIgnore(process.execPath, [HELPER, JSON.stringify(spec)]);
	spawned.push(child.pid);

	await waitFor(() => /http200=true/.test(readText(spec.logOut)), { timeoutMs: 30000, label: "helper http200" });

	const marker = readJson(spec.markerPath);
	assert.ok(Number.isInteger(marker.newPid) && marker.newPid > 0, "marker.newPid records the confirmed spawn");
	assert.equal(typeof marker.spawnedAt, "string");

	const log = readText(spec.logOut);
	assert.match(log, new RegExp(`helper up pid=${child.pid}`));
	assert.match(log, new RegExp(`port ${port} free, relaunching`));
	assert.match(log, /spawned pid=\d+ \(attempt \d+\)/);
	assert.match(log, /marker updated with newPid=\d+/);
	assert.match(log, /http200=true/);

	// The relaunched fake host was answering during the helper's verification.
	const h = await httpGetText(port);
	assert.equal(h.ok, true);
});

test("helper: occupied port → keeps waiting, never relaunches", async () => {
	const work = makeWorkDir("hlp-");
	workDirs.push(work);
	const port = await freePort();
	const blocker = spawnIgnore(process.execPath, [FAKE_HOST, String(port), String(30000)]);
	spawned.push(blocker.pid);
	await waitFor(async () => (await httpGetText(port)).ok, { timeoutMs: 8000, label: "blocker up" });

	const spec = helperSpec(work, port);
	writeJson(spec.markerPath, { from: "old-instance", oldPid: 999999, port, requestedAt: new Date().toISOString() });
	const child = spawnIgnore(process.execPath, [HELPER, JSON.stringify(spec)]);
	spawned.push(child.pid);

	await sleep(2500);
	const log = readText(spec.logOut);
	assert.match(log, /helper up/);
	assert.doesNotMatch(log, /relaunch/, "must not relaunch while the port is occupied");
	assert.equal(readJson(spec.markerPath).newPid, undefined, "marker untouched while waiting");

	killPid(child.pid); // stop the 90s wait loop
});

test(
	"helper: spawn failure retries 3× and gives up with a clear log line",
	// On Windows the helper always spawns the hidden powershell wrapper (which
	// exists), so a bad relaunch.file cannot produce a spawn error there; the
	// retry path is exercised on POSIX.
	{ skip: process.platform === "win32" },
	async () => {
		const work = makeWorkDir("hlp-");
	workDirs.push(work);
		const port = await freePort();
		const spec = helperSpec(work, port, {
			relaunch: { file: join(work, "does-not-exist.exe"), args: [], cwd: work },
		});
		writeJson(spec.markerPath, { from: "old-instance", oldPid: 999999, port, requestedAt: new Date().toISOString() });

		const child = spawnIgnore(process.execPath, [HELPER, JSON.stringify(spec)]);
		spawned.push(child.pid);

		await waitFor(() => /relaunch FAILED after 3 attempts/.test(readText(spec.logOut)), {
			timeoutMs: 20000,
			label: "helper gives up",
		});
		const log = readText(spec.logOut);
		assert.match(log, /spawn (error|threw) \(attempt 1\)/);
		assert.match(log, /spawn (error|threw) \(attempt 2\)/);
		assert.match(log, /spawn (error|threw) \(attempt 3\)/);
		assert.equal(readJson(spec.markerPath).newPid, undefined);
	}
);
