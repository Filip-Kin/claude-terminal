// The chat map's circles (2026-12-31): which project a chat or a memory note belongs to, and the hidden
// context of a chat started inside a circle. Every source is optional: a server without them (a guest)
// gets circles from the chats' folders only.
import { readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "fs";
import { homedir } from "os";
import { basename, join } from "path";

export type CircleConfig = { roots?: string; state?: string; memory?: string };
export type CircleNote = { file: string; name: string; description: string; label: string; at: number };
export type CircleDef = { id: string; roots: string[]; rules: string[] };
export const HOME_ID = "home", HOME_NAME = "Home";
const DIR = "dir:";

// #region sources
// config.json `circles`, else the places under $HOME.
export function circlePaths(cfg: CircleConfig = {}, home = process.env.HOME || homedir()): Required<CircleConfig> {
  return {
    roots: cfg.roots ?? join(home, ".claude", "project-roots.txt"),
    state: cfg.state ?? join(home, ".claude", "state", "project-context"),
    memory: cfg.memory ?? join(home, ".claude", "projects", home.replace(/[^A-Za-z0-9]/g, "-"), "memory"),
  };
}

// A file's value, read again only when the file changed. A missing file is the empty value.
function byMtime<T>(read: (text: string) => T, empty: T): (path: string) => T {
  const cache = new Map<string, { key: string; value: T }>();
  return (path) => {
    try {
      const st = statSync(path), key = `${st.mtimeMs} ${st.size}`, hit = cache.get(path);
      if (hit?.key === key) return hit.value;
      const value = read(readFileSync(path, "utf8"));
      cache.set(path, { key, value });
      return value;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error(`[circles] not read: ${path}`, (e as Error).message);
      cache.delete(path);
      return empty;
    }
  };
}

const real = (p: string): string => { try { return realpathSync(p); } catch { return p; } }; // a root that is gone keeps its written path
const trim = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p);

// `<root> <rules file>...` per line. The project is the folder of the rules file under project-rules;
// several roots can name one project. No such file: the root's folder name.
export function parseRoots(text: string): CircleDef[] {
  const out = new Map<string, CircleDef>();
  for (const line of text.split("\n")) {
    const [root, ...rules] = line.split("#")[0].trim().split(/\s+/);
    if (!root) continue;
    const id = rules.map((r) => /\/project-rules\/([^/]+)\//.exec(r)?.[1]).find(Boolean) ?? basename(trim(root));
    const def = out.get(id) ?? { id, roots: [], rules: [] };
    def.roots.push(trim(real(root)));
    for (const r of rules) if (!def.rules.includes(r)) def.rules.push(r);
    out.set(id, def);
  }
  return [...out.values()];
}
export const readRoots = byMtime(parseRoots, [] as CircleDef[]);

// The project roots a chat touched, in the order it touched them (a hook writes these lines).
const stateLines = byMtime((text) => text.split("\n").flatMap((l) => (l.startsWith("root:") ? [trim(l.slice(5).trim())] : [])), [] as string[]);
export const stateRoots = (dir: string, id: string): string[] => (/^[A-Za-z0-9-]+$/.test(id) ? stateLines(join(dir, id)) : []);

// The project whose root holds the path; the longest root wins.
export function projectAt(defs: CircleDef[], path: string): CircleDef | null {
  let best: CircleDef | null = null, length = 0;
  for (const d of defs) for (const r of d.roots) if (r.length > length && (path === r || path.startsWith(r + "/"))) { best = d; length = r.length; }
  return best;
}
// #endregion

// #region chat -> circle
// A folder that is no project: a circle of its own, unless it says nothing about a topic (the home or
// default folder and those above it, scratch space, hidden folders).
export function dirCircle(cwd: string | null, homes: string[]): string | null {
  const path = cwd ? trim(cwd) : "";
  if (!path.startsWith("/") || path === "/" || path === "/tmp" || path.startsWith("/tmp/") || path.includes("/.")) return null;
  if (homes.some((h) => h === path || h.startsWith(path + "/"))) return null;
  return DIR + path;
}
export interface CircleSources {
  defs: CircleDef[];
  homes: string[];
  record: (id: string) => string | undefined; // chats started in a circle
  roots: (id: string) => string[];
  work?: (id: string) => Record<string, number> | undefined; // tool calls per project (map-scan.ts)
  cwd: (id: string) => Promise<string | null>;
  parent: (id: string) => string | null;
}
// The project most of a chat's tool calls were in; a tie goes to the root it touched first.
function mostWorked(work: Record<string, number>, roots: string[], defs: CircleDef[]): string | null {
  const first = (id: string) => { const at = roots.findIndex((r) => projectAt(defs, r)?.id === id); return at < 0 ? roots.length : at; };
  const known = Object.entries(work).filter(([id, n]) => n > 0 && defs.some((d) => d.id === id));
  return known.sort((a, b) => b[1] - a[1] || first(a[0]) - first(b[0]))[0]?.[0] ?? null;
}
// The record of a chat started on the map, else the project it worked in most (not counted yet: the first
// root it touched), else the project its folder is in, else its starter's circle, else its folder's own
// circle, else Home.
export async function circleOf(id: string, src: CircleSources, seen = new Set<string>()): Promise<string> {
  seen.add(id);
  const recorded = src.record(id);
  if (recorded) return recorded;
  const roots = src.roots(id);
  const most = mostWorked(src.work?.(id) ?? {}, roots, src.defs);
  if (most) return most;
  const touched = roots[0] ? projectAt(src.defs, roots[0]) : null;
  if (touched) return touched.id;
  const cwd = await src.cwd(id);
  const inside = cwd ? projectAt(src.defs, cwd) : null;
  if (inside) return inside.id;
  const parent = src.parent(id);
  if (parent && !seen.has(parent)) {
    const above = await circleOf(parent, src, seen);
    if (above !== HOME_ID) return above;
  }
  return dirCircle(cwd, src.homes) ?? HOME_ID;
}
// Name and root of a circle id; null: no such circle.
export function circleInfo(id: string, defs: CircleDef[], defaultCwd: string): { id: string; name: string; root: string } | null {
  if (id === HOME_ID) return { id, name: HOME_NAME, root: defaultCwd };
  if (id.startsWith(DIR)) return { id, name: basename(id.slice(DIR.length)), root: id.slice(DIR.length) };
  const def = defs.find((d) => d.id === id);
  if (!def) return null;
  const root = def.roots.find((r) => { try { return statSync(r).isDirectory(); } catch { return false; } }); // a worktree root may be gone
  return { id, name: id, root: root ?? defaultCwd };
}

// claude-app-circles.json: chat id -> circle, written for a chat started on the map.
export function recordStore(file: string): { get: (id: string) => string | undefined; set: (id: string, circle: string) => void } {
  let all: Record<string, string> = {};
  try { const o: unknown = JSON.parse(readFileSync(file, "utf8")); if (o && typeof o === "object" && !Array.isArray(o)) all = o as Record<string, string>; }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error("[circles] records not read:", e); }
  return {
    get: (id) => (Object.hasOwn(all, id) ? all[id] : undefined),
    set: (id, circle) => {
      all[id] = circle;
      try { writeFileSync(file, JSON.stringify(all)); } catch (e) { console.error("[circles] record not written:", e); }
    },
  };
}
// #endregion

// #region memory notes
// The words of a name: `-`, `_`, `.` and spaces all split, so coc_bot, coc-bot and "coc bot" read alike.
const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
// A project's names: its id and its roots' folder names, without separators.
const namesOf = (d: CircleDef) => [d.id, ...d.roots.map((r) => basename(r))].map((n) => words(n).join("")).filter(Boolean);
// The project one of whose names is a run of whole words in the texts; the longest name wins.
function namedIn(texts: string[], defs: CircleDef[]): string | null {
  const runs = new Set<string>();
  for (const w of texts.map(words)) for (let i = 0; i < w.length; i++) for (let j = i + 1; j <= w.length; j++) runs.add(w.slice(i, j).join(""));
  let best: string | null = null, length = 0;
  for (const d of defs) for (const n of namesOf(d)) if (n.length > length && runs.has(n)) { best = d.id; length = n.length; }
  return best;
}
// Words that start a project's name and also start notes about other things: an organisation, a domain,
// ordinary English. Only the full name counts for them.
const SHARED_WORDS = new Set(["av", "fim", "filipkin", "the", "open", "fake", "guest", "email", "activity", "everything", "landing"]);
// `project_pit_cart_app`: the one project whose name or root folder starts with "pit"; none where two do.
function firstWordOf(file: string, defs: CircleDef[]): string | null {
  const [type, word] = words(file.replace(/\.md$/, ""));
  if (type !== "project" || !word || SHARED_WORDS.has(word)) return null;
  const found = defs.filter((d) => [d.id, ...d.roots.map((r) => basename(r))].some((n) => words(n)[0] === word));
  return found.length === 1 ? found[0].id : null;
}
// The project a note is about: the one its frontmatter names, else the one in its file name or name, else
// the one whose root its text names most often, else, for a project note, the one its first word starts.
// Else Home.
export function noteCircle(file: string, name: string, defs: CircleDef[], about: { project?: string; paths?: string[] } = {}): string {
  const named = (about.project ? namedIn([about.project], defs) : null) ?? namedIn([file.replace(/\.md$/, ""), name], defs);
  if (named) return named;
  const count = new Map<string, number>();
  for (const path of about.paths ?? []) { const d = projectAt(defs, path); if (d) count.set(d.id, (count.get(d.id) ?? 0) + 1); }
  return [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? firstWordOf(file, defs) ?? HOME_ID;
}
const field = (head: string, key: string) => (new RegExp(`^${key}:[ \\t]*(.*)$`, "m").exec(head)?.[1] ?? "").trim().replace(/^"(.*)"$/, "$1");
const noteHead = byMtime((text) => {
  const head = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
  const paths = (text.match(/(?<![\w.~/-])~?\/[\w.@+/-]+/g) ?? []).map((p) => trim(p.replace(/^~(?=\/)/, process.env.HOME || homedir()).replace(/\.+$/, "")));
  return { name: field(head, "name"), description: field(head, "description"), project: field(head, "project"), paths };
}, { name: "", description: "", project: "", paths: [] as string[] });

// MEMORY.md: each note's one-line hook, by file name. A line can name several notes.
const indexHooks = byMtime((text) => {
  const out = new Map<string, string>();
  for (const line of text.split("\n")) {
    const found = [...line.matchAll(/([\w-]+\.md):\s+/g)];
    found.forEach((m, i) => {
      if (!out.has(m[1])) out.set(m[1], line.slice(m.index + m[0].length, found[i + 1]?.index ?? line.length).replace(/[\s.;,]*(Also)?\s*$/, ""));
    });
  }
  return out;
}, new Map<string, string>());

const KIND_PREFIX = /^(?:project|reference|personal|user)[-_ ]+/i, LABEL_MAX = 44;
const clip = (s: string) => (s.length <= LABEL_MAX ? s : s.slice(0, LABEL_MAX + 1).replace(/\s+\S*$/, "").slice(0, LABEL_MAX)).replace(/[\s.,;:=+&-]+$/, "");
// What a note is called: its frontmatter name; where that only repeats the file name, the first clause of
// its index hook.
export function noteLabel(file: string, name: string, hook = ""): string {
  const stem = file.replace(/\.md$/, "");
  const fileLike = !name || words(name).join("") === words(stem).join("") || /^(?:project|reference|personal|user)_/.test(name);
  if (!fileLike) return clip(name.replace(KIND_PREFIX, ""));
  const clause = hook.split(/[;(]|[:,.](?=\s|$)| - | = /)[0].trim();
  return clip(clause || stem.replace(KIND_PREFIX, "").replaceAll("_", " "));
}

// readNotes for a poll: the folder is listed and each note stat'ed at most every NOTES_MS.
const NOTES_MS = 5000;
let listed: { key: string; at: number; notes: Map<string, CircleNote[]> } | null = null;
export function recentNotes(dir: string, defs: CircleDef[], now = Date.now()): Map<string, CircleNote[]> {
  const key = `${dir} ${defs.map((d) => d.id).join(" ")}`;
  if (listed?.key !== key || now - listed.at >= NOTES_MS) listed = { key, at: now, notes: readNotes(dir, defs) };
  return listed.notes;
}
// Circle -> its notes, newest first. MEMORY.md (the index) and the .pNN.md parts are no notes of their own.
export function readNotes(dir: string, defs: CircleDef[]): Map<string, CircleNote[]> {
  let files: string[] = [];
  try { files = readdirSync(dir); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error(`[circles] notes not listed: ${dir}`, (e as Error).message); }
  const found: { note: CircleNote; project: string; paths: string[]; at: number }[] = [];
  const hooks = indexHooks(join(dir, "MEMORY.md"));
  for (const file of files) {
    if (!file.endsWith(".md") || file === "MEMORY.md" || /\.p\d+\.md$/.test(file)) continue;
    const path = join(dir, file);
    let at = 0;
    try { const st = statSync(path); if (!st.isFile()) continue; at = st.mtimeMs; } catch { continue; } // removed while listing
    const head = noteHead(path);
    const name = head.name || file.slice(0, -3);
    found.push({ note: { file, name, description: head.description, label: noteLabel(file, head.name, hooks.get(file)), at: Math.round(at) }, project: head.project, paths: head.paths, at });
  }
  const out = new Map<string, CircleNote[]>();
  for (const { note, project, paths } of found.sort((a, b) => b.at - a.at || a.note.file.localeCompare(b.note.file))) {
    const id = noteCircle(note.file, note.name, defs, { project, paths });
    out.set(id, [...(out.get(id) ?? []), note]);
  }
  return out;
}
// #endregion

// #region context of a chat started in a circle
const NOTES_MAX = 15;
const oneLine = (s: string) => s.replace(/\s+/g, " ").replaceAll("</circle-context", "<\\/circle-context").trim().slice(0, 160);
// Pointers only, no contents. Hidden from every reader by HIDDEN_STRIP (user-rows.ts).
export function circleContext(o: { name: string; root: string; rules: string[]; notes: string[]; index: string | null; chats: string[] }): string {
  const notes = o.notes.length > NOTES_MAX ? [...o.notes.slice(0, NOTES_MAX), ...(o.index ? [o.index] : [])] : o.notes;
  const read = [...o.rules, ...notes];
  return [
    "<circle-context>",
    `This chat was started in the "${oneLine(o.name)}" circle of the chat map.`,
    `Project root: ${o.root}`,
    ...(read.length ? ["Read these first:", ...read.map((f) => `- ${f}`)] : []),
    ...(o.chats.length ? ["Recent chats in this circle:", ...o.chats.map((t) => `- ${oneLine(t)}`)] : []),
    "</circle-context>",
  ].join("\n") + "\n\n";
}
// Waits for the chat's first message: pendingContext (provider-handoff.ts) takes it once.
const waiting = new Map<string, string>();
export const setCircleContext = (id: string, block: string): void => { waiting.set(id, block); };
export function takeCircleContext(id: string): string {
  const block = waiting.get(id) ?? "";
  waiting.delete(id);
  return block;
}
// #endregion
