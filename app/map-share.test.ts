import { test, expect } from "bun:test";
import { shared } from "./map-share";
import { BODY, FRAME, LABEL, createBuilt, levelOf } from "./map-built";
import type { MapData } from "./map-model";

const data = (label: string, now: number): MapData => ({ objects: [{ id: "a", kind: "chat", label: "A", weight: 0.5 }, { id: "b", kind: "chat", label, weight: 0.5 }], links: [{ from: "a", to: "b", kind: "parent" }], events: [], now });

test("an answer that changes nothing but the clock is the one before it", () => {
  const one = data("B", 1);
  expect(shared(one, data("B", 2))).toBe(one);
});

test("one changed object: the others keep their identity, the untouched lists too", () => {
  const one = data("B", 1), two = shared(one, data("B2", 2));
  expect(two.objects[0]).toBe(one.objects[0]);
  expect(two.objects[1]).not.toBe(one.objects[1]);
  expect(two.links).toBe(one.links);
  expect(two.events).toBe(one.events);
});

test("a part stays once built while the wider need holds, and only a change is told", () => {
  expect(levelOf(0, { build: BODY, keep: BODY | LABEL })).toBe(BODY);
  expect(levelOf(BODY | LABEL | FRAME, { build: BODY, keep: BODY | LABEL })).toBe(BODY | LABEL);
  const built = createBuilt();
  let told = 0;
  built.watch("a", () => told++);
  built.set("a", BODY); built.set("a", BODY); built.set("a", 0);
  expect(told).toBe(2);
});
