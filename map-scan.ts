// What each chat did that the map shows: the artifacts it wrote, the files its tools touched and how many
// of its tool calls were in each circle. Read from its transcript, appended bytes only.
import { homedir } from "os";
import { readFileSync, writeFileSync } from "fs";
import { resolve } from "path";
import { open, stat } from "fs/promises";
import { placeIn, type CircleDef, type Place, type Work } from "./circles.ts";
import { opOf, type Op } from "./chat-tail.ts";
import { parseAssistant, UNTITLED, type Artifact } from "./app/artifact-parse.ts";
import { HIDDEN_STRIP, shortTitle } from "./user-rows.ts";
import { newState, readAppended, type ReadState } from "./transcript-lines.ts";

export type Made = { key: string; at: number; artifact: Artifact };
export const PER_CHAT = 6;

// The finished artifacts of one transcript line; [] for every line that is not a chat's own reply with a fence.
export function madeIn(line: string): Made[] {
  if (!line.includes('"type":"assistant"') || !(line.includes("```") || line.includes("~~~"))) return [];
  let row: { type?: string; isSidechain?: boolean; timestamp?: string; message?: { content?: unknown } };
  try { row = JSON.parse(line); }
  catch (e) { console.error("[map-scan] line not read:", (e as Error).message); return []; }
  if (row.type !== "assistant" || row.isSidechain || !Array.isArray(row.message?.content)) return [];
  const at = Date.parse(row.timestamp ?? "") || 0;
  return (row.message.content as { type?: string; text?: unknown }[]).flatMap((b) => (b.type === "text" && typeof b.text === "string" ? parseAssistant(b.text) : []))
    .flatMap((s) => (s.type === "artifact" && !s.artifact.writing ? [{ key: s.artifact.id.slice(s.artifact.id.indexOf("-") + 1), at, artifact: s.artifact }] : []));
}

// The first words of what the person asked for in this line; "" for any other line.
export function askIn(line: string): string {
  if (!line.includes('"type":"user"') || line.includes('"tool_result"')) return "";
  let row: { type?: string; isSidechain?: boolean; isMeta?: boolean; message?: { content?: unknown } };
  try { row = JSON.parse(line); }
  catch (e) { console.error("[map-scan] line not read:", (e as Error).message); return ""; }
  if (row.type !== "user" || row.isSidechain || row.isMeta) return "";
  const c = row.message?.content;
  const text = typeof c === "string" ? c : Array.isArray(c) ? (c as { type?: string; text?: unknown }[]).map((b) => (b.type === "text" && typeof b.text === "string" ? b.text : "")).join("") : "";
  const typed = text.replace(HIDDEN_STRIP, "").trim();
  return typed.startsWith("<") ? "" : shortTitle(typed);
}
// A block with no words of its own is called by what was asked for.
export const askedFor = (m: Made, ask: string): Made => (ask && m.artifact.title === UNTITLED[m.artifact.kind] ? { ...m, artifact: { ...m.artifact, title: ask } } : m);

// The newest PER_CHAT, one per body: a block written again moves to its newer time.
export function keep(list: readonly Made[], more: readonly Made[]): Made[] {
  const byKey = new Map(list.map((m) => [m.key, m]));
  for (const m of more) byKey.set(m.key, m);
  return [...byKey.values()].sort((a, b) => b.at - a.at).slice(0, PER_CHAT);
}

// #region file operations
export type Touch = { at: number; op: Op; path: string };
export const TOUCHES = 60;
// The absolute path a tool call reads or writes; null: it touches no file. `cwd`: the chat's at that line.
export function touched(name: string, input: unknown, cwd: string): { op: Op; path: string } | null {
  const op = opOf(name, input);
  if (!op) return null;
  const o = (input ?? {}) as Record<string, unknown>, text = (v: unknown) => (typeof v === "string" ? v : "");
  let path = text(o.file_path) || text(o.notebook_path) || text(o.path);
  if (name === "Bash") { // a commit: in the directory it names, else where the chat is
    const command = text(o.command), dir = /\bgit\s+-C\s+("[^"]+"|'[^']+'|[^\s;&|]+)/.exec(command) ?? /(?:^|[;&|]\s*)cd\s+("[^"]+"|'[^']+'|[^\s;&|]+)/.exec(command);
    path = dir ? dir[1].replace(/^["']|["']$/g, "") : ".";
  }
  if (path === "~" || path.startsWith("~/")) path = homedir() + path.slice(1);
  if (!path && !cwd) return null;
  return { op, path: resolve(cwd || "/", path || ".") };
}
export function touchesIn(line: string): Touch[] {
  if (!line.includes('"type":"assistant"') || !line.includes('"tool_use"')) return [];
  let row: { type?: string; timestamp?: string; cwd?: string; message?: { content?: unknown } };
  try { row = JSON.parse(line); }
  catch (e) { console.error("[map-scan] line not read:", (e as Error).message); return []; }
  if (row.type !== "assistant" || !Array.isArray(row.message?.content)) return [];
  const at = Date.parse(row.timestamp ?? "") || 0;
  return (row.message.content as { type?: string; name?: string; input?: unknown }[]).flatMap((b) => {
    const t = b.type === "tool_use" && b.name ? touched(b.name, b.input, row.cwd ?? "") : null;
    return t ? [{ at, ...t }] : [];
  });
}
// #endregion

// #region work per circle
const NAMED = /(?:~\/|(?<![\w.~$}\/-])\/)[\w.@+\/-]+/g;
const HEREDOC = /<<-?[ \t]*(["']?)(\w+)\1([^\n]*)\n[\s\S]*?\n[ \t]*\2(?=\n|$)/g;
const LOOKS = /^(?:(?:sudo|timeout [\d.]+[smh]?|[A-Za-z_]\w*=\S*)\s+)*(?:cat|head|tail|grep|egrep|rg|ls|wc|stat|file|du|tree|jq|sort|uniq|cut|column|nl|diff|echo|printf|cd|pwd|sed -n|find(?![^\n]*\s-(?:delete|exec))|git(?:\s+-C\s+\S+)?\s+(?:log|show|diff|status|grep|blame|ls-files))(?=\s|$)/;
const WRITES = /(?<![0-9&<>=-])>(?!&|\s*\/dev\/null)/; // output sent to a file
// A quoted string, an escape, a separator, or anything else: a `|` inside quotes separates nothing.
const PIECE = /"(?:[^"\\]|\\[\s\S])*"|'[^']*'|\\[\s\S]|&&|\|\||[;\n|]|[^"'\\;\n|&]+|[\s\S]/g;
const SEPARATOR = /^(?:&&|\|\||[;\n|])$/, QUOTED = /"(?:[^"\\]|\\[\s\S])*"|'[^']*'/g;
function split(command: string): string[] {
  const parts = [""];
  for (const piece of command.match(PIECE) ?? []) {
    if (SEPARATOR.test(piece)) parts.push("");
    else parts[parts.length - 1] += piece;
  }
  return parts.map((t) => t.trim()).filter(Boolean);
}
// The parts of a command and whether each only looks. In a command that also does something, a `cd` is
// where it did it.
export function segments(command: string): { text: string; looks: boolean }[] {
  const parts = split(command.replace(HEREDOC, "$3")).map((text) => ({ text, looks: LOOKS.test(text) && !WRITES.test(text.replace(QUOTED, '""')) }));
  return parts.every((p) => p.looks) ? parts : parts.map((p) => (/^cd\s/.test(p.text) ? { ...p, looks: false } : p));
}
// The file a part runs is a tool it uses, not a place it works in.
const PROGRAM = /^(?:(?:sudo|timeout [\d.]+[smh]?|[A-Za-z_]\w*=\S*)\s+)*(?:~|\.{1,2})?\/\S*/;
// One tool call counts once for each circle it was in: its file or folder; for a command, the paths it
// names, else the folder the chat is in. Writing or running there outweighs reading there (circles.ts).
export function workIn(line: string, place: Place, into: Work): void {
  if (!line.includes('"type":"assistant"') || !line.includes('"tool_use"')) return;
  let row: { type?: string; cwd?: string; message?: { content?: unknown } };
  try { row = JSON.parse(line); }
  catch (e) { console.error("[map-scan] line not read:", (e as Error).message); return; }
  if (row.type !== "assistant" || !Array.isArray(row.message?.content)) return;
  const cwd = row.cwd ?? "";
  for (const b of row.message.content as { type?: string; name?: string; input?: unknown }[]) {
    if (b.type !== "tool_use") continue;
    const input = (b.input ?? {}) as Record<string, unknown>;
    const ids = new Map<string, boolean>(); // circle -> only read
    const add = (p: string, looks: boolean) => {
      const id = place(resolve(cwd || "/", p === "~" || p.startsWith("~/") ? homedir() + p.slice(1) : p));
      if (id) ids.set(id, looks && ids.get(id) !== false);
    };
    if (b.name === "Bash" && typeof input.command === "string") {
      const parts = segments(input.command);
      for (const part of parts) for (const p of part.text.replace(PROGRAM, "").match(NAMED) ?? []) add(p, part.looks);
      if (!ids.size && cwd) add(cwd, parts.every((p) => p.looks));
    } else {
      const file = [input.file_path, input.notebook_path, input.path].find((p): p is string => typeof p === "string");
      if (file !== undefined) add(file, opOf(b.name ?? "", input) === "read");
    }
    for (const [id, looks] of ids) {
      const n = Object.hasOwn(into, id) ? into[id] : (into[id] = [0, 0]);
      n[looks ? 1 : 0]++;
    }
  }
}
const copy = (work: Work): Work => Object.fromEntries(Object.entries(work).map(([id, [a, r]]) => [id, [a, r]]));
const COUNT_RULE = 3; // raised when the way of counting changes: every chat is counted again
const defsKey = (defs: CircleDef[], homes: string[]) => [COUNT_RULE, ...homes, ...defs.map((d) => `${d.id}:${d.roots.join(",")}`)].join(" ");

// A chat's count and how far its transcript is counted. `rule`: what it was counted under.
type Counted = { rule: string; size: number; mtimeMs: number; head: string; st: ReadState; work: Work };
const HEAD = 256, SAVE_MS = 30_000;
async function headOf(path: string): Promise<string> {
  const f = await open(path, "r");
  try { const b = Buffer.alloc(HEAD); return b.toString("latin1", 0, (await f.read(b, 0, HEAD, 0)).bytesRead); }
  finally { await f.close(); }
}
// Where every chat worked, kept on disk with the place in its transcript the count reached: only what was
// appended since is read. Transcripts together are gigabytes, so one not counted yet is read behind the
// polls, one at a time. One that shrank, was replaced or has another beginning is counted again.
export function workStore(file: string, clock: () => number = Date.now) {
  let all: Record<string, Counted> = {};
  try { const o: unknown = JSON.parse(readFileSync(file, "utf8")); if (o && typeof o === "object" && !Array.isArray(o)) all = o as typeof all; }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error("[map-scan] work not read:", e); }
  // counted under another rule: the numbers mean something else
  for (const [id, entry] of Object.entries(all)) if (!entry.rule?.startsWith(`${COUNT_RULE} `)) delete all[id];
  const running = new Map<string, Promise<void>>(), looked = new Map<string, number>(), queued = new Set<string>();
  let behind: Promise<void> = Promise.resolve(), unsaved = false, fresh = false, savedAt = 0, version = 0;
  const save = () => {
    unsaved = fresh = false; savedAt = clock();
    try { writeFileSync(file, JSON.stringify(all)); } catch (e) { console.error("[map-scan] work not written:", e); }
  };
  // Written every SAVE_MS, also while chats wait, and at once when the last first count is done. Appended
  // bytes can be read again after a restart.
  const settle = () => { if (unsaved && (clock() - savedAt >= SAVE_MS || (fresh && !running.size && !queued.size))) save(); };
  const count = async (id: string, path: string, defs: CircleDef[], homes: string[]) => {
    const info = await stat(path), rule = defsKey(defs, homes), was = Object.hasOwn(all, id) ? all[id] : undefined;
    if (was && was.rule === rule && was.size === info.size && was.mtimeMs === info.mtimeMs) return;
    const head = await headOf(path);
    const on = was && was.rule === rule && head.startsWith(was.head) ? was : undefined;
    const work: Work = on ? copy(on.work) : {}, st = on ? { ...on.st } : newState(), place = placeIn(defs, homes);
    await readAppended(path, st, (l) => workIn(l, place, work), () => { for (const k of Object.keys(work)) delete work[k]; });
    all[id] = { rule, size: info.size, mtimeMs: info.mtimeMs, head, st, work };
    unsaved = true; version++;
    if (!was) fresh = true;
  };
  const run = (id: string, path: string, defs: CircleDef[], homes: string[]): Promise<void> => {
    let busy = running.get(id);
    if (!busy) {
      busy = count(id, path, defs, homes).catch((e) => console.error("[map-scan] work not counted:", id, e)).finally(() => { running.delete(id); settle(); });
      running.set(id, busy);
    }
    return busy;
  };
  return {
    get: (id: string): Work | undefined => (Object.hasOwn(all, id) ? all[id].work : undefined),
    works: (): Work[] => Object.values(all).map((c) => c.work),
    version: (): number => version, // raised by every count that changed something
    // A chat on the map: now, every time.
    now: run,
    // Any other: behind, one at a time, and looked at no more than once in `everyMs`.
    later: (id: string, path: string, defs: CircleDef[], homes: string[] = [], everyMs = 0): void => {
      const last = looked.get(id);
      if (queued.has(id) || (last !== undefined && clock() - last < everyMs)) return;
      queued.add(id);
      looked.set(id, clock());
      behind = behind.then(() => run(id, path, defs, homes)).finally(() => { queued.delete(id); settle(); });
    },
    idle: async (): Promise<void> => {
      await Promise.all([behind, ...running.values()]);
      if (unsaved) save();
    },
  };
}
// #endregion

const UNUSED_MS = 10 * 60_000; // a chat nobody asked about this long is let go

export function chatScan(clock: () => number = Date.now) {
  type Chat = { st: ReadState; made: Made[]; touches: Touch[]; ask: string; busy: Promise<void>; seen: string; used: number };
  const chats = new Map<string, Chat>();
  const scan = (id: string, path: string): Promise<void> => {
    const now = clock();
    for (const [other, old] of chats) if (now - old.used > UNUSED_MS) chats.delete(other);
    const k = chats.get(id) ?? { st: newState(), made: [] as Made[], touches: [] as Touch[], ask: "", busy: Promise.resolve(), seen: "", used: now };
    chats.set(id, k);
    k.used = now;
    k.busy = k.busy.then(async () => { // one reader per chat
      const st = await stat(path), seen = `${path} ${st.ino} ${st.size} ${st.mtimeMs}`;
      if (seen === k.seen) return;
      const reset = () => { k.made = []; k.touches = []; k.ask = ""; };
      await readAppended(path, k.st, (l) => {
        const found = madeIn(l), more = touchesIn(l);
        if (found.length) k.made = keep(k.made, found.map((m) => askedFor(m, k.ask)));
        k.ask = askIn(l) || k.ask;
        if (more.length) k.touches = [...k.touches, ...more].slice(-TOUCHES);
      }, reset);
      k.seen = seen;
    }).catch((e) => console.error("[map-scan] scan failed:", id, e));
    return k.busy;
  };
  return { scan, list: (id: string): Made[] => chats.get(id)?.made ?? [], touches: (id: string): Touch[] => chats.get(id)?.touches ?? [], size: () => chats.size };
}
