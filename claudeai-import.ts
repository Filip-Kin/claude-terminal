// POST /usage/import: store a friend's estimated claude.ai usage (hourly output totals computed in
// their browser by claudeai-estimate.ts) as an external user under peer "claude.ai". It lands in the
// same external_* tables as a pulled peer, so the board shows it with the external chip and keeps it
// out of the money split. Each import REPLACES that user's rows: an export always covers the full
// history, so a re-import never double-counts.
//
// Gate: config importTokens = { "<token>": { user, name } }. The token picks the user and the shown
// name; nothing in the body can choose either.
import { openDb } from "./db.ts";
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
  const fetchedAt = now.toISOString().replace(/\.\d+Z$/, "+00:00");

  const db = openDb(dbPath);
  try {
    const peer = IMPORT_PEER, { user, name } = who;
    db.transaction(() => {
      for (const t of ["external_cum", "external_hourly", "external_meta", "external_model_usage"])
        db.prepare(`DELETE FROM ${t} WHERE peer = ? AND user = ?`).run(peer, user);
      db.prepare(`INSERT INTO external_cum (peer, user, name, input, output, cache_creation, cache_read, total)
                  VALUES (?, ?, ?, 0, ?, 0, 0, ?)`).run(peer, user, name, output, output);
      db.prepare(`INSERT INTO external_meta (peer, user, sessions, models, last_activity, fetched_at)
                  VALUES (?, ?, ?, '[]', ?, ?)`).run(peer, user, conversations, last, fetchedAt);
      const ins = db.prepare("INSERT INTO external_hourly (peer, user, hour_utc, total, output) VALUES (?, ?, ?, ?, ?)");
      for (const [hk, v] of hours) ins.run(peer, user, hk, v, v);
    })();
  } finally { db.close(); }
  console.log(`[claudeai-import] ${who.user}: ${output} output, ${hours.length} hours, ${conversations} conversations`);
  return { status: 200, body: { ok: true, name: who.name, output, hours: hours.length, conversations } };
}
