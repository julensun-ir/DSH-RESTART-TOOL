// Unit tests for dsh-restart-tool (FIXED) — pure core surface.
// Run: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	T,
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
	markerPath,
	restartFlagPath,
	stopFlagPath,
	resumeFilePath,
	retireFlagPath,
	lastFailurePath,
	writeLastFailure,
	readLastFailure,
	unlinkBestEffort,
	pruneOldLogs,
} from '../lib/core.cjs';

// ── Port parsing ────────────────────────────────────────────────────────────

test('parsePortArg understands space-separated form', () => {
	assert.equal(parsePortArg(['node', 'bin.js', '--port', '3080']), 3080);
});

test('parsePortArg understands equals form (fix #9)', () => {
	assert.equal(parsePortArg(['--port=9443']), 9443);
});

test('parsePortArg rejects malformed values', () => {
	assert.equal(parsePortArg(['--port']), null);
	assert.equal(parsePortArg(['--port', 'abc']), null);
	assert.equal(parsePortArg(['--port', '0']), null);
	assert.equal(parsePortArg(['--port', '99999']), null);
});

test('parsePortArg returns null without the flag', () => {
	assert.equal(parsePortArg(['node', 'bin.js', '--profile', 'web']), null);
	assert.equal(parsePortArg([]), null);
});

test('stripPortFlags removes both forms and their value', () => {
	assert.deepEqual(stripPortFlags(['a', '--port', '3080', 'b']), ['a', 'b']);
	assert.deepEqual(stripPortFlags(['a', '--port=3080', 'b']), ['a', 'b']);
});

test('stripPortFlags keeps lookalike flags intact', () => {
	assert.deepEqual(stripPortFlags(['--portrait', 'x']), ['--portrait', 'x']);
});

// ── Port resolution priority ────────────────────────────────────────────────

test('pickPort: explicit tool argument wins (fix #9)', () => {
	assert.equal(pickPort({ explicit: 5000, bound: 3080, argv: ['--port', '4000'] }), 5000);
});

test('pickPort: bound webServer port beats stale argv (fix #9)', () => {
	assert.equal(pickPort({ bound: 3081, argv: ['--port', '3080'] }), 3081);
});

test('pickPort: falls back to argv, then default', () => {
	assert.equal(pickPort({ argv: ['--port=', ], fallback: 3000 }), 3000); // malformed → default
	assert.equal(pickPort({ argv: ['--port=4443'], fallback: 3000 }), 4443);
	assert.equal(pickPort({}), 3080);
});

// ── Windows quoting ─────────────────────────────────────────────────────────

test('psQuote wraps and doubles inner single quotes', () => {
	assert.equal(psQuote('C:\\Program Files\\node.exe'), `'C:\\Program Files\\node.exe'`);
	assert.equal(psQuote("it's here"), `'it''s here'`);
});

test('winWrapperSpawnArgs produces one -Command string with quoted args', () => {
	const args = winWrapperSpawnArgs('C:\\n\\node.exe', ['bin.js', '--port', '3080']);
	assert.equal(args[0], '-NoProfile');
	assert.equal(args[1], '-WindowStyle');
	assert.equal(args[2], 'Hidden');
	assert.equal(args[3], '-Command');
	assert.match(args[4], /^& 'C:\\n\\node\.exe' 'bin\.js' '--port' '3080'$/);
});

test('wmiCommandLine quotes three components (paths only)', () => {
	const line = wmiCommandLine('C:\\Program Files\\node.exe', 'C:\\p\\restart-helper.cjs', 'C:\\h\\spec.json');
	assert.equal(line, '"C:\\Program Files\\node.exe" "C:\\p\\restart-helper.cjs" --spec-file "C:\\h\\spec.json"');
});

test('wmiSpawnArgs embeds CIM invocation and result logging', () => {
	const args = wmiSpawnArgs('"n" "h"', 'C:\\log.out');
	assert.equal(args[0], '-NoProfile');
	assert.equal(args[1], '-NonInteractive');
	assert.equal(args[2], '-Command');
	assert.match(args[3], /Invoke-CimMethod -ClassName Win32_Process -MethodName Create/);
	assert.match(args[3], /Add-Content -LiteralPath 'C:\\log\.out'/);
	assert.match(args[3], /exit \$r\.ReturnValue/);
});

// ── Connect-error classification (fix: everything-used-to-be-"free") ────────

test('classifyConnectError treats refusal/reset as free only', () => {
	assert.equal(classifyConnectError({ code: 'ECONNREFUSED' }), 'free');
	assert.equal(classifyConnectError({ code: 'ECONNRESET' }), 'free');
	assert.equal(classifyConnectError({ code: 'EACCES' }), 'busy');
	assert.equal(classifyConnectError(undefined), 'busy');
	assert.equal(classifyConnectError(null), 'busy');
});

// ── Trust fence ─────────────────────────────────────────────────────────────

const req = (over = {}) => ({
	socket: { remoteAddress: '127.0.0.1' },
	headers: { origin: 'http://127.0.0.1:3080', host: '127.0.0.1:3080', ...over },
});

test('isTrustedRequest accepts same-origin loopback', () => {
	assert.equal(isTrustedRequest(req(), {}), true);
});

test('isTrustedRequest rejects non-loopback sockets unconditionally', () => {
	assert.equal(isTrustedRequest({ socket: { remoteAddress: '10.0.0.8' }, headers: req().headers }, {}), false);
});

test('isTrustedRequest rejects missing origin (curl-style POST)', () => {
	assert.equal(isTrustedRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:3080' } }, {}), false);
});

test('isTrustedRequest rejects cross-origin posts', () => {
	assert.equal(isTrustedRequest(req({ origin: 'https://evil.example' }), {}), false);
});

test('isTrustedRequest rejects proxy headers unless opted in (fix #11)', () => {
	const r = req({ 'x-forwarded-for': '203.0.113.9' });
	assert.equal(isTrustedRequest(r, {}), false);
	assert.equal(isTrustedRequest(r, { trustProxyHeaders: true }), true);
});

test('isTrustedRequest honors allowedOrigins escape hatch', () => {
	const r = req({ origin: 'https://ops.internal' });
	assert.equal(isTrustedRequest(r, {}), false);
	assert.equal(isTrustedRequest(r, { allowedOrigins: ['https://ops.internal'] }), true);
});

test('isTrustedRequest rejects non-http(s) origins and garbage URLs', () => {
	assert.equal(isTrustedRequest(req({ origin: 'ftp://127.0.0.1:3080' }), {}), false);
	assert.equal(isTrustedRequest(req({ origin: '::not a url::' }), {}), false);
});

// ── Marker verdicts (strict confirm vs orphan, race-safe grace window) ──────

const NOW = Date.parse('2026-01-01T12:00:00Z');
const WINDOW = T.CONFIRM_WINDOW_MS;
const iso = (ms) => new Date(ms).toISOString();

test('evaluateRestartMarker: own leftover is ignored', () => {
	assert.equal(evaluateRestartMarker({ from: 'self-1' }, { instanceId: 'self-1', pid: 2, nowMs: NOW, windowMs: WINDOW }), null);
});

test('evaluateRestartMarker: newPid match confirms directly', () => {
	assert.equal(
		evaluateRestartMarker({ from: 'old', newPid: 7 }, { instanceId: 'new', pid: 7, nowMs: NOW, windowMs: WINDOW }),
		'confirmed',
	);
});

test('evaluateRestartMarker: fresh spawnedAt confirms despite wrapper pid mismatch', () => {
	const m = { from: 'old', newPid: 999, spawnedAt: iso(NOW - 5000) };
	assert.equal(evaluateRestartMarker(m, { instanceId: 'new', pid: 7, nowMs: NOW, windowMs: WINDOW }), 'confirmed');
});

test('evaluateRestartMarker: requested-but-unstamped stays neutral inside the grace window (no false orphan)', () => {
	const m = { from: 'old', requestedAt: iso(NOW - WINDOW / 2) };
	assert.equal(evaluateRestartMarker(m, { instanceId: 'new', pid: 7, nowMs: NOW, windowMs: WINDOW }), null);
});

test('evaluateRestartMarker: unstamped request past the grace window is an orphan', () => {
	const m = { from: 'old', oldPid: 42, requestedAt: iso(NOW - WINDOW * 2) };
	assert.equal(evaluateRestartMarker(m, { instanceId: 'new', pid: 7, nowMs: NOW, windowMs: WINDOW }), 'orphan');
});

test('evaluateRestartMarker: ancient markers are ignored entirely', () => {
	const m = { from: 'old', requestedAt: iso(NOW - T.ORPHAN_LOOKBACK_MS - 1000) };
	assert.equal(evaluateRestartMarker(m, { instanceId: 'new', pid: 7, nowMs: NOW, windowMs: WINDOW }), null);
});

test('evaluateRestartMarker: garbage input never throws', () => {
	assert.equal(evaluateRestartMarker(null, { instanceId: 'x', pid: 1, nowMs: NOW, windowMs: WINDOW }), null);
	assert.equal(evaluateRestartMarker({}, { instanceId: 'x', pid: 1, nowMs: NOW, windowMs: WINDOW }), null);
});

// ── Config bounds ───────────────────────────────────────────────────────────

test('validateConfig fills documented defaults', () => {
	const cfg = validateConfig({});
	assert.equal(cfg.watchdogEnabled, false);
	assert.equal(cfg.watchdogPollMs, 2000);
	assert.equal(cfg.exitDelayMs, T.EXIT_DELAY_MS);
	assert.deepEqual(cfg.allowedOrigins, []);
});

test('validateConfig rejects out-of-bounds integers loudly (fix #18)', () => {
	assert.throws(() => validateConfig({ watchdogPollMs: -1 }), /watchdogPollMs/);
	assert.throws(() => validateConfig({ watchdogCooldownMs: 0 }), /watchdogCooldownMs/);
	assert.throws(() => validateConfig({ exitDelayMs: 20000 }), /exitDelayMs/);
	assert.throws(() => validateConfig({ autoContinueTimeoutMs: 5 }), /autoContinueTimeoutMs/);
});

test('validateConfig rejects wrong types', () => {
	assert.throws(() => validateConfig({ watchdogEnabled: 'yes' }), /watchdogEnabled/);
	assert.throws(() => validateConfig({ continuePrompt: '' }), /continuePrompt/);
	assert.throws(() => validateConfig({ allowedOrigins: ['ok', 5] }), /allowedOrigins/);
});

test('validateConfig preserves valid overrides', () => {
	const cfg = validateConfig({ watchdogEnabled: true, watchdogPollMs: 500 });
	assert.equal(cfg.watchdogEnabled, true);
	assert.equal(cfg.watchdogPollMs, 500);
	assert.equal(cfg.watchdogCooldownMs, 60000); // untouched default
});

// ── Port-scoped state files (fix #3) ────────────────────────────────────────

test('every state file is namespaced by port', () => {
	for (const p of [markerPath, restartFlagPath, stopFlagPath, resumeFilePath, retireFlagPath, lastFailurePath]) {
		assert.notEqual(p(3080), p(3081), p.name);
	}
	assert.match(stopFlagPath(3080), /dsh-stopped-3080\.flag$/);
	assert.match(retireFlagPath(3081), /dsh-watchdog-retire-3081\.flag$/);
});

// ── Failure records + log pruning (fixes #6/#19) ────────────────────────────

test('last-failure record round-trips and clears', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dshrt-test-'));
	try {
		const file = join(dir, 'failure.json');
		assert.equal(readLastFailure(file), null);
		writeLastFailure(file, 'http-verify-timeout', 'detail text');
		const f = readLastFailure(file);
		assert.equal(f.kind, 'http-verify-timeout');
		assert.equal(f.detail, 'detail text');
		assert.ok(unlinkBestEffort(file));
		assert.equal(readLastFailure(file), null);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('pruneOldLogs removes only aged matching files', () => {
	const dir = mkdtempSync(join(tmpdir(), 'dshrt-test-'));
	try {
		const oldLog = join(dir, 'dsh-restart-tool-2020-01-01-00-00-00-1.out.log');
		const newLog = join(dir, 'dsh-restart-tool-today.err.log');
		const other = join(dir, 'unrelated.log');
		for (const f of [oldLog, newLog, other]) writeFileSync(f, 'x');
		const oldTime = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
		utimesSync(oldLog, oldTime, oldTime);
		const removed = pruneOldLogs(dir, 14);
		assert.equal(removed, 1);
		assert.throws(() => statSync(oldLog));
		assert.doesNotThrow(() => statSync(newLog));
		assert.doesNotThrow(() => statSync(other));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
