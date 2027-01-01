import { test, expect } from "bun:test";
import { clustersFor, lookAt, slotOf, layoutGraph, INNER } from "./chatmap-layout";
import { roles } from "./map-zoom";
import { tapAction } from "./map-tap";
import type { MapObject } from "./map-model";

const inner: MapObject = { id: "sub:p:1", kind: "chat", label: "agent", group: "project:a", inner: true, status: "busy", weight: 0.4 };
const objects: MapObject[] = [{ id: "project:a", kind: "project", label: "a", weight: 0.3 }, { id: "p", kind: "chat", label: "parent", group: "project:a", open: { chat: "p" }, weight: 0.5 }, inner,
  ...Array.from({ length: 12 }, (_, i): MapObject => ({ id: "n" + i, kind: "note", label: "n", group: "project:a", weight: 0.1 }))];
const links = [...objects.slice(1).map((o) => ({ from: "project:a", to: o.id, kind: "member" })), { from: "p", to: inner.id, kind: "parent" }];

test("a subagent is a smaller chat beside its parent", () => {
  expect(lookAt({ ...inner, awake: true })!.shape).toBe("window");
  expect(lookAt({ ...inner, awake: false })!.shape).toBe("node");
  expect(slotOf(inner)!.w).toBeCloseTo(slotOf(objects[1])!.w * INNER);
  expect(roles(objects, links).get(inner.id)).toEqual({ role: "worker", from: "p" });
  const g = layoutGraph(clustersFor(objects, links), 1.6), centre = (id: string) => { const o = objects.find((x) => x.id === id)!, p = g.at.get(id)!, l = slotOf(o)!; return { x: p.x + l.w / 2, y: p.y + l.h / 2 }; };
  const far = (a: string, b: string) => Math.hypot(centre(a).x - centre(b).x, centre(a).y - centre(b).y);
  expect(far(inner.id, "p")).toBeLessThan(450);
  expect(tapAction(inner)).toEqual({ do: "zoom" });
  expect(tapAction({ ...inner, open: { chat: "p" } }).do).toBe("panel");
});

test("one that appears later is placed beside its parent, and nothing else moves for it", () => {
  const without = objects.filter((o) => !o.inner), first = layoutGraph(clustersFor(without, links.filter((l) => l.to !== inner.id)), 1.6);
  const next = layoutGraph(clustersFor(objects, links), 1.6, first);
  for (const [id, p] of first.at) expect(next.at.get(id)).toEqual(p);
  const a = next.at.get(inner.id)!, b = next.at.get("p")!;
  expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeLessThan(450);
});
