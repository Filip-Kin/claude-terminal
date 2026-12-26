// The setup dialog's trigger and memory, the setup message, the two files a setup chat may write, and
// the routes. The routes run in a child process with its own HOME, with the fake-llm fixture as provider.
import { test, expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";
import { setupMessage, setupNeeded, setupStore } from "./provider-setup";
import { providerInstructions } from "./provider-instructions";
import { needsApproval, type GateCall } from "./plugins";

if (!process.env.CT_SETUP_CHILD) {
  const tmp = tmpTracker();

  test("offered only with neither instruction file and no answer; an answer is kept per provider", () => {
    const config = tmp.dir("ct-setup-"), state = join(config, "state.json");
    let store = setupStore(state);
    expect(setupNeeded("gemini", store.answered("gemini"), config)).toBe(true);
    store.answer("gemini", "skip");
    store.addChat("c1", "gemini");
    store = setupStore(state); // a restart
    expect([store.answered("gemini"), store.answered("codex"), store.chatProvider("c1"), store.chatProvider("c2")]).toEqual([true, false, "gemini", undefined]);
    expect(setupNeeded("gemini", store.answered("gemini"), config)).toBe(false);
    writeFileSync(join(config, "GEMINI.md"), "x");
    expect([setupNeeded("gemini", false, config), setupNeeded("codex", false, config)]).toEqual([false, true]);
    writeFileSync(join(config, "AGENTS.md"), "x");
    expect(setupNeeded("codex", false, config)).toBe(false);
  });

  test("the setup message: the owner's template with its places filled", () => {
    const text = setupMessage("gemini", "Gemini", ["Line one", "Line two"], "/c $& x");
    expect(text).toStartWith("You are setting up Gemini for this person. Claude already works here");
    expect(text).toContain('1. /c $& x/CLAUDE.md, and every file it includes');
    expect(text).toContain("1. /c $& x/AGENTS.md: rules that fit any model.");
    expect(text).toContain("2. /c $& x/GEMINI.md: everything specific to you");
    expect(text).toContain("never edited from a Gemini chat.");
    expect(text).toContain("Run nothing they describe.\n\nList a folder before you read from it. Never guess a file name.\nDo not read the rule files or hook scripts yourself. Each subagent reads its group and returns one table: source file, rule or hook in one line, verdict, reworded text if any.\nWork from those tables. Open a source file yourself only to settle a row a subagent marked unsure.\n\nUse subagents");
    expect(text).not.toMatch(/until you have read|, read the script it runs/);
    expect(text).toContain('but do not sort them: see "Project rules" below.');
    expect(text).toContain("(CLAUDE.md with its includes; each rule folder; the hooks with their scripts)");
    expect(text).toContain("change no settings.\n\nProject rules\nRules that belong to one project apply only while you work in that project. Never include or copy them into /c $& x/AGENTS.md. Write one line in /c $& x/GEMINI.md:");
    expect(text).toContain('with this reason.\n\nWhat to write\n');
    expect(text).toContain('with a line "@<path>" on its own');
    expect(text).toEndWith("Stop there. The person can ask for changes in this chat.\nLine one\nLine two");
    expect(text).not.toMatch(/\{(family|configDir|sharedFile|familyFile|extra)\}/);
    expect(setupMessage("codex", "Codex", [], "/c")).toEndWith("The person can ask for changes in this chat.");
  });

  test("every provider chat is told where a new rule goes", () => {
    const config = tmp.dir("ct-setup-rules-");
    const { text } = providerInstructions("gemini", config, () => {}, config);
    expect(text).toContain(`A new or changed rule goes into ${join(config, "AGENTS.md")} when it fits any model, else into ${join(config, "GEMINI.md")}. Claude's own instruction file is not edited from here.`);
  });

  test("cards on: a setup chat writes its two files without one, and nothing else", () => {
    const config = tmp.dir("ct-setup-write-"), cwd = tmp.dir("ct-setup-cwd-");
    const { access } = providerInstructions("gemini", cwd, () => {}, config);
    const write = (file_path: string): GateCall => ({ id: "w", name: "Write", kind: "edit", input: { file_path } });
    const setup = { ...access, writable: [join(config, "AGENTS.md"), join(config, "GEMINI.md")] };
    expect(needsApproval(write(join(config, "AGENTS.md")), cwd, access)).toBe(true);
    expect(needsApproval(write(join(config, "AGENTS.md")), cwd, setup)).toBe(false);
    expect(needsApproval(write(join(config, "GEMINI.md")), cwd, setup)).toBe(false);
    for (const other of ["CLAUDE.md", "settings.json", "AGENTS.md.bak"]) expect(needsApproval(write(join(config, other)), cwd, setup)).toBe(true);
    writeFileSync(join(config, "CLAUDE.md"), "x");
    symlinkSync(join(config, "CLAUDE.md"), join(config, "GEMINI.md")); // a link out is not the file
    expect(needsApproval(write(join(config, "GEMINI.md")), cwd, setup)).toBe(true);
  });

  test("setup routes (child process with its own HOME)", async () => {
    const home = tmp.dir("ct-setup-home-");
    const env: Record<string, string> = { ...(process.env as Record<string, string>), HOME: home, CT_HOST_PLAN_DIR: join(home, "mirror"), CT_SETUP_CHILD: "1", CT_RATION_DIR: home };
    delete env.CLAUDE_CONFIG_DIR;
    const p = Bun.spawn([process.execPath, "test", "./provider-setup.test.ts"], { cwd: import.meta.dir, stdout: "pipe", stderr: "pipe", env });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) console.log(out, err);
    expect(code).toBe(0);
    expect(err).toContain("0 fail");
    tmp.clean();
  }, 60_000);
} else {
  const HOME = process.env.HOME!;
  test("skip is remembered; start, from Settings too, opens a chat with the built-in message", async () => {
    const { loadPlugins, providerTranscriptRoots } = await import("./plugins");
    await loadPlugins({ pluginDirs: [join(import.meta.dir, "plugin-fixtures")], pluginsDisabled: ["gemini"], plugins: { "fake-llm": { delayMs: 50 } } }, join(HOME, "no-repo"), join(HOME, "state"));
    const { appRoutes } = await import("./app-server");
    const runner = await import("./app-runner");
    mkdirSync(join(HOME, ".claude", "projects"), { recursive: true });
    const ctx = { allowed: () => true, cors: () => ({}), dataDir: join(HOME, ".claude", "projects"), claudeDir: join(HOME, ".claude"), defaultCwd: "/w/setup", historyHide: [], hideProjectDirs: [], downloadRoots: [], models: [], moreModels: [], mcpFile: join(HOME, ".claude", "claude-app-mcp.json"), titlesFile: join(HOME, "titles.json"), autoTitlesFile: join(HOME, "auto.json"), favoritesFile: join(HOME, "favs.json") } as unknown as Parameters<typeof appRoutes>[2];
    const call = async (method: string, path: string, body?: unknown) => {
      const res = (await appRoutes(new Request("http://x" + path, { method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) }), path.split("?")[0], ctx))!;
      return { status: res.status, body: (await res.json()) as any };
    };
    const row = async () => (await call("GET", "/app/api/setup?provider=fake-llm")).body.providers[0];
    expect(await row()).toEqual({ id: "fake-llm", label: "Fake", model: { id: "fake-1", label: "Fake 1" }, needed: true });
    expect((await call("POST", "/app/api/setup", { provider: "fake-llm" })).status).toBe(400);
    expect((await call("POST", "/app/api/setup", { provider: "nope", answer: "skip" })).status).toBe(400);
    expect((await call("POST", "/app/api/setup", { provider: "fake-llm", answer: "skip" })).body).toEqual({ ok: true });
    expect((await row()).needed).toBe(false);
    expect(JSON.parse(readFileSync(join(HOME, ".claude", "claude-app-provider-setup.json"), "utf8")).answered).toEqual({ "fake-llm": "skip" });
    expect(providerTranscriptRoots().flatMap((r) => (existsSync(r) ? readdirSync(r) : []))).toEqual([]); // skip opens nothing

    const made = (await call("POST", "/app/api/setup", { provider: "fake-llm", answer: "start" })).body; // the Settings button
    expect(made.model).toBe("fake-1");
    const root = providerTranscriptRoots()[0];
    const transcript = () => (existsSync(root) ? readdirSync(root).map((d) => join(root, d, `${made.id}.jsonl`)).find((f) => existsSync(f)) : undefined);
    for (let i = 0; i < 200 && (!transcript() || runner.get(made.id)?.busy !== false); i++) await Bun.sleep(25);
    const first = JSON.parse(readFileSync(transcript()!, "utf8").split("\n")[0]).message.content as string;
    expect(first).toContain(setupMessage("fake-llm", "Fake"));
    const convs = (await call("GET", "/app/api/conversations")).body.conversations;
    expect(convs.map((c: any) => [c.sessionId, c.title])).toEqual([[made.id, "Fake setup"]]);

    // a resume that names no model (a restart wake) runs on the chat's model, not the engine's default
    runner.discard(made.id);
    expect((await call("POST", "/app/api/start", { resume: made.id, text: "again" })).status).toBe(200);
    expect(runner.get(made.id)!.model).toBe("fake-1");
  }, 20_000);
}
