// Where the ration files are read from (ration.ts). A spent ration on the box once refused messages
// inside tests: the server read the box's file although the test had named its own folder.
import { test, expect, mock } from "bun:test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";

if (!process.env.CT_RATION_CHILD) {
  test("a spent ration in CT_RATION_DIR refuses a message (child process with its own HOME)", async () => {
    const tmp = tmpTracker();
    const home = tmp.dir("ct-ration-home-");
    writeFileSync(join(home, "ration.json"), JSON.stringify({
      computedAt: new Date().toISOString(),
      tracks: { weekly: { active: true, spent: true, remaining: -1, nextAtLabel: "03:00" }, fable: null },
    }));
    const p = Bun.spawn([process.execPath, "test", "./ration-dir.test.ts"], {
      cwd: import.meta.dir, stdout: "pipe", stderr: "pipe",
      env: { ...(process.env as Record<string, string>), HOME: home, CT_HOST_PLAN_DIR: join(home, "mirror"), CT_RATION_CHILD: "1", CT_RATION_DIR: home },
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    if (code !== 0) console.log(out, err);
    expect(code).toBe(0);
    expect(err).toContain("0 fail");
    tmp.clean();
  }, 60_000);

  test("the folder: the box's by default, none in a test run that names none", () => {
    const ask = (env: Record<string, string>) => {
      const base = { ...(process.env as Record<string, string>) };
      delete base.CT_RATION_DIR;
      delete base.NODE_ENV;
      return Bun.spawnSync([process.execPath, "-e", 'console.log((await import("./ration.ts")).rationDir())'], { cwd: import.meta.dir, env: { ...base, ...env } }).stdout.toString().trim();
    };
    expect(ask({})).toBe("/var/lib/claude-terminal/ration");
    expect(ask({ NODE_ENV: "test" })).toBe("/nonexistent/ration");
    expect(ask({ NODE_ENV: "test", CT_RATION_DIR: "/somewhere" })).toBe("/somewhere");
    expect(process.env.NODE_ENV).toBe("test"); // bun test sets it, and child processes get it
  });
} else {
  const HOME = process.env.HOME!;

  test("the spent weekly track refuses a message", async () => {
    const sent: unknown[] = []; // what reached Claude
    const sdk = await import("@anthropic-ai/claude-agent-sdk");
    mock.module("@anthropic-ai/claude-agent-sdk", () => ({
      ...sdk,
      query: ({ prompt }: { prompt: AsyncIterable<unknown> }) => {
        async function* run() { for await (const m of prompt) sent.push(m); }
        return Object.assign(run(), { close: () => {}, interrupt: async () => {}, setModel: async () => {}, applyFlagSettings: async () => {}, supportedModels: async () => [] });
      },
    }));
    mkdirSync(join(HOME, ".claude", "projects"), { recursive: true });
    const { appRoutes } = await import("./app-server");
    const ctx = { allowed: () => true, cors: () => ({}), dataDir: join(HOME, ".claude", "projects"), claudeDir: join(HOME, ".claude"), defaultCwd: HOME, historyHide: [], hideProjectDirs: [], downloadRoots: [], models: [], moreModels: [], mcpFile: join(HOME, ".claude", "claude-app-mcp.json"), titlesFile: join(HOME, "titles.json"), autoTitlesFile: join(HOME, "auto.json"), favoritesFile: join(HOME, "favs.json") } as unknown as Parameters<typeof appRoutes>[2];
    const post = async (path: string, body: Record<string, unknown>) => (await appRoutes(new Request("http://x" + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), path, ctx))!;
    const { id } = (await (await post("/app/api/start", { text: "hi", cid: "c1", human: true })).json()) as { id: string };
    const res = await post("/app/api/send", { id, text: "again", cid: "c2", human: true });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "Ration spent · next at 03:00" });
    expect(JSON.stringify(sent)).not.toContain("again");
    (await import("./app-runner")).discard(id);
  });
}
