import { expect, test } from "bun:test";
import { firstAim, firstHubs, firstSeeds, zoomFloor, FIRST_ZOOM, type FirstHub } from "./map-first";
import { farNamed, clearOf, NAMED_PX } from "./map-labels";
import { nearestDisc, HIT_DISC } from "./map-tap";

const hub = (id: string, x: number, status: FirstHub["status"] = "idle", weight = 0.1, count = 1): FirstHub => ({ id, x, y: 0, status, weight, count });
const row = [hub("a", 0), hub("b", 100), hub("c", 200, "busy"), hub("d", 310), hub("e", 900), hub("f", 2000, "ready")];

test("a first view is what calls and its nearest neighbours, whatever order the answer came in", () => {
  expect(firstHubs(row)).toEqual(["b", "c", "d", "e", "f"]);
  expect(firstHubs([...row].reverse())).toEqual(firstHubs(row));
});
test("with nothing calling, the heaviest projects and theirs", () => {
  const quiet = [hub("a", 0, "idle", 0.9), hub("b", 10), hub("c", 20), hub("d", 5000, "idle", 0.8), hub("e", 5010), hub("f", 5020), hub("g", 9000, "idle", 0.7), hub("h", 9010), hub("i", 9020), hub("j", 20000)];
  expect(firstHubs(quiet)).toEqual(["a", "b", "c", "d", "e", "f", "g", "h", "i"]);
});
test("far out on a narrow screen a small quiet project is not named; zoomed in, all are", () => {
  expect(farNamed(NAMED_PX, false, 0.05)).toBe(1);
  expect(farNamed(NAMED_PX - 1, false, 0.05)).toBe(0);
  expect(farNamed(NAMED_PX - 1, true, 0.05)).toBe(1);
  expect(farNamed(NAMED_PX - 1, false, 0.2)).toBe(1);
});
test("a name gives way to a pill and to a more important name before it", () => {
  const box = (x0: number, y0: number) => ({ x0, y0, x1: x0 + 60, y1: y0 + 16, alpha: 1 });
  expect(clearOf([box(0, 0), box(20, 4), box(200, 0), box(400, 0)], [box(210, 6)])).toEqual([1, 0, 0, 1]);
});
test("a tap takes the nearest disc within reach of a finger, and none beyond it", () => {
  const discs = [{ id: "a", x: 0, y: 0, r: 5 }, { id: "b", x: 30, y: 0, r: 5 }, { id: "big", x: 300, y: 0, r: 40 }];
  expect(nearestDisc({ x: 14, y: 0 }, discs)).toBe("a");
  expect(nearestDisc({ x: 16, y: 0 }, discs)).toBe("b");
  expect(nearestDisc({ x: 0, y: HIT_DISC }, discs)).toBe("a");
  expect(nearestDisc({ x: 0, y: HIT_DISC + 1 }, discs)).toBeNull();
  expect(nearestDisc({ x: 265, y: 0 }, discs)).toBe("big"); // inside a disc larger than the reach
});

const size = { w: 390, h: 744 }, floor = 0.06, max = 0.07;
const still = (hubs: readonly FirstHub[]) => () => new Map(hubs.map((h) => [h.id, { x: h.x, y: h.y }]));
test("waiting comes before busy before done, then the heavier", () => {
  expect(firstSeeds([hub("done", 0, "ready"), hub("light", 0, "busy"), hub("heavy", 0, "busy", 0.9), hub("asks", 0, "waiting"), hub("quiet", 0)]).map((h) => h.id)).toEqual(["asks", "heavy", "light", "done"]);
});
test("a first view goes no further out than the floor: spread calls put the most urgent in the middle, or at the edge with the map beside it", () => {
  const spread = [hub("done", -6000, "ready"), hub("asks", 6000, "waiting"), hub("near", 5500)];
  expect(firstAim(spread, still(spread), size, floor, max)).toEqual({ x: 6000 + 48 / floor - size.w / 2 / floor, y: 0, k: floor }); // at the edge: the screen stays on the map
  const inside = [hub("done", -20000, "ready"), hub("asks", 0, "waiting"), hub("far", 20000)];
  expect(firstAim(inside, still(inside), size, floor, max)).toEqual({ x: 0, y: 0, k: floor });
});
test("calls that fit without their neighbours stay all in view, and calls close together are zoomed to", () => {
  const apart = [hub("a", -2000, "busy"), hub("b", 2000, "busy"), hub("c", -9000), hub("d", 9000)];
  expect(firstAim(apart, still(apart), size, floor, max)).toEqual({ x: 0, y: 0, k: floor });
  const close = [hub("a", 100, "busy"), hub("b", 300)];
  expect(firstAim(close, still(close), size, floor, max)).toEqual({ x: 200, y: 0, k: max });
});
test("the floor is 1.5x of what is seen, also while the map spreads with the zoom", () => {
  expect(zoomFloor((k) => k, 0.02, max)).toBeCloseTo(0.02 * FIRST_ZOOM, 6);
  expect(zoomFloor((k) => Math.max(0.03, k), 0.02, max)).toBeCloseTo(0.045, 6); // spread: nothing moves apart until 0.03
  expect(zoomFloor((k) => k, 0.06, max)).toBe(max);
});
test("a name takes the first of its places that is free", () => {
  const at = (x0: number) => ({ x0, y0: 0, x1: x0 + 60, y1: 16, alpha: 1 });
  const name = { ...at(0), alt: { ...at(100), alt: at(200) } };
  expect(clearOf([name], [at(0), at(100)])).toEqual([1]);
  expect((name as { to?: { x0: number } }).to?.x0).toBe(200);
});
test("a disc is kept off where there is a place off it, and never costs the name", () => {
  const at = (x0: number) => ({ x0, y0: 0, x1: x0 + 60, y1: 16, alpha: 1 });
  const two = () => ({ ...at(0), alt: at(100) });
  const off = two(), none = two();
  expect(clearOf([off], [], [at(0)])).toEqual([1]);
  expect((off as { moved?: boolean }).moved).toBe(true);
  expect(clearOf([none], [], [at(0), at(100)])).toEqual([1]);
  expect((none as { moved?: boolean }).moved).toBe(false);
});
