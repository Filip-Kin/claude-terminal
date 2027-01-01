import { test, expect, afterEach } from "bun:test";
import { along, breathOf, driftOf, dustAt, groupOf, inkOf, paceAfter, litOf, parseCurve, segment, sparkAt, stubOf, stubStops, createFx, nextWake, type Scene } from "./map-fx";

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

test("a wire becomes two stubs without a step, by zoom and by length", () => {
  const q = parseCurve("M0 0Q500 0 1000 0")!;
  const whole = stubStops(q, 100, 100, 0, 0.4, 0.2), stubs = stubStops(q, 100, 100, 1, 0.4, 0.2);
  expect(whole.stops.map(([u]) => u)).toEqual([0, 0.5, 0.5, 1]);
  expect(whole.stops[1][1]).toBeCloseTo(0.228);
  stubs.stops.flat().forEach((v, i) => expect(v).toBeCloseTo([0, 0.18, 0.1, 0, 0.9, 0, 1, 0.09][i]));
  expect([whole.glow, stubs.glow]).toEqual([1, 0]);
  const near = (x: ReturnType<typeof stubStops>, y: ReturnType<typeof stubStops>) => {
    expect(Math.abs(x.glow - y.glow)).toBeLessThan(0.05);
    x.stops.forEach(([u, a], i) => { expect(Math.abs(u - y.stops[i][0])).toBeLessThan(0.02); expect(Math.abs(a - y.stops[i][1])).toBeLessThan(0.02); });
  };
  for (let i = 0; i < 100; i++) near(stubStops(q, 100, 100, i / 100, 0.4, 0.2), stubStops(q, 100, 100, (i + 1) / 100, 0.4, 0.2));
  // stubs that grow against the wire (a zoom out): from all the way apart back to whole
  for (let len = 100; len < 700; len += 2) near(stubStops(q, len, len, 1, 0.4, 0.2), stubStops(q, len + 2, len + 2, 1, 0.4, 0.2));
  expect(stubStops(q, 600, 600, 1, 0.4, 0.2)).toEqual(whole); // too short to part
});

// #region the loop, on a stand-in page: a clock, frames, timers and canvases that count what is drawn
const real = { window: globalThis.window, document: globalThis.document, raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame,
  st: globalThis.setTimeout, ct: globalThis.clearTimeout, now: performance.now.bind(performance), style: globalThis.getComputedStyle, css: globalThis.CSS, mo: globalThis.MutationObserver, po: globalThis.PerformanceObserver };
function page(gpu: boolean, calm = false) {
  let clock = 10_000, ids = 0, draws = 0, frameMs = 16, hands = true;
  const heard = new Map<string, () => void>();
  const due = new Map<number, { at: number; run: (now: number) => void }>();
  const later = (run: (now: number) => void, ms: number) => { due.set(++ids, { at: clock + ms, run }); return ids; };
  const context = () => new Proxy({ fillStyle: "" } as Record<string, unknown>, { get: (o, k: string) => k in o ? o[k]
    : k.startsWith("create") ? () => ({ addColorStop() {} }) : () => { if (k === "clearRect") draws++; } });
  const element = () => {
    const g = context();
    return { width: 0, height: 0, className: "", style: {} as Record<string, string>, dataset: {} as Record<string, string>, setAttribute() {}, before() {}, remove() {},
      getContext: (kind: string) => kind !== "webgl" ? g : gpu ? { getExtension: () => null, getParameter: () => "a card", RENDERER: 1 } : null };
  };
  const quiet = { matches: false, addEventListener() {}, removeEventListener() {} };
  type Task = { startTime: number; duration: number };
  let tasks: (list: { getEntries: () => Task[] }) => void = () => {};
  Object.assign(globalThis, {
    window: { matchMedia: (q: string) => q.includes("motion") ? { ...quiet, matches: calm } : quiet, devicePixelRatio: 1, addEventListener: (type: string, f: () => void) => heard.set(type, f), removeEventListener: (type: string) => heard.delete(type) },
    PerformanceObserver: class { static supportedEntryTypes: string[] = ["longtask"]; constructor(f: typeof tasks) { tasks = f; } observe() {} disconnect() {} },
    document: { createElement: element, hidden: false, documentElement: {}, addEventListener() {}, removeEventListener() {} },
    requestAnimationFrame: (f: (now: number) => void) => later(f, frameMs), cancelAnimationFrame: (id: number) => due.delete(id),
    setTimeout: (f: () => void, ms: number) => later(f, ms), clearTimeout: (id: number) => due.delete(id),
    getComputedStyle: () => ({ getPropertyValue: () => "#101010" }), CSS: { registerProperty() {} }, MutationObserver: class { observe() {} disconnect() {} },
  });
  performance.now = () => clock;
  const touch = () => heard.get("pointermove")?.();
  const doc = (globalThis as unknown as { document: { hidden: boolean; addEventListener: (type: string, f: () => void) => void } }).document;
  doc.addEventListener = (type, f) => { heard.set(type, f); };
  const hide = (hidden: boolean) => { doc.hidden = hidden; heard.get("visibilitychange")?.(); };
  const canvas = element(), view = { x: 0, y: 0, k: 1 };
  const fx = createFx(canvas as unknown as HTMLCanvasElement, { querySelectorAll: () => [] } as unknown as HTMLElement, () => view);
  fx.resize(800, 600);
  const run = (ms: number) => {
    const end = clock + ms;
    let touched = clock;
    for (;;) {
      const next = [...due].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      due.delete(next[0]); clock = next[1].at; next[1].run(clock);
      if (hands && clock - touched >= 1000) { touched = clock; touch(); } // a person at the page, unless away()
    }
    clock = end;
  };
  return { fx, canvas, view, run, pending: () => due.size, draws: () => draws, now: () => clock, slow: (ms: number) => { frameMs = ms; },
    touch, hide, away: () => { hands = false; }, heard,
    task: (ms: number) => tasks({ getEntries: () => [{ startTime: clock - ms, duration: ms }] }) };
}
afterEach(() => {
  Object.assign(globalThis, { window: real.window, document: real.document, requestAnimationFrame: real.raf, cancelAnimationFrame: real.caf,
    setTimeout: real.st, clearTimeout: real.ct, getComputedStyle: real.style, CSS: real.css, MutationObserver: real.mo, PerformanceObserver: real.po });
  performance.now = real.now;
});
const curve = { a: { x: 10, y: 10 }, c: { x: 200, y: 60 }, b: { x: 400, y: 100 } };
const still: Scene = { lights: [{ x: 100, y: 100, r: 200, tint: "#a00", power: 0.2 }], wires: [{ from: "a", to: "b", curve, tint: "#a00", alphaA: 0.2, alphaB: 0.2, width: 1 }],
  halos: [{ id: "a", x: 10, y: 10, rx: 30, ry: 30, tint: "#a00", power: 0.3 }], sparks: [], covers: [], spots: new Map() };

test("with nothing moving the loop stops; a pulse wakes it; it stops again", () => {
  const p = page(false);
  p.fx.scene(still);
  p.run(2000);
  expect(p.pending()).toBe(0);
  expect(p.canvas.dataset.loop).toBe("asleep");
  const before = p.draws();
  p.fx.scene(still); // the same scene again: no reason to wake
  expect(p.pending()).toBe(0);
  p.run(10_000);
  expect(p.draws()).toBe(before);
  p.fx.scene({ ...still, sparks: [{ key: "s", from: "a", to: "b", curve, born: p.now() + 5, tint: "#a00" }] }); // born a moment after the frame's time
  p.run(100);
  expect(p.canvas.dataset.loop).toBe("running");
  expect(p.draws()).toBeGreaterThan(before);
  p.run(2500);
  expect(p.pending()).toBe(0);
  p.view.x = 40; // a pan
  p.fx.scene(still);
  expect(p.pending()).toBe(1);
  p.run(500);
  expect(p.pending()).toBe(0);
  p.fx.stop();
});

test("with a GPU the drift steps a few times a second, and the front is left alone", () => {
  const p = page(true);
  p.fx.scene(still);
  p.run(1000);
  expect(p.canvas.dataset.loop).toBe("waiting");
  const before = p.draws();
  p.run(10_000);
  const steps = p.draws() - before; // two clears a step, of the layer and of its light
  expect(steps).toBeGreaterThan(100);
  expect(steps).toBeLessThanOrEqual(2 * 80);
  expect(p.canvas.dataset.fx).toBeUndefined(); // an idle page is never measured, so it never steps down
  p.fx.stop();
  expect(p.pending()).toBe(0);
});

test("slow frames while sparks fly still step the quality down", () => {
  const p = page(true);
  p.slow(40);
  for (let i = 0; i < 12; i++) { // a pulse every half second, past the warm-up
    p.fx.scene({ ...still, sparks: [{ key: `s${i}`, from: "a", to: "b", curve, born: p.now(), tint: "#a00" }] });
    p.run(500);
  }
  expect(p.canvas.dataset.fx).toStartWith("level ");
  expect(p.canvas.dataset.fx).not.toStartWith("level 0");
  p.fx.stop();
});

// an idle page past its first seconds, then sparks for a second and a half on fast frames
const burst = (p: ReturnType<typeof page>) => {
  p.slow(16);
  p.fx.scene({ ...still, sparks: [{ key: `b${p.now()}`, from: "a", to: "b", curve, born: p.now(), tint: "#a00" }] });
  p.run(2500);
};

test("slow drift steps freeze the drift; fast sparks bring it back, once", () => {
  const p = page(true);
  p.fx.scene(still);
  p.run(5000);
  expect(p.canvas.dataset.loop).toBe("waiting");
  p.slow(40);
  p.run(2000);
  expect(p.canvas.dataset.drift).toBe("frozen");
  expect(p.pending()).toBe(0);
  const drawn = p.draws();
  p.run(10_000);
  expect(p.draws()).toBe(drawn);
  expect(p.canvas.dataset.fx).toBeUndefined(); // the quality level is left alone
  burst(p);
  expect(p.canvas.dataset.drift).toBeUndefined();
  expect(p.canvas.dataset.loop).toBe("waiting");
  p.slow(40);
  p.run(2000);
  expect(p.canvas.dataset.drift).toBe("frozen");
  burst(p);
  expect(p.canvas.dataset.drift).toBe("frozen"); // twice: for good
  expect(p.pending()).toBe(0);
  p.fx.stop();
});

test("long tasks over drift steps freeze it too; one slow step in a while does not", () => {
  const p = page(true);
  p.fx.scene(still);
  p.run(5000);
  for (let i = 0; i < 6; i++) { p.task(150); p.run(1000); } // over one step, seldom
  expect(p.canvas.dataset.drift).toBeUndefined();
  p.task(600); // over four of the last five
  expect(p.canvas.dataset.drift).toBe("frozen");
  p.run(1000);
  expect(p.pending()).toBe(0);
  p.fx.stop();
});

test("reduced motion: no drift, no ripples", () => {
  const p = page(true, true);
  p.fx.scene({ ...still, halos: [{ ...still.halos[0], ring: "waiting" as const }] });
  p.run(2000);
  expect(p.pending()).toBe(0);
  expect(p.canvas.dataset.loop).toBe("asleep");
  p.fx.stop();
});

test("ripples stand still on a weak machine, and move slowly on a strong one", () => {
  const ringed = { ...still, halos: [{ ...still.halos[0], ring: "waiting" as const }] };
  const weak = page(false);
  weak.fx.scene(ringed);
  weak.run(2000);
  expect(weak.pending()).toBe(0);
  weak.fx.stop();
  const strong = page(true);
  strong.fx.scene(ringed);
  strong.run(2000);
  expect(strong.canvas.dataset.loop).toBe("waiting");
  strong.fx.stop();
});

// the fault: a map nobody touched redrew both canvases for ever
test("with nobody at it the float stops and no frame is left; a touch or new data brings frames back", () => {
  const p = page(true);
  p.away();
  p.fx.scene(still);
  p.run(20_000);
  expect(p.pending()).toBe(0);
  expect(p.canvas.dataset.loop).toBe("asleep");
  const drawn = p.draws();
  p.run(60_000);
  expect(p.draws()).toBe(drawn);
  p.fx.scene({ ...still, lights: [{ ...still.lights[0], power: 0.4 }] }); // new data: drawn once
  expect(p.pending()).toBe(1);
  p.run(2000);
  expect(p.draws()).toBeGreaterThan(drawn);
  expect(p.pending()).toBe(0);
  p.touch(); // input: the float goes on
  expect(p.pending()).toBe(1);
  p.run(1000);
  expect(p.canvas.dataset.loop).toBe("waiting");
  p.fx.stop();
  expect(p.heard.has("pointermove")).toBe(false);
});

test("a ring that asks keeps moving while the float rests, and nothing runs while hidden", () => {
  const p = page(true);
  p.away();
  p.fx.scene({ ...still, halos: [{ ...still.halos[0], ring: "ready" as const }] });
  p.run(20_000);
  const drawn = p.draws();
  p.run(1000);
  expect(p.draws() - drawn).toBeGreaterThanOrEqual(14); // the ring, once a beat
  expect(p.draws() - drawn).toBeLessThanOrEqual(16);
  p.slow(17); // frames that come late in their beat: still once a beat, not every other one
  p.run(1000);
  const late = p.draws();
  p.run(1000);
  expect(p.draws() - late).toBeGreaterThanOrEqual(14);
  p.hide(true);
  expect(p.pending()).toBe(0);
  p.touch();
  p.fx.scene({ ...still, sparks: [{ key: "s", from: "a", to: "b", curve, born: p.now(), tint: "#a00" }] });
  expect(p.pending()).toBe(0);
  p.hide(false);
  expect(p.pending()).toBe(1);
  p.fx.stop();
});

test("when the loop runs next", () => {
  const b = { shifting: false, ages: [] as number[], ripples: false, drift: Infinity, wait: Infinity };
  expect(nextWake(b)).toBeNull();
  expect(nextWake({ ...b, shifting: true })).toBe(0);
  expect(nextWake({ ...b, ages: [-0.01] })).toBe(0);
  expect(nextWake({ ...b, ages: [0.3] })).toBe(0);
  expect(nextWake({ ...b, ages: [1.5] })).toBeCloseTo(1000 / 15); // only the glow fades
  expect(nextWake({ ...b, ages: [5] })).toBeNull();
  expect(nextWake({ ...b, drift: 125, wait: 40 })).toBe(40);
});
// #endregion
