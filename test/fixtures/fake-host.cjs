// Fake DSH host used by the helper/watchdog integration tests: serves HTTP 200
// on 127.0.0.1:<port> (like a healthy dsh web host would), then self-terminates
// after <lifeMs> milliseconds (default 20000) so no orphan processes remain.
"use strict";

const http = require("node:http");

const port = Number(process.argv[2]);
const lifeMs = Number(process.argv[3] || 20000);

const srv = http.createServer((req, res) => {
	res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
	res.end("fake-host-ok");
});

srv.listen(port, "127.0.0.1", () => {
	try {
		process.stdout.write(`fake-host listening ${port}\n`);
	} catch {
		/* ignore */
	}
});

setTimeout(() => {
	srv.close(() => process.exit(0));
}, lifeMs);
