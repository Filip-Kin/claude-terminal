import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountRouter, planRouter } from "./transcripts.ts";
import { loadSamples, sharedModelOutput } from "./ration.ts";
import { chatPlanEnv, planOfRecord, recordSessionPlan, sessionOfFile, usablePlan, codeRefused, defaultName, ownPlanOfEnviron, setHostUser, mirrorDirOf, setPlan, readPlan, readPlans, addPlan, renamePlan, removePlan, checkName, planAt, planEnv, planTokenStale, refreshExpiringPlans, loginDir, extractUrl, extractToken, readMirror, sharedLogin } from "./plan.ts";

const T0 = Date.parse("2026-11-26T12:00:00Z");
function planDir(user: string, periods: { since: number; plan: string }[]) {
  const d = mkdtempSync(join(tmpdir(), "plan-"));
  mkdirSync(join(d, user));
  writeFileSync(join(d, user, "plan.json"), JSON.stringify({ plan: periods.at(-1)?.plan, periods }));
  return d;
}

test("own-plan output is excluded from the ration sample weights", () => {
  const dir = planDir("michel", [{ since: T0, plan: "abcd1234" }]);
  const route = accountRouter({ dataDir: "/x" } as never, { query: () => ({ all: () => [], get: () => null, run: () => null }) }, dir);
  const db = new Database(":memory:");
  db.exec("CREATE TABLE model_usage (user TEXT, minute_utc TEXT, model TEXT, output INTEGER, total INTEGER)");
  db.exec("CREATE TABLE subscription_samples (ts INTEGER, seven_day_util REAL, per_model_output TEXT)");
  const add = (user: string, iso: string, out: number) =>
    db.query("INSERT INTO model_usage VALUES (?, ?, 'claude-sonnet-5', ?, ?)").run(route(user, "/f", iso), iso, out, out);
  add("michel", "2026-11-26T11:00:00Z", 1000); // before the switch: shared
  add("michel", "2026-11-26T13:00:00Z", 5000); // own plan: unbilled row
  add("filip", "2026-11-26T13:00:00Z", 200);
  const shared = sharedModelOutput(db);
  expect(shared["claude-sonnet-5"].output).toBe(1200);
  db.query("INSERT INTO subscription_samples VALUES (?, ?, ?)").run(1, 50, JSON.stringify(Object.fromEntries(Object.entries(shared).map(([m, v]) => [m, v.output]))));
  const w = loadSamples(db, 0, { "claude-sonnet-5": 1 });
  expect(w[0].w).toBe(1200);
});

const TOK = "sk-ant-oat01-test";
const newHome = () => mkdtempSync(join(tmpdir(), "home-"));
const mustAdd = (name: string, home: string, mirror: string | null) => { const r = addPlan(name, TOK, home, mirror); if ("error" in r) throw new Error(r.error); return r.id; };

test("ownPlanPid: CT_PLAN other than empty or shared, or a guest container whose mirror says a plan", () => {
  const dir = planDir("michel", [{ since: 1, plan: "abcd1234" }]);
  mkdirSync(join(dir, "ian")); writeFileSync(join(dir, "ian", "plan.json"), JSON.stringify({ plan: "shared", periods: [{ since: 1, plan: "shared" }] }));
  expect(ownPlanOfEnviron(["PATH=/bin", "CT_PLAN=abcd1234"], dir)).toBe(true);
  expect(ownPlanOfEnviron(["CT_PLAN=shared"], dir)).toBe(false);
  expect(ownPlanOfEnviron(["CT_PLAN="], dir)).toBe(false);
  expect(ownPlanOfEnviron(["GUEST_USER=michel"], dir)).toBe(true);
  expect(ownPlanOfEnviron(["GUEST_USER=ian"], dir)).toBe(false);
  expect(ownPlanOfEnviron(["PATH=/bin"], dir)).toBe(false);
  expect(ownPlanOfEnviron([], dir)).toBe(false);
});

test("planAt: the plan id at a time, shared before the first period", () => {
  const ps = [{ since: 5, plan: "aaaaaaaa" }, { since: 9, plan: "shared" }, { since: 12, plan: "bbbbbbbb" }];
  expect(planAt(ps, 4)).toBe("shared");
  expect(planAt(ps, 5)).toBe("aaaaaaaa");
  expect(planAt(ps, 11)).toBe("shared");
  expect(planAt(ps, 99)).toBe("bbbbbbbb");
  expect(planAt([], 1)).toBe("shared");
});

test("host plan: no host user means no mirror; the mirror path is HOST_PLAN_DIR/<user>", () => {
  expect(mirrorDirOf()).toBeNull();
  const home = newHome();
  const id = mustAdd("Work", home, null);
  expect(setPlan(id, home)).toBe("Plan sync unavailable");
  expect(readPlan(home)).toBe("shared");
  setHostUser("filip");
  expect(mirrorDirOf()).toBe("/var/lib/claude-terminal/guest-plan/filip");
  setHostUser("bad/../name");
  expect(mirrorDirOf()).toBeNull();
});

test("host mirror is written directly into a missing directory", () => {
  const home = newHome(), mirror = join(mkdtempSync(join(tmpdir(), "mirror-")), "filip");
  const id = mustAdd("Work", home, mirror);
  expect(setPlan(id, home, mirror, 7)).toBeNull();
  const m = readMirror(mirror);
  expect(m.plan).toBe(id);
  expect(m.plans).toEqual([{ id, name: "Work" }]);
  expect(m.periods).toEqual([{ since: 7, plan: id }]);
  expect(setPlan("shared", home, mirror, 8)).toBeNull();
  expect(removePlan(id, home, mirror)).toBeNull();
  expect(readPlan(home)).toBe("shared");
  expect(planEnv(home)).toEqual({});
});

test("sign-in output: link from the OSC 8 target, token from stripped text", () => {
  const raw = "\x1b[2Jopen\r\n\x1b]8;id=a;https://claude.ai/oauth/authorize?abc_DEF-1\x07https://claude.ai/oauth/authorize?abc_DEF-1\x1b]8;;\x07\r\n";
  expect(extractUrl(raw)).toBe("https://claude.ai/oauth/authorize?abc_DEF-1");
  expect(extractUrl("\x1b[1mhttps://claude.ai/oauth/authorize?zz\x1b[0m")).toBe("https://claude.ai/oauth/authorize?zz");
  expect(extractToken("Your token:\r\n\x1b[32msk-ant-oat01-AbCdEfGhIjKlMnOpQrStUv\x1b[0m\r\n")).toBe("sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUv");
  expect(extractToken("no token here")).toBeNull();
});

test("storage: plans.json, a mode 600 token per id, selection falls back to shared without a token", () => {
  const home = newHome(), mirror = mkdtempSync(join(tmpdir(), "mirror-"));
  expect(setPlan("abcd1234", home, mirror)).toBe("No token");
  const id = mustAdd("  Work  ", home, mirror);
  expect(id).toMatch(/^[a-z0-9]{8}$/);
  expect(readPlans(home)).toEqual([{ id, name: "Work" }]);
  expect(JSON.parse(readFileSync(join(home, "plans.json"), "utf8"))).toEqual({ plans: [{ id, name: "Work" }] });
  expect((statSync(join(home, "plan-tokens", id)).mode & 0o777).toString(8)).toBe("600");
  expect(readPlan(home)).toBe("shared"); // added, not selected
  expect(setPlan(id, home, mirror, 5)).toBeNull();
  expect(readPlan(home)).toBe(id);
  expect(planEnv(home)).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: TOK, CT_PLAN: id });
  writeFileSync(join(home, "plan-tokens", id), "");
  expect(readPlan(home)).toBe("shared");
  expect(planEnv(home)).toEqual({});
  writeFileSync(join(home, "plan-tokens", id), TOK + "\n");
  writeFileSync(join(home, "plans.json"), JSON.stringify({ plans: [] }));
  expect(readPlan(home)).toBe("shared");
});

test("mirror keeps periods across switches and carries the plan names", () => {
  const home = newHome(), mirror = mkdtempSync(join(tmpdir(), "mirror-"));
  const a = mustAdd("Work", home, mirror), b = mustAdd("Side", home, mirror);
  expect(setPlan(a, home, mirror, 5)).toBeNull();
  expect(setPlan(a, home, mirror, 6)).toBeNull(); // same plan: no new period
  expect(setPlan(b, home, mirror, 7)).toBeNull();
  expect(setPlan("shared", home, mirror, 9)).toBeNull();
  const m = readMirror(mirror);
  expect(m.periods).toEqual([{ since: 5, plan: a }, { since: 7, plan: b }, { since: 9, plan: "shared" }]);
  expect(m.plans).toEqual([{ id: a, name: "Work" }, { id: b, name: "Side" }]);
});

test("name rules: trimmed, 1 to 40 characters, unique ignoring case, not Shared", () => {
  const home = newHome(), mirror = mkdtempSync(join(tmpdir(), "mirror-"));
  const id = mustAdd("Work", home, mirror);
  expect(checkName("   ", home)).toEqual({ error: "Name required" });
  expect(checkName(undefined, home)).toEqual({ error: "Name required" });
  expect(checkName("x".repeat(41), home)).toEqual({ error: "Name too long" });
  expect(checkName("x".repeat(40), home)).toEqual({ name: "x".repeat(40) });
  expect(checkName("WORK", home)).toEqual({ error: "Name taken" });
  expect(checkName("shared", home)).toEqual({ error: "Name taken" });
  expect(addPlan("work ", TOK, home, mirror)).toEqual({ error: "Name taken" });
  expect(checkName("WORK", home, id)).toEqual({ name: "WORK" }); // renaming a plan to its own name in another case
});

test("rename updates the list and the mirror; disconnect of the selected plan goes back to shared first", () => {
  const home = newHome(), mirror = mkdtempSync(join(tmpdir(), "mirror-"));
  const a = mustAdd("Work", home, mirror), b = mustAdd("Side", home, mirror);
  expect(renamePlan(a, "Side", home, mirror)).toBe("Name taken");
  expect(renamePlan("zzzzzzzz", "X", home, mirror)).toBe("No such plan");
  expect(setPlan(a, home, mirror, 5)).toBeNull();
  expect(renamePlan(a, "Client", home, mirror)).toBeNull();
  expect(readMirror(mirror).plans.find((p) => p.id === a)?.name).toBe("Client");
  expect(removePlan(a, home, mirror, 8)).toBeNull();
  expect(readPlan(home)).toBe("shared");
  expect(readPlans(home)).toEqual([{ id: b, name: "Side" }]);
  expect(readMirror(mirror).periods).toEqual([{ since: 5, plan: a }, { since: 8, plan: "shared" }]);
  expect(planEnv(home)).toEqual({});
  expect(statSync(join(home, "plan-tokens")).isDirectory()).toBe(true);
  expect(() => statSync(join(home, "plan-tokens", a))).toThrow();
});

test("plan ids are never reused, including ids only the mirror history still holds", () => {
  const home = newHome(), mirror = mkdtempSync(join(tmpdir(), "mirror-"));
  const ids = new Set<string>();
  for (let i = 0; i < 30; i++) { const id = mustAdd("p" + i, home, mirror); expect(ids.has(id)).toBe(false); ids.add(id); }
});

test("sign-in screen parsing: a half-printed token does not match, a refused code is seen", () => {
  expect(extractToken("sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUv")).toBeNull();
  expect(extractToken("sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUv\r\n")).toBe("sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUv");
  expect(codeRefused("\x1b[31m\u2718OAuth error: That code wasn't accepted.\x1b[0m\r\nPressEnter toretry")).toBe(true);
  expect(codeRefused("Finishing sign-in")).toBe(false);
});
test("default plan names take the first free number", () => {
  const home = mkdtempSync(join(tmpdir(), "plan-default-"));
  expect(defaultName(home)).toBe("Plan");
  writeFileSync(join(home, "plans.json"), JSON.stringify({ plans: [{ id: "aaaaaaaa", name: "plan" }, { id: "bbbbbbbb", name: "Plan 2" }] }));
  expect(defaultName(home)).toBe("Plan 3");
});

// #region full-login plans
import { isLoginPlan, planToken, startSignin, finishSignin, signinMode } from "./plan.ts";
import { makeUsageCache } from "./usage-cache.ts";
import { existsSync } from "node:fs";

test("usage cache: two plan ids keep two separate snapshots", async () => {
  const calls: string[] = [];
  const c = makeUsageCache<{ id: string }>(async (k) => { calls.push(k); return { id: k }; }, 1000);
  expect(c.get("aaaaaaaa")).toBeNull(); // cold: null now, fetch started
  expect(c.get("bbbbbbbb")).toBeNull();
  await Promise.all([c.refresh("aaaaaaaa"), c.refresh("bbbbbbbb")]);
  expect(c.get("aaaaaaaa")).toEqual({ id: "aaaaaaaa" });
  expect(c.get("bbbbbbbb")).toEqual({ id: "bbbbbbbb" });
  c.drop("aaaaaaaa");
  expect(c.get("bbbbbbbb")).toEqual({ id: "bbbbbbbb" });
});

test("sign-in with a stubbed CLI: login dir gets credentials, plan is a login plan, token comes from them", async () => {
  if (signinMode() !== "flow") return;
  const home = newHome(), mirror = mkdtempSync(join(tmpdir(), "mirror-")), stub = join(newHome(), "stub.sh");
  writeFileSync(stub, `#!/bin/bash
echo "Visit https://claude.ai/oauth/authorize?code=true&x=1 to sign in"
read -r c
echo '{"claudeAiOauth":{"accessToken":"sk-ant-oat01-LOGINTOKEN","refreshToken":"r","expiresAt":9999999999999}}' > "$CLAUDE_CONFIG_DIR/.credentials.json"
`, { mode: 0o755 });
  const url = await startSignin([stub], home, home, mirror);
  expect(url).toStartWith("https://claude.ai/oauth/authorize");
  const r = await finishSignin("abcdefgh12345678", home, mirror);
  if ("error" in r) throw new Error(r.error);
  expect(isLoginPlan(r.id, home)).toBe(true);
  expect(readPlans(home)).toEqual([{ id: r.id, name: "Plan" }]);
  expect(planToken(r.id, home)).toBe("sk-ant-oat01-LOGINTOKEN");
  expect(setPlan(r.id, home, mirror, 5)).toBeNull();
  expect(planEnv(home)).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-LOGINTOKEN", CT_PLAN: r.id });
  expect(readMirror(mirror).periods).toEqual([{ since: 5, plan: r.id }]); // attribution keys on the plan id
  expect(removePlan(r.id, home, mirror, 6)).toBeNull();
  expect(existsSync(join(home, "plans", r.id))).toBe(false);
});

test("sign-in whose CLI writes nothing leaves no plan and no dir", async () => {
  if (signinMode() !== "flow") return;
  const home = newHome(), mirror = mkdtempSync(join(tmpdir(), "mirror-")), stub = join(newHome(), "stub.sh");
  writeFileSync(stub, `#!/bin/bash\necho "https://claude.ai/oauth/authorize?x=1"\nread -r c\necho "OAuth error: bad code"\nsleep 5\n`, { mode: 0o755 });
  await startSignin([stub], home, home, mirror);
  const r = await finishSignin("abcdefgh12345678", home, mirror);
  expect("error" in r).toBe(true);
  expect(readPlans(home)).toEqual([]);
  expect(existsSync(join(home, "plans"))).toBe(true);
  expect(Bun.spawnSync(["ls", join(home, "plans")]).stdout.toString().trim()).toBe("");
});
// #endregion

// #region shared sign-in
import { effectiveUsageDir } from "./login-renew.ts";
const ACCT = { oauthAccount: { organizationUuid: "org-1", emailAddress: "Filip@Example.com" } };
const SIGNIN_STUB = (acct: object | null) => `#!/bin/bash
echo "Visit https://claude.ai/oauth/authorize?code=true&x=1 to sign in"
read -r c
${acct ? `echo '${JSON.stringify(acct)}' > "$CLAUDE_CONFIG_DIR/.claude.json"` : ""}
echo '{"claudeAiOauth":{"accessToken":"NEWACCESS","refreshToken":"NEWREFRESH","expiresAt":9999999999999,"refreshTokenExpiresAt":9999999999998}}' > "$CLAUDE_CONFIG_DIR/.credentials.json"
`;
function boxHome(): { home: string; creds: string } {
  const home = newHome(); mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude.json"), JSON.stringify(ACCT));
  const creds = join(home, ".claude", ".credentials.json");
  writeFileSync(creds, JSON.stringify({ claudeAiOauth: { accessToken: "", refreshToken: "", loginEnded: "time_limit" }, mcpOAuth: { srv: { k: 1 } } }));
  return { home, creds };
}
async function sharedSignin(home: string, acct: object | null) {
  const stub = join(newHome(), "stub.sh"); writeFileSync(stub, SIGNIN_STUB(acct), { mode: 0o755 });
  await startSignin([stub], home, home, null, true);
  return finishSignin("abcdefgh12345678", home, null);
}

test("shared sign-in with the box account merges claudeAiOauth, keeps mcpOAuth, makes no plan", async () => {
  if (signinMode() !== "flow") return;
  const { home, creds } = boxHome();
  const r = await sharedSignin(home, { oauthAccount: { organizationUuid: "org-1", emailAddress: "filip@example.com" } });
  expect(r).toEqual({ shared: true });
  const f = JSON.parse(readFileSync(creds, "utf8"));
  expect(f.claudeAiOauth.accessToken).toBe("NEWACCESS");
  expect(f.claudeAiOauth.loginEnded).toBeUndefined();
  expect(f.mcpOAuth).toEqual({ srv: { k: 1 } });
  expect(statSync(creds).mode & 0o777).toBe(0o600);
  expect(readPlans(home)).toEqual([]);
  expect(existsSync(join(home, "plans.json"))).toBe(false);
  expect(Bun.spawnSync(["ls", join(home, "plans")]).stdout.toString().trim()).toBe("");
  expect(sharedLogin(home, 1)).toEqual({ ended: false, until: 9999999999998 });
});

test("shared sign-in with another account leaves the file untouched", async () => {
  if (signinMode() !== "flow") return;
  const { home, creds } = boxHome();
  const before = readFileSync(creds, "utf8");
  const r = await sharedSignin(home, { oauthAccount: { organizationUuid: "org-2", emailAddress: "other@example.com" } });
  expect(r).toEqual({ error: "Different account" });
  expect(readFileSync(creds, "utf8")).toBe(before);
  expect(Bun.spawnSync(["ls", join(home, "plans")]).stdout.toString().trim()).toBe("");
});

test("sharedLogin: ended without a token, with loginEnded, past the refresh end; live otherwise", () => {
  const { home, creds } = boxHome();
  expect(sharedLogin(home, 5)).toEqual({ ended: true, until: null });
  const put = (o: object) => writeFileSync(creds, JSON.stringify({ claudeAiOauth: o }));
  put({ accessToken: "a", loginEnded: "time_limit" });
  expect(sharedLogin(home, 5).ended).toBe(true);
  put({ accessToken: "a", refreshTokenExpiresAt: 100 });
  expect(sharedLogin(home, 200)).toEqual({ ended: true, until: 100 });
  expect(sharedLogin(home, 50)).toEqual({ ended: false, until: 100 });
  expect(sharedLogin(newHome(), 1)).toEqual({ ended: true, until: null });
});

test("effectiveUsageDir: the usage dir with a token, else the box login", () => {
  const home = newHome(), usage = join(home, "usage"); mkdirSync(usage);
  expect(effectiveUsageDir(usage, home)).toBe(join(home, ".claude"));
  writeFileSync(join(usage, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "", refreshToken: "" } }));
  expect(effectiveUsageDir(usage, home)).toBe(join(home, ".claude"));
  writeFileSync(join(usage, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "t" } }));
  expect(effectiveUsageDir(usage, home)).toBe(usage);
});
// #endregion

test("a login plan near expiry is refreshed through the CLI and stale processes are replaced", async () => {
  const home = newHome(), NOW = 1_000_000_000_000;
  const creds = (tok: string, exp: number) => JSON.stringify({ claudeAiOauth: { accessToken: tok, refreshToken: "r", expiresAt: exp } });
  const dir = join(home, "plans", "abcd1234");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".credentials.json"), creds("OLD", NOW + 20 * 60_000)); // 20 min left
  writeFileSync(join(home, "plans.json"), JSON.stringify({ plans: [{ id: "abcd1234", name: "P" }] }));
  expect(planTokenStale("abcd1234", "OLD", NOW, home)).toBe(true); // a process on OLD would die within the hour
  const stubCli = async (id: string) => writeFileSync(join(loginDir(home, id), ".credentials.json"), creds("NEW", NOW + 8 * 3_600_000)); // the CLI renews it
  expect(await refreshExpiringPlans(stubCli, NOW, home)).toEqual(["abcd1234"]);
  expect(planToken("abcd1234", home)).toBe("NEW");
  expect(planTokenStale("abcd1234", "OLD", NOW, home)).toBe(true);  // replaced: the file holds a newer token
  expect(planTokenStale("abcd1234", "NEW", NOW, home)).toBe(false); // fresh process, 8 h left
  expect(await refreshExpiringPlans(stubCli, NOW, home)).toEqual([]); // nothing left to refresh
});

// #region plan per chat
const SID_A = "11111111-2222-3333-4444-555555555555", SID_B = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
test("a chat's usage is counted on the plan its process started on, not the person's selection", () => {
  const dir = planDir("michel", [{ since: T0, plan: "abcd1234" }]); // selection: own plan from T0
  const mdir = join(dir, "michel");
  expect(recordSessionPlan(SID_A, "shared", T0 + 1000, mdir)).toBeNull();   // chat A runs on Shared meanwhile
  expect(recordSessionPlan(SID_A, "shared", T0 + 2000, mdir)).toBeNull();   // same plan again: no new note
  expect(recordSessionPlan(SID_A, "abcd1234", T0 + 9000, mdir)).toBeNull(); // then is switched
  const m = readMirror(mdir);
  expect(m.sessions[SID_A]).toEqual([{ since: T0 + 1000, plan: "shared" }, { since: T0 + 9000, plan: "abcd1234" }]);
  expect(m.periods).toEqual([{ since: T0, plan: "abcd1234" }]); // the selection history is untouched
  expect(planOfRecord(m, SID_A, T0 + 5000)).toBe("shared");
  expect(planOfRecord(m, SID_A, T0 + 9500)).toBe("abcd1234");
  expect(planOfRecord(m, SID_A, T0 + 500)).toBe("abcd1234");  // before the chat's first note: the selection
  expect(planOfRecord(m, SID_B, T0 + 5000)).toBe("abcd1234"); // a chat with no note: the selection
  expect(planOfRecord(m, null, T0 - 1)).toBe("shared");
  const db = { query: () => ({ all: () => [], get: () => null, run: () => null }) };
  const route = accountRouter({ dataDir: "/x" } as never, db, dir), planOf = planRouter({ dataDir: "/x" } as never, db, dir);
  const at = new Date(T0 + 5000).toISOString();
  expect(route("michel", `/p/enc/${SID_A}.jsonl`, at)).toBe("michel");
  expect(route("michel", `/p/enc/${SID_A}/subagents/agent-1f.jsonl`, at)).toBe("michel");
  expect(route("michel", `/p/enc/${SID_B}.jsonl`, at)).toBe("michel_work");
  expect(planOf("michel", `/p/enc/${SID_A}.jsonl`, at)).toBe("shared");
  expect(planOf("michel", `/p/enc/${SID_B}.jsonl`, at)).toBe("abcd1234");
});

test("a selection change keeps the per-chat notes", () => {
  const home = mkdtempSync(join(tmpdir(), "plan-home-")), mirror = mkdtempSync(join(tmpdir(), "plan-mirror-"));
  recordSessionPlan(SID_A, "shared", 5, mirror);
  expect(setPlan("shared", home, mirror, 9)).toBeNull();
  expect(readMirror(mirror).sessions[SID_A]).toEqual([{ since: 5, plan: "shared" }]);
});

test("sessionOfFile, usablePlan, chatPlanEnv, and CT_PLAN deciding over the guest's selection", () => {
  expect(sessionOfFile(`/home/x/.claude/projects/-home-x/${SID_A}.jsonl`)).toBe(SID_A);
  expect(sessionOfFile(`/p/${SID_B}/subagents/agent-ab12.jsonl`)).toBe(SID_B);
  expect(sessionOfFile("/f")).toBeNull();
  const home = mkdtempSync(join(tmpdir(), "plan-home-"));
  expect(usablePlan("nosuchid", home)).toBe("shared");
  expect(usablePlan(undefined, home)).toBe("shared");
  expect(chatPlanEnv("shared", home).CT_PLAN).toBe("shared");
  const dir = planDir("michel", [{ since: 1000, plan: "abcd1234" }]);
  expect(ownPlanOfEnviron(["GUEST_USER=michel", "CT_PLAN=shared"], dir, 1500)).toBe(false); // a Shared chat of a guest whose selection is a plan
  expect(ownPlanOfEnviron(["GUEST_USER=ian", "CT_PLAN=abcd1234"], dir, 1500)).toBe(true);
});
// #endregion

// #region reconnect keeps the plan id
import { placeLogin, storedAccount, mirrorPlanName } from "./plan.ts";
const ACC = (org: string, email: string) => JSON.stringify({ oauthAccount: { organizationUuid: org, emailAddress: email } });
function freshLogin(home: string, id: string, token: string, org: string | null, email = "a@b.c") {
  const d = loginDir(home, id);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: "r", expiresAt: 9999999999999 } }));
  if (org) writeFileSync(join(d, ".claude.json"), ACC(org, email));
}
const mustPlace = async (id: string, acc: string | null, home: string, mirror: string) => { const r = await placeLogin(id, acc, home, mirror); if ("error" in r) throw new Error(r.error); return r.id; };

test("storedAccount reads org and email from the login dir", () => {
  const home = newHome();
  freshLogin(home, "aaaaaaaa", "t1", "org1", "Filip@X.com");
  expect(storedAccount(loginDir(home, "aaaaaaaa"))).toBe("org1|filip@x.com");
  freshLogin(home, "bbbbbbbb", "t2", null);
  expect(storedAccount(loginDir(home, "bbbbbbbb"))).toBeNull();
});

test("remove then reconnect of the same account gets the old id and name; usage keeps one name", async () => {
  const home = newHome(), mirror = mkdtempSync(join(tmpdir(), "mirror-"));
  freshLogin(home, "aaaaaaaa", "t1", "org1");
  const a = await mustPlace("aaaaaaaa", storedAccount(loginDir(home, "aaaaaaaa")), home, mirror);
  expect(renamePlan(a, "Work", home, mirror, 1)).toBeNull();
  expect(setPlan(a, home, mirror, 2)).toBeNull();
  expect(removePlan(a, home, mirror, 3)).toBeNull();
  expect(readMirror(mirror).retired).toEqual([{ id: a, name: "Work", account: "org1|a@b.c" }]);
  expect(mirrorPlanName(readMirror(mirror), a)).toBe("Work");
  freshLogin(home, "cccccccc", "t2", "org1");
  const back = await mustPlace("cccccccc", "org1|a@b.c", home, mirror);
  expect(back).toBe(a);
  expect(readPlans(home)).toEqual([{ id: a, name: "Work", account: "org1|a@b.c" }]);
  expect(planToken(a, home)).toBe("t2");
  expect(existsSync(loginDir(home, "cccccccc"))).toBe(false);
  expect(readMirror(mirror).retired).toEqual([]);
});

test("signing in again to a connected account renews its credentials and adds no plan", async () => {
  const home = newHome(), mirror = mkdtempSync(join(tmpdir(), "mirror-"));
  freshLogin(home, "aaaaaaaa", "old", "org1");
  const a = await mustPlace("aaaaaaaa", "org1|a@b.c", home, mirror);
  freshLogin(home, "dddddddd", "new", "org1");
  expect(await mustPlace("dddddddd", "org1|a@b.c", home, mirror)).toBe(a);
  expect(readPlans(home).map((p) => p.id)).toEqual([a]);
  expect(planToken(a, home)).toBe("new");
  expect(planTokenStale(a, "old", 0, home)).toBe(true); // a chat on the old token moves before its next turn
  expect(existsSync(loginDir(home, "dddddddd"))).toBe(false);
  expect(existsSync(loginDir(home, a) + ".old")).toBe(false);
});

test("another account is a new plan; an unknown account never matches", async () => {
  const home = newHome(), mirror = mkdtempSync(join(tmpdir(), "mirror-"));
  freshLogin(home, "aaaaaaaa", "t1", "org1");
  await mustPlace("aaaaaaaa", "org1|a@b.c", home, mirror);
  freshLogin(home, "eeeeeeee", "t2", "org2");
  expect(await mustPlace("eeeeeeee", "org2|a@b.c", home, mirror)).toBe("eeeeeeee");
  freshLogin(home, "ffffffff", "t3", null);
  expect(await mustPlace("ffffffff", null, home, mirror)).toBe("ffffffff");
  expect(readPlans(home).map((p) => p.name)).toEqual(["Plan", "Plan 2", "Plan 3"]);
});

test("a reconnect whose old name is taken gets a default name", async () => {
  const home = newHome(), mirror = mkdtempSync(join(tmpdir(), "mirror-"));
  freshLogin(home, "aaaaaaaa", "t1", "org1");
  const a = await mustPlace("aaaaaaaa", "org1|a@b.c", home, mirror);
  expect(removePlan(a, home, mirror, 3)).toBeNull();
  const other = mustAdd("Plan", home, mirror);
  freshLogin(home, "gggggggg", "t2", "org1");
  expect(await mustPlace("gggggggg", "org1|a@b.c", home, mirror)).toBe(a);
  expect(readPlans(home)).toEqual([{ id: other, name: "Plan" }, { id: a, name: "Plan 2", account: "org1|a@b.c" }]);
});
// #endregion

test("sign-in with a stubbed CLI: remove and sign in again to the same account keeps the id", async () => {
  if (signinMode() !== "flow") return;
  const home = newHome(), mirror = mkdtempSync(join(tmpdir(), "mirror-")), stub = join(newHome(), "stub.sh");
  writeFileSync(stub, `#!/bin/bash
echo "Visit https://claude.ai/oauth/authorize?code=true&x=1 to sign in"
read -r c
echo '${ACC("org9", "me@x.y")}' > "$CLAUDE_CONFIG_DIR/.claude.json"
echo '{"claudeAiOauth":{"accessToken":"sk-ant-oat01-T'$RANDOM'","refreshToken":"r","expiresAt":9999999999999}}' > "$CLAUDE_CONFIG_DIR/.credentials.json"
`, { mode: 0o755 });
  const signIn = async () => { await startSignin([stub], home, home, mirror); const r = await finishSignin("abcdefgh12345678", home, mirror); if ("error" in r) throw new Error(r.error); return r.id; };
  const a = await signIn();
  expect(renamePlan(a, "Work", home, mirror, 1)).toBeNull();
  expect(await signIn()).toBe(a); // reauth while connected
  expect(removePlan(a, home, mirror, 2)).toBeNull();
  expect(await signIn()).toBe(a); // remove and reconnect
  expect(readPlans(home)).toEqual([{ id: a, name: "Work", account: "org9|me@x.y" }]);
  expect(Bun.spawnSync(["ls", join(home, "plans")]).stdout.toString().trim()).toBe(a);
});
