import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SearchIndex, type IndexedChat, type SourceFile } from "./search-index";
import { findHitIndex, mergeTitleMatches } from "./app/search-match";
import { appRoutes, type AppCtx } from "./app-server";
import { metaLine } from "./chat-meta";

let dir = "", index: SearchIndex;
const projects = () => join(dir, "projects", "-home-x");
const file = (id: string) => join(projects(), id + ".jsonl");
const list = async (): Promise<SourceFile[]> => readdirSync(projects())
  .map((f) => ({ path: join(projects(), f), sessionId: f.slice(0, -6), project: "-home-x", mtime: statSync(join(projects(), f)).mtimeMs }))
  .sort((a, b) => b.mtime - a.mtime);
const user = (text: string) => JSON.stringify({ type: "user", cwd: "/home/x", message: { role: "user", content: text } }) + "\n";
const reply = (text: string) => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }, { type: "tool_use", name: "Bash", input: { command: "zebracommand" } }] } }) + "\n";
const all = (c: IndexedChat) => c.first ?? c.sessionId;
const found = (q: string) => index.messages(q, all, 40).map((h) => h.chat.sessionId);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "si-"));
  mkdirSync(projects(), { recursive: true });
  index = new SearchIndex(join(dir, "search.db"), { list, metaLine });
});
afterEach(() => { index.close(); rmSync(dir, { recursive: true, force: true }); });

test("a word beginning finds the word, all words are needed, the snippet shows it", async () => {
  writeFileSync(file("chat-0001"), user("Intro " + "x ".repeat(100)) + reply("Where the money goes: the plan") + reply("money again"));
  await index.sync();
  const [hit] = index.messages("mon", all, 40);
  expect(hit!.chat.sessionId).toBe("chat-0001");
  expect(hit!.count).toBe(2);
  expect(hit!.snippet.toLowerCase()).toContain("money");
  expect(found("money pla")).toEqual(["chat-0001"]);
  expect(found("money absent")).toEqual([]);
  expect(found("oney")).toEqual([]);
  expect(found("zebracommand")).toEqual([]); // tool input is not message text
  expect(index.progress()).toBeNull();
});

test("appended lines are picked up, the earlier ones are not doubled", async () => {
  writeFileSync(file("chat-0001"), user("alpha"));
  await index.sync();
  appendFileSync(file("chat-0001"), reply("bravo alpha"));
  await index.sync();
  expect(found("bravo")).toEqual(["chat-0001"]);
  expect(index.messages("alpha", all, 40)[0]!.count).toBe(2);
});

test("a cut or rewritten file is read again from the start", async () => {
  writeFileSync(file("chat-0001"), user("alpha " + "long ".repeat(100)) + reply("bravo"));
  await index.sync();
  writeFileSync(file("chat-0001"), user("charlie"));
  await index.sync();
  expect(found("bravo")).toEqual([]);
  expect(found("alpha")).toEqual([]);
  expect(found("charlie")).toEqual(["chat-0001"]);
  expect(index.chats()[0]!.first).toBe("charlie");
});

test("a deleted chat leaves the results at once and the index at the next run", async () => {
  writeFileSync(file("chat-0001"), user("alpha"));
  writeFileSync(file("chat-0002"), user("alpha"));
  await index.sync();
  rmSync(file("chat-0001"));
  expect(found("alpha")).toEqual(["chat-0002"]);
  await index.sync();
  expect(index.chats().map((c) => c.sessionId)).toEqual(["chat-0002"]);
});

test("query characters are never read as syntax", async () => {
  writeFileSync(file("chat-0001"), user('say "hello" to a-b (now) * NEAR OR'));
  await index.sync();
  for (const q of ['"', "*", "-", "(", ")", '""', 'a"b', "-hello", "hello*", "(now", "NEAR(", "OR AND NOT", "body:hello", "^x"]) expect(() => found(q)).not.toThrow();
  expect(found('"hello" (now')).toEqual(["chat-0001"]);
  expect(found("a-b")).toEqual(["chat-0001"]);
});

test("hidden tags are not indexed, accents fold", async () => {
  writeFileSync(file("chat-0001"), user("Zólw café\n<turn-context>secretword</turn-context>"));
  await index.sync();
  expect(found("secretword")).toEqual([]);
  expect(found("cafe")).toEqual(["chat-0001"]);
  expect(index.messages("cafe", all, 40)[0]!.snippet).toContain("café");
});

test("the index survives a reopen and a damaged file", async () => {
  writeFileSync(file("chat-0001"), user("alpha"));
  await index.sync();
  index.close();
  index = new SearchIndex(join(dir, "search.db"), { list, metaLine });
  expect(index.progress()).toBeNull();
  expect(found("alpha")).toEqual(["chat-0001"]);
  index.close();
  writeFileSync(join(dir, "bad.db"), "not a database ".repeat(500));
  index = new SearchIndex(join(dir, "bad.db"), { list, metaLine });
  expect(index.progress()).toBe(0);
  await index.sync();
  expect(found("alpha")).toEqual(["chat-0001"]);
});

test("the route finds a chat by title and by message far down the list", async () => {
  // shaped like the fault: the chat is the 500th newest, the sidebar has loaded 40
  for (let i = 0; i < 520; i++) {
    const id = `chat-${String(i).padStart(4, "0")}`;
    writeFileSync(file(id), user(i === 499 ? "Money plan update" : `other ${i}`));
    const t = new Date(Date.UTC(2026, 0, 30) - i * 60_000);
    utimesSync(file(id), t, t);
  }
  const state = (n: string) => join(dir, n);
  const ctx: AppCtx = {
    allowed: () => true, cors: () => ({}), publicDir: dir, dataDir: join(dir, "projects"), historyHide: [], hideProjectDirs: [], defaultCwd: dir, downloadRoots: [], models: [], moreModels: [],
    favoritesFile: state("fav.json"), titlesFile: state("titles.json"), readsFile: state("reads.json"), autoTitlesFile: state("auto.json"), mcpFile: state("mcp.json"), claudeDir: dir,
    searchDb: state("route.db"),
  };
  const get = async (q: string) => {
    const res = await appRoutes(new Request("http://x/app/api/search?q=" + encodeURIComponent(q)), "/app/api/search", ctx);
    return await res!.json() as { titles: { sessionId: string; title: string }[]; results: { sessionId: string; snippet: string; count: number }[]; indexing?: boolean };
  };
  let d = await get("mon");
  for (let i = 0; i < 200 && d.indexing; i++) { await Bun.sleep(50); d = await get("mon"); }
  expect(d.indexing).toBeUndefined();
  expect(d.titles.map((t) => [t.sessionId, t.title])).toEqual([["chat-0499", "Money plan update"]]);
  expect(d.results.map((r) => [r.sessionId, r.count])).toEqual([["chat-0499", 1]]);
}, 30_000);

test("loaded and server title matches merge; a server without titles changes nothing", () => {
  const row = (sessionId: string, title: string, mtime: number) => ({ sessionId, title, mtime });
  const loaded = [row("a", "Money a", 1), row("b", "Other", 5), row("c", "money c", 3)];
  expect(mergeTitleMatches(loaded, [], "mon").map((c) => c.sessionId)).toEqual(["a", "c"]);
  expect(mergeTitleMatches(loaded, [row("a", "Money a", 1), row("z", "Money z", 9), row("y", "stale", 9)], "mon").map((c) => c.sessionId)).toEqual(["z", "c", "a"]);
});

test("the jump takes the block that holds the hit", () => {
  expect(findHitIndex(["a common thing", "the money"], "mon")).toBe(1);
  expect(findHitIndex(["plan only", "money for the plan"], "money pla")).toBe(1);
  expect(findHitIndex(["intro.Money plan"], "money plan")).toBe(0);
  expect(findHitIndex(["nothing"], "mon")).toBe(-1);
});
