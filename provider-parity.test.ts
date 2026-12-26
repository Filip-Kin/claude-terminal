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

  // #region hooks
  // A settings.json hook that writes down what it was told and answers by words in it.
  const HOOK = join(HOME, "hook.ts"), HOOKLOG = join(HOME, "hook.jsonl");
  writeFileSync(HOOK, `
    import { appendFileSync } from "fs";
    const i = JSON.parse(await Bun.stdin.text()), ev = i.hook_event_name, cmd = JSON.stringify(i.tool_input ?? {});
    appendFileSync(${JSON.stringify(HOOKLOG)}, JSON.stringify({ ...i, env: { plan: process.env.CT_PLAN, token: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null, dir: process.env.CLAUDE_PROJECT_DIR } }) + "\\n");
    const h = (o: object) => console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: ev, ...o } }));
    if (ev === "SessionStart") console.log("at " + i.source);
    if (ev === "UserPromptSubmit" && /blockme/.test(i.prompt)) { console.error("Not that"); process.exit(2); }
    if (ev === "UserPromptSubmit" && /holdme/.test(i.prompt)) console.log('{"continue":false}');
    if (ev === "PreToolUse" && /denyme/.test(cmd)) h({ permissionDecision: "deny", permissionDecisionReason: "Because" });
    if (ev === "PreToolUse" && /changeme/.test(cmd)) h({ updatedInput: { ...i.tool_input, content: "changed" } });
    if (ev === "PostToolUse") h({ additionalContext: "after " + i.tool_name });
    if (ev === "Stop" && /echo: (once|always)/.test(i.last_assistant_message) && (!i.stop_hook_active || /always/.test(i.last_assistant_message))) console.log('{"decision":"block","reason":"Go on"}');
    if (ev === "PreCompact" && /nocompact/.test(i.custom_instructions)) { console.error("Keep it"); process.exit(2); }
  `);
  const hooked = (events: string[], extra: object = {}) => writeFileSync(join(HOME, ".claude", "settings.json"), JSON.stringify({ hooks: Object.fromEntries(events.map((e) => [e, [{ hooks: [{ type: "command", command: `"${process.execPath}" "${HOOK}"`, timeout: 60 }] }]])), ...extra }));
  const told = () => (existsSync(HOOKLOG) ? readFileSync(HOOKLOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "PreCompact"];

  test("hooks: context, a refused prompt and a held one", async () => {
    hooked(EVENTS);
    const c = open(), id = c.conv.id;
    await c.turn("hello");
    const prompts = () => trace().filter((x) => x.method === "session/prompt").map((x) => (x.params.prompt as { text: string }[]).map((b) => b.text).join(""));
    expect(prompts().at(-1)).toContain("SessionStart hook additional context: at startup");
    expect(told()[0]).toMatchObject({ hook_event_name: "SessionStart", source: "startup", session_id: id, transcript_path: pathOf(id), cwd: WORK, permission_mode: "bypassPermissions", env: { plan: "gemini", token: null, dir: WORK } });
    expect(rows(id).find((x) => x.type === "user").message.content).not.toContain("hook"); // the person's words only
    const n = prompts().length;
    await c.turn("please blockme");
    await c.turn("please holdme");
    expect(prompts().length).toBe(n); // the engine got neither
    expect(c.events.filter((e) => e.t === "notice").map((e) => e.text)).toEqual(["Not sent: Not that"]);
    const shown = (await runner.replayTranscript(pathOf(id))) as Ev[];
    expect(shown.filter((e) => e.t === "notice").map((e) => e.text)).toEqual(["please blockme", "Not sent: Not that"]); // as a Claude chat reopens
    await c.turn("/compact nocompact");
    expect(c.events.filter((e) => e.t === "compact")).toEqual([]);
    expect(c.events.at(-1)!.t === "result" || c.events.some((e) => e.text === "Compaction failed: Keep it")).toBe(true);
  }, 60_000);

  test("hooks: a tool is refused with the reason, changed, and followed by context", async () => {
    hooked(EVENTS);
    const c = open(), f = join(WORK, "hooked.txt");
    await c.turn(`<<write ${f} denyme>>`);
    expect(existsSync(f)).toBe(false);
    expect(JSON.stringify(c.events.filter((e) => e.t === "tool_result"))).toContain("Because");
    await c.turn(`<<write ${f} changeme>>`);
    expect(trace().filter((x) => x.permission === "write_file").at(-1)).toMatchObject({ allowed: true });
    expect(told().filter((x) => x.hook_event_name === "PostToolUse").at(-1)).toMatchObject({ tool_name: "Write", tool_input: { file_path: f, content: "changed" } });
    expect(reply(c.events)).toContain("PostToolUse:Write hook additional context: after Write");
    // agy says a subagent's id before the call's
    await c.turn("delegate");
    expect(told().filter((x) => x.hook_event_name === "PreToolUse" && x.agent_id).map((x) => [x.tool_name, x.agent_type])).toEqual([["Read", "research"], ["Read", "research"]]);
    hooked(EVENTS, { disableAllHooks: true });
    const n = told().length;
    await c.turn("hello");
    expect(told().length).toBe(n);
  }, 60_000);

  test("hooks: Stop keeps the turn going with its reason, at most 8 times", async () => {
    hooked(["Stop"]);
    const brain = (sid: string) => join(own, "brain", sid, ".system_generated", "logs");
    const c = open();
    await c.turn("hello");
    const sid = JSON.parse(readFileSync(join(HOME, "state", "gemini", "sessions", `${c.conv.id}.json`), "utf8")).geminiSessionId;
    const says = (text: string) => { mkdirSync(brain(sid), { recursive: true }); writeFileSync(join(brain(sid), "transcript_full.jsonl"), JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", content: text }) + "\n"); };
    says("echo: once");
    await c.turn("once");
    expect(reply(c.events).split("[told: Stop hook feedback:\nGo on]").length - 1).toBe(1);
    expect(rows(c.conv.id).filter((x) => x.isMeta).map((x) => x.message.content)).toEqual(["Stop hook feedback:\nGo on"]);
    says("echo: always");
    const from = c.events.length;
    await c.turn("always");
    expect(reply(c.events.slice(from)).split("[told: ").length - 1).toBe(8);
  }, 60_000);

  test("hooks: an asyncRewake hook wakes the chat, with no message of the person's", async () => {
    const flag = join(HOME, "woke");
    writeFileSync(join(HOME, ".claude", "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", asyncRewake: true, command: `[ -e ${flag} ] && exit 0; touch ${flag}; sleep 0.3; echo recall-now >&2; exit 2` }] }] } }));
    const c = open();
    await c.turn("hello");
    await c.until(() => c.results() === 2, "the woken turn");
    expect(trace().filter((x) => x.method === "session/prompt").at(-1).params.prompt.at(-1).text).toContain('Stop hook blocking error from command "Stop": recall-now');
    expect(c.events.filter((e) => e.t === "user").length).toBe(1);
    const shown = (await runner.replayTranscript(pathOf(c.conv.id))) as Ev[];
    expect(shown.filter((e) => e.t === "user" || e.t === "notice").length).toBe(1);
  }, 60_000);

  test("hook matchers, rules and sources follow Claude Code's", async () => {
    const { matches, ruleMatches, handlersOf } = await import("./provider-hooks");
    expect([matches("Edit|Write", "Write"), matches("Edit, Write", "Write"), matches("Edit", "MultiEdit"), matches("mcp__.*", "mcp__a__b"), matches("*", "x"), matches(undefined, "x")]).toEqual([true, true, false, true, true, true]);
    const rule = (r: string, command: string) => ruleMatches(r, "Bash", { command }, WORK);
    expect([rule("Bash(git *)", "cd x && git push"), rule("Bash(git push:*)", "git push"), rule("Bash(git *)", "digit x"), rule("Edit(*.ts)", "git x")]).toEqual([true, true, false, false]);
    expect([ruleMatches("Edit(*.ts)", "Edit", { file_path: join(WORK, "a", "b.ts") }, WORK), ruleMatches("Edit(src/**)", "Edit", { file_path: join(WORK, "a", "b.ts") }, WORK)]).toEqual([true, false]);
    const one = { type: "command", command: "one" }, config = join(HOME, "cfg"), at = join(HOME, "proj");
    for (const d of [config, join(at, ".claude"), join(HOME, "plug", "hooks"), join(config, "plugins")]) mkdirSync(d, { recursive: true });
    writeFileSync(join(config, "settings.json"), JSON.stringify({ enabledPlugins: { "p@x": true }, hooks: { Stop: [{ hooks: [one] }] } }));
    writeFileSync(join(at, ".claude", "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [one, { type: "command", command: "two" }, { type: "prompt", prompt: "x" }] }] } }));
    writeFileSync(join(config, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "p@x": [{ installPath: join(HOME, "plug") }] } }));
    writeFileSync(join(HOME, "plug", "hooks", "hooks.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/x" }] }] } }));
    expect(handlersOf("Stop", "", at, config).map((h) => [h.command, h.root])).toEqual([["one", undefined], ["two", undefined], ["${CLAUDE_PLUGIN_ROOT}/x", join(HOME, "plug")]]);
  });
  // #endregion

  test("a turn the engine starts by itself after a background command shows, is counted, and the next message waits for it", async () => {
    writeFileSync(join(HOME, ".claude", "settings.json"), "{}");
    const c = open();
    await c.turn("<<daemon 1500>>");
    expect(c.events.filter((e) => e.t === "tool_result")).toMatchObject([{ content: "Running in the background", isError: false }]);
    expect(c.conv.holdsWork()).toBe(true); // the idle sweep leaves the chat open
    await c.until(() => c.results() === 2, "the engine's own turn");
    expect(c.conv.holdsWork()).toBe(false);
    expect(reply(c.events)).toContain("it ended");
    expect(c.conv.busy).toBe(false);
    expect(rows(c.conv.id).filter((x) => x.message?.usage).at(-1).message.usage).toMatchObject({ input_tokens: 21, output_tokens: 3, cache_read_input_tokens: 2 });
    await c.turn("hello");
    expect(rows(c.conv.id).filter((x) => x.type === "user" && x.origin).length).toBe(2);
    const d = open();
    await d.turn("<<daemon 200>>");
    await d.until(() => reply(d.events).includes("it ended"), "the own turn's words");
    await d.turn("hello"); // sent while that turn runs
    await d.until(() => d.results() === 3 && !d.conv.busy, "both turns");
    // Stop ends one that hangs
    const e = open();
    await e.turn("<<daemon 100>> stuck");
    await e.until(() => reply(e.events).includes("it ended"), "the own turn's words");
    await e.conv.interrupt();
    for (let i = 0; e.results() < 2 && i < 150; i++) await Bun.sleep(100);
    expect([e.results(), e.conv.busy]).toEqual([2, false]);
    await e.turn("hello");
  }, 60_000);

  test("a text too long for agy's messages is saved whole, and the message says where to read on", async () => {
    const { shorten, whole, longWords } = await import("./plugins/gemini/long-message");
    const text = "zażółć gęślą jaźń\n".repeat(3000), dir = join(HOME, "messages"), sent = shorten(text, dir)!;
    expect(Buffer.byteLength(sent)).toBeLessThan(48_000);
    expect(sent).not.toContain("\ufffd");
    const at = Number(/ByteOffset (\d+)/.exec(sent)![1]);
    expect(sent.split("\n\n[Cut here")[0] + Buffer.from(text).subarray(at).toString()).toBe(text);
    expect(whole(sent)).toBe(text);
    expect([shorten("short", dir), longWords("short", dir)]).toEqual([null, null]);
  });
}
