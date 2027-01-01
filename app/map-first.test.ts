import { expect, test } from "bun:test";
import { firstHubs, type FirstHub } from "./map-first";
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
