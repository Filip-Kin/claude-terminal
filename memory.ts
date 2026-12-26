// Memory: every chat knows the limit it shares with the others, and hears when it is near or was passed.
//
// All chats of an instance run under one limit: MemoryMax on the owner's service, --memory on a guest's
// container. The kernel kills a process when it is reached, and that can be a chat. 2026-12-25: eight kills in
// a day and a half on the owner's box, and no chat was told. So:
//  - every chat's prompt names the limit, my_usage gives the use now (memoryPrompt, memoryLine);
//  - near the limit the running chats that use the most are told, once per climb;
//  - after a kill the chat that lost a process is told, and a chat that was killed itself is started again;
//  - what a chat starts is killed before the chat (oom_score_adj).
//
// "Used" leaves out the file cache: the kernel drops that before it kills anything.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const CG = "/sys/fs/cgroup";
const WARN = 0.85, CALM = 0.7;            // told at WARN, again only after the use was under CALM
const BIG = 0.15;                         // of the use: a chat with less is not told
const TOOL_OOM = 800;                     // the score ct-tool-oom gives a chat's shell commands
const REVIVE_GAP_MS = 15 * 60_000;        // a chat that is killed again so soon is not started a second time
export const CHAT_ENV = "CT_MEM_CHAT";    // in a chat's process, so in everything it starts

export type Mem = { limit: number; used: number; whole: boolean }; // whole: no limit set, the computer's memory
export type Proc = { pid: number; start: string; ppid: number; bytes: number; name: string; chat: string | null };

// #region reading
const read = (f: string): string | null => { try { return readFileSync(f, "utf8"); } catch { return null; } };
const field = (s: string, k: string): number => Number(new RegExp(`^${k}:?\\s+(\\d+)`, "m").exec(s)?.[1] ?? 0);

/** The cgroup this process runs in, as a folder; null without cgroup v2. */
export function ownCgroup(root = CG): string | null {
  const p = read("/proc/self/cgroup")?.split("\n").find((l) => l.startsWith("0::"))?.slice(3).trim();
  return p ? join(root, p) : null;
}
export function readMemory(dir = ownCgroup(), root = CG): Mem | null {
  let best: { dir: string; limit: number } | null = null;
  for (let d = dir; d && d.startsWith(root); d = dirname(d)) { // a parent's limit counts too
    const limit = Number(read(join(d, "memory.max"))?.trim() || NaN);
    if (Number.isFinite(limit) && (!best || limit < best.limit)) best = { dir: d, limit };
  }
  if (best) {
    const stat = read(join(best.dir, "memory.stat")) ?? "", current = Number(read(join(best.dir, "memory.current")) ?? NaN);
    if (!Number.isFinite(current)) return null;
    return { limit: best.limit, used: Math.max(0, current - field(stat, "inactive_file") - field(stat, "active_file") - field(stat, "slab_reclaimable")), whole: false };
  }
  const info = read("/proc/meminfo"), total = info ? field(info, "MemTotal") * 1024 : 0;
  return total ? { limit: total, used: total - field(info!, "MemAvailable") * 1024, whole: true } : null;
}
const oomKills = (dir: string | null): number => { const s = dir && read(join(dir, "memory.events")); return s ? field(s, "oom_kill") : -1; };

const PAGE = 4096;
const owner = new Map<string, string | null>(); // pid and start time -> chat: a process keeps its environment
export function readProcs(dir = ownCgroup()): Proc[] {
  const out: Proc[] = [], live = new Set<string>();
  for (const id of (dir && read(join(dir, "cgroup.procs")))?.split("\n") ?? []) {
    const pid = Number(id), stat = pid ? read(`/proc/${pid}/stat`) : null, m = stat && read(`/proc/${pid}/statm`)?.split(" ").map(Number);
    if (!stat || !m) continue;
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" "), start = rest[19], key = `${pid} ${start}`;
    live.add(key);
    if (!owner.get(key)) { const env = read(`/proc/${pid}/environ`); owner.set(key, env?.split("\0").find((x) => x.startsWith(CHAT_ENV + "="))?.slice(CHAT_ENV.length + 1) || null); }
    out.push({ pid, start, ppid: Number(rest[1]), bytes: Math.max(0, m[1] - m[2]) * PAGE, name: nameOf(read(`/proc/${pid}/cmdline`) || "") || stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")), chat: owner.get(key) ?? null });
  }
  for (const k of owner.keys()) if (!live.has(k)) owner.delete(k);
  return out;
}
// A command line cut to what tells it apart: program and first plain argument, folders left out. Never the
// rest: options can hold a password, and one chat's text would show in another.
export function nameOf(cmdline: string): string {
  const base = (s: string) => s.split("/").pop() || s;
  const [prog = "", ...args] = cmdline.split("\0").filter(Boolean);
  const arg = /^(node|bun|deno|python[\d.]*|uv|npx|npm|java|ruby|perl|php)$/.test(base(prog)) ? args.find((a) => !a.startsWith("-") && /^[\w@./-]+$/.test(a)) : undefined;
  return [base(prog), ...(arg ? [base(arg)] : [])].join(" ").slice(0, 60);
}
// #endregion

// #region words
export const gb = (n: number): string => (n >= 1e9 / 2 ? `${(n / 2 ** 30).toFixed(1).replace(/\.0$/, "")} GB` : `${Math.round(n / 2 ** 20)} MB`);
const share = (m: Mem): string => `${gb(m.used)} of ${gb(m.limit)} (${Math.round((m.used / m.limit) * 100)}%)`;
const whose = (p: Proc, chat: string): string => (p.chat === chat ? "this chat" : p.chat ? "another chat" : "the app");
const largest = (ps: Proc[], chat: string): string => [...ps].sort((a, b) => b.bytes - a.bytes).slice(0, 4).map((p) => `${p.name} ${gb(p.bytes)} (${whose(p, chat)}, pid ${p.pid})`).join(", ");
const LESS = "Run heavy work one at a time with fewer workers, and stop what you no longer need.";

export function memoryPrompt(m = readMemory()): string {
  if (!m) return "";
  return [
    "",
    `- Memory: all chats here and everything they start share ${gb(m.limit)}. At the limit the system kills a`,
    "  process, which can be your command or a whole chat. Before heavy work (a build, a test suite, several",
    "  browsers) read the use with mcp__chats__my_usage. A message that starts with `Memory:` is from this app.",
  ].join("\n");
}
/** For a chat woken after the whole service died without being stopped. */
export function crashNote(m = readMemory()): string {
  return m ? `\nThis was not a planned restart. A likely cause is the memory limit of ${gb(m.limit)} that all chats share. ${LESS}` : "";
}
export function memoryLine(chat: string, m = readMemory(), ps = m ? readProcs() : []): string | null {
  if (!m) return null;
  const mine = ps.filter((p) => p.chat === chat).reduce((n, p) => n + p.bytes, 0);
  return `Memory: ${share(m)} used by ${m.whole ? "the whole computer" : "all chats"}, this chat ${gb(mine)}. Largest: ${largest(ps, chat)}.`;
}
// #endregion

// #region the watch
export type MemHost = {
  now(): number;
  mem(): Mem | null; procs(): Proc[]; kills(): number;
  self: number;                                            // this server's pid: its children are the chats' engines
  chatId(id: string): string;                              // the id a chat has now (an edit gives it a new one)
  running(): Set<string>;                                  // chats in a turn
  holding(): Set<string>;                                  // idle chats with background work
  tell(chat: string, text: string): void;                  // into the running turn
  revive(chat: string, text: string): void;                // as a turn of its own
  killed(n: number, what: string): void;                   // the log and the push
  yieldFirst(pid: number): void;
};
/** One reading. Called every few seconds; keeps what it needs from the reading before. */
export function memoryWatch(h: MemHost): () => void {
  let kills = h.kills(), before: Proc[] = [], busy = new Set<string>(), warned = false;
  const revived = new Map<string, number>(), marked = new Set<string>();
  const keyOf = (p: Proc) => `${p.pid} ${p.start}`, engine = (p: Proc) => !!p.chat && p.ppid === h.self;
  return () => {
    const m = h.mem(), ps = h.procs().map((p) => (p.chat ? { ...p, chat: h.chatId(p.chat) } : p)), running = h.running(), n = h.kills();
    const live = new Set(ps.map(keyOf));
    for (const p of ps) if (p.chat && !engine(p) && !marked.has(keyOf(p))) { marked.add(keyOf(p)); h.yieldFirst(p.pid); }
    for (const k of marked) if (!live.has(k)) marked.delete(k);
    const by = new Map<string, number>();
    for (const p of ps) if (p.chat) by.set(p.chat, (by.get(p.chat) ?? 0) + p.bytes);
    const top = [...by].filter(([c]) => running.has(c)).sort((a, b) => b[1] - a[1]);

    if (kills >= 0 && n > kills) {
      const count = n - kills, gone = before.filter((p) => !live.has(keyOf(p))).sort((a, b) => b.bytes - a.bytes);
      // A process that ended on its own in the same seconds looks the same, so the largest are named as likely.
      const likely = gone.slice(0, count), dead = gone.filter((p) => engine(p) && busy.has(p.chat!) && !running.has(p.chat!));
      const text = (chat: string, own: boolean) => {
        const what = likely.map((p) => `${p.name} ${gb(p.bytes)} (${whose(p, chat)})`).join(", ") || "a process younger than 5 seconds";
        return `Memory: the limit${m ? ` of ${gb(m.limit)}` : ""} was reached and the system killed ${count} process(es)${own ? ", this chat's own among them" : ""}. Likely: ${what}.${m ? ` Now ${share(m)}.` : ""} ${LESS}${own ? " Continue where you were." : ""}`;
      };
      const told = new Set<string>();
      for (const p of dead) {
        told.add(p.chat!);
        if (h.now() - (revived.get(p.chat!) ?? -Infinity) < REVIVE_GAP_MS) continue;
        revived.set(p.chat!, h.now()); h.revive(p.chat!, text(p.chat!, true));
      }
      const lost = likely.flatMap((p) => (p.chat ? [p.chat] : []));
      for (const c of lost.length ? lost : running) if (!told.has(c) && running.has(c)) { told.add(c); h.tell(c, text(c, false)); }
      h.killed(count, `Limit ${m ? gb(m.limit) : "unknown"}. Likely ${likely.map((p) => `${p.name} ${gb(p.bytes)}`).join(", ") || "a short-lived process"}`);
      warned = true; // it was at the limit: the next warning waits for a new climb
    } else if (m && !warned && m.used >= WARN * m.limit) {
      warned = true;
      const big = top.filter(([, b]) => b >= BIG * m.used).map(([c]) => c);
      for (const c of big.length ? big : top.slice(0, 1).map(([c]) => c)) h.tell(c, `Memory: ${share(m)} in use. At the limit the system kills a process, which can be a chat. Largest: ${largest(ps, c)}. ${LESS}`);
    }
    if (m && m.used < CALM * m.limit) warned = false;
    kills = n; before = ps; busy = new Set([...running, ...h.holding()]);
  };
}
/** Killed before a chat's own process. Raising it needs no rights. */
export function yieldFirst(pid: number): void {
  try { const f = `/proc/${pid}/oom_score_adj`; if (Number(readFileSync(f, "utf8")) < TOOL_OOM) writeFileSync(f, String(TOOL_OOM)); } catch { /* ended */ }
}
export const killCount = (): number => oomKills(ownCgroup());
// #endregion
