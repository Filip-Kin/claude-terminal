import { test, expect, afterAll } from "bun:test";
import { tmpTracker } from "./tmpdirs";
import { parseBranches, parseWorktrees, repoStore, shownBranches, worktreeAt, RECENT_MAX } from "./map-git";

const tmp = tmpTracker();
afterAll(tmp.clean);
const git = (cwd: string, ...args: string[]) => {
  const p = Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args]);
  if (p.exitCode) throw new Error(p.stderr.toString());
  return p.stdout.toString().trim();
};

test("porcelain worktrees and refs", () => {
  expect(parseWorktrees("worktree /a\nHEAD 111\nbranch refs/heads/main\n\nworktree /a/w\nHEAD 222\ndetached\n\nworktree /gone\nHEAD 3\nprunable gitdir file points to non-existent location\n")).toEqual([{ path: "/a", head: "111", branch: "main" }, { path: "/a/w", head: "222", branch: null }]);
  expect(parseBranches("main\t111\t10\nx\t222\t20\n", "main\n")).toEqual([{ name: "main", tip: "111", at: 10_000, merged: true }, { name: "x", tip: "222", at: 20_000, merged: false }]);
  expect(worktreeAt("/a/w/f.ts", [{ path: "/a", head: "", branch: "main" }, { path: "/a/w", head: "", branch: "x" }])?.branch).toBe("x");
  expect(worktreeAt("/ab/f", [{ path: "/a", head: "", branch: "main" }])).toBeNull();
});

test("200 branches: default, a capped number of new ones and the wired ones; the rest is one stack", () => {
  const now = 1_000 * 86_400_000;
  const branches = Array.from({ length: 200 }, (_, i) => ({ name: "b" + i, tip: "t", at: now - (i < 30 ? i * 1000 : 3 * 86_400_000 + i), merged: false }));
  const repo = { common: "/r/.git", main: "main", worktrees: [{ path: "/r", head: "t", branch: "main" }, { path: "/r-old", head: "t", branch: "b150" }], branches: [{ name: "main", tip: "t", at: now - 5 * 86_400_000, merged: true }, ...branches] };
  const { shown, rest } = shownBranches(repo, now, new Set(["b150"]));
  expect(shown.length).toBe(2 + RECENT_MAX);
  expect([shown[0].name, shown[0].sub, shown.find((s) => s.name === "b150")?.sub]).toEqual(["main", "Default", "Worktree"]);
  expect(rest.length).toBe(201 - shown.length);
  expect(rest[0]).toBe("b12");
});

test("a real repository: a merge between two reads is one merge event, also when the branch is deleted", async () => {
  const root = tmp.dir("ct-git-");
  git(root, "init", "-q", "-b", "main");
  git(root, "commit", "-q", "--allow-empty", "-m", "a");
  for (const name of ["kept", "deleted"]) { git(root, "checkout", "-q", "-b", name, "main"); git(root, "commit", "-q", "--allow-empty", "-m", name); }
  git(root, "checkout", "-q", "main");
  let clock = 1_000_000;
  const store = repoStore(() => clock);
  await store.read(root).done;
  expect(store.peek(root)?.merges).toEqual([]);
  git(root, "merge", "-q", "--no-ff", "-m", "m1", "kept");
  git(root, "merge", "-q", "--no-ff", "-m", "m2", "deleted");
  git(root, "branch", "-q", "-d", "deleted");
  clock += 21_000;
  expect(store.read(root).done).toBeNull(); // a later read is never waited for
  await store.settled(root);
  expect(store.peek(root)?.merges.map((m) => m.branch).sort()).toEqual(["deleted", "kept"]);
  expect(store.read(tmp.dir("ct-nogit-")).done).not.toBeNull();
});
