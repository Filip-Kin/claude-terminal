// The server side of the chat map against commands that are missing, hang or answer rubbish, a server with
// none of the owner's files, and what leaves the server.
import { test, expect, afterAll } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpTracker } from "./tmpdirs";
import { limiter, runCommand } from "./map-run";
import { DEADLINE, containerCounters, containerOf, containerUsage, jsonUsage, machineMap, machineStore, programOf, type Snapshot } from "./map-machines";
import { GIT, repoStore } from "./map-git";
import { chatScan, workIn, workStore } from "./map-scan";
import { parseAssistant } from "./app/artifact-parse";
import { circleOf, parseRoots, placeIn, type Work } from "./circles";
import { tailRows } from "./chat-tail";
import { hasGlyph } from "./app/map-icons";
import type { AppEvent } from "./app-runner";

const tmp = tmpTracker();
afterAll(tmp.clean);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const script = (dir: string, name: string, body: string) => { writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`); chmodSync(join(dir, name), 0o755); };
// Runs code in a child whose PATH holds `bin` only: the fakes there are all there is.
async function child(code: string, env: Record<string, string>): Promise<{ out: string; err: string }> {
  const p = Bun.spawn([process.execPath, "-e", code], { cwd: import.meta.dir, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  expect(await p.exited).toBe(0);
  return { out, err };
}

test("a command: missing, hanging with a child that keeps the pipe, too much output", async () => {
  expect((await runCommand(["/nonexistent/x"], { timeoutMs: 1000 })).fail).toBeTruthy();
  const dir = tmp.dir("ct-run-"), pidFile = join(dir, "pid");
  const from = Date.now();
  const hung = await runCommand(["/bin/sh", "-c", `/bin/sleep 30 & echo $! > ${pidFile}; wait`], { timeoutMs: 300 });
  expect(hung.fail).toContain("no answer");
  expect(Date.now() - from).toBeLessThan(3000);
  await Bun.sleep(100);
  expect(alive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
  expect((await runCommand(["/bin/sh", "-c", "yes"], { timeoutMs: 5000, maxBytes: 10_000 })).fail).toBe("too much output");
  expect(await runCommand(["/bin/echo", "$HOME;id"], { timeoutMs: 1000 })).toEqual({ code: 0, out: "$HOME;id\n" });
});

test("no more than the limit run at once, and a failed job frees its place", async () => {
  const run = limiter(2);
  let now = 0, most = 0;
  await Promise.all(Array.from({ length: 9 }, (_, i) => run(async () => { most = Math.max(most, ++now); await Bun.sleep(5); now--; if (i % 3 === 0) throw new Error("x"); }).catch(() => {})));
  expect(most).toBe(2);
});

const PROBE = `
  const { machineStore, DEADLINE } = await import("./map-machines.ts");
  Object.assign(DEADLINE, { ssh: 500, docker: 500, holder: 500, tailscale: 500 });
  let t = Date.now();
  const store = machineStore({ machines: [{ id: "far", probe: { ssh: "u@h" } }], devices: [{ id: "cam", holder: "cam-holder" }] }, { sessionsDir: "/nonexistent", clock: () => t });
  const first = performance.now(); const { done } = store.read(); const poll = performance.now() - first;
  await done;
  for (let i = 0; i < 3; i++) { t += 60_000; store.read(); await Bun.sleep(900); }
  const s = store.peek();
  console.log(JSON.stringify({ poll, up: s.machines[1].up, containers: s.containers, held: [...s.held], tailscale: s.tailscale }));
  process.exit(0);
`;
const FAKES = ["ssh", "docker", "tailscale", "cam-holder"];

test.each([
  ["missing", null],
  ["hanging", "exec /bin/sleep 30"],
  ["rubbish", "printf '\\001\\002 {not json\\n\\ttab\\t\\t\\n'; exit 3"],
])("probes whose command is %s: no data, one log line each, the poll does not wait", async (_name, body) => {
  const bin = tmp.dir("ct-bin-");
  if (body) for (const name of FAKES) script(bin, name, body);
  const { out, err } = await child(PROBE, { PATH: bin });
  const got = JSON.parse(out) as { poll: number; up: boolean; containers: unknown[]; held: unknown[]; tailscale: boolean };
  expect(got.poll).toBeLessThan(50);
  expect({ containers: got.containers, held: got.held, tailscale: got.tailscale }).toEqual({ containers: [], held: [], tailscale: false });
  const lines = err.split("\n").filter((l) => l.startsWith("[map-machines]"));
  expect(new Set(lines).size).toBe(lines.length);
  expect(lines.filter((l) => l.includes("machine far")).length).toBeLessThanOrEqual(1);
}, 30_000);

test.each([
  ["missing", null],
  ["hanging", "exec /bin/sleep 30"],
  ["rubbish", "printf 'nonsense\\n'"],
])("git that is %s: no repository, no error", async (_name, body) => {
  const bin = tmp.dir("ct-bin-"), root = tmp.dir("ct-root-");
  if (body) script(bin, "git", body);
  const { out } = await child(`
    const { repoStore, GIT } = await import("./map-git.ts");
    GIT.timeoutMs = 300;
    const store = repoStore();
    await store.read(${JSON.stringify(root)}).done;
    console.log(JSON.stringify({ state: store.peek(${JSON.stringify(root)}) }));
  `, { PATH: bin });
  expect(JSON.parse(out).state ?? null).toBeNull(); // nothing known: nothing shown
});

test("a JSON load: good, rubbish, too slow; a holder command runs once per period, not per poll", async () => {
  expect(jsonUsage({ a: { cpu: 5, used: 1, total: 4 } }, { cpu: ["a.cpu", 100], mem: ["a.used", "a.total"], load: "a.none" })).toEqual({ cpu: 0.05, mem: 0.25 });
  expect(jsonUsage("x", { load: "constructor.length" })).toEqual({});
  const server = Bun.serve({ port: 0, fetch: async (req) => {
    const path = new URL(req.url).pathname;
    if (path === "/slow") await Bun.sleep(2000);
    return path === "/good" ? Response.json({ load: 0.4 }) : new Response("<html>");
  } });
  const was = DEADLINE.url;
  DEADLINE.url = 300;
  const dir = tmp.dir("ct-hold-"), count = join(dir, "count");
  let t = 1_000_000;
  const store = machineStore({
    machines: ["good", "bad", "slow"].map((id) => ({ id, probe: { url: `http://localhost:${server.port}/${id}`, json: { load: "load" } } })),
    devices: [{ id: "d", holder: `echo x >> ${count}; echo chat-1` }],
  }, { sessionsDir: "/nonexistent", clock: () => t });
  await store.read().done;
  for (let i = 0; i < 20; i++) { t += 200; store.read(); await Bun.sleep(5); } // 4 s of polls
  await Bun.sleep(100);
  expect(readFileSync(count, "utf8")).toBe("x\n");
  const by = new Map(store.peek()!.machines.map((m) => [m.def.id, m]));
  expect([by.get("good")?.up, by.get("good")?.use, by.get("bad")?.use, by.get("slow")?.up]).toEqual([true, { load: 0.4 }, {}, false]);
  expect([...store.peek()!.held]).toEqual([["d", "chat-1"]]);
  DEADLINE.url = was;
  server.stop(true);
}, 20_000);

test("a process's name is its program or script, never an argument", () => {
  expect(programOf(["mysql", "-pSECRET", "db"]).name).toBe("mysql");
  expect(programOf(["python3", "--token", "sk.abc", "x.py"]).name).toBe("python3");
  expect(programOf(["bash", "-c", "curl -H 'Authorization: x' h"]).name).toBe("bash");
  expect(programOf(["node", "/srv/app/server.js", "--key=abc", "pw"]).name).toBe("server.js");
  expect(programOf(["env", "API_KEY=abc", "x"]).name).toBe("env");
  expect(containerOf("0::/system.slice/docker-1ea9.scope\n")).toContain("docker-1ea9");
  expect(containerOf("12:cpu:/docker/abc\n")).toBe("/docker/abc");
  expect(containerOf("0::/system.slice/claude-terminal.service\n")).toBe("");
});

test("every icon the server and the example config name is one the page can draw", () => {
  const snap: Snapshot = { machines: [{ def: { id: "local" }, up: true, use: {} }], containers: [], procs: [], held: new Map(), tailscale: true, lan: { address: "192.168.1.2", netmask: "255.255.255.0" } };
  const sent = machineMap(snap, [], [], new Set()).objects.flatMap((o) => (o.icon ? [o.icon] : []));
  const example = JSON.parse(readFileSync(join(import.meta.dir, "docs/design/map-config-example.json"), "utf8")) as { machines: { icon: string }[]; devices: { icon: string }[] };
  expect(sent).toEqual(["server", "network-mesh", "network-lan"]);
  for (const icon of [...sent, ...example.machines.map((m) => m.icon), ...example.devices.map((d) => d.icon)]) expect([icon, hasGlyph(icon)]).toEqual([icon, true]);
});

test("a chat nobody asks about is let go", async () => {
  const dir = tmp.dir("ct-scan-"), path = join(dir, "a.jsonl");
  writeFileSync(path, "{}\n");
  let t = 0;
  const scan = chatScan(() => t);
  await scan.scan("a", path);
  t += 11 * 60_000;
  await scan.scan("b", path);
  expect(scan.size()).toBe(1);
});

test("the tail of a long log: as the whole log reads, and fast", () => {
  const log: AppEvent[] = [];
  for (let i = 0; log.length < 5000; i++) log.push({ t: "user", text: "go " + i }, { t: "text_delta", bid: "b" + i, text: "word ".repeat(20) }, { t: "tool_use", id: "x" + i, name: "Bash", input: { command: "ls" } });
  const short = log.slice(-399);
  expect(tailRows(log, 12)).toEqual(tailRows(short, 12));
  // fewer than 12 lines at the end: the window grows
  const quiet: AppEvent[] = [{ t: "user", text: "start" }, ...Array.from({ length: 3000 }, (): AppEvent => ({ t: "text_delta", bid: "z", text: "a" }))];
  expect(tailRows(quiet, 12).lines[0]).toBe("start");
  // the fastest of 20: the average also measures what else the machine runs
  const took = Array.from({ length: 20 }, () => { const from = performance.now(); tailRows(log, 12); return performance.now() - from; });
  expect(Math.min(...took)).toBeLessThan(2);
});

test("a server with none of the owner's files, no git and no docker: chats and Home only", async () => {
  const home = tmp.dir("ct-guest-"), bin = tmp.dir("ct-bin-"), repo = join(home, ".claude", "projects", "-home");
  mkdirSync(repo, { recursive: true });
  const id = "00000000-0000-4000-8000-000000000001";
  writeFileSync(join(repo, id + ".jsonl"), JSON.stringify({ type: "user", cwd: home, origin: { kind: "human" }, message: { role: "user", content: "hello" } }) + "\n");
  const { out, err } = await child(`
    const { appRoutes } = await import("./app-server");
    const h = process.env.HOME + "/.claude/";
    const ctx = { allowed: () => true, cors: () => ({}), dataDir: h + "projects", historyHide: [], hideProjectDirs: [], defaultCwd: process.env.HOME, claudeDir: h.slice(0, -1), mcpFile: h + "claude-app-mcp.json", favoritesFile: h + "fav.json", titlesFile: h + "titles.json", autoTitlesFile: h + "auto.json", hosts: { machines: undefined, devices: undefined } };
    const get = () => appRoutes(new Request("http://x/app/api/chat-map?tails=1&focus=${id}"), "/app/api/chat-map", ctx);
    const [a, b] = await Promise.all([get(), get()]);
    const text = await a.text();
    console.log(JSON.stringify({ status: a.status, same: text === await b.text(), map: JSON.parse(text) }));
    process.exit(0);
  `, { HOME: home, PATH: bin });
  const got = JSON.parse(out.trim().split("\n").at(-1)!) as { status: number; same: boolean; map: { objects: { id: string; kind: string }[] } };
  expect([got.status, got.same]).toEqual([200, true]);
  expect(got.map.objects.map((o) => o.kind).sort()).toEqual(["chat", "project"]);
  expect(got.map.objects.map((o) => o.id).sort()).toEqual([id, "project:home"]);
  expect(err).toBe("");
  expect(existsSync(join(home, ".claude", "projects"))).toBe(true);
}, 30_000);

test("pages that poll at once share one build; a build that throws answers with the last picture", async () => {
  const home = tmp.dir("ct-poll-");
  const { out } = await child(`
    const { chatMapBody } = await import("./app-server");
    const ctx = {};
    let built = 0, broken = false;
    const build = async () => { built++; await Bun.sleep(30); if (broken) throw new Error("boom"); return { objects: [], links: [], events: [], now: built }; };
    const five = await Promise.all(Array.from({ length: 5 }, () => chatMapBody(ctx, false, "", build)));
    await chatMapBody(ctx, false, "", build);
    const shared = built;
    await chatMapBody(ctx, true, "", build);
    broken = true;
    const first = await chatMapBody(ctx, false, "other", build);
    await Bun.sleep(1100);
    const stale = await chatMapBody(ctx, false, "", build);
    console.log(JSON.stringify({ shared, same: new Set(five).size, built, first: JSON.parse(first).objects, stale: JSON.parse(stale).now }));
    process.exit(0);
  `, { HOME: home });
  expect(JSON.parse(out.trim().split("\n").at(-1)!)).toEqual({ shared: 1, same: 1, built: 4, first: [], stale: 1 });
}, 30_000);

test("a container's load from its cgroup, under either driver; unreadable: none", () => {
  const root = tmp.dir("ct-cg-"), id = "cd".repeat(32);
  const put = (dir: string, usec: number) => {
    mkdirSync(dir, { recursive: true });
    for (const [file, text] of Object.entries({ "cpu.stat": `usage_usec ${usec}\nuser_usec 1\n`, "memory.current": "3000\n", "memory.stat": "anon 1\ninactive_file 1000\n", "memory.max": "max\n" })) writeFileSync(join(dir, file), text);
  };
  for (const dir of [`${root}/system.slice/docker-${id}.scope`, `${root}/docker/${"ef".repeat(32)}`]) put(dir, 1_000_000);
  const a = containerCounters(id, 0, root)!;
  expect(containerCounters("ef".repeat(32), 0, root)).toEqual(a);
  put(`${root}/system.slice/docker-${id}.scope`, 16_000_000);
  expect(containerUsage(a, containerCounters(id, 10_000, root)!, 8000)).toEqual({ cpu: 1.5, mem: 0.25 });
  expect(containerUsage(undefined, a, 8000)).toEqual({ mem: 0.25 });
  expect(containerCounters("00".repeat(32), 0, root)).toBeNull();
});

test("probes stop with the polls: nothing is started after the last one", async () => {
  const bin = tmp.dir("ct-bin-"), count = join(tmp.dir("ct-count-"), "calls");
  for (const name of [...FAKES, "git"]) script(bin, name, `echo ${name} >> ${count}`);
  const { out } = await child(`
    const { machineStore, EVERY } = await import("./map-machines.ts");
    const { repoStore } = await import("./map-git.ts");
    const { readFileSync } = await import("fs");
    Object.assign(EVERY, { local: 50, containers: 50, ssh: 50, url: 50, holder: 50, tailscale: 50 });
    const store = machineStore({ machines: [{ id: "far", probe: { ssh: "u@h" } }], devices: [{ id: "cam", holder: "cam-holder" }] }, { sessionsDir: "/nonexistent" });
    const repos = repoStore();
    const calls = () => readFileSync(${JSON.stringify(count)}, "utf8").split("\\n").length;
    for (let i = 0; i < 10; i++) { store.read(); repos.read("/tmp"); await Bun.sleep(60); }
    await Bun.sleep(300); // what the last poll started ends
    const then = calls();
    await Bun.sleep(600); // twelve periods
    console.log(JSON.stringify({ then, after: calls() }));
    process.exit(0);
  `, { PATH: bin });
  const got = JSON.parse(out.trim().split("\n").at(-1)!) as { then: number; after: number };
  expect(got.then).toBeGreaterThan(10);
  expect(got.after).toBe(got.then);
}, 30_000);

test("what the search index read is what a fresh server starts from; an appended line is still read", async () => {
  const { SearchIndex } = await import("./search-index");
  const { metaLine } = await import("./chat-meta");
  const dir = tmp.dir("ct-saved-"), db = join(dir, "search.db"), path = join(dir, "c.jsonl");
  const row = (content: string) => JSON.stringify({ type: "user", cwd: "/p", message: { role: "user", content } }) + "\n";
  writeFileSync(path, row("first words"));
  const index = new SearchIndex(db, { list: async () => [{ path, sessionId: "c", project: "x", mtime: 1 }], metaLine });
  await index.sync();
  index.close();
  // a title only the index holds shows that the saved read is used, not the file
  const { Database } = await import("bun:sqlite");
  const raw = new Database(db);
  raw.run("UPDATE file SET first = 'from the index'");
  raw.close();
  const { out } = await child(`
    const { convMeta, appRoutes } = await import("./app-server");
    const { appendFileSync } = await import("fs");
    const h = ${JSON.stringify(dir)} + "/", path = ${JSON.stringify(path)};
    await appRoutes(new Request("http://x/none"), "/none", { allowed: () => true, cors: () => ({}), searchDb: h + "search.db", mcpFile: h + "mcp.json", dataDir: h, claudeDir: h });
    const before = (await convMeta(path)).first;
    appendFileSync(path, JSON.stringify({ type: "summary", summary: "Later" }) + "\\n");
    const after = await convMeta(path);
    console.log(JSON.stringify({ before, cwd: after.cwd, title: after.title }));
    process.exit(0);
  `, { HOME: dir });
  expect(JSON.parse(out.trim().split("\n").at(-1)!)).toEqual({ before: "from the index", cwd: "/p", title: "Later" });
}, 30_000);

test("a chat that looked into one project once and worked in another is filed under the second", async () => {
  const dir = tmp.dir("ct-work-"), path = join(dir, "a.jsonl");
  const defs = parseRoots("/p/homelab\n/p/claude-terminal\n");
  const call = (name: string, input: unknown) => JSON.stringify({ type: "assistant", cwd: "/home/me", message: { content: [{ type: "tool_use", id: "x", name, input }] } });
  writeFileSync(path, [call("Read", { file_path: "/p/homelab/x.md" }), call("Read", { file_path: "/p/claude-terminal/a.ts" }), call("Edit", { file_path: "/p/claude-terminal/a.ts" }),
    call("Bash", { command: "cd /p/claude-terminal && bun test /p/claude-terminal/a.test.ts" }), call("Bash", { command: "ls" })].join("\n") + "\n");
  const store = workStore(join(dir, "work.json"));
  await store.now("a", path, defs, []);
  await store.idle();
  expect(store.get("a")).toEqual({ homelab: [0, 1], "claude-terminal": [2, 1] });
  expect(workStore(join(dir, "work.json")).get("a")).toEqual(store.get("a")); // kept on disk
  expect(await circleOf("a", { defs, homes: [], record: () => undefined, roots: () => ["/p/homelab", "/p/claude-terminal"], work: store.get, cwd: async () => null, parent: () => null })).toBe("claude-terminal");
  const inside: Work = {};
  workIn(JSON.stringify({ type: "assistant", cwd: "/p/homelab", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "git status" } }] } }), placeIn(defs, []), inside);
  expect(inside).toEqual({ homelab: [0, 1] });
});

const titleOf = (lang: string, code: string) => parseAssistant("```" + lang + "\n" + code + "\n```").flatMap((s) => (s.type === "artifact" ? [s.artifact.title] : []))[0];

test("an artifact is called by its title, heading or first words; the kind only when it shows none", () => {
  expect(titleOf("html", "<div><style>h1{}</style><h1>War <b>plan</b> &amp; loot</h1></div>")).toBe("War plan & loot");
  expect(titleOf("html", "<title>Board</title><h1>Other</h1>")).toBe("Board");
  expect(titleOf("html", "<div><h4>A. Size only</h4><p>Position random.</p></div>")).toBe("A. Size only");
  expect(titleOf("html", "<!-- <h1>no</h1> --><div>Three sketches of the same bot cluster, side by side</div>")).toBe("Three sketches of the same bot");
  expect(titleOf("html", "<canvas></canvas><script>const a = '<h1>x</h1>';</script>")).toBe("Page");
  expect(titleOf("svg", '<svg aria-label="Floor plan"><path d="M0"/></svg>')).toBe("Floor plan");
  expect(titleOf("svg", "<svg><title>Bracket</title></svg>")).toBe("Bracket");
  expect(titleOf("svg", "<svg/>")).toBe("Image");
  expect(titleOf("jsx", "export default function Clock() { return <div/>; }")).toBe("<Clock />");
});

test("a block with no words of its own is called by what was asked for", async () => {
  const path = join(tmp.dir("ct-ask-"), "a.jsonl");
  writeFileSync(path, [{ type: "user", message: { content: "show me a spinning cube" } }, { type: "assistant", message: { content: [{ type: "text", text: "```html\n<canvas></canvas>\n```" }] } }].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const scan = chatScan();
  await scan.scan("a", path);
  expect(scan.list("a").map((m) => m.artifact.title)).toEqual(["show me a spinning cube"]);
});

test("a probe too slow under load keeps what it last said, and is believed only after five minutes", async () => {
  const bin = tmp.dir("ct-bin-"), slow = join(bin, "slow");
  const answers = (body: string) => `if [ -e ${slow} ]; then exec /bin/sleep 30; fi\n${body}`;
  script(bin, "docker", answers(`printf 'web\\t/srv/x\\t\\t\\t\\t\\n'`));
  script(bin, "tailscale", answers(`echo '"BackendState": "Running"'`));
  script(bin, "cam-holder", answers("echo chat-1"));
  symlinkSync("/bin/sh", join(bin, "sh")); // the holder command runs through it
  const { out } = await child(`
    const { machineStore, DEADLINE, STALE_MS } = await import("./map-machines.ts");
    Object.assign(DEADLINE, { docker: 400, holder: 400, tailscale: 400 });
    const { writeFileSync } = await import("fs");
    let t = Date.now();
    const store = machineStore({ devices: [{ id: "cam", holder: "cam-holder" }] }, { sessionsDir: "/nonexistent", clock: () => t });
    const see = () => { const s = store.peek(); return [s.containers.map((c) => c.name), s.held.get("cam") ?? "", s.tailscale]; };
    const step = async (ms) => { t += ms; store.read(); await Bun.sleep(900); return see(); };
    await store.read().done; const first = await step(0);
    writeFileSync(${JSON.stringify(slow)}, "");
    const soon = await step(70_000), late = await step(STALE_MS);
    console.log(JSON.stringify({ first, soon, late }));
    process.exit(0);
  `, { PATH: bin });
  const full = [["web"], "chat-1", true];
  expect(JSON.parse(out)).toEqual({ first: full, soon: full, late: [[], "", false] });
}, 30_000);
