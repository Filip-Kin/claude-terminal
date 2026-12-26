// The shared plan proxy, sending half: the one process that holds a shared login's access token. It has
// a network and no guest can reach it: it answers only on Unix sockets that the guests' filters
// (shared-proxy.ts) have, one per guest. A call goes to the plug-in's one origin, on one of the plug-in's
// listed paths, and its body passes the plug-in's allow-list a second time here; so a filter that has been
// taken over gets no token and nothing an honest one could not send. It does get past the limits, which
// the filter holds.
import { chmodSync, existsSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { ProxySide } from "./plugins.ts";
import { MAX_VALUES, SMALL_BODY, factsOf } from "./shared-proxy.ts";
import { tooManyValues } from "./shared-proxy-schema.ts";

const MAX_BODY = 17 << 20, CONCURRENT = 8, SCAN_MS = 2_000;
const BYTES_EACH = 18 << 20, BYTES_ALL = 12 * BYTES_EACH; // of requests on their way: up to 12 guests cannot crowd each other out
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
type Token = { authorization: string; expiresAt: number };
export type SendOptions = { providers: Map<string, ProxySide>; tokenDir: string; factsDir: string; socketsDir: string }; // <socketsDir>/<guest>/send.sock

function tokenOf(dir: string, provider: string): string | null {
  try {
    const t = JSON.parse(readFileSync(join(dir, `${provider}.json`), "utf8")) as Token;
    return t.authorization && t.expiresAt > Date.now() ? t.authorization : null;
  } catch (e) { console.error(`[shared-send] token of ${provider}:`, (e as Error).message); return null; }
}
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
// x-ct-own: the line is ours, not the provider's (whose headers are not passed on), so the guest may read it
const refuse = (status: number, message: string) => Response.json({ error: { code: status, message } }, { status, headers: { connection: "close", "x-ct-own": "1" } });

export function startSender(o: SendOptions): { stop: () => void } {
  const servers = new Map<string, ReturnType<typeof Bun.serve>>(), running = new Map<string, number>(), bytes = new Map<string, number>();

  async function handle(user: string, req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/healthz") return new Response("ok");
    const m = /^\/([a-z0-9-]+)(\/.*)$/.exec(url.pathname), side = m ? o.providers.get(m[1]) : undefined;
    const path = m ? m[2] + url.search : "";
    if (req.method !== "POST" || !m || !side || !side.paths.includes(path)) return refuse(403, "Path not allowed");
    const size = req.headers.get("content-length") ?? "";
    if (!/^\d{1,12}$/.test(size) || Number(size) > MAX_BODY) return refuse(413, "Request too large");
    if ((running.get(user) ?? 0) >= CONCURRENT) return refuse(429, "Too many requests at once");
    const held = bytes.get(user) ?? 0, all = [...bytes.values()].reduce((a, b) => a + b, 0);
    if (held + Number(size) > BYTES_EACH || all + Number(size) > BYTES_ALL) return refuse(429, "Too many requests at once");
    const authorization = tokenOf(o.tokenDir, m[1]);
    if (!authorization) return refuse(503, "Shared sign-in missing");
    running.set(user, (running.get(user) ?? 0) + 1);
    bytes.set(user, held + Number(size));
    let released = false;
    const release = () => { if (!released) { released = true; running.set(user, running.get(user)! - 1); bytes.set(user, bytes.get(user)! - Number(size)); } };
    try {
      const body = new Uint8Array(await req.arrayBuffer()), facts = factsOf(o.factsDir, m[1]);
      if (!facts) { release(); return refuse(503, "Shared sign-in missing"); }
      if ((side.small?.includes(path) && body.byteLength > SMALL_BODY) || tooManyValues(body, MAX_VALUES)) { release(); return refuse(413, "Request too large"); }
      const admitted = side.admit({ method: "POST", path: m[2], query: url.search, body }, facts);
      if ("refuse" in admitted) { release(); console.error(`[shared-send] ${user}: its filter let through what is not allowed: ${JSON.stringify(admitted.refuse)}`); return refuse(admitted.status, admitted.refuse); }
      const headers = new Headers({ "content-type": "application/json", "accept-encoding": "identity", authorization });
      for (const name of ["user-agent", "accept", ...(side.headers ?? [])]) { const v = req.headers.get(name); if (v) headers.set(name, v); }
      const res = await fetch(side.upstream + path, { method: "POST", headers, body: admitted.body, redirect: "manual", signal: req.signal });
      // a 401 is the host's own login failing: the guest's engine must not try to sign in again
      if (res.status === 401) { release(); return refuse(502, "Shared sign-in failed"); }
      if (res.status >= 300 && res.status < 400) { release(); return refuse(502, "Shared plan unreachable"); }
      const out = new Headers();
      for (const name of ["content-type", "retry-after"]) { const v = res.headers.get(name); if (v) out.set(name, v); }
      req.signal.addEventListener("abort", release);
      if (!res.body) { release(); return new Response(null, { status: res.status, headers: out }); }
      const cut = redactor(authorization.replace(/^Bearer /, ""));
      void res.body.pipeTo(cut.writable).catch(() => { /* the reader has the error */ }).finally(release);
      return new Response(cut.readable, { status: res.status, headers: out });
    } catch (e) {
      release();
      console.error(`[shared-send] ${user} ${m[1]}:`, (e as Error).name, (e as Error).message);
      return refuse(502, "Shared plan unreachable");
    }
  }

  // a guest's folder is made by the host; its socket follows within two seconds
  const scan = () => {
    let users: string[] = [];
    try { users = readdirSync(o.socketsDir).filter((u) => NAME_RE.test(u)); } catch (e) { console.error("[shared-send] sockets:", (e as Error).message); return; }
    for (const user of users) {
      const file = join(o.socketsDir, user, "send.sock");
      if (servers.has(user)) continue;
      try {
        if (existsSync(file)) unlinkSync(file);
        const server: ReturnType<typeof Bun.serve> = Bun.serve({ unix: file, idleTimeout: 0, maxRequestBodySize: MAX_BODY, fetch: (req: Request) => handle(user, req) } as never);
        chmodSync(file, 0o666); // the filter has another uid; the folder decides who reaches it
        servers.set(user, server);
        console.log(`[shared-send] listening for ${user}`);
      } catch (e) { console.error(`[shared-send] ${user}:`, (e as Error).message); }
    }
    for (const [user, server] of servers) if (!users.includes(user)) { server.stop(true); servers.delete(user); }
  };
  scan();
  const timer = setInterval(scan, SCAN_MS);
  return { stop: () => { clearInterval(timer); for (const s of servers.values()) s.stop(true); } };
}
