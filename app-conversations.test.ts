// The chat list's pages (2026-12-31): folded workers filled a page of 40 and left the sidebar with a few rows.
// The route runs in a child process: the server modules read HOME once and keep what they read.
import { test, expect, afterAll } from "bun:test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";

const tmp = tmpTracker();
afterAll(tmp.clean);

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
interface Page { conversations: { sessionId: string; parent?: string; typed?: boolean; spawned?: boolean }[]; nextOffset: number; hasMore: boolean }

// Chats newest first. `parent` is the index of the chat that started one.
async function page(chats: { parent?: number; typed?: boolean; spawned?: boolean }[], limit: number): Promise<Page> {
  const home = tmp.dir("ct-convs-");
  const projects = join(home, ".claude", "projects"), repo = join(projects, "-repo");
  mkdirSync(repo, { recursive: true });
  const parents: Record<string, string> = {};
  chats.forEach((c, n) => {
    const at = new Date(Date.now() - n * 60_000).toISOString();
    writeFileSync(join(repo, id(n) + ".jsonl"), JSON.stringify({ type: "user", cwd: home, timestamp: at, message: { role: "user", content: "chat " + n }, ...(c.typed ? { origin: { kind: "human" } } : {}) }) + "\n");
    if (c.parent !== undefined) parents[id(n)] = id(c.parent);
  });
  writeFileSync(join(home, ".claude", "claude-app-triggers.json"), JSON.stringify({ triggers: [], parents }));
  writeFileSync(join(home, ".claude", "claude-app-spawned.json"), JSON.stringify(Object.fromEntries(chats.flatMap((c, n) => (c.spawned ? [[id(n), "w" + n]] : [])))));
  const script = `
    const { startSelfUsage } = await import("./self-usage.ts");
    const { appRoutes } = await import("./app-server");
    const h = process.env.HOME + "/.claude/";
    startSelfUsage({ file: h + "claude-app-triggers.json", transcript: () => null, chat: () => undefined, planUsage: () => null, tell: async () => null });
    const ctx = { allowed: () => true, cors: () => ({}), dataDir: h + "projects", historyHide: [], hideProjectDirs: [], mcpFile: h + "claude-app-mcp.json", favoritesFile: h + "fav.json", titlesFile: h + "titles.json", autoTitlesFile: h + "auto.json" };
    const res = await appRoutes(new Request("http://x/app/api/conversations?limit=${limit}"), "/app/api/conversations", ctx);
    await Bun.write(h + "page.json", await res.text());
    process.exit(0);
  `;
  const p = Bun.spawn([process.execPath, "-e", script], { cwd: import.meta.dir, env: { ...process.env, HOME: home }, stdout: "ignore", stderr: "pipe" });
  const err = await new Response(p.stderr).text();
  if (await p.exited) throw new Error(err);
  return Bun.file(join(home, ".claude", "page.json")).json();
}
const ids = (p: Page) => p.conversations.map((c) => c.sessionId).sort();

test("workers take no place in a page", async () => {
  // five workers of chat 5, then three chats of one's own
  const p = await page([...Array(5).fill({ parent: 5 }), {}, {}, {}], 2);
  expect(ids(p)).toEqual([0, 1, 2, 3, 4, 5, 6].map(id));
  expect(p.nextOffset).toBe(7);
  expect(p.hasMore).toBe(true);
}, 20_000);

test("a typed child takes a place", async () => {
  const p = await page([{ parent: 2, typed: true }, {}, {}], 2);
  expect(ids(p)).toEqual([0, 1].map(id));
  expect(p.conversations.find((c) => c.sessionId === id(0))?.typed).toBe(true);
}, 20_000);

test("the chats above a page's workers come with it", async () => {
  // a worker of a worker of chat 3, which lies behind the page
  const p = await page([{ parent: 2 }, {}, { parent: 3 }, {}], 1);
  expect(ids(p)).toEqual([0, 1, 2, 3].map(id));
  expect(p.nextOffset).toBe(2);
  expect(p.hasMore).toBe(true);
}, 20_000);

test("spawned with no recorded starter takes no place, unless it has workers", async () => {
  const p = await page([{ spawned: true }, { spawned: true }, { parent: 1 }, {}, {}], 2);
  expect(p.nextOffset).toBe(4);
  expect(p.conversations.filter((c) => c.spawned).map((c) => c.sessionId)).toEqual([id(0)]);
}, 20_000);
