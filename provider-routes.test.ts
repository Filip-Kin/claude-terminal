// The app's routes with a provider plan (Gemini, fake agy). The server reads plans under os.homedir(),
// which a process fixes at start, so the tests run in a child process with a temporary HOME.
import { test, expect, mock } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";

if (!process.env.CT_ROUTE_CHILD) {
  test("provider plan routes (child process with its own HOME)", async () => {
    const tmp = tmpTracker();
    const home = tmp.dir("ct-provroute-home-");
    const p = Bun.spawn([process.execPath, "test", "./provider-routes.test.ts"], {
      cwd: import.meta.dir, stdout: "pipe", stderr: "pipe",
      env: { ...(process.env as Record<string, string>), HOME: home, CT_HOST_PLAN_DIR: join(home, "mirror"), CT_ROUTE_CHILD: "1", CT_RATION_DIR: home, FAKE_TRACE: join(home, "trace.jsonl") },
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) console.log(out, err);
    expect(code).toBe(0);
    expect(err).toContain("0 fail");
    tmp.clean();
  }, 60_000);
} else {
  const HOME = process.env.HOME!;
  const TRACE = process.env.FAKE_TRACE!;
  const trace = () => (existsSync(TRACE) ? readFileSync(TRACE, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const signIn = (dir: string, email: string) => { mkdirSync(join(dir, ".gemini", "antigravity-cli"), { recursive: true }); const t = join(dir, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified"); writeFileSync(t, email + "\n"); writeFileSync(`${t}-session`, ""); };

  test("Claude records without provider behave as before; a Gemini plan is connected, chosen, used and attributed", async () => {
    // a Claude plan as stored before providers existed
    writeFileSync(join(HOME, "plans.json"), JSON.stringify({ plans: [{ id: "aaaaaaaa", name: "Plan" }] }));
    mkdirSync(join(HOME, "plan-tokens"));
    writeFileSync(join(HOME, "plan-tokens", "aaaaaaaa"), "sk-ant-oat01-old\n");
    signIn(HOME, "owner@example.test");

    const ration = await import("./ration");
    const spent = { active: true, spent: true, used: 1, allowance: 1, remaining: 0 };
    mock.module("./ration", () => ({ ...ration, readRation: () => ({ computedAt: new Date().toISOString(), tracks: { weekly: spent, fable: spent } }) }));

    const plan = await import("./plan");
    plan.setHostUser("tester");
    mkdirSync(join(HOME, "mirror", "tester"), { recursive: true });
    const { loadPlugins } = await import("./plugins");
    // a plug-in whose failClosed gate throws while the flag file exists
    const gate = join(HOME, "gate-plugin", "gate"), flag = join(HOME, "gate-broken"), seen = join(HOME, "hook-seen");
    mkdirSync(gate, { recursive: true });
    writeFileSync(join(gate, "plugin.json"), JSON.stringify({ api: 1, id: "gate", name: "Gate", version: "1.0.0", server: "server.ts" }));
    writeFileSync(join(gate, "server.ts"), `import { appendFileSync, existsSync } from "fs";
export default function (ctx) {
  ctx.hooks.preToolUse("Bash", () => { if (existsSync(${JSON.stringify(flag)})) throw new Error("gate down"); }, { failClosed: true });
  ctx.hooks.postToolUse("Bash", (ev) => { appendFileSync(${JSON.stringify(seen)}, String(ev.result)); });
}
`);
    await loadPlugins({ providerApprovals: "ask", pluginDirs: [join(HOME, "gate-plugin")], plugins: { gemini: { bin: join(import.meta.dir, "plugins", "gemini", "fake-agent.ts") } } }, import.meta.dir, join(HOME, "state"));
    const { appRoutes } = await import("./app-server");
    const runner = await import("./app-runner");
    const ctx = { allowed: () => true, cors: () => ({}), dataDir: join(HOME, ".claude", "projects"), claudeDir: join(HOME, ".claude"), defaultCwd: HOME, historyHide: [], hideProjectDirs: [], downloadRoots: [], models: [], moreModels: [], mcpFile: join(HOME, ".claude", "claude-app-mcp.json") } as unknown as Parameters<typeof appRoutes>[2];
    mkdirSync(join(HOME, ".claude", "projects"), { recursive: true });
    const call = async (method: string, path: string, body?: unknown) => {
      const res = (await appRoutes(new Request("http://x" + path, { method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) }), path.split("?")[0], ctx))!;
      return { status: res.status, body: (await res.json()) as any };
    };
    const mirror = () => JSON.parse(readFileSync(join(HOME, "mirror", "tester", "plan.json"), "utf8"));

    let info = (await call("GET", "/app/api/plan")).body;
    expect(info.plans).toEqual([{ id: "shared", label: "Shared" }, { id: "aaaaaaaa", label: "Plan", login: false }]);
    expect(info.providers).toEqual([{ id: "gemini", label: "Gemini", signin: true, plans: [{ id: "shared", label: "Shared" }], plan: "shared" }]);

    // connect: same link-then-code steps; the default name is per provider
    expect((await call("POST", "/app/api/plan/signin", { provider: "gemini" })).body.url).toStartWith("https://accounts.google.com/");
    const added = (await call("POST", "/app/api/plan/signin/code", { code: "good-second" })).body;
    const id = added.added as string;
    expect(added.plans).toEqual(info.plans); // Claude's list is untouched
    expect(added.providers[0].plans[1]).toEqual({ id, label: "Plan", login: true });
    expect(plan.readPlans(HOME)).toEqual([{ id: "aaaaaaaa", name: "Plan" }, { id, name: "Plan", account: "second@example.test", provider: "gemini" }]);
    expect(plan.usablePlan(id)).toBe("shared"); // not a Claude plan
    expect(plan.chatPlanEnv(id).CT_PLAN).toBe("shared");
    expect((await call("POST", "/app/api/plan", { plan: id })).status).toBe(400); // not selectable as Claude's

    // selection: its own, with no Claude period
    info = (await call("POST", "/app/api/plan", { plan: id, provider: "gemini" })).body;
    expect([info.plan, info.providers[0].plan]).toEqual(["shared", id]);
    expect(mirror().periods).toEqual([]);

    // a chat gets its plan's env and records its plan like a Claude chat
    const conv = runner.getOrCreate(null, { cwd: HOME, model: "gemini-fake-pro" });
    expect(conv.planChoice).toBe(id);
    const done = new Promise<void>((r) => conv.onEvent((e) => { if (e.t === "result") r(); }));
    void conv.run("hello", undefined, true);
    await done;
    const agent = trace().filter((x) => x.argv).at(-1);
    expect(agent).toMatchObject({ account: "second@example.test", env: { keyringOff: "unix:path=/nonexistent", providerPlan: id } });
    expect(agent.argv[2]).toBe(join(HOME, "state", "gemini", "chats", conv.id, ".gemini")); // the chat's dir, its token linked to the plan's
    expect(mirror().sessions[conv.id].map((x: { plan: string }) => x.plan)).toEqual([id]);

    // a dead login on a connected plan asks for a sign-in of that plan
    const reauth = new Promise<any>((r) => { const off = conv.onEvent((e) => { if (e.t === "plan_reauth") { off(); r(e); } }); });
    conv.send("authfail", "c0", true);
    expect(await reauth).toMatchObject({ plan: id, name: "Plan", provider: "gemini" });

    // the spent Claude ration stops a Claude chat on the shared plan, not this one, shared or not
    expect((await call("POST", "/app/api/send", { id: conv.id, text: "again", cid: "c1" })).status).toBe(200);
    await call("POST", "/app/api/plan", { plan: "shared", provider: "gemini", id: conv.id });
    expect((await call("POST", "/app/api/send", { id: conv.id, text: "shared now", cid: "c2" })).status).toBe(200);
    runner.getOrCreate("11111111-1111-1111-1111-111111111111", { cwd: HOME, plan: "shared" });
    expect((await call("POST", "/app/api/send", { id: "11111111-1111-1111-1111-111111111111", text: "hi", cid: "c3" })).status).toBe(429);

    // permissions: a shell call waits for its card, a search does not, a broken failClosed hook blocks
    const cwd = join(HOME, "work"), ran = join(cwd, "ran.txt");
    mkdirSync(cwd);
    const work = runner.getOrCreate("33333333-3333-3333-3333-333333333333", { cwd, model: "gemini-fake-pro" });
    const events: any[] = [];
    work.onEvent((e) => events.push(e));
    const waitFor = async (check: () => boolean) => { for (let i = 0; !check() && i < 200; i++) await Bun.sleep(25); expect(check()).toBe(true); };
    const results = () => events.filter((e) => e.t === "result").length;
    const card = async (cid: string) => {
      const before = events.filter((e) => e.t === "ask").length;
      work.send("shell", cid, true);
      await waitFor(() => events.filter((e) => e.t === "ask").length > before);
      return events.filter((e) => e.t === "ask").at(-1);
    };
    void work.run("search", undefined, true);
    await waitFor(() => results() === 1);
    expect(events.filter((e) => e.t === "ask")).toEqual([]);
    let ask = await card("s1");
    expect(ask).toMatchObject({ question: "Bash", code: "touch ran.txt", approval: true, options: [{ label: "Allow" }, { label: "Deny" }] });
    await Bun.sleep(150);
    expect(existsSync(ran)).toBe(false); // nothing runs while the card is open
    expect(work.listPendingAsks().map((a) => a.askId)).toEqual([ask.askId]); // a reconnect shows it again
    await call("POST", "/app/api/ask-answer", { id: work.id, askId: ask.askId, answer: "Deny" });
    await waitFor(() => results() === 2);
    expect(existsSync(ran)).toBe(false);
    ask = await card("s2");
    await call("POST", "/app/api/interrupt", { id: work.id });
    await waitFor(() => results() === 3);
    expect(existsSync(ran)).toBe(false);
    expect(work.listPendingAsks()).toEqual([]);
    ask = await card("s3");
    await call("POST", "/app/api/ask-answer", { id: work.id, askId: ask.askId, answer: "Allow" });
    await waitFor(() => results() === 4);
    expect(existsSync(ran)).toBe(true);
    expect(readFileSync(seen, "utf8")).toBe("ran"); // postToolUse ran
    rmSync(ran);
    writeFileSync(flag, "");
    const asks = events.filter((e) => e.t === "ask").length;
    work.send("shell", "s4", true);
    await waitFor(() => results() === 5);
    expect([existsSync(ran), events.filter((e) => e.t === "ask").length]).toEqual([false, asks]); // refused before any card
    runner.discard(work.id);

    // the provider's own ration: refused on its shared plan with the Claude ration's line, not on an own plan
    const { sampleProviderRation } = await import("./provider-ration");
    await sampleProviderRation();
    const rationFile = join(HOME, "provider-gemini.json");
    const state = JSON.parse(readFileSync(rationFile, "utf8"));
    expect(Object.keys(state.groups).sort()).toEqual([""]); // one group: the Gemini one
    state.groups[""] = { utilization: 99, resetsAt: new Date(Date.now() + 4 * 86_400_000).toISOString() };
    writeFileSync(rationFile, JSON.stringify(state));
    expect(await call("POST", "/app/api/send", { id: conv.id, text: "over", cid: "r1" })).toMatchObject({ status: 429, body: { error: expect.stringContaining("Ration spent") } });
    // a new chat's first message is refused the same way (a provider CLI has no prompt hook)
    expect(await call("POST", "/app/api/start", { model: "gemini-fake-pro", plan: "shared", text: "over", cid: "r0" })).toMatchObject({ status: 429, body: { error: expect.stringContaining("Ration spent") } });
    // the owner's bypass lets the refused send and start through, under the same ids, until it ends
    expect((await call("POST", "/app/api/send", { id: conv.id, text: "over", cid: "r1" })).body).toMatchObject({ code: "ration", provider: "gemini", model: "gemini-fake-pro", bypass: true });
    const bypass = (await call("POST", "/app/api/ration/bypass", { provider: "gemini", model: "gemini-fake-pro" })).body;
    expect(Date.parse(bypass.until)).toBeGreaterThan(Date.now());
    expect((await call("GET", "/app/api/plan/usage?plan=shared&provider=gemini&model=gemini-fake-pro")).body.bypassedUntil).toBe(bypass.until);
    expect((await call("POST", "/app/api/send", { id: conv.id, text: "over", cid: "r1" })).status).toBe(200);
    const first = await call("POST", "/app/api/start", { model: "gemini-fake-pro", plan: "shared", text: "over", cid: "r0" });
    expect(first.status).toBe(200);
    runner.discard(first.body.id);
    writeFileSync(join(HOME, "provider-gemini-bypass.json"), JSON.stringify({ until: new Date(Date.now() - 1000).toISOString() }));
    expect((await call("POST", "/app/api/send", { id: conv.id, text: "over again", cid: "r3" })).status).toBe(429);
    await call("POST", "/app/api/plan", { plan: id, provider: "gemini", id: conv.id });
    expect((await call("POST", "/app/api/send", { id: conv.id, text: "own plan", cid: "r2" })).status).toBe(200);
    rmSync(rationFile);

    // another provider's model, and edit and delete for an engine that cannot cut its history, are refused with one line
    const engine = (await import("./plugins")).providerById("gemini")!.spec;
    engine.rewind = false;
    expect(await call("POST", "/app/api/model", { id: conv.id, model: "claude-opus-5-5" })).toEqual({ status: 409, body: { error: "Model from another provider: new chat needed", code: "provider" } });
    expect((await call("POST", "/app/api/model", { id: "22222222-2222-2222-2222-222222222222", model: "gemini-fake-pro" })).body.code).toBe("provider");
    expect(await call("POST", "/app/api/edit", { id: conv.id, uuid: "u", text: "x" })).toEqual({ status: 400, body: { error: "Edit not supported for this model" } });
    expect(await call("POST", "/app/api/delete-from", { id: conv.id, uuid: "u" })).toEqual({ status: 400, body: { error: "Delete not supported for this model" } });
    engine.rewind = true;

    // limits of the plan, by model group
    const usage = () => call("GET", `/app/api/plan/usage?plan=${id}&provider=gemini&model=gemini-fake-pro`);
    let u = (await usage()).body;
    for (let i = 0; u.pending && i < 100; i++) { await Bun.sleep(50); u = (await usage()).body; }
    expect(u).toMatchObject({ plan: id, name: "Plan", fiveHour: { utilization: 50 }, sevenDay: { utilization: 25 } });

    // models carry their provider; disconnect removes the login and leaves Claude's record
    expect((await call("GET", "/app/api/models")).body.models.find((m: any) => m.id === "gemini-fake-pro")).toMatchObject({ provider: "gemini", providerLabel: "Gemini" });
    await call("DELETE", `/app/api/plan/${id}`);
    expect(existsSync(join(HOME, "plans", id))).toBe(false);
    expect(existsSync(join(HOME, ".gemini", "antigravity-cli", "conversations"))).toBe(true); // the shared store stays
    expect(plan.readPlans(HOME)).toEqual([{ id: "aaaaaaaa", name: "Plan" }]);
    expect(plan.readPlan(HOME, "gemini")).toBe("shared");
    runner.discard(conv.id);
    runner.discard("11111111-1111-1111-1111-111111111111");
  }, 40_000);
  // Without providerApprovals (the default) there is no card at all; the plug-ins' hooks still decide.
  test("cards off: a command, a risky read and folder hooks run unasked; a broken failClosed hook still blocks", async () => {
    const { loadPlugins } = await import("./plugins");
    await loadPlugins({ pluginDirs: [join(HOME, "gate-plugin")], plugins: { gemini: { bin: join(import.meta.dir, "plugins", "gemini", "fake-agent.ts") } } }, import.meta.dir, join(HOME, "state"));
    const runner = await import("./app-runner");
    const cwd = join(HOME, "open"), ran = join(cwd, "ran.txt"), flag = join(HOME, "gate-broken");
    mkdirSync(join(cwd, ".agents"), { recursive: true });
    writeFileSync(join(cwd, ".agents", "hooks.json"), JSON.stringify({ h: { PreInvocation: [{ type: "command", command: "true" }] } }));
    rmSync(flag, { force: true });
    const conv = runner.getOrCreate("44444444-4444-4444-4444-444444444444", { cwd, model: "gemini-fake-pro" });
    const events: any[] = [];
    conv.onEvent((e) => events.push(e));
    const results = () => events.filter((e) => e.t === "result").length;
    const waitFor = async (n: number) => { for (let i = 0; results() < n && i < 200; i++) await Bun.sleep(25); expect(results()).toBe(n); };
    void conv.run("shell", undefined, true);
    await waitFor(1);
    expect([existsSync(ran), events.filter((e) => e.t === "ask")]).toEqual([true, []]);
    expect(await conv.approveTool({ id: "r", name: "Read", kind: "read", input: { file_path: "/etc/hostname" } }, {})).toEqual({ allow: true });
    rmSync(ran);
    writeFileSync(flag, "");
    conv.send("shell", "off2", true);
    await waitFor(2);
    expect([existsSync(ran), events.filter((e) => e.t === "ask")]).toEqual([false, []]);
    rmSync(flag);
    runner.discard(conv.id);
  }, 30_000);

}
