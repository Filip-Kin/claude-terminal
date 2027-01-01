import { test, expect } from "bun:test";
import { edgeTags, endTags, flyEnd, hitWire, tagWidth, wireKey, HIT_MOUSE, HIT_TOUCH, type EndName } from "./map-wires";
import { along, type Wire } from "./map-fx";
import { noteRows } from "./map-tap";

const wire = (from: string, to: string, a: [number, number], b: [number, number], c?: [number, number], over: Partial<Wire> = {}): Wire =>
  ({ from, to, tint: "--accent", alphaA: 0.2, alphaB: 0.2, width: 1.1, curve: { a: { x: a[0], y: a[1] }, b: { x: b[0], y: b[1] }, c: { x: (c ?? a)[0], y: (c ?? a)[1] } }, ...over });
const bowed = wire("a", "b", [100, 100], [500, 100], [300, 300]);
const v = { x: 0, y: 0, k: 1 }, size = { w: 1000, h: 800 };
const names = (id: string): EndName => ({ label: id, rank: id === "waits" ? 5 : 1, group: id });

test("a point is on a wire along its curve, within the reach of a mouse or a finger", () => {
  const mid = along(bowed.curve, 0.5); // 300, 200: well off the straight line
  expect(hitWire([bowed], [], v, { x: mid.x, y: mid.y + 10 }, HIT_MOUSE)).toBe(bowed);
  expect(hitWire([bowed], [], v, { x: mid.x, y: mid.y + 16 }, HIT_MOUSE)).toBeNull();
  expect(hitWire([bowed], [], v, { x: mid.x, y: mid.y + 16 }, HIT_TOUCH)).toBe(bowed);
  expect(hitWire([bowed], [], v, { x: 300, y: 100 }, HIT_TOUCH)).toBeNull();
  // under a zoom the reach stays the same on screen
  expect(hitWire([bowed], [], { x: 0, y: 0, k: 2 }, { x: 600, y: 410 }, HIT_MOUSE)).toBe(bowed);
  // of two the nearer
  const other = wire("c", "d", [100, 208], [500, 208], [300, 208]);
  expect(hitWire([bowed, other], [], v, { x: 300, y: 206 }, HIT_MOUSE)).toBe(other);
  // what is not drawn is not there
  expect(hitWire([{ ...bowed, alphaA: 0, alphaB: 0 }], [], v, mid, HIT_MOUSE)).toBeNull();
});

test("a wire drawn back to two stubs is hit on the stubs only", () => {
  const long = wire("a", "b", [0, 100], [2000, 100], [1000, 100], { stub: 1 });
  expect(hitWire([long], [], v, { x: 60, y: 100 }, HIT_MOUSE)).toBe(long);
  expect(hitWire([long], [], v, { x: 1000, y: 100 }, HIT_MOUSE)).toBeNull();
});

test("a tap goes to the end further off; with both on the screen, further from the tap", () => {
  const out = wire("near", "far", [450, 400], [3000, 400]);
  expect(flyEnd(out, v, size, { x: 900, y: 400 })).toBe("far");
  expect(flyEnd(wire("far", "near", [-2000, 400], [450, 400]), v, size, { x: 20, y: 400 })).toBe("far");
  const both = wire("l", "r", [100, 400], [600, 400]);
  expect(flyEnd(both, v, size, { x: 150, y: 400 })).toBe("r");
  expect(flyEnd(both, v, size, { x: 550, y: 400 })).toBe("l");
});

test("a wire leaving the screen names its far end, coming in by how far off it is", () => {
  const tags = (x: number) => edgeTags([wire("near", "coc-bot", [500, 400], [x, 400], [(500 + x) / 2, 400])], [], v, size, false, names, []);
  expect(tags(900)).toEqual([]); // both on screen
  const [far] = tags(3000);
  expect([far.end, far.wire, far.alpha]).toEqual(["coc-bot", "near>coc-bot", 1]);
  expect(far.x + tagWidth("coc-bot") / 2).toBeLessThanOrEqual(size.w);
  let last = 0;
  for (let x = 1000; x <= 1160; x += 10) { const a = tags(x)[0]?.alpha ?? 0; expect(a).toBeGreaterThanOrEqual(last); expect(a - last).toBeLessThan(0.15); last = a; }
  expect(last).toBe(1);
});

test("a handful of names, the ones that ask first, one per end, off what is on screen already", () => {
  const ends = ["a", "b", "c", "d", "e", "waits"].map((id, i) => wire("near" + i, id, [500, 400], [3000, -1500 + i * 700], [1700, 400 + (i - 3) * 200]));
  const desk = edgeTags([...ends, ends[0]], [], v, size, false, names, []);
  expect(desk.length).toBeLessThanOrEqual(4);
  expect(desk[0].end).toBe("waits");
  expect(new Set(desk.map((t) => t.end)).size).toBe(desk.length);
  expect(edgeTags(ends, [], v, size, true, names, []).length).toBeLessThanOrEqual(3);
  const t = desk[0], over = { x0: t.x - 100, y0: t.y - 40, x1: t.x + 100, y1: t.y + 40, alpha: 1 };
  expect(edgeTags(ends, [], v, size, false, names, [over]).some((o) => o.end === "waits" && o.alpha > 0.5)).toBe(false);
  expect(edgeTags(ends, [], v, size, false, names, [], "waits").some((o) => o.end === "waits")).toBe(false);
});

test("the wire pointed at names both its ends", () => {
  const w = wire("a", "b", [500, 400], [3000, 400], [1700, 400]);
  expect(endTags(w, v, size, names).map((t) => [t.end, t.wire])).toEqual([["a", wireKey(w)], ["b", wireKey(w)]]);
});

test("a tap on a folded stack shows its list", () => {
  expect(noteRows({ label: "gate.py", detail: { rows: [{ label: "101", value: "a" }, { label: "102", value: "b" }] } }).map((r) => r.label)).toEqual(["gate.py", "101", "102"]);
  expect(noteRows({ label: "gate.py", detail: { lines: ["101", "102"] } }).map((r) => r.label)).toEqual(["gate.py", "101", "102"]);
  expect(noteRows({ label: "bash", sub: "CPU 4%" })).toEqual([{ label: "bash", value: "CPU 4%" }]);
});
