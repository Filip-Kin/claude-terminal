// Keeps `adb track-devices` open on the laptop over ssh, and sends the messages the state holds.
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { advance, mutate, parseTrack, presence, read, type Msg, type Settings } from "./core.ts";

// A shorter gap is an adb restart or a loose plug, not a disconnect.
const GONE_MS = 30_000, RETRY_MS = 15_000, TICK_MS = 5_000, TRIES = 60;
export type Send = (msg: Msg) => Promise<void>;

export function startWatch(dir: string, set: Settings, send: Send, log: (...a: unknown[]) => void): () => void {
  let stopped = false, proc: ReturnType<typeof Bun.spawn> | null = null;
  let gone: ReturnType<typeof setTimeout> | null = null, retry: ReturnType<typeof setTimeout> | null = null;
  const seen = (on: boolean) => {
    if (on) {
      if (gone) clearTimeout(gone);
      gone = null;
      mutate(dir, (s, f) => presence(s, f, true));
    } else if (!gone && read(dir).connected) {
      gone = setTimeout(() => { gone = null; mutate(dir, (s, f) => presence(s, f, false)); }, GONE_MS);
    }
  };
  let lastError = "";
  const connect = async () => {
    const p = Bun.spawn(["ssh", "-n", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", set.laptop, "adb", "track-devices"], { stdout: "pipe", stderr: "pipe" });
    proc = p;
    let buf = "";
    const dec = new TextDecoder();
    for await (const chunk of p.stdout) {
      const r = parseTrack(buf + dec.decode(chunk), set.serial);
      buf = r.rest;
      for (const on of r.seen) seen(on);
      lastError = "";
    }
    const error = (await new Response(p.stderr).text()).trim().slice(-200) || `exit ${await p.exited}`;
    if (stopped) return;
    if (error !== lastError) log("laptop link lost:", error); // a sleeping laptop: one line, not one every 15 s
    lastError = error;
    seen(false);
    retry = setTimeout(run, RETRY_MS);
  };
  const run = () => void connect().catch((e) => { log("watcher failed:", e); if (!stopped) retry = setTimeout(run, RETRY_MS); });

  let sending = false;
  const tick = async () => {
    // Switched off in Settings: nothing calls this plug-in again, so it ends itself.
    const off = join(dir, "..", "_disabled.json");
    if (existsSync(off) && (JSON.parse(readFileSync(off, "utf8")) as string[]).includes("phone")) return stop();
    mutate(dir, (s, f) => advance(s, f));
    if (sending) return;
    sending = true;
    try {
      for (const m of read(dir).outbox) {
        let ok = true;
        try { await send(m); } catch (e) { ok = false; log(`message to ${m.chat} failed:`, e); }
        mutate(dir, (s) => {
          const x = s.outbox.find((o) => o.id === m.id);
          if (!x) return;
          if (ok || ++x.tries >= TRIES) s.outbox = s.outbox.filter((o) => o.id !== m.id);
        });
      }
    } finally { sending = false; }
  };
  const timer = setInterval(() => void tick().catch((e) => log("tick failed:", e)), TICK_MS);
  const stop = () => {
    stopped = true;
    clearInterval(timer);
    if (gone) clearTimeout(gone);
    if (retry) clearTimeout(retry);
    proc?.kill();
  };
  run();
  return stop;
}
