import { test, expect, afterAll } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { loadPlugins, providerById } from "./plugins";
import { bypassUntil, providerRationRefusal, sampleProviderRation, setProviderSampleDb, startBypass } from "./provider-ration";
import { openDb, providerLimitSamples } from "./db";
import { rationLine, computeTrack, blockBudget, PERIOD_MS } from "./ration";
import { tmpTracker } from "./tmpdirs";

const tmp = tmpTracker();
afterAll(tmp.clean);
const DIR = tmp.dir("ct-pration-"), repo = tmp.dir("ct-pration-repo-"), plug = join(repo, "plugins", "metered"), plug2 = join(repo, "plugins", "unmetered");
const NOW = Date.parse("2026-12-10T12:00:00Z"), RESET = "2026-12-14T00:00:00Z"; // about halfway: the line is near 50%

test("a provider's shared plan is rationed on its weekly window, per model group", async () => {
  const old = process.env.CT_RATION_DIR;
  process.env.CT_RATION_DIR = DIR;
  try {
    mkdirSync(plug, { recursive: true });
    writeFileSync(join(plug, "plugin.json"), JSON.stringify({ api: 1, id: "metered", name: "Metered", version: "1.0.0", server: "server.ts" }));
    writeFileSync(join(plug, "server.ts"), `export default function (ctx) {
  const used = { a: 20, b: 95 };
  ctx.provider({ id: "metered", label: "Metered", owns: (m) => m.startsWith("metered-"), models: async () => [], query: () => { throw new Error("unused"); },
    plans: { signedIn: () => true, signin: { start: async () => ({ error: "no" }), finish: async () => ({ error: "no" }), cancel: () => {} },
      limitGroup: (m) => (m === "metered-b" ? "b" : "a"),
      limits: async (_home, model) => ({ sevenDay: { utilization: used[model === "metered-b" ? "b" : "a"], resetsAt: "${RESET}" }, fiveHour: { utilization: 7, resetsAt: "${RESET}" } }) } });
}
`);
    mkdirSync(plug2, { recursive: true });
    writeFileSync(join(plug2, "plugin.json"), JSON.stringify({ api: 1, id: "unmetered", name: "Unmetered", version: "1.0.0", server: "server.ts" }));
    writeFileSync(join(plug2, "server.ts"), `export default function (ctx) {
  ctx.provider({ id: "unmetered", label: "Unmetered", owns: () => false, models: async () => [], query: () => { throw new Error("unused"); },
    plans: { signedIn: () => true, signin: { start: async () => ({ error: "no" }), finish: async () => ({ error: "no" }), cancel: () => {} }, limits: async () => ({ fiveHour: { utilization: 100, resetsAt: "${RESET}" } }) } });
}
`);
    await loadPlugins({}, repo, tmp.dir("ct-pration-state-"));
    expect(providerById("metered")).toBeDefined();
    expect(providerRationRefusal("metered", "metered-a", NOW)).toBeNull(); // no sample yet
    const db = join(tmp.dir("ct-pration-db-"), "usage.db");
    setProviderSampleDb(db);
    await sampleProviderRation(NOW);
    const kept = openDb(db), at0 = new Date(NOW).toISOString();
    const row = (limit_window: "weekly" | "5h", utilization: number, provider = "metered", limit_group = "a") => ({ ts_utc: at0, provider, plan: "shared", limit_group, limit_window, utilization, resets_at: RESET });
    expect(providerLimitSamples(kept, "metered")).toEqual([row("5h", 7), row("weekly", 20)]);
    expect(providerLimitSamples(kept, "unmetered")).toEqual([row("5h", 100, "unmetered", "")]); // kept though never rationed
    expect(providerLimitSamples(kept, "metered", new Date(NOW + 1).toISOString())).toEqual([]);
    kept.close();
    // a database that cannot be written: one logged line, the ration file is still made
    setProviderSampleDb(DIR);
    rmSync(join(DIR, "provider-metered.json"));
    await sampleProviderRation(NOW);
    expect(existsSync(join(DIR, "provider-metered.json"))).toBe(true);
    setProviderSampleDb(undefined);
    expect(existsSync(join(DIR, "provider-unmetered.json"))).toBe(false); // no weekly window
    expect(providerRationRefusal("unmetered", "x", NOW)).toBeNull();
    expect(providerRationRefusal("metered", "metered-a", NOW)).toBeNull(); // under the line
    // only the default group was sampled (the provider lists no models): write the other by hand
    const state = JSON.parse(readFileSync(join(DIR, "provider-metered.json"), "utf8"));
    expect(state.groups).toEqual({ a: { utilization: 20, resetsAt: RESET } });
    state.groups.b = { utilization: 95, resetsAt: RESET };
    writeFileSync(join(DIR, "provider-metered.json"), JSON.stringify(state));
    const line = rationLine(computeTrack({ util: 95, resetAt: RESET }, 0, null, NOW));
    expect(line).toStartWith("Ration spent");
    expect(providerRationRefusal("metered", "metered-b", NOW)).toBe(line);
    expect(providerRationRefusal("metered", "metered-b", NOW + 16 * 60_000)).toBeNull(); // old state is off

    // the owner's bypass: off until the next block starts, then on again by itself. Here the spent
    // track's nextAt is several blocks later, and the bypass does not wait for it.
    const far = computeTrack({ util: 95, resetAt: RESET }, 0, null, NOW).nextAt!;
    const next = new Date(blockBudget(RESET, NOW).blockEnd).toISOString();
    expect(Date.parse(far) - Date.parse(next)).toBeGreaterThanOrEqual(2 * PERIOD_MS);
    expect(Date.parse(next) - NOW).toBeLessThanOrEqual(PERIOD_MS);
    expect(startBypass("metered", "metered-a", NOW)).toBeNull(); // that group is not spent
    expect(bypassUntil("metered", NOW)).toBeNull();
    expect(startBypass("metered", "metered-b", NOW)).toBe(next);
    expect(startBypass("metered", undefined, NOW + 60_000)).toBe(next); // a second press does not move it
    expect(providerRationRefusal("metered", "metered-b", NOW)).toBeNull();
    const at = Date.parse(next);
    writeFileSync(join(DIR, "provider-metered.json"), JSON.stringify({ ...state, computedAt: next })); // the sample of that time
    expect(bypassUntil("metered", at - 1)).toBe(next);
    expect(bypassUntil("metered", at)).toBeNull(); // a file from an older block counts for nothing
    writeFileSync(join(DIR, "provider-metered-bypass.json"), JSON.stringify({ until: new Date(NOW - 1000).toISOString() }));
    writeFileSync(join(DIR, "provider-metered.json"), JSON.stringify(state));
    expect(providerRationRefusal("metered", "metered-b", NOW)).toBe(line);

    // a guest container: no bypass to start, and a bypass file is not read
    startBypass("metered", "metered-b", NOW);
    const guest = process.env.GUEST_USER;
    process.env.GUEST_USER = "tguest";
    try {
      expect(bypassUntil("metered", NOW)).toBeNull();
      expect(startBypass("metered", "metered-b", NOW)).toBeNull();
      expect(providerRationRefusal("metered", "metered-b", NOW)).toBe(line);
    } finally { if (guest === undefined) delete process.env.GUEST_USER; else process.env.GUEST_USER = guest; }
  } finally {
    if (old === undefined) delete process.env.CT_RATION_DIR; else process.env.CT_RATION_DIR = old;
  }
});
