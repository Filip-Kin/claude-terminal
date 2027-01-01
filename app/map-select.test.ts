import { test, expect } from "bun:test";
import { sideOf, tapEmpty, tapObject } from "./map-select";

test("a first tap selects, a tap on the selected acts, another selects that", () => {
  const a = tapObject(null, "a");
  expect(a).toEqual({ selected: "a", act: false });
  expect(tapObject(a.selected, "a")).toEqual({ selected: "a", act: true }); // also the second of a double tap
  expect(tapObject(a.selected, "b")).toEqual({ selected: "b", act: false });
});

test("a tap on nothing only lets go; the next one is the empty space's", () => {
  expect(tapEmpty("a")).toEqual({ selected: null, act: false });
  expect(tapEmpty(null)).toEqual({ selected: null, act: true });
});

test("a project's side of a wire is everything in it", () => {
  const objects = [{ id: "p" }, { id: "1", group: "p" }, { id: "2", group: "q" }];
  expect([...sideOf("p", objects)]).toEqual(["p", "1"]);
  expect([...sideOf("2", objects)]).toEqual(["2"]);
  expect(sideOf(null, objects).size).toBe(0);
});
