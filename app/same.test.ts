import { test, expect } from "bun:test";
import { same, keepSame } from "./same";

test("same compares by value; a missing key equals undefined", () => {
  expect(same({ a: [1, { b: 2 }], c: undefined }, { a: [1, { b: 2 }] })).toBe(true);
  expect(same({ a: 1 }, { a: 2 })).toBe(false);
  expect(same([1], [1, 2])).toBe(false);
  expect(same([], {})).toBe(false);
  expect(same(null, {})).toBe(false);
});

test("keepSame keeps the held objects that did not change", () => {
  const held = [{ t: "a" }, { t: "b" }, { t: "c" }], next = [{ t: "a" }, { t: "B" }, { t: "c" }, { t: "d" }];
  const out = keepSame(held, next);
  expect(out).toEqual(next);
  expect(out.map((x, i) => x === held[i])).toEqual([true, false, true, false]);
});
