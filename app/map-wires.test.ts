import { readFileSync } from "fs";
import { join } from "path";
import { test, expect } from "bun:test";
import { alongNames, flipped, flyEnd, hitWire, wireKey, HIT_MOUSE, HIT_TOUCH, type EndName } from "./map-wires";
import { along, type Wire } from "./map-fx";
import { noteRows } from "./map-tap";

const wire = (from: string, to: string, a: [number, number], b: [number, number], c?: [number, number], over: Partial<Wire> = {}): Wire =>
  ({ from, to, tint: "--accent", alphaA: 0.2, alphaB: 0.2, width: 1.1, curve: { a: { x: a[0], y: a[1] }, b: { x: b[0], y: b[1] }, c: { x: (c ?? a)[0], y: (c ?? a)[1] } }, ...over });
const bowed = wire("a", "b", [100, 100], [500, 100], [300, 300]);
const v = { x: 0, y: 0, k: 1 }, size = { w: 1000, h: 800 };
const names = (id: string): EndName => ({ label: id, rank: id === "waits" ? 5 : 1, group: id });

test("a point is on a wire along its curve, within the reach of a mouse or a finger", () => {
  const mid = along(bowed.curve, 0.5); // 300, 200: well off the straight line
  expect(hitWire([bowed], [], v, { x: mid.x, y: mid.y + 10 }, HIT_MOUSE)).toBe(bowed);
  expect(hitWire([bowed], [], v, { x: mid.x, y: mid.y + 16 }, HIT_MOUSE)).toBeNull();
  expect(hitWire([bowed], [], v, { x: mid.x, y: mid.y + 16 }, HIT_TOUCH)).toBe(bowed);
  expect(hitWire([bowed], [], v, { x: 300, y: 100 }, HIT_TOUCH)).toBeNull();
  // under a zoom the reach stays the same on screen
  expect(hitWire([bowed], [], { x: 0, y: 0, k: 2 }, { x: 600, y: 410 }, HIT_MOUSE)).toBe(bowed);
  // of two the nearer
  const other = wire("c", "d", [100, 208], [500, 208], [300, 208]);
  expect(hitWire([bowed, other], [], v, { x: 300, y: 206 }, HIT_MOUSE)).toBe(other);
  // what is not drawn is not there
  expect(hitWire([{ ...bowed, alphaA: 0, alphaB: 0 }], [], v, mid, HIT_MOUSE)).toBeNull();
});

test("a wire drawn back to two stubs is hit on the stubs only", () => {
  const long = wire("a", "b", [0, 100], [2000, 100], [1000, 100], { stub: 1 });
  expect(hitWire([long], [], v, { x: 60, y: 100 }, HIT_MOUSE)).toBe(long);
  expect(hitWire([long], [], v, { x: 1000, y: 100 }, HIT_MOUSE)).toBeNull();
});

test("a tap goes to the end further off; with both on the screen, further from the tap", () => {
  const out = wire("near", "far", [450, 400], [3000, 400]);
  expect(flyEnd(out, v, size, { x: 900, y: 400 })).toBe("far");
  expect(flyEnd(wire("far", "near", [-2000, 400], [450, 400]), v, size, { x: 20, y: 400 })).toBe("far");
  const both = wire("l", "r", [100, 400], [600, 400]);
  expect(flyEnd(both, v, size, { x: 150, y: 400 })).toBe("r");
  expect(flyEnd(both, v, size, { x: 550, y: 400 })).toBe("l");
});

test("only the selected object's wires carry names, along the wire and never upside down", () => {
  const right = wire("sel", "coc-bot", [100, 400], [700, 400]), left = wire("far-left", "sel", [100, 200], [700, 200]), other = wire("x", "y", [100, 600], [700, 600]);
  const got = alongNames([right, left, other], [], v, size, (id) => id === "sel", names);
  expect(got.map((t) => [t.end, t.text]).sort()).toEqual([["coc-bot", "coc-bot"], ["far-left", "far-left"]]);
  for (const t of got) { const xs = [...t.d.matchAll(/[ML]([\d.]+) /g)].map((m) => +m[1]); expect(xs.at(-1)!).toBeGreaterThan(xs[0]); }
  expect(+got.find((t) => t.end === "coc-bot")!.d.slice(1).split(" ")[0]).toBeLessThan(140); // just off the selected end
  expect(alongNames([right, left, other], [], v, size, () => false, names)).toEqual([]);
  expect(alongNames([other], [], v, size, () => false, names, wireKey(other)).map((t) => t.text)).toEqual(["x → y"]);
  expect([flipped({ x: 0, y: 0 }, { x: -5, y: 3 }), flipped({ x: 0, y: 0 }, { x: 5, y: -3 })]).toEqual([true, false]);
});

test("a name is whole or not there, a short wire has none, and two do not lie on one another", () => {
  const mine = (id: string) => id === "sel";
  expect(alongNames([wire("sel", "a-very-long-name-that-cannot-fit", [100, 400], [200, 400])], [], v, size, mine, names)).toEqual([]);
  expect(alongNames([wire("sel", "a-very-long-name-that-cannot-fit", [100, 400], [600, 400])], [], v, size, mine, names)[0].text).toBe("a-very-long-name-that-cannot-fit");
  expect(alongNames([wire("sel", "b", [100, 400], [120, 400])], [], v, size, mine, names)).toEqual([]);
  const twins = alongNames([wire("sel", "first", [100, 400], [700, 400]), wire("sel", "second", [100, 400], [700, 402])], [], v, size, mine, names);
  expect(new Set(twins.map((t) => t.d.split("L")[0])).size).toBe(2);
});

test("a name slides to a stretch clear of other objects' names, keeps its place, and is hidden where there is none", () => {
  const out = [wire("sel", "runner-cleanup", [100, 300], [900, 300])], mine = (id: string) => id === "sel";
  const label = (x0: number, x1: number) => ({ x0, y0: 270, x1, y1: 330, alpha: 1 });
  const start = (d: string) => Number(d.slice(1).split(" ")[0]);
  const clear = (blocked: ReturnType<typeof label>[], kept?: Map<string, number>) => alongNames(out, [], v, size, mine, names, null, false, blocked, kept);
  const slid = clear([label(150, 300)]);
  expect(start(slid[0].d)).toBeGreaterThanOrEqual(300);
  expect(clear([label(100, 450), label(520, 900)])).toEqual([]); // no stretch holds the whole of it
  const kept = new Map<string, number>();
  const first = clear([label(150, 300)], kept)[0].d;
  expect(clear([], kept)[0].d).toBe(first); // what was in the way has gone: it stays where it went
});

test("a tap on a folded stack shows its list", () => {
  expect(noteRows({ label: "gate.py", detail: { rows: [{ label: "101", value: "a" }, { label: "102", value: "b" }] } }).map((r) => r.label)).toEqual(["gate.py", "101", "102"]);
  expect(noteRows({ label: "gate.py", detail: { lines: ["101", "102"] } }).map((r) => r.label)).toEqual(["gate.py", "101", "102"]);
  expect(noteRows({ label: "bash", sub: "CPU 4%" })).toEqual([{ label: "bash", value: "CPU 4%" }]);
});

test("two wires to one end are named once", () => {
  const got = alongNames([wire("sel", "b", [100, 100], [700, 100]), wire("b", "sel", [700, 500], [100, 500])], [], v, size, (id) => id === "sel", names);
  expect(got.map((t) => t.text)).toEqual(["b"]);
});

test("branches of several projects are each named with theirs", () => {
  const ends: Record<string, EndName> = {
    chat: { label: "chat", rank: 1, group: "project:a" }, "project:a": { label: "alpha", rank: 1, group: "project:a" }, "project:b": { label: "beta", rank: 1, group: "project:b" },
    "branch:a:main": { label: "main", rank: 1, group: "project:a" }, "branch:b:main": { label: "main", rank: 1, group: "project:b" },
  };
  const out = [wire("chat", "branch:a:main", [100, 100], [700, 100], [400, 100]), wire("chat", "branch:b:main", [100, 100], [700, 500], [400, 300])];
  const texts = (w: Wire[]) => alongNames(w, [], v, size, (id) => id === "chat", (id) => ends[id]).map((n) => n.text).sort();
  expect(texts(out)).toEqual(["alpha · main", "beta · main"]);
  expect(texts(out.slice(0, 1))).toEqual(["main"]);
});

test("two wires that leave one end side by side are both named", () => {
  const ends: Record<string, EndName> = { proc: { label: "castle.py", rank: 1, group: "machine:nas" }, chat: { label: "Army choice", rank: 2, group: "project:coc" }, "project:coc": { label: "coc-bot", rank: 1, group: "project:coc" } };
  const out = [wire("chat", "proc", [900, 120], [100, 600], [500, 360]), wire("project:coc", "proc", [900, 110], [100, 600], [500, 355])];
  const named = alongNames(out, [], v, size, (id) => id === "proc", (id) => ends[id]);
  expect(named.map((n) => n.text).sort()).toEqual(["Army choice", "coc-bot"]);
});

test("a name mostly under a window moves along its wire to what shows, or is not drawn", () => {
  const out = [wire("win", "far", [300, 300], [900, 300])];
  const named = (covers: { id: string; x: number; y: number; w: number; h: number }[]) => alongNames(out, covers, v, size, (id) => id === "win", (id) => ({ label: id, rank: 1, group: id }));
  const start = (d: string) => Number(d.slice(1).split(" ")[0]);
  expect(start(named([])[0].d)).toBeLessThan(330);
  expect(start(named([{ id: "other", x: 300, y: 260, w: 220, h: 160 }])[0].d)).toBeGreaterThanOrEqual(500);
  expect(named([{ id: "other", x: 200, y: 200, w: 800, h: 200 }])).toEqual([]);
});


test("the names are stacked with the wires: before the world in the page, and with no level of their own", () => {
  const map = readFileSync(join(import.meta.dir, "chatmap.tsx"), "utf8"), css = readFileSync(join(import.meta.dir, "styles.css"), "utf8");
  expect(map.indexOf("<WireNames ")).toBeLessThan(map.indexOf('className="cm-world"'));
  expect(/\.cm-names \{[^}]*\}/.exec(css)![0]).not.toContain("z-index");
});
