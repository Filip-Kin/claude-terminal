import { test, expect } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Countdown, drawnLink } from "./chatmap";
import { inUse, withoutLayers } from "./map-layers";
import { kindOf } from "./map-kinds";
import { mostUrgent } from "./chatmap-layout";
import type { MapObject } from "./map-model";

const o = (id: string, kind: string, over: Partial<MapObject> = {}): MapObject => ({ id, kind, label: id, weight: 0, ...over });
const held = o("pixel", "device", { group: "machine:nas", status: "held", until: 60_000, waiting: 2 });
const data = { now: 0, events: [], objects: [o("machine:nas", "machine"), held, o("spare", "device", { group: "machine:nas", status: "free" }), o("c", "chat")],
  links: [{ from: "c", to: "pixel", kind: "holds" }] };

test("a held or queued device stays with the Machines layer off, with its machine", () => {
  expect(withoutLayers(data, new Set(["machines"])).objects.map((x) => x.id)).toEqual(["machine:nas", "pixel", "c"]);
  expect(withoutLayers(data, new Set(["machines"])).links).toHaveLength(1);
  expect([inUse(held), inUse(o("d", "device", { status: "free" })), inUse(o("d", "device", { status: "free", waiting: 1 }))]).toEqual([true, false, true]);
  expect(withoutLayers({ ...data, objects: [o("machine:nas", "machine"), o("d", "device", { status: "free" })] }, new Set(["machines"])).objects).toEqual([]);
});

test("a held device has its glyph, its countdown and its count; holding asks for nothing", () => {
  expect(kindOf("device").icon).toBe("pixel");
  expect(renderToStaticMarkup(React.createElement(Countdown, { id: "pixel", until: Date.now() * 2 }))).toContain("cm-count");
  expect(mostUrgent(["held", "busy"])).toBe("busy");
});

test("the queue's wires show only while the device is selected", () => {
  const waits = { from: "c", to: "pixel", kind: "waits" };
  expect(drawnLink(waits, null)).toBe(false);
  expect(drawnLink(waits, "pixel")).toBe(true);
  expect(drawnLink({ ...waits, kind: "holds" }, null)).toBe(true);
});
