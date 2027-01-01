// Usage ration: the ONE computation. Two tracks, the shared weekly limit and the Fable model limit.
// The plan (0% at the window start, 100% at reset - 12 h) is cut into 6 h blocks. Two config keys move
// it inside the current window: ration.planStart (both tracks; a limit reset in the middle of the
// window) and ration.planEnd (weekly track; an earlier end). The budget of a
// block is the planned utilization at the END of that block; the limit is the budget plus
// EXTRA_POINTS. A track is spent while the limit's utilization is at or over that limit, and stays
// spent until a later block's limit is above it. No state is kept: the same formula every minute.
// Utilization moves in whole percent, so the tokens used since its last step are added as a fraction
// (tokens / tokens-per-percent). Usage is weighted output tokens on the shared plan.
// Consumers (all read the file this writes): claude-ration-tick (root timer: kills Claude while the
// weekly track is spent), the UserPromptSubmit hook (bin/ct-ration-hook), /app/api/ration + /ration
// (UI bar), /app send refusal.
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, symlinkSync, lstatSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { makeModelWeight } from "./model-weights.ts";

// #region types and constants
export type TrackName = "weekly" | "fable";
export type Reading = { util: number; resetAt: string }; // the limit's current utilization and window reset
export type Track = {
  active: boolean; spent: boolean; used: number; allowance: number; remaining: number;
  nextAt: string | null; nextAtLabel: string | null; util: number; planned: number; ahead: number; tokensPerPct: number | null;
};
export type RationState = { computedAt: string; tracks: { weekly: Track; fable: Track | null } };
type Db = { query: (q: string) => { all: (...a: unknown[]) => unknown[] } };

export const RATION_DIR = "/var/lib/claude-terminal/ration";
const RATION_LINK = "/var/lib/claude-terminal/ration.json";
// CT_RATION_DIR moves every ration file. A test run without it gets no folder, never the box's.
export const rationDir = (): string => process.env.CT_RATION_DIR || (process.env.NODE_ENV === "test" ? "/nonexistent/ration" : RATION_DIR);
const rationFile = () => join(rationDir(), "ration.json");
// The legacy link sits beside the box's folder only.
const rationLink = () => (rationDir() === RATION_DIR ? RATION_LINK : null);

const H = 3600_000;
export const PERIOD_MS = 6 * H;
export const WINDOW_MS = 7 * 24 * H;
export const PLAN_END_BEFORE_RESET_MS = 12 * H;
export const EXTRA_POINTS = 10; // the limit is the block budget plus this
export const SAMPLE_LOOKBACK_MS = 48 * H;

const r2 = (n: number) => Math.round(n * 100) / 100;
const isFable = (s: string) => s.toLowerCase().includes("fable");
export function hhmmDetroit(d: Date): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "America/Detroit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
}
/** The clock time, with the weekday when it is not today: "15:00", "Sun 15:00". */
export function whenDetroit(d: Date, nowMs: number): string {
  const day = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "America/Detroit", weekday: "short", day: "numeric", month: "numeric" }).format(ms);
  return (day(d.getTime()) === day(nowMs) ? "" : `${day(d.getTime()).slice(0, 3)} `) + hhmmDetroit(d);
}
// #endregion

// #region planned line and grid
/**
 * When the plan reaches 100%: reset - 12 h, or the override when it lies between the window start and
 * that default. Any other override belongs to another window or is unreadable, and is ignored.
 */
export function planEndMs(resetAt: string, override?: string | null): number {
  const resetMs = Date.parse(resetAt), def = resetMs - PLAN_END_BEFORE_RESET_MS;
  const t = override ? Date.parse(override) : NaN;
  return t > resetMs - WINDOW_MS && t < def ? t : def;
}

/**
 * When the plan leaves 0%: the window start (reset - 7 d), or the override when it lies between that
 * and the plan end. Any other override belongs to another window or is unreadable, and is ignored.
 */
export function planStartMs(resetAt: string, planEnd?: string | null, override?: string | null): number {
  const def = Date.parse(resetAt) - WINDOW_MS;
  const t = override ? Date.parse(override) : NaN;
  return t > def && t < planEndMs(resetAt, planEnd) ? t : def;
}

/** Planned utilization: 0% at the plan start rising straight to 100% at the plan end. */
export function plannedPct(resetAt: string, nowMs: number, planEnd?: string | null, planStart?: string | null): number {
  const from = planStartMs(resetAt, planEnd, planStart), to = planEndMs(resetAt, planEnd);
  return Math.min(100, Math.max(0, (100 * (nowMs - from)) / (to - from)));
}

const detroitParts = (ms: number) => Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "America/Detroit", hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23" }).formatToParts(new Date(ms)).map((p) => [p.type, Number(p.value)]));

/** Floors a time to the 6 h grid 03:00/09:00/15:00/21:00 America/Detroit. */
export function floorToGrid(ms: number): number {
  const p = detroitParts(ms);
  let c = ms - ((((p.hour - 3) % 6) + 6) % 6) * H - p.minute * 60_000 - p.second * 1000 - (ms % 1000);
  // On a DST night the elapsed hours differ from the wall-clock hours: step back onto the grid.
  const off = (((detroitParts(c).hour - 3) % 6) + 6) % 6;
  if (off) c -= off * H;
  return c;
}
// #endregion

// #region tokens per percent
// seven_day_util (and the Fable utilization) move in whole percent. A tick is a sample whose util
// differs from the previous one; tokens per 1% is the median weighted output per util step between ticks.
export type Sample = { ts: number; util: number; w: number }; // w = cumulative weighted output
const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

/** Median weighted tokens per 1% across the samples' util ticks, or null when no step is measurable. */
export function measureTokensPerPct(samples: Sample[]): number | null {
  const ticks: Sample[] = [];
  for (let i = 1; i < samples.length; i++) if (samples[i].util !== samples[i - 1].util) ticks.push(samples[i]);
  const steps: number[] = [];
  for (let i = 1; i < ticks.length; i++) {
    const du = ticks[i].util - ticks[i - 1].util, dw = ticks[i].w - ticks[i - 1].w;
    if (du > 0 && dw > 0) steps.push(dw / du);
  }
  return steps.length ? Math.round(median(steps)) : null;
}
/** Time of the latest sample whose utilization differs from the sample before it, or null. */
export function lastTickMs(samples: Sample[]): number | null {
  for (let i = samples.length - 1; i > 0; i--) if (samples[i].util !== samples[i - 1].util) return samples[i].ts;
  return null;
}
// #endregion

// #region database reads
const minuteKey = (ms: number) => new Date(ms).toISOString().slice(0, 16);

/**
 * Per-model output on the SHARED limit, optionally from a time on: "<user>_work" rows (another plan:
 * the box work login, or a guest on its own plan, see transcripts.ts accountRouter) never draw on it.
 */
export function sharedModelOutput(db: Db, sinceMs?: number): Record<string, { output: number; total: number }> {
  const out: Record<string, { output: number; total: number }> = {};
  const since = sinceMs == null ? "" : minuteKey(sinceMs);
  for (const r of db.query("SELECT model, SUM(output) AS output, SUM(total) AS total FROM model_usage WHERE user NOT LIKE '%\\_work' ESCAPE '\\' AND minute_utc >= ? GROUP BY model").all(since) as { model: string; output: number; total: number }[])
    out[r.model] = { output: r.output, total: r.total };
  return out;
}

/** Weighted shared output since a time; the Fable track counts only Fable models. */
export function sharedWeightedSince(db: Db, sinceMs: number, modelWeights: Record<string, number>, track: TrackName): number {
  const { modelWeight } = makeModelWeight(modelWeights);
  let w = 0;
  for (const [m, v] of Object.entries(sharedModelOutput(db, sinceMs))) if (track === "weekly" || isFable(m)) w += modelWeight(m) * v.output;
  return w;
}

const fableEntry = (json: string | null): { utilization: number; resets_at: string } | null => {
  try {
    const e = (JSON.parse(json ?? "[]") as { display_name?: string; utilization?: unknown; resets_at?: unknown }[]).find((x) => isFable(String(x?.display_name ?? "")));
    return e && typeof e.utilization === "number" && typeof e.resets_at === "string" ? { utilization: e.utilization, resets_at: e.resets_at } : null;
  } catch { return null; }
};

/** Cumulative weighted output per sample against the track's utilization, using the server's per-model weights. */
export function loadSamples(db: Db, sinceMs: number, modelWeights: Record<string, number> = {}, track: TrackName = "weekly"): Sample[] {
  const { modelWeight } = makeModelWeight(modelWeights);
  const rows = (track === "weekly"
    ? db.query("SELECT ts, seven_day_util u, per_model_output p FROM subscription_samples WHERE ts >= ? AND seven_day_util IS NOT NULL AND per_model_output IS NOT NULL ORDER BY ts").all(sinceMs)
    : db.query("SELECT ts, model_scoped s, per_model_output p FROM subscription_samples WHERE ts >= ? AND model_scoped IS NOT NULL AND per_model_output IS NOT NULL ORDER BY ts").all(sinceMs)) as { ts: number; u?: number; s?: string; p: string }[];
  const out: Sample[] = [];
  for (const r of rows) {
    try {
      const util = track === "weekly" ? r.u! : fableEntry(r.s ?? null)?.utilization;
      if (util == null) continue;
      let w = 0;
      for (const [m, n] of Object.entries(JSON.parse(r.p) as Record<string, number>)) if (track === "weekly" || isFable(m)) w += modelWeight(m) * n;
      out.push({ ts: r.ts, util, w });
    } catch { /* malformed row */ }
  }
  return out;
}

/** The track's limit as of the latest sample; Fable is null when that sample has no Fable entry. */
export function latestReading(db: Db, track: TrackName): Reading | null {
  if (track === "weekly") {
    const r = db.query("SELECT seven_day_util u, seven_day_reset r FROM subscription_samples WHERE seven_day_util IS NOT NULL AND seven_day_reset IS NOT NULL ORDER BY ts DESC LIMIT 1").all()[0] as { u: number; r: string } | undefined;
    return r ? { util: r.u, resetAt: r.r } : null;
  }
  const r = db.query("SELECT model_scoped s FROM subscription_samples ORDER BY ts DESC LIMIT 1").all()[0] as { s: string | null } | undefined;
  const e = fableEntry(r?.s ?? null);
  return e ? { util: e.utilization, resetAt: e.resets_at } : null;
}
// #endregion

// #region track
/** Planned utilization at the end of the 6 h block that holds nowMs (never past the plan end). */
export function blockBudget(resetAt: string, nowMs: number, planEnd?: string | null, planStart?: string | null): { budget: number; blockEnd: number } {
  const blockEnd = floorToGrid(nowMs) + PERIOD_MS;
  return { budget: plannedPct(resetAt, Math.min(blockEnd, planEndMs(resetAt, planEnd)), planEnd, planStart), blockEnd };
}

/** The limit's utilization with the tokens since its last whole-percent step added, below the next step. */
export function estimatedUtil(util: number, tokensSinceTick: number, tokensPerPct: number | null): number {
  return tokensPerPct && tokensSinceTick > 0 ? util + Math.min(0.99, tokensSinceTick / tokensPerPct) : util;
}

/**
 * The track now. limit = block budget + EXTRA_POINTS; spent when the estimated utilization is at or
 * over it. While spent, nextAt is the start of the first later block whose limit is above it.
 */
export function computeTrack(r: Reading | null, tokensSinceTick: number, tokensPerPct: number | null, nowMs: number, planEnd?: string | null, planStart?: string | null): Track {
  if (!r) return { active: false, spent: false, used: 0, allowance: 0, remaining: 0, nextAt: null, nextAtLabel: null, util: 0, planned: 0, ahead: 0, tokensPerPct };
  const est = estimatedUtil(r.util, tokensSinceTick, tokensPerPct);
  const { budget, blockEnd } = blockBudget(r.resetAt, nowMs, planEnd, planStart);
  const limit = budget + EXTRA_POINTS, remaining = limit - est, spent = remaining <= 0;
  const planned = plannedPct(r.resetAt, nowMs, planEnd, planStart);
  let next: Date | null = null;
  if (spent) {
    const end = planEndMs(r.resetAt, planEnd);
    for (let start = blockEnd; start < Date.parse(r.resetAt); start += PERIOD_MS) {
      if (plannedPct(r.resetAt, Math.min(start + PERIOD_MS, end), planEnd, planStart) + EXTRA_POINTS > est) { next = new Date(start); break; }
    }
  }
  return { active: true, spent, used: r2(est), allowance: r2(limit), remaining: r2(remaining), nextAt: next?.toISOString() ?? null, nextAtLabel: next ? whenDetroit(next, nowMs) : null, util: r.util, planned: r2(planned), ahead: r2(est - planned), tokensPerPct };
}

/** One tick: both tracks from the database. planStart moves both plan starts, weeklyPlanEnd the weekly plan end only. */
export function computeState(db: Db, modelWeights: Record<string, number>, nowMs: number, opts?: { planStart?: string | null; weeklyPlanEnd?: string | null }): RationState {
  const track = (name: TrackName, r: Reading | null): Track => {
    const samples = loadSamples(db, nowMs - SAMPLE_LOOKBACK_MS, modelWeights, name);
    const tick = lastTickMs(samples);
    return computeTrack(r, r && tick ? sharedWeightedSince(db, tick, modelWeights, name) : 0, measureTokensPerPct(samples), nowMs, name === "weekly" ? opts?.weeklyPlanEnd : undefined, opts?.planStart);
  };
  const weeklyReading = latestReading(db, "weekly");
  const fableReading = latestReading(db, "fable");
  return { computedAt: new Date(nowMs).toISOString(), tracks: { weekly: track("weekly", weeklyReading), fable: fableReading ? track("fable", fableReading) : null } };
}
// #endregion

// #region files
/** Status line for one track. */
export const rationLine = (t: Pick<Track, "spent" | "remaining" | "nextAtLabel">, name = "Ration") =>
  (t.spent ? `${name} spent` : `${name} ${t.remaining.toFixed(2)}% left`) + (t.nextAtLabel ? ` · next at ${t.nextAtLabel}` : "");

const writeJsonAtomic = (path: string, v: unknown) => {
  mkdirSync(rationDir(), { recursive: true, mode: 0o755 });
  writeFileSync(path + ".tmp", JSON.stringify(v, null, 2) + "\n", { mode: 0o644 });
  renameSync(path + ".tmp", path);
};

/** Read the shared state. Stale (> 10 min) or missing = off, so a dead timer never locks anyone out. */
export function readRation(nowMs = Date.now()): RationState | null {
  for (const p of [rationFile(), rationLink()]) {
    if (!p) continue;
    try {
      const s = JSON.parse(readFileSync(p, "utf8")) as RationState;
      if (nowMs - Date.parse(s.computedAt) > 600_000) return null;
      return s;
    } catch { /* try next */ }
  }
  return null;
}

/** Writes ration.json atomically and keeps the legacy symlink pointing at it. */
export function writeRation(s: RationState) {
  writeJsonAtomic(rationFile(), s);
  const link = rationLink();
  if (!link) return;
  try { if (!existsSync(link) || !lstatSync(link).isSymbolicLink()) { try { unlinkSync(link); } catch {} symlinkSync("ration/ration.json", link); } } catch { /* best effort */ }
}
// #endregion
