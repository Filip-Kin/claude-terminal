// Claude's effort pick: what reaches the Agent SDK. A child process with a temporary HOME and a
// stubbed query() that records its options and the live settings calls.
import { test, expect, mock } from "bun:test";
import { readFileSync, writeFileSync, mkdirSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";

if (!process.env.CT_EFFORT_CHILD) {
  test("effort routes (child process with its own HOME)", async () => {
    const tmp = tmpTracker();
    const home = tmp.dir("ct-effort-home-");
    const p = Bun.spawn([process.execPath, "test", "./effort.test.ts"], {
      cwd: import.meta.dir, stdout: "pipe", stderr: "pipe",
      env: { ...(process.env as Record<string, string>), HOME: home, CT_HOST_PLAN_DIR: join(home, "mirror"), CT_EFFORT_CHILD: "1", CT_RATION_DIR: home },
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) console.log(out, err);
    expect(code).toBe(0);
    expect(err).toContain("0 fail");
    tmp.clean();
  }, 60_000);
} else {
  const HOME = process.env.HOME!;

  test("auto sends no effort, a level reaches the query and the running process, the pick is kept", async () => {
    type Options = Record<string, unknown> & { cwd?: string; sessionId?: string; resume?: string };
    const runs: Options[] = [];
    const applied: unknown[] = [];
    let gate: Promise<void> | null = null; // holds the running turn open
    const sdk = await import("@anthropic-ai/claude-agent-sdk");
    mock.module("@anthropic-ai/claude-agent-sdk", () => ({
      ...sdk,
      query: ({ prompt, options }: { prompt: AsyncIterable<unknown>; options: Options }) => {
        const control = { close: () => {}, interrupt: async () => {}, setModel: async () => {}, applyFlagSettings: async (s: unknown) => { applied.push(s); } };
        if (!options.cwd) return { ...control, supportedModels: async () => [
          { value: "opus", resolvedModel: "claude-opus-5-6", displayName: "Opus", description: "", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
          { value: "tiny", resolvedModel: "claude-tiny-1", displayName: "Tiny", description: "" },
        ] };
        runs.push(options);
        const sid = options.resume ?? options.sessionId;
        async function* run() {
          yield { type: "system", subtype: "init", session_id: sid, cwd: HOME, model: "claude-opus-5-6", tools: [], mcp_servers: [] };
          for await (const _ of prompt) {
            if (gate) await gate;
            yield { type: "result", subtype: "success", session_id: sid, duration_ms: 1, total_cost_usd: 0, usage: {}, modelUsage: {} };
          }
        }
        return Object.assign(run(), control);
      },
    }));

    // a pick stored before this process started (a server restart)
    const kept = "aaaaaaaa-0000-4000-8000-000000000001";
    mkdirSync(join(HOME, ".claude", "projects"), { recursive: true });
    const file = join(HOME, ".claude", "claude-app-efforts.json");
    writeFileSync(file, JSON.stringify({ [kept]: "xhigh" }));

    const { appRoutes } = await import("./app-server");
    const runner = await import("./app-runner");
    const ctx = { allowed: () => true, cors: () => ({}), dataDir: join(HOME, ".claude", "projects"), claudeDir: join(HOME, ".claude"), defaultCwd: HOME, historyHide: [], hideProjectDirs: [], downloadRoots: [], models: [], moreModels: [{ id: "claude-opus-5-6", label: "Opus 5.6" }, { id: "claude-old-1", label: "Old" }], mcpFile: join(HOME, ".claude", "claude-app-mcp.json"), titlesFile: join(HOME, "titles.json"), autoTitlesFile: join(HOME, "auto.json"), favoritesFile: join(HOME, "favs.json") } as unknown as Parameters<typeof appRoutes>[2];
    type Body = Record<string, unknown> & { id?: string; effort?: string; models?: unknown[]; moreModels?: unknown[] };
    const call = async (method: string, path: string, body?: unknown) => {
      const res = (await appRoutes(new Request("http://x" + path, { method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) }), path.split("?")[0], ctx))!;
      return { status: res.status, body: (await res.json()) as Body };
    };
    const until = async (check: () => boolean) => { for (let i = 0; !check() && i < 200; i++) await Bun.sleep(10); expect(check()).toBe(true); };
    const idle = (id: string) => until(() => !!runner.get(id) && !runner.get(id)!.busy);
    let n = 0;
    const start = async (b: Record<string, unknown>) => {
      const before = runs.length;
      const id = (await call("POST", "/app/api/start", { text: "hi", cid: `c${++n}`, human: true, ...b })).body.id!;
      await until(() => runs.length > before);
      await idle(id);
      return { id, options: runs.at(-1)! };
    };
    const stored = async () => { await Bun.sleep(30); return JSON.parse(readFileSync(file, "utf8")) as Record<string, string>; };

    // resumed before the model probe has answered: the stored pick still goes through
    expect((await start({ resume: kept, model: "opus" })).options.effort).toBe("xhigh");

    const list = (await call("GET", "/app/api/models")).body;
    expect(list.models![0]).toMatchObject({ id: "opus", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] });
    expect(list.models![1]).not.toHaveProperty("supportedEffortLevels");
    expect(list.moreModels![0]).toMatchObject({ id: "claude-opus-5-6", supportsEffort: true });
    expect(list.moreModels![1]).toEqual({ id: "claude-old-1", label: "Old" });

    // auto, named or not: the options have no effort key at all
    for (const extra of [{}, { effort: "auto" }]) expect((await start({ model: "opus", ...extra })).options).not.toHaveProperty("effort");

    const low = await start({ model: "opus[1m]", effort: "low" });
    expect(low.options.effort).toBe("low");
    expect((await stored())[low.id]).toBe("low");

    // a change on a running chat goes to the live process, not a new one
    const count = runs.length;
    expect((await call("POST", "/app/api/model", { id: low.id, effort: "max" })).status).toBe(200);
    await call("POST", "/app/api/model", { id: low.id, effort: "auto" });
    expect(applied).toEqual([{ effortLevel: "max" }, { effortLevel: null }]);
    expect(runs.length).toBe(count);
    expect((await stored())[low.id]).toBeUndefined();
    expect((await call("GET", `/app/api/conversation/${low.id}`)).body.effort).toBe("auto");
    expect((await call("POST", "/app/api/model", { id: low.id, effort: "ultra" })).status).toBe(400);

    // picked while a turn runs: applied when it ends, and the message sent meanwhile is held for it
    applied.length = 0;
    let release = () => {};
    gate = new Promise<void>((r) => (release = r));
    await call("POST", "/app/api/send", { id: low.id, text: "long", cid: "m1", human: true });
    await call("POST", "/app/api/model", { id: low.id, effort: "high" });
    await call("POST", "/app/api/send", { id: low.id, text: "next", cid: "m2", human: true });
    expect(applied).toEqual([]);
    expect(runner.get(low.id)!.heldMessages()).toEqual([{ text: "next", cid: "m2" }]);
    gate = null; release();
    await until(() => applied.length === 1 && !runner.get(low.id)!.heldMessages().length);
    expect(applied).toEqual([{ effortLevel: "high" }]);
    await idle(low.id);

    // a reaped chat resumed with no pick named (restart wake) gets the stored one
    runner.discard(low.id);
    expect((await start({ resume: low.id, model: "opus" })).options.effort).toBe("high");

    // a model that takes no effort is given none; the pick stays for the next model that does
    applied.length = 0;
    await call("POST", "/app/api/model", { id: low.id, model: "tiny" });
    expect(applied).toEqual([{ effortLevel: null }]);
    await call("POST", "/app/api/model", { id: low.id, model: "opus" });
    expect(applied.at(-1)).toEqual({ effortLevel: "high" });
    expect((await start({ model: "tiny", effort: "high" })).options).not.toHaveProperty("effort");

    // picked for a chat with no live process: stored, and used when it resumes
    runner.discard(low.id);
    expect((await call("POST", "/app/api/model", { id: low.id, effort: "medium" })).status).toBe(200);
    expect((await start({ resume: low.id, model: "opus" })).options.effort).toBe("medium");
    for (const id of [kept, low.id]) runner.discard(id);
  }, 40_000);
}
