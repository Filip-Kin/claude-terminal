// What a chat's tokens take from the shared Claude plan's limits. Anthropic reports the limits only for
// the whole plan, so a chat's share is its tokens at list price, divided by what one percent of the
// limit has cost lately, measured from this box's own samples: the size of the limit changes (it holds
// about three times as much since 2026-12-22). The owner's server writes the rate and the last limit
// reading to <ration dir>/claude-rate.json, the folder guests mount read-only. It reads samples the
// collector already took and never asks Anthropic.
import { Database } from "bun:sqlite";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RATION_DIR } from "./ration.ts";
import { costOf, type TokenSet } from "./wrapped-stats.ts";

export type Win = { utilization: number | null; resetsAt: string | null };
export type ClaudeRate = {
  computedAt: string;
  readAt: string | null; // when Anthropic's figures were read
  week: Win | null; fiveHour: Win | null;
  usdPerPct: { week: number | null; fiveHour: number | null }; // list-price dollars, each reply counted once
};
export type Quota = { week: number | null; fiveHour: number | null; margin: number }; // percent points; the true value lies within / and * margin

const dir = () => process.env.CT_RATION_DIR || (process.env.NODE_ENV === "test" ? join(RATION_DIR, "test-off") : RATION_DIR);
export const rateFile = () => join(dir(), "claude-rate.json");
const LOOKBACK_MS = 48 * 3600_000, MIN_POINTS = 3, READ_MS = 60_000, RATE_MS = 10 * 60_000, STALE_MS = 15 * 60_000;
// model_usage adds a reply's usage once per transcript line, and a reply has one line per content block.
// By cost that is 2.51 times the real count (239 transcripts, 2026-12-25; single chats 1.0 to 3.7). A
// chat's own tokens are counted once per reply, so the rate is brought to the same count here. If the
// collectors start to count once, this becomes 1.
export const LINES_PER_REPLY = 2.51;
// Checked on 28 days of samples: over 5-point steps the estimate was 0.71 to 1.26 of the real move (10th
// to 90th percentile). One chat is less even than the whole plan (one model, its own cache use).
export const CLAUDE_MARGIN = 1.5;

// #region a model's list price
const FAMILY: [RegExp, string][] = [[/fable|mythos/, "claude-fable-5-2"], [/opus/, "claude-opus-5-6"], [/haiku/, "claude-haiku-5-5"], [/./, "claude-sonnet-5-6"]];
export const listCost = (model: string, t: TokenSet): number => costOf(model, t) ?? costOf(FAMILY.find(([re]) => re.test(model))![1], t)!;
// #endregion

// #region the rate
type Sample = { ts: number; util: number; win: number };
const minute = (ms: number) => new Date(ms).toISOString().slice(0, 16);
// Dollars per percent: what was spent between the first and the last whole-percent step of each window
// in the lookback, over the points it moved. Null when the limit moved too little to tell.
export function usdPerPct(samples: Sample[], spent: (fromMs: number, toMs: number) => number): number | null {
  let usd = 0, points = 0, from: Sample | undefined, last: Sample | undefined, prev: Sample | undefined;
  const close = () => { if (from && last && last.util > from.util) { usd += spent(from.ts, last.ts); points += last.util - from.util; } from = last = undefined; };
  for (const s of samples) {
    if (prev && (s.win !== prev.win || s.util < prev.util)) close();
    else if (prev && s.util > prev.util) { from ??= s; last = s; }
    prev = s;
  }
  close();
  return points >= MIN_POINTS && usd > 0 ? usd / points / LINES_PER_REPLY : null;
}
export function measureRate(db: Database, now = Date.now()): ClaudeRate["usdPerPct"] {
  const since = now - LOOKBACK_MS;
  const rows = db.query("SELECT minute_utc m, model, SUM(input) i, SUM(output) o, SUM(cache_creation) w, SUM(cache_read) r FROM model_usage WHERE user NOT LIKE '%\\_work' ESCAPE '\\' AND minute_utc >= ? GROUP BY 1, 2 ORDER BY 1").all(minute(since)) as { m: string; model: string; i: number; o: number; w: number; r: number }[];
  const spend = rows.map((r) => ({ m: r.m, usd: listCost(r.model, { input: r.i, output: r.o, cacheWrite: r.w, cacheRead: r.r }) }));
  const spent = (a: number, b: number) => { const from = minute(a), to = minute(b); let t = 0; for (const x of spend) if (x.m >= from && x.m < to) t += x.usd; return t; };
  const of = (col: "seven_day" | "five_hour") => usdPerPct(db.query(`SELECT ts, ${col}_util util, ${col}_window win FROM subscription_samples WHERE ts >= ? AND ${col}_util IS NOT NULL AND ${col}_window IS NOT NULL ORDER BY ts`).all(since) as Sample[], spent);
  return { week: of("seven_day"), fiveHour: of("five_hour") };
}
// #endregion

// #region the file
let measured: { at: number; rate: ClaudeRate["usdPerPct"] } | undefined;
export function writeClaudeRate(dbPath: string, now = Date.now()): void {
  const db = new Database(dbPath, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 2000;");
    if (!measured || now - measured.at >= RATE_MS) measured = { at: now, rate: measureRate(db, now) };
    const r = db.query("SELECT fetched_at f, seven_day_util wu, seven_day_reset wr, five_hour_util hu, five_hour_reset hr FROM subscription_samples ORDER BY ts DESC LIMIT 1").get() as { f: number | null; wu: number | null; wr: string | null; hu: number | null; hr: string | null } | null;
    const win = (utilization: number | null | undefined, resetsAt: string | null | undefined): Win | null => (utilization == null ? null : { utilization, resetsAt: resetsAt ?? null });
    const state: ClaudeRate = { computedAt: new Date(now).toISOString(), readAt: r?.f ? new Date(r.f).toISOString() : null, week: win(r?.wu, r?.wr), fiveHour: win(r?.hu, r?.hr), usdPerPct: measured.rate };
    writeFileSync(`${rateFile()}.tmp`, JSON.stringify(state) + "\n", { mode: 0o644 });
    renameSync(`${rateFile()}.tmp`, rateFile());
  } finally { db.close(); }
}
export function startClaudeRate(dbPath: string): void {
  const run = () => { try { writeClaudeRate(dbPath); } catch (e) { console.error("[limit-rate] not written:", (e as Error).message); } };
  setTimeout(run, 5_000).unref?.();
  setInterval(run, READ_MS).unref?.();
}
// The shared plan's limits and rate, or null when the owner's server has not written them lately.
export function readClaudeRate(now = Date.now()): ClaudeRate | null {
  try {
    const s = JSON.parse(readFileSync(rateFile(), "utf8")) as ClaudeRate;
    return now - Date.parse(s.computedAt) <= STALE_MS ? s : null;
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error("[limit-rate] not read:", (e as Error).message); return null; }
}
// #endregion

// The points of the limits these tokens took on the shared Claude plan.
export function claudeQuota(model: string, t: TokenSet, rate = readClaudeRate()): Quota | null {
  if (!rate?.usdPerPct.week) return null;
  const usd = listCost(model, t), h = rate.usdPerPct.fiveHour;
  return { week: usd / rate.usdPerPct.week, fiveHour: h ? usd / h : null, margin: CLAUDE_MARGIN };
}
