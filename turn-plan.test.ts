// Per-plan hourly rows: each record is judged at its turn start and stored under the plan id that
// produced it (collector.ts hourly_plan), and a session keeps its start plan across a mid-turn switch.
import { expect, test, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";

import { join } from "node:path";
import { tmpTracker } from "./tmpdirs";
const tmp = tmpTracker();
afterAll(tmp.clean);

// Two days back on an hour boundary: the collector backfill only reads the last 9 days, so a fixed date goes stale.
const T0 = Math.floor((Date.now() - 2 * 86400e3) / 3600e3) * 3600e3;
const iso = (min: number) => new Date(T0 + min * 60_000).toISOString();
const prompt = (min: number) => JSON.stringify({ type: "user", timestamp: iso(min), message: { role: "user", content: "go" } });
const toolRes = (min: number) => JSON.stringify({ type: "user", timestamp: iso(min), message: { role: "user", content: [{ type: "tool_result", content: "x" }] } });
const reply = (min: number, out: number) => JSON.stringify({ type: "assistant", timestamp: iso(min), message: { model: "claude-sonnet-5", usage: { input_tokens: 1, output_tokens: out } } });

// periods: [minute offset from T0, plan]
function run(periods: [number, string][], lines: string[]) {
  const root = tmp.dir("tp-");
  const planDir = join(root, "plan"), dataDir = join(root, "projects", "p");
  mkdirSync(join(planDir, "owner"), { recursive: true }); mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(planDir, "owner", "plan.json"), JSON.stringify({ plan: "shared", plans: [{ id: "aaaaaaaa", name: "A" }, { id: "bbbbbbbb", name: "B" }], periods: periods.map(([m, plan]) => ({ since: T0 + m * 60_000, plan })) }));
  writeFileSync(join(dataDir, "s.jsonl"), lines.join("\n") + "\n");
  const cfgPath = join(root, "config.json");
  writeFileSync(cfgPath, JSON.stringify({ owner: "owner", dataDir: join(root, "projects"), db: join(root, "u.db"), port: 1 }));
  const r = Bun.spawnSync(["bun", "run", join(import.meta.dir, "collector.ts"), cfgPath], { env: { ...process.env, CT_HOST_PLAN_DIR: planDir } });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  const db = new Database(join(root, "u.db"), { readonly: true });
  const rows = db.query("SELECT plan, hour_utc, output FROM hourly_plan ORDER BY plan, hour_utc").all() as { plan: string; hour_utc: string; output: number }[];
  const work = db.query("SELECT user, output FROM hourly ORDER BY user").all() as { user: string; output: number }[];
  return { rows, work };
}
const byPlan = (rows: { plan: string; output: number }[]) => Object.fromEntries(rows.map((r) => [r.plan, r.output]));

test("one hour with shared then own output keeps both series", () => {
  const { rows, work } = run([[0, "shared"], [30, "aaaaaaaa"]], [prompt(5), reply(6, 100), prompt(40), reply(41, 700)]);
  expect(byPlan(rows)).toEqual({ shared: 100, aaaaaaaa: 700 });
  expect(work).toEqual([{ user: "owner", output: 100 }, { user: "owner_work", output: 700 }]);
});

test("one hour across two connected plans keeps both", () => {
  const { rows } = run([[0, "aaaaaaaa"], [30, "bbbbbbbb"]], [prompt(5), reply(6, 100), prompt(40), reply(41, 700)]);
  expect(byPlan(rows)).toEqual({ aaaaaaaa: 100, bbbbbbbb: 700 });
});

test("a turn started before a switch stays on its start plan", () => {
  // prompt at 20 on shared, switch at 30, the turn's later replies (tool results, 35 and 45) still shared
  const { rows } = run([[0, "shared"], [30, "aaaaaaaa"]], [prompt(20), reply(21, 10), toolRes(35), reply(36, 20), toolRes(44), reply(45, 30), prompt(50), reply(51, 400)]);
  expect(byPlan(rows)).toEqual({ shared: 60, aaaaaaaa: 400 });
});

test("a guest process started before a switch to a connected plan is still on the shared limit", async () => {
  const { ownPlanOfEnviron } = await import("./plan.ts");
  const dir = tmp.dir("pd-");
  mkdirSync(join(dir, "michel"));
  writeFileSync(join(dir, "michel", "plan.json"), JSON.stringify({ plan: "aaaaaaaa", periods: [{ since: 1000, plan: "aaaaaaaa" }] }));
  expect(ownPlanOfEnviron(["GUEST_USER=michel"], dir, 500)).toBe(false);
  expect(ownPlanOfEnviron(["GUEST_USER=michel"], dir, 1500)).toBe(true);
});

test("backfill rebuilds hourly_plan from transcripts up to the cursor, once", () => {
  const root = tmp.dir("bf-");
  const planDir = join(root, "plan"), dataDir = join(root, "projects", "p");
  mkdirSync(join(planDir, "owner"), { recursive: true }); mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(planDir, "owner", "plan.json"), JSON.stringify({ plan: "shared", plans: [], periods: [{ since: T0 + 30 * 60_000, plan: "aaaaaaaa" }] }));
  writeFileSync(join(dataDir, "s.jsonl"), [prompt(5), reply(6, 100), prompt(40), reply(41, 700)].join("\n") + "\n");
  const cfgPath = join(root, "config.json");
  writeFileSync(cfgPath, JSON.stringify({ owner: "owner", dataDir: join(root, "projects"), db: join(root, "u.db"), port: 1 }));
  const env = { ...process.env, CT_HOST_PLAN_DIR: planDir };
  const go = () => { const r = Bun.spawnSync(["bun", "run", join(import.meta.dir, "collector.ts"), cfgPath], { env }); if (r.exitCode) throw new Error(r.stderr.toString()); return r.stdout.toString(); };
  go();
  const db = new Database(join(root, "u.db"));
  db.query("DELETE FROM hourly_plan").run(); db.query("DELETE FROM meta WHERE user = '<plan-backfill>'").run();
  const out = go();
  expect(out).toContain("hourly_plan backfill rows: 2");
  expect(byPlan(db.query("SELECT plan, output FROM hourly_plan").all() as any)).toEqual({ shared: 100, aaaaaaaa: 700 });
  go(); // marker set: no second pass, no double count
  expect(byPlan(db.query("SELECT plan, output FROM hourly_plan").all() as any)).toEqual({ shared: 100, aaaaaaaa: 700 });
});
