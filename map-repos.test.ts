import { test, expect } from "bun:test";
import { repoMap, thin } from "./map-repos";
import type { RepoState } from "./map-git";

const now = 100 * 86_400_000;
const repo: RepoState = {
  common: "/r/.git", main: "main", merges: [{ ts: now - 10, branch: "done", tip: "t" }],
  worktrees: [{ path: "/r", head: "t", branch: "main" }, { path: "/w", head: "t", branch: "fix" }],
  branches: [{ name: "main", tip: "t", at: now, merged: true }, { name: "fix", tip: "t", at: now, merged: false }, { name: "old", tip: "t", at: 0, merged: false }],
};

test("branches, the stack, chat wires from tool paths before the folder, and a merge", () => {
  const out = repoMap(new Map([["project:p", repo]]), [
    { id: "c1", cwd: "/r", touches: [{ at: now - 5000, op: "write", path: "/w/a" }, { at: now - 4000, op: "read", path: "/w/b" }] },
    { id: "c2", cwd: "/r/sub", touches: [] },
    { id: "c3", cwd: "/elsewhere", touches: [] },
  ], now, 3_600_000);
  expect(out.objects.map((o) => [o.id, o.sub])).toEqual([["branch:p:main", "Default"], ["branch:p:fix", "Worktree"], ["branch:p:done", "Branch"], ["branches:p", "1"]]);
  expect(out.links).toEqual([{ from: "c1", to: "branch:p:fix", kind: "on" }, { from: "c2", to: "branch:p:main", kind: "on" }]);
  expect(out.events.map((e) => [e.from, e.to, e.kind])).toEqual([["branch:p:done", "branch:p:main", "merge"], ["c1", "branch:p:fix", "write"], ["branch:p:fix", "c1", "read"]]);
});

test("one event a second on a wire", () => {
  const e = (ts: number, to = "b") => ({ ts, from: "a", to, kind: "write" });
  expect(thin([e(0), e(500), e(1200), e(100, "c")]).map((x) => x.ts)).toEqual([0, 1200, 100]);
});

test("25 worktrees, 2 of them active: the default, those two and one stack", () => {
  const trees = Array.from({ length: 25 }, (_, i) => ({ path: `/w${i}`, head: "t", branch: `t${i}` }));
  const many: RepoState = {
    common: "/r/.git", main: "main", merges: [], worktrees: [{ path: "/r", head: "t", branch: "main" }, ...trees],
    branches: [{ name: "main", tip: "t", at: 0, merged: true }, ...trees.map((w, i) => ({ name: w.branch, tip: "t", at: i === 3 ? now : 0, merged: false }))],
  };
  const out = repoMap(new Map([["project:p", many]]), [{ id: "c", touches: [{ at: now - 5, op: "write", path: "/w9/a" }] }], now, 3_600_000);
  expect(out.objects.map((o) => o.label)).toEqual(["main", "t3", "t9", "Branches"]);
  expect(out.objects.at(-1)?.sub).toBe("23");
  expect(out.objects.at(-1)?.detail?.lines?.length).toBe(9);
  expect(out.objects.find((o) => o.label === "t9")?.dim).toBeUndefined();
});
