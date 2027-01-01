import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { clustersFor, layoutGraph, LAYOUT_ASPECT, type GraphLayout } from "./chatmap-layout";
import { unsent, withShared, type Shared } from "./map-shared";
import { addMapPlaces } from "../map-places";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import type { MapObject } from "./map-model";

const obj = (id: string, kind: string, group?: string): MapObject => ({ id, kind, label: id, weight: 0.3, ...(group ? { group } : {}) });
const base = [obj("project:a", "project"), obj("project:b", "project"), obj("1", "chat", "project:a"), obj("2", "chat", "project:a"), obj("3", "chat", "project:b")];
const more = [...base, obj("project:c", "project"), obj("new", "chat", "project:a")];
const lay = (o: MapObject[], prev?: GraphLayout) => layoutGraph(clustersFor(o, []), LAYOUT_ASPECT, prev);
const at = (g: GraphLayout, o: MapObject) => { const p = o.group ? g.mem!.get(o.id)! : g.hubs.get(o.id)!; return [p.x, p.y]; };
const file = join(mkdtempSync(join(tmpdir(), "ct-shared-")), "p.json");
// a device: what it shows after it has taken the server's places, placed the rest and sent them
function device(objects: MapObject[], seen: Shared, mine?: GraphLayout): { shown: GraphLayout; server: Shared } {
  const first = lay(objects, withShared(mine, seen, objects));
  const server = addMapPlaces(file, unsent(first, seen, objects));
  return { shown: lay(objects, withShared(first, server, objects)), server };
}

test("the layout asks nothing of the screen", () => {
  const map = readFileSync(join(import.meta.dir, "chatmap.tsx"), "utf8");
  expect(map).toContain("layoutGraph(clustersFor(all, allLinks, pins), LAYOUT_ASPECT,");
  expect(map).not.toContain("}, [shape, tall,");
});

test("every device shows the server's places, and two placing the same new object end on the first", () => {
  const empty: Shared = { v: 0, places: {} };
  const desk = device(base, empty), phone = device(base, desk.server);
  for (const o of base) expect(at(phone.shown, o)).toEqual(at(desk.shown, o));
  // both see the new ones before either has heard of the other's places; their own pasts differ
  const a = device(more, phone.server, desk.shown), b = device(more, phone.server, lay([...base].reverse().slice(0, 3)));
  const settled = lay(more, withShared(a.shown, b.server, more));
  for (const o of more) { expect(at(settled, o)).toEqual(at(a.shown, o)); expect(at(b.shown, o)).toEqual(at(a.shown, o)); }
  // and what is stored has not moved for the newcomers
  for (const o of base) expect(at(a.shown, o)).toEqual(at(desk.shown, o));
});

test("a set this device already had is sent as it is: first writer wins", () => {
  const local = lay(base), sent = unsent(local, { v: 0, places: {} }, base);
  expect(Object.keys(sent).sort()).toEqual(["project:a", "project:a/1", "project:a/2", "project:b", "project:b/3"]);
  expect(sent["project:a"]).toEqual(at(local, base[0]) as [number, number]);
});
