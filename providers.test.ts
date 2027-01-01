// Multi-provider usage: Claude + Gemini chats of local users and a peer's GPT rows, through the real
// collector, external importer, ration reads and usage board.
import { afterAll, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpTracker } from "./tmpdirs";
import { pluginStateRoot, providerOfModel } from "./providers.ts";
import { loadPlugins, providerList } from "./plugins.ts";
import { providerTranscripts } from "./transcripts.ts";
import { potSchedules, potUsd } from "./billing.ts";
import { makeModelWeight } from "./model-weights.ts";
import { sharedModelOutput, sharedWeightedSince } from "./ration.ts";
import { createUsageBoard } from "./usage-board.ts";
import { sampleExternalPeers } from "./external-collector.ts";

const tmp = tmpTracker();
afterAll(() => { setSystemTime(); tmp.clean(); });

// #region fixture
// The board reads "this month" (UTC) off the clock, so rows and board share a fixed mid-month instant:
// with rows dated from the real clock they fell in the previous month for 2 h after each month began.
const NOW = Date.parse("2026-12-15T16:00:00Z");
setSystemTime(new Date(NOW));
const T0 = NOW - 2 * 3600e3;
const iso = (min: number) => new Date(T0 + min * 60_000).toISOString();
const MONTH = iso(1).slice(0, 7);
const prompt = JSON.stringify({ type: "user", timestamp: iso(0), message: { role: "user", content: "go" } });
const reply = (model: string, out: number) => JSON.stringify({ type: "assistant", timestamp: iso(1), message: { model, usage: { input_tokens: 10, output_tokens: out, cache_read_input_tokens: 5 } } });
const sid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

const PEER = {
  peer: "brandon", model_prices: { "gpt-6.1-sol": 10 }, weight_baseline: "x",
  users: [{
    user: "brandon", name: "Brandon", weighted_effective_total: 1,
    cumulative: { input: 0, output: 9000, cache_creation: 0, cache_read: 0, total: 9000 },
    meta: { sessions: 1, models: "[\"gpt-6.1-sol\"]", last_activity: iso(1) },
    hourly: [{ hour_utc: iso(1).slice(0, 13), total: 9000, output: 9000 }],
    models: [{ mk: MONTH, model: "gpt-6.1-sol", output: 8000, weighted: 1 }, { mk: MONTH, model: "unmetered", output: 1000 }],
  }],
};

async function fixture(withGemini: boolean, extra: { claudeRoot?: boolean; agy?: boolean } = {}) {
  const root = tmp.dir("prov-");
  const planDir = join(root, "plan"), owner = join(root, "owner", ".claude"), guests = join(root, "guests");
  const ian = join(guests, "ian", ".claude");
  const put = (dir: string, n: number, line: string) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, `${sid(n)}.jsonl`), `${prompt}\n${line}\n`); };
  put(join(owner, "projects", "p"), 1, reply("claude-sonnet-5", 1000));
  put(join(ian, "projects", "p"), 2, reply("claude-sonnet-5", 3000));
  if (extra.claudeRoot) { put(join(owner, "projects", "p"), 6, reply("us.anthropic.claude-opus-5", 500)); put(join(ian, "projects", "p"), 7, reply("unknown", 700)); }
  if (extra.agy) {
    const gem = join(ian, "claude-terminal-plugins", "gemini", "transcripts", "p");
    put(gem, 8, reply("agy-claude-opus-5-5", 100));
    put(gem, 9, reply("claude-sonnet-5", 100)); // the same minute and id as Ian's Claude chat
  }
  if (withGemini) {
    const gem = (base: string) => join(base, "claude-terminal-plugins", "gemini", "transcripts", "p");
    put(gem(owner), 3, reply("gemini-3.1-pro-preview", 100));
    put(gem(ian), 4, reply("gemini-3-flash-preview", 600)); // noted on a Claude plan: still Gemini shared
    put(gem(ian), 5, reply("gemini-3-flash-preview", 5000)); // Ian's own Gemini plan
  }
  mkdirSync(join(planDir, "ian"), { recursive: true });
  writeFileSync(join(planDir, "ian", "plan.json"), JSON.stringify({
    plan: "shared", periods: [], plans: [{ id: "gggggggg", name: "Mine", provider: "gemini" }, { id: "cccccccc", name: "Work" }],
    sessions: { [sid(4)]: [{ since: T0 - 60_000, plan: "cccccccc" }], [sid(5)]: [{ since: T0 - 60_000, plan: "gggggggg" }] },
  }));
  writeFileSync(join(root, "guests.tsv"), "ian\tx\n");
  let payload = PEER;
  const server = Bun.serve({ port: 0, fetch: () => Response.json(payload) });
  const cfg = {
    owner: "owner", dataDir: join(owner, "projects"), db: join(root, "u.db"), port: 1,
    guestsFile: join(root, "guests.tsv"), guestProjectsDir: join(guests, "{user}", ".claude", "projects"),
    externalPeers: [{ name: "brandon", url: `http://127.0.0.1:${server.port}/` }],
  };
  const cfgPath = join(root, "config.json");
  writeFileSync(cfgPath, JSON.stringify(cfg));
  const collect = () => {
    const r = Bun.spawnSync(["bun", "run", join(import.meta.dir, "collector.ts"), cfgPath], {
      // the peer is served by this process, so the child skips it: sampled below
      env: { ...process.env, HOME: root, CT_HOST_PLAN_DIR: planDir, CT_CLAUDEAI_LINKS_DB: join(root, "links.db") },
    });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  };
  writeFileSync(cfgPath, JSON.stringify({ ...cfg, externalPeers: [] }));
  collect();
  collect(); // a second pass over the same files adds nothing
  writeFileSync(cfgPath, JSON.stringify(cfg));
  await sampleExternalPeers(cfgPath); // first pull: history, no hour rows
  const u = PEER.users[0];
  payload = { ...PEER, users: [{ ...u, hourly: [{ ...u.hourly[0], output: 9400, total: 9400 }], models: [{ ...u.models[0], output: 8300 }, { ...u.models[1], output: 1100 }] }] };
  await sampleExternalPeers(cfgPath);
  await sampleExternalPeers(cfgPath); // nothing grew
  server.stop(true);
  const db = new Database(cfg.db, { readonly: true });
  const board = (subscriptionUsd: unknown) => createUsageBoard({ db, cfg: { ...cfg, subscriptionUsd }, owner: "owner" });
  return { db, board, root };
}
const full = fixture(true), claudeOnly = fixture(false);
const month = (lb: any) => lb.months.find((m: any) => m.key === MONTH);
const cents = (rows: any[]) => Object.fromEntries(rows.map((r) => [r.user, Math.round(r.share_usd * 100)]));
// #endregion

test("model id to provider (external peer rows only)", () => {
  const ids = ["claude-opus-5-6", "gemini-3.8-flash", "auto", "agy-claude-opus-5-5", "gpt-6.1-sol", "codex-mini", "o4-mini", "opus", "unmetered", "<synthetic>"];
  expect(ids.map(providerOfModel)).toEqual(["claude", "gemini", "gemini", "gemini", "openai", "openai", "openai", "unknown", "unknown", "unknown"]);
});

test("weights: list price over Sonnet 5, family for unpriced, overrides win", () => {
  const { modelWeight } = makeModelWeight({ "gpt-6-astra": 0 });
  expect(["gemini-3.1-pro-preview", "gemini-2.5-pro", "gemini-2.5-flash", "auto", "gpt-6.3-astra", "gpt-7-luna", "o3", "unmetered", "gpt-6-astra"].map(modelWeight))
    .toEqual([1.2, 1.0, 0.25, 1.2, 4, 0.05, 0.8, 1, 0]);
});

test("Antigravity ids weigh the underlying model's list price; claude overrides stay on Claude ids", () => {
  const { modelWeight, providerRowWeight } = makeModelWeight({ "claude-opus-5-6": 0.88 });
  expect([modelWeight("claude-opus-5-6"), modelWeight("agy-claude-opus-5-6"), providerRowWeight("claude-opus-5-6")]).toEqual([0.88, 2, 2]);
  expect(["agy-claude-sonnet-4-6-thinking", "agy-claude-fable-5-1", "agy-gpt-oss-120b-medium", "agy-gpt-5.5"].map(modelWeight)).toEqual([1.5, 5, 0.036, 3]);
  expect(makeModelWeight({ "agy-claude-opus-5-5": 9 }).modelWeight("agy-claude-opus-5-5")).toBe(9);
});

test("subscriptionUsd: month keys are always Claude, alone, beside providers, or nested", () => {
  const months = { default: 100, "2026-09": 200 };
  for (const cfg of [months, { ...months, gemini: { default: 0 } }, { claude: months, gemini: { default: 0 } }]) {
    const pots = potSchedules(cfg);
    expect([potUsd(pots, "claude", "2026-08"), potUsd(pots, "claude", "2026-09"), potUsd(pots, "gemini", "2026-09")]).toEqual([100, 200, 0]);
  }
  expect(potUsd(potSchedules(100), "claude", "2026-01")).toBe(100);
  expect(potSchedules(undefined)).toEqual({});
});

test("subscriptionUsd: any other shape throws at load", () => {
  for (const [cfg, msg] of [
    [{ claude: { default: 100 }, "2026-09": 200 }, "both"],
    [{ default: "100" }, "not a price"],
    [[100], "not a price or a month schedule"],
  ] as [unknown, string][]) expect(() => potSchedules(cfg)).toThrow(msg);
});

test("subscriptionUsd: a typo key bills nothing, logs one line and is named on the usage page", async () => {
  const unknown: string[] = [];
  const pots = potSchedules({ default: 100, "2026-9": 200, gemnii: { default: 50 }, gemini: { default: 5, claude: 9 } }, unknown);
  expect(unknown).toEqual(["2026-9", "gemnii", "gemini.claude"]);
  expect([potUsd(pots, "claude", "2026-09"), potUsd(pots, "gemini", "2026-09"), Object.keys(pots).sort()]).toEqual([100, 5, ["claude", "gemini"]]);
  const lines: unknown[] = [], error = console.error;
  console.error = (...a: unknown[]) => { lines.push(a.join(" ")); };
  try {
    const { db, board } = await full;
    const lb = board({ default: 100, gemnii: { default: 50 } }).buildLeaderboard();
    expect(lb.config_errors).toEqual(["Unknown subscriptionUsd key: gemnii"]);
    expect([month(lb).subscription_usd, lines]).toEqual([100, ['[usage] config subscriptionUsd: unknown key "gemnii", nothing is billed for it']]);
  } finally { console.error = error; }
});

test("collector: Claude tables stay Claude, other providers by shared or own row, no double count", async () => {
  const { db } = await full;
  expect(db.query("SELECT user, output FROM cumulative ORDER BY user").all()).toEqual([{ user: "ian", output: 3000 }, { user: "owner", output: 1000 }]);
  expect(db.query("SELECT sum(output) AS o FROM hourly").get()).toEqual({ o: 4000 });
  expect(db.query("SELECT sum(output) AS o FROM hourly_plan").get()).toEqual({ o: 4000 });
  expect(db.query("SELECT user, provider, plan, output FROM provider_hourly ORDER BY user, plan").all()).toEqual([
    { user: "ian", provider: "gemini", plan: "shared", output: 600 },
    { user: "ian_work", provider: "gemini", plan: "gggggggg", output: 5000 },
    { user: "owner", provider: "gemini", plan: "shared", output: 100 },
  ]);
  expect(db.query("SELECT sum(output) AS o FROM model_usage").get()).toEqual({ o: 4000 });
  expect(db.query("SELECT provider, sum(output) AS o FROM provider_model_usage GROUP BY provider").all()).toEqual([{ provider: "gemini", o: 5700 }]);
});

test("Gemini rows move neither the Claude ration nor the Claude split", async () => {
  const [a, b] = [await full, await claudeOnly];
  expect(sharedModelOutput(a.db as any)).toEqual(sharedModelOutput(b.db as any));
  expect(sharedWeightedSince(a.db as any, T0 - 60_000, {}, "weekly")).toBe(4000);
  const [x, y] = [month(a.board(100).buildLeaderboard()), month(b.board(100).buildLeaderboard())];
  expect(x.rows).toEqual(y.rows);
  expect(x.weighted_total).toBe(y.weighted_total);
  expect(cents(x.rows)).toEqual({ owner: 2500, ian: 7500 });
});

test("any model id in a Claude transcript is Claude: split and ration count it", async () => {
  const f = await fixture(false, { claudeRoot: true });
  expect(f.db.query("SELECT count(*) AS n FROM provider_model_usage").get()).toEqual({ n: 0 });
  expect(sharedWeightedSince(f.db as any, T0 - 60_000, {}, "weekly")).toBe(4000 + 500 + 700);
  expect(month(f.board(100).buildLeaderboard()).weighted_total).toBe(4000 + 500 + 700);
});

test("any model id in a Gemini transcript is Gemini: agy- and bare claude ids go to the Gemini pot", async () => {
  const [f, base] = [await fixture(true, { agy: true }), await claudeOnly];
  expect(f.db.query("SELECT provider, model, output FROM provider_model_usage WHERE user = 'ian' AND model LIKE '%claude%' ORDER BY model").all())
    .toEqual([{ provider: "gemini", model: "agy-claude-opus-5-5", output: 100 }, { provider: "gemini", model: "claude-sonnet-5", output: 100 }]);
  expect(f.db.query("SELECT sum(output) AS o FROM model_usage").get()).toEqual({ o: 4000 });
  expect(sharedModelOutput(f.db as any)).toEqual(sharedModelOutput(base.db as any));
  const m = month(f.board({ claude: 100, gemini: 20 }).buildLeaderboard());
  expect(m.rows).toEqual(month(base.board(100).buildLeaderboard()).rows);
  expect(m.usage.gemini).toEqual({ owner: 120, ian: 180 + 100 * 2 + 100 });
  const ex = f.board(100).buildExport().users.find((u: any) => u.user === "ian")!;
  expect(ex.models.map((r: any) => [r.model, r.provider, r.output]).sort()).toEqual([
    ["agy-claude-opus-5-5", "gemini", 100], ["agy-claude-sonnet-5", "gemini", 100],
    ["claude-sonnet-5", "claude", 3000], ["gemini-3-flash-preview", "gemini", 600],
  ]);
});

test("Gemini pot: shown with $0 before a price, split by weighted shared tokens at 20, own plan never in it", async () => {
  const { board } = await full;
  for (const sub of [100, { default: 100, gemini: { default: 0 } }, { claude: 100, gemini: 0 }]) {
    const m = month(board(sub).buildLeaderboard());
    expect(m.pots.map((p: any) => [p.provider, p.subscription_usd, p.weighted_total])).toEqual([["gemini", 0, 300]]);
    expect(m.pots[0].rows.map((r: any) => [r.user, r.weighted, r.pct, r.share_usd])).toEqual([["ian", 180, 60, 0], ["owner", 120, 40, 0]]);
    expect(cents(m.rows)).toEqual({ owner: 2500, ian: 7500 });
  }
  const m = month(board({ default: 100, gemini: { default: 20 } }).buildLeaderboard());
  expect(cents(m.rows)).toEqual({ owner: 2500, ian: 7500 });
  expect(cents(m.pots[0].rows)).toEqual({ owner: 800, ian: 1200 });
});

test("a peer's non-Claude usage has its own monthly and hourly series", async () => {
  const lb = (await full).board({ claude: 100, openai: 20 }).buildLeaderboard();
  const peer = lb.users.find((u: any) => u.user === "ext_brandon_brandon");
  expect(lb.peer_providers).toEqual([{ id: "openai", label: "OpenAI" }]);
  expect(month(lb).peer_usage.openai).toEqual({ ext_brandon_brandon: 8300 });
  expect(peer.spark_plans.map((p: any) => [p.id, p.name, p.data.reduce((a: number, b: number) => a + b, 0)])).toEqual([["openai:external", "OpenAI", 300]]);
  expect(peer.peer_hourly.openai.reduce((a: number, b: number) => a + b, 0)).toBe(300); // growth after the first pull
  expect(lb.providers.map((p: any) => p.id)).toEqual(["gemini"]);
  expect((month(lb).pots as any[]).map((p) => p.provider)).toEqual(["gemini"]);
});

test("board counts every provider and plan; the peer's GPT rows are on it and in no bill", async () => {
  const lb = (await full).board({ claude: 100, gemini: 20, openai: 20 }).buildLeaderboard();
  const by = Object.fromEntries(lb.users.map((u: any) => [u.user, u]));
  expect(by.ian.month_weighted).toBe(3000 + 180 + 1500);
  expect(by.ian.output_total).toBe(3000 + 600 + 5000);
  expect(by.ian.output_5h_claude).toBe(3000);
  expect(by.ian.spark_plans.map((p: any) => p.id).sort()).toEqual(["gemini:gggggggg", "gemini:shared"]);
  expect(by.ian.provider_hourly.gemini.reduce((a: number, b: number) => a + b, 0)).toBe(600);
  expect(by.ext_brandon_brandon.month_weighted).toBe(8300 + 1100);
  expect(by.ext_brandon_brandon.share_usd).toBeNull();
  const m = month(lb);
  const billed = [...m.rows, ...m.pots.flatMap((p: any) => p.rows)].map((r: any) => r.user);
  expect(billed.filter((u) => u.startsWith("ext_"))).toEqual([]);
  expect(m.pots.map((p: any) => p.provider)).toEqual(["gemini"]);
});

test("export: provider per model row, other providers in the totals", async () => {
  const ex = (await full).board(100).buildExport();
  const ian = ex.users.find((u: any) => u.user === "ian")!;
  expect(ian.models.map((m: any) => [m.model, m.provider, m.output]).sort()).toEqual([["claude-sonnet-5", "claude", 3000], ["gemini-3-flash-preview", "gemini", 600]]);
  expect(ian.cumulative.output).toBe(3600);
  expect(ian.hourly.reduce((a: number, h: any) => a + h.output, 0)).toBe(3600);
});

// #region one transcript folder on both sides
test("the server writes provider transcripts where the collector reads them: owner and guest layouts", async () => {
  const root = tmp.dir("contract-");
  const owner = { owner: "owner", dataDir: join(root, "owner", ".claude", "projects") };
  // A guest server's config (entrypoint.sh): its own projects dir, which the host config names as guestProjectsDir.
  const guest = { owner: "ian", dataDir: join(root, "guests", "ian", ".claude", "projects") };
  writeFileSync(join(root, "guests.tsv"), "ian\tx\n");
  const host = { ...owner, guestsFile: join(root, "guests.tsv"), guestProjectsDir: join(root, "guests", "{user}", ".claude", "projects") };
  for (const server of [owner, guest]) {
    await loadPlugins({ pluginDirs: [join(import.meta.dir, "plugin-fixtures", "fake-llm")], pluginsDisabled: ["gemini", "sign-pdf"] }, import.meta.dir, pluginStateRoot(server));
    const p = providerList()[0];
    const file = join(p.transcriptDir, "cwd", `${sid(1)}.jsonl`);
    mkdirSync(join(p.transcriptDir, "cwd"), { recursive: true });
    writeFileSync(file, "{}\n");
    expect([...providerTranscripts(host, server.owner)]).toEqual([[file, p.plugin]]); // keyed by the plug-in folder
  }
});

test("effort suffixes of Antigravity's Gemini ids take the model's weight", () => {
  const { modelWeight } = makeModelWeight();
  expect(modelWeight("gemini-helium-low")).toBe(0.75);
  expect(modelWeight("gemini-4-neon-xhigh")).toBe(1.5);
  expect(modelWeight("gemini-4-carbon-medium")).toBe(2.0);
  expect(modelWeight("gemini-4-hydrogen-high")).toBe(0.75);
  expect(makeModelWeight({ "gemini-helium-low": 0.5 }).modelWeight("gemini-helium-low")).toBe(0.5);
});
// #endregion
