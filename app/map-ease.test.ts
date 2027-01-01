import { test, expect } from "bun:test";
import { EASE_MS, createEase } from "./map-ease";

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
