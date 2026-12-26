// The guest side of a shared plan proxy (plugins.ts SharedProxy): two loopback listeners in the
// guest's own server. One forwards the engine's API calls to the host's proxy (shared-proxy.ts) with
// this guest's secret; the engine itself holds no credential and no secret. The other is an HTTPS
// forward proxy for the engine that refuses the plug-in's blockHosts and tunnels everything else.
import { connect, createServer, type Server, type Socket } from "node:net";
import { readFileSync } from "node:fs";
import type { SharedProxy, SharedProxyLink } from "./plugins.ts";

const SECRET_FILE = "/run/shared-proxy/secret"; // add-guest.sh mounts this guest's own, read-only
const secretFile = () => process.env.CT_SHARED_PROXY_SECRET || SECRET_FILE;

let api: ReturnType<typeof Bun.serve> | undefined;
let tunnel: Server | undefined;
let tunnelPort = 0;
const blocked = new Set<string>();
const passed = new Set(["content-type", "user-agent", "accept"]);

type Target = { url: string; user: string; secret: string };
// What the host gave this container, or null: then there is no shared plan here.
export function guestTarget(): Target | null {
  const url = process.env.CT_SHARED_PROXY, user = process.env.GUEST_USER;
  if (!url || !user) return null;
  try {
    const secret = readFileSync(secretFile(), "utf8").trim();
    return secret ? { url: url.replace(/\/+$/, ""), user, secret } : null;
  } catch (e) { console.error("[shared-proxy] secret unreadable:", (e as Error).message); return null; }
}

// #region API forwarder
const error = (status: number, message: string) => Response.json({ error: { code: status, message } }, { status });
async function forward(req: Request): Promise<Response> {
  const t = guestTarget(), u = new URL(req.url);
  if (!t) return error(503, "Shared plan unavailable");
  const headers = new Headers();
  for (const name of passed) {
    const v = req.headers.get(name);
    if (v) headers.set(name, v);
  }
  headers.set("x-ct-guest", t.user);
  headers.set("x-ct-secret", t.secret);
  headers.set("accept-encoding", "identity");
  try {
    const res = await fetch(t.url + u.pathname + u.search, { method: req.method, headers, body: req.method === "GET" ? undefined : await req.arrayBuffer(), redirect: "manual", signal: req.signal });
    const out = new Headers();
    for (const name of ["content-type", "retry-after"]) { const v = res.headers.get(name); if (v) out.set(name, v); }
    return new Response(res.body, { status: res.status, headers: out });
  } catch (e) {
    console.error("[shared-proxy] host unreachable:", (e as Error).message);
    return error(503, "Shared plan unavailable");
  }
}
// #endregion

// #region HTTPS forward proxy
function onTunnel(client: Socket): void {
  let head = Buffer.alloc(0);
  const onData = (d: Buffer) => {
    head = Buffer.concat([head, d]);
    const end = head.indexOf("\r\n\r\n");
    if (end < 0) { if (head.length > 16_384) client.destroy(); return; }
    client.off("data", onData);
    client.pause();
    const m = /^CONNECT (\[[^\]]+\]|[^:\s]+):(\d+) HTTP\/1\.[01]\r\n/.exec(head.toString("latin1", 0, end + 2));
    const host = m?.[1].replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
    if (!m || !host || blocked.has(host)) { client.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"); return; }
    const up = connect(Number(m[2]), host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > end + 4) up.write(head.subarray(end + 4));
      client.pipe(up).pipe(client);
      client.resume();
    });
    up.on("error", (e) => { console.error(`[shared-proxy] tunnel ${host}:`, e.message); client.destroy(); });
    client.on("close", () => up.destroy());
  };
  client.on("data", onData);
  client.on("error", (e) => console.error("[shared-proxy] tunnel client:", e.message));
}
// #endregion

// The link a plug-in runs its engine against for the shared plan, or null outside a linked guest.
export function guestLink(provider: string, spec: SharedProxy): SharedProxyLink | null {
  if (!guestTarget()) return null;
  for (const h of spec.blockHosts ?? []) blocked.add(h.toLowerCase());
  for (const h of spec.headers ?? []) passed.add(h.toLowerCase());
  api ??= Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, maxRequestBodySize: 64 << 20, fetch: forward });
  if (!tunnel) {
    // a fixed port picked up front, so the link is complete before listen() has answered
    const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    tunnelPort = probe.port;
    probe.stop(true);
    tunnel = createServer(onTunnel);
    tunnel.on("error", (e) => console.error("[shared-proxy] tunnel listener:", e.message));
    tunnel.listen(tunnelPort, "127.0.0.1");
    tunnel.unref();
    api.unref();
  }
  return { url: `http://127.0.0.1:${api.port}/${provider}`, connectProxy: `http://127.0.0.1:${tunnelPort}` };
}
export function stopGuestLink(): void {
  api?.stop(true); tunnel?.close();
  api = undefined; tunnel = undefined; blocked.clear();
}
