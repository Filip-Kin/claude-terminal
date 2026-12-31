import { test, expect } from "bun:test";
import { MapHistory, KEEP_MS, MAX_BYTES, SHOT_MS } from "./map-history";
import type { MapData, MapObject } from "./app/map-model";

const obj = (id: string, extra: Partial<MapObject> = {}): MapObject => ({ id, kind: "chat", label: id, weight: 0.5, ...extra });
const map = (now: number, objects: MapObject[], events: MapData["events"] = []): MapData => ({ now, objects, events, links: [{ from: "a", to: "b", kind: "parent" }] });

test("a moment back: the objects there were then, their status, the events round it", () => {
  const h = new MapHistory();
  h.record(map(1000, [obj("a", { status: "busy" })]));
  h.record(map(1000 + SHOT_MS, [obj("a", { status: "idle" }), obj("b")], [{ ts: 30_000, from: "a", to: "b", kind: "message" }]));
  expect(h.range()).toEqual({ from: 1000, to: 1000 + SHOT_MS });
  const then = h.at(2000)!;
  expect(then.objects).toEqual([{ id: "a", kind: "chat", label: "a", status: "busy", weight: 0.5 }]);
  expect([then.links, then.events]).toEqual([[], []]);
  expect(h.at(1000 + SHOT_MS)!.events.length).toBe(1);
  expect(h.at(1000 + SHOT_MS)!.links.length).toBe(1);
});

test("one shot per SHOT_MS, nothing older than KEEP_MS", () => {
  const h = new MapHistory();
  h.record(map(0, [obj("a")]));
  h.record(map(10, [obj("b")]));
  expect(h.at(10)!.objects.map((o) => o.id)).toEqual(["a"]);
  h.record(map(KEEP_MS + 1, [obj("a")]));
  expect(h.range()).toEqual({ from: KEEP_MS + 1, to: KEEP_MS + 1 });
});

test("6 h of a busy map stays under the cap", () => {
  const h = new MapHistory(), objects = Array.from({ length: 600 }, (_, i) => obj(`00000000-0000-4000-8000-${i}`, { label: "A chat title of normal length " + i, group: "project:x" }));
  for (let t = 0; t <= KEEP_MS; t += SHOT_MS) h.record(map(t, objects));
  expect(h.bytes()).toBeLessThan(MAX_BYTES);
  expect(h.range()!.from).toBe(0);
});
