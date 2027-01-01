// What the sidecar compresses (compress.ts), over real sockets: the map poll, and what must stay as it is.
import { test, expect, afterAll } from "bun:test";
import { mkdirSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";

const tmp = tmpTracker();
afterAll(tmp.clean);

// A child: the app's modules read HOME when loaded.
const SCRIPT = `
  const { appRoutes } = await import("./app-server");
  const { packed, compressed } = await import("./compress");
  const h = process.env.HOME;
  const ctx = { allowed: () => true, cors: () => ({ Vary: "Origin" }), publicDir: h + "/public", claudeDir: h + "/.claude", defaultCwd: h, historyHide: [], hideProjectDirs: [], downloadRoots: [h], models: [], moreModels: [], favoritesFile: h + "/f.json", titlesFile: h + "/t.json", readsFile: h + "/r.json", autoTitlesFile: h + "/a.json", searchDb: h + "/s.db", mcpFile: h + "/m.json", configPath: h + "/c.json", ownerUsage: () => null, activeUsers: () => null,
    hosts: { machines: Array.from({ length: 40 }, (_, i) => ({ id: "machine-" + i, label: "Machine " + i })) } };
  const text = "x".repeat(5000);
  let release = () => {};
  const other = (path) => {
    if (path === "/sse") return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("data: one\\n\\n")); release = () => c.close(); } }), { headers: { "Content-Type": "text/event-stream" } });
    if (path === "/file") return new Response(text, { headers: { "Content-Type": "application/json", "Content-Disposition": "attachment" } });
    if (path === "/small") return Response.json({ ok: true });
    return new Response(text, { headers: { "Content-Type": path === "/png" ? "image/png" : "text/css" } });
  };
  const server = Bun.serve({ port: 0, websocket: { open(ws) { ws.send("up"); }, message() {} }, fetch: packed(async (req, srv) => { const path = new URL(req.url).pathname; if (path === "/ws") { srv.upgrade(req); return undefined; } return (await appRoutes(req, path, ctx)) ?? other(path); }) });
  const ask = async (path, headers) => {
    const r = await fetch("http://127.0.0.1:" + server.port + path, { decompress: false, headers });
    const raw = new Uint8Array(await r.arrayBuffer()), enc = r.headers.get("content-encoding");
    const open = enc === "gzip" ? Bun.gunzipSync(raw) : enc === "br" ? require("node:zlib").brotliDecompressSync(raw) : raw;
    return { enc, vary: r.headers.get("vary"), sent: raw.length, body: new TextDecoder().decode(open) };
  };
  const out = {};
  const none = { "accept-encoding": "identity" };
  out.plain = await ask("/app/api/chat-map", none);
  out.gzip = await ask("/app/api/chat-map", { "accept-encoding": "gzip" });
  out.br = await ask("/app/api/chat-map", { "accept-encoding": "gzip, deflate, br, zstd" });
  out.refused = await ask("/css", { "accept-encoding": "br;q=0, gzip" });
  out.css = await ask("/css", { "accept-encoding": "br" });
  for (const p of ["/file", "/small", "/png"]) out[p.slice(1)] = await ask(p, { "accept-encoding": "gzip, br" });
  out.range = await ask("/css", { "accept-encoding": "gzip", range: "bytes=0-9" });
  const sse = await fetch("http://127.0.0.1:" + server.port + "/sse", { decompress: false, headers: { "accept-encoding": "gzip, br" } });
  out.sse = { enc: sse.headers.get("content-encoding"), first: new TextDecoder().decode((await sse.body.getReader().read()).value) };
  release();
  out.socket = await new Promise((go) => { const ws = new WebSocket("ws://127.0.0.1:" + server.port + "/ws"); ws.onmessage = (e) => { go(e.data); ws.close(); }; ws.onerror = () => go("error"); });
  const bytes = new TextEncoder().encode(text);
  out.shared = compressed(bytes, "br") === compressed(bytes.slice(), "br");
  await Bun.write(h + "/out.json", JSON.stringify(out));
  process.exit(0);
`;
type Got = { enc: string | null; vary: string | null; sent: number; body: string };
type Out = Record<"plain" | "gzip" | "br" | "refused" | "css" | "file" | "small" | "png" | "range", Got> & { sse: { enc: string | null; first: string }; socket: string; shared: boolean };

test("the map poll leaves compressed when asked; streams, downloads and parts do not", async () => {
  const home = tmp.dir("ct-gz-");
  mkdirSync(join(home, ".claude", "projects"), { recursive: true });
  const p = Bun.spawn([process.execPath, "-e", SCRIPT], { cwd: import.meta.dir, env: { ...process.env, HOME: home }, stdout: "ignore", stderr: "pipe" });
  const err = await new Response(p.stderr).text();
  if (await p.exited) throw new Error(err);
  const r = (await Bun.file(join(home, "out.json")).json()) as Out;

  expect(r.plain.enc).toBeNull();
  expect(r.plain.vary).toContain("Accept-Encoding");
  expect(r.plain.vary).toContain("Origin");
  expect([r.gzip.enc, r.br.enc]).toEqual(["gzip", "br"]);
  const shape = (g: Got) => { const { now, ...map } = JSON.parse(g.body) as { now: number; objects: unknown[] }; return map; };
  expect(shape(r.gzip)).toEqual(shape(r.plain));
  expect(shape(r.br)).toEqual(shape(r.plain));
  expect([r.refused.enc, r.css.enc]).toEqual(["gzip", "br"]);
  expect(r.css.sent).toBeLessThan(200);
  expect([r.file.enc, r.small.enc, r.png.enc, r.range.enc]).toEqual([null, null, null, null]);
  expect(r.sse).toEqual({ enc: null, first: "data: one\n\n" });
  expect(r.socket).toBe("up");
  expect(r.shared).toBe(true);
}, 30_000);
