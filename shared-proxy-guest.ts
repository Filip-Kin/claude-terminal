// The guest side of a shared plan proxy (plugins.ts SharedProxy): two loopback listeners in the
// guest's own server. One forwards the engine's API calls to the host's proxy (shared-proxy.ts) over
// TLS pinned to the host's certificate, each request signed with this guest's secret (which never
// travels); the engine holds nothing. The other is an HTTPS forward proxy for the engine that refuses
// the plug-in's blockHosts and passes everything else on, through the guest's own proxy when it has one.
import { connect, createServer, type Server, type Socket } from "node:net";
import https from "node:https";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SharedProxy, SharedProxyLink } from "./plugins.ts";
import { PROXY_NAME, sign } from "./shared-proxy-sign.ts";

// add-guest.sh mounts both, read-only: this guest's secret, and the host's public folder
const secretFile = () => process.env.CT_SHARED_PROXY_SECRET || "/run/shared-proxy/secret";
const publicDir = () => process.env.CT_SHARED_PROXY_PUBLIC || "/run/shared-proxy-public";
export const UNREACHABLE = "Shared plan not reachable from this container";

let api: ReturnType<typeof Bun.serve> | undefined;
let tunnel: Server | undefined;
let tunnelPort = 0;
let working: string | undefined; // the address that answered last
const blocked = new Set<string>();
const passed = new Set(["user-agent", "accept"]);

type Target = { urls: string[]; user: string; secret: string };
const text = (file: string): string => { try { return readFileSync(file, "utf8").trim(); } catch { return ""; } };
// What the host gave this container, or null: then there is no shared plan here. The proxy's addresses
// are read per request: they change when its container is replaced. CT_SHARED_PROXY names one more.
export function guestTarget(): Target | null {
  const user = process.env.GUEST_USER;
  if (!user || !existsSync(join(publicDir(), "cert.pem"))) return null;
  const secret = text(secretFile());
  if (!secret) return null;
  const more = text(join(publicDir(), "addresses")).split("\n").filter(Boolean);
  const urls = [process.env.CT_SHARED_PROXY ?? "", ...more].map((u) => u.replace(/\/+$/, "")).filter(Boolean);
  return { urls: [...new Set(urls)], user, secret };
}

// #region API forwarder
type Answer = { status: number; headers: Record<string, string>; body: ReadableStream<Uint8Array> };
// node:https, not fetch: fetch obeys HTTPS_PROXY from the environment, and the guest's own proxy must
// not carry this. Only the host's certificate is trusted.
function send(base: string, method: string, path: string, headers: Record<string, string>, body: Uint8Array, signal?: AbortSignal): Promise<Answer> {
  const u = new URL(base), ca = readFileSync(join(publicDir(), "cert.pem"), "utf8");
  return new Promise((resolve, reject) => {
    const req = https.request({ host: u.hostname, port: u.port, path, method, ca, servername: PROXY_NAME, headers: { ...headers, host: PROXY_NAME, "content-length": String(body.byteLength) }, agent: false }, (res) => {
      clearTimeout(timer);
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
      resolve({ status: res.statusCode ?? 502, headers: out, body: stream });
    });
    const timer = setTimeout(() => req.destroy(new Error("no connection")), 8_000);
    let connected = false;
    req.on("socket", (s) => s.once("secureConnect", () => { connected = true; clearTimeout(timer); }));
    req.on("error", (e) => { clearTimeout(timer); reject(Object.assign(e, { connected })); });
    signal?.addEventListener("abort", () => req.destroy(new Error("cancelled")));
    req.end(body);
  });
}

const error = (status: number, message: string) => Response.json({ error: { code: status, message } }, { status });
async function forward(req: Request): Promise<Response> {
  const t = guestTarget(), u = new URL(req.url);
  if (!t) return error(503, UNREACHABLE);
  const body = new Uint8Array(await req.arrayBuffer());
  const headers: Record<string, string> = { "content-type": req.headers.get("content-type") ?? "application/json", "accept-encoding": "identity" };
  for (const name of passed) { const v = req.headers.get(name); if (v) headers[name] = v; }
  const order = working && t.urls.includes(working) ? [working, ...t.urls.filter((x) => x !== working)] : t.urls;
  const path = u.pathname + u.search;
  for (const base of order) {
    try {
      const res = await send(base, req.method, path, { ...headers, ...sign(t.user, t.secret, { method: req.method, path, body }) }, body, req.signal);
      working = base;
      return new Response(res.body, { status: res.status, headers: res.headers });
    } catch (e) {
      console.error(`[shared-proxy] ${base} failed:`, (e as Error).message);
      // once connected the call may have run: another address would run it twice
      if (req.signal.aborted || (e as { connected?: boolean }).connected) break;
    }
  }
  return error(503, UNREACHABLE);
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
    if (!m || !host || blocked.has(host)) { no("403 Forbidden"); return; }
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
  api = undefined; tunnel = undefined; working = undefined; blocked.clear();
}
