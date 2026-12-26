// The guest side of a shared plan proxy (plugins.ts SharedProxy): two loopback listeners in the
// guest's own server. One hands the engine's API calls to this guest's filter on the host
// (shared-proxy.ts) through the Unix socket the container was given; the engine holds nothing, and no
// network carries it, so neither a VPN nor a proxy of the guest's changes it. The other is an HTTPS
// forward proxy for the engine that refuses it the plug-in's blockHosts and passes everything else on,
// through the guest's own proxy when it has one.
import { connect, createServer, type Server, type Socket } from "node:net";
import http from "node:http";
import { existsSync, readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import type { SharedProxy, SharedProxyLink } from "./plugins.ts";

// add-guest.sh mounts this guest's folder of the host's proxy here, read-only
const socketDir = () => process.env.CT_SHARED_PROXY_SOCKETS || "/run/shared-proxy";
const socketPath = () => join(socketDir(), "api.sock");
export const UNREACHABLE = "Shared plan not reachable from this container";

let api: ReturnType<typeof Bun.serve> | undefined;
let tunnel: Server | undefined;
let tunnelPort = 0;
const blocked = new Map<string, Set<string>>(); // host -> the engines it is refused to ("" any program)
const passed = new Set(["user-agent", "accept"]);

// #region API forwarder
// node:http, not fetch: fetch obeys HTTP_PROXY from the environment.
function send(method: string, path: string, headers: Record<string, string>, body: Uint8Array, signal: AbortSignal): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: socketPath(), path, method, headers: { ...headers, host: "shared-proxy", "content-length": String(body.byteLength) }, agent: false }, (res) => {
      const out: Record<string, string> = {};
      for (const name of ["content-type", "retry-after"]) { const v = res.headers[name]; if (typeof v === "string") out[name] = v; }
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          res.on("data", (d: Buffer) => { try { c.enqueue(new Uint8Array(d)); } catch { res.destroy(); } });
          res.on("end", () => { try { c.close(); } catch { /* cancelled */ } });
          res.on("error", (e) => { try { c.error(e); } catch { /* cancelled */ } });
        },
        cancel() { res.destroy(); },
      });
      resolve(new Response(stream, { status: res.statusCode ?? 502, headers: out }));
    });
    req.on("error", reject);
    signal.addEventListener("abort", () => req.destroy(new Error("cancelled")));
    req.end(body);
  });
}

async function forward(req: Request): Promise<Response> {
  const u = new URL(req.url), body = new Uint8Array(await req.arrayBuffer());
  const headers: Record<string, string> = { "content-type": req.headers.get("content-type") ?? "application/json" };
  for (const name of passed) { const v = req.headers.get(name); if (v) headers[name] = v; }
  try { return await send(req.method, u.pathname + u.search, headers, body, req.signal); }
  catch (e) {
    console.error("[shared-proxy] not reached:", (e as Error).message);
    return Response.json({ error: { code: 503, message: UNREACHABLE } }, { status: 503 });
  }
}
// #endregion

// #region who is asking
// The program behind a loopback connection to `to`, from /proc: its binary's path, or null.
export function programOf(port: number, to: number): string | null {
  const hex = (n: number) => n.toString(16).toUpperCase().padStart(4, "0");
  let inode = "";
  try {
    for (const line of readFileSync("/proc/net/tcp", "utf8").split("\n").slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f[1] === `0100007F:${hex(port)}` && f[2] === `0100007F:${hex(to)}`) { inode = f[9]; break; }
    }
  } catch { return null; }
  if (!inode || inode === "0") return null;
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      for (const fd of readdirSync(`/proc/${pid}/fd`)) {
        try { if (readlinkSync(`/proc/${pid}/fd/${fd}`) === `socket:[${inode}]`) return readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, ""); } catch { /* closed meanwhile */ }
      }
    } catch { /* another user's process, or gone */ }
  }
  return null;
}
const real = (bin: string): string => { const at = Bun.which(bin) ?? bin; try { return realpathSync(at); } catch { return at; } };
// Refused to the engine alone: the commands and connectors it runs may use these hosts with a login of
// their own. A program that cannot be named counts as the engine.
function refusedTo(host: string, client: Socket): boolean {
  const engines = blocked.get(host);
  if (!engines) return false;
  if (engines.has("")) return true;
  const program = programOf(client.remotePort ?? 0, tunnelPort);
  return !program || engines.has(program) || [...engines].some((e) => basename(e) === basename(program));
}
// #endregion

// #region HTTPS forward proxy
// The proxy this guest's own environment names, if any: what is not blocked still goes through it.
export function ownProxy(env: Record<string, string | undefined> = process.env): URL | null {
  const raw = env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy;
  if (!raw) return null;
  try {
    const u = new URL(raw.includes("://") ? raw : `http://${raw}`);
    return /^(http|socks5h?):$/.test(u.protocol) ? u : null;
  } catch { return null; }
}
export function bypasses(host: string, noProxy: string): boolean {
  return noProxy.split(",").map((p) => p.trim().toLowerCase().replace(/^\*?\./, "")).filter(Boolean)
    .some((p) => p === "*" || host === p || host.endsWith(`.${p}`));
}

// One reply of at least n bytes, as a whole.
const reply = (s: Socket, complete: (b: Buffer) => number): Promise<Buffer> => new Promise((resolve, reject) => {
  let got = Buffer.alloc(0);
  const onData = (d: Buffer) => {
    got = Buffer.concat([got, d]);
    const n = complete(got);
    if (n < 0) return;
    s.off("data", onData); s.off("close", onClose); s.pause();
    if (got.length > n) s.unshift(got.subarray(n));
    resolve(got.subarray(0, n));
  };
  const onClose = () => reject(new Error("proxy closed"));
  s.on("data", onData); s.once("close", onClose); s.resume();
});

async function dial(host: string, port: number): Promise<Socket> {
  const via = ownProxy(), direct = !via || bypasses(host, process.env.NO_PROXY || process.env.no_proxy || "") || /^(127\.|localhost$|::1$)/.test(host);
  const s = connect(direct ? port : Number(via.port) || (via.protocol === "http:" ? 80 : 1080), direct ? host : via.hostname);
  await new Promise<void>((resolve, reject) => { s.once("connect", resolve); s.once("error", reject); });
  if (direct) return s;
  const user = decodeURIComponent(via.username), pass = decodeURIComponent(via.password);
  if (via.protocol === "http:") {
    const auth = user ? `Proxy-Authorization: Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}\r\n` : "";
    s.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${auth}\r\n`);
    const head = await reply(s, (b) => { const i = b.indexOf("\r\n\r\n"); return i < 0 ? -1 : i + 4; });
    if (!/^HTTP\/1\.[01] 200/.test(head.toString("latin1"))) throw new Error("own proxy refused");
    return s;
  }
  // SOCKS5 (RFC 1928, 1929): the name is resolved by the proxy
  s.write(Buffer.from(user ? [5, 2, 0, 2] : [5, 1, 0]));
  const method = (await reply(s, (b) => (b.length >= 2 ? 2 : -1)))[1];
  if (method === 2) {
    s.write(Buffer.concat([Buffer.from([1, Buffer.byteLength(user)]), Buffer.from(user), Buffer.from([Buffer.byteLength(pass)]), Buffer.from(pass)]));
    if ((await reply(s, (b) => (b.length >= 2 ? 2 : -1)))[1] !== 0) throw new Error("own proxy refused the login");
  } else if (method !== 0) throw new Error("own proxy wants another login");
  s.write(Buffer.concat([Buffer.from([5, 1, 0, 3, Buffer.byteLength(host)]), Buffer.from(host), Buffer.from([port >> 8, port & 255])]));
  const answer = await reply(s, (b) => {
    if (b.length < 5) return -1;
    const n = 6 + (b[3] === 1 ? 4 : b[3] === 4 ? 16 : b[4] + 1);
    return b.length >= n ? n : -1;
  });
  if (answer[1] !== 0) throw new Error("own proxy could not connect");
  return s;
}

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
    const no = (status: string) => client.end(`HTTP/1.1 ${status}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`);
    if (!m || !host || refusedTo(host, client)) { no("403 Forbidden"); return; }
    dial(host, Number(m[2])).then((up) => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > end + 4) up.write(head.subarray(end + 4));
      up.on("error", (e) => { console.error(`[shared-proxy] tunnel ${host}:`, e.message); client.destroy(); });
      client.on("close", () => up.destroy());
      client.pipe(up).pipe(client);
      client.resume();
      up.resume();
    }, (e: Error) => { console.error(`[shared-proxy] tunnel ${host}:`, e.message); no("502 Bad Gateway"); });
  };
  client.on("data", onData);
  client.on("error", (e) => console.error("[shared-proxy] tunnel client:", e.message));
}
// #endregion

// The link a plug-in runs its engine against for the shared plan, or null outside a guest that has one.
export function guestLink(provider: string, spec: SharedProxy): SharedProxyLink | null {
  if (!process.env.GUEST_USER || !existsSync(socketDir())) return null;
  const engine = spec.engine?.();
  for (const h of spec.blockHosts ?? []) blocked.set(h.toLowerCase(), (blocked.get(h.toLowerCase()) ?? new Set<string>()).add(engine ? real(engine) : ""));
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
