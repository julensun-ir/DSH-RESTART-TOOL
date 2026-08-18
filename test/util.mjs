// Shared helpers for the dsh-restart-tool test suite (zero external deps).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { join } from "node:path";

export const WORK_ROOT = join(process.cwd(), ".test-work");

/** A fresh scratch directory under <repo>/.test-work (gitignored). */
export function makeWorkDir(prefix = "dshrt-") {
	mkdirSync(WORK_ROOT, { recursive: true });
	return mkdtempSync(join(WORK_ROOT, prefix));
}

export function writeJson(file, value) {
	writeFileSync(file, JSON.stringify(value, null, 2), "utf8");
}

export function readJson(file) {
	return JSON.parse(readFileSync(file, "utf8"));
}

export function readText(file) {
	return existsSync(file) ? readFileSync(file, "utf8") : "";
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll a (sync or async) predicate until truthy or the timeout elapses. */
export async function waitFor(predicate, { timeoutMs = 20000, intervalMs = 150, label = "condition" } = {}) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		let value;
		try {
			value = await predicate();
		} catch {
			value = false;
		}
		if (value) return value;
		if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
		await sleep(intervalMs);
	}
}

/** Bind a listener to port 0, note the port, close. Retries to dodge races. */
export async function freePort() {
	for (let attempt = 0; attempt < 5; attempt++) {
		const port = await new Promise((resolve, reject) => {
			const srv = net.createServer();
			srv.once("error", reject);
			srv.listen(0, "127.0.0.1", () => {
				const p = srv.address().port;
				srv.close(() => resolve(p));
			});
		});
		if (port > 0 && Number.isInteger(port)) return port;
	}
	throw new Error("could not allocate a free port");
}

/**
 * Spawn a child with stdio 'ignore'. The agent sandbox blocks child processes
 * that capture output through pipes (EPERM), so integration tests assert via
 * log/marker FILES the spawned processes write, never via captured stdout.
 */
export function spawnIgnore(file, args, opts = {}) {
	return spawn(file, args, { stdio: "ignore", windowsHide: true, ...opts });
}

export function httpGetText(port, path = "/") {
	return new Promise((resolve) => {
		const req = http.get({ host: "127.0.0.1", port, path, timeout: 2000 }, (res) => {
			res.resume();
			res.on("end", () => resolve({ status: res.statusCode, ok: res.statusCode === 200 }));
		});
		req.once("error", () => resolve({ status: 0, ok: false }));
		req.once("timeout", () => {
			req.destroy();
			resolve({ status: 0, ok: false });
		});
	});
}

export function killPid(pid) {
	try {
		process.kill(pid);
	} catch {
		/* already gone */
	}
}

/**
 * Delete a directory, retrying until the OS releases its handles. Spawned
 * child processes hold a lock on their cwd (and on inherited log fds) on
 * Windows, so a directory can stay undeletable for a few seconds after the
 * test that used it finishes.
 */
export async function removeDirEventually(dir, { timeoutMs = 30000 } = {}) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			rmSync(dir, { recursive: true, force: true });
			return;
		} catch {
			if (Date.now() >= deadline) throw new Error(`could not remove ${dir}`);
			await sleep(500);
		}
	}
}
