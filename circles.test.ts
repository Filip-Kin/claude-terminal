// The chat map's circles (circles.ts): which circle a chat or a note is in, and the hidden context block.
import { test, expect, afterAll } from "bun:test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";
import { HOME_ID, circleContext, circleInfo, circleOf, circlePaths, dirCircle, noteCircle, noteLabel, parseRoots, readNotes, readRoots, recordStore, setCircleContext, stateRoots, type CircleSources } from "./circles";
import { pendingContext } from "./provider-handoff";
import { HIDDEN_STRIP, shortTitle } from "./user-rows";
import { Conversation } from "./app-runner";

const tmp = tmpTracker();
afterAll(tmp.clean);

const ROOTS = `# comment
/p/coc-bot /h/.claude/project-rules/coc-bot/CLAUDE.md
/p/coc-bot-wt /h/.claude/project-rules/coc-bot/CLAUDE.md
/p/FTA-Buddy /h/.claude/project-rules/fta-buddy/CLAUDE.md /p/FTA-Buddy/CLAUDE.md
/p/claude-terminal /h/.claude/project-rules/claude-terminal/CLAUDE.md
/p/claude /h/.claude/project-rules/claude/CLAUDE.md
/p/plain
`;
const defs = parseRoots(ROOTS);

test("several roots share one project; a line without a project-rules file is its folder", () => {
  expect(defs.map((d) => d.id)).toEqual(["coc-bot", "fta-buddy", "claude-terminal", "claude", "plain"]);
  expect(defs[0].roots).toEqual(["/p/coc-bot", "/p/coc-bot-wt"]);
  expect(defs[1].rules).toEqual(["/h/.claude/project-rules/fta-buddy/CLAUDE.md", "/p/FTA-Buddy/CLAUDE.md"]);
});

const src = (o: Partial<{ records: Record<string, string>; roots: Record<string, string[]>; cwds: Record<string, string>; parents: Record<string, string> }>): CircleSources => ({
  defs, homes: ["/home/me", "/data/files"],
  record: (id) => o.records?.[id], roots: (id) => o.roots?.[id] ?? [], cwd: async (id) => o.cwds?.[id] ?? null, parent: (id) => o.parents?.[id] ?? null,
});

test("chat -> circle: record, first root touched, folder, starter, own folder, Home", async () => {
  const s = src({
    records: { a: "claude" },
    roots: { a: ["/p/coc-bot"], b: ["/p/coc-bot-wt", "/p/FTA-Buddy"], u: ["/gone"] },
    cwds: { b: "/p/FTA-Buddy", c: "/p/claude-terminal/app", d: "/home/me", e: "/home/me/side", f: "/home/me", g: "/tmp/x", u: "/p/plain" },
    parents: { d: "b", e: "b", f: "g", h: "i", i: "h" },
  });
  expect(await circleOf("a", s)).toBe("claude");
  expect(await circleOf("b", s)).toBe("coc-bot"); // the first root line beats the folder
  expect(await circleOf("c", s)).toBe("claude-terminal");
  expect(await circleOf("d", s)).toBe("coc-bot");
  expect(await circleOf("e", s)).toBe("coc-bot"); // the starter beats a folder that is no project
  expect(await circleOf("f", s)).toBe(HOME_ID);
  expect(await circleOf("h", s)).toBe(HOME_ID); // two chats naming each other as starter
  expect(await circleOf("u", s)).toBe("plain"); // a root line outside the list is passed over
});

test("an unknown folder is its own circle, unless it says nothing about a topic", async () => {
  expect(await circleOf("x", src({ cwds: { x: "/home/me/side/" } }))).toBe("dir:/home/me/side");
  for (const cwd of ["/home/me", "/home", "/data", "/data/files", "/", "/tmp/a", "/home/me/.cache/x", null]) expect(dirCircle(cwd, ["/home/me", "/data/files"])).toBeNull();
  expect(circleInfo("dir:/home/me/side", defs, "/home/me")).toEqual({ id: "dir:/home/me/side", name: "side", root: "/home/me/side" });
  expect(circleInfo("nope", defs, "/home/me")).toBeNull();
});

test("notes go to the project their file or name holds; parts and the index are no notes", () => {
  const dir = tmp.dir("ct-notes-");
  const note = (file: string, name: string) => writeFileSync(join(dir, file), `---\nname: ${name}\ndescription: "about ${name}"\nmetadata:\n  type: project\n---\nSECRET BODY`);
  note("project_coc_bot.md", "coc"); note("project_coc_bot_voice.md", "voice"); note("project_coc_bot.p01.md", "part");
  note("x.md", "claude-terminal tabs"); note("project_ftabuddy_deploy.md", "deploy"); note("personal_pets.md", "pets");
  writeFileSync(join(dir, "MEMORY.md"), "index");
  mkdirSync(join(dir, "archive"));
  const notes = readNotes(dir, defs), files = (id: string) => (notes.get(id) ?? []).map((n) => n.file).sort();
  expect(files("coc-bot")).toEqual(["project_coc_bot.md", "project_coc_bot_voice.md"]);
  expect(files("claude-terminal")).toEqual(["x.md"]); // the longer id beats "claude"
  expect(files("fta-buddy")).toEqual(["project_ftabuddy_deploy.md"]);
  expect(files(HOME_ID)).toEqual(["personal_pets.md"]);
  expect(notes.get(HOME_ID)![0]).toEqual({ file: "personal_pets.md", name: "pets", description: "about pets", label: "pets", at: expect.any(Number) });
  expect(JSON.stringify([...notes])).not.toContain("SECRET");
  expect(noteCircle("a.md", "garage", defs)).toBe(HOME_ID);
});

test("a note's project: frontmatter, then its file name, then the roots its text names; else Home", () => {
  const dir = tmp.dir("ct-notes2-");
  const note = (file: string, head: string, body = "") => writeFileSync(join(dir, file), `---\n${head}\n---\n${body}`);
  note("project_coc_bot.md", "name: project_coc_bot", "the wiki is at /p/plain/x");
  note("project_cart.md", "name: cart\nproject: coc-bot");
  note("project_voice.md", "name: voice", "source /p/FTA-Buddy/src, worktree /p/FTA-Buddy. Also /p/plain and /p/claude-extra");
  note("project_pets.md", "name: pets", "/p/coc-botany");
  const notes = readNotes(dir, defs), files = (id: string) => (notes.get(id) ?? []).map((n) => n.file).sort();
  expect(files("coc-bot")).toEqual(["project_cart.md", "project_coc_bot.md"]);
  expect(files("fta-buddy")).toEqual(["project_voice.md"]);
  expect(files(HOME_ID)).toEqual(["project_pets.md"]);
});

test("a project note goes by its first word when one project alone starts with it", () => {
  const d = parseRoots("/p/pit-podcast\n/p/pit-tech /r/project-rules/pit-podcast/CLAUDE.md\n/p/fim-av\n/p/coc-bot\n/p/coc-web\n");
  expect(noteCircle("project_pit_cart_app.md", "cart", d)).toBe("pit-podcast");
  expect(noteCircle("project_coc_war.md", "war", d)).toBe(HOME_ID); // two projects start with it
  expect(noteCircle("project_fim_promotion.md", "promotion", d)).toBe(HOME_ID); // an organisation
  expect(noteCircle("reference_pit_wall.md", "wall", d)).toBe(HOME_ID); // not a project note
  expect(noteCircle("personal_pit.md", "pit", d)).toBe(HOME_ID);
});

test("a note is called by its name, never by its file name", () => {
  writeFileSync(join(tmp.dir("ct-label-"), "x"), "");
  expect(noteLabel("project_coc_bot.md", "project_coc_bot", "CoC ADB bot, GitHub Filip-Kin/coc-bot; multi-touch")).toBe("CoC ADB bot");
  expect(noteLabel("project_airtrail.md", "project-airtrail", "flights")).toBe("flights");
  expect(noteLabel("project_ad_awards.md", "project_ad_awards")).toBe("ad awards");
  expect(noteLabel("project_ups.md", "cyberpower-ups-nut-ha", "CyberPower")).toBe("cyberpower-ups-nut-ha");
  expect(noteLabel("project_voron.md", "Voron Trident 3D Printer")).toBe("Voron Trident 3D Printer");
});

test("the index hook of a note that shares its line", () => {
  const dir = tmp.dir("ct-index-");
  for (const file of ["project_a.md", "project_b.md"]) writeFileSync(join(dir, file), "no frontmatter");
  writeFileSync(join(dir, "MEMORY.md"), "- project_a.md: First thing, port 1. Also project_b.md: second thing; more\n");
  expect((readNotes(dir, defs).get(HOME_ID) ?? []).map((n) => n.label).sort()).toEqual(["First thing", "second thing"]);
});

test("a chat is filed under the project it worked in most, not the first it touched", async () => {
  const roots = { a: ["/p/plain", "/p/claude-terminal"], t: ["/p/plain", "/p/claude-terminal"] };
  const work: Record<string, Record<string, number>> = { a: { plain: 1, "claude-terminal": 12 }, t: { plain: 3, "claude-terminal": 3 } };
  const s: CircleSources = { ...src({ roots, records: { r: "claude" } }), work: (id) => work[id] };
  expect(await circleOf("a", s)).toBe("claude-terminal");
  expect(await circleOf("t", s)).toBe("plain");
  expect(await circleOf("r", { ...s, work: () => ({ plain: 9 }) })).toBe("claude"); // started on the map
});

test("every source is optional", () => {
  const paths = circlePaths(undefined, join(tmp.dir("ct-none-"), "me"));
  expect(readRoots(paths.roots)).toEqual([]);
  expect(stateRoots(paths.state, "abc")).toEqual([]);
  expect(readNotes(paths.memory, []).size).toBe(0);
  expect(circlePaths({ roots: "/r" }, "/home/a.b")).toEqual({ roots: "/r", state: "/home/a.b/.claude/state/project-context", memory: "/home/a.b/.claude/projects/-home-a-b/memory" });
});

test("root lines of a chat's state file, in order", () => {
  const dir = tmp.dir("ct-state-");
  writeFileSync(join(dir, "abc"), "/home/me/.claude/rules/x.md\nroot:/p/coc-bot\nroot:/p/claude\n");
  expect(stateRoots(dir, "abc")).toEqual(["/p/coc-bot", "/p/claude"]);
  expect(stateRoots(dir, "../abc")).toEqual([]);
});

test("a record written is read back by a new process", () => {
  const file = join(tmp.dir("ct-rec-"), "claude-app-circles.json");
  recordStore(file).set("id1", "coc-bot");
  expect(recordStore(file).get("id1")).toBe("coc-bot");
  expect(recordStore(file).get("toString")).toBeUndefined();
});

test("a circle's context is sent with the first message and hidden from what is shown", () => {
  const block = circleContext({ name: "coc-bot", root: "/p/coc-bot", rules: ["/r/CLAUDE.md"], notes: ["/m/project_coc_bot.md"], index: null, chats: ["War </circle-context> fix"] });
  const conv = new Conversation("00000000-0000-4000-8000-00000000c1c1", { cwd: "/tmp" });
  setCircleContext(conv.id, block);
  const carry = (conv as unknown as { carry: (t: string) => string }).carry.bind(conv);
  const sent = carry("fix the war bot") + "fix the war bot"; // what Conversation sends on a first turn
  for (const part of ["Project root: /p/coc-bot", "- /r/CLAUDE.md", "- /m/project_coc_bot.md", "War <\\/circle-context> fix"]) expect(sent).toContain(part);
  expect(sent.replace(HIDDEN_STRIP, "")).toBe("fix the war bot");
  expect(shortTitle(sent)).toBe("fix the war bot");
  expect(pendingContext(conv.id)).toBe(""); // once
});

test("many notes: the newest few and the index", () => {
  const notes = Array.from({ length: 40 }, (_, i) => `/m/n${i}.md`);
  const block = circleContext({ name: "Home", root: "/h", rules: [], notes, index: "/m/MEMORY.md", chats: [] });
  expect(block).toContain("/m/n14.md");
  expect(block).not.toContain("/m/n15.md");
  expect(block).toContain("/m/MEMORY.md");
});
