// The branches and worktrees of a project's repository, for the chat map. git runs behind the polls: a
// poll gets what is cached and starts a new read when that is older than FRESH_MS.
import { existsSync } from "fs";
import { basename, sep } from "path";
import { failed, limiter, ok, runCommand } from "./map-run.ts";

export type Worktree = { path: string; head: string; branch: string | null };
export type Branch = { name: string; tip: string; at: number; merged: boolean }; // merged: in the default branch
export type Repo = { common: string; main: string | null; worktrees: Worktree[]; branches: Branch[] };
export type Merge = { ts: number; branch: string; tip: string };
export type RepoState = Repo & { merges: Merge[] };

export const GIT = { timeoutMs: 20_000 }; // a cold disk and hundreds of worktrees
const FRESH_MS = 20_000, NO_REPO_MS = 60_000, FIRST_WAIT_MS = 800, UNUSED_MS = 10 * 60_000, REPOS_AT_ONCE = 2;
export const RECENT_MS = 24 * 60 * 60_000, RECENT_MAX = 12, MERGE_KEEP_MS = 5 * 60_000;

// #region pure
export function parseWorktrees(porcelain: string): Worktree[] {
  return porcelain.split(/\n\n+/).flatMap((block) => {
    const lines = block.split("\n"), value = (key: string) => lines.find((l) => l.startsWith(key + " "))?.slice(key.length + 1);
    const path = value("worktree");
    if (!path || lines.includes("bare") || lines.some((l) => l.startsWith("prunable"))) return [];
    return [{ path, head: value("HEAD") ?? "", branch: value("branch")?.replace(/^refs\/heads\//, "") ?? null }];
  });
}
export function parseBranches(refs: string, merged: string): Branch[] {
  const inMain = new Set(merged.split("\n").filter(Boolean));
  return refs.split("\n").flatMap((line) => {
    const [name, tip, at] = line.split("\t");
    return name && tip ? [{ name, tip, at: Number(at) * 1000, merged: inMain.has(name) }] : [];
  });
}

export type Shown = { name: string; sub: "Default" | "Worktree" | "Branch"; at: number; path?: string; dim: boolean };
// A worktree goes by its branch, else by its folder.
export const treeName = (w: Worktree): string => w.branch ?? basename(w.path);
// What gets its own object: the default branch, and a branch or worktree a chat is wired to (`wired`, by name)
// or with a commit in the last day (the newest RECENT_MAX of those). `rest` are the names of all others,
// worktrees included, newest first: they are one "Branches" object.
// Sorted once per state read: a repository with hundreds of branches is asked about at every poll.
type Index = { commit: Map<string, number>; trees: Map<string, string>; all: string[] };
const indexed = new WeakMap<Repo, Index>();
function indexOf(repo: Repo): Index {
  let index = indexed.get(repo);
  if (index) return index;
  const commit = new Map(repo.branches.map((b) => [b.name, b.at]));
  const trees = new Map(repo.worktrees.map((w) => [treeName(w), w.path]));
  const all = [...new Set([...commit.keys(), ...trees.keys()])].sort((a, b) => (commit.get(b) ?? 0) - (commit.get(a) ?? 0));
  indexed.set(repo, (index = { commit, trees, all }));
  return index;
}
export function shownBranches(repo: Repo, now: number, wired: ReadonlySet<string> = new Set()): { shown: Shown[]; rest: string[] } {
  const { commit, trees, all } = indexOf(repo);
  const shown: Shown[] = [], rest: string[] = [];
  let recent = 0;
  for (const name of all) {
    const at = commit.get(name) ?? 0, path = trees.get(name), fresh = now - at <= RECENT_MS;
    const own = name === repo.main || wired.has(name) || (fresh && recent++ < RECENT_MAX);
    if (!own) { rest.push(name); continue; }
    const sub = name === repo.main ? "Default" : path ? "Worktree" : "Branch";
    shown.push({ name, sub, at, ...(path ? { path } : {}), dim: !fresh && !wired.has(name) });
  }
  return { shown: shown.sort((a, b) => Number(b.sub === "Default") - Number(a.sub === "Default")), rest };
}

// The worktree a path lies in; the deepest one, as worktrees can sit inside each other. The folders above the
// path are looked up, not the list walked: a repository has hundreds of worktrees and a poll hundreds of paths.
const byPath = new WeakMap<readonly Worktree[], Map<string, Worktree>>();
export function worktreeAt(path: string, worktrees: readonly Worktree[]): Worktree | null {
  let index = byPath.get(worktrees);
  if (!index) byPath.set(worktrees, (index = new Map(worktrees.map((w) => [w.path, w]))));
  for (let at = path; at; at = at.slice(0, at.lastIndexOf(sep))) {
    const hit = index.get(at);
    if (hit) return hit;
  }
  return null;
}

// The branches that were not in the default branch at the last read and are now, or are gone and were merged.
export function mergedSince(before: readonly Branch[], after: Repo, goneButMerged: ReadonlySet<string>): Branch[] {
  const now = new Map(after.branches.map((b) => [b.name, b]));
  return before.filter((b) => !b.merged && b.name !== after.main && (now.get(b.name)?.merged ?? goneButMerged.has(b.name)));
}
// #endregion

// #region reading
const pool = limiter(REPOS_AT_ONCE); // git processes at once, over every repository
// null: git's own "no" (no repository, no such ref). Throws when git gave no usable answer (not started,
// too slow): the last state of the repository then stays.
async function git(root: string, ...args: string[]): Promise<string | null> {
  const r = await pool(() => runCommand(["git", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-C", root, ...args],
    { timeoutMs: GIT.timeoutMs, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } }));
  if (r.fail) throw new Error(`git ${args[0]}: ${r.fail}`);
  return r.code === 0 ? r.out.trim() : null;
}

type Kept = { at: number; used: number; asked: number; state: RepoState | null | undefined; busy: Promise<void> | null; first: Promise<void> | null; common: string; key: string; merged: string };

// null: no repository there.
async function readRepo(root: string, k: Kept): Promise<Repo | null> {
  if (!existsSync(root) || !Bun.which("git")) return null;
  const common = k.common || await git(root, "rev-parse", "--path-format=absolute", "--git-common-dir");
  if (!common || !common.startsWith("/") || common.includes("\n")) return null;
  const trees = await git(root, "worktree", "list", "--porcelain");
  const refs = await git(root, "for-each-ref", "refs/heads", "--format=%(refname:short)%09%(objectname)%09%(committerdate:unix)");
  if (trees === null || refs === null) { k.common = ""; return null; } // no longer a repository
  k.common = common;
  const remote = await git(root, "symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD");
  const worktrees = parseWorktrees(trees).filter((w) => existsSync(w.path));
  const names = new Set(refs.split("\n").map((l) => l.split("\t")[0]));
  const main = [remote?.replace(/^origin\//, ""), "main", "master", worktrees[0]?.branch].find((n): n is string => !!n && names.has(n)) ?? null;
  const key = `${main}\n${refs}`; // which branches are merged changes only with the refs
  if (key !== k.key) {
    k.merged = main ? (await git(root, "for-each-ref", "refs/heads", `--merged=refs/heads/${main}`, "--format=%(refname:short)")) ?? "" : "";
    k.key = key;
  }
  return { common, main, worktrees, branches: parseBranches(refs, k.merged) };
}

export function repoStore(clock: () => number = Date.now) {
  const roots = new Map<string, Kept>();
  const refresh = async (root: string, k: Kept) => {
    const repo = await readRepo(root, k), before = k.state;
    if (!repo) { k.state = null; return; }
    const now = clock(), gone = new Set<string>();
    if (before && repo.main) {
      for (const b of before.branches) {
        if (b.merged || repo.branches.some((x) => x.name === b.name)) continue;
        if ((await git(root, "merge-base", "--is-ancestor", b.tip, `refs/heads/${repo.main}`)) !== null) gone.add(b.name);
      }
    }
    const fresh = before ? mergedSince(before.branches, repo, gone).map((b) => ({ ts: now, branch: b.name, tip: b.tip })) : [];
    k.state = { ...repo, merges: [...(before?.merges ?? []).filter((m) => now - m.ts < MERGE_KEEP_MS), ...fresh] };
  };
  // The cached state; undefined until the first read is done. Never waits. `done` is the first read, offered
  // for a short while after the first ask.
  const read = (root: string): { state: RepoState | null | undefined; done: Promise<void> | null } => {
    const now = clock();
    for (const [path, old] of roots) if (!old.busy && now - old.used > UNUSED_MS) roots.delete(path);
    const k = roots.get(root) ?? { at: -Infinity, used: now, asked: now, state: undefined, busy: null, first: null, common: "", key: "", merged: "" };
    roots.set(root, k);
    k.used = now;
    if (!k.busy && now - k.at >= (k.state === null ? NO_REPO_MS : FRESH_MS)) {
      k.busy = new Promise<void>((go) => setTimeout(go, 0)).then(() => refresh(root, k))
        .then(() => ok("map-git", root)).catch((e) => failed("map-git", root, (e as Error).message)).finally(() => { k.at = clock(); k.busy = null; });
      k.first ??= k.busy;
    }
    return { state: k.state, done: now - k.asked < FIRST_WAIT_MS ? k.first : null };
  };
  return { read, peek: (root: string) => roots.get(root)?.state, settled: (root: string) => roots.get(root)?.busy ?? Promise.resolve() };
}
// #endregion
