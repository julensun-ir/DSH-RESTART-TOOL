import { defineTool } from "@deepseek-ai/dsh-tools";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import z from "@deepseek-ai/schemastery";
import {
	T,
	dshHome as coreDshHome,
	markerPath,
	restartFlagPath,
	stopFlagPath,
	resumeFilePath,
	retireFlagPath,
	lastFailurePath,
	specFilePath,
	indexPath,
	watchdogLogPath,
	parsePortArg,
	pickPort,
	stripPortFlags,
	wmiCommandLine,
	wmiSpawnArgs,
	isTrustedRequest as coreIsTrustedRequest,
	evaluateRestartMarker,
	validateConfig,
	writeJsonBestEffort,
	readJsonBestEffort,
	unlinkBestEffort,
	writeLastFailure,
	readLastFailure,
	pruneOldLogs,
	logStem,
} from "./core.cjs";

/**
 * dsh-restart-tool — reliable restart & shutdown of the DSH web host.
 * Review-fix integration branch: carries the review hardening set PLUS the
 * upstream test-suite commit's edge-case fixes, reconciled onto one engine
 * (lib/core.cjs). See README "Fixes" for the full issue→fix map.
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

/** Optional configuration. Bounds are enforced by validateConfig() at apply. */
const Config = z.object({
	watchdogEnabled: z.boolean().default(false),
	watchdogCooldownMs: z.number().default(60000),
	watchdogPollMs: z.number().default(2000),
	autoContinueEnabled: z.boolean().default(true),
	continuePrompt: z.string().default("The system has restarted. Please continue the work that was in progress."),
	autoContinueTimeoutMs: z.number().default(120000),
	confirmWindowMs: z.number().default(T.CONFIRM_WINDOW_MS),
	exitDelayMs: z.number().default(T.EXIT_DELAY_MS),
	logRetentionDays: z.number().default(T.LOG_RETENTION_DAYS),
	trustProxyHeaders: z.boolean().default(false),
	// Comma-separated Origins (keeps the field expressible across schemastery
	// surfaces); validateConfig normalizes to an array and enforces contents.
	allowedOrigins: z.string().default(""),
	useWmiLaunch: z.boolean().default(false)
});

// ── Compat surface: upstream-signature helpers over the port-scoped engine ──
// Upstream's unit suite imports these names with GLOBAL signatures; internally
// everything stays namespaced by the default (argv-resolved) port.

function defaultPort() {
	return parsePortArg(process.argv) ?? 3080;
}

function dshHome() { return coreDshHome(); }
function markerPathCompat(port) { return markerPath(port ?? defaultPort()); }
function flagPath(port) { return restartFlagPath(port ?? defaultPort()); }
function stopFlagPathCompat(port) { return stopFlagPath(port ?? defaultPort()); }
function resumeFilePathCompat(port) { return resumeFilePath(port ?? defaultPort()); }
function logPath(kind) { return join(tmpdir(), `${logStem()}.${kind}.log`); }

function writeRestartFlag() { return writeJsonBestEffort(flagPath(), Date.now()); }
function clearRestartFlag() { return unlinkBestEffort(flagPath()); }
function writeStopFlag() { return writeJsonBestEffort(stopFlagPathCompat(), Date.now()); }
function clearStopFlag() { return unlinkBestEffort(stopFlagPathCompat()); }

function writeResumeMarker(ids) {
	return writeJsonBestEffort(resumeFilePathCompat(), {
		sessionIds: ids,
		restartAt: new Date().toISOString(),
		pid: process.pid,
		port: defaultPort(),
	});
}
function readResumeMarker() {
	const p = readJsonBestEffort(resumeFilePathCompat());
	return Array.isArray(p?.sessionIds) ? p.sessionIds.filter((x) => typeof x === "string" && x !== "") : [];
}
function clearResumeMarker() { return unlinkBestEffort(resumeFilePathCompat()); }

/**
 * Port resolution with the upstream contract (argv first, bound service next,
 * caller's fallback last). The model tools use {@link resolvePortExplicit},
 * whose documented argument genuinely wins.
 */
function resolvePort(ctx, fallback = 3080) {
	const fromArgv = parsePortArg(process.argv);
	if (fromArgv !== null) return fromArgv;
	let bound;
	try {
		bound = ctx.get("webServer")?.port;
	} catch { /* not mounted */ }
	return pickPort({ bound, fallback });
}

/** Tool-facing resolution: explicit argument > bound port > --port argv > 3080. */
function resolvePortExplicit(ctx, explicit) {
	let bound;
	try {
		bound = ctx.get("webServer")?.port;
	} catch { /* not mounted */ }
	return pickPort({ explicit, bound, argv: process.argv, fallback: 3080 });
}

/** Same-origin loopback fence (proxy-header rejection now opt-in via opts). */
function isTrustedRequest(req, opts = {}) {
	return coreIsTrustedRequest(req, opts);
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

/** The exact launch invocation of this host, canonicalized to ONE --port flag. */
function relaunchSpec(port) {
	return {
		file: process.execPath,
		args: [...stripPortFlags(process.execArgv), ...stripPortFlags(process.argv.slice(1)), "--port", String(port)],
		cwd: process.cwd(),
	};
}

/**
 * In-flight guard shared by restart AND shutdown: concurrent triggers get a
 * structured rejection instead of racing two helpers for one port.
 */
const inflight = { kind: null, until: 0 };
function inflightActive(now = Date.now()) { return inflight.kind !== null && now < inflight.until; }
function beginInflight(kind, now = Date.now()) { inflight.kind = kind; inflight.until = now + T.ACTION_DEBOUNCE_MS; }
function inflightRejected() {
	return {
		ok: false,
		error: "action-in-flight",
		kind: inflight.kind,
		retryAfterMs: Math.max(0, inflight.until - Date.now()),
		instanceId: INSTANCE_ID,
	};
}

/**
 * Launch the helper. Direct detached child by default; `useWmiLaunch` relays
 * through Win32_Process.Create so the helper escapes kill-on-close job objects
 * around the HOST itself (Node detached does not set CREATE_BREAKAWAY_FROM_JOB).
 */
function launchHelper(cfg, spec, port) {
	const specFile = specFilePath(port);
	if (!writeJsonBestEffort(specFile, spec)) {
		return { launched: false, via: "none", error: "failed to write helper spec file" };
	}
	const env = process.env;
	try {
		if (cfg.useWmiLaunch && process.platform === "win32") {
			const cmdline = wmiCommandLine(process.execPath, HELPER_FILE, specFile);
			const child = spawn("powershell.exe", wmiSpawnArgs(cmdline, spec.logOut), {
				detached: true, stdio: "ignore", windowsHide: true, env,
			});
			child.unref();
			return { launched: true, via: "wmi", helperPid: null };
		}
		const helper = spawn(process.execPath, [HELPER_FILE, "--spec-file", specFile], {
			detached: true, stdio: "ignore", windowsHide: true, env,
		});
		helper.unref();
		return { launched: true, via: "direct", helperPid: helper.pid ?? null };
	} catch (error) {
		writeLastFailure(lastFailurePath(port), "helper-spawn-threw", String(error?.message ?? error));
		return { launched: false, via: "none", error: String(error?.message ?? error) };
	}
}

/**
 * Schedule a reliable restart: persist intent (port-scoped), launch the
 * surviving helper, then exit gracefully with a platform-correct backstop.
 */
function restartDsh(ctx, port, cfg) {
	if (inflightActive()) return inflightRejected();
	beginInflight("restart");

	const marker = markerPath(port);
	const stem = logStem();
	const logOut = join(tmpdir(), `${stem}.out.log`);
	const logErr = join(tmpdir(), `${stem}.err.log`);
	const sessionIds = runningSessionIds(ctx);

	writeJsonBestEffort(restartFlagPath(port), Date.now());
	writeJsonBestEffort(resumeFilePath(port), { sessionIds, restartAt: new Date().toISOString(), pid: process.pid, port });
	writeJsonBestEffort(marker, {
		from: INSTANCE_ID,
		oldPid: process.pid,
		port,
		requestedAt: new Date().toISOString(),
	});
	unlinkBestEffort(lastFailurePath(port));
	try { pruneOldLogs(tmpdir(), cfg.logRetentionDays); } catch { /* hygiene only */ }

	const launch = launchHelper(cfg, {
		expectedFrom: INSTANCE_ID,
		oldPid: process.pid,
		port,
		markerPath: marker,
		lastFailurePath: lastFailurePath(port),
		logOut,
		logErr,
		relaunch: relaunchSpec(port),
	}, port);

	scheduleGracefulExit(ctx, cfg.exitDelayMs);

	return {
		ok: launch.launched,
		...(launch.launched ? {} : { error: launch.error ?? "helper launch failed" }),
		via: launch.via,
		instanceId: INSTANCE_ID,
		oldPid: process.pid,
		port,
		...(launch.helperPid !== undefined && launch.helperPid !== null ? { helperPid: launch.helperPid } : {}),
		sessionIds,
		marker,
		lastFailureFile: lastFailurePath(port),
		logOut,
		logErr,
	};
}

/** Shut down without relaunching (writes THIS port's watchdog stop flag). */
function shutdownDsh(ctx, port, cfg) {
	if (inflightActive()) return inflightRejected();
	beginInflight("shutdown");
	unlinkBestEffort(restartFlagPath(port));
	writeJsonBestEffort(stopFlagPath(port), Date.now());
	scheduleGracefulExit(ctx, cfg.exitDelayMs);
	return { ok: true, instanceId: INSTANCE_ID, pid: process.pid, port, action: "shutdown" };
}

/** Graceful-first exit (ctx.appExit); SIGKILL backstop on POSIX, SIGTERM on win32. */
function scheduleGracefulExit(ctx, delayMs) {
	setTimeout(() => {
		try {
			const exit = ctx.get("appExit");
			if (typeof exit === "function") exit(0);
		} catch { /* appExit not provided on this profile */ }
		setTimeout(() => {
			try {
				process.kill(process.pid, process.platform === "win32" ? "SIGTERM" : "SIGKILL");
			} catch { /* already gone */ }
		}, T.HARD_KILL_BACKSTOP_MS);
	}, delayMs);
}

/** After a restart, inject a "continue" follow-up into each resumed session. */
function tryAutoContinue(ctx, cfg) {
	if (!cfg.autoContinueEnabled) return;
	const ids = readResumeMarker();
	if (ids.length === 0) return;
	const pending = new Set(ids);
	const deadline = Date.now() + cfg.autoContinueTimeoutMs;
	let delivered = 0;
	const timer = setInterval(() => {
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
				delivered += 1;
			} catch { /* session not resumable yet */ }
			pending.delete(sessionId);
		}
		if (pending.size === 0) {
			clearInterval(timer);
			clearResumeMarker();
		} else if (Date.now() >= deadline) {
			clearInterval(timer);
			clearResumeMarker();
			try {
				ctx.logger?.warn?.(
					`[dsh-restart-tool] auto-continue gave up after ${cfg.autoContinueTimeoutMs}ms; `
					+ `delivered ${delivered}, unresolved: ${[...pending].join(", ")}`,
				);
			} catch { /* logging must never throw */ }
		}
	}, T.AUTO_CONTINUE_POLL_MS);
}

/** Read the last recorded pipeline failure for status reporting. */
function failureSummary(port) {
	const f = readLastFailure(lastFailurePath(port));
	if (f === null) return null;
	return {
		kind: typeof f.kind === "string" ? f.kind : "unknown",
		detail: typeof f.detail === "string" ? f.detail : null,
		at: typeof f.at === "string" ? f.at : null,
	};
}

/** Mount the model tools, the HTTP routes, session auto-continue, and watchdog. */
function apply(ctx, config = {}) {
	const cfg = validateConfig(config);

	// Restart confirmation / orphan detection at boot.
	let restartConfirmation = null;
	{
		const port = resolvePort(ctx);
		const raw = readJsonBestEffort(markerPath(port));
		const verdict = evaluateRestartMarker(raw, {
			instanceId: INSTANCE_ID,
			pid: process.pid,
			nowMs: Date.now(),
			windowMs: cfg.confirmWindowMs,
		});
		if (verdict === "confirmed") {
			restartConfirmation = {
				from: typeof raw.from === "string" ? raw.from : null,
				at: typeof raw.spawnedAt === "string" ? raw.spawnedAt : (typeof raw.requestedAt === "string" ? raw.requestedAt : null),
			};
			unlinkBestEffort(restartFlagPath(port));
			try { ctx.logger?.info?.(`[dsh-restart-tool] restart confirmed (from ${restartConfirmation.from ?? "?"})`); } catch { /* noop */ }
		} else if (verdict === "orphan") {
			writeLastFailure(lastFailurePath(port), "restart-orphaned",
				`restart requested by pid ${raw?.oldPid ?? "?"} produced no replacement instance`
				+ " — the helper likely died before relaunching (kill-on-close job around the host? see useWmiLaunch)");
			try {
				ctx.logger?.error?.("[dsh-restart-tool] previous restart never produced a replacement instance "
					+ `(requested by pid ${raw?.oldPid ?? "?"}). See ${lastFailurePath(port)}.`);
			} catch { /* noop */ }
		}
		if (raw !== undefined) unlinkBestEffort(markerPath(port));
	}

	tryAutoContinue(ctx, cfg);

	const trustOpts = { trustProxyHeaders: cfg.trustProxyHeaders, allowedOrigins: cfg.allowedOrigins };
	ctx.inject(["webServer"], (hostCtx) => {
		hostCtx.effect(() => {
			const json = (res, code, body) => {
				res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
				res.end(JSON.stringify(body));
			};
			const guardedAction = (req, res, action) => {
				if (req.method !== "POST") {
					json(res, 405, { ok: false, error: "method not allowed" });
					return;
				}
				if (!isTrustedRequest(req, trustOpts)) {
					json(res, 403, { ok: false, error: "untrusted origin" });
					return;
				}
				const result = action();
				json(res, result.ok === false && result.error === "action-in-flight" ? 409 : 200, result);
			};
			const disposers = [
				hostCtx.webServer.register({
					kind: "exact", path: "/dsh-restart/health",
					handler: (_req, res) => json(res, 200, { ok: true, instanceId: INSTANCE_ID, ts: Date.now() })
				}),
				hostCtx.webServer.register({
					kind: "exact", path: "/dsh-restart/status",
					handler: (_req, res) => json(res, 200, {
						ok: true,
						instanceId: INSTANCE_ID,
						pid: process.pid,
						restarted: restartConfirmation !== null,
						...(restartConfirmation !== null ? {
							fromInstanceId: restartConfirmation.from,
							restartedAt: restartConfirmation.at
						} : {}),
						lastRestartFailure: failureSummary(resolvePort(hostCtx)),
					})
				}),
				hostCtx.webServer.register({
					kind: "exact", path: "/dsh-restart/restart",
					handler: (req, res) => guardedAction(req, res, () => restartDsh(hostCtx, resolvePort(hostCtx), cfg))
				}),
				hostCtx.webServer.register({
					kind: "exact", path: "/dsh-restart/shutdown",
					handler: (req, res) => guardedAction(req, res, () => shutdownDsh(hostCtx, resolvePort(hostCtx), cfg))
				}),
			];
			return () => {
				for (const dispose of disposers) dispose();
			};
		}, "dsh-restart-tool: http routes");
	});

	ctx.tools.register(defineTool({
		name: TOOL_RESTART,
		description: `Reliably restart the DeepSeek Harness (dsh) web service (Windows). Concurrent calls within ${T.ACTION_DEBOUNCE_MS / 1000}s are rejected with ok:false (action-in-flight). Failures land in %DSH_HOME%\\dsh-restart-lastfailure-<port>.json and /dsh-restart/status.`,
		parameters: {
			port: {
				type: "number",
				description: "Override the web port to restart. Omit to target the bound port (recommended)."
			}
		},
		output: {
			schema: { type: "json" },
			render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }]
		},
		async execute(args) {
			return restartDsh(ctx, resolvePortExplicit(ctx, args?.port), cfg);
		}
	}));

	ctx.tools.register(defineTool({
		name: TOOL_SHUTDOWN,
		description: `Shut down the DeepSeek Harness (dsh) web service (no relaunch; writes this port's stop flag). Concurrent calls within ${T.ACTION_DEBOUNCE_MS / 1000}s are rejected.`,
		parameters: {
			port: {
				type: "number",
				description: "Override the web port to shut down. Omit to target the bound port (recommended)."
			}
		},
		output: {
			schema: { type: "json" },
			render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }]
		},
		async execute(args) {
			return shutdownDsh(ctx, resolvePortExplicit(ctx, args?.port), cfg);
		}
	}));

	// Optional watchdog, generation-tagged so plugin reloads retire elders.
	if (cfg.watchdogEnabled) {
		try {
			const port = resolvePort(ctx);
			const gen = randomUUID();
			unlinkBestEffort(stopFlagPath(port));
			writeJsonBestEffort(indexPath(port), relaunchSpec(port));
			writeJsonBestEffort(retireFlagPath(port), { gen, at: Date.now() });
			const watchdog = spawn(process.execPath, [WATCHDOG_FILE, JSON.stringify({
				gen,
				port,
				indexPath: indexPath(port),
				flagPath: restartFlagPath(port),
				stopFlagPath: stopFlagPath(port),
				retireFlagPath: retireFlagPath(port),
				logFile: watchdogLogPath(port),
				cooldownMs: cfg.watchdogCooldownMs,
				pollMs: cfg.watchdogPollMs,
			})], { detached: true, stdio: "ignore", windowsHide: true, env: process.env });
			watchdog.unref();
		} catch (error) {
			try { ctx.logger?.error?.("[dsh-restart-tool] failed to start watchdog:", error); } catch { /* noop */ }
		}
	}
}

/** Test-only: clear the in-flight guard (upstream suite runs in one process). */
function __resetInflightForTests() { inflight.kind = null; inflight.until = 0; }

export {
	// Cordis plugin surface.
	Config, apply, inject, name,
	// Internal helpers exported for unit testing (upstream-compatible signatures).
	dshHome, relaunchSpec, resolvePort, isTrustedRequest, runningSessionIds,
	flagPath, stopFlagPathCompat as stopFlagPath,
	resumeFilePathCompat as resumeFilePath,
	markerPathCompat as markerPath,
	logPath,
	writeRestartFlag, clearRestartFlag, writeStopFlag, clearStopFlag,
	writeResumeMarker, readResumeMarker, clearResumeMarker,
	__resetInflightForTests,
};
