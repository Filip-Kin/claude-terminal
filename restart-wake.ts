// restart-wake.ts — wake the chats a service restart interrupted.
//
// A restart kills every chat's CLI process. A chat that was mid-turn stopped where it was, and a
// chat that was idle but holding work (a background task, a watcher, a cron job, a scheduled
// wakeup) silently lost it. Nothing picked either up until someone sent that chat a message, so a
// restart had to wait for every chat to go idle, which on a busy box never happens.
//
// The service keeps a file of the chats in that state, rewritten whenever the set changes, and once
// more on SIGTERM. A file and not just a signal handler: systemd stops the unit with
// KillMode=control-group (the chats' CLIs die at the same moment and can flip a chat to idle before
// a handler runs), a guest container's sidecar is SIGKILLed when the container stops (ttyd is PID
// 1), and a crash or OOM sends no signal at all. On the next start each chat in the file gets a turn
// through the normal start route: RESUME_PROMPT for an interrupted turn, HOLD_PROMPT for lost
// background work. Both open with "The service hosting this conversation restarted", which the
// transcript replay and the live stream render as a notice, not as a message the user typed.
//
// Every restart that cut work off also sends a push (the /notify route -> every subscribed device),
// naming each chat and what it was running, and whether the restart was a deliberate stop (SIGTERM
// recorded in the file) or a crash / OOM kill (no signal recorded). And while running, an OOM kill
// inside the service cgroup pushes too, naming the busy chats, and the chats are told (memory.ts). 2026-11-12: four OOM kills in an hour killed
// chats and their subagents and nobody knew until a chat came back saying it had restarted.

import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { get, wakeSnapshot, wakeText } from "./app-runner";
import { crashNote, killCount, memoryWatch, readMemory, readProcs, yieldFirst } from "./memory";
import { sessionHolders } from "./session-lock";
import { armedNote } from "./self-usage";

type Snap = { convId: string; interrupted: boolean; holds: boolean; work?: string[]; cwd?: string; held?: { text: string; cid?: string }[] };
type WakeEntry = Snap & { at: number; sig?: string };

const TICK_MS = 5_000;
const START_DELAY_MS = 8_000;     // let the server finish starting before the first POST
const GAP_MS = 3_000;             // one chat at a time, so N chats do not all start their CLIs at once
const RETRIES = 4;
const RETRY_MS = 30_000;
const MAX_AGE_MS = 6 * 3600_000;  // a snapshot older than this is not "the restart that just happened"
const LOOP_GUARD_MS = 15 * 60_000;
// Wakes allowed per chat inside LOOP_GUARD_MS. After a crash one, so a chat that crashes the server
// cannot loop it. After a deliberate stop three: two deploys in a row are normal, and a skipped chat
// stays idle until a person writes to it (2026-12-06 21:02, 1702c3ce).
const MAX_WAKES = { crash: 1, stop: 3 };

function log(msg: string) { console.log(`[restart-wake] ${msg}`); }

// Which chats of the last run's file to wake. `woken` is convId -> the times it was woken (one number
// in files written before 2026-12-25); the result has the expired times dropped and this wake added.
export function pickWakes<E extends { convId: string; at: number; sig?: string }>(entries: E[], woken: Record<string, number | number[]>, now: number): { wake: E[]; skipped: E[]; stale: E[]; woken: Record<string, number[]> } {
  const recent: Record<string, number[]> = {};
  for (const [k, v] of Object.entries(woken)) { const t = [v].flat().filter((x) => now - x <= LOOP_GUARD_MS); if (t.length) recent[k] = t; }
  const wake: E[] = [], skipped: E[] = [], stale: E[] = [];
  for (const e of entries) {
    if (!e?.convId) continue;
    if (now - (e.at || 0) >= MAX_AGE_MS) stale.push(e);
    else if ((recent[e.convId]?.length || 0) >= (e.sig ? MAX_WAKES.stop : MAX_WAKES.crash)) skipped.push(e);
    else { wake.push(e); (recent[e.convId] ??= []).push(now); }
  }
  return { wake, skipped, stale, woken: recent };
}

function writeAtomic(file: string, body: string) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  writeFileSync(tmp, body);
  renameSync(tmp, file);
}

export function installRestartWake(opts: { file: string; port: number; owner: string; titleFor: (convId: string) => Promise<string | null>; tell: (convId: string, text: string) => Promise<string | null> }): void {
  const { file, port, owner, titleFor, tell } = opts;
  const notify = async (title: string, body: string, url: string, tag: string) => {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/notify`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Remote-User": owner },
        body: JSON.stringify({ title, body: body.slice(0, 500), url, tag, requireInteraction: true }),
        signal: AbortSignal.timeout(15_000),
      });
      log(`push "${title}" -> ${res.status}`);
    } catch (e) { console.error("[restart-wake] push failed", e); }
  };
  // One line per chat: its title (or short id) and what it was running.
  const describe = async (list: Snap[]) => {
    const lines: string[] = [];
    for (const e of list) {
      const t = (await titleFor(e.convId).catch(() => null)) || e.convId.slice(0, 8);
      const work = (e.work || []).filter(Boolean);
      lines.push(`${t}: ${work.length ? work.join("; ") : e.interrupted ? "mid-turn" : "background work"}`);
    }
    return lines.join("\n");
  };
  const wokenFile = file.replace(/\.json$/, "") + "-woken.json"; // convId -> ms, for the loop guard

  // --- startup: wake whoever the last run left in the file ---
  let entries: WakeEntry[] = [];
  if (existsSync(file)) {
    try { entries = JSON.parse(readFileSync(file, "utf8")) || []; } catch { /* unreadable: nothing to wake */ }
    try { unlinkSync(file); } catch { /* */ }
  }
  let woken: Record<string, number | number[]> = {};
  try { woken = JSON.parse(readFileSync(wokenFile, "utf8")) || {}; } catch { /* none */ }
  const now = Date.now();
  const picked = pickWakes(entries, woken, now);
  const { skipped, stale } = picked;
  entries = picked.wake; woken = picked.woken;
  const cutOff = [...entries, ...skipped];
  if (skipped.length) log(`not waking ${skipped.map((e) => e.convId.slice(0, 8)).join(" ")}: woken too often in ${LOOP_GUARD_MS / 60000} min (loop guard)`);
  if (stale.length) log(`not waking ${stale.map((e) => e.convId.slice(0, 8)).join(" ")}: cut off more than ${MAX_AGE_MS / 3600_000} h ago`);
  try { writeAtomic(wokenFile, JSON.stringify(woken)); } catch { /* */ }

  if (cutOff.length) {
    // No signal recorded = it died without SIGTERM. A file without `work` was written by the code before
    // these pushes existed and never recorded the signal, so it says nothing either way.
    const how = cutOff.some((e) => e.sig) || !cutOff.some((e) => "work" in e) ? "restarted" : "crashed (OOM kill or crash)";
    const notWoken = new Set(skipped.map((e) => e.convId));
    void (async () => {
      const lines = await describe(cutOff);
      const tail = notWoken.size ? `\nNot resumed (restarted too often in ${LOOP_GUARD_MS / 60000} min): ${[...notWoken].map((id) => id.slice(0, 8)).join(" ")}` : "";
      const one = cutOff.length === 1 ? "/app?c=" + encodeURIComponent(cutOff[0].convId) : "/app";
      await notify(`claude-terminal ${how}: ${cutOff.length} chat(s) cut off`, lines + tail, one, "ct-restart");
    })();
  }

  if (entries.length) {
    log(`waking ${entries.length} chat(s) interrupted by the restart`);
    const wake = async (e: WakeEntry, attempt = 1): Promise<void> => {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/app/api/start`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Remote-User": owner },
          body: JSON.stringify({ resume: e.convId, text: wakeText(e) + (!e.sig && "work" in e ? crashNote() : "") + armedNote(e.convId), cid: `restart-wake-${e.convId}-${e.at}` }),
          signal: AbortSignal.timeout(30_000),
        });
        // Another process runs it (session-lock.ts). A terminal tab: leave it. Anything else can be this
        // chat's own CLI outliving a killed server for some seconds (a guest's sidecar loop restarts in
        // 2 s and kills nothing), so it goes through the retries.
        if (res.status === 409 && sessionHolders(e.convId).some((h) => h.entrypoint === "cli")) { log(`not waking ${e.convId}: ${(await res.text()).slice(0, 200)}`); return; }
        if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
        log(`woke ${e.convId} (${e.interrupted ? "interrupted turn" : "background work"})`);
        // Messages the person sent that were held for the cut-off turn to end: they join the woken turn.
        for (const h of e.held || []) {
          const r = await fetch(`http://127.0.0.1:${port}/app/api/start`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "Remote-User": owner },
            body: JSON.stringify({ resume: e.convId, text: h.text, human: true, ...(h.cid ? { cid: h.cid } : {}) }),
            signal: AbortSignal.timeout(30_000),
          });
          if (!r.ok) console.error(`[restart-wake] held message for ${e.convId} not sent: HTTP ${r.status}`);
        }
      } catch (err) {
        if (attempt < RETRIES) { log(`wake ${e.convId} failed (${err}), retry ${attempt + 1}/${RETRIES}`); setTimeout(() => void wake(e, attempt + 1), RETRY_MS); }
        else console.error(`[restart-wake] gave up on ${e.convId}:`, err);
      }
    };
    entries.forEach((e, i) => setTimeout(() => void wake(e), START_DELAY_MS + i * GAP_MS));
  }

  // --- while running: keep the file equal to who a restart would cut off ---
  // Chats being woken right now count as interrupted until their turn actually starts, so a second
  // restart in the first seconds does not drop them.
  const pending = new Map(entries.map((e) => [e.convId, e]));
  setTimeout(() => pending.clear(), START_DELAY_MS + entries.length * GAP_MS + 60_000);
  let lastBody = "", lastIds = new Set<string>(), shrinkSeen = "";
  const current = (): Snap[] => {
    const m = new Map<string, Snap>();
    for (const e of pending.values()) m.set(e.convId, { convId: e.convId, interrupted: e.interrupted, holds: e.holds, work: e.work, cwd: e.cwd });
    for (const x of wakeSnapshot()) { const p = m.get(x.convId); m.set(x.convId, p ? { ...x, interrupted: p.interrupted || x.interrupted, holds: p.holds || x.holds, work: x.work.length ? x.work : p.work } : x); }
    return [...m.values()];
  };
  const tick = (force = false) => {
    try {
      const snap = current();
      const body = JSON.stringify(snap.map((s) => ({ ...s, at: 0 })));
      if (!force && body === lastBody) return;
      // Dropping a chat waits for a second tick showing the same: a tick that lands while a SIGTERM
      // is killing the CLIs would otherwise shrink the file just before the handler reads it.
      const ids = new Set(snap.map((x) => x.convId));
      const shrinks = [...lastIds].some((id) => !ids.has(id));
      if (shrinks && !force && shrinkSeen !== body) { shrinkSeen = body; return; }
      shrinkSeen = "";
      lastBody = body; lastIds = ids;
      if (!snap.length) { try { unlinkSync(file); } catch { /* */ } return; }
      const t = Date.now();
      writeAtomic(file, JSON.stringify(snap.map((s) => ({ ...s, at: t })), null, 2));
    } catch (e) { console.error("[restart-wake] snapshot failed", e); }
  };
  setInterval(() => tick(), TICK_MS);
  // The file's `at` must be recent when it is read, so refresh it now and then even if unchanged.
  setInterval(() => tick(true), 10 * 60_000);

  // A deliberate stop: one last write from live state (the interval may be up to TICK_MS old). The
  // previous file is not shrunk here: a chat whose CLI already died from the same SIGTERM may read
  // idle now, so the union with what was last written is kept.
  let stopping = false;
  const onSignal = (sig: string) => {
    if (stopping) return;
    stopping = true;
    try {
      let prev: Snap[] = [];
      try { prev = JSON.parse(readFileSync(file, "utf8")) || []; } catch { /* */ }
      const m = new Map<string, Snap>(prev.map((p) => [p.convId, p]));
      for (const x of current()) { const p = m.get(x.convId); m.set(x.convId, p ? { ...x, interrupted: p.interrupted || x.interrupted, holds: p.holds || x.holds, work: x.work?.length ? x.work : p.work } : x); }
      const all = [...m.values()];
      if (all.length) writeAtomic(file, JSON.stringify(all.map((s) => ({ ...s, at: Date.now(), sig })), null, 2));
      log(`${sig}: ${all.length} chat(s) to wake on start${all.length ? ": " + all.map((e) => e.convId.slice(0, 8) + (e.interrupted ? "(turn)" : "(hold)")).join(" ") : ""}`);
    } catch (e) { console.error("[restart-wake] final snapshot failed", e); }
    process.exit(0);
  };
  // --- memory (memory.ts): the chats near the limit or killed at it are told, and a person hears about a kill ---
  try {
    const say = (what: string, id: string, p: Promise<unknown>) => void p.catch((e) => console.error(`[memory] ${what} ${id}:`, e));
    const check = memoryWatch({
      now: Date.now, mem: readMemory, procs: readProcs, kills: killCount, self: process.pid, yieldFirst,
      chatId: (id) => get(id)?.id ?? id,
      running: () => new Set(current().filter((x) => x.interrupted).map((x) => x.convId)),
      holding: () => new Set(current().filter((x) => !x.interrupted && x.holds).map((x) => x.convId)),
      tell: (id, text) => { log(`memory: told ${id.slice(0, 8)}`); say("not told", id, get(id)?.inject(text) ?? Promise.resolve()); },
      revive: (id, text) => { log(`memory: ${id.slice(0, 8)} was killed, starting it again`); say("not started again", id, tell(id, text).then((why) => { if (why) throw new Error(why); })); },
      killed: (n, what) => {
        const busy = current().filter((x) => x.interrupted || x.holds);
        log(`OOM: ${n} process(es) killed. ${what}; busy: ${busy.map((b) => b.convId.slice(0, 8)).join(" ") || "none"}`);
        void (async () => {
          const lines = busy.length ? await describe(busy) : "No chat was busy.";
          await notify(`claude-terminal: ${n} process(es) killed, out of memory`, `${what}\n${lines}`, busy.length === 1 ? "/app?c=" + encodeURIComponent(busy[0].convId) : "/app", "ct-oom");
        })();
      },
    });
    setInterval(() => { try { check(); } catch (e) { console.error("[memory] check failed", e); } }, TICK_MS);
  } catch (e) { console.error("[memory] watch not started", e); }

  process.on("SIGTERM", () => onSignal("SIGTERM"));
  process.on("SIGINT", () => onSignal("SIGINT"));
}
