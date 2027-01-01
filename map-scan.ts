// What each chat did that the map shows: the artifacts it wrote, the files its tools touched and how many
// of its tool calls were in each project. Read from its transcript, appended bytes only.
import { homedir } from "os";
import { readFileSync, writeFileSync } from "fs";
import { resolve } from "path";
import { stat } from "fs/promises";
import { projectAt, type CircleDef } from "./circles.ts";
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

// #region work per project
export type Work = Record<string, number>; // project id -> tool calls in it
const NAMED = /(?:~\/|(?<![\w.~$}\/-])\/)[\w.@+\/-]+/g;
// One tool call counts once for each project it was in: its file or folder; for a command, the paths it
// names, else the folder the chat is in.
export function workIn(line: string, defs: CircleDef[], into: Work): void {
  if (!defs.length || !line.includes('"type":"assistant"') || !line.includes('"tool_use"')) return;
  let row: { type?: string; cwd?: string; message?: { content?: unknown } };
  try { row = JSON.parse(line); }
  catch (e) { console.error("[map-scan] line not read:", (e as Error).message); return; }
  if (row.type !== "assistant" || !Array.isArray(row.message?.content)) return;
  const cwd = row.cwd ?? "";
  for (const b of row.message.content as { type?: string; name?: string; input?: unknown }[]) {
    if (b.type !== "tool_use") continue;
    const input = (b.input ?? {}) as Record<string, unknown>;
    const file = [input.file_path, input.notebook_path, input.path].find((p): p is string => typeof p === "string");
    let paths = file === undefined ? [] : [file];
    const command = b.name === "Bash" && typeof input.command === "string" ? input.command : null;
    if (command !== null) paths = command.match(NAMED) ?? [];
    const at = (p: string) => projectAt(defs, resolve(cwd || "/", p.startsWith("~/") ? homedir() + p.slice(1) : p))?.id;
    const ids = new Set(paths.map(at).filter((id): id is string => !!id));
    if (!ids.size && command !== null && cwd) { const id = at(cwd); if (id) ids.add(id); }
    for (const id of ids) into[id] = (into[id] ?? 0) + 1;
  }
}
const defsKey = (defs: CircleDef[]) => defs.map((d) => `${d.id}:${d.roots.join(",")}`).join(" ");

// The counts of closed chats, whose transcripts can be gigabytes together: each is read behind the polls,
// one at a time, once per change, and the counts are kept on disk.
export function workStore(file: string) {
  let all: Record<string, { key: string; work: Work }> = {};
  try { const o: unknown = JSON.parse(readFileSync(file, "utf8")); if (o && typeof o === "object" && !Array.isArray(o)) all = o as typeof all; }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error("[map-scan] work not read:", e); }
  const queued = new Set<string>();
  let busy: Promise<void> = Promise.resolve(), unsaved = 0;
  const save = () => {
    unsaved = 0;
    try { writeFileSync(file, JSON.stringify(all)); } catch (e) { console.error("[map-scan] work not written:", e); }
  };
  const count = async (id: string, path: string, defs: CircleDef[]) => {
    const st = await stat(path), key = `${st.size} ${st.mtimeMs} ${defsKey(defs)}`;
    if (all[id]?.key === key) return;
    const work: Work = {};
    await readAppended(path, newState(), (l) => workIn(l, defs, work), () => {});
    all[id] = { key, work };
    if (++unsaved >= 20) save();
  };
  return {
    get: (id: string): Work | undefined => (Object.hasOwn(all, id) ? all[id].work : undefined),
    add: (id: string, path: string, defs: CircleDef[]): void => {
      if (queued.has(id)) return;
      queued.add(id);
      busy = busy.then(() => count(id, path, defs)).catch((e) => console.error("[map-scan] work not counted:", id, e))
        .finally(() => { queued.delete(id); if (!queued.size && unsaved) save(); });
    },
    idle: (): Promise<void> => busy,
  };
}
// #endregion

const UNUSED_MS = 10 * 60_000; // a chat nobody asked about this long is let go

export function chatScan(clock: () => number = Date.now) {
  type Chat = { st: ReadState; made: Made[]; touches: Touch[]; counting: Work; work?: Work; defs: string; ask: string; busy: Promise<void>; seen: string; used: number };
  const chats = new Map<string, Chat>();
  const scan = (id: string, path: string, defs: CircleDef[] = []): Promise<void> => {
    const now = clock();
    for (const [other, old] of chats) if (now - old.used > UNUSED_MS) chats.delete(other);
    const k = chats.get(id) ?? { st: newState(), made: [] as Made[], touches: [] as Touch[], counting: {} as Work, defs: defsKey(defs), ask: "", busy: Promise.resolve(), seen: "", used: now };
    chats.set(id, k);
    k.used = now;
    k.busy = k.busy.then(async () => { // one reader per chat
      const st = await stat(path), key = defsKey(defs), seen = `${path} ${st.ino} ${st.size} ${st.mtimeMs} ${key}`;
      if (seen === k.seen) return;
      const reset = () => { k.made = []; k.touches = []; k.counting = {}; k.ask = ""; };
      if (key !== k.defs) { k.st = newState(); k.defs = key; reset(); } // other roots: counted again
      await readAppended(path, k.st, (l) => {
        const found = madeIn(l), more = touchesIn(l);
        if (found.length) k.made = keep(k.made, found.map((m) => askedFor(m, k.ask)));
        k.ask = askIn(l) || k.ask;
        if (more.length) k.touches = [...k.touches, ...more].slice(-TOUCHES);
        workIn(l, defs, k.counting);
      }, reset);
      k.work = { ...k.counting }; // whole reads only: half a count would move the chat about
      k.seen = seen;
    }).catch((e) => console.error("[map-scan] scan failed:", id, e));
    return k.busy;
  };
  return { scan, list: (id: string): Made[] => chats.get(id)?.made ?? [], touches: (id: string): Touch[] => chats.get(id)?.touches ?? [], work: (id: string): Work | undefined => chats.get(id)?.work, size: () => chats.size };
}
