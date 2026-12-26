// The host side of a shared plan proxy (plugins.ts SharedProxy): on the owner's server, guest
// containers send a provider's API calls here and the shared login's token is added on the way out,
// so it never enters a container. A guest controls its own container, so every rule is held here:
// where the call may come from, who it is, what it may ask, how much and how often, and the ration.
// Usage is recorded here too (providers.ts sharedUsageFile), not taken from the guest's word.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";
import { providerList, type ProxyUsage, type SharedProxy } from "./plugins.ts";
import { providerRationRefusal } from "./provider-ration.ts";
import { sharedProxyDir, sharedUsageFile } from "./providers.ts";

export type SharedProxyConfig = {
  port?: number;
  hosts?: string[]; // addresses to listen on: loopback and the docker bridge, never the LAN
  allow?: string[]; // source networks (IPv4 CIDR) beside loopback
  maxBodyBytes?: number;
  perMinute?: number;
  concurrent?: number;
};
export const SHARED_PROXY_PORT = 7810;
// the docker address pools (a guest on a network hub is on a bridge of its own); never the LAN
const HOSTS = ["127.0.0.1", "10.200.0.1"], ALLOW = ["10.200.0.0/16", "172.16.0.0/12"];
const USER_RE = /^[a-z0-9_-]{1,64}$/i;

// #region checks
const ipv4 = (ip: string): number | null => {
  const m = /^(?:::ffff:)?(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
  return m ? ((+m[1] << 24) | (+m[2] << 16) | (+m[3] << 8) | +m[4]) >>> 0 : null;
};
export function sourceAllowed(ip: string, allow: string[]): boolean {
  if (ip === "::1") return true;
  const n = ipv4(ip);
  if (n === null) return false;
  return n >>> 24 === 127 || allow.some((cidr) => {
    const [base, bits] = cidr.split("/"), b = ipv4(base), size = Number(bits ?? 32);
    return b !== null && (size === 0 || n >>> (32 - size) === b >>> (32 - size));
  });
}
// The guest's secret is a file the host made for it (add-guest.sh); deleting it shuts that guest out.
function guestOf(req: Request): string | null {
  const user = req.headers.get("x-ct-guest") ?? "", given = Buffer.from(req.headers.get("x-ct-secret") ?? "");
  if (!USER_RE.test(user)) return null;
  let want: Buffer;
  try { want = Buffer.from(readFileSync(join(sharedProxyDir(), "secrets", user), "utf8").trim()); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error(`[shared-proxy] secret of ${user}:`, (e as Error).message);
    return null;
  }
  return want.length >= 32 && want.length === given.length && timingSafeEqual(want, given) ? user : null;
}
// #endregion

// Removes the token from a stream, also when it is split over two chunks.
export function redactor(secret: string): TransformStream<Uint8Array, Uint8Array> {
  const enc = new TextEncoder(), dec = new TextDecoder();
  let held = "";
  return new TransformStream({
    transform(chunk, ctl) {
      const text = (held + dec.decode(chunk, { stream: true })).split(secret).join("[hidden]");
      let keep = Math.min(secret.length - 1, text.length);
      while (keep > 0 && !secret.startsWith(text.slice(-keep))) keep--;
      held = keep ? text.slice(-keep) : "";
      const out = text.slice(0, text.length - held.length);
      if (out) ctl.enqueue(enc.encode(out));
    },
    flush(ctl) { const rest = held + dec.decode(); if (rest) ctl.enqueue(enc.encode(rest)); },
  });
}

function record(user: string, provider: string, model: string, u: ProxyUsage): void {
  const file = sharedUsageFile(user, provider);
  const row = {
    type: "assistant", timestamp: new Date().toISOString(),
    message: { id: `msg_${crypto.randomUUID()}`, model, usage: { input_tokens: u.input, output_tokens: u.output, cache_read_input_tokens: u.cacheRead, cache_creation_input_tokens: 0 } },
  };
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o755 });
    appendFileSync(file, JSON.stringify(row) + "\n", { mode: 0o644 });
  } catch (e) { console.error(`[shared-proxy] usage of ${user} not written:`, (e as Error).message); }
}

// One short line, in the shape the engine reads an API error from.
const refuse = (status: number, message: string) => Response.json({ error: { code: status, message } }, { status });

export type SharedProxyServer = { ports: Record<string, number>; stop: () => void };
export function startSharedProxy(cfg: SharedProxyConfig = {}): SharedProxyServer {
  const hosts = cfg.hosts ?? HOSTS, allow = cfg.allow ?? ALLOW;
  const maxBody = cfg.maxBodyBytes ?? 16 << 20, perMinute = cfg.perMinute ?? 240, concurrent = cfg.concurrent ?? 8;
  const recent = new Map<string, number[]>(), running = new Map<string, number>();
  const servers = new Map<string, ReturnType<typeof Bun.serve>>();
  let stopped = false;

  async function serve(user: string, req: Request, release: () => void): Promise<Response> {
    const url = new URL(req.url), m = /^\/([a-z0-9-]+)(\/.*)$/.exec(url.pathname);
    const p = m ? providerList().find((x) => x.spec.id === m[1]) : undefined;
    const spec: SharedProxy | undefined = p?.spec.plans?.sharedProxy;
    if (!m || !p || !spec) return refuse(404, "Path not allowed");
    if (!p.spec.plans!.signedIn(null)) return refuse(503, "Shared sign-in missing");
    if (Number(req.headers.get("content-length") ?? 0) > maxBody) return refuse(413, "Request too large");
    const body = new Uint8Array(await req.arrayBuffer());
    if (body.byteLength > maxBody) return refuse(413, "Request too large");
    const path = m[2];
    const passed: Record<string, string> = {};
    for (const name of ["content-type", "user-agent", "accept", ...(spec.headers ?? [])]) { const v = req.headers.get(name); if (v) passed[name] = v; }
    const admitted = await spec.admit({ method: req.method, path, query: url.search, headers: passed, body });
    if ("refuse" in admitted) {
      console.log(`[shared-proxy] ${user} ${p.spec.id} ${req.method} ${path} refused: ${admitted.refuse}`);
      return refuse(admitted.status, admitted.refuse);
    }
    const model = admitted.model;
    // the owner's bypass is the owner's alone: it never opens the ration here
    const spent = model ? providerRationRefusal(p.spec.id, model, Date.now(), { bypass: false }) : null;
    if (spent) return refuse(429, spent);

    const send = async () => {
      const headers = new Headers({ ...passed, "accept-encoding": "identity" });
      const authorization = await spec.authorization();
      headers.set("authorization", authorization);
      const res = await fetch(spec.upstream + path + url.search, { method: req.method, headers, body: admitted.body, redirect: "manual" });
      return { res, token: authorization.replace(/^Bearer /, "") };
    };
    let res: Response, token: string;
    try {
      ({ res, token } = await send());
    } catch (e) {
      console.error(`[shared-proxy] ${p.spec.id} upstream:`, (e as Error).message);
      return refuse(502, "Shared plan unreachable");
    }
    console.log(`[shared-proxy] ${user} ${p.spec.id} ${req.method} ${path} ${res.status}`);
    const out = new Headers();
    for (const name of ["content-type", "retry-after"]) { const v = res.headers.get(name); if (v) out.set(name, v); }
    const hide = (text: string) => text.split(token).join("[hidden]");
    // a 401 is the host's own login failing: the guest's engine must not try to sign in again
    if (res.status === 401) return refuse(502, "Shared sign-in failed");
    if (res.status >= 300 && res.status < 400) return refuse(502, "Shared plan unreachable");
    if (!res.ok || admitted.clean || !res.body) {
      const text = await res.text();
      return new Response(hide(!res.ok || admitted.clean ? spec.clean?.(text) ?? text : text), { status: res.status, headers: out });
    }
    let seen = "", recorded = false;
    const dec = new TextDecoder();
    const finish = () => {
      if (recorded) return;
      recorded = true;
      release();
      const usage = model ? spec.usage?.(seen) : null;
      if (model && usage) record(user, p.spec.id, model, usage);
    };
    const reader = res.body.getReader();
    const body$ = new ReadableStream<Uint8Array>({
      async pull(ctl) {
        try {
          const { done, value } = await reader.read();
          if (done) { finish(); ctl.close(); return; }
          if (model) seen += dec.decode(value, { stream: true });
          ctl.enqueue(value);
        } catch (e) {
          console.error(`[shared-proxy] ${p.spec.id} stream:`, (e as Error).message);
          finish();
          ctl.error(e);
        }
      },
      // the guest hung up: stop the model, count what it had used
      async cancel() { finish(); await reader.cancel(); },
    });
    held.add(release);
    return new Response(body$.pipeThrough(redactor(token)), { status: res.status, headers: out });
  }
  const held = new WeakSet<() => void>(); // releases a streaming answer makes itself

  async function handle(req: Request, server: ReturnType<typeof Bun.serve>, host: string): Promise<Response> {
    const from = server.requestIP(req)?.address ?? "";
    const turnAway = (status: number, message: string) => { console.log(`[shared-proxy] ${from} refused: ${message}`); return refuse(status, message); };
    if (!sourceAllowed(from, allow)) return turnAway(403, "Address not allowed");
    if (req.headers.get("host") !== `${host}:${server.port}`) return turnAway(421, "Host not allowed");
    const user = guestOf(req);
    if (!user) return turnAway(403, "Guest not recognised"); // not 401: the engine would try to sign in again
    const now = Date.now(), times = (recent.get(user) ?? []).filter((t) => now - t < 60_000);
    if (times.length >= perMinute) return refuse(429, "Too many requests");
    times.push(now);
    recent.set(user, times);
    if ((running.get(user) ?? 0) >= concurrent) return refuse(429, "Too many requests at once");
    running.set(user, (running.get(user) ?? 0) + 1);
    let released = false;
    const release = () => { if (!released) { released = true; running.set(user, (running.get(user) ?? 1) - 1); } };
    try {
      const res = await serve(user, req, release);
      if (!held.has(release)) release();
      return res;
    } catch (e) {
      release();
      console.error("[shared-proxy] request failed:", (e as Error).message);
      return refuse(502, "Shared plan failed");
    }
  }

  const ports: Record<string, number> = {};
  const listen = (host: string) => {
    if (stopped) return;
    try {
      const server: ReturnType<typeof Bun.serve> = Bun.serve({ hostname: host, port: cfg.port ?? SHARED_PROXY_PORT, idleTimeout: 0, maxRequestBodySize: Math.max(maxBody * 4, 1 << 20), fetch: (req) => handle(req, server, host) });
      servers.set(host, server);
      ports[host] = server.port as number;
      console.log(`[shared-proxy] listening on ${host}:${server.port}`);
    } catch (e) {
      // the docker bridge comes up after this server at boot
      console.error(`[shared-proxy] ${host} not listening:`, (e as Error).message);
      setTimeout(() => listen(host), 30_000).unref?.();
    }
  };
  for (const host of hosts) listen(host);
  return { ports, stop: () => { stopped = true; for (const s of servers.values()) s.stop(true); } };
}
