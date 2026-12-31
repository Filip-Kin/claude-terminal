import { test, expect } from "bun:test";
import { buildConvTree, leadWorker, workersOf, type TreeConv, type TreeNode } from "./conv-tree";

const c = (sessionId: string, mtime: number, parent?: string, typed?: boolean): TreeConv => ({ sessionId, mtime, parent, typed });
type Shape = [string, Shape[]];
const shape = (n: TreeNode<TreeConv>): Shape => [n.conv.sessionId, n.workers.map(shape)];
const tree = (convs: TreeConv[], favs: string[] = []) => {
  const t = buildConvTree(convs, new Set(favs));
  return { roots: t.roots.map(shape), orphans: t.orphans.map((o) => o.sessionId), raw: t };
};

test("a child sits under its parent, workers newest first", () => {
  expect(tree([c("a", 1), c("b", 2, "a"), c("d", 3, "a")]).roots).toEqual([["a", [["d", []], ["b", []]]]]);
});

test("a grandchild sits under its parent worker, below the root", () => {
  const t = tree([c("g", 3, "b"), c("b", 2, "a"), c("a", 1)]);
  expect(t.roots).toEqual([["a", [["b", [["g", []]]]]]]);
  expect(workersOf(t.raw.roots[0]).map((w) => w.sessionId)).toEqual(["b", "g"]);
});

test("a typed child is its own root and keeps its own children", () => {
  expect(tree([c("a", 3), c("b", 2, "a", true), c("g", 1, "b")]).roots).toEqual([["a", []], ["b", [["g", []]]]]);
});

test("a favourite child is a root", () => {
  expect(tree([c("a", 2), c("b", 1, "a")], ["b"]).roots).toEqual([["a", []], ["b", []]]);
});

test("parent not loaded: an orphan, and so is its child", () => {
  const t = tree([c("a", 3), c("b", 2, "gone"), c("g", 1, "b")]);
  expect(t.roots).toEqual([["a", []]]);
  expect(t.orphans).toEqual(["b", "g"]);
});

test("latest is the newest of the root and everything below, and orders the roots", () => {
  const t = tree([c("x", 5), c("a", 1), c("b", 2, "a"), c("g", 9, "b")]);
  expect(t.raw.roots.map((r) => [r.conv.sessionId, r.latest])).toEqual([["a", 9], ["x", 5]]);
});

test("a loop makes orphans", () => {
  const t = tree([c("a", 1, "b"), c("b", 2, "a"), c("s", 3, "s")]);
  expect(t.roots).toEqual([]);
  expect(t.orphans).toEqual(["s", "b", "a"]);
});

test("rows without a parent give the flat list", () => {
  expect(tree([c("a", 3), c("b", 2), c("d", 1)]).roots).toEqual([["a", []], ["b", []], ["d", []]]);
});

test("group status: waiting, then thinking, then unread", () => {
  const st: Record<string, string> = { a: "unread", b: "thinking", d: "waiting" };
  const of = (x: string) => st[x] ?? null;
  expect(leadWorker(["a", "b", "d"], of)).toEqual({ conv: "d", status: "waiting" });
  expect(leadWorker(["a", "b"], of)).toEqual({ conv: "b", status: "thinking" });
  expect(leadWorker(["a"], of)).toEqual({ conv: "a", status: "unread" });
  expect(leadWorker(["z"], of)).toBeNull();
});

test("spawned with no recorded starter: an orphan, until typed in or a favourite", () => {
  const w: TreeConv = { sessionId: "w", mtime: 1, spawned: true };
  expect(tree([w]).orphans).toEqual(["w"]);
  expect(tree([{ ...w, typed: true }]).roots).toEqual([["w", []]]);
  expect(tree([w], ["w"]).roots).toEqual([["w", []]]);
});
