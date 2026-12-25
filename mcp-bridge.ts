// The app's in-process MCP servers (ask_user, show_widget, plug-in tools) for a provider chat. A
// provider runs its own CLI, which cannot call into this process, so each chat gets a loopback HTTP
// MCP endpoint (streamable HTTP, one path per server, a random bearer token) in front of them.
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

type Json = Record<string, unknown>;
type Instance = { connect(t: unknown): Promise<void>; close(): Promise<void> };
export type McpBridge = { servers: Record<string, unknown>; close: () => void };

const KEEPALIVE_MS = 15_000; // a question card can wait hours for its tap

// One server behind the bridge: connected once in memory, requests from any HTTP client multiplexed
// onto it under ids of our own.
async function wire(instance: Instance) {
  const [mine, theirs] = InMemoryTransport.createLinkedPair();
  const waiting = new Map<number, (m: Json) => void>();
  let next = 0;
  mine.onmessage = (m: unknown) => {
    const msg = m as Json;
    if (msg.method !== undefined) return; // a server-to-client notification or request: not forwarded
    const done = waiting.get(Number(msg.id));
    waiting.delete(Number(msg.id));
    done?.(msg);
  };
  await instance.connect(theirs);
  await mine.start();
  const send = (m: Json) => mine.send(m as never);
  return {
    notify: (m: Json) => void send(m),
    request(m: Json): { reply: Promise<Json>; cancel: () => void } {
      const id = ++next;
      const reply = new Promise<Json>((r) => waiting.set(id, (res) => r({ ...res, id: m.id })));
      void send({ ...m, id }).catch((e) => { waiting.get(id)?.({ jsonrpc: "2.0", id, error: { code: -32603, message: String(e) } }); });
      return { reply, cancel: () => { if (waiting.delete(id)) void send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } }); } };
    },
  };
}
type Wired = Awaited<ReturnType<typeof wire>>;

function sse(calls: { reply: Promise<Json>; cancel: () => void }[]): Response {
  const enc = new TextEncoder();
  let beat: ReturnType<typeof setInterval> | undefined;
  const stop = () => { if (beat) clearInterval(beat); beat = undefined; };
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      const put = (s: string) => { try { c.enqueue(enc.encode(s)); } catch { /* client gone */ } };
      put(": open\n\n");
      beat = setInterval(() => put(": keepalive\n\n"), KEEPALIVE_MS);
      void Promise.all(calls.map((x) => x.reply.then((m) => put(`event: message\ndata: ${JSON.stringify(m)}\n\n`))))
        .then(() => { stop(); try { c.close(); } catch { /* cancelled */ } });
    },
    cancel() { stop(); for (const x of calls) x.cancel(); },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
}

// Replaces every in-process server in `servers` with an http entry for this bridge; the others pass
// through unchanged. No server process is started when there is nothing in-process.
export async function bridgeMcp(servers: Record<string, unknown>): Promise<McpBridge> {
  const out: Record<string, unknown> = {};
  const wired = new Map<string, Wired>();
  const instances: Instance[] = [];
  for (const [name, raw] of Object.entries(servers)) {
    const s = (raw ?? {}) as { type?: string; instance?: Instance };
    if (s.type !== "sdk") { out[name] = raw; continue; }
    if (!s.instance) continue;
    try { wired.set(name, await wire(s.instance)); instances.push(s.instance); }
    catch (e) { console.error(`[mcp-bridge] ${name}:`, (e as Error).message); }
  }
  if (!wired.size) return { servers: out, close: () => {} };

  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  const http = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 0,
    async fetch(req) {
      if (req.headers.get("authorization") !== `Bearer ${token}`) return new Response("Unauthorized", { status: 401 });
      const server = wired.get(decodeURIComponent(new URL(req.url).pathname.slice(1)));
      if (!server) return new Response("Not Found", { status: 404 });
      if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
      let body: unknown;
      try { body = await req.json(); } catch { return new Response("Bad Request", { status: 400 }); }
      const calls: { reply: Promise<Json>; cancel: () => void }[] = [];
      for (const m of (Array.isArray(body) ? body : [body]) as Json[]) {
        if (typeof m?.method !== "string") continue;
        if (m.id === undefined) server.notify(m);
        else calls.push(server.request(m));
      }
      return calls.length ? sse(calls) : new Response(null, { status: 202 });
    },
  });
  for (const name of wired.keys()) out[name] = { type: "http", url: `http://127.0.0.1:${http.port}/${encodeURIComponent(name)}`, headers: { Authorization: `Bearer ${token}` } };
  return {
    servers: out,
    close: () => {
      void http.stop(true);
      for (const i of instances) void i.close().catch(() => {});
    },
  };
}
