// dsh-restart-tool — shared constants and pure helpers (FIXED derivative).
//
// Single source of truth for every timeout/path/policy the host plugin, the
// restart helper, and the watchdog share. Everything here is deliberately
// CommonJS so the plain-.cjs child processes can require() it, and Node's
// ESM-CJS named-export interop lets lib/index.js import the same names.
// Pure functions are unit-tested in tests/core.test.mjs.
'use strict';

const { join } = require('node:path');
const { homedir } = require('node:os');
const { writeFileSync, readFileSync, unlinkSync, readdirSync, statSync } = require('node:fs');

/**
 * Every magic number, centralized (fixes: scattered inconsistent timeouts —
 * marker window 60s vs deliberate-flag 120s vs helper wait 90s …).
 */
const T = {
	/** Marker evidence stays valid for the freshly-booted instance. */
	CONFIRM_WINDOW_MS: 180000,
	/** Minimum age of a manual start after a request for it to count as orphan evidence. */
	ORPHAN_LOOKBACK_MS: 24 * 60 * 60 * 1000,
	/** Server-side idempotency window: a second restart/shutdown inside this span is rejected. */
	ACTION_DEBOUNCE_MS: 8000,
	/** Delay between answering the restart/shutdown call and beginning graceful exit. */
	EXIT_DELAY_MS: 3000,
	/** Hard-kill backstop after graceful exit was requested. */
	HARD_KILL_BACKSTOP_MS: 12000,
	/** Helper gives up waiting for the old port after this long. */
	HELPER_PORT_FREE_TIMEOUT_MS: 90000,
	/** Helper spawn-confirmation attempts. */
	HELPER_SPAWN_ATTEMPTS: 3,
	/** Helper HTTP-200 verification budget. */
	HELPER_HTTP_VERIFY_MS: 60000,
	/** Watchdog treats a fresh deliberate-restart flag as "stand down". */
	WATCHDOG_DELIBERATE_WINDOW_MS: 120000,
	/** Watchdog recovery verification budget after one relaunch. */
	WATCHDOG_RECOVERY_VERIFY_MS: 90000,
	/** Watchdog cooldown cap for exponential backoff. */
	WATCHDOG_BACKOFF_CAP_MS: 30 * 60 * 1000,
	/** Auto-continue polling cadence and total budget. */
	AUTO_CONTINUE_POLL_MS: 500,
	/** Client status poll cadence (kept in sync with README). */
	CLIENT_POLL_MS: 2000,
	/** Client declares a restart "stuck" after this long without a reload. */
	CLIENT_STUCK_MS: 100000,
	/** Default log retention for %TEMP% restart logs. */
	LOG_RETENTION_DAYS: 14,
};

/** DSH home: env override, else ~/.dsh. Read at CALL time, never cached. */
function dshHome() {
	return process.env.DSH_HOME ?? join(homedir(), '.dsh');
}

// ── Port-scoped state files ────────────────────────────────────────────────
// Fix: restart/stop/resume/watchdog state used to be GLOBAL while markers were
// port-scoped, so two dsh web instances on one machine corrupted each other's
// supervisor decisions. Every state file is now namespaced by port.

function markerPath(port) { return join(dshHome(), `dsh-restart-marker-${port}.json`); }
function restartFlagPath(port) { return join(dshHome(), `dsh-restarting-${port}.flag`); }
function stopFlagPath(port) { return join(dshHome(), `dsh-stopped-${port}.flag`); }
function resumeFilePath(port) { return join(dshHome(), `dsh-restart-resume-${port}.json`); }
function retireFlagPath(port) { return join(dshHome(), `dsh-watchdog-retire-${port}.flag`); }
function lastFailurePath(port) { return join(dshHome(), `dsh-restart-lastfailure-${port}.json`); }
function specFilePath(port) { return join(dshHome(), `dsh-restart-spec-${port}.json`); }
function indexPath(port) { return join(dshHome(), `dsh-restart-index-${port}.json`); }
function watchdogLogPath(port) { return join(dshHome(), `dsh-watchdog-${port}.log`); }

// ── Port argument parsing ──────────────────────────────────────────────────

/**
 * Parse an explicit `--port` flag out of an argv-style array.
 * Understands both `--port 3080` and `--port=3080` (fix: the old
 * indexOf('--port') missed the equals form entirely).
 * @param {readonly string[]} argv
 * @returns {number | null} a positive integer port, or null.
 */
function parsePortArg(argv) {
	if (!Array.isArray(argv)) return null;
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === '--port') {
			const n = Number(argv[i + 1]);
			if (Number.isInteger(n) && n > 0 && n <= 65535) return n;
			return null; // flag present but malformed — do not keep scanning past it
		}
		if (typeof a === 'string' && a.startsWith('--port=')) {
			const n = Number(a.slice('--port='.length));
			if (Number.isInteger(n) && n > 0 && n <= 65535) return n;
			return null;
		}
	}
	return null;
}

/**
 * Remove any explicit --port flag from an argv-style array (both forms), so a
 * canonical `--port <resolved>` can be appended exactly once at relaunch.
 * @param {readonly string[]} args
 * @returns {string[]}
 */
function stripPortFlags(args) {
	const out = [];
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === '--port') { i += 1; continue; } // skip its value too
		if (typeof a === 'string' && a.startsWith('--port=')) continue;
		out.push(a);
	}
	return out;
}

/**
 * Port resolution with the FIXED priority order:
 * explicit tool argument > bound webServer port (authoritative once mounted)
 * > --port argv flag > fallback. (The old code put argv FIRST, so a stale or
 * duplicated argv flag could disagree with the actually-bound port, and made
 * the documented "port argument" a last-resort fallback instead.)
 * @param {{explicit?: unknown, bound?: unknown, argv?: readonly string[], fallback?: number}} o
 * @returns {number}
 */
function pickPort(o) {
	const ok = (v) => typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= 65535;
	if (ok(o.explicit)) return o.explicit;
	if (ok(o.bound)) return o.bound;
	const parsed = parsePortArg(o.argv ?? []);
	if (parsed !== null) return parsed;
	return typeof o.fallback === 'number' && o.fallback > 0 ? o.fallback : 3080;
}

// ── Windows process-launch quoting ─────────────────────────────────────────

/** PowerShell single-quoted literal with '' doubling. */
function psQuote(s) {
	return `'${String(s).replace(/'/g, "''")}'`;
}

/**
 * Build the hidden-powershell wrapper argv for relaunching on Windows
 * (fix: extracted so both launcher paths share ONE quoting implementation).
 * @param {string} file - executable path
 * @param {readonly string[]} args - raw arguments
 */
function winWrapperSpawnArgs(file, args) {
	return [
		'-NoProfile', '-WindowStyle', 'Hidden', '-Command',
		[`& ${psQuote(file)}`, ...args.map(psQuote)].join(' '),
	];
}

/**
 * Raw Windows command line that makes WMI/Win32_Process.Create spawn our
 * helper. WMI-created processes are children of WmiPrvSE, NOT of the caller —
 * this is the escape hatch when the HOST itself sits inside a kill-on-close
 * job object (fix for the unverified "host child is outside the job"
 * assumption: Node's detached flag does NOT pass CREATE_BREAKAWAY_FROM_JOB).
 * Paths only — no embedded quotes are possible in Windows path components.
 */
function wmiCommandLine(execPath, helperFile, specFile) {
	return `"${execPath}" "${helperFile}" --spec-file "${specFile}"`;
}

/** PowerShell arguments that ask WMI to create that command line and log the result. */
function wmiSpawnArgs(cmdline, logFile) {
	const ps =
		`$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=${psQuote(cmdline)}}; ` +
		`Add-Content -LiteralPath ${psQuote(logFile)} -Value ("wmi-launch rc=$($r.ReturnValue) pid=$($r.ProcessId)"); ` +
		`exit $r.ReturnValue`;
	return ['-NoProfile', '-NonInteractive', '-Command', ps];
}

// ── Connection classification ──────────────────────────────────────────────

/**
 * Classify a connect() error for port-liveness probes.
 * Fix: the old probe treated EVERY error as "port free", so firewall blocks
 * or permission errors were misread as success (TOCTOU on top).
 * @param {unknown} err
 * @returns {'free' | 'busy'} 'free' only when the OS actively refused/reset —
 * i.e. nothing is listening.
 */
function classifyConnectError(err) {
	const code = err && typeof err === 'object' ? err.code : undefined;
	return code === 'ECONNREFUSED' || code === 'ECONNRESET' ? 'free' : 'busy';
}

// ── Request trust fence ────────────────────────────────────────────────────

const PROXY_HEADERS = ['forwarded', 'x-forwarded-for', 'x-real-ip'];

/**
 * Same-origin loopback fence for the destructive POST routes.
 * Fixed behavior:
 *  - proxy-header rejection is now conditional on `trustProxyHeaders`, so a
 *    legitimate local reverse proxy no longer 403s every request forever;
 *  - `allowedOrigins` adds an explicit escape hatch alongside Origin===Host.
 * The loopback-socket requirement is unconditional and cannot be configured away.
 * @param {import('node:http').IncomingMessage} req
 * @param {{trustProxyHeaders?: boolean, allowedOrigins?: readonly string[]}} opts
 */
function isTrustedRequest(req, opts = {}) {
	const addr = req.socket?.remoteAddress;
	if (addr !== '127.0.0.1' && addr !== '::1' && addr !== '::ffff:127.0.0.1') return false;
	const proxySeen = PROXY_HEADERS.some((h) => req.headers[h] !== undefined);
	if (proxySeen && !opts.trustProxyHeaders) return false;
	const origin = req.headers.origin;
	const host = req.headers.host;
	if (typeof origin !== 'string' || typeof host !== 'string') return false;
	let u;
	try { u = new URL(origin); } catch { return false; }
	if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
	if (u.host === host) return true;
	return Array.isArray(opts.allowedOrigins) && opts.allowedOrigins.includes(u.origin);
}

// ── Restart-confirmation semantics ─────────────────────────────────────────

/**
 * Decide what a leftover restart marker means for the instance reading it.
 * Strictly separated verdicts (fix: the old reader conflated them and had no
 * orphan detection at all):
 *  - 'confirmed' — hard evidence THIS process is the relaunch target:
 *      marker.newPid === our pid, or the helper stamped `spawnedAt` within the
 *      confirmation window (covers the Windows hidden-wrapper pid mismatch);
 *  - 'orphan'    — a restart was requested from another instance, but there is
 *      NO evidence it ever produced a process AND the helper had a full
 *      confirmation window to stamp `spawnedAt` and did not (helper died with
 *      a job object, gave up, or the user started dsh manually). Surfaces as
 *      lastRestartFailure. The window-sized grace keeps this race-free: a
 *      healthy relaunch always stamps `spawnedAt` seconds after `requestedAt`,
 *      long before an apply could misread the gap.
 *  - null        — our own leftover marker, unrelated, unreadable, or ancient.
 * @param {unknown} marker parsed marker JSON
 * @param {{instanceId: string, pid: number, nowMs: number, windowMs: number}} o
 * @returns {'confirmed' | 'orphan' | null}
 */
function evaluateRestartMarker(marker, o) {
	if (marker === null || typeof marker !== 'object') return null;
	if (marker.from === o.instanceId) return null; // our own leftover
	if (marker.newPid === o.pid) return 'confirmed';
	const spawnedAt = Date.parse(typeof marker.spawnedAt === 'string' ? marker.spawnedAt : '');
	if (Number.isFinite(spawnedAt) && o.nowMs - spawnedAt >= 0 && o.nowMs - spawnedAt < o.windowMs) {
		return 'confirmed';
	}
	const requestedAt = Date.parse(typeof marker.requestedAt === 'string' ? marker.requestedAt : '');
	if (
		Number.isFinite(requestedAt)
		&& o.nowMs - requestedAt >= o.windowMs // helper had its chance — see doc
		&& o.nowMs - requestedAt < T.ORPHAN_LOOKBACK_MS
	) {
		return 'orphan';
	}
	return null;
}

// ── Config validation (dependency-free, so it is unit-testable) ────────────

const CONFIG_SPEC = {
	watchdogEnabled: { type: 'boolean', default: false },
	autoContinueEnabled: { type: 'boolean', default: true },
	trustProxyHeaders: { type: 'boolean', default: false },
	useWmiLaunch: { type: 'boolean', default: false },
	watchdogCooldownMs: { type: 'int', min: 5000, max: 3600000, default: 60000 },
	watchdogPollMs: { type: 'int', min: 100, max: 60000, default: 2000 },
	autoContinueTimeoutMs: { type: 'int', min: 5000, max: 600000, default: 120000 },
	confirmWindowMs: { type: 'int', min: 10000, max: 900000, default: T.CONFIRM_WINDOW_MS },
	exitDelayMs: { type: 'int', min: 500, max: 15000, default: T.EXIT_DELAY_MS },
	logRetentionDays: { type: 'int', min: 1, max: 365, default: T.LOG_RETENTION_DAYS },
	continuePrompt: { type: 'string', minLen: 1, default: 'The system has restarted. Please continue the work that was in progress.' },
	allowedOrigins: { type: 'origins', default: [] },
};

/**
 * Fill defaults and enforce bounds with LOUD errors (fix: the old schema let
 * watchdogPollMs=-1 create a busy-loop and cooldownMs=0 a crash-loop).
 * Throws `Error` naming the offending key — cordis surfaces it at load.
 * @param {Record<string, unknown>} input
 * @returns {Record<string, unknown>} normalized copy
 */
function validateConfig(input) {
	const src = input !== null && typeof input === 'object' ? input : {};
	const out = {};
	for (const [key, spec] of Object.entries(CONFIG_SPEC)) {
		const v = src[key];
		if (v === undefined) { out[key] = spec.default; continue; }
		if (spec.type === 'boolean') {
			if (typeof v !== 'boolean') throw new Error(`dsh-restart-tool config: ${key} must be a boolean`);
			out[key] = v;
		} else if (spec.type === 'int') {
			if (typeof v !== 'number' || !Number.isInteger(v) || v < spec.min || v > spec.max) {
				throw new Error(`dsh-restart-tool config: ${key} must be an integer between ${spec.min} and ${spec.max}`);
			}
			out[key] = v;
		} else if (spec.type === 'string') {
			if (typeof v !== 'string' || v.length < spec.minLen) {
				throw new Error(`dsh-restart-tool config: ${key} must be a non-empty string`);
			}
			out[key] = v;
		} else if (spec.type === 'stringArray') {
			if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || x.length === 0)) {
				throw new Error(`dsh-restart-tool config: ${key} must be an array of non-empty strings`);
			}
			out[key] = [...v];
		} else if (spec.type === 'origins') {
			// Accepts either an array of non-empty strings or one comma-separated
			// string ("https://a, https://b") — the string form stays expressible
			// across schemastery surfaces. Normalizes to a trimmed string array.
			let list;
			if (Array.isArray(v)) list = v;
			else if (typeof v === 'string') list = v.split(',');
			else list = null;
			if (list === null || list.some((x) => typeof x !== 'string')) {
				throw new Error(`dsh-restart-tool config: ${key} must be an array of strings or a comma-separated string`);
			}
			const cleaned = list.map((s) => s.trim()).filter((s) => s.length > 0);
			if (cleaned.some((s) => s.length === 0)) {
				throw new Error(`dsh-restart-tool config: ${key} entries must be non-empty`);
			}
			out[key] = cleaned;
		}
	}
	return out;
}

// ── Best-effort JSON state files ───────────────────────────────────────────

function writeJsonBestEffort(path, value) {
	try { writeFileSync(path, JSON.stringify(value, null, 2), 'utf8'); return true; } catch { return false; }
}

function readJsonBestEffort(path) {
	try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return undefined; }
}

function unlinkBestEffort(path) {
	try { unlinkSync(path); return true; } catch { return false; }
}

/**
 * Record a terminal restart-pipeline failure where the NEXT instance (or a
 * human, or /dsh-restart/status) will find it. Fix: previously every helper
 * failure path just logged and returned, leaving the service down silently.
 */
function writeLastFailure(path, kind, detail) {
	return writeJsonBestEffort(path, { kind, detail: detail ?? null, at: new Date().toISOString(), pid: process.pid });
}

function readLastFailure(path) {
	const v = readJsonBestEffort(path);
	return v !== undefined && typeof v === 'object' ? v : null;
}

// ── Log hygiene ────────────────────────────────────────────────────────────

/**
 * Delete %TEMP%/dsh-restart-tool-*.{out,err}.log files older than the
 * retention window. Fix: logs used to accumulate forever, two per restart.
 * @param {string} tempDir
 * @param {number} retentionDays
 * @param {number} [nowMs]
 * @returns {number} files removed
 */
function pruneOldLogs(tempDir, retentionDays, nowMs = Date.now()) {
	let removed = 0;
	let entries;
	try { entries = readdirSync(tempDir); } catch { return 0; }
	for (const name of entries) {
		if (!name.startsWith('dsh-restart-tool-') || !name.endsWith('.log')) continue;
		try {
			const full = join(tempDir, name);
			const age = nowMs - statSync(full).mtimeMs;
			if (age > retentionDays * 24 * 60 * 60 * 1000) {
				unlinkSync(full);
				removed += 1;
			}
		} catch { /* raced or locked — keep */ }
	}
	return removed;
}

/** Timestamped log file stem, unique per attempt (pid suffix prevents collisions). */
function logStem(now = new Date()) {
	const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
	return `dsh-restart-tool-${stamp}-${process.pid}`;
}

module.exports = {
	T,
	dshHome,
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
	stripPortFlags,
	pickPort,
	psQuote,
	winWrapperSpawnArgs,
	wmiCommandLine,
	wmiSpawnArgs,
	classifyConnectError,
	isTrustedRequest,
	evaluateRestartMarker,
	validateConfig,
	writeJsonBestEffort,
	readJsonBestEffort,
	unlinkBestEffort,
	writeLastFailure,
	readLastFailure,
	pruneOldLogs,
	logStem,
};
