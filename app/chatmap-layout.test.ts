import { test, expect } from "bun:test";
import { ageOpacity, bestPerRow, fitView, layoutTree, links, nodeLabel, parentPath, zoomAt, K_MAX, NODE_H, NODE_W, PAD } from "./chatmap-layout";

const n = (id: string, parent: string | null = null) => ({ id, parent });
type At = Map<string, { x: number; y: number }>;
const overlaps = (at: At) => {
  const all = [...at.entries()], out: string[] = [];
  for (const [i, [a, p]] of all.entries()) for (const [b, q] of all.slice(i + 1)) if (Math.abs(p.x - q.x) < NODE_W && Math.abs(p.y - q.y) < NODE_H) out.push(`${a} ${b}`);
  return out;
};

test("a root's three children are centred under it", () => {
  const at = layoutTree([n("r"), n("a", "r"), n("b", "r"), n("c", "r")]);
  expect([at.get("a")!.x, at.get("b")!.x, at.get("c")!.x]).toEqual([0, 174, 348]);
  expect(at.get("r")).toEqual({ x: 174, y: 0 });
  expect(at.get("a")!.y).toBe(114);
});

test("two roots stand side by side", () => {
  const at = layoutTree([n("a"), n("b")]);
  expect(at.get("a")).toEqual({ x: 0, y: 0 });
  expect(at.get("b")).toEqual({ x: 174, y: 0 });
});

test("a deep chain goes straight down", () => {
  const at = layoutTree([n("a"), n("b", "a"), n("c", "b"), n("d", "c")]);
  expect(["a", "b", "c", "d"].map((id) => at.get(id))).toEqual([0, 114, 228, 342].map((y) => ({ x: 0, y })));
});

const twenty = [n("super"), n("lead", "super"), n("lead2", "super"), n("solo"), ...Array.from({ length: 12 }, (_, i) => n("w" + i, "lead2")), n("x", "lead"), n("y", "lead"), n("y1", "y"), n("z", "solo")];

test("no two boxes overlap on 20 chats, in one row or in blocks", () => {
  expect(twenty.length).toBe(20);
  for (const perRow of [Infinity, 12, 6, 4, 3, 2, 1]) {
    const at = layoutTree(twenty, perRow);
    expect(at.size).toBe(20);
    expect(overlaps(at)).toEqual([]);
  }
});

test("many workers stack in a block, which keeps the tree narrow", () => {
  const width = (at: At) => Math.max(...[...at.values()].map((p) => p.x)) + NODE_W;
  expect(width(layoutTree(twenty, 2))).toBeLessThan(width(layoutTree(twenty)) / 2);
});

test("the grouping follows the screen; a small tree keeps its rows", () => {
  const phone = { w: 390, h: 844 }, size = (perRow: number) => fitView(layoutTree(twenty, perRow).values(), phone).k;
  expect(size(bestPerRow(twenty, phone))).toBeGreaterThan(size(Infinity) * 1.5);
  expect(bestPerRow([n("r"), n("a", "r"), n("b", "r")], { w: 1440, h: 900 })).toBe(Infinity);
});

test("chats that started each other are still placed", () => {
  const at = layoutTree([n("a", "b"), n("b", "a"), n("c")]);
  expect(at.size).toBe(3);
  expect(overlaps(at)).toEqual([]);
});

test("a parent's lines: one trunk, a bus over its children, one drop into each", () => {
  // two children on the first row, one on the row below
  const d = parentPath({ x: 174, y: 0 }, [{ x: 0, y: 114 }, { x: 348, y: 114 }, { x: 0, y: 182 }]);
  expect(d.match(/M[^M]+/g)).toEqual([
    "M249 44V79", // trunk
    "M75 79H423", // bus, first child's x to last
    "M75 79V114", "M423 79V114", "M75 79V182",
  ]);
});

test("one line per pair: newest direction, count, fresh per direction", () => {
  const e = (ts: number, from: string, to: string) => ({ ts, from, to, kind: "message" as const, chars: 1 });
  expect(links([e(1000, "a", "b"), e(500_000, "b", "a"), e(400_000, "a", "b")], 510_000)).toEqual([{ key: "a b", a: "a", b: "b", back: true, ts: 500_000, count: 3, freshAB: true, freshBA: true }]);
  expect(ageOpacity(0)).toBeCloseTo(0.9);
  expect(ageOpacity(60 * 60_000)).toBeCloseTo(0.15);
});

test("zoom holds the point under the cursor and keeps its limits; fit shows all", () => {
  const v = zoomAt({ x: 10, y: 20, k: 1 }, 100, 50, 2);
  expect([v.x + 100 / v.k, v.y + 50 / v.k, v.k]).toEqual([110, 70, 2]);
  expect(zoomAt(v, 0, 0, 100).k).toBe(K_MAX);
  const size = { w: 390, h: 844 }, at = layoutTree(twenty, 2), f = fitView(at.values(), size);
  for (const p of at.values()) {
    expect((p.x - f.x) * f.k).toBeGreaterThanOrEqual(PAD.side - 0.01);
    expect((p.x + NODE_W - f.x) * f.k).toBeLessThanOrEqual(size.w - PAD.side + 0.01);
  }
});

test("a label is the name, or the title where the name is only provider and id", () => {
  expect(nodeLabel({ id: "abcdef12-0", name: "coc-super", title: "T" })).toBe("coc-super");
  expect(nodeLabel({ id: "abcdef12-0", name: "claude-abcdef12", title: "Fix the backup monitor alert" })).toBe("Fix the backup mon…");
});
