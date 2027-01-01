import { test, expect } from "bun:test";
import { clustersFor, farRadius, hubAt, layoutGraph, readPlaces, savePlaces, slide, HUB_GAP, type Disc, type GraphLayout } from "./chatmap-layout";
import { openness, OPEN } from "./map-zoom";
import { placed } from "./map-paint";
import type { MapLink, MapObject } from "./map-model";

const obj = (id: string, kind: string, group?: string): MapObject => ({ id, kind, label: id, weight: 0.1, ...(group ? { group } : {}) });
// twelve projects and a machine with a few things each; `big` things more in one of them
function world(big: number, into = "project:home") {
  const hubs = [obj("project:home", "project"), ...Array.from({ length: 11 }, (_, i) => obj("project:p" + i, "project")), obj("machine:nas", "machine")];
  const members = hubs.flatMap((h, i) => Array.from({ length: 2 + (i % 4) }, (_, n) => obj(`${h.id}/${n}`, "note", h.id)));
  const more = Array.from({ length: big }, (_, n) => obj("big/" + n, "note", into));
  const objects = [...hubs, ...members, ...more];
  const links: MapLink[] = objects.flatMap((o) => (o.group ? [{ from: o.group, to: o.id, kind: "member" }] : []));
  return { objects, links };
}
const lay = (w: ReturnType<typeof world>, prev?: GraphLayout) => layoutGraph(clustersFor(w.objects, w.links), 1.6, prev);
const few = lay(world(13)), many = lay(world(300));
const far = (g: GraphLayout) => [...g.hubs].map(([id, h]) => [id, h.far]);
const clear = (g: GraphLayout, t: number) => {
  const all = [...g.hubs.values()].map((h) => hubAt(h, t));
  return all.every((a, i) => all.slice(i + 1).every((b) => Math.hypot(a.x - b.x, a.y - b.y) >= a.r + b.r + HUB_GAP - 1e-6));
};

test("far out a project's room does not depend on how much it holds", () => {
  expect(far(many)).toEqual(far(few));
  expect(many.hubs.get("project:home")!.r).toBeGreaterThan(2 * few.hubs.get("project:home")!.r);
  expect(many.hubs.get("project:home")!.far!.r).toBe(farRadius("project:home"));
  expect(farRadius("project:home")).toBeLessThan(700);
  expect(clear(many, 0)).toBe(true);
}, 30_000);

test("the same for a machine", () => {
  expect(far(lay(world(300, "machine:nas")))).toEqual(far(lay(world(13, "machine:nas"))));
}, 30_000);

test("open, every project has its own room", () => {
  expect(clear(few, 1)).toBe(true);
  expect(clear(many, 1)).toBe(true);
});

test("between far and open the projects slide: no step of the zoom makes one jump", () => {
  const STEPS = 200, k = (i: number) => 0.04 * Math.pow(0.5 / 0.04, i / STEPS);
  const way = Math.max(...[...many.hubs.values()].map((h) => Math.hypot(h.x - h.far!.x, h.y - h.far!.y)));
  expect(way).toBeGreaterThan(1000); // there is something to slide
  for (const h of many.hubs.values()) {
    expect(hubAt(h, openness(k(0)))).toEqual(h.far!);
    expect(hubAt(h, openness(k(STEPS)))).toEqual({ x: h.x, y: h.y, r: h.r });
    for (let i = 1; i <= STEPS; i++) {
      const a = hubAt(h, openness(k(i - 1))), b = hubAt(h, openness(k(i)));
      expect(Math.hypot(b.x - a.x, b.y - a.y)).toBeLessThan(way * 0.05);
    }
  }
});

test("a zoom keeps the project it points at under the pointer", () => {
  const hubs = [...many.hubs.values()];
  for (const h of hubs) {
    const a = hubAt(h, openness(0.09)), b = hubAt(h, openness(0.12)), d = slide(hubs, a, openness(0.09), openness(0.12));
    expect(Math.hypot(a.x + d.x - b.x, a.y + d.y - b.y)).toBeLessThan(60);
  }
  expect(slide(hubs, { x: 0, y: 0 }, 1, 1)).toEqual({ x: 0, y: 0 });
  expect(OPEN[0]).toBeLessThan(OPEN[1]);
});

test("the same data gives the same places, and a reload moves nothing", () => {
  expect(lay(world(13))).toEqual(few);
  const read = readPlaces(savePlaces(many))!;
  expect(lay(world(300), read)).toEqual(many);
  // the large one shrinks: far out nothing moves
  expect(far(lay(world(13), read))).toEqual(far(many));
}, 30_000);

test("a hub with no far place stays where it is", () => {
  const h: Disc = { x: 1, y: 2, r: 300 };
  expect(hubAt(h, 0)).toEqual(h);
});

test("what is in a project is drawn with it, far out and open", () => {
  const h = { id: "a", x: 1000, y: 0, r: 2000, far: { x: 400, y: 0, r: 600 }, chars: 1, top: 0, count: 1, weight: 0, status: "idle" as const, lively: false, ring: false, meters: false };
  const item = { id: "a/1", hub: "a", x: 1100, y: 50, from: null, role: "member" as const, chars: 1, w: 10, h: 10, window: false, morph: false, disc: 10, ring: false, grow: 1, weight: 0, dim: false, status: "idle" as const };
  const out = placed({ hubs: [h], items: [item] }, 0.04);
  expect([out.hubs[0].x, out.items[0].x, out.hubs[0].lit, out.hubs[0].r]).toEqual([400, 500, 600, 2000]);
  expect(placed({ hubs: [h], items: [item] }, 1).items[0]).toBe(item);
});
