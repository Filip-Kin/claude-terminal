import { test, expect } from "bun:test";
import {
  ageOpacity, newEdges, bestPerRow, between, causeOf, familyPath, boundsOf, carryKeys, chipKey, discRect, fitRect, foldTree, layoutCircle, layoutMap, layoutTree, levelFor, links, mostUrgent, nodeLabel, noteKey, packCircles, parentPath, statusOf, zoomAt,
  CARD_H, CARD_W, CHIP_H, CHIP_W, K_MAX, K_MID, K_NEAR, NODE_H, NODE_W, PAD, PACK_GAP, R_MIN, type Rect,
} from "./chatmap-layout";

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
  const phone = { w: 390, h: 844 }, size = (perRow: number) => fitRect(boundsOf([...layoutTree(twenty, perRow).values()].map((p) => ({ ...p, w: NODE_W, h: NODE_H }))), phone).k;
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
  expect(links([e(1000, "a", "b"), e(500_000, "b", "a"), e(400_000, "a", "b")])).toEqual([{ key: "a b", a: "a", b: "b", back: true, ts: 500_000, count: 3 }]);
  expect(ageOpacity(0)).toBeCloseTo(0.55);
  expect(ageOpacity(60 * 60_000)).toBeCloseTo(0.15);
});

test("a label is the name, or the title where the name is only provider and id", () => {
  expect(nodeLabel({ id: "abcdef12-0", name: "coc-super", title: "T" })).toBe("coc-super");
  expect(nodeLabel({ id: "abcdef12-0", name: "claude-abcdef12", title: "Fix the backup monitor alert" })).toBe("Fix the backup mon…");
});

const screens = [{ w: 1440, h: 900 }, { w: 390, h: 844 }];
const overlapping = (rects: Rect[]) => rects.flatMap((a, i) => rects.slice(i + 1).filter((b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h).map((b) => [a, b]));
const corners = (r: Rect) => [[r.x, r.y], [r.x + r.w, r.y], [r.x, r.y + r.h], [r.x + r.w, r.y + r.h]];

test("a circle holds its tree and its chips, none on another", () => {
  for (const size of screens) for (const [live, count] of [[twenty, 12], [[], 180], [twenty, 180], [[n("a")], 0], [[], 0]] as const) {
    const c = layoutCircle([...live], Array.from({ length: count }, (_, i) => "c" + i), size);
    const rects = [...[...c.nodes.values()].map((p) => ({ ...p, w: CARD_W, h: CARD_H })), ...[...c.chips.values()].map((p) => ({ ...p, w: CHIP_W, h: CHIP_H }))];
    expect(c.chips.size).toBe(count);
    expect(c.nodes.size).toBe(live.length);
    expect(overlapping(rects)).toEqual([]);
    for (const r of rects) for (const [x, y] of corners(r)) expect(Math.hypot(x, y)).toBeLessThan(c.r);
    expect(c.r).toBeGreaterThanOrEqual(R_MIN);
  }
});

const items = Array.from({ length: 30 }, (_, i) => ({ id: "c" + i, r: R_MIN + (i % 5) * 160, hot: i === 29 ? 2 : i % 9 === 0 ? 1 : 0 }));

test("circles do not overlap, take the screen's shape and hold still", () => {
  for (const aspect of [1.6, 0.46]) {
    const at = packCircles(items, aspect);
    expect(at.size).toBe(30);
    for (const [i, a] of items.entries()) for (const b of items.slice(i + 1)) {
      const p = at.get(a.id)!, q = at.get(b.id)!;
      expect(Math.hypot(p.x - q.x, p.y - q.y)).toBeGreaterThanOrEqual(a.r + b.r + PACK_GAP - 1e-6);
    }
    const all = boundsOf(items.map((c) => discRect({ ...at.get(c.id)!, r: c.r })));
    expect(all.w > all.h).toBe(aspect > 1);
    expect(at.get("c29")).toEqual({ x: 0, y: 0 }); // the busy one in the middle
    expect([...packCircles([...items].reverse(), aspect)].sort()).toEqual([...at].sort());
  }
});

test("the whole map: every member lies inside its circle, past chats and notes as chips", () => {
  const node = (id: string, circle: string, parent: string | null = null, past = false) => ({ id, circle, parent, past });
  const circles = [{ id: "a", notes: [{ file: "m.md", name: "m", description: "" }] }, { id: "b", notes: [] }];
  const nodes = [node("1", "a"), node("2", "a", "1"), node("3", "b", "1"), node("4", "a", null, true)];
  const m = layoutMap(circles, nodes, new Map(), screens[0]);
  expect([...m.nodes.keys()].sort()).toEqual(["1", "2", "3"]);
  expect([...m.chips.keys()].sort()).toEqual([noteKey("m.md"), chipKey("4")].sort());
  const inside = (p: { x: number; y: number }, w: number, h: number, id: string) => { const c = m.circles.get(id)!; for (const [x, y] of corners({ ...p, w, h })) expect(Math.hypot(x - c.x, y - c.y)).toBeLessThan(c.r); };
  inside(m.nodes.get("1")!, CARD_W, CARD_H, "a"); inside(m.nodes.get("2")!, CARD_W, CARD_H, "a"); inside(m.nodes.get("3")!, CARD_W, CARD_H, "b");
  for (const p of m.chips.values()) inside(p, CHIP_W, CHIP_H, "a");
});

test("zoom levels, each left 0.05 under where it was entered", () => {
  expect([levelFor(0.1, null), levelFor(K_MID, "far"), levelFor(K_NEAR, "mid"), levelFor(2, "far")]).toEqual(["far", "mid", "near", "near"]);
  expect([levelFor(K_MID - 0.01, "far"), levelFor(K_MID - 0.01, "mid"), levelFor(K_MID - 0.06, "mid")]).toEqual(["far", "mid", "far"]);
  expect([levelFor(K_NEAR - 0.01, "mid"), levelFor(K_NEAR - 0.01, "near"), levelFor(K_NEAR - 0.06, "near")]).toEqual(["mid", "near", "mid"]);
  expect(levelFor(K_MID - 0.01, "near")).toBe("mid");
});

test("a worker tree deeper than one folds into its parent", () => {
  const f = foldTree([n("r"), n("a", "r"), n("b", "a"), n("c", "b"), n("d", "r"), n("e", "gone")]);
  expect([...f]).toEqual([["r", "r"], ["a", "a"], ["b", "a"], ["c", "a"], ["d", "d"], ["e", "e"]]);
  expect(foldTree([n("a", "b"), n("b", "a")]).size).toBe(2);
});

test("a stack's status is the most urgent in it", () => {
  const s = (open: boolean, busy = false, waiting = false) => statusOf({ id: "a", open, busy, waiting, typed: false });
  expect(mostUrgent([s(false), s(true), s(true, true)])).toBe("busy");
  expect(mostUrgent([s(true, true), s(true, true, true)])).toBe("waiting");
  expect(mostUrgent([])).toBe("closed");
});

test("a window's lines keep their keys, so only a new one slides in", () => {
  const one = carryKeys([], ["a", "b", "c"]);
  expect(one.map((l) => l.key)).toEqual([1, 2, 3]);
  expect(carryKeys(one, ["b", "c growing", "d"]).map((l) => l.key)).toEqual([2, 3, 4]);
  expect(carryKeys(one, ["a", "b", "c more"]).map((l) => l.key)).toEqual([1, 2, 3]);
  expect(carryKeys(carryKeys([], ["x"]), ["x y"]).map((l) => l.key)).toEqual([1]);
});

test("zoom keeps the point under the pointer; a fit centres the rectangle within its zoom limits", () => {
  const v = zoomAt({ x: 10, y: 20, k: 1 }, 100, 50, 2);
  expect([v.x + 100 / v.k, v.y + 50 / v.k]).toEqual([110, 70]);
  expect(zoomAt({ x: 0, y: 0, k: 1 }, 0, 0, 100).k).toBe(K_MAX);
  const size = { w: 1000, h: 800 }, r = { x: -100, y: -100, w: 4000, h: 2000 }, f = fitRect(r, size);
  expect(f.k).toBeCloseTo((1000 - 2 * PAD.side) / 4000);
  expect(f.x + size.w / 2 / f.k).toBeCloseTo(1900);
  expect(fitRect(r, size, 0.5, 0.7).k).toBe(0.5);
  expect(between(f, { x: 0, y: 0, k: 1 }, 1, size)).toEqual({ x: 0, y: 0, k: 1 });
  expect(between(f, f, 0.5, size).x).toBeCloseTo(f.x);
});

test("a block of children gets one line and an outline, a single row the org chart", () => {
  const box = { w: 100, h: 50, gy: 40 }, row = [{ x: 0, y: 90 }, { x: 110, y: 90 }];
  expect(familyPath({ x: 55, y: 0 }, row, box)).toBe(parentPath({ x: 55, y: 0 }, row, box));
  expect(familyPath({ x: 55, y: 0 }, [...row, { x: 0, y: 160 }], box)).toBe("M105 50V80M-10 80H220M-10 80V220H220V80");
});

test("a result is ready on a chat a person wrote in, finished and unread; waiting wins", () => {
  const n = { id: "a", open: true, busy: false, waiting: false, typed: true, mtime: 5 }, unread = (_: string, mtime: number) => mtime > 3;
  expect(statusOf(n, unread)).toBe("ready");
  expect(statusOf({ ...n, open: false }, unread)).toBe("ready");
  expect(statusOf({ ...n, busy: true }, unread)).toBe("busy");
  expect(statusOf({ ...n, waiting: true }, unread)).toBe("waiting");
  expect(statusOf({ ...n, typed: false }, unread)).toBe("idle"); // a worker nobody wrote in
  expect(statusOf({ ...n, mtime: 2 }, unread)).toBe("idle");
  expect(mostUrgent(["busy", "ready"])).toBe("ready");
  expect(mostUrgent(["ready", "waiting"])).toBe("waiting");
  const c = (status: "ready" | "waiting" | "busy", mtime: number) => ({ status, mtime });
  expect(causeOf([c("ready", 1), c("ready", 9), c("busy", 20)])).toEqual(c("ready", 9));
  expect(causeOf([c("ready", 9), c("waiting", 1)])).toEqual(c("waiting", 1));
  expect(causeOf([c("busy", 1)])).toBeNull();
});

test("only what arrives while the map is open pulses, once", () => {
  const e = (ts: number) => ({ ts, from: "a", to: "b", kind: "message" as const, chars: 1 });
  const first = newEdges([e(10), e(20)], null, 100);
  expect(first).toEqual({ fresh: [], seen: 100 });
  expect(newEdges([e(10), e(20)], first.seen, 104).fresh).toEqual([]);
  const next = newEdges([e(20), e(102)], first.seen, 108);
  expect(next).toEqual({ fresh: [e(102)], seen: 102 });
  expect(newEdges([e(20), e(102)], next.seen, 112).fresh).toEqual([]);
});
