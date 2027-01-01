import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { addMapPlaces, GONE_MS, readMapPlaces, seenOnMap } from "./map-places";

const file = () => join(mkdtempSync(join(tmpdir(), "ct-places-")), "claude-app-map-places.json");

test("the first place sent for an object is kept; a later one changes nothing", () => {
  const f = file();
  expect(readMapPlaces(f)).toEqual({ v: 0, places: {} });
  expect(addMapPlaces(f, { a: [1, 2], "p/b": [3, 4] })).toEqual({ v: 1, places: { a: [1, 2], "p/b": [3, 4] } });
  expect(addMapPlaces(f, { a: [9, 9] })).toEqual({ v: 1, places: { a: [1, 2], "p/b": [3, 4] } });
  expect(addMapPlaces(f, { c: [5, 6], a: [7, 7] }).places).toEqual({ a: [1, 2], "p/b": [3, 4], c: [5, 6] });
  expect(JSON.parse(readFileSync(f, "utf8")).places.a).toEqual([1, 2]);
});

test("what is not a place is not kept; a broken file is not written over", () => {
  const f = file();
  expect(addMapPlaces(f, { a: [1], b: ["1", 2], c: [1, Infinity], ["x".repeat(400)]: [1, 2] }).places).toEqual({});
  expect(addMapPlaces(f, null).v).toBe(0);
  const bad = file();
  writeFileSync(bad, "{");
  expect(() => addMapPlaces(bad, { a: [1, 2] })).toThrow();
  expect(readFileSync(bad, "utf8")).toBe("{");
});

test("a place is let go once its object has been gone for 30 days", () => {
  const f = file();
  addMapPlaces(f, { here: [1, 1], gone: [2, 2] }, 0);
  seenOnMap(f, ["here"], GONE_MS);
  expect(Object.keys(readMapPlaces(f).places)).toEqual(["here", "gone"]);
  seenOnMap(f, ["here"], GONE_MS + 1);
  expect(Object.keys(readMapPlaces(f).places)).toEqual(["here"]);
});

test("the poll carries the places only to a page with another version", async () => {
  const { withPlaces } = await import("./app-server.ts");
  const f = file(), body = '{"objects":[]}';
  addMapPlaces(f, { a: [1, 2] });
  expect(withPlaces(f, body, 1)).toBe(body);
  expect(JSON.parse(withPlaces(f, body, -1))).toEqual({ objects: [], shared: { v: 1, places: { a: [1, 2] } } });
});
