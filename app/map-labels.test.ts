import { test, expect } from "bun:test";
import { clearOf, type Box } from "./map-labels";

const box = (x: number, y: number, alpha = 1): Box => ({ x0: x, y0: y, x1: x + 60, y1: y + 14, alpha });

test("names apart are whole, one on top of another is hidden, the first stays", () => {
  expect(clearOf([box(0, 0), box(200, 0)], [])).toEqual([1, 1]);
  expect(clearOf([box(0, 0), box(2, 1)], [])).toEqual([1, 0]);
  expect(clearOf([box(0, 0)], [box(0, 0)])).toEqual([0]);
});

test("as two names come together the later one fades without a step", () => {
  let last = 1;
  for (let x = 90; x >= 30; x -= 0.5) {
    const [, share] = clearOf([box(0, 0), box(x, 0)], []);
    expect(share <= last && last - share < 0.12).toBe(true);
    last = share;
  }
  expect(last).toBe(0);
});

test("a name gives way only as far as what covers it shows", () => {
  expect(clearOf([box(0, 0)], [box(0, 0, 0.25)])[0]).toBeCloseTo(0.5);
  expect(clearOf([{ ...box(0, 14), of: "a" }], [{ ...box(0, 0), of: "a" }])).toEqual([1]);
});
