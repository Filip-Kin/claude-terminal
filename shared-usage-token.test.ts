import { expect, test, afterAll } from "bun:test";
import { writeFileSync } from "node:fs";

import { join } from "node:path";
import { fetchSharedUsage, mapUsageReply, readSharedToken, usageSource, type UsageReply } from "./shared-usage-token.ts";
import { tmpTracker } from "./tmpdirs";
const tmp = tmpTracker();
afterAll(tmp.clean);

// Real reply of 2026-12-08, trimmed to the fields used.
const SAMPLE: UsageReply = {
  five_hour: null,
  seven_day: { utilization: 7.0, resets_at: "2026-12-14T07:00:00.326105+00:00" },
  seven_day_oauth_apps: null, seven_day_opus: null, seven_day_sonnet: null,
  limits: [
    { kind: "weekly_all", percent: 7, resets_at: "2026-12-14T07:00:00.326105+00:00", scope: null },
    { kind: "weekly_scoped", percent: 6, resets_at: "2026-12-14T07:00:00.326353+00:00", scope: { model: { id: null, display_name: "Fable" } } },
  ],
} as UsageReply;

test("mapper gives the panel shape", () => {
  expect(mapUsageReply(SAMPLE, "max", 5)).toEqual({
    available: true, subscription: "max", fiveHour: null,
    sevenDay: { utilization: 7, resetsAt: "2026-12-14T07:00:00.326105+00:00" },
    sevenDayOauthApps: null, sevenDayOpus: null, sevenDaySonnet: null,
    modelScoped: [{ displayName: "Fable", utilization: 6, resetsAt: "2026-12-14T07:00:00.326353+00:00" }],
    fetchedAt: 5,
  });
});

test("mapper tolerates an empty reply", () => {
  const u = mapUsageReply({}, null, 1);
  expect(u.sevenDay).toBeNull();
  expect(u.modelScoped).toEqual([]);
});

test("token file absent -> control query", () => {
  const dir = tmp.dir("ct-sut-");
  expect(usageSource(readSharedToken(join(dir, "none.json")))).toBe("control");
  writeFileSync(join(dir, "empty.json"), JSON.stringify({ access_token: "" }));
  expect(usageSource(readSharedToken(join(dir, "empty.json")))).toBe("control");
  writeFileSync(join(dir, "ok.json"), JSON.stringify({ access_token: "x" }));
  expect(usageSource(readSharedToken(join(dir, "ok.json")))).toBe("token");
});

test("HTTP failure throws the status, never the token", async () => {
  const f = (async () => new Response("no", { status: 401 })) as unknown as typeof fetch;
  const e = await fetchSharedUsage("sk-secret", null, f).catch((x: Error) => x);
  expect((e as Error).message).toBe("usage HTTP 401");
});
