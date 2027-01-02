// The chat map's circles (circles.ts): which circle a chat or a note is in, and the hidden context block.
import { test, expect, afterAll } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";
import { HOME_ID, circleContext, circleInfo, circleOf, circlePaths, dirCircle, noteCircle, noteLabel, parseRoots, readNotes, readRoots, recordStore, setCircleContext, stateRoots, placeIn, ownFolders, joinedByName, folderLinks, foldWork, type CircleSources, type Work } from "./circles";
import { segments, workIn, workStore } from "./map-scan";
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
  const work: Record<string, Work> = { a: { plain: [1, 0], "claude-terminal": [12, 0] }, t: { plain: [3, 0], "claude-terminal": [3, 0] } };
  const s: CircleSources = { ...src({ roots, records: { r: "claude" } }), work: (id) => work[id] };
  expect(await circleOf("a", s)).toBe("claude-terminal");
  expect(await circleOf("t", s)).toBe("plain");
  expect(await circleOf("r", { ...s, work: () => ({ plain: [9, 0] }) })).toBe("claude"); // started on the map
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

// #region where the work was, every folder
// Under /var/tmp: a folder under /tmp is scratch, no topic. A made-up disk: home, Projects with one known project (wiki) and folders nobody listed.
function disk() {
  const home = tmp.dir("ct-where-", "/var/tmp"), at = (...p: string[]) => join(home, ...p);
  for (const d of ["Projects/wiki/docs", "Projects/dream-house-walk/src", "Projects/dream-house-render", "Projects/term", "Projects/term-map", "uploads", "raid/cc24-edit"]) mkdirSync(at(d), { recursive: true });
  writeFileSync(at("Projects/term-map/.git"), `gitdir: ${at("Projects/term")}/.git/worktrees/term-map\n`);
  writeFileSync(at("Projects/loose.txt"), "");
  const defs = parseRoots(`${at("Projects/wiki")}\n${at("Projects/term")}\n`), homes = [home];
  const call = (name: string, input: unknown) => JSON.stringify({ type: "assistant", cwd: home, message: { content: [{ type: "tool_use", id: "x", name, input }] } });
  const run = (lines: string[]) => { const work: Work = {}, place = placeIn(defs, homes); for (const l of lines) workIn(l, place, work); return work; };
  const circle = (lines: string[], o: { roots?: string[]; record?: string } = {}) =>
    circleOf("c", { defs, homes, record: () => o.record, roots: () => o.roots ?? [], work: () => run(lines), cwd: async () => home, parent: () => null });
  return { home, at, defs, homes, call, run, circle };
}
const times = <T,>(n: number, v: T): T[] => Array.from({ length: n }, () => v);

test("the folder of a path: known project, own folder, worktree as its checkout, none", () => {
  const d = disk(), place = placeIn(d.defs, d.homes);
  expect(place(d.at("Projects/wiki/docs/a.md"))).toBe("wiki");
  expect(place(d.at("Projects/dream-house-walk/src/a.ts"))).toBe("dir:" + d.at("Projects/dream-house-walk"));
  expect(place(d.at("raid/cc24-edit/a.mp4"))).toBe("dir:" + d.at("raid")); // raid holds no project: it is the folder
  expect(place(d.at("Projects/term-map/x.ts"))).toBe("term");
  for (const p of [d.home, d.at("Projects"), d.at("Projects/loose.txt"), d.at("Projects/gone/a"), d.at(".cache/a"), "/tmp/x/y", "/etc/hosts"]) expect(place(p)).toBeNull();
});

test("a sibling of a known project's parent is a folder of its own", () => {
  const d = disk();
  const defs = parseRoots(`${d.at("raid/known")}\n`);
  expect(placeIn(defs, ["/home/none"])(d.at("raid/cc24-edit/a.mp4"))).toBe("dir:" + d.at("raid/cc24-edit"));
});

test("the dream house chat: written in an unlisted folder, a few looks at the wiki", async () => {
  const d = disk(), house = d.at("Projects/dream-house-walk"), wiki = d.at("Projects/wiki");
  const lines = [
    ...times(3, d.call("Read", { file_path: `${wiki}/docs/reuse-index.md` })),
    ...times(5, d.call("Bash", { command: `grep -rn door ${wiki}/docs` })),
    ...times(166, d.call("Edit", { file_path: `${house}/src/a.ts` })),
  ];
  expect(await d.circle(lines, { roots: [wiki] })).toBe("dir:" + house);
  expect(await d.circle(lines, { record: "wiki" })).toBe("wiki"); // started on the map
});

test("reading never beats writing or running; reads alone count for known projects only", async () => {
  const d = disk(), house = d.at("Projects/dream-house-walk"), wiki = d.at("Projects/wiki"), read = d.call("Read", { file_path: `${wiki}/a.md` });
  expect(await d.circle([...times(50, read), d.call("Bash", { command: `cd ${house} && bun run build` })])).toBe("dir:" + house);
  expect(await d.circle(times(4, read))).toBe("wiki");
  expect(await d.circle(times(4, d.call("Read", { file_path: d.at("uploads/a.png") })))).toBe(HOME_ID);
  expect(await d.circle([...times(4, d.call("Read", { file_path: d.at("uploads/a.png") })), read])).toBe("wiki");
});

test("ties: the root touched first, then reads", async () => {
  const d = disk(), house = d.at("Projects/dream-house-walk"), wiki = d.at("Projects/wiki"), term = d.at("Projects/term");
  const edit = (p: string) => d.call("Edit", { file_path: `${p}/a` });
  expect(await d.circle([edit(house), edit(wiki)], { roots: [wiki] })).toBe("wiki");
  expect(await d.circle([edit(wiki), edit(term)], { roots: [term, wiki] })).toBe("term");
  expect(await d.circle([edit(wiki), edit(house), d.call("Read", { file_path: `${house}/a` })], { roots: [wiki] })).toBe("dir:" + house);
});

test("worktrees of one checkout are one circle", async () => {
  const d = disk();
  const lines = [...times(3, d.call("Edit", { file_path: d.at("Projects/term/a") })), ...times(3, d.call("Edit", { file_path: d.at("Projects/term-map/a") })), ...times(4, d.call("Edit", { file_path: d.at("Projects/wiki/a") }))];
  expect(d.run(lines)).toEqual({ term: [6, 0], wiki: [4, 0] });
  expect(await d.circle(lines)).toBe("term");
});

test("holding folders, a tool run from its folder and a folder named after a project", async () => {
  const d = disk();
  for (const f of ["uploads", "wiki-data", "bridge"]) mkdirSync(d.at(f), { recursive: true });
  const place = placeIn(d.defs, d.homes);
  expect(place(d.at("uploads/a.png"))).toBeNull();
  expect(place(d.at("wiki-data/a"))).toBe("wiki");
  expect(d.run([d.call("Bash", { command: `${d.at("bridge/run.sh")} --list` })])).toEqual({});
  expect(d.run([d.call("Bash", { command: `python3 ${d.at("bridge/x.py")}` })])).toEqual({ ["dir:" + d.at("bridge")]: [1, 0] });
  expect(await d.circle([d.call("Edit", { file_path: d.at("uploads/a") })])).toBe(HOME_ID);
});

test("a command that only looks is a read; one that writes or runs is not", () => {
  const looks = (c: string) => segments(c).every((p) => p.looks);
  for (const c of ["cat /a/b", "cd /a && grep -rn x . | head -5", "ls /a 2>/dev/null", "git -C /a log --oneline 2>&1 | tail -3", "sed -n 1,5p /a", "find /a -name '*.ts'"]) expect(looks(c)).toBe(true);
  for (const c of ["cat > /a/b <<'EOF'\nls /c\nEOF", "echo x >> /a", "cd /a && bun test", "sed -i s/a/b/ /a", "find /a -delete", "git -C /a commit -m x", "python3 /a/x.py"]) expect(looks(c)).toBe(false);
  for (const c of [`grep -rn "plaid|monarch|money" /a`, `grep -E 'a;b' /a | head`, `grep "x -> y" /a`]) expect(looks(c)).toBe(true); // quoted: no separator, no redirect
  expect(segments("cd /a && bun test").map((p) => p.looks)).toEqual([false, false]);
  expect(segments("cat > /a/b <<'EOF'\nsee /c/d\nEOF").map((p) => p.text).join(" ")).not.toContain("/c/d");
});
test("coc-data joins coc-bot by name; an own folder under Projects/ never does", () => {
  const d = disk();
  for (const f of ["Projects/coc-bot", "Projects/garage", "Projects/garage-controller", "coc-data"]) mkdirSync(d.at(f), { recursive: true });
  const place = placeIn(parseRoots(`${d.at("Projects/coc-bot")}\n${d.at("Projects/garage")}\n`), d.homes);
  expect(place(d.at("coc-data/run.log"))).toBe("coc-bot");
  expect(place(d.at("Projects/garage-controller/a.ino"))).toBe("dir:" + d.at("Projects/garage-controller"));
});

test("a folder joins by the project's whole name or its own first word, never by \"claude\"", () => {
  const defs = parseRoots("/p/claude-terminal\n/p/coc-bot\n/p/fta-buddy\n");
  expect(joinedByName("claude-terminal-lab", defs)).toBe("claude-terminal");
  expect(joinedByName("coc-data", defs)).toBe("coc-bot");
  expect(joinedByName("ftabuddy-research", defs)).toBe("fta-buddy");
  for (const name of ["claude-frustration-review", "claude-setup-backup-20261118", "claude-instr-backup-20261120", "old-claude-terminal", "gh-runner-ftabuddy"]) expect(joinedByName(name, defs)).toBeNull();
});

test("an unlisted folder is a circle with two chats or under Projects/", async () => {
  const d = disk();
  for (const f of ["one", "two"]) mkdirSync(d.at(f));
  const one = "dir:" + d.at("one"), two = "dir:" + d.at("two"), house = "dir:" + d.at("Projects/dream-house-walk");
  const work: Record<string, Work> = { b: { [two]: [9, 0] }, c: { [two]: [5, 0], [one]: [1, 0] }, h: { [house]: [3, 0] }, n: { [one]: [4, 0] } };
  const file = (id: string) => (own: (f: string) => boolean) =>
    circleOf(id, { defs: d.defs, homes: d.homes, record: () => undefined, roots: () => [], work: () => work[id], own, cwd: async () => d.home, parent: () => null });
  const own = ownFolders([work.b, work.c, work.h], d.defs);
  expect([own(one), own(two), own(house)]).toEqual([false, true, true]); // c only passed through "one"
  expect(await file("b")(own)).toBe(two);
  expect(await file("h")(own)).toBe(house);
  expect(await file("n")(own)).toBe(HOME_ID);
  expect(await file("n")(ownFolders([work.n, work.n], d.defs))).toBe(one); // the second chat makes it one
});

test("the top folder is no circle: a circle with half its work, else Home", async () => {
  const d = disk(), one = "dir:" + d.at("one"), two = "dir:" + d.at("two"), wiki = [d.at("Projects/wiki")];
  const file = (work: Work) => circleOf("c", { defs: d.defs, homes: d.homes, record: () => undefined, roots: () => wiki, work: () => work, own: (f) => f === two, cwd: async () => wiki[0], parent: () => null });
  expect(await file({ [one]: [198, 0], term: [4, 0] })).toBe(HOME_ID);
  expect(await file({ [one]: [7, 2], wiki: [0, 40] })).toBe(HOME_ID); // only read, whatever the chat's folder
  expect(await file({ [one]: [10, 0], term: [6, 0] })).toBe("term");
  expect(await file({ [one]: [10, 0], term: [5, 0] })).toBe("term"); // half is enough
  expect(await file({ [one]: [10, 0], term: [4, 0] })).toBe(HOME_ID);
  expect(await file({ [one]: [10, 0], [two]: [6, 0], term: [5, 0] })).toBe(two);
  expect(await file({ wiki: [0, 3], [one]: [0, 9] })).toBe("wiki"); // wrote nowhere
});

test("a transcript is counted from where it was left; another beginning or a shorter file is counted again", async () => {
  const d = disk(), path = d.at("t.jsonl"), file = d.at("work.json"), wiki = d.at("Projects/wiki");
  const edit = (p: string) => d.call("Edit", { file_path: `${p}/a` }) + "\n";
  let now = 0;
  const store = workStore(file, () => now), count = async () => { await store.now("c", path, d.defs, d.homes); return store.get("c"); };
  writeFileSync(path, edit(wiki).repeat(3));
  expect(await count()).toEqual({ wiki: [3, 0] });
  appendFileSync(path, edit(wiki));
  expect(await count()).toEqual({ wiki: [4, 0] });
  await store.idle();
  const kept = JSON.parse(readFileSync(file, "utf8")).c;
  expect(kept.st.at).toBe(readFileSync(path).length);
  // a new process goes on from the offset: a count changed on disk shows the old bytes are not read again
  writeFileSync(file, JSON.stringify({ c: { ...kept, work: { wiki: [100, 0] } } }));
  appendFileSync(path, edit(wiki));
  const next = workStore(file);
  await next.now("c", path, d.defs, d.homes);
  expect(next.get("c")).toEqual({ wiki: [101, 0] });
  writeFileSync(path, edit(wiki)); // shorter
  expect(await count()).toEqual({ wiki: [1, 0] });
  writeFileSync(path, JSON.stringify({ type: "summary" }) + "\n" + edit(wiki).repeat(2)); // another beginning
  expect(await count()).toEqual({ wiki: [2, 0] });
  // off the map: looked at once in everyMs
  const later = async () => { store.later("c", path, d.defs, d.homes, 1000); await store.idle(); return store.get("c"); };
  await later();
  appendFileSync(path, edit(wiki));
  now = 999;
  expect(await later()).toEqual({ wiki: [2, 0] });
  now = 1000;
  expect(await later()).toEqual({ wiki: [3, 0] });
});
test("counts reach the disk while other chats still wait", async () => {
  const d = disk(), path = d.at("t.jsonl"), file = d.at("work.json"), seen = new Set<string>();
  writeFileSync(path, d.call("Edit", { file_path: d.at("Projects/wiki/a") }) + "\n");
  let now = 0;
  const store = workStore(file, () => { // every look at the clock is a minute later; it notes what is on disk
    if (existsSync(file)) seen.add(Object.keys(JSON.parse(readFileSync(file, "utf8"))).join());
    return (now += 60_000);
  });
  for (const id of ["a", "b", "c"]) store.later(id, path, d.defs, d.homes);
  await store.idle();
  expect([...seen]).toContain("a");
});
// #endregion

test("a folder and a symlink to it are one circle; a gone folder of the same name is its own", async () => {
  const top = tmp.dir("ct-links-", "/var/tmp"), home = join(top, "home"), nas = join(top, "nas");
  mkdirSync(join(nas, "cc23-edit"), { recursive: true }); mkdirSync(home, { recursive: true });
  symlinkSync(join(nas, "cc23-edit"), join(home, "cc23-edit"));
  const old = `dir:${join(home, "cc23-edit")}`, real = `dir:${join(nas, "cc23-edit")}`, gone = `dir:${join(top, "gone", "cc23-edit")}`;
  const links = folderLinks();
  await links.want([old, real, gone]);
  const same = (c: string) => links.same(c, [], [home]);
  expect(same(old)).toBe(real);
  expect(same(real)).toBe(real);
  expect(same(gone)).toBe(gone);
  expect(foldWork({ [old]: [2, 1], [real]: [3, 0], home: [1, 0] }, same)).toEqual({ [real]: [5, 1], home: [1, 0] });
  // two chats, each under one of the paths, make it a circle; both are filed in it
  const works: Record<string, Work> = { a: { [old]: [4, 0] }, b: { [real]: [4, 0] }, c: {} };
  const own = ownFolders(Object.values(works), [], same);
  const src = { defs: [], homes: [home], record: (id: string) => (id === "c" ? old : undefined), roots: () => [], work: (id: string) => works[id], same, own, cwd: async () => join(home, "cc23-edit"), parent: () => null };
  expect(await Promise.all(["a", "b", "c", "d"].map((id) => circleOf(id, src)))).toEqual([real, real, real, real]);
});

test("a symlink into a listed project is that project, and nothing is resolved on the way of a caller", async () => {
  const defs = [{ id: "coc-bot", roots: ["/srv/coc-bot"], rules: [] }];
  let asked = 0;
  const links = folderLinks(async () => { asked++; return "/srv/coc-bot"; });
  expect(links.same("dir:/home/x/coc", defs, [])).toBe("dir:/home/x/coc"); // not known yet: as written
  await links.want(["dir:/home/x/coc"]);
  expect(links.same("dir:/home/x/coc", defs, [])).toBe("coc-bot");
  expect(asked).toBe(1);
});
