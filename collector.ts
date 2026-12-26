// Usage collector: incrementally parse Claude Code transcripts into SQLite.
// Faithful port of the ingestion half of the old collect-usage.py (byte-offset
// incremental read, hourly UTC buckets, cumulative token totals, nested-dir
// exclusion), config-driven, with ALL Home Assistant (MQTT + recorder statistics)
// removed. Adds only NEW bytes to existing buckets, so re-runs never double-count.
//
// Reads config.json for: owner + dataDir + extraUsers + guestsFile. Must run as a user that can
// read every configured transcript dir (root, for Filip's 0700 guest dirs).
//
// Usage: bun run collector.ts [configPath]
import { openSync, fstatSync, readSync, closeSync, statSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "./db.ts";
import { hourKey, trackedUsers as listUsers, userTranscripts, providerTranscripts, recordLogin, accountRouter, planRouter, turnClock, countedByProxy } from "./transcripts.ts";
import { backfillHourlyPlan, BACKFILL_MARKER } from "./plan-backfill.ts";
import { sampleModelUsage } from "./model-collector.ts";
import { sampleCloudCost } from "./cost-collector.ts";
import { sampleExternalPeers } from "./external-collector.ts";
import { sampleSubscriptionUsage } from "./subscription-collector.ts";
import { sampleClaudeaiLinks } from "./claudeai-link.ts";
import { readRation } from "./ration.ts";
import { runPluginCollectors } from "./plugins.ts";
import { pluginStateRoot, sharedUsageFile } from "./providers.ts";

const CONFIG_PATH = process.argv[2] || join(import.meta.dir, "config.json");
const cfg = JSON.parse(await Bun.file(CONFIG_PATH).text());

const DB_PATH: string = cfg.db;

// message.usage field -> our column name
const TOKEN_KEYS: Record<string, string> = {
  input: "input_tokens",
  output: "output_tokens",
  cache_creation: "cache_creation_input_tokens",
  cache_read: "cache_read_input_tokens",
};

const trackedUsers = listUsers(cfg);

const db = openDb(DB_PATH);
recordLogin(cfg, db as any);
const routeOf = accountRouter(cfg, db as any);
const planOf = planRouter(cfg, db as any);
// Start of the first period on an unbilled account: a work row's session count is the number of
// the user's box-login transcripts written since then.
const firstUnbilled = (db.query("SELECT MIN(since_ms) AS t FROM login_periods WHERE email != ?").get(cfg.boxLogin?.billedEmail ?? "") as any)?.t ?? null;

const getOffsets = db.prepare("SELECT path, offset FROM offsets WHERE user = ?");
const getMeta = db.prepare("SELECT models FROM meta WHERE user = ?");
const upHour = db.prepare(
  `INSERT INTO hourly (user, hour_utc, total, output) VALUES (?, ?, ?, ?)
   ON CONFLICT(user, hour_utc) DO UPDATE SET total = total + excluded.total, output = output + excluded.output`,
);
const upPlanHour = db.prepare(
  `INSERT INTO hourly_plan (user, plan, hour_utc, total, output) VALUES (?, ?, ?, ?, ?)
   ON CONFLICT(user, plan, hour_utc) DO UPDATE SET total = total + excluded.total, output = output + excluded.output`,
);
const upCum = db.prepare(
  `INSERT INTO cumulative (user, input, output, cache_creation, cache_read, total) VALUES (?, ?, ?, ?, ?, ?)
   ON CONFLICT(user) DO UPDATE SET input=input+excluded.input, output=output+excluded.output,
     cache_creation=cache_creation+excluded.cache_creation, cache_read=cache_read+excluded.cache_read, total=total+excluded.total`,
);
const setOffset = db.prepare("INSERT OR REPLACE INTO offsets (user, path, offset) VALUES (?, ?, ?)");
const setMeta = db.prepare(
  `INSERT INTO meta (user, sessions, models, last_activity) VALUES (?, ?, ?, ?)
   ON CONFLICT(user) DO UPDATE SET sessions=excluded.sessions, models=excluded.models,
     last_activity=COALESCE(excluded.last_activity, meta.last_activity)`,
);

const upProviderHour = db.prepare(
  `INSERT INTO provider_hourly (user, provider, plan, hour_utc, total, output) VALUES (?, ?, ?, ?, ?, ?)
   ON CONFLICT(user, provider, plan, hour_utc) DO UPDATE SET total = total + excluded.total, output = output + excluded.output`,
);
const upProviderSession = db.prepare(
  `INSERT INTO provider_sessions (user, provider, path, last_activity) VALUES (?, ?, ?, ?)
   ON CONFLICT(user, provider, path) DO UPDATE SET last_activity = excluded.last_activity`,
);

// Per row (the user, or "<user>_work" for tokens run on an unbilled box login): token deltas,
// hour buckets and models. Offsets stay per user and per file, so routing never re-reads a byte.
type Acc = { cum: { input: number; output: number; cache_creation: number; cache_read: number; total: number }; hours: Map<string, { total: number; output: number }>; models: Set<string>; changed: boolean };
function accFor(accs: Map<string, Acc>, key: string): Acc {
  let a = accs.get(key);
  if (!a) {
    const metaRow = getMeta.get(key) as any;
    a = { cum: { input: 0, output: 0, cache_creation: 0, cache_read: 0, total: 0 }, hours: new Map(), models: new Set(metaRow ? JSON.parse(metaRow.models || "[]") : []), changed: false };
    accs.set(key, a);
  }
  return a;
}

function collectUser(user: string): void {
  const offsets = new Map<string, number>();
  for (const r of getOffsets.all(user) as any[]) offsets.set(r.path, r.offset);

  const accs = new Map<string, Acc>();
  accFor(accs, user); // the user's own row always gets its meta refreshed
  const offsetUpdates = new Map<string, number>();
  const planHours = new Map<string, { total: number; output: number }>(); // plan \t hour

  // One flat list per user: every project dir walked, other tracked users' nested dirs
  // removed. See transcripts.ts.
  const files = userTranscripts(cfg, user);
  const sessions = files.length;
  const providerFiles = providerTranscripts(cfg, user); // file -> provider
  const providerHours = new Map<string, { total: number; output: number }>(); // row \t provider \t plan \t hour
  const providerSessions = new Set<string>(); // row \t provider \t path
  for (const f of [...files, ...providerFiles.keys()]) {
    let size: number;
    let fd: number;
    try {
      fd = openSync(f, "r");
    } catch {
      continue;
    }
    try {
      size = fstatSync(fd).size;
      let start = offsets.get(f) ?? 0;
      // Shorter than our cursor = the transcript was cut (delete-from in /app). The tokens before the
      // cut were really spent and are already counted; re-reading from 0 would count them twice.
      if (start > size) { offsetUpdates.set(f, size); continue; }
      if (start === size) continue;
      const len = size - start;
      const buf = Buffer.allocUnsafe(len);
      readSync(fd, buf, 0, len, start);
      const lastNl = buf.lastIndexOf(0x0a);
      if (lastNl === -1) continue;
      const consumed = buf.subarray(0, lastNl + 1);
      const clock = turnClock(fd, start);
      for (const raw of consumed.toString("utf8").split("\n")) {
        if (!raw.trim()) continue;
        let rec: any;
        try {
          rec = JSON.parse(raw);
        } catch {
          continue;
        }
        const at = clock.at(rec); // every record, so prompts move the turn start
        const usage = rec.message?.usage;
        if (!usage || typeof usage !== "object") continue;
        const provider = providerFiles.get(f);
        if (provider !== undefined) {
          let tot = 0, out = 0;
          for (const [name, src] of Object.entries(TOKEN_KEYS)) {
            const v = usage[src];
            if (typeof v !== "number") continue;
            tot += v; if (name === "output") out += v;
          }
          if (!tot) continue;
          const row = routeOf(user, f, rec.timestamp || "", at, provider);
          const plan = planOf(user, f, rec.timestamp || "", at, provider);
          if (f !== sharedUsageFile(user, provider)) providerSessions.add([row, provider, f].join("\t")); // the proxy's file is no chat
          if (countedByProxy(cfg, user, f, provider, plan)) continue;
          const k = [row, provider, plan, hourKey(rec.timestamp || "")].join("\t");
          const h = providerHours.get(k) || { total: 0, output: 0 };
          h.total += tot; h.output += out;
          providerHours.set(k, h);
          continue;
        }
        const acc = accFor(accs, routeOf(user, f, rec.timestamp || "", at));
        const hk = hourKey(rec.timestamp || "");
        const b = acc.hours.get(hk) || { total: 0, output: 0 };
        let lineTotal = 0, recOut = 0;
        for (const [name, src] of Object.entries(TOKEN_KEYS)) {
          const v = usage[src];
          if (typeof v !== "number") continue;
          (acc.cum as any)[name] += v;
          lineTotal += v;
          if (name === "output") { b.output += v; recOut += v; }
        }
        const pk = planOf(user, f, rec.timestamp || "", at) + "\t" + hk;
        const ph = planHours.get(pk) || { total: 0, output: 0 };
        ph.total += lineTotal; ph.output += recOut;
        planHours.set(pk, ph);
        acc.cum.total += lineTotal;
        b.total += lineTotal;
        acc.hours.set(hk, b);
        if (lineTotal) acc.changed = true;
        if (rec.message?.model) acc.models.add(rec.message.model);
      }
      offsetUpdates.set(f, start + consumed.length);
    } finally {
      closeSync(fd);
    }
  }

  const nowIso = new Date().toISOString().replace(/\.\d+Z$/, "+00:00");
  const workSessions = () => {
    if (firstUnbilled == null) return 0;
    const root = cfg.dataDir.endsWith("/") ? cfg.dataDir : cfg.dataDir + "/";
    let n = 0;
    for (const f of files) { try { if (f.startsWith(root) && statSync(f).mtimeMs >= firstUnbilled) n++; } catch { /* */ } }
    return n;
  };
  const tx = db.transaction(() => {
    for (const [key, a] of accs) {
      for (const [hk, b] of a.hours) if (b.total || b.output) upHour.run(key, hk, b.total, b.output);
      const c = a.cum;
      if (c.total) upCum.run(key, c.input, c.output, c.cache_creation, c.cache_read, c.total);
      const n = key === user ? sessions : workSessions();
      if (key === user || a.changed) setMeta.run(key, n, JSON.stringify([...a.models].sort()), a.changed ? nowIso : null);
    }
    for (const [k, b] of planHours) { const [plan, hk] = k.split("\t"); if (b.total || b.output) upPlanHour.run(user, plan, hk, b.total, b.output); }
    for (const [k, b] of providerHours) { const [row, provider, plan, hk] = k.split("\t"); upProviderHour.run(row, provider, plan, hk, b.total, b.output); }
    for (const k of providerSessions) { const [row, provider, path] = k.split("\t"); upProviderSession.run(row, provider, path, nowIso); }
    for (const [p, off] of offsetUpdates) setOffset.run(user, p, off);
  });
  tx();
}

for (const user of trackedUsers) {
  try {
    collectUser(user);
  } catch (e) {
    console.error(`collect ${user} failed:`, e);
  }
}
// One-time rebuild of the last 9 days of hourly_plan from the transcripts (rows written before the
// table existed), run here because guest transcripts are readable only by this process.
try {
  if (!db.query("SELECT 1 FROM meta WHERE user = ?").get(BACKFILL_MARKER)) console.log("hourly_plan backfill rows:", backfillHourlyPlan(cfg, db as any, 9));
} catch (e) {
  console.error("hourly_plan backfill failed:", e);
}
db.close();

// Per-model split of the same transcripts, into model_usage (own byte cursors, see
// model-collector.ts). Runs before the subscription sample so that sample can snapshot a
// fresh per-model breakdown. Non-fatal: this is analysis data, token collection comes first.
try {
  await sampleModelUsage(CONFIG_PATH);
} catch (e) {
  console.error("model usage sample failed:", e);
}

// Pull usage from any configured external peers (other claude-terminal instances) into
// the external_* tables. Runs BEFORE the tick so the SSE push reflects fresh peer data.
// Non-fatal: an unreachable peer must never disturb local collection. No-ops unless
// externalPeers is configured.
try {
  await sampleExternalPeers(CONFIG_PATH);
} catch (e) {
  console.error("external peers sample failed:", e);
}

// Nudge the server to push a live SSE update to any open dashboard.
const notifyPort = cfg.port || 7682;
try {
  await fetch(`http://127.0.0.1:${notifyPort}/internal/tick`, { method: "POST" });
} catch {
  // server not running / not this deploy -> the page's fallback poll still refreshes
}

// Cloud cost-split sample (separate module + DB). Non-fatal: a slow/unreachable cloud
// host must never disturb token-usage collection. No-ops unless cloudHost is configured.
try {
  await sampleCloudCost(CONFIG_PATH);
} catch (e) {
  console.error("cloud cost sample failed:", e);
}

// claude.ai friends linked read-only (claudeai-link.ts): hourly weekly-percent read, turned into
// estimated tokens with this box's measured tokens per 1%. Non-fatal.
try {
  const cfgNow = JSON.parse(await Bun.file(CONFIG_PATH).text());
  const names: Record<string, string> = {};
  for (const v of Object.values(cfgNow.importTokens || {}) as { user?: string; name?: string }[]) if (v?.user) names[v.user] = v.name || v.user;
  await sampleClaudeaiLinks(cfgNow.db, names, readRation()?.tracks.weekly.tokensPerPct ?? null);
} catch (e) {
  console.error("claude.ai link sample failed:", e);
}

// Plug-in usage collectors (plugins.ts runPluginCollectors): each one that fails is logged and skipped.
try {
  const cfgNow = JSON.parse(await Bun.file(CONFIG_PATH).text());
  await runPluginCollectors(cfgNow, import.meta.dir, pluginStateRoot(cfgNow), db);
} catch (e) {
  console.error("plug-in collectors failed:", e);
}

// Subscription-usage sample: record the claude.ai session (5h) + weekly (7d) rate-limit
// utilisation alongside the concurrent account-wide cumulative output, into the
// subscription_samples table. Runs last (needs the fresh cumulative/meta this tick just wrote)
// and is non-fatal: a stopped service or missing subscription data must never disturb collection.
try {
  await sampleSubscriptionUsage(CONFIG_PATH);
} catch (e) {
  console.error("subscription usage sample failed:", e);
}

