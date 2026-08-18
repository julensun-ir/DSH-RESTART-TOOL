// When the restart helper relaunches a test entry (`node <entry> --port <p>`),
// the relaunched process must impersonate the "new host": serve HTTP 200 on
// the port long enough for the helper's verification loop, then exit.
//
// Import this module in every test entry and `await maybeActAsChildHost()`
// before anything else: it returns immediately in the normal test process and
// blocks forever (serving HTTP) in the relaunched child.
export async function maybeActAsChildHost() {
	if (process.env.DSH_RESTART_TOOL_TEST_CHILD !== "1") return;
	const pidx = process.argv.indexOf("--port");
	const port = pidx !== -1 ? Number(process.argv[pidx + 1]) : NaN;
	if (!(Number.isInteger(port) && port > 0)) process.exit(0);
	const { createServer } = await import("node:http");
	const srv = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/plain" });
		res.end("test-fake-host");
	});
	srv.listen(port, "127.0.0.1");
	setTimeout(() => process.exit(0), 8000);
	await new Promise(() => {}); // keep serving until the timer fires
}
