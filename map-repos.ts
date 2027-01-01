// The repositories' part of the chat map: an object per shown branch, one "Branches" object for the rest,
// a wire from each chat to the branch it works in, and its work as events on that wire.
import type { Touch } from "./map-scan.ts";
import { shownBranches, treeName, worktreeAt, type RepoState } from "./map-git.ts";
import { ITEMS_MAX, stackOf } from "./map-run.ts";
import type { MapEvent, MapLink, MapObject } from "./app/map-model.ts";

export type RepoChat = { id: string; cwd?: string; touches: readonly Touch[] };
const TOUCH_MS = 24 * 60 * 60_000, PULSE_GAP_MS = 1000, PER_WIRE = 20;

// At most one event a second on a wire, the newest PER_WIRE of them.
export function thin(events: readonly MapEvent[]): MapEvent[] {
  const wires = new Map<string, MapEvent[]>();
  for (const e of [...events].sort((a, b) => a.ts - b.ts)) {
    const key = `${e.from} ${e.to}`, had = wires.get(key) ?? [];
    if (!had.length || e.ts - had[had.length - 1].ts >= PULSE_GAP_MS) wires.set(key, [...had, e].slice(-PER_WIRE));
  }
  return [...wires.values()].flat();
}

// path -> the branch it is in, kept as long as the state it was read from: the same paths come at every poll.
const named = new WeakMap<RepoState, Map<string, string | null>>();
function namer(repo: RepoState): (path: string) => string | null {
  let known = named.get(repo);
  if (!known) named.set(repo, (known = new Map()));
  return (path) => {
    let name = known.get(path);
    if (name === undefined) { const w = worktreeAt(path, repo.worktrees); known.set(path, (name = w ? treeName(w) : null)); }
    return name;
  };
}

type Out = { objects: Omit<MapObject, "weight">[]; links: MapLink[]; events: MapEvent[] };
// `repos`: hub id -> its repository, one hub per repository.
export function repoMap(repos: ReadonlyMap<string, RepoState>, chats: readonly RepoChat[], now: number, windowMs: number): Out {
  const out: Out = { objects: [], links: [], events: [] };
  for (const [hub, repo] of repos) {
    const key = hub.slice(hub.indexOf(":") + 1), idOf = (name: string) => `branch:${key}:${name}`;
    // what each chat works in: where its tool calls were, else its folder (or every chat started at the root hangs on main)
    const nameOf = namer(repo);
    const work = chats.map((chat) => {
      const touched = chat.touches.flatMap((t) => { const name = now - t.at <= TOUCH_MS ? nameOf(t.path) : null; return name ? [{ ...t, name }] : []; });
      const home = !touched.length && chat.cwd ? nameOf(chat.cwd) : null;
      return { id: chat.id, touched, names: new Set(home ? [home] : touched.map((t) => t.name)) };
    });
    const { shown, rest } = shownBranches(repo, now, new Set(work.flatMap((w) => [...w.names])));
    const names = new Set(shown.map((s) => s.name));
    const gone = repo.merges.filter((m) => !names.has(m.branch) && !repo.branches.some((b) => b.name === m.branch)); // kept while its merge is news
    for (const s of [...shown, ...gone.map((m) => ({ name: m.branch, sub: "Branch" as const, at: m.ts, path: undefined, dim: true }))]) {
      out.objects.push({ id: idOf(s.name), kind: "branch", label: s.name, sub: s.sub, group: hub, at: s.at, ...(s.dim ? { dim: true } : {}), ...(s.path ? { detail: { rows: [{ label: "Path", value: s.path }] } } : {}) });
    }
    const folded = rest.filter((n) => !gone.some((m) => m.branch === n));
    if (folded.length) {
      const commit = new Map(repo.branches.map((b) => [b.name, b.at])), trees = new Set(repo.worktrees.map(treeName));
      const items = folded.slice(0, ITEMS_MAX).map((name) => ({ id: idOf(name), label: name, sub: trees.has(name) ? "Worktree" : "Branch", ...(commit.has(name) ? { at: commit.get(name)! } : {}) }));
      out.objects.push({ id: `branches:${key}`, kind: "branch-stack", label: "Branches", group: hub, ...stackOf(items, folded.length) });
    }
    if (repo.main) for (const m of repo.merges) if (m.branch !== repo.main) out.events.push({ ts: m.ts, from: idOf(m.branch), to: idOf(repo.main), kind: "merge" });
    for (const chat of work) {
      for (const t of chat.touched) if (now - t.at <= windowMs) out.events.push(t.op === "write" ? { ts: t.at, from: chat.id, to: idOf(t.name), kind: "write" } : { ts: t.at, from: idOf(t.name), to: chat.id, kind: "read" });
      for (const name of chat.names) out.links.push({ from: chat.id, to: idOf(name), kind: "on" });
    }
  }
  return out;
}
