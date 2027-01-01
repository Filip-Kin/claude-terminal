// Notices (chat-notices.ts): the store, and in a child process with its own HOME the real notify_user and
// ask_user tools, the finish bell through a real turn and the route. A stand-in for the SDK's query().
import { test, expect, mock } from "bun:test";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";
import { createNotices, statusNotification, PUSH_DEFAULTS, type NotifPayload } from "./chat-notices";

if (!process.env.CT_NOTICES_CHILD) {
  const tmp = tmpTracker();
  const make = (worker: string[] = []) => {
    const pushed: NotifPayload[] = [], clock = { t: 1_000_000 };
    const file = join(tmp.dir("ct-notices-"), "n.json");
    const opts = { file, user: "filip", title: async (id: string) => "Title " + id, worker: async (id: string) => worker.includes(id), push: (p: NotifPayload) => pushed.push(p), now: () => clock.t };
    return { n: createNotices(opts), pushed, clock, reopen: () => createNotices(opts) };
  };

  test("a raised notice carries the chat, title, user and time, and pushes once", async () => {
    const { n, pushed } = make();
    await n.raise("c1", { title: "Build done", body: "All 12 pass" });
    const got = n.since(0);
    expect(got.notices).toHaveLength(1);
    expect(got.notices[0]).toMatchObject({ chat: "c1", chatTitle: "Title c1", user: "filip", kind: "notice", head: "Build done", text: "All 12 pass", at: 1_000_000 });
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatchObject({ url: "/app?c=c1", sessionId: "c1", notice: got.notices[0].id, tag: "notice-" + got.notices[0].id, silent: false, urgency: "normal" });
    expect(n.since(got.seq).notices).toEqual([]); // once per `since`
  });

  test("rate limit: a burst of 3, then one a minute, per chat", async () => {
    const { n, clock } = make();
    const send = (id = "c1") => n.raise(id, { title: "x", body: "" });
    for (let i = 0; i < 3; i++) expect("notice" in (await send())).toBe(true);
    expect(await send()).toEqual({ error: "Not sent: rate limit, next in 60 s" });
    expect("notice" in (await send("c2"))).toBe(true);
    clock.t += 60_000;
    expect("notice" in (await send())).toBe(true);
    expect("error" in (await send())).toBe(true);
  });

  test("defaults: question and notice pushes on, finished and working off; a change is kept", () => {
    const { n, reopen } = make();
    expect(n.prefs()).toEqual({ question: true, notice: true, finished: false, working: false });
    n.setPrefs({ working: true, notice: false, junk: true });
    expect(reopen().prefs()).toEqual({ question: true, notice: false, finished: false, working: true });
  });

  test("a status push is off by default and silent when on", () => {
    const p = { kind: "status" as const, title: "2 agents working", body: "Running", working: 2, waiting: 0, finished: 0, convs: ["a"], idle: false, at: 1 };
    expect(statusNotification(p, [], PUSH_DEFAULTS)).toBeNull();
    expect(statusNotification({ ...p, idle: true }, [], PUSH_DEFAULTS)).toBeNull();
    expect(statusNotification(p, ["a"], { ...PUSH_DEFAULTS, working: true })).toMatchObject({ tag: "ct-status", silent: true, renotify: false });
    expect(statusNotification(p, [], { ...PUSH_DEFAULTS, finished: true })).toBeNull();
    expect(statusNotification({ ...p, idle: true }, [], { ...PUSH_DEFAULTS, finished: true })).toMatchObject({ silent: true });
  });

  test("the finish bell fires once and turns itself off; background work keeps it", async () => {
    const { n } = make();
    expect(await n.turnEnded("c1", { ok: true, line: "Done", holds: false })).toBeNull(); // no bell
    n.watch("c1", true);
    expect(await n.turnEnded("c1", { ok: true, line: "Waiting on agents", holds: true })).toBeNull();
    expect(await n.turnEnded("c1", { ok: true, line: "<title>T</title>\n## Done: **42**\nmore", holds: false })).toMatchObject({ kind: "finished", text: "Done: 42" });
    expect(n.since(0).watched).toEqual([]);
    expect(await n.turnEnded("c1", { ok: true, line: "Again", holds: false })).toBeNull();
    n.watch("c1", true);
    expect(await n.turnEnded("c1", { ok: false, line: "API Error", holds: false })).toMatchObject({ kind: "stopped" });
  });

  test("a worker's question is a notice only with its bell on; an answer marks it seen", async () => {
    const { n } = make(["w"]);
    expect(await n.question("w", "Go on?")).toBeNull();
    n.watch("w", true);
    const q = await n.question("w", "Go on?");
    expect(q).toMatchObject({ kind: "question", text: "Go on?" });
    n.answered("w");
    expect(n.since(0).seen).toEqual([q!.id]);
  });

  test("the notify_user and ask_user tools, the bell and the route (child process with its own HOME)", async () => {
    const home = tmp.dir("ct-notices-home-");
    const p = Bun.spawn([process.execPath, "test", "./chat-notices.test.ts"], {
      cwd: import.meta.dir, stdout: "pipe", stderr: "pipe",
      env: { ...(process.env as Record<string, string>), HOME: home, CT_NOTICES_CHILD: "1", CT_RATION_DIR: home, CT_HOST_PLAN_DIR: join(home, "mirror") },
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) console.log(out, err);
    expect(code).toBe(0);
    expect(err).toContain("0 fail");
    tmp.clean();
  }, 60_000);
} else {
  const HOME = process.env.HOME!;
  type Tool = { handler: (args: unknown, extra: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> };
  type Server = { instance: { _registeredTools: Record<string, Tool> } };
  const calls: string[] = [];
  const sdk = { ...(await import("@anthropic-ai/claude-agent-sdk")) };
  const fakeQuery = ({ prompt, options }: { prompt: AsyncIterable<unknown>; options: { mcpServers?: Record<string, Server>; sessionId?: string } }) => {
    const sid = options.sessionId ?? crypto.randomUUID();
    const tool = (name: string) => options.mcpServers!["app-ui"].instance._registeredTools[name];
    async function* run() {
      for await (const _ of prompt) {
        yield { type: "system", subtype: "init", session_id: sid, cwd: HOME, mcp_servers: [] };
        const r = await tool("notify_user").handler({ title: "Job done", body: "3 files", chat: "forged" }, {});
        calls.push(r.content[0].text);
        await tool("ask_user").handler({ question: "Ship it?", options: [{ label: "Yes" }] }, {});
        yield { type: "assistant", session_id: sid, parent_tool_use_id: null, message: { id: "m1", content: [{ type: "text", text: "Shipped.\nDetails" }] } };
        yield { type: "result", subtype: "success", session_id: sid, usage: {}, modelUsage: {} };
      }
    }
    return Object.assign(run(), { close: () => {} });
  };
  mock.module("@anthropic-ai/claude-agent-sdk", () => ({ ...sdk, query: fakeQuery }));

  const app = await import("./app-server");
  const runner = await import("./app-runner");
  const { initNotices } = await import("./chat-notices");
  const pushed: NotifPayload[] = [];
  const ctx = { allowed: (r: Request) => r.headers.get("remote-user") === "tester", cors: () => ({}), dataDir: join(HOME, ".claude", "projects"), claudeDir: join(HOME, ".claude"), defaultCwd: HOME, mcpFile: join(HOME, "claude-app-mcp.json"), favoritesFile: join(HOME, "favs.json") } as unknown as Parameters<typeof app.appRoutes>[2];
  const notices = initNotices({ file: join(HOME, "n.json"), user: "tester", title: (id) => app.noticeTitle(ctx, id), worker: (id) => app.workerChat(ctx, id), push: (p) => pushed.push(p) });
  type Got = ReturnType<typeof notices.since>;
  const route = async (path: string, body?: unknown, user = "tester") =>
    (await app.appRoutes(new Request("http://x" + path, { method: body ? "POST" : "GET", headers: { "remote-user": user }, ...(body ? { body: JSON.stringify(body) } : {}) }), path.split("?")[0], ctx))!;
  const until = async (check: () => boolean) => { for (let i = 0; !check() && i < 400; i++) await Bun.sleep(10); expect(check()).toBe(true); };

  test("a turn: one notice under the server's chat id, one question, one finish", async () => {
    const c = runner.getOrCreate(null, { cwd: HOME, notifier: (i) => void notices.question(i.sessionId, i.question) });
    expect((await route("/app/api/notices", { watch: { id: c.id, on: true } })).status).toBe(200);
    c.send("go", undefined, true);
    await until(() => notices.since(0).notices.length === 2);
    const first = (await (await route("/app/api/notices?since=0")).json()) as Got;
    expect(calls).toEqual(["Sent"]);
    expect(first.notices.map((n) => [n.kind, n.chat])).toEqual([["notice", c.id], ["question", c.id]]);
    expect(first.watched).toEqual([c.id]);
    const ask = (c as unknown as { log: { t: string; askId: string }[] }).log.find((e) => e.t === "ask")!; // log is private
    expect(c.answerAsk(ask.askId, "Yes")).toBe(true);
    await until(() => notices.since(0).notices.length === 3);
    const next = (await (await route(`/app/api/notices?since=${first.seq}`)).json()) as Got;
    expect(next.notices.map((n) => [n.kind, n.text])).toEqual([["finished", "Shipped."]]);
    expect(next.seen).toEqual([first.notices[1].id]); // answered
    expect(next.watched).toEqual([]);
    expect(((await (await route(`/app/api/notices?since=${next.seq}`)).json()) as Got).notices).toEqual([]);
    expect(pushed.map((p) => p.tag?.split("-")[0])).toEqual(["notice", "ask", "notice"]);
    c.close();
  });

  test("the route is the owner's", async () => {
    expect((await route("/app/api/notices", undefined, "guest")).status).toBe(403);
  });
}
