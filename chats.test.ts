// The chat registry and the chats tools (chats.ts). Plans and transcripts are read under
// os.homedir(), fixed at process start, so the tests run in a child process with a temporary HOME.
// Provider chats run the fake agy; Claude chats run a stand-in for the SDK's query().
import { test, expect, mock } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync } from "fs";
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

  // #region list titles: a Claude chat is asked for one, a provider's plug-in supplies one
  const listed = async (id: string) => ((await (await app.appRoutes(new Request("http://x/app/api/conversations?limit=100", { headers: { "remote-user": "tester" } }), "/app/api/conversations", ctx))!.json()) as { conversations: { sessionId: string; title: string }[] }).conversations.find((c) => c.sessionId === id)?.title;
  const prompted = () => trace().filter((t) => t.method === "session/prompt").map((t) => (t.params as { prompt: { text: string }[] }).prompt.map((b) => b.text).join(""));
  const rowTitle = async (id: string) => (await registry()).find((r) => r.id === id)?.title;
  // the list leaves out projects under /tmp, so these chats run in another folder (nothing is written there)
  const openListed = async (first: string) => {
    const c = runner.getOrCreate(null, { cwd: "/usr", model: "gemini-fake-pro" });
    const seen = events(c);
    void c.run(first, undefined, true);
    await until(() => seen.some((e) => e.t === "result"));
    return { c, seen };
  };
  const titleIs = async (id: string, want: string) => { for (let i = 0; (await rowTitle(id)) !== want && i < 200; i++) await Bun.sleep(25); expect(await rowTitle(id)).toBe(want); };

  test("a Claude chat's first prompt carries the title request, unchanged", async () => {
    const at = claude.prompts.length;
    await open("opus", "Claude title check");
    expect(claude.prompts[at].message.content.split("\n\n<turn-context>")[0]).toBe(
      "Claude title check\n\n<title-request>Before anything else in your reply, output a 3 to 6 word title for this conversation wrapped in <title></title> tags, on its own line, then continue normally. The title is hidden from the user; it labels the chat in a list. No quotes, no trailing punctuation.</title-request>");
  }, 30_000);

  test("a provider chat's first prompt asks for no title; the list cuts one from the first line", async () => {
    const { c } = await openListed("one two three four five six seven eight\nsecond line");
    const sent = prompted().at(-1)!;
    expect(sent).toStartWith("one two three");
    expect(sent).not.toMatch(/title/i);
    expect(await rowTitle(c.id)).toBe("one two three four five six");
    expect(await listed(c.id)).toBe("one two three four five six");
  }, 30_000);

  test("the provider's title names the chat, and the first one stays", async () => {
    const { c, seen } = await openListed("nametitle latename please");
    await titleIs(c.id, "Fake agy title");
    expect(seen).toContainEqual(expect.objectContaining({ t: "title", title: "Fake agy title" }));
    expect(await listed(c.id)).toBe("Fake agy title");
  }, 30_000);

  test("a title set by hand stays when the provider names the chat", async () => {
    const c = runner.getOrCreate(null, { cwd: "/usr", model: "gemini-fake-pro" });
    const seen = events(c);
    await app.appRoutes(new Request("http://x/app/api/title", { method: "POST", headers: { "remote-user": "tester" }, body: JSON.stringify({ id: c.id, title: "Mine" }) }), "/app/api/title", ctx);
    void c.run("nametitle again", undefined, true);
    await until(() => seen.some((e) => e.t === "title") && seen.some((e) => e.t === "result"));
    expect(await rowTitle(c.id)).toBe("Mine");
    expect(await listed(c.id)).toBe("Mine");
  }, 30_000);

  test("an old provider transcript with a title tag keeps that title and reopens without the tag", async () => {
    const dir = join((await import("./plugins")).providerById("gemini")!.transcriptDir, "old");
    mkdirSync(dir, { recursive: true });
    const id = crypto.randomUUID(), file = join(dir, `${id}.jsonl`);
    writeFileSync(file, [
      { type: "user", uuid: "u1", cwd: HOME, entrypoint: "cli", message: { role: "user", content: "an old question" } },
      { type: "assistant", uuid: "a1", cwd: HOME, message: { id: "m1", role: "assistant", content: [{ type: "text", text: "<title>Old Tagged Chat</title>\nThe answer." }] } },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n");
    expect(await listed(id)).toBe("Old Tagged Chat");
    expect((await runner.replayTranscript(file)).flatMap((e) => (e.t === "text" ? [e.text] : []))).toEqual(["The answer."]);
  }, 30_000);
  // #region notices carry the whole text they were cut from
  type Notice = Extract<import("./app-runner").AppEvent, { t: "notice" }>;
  const noticeRows = (seen: import("./app-runner").AppEvent[]) => seen.filter((e): e is Notice => e.t === "notice").map((e) => ({ kind: e.kind, text: e.text, ...(e.full ? { full: e.full } : {}) }));
  const replayed = async (rows: object[]) => {
    const file = join(HOME, `replay-${crypto.randomUUID()}.jsonl`);
    writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    return noticeRows(await runner.replayTranscript(file));
  };

  test("a setup message opens in full, live and reopened, without the app's appended blocks", async () => {
    // the route, as the dialog's Start button calls it
    const made = (await (await app.appRoutes(new Request("http://x/app/api/setup", { method: "POST", headers: { "remote-user": "tester" }, body: JSON.stringify({ provider: "gemini", answer: "start" }) }), "/app/api/setup", ctx))!.json()) as { id: string };
    const seen: import("./app-runner").AppEvent[] = [];
    runner.get(made.id)!.subscribe((e) => seen.push(e)); // what a page that opens it is streamed
    await until(() => seen.some((e) => e.t === "result"));
    const { setupMessage } = await import("./provider-setup");
    const { providerById } = await import("./plugins");
    const gemini = providerById("gemini")!.spec;
    const digests = join(HOME, ".claude", "claude-app-setup");
    const whole = setupMessage("gemini", gemini.label, join(digests, readdirSync(digests)[0]), gemini.setupLines);
    expect(noticeRows(seen)).toEqual([{ kind: "info", text: expect.stringMatching(/^Automated: You are setting up Gemini/), full: whole }]);
    const root = providerById("gemini")!.transcriptDir;
    const file = readdirSync(root).map((d) => join(root, d, `${made.id}.jsonl`)).find(existsSync)!;
    expect(noticeRows(await runner.replayTranscript(file))).toEqual([{ kind: "info", text: expect.stringMatching(/^You are setting up Gemini/), full: whole }]);
  }, 30_000);

  test("another chat's message is a notice that opens to every line of it", async () => {
    const message = 'From chat "Alpha": first line\n\nsecond line';
    const c = runner.getOrCreate(null, { cwd: "/usr", model: "gemini-fake-pro" });
    const seen = events(c);
    void c.run(message, undefined, false, true);
    await until(() => seen.some((e) => e.t === "result"));
    c.send("From chat \"Alpha\": again\nand more", undefined, false, undefined, true);
    await until(() => seen.filter((e) => e.t === "result").length === 2);
    const want = [{ kind: "info", text: 'From chat "Alpha": first line', full: message }, { kind: "info", text: 'From chat "Alpha": again', full: 'From chat "Alpha": again\nand more' }];
    expect(noticeRows(seen)).toEqual(want as Notice[]);
    const file = join((await import("./plugins")).providerById("gemini")!.transcriptDir, "-usr", `${c.id}.jsonl`);
    expect(noticeRows(await runner.replayTranscript(file))).toEqual(want as Notice[]);
  }, 30_000);

  test("replay keeps the whole text behind a peer, synthetic, hook and cut notice", async () => {
    const long = "x".repeat(300);
    const user = (content: string, origin?: object) => ({ type: "user", message: { role: "user", content: `${content}\n\n<turn-context>now</turn-context>` }, ...(origin ? { origin } : {}) });
    expect(await replayed([user("the body\nof it", { kind: "peer", name: "Beta" })])).toEqual([{ kind: "info", text: "Message from Beta", full: "the body\nof it" }]);
    expect(await replayed([user("one short line", { kind: "channel" })])).toEqual([{ kind: "info", text: "one short line" }]);
    expect((await replayed([user(long, { kind: "channel" })]))[0]!.full).toBe(long);
    expect(await replayed([{ type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text: "Report\ndetail" }] } }])).toEqual([{ kind: "info", text: "Report", full: "Report\ndetail" }]);
    const [prompt, why] = await replayed([{ type: "system", subtype: "informational", content: `UserPromptSubmit operation blocked by hook:\n${long}\nmore\n\nOriginal prompt: asked\nin two lines` }]);
    expect(prompt).toEqual({ kind: "info", text: "asked", full: "asked\nin two lines" });
    expect(why).toEqual({ kind: "error", text: `Not sent: ${"x".repeat(200)}`, full: `Not sent: ${long}\nmore` });
  });
  // #endregion
  // #endregion
}
