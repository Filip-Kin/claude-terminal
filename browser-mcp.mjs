// The browser tools of every chat in one process (browser.ts starts it). One Playwright MCP server per chat
// costs about 90 MB each, and most chats never open a browser. It runs under node: Playwright cannot connect
// to a running browser from Bun. Each chat has its path, /<token>, and through it its own filtered connection.
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

const { createConnection } = createRequire(import.meta.url)("@playwright/mcp");
const [cdpBase, port] = process.argv.slice(2);
const sessions = new Map(); // token -> { id, transport, server }

async function open(token) {
  const old = sessions.get(token);
  const server = await createConnection({
    browser: { cdpEndpoint: cdpBase + token }, outputDir: `/tmp/ct-browser/${token}`, filePaths: "absolute",
    allowUnrestrictedFileAccess: true, // the chat's own shell reads the same files
  });
  const s = { transport: null, server };
  s.transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
  await server.connect(s.transport);
  sessions.set(token, s);
  if (old) void old.server.close().catch(() => {}); // the chat's process was started again
  return s;
}
createServer(async (req, res) => {
  const token = (req.url || "").slice(1);
  try {
    if (!/^[0-9a-f-]{36}$/.test(token)) { res.writeHead(404).end(); return; }
    let s = sessions.get(token);
    const id = req.headers["mcp-session-id"];
    if (!id && req.method === "POST") s = await open(token);
    else if (!s || (id && s.transport.sessionId !== id)) { res.writeHead(404, { "content-type": "application/json" }).end('{"jsonrpc":"2.0","error":{"code":-32001,"message":"Session not found"},"id":null}'); return; }
    await s.transport.handleRequest(req, res);
  } catch (e) {
    console.error("[browser-mcp]", e);
    if (!res.headersSent) res.writeHead(500).end();
  }
}).listen(Number(port), "127.0.0.1", function () { console.log(`listening ${this.address().port}`); });
process.stdin.on("end", () => process.exit(0)).resume(); // the app ended
