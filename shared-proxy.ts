// The shared plan proxy (plugins.ts SharedProxy): guest containers send a provider's API calls here
// and the shared login's current access token is added on the way out. It runs in a container of its
// own on the owner's box (shared-proxy-host.ts) and holds no login: the host writes it a short-lived
// token. A guest controls its own container and its network is treated as hostile, so every rule is
// held here: TLS, where the call may come from, a signature per request, what it may ask (the
// plug-in's allow-list), how much and how often, and the ration. Usage is recorded here too.
// This file and what it imports are the whole image: keep its imports few.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ProxySide, ProxyUsage } from "./plugins.ts";
import { STALE_MS, trackOf, type ProviderState } from "./provider-track.ts";
import { sharedProxyDir, sharedUsageFile } from "./providers.ts";
import { RATION_DIR, rationLine } from "./ration.ts";
import { MAX_SKEW_MS, PROXY_NAME, signatureMatches } from "./shared-proxy-sign.ts";

export type ProxyOptions = {
  providers: Map<string, ProxySide>;
  port: number;
  host: string;
  tls: { key: string; cert: string };
  allow?: string[]; // source networks beside loopback; unset: control/allow, which the host keeps
  maxBodyBytes?: number;
  perMinute?: number;
  concurrent?: number;
};
export type Token = { authorization: string; expiresAt: number; facts: Record<string, string> };
const USER_RE = /^[a-z0-9_-]{1,64}$/i;

// #region what the host writes for us
const read = (...parts: string[]): string | null => {
  try { return readFileSync(join(sharedProxyDir(), ...parts), "utf8"); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error(`[shared-proxy] ${parts.join("/")}:`, (e as Error).message);
    return null;
  }
};
const lines = (text: string | null): string[] => (text ?? "").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
export const isRevoked = (user: string): boolean => lines(read("control", "revoked")).includes(user);
// the guest's secret is a file the host made for it (add-guest.sh)
function secretOf(user: string): string | null {
  if (!USER_RE.test(user) || isRevoked(user)) return null;
  const s = read("secrets", user)?.trim();
  return s && s.length >= 32 ? s : null;
}
function tokenOf(provider: string): Token | null {
  const text = read("token", `${provider}.json`);
  if (!text) return null;
  try {
    const t = JSON.parse(text) as Token;
    return t.authorization && t.expiresAt > Date.now() ? { ...t, facts: t.facts ?? {} } : null;
  } catch (e) { console.error(`[shared-proxy] token of ${provider}:`, (e as Error).message); return null; }
}
// For a guest the ration fails closed: no fresh state, no call. (The owner's own chats do not.)
export function rationRefusal(provider: string, group: string, now = Date.now()): { line: string; status: number } | null {
  const closed = { line: "Ration state unavailable", status: 503 };
  let state: ProviderState;
  try { state = JSON.parse(readFileSync(join(process.env.CT_RATION_DIR || RATION_DIR, `provider-${provider}.json`), "utf8")) as ProviderState; }
  catch (e) { console.error(`[shared-proxy] ration of ${provider}:`, (e as Error).message); return closed; }
  if (!(now - Date.parse(state.computedAt) <= STALE_MS) || !state.groups?.[group]) return closed;
  const track = trackOf(state, group, now);
  return track?.spent ? { line: rationLine(track), status: 429 } : null;
}
// #endregion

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
    return b !== null && size >= 8 && size <= 32 && n >>> (32 - size) === b >>> (32 - size);
  });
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

export type SharedProxyServer = { port: number; stop: () => void };
export function startSharedProxy(o: ProxyOptions): SharedProxyServer {
  const maxBody = o.maxBodyBytes ?? 16 << 20, perMinute = o.perMinute ?? 240, concurrent = o.concurrent ?? 8;
  const recent = new Map<string, number[]>(), running = new Map<string, number>(), used = new Map<string, number>();
  const started = Date.now();
  const allowed = (): string[] => {
    if (o.allow) return o.allow;
    try { const a = JSON.parse(read("control", "allow") ?? "[]") as unknown; return Array.isArray(a) ? a.filter((x): x is string => typeof x === "string") : []; }
    catch (e) { console.error("[shared-proxy] control/allow:", (e as Error).message); return []; }
  };
  // a number is good once; entries older than the time window cannot be used again anyway
  const once = (key: string, now: number): boolean => {
    for (const [k, until] of used) { if (until > now) break; used.delete(k); }
    if (used.has(key)) return false;
    used.set(key, now + 2 * MAX_SKEW_MS);
    return true;
  };

  async function forward(user: string, req: Request, url: URL, body: Uint8Array, release: () => void): Promise<{ res: Response; streaming?: boolean }> {
    const m = /^\/([a-z0-9-]+)(\/.*)$/.exec(url.pathname), side = m ? o.providers.get(m[1]) : undefined;
    if (!m || !side) return { res: refuse(404, "Path not allowed") };
    const [, id, path] = m;
    const token = tokenOf(id);
    if (!token) return { res: refuse(503, "Shared sign-in missing") };
    const admitted = side.admit({ method: req.method, path, query: url.search, body }, token.facts);
    if ("refuse" in admitted) {
      console.log(`[shared-proxy] ${user} ${id} ${req.method} ${path} refused: ${admitted.refuse}`);
      return { res: refuse(admitted.status, admitted.refuse) };
    }
    const model = admitted.model;
    const spent = model ? rationRefusal(id, side.limitGroup?.(model) ?? "") : null;
    if (spent) return { res: refuse(spent.status, spent.line) };

    const headers = new Headers({ "content-type": "application/json", "accept-encoding": "identity", authorization: token.authorization });
    for (const name of ["user-agent", "accept", ...(side.headers ?? [])]) { const v = req.headers.get(name); if (v) headers.set(name, v); }
    let res: Response;
    const upstream = new AbortController();
    try { res = await fetch(side.upstream + path + url.search, { method: "POST", headers, body: admitted.body, redirect: "manual", signal: upstream.signal }); }
    catch (e) {
      console.error(`[shared-proxy] ${id} upstream:`, (e as Error).message);
      return { res: refuse(502, "Shared plan unreachable") };
    }
    console.log(`[shared-proxy] ${user} ${id} ${req.method} ${path} ${res.status}`);
    const out = new Headers();
    for (const name of ["content-type", "retry-after"]) { const v = res.headers.get(name); if (v) out.set(name, v); }
    const secret = token.authorization.replace(/^Bearer /, "");
    // a 401 is the host's own login failing: the guest's engine must not try to sign in again
    if (res.status === 401) return { res: refuse(502, "Shared sign-in failed") };
    if (res.status >= 300 && res.status < 400) return { res: refuse(502, "Shared plan unreachable") };
    if (!res.ok || admitted.clean || !res.body) {
      const text = (await res.text()).split(secret).join("[hidden]");
      return { res: new Response(!res.ok || admitted.clean ? side.clean(path, res.status, text, token.facts) : text, { status: res.status, headers: out }) };
    }

    // The answer is read here, not by the guest's pace: a guest that hangs up is still counted. After a
    // hang-up the model is stopped as soon as the answer has said what it cost.
    let gone = false;
    let sink: ReadableStreamDefaultController<Uint8Array> | undefined;
    const client = new ReadableStream<Uint8Array>({ start(c) { sink = c; }, cancel() { gone = true; } });
    req.signal.addEventListener("abort", () => { gone = true; });
    const reader = res.body.getReader(), dec = new TextDecoder();
    void (async () => {
      let seen = "";
      try {
        for (;;) {
          if (gone && (!model || side.usage?.(seen))) { upstream.abort(); break; }
          const { done, value } = await reader.read();
          if (done) break;
          if (model) seen += dec.decode(value, { stream: true });
          if (!gone) try { sink!.enqueue(value); } catch { gone = true; }
        }
        if (!gone) sink!.close();
      } catch (e) {
        console.error(`[shared-proxy] ${id} stream:`, (e as Error).message);
        if (!gone) sink!.error(e);
      } finally {
        const usage = model ? side.usage?.(seen) : null;
        if (model && usage) record(user, id, model, usage);
        else if (model) console.error(`[shared-proxy] ${user} ${id}: an answer with no usage count`);
        release();
      }
    })();
    return { res: new Response(client.pipeThrough(redactor(secret)), { status: res.status, headers: out }), streaming: true };
  }

  async function handle(req: Request, server: ReturnType<typeof Bun.serve>): Promise<Response> {
    const url = new URL(req.url), from = server.requestIP(req)?.address ?? "";
    // for the host's health check: up, and every provider has a live token
    if (req.method === "GET" && url.pathname === "/healthz") return [...o.providers.keys()].every((id) => tokenOf(id)) ? new Response("ok") : new Response("no token", { status: 503 });
    const turnAway = (status: number, message: string) => { console.log(`[shared-proxy] ${from} refused: ${message}`); return refuse(status, message); };
    if (!sourceAllowed(from, allowed())) return turnAway(403, "Address not allowed");
    if (req.headers.get("host") !== PROXY_NAME) return turnAway(421, "Host not allowed");
    const user = req.headers.get("x-ct-guest") ?? "", time = req.headers.get("x-ct-time") ?? "", nonce = req.headers.get("x-ct-nonce") ?? "";
    const secret = secretOf(user), now = Date.now();
    // 403, not 401: the engine would try to sign in again
    if (!secret || !/^[0-9a-f]{32}$/.test(nonce)) return turnAway(403, "Guest not recognised");
    if (!(Math.abs(now - Number(time)) <= MAX_SKEW_MS) || Number(time) < started) return turnAway(403, "Request expired");
    if (Number(req.headers.get("content-length") ?? 0) > maxBody) return turnAway(413, "Request too large");
    const body = new Uint8Array(await req.arrayBuffer());
    if (body.byteLength > maxBody) return turnAway(413, "Request too large");
    if (!signatureMatches(req.headers.get("x-ct-signature") ?? "", secret, { method: req.method, path: url.pathname + url.search, body }, time, nonce)) return turnAway(403, "Guest not recognised");
    if (!once(`${user}:${nonce}`, now)) return turnAway(403, "Request already used");
    const times = (recent.get(user) ?? []).filter((t) => now - t < 60_000);
    if (times.length >= perMinute) return turnAway(429, "Too many requests");
    times.push(now);
    recent.set(user, times);
    if (!/^application\/json(;\s*charset=utf-8)?$/i.test(req.headers.get("content-type") ?? "")) return turnAway(415, "Content type not allowed");
    if ((running.get(user) ?? 0) >= concurrent) return turnAway(429, "Too many requests at once");
    running.set(user, (running.get(user) ?? 0) + 1);
    let released = false;
    const release = () => { if (!released) { released = true; running.set(user, (running.get(user) ?? 1) - 1); } };
    try {
      const { res, streaming } = await forward(user, req, url, body, release);
      if (!streaming) release();
      return res;
    } catch (e) {
      release();
      console.error("[shared-proxy] request failed:", (e as Error).message);
      return refuse(502, "Shared plan failed");
    }
  }

  const server: ReturnType<typeof Bun.serve> = Bun.serve({
    hostname: o.host, port: o.port, idleTimeout: 0, tls: o.tls,
    maxRequestBodySize: Math.max(maxBody * 4, 1 << 20),
    fetch: (req) => handle(req, server),
  });
  console.log(`[shared-proxy] listening on ${o.host}:${server.port} for ${[...o.providers.keys()].join(", ")}`);
  return { port: server.port as number, stop: () => server.stop(true) };
}
