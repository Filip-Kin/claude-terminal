// A guest container (GUEST_USER set) has no shared provider plan: only the guest's own, even when a
// default login exists on disk. In a child process: plans are read under os.homedir(), fixed at start.
import { test, expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";

if (!process.env.CT_GUEST_CHILD) {
  test("guest plans (child process with its own HOME)", async () => {
    const tmp = tmpTracker();
    const home = tmp.dir("ct-guest-home-");
    const p = Bun.spawn([process.execPath, "test", "./provider-guest.test.ts"], {
      cwd: import.meta.dir, stdout: "pipe", stderr: "pipe",
      env: { ...(process.env as Record<string, string>), HOME: home, GUEST_USER: "tguest", CT_GUEST_CHILD: "1", CT_RATION_DIR: home, CT_HOST_PLAN_DIR: join(home, "mirror"), FAKE_TRACE: join(home, "trace.jsonl") },
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) console.log(out, err);
    expect(code).toBe(0);
    expect(err).toContain("0 fail");
    tmp.clean();
  }, 60_000);
} else {
  const HOME = process.env.HOME!, TRACE = process.env.FAKE_TRACE!;
  test("the box's login is no plan here: rows without it, a line that leads to connecting, then the guest's own plan", async () => {
    const signIn = (dir: string, email: string) => { mkdirSync(join(dir, ".gemini", "antigravity-cli"), { recursive: true }); const t = join(dir, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified"); writeFileSync(t, email + "\n"); writeFileSync(`${t}-session`, ""); };
    signIn(HOME, "owner@example.test"); // a default login in the container still is not a shared plan
    const { loadPlugins, providerById, sharedPlan } = await import("./plugins");
    await loadPlugins({ plugins: { gemini: { bin: join(import.meta.dir, "plugins", "gemini", "fake-agent.ts") } } }, import.meta.dir, join(HOME, "state"));
    const { appRoutes } = await import("./app-server");
    const runner = await import("./app-runner");
    const ctx = { allowed: () => true, cors: () => ({}), dataDir: join(HOME, ".claude", "projects"), claudeDir: join(HOME, ".claude"), defaultCwd: HOME, historyHide: [], hideProjectDirs: [], downloadRoots: [], models: [], moreModels: [], mcpFile: join(HOME, ".claude", "claude-app-mcp.json") } as unknown as Parameters<typeof appRoutes>[2];
    mkdirSync(join(HOME, ".claude", "projects"), { recursive: true });
    const call = async (method: string, path: string, body?: unknown) => {
      const res = (await appRoutes(new Request("http://x" + path, { method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) }), path.split("?")[0], ctx))!;
      return { status: res.status, body: (await res.json()) as any };
    };
    expect(sharedPlan(providerById("gemini")!)).toBe(false);
    // no ration bypass in a guest container, even with a bypass file in reach
    writeFileSync(join(HOME, "provider-gemini-bypass.json"), JSON.stringify({ until: new Date(Date.now() + 3_600_000).toISOString() }));
    expect(await call("POST", "/app/api/ration/bypass", { provider: "gemini" })).toEqual({ status: 403, body: { error: "Bypass: owner only" } });
    expect((await import("./provider-ration")).bypassUntil("gemini")).toBeNull();
    const gemini = async () => (await call("GET", "/app/api/plan")).body.providers.find((p: any) => p.id === "gemini");
    expect(await gemini()).toMatchObject({ plans: [] });
    expect((await gemini()).error).toBeUndefined();
    const rows = (await call("GET", "/app/api/models")).body.models.filter((m: any) => m.provider === "gemini");
    expect(rows.map((m: any) => m.label)).toEqual(["Gemini Neon", "Gemini Carbon", "Gemini Helium", "Gemini Hydrogen"]);
    const refused = { error: "Connect a Gemini plan in Settings", code: "plan", provider: "gemini" };
    expect(await call("POST", "/app/api/start", { model: "gemini-4-neon-medium", text: "hi", cid: "g1", human: true })).toEqual({ status: 409, body: refused });
    // other ways in (restart-wake, a resume) start nothing either
    const conv = runner.getOrCreate(null, { cwd: HOME, model: "gemini-4-neon-medium" });
    const events: any[] = [];
    conv.onEvent((e) => events.push(e));
    await conv.run("hi", undefined, true);
    expect(events.filter((e) => e.t === "error").map((e) => e.message)).toEqual(["Connect a Gemini plan in Settings"]);
    expect(existsSync(TRACE) ? readFileSync(TRACE, "utf8") : "").not.toContain('"session/prompt"');

    // the guest connects their own
    await call("POST", "/app/api/plan/signin", { provider: "gemini" });
    const id = (await call("POST", "/app/api/plan/signin/code", { code: "good-second" })).body.added as string;
    expect((await gemini()).plans).toEqual([{ id, label: "Plan", login: true }]);
    expect((await gemini()).plan).toBe(id);
    const started = (await call("POST", "/app/api/start", { model: "gemini-fake-pro", text: "hello", cid: "g2", human: true }));
    expect(started.status).toBe(200);
    for (let i = 0; i < 200 && (runner.get(started.body.id)?.busy ?? true); i++) await Bun.sleep(25);
    expect(runner.get(started.body.id)!.planChoice).toBe(id);
  }, 30_000);
}
