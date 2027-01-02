// The map and the page round it rest while nothing they draw changes.
import { describe, expect, test } from "bun:test";
import { nextData, sameAnswer } from "./map-share";
import { kept } from "./same";
import { relaid, type GraphLayout } from "./chatmap-layout";
import { calling, sameHub } from "./chatmap";
import { createEase } from "./map-ease";
import { paint, type PaintHub, type PaintInput, type PaintLink } from "./map-paint";
import type { MapData, MapObject } from "./map-model";

const hub: MapObject = { id: "project:a", kind: "project", label: "a", weight: 0.5, detail: { rows: [{ label: "CPU", value: "3%" }] } } as MapObject;
const data = (now: number): MapData => ({ objects: [structuredClone(hub)], links: [], events: [], now });

describe("unchanged answer", () => {
  test("no new state object, whatever the clock says", () => {
    const held = data(1000);
    expect(nextData(held, data(500_000), false)).toBe(held);
    expect(nextData(held, null, false)).toBe(held);
  });
  test("the same text but for the clock is not read again", () => {
    const first = sameAnswer(null, '{"objects":[],"now":1}');
    expect(sameAnswer(first, '{"objects":[],"now":2}').same).toBe(true);
  });
  test("a changed object, or moved places, is a new one", () => {
    const held = data(1), said = data(2);
    said.objects[0].label = "b";
    expect(nextData(held, said, false)).not.toBe(held);
    const again = nextData(held, null, true);
    expect(again).not.toBe(held);
    expect(again.objects).toBe(held.objects);
  });
});

describe("a project's node", () => {
  const props = { object: hub, state: "idle" as const, noticed: false, found: false, picked: false, onZoom: () => {} };
  test("a new object with the same words is not drawn again", () => {
    expect(sameHub(props, { ...props, object: structuredClone(hub) })).toBe(true);
    expect(sameHub(props, { ...props, object: { ...hub, at: 5 } })).toBe(true);
  });
  test("what it draws is", () => {
    expect(sameHub(props, { ...props, object: { ...hub, detail: { rows: [{ label: "CPU", value: "4%" }] } } })).toBe(false);
    expect(sameHub(props, { ...props, object: { ...hub, label: "b" } })).toBe(false);
    expect(sameHub(props, { ...props, picked: true })).toBe(false);
  });
});

describe("what the page keeps", () => {
  test("the held value for an answer that says the same", () => {
    const held = { a: { busy: true, waiting: false } };
    expect(kept(held, structuredClone(held))).toBe(held);
    expect(kept(held, { a: { busy: false, waiting: false } })).not.toBe(held);
    const ids = new Set(["x"]);
    expect(kept(ids, new Set(["x"]))).toBe(ids);
    expect(kept(ids, new Set(["y"]))).not.toBe(ids);
    expect(kept(ids, new Set<string>())).not.toBe(ids);
  });
});

describe("a new layout", () => {
  const layout = (x: number, extra = false): GraphLayout => ({ hubs: new Map([["project:a", { x: 0, y: 0, r: 100 }]]), at: new Map([["c", { x, y: 0 }], ...(extra ? [["d", { x: 9, y: 9 }] as [string, { x: number; y: number }]] : [])]) });
  const objects = [{ id: "c", group: "project:a" }, { id: "d", group: "project:a" }];
  test("nothing that shows moved: no slide", () => {
    expect(relaid(layout(0), layout(0), 1, new Set(), objects)).toBe(false);
    expect(relaid(layout(0), layout(5), 0.1, new Set(), objects)).toBe(false); // half a pixel
    expect(relaid(layout(0), layout(0, true), 1, new Set(), objects)).toBe(false); // new in a closed circle
  });
  test("a move, or something new where members show", () => {
    expect(relaid(layout(0), layout(5), 1, new Set(), objects)).toBe(true);
    expect(relaid(layout(0), layout(0, true), 1, new Set(["project:a"]), objects)).toBe(true);
  });
});

describe("what the map calls", () => {
  test("the same functions, handed through to the newest", () => {
    let seen = "";
    let now = { onMenu: () => { seen = "first"; } } as Parameters<typeof calling>[0] extends () => infer C ? C : never;
    const calls = calling(() => now);
    const { onMenu } = calls;
    now = { onMenu: () => { seen = "second"; } } as typeof now;
    onMenu();
    expect(seen).toBe("second");
    expect(calls.onMenu).toBe(onMenu);
  });
});

// two wires between one pair (a message just sent, and traffic going on) once kept the map painting for ever
describe("the painter rests", () => {
  test("two links of different strength between the same two ends", () => {
    const hubs: PaintHub[] = [0, 1].map((n) => ({ id: "project:" + n, x: n * 2400, y: 0, r: 900, top: 0, chars: 6, count: 0, weight: 0.5, status: "idle", lively: false, ring: false, dials: false }));
    const wire = (alpha: number): PaintLink => ({ a: "project:0", b: "project:1", tint: "--accent", alpha, width: 1.1, tie: false, cross: true, focused: false });
    const ease = createEase(), size = { w: 1440, h: 900 };
    const input: PaintInput = { items: [], hubs, links: [wire(0.14), wire(0.32)], sparks: [], marked: new Set(), active: new Set(), size, narrow: false, now: 0, held: 60_000, at: 0, rest: false, ease };
    const moving = [1, 2, 3, 4, 5].map((i) => { paint({ ...input, at: i * 1000 }, { x: -1000, y: -3000, k: 0.15 }, new Map(), new Map()); return ease.turn(); });
    expect(moving.at(-1)).toBe(false);
  });
});
