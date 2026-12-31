// The repositories' part of the chat map: an object per shown branch, one "Branches" object for the rest,
// a wire from each chat to the branch it works in, and its work as events on that wire.
import type { Touch } from "./map-scan.ts";
import { shownBranches, worktreeAt, type RepoState } from "./map-git.ts";
import type { MapEvent, MapLink, MapObject } from "./app/map-model.ts";

export type RepoChat = { id: string; cwd?: string; touches: readonly Touch[] };
const TOUCH_MS = 24 * 60 * 60_000, PULSE_GAP_MS = 1000, PER_WIRE = 20, REST_LINES = 9;

// At most one event a second on a wire, the newest PER_WIRE of them.
export function thin(events: readonly MapEvent[]): MapEvent[] {
  const wires = new Map<string, MapEvent[]>();
  for (const e of [...events].sort((a, b) => a.ts - b.ts)) {
    const key = `${e.from} ${e.to}`, had = wires.get(key) ?? [];
    if (!had.length || e.ts - had[had.length - 1].ts >= PULSE_GAP_MS) wires.set(key, [...had, e].slice(-PER_WIRE));
  }
  return [...wires.values()].flat();
}

type Out = { objects: Omit<MapObject, "weight">[]; links: MapLink[]; events: MapEvent[] };
// `repos`: hub id -> its repository, one hub per repository.
export function repoMap(repos: ReadonlyMap<string, RepoState>, chats: readonly RepoChat[], now: number, windowMs: number): Out {
  const out: Out = { objects: [], links: [], events: [] };
  for (const [hub, repo] of repos) {
    const key = hub.slice(hub.indexOf(":") + 1), idOf = (name: string) => `branch:${key}:${name}`;
    const { shown, rest } = shownBranches(repo, now);
    const names = new Set(shown.map((s) => s.name));
    const gone = repo.merges.filter((m) => !names.has(m.branch) && !repo.branches.some((b) => b.name === m.branch)); // kept while its merge is news
    for (const s of [...shown, ...gone.map((m) => ({ name: m.branch, sub: "Branch" as const, at: m.ts, path: undefined, dim: true }))]) {
      out.objects.push({ id: idOf(s.name), kind: "branch", label: s.name, sub: s.sub, group: hub, at: s.at, ...(s.dim ? { dim: true } : {}), ...(s.path ? { detail: { rows: [{ label: "Path", value: s.path }] } } : {}) });
    }
    const folded = rest.filter((n) => !gone.some((m) => m.branch === n));
    if (folded.length) {
      const more = folded.length - REST_LINES;
      out.objects.push({ id: `branches:${key}`, kind: "branch-stack", label: "Branches", sub: String(folded.length), group: hub, detail: { lines: [...(more > 0 ? [`+${more}`] : []), ...folded.slice(0, REST_LINES).reverse()] } });
    }
    if (repo.main) for (const m of repo.merges) if (m.branch !== repo.main) out.events.push({ ts: m.ts, from: idOf(m.branch), to: idOf(repo.main), kind: "merge" });
    const nameOf = (path: string): string | null => {
      const w = worktreeAt(path, repo.worktrees);
      if (!w) return null;
      const name = w.branch ?? w.path.slice(w.path.lastIndexOf("/") + 1);
      return names.has(name) ? name : null;
    };
    for (const chat of chats) {
      const mine = new Set<string>();
      for (const t of chat.touches) {
        const name = now - t.at <= TOUCH_MS ? nameOf(t.path) : null;
        if (!name) continue;
        mine.add(name);
        if (now - t.at <= windowMs) out.events.push(t.op === "write" ? { ts: t.at, from: chat.id, to: idOf(name), kind: "write" } : { ts: t.at, from: idOf(name), to: chat.id, kind: "read" });
      }
      // its folder says where it is only when no tool call does: else every chat started at the root hangs on main
      const home = !mine.size && chat.cwd ? nameOf(chat.cwd) : null;
      if (home) mine.add(home);
      for (const name of mine) out.links.push({ from: chat.id, to: idOf(name), kind: "on" });
    }
  }
  return out;
}
