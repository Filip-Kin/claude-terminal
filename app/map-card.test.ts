import { expect, test } from "bun:test";
import { CARD_FACE, CARD_SLOT, cardLinks, cardShow, clockText, etaText, keepOff, progressText, sparkline, type Card, type Obstacle } from "./map-card";
import { clustersFor, layoutGraph } from "./chatmap-layout";
import { tapAction } from "./map-tap";
import type { MapLink, MapObject } from "./map-model";

const info: Card = { id: "v", chat: "c1", chatTitle: "Export", project: "a", kind: "progress", title: "Video export", value: 43, max: 100, unit: "%", importance: 3, at: 0, until: 1 };
const card: MapObject = { id: "card:v", kind: "card", group: "project:a", label: info.title, weight: 0.5, card: info };
const base: MapObject[] = [
  { id: "project:a", kind: "project", label: "a", weight: 1 }, { id: "project:b", kind: "project", label: "b", weight: 1 },
  ...[1, 2, 3, 4].map((i): MapObject => ({ id: `chat:${i}`, kind: "chat", label: `c${i}`, weight: 0.5, group: "project:a" })),
  { id: "chat:5", kind: "chat", label: "c5", weight: 0.5, group: "project:b" },
];
const link: MapLink = { from: "chat:2", to: "card:v", kind: "made" };
const lay = (objects: MapObject[], links: MapLink[], prev?: ReturnType<typeof layoutGraph>) => layoutGraph(clustersFor(objects, links), 1.2, prev);

test("a card that appears, updates or leaves moves nothing else", () => {
  for (const first of [lay(base, []), undefined]) {
    const without = first ?? lay(base, []);
    const withIt = lay([...base, card], [link], first);
    const updated = lay([...base, { ...card, card: { ...info, value: 90 } }], [link], withIt);
    const gone = lay(base, [], withIt);
    for (const other of [withIt, updated, gone]) {
      for (const o of base.filter((x) => x.group)) expect(other.at.get(o.id)).toEqual(without.at.get(o.id)!);
      for (const h of ["project:a", "project:b"]) expect(other.hubs.get(h)).toEqual(without.hubs.get(h)!);
    }
    expect(updated.at.get("card:v")).toEqual(withIt.at.get("card:v")!);
    // it comes back where it was
    expect(lay([...base, card], [link], gone).at.get("card:v")).toEqual(withIt.at.get("card:v")!);
  }
});
test("a card's own place lies on no other object", () => {
  const out = lay([...base, card], [link]), c = out.at.get("card:v")!;
  for (const o of base.filter((x) => x.group === "project:a")) {
    const p = out.at.get(o.id)!; // chat windows are 220 by 160
    expect(c.x + CARD_SLOT.w <= p.x || p.x + 220 <= c.x || c.y + CARD_SLOT.h <= p.y || p.y + 160 <= c.y).toBe(true);
  }
});

test("importance 3 keeps a readable size at any zoom and never exceeds its full size", () => {
  for (const narrow of [false, true]) for (const ke of [0.01, 0.1, 0.5, 1, 3]) {
    const s = cardShow(3, ke, 0, narrow);
    expect(s.card).toBe(1);
    expect(s.scale).toBeGreaterThanOrEqual(narrow ? 0.68 : 0.8);
    expect(s.scale * CARD_FACE.w).toBeLessThanOrEqual(170);
  }
});
test("importance 2 is a mark until it can be read, importance 1 shows only in an open circle", () => {
  expect(cardShow(2, 0.2, 1, false)).toMatchObject({ card: 0, mark: 1 });
  expect(cardShow(2, 1, 1, false)).toMatchObject({ card: 1, mark: 0 });
  expect(cardShow(2, 1, 0, false)).toMatchObject({ card: 0, mark: 1 });
  expect(cardShow(1, 1, 0, false)).toMatchObject({ card: 0, mark: 0 });
  expect(cardShow(1, 1, 1, false)).toMatchObject({ card: 1, mark: 0 });
});
test("every size and share blends with the zoom, with no step", () => {
  for (const imp of [1, 2, 3] as const) for (let ke = 0.05; ke < 2; ke += 0.005) {
    const a = cardShow(imp, ke, 1, false), b = cardShow(imp, ke + 0.005, 1, false);
    for (const k of ["scale", "card", "mark", "home"] as const) expect(Math.abs(a[k] - b[k])).toBeLessThan(0.08);
  }
});

const box = (x0: number, y0: number): Obstacle => ({ x0, y0, x1: x0 + 100, y1: y0 + 60 });
const meets = (a: Obstacle, b: Obstacle) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
test("a card moves off a name, stays put where it is free, and keeps its last spot while that is near", () => {
  expect(keepOff(box(0, 0), [box(300, 300)])).toEqual({ dx: 0, dy: 0 });
  const names = [box(40, 20), box(-60, -50), box(0, 70)];
  const by = keepOff(box(0, 0), names);
  const at = { x0: by.dx, y0: by.dy, x1: 100 + by.dx, y1: 60 + by.dy };
  expect(names.some((n) => meets(at, n))).toBe(false);
  expect(keepOff(box(0, 0), names, by)).toEqual(by);
});

test("card text: 24-hour ETA, counts, sparkline", () => {
  const now = new Date(2027, 0, 1, 16, 43).getTime();
  expect(etaText(now + 12 * 60_000, now)).toEqual({ at: "16:55", left: "in 12 min" });
  expect(clockText(new Date(2027, 0, 1, 0, 5).getTime())).toBe("00:05");
  expect(etaText(now - 1, now).left).toBe("due");
  expect(progressText({ value: 4, max: 9, unit: "steps" })).toBe("4 / 9 steps");
  expect(progressText({ value: 43, max: 100, unit: "%" })).toBe("43%");
  expect(sparkline([{ t: 0, v: 0 }, { t: 10, v: 10 }], 100, 30)).toBe("0.0,29.0 100.0,1.0");
  expect(sparkline([{ t: 0, v: 1 }], 100, 30)).toBe("");
});
test("a tap on a card is one on its chat", () => {
  expect(tapAction(card)).toEqual({ do: "panel", chat: "c1", name: "Export" });
});
test("a card's line runs from its chat", () => {
  expect(cardLinks([{ from: "card:v", to: "chat:2", kind: "made" }, link])).toEqual([link, link]);
});
