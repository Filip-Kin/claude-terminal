import { expect, test, afterAll } from "bun:test";
import {
  addActivity, axesOf, categorize, cleanPrompt, costOf, GAP_CAP_MS, longestStreak, makeTz, mergeIntervals, isSubstantive, optionsFor, personality, splitLocal, totalMs,
} from "./wrapped-stats.ts";
import { buildWrapped } from "./wrapped-build.ts";
import { newPartial, recordPrompt, scanFile, limitKind, resetText } from "./wrapped-worker.ts";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { wrappedApi, wrappedFiles, wrappedSeason } from "./wrapped.ts";
import { makeRootResolver, turnMs, turnProjects } from "./wrapped-projects.ts";

import { join } from "node:path";
import { tmpTracker } from "./tmpdirs";
const tmp = tmpTracker();
afterAll(tmp.clean);

const NY = makeTz("America/New_York");
const MIN = 60_000;

// #region streak
test("longestStreak finds the longest consecutive run", () => {
  const r = longestStreak(["2026-03-01", "2026-03-02", "2026-03-04", "2026-03-05", "2026-03-06", "2026-03-06", "2026-03-09"]);
  expect(r).toEqual({ length: 3, start: "2026-03-04", end: "2026-03-06" });
});
test("longestStreak crosses a month and a leap-free February", () => {
  expect(longestStreak(["2026-02-27", "2026-02-28", "2026-03-01"]).length).toBe(3);
  expect(longestStreak([])).toEqual({ length: 0, start: null, end: null });
});
// #endregion

// #region hours from gaps
test("gaps up to the cap count in full, longer gaps count only the cap", () => {
  const iv: number[] = [];
  const t0 = Date.UTC(2026, 5, 1, 12, 0);
  let last = addActivity(iv, 0, t0);
  last = addActivity(iv, last, t0 + 4 * MIN); // 4 min gap: counted
  last = addActivity(iv, last, t0 + 4 * MIN + 60 * MIN); // 60 min gap: only 10 counted
  expect(totalMs(iv)).toBe(14 * MIN);
  expect(GAP_CAP_MS).toBe(10 * MIN);
  // an out-of-order timestamp adds nothing
  addActivity(iv, last, t0);
  expect(totalMs(iv)).toBe(14 * MIN);
});
test("overlapping sessions are counted once in the union", () => {
  const a: number[] = [];
  const b: number[] = [];
  const t0 = Date.UTC(2026, 5, 1, 12, 0);
  let l = addActivity(a, 0, t0); addActivity(a, l, t0 + 8 * MIN);
  l = addActivity(b, 0, t0 + 4 * MIN); addActivity(b, l, t0 + 12 * MIN);
  expect(totalMs(mergeIntervals([a, b]))).toBe(12 * MIN);
});
// #endregion

// #region local time across the 2026-11-01 DST change
test("offset flips from -240 to -300 at 06:00 UTC on 2026-11-01", () => {
  expect(NY.offsetMin(Date.UTC(2026, 10, 1, 5, 59))).toBe(-240);
  expect(NY.offsetMin(Date.UTC(2026, 10, 1, 6, 0))).toBe(-300);
});
test("01:30 happens twice on 2026-11-01 and both land in local hour 1", () => {
  expect(NY.parts(Date.UTC(2026, 10, 1, 5, 30)).h).toBe(1); // EDT
  expect(NY.parts(Date.UTC(2026, 10, 1, 6, 30)).h).toBe(1); // EST
  expect(NY.parts(Date.UTC(2026, 10, 1, 7, 30)).h).toBe(2);
  expect(NY.parts(Date.UTC(2026, 10, 1, 4, 30)).h).toBe(0);
});
test("a late evening belongs to the local day, not the UTC day", () => {
  expect(NY.dayKey(Date.UTC(2026, 10, 2, 4, 30))).toBe("2026-11-01"); // 23:30 EST on the 1st
  expect(NY.dayKey(Date.UTC(2026, 10, 2, 5, 30))).toBe("2026-11-02");
});
test("the DST day is 25 hours long and its minutes split per local hour", () => {
  const start = NY.localMidnight(2026, 10, 1);
  const next = NY.localMidnight(2026, 10, 2);
  expect((next - start) / 3_600_000).toBe(25);
  // one continuous interval across the whole local day
  const { perDay, perHour } = splitLocal([start, next], NY);
  expect(perDay["2026-11-01"]).toBe(25 * 60);
  expect(perHour[1]).toBe(120); // the repeated hour counts twice
  expect(perHour[5]).toBe(60);
});
test("spring forward day is 23 hours", () => {
  expect((NY.localMidnight(2026, 2, 9) - NY.localMidnight(2026, 2, 8)) / 3_600_000).toBe(23);
});
test("year range is local", () => {
  const [a, b] = NY.yearRange(2026);
  expect(a).toBe(Date.UTC(2026, 0, 1, 5, 0));
  expect(b).toBe(Date.UTC(2027, 0, 1, 5, 0));
});
// #endregion

// #region personality
const base = { prompts: 1000, nightShare: 0.1, editShare: 0.2, delegations: 100, sessionMedianMin: 45 };
test("personality is deterministic and follows the axes", () => {
  expect(personality(axesOf(base)).key).toBe("DBGM");
  expect(personality(axesOf({ ...base, nightShare: 0.4 })).key).toBe("NBGM");
  expect(personality(axesOf({ ...base, editShare: 0.05 })).key).toBe("DAGM");
  expect(personality(axesOf({ ...base, delegations: 10 })).key).toBe("DBHM");
  expect(personality(axesOf({ ...base, sessionMedianMin: 8 })).key).toBe("DBGS");
  expect(personality(axesOf(base))).toEqual(personality(axesOf({ ...base })));
});
test("every one of the 16 keys has a name", () => {
  const keys = new Set<string>();
  for (const n of [0, 0.5]) for (const b of [0, 0.5]) for (const d of [0, 50]) for (const m of [1, 90]) {
    const a = personality(axesOf({ prompts: 100, nightShare: n, editShare: b, delegations: d, sessionMedianMin: m }));
    expect(a.name.length).toBeGreaterThan(3);
    keys.add(a.key);
  }
  expect(keys.size).toBe(16);
});
// #endregion

// #region text and prices
test("cleanPrompt strips what the app and hooks add", () => {
  const raw = "Attached files:\n/home/x/uploads/a.jpg\n\nfix the bug\n\n<title-request>name it</title-request>\n\n<turn-context>Local time is now</turn-context>";
  expect(cleanPrompt(raw)).toBe("fix the bug");
});
test("categorize picks the strongest bucket", () => {
  expect(categorize("fix the bug, there is an error and a crash")).toBe("Fixing bugs");
  expect(categorize("")).toBe("Everything else");
});
test("costOf prices the 5.6 models like their 5.5 siblings", () => {
  const u = { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 1e6 };
  expect(costOf("claude-opus-5-6", u)).toBeCloseTo(costOf("claude-opus-5-5", u)!, 6);
  expect(costOf("claude-sonnet-5-6", u)).toBeCloseTo(costOf("claude-sonnet-5-5", u)!, 6);
});
test("costOf uses the per-model table and returns null for an unknown model", () => {
  expect(costOf("claude-opus-5-5", { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 1e6 })).toBeCloseTo(4 + 20 + 0.2 + 5, 6);
  expect(costOf("claude-haiku-4-5-20251001", { input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0 })).toBeCloseTo(1, 6);
  expect(costOf("claude-nothing-9", { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 })).toBeNull();
});
// #endregion

// #region build
test("buildWrapped: empty input yields empty blocks, never invented ones", () => {
  const d = buildWrapped({ user: "u", year: 2026, tz: NY, now: 0, scanMs: 0, partials: [], history: [], historyCount: 0, usage: null });
  expect(d.prompts).toBeNull();
  expect(d.active).toBeNull();
  expect(d.clock).toBeNull();
  expect(d.models).toBeNull();
  expect(d.tokens).toBeNull();
  expect(d.personality).toBeNull();
  expect(d.share.prompts).toBe(0);
});
test("buildWrapped: counts prompts, days and the clock in local time, and keeps text out of share", () => {
  const P = newPartial("s1", false);
  P.project = "secret-project";
  const g = { text: "", n: 0 };
  const ts1 = Date.UTC(2026, 10, 2, 4, 30); // 23:30 local on Nov 1
  const ts2 = Date.UTC(2026, 10, 2, 15, 0); // 10:00 local on Nov 2
  for (const ts of [ts1, ts2]) {
    recordPrompt(P, NY, ts, NY.dayKey(ts), "please fix the secret thing", "secret-project", g);
    P.first = P.first || ts; P.last = Math.max(P.last, ts);
  }
  P.iv = [ts1 - 5 * MIN, ts1, ts2 - 5 * MIN, ts2];
  const d = buildWrapped({ user: "u", year: 2026, tz: NY, now: 0, scanMs: 0, partials: [P], history: [], historyCount: 0, usage: null });
  expect(d.prompts?.count).toBe(2);
  expect(d.active?.days).toBe(2);
  expect(d.clock?.prompts[23]).toBe(1);
  expect(d.clock?.prompts[10]).toBe(1);
  expect(d.receipts?.please).toBe(2);
  expect(d.active?.hours).toBeCloseTo(10 / 60, 6);
  expect(JSON.stringify(d.share)).not.toContain("secret");
});
// #endregion

test("buildWrapped: with no usage db, tokens and cost come from the transcripts", () => {
  const P = newPartial("s1", false);
  const ts = Date.UTC(2026, 10, 2, 15, 0);
  P.first = ts; P.last = ts; P.human = true;
  P.days[NY.dayKey(ts)] = { p: 0, w: 0, m: 1, t: 1500, o: 0 };
  P.models["claude-sonnet-5-5"] = { msgs: 1, input: 500, output: 500, cacheRead: 500, cacheWrite: 0 };
  const d = buildWrapped({ user: "u", year: 2026, tz: NY, now: 0, scanMs: 0, partials: [P], history: [], historyCount: 0, usage: null });
  expect(d.tokens?.total).toBe(1500);
  expect(d.tokens?.byMonth[10].total).toBe(1500);
  expect(d.tokens?.cost?.usd).toBeCloseTo((500 * 2 + 500 * 10 + 500 * 0.1) / 1e6, 9);
  expect(d.coverage.usage).toBeNull();
});

// #region first substantive prompt
test("isSubstantive skips commands, acknowledgements, short text and injected text", () => {
  expect(isSubstantive("continue")).toBe(false);
  expect(isSubstantive("/login")).toBe(false);
  expect(isSubstantive("yes go ahead and do it please now")).toBe(true); // 8 words, not an acknowledgement
  expect(isSubstantive("ok")).toBe(false);
  expect(isSubstantive("fix the login bug")).toBe(false); // under 8 words
  expect(isSubstantive("[Pasted text #2 +21 lines]")).toBe(false);
  expect(isSubstantive("<task-notification> something happened here with many words in it ok")).toBe(false);
  expect(isSubstantive("please look at this system-reminder block that came from a hook and tell me")).toBe(false);
  expect(isSubstantive("my ttyd claude.filipkin.com is having trouble working says execvp failed : no file found")).toBe(true);
});
test("recordPrompt keeps the first substantive prompt, not the first entry", () => {
  const P = newPartial("s", false);
  const g = { text: "", n: 0 };
  const t = Date.UTC(2026, 3, 29, 20, 0);
  for (const [i, txt] of ["continue", "/login", "continue", "my ttyd claude.filipkin.com is having trouble working says execvp failed"].entries()) {
    recordPrompt(P, NY, t + i * 1000, NY.dayKey(t + i * 1000), txt, "Home", g);
  }
  expect(P.firstPrompt?.text.startsWith("my ttyd")).toBe(true);
  expect(P.prompts).toBe(4);
  const Q = newPartial("q", false);
  recordPrompt(Q, NY, t, NY.dayKey(t), "continue", "Home", g);
  expect(Q.firstPrompt).toBeNull();
});
// #endregion

// #region usage limits
const line = (o: Record<string, unknown>) => JSON.stringify({ sessionId: "s", cwd: "/home/x", ...o });
const user = (ts: number, text: string) => line({ type: "user", timestamp: new Date(ts).toISOString(), entrypoint: "cli", uuid: "u" + ts, message: { role: "user", content: text } });
const asst = (ts: number, text: string, extra: Record<string, unknown> = {}) => line({ type: "assistant", timestamp: new Date(ts).toISOString(), uuid: "a" + ts, message: { id: "m" + ts, model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text }], usage: { input_tokens: 1, output_tokens: 1 } }, ...extra });
const limit = (ts: number, text: string) => asst(ts, text, { isApiErrorMessage: true, error: "rate_limit" });
const toolRes = (ts: number) => line({ type: "user", timestamp: new Date(ts).toISOString(), uuid: "r" + ts, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] } });

test("limit kinds and reset times parse", () => {
  expect(limitKind("You've hit your session limit · resets 12:30am (America/Detroit)")).toBe("session");
  expect(limitKind("You've hit your 5-hour limit · resets 8:50pm (America/Detroit)")).toBe("session");
  expect(limitKind("You've hit your weekly limit · resets Nov 23, 2am (America/Detroit)")).toBe("weekly");
  expect(limitKind("You've reached your Fable limit. Switch to another model")).toBe("model");
  expect(limitKind("You've hit your Fable limit · resets Nov 30, 2am")).toBe("model");
  expect(limitKind("You've hit your org's monthly spend limit · run /extra-usage")).toBe("spend");
  expect(limitKind("Failed to authenticate: OAuth token revoked")).toBeNull();
  expect(resetText("resets 12:30am (x)")).toBe("00:30");
  expect(resetText("resets 12pm (x)")).toBe("12:00");
  expect(resetText("resets 8:50pm (x)")).toBe("20:50");
  expect(resetText("resets Nov 23, 2am (x)")).toBe("Nov 23 02:00");
});

test("limit hits: repeats inside 5 minutes collapse, mid-task is told from a first-response hit, other errors are ignored", () => {
  const dir = tmp.dir("cw-limit-");
  const f = join(dir, "s.jsonl");
  const t0 = Date.UTC(2026, 5, 10, 16, 0);
  const lines = [
    user(t0, "refactor the whole export module so it streams instead of buffering"),
    asst(t0 + 5_000, "Reading the module."),
    toolRes(t0 + 8_000),
    limit(t0 + 20_000, "You've hit your session limit · resets 8:50pm (America/New_York)"), // mid-task
    limit(t0 + 80_000, "You've hit your session limit · resets 8:50pm (America/New_York)"), // within 5 min: same hit
    asst(t0 + 90_000, "Failed to authenticate: OAuth token revoked", { isApiErrorMessage: true, error: "authentication_failed" }),
    user(t0 + 3_600_000, "continue"),
    limit(t0 + 3_601_000, "You've hit your weekly limit · resets Jun 12, 2am (America/New_York)"), // right after a fresh prompt: not mid-task
    limit(t0 + 3_601_000 + 6 * 60_000, "You've hit your weekly limit · resets Jun 12, 2am (America/New_York)"), // 6 min later: a new hit
  ];
  writeFileSync(f, lines.join("\n") + "\n");
  const P = scanFile(f, 2026, "America/New_York")!;
  rmSync(dir, { recursive: true, force: true });
  expect(P.limits.map((h) => h.kind)).toEqual(["session", "weekly", "weekly"]);
  expect(P.limits.map((h) => h.mid)).toEqual([true, false, false]);
  expect(P.limits[0].reset).toBe("20:50");
  expect(P.limits[0].prompt?.startsWith("refactor the whole export")).toBe(true);
  const d = buildWrapped({ user: "u", year: 2026, tz: NY, now: 0, scanMs: 0, partials: [P], history: [], historyCount: 0, usage: null });
  expect(d.limits?.total).toBe(3);
  expect(d.limits?.midTask).toBe(1);
  expect(d.limits?.byKind).toEqual({ session: 1, weekly: 2, model: 0, spend: 0 });
  expect(d.limits?.worstDay).toEqual({ date: "2026-06-10", count: 3 });
  expect(d.limits?.cutOff?.text.startsWith("refactor")).toBe(true);
  expect(JSON.stringify(d.share)).not.toContain("refactor");
  expect(d.receipts?.limitHits).toBe(0 + 3);
});
// #endregion

// #region active days from usage.db
test("usage.db token days count only before the first prompt day, in local days, and add no prompts or hours", () => {
  const P = newPartial("s1", false);
  const g = { text: "", n: 0 };
  const ts = Date.UTC(2026, 3, 29, 15, 0); // Apr 29 11:00 local
  recordPrompt(P, NY, ts, NY.dayKey(ts), "please fix the thing that is broken in the export module today", "p", g);
  P.first = ts; P.last = ts; P.iv = [ts - 5 * MIN, ts];
  const hourly = [
    { hour: "2026-01-05T03", total: 500, output: 10 }, // 22:00 on Jan 4 local
    { hour: "2026-01-05T09", total: 700, output: 10 }, // Jan 5 local
    { hour: "2026-01-06T10", total: 0, output: 0 }, // zero tokens: not a day
    { hour: "2025-12-29T23", total: 9, output: 1 }, // last year: ignored
    { hour: "2026-04-29T15", total: 800, output: 10 }, // the first prompt day: prompt-based, not token-only
    { hour: "2026-05-02T15", total: 800, output: 10 }, // after the first prompt day: automation tokens, not a day
  ];
  const d = buildWrapped({ user: "u", year: 2026, tz: NY, now: 0, scanMs: 0, partials: [P], history: [], historyCount: 0, usage: { hourly } });
  expect(d.active?.days).toBe(3);
  expect(Object.keys(d.active!.perDay).sort()).toEqual(["2026-01-04", "2026-01-05", "2026-04-29"]);
  expect(d.active?.perDay["2026-01-04"]).toMatchObject({ p: 0, tokensOnly: true });
  expect(d.active?.perDay["2026-04-29"].tokensOnly).toBeUndefined();
  expect(d.active?.perMonth[0].days).toBe(2);
  expect(d.active?.since).toBe("2026-01-04");
  expect(d.prompts?.count).toBe(1);
  expect(d.active?.hours).toBeCloseTo(5 / 60, 6);
});
// #endregion

// #region automation is excluded everywhere
// Fixture transcripts: (a) stamped human, (b) legacy unstamped, (c) pure automation, (d) a historyHide cwd, (e) a spawned chat's brief.
const T0 = Date.UTC(2026, 5, 10, 16, 0);
const jl = (rows: Record<string, unknown>[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
const iso = (ms: number) => new Date(ms).toISOString();
const uRow = (ms: number, text: string, extra: Record<string, unknown> = {}) => ({ type: "user", timestamp: iso(ms), uuid: "u" + ms, cwd: "/home/x", message: { role: "user", content: text }, ...extra });
const aRow = (ms: number, extra: Record<string, unknown> = {}, cwd = "/home/x") => ({
  type: "assistant", timestamp: iso(ms), uuid: "a" + ms, cwd,
  message: { id: "m" + ms, model: "claude-opus-5-5", role: "assistant", content: [{ type: "tool_use", name: "Bash", input: { command: "git commit -m x" } }], usage: { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }, ...extra,
});
const LONG = "please look at the export module and make it stream the rows instead of buffering them all";
function scanFixture(name: string, rows: Record<string, unknown>[], hide: string[] = [], spawned: string[] = []) {
  const dir = tmp.dir("cw-auto-");
  const f = join(dir, name + ".jsonl");
  writeFileSync(f, jl(rows));
  try { return scanFile(f, 2026, "America/New_York", hide, new Set(spawned)); } finally { rmSync(dir, { recursive: true, force: true }); }
}
const stampedRows = [
  uRow(T0, LONG, { origin: { kind: "human" }, entrypoint: "sdk-ts" }), aRow(T0 + 60_000),
  uRow(T0 + 120_000, "Automated peer text that arrives later", { entrypoint: "sdk-ts" }), aRow(T0 + 180_000),
  uRow(T0 + 240_000, "and also commit the result when it is finished and tested", { origin: { kind: "human" }, entrypoint: "sdk-ts" }), aRow(T0 + 300_000),
];
const legacyRows = [uRow(T0, LONG, { entrypoint: "cli" }), aRow(T0 + 60_000), uRow(T0 + 120_000, "continue", { entrypoint: "cli" }), aRow(T0 + 180_000)];
const sdkAutomationRows = [uRow(T0, "You label passages from a story and answer with one word each", { entrypoint: "sdk-ts" }), aRow(T0 + 60_000)]; // no stamp, no turn context: the legacy rule says user, nothing says a person
const autoRows = [uRow(T0, "Summarise the inbox and label the mail", { origin: { kind: "task-notification" }, entrypoint: "sdk-cli" }), aRow(T0 + 30_000), uRow(T0 + 40_000, "wake up", { isMeta: true }), aRow(T0 + 60_000)];

test("a stamped session counts only its human-stamped rows", () => {
  const P = scanFixture("a", stampedRows)!;
  expect(P.human).toBe(true);
  expect(P.prompts).toBe(2); // the unstamped row after the first stamp is automated
  expect(P.tools.Bash).toBe(3);
});
test("an app turn with turn context counts even after the transcript holds a stamped row", () => {
  const tc = (ms: number) => uRow(ms, "status?<turn-context>Local time</turn-context>", { entrypoint: "sdk-ts" });
  const P = scanFixture("a5", [uRow(T0, LONG, { origin: { kind: "human" }, entrypoint: "cli" }), aRow(T0 + 60_000), tc(T0 + 120_000), aRow(T0 + 180_000), tc(T0 + 240_000)])!;
  expect(P.prompts).toBe(3);
});
test("a legacy session (no stamps anywhere) counts its rows as typed", () => {
  const P = scanFixture("b", legacyRows)!;
  expect(P.human).toBe(true);
  expect(P.prompts).toBe(2);
});
test("an unstamped SDK session with no turn context or terminal entrypoint is automation", () => {
  const P = scanFixture("c0", sdkAutomationRows)!;
  expect(P.human).toBe(false);
  expect(P.prompts).toBe(0);
});
test("an automation session and a historyHide cwd session contribute nothing anywhere", () => {
  const auto = scanFixture("c", autoRows, [], [])!;
  const hidden = scanFixture("d", stampedRows.map((r) => ({ ...r, cwd: "/home/x/wiki/jobs" })), ["/home/x/wiki"])!;
  const real = scanFixture("a2", stampedRows)!;
  expect(auto.human).toBe(false);
  expect(hidden.human).toBe(false);
  const sub = scanFixture("sub", [aRow(T0 + 10_000)])!;
  sub.sub = true; sub.parent = real.sid; // a subagent of the real session
  const orphan = scanFixture("sub2", [aRow(T0 + 10_000)])!;
  orphan.sub = true; orphan.parent = auto.sid; // a subagent of the automation session
  const d = buildWrapped({ user: "u", year: 2026, tz: NY, now: 0, scanMs: 0, partials: [real, hidden, sub, orphan, auto], history: [], historyCount: 0, usage: null });
  const only = buildWrapped({ user: "u", year: 2026, tz: NY, now: 0, scanMs: 0, partials: [real, sub], history: [], historyCount: 0, usage: null });
  // nothing of the automation, the hidden cwd or the orphan subagent leaks: every block equals the real-session-only build
  for (const k of ["prompts", "active", "sessions", "tools", "agents", "extras", "models", "tokens", "clock", "genres", "projects", "limits", "biggestDay", "share"] as const) {
    expect(JSON.stringify(d[k])).toBe(JSON.stringify(only[k]));
  }
  expect(d.tokens?.total).toBe(3 * 1500 + 1500); // the real session's 3 replies plus its own subagent's one
  expect(d.coverage.transcripts?.files).toBe(2);
});
test("a spawned chat's brief is not a prompt", () => {
  const rows = [uRow(T0, "You are a reviewer. Check the plan and report back with everything you find.", { entrypoint: "sdk-ts", message: { role: "user", content: "You are a reviewer. Check the plan and report back.<turn-context>app</turn-context>" } }), aRow(T0 + 60_000)];
  const P = scanFixture("e2", rows, [], ["e2"]);
  expect(P?.human).toBe(false);
  expect(P?.prompts).toBe(0);
});
test("a CLI chat named at launch (agent-name before the first user row) starts with a brief, not a prompt", () => {
  const nm = (ms: number) => ({ type: "agent-name", agentName: "task", sessionId: "x", timestamp: iso(ms) });
  const brief = uRow(T0 + 1000, "You are taking over the work, read the handoff file first and then carry on", { origin: { kind: "human" }, entrypoint: "cli" });
  const typed = uRow(T0 + 120_000, "now also run the tests and tell me what failed in them", { origin: { kind: "human" }, entrypoint: "cli" });
  const P = scanFixture("n1", [nm(T0), brief, aRow(T0 + 60_000), typed, aRow(T0 + 180_000)])!;
  expect(P.prompts).toBe(1);
  expect(P.human).toBe(true);
  // a rename after the first row is not a launch marker
  const Q = scanFixture("n2", [brief, aRow(T0 + 60_000), nm(T0 + 90_000), typed, aRow(T0 + 180_000)])!;
  expect(Q.prompts).toBe(2);
  // a named chat with nothing typed after the brief has no prompt at all
  expect(scanFixture("n3", [nm(T0), brief, aRow(T0 + 60_000)])!.human).toBe(false);
});
test("the model ranking and share card follow main sessions; subagents that out-produce them get one extra line", () => {
  const main = scanFixture("m1", stampedRows)!; // 3 replies on opus, 500 output each
  const sub = scanFixture("m1sub", [aRow(T0 + 10_000)])!;
  sub.sub = true; sub.parent = main.sid;
  sub.models = { "claude-sonnet-5-5": { msgs: 4, input: 10, output: 20_000, cacheRead: 0, cacheWrite: 0 } };
  const d = buildWrapped({ user: "u", year: 2026, tz: NY, now: 0, scanMs: 0, partials: [main, sub], history: [], historyCount: 0, usage: null });
  expect(d.models?.list.map((m) => m.id)).toEqual(["claude-opus-5-5"]);
  expect(d.models?.list[0].share).toBe(1);
  expect(d.models?.subagents?.id).toBe("claude-sonnet-5-5");
  expect(d.models?.subagents?.share).toBeGreaterThan(0.9);
  expect(d.share.topModel).toBe("Opus 5.5");
  // cost stays on everything: the subagent's Sonnet output is priced
  expect(d.tokens?.cost?.byModel.map((m) => m.id).sort()).toEqual(["claude-opus-5-5", "claude-sonnet-5-5"]);
  // under 10%: no extra line
  sub.models["claude-sonnet-5-5"].output = 100;
  expect(buildWrapped({ user: "u", year: 2026, tz: NY, now: 0, scanMs: 0, partials: [main, sub], history: [], historyCount: 0, usage: null }).models?.subagents).toBeNull();
});
test("tokens come from human transcripts; usage.db fills only the days before the first transcript", () => {
  const real = scanFixture("a3", stampedRows)!;
  real.days = { "2026-06-10": { p: 2, w: 0, m: 3, t: 4500, o: 0 } };
  const hourly = [
    { hour: "2026-05-30T12", total: 700_000, output: 5 }, // before the first transcript: usage fills in
    { hour: "2026-06-10T12", total: 9_000_000, output: 9 }, // transcript day: automation tokens, ignored
  ];
  const d = buildWrapped({ user: "u", year: 2026, tz: NY, now: 0, scanMs: 0, partials: [real], history: [], historyCount: 0, usage: { hourly } });
  expect(d.tokens?.total).toBe(700_000 + 4500);
  expect(d.tokens?.byMonth[4].source).toBe("usage");
  expect(d.tokens?.byMonth[5].source).toBe("transcripts");
  expect(d.tokens?.cost?.from).toBe("2026-06-10");
  expect(d.models?.list[0].value).toBe(1500);
});
// #endregion

// #region season and seen state
const NYZ = "America/New_York";
test("wrappedSeason: Dec 1 to Jan 31 local time, January belongs to the previous year", () => {
  expect(wrappedSeason(Date.UTC(2026, 11, 1, 4, 59), NYZ)).toEqual({ year: 2026, inSeason: false }); // Nov 30 23:59 EST
  expect(wrappedSeason(Date.UTC(2026, 11, 1, 5, 0), NYZ)).toEqual({ year: 2026, inSeason: true }); // Dec 1 00:00 EST
  expect(wrappedSeason(Date.UTC(2026, 11, 2, 1, 0), NYZ)).toEqual({ year: 2026, inSeason: true });
  expect(wrappedSeason(Date.UTC(2027, 0, 1, 4, 59), NYZ)).toEqual({ year: 2026, inSeason: true }); // Dec 31 23:59 EST: still 2026
  expect(wrappedSeason(Date.UTC(2027, 0, 1, 5, 0), NYZ)).toEqual({ year: 2026, inSeason: true }); // Jan 1 00:00 EST: the previous year
  expect(wrappedSeason(Date.UTC(2027, 1, 1, 4, 59), NYZ)).toEqual({ year: 2026, inSeason: true }); // Jan 31 23:59 EST
  expect(wrappedSeason(Date.UTC(2027, 1, 1, 5, 0), NYZ)).toEqual({ year: 2027, inSeason: false }); // Feb 1 00:00 EST
  // UTC is already the next day while New York is not
  expect(wrappedSeason(Date.UTC(2026, 11, 1, 2, 0), NYZ).inSeason).toBe(false); // Dec 1 02:00 UTC = Nov 30 21:00 EST
  expect(wrappedSeason(Date.UTC(2027, 0, 31, 23, 30), NYZ)).toEqual({ year: 2026, inSeason: true }); // Jan 31 18:30 EST
  expect(wrappedSeason(Date.UTC(2027, 1, 1, 3, 0), NYZ)).toEqual({ year: 2026, inSeason: true }); // Feb 1 03:00 UTC = Jan 31 22:00 EST
});
test("seen state: the prompt endpoint reads it, the seen endpoint writes it, per year", () => {
  const dir = tmp.dir("cw-seen-");
  const cfgPath = join(dir, "config.json");
  writeFileSync(cfgPath, JSON.stringify({ owner: "u", dataDir: join(dir, "projects"), wrappedDir: dir, timezone: NYZ }));
  const dec = Date.UTC(2026, 11, 5, 15, 0);
  const none = new URLSearchParams();
  // a ready, not thin result
  writeFileSync(wrappedFiles(dir, "u", 2026).json, JSON.stringify({ year: 2026, thin: false }));
  const get = (now: number) => wrappedApi("GET", none, "/prompt", cfgPath, { now }).body as { year: number; inSeason: boolean; ready: boolean; thin: boolean; seen: boolean };
  expect(get(dec)).toEqual({ year: 2026, inSeason: true, ready: true, thin: false, seen: false });
  expect(get(Date.UTC(2026, 6, 1))).toMatchObject({ inSeason: false, seen: false });
  expect(wrappedApi("POST", none, "/seen", cfgPath, { body: { action: "bogus" }, now: dec }).status).toBe(400);
  expect(wrappedApi("GET", none, "/seen", cfgPath, { now: dec }).status).toBe(405);
  expect(wrappedApi("POST", none, "/seen", cfgPath, { body: { action: "dismissed" }, now: dec }).status).toBe(200);
  expect(get(dec).seen).toBe(true);
  const saved = JSON.parse(readFileSync(wrappedFiles(dir, "u", 2026).seen, "utf8")) as { openedAt: number | null; dismissedAt: number | null };
  expect(saved).toEqual({ openedAt: null, dismissedAt: dec });
  wrappedApi("POST", none, "/seen", cfgPath, { body: { action: "opened" }, now: dec + 5000 });
  expect(JSON.parse(readFileSync(wrappedFiles(dir, "u", 2026).seen, "utf8"))).toEqual({ openedAt: dec + 5000, dismissedAt: dec });
  // January: the previous year's file answers, a different year stays unseen
  expect(get(Date.UTC(2027, 0, 10, 15, 0))).toMatchObject({ year: 2026, inSeason: true, seen: true });
  expect(wrappedApi("GET", none, "/nope", cfgPath, { now: dec }).status).toBe(404);
  // thin results are reported as thin
  writeFileSync(wrappedFiles(dir, "u", 2026).json, JSON.stringify({ year: 2026, thin: true }));
  expect(get(dec)).toMatchObject({ ready: true, thin: true });
  rmSync(dir, { recursive: true, force: true });
});
// #endregion

// #region hours quiz ranges
test("optionsFor: one containing range, the value in the 2nd or 3rd, edges close to it", () => {
  const reals: number[] = [];
  for (let i = 2; i <= 20000; i++) reals.push(i);
  for (let i = 0; i < 5000; i++) reals.push(2 + ((i * 7919) % 19998) + (i % 10) / 10); // fractional hours
  for (const r of reals) {
    const o = optionsFor(r);
    const hits = o.map((x, i) => (r >= x.lo && r < x.hi ? i : -1)).filter((i) => i >= 0);
    expect(hits.length).toBe(1);
    expect([1, 2]).toContain(hits[0]);
    const e = [o[0].hi, o[1].hi, o[2].hi];
    expect(e[0] < e[1] && e[1] < e[2]).toBe(true);
    expect(e[2]).toBeLessThanOrEqual(1.7 * r);
    if (r >= 20) expect(e[0]).toBeGreaterThanOrEqual(0.5 * r);
    expect(e[0]).toBeGreaterThanOrEqual(1);
  }
  expect(optionsFor(669).map((x) => x.label)).toEqual(["Under 500", "500 to 700", "700 to 900", "Over 900"]);
  expect(optionsFor(5000).map((x) => x.label)).toEqual(["Under 4,000", "4,000 to 5,500", "5,500 to 7,000", "Over 7,000"]);
  expect(optionsFor(optionsFor(40)[1].lo + 1)).toBeDefined();
  expect(JSON.stringify(optionsFor(669))).toBe(JSON.stringify(optionsFor(669))); // a replay shows the same question
});
// #endregion

// #region projects by turn
const fakeFs = (files: Record<string, string | null>) => ({ exists: (p: string) => p in files, isFile: (p: string) => typeof files[p] === "string", read: (p: string) => files[p] ?? "" });
const FS = fakeFs({
  "/w/repoA/.git": null, "/w/repoB/.git": null, "/w/repoB/.git/worktrees/wt1": null,
  "/w/repoB-wt/.git": "gitdir: /w/repoB/.git/worktrees/wt1\n", "/h/.git": null,
});
const rootOf = makeRootResolver("/h", FS);
test("rootOf: nearest .git, worktree to its main repo, Projects folder, and what is never a project", () => {
  expect(rootOf("/w/repoA/src/deep/x.ts")).toBe("repoA");
  expect(rootOf("/w/repoA/does/not/exist")).toBe("repoA"); // a missing path walks up
  expect(rootOf("/w/repoB-wt/src")).toBe("repoB"); // a git worktree counts as its main repo
  expect(rootOf("/files/Projects/loose/a/b.md")).toBe("loose"); // no .git: the folder under Projects
  expect(rootOf("/h")).toBeNull(); // the home directory, even with a .git in it
  expect(rootOf("/h/notes.md")).toBeNull();
  expect(rootOf("/h/.claude/projects/x/memory/m.md")).toBeNull();
  expect(rootOf("/tmp/x/Projects/p/a")).toBeNull();
  expect(rootOf("/w/repoA/node_modules/pkg/i.js")).toBeNull();
  expect(rootOf("/nowhere/at/all")).toBeNull();
});
test("turnProjects: touches decide, no-tool turns inherit, leading turns look ahead 3, then the start folder", () => {
  const ev = (ts: number, dir: string, w: number) => ({ ts, dir, w });
  const pts = [100, 200, 300, 400, 500];
  const p = turnProjects(pts, [ev(110, "/w/repoA/src", 3), ev(210, "/w/repoB-wt/x", 3), ev(215, "/w/repoA", 1), ev(310, "/h/.claude/memory", 3), ev(510, "/w/repoA", 1)], rootOf, null);
  expect(p).toEqual(["repoA", "repoB", "repoB", "repoB", "repoA"]); // t1: repoB 3 beats repoA 1; t2 memory edit is no project; t3 no tools
  expect(turnProjects([1, 2, 3, 4], [ev(3, "/w/repoA", 1)], rootOf, null)).toEqual(["repoA", "repoA", "repoA", "repoA"]); // leading turns within 3
  expect(turnProjects([1, 2, 3, 4, 5], [ev(5, "/w/repoA", 1)], rootOf, null)).toEqual([null, "repoA", "repoA", "repoA", "repoA"]); // turn 1 is 4 turns before
  expect(turnProjects([1, 2], [], rootOf, "repoA")).toEqual(["repoA", "repoA"]); // the start folder is a project
  expect(turnProjects([1, 2], [], rootOf, null)).toEqual([null, null]);
});
test("turnMs splits a session's active time across its turns", () => {
  expect(turnMs([0, 50, 120, 130], [10, 100])).toEqual([50 + 0, 10]); // [0,50) before turn 2's start at 100 is turn 1's (it also owns the time before it)
  expect(turnMs([90, 110], [10, 100])).toEqual([10, 10]);
});
test("a chat started in the home folder is split across the repos it worked on; sums stay whole", () => {
  const H = process.env.HOME || "/home/x";
  const tool = (ms: number, name: string, input: Record<string, unknown>) => aRow(ms, { message: { id: "t" + ms, model: "claude-opus-5-5", role: "assistant", content: [{ type: "tool_use", name, input }], usage: { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
  const hu = (ms: number, text: string) => uRow(ms, text, { origin: { kind: "human" }, entrypoint: "sdk-ts", cwd: H });
  const M = 60_000;
  const P = scanFixture("proj", [
    hu(T0, "work on repo A and change the header component"), tool(T0 + M, "Edit", { file_path: "/w/repoA/src/a.ts", new_string: "x" }),
    hu(T0 + 5 * M, "now the worktree of repo B please do the same thing"), tool(T0 + 6 * M, "Write", { file_path: "/w/repoB-wt/b.ts", content: "x" }),
    hu(T0 + 10 * M, "remember this in memory for next time and keep going"), tool(T0 + 11 * M, "Write", { file_path: H + "/.claude/projects/x/memory/m.md", content: "x" }),
    hu(T0 + 15 * M, "what do you think about it all so far then"),
    hu(T0 + 20 * M, "go back and run the tests in repo A"), tool(T0 + 21 * M, "Bash", { command: "cd /w/repoA && bun test" }),
  ])!;
  expect(P.pts.length).toBe(5);
  expect(P.dirs).toContain("/w/repoA/src");
  expect(P.dirs.some((d) => d.includes("/.claude"))).toBe(false); // memory edits are not recorded
  const lone = scanFixture("lone", [hu(T0, "just talking about nothing in particular here today"), aRow(T0 + M, { message: { id: "z", model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } } })])!;
  const d = buildWrapped({ user: "u", year: 2026, tz: NY, now: 0, scanMs: 0, partials: [P, lone], history: [], historyCount: 0, usage: null, rootOf });
  const byName = Object.fromEntries(d.projects.map((p) => [p.name, p.prompts]));
  expect(byName).toEqual({ repoA: 2, repoB: 3 });
  expect(d.projectsOutside.prompts).toBe(1);
  expect(d.projects.reduce((s, p) => s + p.prompts, 0) + d.projectsMore.prompts + d.projectsOutside.prompts).toBe(d.prompts!.count);
  const hrs = d.projects.reduce((s, p) => s + p.hours, 0) + d.projectsMore.hours + d.projectsOutside.hours;
  expect(hrs).toBeCloseTo(d.active!.hours, 6);
  expect(d.firstPrompt?.project).toBe("repoA");
  expect(d.biggestDay?.project).toBe("repoB");
  expect(JSON.stringify(d.share)).not.toContain("repo");
});
test("history.jsonl prompts use their folder: a repo counts, the home folder is outside", () => {
  const mk = (sid: string, cwd: string) => { const P = newPartial(sid, false); P.cwd = cwd; const g = { text: "", n: 0 }; recordPrompt(P, NY, T0, NY.dayKey(T0), "please help me with the build of this thing now", "x", g); P.first = T0; P.last = T0; return P; };
  const d = buildWrapped({ user: "u", year: 2026, tz: NY, now: 0, scanMs: 0, partials: [], history: [mk("h1", "/w/repoA"), mk("h2", "/h")], historyCount: 2, usage: null, rootOf });
  expect(d.projects).toEqual([{ name: "repoA", prompts: 1, hours: 0 }]);
  expect(d.projectsOutside.prompts).toBe(1);
});
// #endregion

// #region biggest day by output
test("the biggest day is the one with the most output tokens, not the most prompts", () => {
  const P = newPartial("s1", false);
  P.human = true; P.first = Date.UTC(2026, 5, 1, 12); P.last = Date.UTC(2026, 5, 2, 12);
  P.days["2026-06-01"] = { p: 50, w: 100, m: 0, t: 9_000_000, o: 10_000 }; // many prompts, little output
  P.days["2026-06-02"] = { p: 5, w: 10, m: 0, t: 2_000_000, o: 900_000 }; // few prompts, a lot of output
  const sub = newPartial("s1sub", true); sub.sub = true; sub.parent = "s1";
  sub.days["2026-06-02"] = { p: 0, w: 0, m: 0, t: 1_000_000, o: 100_000 }; // its subagent adds to that day
  const auto = newPartial("auto", false); // automation: no human prompt, never counts
  auto.days["2026-06-03"] = { p: 0, w: 0, m: 0, t: 99_000_000, o: 50_000_000 };
  const d = buildWrapped({ user: "u", year: 2026, tz: NY, now: 0, scanMs: 0, partials: [P, sub, auto], history: [], historyCount: 0, usage: null, rootOf });
  expect(d.biggestDay).toMatchObject({ date: "2026-06-02", outputTokens: 1_000_000, tokens: 3_000_000, prompts: 5 });
});
// #endregion
