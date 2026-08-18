/**
 * dsh-restart-tool — client half.
 *
 * Hand-written bundle in the wire format the DSH web shell expects: a CJS
 * factory handed to window.__ModuleLoader__.load({ id, factory }), with
 * platform modules (react) resolved through the injected require.
 *
 * Registers a compact sidebar footer power control (icon-only, to avoid
 * squeezing neighbouring footer items such as the usage-stats row):
 *  - restart icon button — POST /dsh-restart/restart, then a full-screen
 *    overlay and auto-reload once /dsh-restart/status reports a NEW
 *    instanceId (the new host is up).
 *  - power icon button — POST /dsh-restart/shutdown (graceful exit, no
 *    relaunch).
 *  - a status dot polling /dsh-restart/status every 3s (green = online,
 *    red = offline/restarting, grey = unknown).
 */
window.__ModuleLoader__.load({
  id: 'dsh-restart-tool',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    var React = require('react');
    var inject = ['slots'];

    function apply(ctx) {
      try { console.info('[dsh-restart-tool] client apply start'); } catch (e) {}
      // ── stylesheet (package-owned, cleaned up on teardown) ──
      ctx.effect(() => {
        try {
          if (typeof document === 'undefined') return () => {};
          var existing = document.querySelector('style[data-dsh-restart-tool-css]');
          if (existing !== null) return () => {};
          var tag = document.createElement('style');
          tag.dataset.dshRestartToolCss = '1';
          tag.textContent = [
            '.dshrt-actions{display:flex;align-items:center;gap:2px;width:100%;padding:0 8px 0 6px}',
            '.dshrt-btn{flex:none;align-items:center;justify-content:center;width:32px;height:32px;color:var(--dsw-alias-label-primary);cursor:pointer;background:transparent;border:none;border-radius:8px;display:inline-flex;position:relative}',
            '.dshrt-btn:hover{background:var(--dsw-alias-bg-layer-2)}',
            '.dshrt-btn--shutdown:hover{color:var(--dsw-alias-state-error-primary)}',
            '.dshrt-dot{flex:none;width:8px;height:8px;border-radius:50%;display:inline-block;background:var(--dsw-alias-label-tertiary);margin-left:auto}',
            '.dshrt-dot--ok{background:#22c55e;box-shadow:0 0 4px rgba(34,197,94,.6)}',
            '.dshrt-dot--down{background:#ef4444;box-shadow:0 0 4px rgba(239,68,68,.6)}',
            '.dshrt-overlay{position:fixed;inset:0;z-index:9999;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;background:rgba(0,0,0,.55);backdrop-filter:blur(3px);color:#fff;font-family:inherit}',
            '.dshrt-overlay__title{font-size:18px;font-weight:600}',
            '.dshrt-overlay__sub{font-size:13px;opacity:.85}',
            '.dshrt-overlay__spinner{width:36px;height:36px;border-radius:50%;border:3px solid rgba(255,255,255,.25);border-top-color:#fff;animation:dshrt-spin .9s linear infinite}',
            '@keyframes dshrt-spin{to{transform:rotate(360deg)}}'
          ].join('\n');
          document.head.appendChild(tag);
          return () => { tag.remove(); };
        } catch (e) {
          try { console.warn('[dsh-restart-tool] stylesheet effect failed:', e); } catch (e2) {}
          return () => {};
        }
      }, 'dsh-restart-tool: stylesheet');

      // ── sidebar footer power control (icon-only) ──
      ctx.effect(() => {
        try {
          var disposeSlot = ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
            name: 'sidebar.footer.action',
            id: 'dsh-restart-tool-actions',
            order: 10,
            label: () => 'Restart / Shutdown'
          }, () => {
          var healthState = React.useState('checking');
          var health = healthState[0];
          var setHealth = healthState[1];
          var phaseState = React.useState('idle');
          var phase = phaseState[0];
          var setPhase = phaseState[1];
          var messageState = React.useState('');
          var message = messageState[0];
          var setMessage = messageState[1];
          var initialIdRef = React.useRef(null);

          React.useEffect(function () {
            // Auto-reload once the host changes: after a restart the new host
            // reports a different instanceId on /dsh-restart/status, and we
            // reload into it (same URL, so a conversation page stays put).
            // Also re-check whenever the tab regains focus, in case the poll
            // was throttled in a background tab.
            var reloading = false;
            var check = function () {
              if (reloading) return;
              fetch('/dsh-restart/status', { method: 'GET', cache: 'no-store' })
                .then(function (res) { return res.json(); })
                .then(function (data) {
                  setHealth('ok');
                  if (initialIdRef.current === null) {
                    initialIdRef.current = data.instanceId;
                  } else if (typeof data.instanceId === 'string' && data.instanceId !== initialIdRef.current) {
                    reloading = true;
                    window.location.reload();
                  }
                })
                .catch(function () { setHealth('down'); });
            };
            check();
            var timer = setInterval(check, 2000);
            var onFocus = function () { check(); };
            window.addEventListener('focus', onFocus);
            return function () {
              clearInterval(timer);
              window.removeEventListener('focus', onFocus);
            };
          }, []);

          var restart = function () {
            if (phase === 'restarting' || phase === 'shutdown') return;
            setPhase('restarting');
            fetch('/dsh-restart/restart', { method: 'POST' })
              .then(function (res) { return res.json().catch(function () { return null; }); })
              .then(function () {})
              .catch(function () {});
          };

          var shutdown = function () {
            if (phase === 'restarting' || phase === 'shutdown') return;
            setPhase('shutdown');
            setMessage('Shutting down DSH…');
            fetch('/dsh-restart/shutdown', { method: 'POST' })
              .then(function (res) { return res.json().catch(function () { return null; }); })
              .then(function (data) {
                if (data && data.ok === false) { setPhase('error'); setMessage(String(data.error || 'Shutdown failed')); }
              })
              .catch(function () {});
          };

          var dotCls = 'dshrt-dot'
            + (health === 'ok' ? ' dshrt-dot--ok'
              : health === 'down' ? ' dshrt-dot--down'
              : '');
          var dotTitle = health === 'ok' ? 'DSH online'
            : health === 'down' ? 'DSH offline/restarting'
            : 'Checking…';

          return React.createElement('div', { className: 'dshrt-actions' }, [
            React.createElement('button', {
              type: 'button',
              key: 'restart',
              className: 'dshrt-btn',
              onClick: restart,
              title: 'Restart DeepSeek Harness (disconnects ~10-20s, then auto-reloads)',
              'aria-label': 'Restart DSH',
              disabled: phase === 'restarting' || phase === 'shutdown'
            }, React.createElement('svg', {
              width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none',
              stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round'
            }, [
              React.createElement('path', { key: 'r1', d: 'M23 4v6h-6' }),
              React.createElement('path', { key: 'r2', d: 'M20.49 15a9 9 0 1 1-2.12-9.36L23 10' })
            ])),
            React.createElement('button', {
              type: 'button',
              key: 'shutdown',
              className: 'dshrt-btn dshrt-btn--shutdown',
              onClick: shutdown,
              title: 'Shut down DeepSeek Harness (no auto-relaunch)',
              'aria-label': 'Shut down DSH',
              disabled: phase === 'restarting' || phase === 'shutdown'
            }, React.createElement('svg', {
              width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none',
              stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round'
            }, [
              React.createElement('path', { key: 's1', d: 'M12 2v10' }),
              React.createElement('path', { key: 's2', d: 'M18.36 6.64a9 9 0 1 1-12.72 0' })
            ])),
            React.createElement('span', {
              key: 'dot',
              className: dotCls,
              title: dotTitle,
              'aria-label': dotTitle
            }),
            phase === 'restarting' && React.createElement('div', {
              key: 'overlay',
              className: 'dshrt-overlay'
            }, [
              React.createElement('div', { key: 'sp', className: 'dshrt-overlay__spinner' }),
              React.createElement('div', { key: 't', className: 'dshrt-overlay__title' }, 'Restarting DeepSeek Harness…'),
              React.createElement('div', { key: 's', className: 'dshrt-overlay__sub' }, 'The page will reload automatically once the new instance is up')
            ])
          ]);
        }));
          try { console.info('[dsh-restart-tool] slot registered'); } catch (e) {}
          return function () { if (typeof disposeSlot === 'function') disposeSlot(); };
        } catch (e) {
          try { console.warn('[dsh-restart-tool] footer actions effect failed:', e); } catch (e2) {}
          return function () {};
        }
      }, 'dsh-restart-tool: footer actions');
    }

    module.exports = { apply: apply, inject: inject };
    return module.exports;
  }
});
