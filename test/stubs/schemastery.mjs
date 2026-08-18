// Minimal stand-in for `@deepseek-ai/schemastery` used by the test harness.
// Enough surface for lib/index.js to load and to inspect the exported Config
// shape (the real library would validate config inside the dsh runtime).
const primitive = () => ({ default: () => primitive(), optional: () => primitive() });

const z = {
	object: (shape) => shape,
	boolean: primitive,
	number: primitive,
	string: primitive,
};

export default z;
