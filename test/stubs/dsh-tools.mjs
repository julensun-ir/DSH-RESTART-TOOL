// Minimal stand-in for `@deepseek-ai/dsh-tools` used by the test harness.
// The real package lives inside the dsh runtime (peer dependency) and is not
// installed in this repository; `defineTool` here just returns the definition
// object so lib/index.js can load and register tools under test.
export function defineTool(definition) {
	return definition;
}
