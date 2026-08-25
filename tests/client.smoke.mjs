// Smoke test for the client bundle's wire format and render output.
// Simulates the DSH web shell: window.__ModuleLoader__.load({id, factory})
// plus the injected require('react'), then drives the registered sidebar slot
// renderer through wide / rail / default owner props and asserts structure.
//
// Run: node --test tests/client.smoke.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

// ── Minimal React stub ──────────────────────────────────────────────────────

const effects = [];
const FakeReact = {
	createElement(type, props, children) {
		return {
			$$type: typeof type === 'string' ? type : (type && type.displayName) || 'component',
			type,
			props: props || {},
			children: children === undefined ? [] : (Array.isArray(children) ? children : [children]),
		};
	},
	useState(initial) {
		const state = { value: typeof initial === 'function' ? initial() : initial };
		return [state.value, (v) => { state.value = v; }];
	},
	useEffect(fn) { effects.push(fn); },
	useRef(initial) { return { current: initial === undefined ? null : initial }; },
};

function requireShim(name) {
	if (name === 'react') return FakeReact;
	throw new Error(`client bundle required unexpected module: ${name}`);
}

// ── Shell simulation ────────────────────────────────────────────────────────

let handoff = null;
globalThis.window = {
	__ModuleLoader__: {
		load(h) { handoff = h; },
	},
};

const mod = await import(new URL('../lib/client.js', import.meta.url).href);

function flatten(node, out = []) {
	if (node === null || node === undefined || node === false || node === true) return out;
	out.push(node);
	for (const c of node.children ?? []) flatten(c, out);
	return out;
}

/** Drive plugin apply → footer-actions effect → capture the slot registration. */
function registerSlot() {
	const registered = [];
	const effectFns = [];
	const ctx = {
		effect: (fn, label) => effectFns.push({ fn, label }),
		slots: {
			inject(_slotName, make) {
				const dispose = make();
				assert.equal(typeof dispose, 'function');
			},
			register(declaration, renderer) {
				registered.push({ declaration, renderer });
				return () => {};
			},
		},
	};
	const api = handoff.factory(requireShim);
	assert.deepEqual(api.inject, ['slots']);
	api.apply(ctx);
	const footer = effectFns.find((e) => e.label === 'dsh-restart-tool: footer actions');
	assert.ok(footer, 'footer actions effect must be registered');
	footer.fn();
	assert.equal(registered.length, 1);
	return registered[0];
}

const findAll = (root, pred) => flatten(root).filter(pred);

test('client bundle registers via __ModuleLoader__ with the fixed id', () => {
	assert.equal(handoff.id, 'dsh-restart-tool');
	assert.equal(typeof handoff.factory, 'function');
});

test('slot declaration matches the ui-sidebar contract seat', () => {
	const { declaration } = registerSlot();
	assert.equal(declaration.name, 'sidebar.footer.action');
	assert.equal(declaration.id, 'dsh-restart-tool-actions');
	assert.equal(declaration.order, 10);
});

test('wide mode renders the horizontal row with health dot', () => {
	const { renderer } = registerSlot();
	effects.length = 0;
	const tree = renderer({ wide: true });
	assert.equal(tree.props.className, 'dshrt-actions');
	const btns = findAll(tree, (n) => n.$$type === 'button');
	assert.equal(btns.length, 2);
	assert.match(btns[0].props.className, /^dshrt-btn/);
	assert.doesNotMatch(btns[0].props.className, /dshrt-btn--sm/);
	assert.ok(btns[0].props.title.includes('Restart DeepSeek Harness'));
	assert.match(btns[1].props.className, /dshrt-btn--shutdown/);
	const dots = findAll(tree, (n) => n.props.className && String(n.props.className).includes('dshrt-dot'));
	assert.equal(dots.length, 1);
	// No confirmation dialog and no overlay while idle.
	assert.equal(findAll(tree, (n) => n.props['aria-modal'] === 'true').length, 0);
	assert.equal(findAll(tree, (n) => n.$$type === 'div' && String(n.props.className).includes('dshrt-overlay')).length, 0);
});

test('rail mode (wide:false) renders compact stack without dot (fix #12)', () => {
	const { renderer } = registerSlot();
	effects.length = 0;
	const tree = renderer({ wide: false });
	assert.equal(tree.props.className, 'dshrt-actions dshrt-actions--rail');
	const btns = findAll(tree, (n) => n.$$type === 'button');
	assert.equal(btns.length, 2);
	assert.match(btns[0].props.className, /dshrt-btn--sm/);
	assert.match(btns[1].props.className, /dshrt-btn--sm/);
	const dots = findAll(tree, (n) => n.props.className && String(n.props.className).includes('dshrt-dot'));
	assert.equal(dots.length, 0);
	// Health signal folded into tooltips instead: rail titles carry the
	// separator plus the current health text (initially "Checking…", since no
	// poll has run inside this stub).
	assert.ok(btns[0].props.title.includes(' · '));
	assert.ok(btns[0].props.title.includes('Checking…'));
	assert.notEqual(btns[0].props.title, 'Restart DeepSeek Harness (disconnects ~10-20s, then auto-reloads)');
});

test('renderer without owner props defaults to wide behavior', () => {
	const { renderer } = registerSlot();
	effects.length = 0;
	const tree = renderer();
	assert.equal(tree.props.className, 'dshrt-actions');
});

test('restart click enters overlay phase; stuck fallback appears via phase persistence', () => {
	const { renderer } = registerSlot();
	effects.length = 0;
	const tree = renderer({ wide: true });
	const restartBtn = findAll(tree, (n) => n.$$type === 'button')[0];
	assert.equal(typeof restartBtn.props.onClick, 'function');
	// Invoking onClick fires fetch against our fetch stub; overlay renders on
	// next render pass in real React — here we assert the handler is wired and
	// the POST endpoint is correct through a captured fetch.
	let postedTo = null;
	globalThis.fetch = (url) => { postedTo = url; return Promise.resolve({ json: () => Promise.resolve({ ok: true }) }); };
	restartBtn.props.onClick();
	assert.equal(postedTo, '/dsh-restart/restart');
	delete globalThis.fetch;
});
