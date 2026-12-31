import { test, expect } from "bun:test";
import { along, breathOf, driftOf, dustAt, groupOf, inkOf, paceAfter, litOf, parseCurve, segment, sparkAt, stubOf } from "./map-fx";

test("a wire's path, a point on it, a spark's life and a slow small drift", () => {
  const q = parseCurve("M0 0Q50 100 100 0")!;
  expect(along(q, 0)).toEqual({ x: 0, y: 0 });
  expect(along(q, 0.5)).toEqual({ x: 50, y: 50 });
  expect(parseCurve("")).toBeNull();
  expect(sparkAt(-1)).toBeNull();
  expect(sparkAt(0)).toEqual({ head: 0, glow: 1 });
  expect(sparkAt(0.3)!.head).toBeCloseTo(0.5); // eased: halfway at half time
  expect(sparkAt(0.7)!.head).toBeNull();
  expect(sparkAt(1.7)!.glow).toBeGreaterThan(0); // the wire glows 1.2 s after the 0.6 s run
  expect(sparkAt(1.81)).toBeNull();
  expect(segment(q, 0, 1)).toEqual(q);
  expect(segment(q, 0, 0.5).b).toEqual(along(q, 0.5));
  expect([stubOf(q, 1000), stubOf(q, 10) < 0.1]).toEqual([0.5, true]);
  const d = driftOf("a", 3);
  expect(Math.abs(d.x) <= 2.6 && Math.abs(d.y) <= 2.6).toBe(true);
  expect(driftOf("a", 4)).not.toEqual(d);
  expect(Math.abs(driftOf("a", 3, 1).x)).toBeLessThanOrEqual(1);
});

test("a busy project keeps few wires lit, and dims them sooner", () => {
  const run = (n: number, group = "g") => Array.from({ length: n }, (_, i) => ({ key: `w${i}`, group, born: i * 0.001 }));
  expect(litOf(run(1), 0.3)).toEqual([]); // still travelling
  expect(litOf(run(3), 0.9)).toHaveLength(3);
  const many = litOf(run(30), 0.9);
  expect(many).toHaveLength(8);
  expect(many[0].key).toBe("w29"); // the newest
  expect(many[0].glow).toBeLessThan(litOf(run(3), 0.9)[0].glow);
  expect(litOf(run(30), 1.4)).toEqual([]); // dark while a quiet project's wire still glows
  expect(litOf(run(1), 1.4)).toHaveLength(1);
  // one wire lit twice counts once; another project is not crowded out
  expect(litOf([...run(1), ...run(1)], 0.9)).toHaveLength(1);
  expect(litOf([...run(30), ...run(1, "h")], 0.9)).toHaveLength(9);
});

test("light, breath and dust", () => {
  expect(groupOf({ x: 10, y: 0 }, [{ x: 100, y: 0, r: 200 }, { x: 0, y: 0, r: 50 }])).toBe("1");
  expect(groupOf({ x: 900, y: 0 }, [{ x: 0, y: 0, r: 50 }])).toBe("");
  for (const id of ["a", "bb", "ccc"]) expect(Math.abs(breathOf(id, 7))).toBeLessThanOrEqual(1);
  expect(breathOf("a", 1)).not.toBe(breathOf("b", 1)); // not in step
  for (let i = 0; i < 40; i++) {
    const d = dustAt(i, 100, 5000, -3000, 800, 600);
    expect(d.x >= 0 && d.x < 800 && d.y >= 0 && d.y < 600 && d.alpha > 0 && d.alpha < 0.4).toBe(true);
  }
  // a pan moves dust a small part of the way the objects go
  const a = dustAt(1, 0, 0, 0, 2000, 2000), b = dustAt(1, 0, 100, 0, 2000, 2000);
  expect(Math.abs(((a.x - b.x + 2000) % 2000))).toBeLessThanOrEqual(15);
});

test("a slow machine steps down, a fast one stays; paper gets darker strokes", () => {
  const at = (level: number, good = 0, climbs = 2) => ({ level, good, climbs });
  const fast = Array(60).fill(16.7), slow = Array(30).fill(33);
  expect(paceAfter(at(0), fast).level).toBe(0);
  expect(paceAfter(at(0), [...fast, 300, 200]).level).toBe(0); // a few long tasks are not a slow machine
  expect(paceAfter(at(0), slow).level).toBe(1);
  expect(paceAfter(at(2), slow).level).toBe(2);
  expect(paceAfter(at(1), [])).toEqual(at(1));
  let p = at(2);
  for (let i = 0; i < 10; i++) p = paceAfter(p, fast);
  expect(p).toEqual(at(1, 0, 1)); // ten fast spells bring one level back
  expect(paceAfter(at(2, 9, 0), fast).level).toBe(2); // not for ever
  const [r, g, b] = inkOf(224, 138, 109);
  expect(r).toBeLessThan(224);
  expect(r - b).toBeGreaterThan(80); // saturated
  expect(g).toBeLessThan(138);
});
