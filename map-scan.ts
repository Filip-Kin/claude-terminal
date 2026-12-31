// What each chat did that the map shows: the artifacts it wrote and the files its tools touched. Read from
// its transcript, appended bytes only.
import { homedir } from "os";
import { resolve } from "path";
import { opOf, type Op } from "./chat-tail.ts";
import { parseAssistant, type Artifact } from "./app/artifact-parse.ts";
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

export function chatScan() {
  const chats = new Map<string, { st: ReadState; made: Made[]; touches: Touch[]; busy: Promise<void> }>();
  const scan = (id: string, path: string): Promise<void> => {
    const k = chats.get(id) ?? { st: newState(), made: [] as Made[], touches: [] as Touch[], busy: Promise.resolve() };
    chats.set(id, k);
    k.busy = k.busy.then(async () => { // one reader per chat
      await readAppended(path, k.st, (l) => {
        const found = madeIn(l), more = touchesIn(l);
        if (found.length) k.made = keep(k.made, found);
        if (more.length) k.touches = [...k.touches, ...more].slice(-TOUCHES);
      }, () => { k.made = []; k.touches = []; });
    }).catch((e) => console.error("[map-scan] scan failed:", id, e));
    return k.busy;
  };
  return { scan, list: (id: string): Made[] => chats.get(id)?.made ?? [], touches: (id: string): Touch[] => chats.get(id)?.touches ?? [] };
}
