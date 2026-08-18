// Integration tests for lib/watchdog.cjs — the optional detached supervisor
// that polls the web port and relaunches the host when it is down, unless a
// deliberate restart is in flight, the cooldown is active, or the user wrote
// the stop flag. Exercised as a REAL subprocess; assertions read its log file.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { freePort, httpGetText, killPid, makeWorkDir, readText, removeDirEventually, sleep, spawnIgnore, waitFor, writeJson } from "./util.mjs";

const WATCHDOG = fileURLToPath(new URL("../lib/watchdog.cjs", import.meta.url));
const FAKE_HOST = fileURLToPath(new URL("./fixtures/fake-host.cjs", import.meta.url));

const spawned = [];
const workDirs = [];
after(async () => {
	for (const p of spawned) killPid(p);
	for (const dir of workDirs) await removeDirEventually(dir);
});

function watchdogSpec(work, port, overrides = {}) {
	return {
		port,
		indexPath: join(work, "index.json"),
		flagPath: join(work, "restarting.flag"),
		stopFlagPath: join(work, "stopped.flag"),
		logFile: join(work, "watchdog.log"),
		cooldownMs: 0,
		pollMs: 100,
		...overrides,
	};
}

test("watchdog: relaunches a downed host and exits on the stop flag", async () => {
	const work = makeWorkDir("wdg-");
	workDirs.push(work);
	const port = await freePort();
	const spec = watchdogSpec(work, port);
	writeJson(spec.indexPath, { file: process.execPath, args: [FAKE_HOST, String(port), String(20000)], cwd: work });

	const child = spawnIgnore(process.execPath, [WATCHDOG, JSON.stringify(spec)]);
	spawned.push(child.pid);
	let exited = false;
	child.once("exit", () => {
		exited = true;
	});

	await waitFor(() => /relaunched pid=\d+/.test(readText(spec.logFile)), { timeoutMs: 15000, label: "watchdog relaunch" });
	const log = readText(spec.logFile);
	assert.match(log, new RegExp(`watchdog up pid=${child.pid}`));
	assert.match(log, new RegExp(`port ${port} down; relaunching`));

	await waitFor(async () => (await httpGetText(port)).ok, { timeoutMs: 10000, label: "fake host up after relaunch" });

	writeFileSync(spec.stopFlagPath, String(Date.now()), "utf8");
	await waitFor(() => exited, { timeoutMs: 10000, label: "watchdog exit" });
	assert.match(readText(spec.logFile), /stop flag present — shutting the watchdog down/);
});

test("watchdog: a fresh deliberate-restart flag suppresses relaunch", async () => {
	const work = makeWorkDir("wdg-");
	workDirs.push(work);
	const port = await freePort();
	const spec = watchdogSpec(work, port);
	writeJson(spec.indexPath, { file: process.execPath, args: [FAKE_HOST, String(port), String(20000)], cwd: work });
	writeFileSync(spec.flagPath, String(Date.now()), "utf8"); // deliberate restart in flight

	const child = spawnIgnore(process.execPath, [WATCHDOG, JSON.stringify(spec)]);
	spawned.push(child.pid);
	let exited = false;
	child.once("exit", () => {
		exited = true;
	});

	await waitFor(() => /deliberate restart is in flight/.test(readText(spec.logFile)), {
		timeoutMs: 8000,
		label: "deliberate-restart log",
	});
	await sleep(1200);
	assert.doesNotMatch(readText(spec.logFile), /relaunch/);
	assert.equal(exited, false);

	writeFileSync(spec.stopFlagPath, String(Date.now()), "utf8");
	await waitFor(() => exited, { timeoutMs: 10000, label: "watchdog exit" });
});

test("watchdog: a corrupt flag file is treated as deliberate (no relaunch)", async () => {
	const work = makeWorkDir("wdg-");
	workDirs.push(work);
	const port = await freePort();
	const spec = watchdogSpec(work, port);
	writeJson(spec.indexPath, { file: process.execPath, args: [FAKE_HOST, String(port), String(20000)], cwd: work });
	writeFileSync(spec.flagPath, "not-a-number", "utf8"); // corrupt / partial write

	const child = spawnIgnore(process.execPath, [WATCHDOG, JSON.stringify(spec)]);
	spawned.push(child.pid);
	let exited = false;
	child.once("exit", () => {
		exited = true;
	});

	await waitFor(() => /deliberate restart is in flight/.test(readText(spec.logFile)), {
		timeoutMs: 8000,
		label: "deliberate-restart log (corrupt flag)",
	});
	await sleep(1000);
	assert.doesNotMatch(readText(spec.logFile), /relaunch/);
	assert.equal(exited, false);

	writeFileSync(spec.stopFlagPath, String(Date.now()), "utf8");
	await waitFor(() => exited, { timeoutMs: 10000, label: "watchdog exit" });
});

test("watchdog: cooldown prevents rapid re-relaunch", async () => {
	const work = makeWorkDir("wdg-");
	workDirs.push(work);
	const port = await freePort();
	const spec = watchdogSpec(work, port, { cooldownMs: 60000, pollMs: 100 });
	// The fake host dies after 1.2s, so the port drops again while the cooldown
	// (60s) is still active — the watchdog must NOT relaunch a second time.
	writeJson(spec.indexPath, { file: process.execPath, args: [FAKE_HOST, String(port), String(1200)], cwd: work });

	const child = spawnIgnore(process.execPath, [WATCHDOG, JSON.stringify(spec)]);
	spawned.push(child.pid);
	let exited = false;
	child.once("exit", () => {
		exited = true;
	});

	await waitFor(() => /relaunched pid=\d+/.test(readText(spec.logFile)), { timeoutMs: 10000, label: "first relaunch" });
	await waitFor(() => /cooldown active/.test(readText(spec.logFile)), { timeoutMs: 10000, label: "cooldown log" });
	const log = readText(spec.logFile);
	assert.equal((log.match(/relaunching/g) || []).length, 1, "exactly one relaunch within the cooldown window");

	writeFileSync(spec.stopFlagPath, String(Date.now()), "utf8");
	await waitFor(() => exited, { timeoutMs: 10000, label: "watchdog exit" });
});

test("watchdog: survives a log-open failure instead of crashing", async () => {
	const work = makeWorkDir("wdg-");
	workDirs.push(work);
	const port = await freePort();
	const spec = watchdogSpec(work, port, {
		logFile: join(work, "no-such-dir", "watchdog.log"), // directory does not exist
	});
	writeJson(spec.indexPath, { file: process.execPath, args: [FAKE_HOST, String(port), String(20000)], cwd: work });

	const child = spawnIgnore(process.execPath, [WATCHDOG, JSON.stringify(spec)]);
	spawned.push(child.pid);
	let exited = false;
	child.once("exit", () => {
		exited = true;
	});

	// Long enough for a relaunch attempt: with the bug the openSync throw is an
	// unhandled rejection and the watchdog process dies.
	await sleep(2500);
	assert.equal(exited, false, "watchdog must not crash when the log cannot be opened");

	writeFileSync(spec.stopFlagPath, String(Date.now()), "utf8");
	await waitFor(() => exited, { timeoutMs: 10000, label: "watchdog exit" });
});
