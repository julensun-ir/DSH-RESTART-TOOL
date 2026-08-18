import { defineTool } from "@deepseek-ai/dsh-tools";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import z from "@deepseek-ai/schemastery";

/**
 * dsh-restart-tool — reliable restart & shutdown of the DSH web host, with a
 * GUI power control, restart confirmation, session auto-resume and an optional
 * watchdog.
 *
 * Architecture (learned the hard way on Windows):
 *  - The restart helper is spawned by the HOST process, so it is outside the
 *    sandbox kill-on-close job and survives the host's death. A helper spawned
 *    from an agent shell dies with the host (job object) — never do that.
 *  - Node's `child_process.spawn` is ASYNC on Windows: a helper that spawns
 *    and then drains its event loop exits before the new process exists
 *    ("the port closed but nothing came back", empty logs). We wait for the
 *    port to free and then for the child's `spawn` event (retry ×3), which
 *    keeps the event loop referenced until the process really exists.
 *  - The old process is asked to exit gracefully first (`ctx.appExit` → tree
 *    dispose → port closes cleanly, sessions flush), with a hard-kill
 *    backstop (`process.kill(self,'SIGTERM')`, an uncatchable TerminateProcess
 *    on Windows) if it lingers.
 *  - A per-port marker file records the restart intent; the helper writes the
 *    wrapper pid into it after a confirmed spawn, and the new host reads it at
 *    apply time (time-window match, compatible with the hidden-console
 *    wrapper) and reports `restarted:true` on GET /dsh-restart/status.
 *  - Running sessions are recorded before a restart; after the new host is up,
 *    the plugin injects a "continue" message into each resumed agent.
 *
 * @module dsh-restart-tool
 */

const name = "dsh-restart-tool";

/** Services required before this plugin activates. */
const inject = ["tools", "agents"];

const TOOL_RESTART = "restart_dsh";
const TOOL_SHUTDOWN = "shutdown_dsh";

/** Unique identity of this host instance (changes every boot). */
const INSTANCE_ID = `${process.pid}-${Date.now()}`;

const HELPER_FILE = fileURLToPath(new URL("./restart-helper.cjs", import.meta.url));
const WATCHDOG_FILE = fileURLToPath(new URL("./watchdog.cjs", import.meta.url));

/** Optional configuration (cordis validates this). */
const Config = z.object({
	watchdogEnabled: z.boolean().default(false),
	watchdogCooldownMs: z.number().default(60000),
	watchdogPollMs: z.number().default(2000),
	autoContinueEnabled: z.boolean().default(true),
	continuePrompt: z.string().default("The system has restarted. Please continue the work that was in progress.")
});

const TOOL_RESTART_DESC = `Reliably restart the DeepSeek Harness (dsh) web service (Windows).

Flow (fully automatic): the plugin spawns a detached helper inside the host -> the host shuts down gracefully (tree dispose, session flush; hard-kill backstop if it does not exit within 12s) -> the helper waits for the port to free, then relaunches a fresh instance with the same command line -> confirms the spawn and verifies HTTP 200 -> updates the restart-confirmation marker -> exits. Logs: %TEMP%\\dsh-restart-tool-<timestamp>.{out,err}.log; confirmation: GET http://127.0.0.1:<port>/dsh-restart/status returns restarted:true. Running sessions are recorded before the restart and get an automatic "continue" nudge once the new instance is up.

Important: restarting kills the current host process — if called by an agent, the agent's current turn is interrupted (expected); the session is restored from disk and auto-continues on the new instance. After the call, verify on the next turn: the 3080 PID changed, HTTP 200, the status route reports restarted:true, and the helper log contains "http200=true". If the port is not back within 90s, inspect the .err/.out logs.`;

const TOOL_SHUTDOWN_DESC = `Shut down the DeepSeek Harness (dsh) web service (no relaunch).

Flow: the host shuts down gracefully (tree dispose, session flush; hard-kill backstop after 12s) and writes dsh-stopped.flag to prevent the watchdog from auto-relaunching. dsh must then be started manually. If called by an agent, the agent's current turn is interrupted.`;

/** DSH home: env override, else ~/.dsh. */
function dshHome() {
	return process.env.DSH_HOME ?? join(homedir(), ".dsh");
}

function markerPath(port) {
	return join(dshHome(), `dsh-restart-marker-${port}.json`);
}

function flagPath() {
	return join(dshHome(), "dsh-restarting.flag");
}

function stopFlagPath() {
	return join(dshHome(), "dsh-stopped.flag");
}

function resumeFilePath() {
	return join(dshHome(), "dsh-restart-resume.json");
}

function logPath(kind) {
	const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
	return join(process.env.TEMP ?? "/tmp", `dsh-restart-tool-${stamp}.${kind}.log`);
}

/** Mark a deliberate restart so the watchdog does not race it. */
function writeRestartFlag() {
	try { writeFileSync(flagPath(), String(Date.now()), "utf8"); } catch { /* best effort */ }
}

function clearRestartFlag() {
	try { unlinkSync(flagPath()); } catch { /* already gone */ }
}

/** Persistent "user asked to stop" marker: the watchdog exits when present. */
function writeStopFlag() {
	try { writeFileSync(stopFlagPath(), String(Date.now()), "utf8"); } catch { /* best effort */ }
}

function clearStopFlag() {
	try { unlinkSync(stopFlagPath()); } catch { /* already gone */ }
}

/**
 * process.argv.slice(1) with any existing `--port <n>` pair removed.
 *
 * Without this, a host started with `--port` on its command line would be
 * relaunched with TWO `--port` values (the stale original plus the resolved
 * one). resolvePort() picks the FIRST occurrence, so the new host could bind a
 * different port than the one the helper waits on and verifies, hanging the
 * restart ("http verify timed out" while the host is actually up elsewhere).
 */
function baseRelaunchArgs() {
	const rest = process.argv.slice(1);
	const idx = rest.indexOf("--port");
	if (idx !== -1) rest.splice(idx, 2);
	return rest;
}

/** The exact launch invocation of this host, so the replacement boots identically. */
function relaunchSpec(port) {
	return {
		file: process.execPath,
		args: [...process.execArgv, ...baseRelaunchArgs(), "--port", String(port)],
		cwd: process.cwd()
	};
}

/** Resolve the web port: --port arg, else the bound webServer port, else 3080. */
function resolvePort(ctx, fallback = 3080) {
	const idx = process.argv.indexOf("--port");
	if (idx !== -1 && process.argv[idx + 1] !== undefined) {
		const n = Number(process.argv[idx + 1]);
		if (Number.isInteger(n) && n > 0) return n;
	}
	try {
		const bound = ctx.get("webServer")?.port;
		if (typeof bound === "number" && bound > 0) return bound;
	} catch { /* not mounted */ }
	return fallback;
}

/** Same-origin loopback fence for the destructive POST routes. */
function isTrustedRequest(req) {
	const addr = req.socket?.remoteAddress;
	if (addr !== "127.0.0.1" && addr !== "::1" && addr !== "::ffff:127.0.0.1") return false;
	if (req.headers.forwarded !== undefined || req.headers["x-forwarded-for"] !== undefined || req.headers["x-real-ip"] !== undefined) return false;
	const origin = req.headers.origin;
	const host = req.headers.host;
	if (typeof origin !== "string" || typeof host !== "string") return false;
	try {
		const u = new URL(origin);
		return (u.protocol === "http:" || u.protocol === "https:") && u.host === host;
	} catch {
		return false;
	}
}

/** Session ids currently mid-turn, recorded for auto-resume after a restart. */
function runningSessionIds(ctx) {
	try {
		if (ctx.agents === undefined) return [];
		return [...new Set(
			ctx.agents.roots()
				.filter((agent) => agent.status === "running")
				.map((agent) => String(agent.id))
		)];
	} catch {
		return [];
	}
}

function writeResumeMarker(ids) {
	try {
		writeFileSync(resumeFilePath(), JSON.stringify({
			sessionIds: ids,
			restartAt: new Date().toISOString(),
			pid: process.pid
		}, null, 2), "utf8");
	} catch { /* best effort */ }
}

function readResumeMarker() {
	try {
		const p = JSON.parse(readFileSync(resumeFilePath(), "utf8"));
		return Array.isArray(p.sessionIds) ? p.sessionIds.filter((x) => typeof x === "string" && x !== "") : [];
	} catch {
		return [];
	}
}

function clearResumeMarker() {
	try { unlinkSync(resumeFilePath()); } catch { /* already gone */ }
}

/** After a restart, inject a "continue" follow-up into each resumed session. */
function tryAutoContinue(ctx, cfg) {
	if (!cfg.autoContinueEnabled) return;
	const ids = readResumeMarker();
	if (ids.length === 0) return;
	const pending = new Set(ids);
	let attempts = 0;
	const timer = setInterval(() => {
		attempts += 1;
		for (const sessionId of [...pending]) {
			let agent;
			try {
				agent = ctx.agents.get(sessionId);
			} catch {
				agent = undefined;
			}
			if (agent === undefined) continue;
			try {
				agent.followup(createUserMessage({
					content: [{ type: "text", text: cfg.continuePrompt }],
					source: { kind: "plugin", plugin: name, form: "instructions" }
				}));
			} catch { /* session not resumable */ }
			pending.delete(sessionId);
		}
		if (pending.size === 0) {
			clearInterval(timer);
			clearResumeMarker();
		} else if (attempts >= 120) {
			clearInterval(timer);
			clearResumeMarker();
		}
	}, 500);
}

/**
 * Schedule a reliable restart and return immediately. The helper (host-spawned,
 * detached) survives whatever way this process dies; the old process exits
 * gracefully via ctx.appExit with a hard-kill backstop.
 */
function restartDsh(ctx, port) {
	const marker = markerPath(port);
	const logOut = logPath("out");
	const logErr = logPath("err");
	const sessionIds = runningSessionIds(ctx);
	writeRestartFlag();
	writeResumeMarker(sessionIds);
	try {
		writeFileSync(marker, JSON.stringify({
			from: INSTANCE_ID,
			oldPid: process.pid,
			port,
			requestedAt: new Date().toISOString()
		}, null, 2), "utf8");
	} catch { /* best effort */ }

	const helper = spawn(process.execPath, [
		HELPER_FILE,
		JSON.stringify({
			oldPid: process.pid,
			port,
			markerPath: marker,
			logOut,
			logErr,
			relaunch: relaunchSpec(port)
		})
	], {
		detached: true,
		stdio: "ignore",
		windowsHide: true,
		env: process.env
	});
	helper.unref();

	scheduleGracefulExit(ctx, 2000);

	return {
		ok: true,
		instanceId: INSTANCE_ID,
		oldPid: process.pid,
		port,
		helperPid: helper.pid,
		sessionIds,
		marker,
		logOut,
		logErr
	};
}

/** Shut down without relaunching (writes the watchdog stop flag). */
function shutdownDsh(ctx, port) {
	writeStopFlag();
	clearRestartFlag();
	scheduleGracefulExit(ctx, 2000);
	return {
		ok: true,
		instanceId: INSTANCE_ID,
		pid: process.pid,
		port,
		action: "shutdown"
	};
}

/** Graceful-first exit (ctx.appExit) with a hard-kill backstop. */
function scheduleGracefulExit(ctx, delayMs) {
	setTimeout(() => {
		try {
			const exit = ctx.get("appExit");
			if (typeof exit === "function") exit(0);
		} catch { /* appExit not provided */ }
		setTimeout(() => {
			try {
				process.kill(process.pid, "SIGTERM");
			} catch { /* already gone */ }
		}, 12000);
	}, delayMs);
}

/** Mount the model tools, the HTTP routes, session auto-continue, and watchdog. */
function apply(ctx, config = {}) {
	// Apply the documented Config defaults here as well as relying on cordis
	// validation: an unvalidated/partial config must not silently disable
	// auto-resume or leave the watchdog with undefined timings (an undefined
	// pollMs would busy-loop the watchdog via setTimeout(fn, undefined)).
	const cfg = {
		watchdogEnabled: false,
		watchdogCooldownMs: 60000,
		watchdogPollMs: 2000,
		autoContinueEnabled: true,
		continuePrompt: "The system has restarted. Please continue the work that was in progress.",
		...config
	};

	// Restart confirmation. The helper writes newPid into the marker — but on
	// Windows the relaunch goes through a hidden powershell wrapper, so newPid
	// is the WRAPPER's pid, not ours. Match either the exact pid (POSIX /
	// direct spawn) or a fresh marker (written within the last 60s) from a
	// different instance.
	let restartConfirmation = null;
	try {
		const port = resolvePort(ctx);
		const marker = JSON.parse(readFileSync(markerPath(port), "utf8"));
		const spawnedAtMs = marker.spawnedAt ? Date.parse(marker.spawnedAt) : NaN;
		const fresh = Number.isFinite(spawnedAtMs) && Date.now() - spawnedAtMs < 60000;
		if (marker.from !== INSTANCE_ID && (marker.newPid === process.pid || fresh)) {
			restartConfirmation = { from: marker.from, at: marker.spawnedAt ?? marker.requestedAt };
			clearRestartFlag();
		}
	} catch { /* no marker / not the restarted instance */ }

	// Auto-continue sessions recorded before the last restart.
	tryAutoContinue(ctx, cfg);

	// HTTP routes (lazy webServer injection; absent on non-web profiles).
	ctx.inject(["webServer"], (hostCtx) => {
		hostCtx.effect(() => {
			const disposers = [
				hostCtx.webServer.register({
					kind: "exact",
					path: "/dsh-restart/health",
					handler: (_req, res) => {
						res.writeHead(200, {
							"content-type": "application/json",
							"cache-control": "no-store"
						});
						res.end(JSON.stringify({ ok: true, instanceId: INSTANCE_ID, ts: Date.now() }));
					}
				}),
				hostCtx.webServer.register({
					kind: "exact",
					path: "/dsh-restart/status",
					handler: (_req, res) => {
						res.writeHead(200, {
							"content-type": "application/json",
							"cache-control": "no-store"
						});
						res.end(JSON.stringify({
							ok: true,
							instanceId: INSTANCE_ID,
							restarted: restartConfirmation !== null,
							...(restartConfirmation !== null ? {
								fromInstanceId: restartConfirmation.from,
								restartedAt: restartConfirmation.at
							} : {})
						}));
					}
				}),
				hostCtx.webServer.register({
					kind: "exact",
					path: "/dsh-restart/restart",
					handler: (req, res) => {
						if (req.method !== "POST") {
							res.writeHead(405, { "content-type": "application/json" });
							res.end(JSON.stringify({ ok: false, error: "method not allowed" }));
							return;
						}
						if (!isTrustedRequest(req)) {
							res.writeHead(403, { "content-type": "application/json" });
							res.end(JSON.stringify({ ok: false, error: "untrusted origin" }));
							return;
						}
						res.writeHead(200, {
							"content-type": "application/json",
							"cache-control": "no-store"
						});
						res.end(JSON.stringify(restartDsh(hostCtx, resolvePort(hostCtx))));
					}
				}),
				hostCtx.webServer.register({
					kind: "exact",
					path: "/dsh-restart/shutdown",
					handler: (req, res) => {
						if (req.method !== "POST") {
							res.writeHead(405, { "content-type": "application/json" });
							res.end(JSON.stringify({ ok: false, error: "method not allowed" }));
							return;
						}
						if (!isTrustedRequest(req)) {
							res.writeHead(403, { "content-type": "application/json" });
							res.end(JSON.stringify({ ok: false, error: "untrusted origin" }));
							return;
						}
						res.writeHead(200, {
							"content-type": "application/json",
							"cache-control": "no-store"
						});
						res.end(JSON.stringify(shutdownDsh(hostCtx, resolvePort(hostCtx))));
					}
				})
			];
			return () => {
				for (const dispose of disposers) dispose();
			};
		}, "dsh-restart-tool: http routes");
	});

	// Model tools.
	ctx.tools.register(defineTool({
		name: TOOL_RESTART,
		description: TOOL_RESTART_DESC,
		parameters: {
			port: {
				type: "number",
				description: "The web port to restart (default: the bound port)."
			}
		},
		output: {
			schema: { type: "json" },
			render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }]
		},
		async execute(args) {
			const port = resolvePort(ctx, args?.port ?? 3080);
			return restartDsh(ctx, port);
		}
	}));

	ctx.tools.register(defineTool({
		name: TOOL_SHUTDOWN,
		description: TOOL_SHUTDOWN_DESC,
		parameters: {
			port: {
				type: "number",
				description: "The web port (default: the bound port)."
			}
		},
		output: {
			schema: { type: "json" },
			render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }]
		},
		async execute(args) {
			const port = resolvePort(ctx, args?.port ?? 3080);
			return shutdownDsh(ctx, port);
		}
	}));

	// Optional watchdog: a detached supervisor that relaunches DSH if the port
	// goes down for reasons other than a deliberate restart or shutdown.
	if (cfg.watchdogEnabled) {
		try {
			const port = resolvePort(ctx);
			clearStopFlag();
			const indexPath = join(dshHome(), "dsh-restart-index.json");
			writeFileSync(indexPath, JSON.stringify({
				file: process.execPath,
				args: [...process.execArgv, ...baseRelaunchArgs(), "--port", String(port)],
				cwd: process.cwd()
			}, null, 2), "utf8");
			const logFile = join(dshHome(), "dsh-watchdog.log");
			const watchdog = spawn(process.execPath, [
				WATCHDOG_FILE,
				JSON.stringify({
					port,
					indexPath,
					flagPath: flagPath(),
					stopFlagPath: stopFlagPath(),
					logFile,
					cooldownMs: cfg.watchdogCooldownMs,
					pollMs: cfg.watchdogPollMs
				})
			], { detached: true, stdio: "ignore", windowsHide: true, env: process.env });
			watchdog.unref();
		} catch (error) {
			console.error("[dsh-restart-tool] failed to start watchdog:", error);
		}
	}
}

export {
	// Cordis plugin surface.
	Config, apply, inject, name,
	// Internal helpers exported for unit testing (additive; behaviour unchanged).
	dshHome, markerPath, flagPath, stopFlagPath, resumeFilePath, logPath,
	relaunchSpec, resolvePort, isTrustedRequest, runningSessionIds,
	writeRestartFlag, clearRestartFlag, writeStopFlag, clearStopFlag,
	writeResumeMarker, readResumeMarker, clearResumeMarker
};
