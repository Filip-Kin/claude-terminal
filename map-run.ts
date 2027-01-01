// How the chat map runs a program: no shell unless the caller asks for one, a deadline that also ends what
// the program started, a cap on the output and on how many run at once, and one log line per failure.

import { stackLines, STACK_LINES, type MapObject } from "./app/map-model.ts";

// #region stacks: every member as a row the page can open, newest first
// spawned: the key a subagent's transcript is read by (/app/api/spawned/transcript), in the chat `chat`.
export type MapOpen = { chat: string; artifact?: string; spawned?: string };
export type StackItem = { id: string; label: string; sub?: string; at?: number; open?: MapOpen };
// inner: a subagent, which runs inside its parent chat and is no chat of the sidebar.
// held, free: a device's; until (ms) and waiting (chats in its queue) too. weight: set where it is not worked out.
export type Stacked = Omit<MapObject, "weight" | "open" | "status"> & { status?: MapObject["status"] | "held" | "free"; weight?: number; open?: MapOpen; items?: StackItem[]; inner?: boolean; until?: number; waiting?: number;
  // numbers of what `detail.rows` and `sub` say. use: a machine's (shares of 1; disk, net bytes/s). cpu: a container's or process's, in cores.
  use?: { cpu?: number; mem?: number; disk?: number; net?: number }; cpu?: number };
export const ITEMS_MAX = 200;
// `total`: how many there are, where the list given is already cut.
export function stackOf(items: readonly StackItem[], total = items.length): { sub: string; items: StackItem[]; detail: { lines: string[] } } {
  const lines = stackLines(items.map((i) => i.label));
  if (total > STACK_LINES) lines.splice(0, lines.length - Math.min(items.length, STACK_LINES), `+${total - STACK_LINES}`);
  return { sub: String(total), items: items.slice(0, ITEMS_MAX), detail: { lines } };
}
// #endregion

export type Ran = { code: number; out: string; fail?: string }; // fail: no usable answer (not started, too slow, too much)
const MAX_BYTES = 4 * 1048576, LOGGED_MAX = 500;

// #region one line per failure
const failing = new Set<string>();
// Logs when `key` starts to fail; `ok(key)` arms it again.
export function failed(tag: string, key: string, reason: string): void {
  const id = `${tag} ${key}`;
  if (failing.has(id)) return;
  if (failing.size >= LOGGED_MAX) failing.clear();
  failing.add(id);
  console.error(`[${tag}] ${key}: ${reason}`);
}
export const ok = (tag: string, key: string): void => { failing.delete(`${tag} ${key}`); };
// #endregion

export function limiter(max: number): <T>(job: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (job) => {
    if (running >= max) await new Promise<void>((go) => waiting.push(go)); // the slot is handed on, not freed
    else running++;
    try { return await job(); }
    finally { const next = waiting.shift(); if (next) next(); else running--; }
  };
}

export async function runCommand(argv: string[], o: { timeoutMs: number; env?: Record<string, string | undefined>; maxBytes?: number }): Promise<Ran> {
  let p: ReturnType<typeof Bun.spawn<"ignore", "pipe", "ignore">>;
  try { p = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore", detached: true, ...(o.env ? { env: o.env } : {}) }); }
  catch (e) { return { code: -1, out: "", fail: (e as Error).message }; }
  const reader = p.stdout.getReader();
  let fail: string | undefined;
  // the whole process group: a program left behind by a shell or by ssh keeps the pipe open
  const stop = (why: string) => {
    fail ??= why;
    try { process.kill(-p.pid, "SIGKILL"); } catch { p.kill("SIGKILL"); } // the group is gone already
    void reader.cancel().catch((e) => console.error("[map-run] pipe not closed:", (e as Error).message));
  };
  const timer = setTimeout(() => stop(`no answer in ${o.timeoutMs} ms`), o.timeoutMs);
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > (o.maxBytes ?? MAX_BYTES)) { stop("too much output"); break; }
      parts.push(value);
    }
    const code = await p.exited;
    return fail ? { code: -1, out: "", fail } : { code, out: Buffer.concat(parts).toString("utf8") };
  } catch (e) {
    stop((e as Error).message);
    return { code: -1, out: "", fail };
  } finally { clearTimeout(timer); }
}

// A value read behind the polls: asked for at most every `everyMs`, one read at a time, the last good value
// kept while the next one runs. `poke` never waits and starts the read after the caller has gone on.
export function behind<T>(everyMs: number, load: () => Promise<T>, clock: () => number, tag: string) {
  let value: T | undefined, at = -Infinity, busy: Promise<void> | null = null, first: Promise<void> | null = null;
  const poke = (): void => {
    if (busy || clock() - at < everyMs) return;
    busy = new Promise<void>((go) => setTimeout(go, 0))
      .then(async () => { value = await load(); ok(tag, "read"); })
      .catch((e) => failed(tag, "read", (e as Error).message))
      .finally(() => { at = clock(); busy = null; });
    first ??= busy;
  };
  return { poke, get: () => value, first: () => first };
}
