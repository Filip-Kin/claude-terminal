import { test, expect } from "bun:test";
import { clustersFor, layoutGraph, slotOf, stackCount } from "./chatmap-layout";
import { roles, boost } from "./map-zoom";
import { borderAt, isMembership } from "./chatmap";
import { stackShown, arrange } from "./map-paint";
import { stackPlace, stackRadius } from "./map-kinds";
import { hubUnder, itemObject, tapAction, ageOf } from "./map-tap";
import type { MapObject } from "./map-model";

const obj = (id: string, kind: string, over: Partial<MapObject> = {}): MapObject => ({ id, kind, label: id, weight: 0.1, ...(kind === "project" ? {} : { group: "project:a" }), ...over });
const objects = [obj("project:a", "project"), obj("project:b", "project"), obj("1", "chat", { open: { chat: "1" }, status: "busy" }), obj("2", "chat"), obj("s", "past-stack", { sub: "568" }),
  ...Array.from({ length: 30 }, (_, i) => obj("n" + i, "note"))];
const links = [...objects.slice(2).map((o) => ({ from: "project:a", to: o.id, kind: "member" })), { from: "1", to: "2", kind: "parent" }, { from: "project:b", to: "1", kind: "on" }];
const byId = new Map(objects.map((o) => [o.id, o]));

test("no wire says what is in a project", () => {
  const drawn = links.filter((l) => !isMembership(byId, l.from, l.to));
  expect(drawn.map((l) => l.kind)).toEqual(["parent", "on"]);
});

const g = layoutGraph(clustersFor(objects, links), 1.6);
const role = roles(objects, links);

test("a member is inside its project's circle at every zoom, and nothing jumps", () => {
  const h = g.hubs.get("project:a")!;
  const items = objects.filter((o) => o.group).map((o) => { const p = g.at.get(o.id)!, l = slotOf(o)!; return { id: o.id, hub: o.group!, from: role.get(o.id)!.from, role: role.get(o.id)!.role, x: p.x + l.w / 2, y: p.y + l.h / 2, live: o.status === "busy", w: l.w, h: l.h, disc: 44, grow: 1, ring: false, window: false, morph: false, ...(l.circle ? { circle: l.w / 2 } : {}) }; });
  const hub = { ...h, id: "project:a", count: items.length, weight: 0.5, status: "idle", lively: true, dials: false };
  let was: Map<string, { x: number; y: number }> | null = null;
  for (let i = 0; i <= 300; i++) {
    const k = 0.04 * Math.pow(3 / 0.04, i / 300);
    const out = arrange({ hubs: [hub as never], items: items as never, size: { w: 1440, h: 900 }, narrow: false }, k), c = out.hubs[0];
    for (const [id, d] of out.drawn) {
      // a busy chat's dot stands just off the mark until the circle is there
      if (c.born === 1) expect(Math.hypot(d.x - c.x, d.y - c.y)).toBeLessThanOrEqual(c.R);
      if (was) expect(Math.hypot(d.x - was.get(id)!.x, d.y - was.get(id)!.y) * k).toBeLessThan(40);
    }
    was = out.drawn;
  }
});

test("a tap inside a circle is that project, on its border goes into it, outside is home", () => {
  const circle = { id: "project:a", x: 0, y: 0, r: 500 };
  expect(hubUnder({ x: 100, y: 100 }, [["project:a", circle]], "project:home")).toBe("project:a");
  expect(hubUnder({ x: 900, y: 0 }, [["project:a", circle]], "project:home")).toBe("project:home");
  const v = { x: -2000, y: -2000, k: 0.2 }, size = { w: 800, h: 800 };
  expect(borderAt([circle], v, size, { x: 500, y: 400 }, 12)).toBe("project:a");
  expect(borderAt([circle], v, size, { x: 400, y: 400 }, 12)).toBeNull();
  expect(borderAt([circle], { ...v, k: 2 }, size, { x: 500, y: 400 }, 12)).toBeNull(); // gone into: not a button
});

test("a stack is a circle in its project that holds its members, a handful then dozens", () => {
  expect(stackCount({ sub: "568" })).toBe(568);
  expect(slotOf(obj("s", "past-stack", { sub: "568" }))!.circle).toBe(true);
  expect(slotOf(obj("s", "past-stack", { sub: "568" }))!.w).toBe(2 * stackRadius(568));
  for (const i of [0, 50, 95]) expect(Math.hypot(stackPlace(i).x, stackPlace(i).y) + 30).toBeLessThan(stackRadius(200) + 20);
  const counts = [0.2, 0.34, 0.5, 0.7, 1.2, 3].map(stackShown);
  expect(counts[0]).toBe(0);
  expect(counts).toEqual([...counts].sort((a, b) => a - b));
  expect(counts.at(-1)).toBe(96);
  expect(boost(2000)).toBeGreaterThan(0);
});

test("a member of a stack does what the single object does", () => {
  const chat = { id: "a", label: "Old war plan", at: 5, open: { chat: "c-1" } };
  expect(tapAction(itemObject({ kind: "past-stack" }, chat))).toEqual({ do: "panel", chat: "c-1", at: 5, name: "Old war plan" });
  for (const kind of ["branch-stack", "container-stack", "note-stack"]) expect(tapAction(itemObject({ kind }, { id: "x", label: "x" })).do).toBe("info");
  expect([ageOf(0, 5 * 60_000), ageOf(undefined, 1)]).toEqual(["5m", ""]);
});
