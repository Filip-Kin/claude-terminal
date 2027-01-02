// GET /app/api/map-search: names of all branches and past chats, past what a stack holds. The route runs in a
// child process: the server modules read HOME once.
import { test, expect, afterAll } from "bun:test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";
import { searchByName, type SearchHit } from "./map-search";

const tmp = tmpTracker();
afterAll(tmp.clean);
const hit = (label: string, at = 0): SearchHit => ({ id: label, kind: "branch", label, group: "project:x", at });

test("rank: the whole name, its start, a word's start, anywhere; newest first; at most 20", () => {
  const all = [hit("rearmed", 9), hit("fix-arm", 1), hit("arm", 0), hit("arm-old", 2), hit("arm-new", 3), hit("other", 99)];
  expect(searchByName(all, "ARM").map((h) => h.label)).toEqual(["arm", "arm-new", "arm-old", "fix-arm", "rearmed"]);
  expect(searchByName(all, "new arm").map((h) => h.label)).toEqual(["arm-new"]);
  expect(searchByName(all, "  ")).toEqual([]);
  expect(searchByName(Array.from({ length: 50 }, (_, i) => hit(`arm-${i}`, i)), "arm")).toHaveLength(20);
});

test("the route finds a branch beyond the 200 of a stack, and a past chat; other users get 403", async () => {
  const home = tmp.dir("ct-search-", "/var/tmp"), proj = join(home, "proj"), state = join(home, "state"), memory = join(home, "memory");
  for (const d of [proj, state, memory, join(home, ".claude", "projects", "-repo")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(home, "roots.txt"), `${proj} ${home}/project-rules/coc-bot/CLAUDE.md\n`);
  const git = (args: string[], input?: string) => {
    const r = Bun.spawnSync(["git", "-C", proj, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdin: input === undefined ? "ignore" : Buffer.from(input) });
    if (r.exitCode) throw new Error(r.stderr.toString());
    return r.stdout.toString().trim();
  };
  git(["init", "-q", "-b", "main"]);
  git(["commit", "-q", "--allow-empty", "-m", "one"], undefined);
  const head = git(["rev-parse", "HEAD"]);
  const old = git(["commit-tree", "-m", "old", `${head}^{tree}`]);
  git(["update-ref", "--stdin"], Array.from({ length: 260 }, (_, i) => `create refs/heads/side-${i} ${head}\n`).join("") + `create refs/heads/zz-needle ${old}\n`);
  const chat = "00000000-0000-4000-8000-000000000007";
  writeFileSync(join(home, ".claude", "projects", "-repo", chat + ".jsonl"), JSON.stringify({ type: "user", cwd: proj, origin: { kind: "human" }, message: { role: "user", content: "needle in the haystack" } }) + "\n");
  const script = `
    const { appRoutes } = await import("./app-server");
    const h = process.env.HOME + "/.claude/";
    const ctx = { allowed: (req) => req.headers.get("Remote-User") === "filip", cors: () => ({}), dataDir: h + "projects", historyHide: [], hideProjectDirs: [], mcpFile: h + "claude-app-mcp.json", favoritesFile: h + "fav.json", titlesFile: h + "titles.json", autoTitlesFile: h + "auto.json", readsFile: h + "claude-app-reads.json",
      circles: { roots: h + "../roots.txt", state: h + "../state", memory: h + "../memory" }, defaultCwd: process.env.HOME };
    const get = async (q, user = "filip") => { const r = await appRoutes(new Request("http://x/app/api/map-search?q=" + q, { headers: { "Remote-User": user } }), "/app/api/map-search", ctx); return { status: r.status, body: r.status === 200 ? await r.json() : null }; };
    let found = await get("needle");
    for (let i = 0; i < 50 && found.body.results.length < 2; i++) { await Bun.sleep(200); found = await get("needle"); } // git is read behind the polls
    await Bun.write(h + "out.json", JSON.stringify({ found, other: await get("needle", "guest"), many: await get("side"), none: await get("") }));
    process.exit(0);
  `;
  const p = Bun.spawn([process.execPath, "-e", script], { cwd: import.meta.dir, env: { ...process.env, HOME: home }, stdout: "ignore", stderr: "pipe" });
  const err = await new Response(p.stderr).text();
  if (await p.exited) throw new Error(err);
  type Got = { status: number; body: { results: SearchHit[] } | null };
  const r = (await Bun.file(join(home, ".claude", "out.json")).json()) as { found: Got; other: Got; many: Got; none: Got };
  expect(r.found.body!.results.map((h) => [h.kind, h.label, h.group, h.id]).sort()).toEqual([
    ["branch", "zz-needle", "project:coc-bot", "branch:coc-bot:zz-needle"],
    ["past-chat", "needle in the haystack", "project:coc-bot", chat],
  ]);
  expect(r.many.body!.results).toHaveLength(20);
  expect(r.none.body).toEqual({ results: [] });
  expect(r.other.status).toBe(403);
}, 30_000);
