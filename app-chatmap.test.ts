// The chat map's route and its traffic log. They run in a child process: the server modules read HOME
// once and keep what they read.
import { test, expect, afterAll } from "bun:test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";

const tmp = tmpTracker();
afterAll(tmp.clean);

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
interface Result {
  map: { circles: { id: string; name: string; root: string; notes: { file: string; name: string; description: string }[] }[]; nodes: { id: string; name: string; title: string; open: boolean; parent: string | null; typed: boolean; circle: string; past?: boolean; tail?: { lines: string[] } }[]; edges: { from: string; to: string }[]; now: number };
  open: Result["map"]; block: { id: string; cwd: string; block: string } | null; unknown: unknown;
  kept: number; first: number; recent: number;
}

test("traffic window and ring cap; every edge end and parent is a node", async () => {
  const home = tmp.dir("ct-map-");
  const proj = tmp.dir("ct-map-proj-");
  const memory = join(home, "memory"), state = join(home, "state");
  mkdirSync(memory, { recursive: true }); mkdirSync(state, { recursive: true });
  writeFileSync(join(home, "roots.txt"), `${proj} ${home}/project-rules/coc-bot/CLAUDE.md\n`);
  writeFileSync(join(memory, "project_coc_bot.md"), "---\nname: coc\ndescription: the bot\n---\nBODY");
  const projects = join(home, ".claude", "projects"), repo = join(projects, "-repo");
  mkdirSync(repo, { recursive: true });
  // chat 0 started 1, 1 started 2. Chat 3 has no transcript. Chat 4 is nobody's parent and in no edge.
  writeFileSync(join(state, id(0)), `root:${proj}\n`);
  for (const n of [0, 1, 2, 4]) writeFileSync(join(repo, id(n) + ".jsonl"), JSON.stringify({ type: "user", cwd: home, message: { role: "user", content: "chat " + n }, ...(n === 0 ? { origin: { kind: "human" } } : {}) }) + "\n");
  writeFileSync(join(home, ".claude", "claude-app-triggers.json"), JSON.stringify({ triggers: [], parents: { [id(1)]: id(0), [id(2)]: id(1), [id(3)]: id(9) } }));
  writeFileSync(join(home, ".claude", "claude-app-spawned.json"), JSON.stringify({ [id(2)]: "worker-two" }));
  const script = `
    const { startSelfUsage } = await import("./self-usage.ts");
    const { chatMap } = await import("./app-server");
    const chats = await import("./chats.ts");
    const h = process.env.HOME + "/.claude/";
    startSelfUsage({ file: h + "claude-app-triggers.json", transcript: () => null, chat: () => undefined, planUsage: () => null, tell: async () => null });
    const ctx = { allowed: () => true, cors: () => ({}), dataDir: h + "projects", historyHide: [], hideProjectDirs: [], mcpFile: h + "claude-app-mcp.json", favoritesFile: h + "fav.json", titlesFile: h + "titles.json", autoTitlesFile: h + "auto.json" };
    const now = Date.now(), log = (ts, from, to) => chats.logTraffic({ ts, from, to, kind: "message", chars: 1 });
    log(now - 61 * 60_000, "${id(4)}", "${id(0)}"); // too old for the map
    log(now - 1000, "${id(2)}", "${id(3)}");
    ctx.circles = { roots: h + "../roots.txt", state: h + "../state", memory: h + "../memory" };
    ctx.defaultCwd = process.env.HOME;
    const map = await chatMap(ctx, now);
    const open = await chatMap(ctx, now, { rows: [{ id: "${id(1)}", title: "one", provider: "claude", model: "m", busy: true, waiting: false, cwd: process.env.HOME, name: "one" }], edges: [], tail: () => ({ lines: ["hello"], phase: "thinking", detail: "" }) }, true);
    const { circleStart } = await import("./app-server");
    const block = await circleStart(ctx, "coc-bot"), unknown = await circleStart(ctx, "nope");
    const recent = chats.recentTraffic(now - 60_000).length;
    for (let i = 0; i < chats.TRAFFIC_MAX + 5; i++) log(now + i, "a", "b");
    const all = chats.recentTraffic(0);
    await Bun.write(h + "out.json", JSON.stringify({ map, open, block, unknown, recent, kept: all.length, first: all[0].ts - now }));
    process.exit(0);
  `;
  const p = Bun.spawn([process.execPath, "-e", script], { cwd: import.meta.dir, env: { ...process.env, HOME: home }, stdout: "ignore", stderr: "pipe" });
  const err = await new Response(p.stderr).text();
  if (await p.exited) throw new Error(err);
  const r = (await Bun.file(join(home, ".claude", "out.json")).json()) as Result;

  expect(r.recent).toBe(1);
  expect(r.kept).toBe(2000);
  expect(r.first).toBe(5);

  const nodes = new Map(r.map.nodes.filter((n) => !n.past).map((n) => [n.id, n]));
  expect(r.map.edges.map((e) => [e.from, e.to])).toEqual([[id(2), id(3)]]);
  // 2 and 3 from the edge, then 1 and 0 above 2; 9 above 3 is nowhere to be found
  expect([...nodes.keys()].sort()).toEqual([0, 1, 2, 3].map(id));
  for (const e of r.map.edges) { expect(nodes.has(e.from)).toBe(true); expect(nodes.has(e.to)).toBe(true); }
  for (const n of r.map.nodes) if (n.parent) expect(nodes.has(n.parent)).toBe(true);
  expect(nodes.get(id(2))).toMatchObject({ name: "worker-two", title: "chat 2", open: false, parent: id(1), typed: false });
  expect(nodes.get(id(0))).toMatchObject({ parent: null, typed: true });
  expect(nodes.get(id(3))?.parent).toBeNull();

  // circles: chat 0 touched the project, 1 and 2 follow their starter; 4 is a past chat of Home
  expect([0, 1, 2].map((n) => nodes.get(id(n))?.circle)).toEqual(["coc-bot", "coc-bot", "coc-bot"]);
  expect(r.map.nodes.filter((n) => n.past).map((n) => [n.id, n.circle, n.title, n.open])).toEqual([[id(4), "home", "chat 4", false]]);
  expect(r.map.circles.map((c) => c.id)).toEqual(["coc-bot", "home"]);
  expect(r.map.circles[0]).toEqual({ id: "coc-bot", name: "coc-bot", root: proj, notes: [{ file: "project_coc_bot.md", name: "coc", description: "the bot" }] });
  expect(JSON.stringify(r.map)).not.toContain("BODY");
  // tails: open chats only, and only when asked
  expect(r.map.nodes.some((n) => n.tail)).toBe(false);
  expect(r.open.nodes.filter((n) => n.tail).map((n) => n.id)).toEqual([id(1)]);
  // a chat started in the circle: its root, and pointers to the note and the newest chats
  expect(r.block?.cwd).toBe(proj);
  expect(r.block?.block).toContain(join(memory, "project_coc_bot.md"));
  expect(r.block?.block).toContain("- chat 0");
  expect(r.unknown).toBeNull();
}, 20_000);
