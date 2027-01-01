// Live claude.ai usage for import friends (see claudeai-import.ts for the export side).
//
// A friend links their claude.ai account with a READ-ONLY OAuth login: the Claude Code CLI's
// manual copy-code flow with scope=user:profile only. Tested 2026-12-06: that token reads
// GET api.anthropic.com/api/oauth/usage and is refused by /v1/messages (403 scope), so this box
// can see the friend's limits but cannot run Claude on their account.
//
// The usage reply has percents, not tokens. Each hourly read turns the rise in the 7-day percent
// into estimated tokens: Filip's measured weighted tokens per 1% of his Max 20x weekly window
// (ration.json weekly.tokensPerPct), scaled by the friend's plan size (Pro 1, Max 5x 5, Max 20x 20,
// the "N x more usage than Pro" of claude.com/pricing). Those land in claudeai_hourly as src 'live'
// and rebuildExternal() folds them, after the export history, into the friend's external_* rows.
//
// Tokens live in their own mode-600 SQLite file, never in usage.db (644). journal_mode stays
// DELETE so the root collector never leaves a root-owned -wal the service user cannot open.
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "crypto";
import { existsSync, chmodSync } from "fs";
import type { Database as Db } from "bun:sqlite";
import { IMPORT_PEER, rebuildExternal, ensureClaudeaiTables } from "./claudeai-import.ts";

// Resolved per call, not at import: the env override (tests only) must win even when another file imported this module first.
export const linksDbPath = (): string => process.env.CT_CLAUDEAI_LINKS_DB || (process.env.NODE_ENV === "test" ? "/nonexistent/claudeai-links.db" : "/var/lib/claude-terminal/claudeai-links.db");
export const CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e"; // Claude Code CLI client
export const AUTHORIZE_URL = "https://claude.com/cai/oauth/authorize";
export const TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
export const REDIRECT = "https://platform.claude.com/oauth/code/callback";
export const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const SCOPE = "user:profile";
export const PLANS: Record<string, { label: string; size: number }> = {
  pro: { label: "Pro", size: 1 },
  max5: { label: "Max 5x", size: 5 },
  max20: { label: "Max 20x", size: 20 },
};
const FILIP_PLAN_SIZE = 20; // the plan ration.json's tokensPerPct is measured on
const READ_EVERY_MS = 55 * 60_000;

export type Reading = { weeklyPct: number; resetsAt: string | null };
type LinkRow = { user: string; plan: string; access_token: string; refresh_token: string; expires_at: number;
  window: string | null; util: number | null; read_at: number | null; error: string | null };

// #region links db
export function openLinks(create: boolean, path = linksDbPath()): Db | null {
  if (!create && !existsSync(path)) return null;
  const fresh = !existsSync(path);
  const db = new Database(path, { create });
  if (fresh) try { chmodSync(path, 0o600); } catch { /* best effort */ }
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(`CREATE TABLE IF NOT EXISTS links (
    user TEXT PRIMARY KEY, plan TEXT NOT NULL, access_token TEXT NOT NULL, refresh_token TEXT NOT NULL,
    expires_at INTEGER NOT NULL, window TEXT, util REAL, read_at INTEGER, error TEXT)`);
  return db;
}
// #endregion

// #region oauth
const b64u = (b: Buffer) => b.toString("base64url");
const pending = new Map<string, { verifier: string; state: string; plan: string; at: number }>();

export function startLink(user: string, plan: string): { url: string } | { error: string } {
  if (!PLANS[plan]) return { error: "unknown plan" };
  const verifier = b64u(randomBytes(32)), state = b64u(randomBytes(32));
  pending.set(user, { verifier, state, plan, at: Date.now() });
  const u = new URL(AUTHORIZE_URL);
  for (const [k, v] of Object.entries({ code: "true", client_id: CLIENT_ID, response_type: "code", redirect_uri: REDIRECT, scope: SCOPE,
    code_challenge: b64u(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256", state }))
    u.searchParams.set(k, v);
  return { url: u.toString() };
}

type TokenReply = { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string; error?: string; error_description?: string };
async function tokenCall(body: Record<string, string>, f = fetch): Promise<TokenReply & { status: number }> {
  const r = await f(TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
  const j = (await r.json().catch(() => ({}))) as TokenReply;
  return { ...j, status: r.status };
}

export async function readUsage(accessToken: string, f = fetch): Promise<Reading> {
  const r = await f(USAGE_URL, { headers: { Authorization: `Bearer ${accessToken}`, "anthropic-beta": "oauth-2025-04-20" }, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`usage HTTP ${r.status}`);
  const j = (await r.json()) as { seven_day?: { utilization?: number; utilization_precise?: number; resets_at?: string } | null };
  const w = j.seven_day;
  const pct = typeof w?.utilization_precise === "number" ? w.utilization_precise : typeof w?.utilization === "number" ? w.utilization : null;
  if (pct === null) throw new Error("usage reply has no weekly window");
  return { weeklyPct: pct, resetsAt: typeof w?.resets_at === "string" ? w.resets_at : null };
}

// A stable id for a 7-day window: resets_at jitters by about a second per reply, so round to 5 min.
export const windowId = (resetsAt: string | null) => {
  const t = resetsAt ? Date.parse(resetsAt) : NaN;
  return isNaN(t) ? null : String(Math.round(t / 300_000) * 300_000);
};

export async function finishLink(usageDbPath: string, user: string, name: string, pasted: string, f = fetch): Promise<{ status: number; body: Record<string, unknown> }> {
  const p = pending.get(user);
  if (!p || Date.now() - p.at > 15 * 60_000) return { status: 400, body: { error: "login expired, connect again" } };
  const [code, st] = String(pasted || "").trim().split("#");
  if (!code) return { status: 400, body: { error: "code missing" } };
  if (st && st !== p.state) return { status: 400, body: { error: "code is from another login" } };
  const t = await tokenCall({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: CLIENT_ID, code_verifier: p.verifier, state: p.state }, f);
  if (t.status !== 200 || !t.access_token || !t.refresh_token) {
    console.error(`[claudeai-link] ${user} token exchange HTTP ${t.status} ${t.error || ""}`);
    return { status: 400, body: { error: `login failed: ${t.error_description || t.error || `HTTP ${t.status}`}` } };
  }
  // Refuse anything wider than read-only: this box must never hold a token that can run Claude.
  if ((t.scope || "").split(" ").some((s) => s && s !== SCOPE)) return { status: 400, body: { error: `unexpected scope ${t.scope}` } };
  pending.delete(user);
  const reading = await readUsage(t.access_token, f);
  const links = openLinks(true)!;
  try {
    links.prepare(`INSERT OR REPLACE INTO links (user, plan, access_token, refresh_token, expires_at, window, util, read_at, error)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`)
      .run(user, p.plan, t.access_token, t.refresh_token, Date.now() + (t.expires_in || 3600) * 1000, windowId(reading.resetsAt), reading.weeklyPct, Date.now());
  } finally { links.close(); }
  writeStatus(usageDbPath, user, name, p.plan, reading, null);
  console.log(`[claudeai-link] ${user} linked (${p.plan}), weekly ${reading.weeklyPct}%`);
  return { status: 200, body: { ok: true, plan: PLANS[p.plan].label, weekly_pct: reading.weeklyPct } };
}

export function unlink(usageDbPath: string, user: string): void {
  const links = openLinks(false);
  if (links) try { links.prepare("DELETE FROM links WHERE user = ?").run(user); } finally { links.close(); }
  const db = new Database(usageDbPath);
  try { ensureClaudeaiTables(db); db.prepare("DELETE FROM claudeai_status WHERE user = ?").run(user); } finally { db.close(); }
}

export function linkStatus(usageDbPath: string, user: string): Record<string, unknown> {
  const db = new Database(usageDbPath, { readonly: true });
  try {
    const t = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='claudeai_status'").get();
    const s = t ? (db.query("SELECT plan, weekly_pct, resets_at, read_at, error FROM claudeai_status WHERE user = ?").get(user) as Record<string, unknown> | null) : null;
    return s ? { connected: true, ...s, plan_label: PLANS[String(s.plan)]?.label ?? s.plan } : { connected: false };
  } finally { db.close(); }
}
// #endregion

// #region usage db writes
function writeStatus(usageDbPath: string, user: string, name: string, plan: string, r: Reading | null, error: string | null) {
  const db = new Database(usageDbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    ensureClaudeaiTables(db);
    if (r) db.prepare(`INSERT INTO claudeai_status (user, name, plan, weekly_pct, resets_at, read_at, error) VALUES (?, ?, ?, ?, ?, ?, NULL)
                       ON CONFLICT(user) DO UPDATE SET name = excluded.name, plan = excluded.plan, weekly_pct = excluded.weekly_pct,
                       resets_at = excluded.resets_at, read_at = excluded.read_at, error = NULL`).run(user, name, plan, r.weeklyPct, r.resetsAt, Date.now());
    else db.prepare("UPDATE claudeai_status SET error = ? WHERE user = ?").run(error, user);
  } finally { db.close(); }
}

/** Estimated tokens for a rise in the friend's weekly percent. */
export function tokensForRise(prevWindow: string | null, prevUtil: number | null, r: Reading, filipTokensPerPct: number, planSize: number): number {
  const win = windowId(r.resetsAt);
  const rise = win !== prevWindow || prevUtil === null ? r.weeklyPct : Math.max(0, r.weeklyPct - prevUtil);
  return Math.round(rise * filipTokensPerPct * (planSize / FILIP_PLAN_SIZE));
}
// #endregion

// #region hourly sample (collector)
/** Read every linked friend whose last read is over 55 min old. Non-fatal by contract. */
export async function sampleClaudeaiLinks(usageDbPath: string, names: Record<string, string>, filipTokensPerPct: number | null, f = fetch, now = Date.now()): Promise<void> {
  const links = openLinks(false);
  if (!links) return;
  try {
    for (const l of links.query("SELECT * FROM links").all() as LinkRow[]) {
      if (l.read_at && now - l.read_at < READ_EVERY_MS) continue;
      const name = names[l.user] || l.user;
      try {
        let access = l.access_token;
        if (l.expires_at - now < 10 * 60_000) {
          const t = await tokenCall({ grant_type: "refresh_token", refresh_token: l.refresh_token, client_id: CLIENT_ID, scope: SCOPE }, f);
          if (t.status !== 200 || !t.access_token) throw new Error(`refresh failed: ${t.error || `HTTP ${t.status}`}`);
          access = t.access_token;
          // Save the rotated refresh token before anything else can fail.
          links.prepare("UPDATE links SET access_token = ?, refresh_token = ?, expires_at = ? WHERE user = ?")
            .run(access, t.refresh_token || l.refresh_token, now + (t.expires_in || 3600) * 1000, l.user);
        }
        const r = await readUsage(access, f);
        if (filipTokensPerPct === null) throw new Error("no tokens-per-percent measurement");
        const tokens = tokensForRise(l.window, l.util, r, filipTokensPerPct, PLANS[l.plan]?.size ?? 1);
        // The rise happened since the last read: book it to the hour halfway between the two reads.
        const hour = new Date(l.read_at ? (l.read_at + now) / 2 : now).toISOString().slice(0, 13);
        const db = new Database(usageDbPath);
        try {
          db.exec("PRAGMA busy_timeout = 5000;");
          ensureClaudeaiTables(db);
          db.transaction(() => {
            if (tokens > 0) db.prepare(`INSERT INTO claudeai_hourly (user, src, hour_utc, output) VALUES (?, 'live', ?, ?)
                                        ON CONFLICT(user, src, hour_utc) DO UPDATE SET output = output + excluded.output`).run(l.user, hour, tokens);
            rebuildExternal(db, l.user, name);
          })();
        } finally { db.close(); }
        links.prepare("UPDATE links SET window = ?, util = ?, read_at = ?, error = NULL WHERE user = ?").run(windowId(r.resetsAt), r.weeklyPct, now, l.user);
        writeStatus(usageDbPath, l.user, name, l.plan, r, null);
        console.log(`[claudeai-link] ${l.user}: weekly ${r.weeklyPct}% (+${tokens} est. tokens at ${hour})`);
      } catch (e) {
        const msg = (e as Error).message;
        console.error(`[claudeai-link] ${l.user} read failed: ${msg}`);
        links.prepare("UPDATE links SET read_at = ?, error = ? WHERE user = ?").run(now, msg, l.user);
        writeStatus(usageDbPath, l.user, name, l.plan, null, msg);
      }
    }
  } finally { links.close(); }
}
// #endregion
export { IMPORT_PEER };
