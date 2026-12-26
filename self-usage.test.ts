// A chat's own usage and its triggers (self-usage.ts, chat-ledger.ts, limit-rate.ts). Plans are read under
// os.homedir(), fixed at process start, so the chat tests run in a child process with a temporary HOME.
// Gemini runs the fake agy, Claude a stand-in for the SDK's query() that writes a transcript.
import { test, expect, mock } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";

if (!process.env.CT_SELF_CHILD) {
  test("usage and triggers in a chat, on the host and in a guest (two child processes, each with its own HOME)", async () => {
    const tmp = tmpTracker(); // one clean() for both: it removes every tracker's folders
    const child = async (env: Record<string, string>) => {
      const home = tmp.dir("ct-self-home-");
      const p = Bun.spawn([process.execPath, "test", "./self-usage.test.ts"], {
        cwd: import.meta.dir, stdout: "pipe", stderr: "pipe",
        env: { ...(process.env as Record<string, string>), HOME: home, TZ: "America/New_York", CT_HOST_PLAN_DIR: join(home, "mirror"), CT_SELF_CHILD: "1", CT_RATION_DIR: home, ...env },
      });
      const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      if (code !== 0) console.log(out, err);
      return { code, ok: err.includes("0 fail") };
    };
    const both = await Promise.all([child({}), child({ GUEST_USER: "tester" })]);
    tmp.clean();
    expect(both).toEqual([{ code: 0, ok: true }, { code: 0, ok: true }]);
  }, 120_000);

  test("the rate: spend between whole-percent steps, over windows, once per reply", async () => {
    const { usdPerPct, LINES_PER_REPLY } = await import("./limit-rate");
    const s = (ts: number, util: number, win = 1) => ({ ts, util, win });
    const spent = (a: number, b: number) => (b - a) * LINES_PER_REPLY; // $1 per ms, counted per line
    expect(usdPerPct([s(0, 10), s(5, 10), s(10, 11), s(20, 12), s(40, 14)], spent)).toBeCloseTo(10); // 11 -> 14 in 30
    expect(usdPerPct([s(0, 10), s(10, 11), s(30, 13), s(50, 0, 2), s(60, 1, 2), s(80, 3, 2)], spent)).toBeCloseTo(10); // the reset is not a move
    expect(usdPerPct([s(0, 10), s(10, 11), s(30, 12)], spent)).toBeNull(); // too little to tell
  });

  test("the owner's server writes the shared limits and the rate, from its own samples", async () => {
    const tmp = tmpTracker(), dir = tmp.dir("ct-rate-"), old = process.env.CT_RATION_DIR, now = Date.now();
    process.env.CT_RATION_DIR = dir;
    try {
      const path = join(dir, "usage.db"), db = new Database(path, { create: true });
      db.exec("CREATE TABLE model_usage (user TEXT, minute_utc TEXT, model TEXT, input INT, output INT, cache_creation INT, cache_read INT); CREATE TABLE subscription_samples (ts INTEGER, fetched_at INTEGER, seven_day_util REAL, seven_day_reset TEXT, seven_day_window INTEGER, five_hour_util REAL, five_hour_reset TEXT, five_hour_window INTEGER)");
      db.transaction(() => { for (let i = 0; i <= 100; i++) {
        const ts = now - (101 - i) * 60_000;
        db.query("INSERT INTO model_usage VALUES ('filip', ?, 'claude-opus-5-6', 0, 100000, 0, 0)").run(new Date(ts).toISOString().slice(0, 16)); // $2 a minute, per line
        db.query("INSERT INTO model_usage VALUES ('filip_work', ?, 'claude-opus-5-6', 0, 900000, 0, 0)").run(new Date(ts).toISOString().slice(0, 16)); // another plan
        db.query("INSERT INTO subscription_samples VALUES (?, ?, ?, 'R', 7, NULL, NULL, NULL)").run(ts, ts, 20 + Math.floor(i / 10));
      } })();
      db.close();
      const { writeClaudeRate, readClaudeRate, claudeQuota, LINES_PER_REPLY } = await import("./limit-rate");
      writeClaudeRate(path, now);
      const r = readClaudeRate(now)!;
      expect(r.week).toEqual({ utilization: 30, resetsAt: "R" });
      expect(r.fiveHour).toBeNull();
      expect(r.usdPerPct.week! * LINES_PER_REPLY).toBeCloseTo(20, 0); // 10 minutes a point
      expect(r.usdPerPct.fiveHour).toBeNull();
      expect(claudeQuota("claude-opus-5-6", { input: 0, output: 1e6, cacheRead: 0, cacheWrite: 0 }, r)!.week).toBeCloseTo(20 / r.usdPerPct.week!);
      expect(readClaudeRate(now + 16 * 60_000)).toBeNull(); // the owner's server stopped: old figures are not shown
    } finally { if (old === undefined) delete process.env.CT_RATION_DIR; else process.env.CT_RATION_DIR = old; tmp.clean(); }
  }, 30_000);

  test("a clock time is the next one in the person's zone", async () => {
    const { clockTime } = await import("./self-usage");
    const now = Date.parse("2026-12-26T04:10:30Z"); // 23:10 in New York, 05:10 in Rome
    expect(new Date(clockTime("23:45", "America/New_York", now)!).toISOString()).toBe("2026-12-26T04:45:00.000Z");
    expect(new Date(clockTime("07:00", "America/New_York", now)!).toISOString()).toBe("2026-12-26T12:00:00.000Z");
    expect(new Date(clockTime("05:10", "Europe/Rome", now)!).toISOString()).toBe("2026-12-27T04:10:00.000Z");
    expect(new Date(clockTime("03:30", "America/New_York", Date.parse("2027-03-14T04:00:00Z"))!).toISOString()).toBe("2027-03-14T07:30:00.000Z"); // the night the clock jumps
    expect(clockTime("2026-12-26T05:00:00Z", "America/New_York", now)).toBe(now + 49.5 * 60_000);
    for (const bad of ["25:00", "2026-12-26T04:00:00Z", "2026-12-27T04:00:00", "soon"]) expect(clockTime(bad, "America/New_York", now)).toBeNull();
  });
} else {
  const HOME = process.env.HOME!, GUEST = !!process.env.GUEST_USER, PROJECTS = join(HOME, ".claude", "projects");
  const FILE = join(HOME, ".claude", "claude-app-triggers.json"), WEEK = new Date(Date.now() + 3 * 86_400_000).toISOString();
  const rate = (o: Record<string, unknown> = {}) => writeFileSync(join(HOME, "claude-rate.json"), JSON.stringify({ computedAt: new Date().toISOString(), readAt: new Date().toISOString(), week: { utilization: 26, resetsAt: WEEK }, fiveHour: null, usdPerPct: { week: 40, fiveHour: null }, ...o }));
  rate();
  const own = join(HOME, ".gemini", "antigravity-cli");
  mkdirSync(own, { recursive: true });
  for (const [f, v] of [["antigravity-oauth-token-unified", "owner@example.test\n"], ["antigravity-oauth-token-unified-session", ""]]) writeFileSync(join(own, f), v);

  // #region a Claude chat without the CLI: "<<spend N>>" writes replies of N output tokens, one line per
  // content block as the CLI does; "<<steps N>>" makes N of them, 300 ms apart; "<<agent N>>" a subagent's
  type Sent = { message: { content: string } };
  const got: string[] = []; // every message the engine was given, in order
  const sdk = { ...(await import("@anthropic-ai/claude-agent-sdk")) };
  const fakeQuery = ({ prompt, options }: { prompt: AsyncIterable<Sent>; options: { sessionId?: string; resume?: string } }) => {
    const sid = options.sessionId ?? options.resume ?? crypto.randomUUID(), dir = join(PROJECTS, "p");
    const reply = (n: number, file = join(dir, `${sid}.jsonl`)) => {
      mkdirSync(join(dir, sid, "subagents"), { recursive: true });
      const row = { type: "assistant", timestamp: new Date().toISOString(), message: { id: `msg_${crypto.randomUUID()}`, model: "claude-opus-5-6", content: [], usage: { input_tokens: 0, output_tokens: n, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 } } };
      for (let i = 0; i < 3; i++) appendFileSync(file, JSON.stringify(row) + "\n");
    };
    async function* run() {
      for await (const m of prompt) {
        const text = m.message.content; got.push(text);
        yield { type: "system", subtype: "init", session_id: sid, cwd: HOME, mcp_servers: [] };
        mkdirSync(dir, { recursive: true });
        appendFileSync(join(dir, `${sid}.jsonl`), JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { content: text } }) + "\n");
        const n = Number(/<<spend (\d+)>>/.exec(text)?.[1] ?? 0), steps = Number(/<<steps (\d+)>>/.exec(text)?.[1] ?? 1), agent = Number(/<<agent (\d+)>>/.exec(text)?.[1] ?? 0);
        if (agent) { mkdirSync(join(dir, sid, "subagents"), { recursive: true }); reply(agent, join(dir, sid, "subagents", "agent-a1.jsonl")); }
        for (let i = 0; n && i < steps; i++) { reply(n); if (steps > 1) await Bun.sleep(300); }
        yield { type: "result", subtype: "success", session_id: sid, usage: {}, modelUsage: {} };
      }
    }
    return Object.assign(run(), { close: () => {} });
  };
  mock.module("@anthropic-ai/claude-agent-sdk", () => ({ ...sdk, query: fakeQuery }));
  // #endregion

  const plan = await import("./plan");
  plan.setHostUser("tester");
  mkdirSync(join(HOME, "mirror", "tester"), { recursive: true });
  mkdirSync(PROJECTS, { recursive: true });
  const plugins = await import("./plugins");
  await plugins.loadPlugins({ plugins: { gemini: { bin: join(import.meta.dir, "plugins", "gemini", "fake-agent.ts") } } }, import.meta.dir, join(HOME, "state"));
  const app = await import("./app-server"), runner = await import("./app-runner"), chats = await import("./chats"), self = await import("./self-usage");
  const ctx = { allowed: () => true, cors: () => ({}), dataDir: PROJECTS, claudeDir: join(HOME, ".claude"), defaultCwd: HOME, historyHide: [], hideProjectDirs: [], downloadRoots: [], models: [{ id: "opus", label: "Opus" }], moreModels: [], mcpFile: join(HOME, ".claude", "claude-app-mcp.json"), titlesFile: join(HOME, "titles.json"), autoTitlesFile: join(HOME, "autos.json") } as unknown as Parameters<typeof app.appRoutes>[2];
  const boot = () => self.startSelfUsage({ file: FILE, transcript: (id) => app.findTranscript(ctx, id)?.path ?? null, chat: runner.get, planUsage: runner.peekPlanUsage, tell: (id, t) => app.tellChat(ctx, id, t) });
  boot();

  type Conv = import("./app-runner").Conversation;
  const text = (r: { content: { text: string }[] }) => r.content[0].text;
  const until = async (check: () => boolean, ms = 15_000) => { for (const end = Date.now() + ms; !check() && Date.now() < end;) await Bun.sleep(25); expect(check()).toBe(true); };
  const idle = (c: Conv) => until(() => !c.midTurn);
  const open = async (first: string, model = "opus") => { const c = runner.getOrCreate(null, { cwd: HOME, model }); void c.run(first, undefined, true); await until(() => c.midTurn); return c; };
  const saved = () => (JSON.parse(readFileSync(FILE, "utf8")) as { triggers: { id: string }[] }).triggers.length;

  test("a Claude chat reads its time, tokens, share and the plan's total; a reply counts once", async () => {
    const c = await open("<<spend 1000000>> <<agent 500000>>"); await idle(c);
    const said = text(await self.myUsage(c));
    expect(said).toContain("Chat started"); expect(said).toContain("This turn started");
    expect(said).toContain("chat 1.50M (0 new input, 1.50M output) + 2000 cached re-reads");
    // 1.5M output tokens at $20 a million over $40 a point; the range is the margin
    expect(said).toContain("week: 26% used by all chats, this chat about 0.75% (0.50 to 1.1), this turn about 0.75%");
    expect(said).toContain("5 hours: no limit reported");
    expect(said).toContain("Triggers: none.");
    expect(text(await self.setTrigger(c, { when: "five_hour", value: 5 }))).toBe("Claude reports no 5 hours limit on plan Shared");
  }, 30_000);

  test("a trigger reaches a running Claude turn, once, and an idle chat as a turn of its own", async () => {
    const c = await open("<<spend 100000>> <<steps 12>>");
    expect(text(await self.setTrigger(c, { when: "tokens", value: 300_000, note: "wrap up" }))).toMatch(/^t\d+ set: 300k tokens since this turn started\. Now /);
    expect(text(await self.setTrigger(c, { when: "week", value: 1.5, since: "chat" }))).toContain("set: 1.5% of the Claude week limit used by this chat since the chat started");
    let early = false;
    for (let i = 0; i < 60 && !early; i++) { await self.checkTriggers(Date.now(), true); early = saved() === 1 || !!JSON.parse(readFileSync(FILE, "utf8")).triggers.find((t: { due?: string }) => t.due); await Bun.sleep(50); }
    expect(early).toBe(true);
    expect(c.midTurn).toBe(true); // reached before the turn was over
    await until(() => got.some((m) => m.startsWith("Trigger t") && m.includes("300k tokens") && m.includes("Your note: wrap up")));
    await until(() => saved() === 1); // the other one waits
    await idle(c);
    const before = got.length;
    c.send("<<spend 2000000>>", undefined, true); await until(() => got.length > before); await idle(c);
    await self.checkTriggers(Date.now(), true);
    await until(() => got.some((m) => m.includes("1.5% of the Claude week limit"))); await until(() => saved() === 0);
    expect(got.filter((m) => m.includes("300k tokens")).length).toBe(1);
  }, 40_000);

  test("time triggers outlast a restart and wake a chat that has no process", async () => {
    const c = await open("hello"); await idle(c);
    expect(text(await self.setTrigger(c, { when: "minutes", value: 45, since: "now" }))).toMatch(/^t\d+ set for .* America\/New_York, in 45 min\.$/);
    expect(text(await self.setTrigger(c, { when: "clock", value: "nonsense" }))).toContain("Not a time ahead");
    expect(text(await self.setTrigger(c, { when: "minutes", value: 0.0001, since: "chat" }))).toContain("Already passed");
    runner.discard(c.id);
    self.stopSelfUsage(); boot(); // the server restarted
    expect(self.armedNote(c.id)).toContain("Still armed, do not set again: t");
    await self.checkTriggers(Date.now() + 44 * 60_000);
    expect(saved()).toBe(1);
    await self.checkTriggers(Date.now() + 46 * 60_000);
    await until(() => got.some((m) => m.includes("45 min since it was set"))); await until(() => saved() === 0);
  }, 30_000);

  test("a trigger can be cancelled, and only by its own chat", async () => {
    const a = await open("a"), b = await open("b"); await idle(a); await idle(b);
    const id = text(await self.setTrigger(a, { when: "tokens", value: 10 })).split(" ")[0];
    expect(self.cancelTrigger(b, id).isError).toBe(true);
    expect(text(await self.myUsage(b))).toContain("Triggers: none.");
    expect(text(await self.myUsage(a))).toContain(`Triggers: ${id}: 10 tokens since this turn started.`);
    expect(text(self.cancelTrigger(a, id))).toBe(`${id} cancelled.`);
    expect(saved()).toBe(0);
  }, 30_000);

  test("a chat another chat started counts for the one that started it", async () => {
    const a = await open("parent"); await idle(a);
    const made = { id: /\(([0-9a-f-]{36})\)/.exec(text(await chats.spawnChatTool(a, { model: "opus", prompt: "<<spend 400000>>" })))![1] };
    await until(() => !!runner.get(made.id)); await idle(runner.get(made.id)!); await until(() => existsSync(join(PROJECTS, "p", `${made.id}.jsonl`)));
    const said = text(await self.myUsage(a));
    expect(said).toContain("chat 400k"); expect(said).toContain("Of that, 1 chat(s) started from here: 400k");
    expect(text(await self.myUsage(runner.get(made.id)!))).not.toContain("started from here");
  }, 30_000);

  test("no reading of the shared limits: tokens and time still work, a share is refused", async () => {
    rate({ computedAt: new Date(Date.now() - 3600_000).toISOString() });
    const c = await open("<<spend 5000>>"); await idle(c);
    expect(text(await self.myUsage(c))).toContain("Claude (plan Shared): limits not available.");
    expect((await self.setTrigger(c, { when: "week", value: 5 })).isError).toBe(true);
    rate();
  }, 30_000);

  if (!GUEST) test("Gemini: a trigger on its own tokens reaches the running turn; the plan's total can be watched from Claude", async () => {
    const c = await open("<<slow 9000>>", "gemini-4-carbon-high");
    await until(() => c.liveUsage.length > 0);
    const seen: string[] = [];
    c.onEvent((e) => { if (e.t === "text_delta") seen.push(e.text); });
    expect(text(await self.setTrigger(c, { when: "week", value: 0.8, since: "turn", note: "stop here" }))).toContain("0.8% of the Gemini week limit used by this chat");
    for (let i = 0; i < 100 && !seen.join("").includes("got: Trigger"); i++) { await self.checkTriggers(Date.now(), true); await Bun.sleep(100); }
    expect(seen.join("")).toContain("got: Trigger"); expect(seen.join("")).not.toContain("WRONG CONVERSATION");
    expect(c.midTurn).toBe(true);
    await until(() => !c.midTurn, 45_000); await until(() => saved() === 0); // each step of the slow turn starts a hook process
    const said = text(await self.myUsage(c));
    expect(said).toContain("Gemini (plan Shared)"); expect(said).toMatch(/week: 25% used by all chats, this chat /); expect(said).toMatch(/5 hours: 50% used by all chats, this chat /);
    expect(c.liveUsage).toEqual([]);
    const claude = await open("x"); await idle(claude);
    expect(text(await self.setTrigger(claude, { when: "plan_five_hour", provider: "gemini", value: 95 }))).toContain("Gemini 5 hours limit at 95% in total. Now 50%.");
    expect(text(await self.setTrigger(claude, { when: "plan_five_hour", provider: "gemini", value: 40 }))).toBe("Already reached: 50%");
  }, 60_000);
  else test("Gemini in a guest: the box's login is not theirs, a chat on their own plan has totals but no share", async () => {
    writeFileSync(join(HOME, "plans.json"), JSON.stringify({ plans: [{ id: "abcd1234", name: "Mine", provider: "gemini" }] }));
    const dir = join(HOME, "plans", "abcd1234", ".gemini", "antigravity-cli"); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "antigravity-oauth-token-unified"), "guest@example.test\n"); writeFileSync(join(dir, "antigravity-oauth-token-unified-session"), "");
    const c = await open("<<slow 500>>", "gemini-4-carbon-high"); await idle(c);
    const said = text(await self.myUsage(c));
    expect(said).toContain("Gemini (plan Mine)"); expect(said).toContain("week: 25% used by all chats, this chat's share not measured on this plan");
    expect(text(await self.setTrigger(c, { when: "week", value: 5 }))).toContain("Use plan_week, the plan's total (now 25%)");
    expect(text(await self.setTrigger(c, { when: "plan_week", value: 30 }))).toContain("Now 25%.");
  }, 60_000);
}
