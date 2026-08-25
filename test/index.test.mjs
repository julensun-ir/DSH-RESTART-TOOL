// Tests for lib/index.js — the plugin host half (tools, routes, markers,
// auto-resume, watchdog spawn). Runs in-process under node:test.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// When the restart helper relaunches a test entry as the "new host", this
// process impersonates it (serves HTTP 200) and blocks; in the normal test
// process it returns immediately.
import { maybeActAsChildHost } from "./fake-host-entry.mjs";
import { freePort, killPid, readJson, readText, removeDirEventually, waitFor } from "./util.mjs";

await maybeActAsChildHost();

// ── test environment ────────────────────────────────────────────────────────
const WORK_ROOT = join(process.cwd(), ".test-work");
mkdirSync(WORK_ROOT, { recursive: true });
const WORK = mkdtempSync(join(WORK_ROOT, "idx-"));
process.env.DSH_HOME = join(WORK, "dsh-home");
process.env.TEMP = join(WORK, "temp");
process.env.DSH_RESTART_TOOL_TEST_CHILD = "1"; // helper-relaunched entries exit/serve instead of re-running tests
mkdirSync(process.env.DSH_HOME, { recursive: true });
mkdirSync(process.env.TEMP, { recursive: true });

// Neutralise the 12s SIGTERM backstop in scheduleGracefulExit: it would
// TerminateProcess this test process ~12s after every restart/shutdown call.
// Short timers (waits, the 2s graceful-exit timer) stay real; the backstop
// timer's callback runs under the patch and is swallowed.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
	if (typeof ms === "number" && ms >= 10000) return 0;
	return realSetTimeout(fn, ms, ...args);
};

const mod = await import("../lib/index.js");

// ── mocks ───────────────────────────────────────────────────────────────────

function makeCtx({ port = 3080, agents = [], agentGet, noWebServer = false } = {}) {
	const calls = { tools: [], routes: [], appExit: [], webServerInjected: false };
	const agentsApi = {
		roots: () => agents,
		get: (id) => (agentGet ? agentGet(id) : undefined),
	};
	const hostCtx = {
		agents: agentsApi,
		webServer: {
			register(route) {
				calls.routes.push(route);
				return () => {};
			},
		},
		effect(fn) {
			fn();
			return () => {};
		},
		get(key) {
			if (key === "webServer") {
				if (noWebServer) throw new Error("webServer not mounted");
				return { port };
			}
			if (key === "appExit") return (code) => calls.appExit.push(code);
			throw new Error("unknown service: " + key);
		},
	};
	const ctx = {
		agents: agentsApi,
		tools: {
			register(tool) {
				calls.tools.push(tool);
			},
		},
		inject(deps, cb) {
			if (deps.includes("webServer")) {
				calls.webServerInjected = true;
				cb(hostCtx);
			}
			return () => {};
		},
		get(key) {
			if (key === "webServer") {
				if (noWebServer) throw new Error("webServer not mounted");
				return { port };
			}
			if (key === "appExit") return (code) => calls.appExit.push(code);
			throw new Error("unknown service: " + key);
		},
	};
	return { ctx, hostCtx, calls };
}

function trustedReq(overrides = {}) {
	return {
		method: "POST",
		socket: { remoteAddress: "127.0.0.1" },
		headers: { origin: "http://127.0.0.1:3080", host: "127.0.0.1:3080" },
		...overrides,
	};
}

function invoke(route, req) {
	return new Promise((resolve) => {
		const res = {
			writeHead(code, headers) {
				this.code = code;
				this.headers = headers;
			},
			end(body) {
				resolve({ code: this.code, body });
			},
		};
		route.handler(req, res);
	});
}

beforeEach(() => {
	// The fix set adds an 8s restart/shutdown idempotency window; the suite
	// runs every test in one process, so reset the guard between tests.
	if (typeof mod.__resetInflightForTests === "function") mod.__resetInflightForTests();
	for (const f of readdirSync(mod.dshHome())) {
		if (
			f.startsWith("dsh-restart-marker-") ||
			f.startsWith("dsh-restarting") ||
			f.startsWith("dsh-stopped") ||
			f.startsWith("dsh-restart-resume") ||
			f.startsWith("dsh-restart-index") ||
			f.startsWith("dsh-watchdog")
		) {
			rmSync(join(mod.dshHome(), f), { force: true });
		}
	}
});

after(async () => {
	await removeDirEventually(WORK);
});

// ── exports & pure helpers ──────────────────────────────────────────────────

test("exports: name, inject, Config shape", () => {
	assert.equal(mod.name, "dsh-restart-tool");
	assert.deepEqual(mod.inject, ["tools", "agents"]);
	// Config is a schemastery schema object in production; the stub mirrors the
	// surface the plugin's own code relies on (defaults are asserted behaviour-
	// ally by the autoContinue and watchdog tests).
	for (const key of ["watchdogEnabled", "watchdogCooldownMs", "watchdogPollMs", "autoContinueEnabled", "continuePrompt"]) {
		assert.ok(mod.Config[key], `Config.${key} present`);
		assert.equal(typeof mod.Config[key].default, "function");
	}
});

test("path helpers build the expected locations under DSH_HOME/TEMP", () => {
	assert.equal(mod.dshHome(), process.env.DSH_HOME);
	assert.equal(mod.markerPath(3080), join(process.env.DSH_HOME, "dsh-restart-marker-3080.json"));
	assert.equal(mod.flagPath(), join(process.env.DSH_HOME, "dsh-restarting-3080.flag"));
	assert.equal(mod.stopFlagPath(), join(process.env.DSH_HOME, "dsh-stopped-3080.flag"));
	assert.equal(mod.resumeFilePath(), join(process.env.DSH_HOME, "dsh-restart-resume-3080.json"));
	const out = mod.logPath("out");
	assert.ok(out.startsWith(process.env.TEMP));
	// Log names carry a pid suffix against same-second collisions (fix #19).
	assert.match(out, /dsh-restart-tool-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d+\.out\.log$/);
});

test("isTrustedRequest enforces the loopback + same-origin fence", () => {
	assert.equal(mod.isTrustedRequest(trustedReq()), true);
	assert.equal(mod.isTrustedRequest(trustedReq({ socket: { remoteAddress: "::ffff:127.0.0.1" } })), true);
	assert.equal(mod.isTrustedRequest(trustedReq({ socket: { remoteAddress: "10.0.0.1" } })), false);
	assert.equal(mod.isTrustedRequest(trustedReq({ headers: { origin: "http://evil.example", host: "127.0.0.1:3080" } })), false);
	assert.equal(mod.isTrustedRequest(trustedReq({ headers: { origin: "http://127.0.0.1:3080", host: "127.0.0.1:3080", "x-forwarded-for": "1.2.3.4" } })), false);
	assert.equal(mod.isTrustedRequest(trustedReq({ headers: { origin: "http://127.0.0.1:3080", host: "127.0.0.1:3080", forwarded: "for=1.2.3.4" } })), false);
	assert.equal(mod.isTrustedRequest(trustedReq({ headers: { host: "127.0.0.1:3080" } })), false);
});

test("resolvePort: --port arg wins, then webServer, then fallback", () => {
	const savedArgv = process.argv;
	try {
		process.argv = [savedArgv[0], "bin.js", "web"];
		assert.equal(mod.resolvePort({ get: () => ({ port: 4321 }) }), 4321);
		assert.equal(mod.resolvePort({ get: () => ({ port: 4321 }) }, 7000), 4321);
		assert.equal(mod.resolvePort({ get: () => { throw new Error("no"); } }), 3080);
		process.argv = [savedArgv[0], "bin.js", "web", "--port", "5555"];
		assert.equal(mod.resolvePort({ get: () => ({ port: 4321 }) }), 5555);
	} finally {
		process.argv = savedArgv;
	}
});

test("runningSessionIds dedupes and keeps only running agents", () => {
	const agents = [
		{ id: "s1", status: "running" },
		{ id: "s2", status: "idle" },
		{ id: "s1", status: "running" },
		{ id: "s3", status: "running" },
	];
	assert.deepEqual(mod.runningSessionIds({ agents: { roots: () => agents } }), ["s1", "s3"]);
	assert.deepEqual(mod.runningSessionIds({}), []);
	assert.deepEqual(mod.runningSessionIds({ agents: undefined }), []);
});

test("resume marker round-trips and filters non-strings", () => {
	mod.writeResumeMarker(["a", "b"]);
	assert.deepEqual(mod.readResumeMarker(), ["a", "b"]);
	mod.clearResumeMarker();
	assert.deepEqual(mod.readResumeMarker(), []);
	mod.writeResumeMarker(["x", "", "y", 42]);
	assert.deepEqual(mod.readResumeMarker(), ["x", "y"]);
	mod.clearResumeMarker();
});

test("restart/stop flags write and clear", () => {
	mod.writeRestartFlag();
	assert.ok(existsSync(mod.flagPath()));
	mod.clearRestartFlag();
	assert.ok(!existsSync(mod.flagPath()));
	mod.writeStopFlag();
	assert.ok(existsSync(mod.stopFlagPath()));
	mod.clearStopFlag();
	assert.ok(!existsSync(mod.stopFlagPath()));
});

test("relaunchSpec appends the resolved port exactly once", () => {
	const savedArgv = process.argv;
	try {
		process.argv = [savedArgv[0], "bin.js", "web"];
		const spec = mod.relaunchSpec(3456);
		assert.equal(spec.file, process.execPath);
		assert.equal(spec.cwd, process.cwd());
		assert.deepEqual(spec.args, [...process.execArgv, "bin.js", "web", "--port", "3456"]);

		// A stale `--port` on the original command line must not survive: the
		// resolved port is the one the helper waits on and verifies.
		process.argv = [savedArgv[0], "bin.js", "web", "--port", "8080"];
		const spec2 = mod.relaunchSpec(3456);
		assert.deepEqual(spec2.args, [...process.execArgv, "bin.js", "web", "--port", "3456"]);
	} finally {
		process.argv = savedArgv;
	}
});

// ── apply(): tools, routes, auto-resume, watchdog ───────────────────────────

test("apply registers both model tools with metadata", () => {
	const { ctx, calls } = makeCtx();
	mod.apply(ctx, {});
	assert.equal(calls.tools.length, 2);
	const names = calls.tools.map((t) => t.name).sort();
	assert.deepEqual(names, ["restart_dsh", "shutdown_dsh"]);
	for (const tool of calls.tools) {
		assert.equal(typeof tool.description, "string");
		assert.ok(tool.description.length > 50);
		assert.equal(tool.parameters.port.type, "number");
		assert.equal(typeof tool.execute, "function");
		assert.equal(typeof tool.output.render, "function");
	}
});

test("apply registers the four HTTP routes", () => {
	const { ctx, calls } = makeCtx();
	mod.apply(ctx, {});
	assert.ok(calls.webServerInjected);
	assert.deepEqual(
		calls.routes.map((r) => r.path),
		["/dsh-restart/health", "/dsh-restart/status", "/dsh-restart/restart", "/dsh-restart/shutdown"]
	);
});

test("health route responds 200 with instance identity", async () => {
	const { ctx, calls } = makeCtx();
	mod.apply(ctx, {});
	const route = calls.routes.find((r) => r.path === "/dsh-restart/health");
	const res = await invoke(route, {});
	assert.equal(res.code, 200);
	const body = JSON.parse(res.body);
	assert.equal(body.ok, true);
	assert.equal(typeof body.instanceId, "string");
	assert.equal(typeof body.ts, "number");
});

test("status route: no marker → restarted:false", async () => {
	const { ctx, calls } = makeCtx();
	mod.apply(ctx, {});
	const route = calls.routes.find((r) => r.path === "/dsh-restart/status");
	const res = await invoke(route, {});
	assert.equal(res.code, 200);
	assert.equal(JSON.parse(res.body).restarted, false);
});

test("status route: fresh marker from another instance → restarted:true", async () => {
	writeFileSync(
		mod.markerPath(3080),
		JSON.stringify({ from: "old-instance-1", oldPid: 123, port: 3080, spawnedAt: new Date().toISOString(), newPid: 0 }, null, 2),
		"utf8"
	);
	mod.writeRestartFlag();
	const { ctx, calls } = makeCtx();
	mod.apply(ctx, {});
	assert.ok(!existsSync(mod.flagPath()), "restart flag cleared on confirmation");
	const route = calls.routes.find((r) => r.path === "/dsh-restart/status");
	const res = await invoke(route, {});
	assert.equal(res.code, 200);
	const body = JSON.parse(res.body);
	assert.equal(body.restarted, true);
	assert.equal(body.fromInstanceId, "old-instance-1");
	assert.equal(typeof body.restartedAt, "string");
});

test("status route: stale marker → restarted:false", async () => {
	writeFileSync(
		mod.markerPath(3080),
		JSON.stringify({ from: "old-instance-1", oldPid: 123, port: 3080, spawnedAt: new Date(Date.now() - 2 * 3600 * 1000).toISOString(), newPid: 0 }, null, 2),
		"utf8"
	);
	const { ctx, calls } = makeCtx();
	mod.apply(ctx, {});
	const route = calls.routes.find((r) => r.path === "/dsh-restart/status");
	const res = await invoke(route, {});
	assert.equal(JSON.parse(res.body).restarted, false);
});

test("restart/shutdown routes: 405 on non-POST, 403 on untrusted requests", async () => {
	const { ctx, calls } = makeCtx();
	mod.apply(ctx, {});
	const restart = calls.routes.find((r) => r.path === "/dsh-restart/restart");
	const shutdown = calls.routes.find((r) => r.path === "/dsh-restart/shutdown");

	const r405 = await invoke(restart, { method: "GET", socket: { remoteAddress: "127.0.0.1" }, headers: {} });
	assert.equal(r405.code, 405);
	assert.equal(JSON.parse(r405.body).ok, false);

	const r403 = await invoke(restart, trustedReq({ socket: { remoteAddress: "10.1.2.3" } }));
	assert.equal(r403.code, 403);
	assert.equal(JSON.parse(r403.body).error, "untrusted origin");

	const s403 = await invoke(shutdown, trustedReq({ headers: { origin: "http://evil.example", host: "127.0.0.1:3080" } }));
	assert.equal(s403.code, 403);
});

test("autoContinue defaults to enabled when config omits it (matches Config schema)", async () => {
	mod.writeResumeMarker(["sA", "sB"]);
	const followups = [];
	const { ctx } = makeCtx({
		agentGet: (id) =>
			id === "sA" || id === "sB" ? { followup: (msg) => followups.push({ id, msg }) } : undefined,
	});
	mod.apply(ctx, {}); // no autoContinueEnabled key → Config default is true
	await waitFor(() => followups.length === 2, { timeoutMs: 6000, label: "auto-continue followups" });
	assert.deepEqual(
		followups.map((f) => f.id).sort(),
		["sA", "sB"]
	);
	assert.equal(
		followups[0].msg.content[0].text,
		"The system has restarted. Please continue the work that was in progress."
	);
	assert.ok(!existsSync(mod.resumeFilePath()), "resume marker cleared once every session is nudged");
});

test("apply with watchdogEnabled:true writes the process index and starts the watchdog", async () => {
	const port = await freePort();
	const { ctx } = makeCtx({ port });
	mod.apply(ctx, { watchdogEnabled: true, watchdogPollMs: 200, watchdogCooldownMs: 60000 });

	// Port-scoped state files: the watchdog writes under THIS test's port.
	const indexPath = join(mod.dshHome(), `dsh-restart-index-${port}.json`);
	await waitFor(() => existsSync(indexPath), { timeoutMs: 5000, label: "watchdog index" });
	const idx = readJson(indexPath);
	assert.equal(idx.file, process.execPath);
	assert.ok(Array.isArray(idx.args));
	assert.ok(idx.args.includes("--port"));

	const wdLog = join(mod.dshHome(), `dsh-watchdog-${port}.log`);
	await waitFor(() => /watchdog up pid=\d+/.test(readText(wdLog)), { timeoutMs: 8000, label: "watchdog up" });
	const pid = Number(/watchdog up pid=(\d+)/.exec(readText(wdLog))[1]);
	killPid(pid);
});

// ── restart / shutdown end-to-end (real helper subprocess) ──────────────────

test("restart route: full loop — markers, helper spawn, relaunch, HTTP 200", async () => {
	const port = await freePort();
	const { ctx, calls } = makeCtx({ port, agents: [{ id: "sess-1", status: "running" }] });
	mod.apply(ctx, {});
	const route = calls.routes.find((r) => r.path === "/dsh-restart/restart");

	const res = await invoke(route, trustedReq());
	assert.equal(res.code, 200);
	const body = JSON.parse(res.body);
	assert.equal(body.ok, true);
	assert.equal(body.port, port);
	assert.equal(body.oldPid, process.pid);
	assert.equal(typeof body.instanceId, "string");
	assert.equal(typeof body.helperPid, "number");
	assert.ok(body.helperPid > 0);
	assert.deepEqual(body.sessionIds, ["sess-1"]);
	assert.ok(existsSync(body.marker), "marker file written");
	// State is port-scoped now: the route wrote the flag for THIS test's port.
	assert.ok(existsSync(mod.flagPath(port)), "restart flag written");
	// State is port-scoped now: read the resume marker for THIS test's port.
	assert.deepEqual(readJson(mod.resumeFilePath(port)).sessionIds, ["sess-1"]);

	const marker = readJson(body.marker);
	assert.equal(marker.from, body.instanceId);
	assert.equal(marker.oldPid, process.pid);
	assert.equal(marker.port, port);

	// The helper (a real subprocess) waits for the free port, relaunches the
	// test entry (which impersonates the new host and serves HTTP 200), then
	// records newPid/spawnedAt in the marker and verifies HTTP 200.
	await waitFor(
		() => {
			const m = readJson(body.marker);
			return typeof m.newPid === "number" && m.newPid > 0 && typeof m.spawnedAt === "string";
		},
		{ timeoutMs: 20000, label: "helper marker update" }
	);
	const log = readText(body.logOut);
	assert.match(log, new RegExp(`port ${port} free, relaunching`));
	assert.match(log, /spawned pid=\d+/);
	// The helper's HTTP verification polls once per second; wait for it to
	// actually succeed against the impersonated new host.
	await waitFor(() => /http200=true/.test(readText(body.logOut)), { timeoutMs: 20000, label: "helper http200" });

	killPid(body.helperPid);
});

test("shutdown route: stop flag written, restart flag cleared, responds ok", async () => {
	const port = await freePort();
	mod.writeRestartFlag();
	const { ctx, calls } = makeCtx({ port });
	mod.apply(ctx, {});
	const route = calls.routes.find((r) => r.path === "/dsh-restart/shutdown");

	const res = await invoke(route, trustedReq());
	assert.equal(res.code, 200);
	const body = JSON.parse(res.body);
	assert.equal(body.ok, true);
	assert.equal(body.action, "shutdown");
	assert.equal(body.port, port);
	assert.equal(body.pid, process.pid);
	assert.ok(existsSync(mod.stopFlagPath(port)), "stop flag written for THIS port");
	assert.ok(!existsSync(mod.flagPath(port)), "restart flag cleared for THIS port");
});
