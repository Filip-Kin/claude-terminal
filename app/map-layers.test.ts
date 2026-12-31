import { test, expect } from "bun:test";
import { withoutLayers } from "./map-layers";

test("a hidden layer takes its objects, their wires and events; project hubs stay", () => {
  const o = (id: string, kind: string) => ({ id, kind, label: id, weight: 0 });
  const data = { now: 0, objects: [o("p", "project"), o("c", "chat"), o("b", "branch"), o("m", "machine")], links: [{ from: "p", to: "c", kind: "member" }, { from: "c", to: "b", kind: "on" }], events: [{ ts: 0, from: "c", to: "b", kind: "write" }] };
  expect(withoutLayers(data, new Set(["files", "machines"])).objects.map((x) => x.id)).toEqual(["p", "c"]);
  expect(withoutLayers(data, new Set(["files"])).events).toEqual([]);
  expect(withoutLayers(data, new Set(["agents"])).links).toEqual([]);
});
