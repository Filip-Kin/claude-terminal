// POST /usage/import: store a friend's estimated claude.ai usage (hourly output totals computed in
// their browser by claudeai-estimate.ts). Hours are kept in claudeai_hourly by source: 'export'
// (this route; each import REPLACES the export rows, an export always covers the full history) and
// 'live' (hourly OAuth reads, claudeai-link.ts). rebuildExternal() writes the friend's external_*
// rows under peer "claude.ai" from both: export hours up to the export's last hour, live hours after
// it. The board then shows the friend with the external chip, out of the money split.
//
// Gate: config importTokens = { "<token>": { user, name } }. The token picks the user and the shown
// name; nothing in the body can choose either.
import { openDb } from "./db.ts";
import type { Database } from "bun:sqlite";
import { HOUR_RE } from "./claudeai-estimate.ts";

export const IMPORT_PEER = "claude.ai";
const MAX_HOUR_OUTPUT = 1e9; // same ceiling as external-collector.ts
const MAX_HOURS = 100_000;  // ~11 years of hourly buckets

export type ImportUser = { user: string; name: string };
export type ImportResult = { status: number; body: Record<string, unknown> };

export function importUserFor(tokens: unknown, authHeader: string | null): ImportUser | null {
  const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!bearer || !tokens || typeof tokens !== "object") return null;
  const u = (tokens as Record<string, unknown>)[bearer];
  if (!u || typeof u !== "object") return null;
  const { user, name } = u as Record<string, unknown>;
  return typeof user === "string" && /^[a-z0-9_-]{1,32}$/.test(user)
    ? { user, name: typeof name === "string" && name ? name : user }
    : null;
}

export function ensureClaudeaiTables(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS claudeai_hourly (
    user TEXT NOT NULL, src TEXT NOT NULL, hour_utc TEXT NOT NULL, output INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user, src, hour_utc));
  CREATE TABLE IF NOT EXISTS claudeai_export (
    user TEXT PRIMARY KEY, conversations INTEGER NOT NULL DEFAULT 0, last_activity TEXT, imported_at TEXT);
  CREATE TABLE IF NOT EXISTS claudeai_status (
    user TEXT PRIMARY KEY, name TEXT, plan TEXT, weekly_pct REAL, resets_at TEXT, read_at INTEGER, error TEXT);`);
}

/** Rewrite the friend's external_* rows from claudeai_hourly (export first, live after the export). */
export function rebuildExternal(db: Database, user: string, name: string): void {
  const peer = IMPORT_PEER;
  const exp = db.query("SELECT conversations, last_activity FROM claudeai_export WHERE user = ?").get(user) as { conversations: number; last_activity: string | null } | null;
  const cutoff = (db.query("SELECT max(hour_utc) AS h FROM claudeai_hourly WHERE user = ? AND src = 'export'").get(user) as { h: string | null }).h ?? "";
  const rows = db.query(`SELECT hour_utc, output FROM claudeai_hourly WHERE user = ? AND
                         ((src = 'export') OR (src = 'live' AND hour_utc > ?)) ORDER BY hour_utc`).all(user, cutoff) as { hour_utc: string; output: number }[];
  const hours = new Map<string, number>();
  for (const r of rows) hours.set(r.hour_utc, (hours.get(r.hour_utc) || 0) + r.output);
  const output = [...hours.values()].reduce((a, b) => a + b, 0);
  const lastHour = rows.length ? rows[rows.length - 1].hour_utc : null;
  let last = exp?.last_activity ?? null;
  if (lastHour && (!last || `${lastHour}:59:59+00:00` > last)) last = `${lastHour}:59:59+00:00`;
  for (const t of ["external_cum", "external_hourly", "external_meta", "external_model_usage"])
    db.prepare(`DELETE FROM ${t} WHERE peer = ? AND user = ?`).run(peer, user);
  if (!hours.size) return;
  db.prepare(`INSERT INTO external_cum (peer, user, name, input, output, cache_creation, cache_read, total)
              VALUES (?, ?, ?, 0, ?, 0, 0, ?)`).run(peer, user, name, output, output);
  db.prepare(`INSERT INTO external_meta (peer, user, sessions, models, last_activity, fetched_at)
              VALUES (?, ?, ?, '[]', ?, ?)`).run(peer, user, exp?.conversations ?? 0, last, new Date().toISOString().replace(/\.\d+Z$/, "+00:00"));
  const ins = db.prepare("INSERT INTO external_hourly (peer, user, hour_utc, total, output) VALUES (?, ?, ?, ?, ?)");
  for (const [hk, v] of hours) ins.run(peer, user, hk, v, v);
}

export function applyImport(dbPath: string, who: ImportUser, payload: unknown, now = new Date()): ImportResult {
  const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const hoursIn = p.hours;
  if (!hoursIn || typeof hoursIn !== "object" || Array.isArray(hoursIn)) return { status: 400, body: { error: "hours missing" } };
  const entries = Object.entries(hoursIn as Record<string, unknown>);
  if (!entries.length) return { status: 400, body: { error: "no hours" } };
  if (entries.length > MAX_HOURS) return { status: 400, body: { error: "too many hours" } };
  const nowHour = now.toISOString().slice(0, 13);
  const hours: [string, number][] = [];
  for (const [hk, v] of entries) {
    if (!HOUR_RE.test(hk) || hk > nowHour) return { status: 400, body: { error: `bad hour ${hk.slice(0, 20)}` } };
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > MAX_HOUR_OUTPUT) return { status: 400, body: { error: `bad count at ${hk}` } };
    if (v) hours.push([hk, v]);
  }
  const output = hours.reduce((s, [, v]) => s + v, 0);
  const conversations = typeof p.conversations === "number" && Number.isInteger(p.conversations) && p.conversations >= 0 ? p.conversations : 0;
  const lastIn = typeof p.last_activity === "string" ? Date.parse(p.last_activity) : NaN;
  const last = isNaN(lastIn) ? null : new Date(Math.min(lastIn, now.getTime())).toISOString().replace(/\.\d+Z$/, "+00:00");

  const db = openDb(dbPath);
  try {
    ensureClaudeaiTables(db);
    const { user, name } = who;
    db.transaction(() => {
      db.prepare("DELETE FROM claudeai_hourly WHERE user = ? AND src = 'export'").run(user);
      const ins = db.prepare("INSERT INTO claudeai_hourly (user, src, hour_utc, output) VALUES (?, 'export', ?, ?)");
      for (const [hk, v] of hours) ins.run(user, hk, v);
      db.prepare("INSERT OR REPLACE INTO claudeai_export (user, conversations, last_activity, imported_at) VALUES (?, ?, ?, ?)")
        .run(user, conversations, last, now.toISOString());
      rebuildExternal(db, user, name);
    })();
  } finally { db.close(); }
  console.log(`[claudeai-import] ${who.user}: ${output} output, ${hours.length} hours, ${conversations} conversations`);
  return { status: 200, body: { ok: true, name: who.name, output, hours: hours.length, conversations } };
}
