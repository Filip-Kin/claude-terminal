// Waiting and Ready: a steady glow and one ripple as they arrive, nothing that repeats.
import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { nextWake, rippleAt, rippling, RIPPLE_S, type Halo } from "./map-fx";

const halo = (born?: number, ring: Halo["ring"] = "waiting"): Halo => ({ id: "a", x: 0, y: 0, rx: 1, ry: 1, tint: "", power: 1, ring, born });

test("one ripple: it runs out and does not come again", () => {
  expect(rippleAt(0.5)).not.toBeNull();
  for (let age = RIPPLE_S; age < 60; age += 0.4) expect(rippleAt(age)).toBeNull();
});

test("after the ripple a waiting or ready ring asks for no frames", () => {
  for (const ring of ["waiting", "notice", "ready"] as const) {
    expect(rippling([halo(1000, ring)], 1500)).toBe(true);
    expect(rippling([halo(1000, ring)], 1000 + RIPPLE_S * 1000)).toBe(false);
  }
  expect(rippling([halo(undefined)], 10)).toBe(false);
  expect(nextWake({ shifting: false, ages: [], ripples: rippling([halo(0)], 60_000), drift: Infinity, wait: Infinity })).toBeNull();
});

test("no repeating CSS animation on what asks", () => {
  const css = readFileSync(join(import.meta.dir, "styles.css"), "utf8").split("\n");
  const asks = css.filter((l) => /^\.(cm-item|cm-pill|cm-badge|cm-phase|cm-title)[^{]*(waiting|ready|noticed)?/.test(l) && /waiting|ready|noticed|cm-pill/.test(l.split("{")[0]));
  expect(asks.length).toBeGreaterThan(5);
  for (const l of asks) expect(l).not.toMatch(/infinite/);
  expect(css.join("\n")).not.toContain("cm-need");
  // the only thing on the map that goes on and on is the busy ring
  expect(css.filter((l) => l.startsWith(".cm-") && l.includes("infinite")).map((l) => l.includes("cm-spin"))).toEqual([true]);
});
