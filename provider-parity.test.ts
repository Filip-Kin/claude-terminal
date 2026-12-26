// What a Claude chat can do and a provider chat does the same way, through the app's routes (Gemini on
// the fake agy). HOME is fixed at process start, so the tests run in a child process with their own.
import { test, expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";

if (!process.env.CT_PARITY_CHILD) {
  test("provider parity (child process with its own HOME)", async () => {
    const tmp = tmpTracker();
    const home = tmp.dir("ct-parity-home-");
    const p = Bun.spawn([process.execPath, "test", "./provider-parity.test.ts"], {
      cwd: import.meta.dir, stdout: "pipe", stderr: "pipe",
      env: { ...(process.env as Record<string, string>), HOME: home, CLAUDE_CONFIG_DIR: "", CT_HOST_PLAN_DIR: join(home, "mirror"), CT_PARITY_CHILD: "1", CT_RATION_DIR: home, FAKE_TRACE: join(home, "trace.jsonl") },
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) console.log(out, err);
    expect(code).toBe(0);
    tmp.clean();
  }, 120_000);
} else {
  const HOME = process.env.HOME!, WORK = join(HOME, "work");
  mkdirSync(WORK, { recursive: true });
  mkdirSync(join(HOME, "mirror", "tester"), { recursive: true });
  mkdirSync(join(HOME, ".claude", "projects"), { recursive: true });
  const own = join(HOME, ".gemini", "antigravity-cli");
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, "antigravity-oauth-token-unified"), "owner@example.test\n");
  writeFileSync(join(own, "antigravity-oauth-token-unified-session"), "");
  const plan = await import("./plan");
  plan.setHostUser("tester");
  const { loadPlugins, providerForSession } = await import("./plugins");
  await loadPlugins({ plugins: { gemini: { bin: join(import.meta.dir, "plugins", "gemini", "fake-agent.ts"), subagentPollMs: 50 } } }, import.meta.dir, join(HOME, "state"));
  const { appRoutes } = await import("./app-server");
  const runner = await import("./app-runner");
  const ctx = { allowed: () => true, cors: () => ({}), dataDir: join(HOME, ".claude", "projects"), claudeDir: join(HOME, ".claude"), defaultCwd: HOME, historyHide: [], hideProjectDirs: [], downloadRoots: [], models: [], moreModels: [], mcpFile: join(HOME, ".claude", "claude-app-mcp.json") } as unknown as Parameters<typeof appRoutes>[2];
  const post = async (path: string, body: unknown) => {
    const res = (await appRoutes(new Request("http://x" + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), path, ctx))!;
    return { status: res.status, body: (await res.json()) as any };
  };
  await post("/app/api/edit", {}); // the first route call sets the app's folders up, as in the app
  type Ev = { t: string; text?: string; uuid?: string; [k: string]: unknown };
  const trace = () => readFileSync(process.env.FAKE_TRACE!, "utf8").trim().split("\n").map((l) => JSON.parse(l));

  // one chat: send a turn, wait for its result
  const open = (id = crypto.randomUUID() as string) => {
    const conv = runner.getOrCreate(id, { cwd: WORK, model: "gemini-fake-pro" });
    const events: Ev[] = [];
    conv.onEvent((e) => events.push(e as Ev));
    const until = async (check: () => boolean, what = "event") => { for (let i = 0; !check(); i++) { if (i > 400) throw new Error(`no ${what}: ${JSON.stringify(events.slice(-6))}`); await Bun.sleep(25); } };
    const results = () => events.filter((e) => e.t === "result").length;
    let first = true;
    const turn = async (text: string) => {
      const cid = crypto.randomUUID(), n = results();
      if (first && !runner.get(id)?.resume) void conv.run(text, cid, true); else conv.send(text, cid, true);
      first = false;
      await until(() => results() > n, "result");
      return cid;
    };
    return { conv, events, until, results, turn };
  };
  const pathOf = (id: string) => join(providerForSession(id)!.transcriptDir, WORK.replace(/[^A-Za-z0-9]/g, "-"), `${id}.jsonl`);
  const rows = (id: string) => readFileSync(pathOf(id), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const reply = (evs: Ev[]) => evs.filter((e) => e.t === "text_delta").map((e) => e.text).join("");

  test("edit: the engine forgets the edited turn and all after it, the files go back, the old chat stays", async () => {
    const c = open(), a = join(WORK, "a.txt"), b = join(WORK, "b.txt");
    writeFileSync(a, "start");
    await c.turn("first");
    await c.turn(`<<write ${a} kept>>`);
    const edited = await c.turn(`<<write ${a} dropped>>`);
    await c.turn(`<<write ${b} new>>`);
    await c.turn(`<<write ${a} dropped-later>>`);
    const old = c.conv.id, before = readFileSync(pathOf(old), "utf8"), n = c.results(), from = c.events.length;
    const r = await post("/app/api/edit", { id: old, uuid: edited, text: "recall", cid: crypto.randomUUID() });
    expect(r.status).toBe(200);
    expect(r.body.rewind).toMatchObject({ canRewind: true, filesChanged: [a, b] });
    await c.until(() => c.results() > n, "result of the edited turn");
    // what the engine has: the two kept turns and the edited one, nothing else
    const said = reply(c.events.slice(from));
    expect(said.split(" | ").length).toBe(3);
    expect(said).toContain("first");
    expect(said).toContain("kept");
    expect(said).not.toContain("dropped");
    expect([readFileSync(a, "utf8"), existsSync(b)]).toEqual(["kept", false]);
    // the new chat has its own id and transcript; the old one is as it was
    const id = c.conv.id;
    expect(id).not.toBe(old);
    expect(readFileSync(pathOf(old), "utf8")).toBe(before);
    expect(rows(id).every((x) => x.sessionId === id)).toBe(true);
    // each model call is counted once: the copied rows hold their counts beside the message
    expect(rows(id).filter((x) => x.message?.usage).length).toBe(1);
    expect(rows(id).filter((x) => x.copiedUsage).length).toBe(2);
    const shown = (await runner.replayTranscript(pathOf(id))) as Ev[];
    expect(shown.filter((e) => e.t === "user").length).toBe(3);
    expect(shown.filter((e) => e.t === "result").length).toBe(3);
    // and it can be edited again
    const second = shown.filter((e) => e.t === "user")[1].uuid, m = c.results(), at = c.events.length;
    expect((await post("/app/api/edit", { id, uuid: second, text: "recall", cid: crypto.randomUUID() })).status).toBe(200);
    await c.until(() => c.results() > m, "result of the second edit");
    expect(reply(c.events.slice(at)).split(" | ").length).toBe(2);
    expect(readFileSync(a, "utf8")).toBe("start");
  }, 30_000);

  test("edit of the first message starts over", async () => {
    const c = open();
    const first = await c.turn("alpha");
    await c.turn("beta");
    const n = c.results(), from = c.events.length;
    expect((await post("/app/api/edit", { id: c.conv.id, uuid: first, text: "recall", cid: crypto.randomUUID() })).status).toBe(200);
    await c.until(() => c.results() > n, "result");
    expect(reply(c.events.slice(from))).not.toMatch(/alpha|beta/);
  }, 30_000);

  test("delete: the chat keeps its id and the engine continues from what is left", async () => {
    const c = open();
    await c.turn("alpha");
    const gone = await c.turn("beta");
    await c.turn("gamma");
    const id = c.conv.id;
    expect((await post("/app/api/delete-from", { id, uuid: gone })).body).toEqual({ ok: true, id });
    const d = open(id);
    d.conv.resume = id;
    await d.turn("recall");
    expect(d.conv.id).toBe(id);
    expect(reply(d.events)).toContain("alpha");
    expect(reply(d.events)).not.toMatch(/beta|gamma/);
    expect(trace().some((x) => x.method === "session/fork")).toBe(true);
  }, 30_000);

  test("a chat from before the step rows, or whose engine history is gone, is edited from its transcript", async () => {
    const c = open();
    await c.turn("alpha");
    const edited = await c.turn("beta");
    const id = c.conv.id, f = pathOf(id);
    writeFileSync(f, rows(id).filter((x) => x.subtype !== "agy_step").map((x) => JSON.stringify(x) + "\n").join(""));
    const n = c.results(), at = trace().length;
    expect((await post("/app/api/edit", { id, uuid: edited, text: "delta", cid: crypto.randomUUID() })).status).toBe(200);
    await c.until(() => c.results() > n, "result");
    const sent = JSON.stringify(trace().slice(at).filter((x) => x.method === "session/prompt").at(-1).params.prompt);
    expect(sent).toContain("alpha");
    expect(sent).not.toContain("beta");
  }, 30_000);

  test("compact: the button and the typed command give Claude's card, live and on reload, and no answer", async () => {
    const c = open();
    await c.turn("hello");
    const id = c.conv.id, of = (t: string) => c.events.filter((e) => e.t === t);
    let n = c.results();
    expect((await post("/app/api/compact", { id })).status).toBe(200);
    await c.until(() => c.results() > n, "result");
    expect(of("compacting").map((e) => e.active)).toEqual([true, false]);
    expect(of("compact")).toMatchObject([{ trigger: "manual", preTokens: 12 }]);
    expect(of("user").length).toBe(1); // the button is no message
    const said = reply(c.events);
    await c.turn("/compact keep the names");
    expect(reply(c.events)).toBe(said); // agy would answer "keep the names"
    expect(of("compact").length).toBe(2);
    expect(trace().filter((x) => x.compact).map((x) => x.compact)).toEqual(["/compact", "/compact keep the names"]); // without the app's hidden blocks
    // one agy makes by itself in a turn
    await c.turn("fillup");
    expect(of("compact").at(-1)).toMatchObject({ trigger: "auto", preTokens: 800, postTokens: 90 });
    const shown = (await runner.replayTranscript(pathOf(id))) as Ev[];
    expect(shown.filter((e) => e.t === "compact").map((e) => e.trigger)).toEqual(["manual", "manual", "auto"]);
    expect(shown.filter((e) => e.t === "user").map((e) => String(e.text).trim())).toEqual(["hello", "/compact keep the names", "fillup"]);
    // an engine that takes the command as words: said, not shown as done
    process.env.FAKE_COMPACT = "fails";
    const d = open();
    await d.turn("hello");
    n = d.results();
    await post("/app/api/compact", { id: d.conv.id });
    await d.until(() => d.results() > n, "result");
    delete process.env.FAKE_COMPACT;
    expect(d.events.filter((e) => e.t === "compact")).toEqual([]);
    expect(d.events.filter((e) => e.t === "notice").map((e) => e.text)).toEqual(["Compaction failed: no summary"]);
  }, 30_000);

  test("skills: the person's, the project's and the enabled plug-ins' reach the chat; a turned-off one does not", async () => {
    const put = (dir: string, file = "SKILL.md") => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, file), `---\nname: x\ndescription: d\n---\nbody of ${dir}`); };
    const config = join(HOME, ".claude"), repo = join(HOME, "repo"), sub = join(repo, "sub"), plug = join(HOME, "plug"), off = join(HOME, "plug-off");
    put(join(config, "skills", "mine"));
    put(join(config, "skills", "both"));
    put(join(config, "skills", "turned-off"), "SKILL.md.disabled");
    put(join(config, "skills", ".trash"));
    put(join(repo, ".claude", "skills", "of-repo"));
    put(join(sub, ".claude", "skills", "both"));
    put(join(HOME, "outside", ".claude", "skills", "outside"));
    put(join(plug, "skills", "of-plugin"));
    put(join(off, "skills", "of-disabled-plugin"));
    mkdirSync(join(repo, ".git"));
    mkdirSync(join(config, "plugins"), { recursive: true });
    writeFileSync(join(config, "settings.json"), JSON.stringify({ enabledPlugins: { "plug@x": true, "off@x": false } }));
    writeFileSync(join(config, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "plug@x": [{ scope: "user", installPath: plug }], "off@x": [{ scope: "user", installPath: off }] } }));
    const { claudeSkills } = await import("./provider-claude-config");
    const found = claudeSkills(sub, config);
    expect(found.map((s) => s.name).sort()).toEqual(["both", "mine", "of-plugin", "of-repo"]);
    expect(found.find((s) => s.name === "both")!.dir).toBe(join(config, "skills", "both")); // the person's own wins
    const c = open();
    await c.turn("<<skill mine>>");
    expect(c.events.filter((e) => e.t === "tool_use")).toMatchObject([{ name: "Skill", input: { skill: "mine" } }]);
    expect(JSON.stringify(c.events.filter((e) => e.t === "tool_result"))).toContain("body of " + join(config, "skills", "mine"));
  }, 30_000);
}
