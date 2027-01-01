// New data moves nothing that has a place (the fault: a process coming or going under a machine threw its
// neighbours hundreds of pixels).
import { expect, test } from "bun:test";
import { clustersFor, layoutGraph, type GraphLayout } from "./chatmap-layout";
import { arrange, createKeep, pushApart, type PaintHub, type PaintItem } from "./map-paint";
import type { MapObject } from "./map-model";
import { clearOf, fromSecond } from "./map-labels";
import { readFileSync } from "fs";
import { join } from "path";

const obj = (id: string, kind: string, group?: string, over: Partial<MapObject> = {}): MapObject => ({ id, kind, label: id, weight: 0.3, ...(group ? { group } : {}), ...over });
const rows = [{ label: "CPU", value: "3%" }];
const world = (procs: number, stack: number, extra: MapObject[] = [], drop: string[] = []): MapObject[] => [
  obj("machine:m", "machine", undefined, { detail: { rows } }), obj("project:p", "project"), obj("project:q", "project"),
  obj("phone", "device", "machine:m"),
  ...Array.from({ length: procs }, (_, i) => obj("proc" + i, "process", "machine:m")),
  obj("s", "container-stack", "machine:m", { sub: String(stack) }),
  ...Array.from({ length: 5 }, (_, i) => obj("c" + i, "chat", "project:p")),
  obj("d", "chat", "project:q"), ...extra,
].filter((o) => !drop.includes(o.id));
const links = [{ from: "c0", to: "c1", kind: "made" }];
const lay = (o: MapObject[], prev?: GraphLayout) => layoutGraph(clustersFor(o, links), 0.5, prev);
// where each stands, as the centre (a size that changes moves the corner, not the thing)
const centres = (g: GraphLayout) => new Map([...g.mem!, ...[...g.hubs].map(([id, h]): [string, { x: number; y: number }] => [id, { x: h.x, y: h.y }])]);
const same = (a: GraphLayout, b: GraphLayout, ids: string[]) => { for (const id of ids) { const p = centres(a).get(id), q = centres(b).get(id); expect([id, q]).toEqual([id, p]); } };

test("adding, removing and resizing others moves nothing that has a place", () => {
  const first = world(8, 3), a = lay(first), ids = first.map((o) => o.id);
  const grown = lay(world(8, 60, [obj("new1", "process", "machine:m"), obj("new2", "chat", "project:p")]), a);
  same(a, grown, ids);
  const shrunk = lay(world(8, 2, [], ["proc0", "proc3", "c2", "phone"]), grown);
  same(a, shrunk, ids.filter((id) => !["proc0", "proc3", "c2", "phone"].includes(id)));
  same(a, lay(world(8, 2), shrunk), ids); // and what comes back is where it was
  expect(shrunk.hubs.get("machine:m")!.r).toBeGreaterThanOrEqual(grown.hubs.get("machine:m")!.r);
});

test("what is new takes a free place: it lies on nothing that has one", () => {
  const a = lay(world(8, 3)), b = lay(world(8, 3, [obj("new", "process", "machine:m")]), a), n = b.mem!.get("new")!;
  for (const [id, p] of a.mem!) if (id.startsWith("proc")) expect(Math.abs(p.x - n.x) >= 100 || Math.abs(p.y - n.y) >= 60).toBe(true);
});

const hub = (id: string, x: number, count: number): PaintHub => ({ id, x, y: 0, r: 500, chars: 4, top: 0, count, weight: 0.5, status: "idle", lively: false, ring: false, dials: false });
const item = (id: string, h: PaintHub, dx: number): PaintItem => ({ id, hub: h.id, from: null, role: "member", x: h.x + dx, y: 0, live: true, chars: 4, w: 240, h: 180, window: true, morph: true, disc: 44, ring: false, grow: 1, weight: 0.3, dim: false, status: "busy" });

test("at a zoom that stands, a circle that grows moves no other project unless they would overlap", () => {
  const p = hub("project:p", 0, 2), q = hub("project:q", 3000, 2), k = 0.3, size = { w: 412, h: 915 };
  const keep = createKeep(), items = [item("a", p, 300), item("b", q, 300)];
  const first = arrange({ hubs: [p, q], items, size, narrow: true }, k);
  Object.assign(keep, { k, s: first.spread });
  const more = arrange({ hubs: [p, q], items: [...items, item("c", p, -900)], size, narrow: true, keep }, k);
  expect(more.hubs[0].R).toBeGreaterThan(first.hubs[0].R);
  expect([more.hubs[1].x, more.hubs[1].y, more.spread]).toEqual([first.hubs[1].x, first.hubs[1].y, first.spread]);
});

test("an overlap is undone by the least move, never of what is picked or read", () => {
  const discs = [{ id: "big", x: 0, y: 0, r: 100 }, { id: "small", x: 120, y: 0, r: 50 }, { id: "far", x: 900, y: 0, r: 50 }];
  expect([...pushApart(discs, new Map(), new Set())]).toEqual([["small", { x: 30, y: 0 }]]);
  expect([...pushApart(discs, new Map(), new Set(["small"]))]).toEqual([["big", { x: -30, y: 0 }]]);
  expect(pushApart(discs, new Map(), new Set(["small", "big"])).size).toBe(0);
});

test("data never moves the view: it is fitted on the first sight and to another screen only", () => {
  const map = readFileSync(join(import.meta.dir, "chatmap.tsx"), "utf8");
  expect(map).toContain("if (!typing.current && (fitted.current !== tall || (!moved.current && other)))");
  expect(map).not.toContain("anchor.current");
});

test("a name that gave way keeps its side when what was in the way goes, and does not flip back", () => {
  const box = (y0: number) => ({ x0: 0, y0, x1: 100, y1: y0 + 20, alpha: 1 });
  const name = () => ({ ...box(100), alt: box(0) }), inWay = box(100);
  const first = name(); clearOf([first], [inWay]);
  expect(first.moved).toBe(true);
  const later = fromSecond(name()); clearOf([later], []);
  expect([later.moved, later.y0]).toEqual([false, 0]);
});
