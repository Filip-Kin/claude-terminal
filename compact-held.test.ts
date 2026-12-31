// A person's message sent during a compaction: the server holds it, every screen shows it, and it goes on
// when the compaction ends, with no page open. A child process with a temporary HOME and a stubbed query().
import { test, expect, mock } from "bun:test";
import { mkdirSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";

if (!process.env.CT_COMPACT_CHILD) {
  test("messages during a compaction (child process with its own HOME)", async () => {
    const tmp = tmpTracker();
    const home = tmp.dir("ct-compact-home-");
    const p = Bun.spawn([process.execPath, "test", "./compact-held.test.ts"], {
      cwd: import.meta.dir, stdout: "pipe", stderr: "pipe",
      env: { ...(process.env as Record<string, string>), HOME: home, CT_HOST_PLAN_DIR: join(home, "mirror"), CT_COMPACT_CHILD: "1", CT_RATION_DIR: home },
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) console.log(out, err);
    expect(code).toBe(0);
    expect(err).toContain("0 fail");
    tmp.clean();
  }, 60_000);
} else {
  const HOME = process.env.HOME!;
  type Ev = { t: string; text?: string; cid?: string; held?: boolean; wait?: string; released?: boolean; ranOn?: unknown };

  test("held during the compaction, sent once when it ends, also when it fails", async () => {
    const got: string[] = []; // what reached Claude, in order
    let step: (m: Record<string, unknown> | null) => void = () => {};
    const sdk = await import("@anthropic-ai/claude-agent-sdk");
    mock.module("@anthropic-ai/claude-agent-sdk", () => ({
      ...sdk,
      query: ({ prompt, options }: { prompt: AsyncIterable<{ message: { content: unknown } }>; options: { cwd?: string; sessionId?: string; resume?: string } }) => {
        const control = { close: () => {}, interrupt: async () => {}, setModel: async () => {}, applyFlagSettings: async () => {}, supportedModels: async () => [] };
        if (!options.cwd) return control;
        const sid = options.resume ?? options.sessionId;
        async function* run() {
          yield { type: "system", subtype: "init", session_id: sid, cwd: HOME, model: "claude-opus-5-6", tools: [], mcp_servers: [] };
          for await (const m of prompt) {
            const c = m.message.content, text = typeof c === "string" ? c : JSON.stringify(c);
            got.push(/first|second|third|fourth|long|\/compact/.exec(text)?.[0] ?? "?");
            // "long" and "/compact" stay open: the test plays the messages, null ends the turn
            if (/long|\/compact/.test(text)) for (;;) { const x = await new Promise<Record<string, unknown> | null>((r) => (step = r)); if (!x) break; yield { session_id: sid, ...x }; }
            yield { type: "result", subtype: "success", session_id: sid, duration_ms: 1, total_cost_usd: 0, usage: {}, modelUsage: {} };
          }
        }
        return Object.assign(run(), control);
      },
    }));
    mkdirSync(join(HOME, ".claude", "projects"), { recursive: true });
    const { appRoutes } = await import("./app-server");
    const runner = await import("./app-runner");
    const ctx = { allowed: () => true, cors: () => ({}), dataDir: join(HOME, ".claude", "projects"), claudeDir: join(HOME, ".claude"), defaultCwd: HOME, historyHide: [], hideProjectDirs: [], downloadRoots: [], models: [], moreModels: [], mcpFile: join(HOME, ".claude", "claude-app-mcp.json"), titlesFile: join(HOME, "titles.json"), autoTitlesFile: join(HOME, "auto.json"), favoritesFile: join(HOME, "favs.json") } as unknown as Parameters<typeof appRoutes>[2];
    const call = async (method: string, path: string, body?: unknown) => (await (await appRoutes(new Request("http://x" + path, { method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) }), path.split("?")[0]!, ctx))!.json()) as Record<string, unknown> & { id: string; events: Ev[] };
    const until = async (check: () => boolean) => { for (let i = 0; !check() && i < 300; i++) await Bun.sleep(10); expect(check()).toBe(true); };
    const play = async (m: Record<string, unknown> | null) => { await Bun.sleep(20); step(m); await Bun.sleep(20); };
    const boundary = { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 100, post_tokens: 10, duration_ms: 5 } };
    const compacting = { type: "system", subtype: "status", status: "compacting" };

    const id = (await call("POST", "/app/api/start", { text: "long", cid: "c1", human: true })).id;
    await until(() => got.length === 1);
    const conv = runner.get(id)!;
    const log = () => (conv as unknown as { log: Ev[] }).log;
    const send = (text: string, cid: string) => call("POST", "/app/api/send", { id, text, cid, human: true });

    // automatic, inside a turn; no page is connected at any time
    await play(compacting);
    await send("first", "m1"); await send("second", "m2");
    expect(got).toEqual(["long"]);
    expect(conv.heldMessages().map((m) => m.text)).toEqual(["first", "second"]);
    // a page that opens the chat now shows both
    expect((await call("GET", `/app/api/conversation/${id}`)).events.filter((e) => e.held).map((e) => [e.text, e.wait])).toEqual([["first", "compact"], ["second", "compact"]]);
    // a restart now sends them after it
    expect(runner.wakeSnapshot().find((w) => w.convId === id)?.held?.length).toBe(2);
    await play(boundary);
    expect(conv.heldMessages()).toEqual([]);
    const after = log().slice(log().findIndex((e) => e.t === "compact"));
    expect(after.filter((e) => e.t === "user").map((e) => [e.text, e.cid, e.released, e.ranOn])).toEqual([["first", "m1", true, undefined], ["second", "m2", true, undefined]]);
    await play(null);
    await until(() => got.length === 3 && !conv.busy);
    expect(got).toEqual(["long", "first", "second"]);

    // the button, on an idle chat, and it fails: the message goes out all the same
    await call("POST", "/app/api/compact", { id });
    await send("third", "m3");
    expect(conv.heldMessages().map((m) => m.text)).toEqual(["third"]);
    await play(compacting);
    await play({ type: "system", subtype: "status", status: null, compact_result: "failed", compact_error: "x" });
    expect(conv.heldMessages()).toEqual([]);
    await play(null);
    await until(() => got.length === 5 && !conv.busy);
    expect(got.slice(3)).toEqual(["/compact", "third"]);

    // no compaction: nothing is held
    await send("fourth", "m4");
    await until(() => got.at(-1) === "fourth");
    expect(log().filter((e) => e.t === "user" && e.text === "fourth" && !e.held).length).toBe(1);
    process.exitCode = 0;
  }, 30_000);
}
