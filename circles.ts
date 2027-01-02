// The chat map's circles (2026-12-31): which project a chat or a memory note belongs to, and the hidden
// context of a chat started inside a circle. Every source is optional: a server without them (a guest)
// gets circles from the chats' folders only.
import { readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "fs";
import { realpath } from "fs/promises";
import { homedir } from "os";
import { basename, dirname, join } from "path";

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
    const had = cache.get(path);
    try {
      const st = statSync(path), key = `${st.mtimeMs} ${st.size}`, hit = cache.get(path);
      if (hit?.key === key) return hit.value;
      const value = read(readFileSync(path, "utf8"));
      cache.set(path, { key, value });
      return value;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") { cache.delete(path); return empty; }
      console.error(`[circles] not read: ${path}`, (e as Error).message);
      return had?.value ?? empty; // gone is an answer, unreadable is not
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

// #region folder of a path
const WORKTREE = /^gitdir:[ \t]*(.+?)\/\.git\/worktrees\/[^/\n]+\s*$/m;
// A git worktree is its main checkout; any other folder is itself.
function mainCheckout(folder: string): string {
  try { return WORKTREE.exec(readFileSync(join(folder, ".git"), "utf8"))?.[1] ?? folder; }
  catch { return folder; } // no .git, or .git is a folder: not a worktree
}
// Folders that hold what passes through, whatever its topic.
const HOLDING = new Set(["uploads", "downloads", "documents", "desktop", "pictures", "scratch", "tmp", "snapshots", "backups", "src", "__groupfolders", "files_trashbin"]);
const isDir = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };
export type Place = (path: string) => string | null;
const inProjects = (folder: string) => basename(dirname(folder)) === "Projects";
// The project a folder's name says: it starts with the project's whole name (`claude-terminal-lab`), else
// with the first word that one project alone starts with (`coc-data`), as a memory note is matched. "claude"
// says the tool, not the app: setup and backup folders start with it.
export function joinedByName(name: string, defs: CircleDef[]): string | null {
  const w = words(name), starts = new Set(w.map((_, i) => w.slice(0, i + 1).join("")));
  let best: string | null = null, length = 0;
  for (const d of defs) for (const n of namesOf(d)) if (n.length > length && starts.has(n)) { best = d.id; length = n.length; }
  return best ?? (w[0] === "claude" ? null : firstWordOf(name, defs));
}
// The circle a file or folder is in: the known project that holds it, else the folder of its own, which is
// the child of the nearest folder that holds projects (a home, a folder with a known root, and those above
// them). A git worktree is its main checkout. A folder outside Projects/ that is named after a known project
// (as a note can be) is that project's; one under Projects/ is a folder of its own. Null: no folder says a topic (holding places, scratch, hidden, gone).
export function placeIn(defs: CircleDef[], homes: string[]): Place {
  const containers = new Set<string>();
  for (const held of [...homes.map(trim), ...defs.flatMap((d) => d.roots.map((r) => dirname(r)))]) {
    if (held.includes("/.")) continue;
    for (let p = held; p.startsWith("/") && p !== "/"; p = dirname(p)) containers.add(p);
  }
  const folders = new Map<string, string | null>(); // folder -> its circle
  const own = (folder: string): string | null => {
    let id = folders.get(folder);
    if (id === undefined) {
      id = null;
      if (!containers.has(folder) && !HOLDING.has(basename(folder).toLowerCase()) && dirCircle(folder, homes) && isDir(folder)) {
        const main = mainCheckout(folder);
        id = projectAt(defs, main)?.id ?? (inProjects(main) ? null : joinedByName(basename(main), defs)) ?? dirCircle(main, homes);
      }
      folders.set(folder, id);
    }
    return id;
  };
  return (path) => {
    const known = projectAt(defs, path);
    if (known) return known.id;
    for (let p = trim(path); p !== "/" && p !== "."; p = dirname(p)) if (containers.has(dirname(p))) return own(p);
    return null;
  };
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
  work?: (id: string) => Work | undefined; // tool calls per circle (map-scan.ts)
  same?: Same; // one folder under two paths is one circle (folderLinks); none: as written
  own?: (folder: string) => boolean; // whether an unlisted folder is a circle (ownFolders); none: every one
  cwd: (id: string) => Promise<string | null>;
  parent: (id: string) => string | null;
}
export type Work = Record<string, [acted: number, read: number]>; // circle id -> tool calls that wrote or ran there, that only read
export type Same = (circle: string) => string;
const asWritten: Same = (circle) => circle;
// The counts of the ids that are one circle, added up.
export function foldWork(work: Work, same: Same): Work {
  if (Object.keys(work).every((id) => same(id) === id)) return work;
  const out: Work = {};
  for (const [id, [acted, read]] of Object.entries(work)) {
    const to = same(id), n = Object.hasOwn(out, to) ? out[to] : (out[to] = [0, 0]);
    n[0] += acted; n[1] += read;
  }
  return out;
}
// Where most of a chat's work was: the circle it wrote or ran commands in most, reads breaking a tie. Where
// that is a folder that is no circle, a circle with at least half as many writes and runs takes the chat,
// else it is Home: a wrong project is worse than none, so it never goes to one it mostly only looked at.
// A chat that wrote nowhere counts for the known project it read most (a screenshot or another folder
// looked at is no topic). A tie goes to the root it touched first.
function mostWorked(work: Work, roots: string[], defs: CircleDef[], own: (folder: string) => boolean = () => true): string | null {
  const first = (id: string) => { const at = roots.findIndex((r) => projectAt(defs, r)?.id === id); return at < 0 ? roots.length : at; };
  const known = (id: string) => defs.some((d) => d.id === id);
  const found = Object.entries(work).filter(([id]) => known(id) || id.startsWith(DIR))
    .sort(([a, [aa, ar]], [b, [ba, br]]) => ba - aa || br - ar || first(a) - first(b));
  const acted = found.filter(([, [n]]) => n > 0);
  if (!acted.length) return found.find(([id, [, read]]) => read > 0 && known(id))?.[0] ?? null;
  const half = acted[0][1][0] / 2;
  return acted.find(([id, [n]]) => n >= half && (known(id) || own(id)))?.[0] ?? HOME_ID;
}
// Which unlisted folders are circles: those under Projects/, and those where two or more chats worked most.
// One chat's scratch folder is no circle. Decided from every stored count, not from the chats in view.
export function ownFolders(works: Iterable<Work>, defs: CircleDef[], same: Same = asWritten): (folder: string) => boolean {
  const chats = new Map<string, number>();
  for (const work of works) {
    const top = mostWorked(foldWork(work, same), [], defs);
    if (top?.startsWith(DIR)) chats.set(top, (chats.get(top) ?? 0) + 1);
  }
  return (folder) => inProjects(folder.slice(DIR.length)) || (chats.get(folder) ?? 0) >= 2;
}
// The record of a chat started on the map, else the circle it worked in most (not counted yet: the first
// root it touched), else the project its folder is in, else its starter's circle, else its folder's own
// circle, else Home.
export async function circleOf(id: string, src: CircleSources, seen = new Set<string>()): Promise<string> {
  seen.add(id);
  const same = src.same ?? asWritten;
  const recorded = src.record(id);
  if (recorded) return same(recorded);
  const roots = src.roots(id);
  const most = mostWorked(foldWork(src.work?.(id) ?? {}, same), roots, src.defs, src.own);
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
  return same(dirCircle(cwd, src.homes) ?? HOME_ID);
}
// #region one folder under two paths
const LINK_RETRY_MS = 10 * 60_000;
// A `dir:` circle whose folder is reached through a symlink (~/cc23-edit -> /media/nas/filip/cc23-edit) is the
// circle of the folder itself. Each path is resolved once, off the caller's way: `want` starts it, `same`
// answers from what is known and never touches the disk. A folder that is gone keeps its own circle: a
// folder of the same name elsewhere is not taken for it.
export function folderLinks(resolvePath: (path: string) => Promise<string> = (p) => realpath(p), clock: () => number = Date.now) {
  const real = new Map<string, string>(), pending = new Map<string, Promise<void>>(), failed = new Map<string, number>();
  let version = 0;
  // null: nothing to wait for
  const want = (circles: Iterable<string>): Promise<void> | null => {
    const waits: Promise<void>[] = [];
    for (const circle of circles) {
      if (!circle.startsWith(DIR)) continue;
      const path = circle.slice(DIR.length);
      if (real.has(path)) continue;
      let busy = pending.get(path);
      if (!busy) {
        if (clock() - (failed.get(path) ?? -Infinity) < LINK_RETRY_MS) continue;
        busy = resolvePath(path).then((to) => { real.set(path, trim(to)); if (trim(to) !== path) version++; }, (e: NodeJS.ErrnoException) => {
          failed.set(path, clock());
          if (e.code !== "ENOENT" && e.code !== "ENOTDIR") console.error(`[circles] not resolved: ${path}`, e.message);
        }).finally(() => { pending.delete(path); });
        pending.set(path, busy);
      }
      waits.push(busy);
    }
    return waits.length ? Promise.all(waits).then(() => {}) : null;
  };
  const same = (circle: string, defs: CircleDef[], homes: string[]): string => {
    if (!circle.startsWith(DIR)) return circle;
    const path = circle.slice(DIR.length), to = real.get(path);
    if (to === undefined) { void want([circle]); return circle; }
    return to === path ? circle : projectAt(defs, to)?.id ?? dirCircle(to, homes) ?? circle;
  };
  return { want, same, version: (): number => version };
}
// #endregion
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
export function recordStore(file: string): { get: (id: string) => string | undefined; set: (id: string, circle: string) => void; circles: () => string[] } {
  let all: Record<string, string> = {};
  try { const o: unknown = JSON.parse(readFileSync(file, "utf8")); if (o && typeof o === "object" && !Array.isArray(o)) all = o as Record<string, string>; }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error("[circles] records not read:", e); }
  return {
    get: (id) => (Object.hasOwn(all, id) ? all[id] : undefined),
    circles: () => Object.values(all),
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
// `pit-snap-scratch`, `project_pit_cart_app`: the one project whose name or root folder starts with "pit";
// none where two do.
function firstWordOf(name: string, defs: CircleDef[]): string | null {
  const word = words(name)[0];
  if (!word || SHARED_WORDS.has(word)) return null;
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
  const [type, ...rest] = words(file.replace(/\.md$/, ""));
  return [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? (type === "project" ? firstWordOf(rest.join(" "), defs) : null) ?? HOME_ID;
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
  if (listed?.key !== key || now - listed.at >= NOTES_MS) listed = { key, at: now, notes: readNotes(dir, defs, listed?.key === key ? listed.notes : undefined) };
  return listed.notes;
}
// Circle -> its notes, newest first. MEMORY.md (the index) and the .pNN.md parts are no notes of their own.
export function readNotes(dir: string, defs: CircleDef[], had: Map<string, CircleNote[]> = new Map()): Map<string, CircleNote[]> {
  let files: string[] = [];
  try { files = readdirSync(dir); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") { console.error(`[circles] notes not listed: ${dir}`, (e as Error).message); return had; }
  }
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
