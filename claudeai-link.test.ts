import { test, expect, afterAll } from "bun:test";
import { rmSync, statSync } from "fs";
import { join } from "path";

import { Database } from "bun:sqlite";
import { tmpTracker } from "./tmpdirs";
const tmp = tmpTracker();
afterAll(tmp.clean);

const dir = tmp.dir("ct-link-");
process.env.CT_CLAUDEAI_LINKS_DB = join(dir, "links.db");
const { tokensForRise, startLink, finishLink, sampleClaudeaiLinks, openLinks } = await import("./claudeai-link.ts");
const { applyImport } = await import("./claudeai-import.ts");
const usageDb = join(dir, "usage.db");
const R1 = "2026-12-10T07:00:00.4+00:00", R2 = "2026-12-17T07:00:00.4+00:00";

// Fake Anthropic: token endpoint + usage endpoint returning the next queued weekly percent.
let pct = 10, resets = R1, grantedScope = "user:profile", refreshes = 0;
const fake = (async (url: string | URL | Request, init?: RequestInit) => {
  const u = String(url);
  if (u.includes("/oauth/token")) {
    const b = JSON.parse(String(init?.body));
    if (b.grant_type === "refresh_token") refreshes++;
    return Response.json({ access_token: `a${refreshes}`, refresh_token: `r${refreshes}`, expires_in: 28800, scope: grantedScope });
  }
  if (u.includes("/api/oauth/usage")) return Response.json({ seven_day: { utilization: Math.round(pct), utilization_precise: pct, resets_at: resets } });
  return new Response("no", { status: 404 });
}) as typeof fetch;

test("rise to tokens: plan scaling, new window, no negative", () => {
  const w = String(Math.round(Date.parse(R1) / 300_000) * 300_000);
  expect(tokensForRise(w, 10, { weeklyPct: 12, resetsAt: R1 }, 700_000, 1)).toBe(70_000);    // 2% x 700k x 1/20
  expect(tokensForRise(w, 10, { weeklyPct: 12, resetsAt: R1 }, 700_000, 20)).toBe(1_400_000);
  expect(tokensForRise(w, 50, { weeklyPct: 3, resetsAt: R2 }, 700_000, 20)).toBe(2_100_000);  // new window counts from 0
  expect(tokensForRise(w, 12, { weeklyPct: 11, resetsAt: R1 }, 700_000, 20)).toBe(0);
});

test("a token wider than user:profile is refused and not stored", async () => {
  grantedScope = "user:profile user:inference";
  startLink("brian", "pro");
  const r = await finishLink(usageDb, "brian", "Brian", "code#x", fake);
  expect(r.status).toBe(400);
  grantedScope = "user:profile";
});

test("link, then hourly reads add estimated live tokens after the export", async () => {
  applyImport(usageDb, { user: "brian", name: "Brian" }, { hours: { "2026-12-01T10": 500 }, conversations: 3 }, new Date("2026-12-06T12:00:00Z"));
  const { url } = startLink("brian", "pro") as { url: string };
  const state = new URL(url).searchParams.get("state");
  expect(new URL(url).searchParams.get("scope")).toBe("user:profile");
  expect((await finishLink(usageDb, "brian", "Brian", `code#${state}`, fake)).status).toBe(200);
  expect(statSync(process.env.CT_CLAUDEAI_LINKS_DB!).mode & 0o777).toBe(0o600);

  const t0 = Date.parse("2026-12-06T12:00:00Z");
  pct = 12;
  await sampleClaudeaiLinks(usageDb, { brian: "Brian" }, 700_000, fake, t0);          // inside 55 min of the link read: skipped
  await sampleClaudeaiLinks(usageDb, { brian: "Brian" }, 700_000, fake, Date.now() + 3600_000);
  const db = new Database(usageDb, { readonly: true });
  const cum = db.query("SELECT output FROM external_cum WHERE peer='claude.ai' AND user='brian'").get() as { output: number };
  expect(cum.output).toBe(500 + 70_000); // export 500 + (12-10)% x 700k / 20
  expect((db.query("SELECT weekly_pct FROM claudeai_status WHERE user='brian'").get() as { weekly_pct: number }).weekly_pct).toBe(12);
  db.close();

  // A re-import replaces export rows but keeps live hours that fall after the export.
  applyImport(usageDb, { user: "brian", name: "Brian" }, { hours: { "2026-12-01T10": 800 }, conversations: 3 }, new Date());
  const db2 = new Database(usageDb, { readonly: true });
  expect((db2.query("SELECT output FROM external_cum WHERE user='brian'").get() as { output: number }).output).toBe(800 + 70_000);
  db2.close();
  const links = openLinks(false)!;
  expect(links.query("SELECT count(*) AS n FROM links").get()).toEqual({ n: 1 });
  links.close();
  rmSync(dir, { recursive: true, force: true });
});
