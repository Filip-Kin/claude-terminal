// The shared plan proxy, guest half (plugins.ts SharedProxy): one of these runs per guest, in a
// container of its own with no network (shared-proxy-host.ts). It answers on a Unix socket in a folder
// that only this guest's container has, so the socket is the guest's identity. It decides what the guest
// may ask (the plug-in's allow-list), how much, and what of the answer it sees, and passes the call on
// through a second socket to the sender (shared-proxy-send.ts), which holds the access token. Nothing
// here ever holds a token. The guest is treated as hostile: whatever it does to this process, it does
// to its own.
// This file and what it imports are the whole image: keep its imports few.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ProxySide, ProxyUsage } from "./plugins.ts";
import { tooManyValues } from "./shared-proxy-schema.ts";
import { STALE_MS, trackOf, type ProviderState } from "./provider-track.ts";
import { sharedUsageFile } from "./providers.ts";
import { RATION_DIR, hhmmDetroit, rationLine } from "./ration.ts";

export const USER_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
export const MAX_BODY = 16 << 20;
export const SMALL_BODY = 64 << 10, MAX_VALUES = 300_000;
const DAY_MS = 86_400_000;
const STREAM_IDLE_MS = 5 * 60_000, BODY_MS = 60_000;
const RESERVED_OUTPUT = 16_000; // tokens a call is booked for before its answer says what it wrote
const OVER = 1.5; // times the guest's limit: where a call is not started, and a running answer is stopped
const MAX_EVENT = 32 << 20; // one event of an answer, and what may wait for a guest that does not read

export type ProxyOptions = {
  user: string;
  providers: Map<string, ProxySide>;
  socket: string; // where the guest calls
  sendSocket: string; // the sender's socket for this guest
  controlDir: string; // revoked
  factsDir: string; // <provider>.json
  guestPoints: number; // estimated points of the weekly limit this guest may use in 24 hours
  fiveHourStop: number; // percent of the 5-hour limit at which guests stop
  maxBodyBytes?: number;
  maxBytesAtOnce?: number;
  perMinute?: number;
  concurrent?: number;
};

// #region what the host writes for us
const read = (file: string): string | null => {
  try { return readFileSync(file, "utf8"); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error(`[shared-proxy] ${file}:`, (e as Error).message);
    return null;
  }
};
// Throws when the file is there and cannot be read: then nobody gets in.
export function revokedIn(controlDir: string): string[] {
  const file = join(controlDir, "revoked");
  let text = "";
  try { text = readFileSync(file, "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  return text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
}
export function factsOf(dir: string, provider: string): Record<string, string> | null {
  const text = read(join(dir, `${provider}.json`));
  if (!text) return null;
  try { return JSON.parse(text) as Record<string, string>; }
  catch (e) { console.error(`[shared-proxy] facts of ${provider}:`, (e as Error).message); return null; }
}
type Refusal = { line: string; status: number };
// For a guest the ration fails closed: no fresh state, no call. (The owner's own chats do not.)
export function rationRefusal(provider: string, group: string, fiveHour: boolean, fiveHourStop: number, now = Date.now()): Refusal | null {
  const closed = { line: "Ration state unavailable", status: 503 };
  let state: ProviderState;
  try { state = JSON.parse(readFileSync(join(process.env.CT_RATION_DIR || RATION_DIR, `provider-${provider}.json`), "utf8")) as ProviderState; }
  catch (e) { console.error(`[shared-proxy] ration of ${provider}:`, (e as Error).message); return closed; }
  const age = now - Date.parse(state.computedAt), week = state.groups?.[group];
  if (!(age <= STALE_MS && age >= -60_000) || typeof week?.utilization !== "number") return closed;
  const track = trackOf(state, group, now);
  if (track?.spent) return { line: rationLine(track), status: 429 };
  if (!fiveHour) return null;
  const w = state.fiveHour?.[group];
  if (typeof w?.utilization !== "number") return closed;
  const resets = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
  if (w.utilization < fiveHourStop || resets <= now) return null;
  return { line: `5-hour limit held back for guests${resets ? ` · next at ${hhmmDetroit(new Date(resets))}` : ""}`, status: 429 };
}
// #endregion

// #region this guest's own limit
type Spent = { t: number; points: number };
type Open = Spent & { model: string; usage: ProxyUsage };
// What this guest used in the last 24 hours, in estimated points. A call is written down before it is
// sent, at what its request alone could cost, and corrected by its answer: a guest that kills this
// process in the middle of a call has paid the estimate.
export class Ledger {
  private done: Spent[] = [];
  private open = new Map<string, Open>();
  // unfinished: called for each call the process before this one did not live to finish
  constructor(private file: string, unfinished: (model: string, usage: ProxyUsage) => void = () => {}) {
    const text = read(file);
    if (!text) return;
    const old = JSON.parse(text) as { done: Spent[]; open: Open[] }; // unreadable: do not start, do not forget
    this.done = [...old.done, ...old.open.map(({ t, points }) => ({ t, points }))].sort((a, b) => a.t - b.t);
    this.save();
    for (const o of old.open) unfinished(o.model, o.usage);
  }
  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(`${this.file}.tmp`, JSON.stringify({ done: this.done, open: [...this.open.values()] }), { mode: 0o644 });
    renameSync(`${this.file}.tmp`, this.file);
  }
  used(now = Date.now()): number {
    this.done = this.done.filter((s) => now - s.t < DAY_MS);
    return [...this.done, ...this.open.values()].reduce((n, s) => n + s.points, 0);
  }
  // Only what is over: calls still running can turn out cheaper.
  settled(now = Date.now()): number { return this.used(now) - [...this.open.values()].reduce((n, s) => n + s.points, 0); }
  // A running call that has cost more than it was booked for.
  raise(id: string, points: number, usage: ProxyUsage): void {
    const s = this.open.get(id);
    if (!s || points <= s.points) return;
    const step = points - s.points;
    Object.assign(s, { points, usage });
    if ((this.unsaved += step) > 0.1) { this.unsaved = 0; try { this.save(); } catch (e) { console.error("[shared-proxy] ledger not written:", (e as Error).message); } }
  }
  private unsaved = 0;
  // When enough of it is a day old, or now.
  nextAt(cap: number, now = Date.now()): number {
    let used = this.used(now);
    for (const s of this.done) { if (used < cap) break; used -= s.points; if (used < cap) return s.t + DAY_MS; }
    return now;
  }
  begin(points: number, model: string, usage: ProxyUsage, now = Date.now()): string {
    const id = crypto.randomUUID();
    this.open.set(id, { t: now, points, model, usage });
    try { this.save(); } catch (e) { this.open.delete(id); throw e; }
    return id;
  }
  settle(id: string, points: number | null): void {
    const s = this.open.get(id);
    if (!s) return;
    this.open.delete(id);
    if (points !== 0) this.done.push({ t: s.t, points: points ?? s.points });
    try { this.save(); } catch (e) { console.error("[shared-proxy] ledger not written:", (e as Error).message); }
  }
}
export const ledgerFile = (user: string, provider: string): string => join(dirname(sharedUsageFile(user, provider)), `${provider}.ledger.json`);

function record(user: string, provider: string, model: string, u: ProxyUsage): void {
  const file = sharedUsageFile(user, provider);
  const row = {
    type: "assistant", timestamp: new Date().toISOString(),
    message: { id: `msg_${crypto.randomUUID()}`, model, usage: { input_tokens: u.input, output_tokens: u.output, cache_read_input_tokens: u.cacheRead, cache_creation_input_tokens: 0 } },
  };
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, JSON.stringify(row) + "\n", { mode: 0o644 });
  } catch (e) { console.error(`[shared-proxy] usage of ${user} not written:`, (e as Error).message); }
}
// #endregion

// #region answers
// Server-sent events, one at a time: `name` is the event line, `data` the parsed JSON.
export class EventReader {
  private buf = "";
  private dec = new TextDecoder();
  push(chunk?: Uint8Array): { name: string; data: unknown }[] {
    this.buf += chunk ? this.dec.decode(chunk, { stream: true }) : this.dec.decode() + "\n\n";
    if (this.buf.length > MAX_EVENT) throw new Error("answer event too large");
    const parts = this.buf.split(/\r?\n\r?\n/);
    this.buf = parts.pop() ?? "";
    return parts.flatMap((p) => {
      const lines = p.split(/\r?\n/), data = lines.filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("\n");
      const name = lines.find((l) => l.startsWith("event:"))?.slice(6).trim() ?? "";
      if (!data.trim()) return [];
      try { return [{ name: /^[\w.-]{1,80}$/.test(name) ? name : "", data: JSON.parse(data) as unknown }]; }
      catch { return []; } // not JSON: the guest does not get it
    });
  }
}
// #endregion

// One short line, in the shape the engine reads an API error from.
const refuse = (status: number, message: string, headers?: Record<string, string>) => Response.json({ error: { code: status, message } }, { status, headers });
const HEADER_VALUE = /^[\x20-\x7e]{1,400}$/;

export type SharedProxyServer = { stop: () => void };
export function startSharedProxy(o: ProxyOptions): SharedProxyServer {
  if (!USER_RE.test(o.user)) throw new Error("no guest name");
  const { user } = o, maxBody = o.maxBodyBytes ?? MAX_BODY, maxAtOnce = o.maxBytesAtOnce ?? 2 * MAX_BODY, perMinute = o.perMinute ?? 240, concurrent = o.concurrent ?? 8;
  const ledgers = new Map([...o.providers.keys()].map((id) => [id, new Ledger(ledgerFile(user, id), (model, usage) => record(user, id, model, usage))]));
  let recent: number[] = [], running = 0, bytes = 0;
  const log = (what: string) => console.log(`[shared-proxy] ${user} ${what}`);

  async function forward(req: Request, url: URL, body: Uint8Array, release: () => void): Promise<{ res: Response; streaming?: boolean }> {
    const m = /^\/([a-z0-9-]+)(\/.*)$/.exec(url.pathname), side = m ? o.providers.get(m[1]) : undefined;
    if (!m || !side) return { res: refuse(404, "Path not allowed") };
    const [, id, path] = m, full = path + url.search;
    if (req.method !== "POST" || !side.paths.includes(full)) { log(`${id} path refused: ${JSON.stringify(full.slice(0, 120))}`); return { res: refuse(403, "Path not allowed") }; }
    if (side.small?.includes(full) && body.byteLength > SMALL_BODY) return { res: refuse(413, "Request too large") };
    if (tooManyValues(body, MAX_VALUES)) return { res: refuse(413, "Request too complex") };
    const facts = factsOf(o.factsDir, id);
    if (!facts) return { res: refuse(503, "Shared sign-in missing") };
    const admitted = side.admit({ method: req.method, path, query: url.search, body }, facts);
    if ("refuse" in admitted) { log(`${id} ${path} refused: ${JSON.stringify(admitted.refuse)}`); return { res: refuse(admitted.status, admitted.refuse) }; }

    // #region may this guest use the plan now
    const { model } = admitted, ledger = ledgers.get(id)!;
    const estimate: ProxyUsage = { input: admitted.input ?? Math.ceil(admitted.body.length / 4), output: RESERVED_OUTPUT, cacheRead: 0 };
    let entry: string | undefined;
    if (model) {
      const spent = rationRefusal(id, side.limitGroup?.(model) ?? "", !!side.fiveHour, o.fiveHourStop);
      if (spent) return { res: refuse(spent.status, spent.line) };
      if (ledger.settled() >= o.guestPoints) return { res: refuse(429, `Guest limit reached · next at ${hhmmDetroit(new Date(ledger.nextAt(o.guestPoints)))}`) };
      if (ledger.used() >= o.guestPoints) return { res: refuse(429, "Too many requests at once") };
      // none of it from the cache, and a long answer
      const booked = side.points(model, estimate);
      if (ledger.used() + booked > o.guestPoints * OVER) return { res: refuse(429, ledger.settled() < ledger.used() ? "Too many requests at once" : "Request too large for the guest limit") };
      try { entry = ledger.begin(booked, model, estimate); }
      catch (e) { console.error("[shared-proxy] ledger not written:", (e as Error).message); return { res: refuse(503, "Usage not recorded") }; }
    }
    const book = (usage: ProxyUsage | null) => {
      if (!model || !entry) return;
      if (!usage) console.error(`[shared-proxy] ${user} ${id}: an answer with no usage count, booked at its estimate`);
      record(user, id, model, usage ?? estimate);
      ledger.settle(entry, usage ? side.points(model, usage) : null);
    };
    // #endregion

    const headers = new Headers({ "content-type": "application/json" });
    for (const name of ["user-agent", "accept", ...(side.headers ?? [])]) { const v = req.headers.get(name); if (v && HEADER_VALUE.test(v)) headers.set(name, v); }
    const upstream = new AbortController();
    let res: Response;
    try { res = await fetch(`http://sender/${id}${full}`, { method: "POST", headers, body: admitted.body, redirect: "manual", signal: upstream.signal, unix: o.sendSocket }); }
    catch (e) {
      console.error(`[shared-proxy] ${id} sender:`, (e as Error).message);
      book(null);
      return { res: refuse(502, "Shared plan unreachable") };
    }
    log(`${id} ${path} ${res.status}`);
    const retry = res.headers.get("retry-after"), out: Record<string, string> = retry && /^\d{1,6}$/.test(retry) ? { "retry-after": retry } : {};
    if (!res.ok || !admitted.stream || !res.body) {
      const text = await res.text();
      if (!res.ok) { if (entry) ledger.settle(entry, 0); } // refused by the API: nothing was used
      else if (model) { let answer: unknown = null; try { answer = JSON.parse(text); } catch { /* counted at the estimate */ } book(side.usage(answer)); }
      if (res.headers.get("x-ct-own")) return { res: new Response(text, { status: res.status, headers: { "content-type": "application/json" } }) };
      return { res: new Response(side.clean(path, res.status, text, facts), { status: res.status, headers: { ...out, "content-type": "application/json" } }) };
    }

    // The answer is read here, not by the guest's pace. A guest that hangs up stops the model and is
    // counted all the same.
    let gone = false;
    let sink: ReadableStreamDefaultController<Uint8Array> | undefined;
    const client = new ReadableStream<Uint8Array>({ start(c) { sink = c; }, cancel() { gone = true; } }, new ByteLengthQueuingStrategy({ highWaterMark: 1 << 20 }));
    req.signal.addEventListener("abort", () => { gone = true; });
    const reader = res.body.getReader(), events = new EventReader(), enc = new TextEncoder();
    void (async () => {
      let usage: ProxyUsage | null = null, written = 0, ended = false;
      // Only an answer that came to its end has a final count. Of any other: the most of what was booked,
      // counted and written, so a hang-up just before the end hides nothing the guest has read.
      const sofar = (least: ProxyUsage): ProxyUsage => ({ input: Math.max(usage ? usage.input : least.input, 0), output: Math.max(usage?.output ?? 0, Math.ceil(written / 4), least.output), cacheRead: usage?.cacheRead ?? 0 });
      let idle: ReturnType<typeof setTimeout> | undefined;
      const wait = () => { clearTimeout(idle); idle = setTimeout(() => upstream.abort(new Error("no data for 5 minutes")), STREAM_IDLE_MS); };
      try {
        for (;;) {
          if (gone) { upstream.abort(); break; }
          wait();
          const { done, value } = await reader.read();
          for (const e of events.push(done ? undefined : value)) {
            usage = side.usage(e.data) ?? usage;
            written += side.written?.(e.data) ?? 0;
            if (model && entry) { const now = sofar({ input: estimate.input, output: 0, cacheRead: 0 }); ledgers.get(id)!.raise(entry, side.points(model, now), now); }
            const kept = gone ? undefined : side.event(path, e.data, facts);
            if (kept === undefined) continue;
            try { sink!.enqueue(enc.encode(`${e.name ? `event: ${e.name}\n` : ""}data: ${JSON.stringify(kept)}\n\n`)); } catch { gone = true; }
            if ((sink!.desiredSize ?? 0) < -MAX_EVENT) { gone = true; sink!.error(new Error("not read")); }
          }
          if (done) { ended = true; break; }
          // an answer that runs far past the limit is stopped, not only the next one
          if (model && ledgers.get(id)!.used() >= o.guestPoints * OVER) {
            log(`${id} stopped at the guest limit`);
            upstream.abort();
            if (!gone) sink!.enqueue(enc.encode(`data: ${JSON.stringify({ error: { code: 429, message: "Guest limit reached" } })}\n\n`));
            break;
          }
        }
        if (!gone) sink!.close();
      } catch (e) {
        console.error(`[shared-proxy] ${id} stream:`, (e as Error).message);
        upstream.abort();
        if (!gone) sink!.error(e);
      } finally {
        clearTimeout(idle);
        book(ended && usage ? { ...usage, output: Math.max(usage.output, Math.ceil(written / 4)) } : sofar(estimate));
        release();
      }
    })();
    return { res: new Response(client, { status: res.status, headers: { ...out, "content-type": "text/event-stream" } }), streaming: true };
  }

  async function handle(req: Request, server: ReturnType<typeof Bun.serve>): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === "GET" && url.pathname === "/healthz") return new Response("ok");
    // the connection ends with a refusal, so a body that was not read is not read later either
    const turnAway = (status: number, message: string) => { log(`refused: ${message}`); return refuse(status, message, { connection: "close" }); };
    try { if (revokedIn(o.controlDir).includes(user)) return turnAway(403, "Guest not allowed"); }
    catch (e) { console.error("[shared-proxy] revoked:", (e as Error).message); return turnAway(403, "Guest list not readable"); }
    const now = Date.now();
    recent = recent.filter((t) => now - t < 60_000);
    if (recent.length >= perMinute) return turnAway(429, "Too many requests");
    recent.push(now);
    if (!/^application\/json(;\s*charset=utf-8)?$/i.test(req.headers.get("content-type") ?? "")) return turnAway(415, "Content type not allowed");
    // the size is known and set aside before a byte of it is read
    const size = req.headers.get("content-length") ?? "";
    if (!/^\d{1,12}$/.test(size)) return turnAway(411, "Request size missing");
    if (Number(size) > maxBody) return turnAway(413, "Request too large");
    if (running >= concurrent || bytes + Number(size) > maxAtOnce) return turnAway(429, "Too many requests at once");
    running++; bytes += Number(size);
    let released = false;
    const release = () => { if (!released) { released = true; running--; bytes -= Number(size); } };
    try {
      const late = Symbol();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const got = await Promise.race([req.arrayBuffer(), new Promise<typeof late>((r) => { timer = setTimeout(() => r(late), BODY_MS); })]);
      clearTimeout(timer);
      if (got === late) { release(); return turnAway(408, "Request too slow"); }
      server.timeout(req, 0); // an answer may think for minutes; the stream has its own limit
      const { res, streaming } = await forward(req, url, new Uint8Array(got as ArrayBuffer), release);
      if (!streaming) release();
      return res;
    } catch (e) {
      release();
      console.error("[shared-proxy] request failed:", (e as Error).message);
      return refuse(502, "Shared plan failed");
    }
  }

  if (existsSync(o.socket)) unlinkSync(o.socket); // left by the container before this one
  const server: ReturnType<typeof Bun.serve> = Bun.serve({ unix: o.socket, idleTimeout: 30, maxRequestBodySize: maxBody * 4, fetch: (req: Request) => handle(req, server) } as never);
  chmodSync(o.socket, 0o666); // the guest's server has another uid; the folder decides who reaches it
  log(`listening for ${[...o.providers.keys()].join(", ")}`);
  return { stop: () => { server.stop(true); } };
}
