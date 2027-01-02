// The pre-load: the most recent chats read into the copy on this device before they are opened. It is the
// least urgent thing the page does. A chat or transcript the person opens always wins: nothing is read while
// one is on its way, and what was being read for later is dropped. The reading, parsing, folding and storing
// happen in a worker (preload-worker.ts), so none of it holds a frame.
import * as offline from "./offline";

export const LIMITS = {
  chats: 3,                // the most recent ones
  bytes: 10_000_000,       // of history read per page load, all chats together
  afterStart: 5_000,       // not while the page is coming up
  afterInput: 2_000,       // not under a moving pointer or typing
  afterLoad: 2_000,        // not straight after something was opened
  again: 1_000,            // how soon a held-back run looks again
};

export type Conn = { saveData?: boolean; type?: string };
// A link that is paid for by the byte, where the browser says so.
export const metered = (c: Conn | undefined = (globalThis.navigator as { connection?: Conn } | undefined)?.connection): boolean => !!c && (c.saveData === true || c.type === "cellular");

// One chat being read. `used`: bytes read so far; `abort` drops the request and whatever was not stored.
export type Job = { done: Promise<void>; used: () => number; abort: () => void };
export type Deps = {
  now: () => number;                                 // ms since the page began
  later: (fn: () => void, ms: number) => unknown;
  cancel: (t: unknown) => void;
  metered: () => boolean;
  blocked: () => boolean;                            // offline, hidden, or a turn is running
  held: (id: string) => boolean;                     // open, or in memory already
  read: (id: string, budget: number) => Job;
};

export class Preloader {
  private queue: string[] = [];
  private job: { id: string; job: Job } | null = null;
  private timer: unknown = null;
  private loads = 0;
  private lastInput = -Infinity;
  private lastLoad = -Infinity;
  private spent = 0;
  private deps: Deps | null = null;

  start(ids: string[], deps: Deps): void {
    this.deps = deps;
    this.queue = deps.metered() ? [] : ids.slice(0, LIMITS.chats).filter((id) => id !== this.job?.id);
    this.next();
  }
  get loading(): boolean { return this.loads > 0; }
  // Something a person opened is on its way. The return says it arrived (or failed).
  opening(): () => void {
    this.loads++;
    this.drop();
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      this.loads--;
      if (this.deps) this.lastLoad = this.deps.now();
      this.next();
    };
  }
  input(): void { if (this.deps) this.lastInput = this.deps.now(); }
  // How long until a read may begin.
  private wait(d: Deps): number {
    return Math.max(LIMITS.afterStart, this.lastInput + LIMITS.afterInput, this.lastLoad + LIMITS.afterLoad) - d.now();
  }
  private drop(): void {
    if (!this.job) return;
    const { id, job } = this.job;
    this.job = null;
    this.spent += job.used();
    job.abort();
    this.queue.unshift(id);
  }
  private next(): void {
    const d = this.deps;
    if (!d) return;
    if (this.timer !== null) { d.cancel(this.timer); this.timer = null; }
    if (this.job || this.loads > 0 || !this.queue.length) return; // the release of the last load comes back here
    if (d.metered() || this.spent >= LIMITS.bytes) { this.queue = []; return; }
    const wait = d.blocked() ? LIMITS.again : this.wait(d);
    if (wait > 0) { this.timer = d.later(() => { this.timer = null; this.next(); }, wait); return; }
    const id = this.queue.shift()!;
    if (d.held(id)) { this.next(); return; }
    const job = d.read(id, LIMITS.bytes - this.spent);
    this.job = { id, job };
    void job.done.catch((e: unknown) => console.error("[preload]", id, e)).then(() => {
      if (this.job?.job !== job) return; // dropped
      this.job = null;
      this.spent += job.used();
      this.next();
    });
  }
}
export const preload = new Preloader();

declare const process: { env: Record<string, string | undefined> };
// #region the worker
export type Ask = { id: string; budget: number; ctxMax: number };
export type Said = { bytes: number; over?: boolean; done?: boolean; saved?: string; cur?: string; error?: string };
const workerUrl = (): string => { try { return process.env.PRELOAD_WORKER ?? ""; } catch { return ""; } }; // set by app/build.ts

// A chat that did not fit is not asked for again with that much or less: it only grows, and each try reads
// the allowance for nothing (31 MB was the most recent chat here).
const LONG = "ct-long:";
export const knownTooLong = (id: string, budget: number): boolean => { try { return Number(localStorage.getItem(LONG + id) ?? 0) >= budget; } catch { return false; } };
export const rememberTooLong = (id: string, budget: number): void => { try { localStorage.setItem(LONG + id, String(budget)); } catch { /* no storage: asked again next load */ } };

// One worker per chat: ending it is what aborts the request and any write half made.
export function readInWorker(ask: Ask): Job {
  if (knownTooLong(ask.id, ask.budget)) return { done: Promise.resolve(), used: () => 0, abort: () => {} };
  const url = workerUrl();
  let bytes = 0, worker: Worker | null = null, end = () => {};
  const done = new Promise<void>((resolve, reject) => {
    if (!url) { resolve(); return; }
    end = () => { worker?.terminate(); worker = null; resolve(); };
    worker = new Worker(url, { type: "module" });
    worker.onmessage = (e: MessageEvent<Said>) => {
      const m = e.data;
      bytes = m.bytes;
      if (m.saved) offline.setCursorHint(m.saved, m.cur);
      if (m.over) rememberTooLong(ask.id, ask.budget);
      if (m.error) console.error("[preload]", ask.id, m.error);
      if (m.done) end();
    };
    worker.onerror = (e) => { worker?.terminate(); reject(new Error(e.message || "worker not started")); };
    worker.postMessage(ask);
  });
  return { done, used: () => bytes, abort: () => end() };
}
// #endregion
