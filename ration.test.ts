import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { blockBudget, computeState, computeTrack, estimatedUtil, floorToGrid, lastTickMs, latestReading, measureTokensPerPct, planEndMs, plannedPct, type Sample } from "./ration.ts";

const RESET = "2026-11-30T07:00:00Z";
const T = (iso: string) => Date.parse(iso);
const NOW = T("2026-11-26T13:00:00Z"); // 78 h into a 156 h plan: planned 50%
const H = 3600_000;

test("planned line: 0 at window start, 100 at reset - 12 h", () => {
  expect(plannedPct(RESET, T("2026-11-23T07:00:00Z"))).toBe(0);
  expect(plannedPct(RESET, NOW)).toBe(50);
  expect(plannedPct(RESET, T("2026-11-29T19:00:00Z"))).toBe(100);
  expect(plannedPct(RESET, T("2026-11-30T01:00:00Z"))).toBe(100);
});

test("start floors to the 03/09/15/21 Detroit grid", () => {
  expect(floorToGrid(NOW)).toBe(T("2026-11-26T08:00:00Z")); // 08:00 EST -> 03:00 EST
  expect(floorToGrid(T("2026-11-26T02:30:00Z"))).toBe(T("2026-11-26T02:00:00Z")); // 21:30 EST -> 21:00
  expect(floorToGrid(T("2026-11-26T14:00:00Z"))).toBe(T("2026-11-26T14:00:00Z"));
  expect(floorToGrid(T("2026-11-01T07:30:00Z"))).toBe(T("2026-11-01T01:00:00Z")); // DST night: 02:30 EST -> 21:00 EDT
});

test("tokens per percent: median step, null without steps", () => {
  const s = (h: number, util: number, w: number): Sample => ({ ts: h * H, util, w });
  expect(measureTokensPerPct([])).toBeNull();
  expect(measureTokensPerPct([s(0, 50, 0), s(1, 51, 1000)])).toBeNull();
  expect(measureTokensPerPct([s(0, 50, 0), s(1, 51, 1000), s(2, 52, 2000), s(3, 56, 6000)])).toBe(1000);
});

// #region block budget and limit
// NOW 08:00 EST is in the block 03:00 to 09:00 EST (08:00Z to 14:00Z). The plan is 156 h, so the block
// ends 79 h in: budget 79/156 = 50.64%, limit 60.64%.
const r = (util: number) => ({ util, resetAt: RESET });
test("budget is the planned utilization at the END of the block", () => {
  const b = blockBudget(RESET, NOW);
  expect(b.blockEnd).toBe(T("2026-11-26T14:00:00Z"));
  expect(Math.round(b.budget * 100) / 100).toBe(50.64);
  expect(blockBudget(RESET, T("2026-11-29T18:00:00Z")).budget).toBe(100); // the last block is capped at the plan end
});
test("under the limit: not spent, headroom is limit minus utilization", () => {
  expect(computeTrack(r(60), 0, null, NOW)).toMatchObject({ active: true, spent: false, used: 60, allowance: 60.64, remaining: 0.64, nextAt: null, util: 60, planned: 50, ahead: 10 });
});
test("over the limit: spent until the next block lifts it, the bug shape of 2026-12-02 (limit moves up in steps, not smoothly)", () => {
  // 61 > 60.64; the block 09:00 to 15:00 EST has budget 85/156 = 54.49, limit 64.49 > 61
  expect(computeTrack(r(61), 0, null, NOW)).toMatchObject({ spent: true, remaining: -0.36, nextAt: "2026-11-26T14:00:00.000Z", nextAtLabel: "09:00" });
  // 66 is above 64.49 too; the block 15:00 to 21:00 EST has limit 68.33
  expect(computeTrack(r(66), 0, null, NOW)).toMatchObject({ spent: true, nextAt: "2026-11-26T20:00:00.000Z", nextAtLabel: "15:00" });
});
test("exactly at the limit is spent", () => {
  expect(computeTrack(r(blockBudget(RESET, NOW).budget + 10), 0, null, NOW).spent).toBe(true);
});
test("spent with no later block that lifts it: no next time", () => {
  const late = T("2026-11-29T18:00:00Z");
  expect(computeTrack(r(111), 0, null, late)).toMatchObject({ spent: true, nextAt: null, nextAtLabel: null });
});
test("the last block never spends a track under 110%", () => {
  expect(computeTrack(r(100), 0, null, T("2026-11-29T18:00:00Z"))).toMatchObject({ spent: false, remaining: 10 });
});
test("no reading: inactive, nothing spent", () => {
  expect(computeTrack(null, 0, 1000, NOW)).toMatchObject({ active: false, spent: false, util: 0, tokensPerPct: 1000 });
});
// #endregion

// #region plan end override
// Window start 11-23T07:00Z. END is 120 h in, so NOW (78 h) is planned 65%, against 50% by default.
const END = "2026-11-28T07:00:00Z";

test("override inside the window: 100 at the override, line scaled", () => {
  expect(planEndMs(RESET, END)).toBe(T(END));
  expect(plannedPct(RESET, T(END), END)).toBe(100);
  expect(plannedPct(RESET, T("2026-11-25T19:00:00Z"), END)).toBe(50);
  expect(plannedPct(RESET, NOW, END)).toBe(65);
  expect(blockBudget(RESET, T("2026-11-28T06:00:00Z"), END).budget).toBe(100); // capped at the override
});
test("override outside the window or unreadable is ignored", () => {
  const def = T("2026-11-29T19:00:00Z");
  for (const bad of ["2026-11-21T07:00:00Z", "2026-11-23T07:00:00Z", "2026-11-29T20:00:00Z", "2026-12-05T07:00:00Z", "soon", "", null, undefined]) {
    expect(planEndMs(RESET, bad)).toBe(def);
    expect(plannedPct(RESET, NOW, bad)).toBe(50);
  }
});
test("override lifts the limit: 70 is spent without it, not spent with it", () => {
  expect(computeTrack(r(70), 0, null, NOW).spent).toBe(true);
  expect(computeTrack(r(70), 0, null, NOW, END)).toMatchObject({ spent: false, allowance: 75.83, planned: 65, ahead: 5 });
});
test("next time follows the override", () => {
  expect(computeTrack(r(77), 0, null, NOW).nextAt).toBe("2026-11-27T14:00:00.000Z");
  expect(computeTrack(r(77), 0, null, NOW, END)).toMatchObject({ spent: true, nextAt: "2026-11-26T14:00:00.000Z" });
});
test("computeState: the override moves the weekly track only", () => {
  const d = db();
  addSample(d, NOW, 70, {}, fableScoped(70));
  const { weekly, fable } = computeState(d, {}, NOW, { weeklyPlanEnd: END }).tracks;
  expect(weekly).toMatchObject({ spent: false, planned: 65 });
  expect(fable).toMatchObject({ spent: true, planned: 50 });
});
// #endregion

// #region plan start override (a limit reset in the middle of the window)
// The reset of 2026-12-24 23:44 EST: 98% to 0% with the window reset unchanged. Plan end 12-27 14:00 EST.
const XRESET = "2026-12-28T07:00:00Z", START = "2026-12-24T23:44:00-05:00", XNOW = T("2026-12-25T05:01:51Z");
test("a fresh limit is paced from the reset, not from the window start", () => {
  const x = (util: number) => ({ util, resetAt: XRESET });
  // Without the start the line stands at 60% and the limit near 72%: 50% used in 17 min would pass.
  expect(computeTrack(x(50), 0, null, XNOW)).toMatchObject({ spent: false, planned: 60.28 });
  expect(computeTrack(x(50), 0, null, XNOW, null, START)).toMatchObject({ spent: true, planned: 0.48, allowance: 15.25 });
  expect(computeTrack(x(2), 0, null, XNOW, null, START)).toMatchObject({ spent: false, ahead: 1.52 });
  expect(plannedPct(XRESET, T(START), null, START)).toBe(0);
  expect(plannedPct(XRESET, T("2026-12-27T14:00:00-05:00"), null, START)).toBe(100);
});
test("start outside the window, at or after the plan end, or unreadable is ignored", () => {
  for (const bad of ["2026-11-21T07:00:00Z", "2026-11-29T19:00:00Z", "2026-12-05T07:00:00Z", "soon", "", null, undefined]) expect(plannedPct(RESET, NOW, null, bad)).toBe(50);
  expect(plannedPct("2027-01-04T07:00:00Z", T("2026-12-31T13:00:00Z"), null, START)).toBe(50); // the next window
});
test("computeState: the start moves both tracks", () => {
  const d = db();
  addSample(d, NOW, 5, {}, fableScoped(5));
  const { weekly, fable } = computeState(d, {}, NOW, { planStart: "2026-11-26T07:00:00Z" }).tracks;
  expect(weekly.planned).toBe(7.14); // 6 h of 84 h
  expect(fable?.planned).toBe(7.14);
});
// #endregion

// #region tokens since the last whole-percent step
test("tokens since the last step add a fraction below the next step", () => {
  expect(estimatedUtil(60, 500, 1000)).toBe(60.5);
  expect(estimatedUtil(60, 5000, 1000)).toBe(60.99); // a whole step would already have shown
  expect(estimatedUtil(60, 500, null)).toBe(60);
  expect(estimatedUtil(60, 0, 1000)).toBe(60);
});
test("the fraction decides the block edge: 60.5 is under 60.64, 60.7 is over", () => {
  expect(computeTrack(r(60), 500, 1000, NOW)).toMatchObject({ spent: false, used: 60.5, remaining: 0.14 });
  expect(computeTrack(r(60), 700, 1000, NOW)).toMatchObject({ spent: true, used: 60.7 });
});
test("last tick time", () => {
  expect(lastTickMs([{ ts: 1, util: 5, w: 0 }, { ts: 2, util: 5, w: 1 }, { ts: 3, util: 6, w: 2 }, { ts: 4, util: 6, w: 3 }])).toBe(3);
  expect(lastTickMs([{ ts: 1, util: 5, w: 0 }])).toBeNull();
});
// #endregion

// #region database
function db() {
  const d = new Database(":memory:");
  d.exec("CREATE TABLE subscription_samples (ts INTEGER, seven_day_util REAL, seven_day_reset TEXT, per_model_output TEXT, model_scoped TEXT)");
  d.exec("CREATE TABLE model_usage (user TEXT, minute_utc TEXT, model TEXT, output INTEGER, total INTEGER)");
  return d;
}
const fableScoped = (u: number) => JSON.stringify([{ display_name: "Fable", utilization: u, resets_at: RESET }]);
const addSample = (d: Database, ts: number, util: number, out: Record<string, number>, scoped: string | null) =>
  d.query("INSERT INTO subscription_samples VALUES (?, ?, ?, ?, ?)").run(ts, util, RESET, JSON.stringify(out), scoped);

test("no samples: weekly inactive at zero, Fable null", () => {
  const state = computeState(db(), {}, NOW);
  expect(state.tracks.weekly).toMatchObject({ active: false, spent: false, util: 0, tokensPerPct: null });
  expect(state.tracks.fable).toBeNull();
});

test("Fable null when the latest sample has no Fable entry", () => {
  const d = db();
  addSample(d, NOW - H, 50, {}, fableScoped(10));
  addSample(d, NOW, 50, {}, JSON.stringify([{ display_name: "Other", utilization: 1, resets_at: RESET }]));
  expect(latestReading(d, "fable")).toBeNull();
  expect(computeState(d, {}, NOW).tracks.fable).toBeNull();
});

test("end to end: tokens since the last step on top, _work excluded, Fable counted only on its track", () => {
  const d = db();
  addSample(d, NOW - 10 * H, 56, { "claude-sonnet-5": 0 }, fableScoped(20));
  addSample(d, NOW - 8 * H, 57, { "claude-sonnet-5": 1000 }, fableScoped(20));
  addSample(d, NOW - 6 * H, 58, { "claude-sonnet-5": 2000 }, fableScoped(20));
  addSample(d, NOW, 62, { "claude-sonnet-5": 6000 }, fableScoped(20));
  const use = (user: string, minute: string, model: string, out: number) => d.query("INSERT INTO model_usage VALUES (?, ?, ?, ?, ?)").run(user, minute, model, out, out);
  use("filip", "2026-11-26T12:59", "claude-sonnet-5", 50000); // before the last step
  use("filip", "2026-11-26T13:00", "claude-sonnet-5", 400);
  use("guest_work", "2026-11-26T13:00", "claude-sonnet-5", 99999);
  use("filip", "2026-11-26T13:00", "claude-fable-5-2", 100);
  const { weekly, fable } = computeState(d, {}, NOW).tracks;
  // 400 + 100 * 4.5 = 850 tokens at 1000 per percent: 62.85
  expect(weekly).toMatchObject({ active: true, tokensPerPct: 1000, used: 62.85, allowance: 60.64, spent: true, util: 62, nextAt: "2026-11-26T14:00:00.000Z" });
  expect(fable).toMatchObject({ active: true, spent: false, util: 20, used: 20, tokensPerPct: null });
});
// #endregion

test("model weights: 5.6 models weigh like their 5.5 siblings", async () => {
  const { makeModelWeight } = await import("./model-weights");
  const { modelWeight } = makeModelWeight();
  expect(modelWeight("claude-opus-5-6")).toBe(modelWeight("claude-opus-5-5"));
  expect(modelWeight("claude-sonnet-5-6")).toBe(modelWeight("claude-sonnet-5-5"));
  expect(modelWeight("claude-opus-5-6")).toBe(1.6);
});
