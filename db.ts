import { Database } from "bun:sqlite";

// The single SQLite schema shared by the collector and the server. hourly holds
// per-user UTC hour buckets (the historical record imported from the old
// state/*.json files); cumulative holds all-time token totals; offsets are the
// collector's incremental byte positions per transcript; meta is small per-user info.
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS hourly (
  user     TEXT NOT NULL,
  hour_utc TEXT NOT NULL,
  total    INTEGER NOT NULL DEFAULT 0,
  output   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user, hour_utc)
);
-- Hourly tokens per plan the tokens ran on: "shared", a connected plan's id, or "box" (the box login
-- on an unbilled account). user is the person (never the "_work" row). Judged per record at its turn
-- start (transcripts.ts turn clock).
CREATE TABLE IF NOT EXISTS hourly_plan (
  user     TEXT NOT NULL,
  plan     TEXT NOT NULL,
  hour_utc TEXT NOT NULL,
  total    INTEGER NOT NULL DEFAULT 0,
  output   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user, plan, hour_utc)
);
-- Usage read from plug-in provider transcripts. hourly, hourly_plan, cumulative, meta and model_usage
-- hold Claude transcripts only, so their readers need no filter. provider is the plug-in's id (the
-- transcript folder), never derived from the model id. user is the row ("<user>_work" for a connected
-- plan); plan is "shared" or the connected plan's id.
CREATE TABLE IF NOT EXISTS provider_hourly (
  user     TEXT NOT NULL,
  provider TEXT NOT NULL,
  plan     TEXT NOT NULL,
  hour_utc TEXT NOT NULL,
  total    INTEGER NOT NULL DEFAULT 0,
  output   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user, provider, plan, hour_utc)
);
CREATE TABLE IF NOT EXISTS provider_model_usage (
  user           TEXT NOT NULL,
  provider       TEXT NOT NULL,
  minute_utc     TEXT NOT NULL,
  model          TEXT NOT NULL,
  input          INTEGER NOT NULL DEFAULT 0,
  output         INTEGER NOT NULL DEFAULT 0,
  cache_creation INTEGER NOT NULL DEFAULT 0,
  cache_read     INTEGER NOT NULL DEFAULT 0,
  total          INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user, provider, minute_utc, model)
);
-- One row per provider transcript with usage: session counts and last activity per row.
CREATE TABLE IF NOT EXISTS provider_sessions (
  user          TEXT NOT NULL,
  provider      TEXT NOT NULL,
  path          TEXT NOT NULL,
  last_activity TEXT,
  PRIMARY KEY (user, provider, path)
);
CREATE TABLE IF NOT EXISTS cumulative (
  user           TEXT PRIMARY KEY,
  input          INTEGER NOT NULL DEFAULT 0,
  output         INTEGER NOT NULL DEFAULT 0,
  cache_creation INTEGER NOT NULL DEFAULT 0,
  cache_read     INTEGER NOT NULL DEFAULT 0,
  total          INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS offsets (
  user   TEXT NOT NULL,
  path   TEXT NOT NULL,
  offset INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user, path)
);
-- Which account the box's own CLI login was at each change (see transcripts.ts accountUser).
-- One row per switch, written by the collector when ~/.claude.json names a different account.
CREATE TABLE IF NOT EXISTS login_periods (
  since_ms INTEGER PRIMARY KEY,
  email    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
  user          TEXT PRIMARY KEY,
  sessions      INTEGER NOT NULL DEFAULT 0,
  models        TEXT NOT NULL DEFAULT '[]',
  last_activity TEXT
);

-- External peers: usage pulled from ANOTHER claude-terminal instance (a friend who
-- runs their own copy and exposes /usage/export). These are snapshots, not deltas:
-- the external collector REPLACEs a peer's rows each pull, so they hold absolute
-- values and never double-count. Kept in their own tables so they never touch the
-- local collector's offset/delta bookkeeping, and so they can be shown on the board
-- while being excluded from the money split. peer = the label from config.
CREATE TABLE IF NOT EXISTS external_cum (
  peer           TEXT NOT NULL,
  user           TEXT NOT NULL,
  name           TEXT NOT NULL DEFAULT '',
  input          INTEGER NOT NULL DEFAULT 0,
  output         INTEGER NOT NULL DEFAULT 0,
  cache_creation INTEGER NOT NULL DEFAULT 0,
  cache_read     INTEGER NOT NULL DEFAULT 0,
  total          INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (peer, user)
);
CREATE TABLE IF NOT EXISTS external_hourly (
  peer     TEXT NOT NULL,
  user     TEXT NOT NULL,
  hour_utc TEXT NOT NULL,
  total    INTEGER NOT NULL DEFAULT 0,
  output   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (peer, user, hour_utc)
);
CREATE TABLE IF NOT EXISTS external_meta (
  peer          TEXT NOT NULL,
  user          TEXT NOT NULL,
  sessions      INTEGER NOT NULL DEFAULT 0,
  models        TEXT NOT NULL DEFAULT '[]',
  last_activity TEXT,
  fetched_at    TEXT,
  PRIMARY KEY (peer, user)
);
-- Each reading of a provider's shared-plan limits, one row per window, the history a weight fit needs
-- (subscription_samples is Claude's). Written by provider-ration.ts on the owner's server only.
CREATE TABLE IF NOT EXISTS provider_limit_samples (
  ts_utc       TEXT NOT NULL,  -- ISO 8601, when the sample was taken
  provider     TEXT NOT NULL,
  plan         TEXT NOT NULL,  -- "shared"
  limit_group  TEXT NOT NULL,  -- the provider's limitGroup(); "" when it has one limit
  limit_window TEXT NOT NULL,  -- "weekly" or "5h"
  utilization  REAL,           -- percent used 0-100
  resets_at    TEXT,
  PRIMARY KEY (ts_utc, provider, plan, limit_group, limit_window)
);
-- A peer's non-Claude output per hour, from the growth of its monthly model totals between two pulls
-- (its export has no per-model hours). Starts with the first pull that has a previous one.
CREATE TABLE IF NOT EXISTS external_provider_hourly (
  peer     TEXT NOT NULL,
  user     TEXT NOT NULL,
  provider TEXT NOT NULL,
  hour_utc TEXT NOT NULL,
  output   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (peer, user, provider, hour_utc)
);
CREATE TABLE IF NOT EXISTS external_model_usage (
  peer   TEXT NOT NULL,
  user   TEXT NOT NULL,
  mk     TEXT NOT NULL,   -- month YYYY-MM (UTC)
  model  TEXT NOT NULL,
  output INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (peer, user, mk, model)
);
`;

export type LimitSample = { ts_utc: string; provider: string; plan: string; limit_group: string; limit_window: "weekly" | "5h"; utilization: number | null; resets_at: string | null };

// One provider's samples since a time, oldest first.
export function providerLimitSamples(db: Database, provider: string, sinceUtc = ""): LimitSample[] {
  return db.query<LimitSample, [string, string]>("SELECT * FROM provider_limit_samples WHERE provider = ? AND ts_utc >= ? ORDER BY ts_utc, limit_group, limit_window").all(provider, sinceUtc);
}

export function openDb(path: string): Database {
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA);
  return db;
}
