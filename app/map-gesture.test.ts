// Pinch and pan: no jump when a finger lifts or lands.
import { expect, test } from "bun:test";
import { zoomAt, type Point, type View } from "./chatmap-layout";
import { joined, lifted, moved, pressed, type Gesture } from "./map-gesture";

// what chatmap.tsx does with a move, without the spread of the projects
function apply(g: Gesture, v: View, id: number, p: Point): View {
  const m = moved(g, id, p);
  if (m.do === "pan") return { ...v, x: v.x - m.dx / v.k, y: v.y - m.dy / v.k };
  if (m.do === "pinch") return zoomAt({ ...v, x: v.x - (m.to.x - m.from.x) / v.k, y: v.y - (m.to.y - m.from.y) / v.k }, m.to.x, m.to.y, m.factor);
  return v;
}
const start: View = { x: 0, y: 0, k: 1 };
const down = (id: number, p: Point) => pressed(id, p, null, { x: 0, y: 0 });

for (const [lift, stay] of [[1, 2], [2, 1]]) test(`pinch, lift finger ${lift}, move the other: the view does not change`, () => {
  const g = down(1, { x: 100, y: 400 });
  joined(g, 2, { x: 300, y: 400 });
  let v = start;
  for (let i = 1; i <= 5; i++) { v = apply(g, v, 1, { x: 100 - i * 10, y: 400 }); v = apply(g, v, 2, { x: 300 + i * 10, y: 400 }); }
  expect(v.k).toBeCloseTo(1.5);
  expect(lifted(g, lift)).toBe(false);
  const held = v, from = g.at.get(stay)!;
  for (let i = 1; i <= 20; i++) v = apply(g, v, stay, { x: from.x + i * 8, y: from.y - i * 5 });
  expect(v).toEqual(held);
  expect(lifted(g, stay)).toBe(true);
});

test("a second finger landing mid-pan: no jump", () => {
  const g = down(1, { x: 100, y: 400 });
  let v = apply(g, start, 1, { x: 180, y: 400 });
  expect(v.x).toBe(-80);
  joined(g, 2, { x: 300, y: 500 });
  expect(apply(g, v, 1, { x: 180, y: 400 })).toEqual(v);
  expect(apply(g, v, 2, { x: 300, y: 500 })).toEqual(v);
  const next = apply(g, v, 2, { x: 301, y: 501 }); // a pixel of the finger moves the view a few, not by the fingers' distance
  expect(Math.hypot((next.x - v.x) * v.k, (next.y - v.y) * v.k)).toBeLessThan(5);
});

test("a finger that had not yet moved far enough to pan is where it is when the second lands", () => {
  const g = down(1, { x: 100, y: 400 });
  expect(moved(g, 1, { x: 104, y: 400 }).do).toBe("none");
  joined(g, 2, { x: 300, y: 400 });
  expect(g.at.get(1)).toEqual({ x: 104, y: 400 });
});

test("three fingers: the first two pinch, the third moves nothing; one lifted ends the panning", () => {
  const g = down(1, { x: 100, y: 400 });
  joined(g, 2, { x: 300, y: 400 });
  joined(g, 3, { x: 200, y: 600 });
  expect(moved(g, 3, { x: 260, y: 700 }).do).toBe("none");
  expect(lifted(g, 3)).toBe(false);
  expect(lifted(g, 2)).toBe(false);
  expect(moved(g, 1, { x: 300, y: 700 }).do).toBe("none");
});

test("one finger or the mouse still pans, and a new second finger pinches again", () => {
  const g = down(1, { x: 100, y: 400 });
  expect(moved(g, 1, { x: 120, y: 400 })).toEqual({ do: "pan", dx: 20, dy: 0 });
  joined(g, 2, { x: 300, y: 400 });
  lifted(g, 1);
  joined(g, 3, { x: 100, y: 400 });
  expect(moved(g, 3, { x: 90, y: 400 }).do).toBe("pinch");
});
