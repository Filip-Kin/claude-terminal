import { test, expect } from "bun:test";
import { BLOOM, FORM, HUB, boost, restBy, narrowOpen, counter, curveBetween, farPx, hubDisc, smooth, unfold, type Item, type Role } from "./map-zoom";

const sweep = Array.from({ length: 4000 }, (_, i) => 0.02 * Math.pow(150, i / 3999)); // 0.02 .. 3, even by ratio

test("every ramp is 0 before it, 1 after it, never goes back and never jumps", () => {
  for (const [a, b] of [...Object.values(BLOOM), FORM, HUB]) {
    expect([smooth(a, b, a), smooth(a, b, b), smooth(a, b, 0), smooth(a, b, 9)]).toEqual([0, 1, 0, 1]);
    let last = 0;
    for (const k of sweep) { const v = smooth(a, b, k); expect(v >= last && v - last < 0.02).toBe(true); last = v; }
  }
});

const hubs = new Map([["p", { x: 0, y: 0, r: 1200 }], ["q", { x: 5000, y: 0, r: 250 }]]);
const item = (id: string, role: Role, x: number, y: number, from: string | null = null, hub = "p"): Item => ({ id, hub, from, role, x, y });
const items = [item("w", "worker", 900, 300, "s"), item("s", "member", 400, 0), item("d", "deep", 1200, 700, "w"), item("n", "satellite", -700, 200), item("z", "member", 5200, 0, null, "q")];

test("folded inside its hub at far, at its own place when open, workers after their supervisor", () => {
  const far = unfold(items, hubs, 0.05), near = unfold(items, hubs, 1.5);
  for (const i of items) {
    expect([far.get(i.id)!.x, far.get(i.id)!.y, far.get(i.id)!.alpha]).toEqual([hubs.get(i.hub)!.x, 0, 0]);
    expect([near.get(i.id)!.x, near.get(i.id)!.y, near.get(i.id)!.alpha, near.get(i.id)!.form]).toEqual([i.x, i.y, 1, 1]);
  }
  const mid = unfold(items, hubs, 0.24);
  expect(mid.get("s")!.bloom).toBeGreaterThan(mid.get("w")!.bloom);
  expect(mid.get("w")!.bloom).toBeGreaterThan(mid.get("d")!.bloom);
  expect(boost(1200)).toBeGreaterThan(boost(250)); // the big project is further open
});

test("no object jumps at any zoom", () => {
  let before = unfold(items, hubs, sweep[0]);
  for (const k of sweep.slice(1)) {
    const now = unfold(items, hubs, k);
    for (const i of items) {
      const a = before.get(i.id)!, b = now.get(i.id)!;
      expect(Math.hypot(b.x - a.x, b.y - a.y)).toBeLessThan(25);
      expect(Math.abs(b.alpha - a.alpha) + Math.abs(b.scale - a.scale) + Math.abs(b.form - a.form)).toBeLessThan(0.08);
    }
    before = now;
  }
});

test("a parent loop ends", () => {
  expect(unfold([item("a", "worker", 1, 1, "b"), item("b", "worker", 2, 2, "a")], hubs, 1).size).toBe(2);
});

test("a hub's disc and a label's size on screen change without a step", () => {
  let last = hubDisc(farPx(9), 1, sweep[0], 900) * sweep[0];
  for (const k of sweep.slice(1)) { const px = hubDisc(farPx(9), 1, k, 900) * k; expect(Math.abs(px - last) / last).toBeLessThan(0.02); last = px; }
  expect([12 * 0.05 * counter(12, 0.05, 11, 14), 12 * 3 * counter(12, 3, 11, 14), 12 * 1 * counter(12, 1, 11, 14)].map(Math.round)).toEqual([11, 14, 12]);
  const q = curveBetween({ x: 0, y: 0 }, { x: 100, y: 0 }, 10, 10, 0);
  expect([q.a, q.b]).toEqual([{ x: 10, y: 0 }, { x: 90, y: 0 }]);
});

test("zoomed out an open chat is a dot just off its project; it travels from there without a jump", () => {
  const live = [{ ...item("s", "member", 400, 0), live: true }], at = new Map([["p", { x: 0, y: 0, r: 1200, rim: 90 }]]);
  const far = unfold(live, at, 0.07).get("s")!;
  expect([far.x, far.y, far.alpha]).toEqual([90 + 14 / 0.07, 0, 1]);
  expect(unfold(live, at, 1.5).get("s")!.x).toBe(400);
});

test("at rest a half open window goes to the nearer end; while the zoom moves it is left to it", () => {
  for (const form of [0, 0.2, 0.49, 0.5, 0.8, 1]) expect([0, 1]).toContain(form + restBy(form, true));
  expect([0.2 + restBy(0.2, true), 0.8 + restBy(0.8, true), 0.3 + restBy(0.3, false)]).toEqual([0, 1, 0.3]);
});

test("on a narrow screen members come out sooner and further, never go back in while zooming in, and rest in place", () => {
  let last = 0, before = narrowOpen(0);
  for (let share = 0.01; share < 3; share += 0.01) {
    const now = narrowOpen(share), out = share * now.spread; // how far from the hub a member stands on screen
    expect(out).toBeGreaterThan(last);
    expect(Math.abs(now.spread - before.spread) + Math.abs(now.early - before.early)).toBeLessThan(0.1);
    last = out; before = now;
  }
  expect([narrowOpen(0.1), narrowOpen(2).spread]).toEqual([{ early: 1, spread: 1 }, 1]);
});
