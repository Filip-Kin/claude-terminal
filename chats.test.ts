// The chat registry and the chats tools (chats.ts). Plans and transcripts are read under
// os.homedir(), fixed at process start, so the tests run in a child process with a temporary HOME.
// Provider chats run the fake agy; Claude chats run a stand-in for the SDK's query().
import { test, expect, mock } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";

if (!process.env.CT_CHATS_CHILD) {
  test("chat registry and chats tools (child process with its own HOME)", async () => {
    const tmp = tmpTracker();
    const home = tmp.dir("ct-chats-home-");
    const p = Bun.spawn([process.execPath, "test", "./chats.test.ts"], {
      cwd: import.meta.dir, stdout: "pipe", stderr: "pipe",
      env: { ...(process.env as Record<string, string>), HOME: home, CT_HOST_PLAN_DIR: join(home, "mirror"), CT_CHATS_CHILD: "1", CT_RATION_DIR: home, FAKE_TRACE: join(home, "trace.jsonl") },
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) console.log(out, err);
    expect(code).toBe(0);
    expect(err).toContain("0 fail");
    tmp.clean();
  }, 120_000);
} else {
  const HOME = process.env.HOME!, TRACE = process.env.FAKE_TRACE!;
  const trace = () => (existsSync(TRACE) ? readFileSync(TRACE, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>) : []);
  const FAKE = join(import.meta.dir, "plugins", "gemini", "fake-agent.ts");
  const signIn = (dir: string) => { const own = join(dir, ".gemini", "antigravity-cli"); mkdirSync(own, { recursive: true }); writeFileSync(join(own, "antigravity-oauth-token-unified"), "owner@example.test\n"); writeFileSync(join(own, "antigravity-oauth-token-unified-session"), ""); };

  // #region a Claude chat without the CLI
  type Sent = { type: "user"; message: { content: string }; origin?: { kind: string; server?: string } };
  const claude: { prompts: Sent[]; servers: string[] } = { prompts: [], servers: [] };
  const sdk = { ...(await import("@anthropic-ai/claude-agent-sdk")) };
  const fakeQuery = ({ prompt, options }: { prompt: AsyncIterable<Sent>; options: { mcpServers?: Record<string, unknown>; sessionId?: string } }) => {
    if (options.mcpServers) claude.servers = Object.keys(options.mcpServers); // the model probe has none
    const sid = options.sessionId ?? crypto.randomUUID();
    async function* run() {
      for await (const m of prompt) {
        claude.prompts.push(m);
        const ev = (event: unknown) => ({ type: "stream_event", event, session_id: sid });
        yield { type: "system", subtype: "init", session_id: sid, cwd: HOME, mcp_servers: [] };
        yield ev({ type: "message_start", message: { id: `msg_${claude.prompts.length}` } });
        yield ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Looking it up." } });
        yield ev({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "Bash" } });
        yield ev({ type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Claude says 42" } });
        yield { type: "result", subtype: "success", session_id: sid, usage: {}, modelUsage: {} };
      }
    }
    return Object.assign(run(), { close: () => {} });
  };
  mock.module("@anthropic-ai/claude-agent-sdk", () => ({ ...sdk, query: fakeQuery }));
  // #endregion

  signIn(HOME);
  const plan = await import("./plan");
  plan.setHostUser("tester");
  mkdirSync(join(HOME, "mirror", "tester"), { recursive: true });
  mkdirSync(join(HOME, ".claude", "projects"), { recursive: true });
  const { loadPlugins } = await import("./plugins");
  await loadPlugins({ plugins: { gemini: { bin: FAKE } } }, import.meta.dir, join(HOME, "state"));
  const app = await import("./app-server");
  const runner = await import("./app-runner");
  const chats = await import("./chats");
  const ctx = { allowed: (r: Request) => r.headers.get("remote-user") === "tester", cors: () => ({}), dataDir: join(HOME, ".claude", "projects"), claudeDir: join(HOME, ".claude"), defaultCwd: HOME, historyHide: [], hideProjectDirs: [], downloadRoots: [], models: [{ id: "opus", label: "Opus" }], moreModels: [], mcpFile: join(HOME, ".claude", "claude-app-mcp.json"), titlesFile: join(HOME, "titles.json"), autoTitlesFile: join(HOME, "autos.json") } as unknown as Parameters<typeof app.appRoutes>[2];
  const get = async (path: string, user = "tester") => app.appRoutes(new Request("http://x" + path, { headers: { "remote-user": user } }), path, ctx);
  const registry = async () => ((await (await get("/app/api/chats"))!.json()) as { chats: import("./chats").ChatRow[] }).chats;
  await registry(); // registers the chats host, as the first page load does

  const textOf = (r: { content: { text: string }[] }) => r.content[0].text;
  const until = async (check: () => boolean) => { for (let i = 0; !check() && i < 400; i++) await Bun.sleep(25); expect(check()).toBe(true); };
  const events = (c: import("./app-runner").Conversation) => { const seen: import("./app-runner").AppEvent[] = []; c.onEvent((e) => seen.push(e)); return seen; };
  const notices = (seen: import("./app-runner").AppEvent[]) => seen.flatMap((e) => (e.t === "notice" ? [e.text] : []));
  // a chat that has answered one typed message
  const open = async (model: string | undefined, first: string) => {
    const c = runner.getOrCreate(null, { cwd: HOME, model });
    const seen = events(c);
    void c.run(first, undefined, true);
    await until(() => seen.some((e) => e.t === "result"));
    return { c, seen };
  };
  let asker: Awaited<ReturnType<typeof open>>, gemini: Awaited<ReturnType<typeof open>>;

  test("the registry lists a Claude chat and a provider chat, for the owner only", async () => {
    asker = await open("opus", "Alpha work");
    gemini = await open("gemini-fake-pro", "Beta work");
    const rows = await registry();
    expect(rows.map((r) => [r.id, r.provider, r.model, r.busy, r.cwd])).toEqual([
      [gemini.c.id, "gemini", "gemini-fake-pro", false, HOME],
      [asker.c.id, "claude", "opus", false, HOME],
    ]);
    expect(rows[1].title).toBe("Alpha work");
    expect((await get("/app/api/chats", "someone"))!.status).toBe(403);
    const listed = JSON.parse(textOf(await chats.listChats(asker.c))) as { chats: { id: string; you?: boolean }[]; models: { id: string }[] };
    expect(listed.chats.filter((r) => r.you).map((r) => r.id)).toEqual([asker.c.id]);
    expect(listed.models.map((m) => m.id)).toEqual(expect.arrayContaining(["opus", "gemini-fake-pro"]));
    expect(claude.servers).toContain("chats"); // a Claude chat is given the tools
  }, 30_000);

  test("spawn_chat starts a chat on a provider model and wait returns its first reply", async () => {
    const r = await chats.spawnChatTool(asker.c, { model: "gemini-fake-pro", prompt: "newest version please", name: "helper", wait: true });
    expect(r.isError).toBeUndefined();
    expect(textOf(r)).toContain('echo: From chat "Alpha work": newest version please');
    const row = (await registry()).find((x) => x.name === "helper")!;
    expect(row).toMatchObject({ provider: "gemini", model: "gemini-fake-pro", title: "newest version please" });
    expect(textOf(await chats.spawnChatTool(asker.c, { model: "gemini-fake-pro", prompt: "x", name: "helper" }))).toBe("Name in use: helper");
    expect(textOf(await chats.spawnChatTool(asker.c, { model: "gemini-nope", prompt: "x" }))).toBe("Unknown model: gemini-nope");
  }, 30_000);

  test("ask_chat returns the reply; the target shows a notice naming the asker, also after a reload", async () => {
    const r = await chats.askChat(asker.c, { chat: "helper", message: "and the one before?" });
    expect([r.isError, textOf(r)]).toEqual([undefined, expect.stringContaining('echo: From chat "Alpha work": and the one before?')]);
    const helper = runner.openChats().find((c) => c.spawnName === "helper")!;
    const { readdirSync } = await import("fs");
    const root = join(HOME, "state", "gemini", "transcripts");
    const dir = existsSync(root) ? root : (await import("./plugins")).providerById("gemini")!.transcriptDir;
    const file = readdirSync(dir).map((d) => join(dir, d, `${helper.id}.jsonl`)).find(existsSync)!;
    const replay = await runner.replayTranscript(file);
    expect(replay.filter((e) => e.t === "user")).toEqual([]);
    expect(notices(replay)).toContain('From chat "Alpha work": and the one before?');
    // a Claude target: the final text only, what came before its tool call is left out
    const back = await chats.askChat(gemini.c, { chat: asker.c.id, message: "what is the number?" });
    expect(textOf(back)).toBe("Claude says 42");
    expect(claude.prompts.at(-1)).toMatchObject({ origin: { kind: "channel", server: "chats" } });
    expect(notices(asker.seen)).toContain('From chat "Beta work": what is the number?');
    expect(asker.seen.filter((e) => e.t === "user")).toHaveLength(1); // only what was typed
  }, 30_000);

  test("a busy chat takes messages one turn at a time, each asker gets its own reply", async () => {
    gemini.c.send("<<slow 500>>", undefined, true);
    const [a, b] = await Promise.all([
      chats.askChat(asker.c, { chat: gemini.c.id, message: "q-one" }),
      chats.askChat(asker.c, { chat: gemini.c.id, message: "q-two" }),
    ]);
    expect(textOf(a)).toContain('echo: From chat "Alpha work": q-one');
    expect(textOf(a)).not.toContain("q-two");
    expect(textOf(b)).toContain('echo: From chat "Alpha work": q-two');
    expect(textOf(b)).not.toContain("slow answer");
  }, 30_000);

  test("a timeout says the chat is still working; an empty message fetches the reply later", async () => {
    const r = await chats.askChat(asker.c, { chat: gemini.c.id, message: "<<slow 900>>", timeout_s: 0.2 });
    expect(textOf(r)).toStartWith('Still working: "Beta work"');
    expect(textOf(await chats.askChat(asker.c, { chat: gemini.c.id }))).toBe("slow answer");
    expect(textOf(await chats.askChat(asker.c, { chat: gemini.c.id }))).toBe(`No reply pending from "${gemini.c.id}"`);
  }, 30_000);

  test("itself, a loop, an unknown chat and a closed chat are refused in one line", async () => {
    expect(textOf(await chats.askChat(asker.c, { chat: asker.c.id, message: "hi" }))).toBe("A chat cannot ask itself");
    expect(textOf(await chats.askChat(asker.c, { chat: "nobody", message: "hi" }))).toBe('No running chat "nobody"');
    const third = await open("gemini-fake-pro", "Gamma work");
    // asker waits on gemini, gemini waits on third: neither may be asked back
    const one = chats.askChat(asker.c, { chat: gemini.c.id, message: "<<slow 1500>>" });
    await Bun.sleep(50);
    const two = chats.askChat(gemini.c, { chat: third.c.id, message: "<<slow 400>>" });
    await Bun.sleep(50);
    expect(textOf(await chats.askChat(gemini.c, { chat: asker.c.id, message: "hi" }))).toBe("Refused: that chat is waiting on this one");
    expect(textOf(await chats.askChat(third.c, { chat: asker.c.id, message: "hi" }))).toBe("Refused: that chat is waiting on this one");
    expect([textOf(await one), textOf(await two)]).toEqual(["slow answer", "slow answer"]);
    // once nobody waits, the other direction is fine
    expect((await chats.askChat(third.c, { chat: asker.c.id, message: "hi" })).isError).toBeUndefined();
    runner.discard(third.c.id);
    expect(textOf(await chats.askChat(asker.c, { chat: third.c.id, message: "hi" }))).toBe(`No running chat "${third.c.id}"`);
  }, 30_000);

  test("a provider chat has the tools through the bridge and can ask a Claude chat", async () => {
    const before = claude.prompts.length;
    const turn = chats.turnReply(gemini.c);
    gemini.c.send(`<<call ask_chat {"chat":"${asker.c.id}","message":"number?"}>>`, undefined, true);
    expect(await turn).toEqual({ ok: true, text: "tool said: Claude says 42" });
    expect(trace().filter((x) => x.chatTools).at(-1)!.chatTools).toEqual(["list_chats", "spawn_chat", "ask_chat"]);
    expect(claude.prompts.length).toBe(before + 1);
  }, 30_000);

  test("a spent ration comes back as the tool's error text and starts nothing", async () => {
    const { sampleProviderRation } = await import("./provider-ration");
    await sampleProviderRation();
    const file = join(HOME, "provider-gemini.json");
    const state = JSON.parse(readFileSync(file, "utf8")) as { groups: Record<string, unknown> };
    state.groups[""] = { utilization: 99, resetsAt: new Date(Date.now() + 4 * 86_400_000).toISOString() };
    writeFileSync(file, JSON.stringify(state));
    const open = runner.openChats().length;
    for (const r of [await chats.spawnChatTool(asker.c, { model: "gemini-fake-pro", prompt: "x" }), await chats.askChat(asker.c, { chat: gemini.c.id, message: "x" })]) {
      expect(r.isError).toBe(true);
      expect(textOf(r)).toStartWith("Ration spent");
      expect(textOf(r).split("\n")).toHaveLength(1);
    }
    expect(app.spawnRefusal("gemini-fake-pro")).toMatchObject({ status: 429, error: expect.stringContaining("Ration spent") });
    expect(runner.openChats().length).toBe(open);
    writeFileSync(file, "{}");
  }, 40_000);

  // A guest runs its own server: two real servers, each lists only what it runs.
  test("two servers: a spawn on a provider model shows in its own registry only", async () => {
    const start = async (user: string) => {
      const home = join(HOME, user), port = 20000 + Math.floor(Math.random() * 20000);
      mkdirSync(join(home, ".claude", "projects"), { recursive: true });
      signIn(home);
      const config = join(home, "config.json");
      writeFileSync(config, JSON.stringify({ owner: user, port, dataDir: join(home, ".claude", "projects"), stateDir: join(home, ".claude"), db: join(home, "u.db"), usagePage: false, statusPush: false, spawnCwd: home, plugins: { gemini: { bin: FAKE } } }));
      const p = Bun.spawn([process.execPath, "run", "server.ts", config], { cwd: import.meta.dir, stdout: "ignore", stderr: "ignore", env: { ...(process.env as Record<string, string>), HOME: home, PORT: String(port), CT_HOST_PLAN_DIR: join(home, "mirror"), CT_RATION_DIR: home } });
      const call = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers: { "remote-user": user, "content-type": "application/json" } });
      for (let i = 0; i < 200; i++) { try { await call("/app/api/chats"); break; } catch { await Bun.sleep(50); } }
      return { home, call, stop: () => p.kill() };
    };
    const owner = await start("owner"), guest = await start("guest");
    try {
      const spawn = (s: typeof owner, name: string, model: string) => s.call("/sessions/spawn", { method: "POST", body: JSON.stringify({ prompt: `work ${name}`, name, model, cwd: s.home }) });
      expect((await spawn(owner, "mine", "gemini-fake-pro")).status).toBe(200);
      expect((await spawn(guest, "theirs", "gemini-fake-flash")).status).toBe(200);
      expect((await spawn(guest, "bad", "gemini-nope")).status).toBe(400);
      const names = async (s: typeof owner) => ((await (await s.call("/app/api/chats")).json()) as { chats: import("./chats").ChatRow[] }).chats.map((c) => `${c.name}:${c.provider}:${c.model}`);
      expect(await names(owner)).toEqual(["mine:gemini:gemini-fake-pro"]);
      expect(await names(guest)).toEqual(["theirs:gemini:gemini-fake-flash"]);
    } finally { owner.stop(); guest.stop(); }
  }, 60_000);
}
