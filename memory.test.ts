// The memory limit (memory.ts): what a chat is told near it and after a kill, and what "used" means.
import { test, expect } from "bun:test";
import { mkdirSync, writeFileSync, readFileSync } from "fs";
import { join } from "path";
import { CHAT_ENV, memoryLine, memoryPrompt, memoryWatch, nameOf, ownCgroup, readMemory, yieldFirst, type Mem, type Proc } from "./memory";
import { classifyUserRow } from "./user-rows";
import { tmpTracker } from "./tmpdirs";

const G = 2 ** 30, SELF = 1;
const proc = (pid: number, name: string, gigs: number, chat: string | null, ppid = 99): Proc => ({ pid, start: "s", ppid, bytes: gigs * G, name, chat });
function rig(limit = 10) {
  const s = { used: 1, kills: 0, procs: [] as Proc[], running: ["a", "b"], holding: [] as string[], now: 0 };
  const log: string[] = [], first: number[] = [];
  const check = memoryWatch({
    now: () => s.now, mem: (): Mem => ({ limit: limit * G, used: s.used * G, whole: false }), procs: () => s.procs, kills: () => s.kills, self: SELF,
    chatId: (id) => (id === "old" ? "a" : id), running: () => new Set(s.running), holding: () => new Set(s.holding),
    tell: (c, t) => log.push(`tell ${c} ${t}`), revive: (c, t) => log.push(`revive ${c} ${t}`), killed: (n, w) => log.push(`killed ${n} ${w}`), yieldFirst: (p) => first.push(p),
  });
  return { s, first, step: () => { check(); return log.splice(0); } };
}

test("near the limit: only the chat that uses it is told, once per climb", () => {
  const { s, step } = rig();
  s.procs = [proc(10, "claude", 0.3, "a", SELF), proc(11, "jest", 7, "old"), proc(12, "claude", 0.3, "b", SELF)];
  expect(step()).toEqual([]);
  s.used = 8.6;
  const [one, ...more] = step();
  expect(more).toEqual([]);
  expect(one).toStartWith("tell a Memory: 8.6 GB of 10 GB (86%) in use.");
  expect(one).toContain("jest 7 GB (this chat, pid 11)");
  s.used = 8; expect(step()).toEqual([]);
  s.used = 9; expect(step()).toEqual([]);   // still the same climb
  s.used = 5; expect(step()).toEqual([]);
  s.used = 9; expect(step()).toHaveLength(1);
});

test("a killed command: its chat is told, no other", () => {
  const { s, step } = rig();
  s.procs = [proc(10, "claude", 0.3, "a", SELF), proc(11, "jest", 7, "a"), proc(12, "claude", 0.3, "b", SELF), proc(13, "sleep", 0, "b")];
  step();
  s.procs = [s.procs[0], s.procs[2]]; s.kills = 1; s.used = 2;
  const out = step();
  expect(out.map((l) => l.slice(0, 8))).toEqual(["tell a M", "killed 1"]);
  expect(out[0]).toContain("killed 1 process(es). Likely: jest 7 GB (this chat). Now 2 GB of 10 GB (20%).");
  expect(step()).toEqual([]);
});

test("a killed chat is started again, and not a second time within 15 minutes", () => {
  const { s, step } = rig();
  const all = [proc(10, "claude", 6, "a", SELF), proc(12, "claude", 0.3, "b", SELF)];
  const die = () => { s.procs = all; s.running = ["a", "b"]; step(); s.procs = [all[1]]; s.running = ["b"]; s.kills++; return step().map((l) => l.slice(0, 8)); };
  expect(die()).toEqual(["revive a", "killed 1"]);
  s.now = 60_000; expect(die()).toEqual(["killed 1"]);
  s.now = 20 * 60_000; expect(die()).toEqual(["revive a", "killed 1"]);
});

test("an idle chat killed with its background work is started again; one that held nothing is not", () => {
  for (const [holding, want] of [[["a"], ["revive a", "killed 1"]], [[], ["killed 1"]]] as const) {
    const { s, step } = rig();
    s.running = []; s.holding = [...holding]; s.procs = [proc(10, "claude", 6, "a", SELF)]; step();
    s.procs = []; s.holding = []; s.kills = 1;
    expect(step().map((l) => l.slice(0, 8))).toEqual([...want]);
  }
});

test("killed too fast to be seen: every running chat is told", () => {
  const { s, step } = rig(); step(); s.kills = 1;
  const out = step();
  expect(out.map((l) => l.slice(0, 6))).toEqual(["tell a", "tell b", "killed"]);
  expect(out[0]).toContain("Likely: a process younger than 5 seconds.");
});

test("what a chat starts is killed first, the chat's own process and the app are left alone", () => {
  const { s, step, first } = rig();
  s.procs = [proc(1, "bun", 1, null), proc(10, "claude", 1, "a", SELF), proc(11, "chromium", 1, "a", 10)];
  step(); step();
  expect(first).toEqual([11]);
});

test("used leaves out the file cache, and the smallest limit on the way up counts", () => {
  const tmp = tmpTracker(), root = tmp.dir("ct-mem-"), inner = join(root, "a.slice", "b.service");
  mkdirSync(inner, { recursive: true });
  const put = (dir: string, max: string, current: number) => { writeFileSync(join(dir, "memory.max"), max + "\n"); writeFileSync(join(dir, "memory.current"), current + "\n"); writeFileSync(join(dir, "memory.stat"), "anon 100\ninactive_file 300\nactive_file 200\nslab_reclaimable 50\n"); };
  put(inner, "max", 900); put(join(root, "a.slice"), "4000", 1000);
  expect(readMemory(inner, root)).toEqual({ limit: 4000, used: 450, whole: false });
  put(inner, "2000", 900);
  expect(readMemory(inner, root)).toEqual({ limit: 2000, used: 350, whole: false });
  writeFileSync(join(inner, "memory.max"), "max"); writeFileSync(join(root, "a.slice", "memory.max"), "max");
  expect(readMemory(inner, root)?.whole).toBe(true); // no limit: the computer's memory
  expect(readMemory(null)?.whole).toBe(true);
  tmp.clean();
});

test("a process name never carries options or free text", () => {
  expect(nameOf("/usr/bin/node\0--max-old=1\0/x/jest.js\0--token=abc\0")).toBe("node jest.js");
  expect(nameOf("/usr/bin/curl\0-H\0Authorization: secret\0")).toBe("curl");
  expect(nameOf("/usr/bin/python3\0-c\0print('secret')\0")).toBe("python3");
});

test("the prompt names the limit; the app's messages show as notices", () => {
  expect(memoryPrompt({ limit: 6 * G, used: G, whole: false })).toContain("share 6 GB.");
  expect(memoryLine("a", { limit: 6 * G, used: 3 * G, whole: false }, [proc(1, "jest", 2, "a")])).toBe("Memory: 3 GB of 6 GB (50%) used by all chats, this chat 2 GB. Largest: jest 2 GB (this chat, pid 1).");
  for (const t of ["Memory: 8 GB of 10 GB (80%) in use.", "Trigger t1 you set at 12:00: x"]) expect(classifyUserRow(t, undefined, false, { stamped: false }).kind).toBe("notice");
});

test.if(process.platform === "linux" && !!ownCgroup())("a real process: the marker is read, the score is raised", async () => {
  const p = Bun.spawn(["sleep", "20"], { env: { ...process.env, [CHAT_ENV]: "chat-x" } });
  await Bun.sleep(100);
  const { readProcs } = await import("./memory");
  expect(readProcs().find((x) => x.pid === p.pid)).toMatchObject({ chat: "chat-x", name: "sleep", ppid: process.pid });
  yieldFirst(p.pid);
  expect(Number(readFileSync(`/proc/${p.pid}/oom_score_adj`, "utf8"))).toBeGreaterThanOrEqual(800);
  p.kill(); await p.exited;
});
