// The branches and worktrees of a project's repository, for the chat map. git runs behind the polls: a
// poll gets what is cached and starts a new read when that is older than FRESH_MS.
import { existsSync } from "fs";
import { basename, sep } from "path";

export type Worktree = { path: string; head: string; branch: string | null };
export type Branch = { name: string; tip: string; at: number; merged: boolean }; // merged: in the default branch
export type Repo = { common: string; main: string | null; worktrees: Worktree[]; branches: Branch[] };
export type Merge = { ts: number; branch: string; tip: string };
export type RepoState = Repo & { merges: Merge[] };

const FRESH_MS = 5000, NO_REPO_MS = 60_000, GIT_TIMEOUT_MS = 8000;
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
// What gets its own object: the default branch, every worktree, and the newest branches of the last day.
// `rest` are the names folded into one "Branches" object, newest first.
export function shownBranches(repo: Repo, now: number): { shown: Shown[]; rest: string[] } {
  const byName = new Map(repo.branches.map((b) => [b.name, b]));
  const out = new Map<string, Shown>();
  const add = (name: string, sub: Shown["sub"], path?: string) => {
    if (out.has(name)) return;
    const at = byName.get(name)?.at ?? 0;
    out.set(name, { name, sub, at, ...(path ? { path } : {}), dim: sub === "Branch" || now - at > RECENT_MS });
  };
  if (repo.main) add(repo.main, "Default", repo.worktrees.find((w) => w.branch === repo.main)?.path);
  for (const w of repo.worktrees) add(w.branch ?? basename(w.path), "Worktree", w.path);
  const newest = [...repo.branches].sort((a, b) => b.at - a.at);
  let recent = 0;
  for (const b of newest) if (!out.has(b.name) && now - b.at <= RECENT_MS && recent < RECENT_MAX) { add(b.name, "Branch"); recent++; }
  return { shown: [...out.values()], rest: newest.filter((b) => !out.has(b.name)).map((b) => b.name) };
}

// The worktree a path lies in; the deepest one, as worktrees can sit inside each other.
export function worktreeAt(path: string, worktrees: readonly Worktree[]): Worktree | null {
  let best: Worktree | null = null;
  for (const w of worktrees) if ((path === w.path || path.startsWith(w.path + sep)) && (!best || w.path.length > best.path.length)) best = w;
  return best;
}

// The branches that were not in the default branch at the last read and are now, or are gone and were merged.
export function mergedSince(before: readonly Branch[], after: Repo, goneButMerged: ReadonlySet<string>): Branch[] {
  const now = new Map(after.branches.map((b) => [b.name, b]));
  return before.filter((b) => !b.merged && b.name !== after.main && (now.get(b.name)?.merged ?? goneButMerged.has(b.name)));
}
// #endregion

// #region reading
async function git(root: string, ...args: string[]): Promise<string | null> {
  const p = Bun.spawn(["git", "-C", root, ...args], { stdout: "pipe", stderr: "ignore", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" }, timeout: GIT_TIMEOUT_MS });
  const out = await new Response(p.stdout).text();
  return (await p.exited) === 0 ? out.trim() : null;
}

async function readRepo(root: string): Promise<Repo | null> {
  if (!existsSync(root)) return null;
  const common = await git(root, "rev-parse", "--path-format=absolute", "--git-common-dir");
  if (!common) return null;
  const [trees, refs, remote] = await Promise.all([
    git(root, "worktree", "list", "--porcelain"),
    git(root, "for-each-ref", "refs/heads", "--format=%(refname:short)%09%(objectname)%09%(committerdate:unix)"),
    git(root, "symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"),
  ]);
  const worktrees = parseWorktrees(trees ?? "").filter((w) => existsSync(w.path));
  const names = new Set((refs ?? "").split("\n").map((l) => l.split("\t")[0]));
  const main = [remote?.replace(/^origin\//, ""), "main", "master", worktrees[0]?.branch].find((n): n is string => !!n && names.has(n)) ?? null;
  const merged = main ? await git(root, "for-each-ref", "refs/heads", `--merged=refs/heads/${main}`, "--format=%(refname:short)") : "";
  return { common, main, worktrees, branches: parseBranches(refs ?? "", merged ?? "") };
}

export function repoStore(clock: () => number = Date.now) {
  const roots = new Map<string, { at: number; state: RepoState | null | undefined; busy: Promise<void> | null }>();
  const refresh = async (root: string, k: { state: RepoState | null | undefined }) => {
    const repo = await readRepo(root), before = k.state;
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
  // The cached state; undefined until the first read is done. `done` settles with the read that is running.
  const read = (root: string): { state: RepoState | null | undefined; done: Promise<void> | null } => {
    const k = roots.get(root) ?? { at: 0, state: undefined, busy: null };
    roots.set(root, k);
    if (!k.busy && clock() - k.at >= (k.state === null ? NO_REPO_MS : FRESH_MS)) {
      k.busy = refresh(root, k).catch((e) => console.error("[map-git] not read:", root, e)).finally(() => { k.at = clock(); k.busy = null; });
    }
    return { state: k.state, done: k.busy };
  };
  return { read, peek: (root: string) => roots.get(root)?.state };
}
// #endregion
