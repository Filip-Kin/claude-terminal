// The chat map's route and its traffic log. They run in a child process: the server modules read HOME
// once and keep what they read.
import { test, expect, afterAll } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";

const tmp = tmpTracker();
afterAll(tmp.clean);

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
type Obj = { icon?: string; image?: string; color?: string; sub?: string; id: string; kind: string; label: string; group?: string; status?: string; dim?: boolean; direct?: boolean; weight: number; open?: { chat: string }; detail?: { lines?: string[]; rows?: { label: string; value: string }[] } };
type Map_ = { objects: Obj[]; links: { from: string; to: string; kind: string }[]; events: { from: string; to: string }[]; now: number };
interface Result { noted: Map_; seen: Map_;
  map: Map_; open: Map_; asked: Map_; block: { id: string; cwd: string; block: string } | null; unknown: unknown;
  windows: Record<"none" | "one" | "four", Record<string, number>>; kept: number; first: number; recent: number; polled: Map_; withIcon: Map_; opened: { items: { id: string }[] }; none: number;
}

test("traffic window and ring cap; every edge end and parent is a node", async () => {
  const home = tmp.dir("ct-map-");
  const proj = tmp.dir("ct-map-proj-");
  const memory = join(home, "memory"), state = join(home, "state");
  mkdirSync(memory, { recursive: true }); mkdirSync(state, { recursive: true });
  writeFileSync(join(home, "roots.txt"), `${proj} ${home}/project-rules/coc-bot/CLAUDE.md\n`);
  writeFileSync(join(proj, ".claude-icon.svg"), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/>${" ".repeat(80)}</svg>`);
  writeFileSync(join(memory, "project_coc_bot.md"), "---\nname: coc\ndescription: the bot\n---\nBODY");
  const projects = join(home, ".claude", "projects"), repo = join(projects, "-repo");
  mkdirSync(repo, { recursive: true });
  // chat 0 started 1, 1 started 2. Chat 3 has no transcript. Chat 4 is nobody's parent and in no edge.
  writeFileSync(join(state, id(0)), `root:${proj}\n`);
  for (const n of [0, 1, 2, 4]) writeFileSync(join(repo, id(n) + ".jsonl"), JSON.stringify({ type: "user", cwd: home, message: { role: "user", content: "chat " + n }, ...(n === 0 ? { origin: { kind: "human" } } : {}) }) + "\n");
  appendFileSync(join(repo, id(2) + ".jsonl"), JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: "```html\n<h1>Board</h1>\n```" }] } }) + "\n");
  // chat 1 runs two subagents
  const subs = join(repo, id(1), "subagents");
  mkdirSync(subs, { recursive: true });
  for (const agent of ["aaaa1", "bbbb2"]) {
    writeFileSync(join(subs, `agent-${agent}.meta.json`), JSON.stringify({ description: "task " + agent }));
    writeFileSync(join(subs, `agent-${agent}.jsonl`), JSON.stringify({ type: "assistant", message: { model: "claude-sonnet-5-6", stop_reason: "tool_use", content: [{ type: "text", text: "line of " + agent }] } }) + "\n");
  }
  // chat 4, of another project, runs one with a long history
  mkdirSync(join(repo, id(4), "subagents"), { recursive: true });
  writeFileSync(join(repo, id(4), "subagents", "agent-cccc3.jsonl"), Array.from({ length: 60 }, (_, i) => JSON.stringify({ type: "assistant", message: { stop_reason: "tool_use", content: [{ type: "text", text: "step " + i }] } }) + "\n").join(""));
  // twenty notes of Home: eight on the map, twelve in one stack
  for (let n = 0; n < 20; n++) writeFileSync(join(memory, `personal_${n}.md`), `---\nname: thing ${n}\n---\n`);
  writeFileSync(join(home, ".claude", "claude-app-chat-names.json"), JSON.stringify({ [id(0)]: "sidebar-tree" }));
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
    const open = await chatMap(ctx, now, { rows: [{ id: "${id(1)}", title: "one", provider: "claude", model: "claude-opus-5-6", busy: true, waiting: false, cwd: process.env.HOME, name: "one" }], edges: [], tail: () => ({ lines: ["hello"], phase: "thinking", detail: "" }) }, true);
    const three = ["${id(0)}", "${id(1)}", "${id(4)}"].map((chat) => ({ id: chat, title: chat, provider: "claude", model: "", busy: false, waiting: false, cwd: process.env.HOME, name: chat }));
    const many = (chat, n) => ({ lines: Array.from({ length: n }, (_, i) => "line " + i), phase: "idle", detail: "" });
    const sizes = async (focus) => Object.fromEntries((await chatMap(ctx, now, { rows: three, edges: [], tail: many }, true, focus)).objects.filter((o) => o.detail?.lines && o.kind === "chat").map((o) => [o.id, o.detail.lines.length]));
    const windows = { none: await sizes(""), one: await sizes("${id(1)}"), four: await sizes("${id(4)}") };
    const { circleStart } = await import("./app-server");
    const asked = await chatMap(ctx, now, {}, false, "${id(4)}");
    const block = await circleStart(ctx, "coc-bot"), unknown = await circleStart(ctx, "nope");
    const { appRoutes } = await import("./app-server");
    const get = (q) => appRoutes(new Request("http://x/app/api/chat-map" + q), "/app/api/chat-map" + q.split("?")[0], ctx);
    const polled = await (await get("")).json();
    // wait briefly for background project-icon scan, then re-poll to verify image field on project object
    await Bun.sleep(50);
    const withIcon = await chatMap(ctx, now);
    const opened = await (await get("/stack?id=notes:home")).json(), none = (await get("/stack?id=notes:nope")).status;
    const notices = (await import("./chat-notices.ts")).initNotices({ file: h + "notices.json", user: "u", title: async () => "t", worker: async () => false, push: () => {} });
    const { notice } = await notices.raise("${id(4)}", { title: "done", body: "" });
    const noted = await chatMap(ctx, now);
    notices.seen([notice.id]);
    const seen = await chatMap(ctx, now);
    const recent = chats.recentTraffic(now - 60_000).length;
    for (let i = 0; i < chats.TRAFFIC_MAX + 5; i++) log(now + i, "a", "b");
    const all = chats.recentTraffic(0);
    await Bun.write(h + "out.json", JSON.stringify({ windows, noted, seen, map, open, asked, block, unknown, recent, polled, withIcon, opened, none, kept: all.length, first: all[0].ts - now }));
    process.exit(0);
  `;
  const p = Bun.spawn([process.execPath, "-e", script], { cwd: import.meta.dir, env: { ...process.env, HOME: home }, stdout: "ignore", stderr: "pipe" });
  const err = await new Response(p.stderr).text();
  if (await p.exited) throw new Error(err);
  const r = (await Bun.file(join(home, ".claude", "out.json")).json()) as Result;

  // windows: 12 lines; 48 for the project of the chat asked for, its subagents too
  const sized = (w: Record<string, number>) => [w[id(0)], w[id(1)], w[id(4)], w[`sub:${id(4)}:cccc3`]];
  expect(sized(r.windows.none)).toEqual([12, 12, 12, 12]);
  expect(sized(r.windows.one)).toEqual([48, 48, 12, 12]);
  expect(sized(r.windows.four)).toEqual([12, 12, 48, 48]);
  expect(r.recent).toBe(1);
  // a past chat with a notice nobody has seen is a chat of its own, and folds back once it is seen
  const kindOf4 = (m: Map_) => m.objects.find((o) => o.id === id(4))?.kind;
  expect([kindOf4(r.map), kindOf4(r.noted), kindOf4(r.seen)]).toEqual(["past-chat", "chat", "past-chat"]);
  expect(r.kept).toBe(2000);
  expect(r.first).toBe(5);

  const of = (m: Map_, kind: string) => m.objects.filter((o) => o.kind === kind);
  const chats = new Map(of(r.map, "chat").map((o) => [o.id, o]));
  const [board] = of(r.map, "artifact");
  expect(board).toMatchObject({ label: "Board", sub: "Page", group: "project:coc-bot", open: { chat: id(2) } });
  expect(r.map.links).toContainEqual({ from: id(2), to: board.id, kind: "made" });
  expect(r.map.events.map((e) => [e.from, e.to])).toEqual([[id(2), id(3)], [id(2), board.id]]);
  // 2 and 3 from the event, then 1 and 0 above 2; 9 above 3 is nowhere to be found
  expect([...chats.keys()].sort()).toEqual([0, 1, 2, 3].map(id));
  const all = new Set(r.map.objects.map((o) => o.id));
  for (const e of [...r.map.events, ...r.map.links]) { expect(all.has(e.from)).toBe(true); expect(all.has(e.to)).toBe(true); }
  for (const o of r.map.objects) if (o.group) expect(all.has(o.group)).toBe(true);
  expect(chats.get(id(2))).toMatchObject({ label: "worker-two", status: "off", open: { chat: id(2) } });
  expect(chats.get(id(2))?.direct).toBeUndefined();
  expect(chats.get(id(0))).toMatchObject({ direct: true, label: "chat 0" });
  expect(chats.get(id(0))!.weight).toBeGreaterThan(chats.get(id(1))!.weight);
  expect(r.map.links.filter((l) => l.kind === "parent").map((l) => [l.from, l.to]).sort()).toEqual([[id(0), id(1)], [id(1), id(2)]]);

  // projects: chat 0 touched this one, 1 and 2 follow their starter; 4 is a past chat of Home
  expect([0, 1, 2].map((n) => chats.get(id(n))?.group)).toEqual(Array(3).fill("project:coc-bot"));
  expect(of(r.map, "past-chat").map((o) => [o.id, o.group, o.label, o.dim])).toEqual([[id(4), "project:home", "chat 4", true]]);
  expect(of(r.map, "project").map((o) => [o.id, o.label])).toEqual([["project:coc-bot", "coc-bot"], ["project:home", "Home"]]);
  expect(r.withIcon.objects.find((o) => o.id === "project:coc-bot")?.image).toMatch(/^\/app\/api\/project-icon\?project=coc-bot&v=[0-9a-f]+$/);
  expect(r.withIcon.objects.find((o) => o.id === "project:home")?.image).toBeUndefined();
  expect(of(r.map, "note").filter((o) => o.group === "project:coc-bot")).toEqual([{ id: "note:project_coc_bot.md", kind: "note", label: "coc", group: "project:coc-bot", dim: true, weight: 0.1, detail: { rows: [{ label: "coc", value: "the bot" }] } }]);
  expect(JSON.stringify(r.map)).not.toContain("BODY");
  // the provider family is the glyph, the model family the small label
  expect(r.open.objects.find((o) => o.id === id(1))).toMatchObject({ icon: "claude", sub: "Opus" });
  // lines: open chats only, and only when asked
  expect(r.map.objects.some((o) => o.kind === "chat" && o.detail?.lines)).toBe(false);
  expect(r.open.objects.filter((o) => o.kind === "chat" && o.detail?.lines && !o.id.startsWith("sub:")).map((o) => [o.id, o.status, o.detail?.rows])).toEqual([[id(1), "busy", [{ label: "Thinking", value: "" }]]]);
  const agents = r.open.objects.filter((o) => (o as Obj & { inner?: boolean }).inner).sort((a, b) => a.id.localeCompare(b.id));
  expect(agents.map((o) => [o.id, o.kind, o.label, o.sub, o.status, o.group, o.detail?.lines, o.open])).toEqual(["aaaa1", "bbbb2"].map((a) => [
    `sub:${id(1)}:${a}`, "chat", `task ${a}`, "Sonnet", "busy", "project:coc-bot", [`line of ${a}`], { chat: id(1), spawned: `sub:${a}` } as { chat: string }]));
  for (const a of agents) expect(r.open.links).toContainEqual({ from: id(1), to: a.id, kind: "parent" });
  // a stack's first rows come with the poll, all of them when it is asked for
  const stack = r.polled.objects.find((o) => o.id === "notes:home") as Obj & { items: unknown[]; sub: string };
  expect([stack.sub, stack.items.length, r.opened.items.length, r.none]).toEqual(["12", 8, 12, 404]);
  // a chat started in the circle: its root, and pointers to the note and the newest chats
  expect(r.block?.cwd).toBe(proj);
  expect(r.block?.block).toContain(join(memory, "project_coc_bot.md"));
  expect(r.block?.block).toContain("- chat 0");
  expect(r.unknown).toBeNull();
  expect(r.asked.objects.find((o) => o.id === id(4))).toMatchObject({ kind: "chat", status: "off", open: { chat: id(4) } });
}, 20_000);
