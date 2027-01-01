// State of the phone: connected or not, who subscribed, who holds the lock, who waits.
// The server plug-in and the `phone` command both write it, so every change runs under a mkdir mutex.
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { alive, otherCopy } from "./copy.ts";

export type Settings = { laptop: string; serial: string };
// wake: the owner is an app chat, so a message can be sent to it. A command-line owner polls instead.
// copy: which process of that chat (copy.ts). Unknown for the bot, a timer and a terminal: then the owner alone decides.
export type Waiter = { owner: string; wake: boolean; minutes: number; note: string; copy?: string };
export type Lock = Waiter & { since: number; until: number };
export type Sub = { chat: string; once: boolean; note: string };
export type Msg = { id: string; chat: string; text: string; tries: number };
export type State = { connected: boolean; changedAt: number; lock: Lock | null; queue: Waiter[]; subs: Sub[]; outbox: Msg[] };

export const DEFAULT_MIN = 15, MAX_MIN = 60;
// The lock file sessions used before this plug-in. Ours is written there too, and another one's is honoured.
export const LEGACY = process.env.PHONE_LEGACY || "/tmp/phone-screen.lock", LEGACY_MARK = "phone-plugin ", LEGACY_MS = 60 * 60_000;

export const empty = (): State => ({ connected: false, changedAt: 0, lock: null, queue: [], subs: [], outbox: [] });
export const clock = (t: number): string => new Date(t).toTimeString().slice(0, 5);
export const clampMin = (m: unknown): number => Math.min(MAX_MIN, Math.max(1, Math.round(Number(m) || DEFAULT_MIN)));

// The text of a lock somebody wrote by hand, while it is younger than an hour.
export function foreignLock(file = LEGACY, now = Date.now()): string | null {
  try {
    if (now - statSync(file).mtimeMs > LEGACY_MS) return null;
    const text = readFileSync(file, "utf8").trim();
    return text.startsWith(LEGACY_MARK) ? null : text.slice(0, 200) || "unnamed";
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error("[plugin phone] legacy lock read failed:", e);
    return null;
  }
}
function mirror(lock: Lock | null, file: string): void {
  try {
    if (foreignLock(file)) return;
    if (lock) writeFileSync(file, `${LEGACY_MARK}${lock.owner} ${lock.note} until ${clock(lock.until)}\n`);
    else if (existsSync(file) && readFileSync(file, "utf8").startsWith(LEGACY_MARK)) unlinkSync(file);
  } catch (e) { console.error("[plugin phone] legacy lock write failed:", e); }
}

export function read(dir: string): State {
  try { return { ...empty(), ...JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) }; }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error("[plugin phone] state read failed:", e);
    return empty();
  }
}
export function mutate<T>(dir: string, fn: (s: State, foreign: string | null) => T, legacy = LEGACY): T {
  const mutex = join(dir, "state.mutex");
  for (let i = 0; ; i++) {
    try { mkdirSync(mutex); break; }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || i > 400) throw e;
      try { if (Date.now() - statSync(mutex).mtimeMs > 10_000) rmdirSync(mutex); } catch { /* released meanwhile */ }
      Bun.sleepSync(10);
    }
  }
  try {
    const s = read(dir);
    const out = fn(s, foreignLock(legacy));
    const tmp = join(dir, "state.json.tmp");
    writeFileSync(tmp, JSON.stringify(s));
    renameSync(tmp, join(dir, "state.json"));
    mirror(s.lock, legacy);
    return out;
  } finally { rmdirSync(mutex); }
}

function post(s: State, chat: string, text: string): void {
  s.outbox.push({ id: crypto.randomUUID(), chat, text, tries: 0 });
}
const grant = (s: State, w: Waiter, now: number): Lock => (s.lock = { ...w, since: now, until: now + w.minutes * 60_000 });

// Ends an expired lock and hands a free phone to the first in line.
export function advance(s: State, foreign: string | null, now = Date.now()): void {
  if (s.lock && s.lock.until <= now) {
    if (s.lock.wake) post(s, s.lock.owner, `Phone lock expired at ${clock(s.lock.until)}. Stop using the phone, or take it again with phone_lock.`);
    s.lock = null;
  }
  if (s.lock || foreign || !s.connected) return;
  const next = s.queue.shift();
  if (!next) return;
  const lock = grant(s, next, now);
  if (next.wake) post(s, next.owner, `Your turn on the phone: the lock is yours until ${clock(lock.until)}${next.note ? ` (${next.note})` : ""}. Check the screen before you tap. Call phone_unlock when done.`);
}

export function acquire(s: State, foreign: string | null, w: Waiter, now = Date.now(), living = alive): string {
  const had = s.lock?.owner === w.owner && s.lock.until > now, sent = s.outbox.length;
  advance(s, foreign, now);
  if (s.lock && otherCopy(s.lock, w.owner, w.copy, living)) return `Refused: held by another copy of this chat until ${clock(s.lock.until)}.`;
  if (otherCopy(s.queue.find((q) => q.owner === w.owner), w.owner, w.copy, living)) return "Refused: another copy of this chat is in line.";
  if (!had && s.lock?.owner === w.owner) { // it was first in line: this answer says so, no message
    s.outbox.splice(sent);
    if (w.copy && living(w.copy)) s.lock.copy = w.copy;
    return `Lock is yours until ${clock(s.lock.until)}.`;
  }
  if (s.lock?.owner === w.owner) {
    s.lock.until = now + w.minutes * 60_000;
    if (w.copy && living(w.copy)) s.lock.copy = w.copy;
    return `Lock renewed until ${clock(s.lock.until)}.`;
  }
  const at = s.queue.findIndex((q) => q.owner === w.owner);
  if (at < 0) s.queue.push(w); else s.queue[at] = w;
  if (!s.lock && !foreign && s.connected && s.queue[0].owner === w.owner) {
    s.queue.shift();
    return `Lock is yours until ${clock(grant(s, w, now).until)}.`;
  }
  const why = !s.connected ? "phone not connected" : s.lock ? `held by ${s.lock.owner} until ${clock(s.lock.until)}` : foreign ? `held outside this plug-in: ${foreign}` : "others are first";
  return `Queued, number ${s.queue.findIndex((q) => q.owner === w.owner) + 1}: ${why}.`;
}

export function release(s: State, foreign: string | null, owner: string, now = Date.now(), copy?: string, living = alive): string {
  if (otherCopy(s.lock, owner, copy, living) || otherCopy(s.queue.find((q) => q.owner === owner), owner, copy, living)) return "Refused: it belongs to another copy of this chat.";
  const held = s.lock?.owner === owner, queued = s.queue.some((q) => q.owner === owner);
  if (held) s.lock = null;
  s.queue = s.queue.filter((q) => q.owner !== owner);
  advance(s, foreign, now);
  return held ? "Lock released." : queued ? "Left the queue." : "No lock and no place in the queue.";
}

export function presence(s: State, foreign: string | null, connected: boolean, now = Date.now()): void {
  if (s.connected === connected) return;
  s.connected = connected;
  s.changedAt = now;
  if (!connected) {
    if (s.lock?.wake) post(s, s.lock.owner, `Phone disconnected from the laptop at ${clock(now)}. You keep the lock until ${clock(s.lock.until)}.`);
    return;
  }
  advance(s, foreign, now);
  for (const sub of s.subs) {
    const turn = s.lock ? `Lock: ${s.lock.owner === sub.chat ? "yours" : s.lock.owner} until ${clock(s.lock.until)}.` : foreign ? `Lock: ${foreign}.` : "Lock: free. Take it with phone_lock before you use the phone.";
    post(s, sub.chat, `Phone connected to the laptop at ${clock(now)}. ${turn}${sub.note ? ` Your note: ${sub.note}` : ""}`);
  }
  s.subs = s.subs.filter((x) => !x.once);
}

export function summary(s: State, foreign: string | null, me?: string): string {
  const who = (o: string) => (o === me ? `${o} (you)` : o);
  return [
    `Phone: ${s.connected ? "connected" : "not connected"}${s.changedAt ? ` since ${clock(s.changedAt)}` : ""}`,
    `Lock: ${s.lock ? `${who(s.lock.owner)} until ${clock(s.lock.until)}${s.lock.note ? ` (${s.lock.note})` : ""}` : foreign ? `outside: ${foreign}` : "free"}`,
    `Queue: ${s.queue.map((q) => who(q.owner)).join(", ") || "empty"}`,
    `Subscribed: ${s.subs.map((x) => who(x.chat)).join(", ") || "none"}`,
  ].join("\n");
}

// A Bash command that drives this phone over adb. Listing devices is always fine.
export function drivesPhone(command: string, set: Settings): boolean {
  if (!/\badb\b/.test(command)) return false;
  const host = set.laptop.split("@").pop()!;
  if (!command.includes(host) && !command.includes(set.serial)) return false;
  return /\badb\b(?:\s+(?:-s\s+\S+|-d|-e))*\s+(?!devices\b|track-devices\b|version\b|mdns\b)[a-z]/.test(command);
}

// `adb track-devices` output: 4 hex digits of length, then that many bytes of "serial\tstate" lines.
export function parseTrack(buf: string, serial: string): { seen: boolean[]; rest: string } {
  const seen: boolean[] = [];
  while (buf.length >= 4) {
    const n = parseInt(buf.slice(0, 4), 16);
    if (!/^[0-9a-fA-F]{4}$/.test(buf.slice(0, 4))) return { seen, rest: "" };
    if (buf.length < 4 + n) break;
    seen.push(buf.slice(4, 4 + n).split("\n").some((l) => { const [id, state] = l.split("\t"); return id === serial && state === "device"; }));
    buf = buf.slice(4 + n);
  }
  return { seen, rest: buf };
}
