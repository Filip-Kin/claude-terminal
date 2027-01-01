import { expect, test } from "bun:test";
import { BESIDE_GAP, besideDisc, CARD_FACE, CARD_SLOT, CARD_SMALL, cardShow, clockText, etaText, keepOff, lastValue, progressText, spanText, sparkline, type Card, type Obstacle } from "./map-card";
import { clustersFor, layoutGraph } from "./chatmap-layout";
import { tapAction } from "./map-tap";
import { arrange, type PaintHub, type PaintItem } from "./map-paint";
import { cardSides, freeSide } from "./map-shared";
import type { MapLink, MapObject } from "./map-model";

const info: Card = { id: "v", chat: "c1", chatTitle: "Export", project: "a", kind: "progress", title: "Video export", value: 43, max: 100, unit: "%", importance: 3, at: 0, until: 1 };
const card: MapObject = { id: "card:v", kind: "card", group: "project:a", label: info.title, weight: 0.5, card: info };
const base: MapObject[] = [
  { id: "project:a", kind: "project", label: "a", weight: 1 }, { id: "project:b", kind: "project", label: "b", weight: 1 },
  ...[1, 2, 3, 4].map((i): MapObject => ({ id: `chat:${i}`, kind: "chat", label: `c${i}`, weight: 0.5, group: "project:a" })),
  { id: "chat:5", kind: "chat", label: "c5", weight: 0.5, group: "project:b" },
];
const link: MapLink = { from: "chat:2", to: "card:v", kind: "card" };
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
});
test("a series is drawn against time, with its span and last value", () => {
  expect(sparkline({ t0: 0, t: [0, 1, 10], v: [0, 10, 0] }, 100, 30)).toBe("0.0,29.0 10.0,1.0 100.0,29.0");
  expect(sparkline({ t0: 0, dt: 5, v: [0, 10, 0] }, 100, 30)).toBe("0.0,29.0 50.0,1.0 100.0,29.0");
  expect(sparkline({ t0: 0, t: [], v: [1] }, 100, 30)).toBe("");
  expect(sparkline(undefined, 100, 30)).toBe("");
  expect(spanText({ t0: 0, t: [0, 6 * 86_400], v: [1, 2] })).toBe("6 d");
  expect(spanText({ t0: 0, dt: 3600, v: [1, 2, 3] })).toBe("2 h");
  expect(spanText(undefined)).toBe("");
  expect(lastValue({ value: 7, p: { t0: 0, v: [1, 2] } })).toBe(7);
  expect(lastValue({ p: { t0: 0, v: [1, 2] } })).toBe(2);
});
test("a tap on a card is one on its chat", () => {
  expect(tapAction(card)).toEqual({ do: "panel", chat: "c1", name: "Export" });
});
test("an open circle is drawn round its card; spread, pushes and every other place stay", () => {
  const hub: PaintHub = { id: "project:a", chars: 1, x: 0, y: 0, r: 300, top: 0, count: 1, weight: 1, ring: false, status: "off", lively: false, dials: false };
  const item = (id: string, x: number, more: Partial<PaintItem> = {}): PaintItem => ({ id, hub: hub.id, from: null, role: "member", x, y: 0, chars: 1, w: 186, h: 118, window: false, morph: false, disc: 44, ring: false, grow: 1, weight: 0.5, dim: false, status: "off", ...more });
  const run = (items: PaintItem[]) => arrange({ hubs: [hub, { ...hub, id: "project:b", x: 2000 }], items, size: { w: 1440, h: 900 }, narrow: false }, 1);
  const without = run([item("chat:1", 100)]), withIt = run([item("chat:1", 100), item("card:v", 600, { card: 3 })]);
  expect(withIt.spread).toBe(without.spread);
  expect(withIt.items[0]).toEqual(without.items[0]);
  expect(withIt.drawn.get("chat:1")).toEqual(without.drawn.get("chat:1"));
  expect([withIt.hubs[0].x, withIt.hubs[0].y]).toEqual([without.hubs[0].x, without.hubs[0].y]);
  expect(withIt.hubs[0].R).toBeGreaterThan(600);
  expect(without.hubs[0].R).toBeLessThan(600);
});

test("beside its disc: touching, off every name and disc, short and then smaller only where nothing else will do", () => {
  const base = { x: 0, y: 0, r: 30, reach: 30, side: 1 as const, scale: 0.8, boxes: [] as Obstacle[], discs: [] };
  const w = (b: ReturnType<typeof besideDisc>) => (b.small ? CARD_SMALL : CARD_FACE).w * b.scale, h = (b: ReturnType<typeof besideDisc>) => (b.small ? CARD_SMALL : CARD_FACE).h * b.scale;
  const open = besideDisc(base);
  expect([open.small, open.scale, Math.round(open.x - w(open) / 2 - 30), open.y]).toEqual([false, 0.8, BESIDE_GAP, 0]);
  expect(besideDisc({ ...base, side: -1 }).x).toBe(-open.x);
  const turned = besideDisc({ ...base, boxes: [{ x0: -60, y0: 25, x1: 200, y1: 60 }] }); // its own name below: the card goes up
  expect([turned.small, turned.scale]).toEqual([false, 0.8]);
  expect(turned.y + h(turned) / 2).toBeLessThanOrEqual(23);
  const tight = besideDisc({ ...base, boxes: [{ x0: -300, y0: -300, x1: 300, y1: -34 }, { x0: -300, y0: 34, x1: 300, y1: 300 }] });
  expect(tight.small).toBe(true);
  expect(Math.round(tight.x - w(tight) / 2)).toBe(30 + BESIDE_GAP);
});
test("the side is the roomier one, and once stored it stays", () => {
  const hubs = new Map([["project:a", { x: 0, y: 0 }], ["project:b", { x: 100, y: 0 }], ["project:c", { x: -500, y: 0 }]]);
  expect(freeSide(hubs, "project:a")).toBe(-1);
  const card = { id: "card:v", group: "project:a" };
  const first = cardSides(hubs, { v: 1, places: {} }, [card]);
  expect(first.unsent).toEqual({ "project:a/card:v|side": [-1, 0] });
  const kept = cardSides(hubs, { v: 2, places: { "project:a/card:v|side": [1, 0] } }, [card]);
  expect([kept.sides.get("card:v"), kept.unsent]).toEqual([1, {}]);
});
