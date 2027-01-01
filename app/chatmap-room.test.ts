import { test, expect } from "bun:test";
import { clustersFor, layoutGraph, lookAt, readPlaces, savePlaces, slide, slotOf, spreadFactor, stackCount, farRadius, type GraphLayout, type Size } from "./chatmap-layout";
import { boost, roles } from "./map-zoom";
import { arrange, type PaintHub, type PaintItem } from "./map-paint";
import { kindOf, stackDrawn } from "./map-kinds";
import type { MapLink, MapObject } from "./map-model";
import snapshot from "./map-snapshot.fixture.json";

type World = { objects: MapObject[]; links: MapLink[] };
const obj = (id: string, kind: string, group?: string, over: Partial<MapObject> = {}): MapObject => ({ id, kind, label: id, weight: 0.1, ...(group ? { group } : {}), ...over });
const member = (o: MapObject): MapLink[] => (o.group ? [{ from: o.group, to: o.id, kind: "member" }] : []);
// 30 projects: one with 300 things, three with 40, one with 3, the rest with a few
function synthetic(): World {
  const hubs = Array.from({ length: 30 }, (_, i) => obj("project:p" + i, "project"));
  const many = (i: number) => (i === 0 ? 300 : i < 4 ? 40 : i === 4 ? 3 : i % 6);
  const things = hubs.flatMap((h, i) => Array.from({ length: many(i) }, (_, n) => obj(`${h.id}/${n}`, n % 9 === 0 ? "chat" : n % 3 ? "note" : "branch", h.id, n % 18 === 0 ? { status: "busy", open: { chat: `${i}-${n}` } } : {})));
  const objects = [...hubs, ...things, obj("s", "past-stack", "project:p1", { sub: "568" }), obj("t", "branch-stack", "project:p1", { sub: "600" })];
  return { objects, links: objects.flatMap(member) };
}
const live = snapshot as unknown as World;

const lay = (w: World, prev?: GraphLayout) => layoutGraph(clustersFor(w.objects, w.links), 2, prev);
// what the painter is given (chatmap.tsx), at a screen of this size
function input(w: World, g: GraphLayout, size: Size) {
  const role = roles(w.objects, w.links);
  const items = w.objects.flatMap((o): PaintItem[] => {
    const look = o.group ? lookAt({ ...o, awake: o.status === "busy" }) : null, full = slotOf(o), p = g.at.get(o.id);
    if (!o.group || !look || !full || !p) return [];
    const r = role.get(o.id)!, window = look.shape === "window";
    return [{ id: o.id, hub: o.group, from: r.from, role: r.role, x: p.x + full.w / 2, y: p.y + full.h / 2, live: o.status === "busy" && o.kind === "chat", chars: o.label.length, w: full.w, h: full.h, window, morph: full.shape === "window",
      circle: look.circle ? look.w / 2 : undefined, held: look.circle ? stackCount(o) : undefined, disc: kindOf(o.kind).node?.disc ?? look.disc ?? 44, ring: false, grow: look.grow[1], weight: o.weight, dim: !!o.dim, status: o.status ?? "off" }];
  });
  const hubs = w.objects.filter((o) => !o.group).map((h): PaintHub => {
    const at = g.hubs.get(h.id)!, mine = w.objects.filter((o) => o.group === h.id);
    return { id: h.id, ...at, chars: h.label.length, top: at.y, count: mine.length, weight: h.weight, status: "idle", lively: mine.some((o) => o.status === "busy"), ring: false, dials: !!kindOf(h.kind).rows && !!h.detail?.rows?.length };
  });
  return { items, hubs, size, narrow: size.w <= 640 };
}
const SCREENS: Size[] = [{ w: 2519, h: 1264 }, { w: 390, h: 844 }];
const STEPS = 160, K0 = 0.04, K1 = 2.5;
const zoom = (i: number) => K0 * Math.pow(K1 / K0, i / STEPS);
const worlds: [string, World][] = [["the live map", live], ["30 projects, one with 300 things", synthetic()]];
const laid = new Map(worlds.map(([name, w]) => [name, lay(w)]));

test("from far out a project with no live chat is its mark, with no circle, on either screen", () => {
  for (const [name, w] of worlds) for (const size of SCREENS) {
    const k = size.w > 640 ? 0.09 : 0.05, out = arrange(input(w, laid.get(name)!, size), k);
    for (const h of out.hubs) {
      expect(h.born).toBeLessThan(0.02);
      // a mark (farPx, larger for one that calls), never a circle; one with live chats has a close outline round them
      if (!h.dials) expect(2 * h.R * k).toBeLessThanOrEqual(h.live ? 140 : 76);
    }
    // nothing has moved from where the marks stand, but where an outline would have met its neighbour
    expect(out.spread).toBeLessThan(1.25);
    expect(arrange(input({ ...w, objects: w.objects.map((o) => ({ ...o, status: "idle" as const })) }, laid.get(name)!, size), k).spread).toBe(1);
  }
}, 30_000);

test("at no zoom do two circles or marks meet, and what is in one stays in it", () => {
  for (const [name, w] of worlds) for (const size of SCREENS) {
    const base = input(w, laid.get(name)!, size);
    for (let i = 0; i <= STEPS; i++) {
      const k = zoom(i), out = arrange(base, k), all = out.hubs;
      for (let a = 0; a < all.length; a++) for (let b = a + 1; b < all.length; b++)
        expect(Math.hypot(all[a].x - all[b].x, all[a].y - all[b].y)).toBeGreaterThanOrEqual(all[a].R + all[b].R);
      const by = new Map(all.map((h) => [h.id, h]));
      for (const it of out.items) {
        const h = by.get(it.hub)!, d = out.drawn.get(it.id)!;
        if (h.born < 1 || d.alpha < 0.5) continue;
        const own = it.circle ? stackDrawn(it.circle, k * boost(h.r)) * d.scale : 0;
        expect(Math.hypot(d.x - h.x, d.y - h.y) + own).toBeLessThanOrEqual(h.R + 1);
      }
    }
  }
}, 60_000);

test("open, no stack lies on another thing of its project", () => {
  for (const [name, w] of worlds) {
    const out = arrange(input(w, laid.get(name)!, SCREENS[0]), 1.2);
    for (const s of out.items) if (s.circle) for (const o of out.items) if (o !== s && o.hub === s.hub) {
      const a = out.drawn.get(s.id)!, b = out.drawn.get(o.id)!;
      expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan(s.circle + (o.circle ?? 0));
    }
  }
});

test("a circle is the size of what is in it: three things make a small one", () => {
  const w = synthetic(), g = lay(w), base = input(w, g, SCREENS[0]);
  const at = (id: string, k: number) => arrange(base, k).hubs.find((h) => h.id === id)!;
  for (const k of [0.3, 0.6, 1.2]) {
    expect(at("project:p4", k).R).toBeLessThan(330);
    expect(at("project:p0", k).R).toBeGreaterThan(3 * at("project:p4", k).R);
  }
  // and it is filled: what is in it reaches most of the way out
  const out = arrange(base, 1.2), h = out.hubs.find((x) => x.id === "project:p0")!;
  const far = Math.max(...out.items.filter((i) => i.hub === h.id).map((i) => Math.hypot(i.x - h.x, i.y - h.y)));
  expect(far).toBeGreaterThan(h.R * 0.75);
});

test("no step of the zoom makes a jump", () => {
  for (const [name, w] of worlds) {
    const base = input(w, laid.get(name)!, SCREENS[0]);
    let was = arrange(base, zoom(0));
    for (let i = 1; i <= STEPS * 4; i++) {
      const now = arrange(base, zoom(i / 4));
      expect(Math.abs(now.spread / was.spread - 1)).toBeLessThan(0.03);
      now.hubs.forEach((h, j) => expect(Math.abs(h.R - was.hubs[j].R) * zoom(i / 4)).toBeLessThan(14)); // px on screen
      was = now;
    }
  }
}, 60_000);

test("the spread keeps the cluster's shape, and a zoom keeps what it points at", () => {
  const discs = [{ x: 0, y: 0, r: 800 }, { x: 1000, y: 0, r: 800 }, { x: 0, y: 3000, r: 100 }];
  expect(spreadFactor(discs)).toBeCloseTo(1.64);
  expect(spreadFactor(discs.map((d) => ({ ...d, r: 100 })))).toBe(1);
  const d = slide(discs, { x: 1000, y: 0 }, 1, 1.5);
  expect(Math.abs(d.x - 500)).toBeLessThan(5);
  expect(slide(discs, { x: 5, y: 5 }, 1.2, 1.2)).toEqual({ x: 0, y: 0 });
});

test("the same data gives the same places, and a reload moves nothing", () => {
  const w = live, g = lay(w);
  expect(lay(w)).toEqual(g);
  expect(lay(w, readPlaces(savePlaces(g))!)).toEqual(g);
  // marks stand apart by their own room, whatever the projects hold
  const all = [...g.hubs];
  for (const [i, [a, p]] of all.entries()) for (const [b, q] of all.slice(i + 1)) expect(Math.hypot(p.x - q.x, p.y - q.y)).toBeGreaterThan(farRadius(a) + farRadius(b));
}, 30_000);
