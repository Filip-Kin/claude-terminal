// Rebuilds hourly_plan for the last N days from the transcripts, judged per record at its turn start
// (transcripts.ts). Runs once from collector.ts (marker row in meta under "<plan-backfill>") because
// the transcripts of guests are readable only by the collector's user. Reads each file only up to the
// collector's own byte cursor, so bytes it has not yet counted are added later, never twice.
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { hourKey, planRouter, trackedUsers, turnClock, userTranscripts, type CollectorConfig } from "./transcripts.ts";

export const BACKFILL_MARKER = "<plan-backfill>";

export function backfillHourlyPlan(cfg: CollectorConfig, db: any, days: number, now = Date.now()): number {
  const cutoffMs = now - days * 86400e3, cutoffHour = hourKey(new Date(cutoffMs).toISOString());
  const planOf = planRouter(cfg, db);
  let n = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const user of trackedUsers(cfg)) {
      const offs = new Map<string, number>();
      for (const r of db.query("SELECT path, offset FROM offsets WHERE user = ?").all(user) as any[]) offs.set(r.path, r.offset);
      const agg = new Map<string, { t: number; o: number }>();
      for (const f of userTranscripts(cfg, user)) {
        let fd: number;
        try { if (statSync(f).mtimeMs < cutoffMs) continue; fd = openSync(f, "r"); } catch { continue; }
        try {
          const size = Math.min(offs.get(f) ?? 0, fstatSync(fd).size);
          if (!size) continue;
          const buf = Buffer.allocUnsafe(size);
          readSync(fd, buf, 0, size, 0);
          const clock = turnClock(fd, 0);
          for (const raw of buf.toString("utf8").split("\n")) {
            if (!raw.trim()) continue;
            let rec: any;
            try { rec = JSON.parse(raw); } catch { continue; }
            const at = clock.at(rec), u = rec.message?.usage;
            if (!u || typeof u !== "object") continue;
            const hk = hourKey(rec.timestamp || "");
            if (hk < cutoffHour) continue;
            let tot = 0, out = 0;
            for (const [k, v] of Object.entries({ input: u.input_tokens, output: u.output_tokens, cc: u.cache_creation_input_tokens, cr: u.cache_read_input_tokens })) {
              if (typeof v !== "number") continue;
              tot += v; if (k === "output") out += v;
            }
            const key = planOf(user, f, rec.timestamp || "", at) + "\t" + hk;
            const a = agg.get(key) || { t: 0, o: 0 };
            a.t += tot; a.o += out; agg.set(key, a);
          }
        } finally { closeSync(fd); }
      }
      db.query("DELETE FROM hourly_plan WHERE user = ? AND hour_utc >= ?").run(user, cutoffHour);
      for (const [k, a] of agg) {
        const [p, h] = k.split("\t");
        if (a.t || a.o) { db.query("INSERT INTO hourly_plan (user, plan, hour_utc, total, output) VALUES (?, ?, ?, ?, ?)").run(user, p, h, a.t, a.o); n++; }
      }
    }
    db.query("INSERT OR REPLACE INTO meta (user, sessions, models, last_activity) VALUES (?, 0, '[]', ?)").run(BACKFILL_MARKER, new Date(now).toISOString());
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return n;
}
