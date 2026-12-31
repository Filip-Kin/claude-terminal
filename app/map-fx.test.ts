import { test, expect } from "bun:test";
import { along, driftOf, parseCurve, sparkAt } from "./map-fx";

test("a wire's path, a point on it, a spark's life and a slow small drift", () => {
  const q = parseCurve("M0 0Q50 100 100 0")!;
  expect(along(q, 0)).toEqual({ x: 0, y: 0 });
  expect(along(q, 0.5)).toEqual({ x: 50, y: 50 });
  expect(parseCurve("")).toBeNull();
  expect(sparkAt(-1)).toBeNull();
  expect(sparkAt(0)).toEqual({ head: 0, glow: 1 });
  expect(sparkAt(1)!.head).toBeNull();
  expect(sparkAt(5)).toBeNull();
  const d = driftOf("a", 3);
  expect(Math.abs(d.x) <= 2.6 && Math.abs(d.y) <= 2.6).toBe(true);
  expect(driftOf("a", 4)).not.toEqual(d);
});
