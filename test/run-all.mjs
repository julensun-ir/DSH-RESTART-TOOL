// Test entry — run with `npm test` (i.e. `node test/run-all.mjs`).
//
// Note: the node:test CLI runner (`node --test`) spawns one subprocess per test
// file over pipes, which the DSH agent sandbox blocks with EPERM. Importing
// every test file from this single entry keeps node:test fully in-process.
//
// Optional filter: `node test/run-all.mjs <substring>` runs only tests whose
// name contains <substring> (node:test `only`-style pre-filter via env).
import { maybeActAsChildHost } from "./fake-host-entry.mjs";

// If the restart helper relaunched us (`node test/run-all.mjs --port <p>`),
// impersonate the new host (serve HTTP 200) and block; never re-run the suite.
await maybeActAsChildHost();

const filter = process.argv[2];
if (filter) process.env.DSHRT_TEST_FILTER = filter;

import { register } from "node:module";
register(new URL("./loader.mjs", import.meta.url));

await import("./index.test.mjs");
await import("./helper.test.mjs");
await import("./watchdog.test.mjs");
