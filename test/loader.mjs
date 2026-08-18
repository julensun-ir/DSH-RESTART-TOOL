// ESM resolve hook: redirect the three dsh peer imports to the local stubs so
// lib/index.js can be loaded inside the test process without the real packages.
// Registered by run-all.mjs via `register()` before any test module is imported.
const STUBS = {
	"@deepseek-ai/dsh-tools": "./stubs/dsh-tools.mjs",
	"@deepseek-ai/dsh-llm": "./stubs/dsh-llm.mjs",
	"@deepseek-ai/schemastery": "./stubs/schemastery.mjs",
};

export async function resolve(specifier, context, nextResolve) {
	const target = STUBS[specifier];
	if (target !== undefined) {
		return { url: new URL(target, import.meta.url).href, shortCircuit: true };
	}
	return nextResolve(specifier, context);
}
