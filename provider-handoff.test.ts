// A chat carried over to another provider. The routes run in a child process with its own HOME
// (the server reads under os.homedir(), fixed at start), with the fake-llm fixture as the other provider
// and the Agent SDK's query() replaced, so both directions run without a model.
import { test, expect, mock } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";
import { contextText, copiedEvents, HANDOFF_MAX } from "./provider-handoff";
import type { AppEvent } from "./app-runner";

if (!process.env.CT_HANDOFF_CHILD) {
  test("the copied context: tool calls one line each, images left out, the oldest turns cut at the limit", () => {
    const text = contextText([
      { t: "user", text: "Attached files:\n/a/photo.PNG\n/a/notes.txt\n\nlook" },
      { t: "tool_use", id: "t1", name: "Bash", input: { command: "ls\n-l" } },
      { t: "tool_result", id: "t1", content: "a long listing", isError: false },
      { t: "text", text: "done" },
    ]);
    expect(text).toBe('User: Attached files:\n[image left out]\n/a/notes.txt\n\nlook\n\n[tool Bash: {"command":"ls\\n-l"}]\n\nAssistant: done');
    const turns: AppEvent[] = Array.from({ length: 10 }, (_, i): AppEvent => ({ t: "user", text: `turn ${i} ${"x".repeat(60_000)}` }));
    const cut = contextText(turns);
    expect(cut.length).toBeLessThan(HANDOFF_MAX + 100);
    expect(cut).toStartWith("[4 earlier turns left out: too long]\n\nUser: turn 4 ");
    expect(cut).toContain("turn 9 ");
    const one = contextText([{ t: "user", text: "old" }, { t: "user", text: `${"y".repeat(HANDOFF_MAX + 5)}END` }]);
    expect(one).toStartWith("[1 earlier turn left out: too long]\n\n[start of this turn left out: too long]\n\n");
    expect(one).toEndWith("END");
    // an open question and ids are not copied
    expect(copiedEvents([{ t: "user", text: "a", uuid: "u1", cid: "c" }, { t: "ask", askId: "q", question: "?", options: [] }, { t: "model", model: "m" }]))
      .toEqual([{ t: "user", text: "a", copied: true }]);
    const once = copiedEvents([{ t: "text", text: "hi" }], "Gemini");
    expect(copiedEvents([...once, { t: "text", text: "yo" }], "Claude").map((e) => e.by)).toEqual(["Gemini", "Claude"]);
  });

  test("handoff routes (child process with its own HOME)", async () => {
    const tmp = tmpTracker();
    const home = tmp.dir("ct-handoff-home-");
    const p = Bun.spawn([process.execPath, "test", "./provider-handoff.test.ts"], {
      cwd: import.meta.dir, stdout: "pipe", stderr: "pipe",
      env: { ...(process.env as Record<string, string>), HOME: home, CT_HOST_PLAN_DIR: join(home, "mirror"), CT_HANDOFF_CHILD: "1", CT_RATION_DIR: home },
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) console.log(out, err);
    expect(code).toBe(0);
    expect(err).toContain("0 fail");
    tmp.clean();
  }, 60_000);
} else {
  const HOME = process.env.HOME!;
  test("Claude to another provider and back: a new chat, the turns copied, the source untouched", async () => {
    const sent: string[] = []; // what reached the Claude engine
    const sdk = await import("@anthropic-ai/claude-agent-sdk");
    mock.module("@anthropic-ai/claude-agent-sdk", () => ({
      ...sdk,
      query: ({ prompt, options }: { prompt: AsyncIterable<{ message: { content: unknown } }>; options: { sessionId?: string; resume?: string } }) => {
        const sid = options.resume ?? options.sessionId;
        async function* run() {
          yield { type: "system", subtype: "init", session_id: sid, cwd: HOME, model: "claude-haiku-4-5", tools: [], mcp_servers: [] };
          for await (const u of prompt) {
            const text = JSON.stringify(u.message.content);
            sent.push(text);
            yield { type: "result", subtype: text.includes("please fail") && !text.includes("again") ? "error_during_execution" : "success", session_id: sid, duration_ms: 1, total_cost_usd: 0, usage: {}, modelUsage: {} };
          }
        }
        return Object.assign(run(), { close: () => {}, interrupt: async () => {}, setModel: async () => {} });
      },
    }));

    const { loadPlugins, providerTranscriptRoots } = await import("./plugins");
    await loadPlugins({ pluginDirs: [join(import.meta.dir, "plugin-fixtures")], pluginsDisabled: ["gemini"], plugins: { "fake-llm": { delayMs: 300 } } }, join(HOME, "no-repo"), join(HOME, "state"));
    const { appRoutes } = await import("./app-server");
    const runner = await import("./app-runner");
    const data = join(HOME, ".claude", "projects");
    const ctx = { allowed: () => true, cors: () => ({}), dataDir: data, claudeDir: join(HOME, ".claude"), defaultCwd: HOME, historyHide: [], hideProjectDirs: [], downloadRoots: [], models: [], moreModels: [], mcpFile: join(HOME, ".claude", "claude-app-mcp.json"), titlesFile: join(HOME, "titles.json"), autoTitlesFile: join(HOME, "auto.json"), favoritesFile: join(HOME, "favs.json") } as unknown as Parameters<typeof appRoutes>[2];
    const call = async (method: string, path: string, body?: unknown) => {
      const res = (await appRoutes(new Request("http://x" + path, { method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) }), path.split("?")[0], ctx))!;
      return { status: res.status, body: (await res.json()) as any };
    };
    const view = async (id: string) => (await call("GET", `/app/api/conversation/${id}`)).body;
    const users = (events: any[]) => events.filter((e) => e.t === "user").map((e) => [e.text, !!e.copied]);
    const finished = async (id: string) => { for (let i = 0; i < 200 && (!runner.get(id) || runner.get(id)!.busy); i++) await Bun.sleep(25); expect(runner.get(id)!.busy).toBe(false); };

    // a Claude chat on disk
    const source = "aaaaaaaa-0000-4000-8000-000000000001";
    mkdirSync(join(data, "-w"), { recursive: true });
    const file = join(data, "-w", `${source}.jsonl`);
    const line = (o: object) => JSON.stringify({ sessionId: source, cwd: HOME, timestamp: "2026-12-25T10:00:00Z", entrypoint: "sdk-ts", ...o });
    writeFileSync(file, [line({ type: "user", uuid: "u1", message: { role: "user", content: "the password word is heron" } }),
      line({ type: "assistant", uuid: "a1", message: { id: "m1", role: "assistant", model: "claude-haiku-4-5", content: [{ type: "text", text: "noted, heron" }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "true" } }] } })].join("\n") + "\n");
    const before = readFileSync(file, "utf8");

    expect((await call("POST", "/app/api/handoff", { id: source, model: "claude-sonnet-5-5" })).status).toBe(400);
    const made = (await call("POST", "/app/api/handoff", { id: source, model: "fake-1" })).body;
    expect(made).toMatchObject({ cwd: HOME, model: "fake-1", title: "the password word is heron" });
    let shown = await view(made.id);
    expect(users(shown.events)).toEqual([["the password word is heron", true]]);
    expect(shown).toMatchObject({ title: made.title, modelChoice: "fake-1" });
    expect((await call("GET", "/app/api/conversations")).body.conversations.map((c: any) => c.sessionId)).toContain(made.id);
    expect(providerTranscriptRoots().flatMap((r) => (existsSync(r) ? readdirSync(r) : []))).toEqual([]); // nothing sent yet

    // the first message carries the turns, the next one does not
    expect((await call("POST", "/app/api/start", { resume: made.id, model: "fake-1", text: "which word?", cid: "c1", human: true })).body.id).toBe(made.id);
    for (let i = 0; i < 100 && !runner.get(made.id)!.busy; i++) await Bun.sleep(5);
    expect((await call("POST", "/app/api/handoff", { id: made.id, model: "claude-haiku-4-5" }))).toEqual({ status: 409, body: { error: "Answer still running" } });
    await finished(made.id);
    expect((await call("POST", "/app/api/send", { id: made.id, text: "second", cid: "c2", human: true })).status).toBe(200);
    await finished(made.id);
    const root = providerTranscriptRoots()[0];
    const written = readFileSync(join(root, readdirSync(root)[0], `${made.id}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((o) => o.type === "user").map((o) => o.message.content as string);
    expect(written[0]).toStartWith(`<prior-conversation from="${source}">`);
    for (const part of ["User: the password word is heron", "Assistant: noted, heron", "[tool Bash:", "which word?"]) expect(written[0]).toContain(part);
    expect(written[1]).not.toContain("prior-conversation");
    shown = await view(made.id);
    expect(users(shown.events).map(([t, c]) => [String(t).split("\n")[0], c])).toEqual([["the password word is heron", true], ["which word?", false], ["second", false]]);
    expect(readFileSync(file, "utf8")).toBe(before);

    // and back to Claude, from the carried-over chat: everything so far goes along; a failed turn sends it again
    const answered = async (n: number) => { for (let i = 0; i < 200 && sent.length < n; i++) await Bun.sleep(25); await Bun.sleep(50); await finished(back.id); };
    const back = (await call("POST", "/app/api/handoff", { id: made.id, model: "claude-haiku-4-5" })).body;
    expect(users((await view(back.id)).events).every(([, copied]) => copied)).toBe(true);
    await call("POST", "/app/api/start", { resume: back.id, text: "please fail", cid: "c3", human: true });
    await answered(1);
    await call("POST", "/app/api/send", { id: back.id, text: "again", cid: "c4", human: true });
    await answered(2);
    await call("POST", "/app/api/send", { id: back.id, text: "third", cid: "c5", human: true });
    await answered(3);
    expect(sent.map((s) => s.includes("prior-conversation"))).toEqual([true, true, false]);
    for (const part of ["the password word is heron", "which word?", "echo: "]) expect(sent[0]).toContain(part);

    // deleted like any chat, before and after it has a transcript
    expect((await call("POST", "/app/api/delete", { id: back.id })).status).toBe(200);
    expect((await call("GET", `/app/api/conversation/${back.id}`)).status).toBe(404);
  }, 30_000);
}
