// External-peer collector: pull usage from OTHER claude-terminal instances and store
// it locally so it can be shown on this instance's board. A peer is a friend who runs
// their own copy of this app and exposes GET /usage/export (see server.ts), gated by a
// shared token. We fetch that snapshot and REPLACE the peer's rows in the external_*
// tables, so values are absolute (never double-counted) and a peer that goes offline
// just keeps its last snapshot until it comes back.
//
// Peers are deliberately kept OUT of the money split (server.ts flags them `external`
// and gives them no share_usd). This module only ingests; it never touches the local
// collector's offset/delta bookkeeping.
//
// Configured via config.json -> externalPeers: [{ name, url, token }]. No-ops when the
// list is absent or empty, so a vanilla install is unaffected.
import { openDb } from "./db.ts";
import { providerOfModel } from "./providers.ts";

// A peer's row names the plug-in that ran it. The peer charts know two providers; an id missing here
// is unknown, and that user's snapshot keeps the delta path.
const PEER_PROVIDERS = new Map([["openai", "openai"], ["codex", "openai"], ["gemini", "gemini"]]);

type Peer = { name?: string; url?: string; token?: string };

export async function sampleExternalPeers(configPath: string): Promise<void> {
  const cfg = JSON.parse(await Bun.file(configPath).text());
  const peers: Peer[] = Array.isArray(cfg.externalPeers) ? cfg.externalPeers : [];
  if (!peers.length) return;

  const db = openDb(cfg.db); // writable handle; also ensures the external_* tables exist
  const delCum = db.prepare("DELETE FROM external_cum WHERE peer = ?");
  const delHours = db.prepare("DELETE FROM external_hourly WHERE peer = ?");
  const delMeta = db.prepare("DELETE FROM external_meta WHERE peer = ?");
  const delModels = db.prepare("DELETE FROM external_model_usage WHERE peer = ?");
  const insModels = db.prepare("INSERT OR REPLACE INTO external_model_usage (peer, user, mk, model, output) VALUES (?, ?, ?, ?, ?)");
  const insCum = db.prepare(
    `INSERT INTO external_cum (peer, user, name, input, output, cache_creation, cache_read, total)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insHours = db.prepare(
    "INSERT OR REPLACE INTO external_hourly (peer, user, hour_utc, total, output) VALUES (?, ?, ?, ?, ?)",
  );
  const insMeta = db.prepare(
    `INSERT INTO external_meta (peer, user, sessions, models, last_activity, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );

  const getModels = db.prepare("SELECT user, mk, model, output FROM external_model_usage WHERE peer = ?");
  const getHours = db.prepare("SELECT user, hour_utc, output FROM external_hourly WHERE peer = ?");
  const clearProviderHours = db.prepare("DELETE FROM external_provider_hourly WHERE peer = ? AND user = ?");
  const addProviderHour = db.prepare(
    `INSERT INTO external_provider_hourly (peer, user, provider, hour_utc, output) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(peer, user, provider, hour_utc) DO UPDATE SET output = output + excluded.output`,
  );

  const num = (v: any) => (typeof v === "number" && isFinite(v) ? Math.max(0, Math.trunc(v)) : 0);
  const MAX_MODEL_MONTH_OUTPUT = 1e11; // sanity ceiling for one model's output in one month
  const MAX_HOUR_OUTPUT = 1e9;   // ...and for one hour: output, and total incl. cache reads
  const MAX_HOUR_TOTAL = 1e11;

  for (const p of peers) {
    if (!p?.url) continue;
    try {
      const headers: Record<string, string> = { Accept: "application/json" };
      if (p.token) headers.Authorization = `Bearer ${p.token}`;
      const res = await fetch(p.url, { headers, signal: AbortSignal.timeout(15000) });
      if (!res.ok) {
        console.error(`external peer ${p.name || p.url}: HTTP ${res.status}`);
        continue;
      }
      const data: any = await res.json();
      const peerName = p.name || data?.peer;
      if (!peerName) { console.error(`external peer ${p.url}: no name`); continue; }
      const exportUsers: any[] = Array.isArray(data?.users) ? data.users : [];
      const fetchedAt = new Date().toISOString().replace(/\.\d+Z$/, "+00:00");

      const tx = db.transaction(() => {
        const before = getModels.all(peerName) as { user: string; mk: string; model: string; output: number }[];
        const hoursBefore = new Map((getHours.all(peerName) as { user: string; hour_utc: string; output: number }[]).map((h) => [`${h.user}\t${h.hour_utc}`, h.output]));
        delCum.run(peerName);
        delHours.run(peerName);
        delMeta.run(peerName);
        delModels.run(peerName);
        const exactUsers = new Set<string>();
        for (const u of exportUsers) {
          const user = String(u?.user || "").trim();
          if (!user) continue;
          const c = u.cumulative || {};
          insCum.run(
            peerName, user, String(u.name || user),
            num(c.input), num(c.output), num(c.cache_creation), num(c.cache_read), num(c.total),
          );
          const m = u.meta || {};
          const models = typeof m.models === "string" ? m.models : JSON.stringify(m.models || []);
          insMeta.run(peerName, user, num(m.sessions), models, m.last_activity || null, fetchedAt);
          // A complete breakdown replaces estimates, including on first sync and corrections.
          // An empty object means Claude only. Older or partial snapshots keep the delta path.
          const hours = Array.isArray(u.hourly) ? u.hourly : [];
          const seen = new Set<string>();
          const exact = hours.length > 0 && hours.every((h: any) => {
            const parts = h?.provider_output;
            if (!parts || typeof parts !== "object" || Array.isArray(parts) ||
                typeof h.hour_utc !== "string" || !h.hour_utc || seen.has(h.hour_utc) ||
                !Number.isSafeInteger(h.output) || h.output < 0 || h.output > MAX_HOUR_OUTPUT ||
                h.total > MAX_HOUR_TOTAL) return false;
            seen.add(h.hour_utc);
            const entries = Object.entries(parts) as [string, number][];
            return entries.every(([id, v]) => PEER_PROVIDERS.has(id) && Number.isSafeInteger(v) && v >= 0) &&
              entries.reduce((sum, [, v]) => sum + v, 0) <= h.output;
          });
          if (exact) {
            clearProviderHours.run(peerName, user);
            exactUsers.add(user);
          }
          for (const h of hours) {
            if (!h?.hour_utc) continue;
            // Same sanity ceiling as the per-model rows: the "unmetered" 9.96e22 also landed in one
            // hour's totals and spiked the hourly chart. No real hour is a billion output tokens.
            if ((typeof h.output === "number" && h.output > MAX_HOUR_OUTPUT) || (typeof h.total === "number" && h.total > MAX_HOUR_TOTAL)) {
              console.error(`external peer ${peerName}: dropped ${user} ${h.hour_utc} output=${h.output} total=${h.total} (implausible)`);
              continue;
            }
            insHours.run(peerName, user, String(h.hour_utc), num(h.total), num(h.output));
            if (exact) for (const [id, output] of Object.entries(h.provider_output) as [string, number][]) {
              if (output) addProviderHour.run(peerName, user, PEER_PROVIDERS.get(id)!, h.hour_utc, output);
            }
          }
          // Per-model output, when the peer's export carries it (older peers omit it -> raw fallback).
          for (const mm of Array.isArray(u.models) ? u.models : []) {
            if (!mm?.mk || !mm?.model) continue;
            // A peer's number is still input from another box. One export carried a model named
            // "unmetered" with 9.96e22 output tokens, which made that peer's weighted total absurd on
            // the leaderboard. No real model does 100 billion output tokens in a month: drop and log.
            if (typeof mm.output === "number" && mm.output > MAX_MODEL_MONTH_OUTPUT) {
              console.error(`external peer ${peerName}: dropped ${user} ${mm.mk} ${mm.model} output=${mm.output} (implausible)`);
              continue;
            }
            insModels.run(peerName, user, String(mm.mk), String(mm.model), num(mm.output));
          }
        }
        // Non-Claude growth since the last pull goes to the newest hour that grew. A user with no
        // earlier model rows records nothing: its totals are history, not this hour's output.
        const old = new Map(before.map((r) => [`${r.user}\t${r.mk}\t${r.model}`, r.output]));
        const known = new Set(before.map((r) => r.user));
        const grewAt = new Map<string, string>();
        for (const h of getHours.all(peerName) as { user: string; hour_utc: string; output: number }[])
          if (h.output > (hoursBefore.get(`${h.user}\t${h.hour_utc}`) ?? 0) && h.hour_utc > (grewAt.get(h.user) ?? "")) grewAt.set(h.user, h.hour_utc);
        for (const r of getModels.all(peerName) as { user: string; mk: string; model: string; output: number }[]) {
          if (exactUsers.has(r.user)) continue;
          const provider = providerOfModel(r.model);
          const grown = r.output - (old.get(`${r.user}\t${r.mk}\t${r.model}`) ?? 0);
          if ((provider !== "gemini" && provider !== "openai") || !known.has(r.user) || grown <= 0) continue;
          addProviderHour.run(peerName, r.user, provider, grewAt.get(r.user) ?? fetchedAt.slice(0, 13), grown);
        }
      });
      tx();
      console.log(`external peer ${peerName}: ${exportUsers.length} user(s) synced`);
    } catch (e) {
      console.error(`external peer ${p.name || p.url} sample failed:`, e);
    }
  }

  db.close();
}
