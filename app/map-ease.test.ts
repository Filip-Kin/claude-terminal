import { test, expect } from "bun:test";
import { EASE_MS, createEase, createTrail } from "./map-ease";

test("a new target is reached in EASE_MS without a step, from wherever it was", () => {
  const ease = createEase();
  expect(ease.to("a", 0, 0)).toBe(0);
  expect(ease.turn()).toBe(false);
  let last = 0;
  for (let t = 1000; t <= 1000 + EASE_MS; t += 16) { const v = ease.to("a", 1, t); expect(v >= last && v - last < 0.1).toBe(true); last = v; }
  expect(ease.to("a", 1, 2000)).toBe(1);
  ease.turn();
  ease.to("a", 0, 3000); const half = ease.to("a", 0, 3000 + EASE_MS / 2);
  expect(ease.to("a", 1, 3000 + EASE_MS / 2)).toBeCloseTo(half);
  expect(ease.turn()).toBe(true);
});

test("a key not seen before can start elsewhere, and a dropped one starts again", () => {
  const ease = createEase();
  expect(ease.to("b", 1, 0, 0)).toBe(0);
  expect(ease.to("b", 1, EASE_MS, 0)).toBe(1);
  ease.keep(() => false);
  expect(ease.to("b", 1, EASE_MS * 2, 0)).toBe(0);
});

test("a followed target is kept up with while it creeps, and a jump in it takes EASE_MS", () => {
  const ease = createEase();
  expect(ease.toward("a", 1, 0)).toBe(1);
  expect(ease.toward("a", 0.97, 16)).toBeCloseTo(0.97);
  let v = 0.97, t = 5000;
  for (; v > 0; t += 16) { const next = ease.toward("a", 0, t); expect(v - next).toBeLessThan(0.12); v = next; }
  expect(t - 5000).toBeGreaterThanOrEqual(EASE_MS * 0.9);
});

test("a trail brings a new one up, lets a removed one out and forgets one that is only not drawn", () => {
  const ease = createEase(), trail = createTrail<string>(ease, "w");
  const drawn = (...keys: string[]) => new Map(keys.map((k) => [k, k]));
  expect(trail(0, drawn("a", "b"), new Set(["a", "b"]))).toEqual([{ value: "a", share: 1 }, { value: "b", share: 1 }]);
  expect(trail(10, drawn("a", "c"), new Set(["a", "c", "b"])).map((e) => [e.value, e.share])).toEqual([["a", 1], ["c", 0]]);
  trail(20, drawn("a", "c"), new Set(["a", "c"]));
  expect(trail(1000, drawn("a"), new Set(["a"])).map((e) => e.value)).toEqual(["a", "c"]);
  expect(trail(1000 + EASE_MS / 2, drawn("a"), new Set(["a"]))[1].share).toBeCloseTo(0.5);
  expect(trail(1000 + EASE_MS, drawn("a"), new Set(["a"])).map((e) => e.value)).toEqual(["a"]);
});
