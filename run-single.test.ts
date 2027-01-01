// One chat, one process. 2027-01-01 12:13: one broken turn sent a chat 8 identical reports in one tick and
// each started its own CLI on the session. A child process with a temporary HOME and a stubbed query():
// every call of it with a cwd is one process.
import { test, expect, mock, jest } from "bun:test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";

if (!process.env.CT_SINGLE_CHILD) {
  test("one process per chat (child process with its own HOME)", async () => {
    const tmp = tmpTracker();
    const home = tmp.dir("ct-single-home-");
    const p = Bun.spawn([process.execPath, "test", "./run-single.test.ts"], {
      cwd: import.meta.dir, stdout: "pipe", stderr: "pipe",
      env: { ...(process.env as Record<string, string>), HOME: home, CT_HOST_PLAN_DIR: join(home, "mirror"), CT_SINGLE_CHILD: "1", CT_RATION_DIR: home },
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) console.log(out, err);
    expect(code).toBe(0);
    expect(err).toContain("0 fail");
    tmp.clean();
  }, 120_000);
} else {
  const HOME = process.env.HOME!;
  type Tool = { handler: (args: unknown, extra: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> };
  type Server = { instance: { _registeredTools: Record<string, Tool> } };
  type Proc = { sid: string; got: string[]; step: (how: "ok" | "fail" | "crash") => void; die: () => void; askTool?: Tool };
  const procs: Proc[] = [];
  const of = (id: string) => procs.filter((p) => p.sid === id);
  const got = (p: Proc) => p.got.map((t) => t.split("\n")[0]);

  const sdk = { ...(await import("@anthropic-ai/claude-agent-sdk")) };
  mock.module("@anthropic-ai/claude-agent-sdk", () => ({
    ...sdk,
    query: ({ prompt, options }: { prompt: AsyncIterable<{ message: { content: string } }>; options: { cwd?: string; sessionId?: string; resume?: string; mcpServers?: Record<string, Server> } }) => {
      const control = { close: () => {}, interrupt: async () => {}, setModel: async () => {}, applyFlagSettings: async () => {}, supportedModels: async () => [] };
      if (!options.cwd) return control;
      const sid = (options.resume ?? options.sessionId)!;
      const steps: string[] = [];
      let wake: () => void = () => {};
      let dead = false, came: () => void = () => {};
      const askTool = options.mcpServers?.["app-ui"]?.instance?._registeredTools?.ask_user;
      const proc: Proc = { sid, got: [], step: (how) => { steps.push(how); wake(); }, die: () => { dead = true; came(); }, askTool };
      procs.push(proc);
      async function* run() {
        yield { type: "system", subtype: "init", session_id: sid, cwd: HOME, mcp_servers: [] };
        // as the SDK: the input is read on its own, so a dead process leaves a read waiting
        const inbox: { message: { content: string } }[] = [];
        void (async () => { for await (const m of prompt) { inbox.push(m); came(); } })();
        for (;;) {
          while (!inbox.length && !dead) await new Promise<void>((r) => (came = r));
          if (dead) throw new Error("process died");
          const m = inbox.shift()!;
          proc.got.push(m.message.content);
          // "hold" keeps the turn open until the test steps it
          let how = "ok";
          if (/hold/.test(m.message.content)) {
            while (!steps.length) await new Promise<void>((r) => (wake = r));
            how = steps.shift()!;
          }
          if (how === "crash") throw new Error("process died");
          yield { type: "result", subtype: how === "ok" ? "success" : "error_during_execution", session_id: sid, usage: {}, modelUsage: {} };
        }
      }
      return Object.assign(run(), control);
    },
  }));

  mkdirSync(join(HOME, ".claude", "projects", "p"), { recursive: true });
  const app = await import("./app-server");
  const runner = await import("./app-runner");
  const chats = await import("./chats");
  const mcpFile = join(HOME, ".claude", "claude-app-mcp.json");
  const ctx = { allowed: () => true, cors: () => ({}), dataDir: join(HOME, ".claude", "projects"), claudeDir: join(HOME, ".claude"), defaultCwd: HOME, historyHide: [], hideProjectDirs: [], downloadRoots: [], models: [], moreModels: [], mcpFile, titlesFile: join(HOME, "titles.json"), autoTitlesFile: join(HOME, "auto.json"), favoritesFile: join(HOME, "favs.json") } as unknown as Parameters<typeof app.appRoutes>[2];
  await app.appRoutes(new Request("http://x/app/api/chats"), "/app/api/chats", ctx); // registers the chats host

  const until = async (check: () => boolean) => { for (let i = 0; !check() && i < 300; i++) await Bun.sleep(10); expect(check()).toBe(true); };
  const settle = () => Bun.sleep(200);
  // mcpFile: run() reads it, so there is an await between its call and its query, as in the service
  const opened = async () => {
    const c = runner.getOrCreate(null, { cwd: HOME, mcpFile });
    void c.run("first", undefined, false);
    await until(() => of(c.id).length === 1 && of(c.id)[0]!.got.length === 1 && !c.busy);
    // the transcript a real chat has: a closed one is woken from it
    writeFileSync(join(HOME, ".claude", "projects", "p", `${c.id}.jsonl`), JSON.stringify({ type: "user", uuid: "u1", cwd: HOME, message: { role: "user", content: "first" } }) + "\n");
    return c;
  };
  const EIGHT = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `msg ${n}`);
  const send = (c: import("./app-runner").Conversation, text: string) => c.send(text, undefined, false, undefined, true);

  test("a closed chat gets 8 sends in one tick: one process, all 8 in order", async () => {
    const c = await opened();
    c.close();
    for (const m of EIGHT) send(c, m);
    await settle();
    expect(of(c.id).length).toBe(2); // the first one and one more
    expect(got(of(c.id)[1]!)).toEqual(EIGHT);
  });

  test("after a run crashed the next sends start exactly one new run, twice over", async () => {
    const c = await opened();
    c.close();
    for (const round of [1, 2]) {
      send(c, `hold ${round}`);
      await until(() => of(c.id).length === round + 1 && of(c.id)[round]!.got.length === 1);
      of(c.id)[round]!.step("crash");
      await until(() => !c.busy);
    }
    send(c, "again a"); send(c, "again b");
    await settle();
    expect(of(c.id).length).toBe(4);
    expect(got(of(c.id)[3]!)).toEqual(["again a", "again b"]);
  });

  test("closed while it starts: no process; the next send starts one", async () => {
    const c = await opened();
    c.close();
    send(c, "dropped");
    c.close();
    await settle();
    expect(of(c.id).length).toBe(1);
    const seen: string[] = [];
    c.onEvent((e) => seen.push(e.t));
    send(c, "kept");
    // a turn of its own: the send says which model and plan it runs on, before the process is up
    expect(seen).toEqual(expect.arrayContaining(["model", "plan"]));
    await settle();
    expect(of(c.id).length).toBe(2);
    expect(got(of(c.id)[1]!)).toEqual(["kept"]);
  });

  test("a second run() or a send while the first run() starts joins it", async () => {
    const c = runner.getOrCreate(null, { cwd: HOME, mcpFile });
    send(c, "woke it");
    void c.run("brief", undefined, false);
    void c.bootForRewind();
    await settle();
    expect(of(c.id).length).toBe(1);
    expect(got(of(c.id)[0]!)).toEqual(["woke it", "brief"]);
  });

  test("a broken turn tells each waiting chat once, also a closed and reaped one", async () => {
    const target = await opened(), near = await opened(), gone = await opened();
    send(target, "hold the long turn");
    await until(() => of(target.id)[0]!.got.length === 2);
    for (let n = 1; n <= 8; n++) {
      expect((await chats.messageChat(near, { chat: target.id, message: `q${n}` })).isError).toBeUndefined();
      await chats.messageChat(gone, { chat: target.id, message: `r${n}` });
    }
    runner.discard(gone.id); // what the reaper does 60 s after an idle close
    of(target.id)[0]!.step("fail");
    await settle();
    const reports = (id: string) => of(id).flatMap((p) => p.got).filter((t) => t.includes("no answer yet"));
    expect(reports(near.id).length).toBe(1);
    expect(reports(gone.id).length).toBe(1);
    expect(of(near.id).length).toBe(1);
    expect(of(gone.id).length).toBe(2); // the closed one and the one the report woke
    expect(runner.get(gone.id)).not.toBe(gone);
    // the old object is still referenced somewhere: it starts nothing
    send(gone, "late");
    await gone.run("later");
    await settle();
    expect(of(gone.id).length).toBe(2);
  });

  test("a chat reopened within the minute after it closed is not reaped", async () => {
    const c = await opened();
    c.close();
    send(c, "hold on");
    runner.reapIfIdle(c); // the timer its "closed" set
    expect(runner.get(c.id)).toBe(c);
    await until(() => of(c.id).length === 2 && of(c.id)[1]!.got.length === 1);
    runner.reapIfIdle(c);
    expect(runner.get(c.id)).toBe(c);
    of(c.id)[1]!.step("ok");
    await until(() => !c.busy);
    c.close();
    runner.reapIfIdle(c);
    expect(runner.get(c.id)).toBeUndefined();
  });

  test("close, reopen, 60 s pass, a message: one live process, the same object", async () => {
    const c = await opened();
    jest.useFakeTimers();
    try {
      c.close(); // its "closed" arms the reap
      send(c, "reopened");
      // Bun.sleep stands still under fake timers
      for (let i = 0; i < 100_000 && !(of(c.id)[1]?.got.length === 1 && !c.busy); i++) await new Promise((r) => setImmediate(r));
      expect(of(c.id).length).toBe(2);
      jest.advanceTimersByTime(61_000);
    } finally { jest.useRealTimers(); }
    expect(runner.get(c.id)).toBe(c);
    await app.tellChat(ctx, c.id, "next");
    await settle();
    expect(of(c.id).length).toBe(2);
    expect(got(of(c.id)[1]!)).toEqual(["reopened", "next"]);
  });

  test("wakes at once of a chat that is not open: one process", async () => {
    const c = await opened();
    runner.discard(c.id);
    const wakes = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `wake ${n}`);
    expect(await Promise.all(wakes.map((w) => app.tellChat(ctx, c.id, w)))).toEqual(wakes.map(() => null));
    await settle();
    expect(of(c.id).length).toBe(2);
    expect(got(of(c.id)[1]!).sort()).toEqual(wakes);
  });

  test("a message after the process died while idle is answered at once", async () => {
    const c = await opened();
    of(c.id)[0]!.die();
    await settle();
    send(c, "still there");
    await settle(); // not the 60 s of the hung-query watchdog
    expect(of(c.id).length).toBe(2);
    expect(got(of(c.id)[1]!)).toEqual(["still there"]);
  });

  test("a second live query for an id is refused", async () => {
    const c = await opened();
    const twin = runner.getOrCreate(null, { cwd: HOME, mcpFile });
    twin.id = c.id; // no path makes a second object for a live id: forced here
    const errors: string[] = [];
    twin.onEvent((e) => { if (e.t === "error") errors.push(e.message); });
    await twin.run("second");
    expect(of(c.id).length).toBe(1);
    expect(errors).toEqual(["Send failed: session already running"]);
  });

  test("a dropped object refuses send, inject, compact and interrupt with a logged reason", async () => {
    const c = await opened();
    runner.discard(c.id);
    expect(c.dropped).toBe(true);
    const logs: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => { logs.push(a.map(String).join(" ")); orig(...a); };
    try {
      send(c, "late-send");
      expect(await c.inject("late-inject")).toBe(false);
      c.compact();
      await c.interrupt();
    } finally {
      console.log = orig;
    }
    await settle();
    expect(of(c.id).length).toBe(1);
    expect(c.isClosed()).toBe(true);
    expect(c.inFlight).toBe(false);
    for (const op of ["send", "inject", "compact", "interrupt"]) {
      expect(logs.some((l) => l.includes("dropped-refused") && l.includes(`op=${op}`))).toBe(true);
    }
  });

  test("interrupt drops pending ask_user questions and pending widgets so waiting clears", async () => {
    const c = await opened();
    const events: import("./app-runner").AppEvent[] = [];
    c.onEvent((e) => events.push(e));
    const askTool = of(c.id)[0]!.askTool!;
    expect(askTool).toBeDefined();

    const askPromise = askTool.handler({ question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }] }, {});
    const widgetPromise = c.requestWidget("sign-pdf", "signature-pad", { page: 1 }, "Sign");
    await until(() => c.listPendingAsks().length === 1 && c.listPendingWidgets().length === 1);
    expect(c.statusInfo().waiting).toBe(true);

    const askId = c.listPendingAsks()[0]!.askId;
    const widgetId = c.listPendingWidgets()[0]!.widgetId;
    await c.interrupt();

    expect(c.statusInfo().waiting).toBe(false);
    expect(c.listPendingAsks()).toEqual([]);
    expect(c.listPendingWidgets()).toEqual([]);
    expect(await askPromise).toEqual({ content: [{ type: "text", text: "(the user did not answer)" }] });
    expect(await widgetPromise).toEqual({ cancelled: true });
    expect(events).toContainEqual(expect.objectContaining({ t: "ask_done", askId, answer: "(the user did not answer)" }));
    expect(events).toContainEqual(expect.objectContaining({ t: "widget_done", widgetId, result: { cancelled: true } }));
  });
}
