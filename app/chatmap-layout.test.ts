import { test, expect } from "bun:test";
import {
  awake, neighbours, keepIn, readPlaces, savePlaces, slotOf, between, boundsOf, carryKeys, causeOf, clustersFor, fitRect, layoutGraph, lookAt, mostUrgent, newEvents, settleCluster, settleHubs, statusOf, topLinks, wires, zoomAt,
  HUB_GAP, K_MAX, PAD, type Body, type GraphLayout, type Rect, type Spring,
} from "./chatmap-layout";
import { CARD_H, CARD_W, HUB_H, HUB_W, LEAF_H as CHIP_H, LEAF_W as CHIP_W, AGENT_H as MID_H, tintOf, TINTS } from "./map-kinds";
import { weightOf, WEIGHTS, type MapObject } from "./map-model";

test("a window's lines keep their keys, so only a new one slides in", () => {
  const one = carryKeys([], ["a", "b", "c"]);
  expect(one.map((l) => l.key)).toEqual([1, 2, 3]);
  expect(carryKeys(one, ["b", "c growing", "d"]).map((l) => l.key)).toEqual([2, 3, 4]);
  expect(carryKeys(one, ["a", "b", "c more"]).map((l) => l.key)).toEqual([1, 2, 3]);
  expect(carryKeys(carryKeys([], ["x"]), ["x y"]).map((l) => l.key)).toEqual([1]);
});

test("zoom keeps the point under the pointer; a fit centres the rectangle within its zoom limits", () => {
  const v = zoomAt({ x: 10, y: 20, k: 1 }, 100, 50, 2);
  expect([v.x + 100 / v.k, v.y + 50 / v.k]).toEqual([110, 70]);
  expect(zoomAt({ x: 0, y: 0, k: 1 }, 0, 0, 100).k).toBe(K_MAX);
  const size = { w: 1000, h: 800 }, r = { x: -100, y: -100, w: 4000, h: 2000 }, f = fitRect(r, size);
  expect(f.k).toBeCloseTo((1000 - 2 * PAD.side) / 4000);
  expect(f.x + size.w / 2 / f.k).toBeCloseTo(1900);
  expect(fitRect(r, size, 0.5, 0.7).k).toBe(0.5);
  expect(between(f, { x: 0, y: 0, k: 1 }, 1, size)).toEqual({ x: 0, y: 0, k: 1 });
  expect(between(f, f, 0.5, size).x).toBeCloseTo(f.x);
});


const box = (key: string, w: number, h: number): Body => ({ key, w, h });
const cards = [box("super", CARD_W, CARD_H), ...Array.from({ length: 14 }, (_, i) => box("w" + i, CARD_W, CARD_H))];
const springs: Spring[] = [["hub", "super"], ...cards.slice(1).map((c, i): Spring => [i < 12 ? "super" : "hub", c.key])];
const chips = Array.from({ length: 180 }, (_, i) => box("n" + i, CHIP_W, CHIP_H));
const overlapping = (rects: Rect[]) => rects.flatMap((a, i) => rects.slice(i + 1).filter((b) => a.x < b.x + b.w - 0.5 && b.x < a.x + a.w - 0.5 && a.y < b.y + b.h - 0.5 && b.y < a.y + a.h - 0.5).map((b) => [a, b]));
const rectsOf = (bodies: Body[], at: Map<string, { x: number; y: number }>) => bodies.map((b) => ({ x: at.get(b.key)!.x - b.w / 2, y: at.get(b.key)!.y - b.h / 2, w: b.w, h: b.h }));

test("a settled project: no boxes overlap, the hub's included, and it is the same every time", () => {
  for (const bodies of [cards, chips, [...cards, ...chips], [box("a", CARD_W, MID_H)], []]) {
    const s = settleCluster("hub", bodies, springs);
    expect(s.at.size).toBe(bodies.length);
    expect(overlapping([{ x: -HUB_W / 2, y: -HUB_H / 2, w: HUB_W, h: HUB_H }, ...rectsOf(bodies, s.at)])).toEqual([]);
    for (const r of rectsOf(bodies, s.at)) expect(Math.hypot(Math.abs(r.x + r.w / 2) + r.w / 2, Math.abs(r.y + r.h / 2) + r.h / 2)).toBeLessThanOrEqual(s.r + 0.5);
    expect([...settleCluster("hub", bodies, springs).at]).toEqual([...s.at]);
  }
}, 30_000);

test("more links pull nearer the middle; a change moves what was there little; a pinned box stays", () => {
  const many = Array.from({ length: 24 }, (_, i) => box("b" + i, CARD_W, MID_H)), ties: Spring[] = many.map((b) => ["hub", b.key]);
  const linked = settleCluster("hub", many, [...ties, ...Array.from({ length: 8 }, (_, i): Spring => ["b17", "b" + i])]);
  const far = (at: Map<string, { x: number; y: number }>, key: string) => Math.hypot(at.get(key)!.x, at.get(key)!.y);
  expect(far(linked.at, "b17")).toBeLessThan(far(settleCluster("hub", many, ties).at, "b17"));
  const first = settleCluster("hub", cards, springs), more = settleCluster("hub", [...cards, box("new", CARD_W, CARD_H)], [...springs, ["super", "new"]], first.at);
  const moved = cards.map((b) => Math.hypot(more.at.get(b.key)!.x - first.at.get(b.key)!.x, more.at.get(b.key)!.y - first.at.get(b.key)!.y)).sort((a, b) => a - b);
  expect(moved[Math.floor(moved.length / 2)]).toBeLessThan(CARD_W);
  const pinned = settleCluster("hub", cards.map((b) => (b.key === "w3" ? { ...b, pin: { x: 900, y: -700 } } : b)), springs);
  expect(pinned.at.get("w3")).toEqual({ x: 900, y: -700 });
});

const hubs = Array.from({ length: 30 }, (_, i) => {
  const r = 250 + (i % 5) * 150 + (i === 7 ? 1400 : 0);
  return { id: "c" + i, r, members: Array.from({ length: 6 }, (_, k) => ({ x: Math.cos(k) * r * 0.95, y: Math.sin(k) * r * 0.95 })) };
});

test("projects do not overlap, members are nearest their own hub, and places hold", () => {
  for (const aspect of [1.6, 0.46]) {
    const at = settleHubs(hubs, aspect);
    for (const [i, a] of hubs.entries()) for (const b of hubs.slice(i + 1)) {
      const p = at.get(a.id)!, q = at.get(b.id)!;
      expect(Math.hypot(p.x - q.x, p.y - q.y)).toBeGreaterThanOrEqual(a.r + b.r + HUB_GAP - 1e-6);
    }
    for (const a of hubs) for (const m of a.members) {
      const p = { x: at.get(a.id)!.x + m.x, y: at.get(a.id)!.y + m.y };
      for (const b of hubs) if (b !== a) expect(Math.hypot(m.x, m.y)).toBeLessThan(Math.hypot(p.x - at.get(b.id)!.x, p.y - at.get(b.id)!.y));
    }
    expect(at.get("c7")).toEqual({ x: 0, y: 0 }); // the largest in the middle
    expect([...settleHubs([...hubs].reverse(), aspect)].sort()).toEqual([...at].sort());
    expect([...settleHubs(hubs, aspect, at)].sort()).toEqual([...at].sort()); // already there: nothing moves
  }
});

const obj = (id: string, kind: string, over: Partial<MapObject> = {}): MapObject => ({ id, kind, label: id, weight: 0.1, ...(kind === "project" ? {} : { group: "project:a" }), ...over });
const objects = [obj("project:a", "project"), obj("1", "chat"), obj("2", "chat"), obj("3", "chat"), obj("4", "past-chat", { dim: true }), obj("5", "past-chat", { dim: true, status: "ready" }), obj("m", "note", { dim: true }), obj("z", "gizmo")];
const parent = (from: string, to: string) => ({ from, to, kind: "parent" });
const links = [...objects.slice(1).map((o) => ({ from: "project:a", to: o.id, kind: "member" })), parent("1", "2"), parent("2", "3")];

test("the one layout holds everything at its open size; a window only while awake", () => {
  expect(clustersFor(objects, links)[0].bodies.map((b) => b.key)).toEqual(["1", "2", "3", "4", "5", "m", "z"]);
  expect(topLinks(links).get("3")).toEqual(parent("2", "3"));
  expect(topLinks(links).get("1")?.kind).toBe("member");
  expect(lookAt(obj("x", "note"))?.shape).toBe("node");
  expect(lookAt(obj("x", "chat"))?.shape).toBe("window");
});

test("a project that did not change keeps its settling", () => {
  const settled = new Map(), first = layoutGraph(clustersFor(objects, links), 1.6, undefined, settled), kept = settled.get("project:a");
  layoutGraph(clustersFor(objects, links), 1.6, first, settled);
  expect(settled.get("project:a")).toBe(kept);
  layoutGraph(clustersFor(objects.slice(0, -1), links), 1.6, first, settled);
  expect(settled.get("project:a")).not.toBe(kept);
});

test("weight never moves anything", () => {
  const heavy = objects.map((o, i) => ({ ...o, weight: (i % 3) / 2 }));
  expect(layoutGraph(clustersFor(heavy, links), 1.6)).toEqual(layoutGraph(clustersFor(objects, links), 1.6));
});

test("weight: waiting over ready over busy over what a person writes to over idle", () => {
  const w = [weightOf({ status: "waiting" }), weightOf({ status: "ready" }), weightOf({ status: "busy", direct: true }), weightOf({ status: "idle", direct: true }), weightOf({ status: "idle" })];
  expect([...w].sort((a, b) => b - a)).toEqual(w);
  expect(w[4]).toBe(WEIGHTS.floor);
  expect(weightOf({ status: "off", direct: true, idleMs: 30 * 24 * 3_600_000 })).toBeCloseTo(WEIGHTS.floor);
  expect(weightOf({ events: 100 })).toBeCloseTo(WEIGHTS.floor + WEIGHTS.eventMax);
  expect(weightOf({ members: 10 })).toBeGreaterThan(weightOf({ members: 2 }));
  expect(weightOf({ status: "busy", direct: true, events: 100, members: 100 })).toBe(1);
});

test("the same things give the same places in any order, and what has a place keeps it", () => {
  const first = layoutGraph(clustersFor(objects, links), 1.6);
  expect(layoutGraph(clustersFor([...objects].reverse(), [...links].reverse()), 1.6)).toEqual(first);
  const read = readPlaces(savePlaces(first))!;
  expect(layoutGraph(clustersFor(objects, links), 1.6, read)).toEqual(first);
  const more = layoutGraph(clustersFor([...objects, obj("9", "chat")], links), 1.6, read);
  for (const [id, p] of first.at) expect(more.at.get(id)).toEqual(p);
  expect(more.hubs.get("project:a")!.x).toBe(first.hubs.get("project:a")!.x);
  // gone and back: its old place is kept for it
  const without = layoutGraph(clustersFor(objects.filter((o) => o.id !== "3"), links), 1.6, read);
  expect(layoutGraph(clustersFor(objects, links), 1.6, readPlaces(savePlaces(without, read))).at.get("3")).toEqual(first.at.get("3"));
  expect([readPlaces(null), readPlaces("{")]).toEqual([undefined, undefined]);
  expect(slotOf(obj("x", "chat"))?.shape).toBe("window");
});

test("the view cannot leave the scene behind", () => {
  const scene = { x: 0, y: 0, w: 1000, h: 1000 }, size = { w: 400, h: 400 };
  expect(keepIn({ x: 5000, y: -5000, k: 1 }, scene, size)).toEqual({ x: 900, y: -300, k: 1 });
  expect(keepIn({ x: 100, y: 100, k: 1 }, scene, size)).toEqual({ x: 100, y: 100, k: 1 });
  expect(zoomAt({ x: 0, y: 0, k: 0.2 }, 0, 0, 0.01, 0.1).k).toBe(0.1);
});

test("a result is ready on an object a person writes to, finished and unread; waiting wins", () => {
  const o = { status: "idle" as const, direct: true, at: 5, open: { chat: "a" } }, unread = (_: string, at: number) => at > 3;
  expect(statusOf(o, unread)).toBe("ready");
  expect(statusOf({ ...o, status: "off" }, unread)).toBe("ready");
  expect(statusOf({ ...o, status: "busy" }, unread)).toBe("busy");
  expect(statusOf({ ...o, status: "waiting" }, unread)).toBe("waiting");
  expect(statusOf({ ...o, direct: false }, unread)).toBe("idle"); // a worker nobody wrote to
  expect(statusOf({ ...o, at: 2 }, unread)).toBe("idle");
  expect(mostUrgent(["busy", "ready"])).toBe("ready");
  expect(mostUrgent(["ready", "waiting"])).toBe("waiting");
  expect(mostUrgent([])).toBe("off");
  const c = (status: "ready" | "waiting" | "busy", at: number) => ({ status, at });
  expect(causeOf([c("ready", 1), c("ready", 9), c("busy", 20)])).toEqual(c("ready", 9));
  expect(causeOf([c("ready", 9), c("waiting", 1)])).toEqual(c("waiting", 1));
  expect(causeOf([c("busy", 1)])).toBeNull();
});

const event = (ts: number, from = "a", to = "b") => ({ ts, from, to, kind: "message" });

test("one wire per pair: newest direction and count", () => {
  expect(wires([event(1000), event(500_000, "b", "a"), event(400_000)])).toEqual([{ key: "a b", a: "a", b: "b", back: true, ts: 500_000, count: 3 }]);
});

test("only what arrives while the map is open pulses, once", () => {
  const first = newEvents([event(10), event(20)], null, 100);
  expect(first).toEqual({ fresh: [], seen: 100 });
  expect(newEvents([event(10), event(20)], first.seen, 104).fresh).toEqual([]);
  const next = newEvents([event(20), event(102)], first.seen, 108);
  expect(next).toEqual({ fresh: [event(102)], seen: 102 });
  expect(newEvents([event(20), event(102)], next.seen, 112).fresh).toEqual([]);
});

test("a project keeps its colour", () => {
  expect(tintOf("project:coc-bot")).toBe(tintOf("project:coc-bot"));
  for (const id of ["a", "project:home", ""]) expect(tintOf(id)).toBeLessThan(TINTS);
});

test("a window only for what matters now, kept a while so a worker between turns does not jump", () => {
  const last = new Map<string, number>(), o = { id: "a", status: "busy" as const, direct: false };
  expect(awake(o, last, 0)).toBe(true);
  expect(awake({ ...o, status: "idle" }, last, 9 * 60_000)).toBe(true);
  expect(awake({ ...o, status: "idle" }, last, 11 * 60_000)).toBe(false);
  expect(awake({ id: "b", status: "idle", direct: true }, last, 0)).toBe(true);
  expect(awake({ id: "b", status: "off", direct: true }, last, 0)).toBe(false);
  expect(lookAt({ kind: "chat", awake: false })?.shape).toBe("node");
  expect(lookAt({ kind: "chat", awake: true })?.shape).toBe("window");
});

test("windows keep about 40 px between them", () => {
  const bodies = Array.from({ length: 8 }, (_, i) => ({ key: "w" + i, w: CARD_W, h: CARD_H, gap: 40 }));
  const s = settleCluster("hub", bodies, bodies.map((b): Spring => ["hub", b.key]));
  for (const [i, a] of bodies.entries()) for (const b of bodies.slice(i + 1)) {
    const p = s.at.get(a.key)!, q = s.at.get(b.key)!;
    expect(Math.abs(p.x - q.x) >= CARD_W + 39 || Math.abs(p.y - q.y) >= CARD_H + 39).toBe(true);
  }
});

test("pointing at an object lights what one wire reaches", () => {
  expect([...neighbours("a", [{ from: "a", to: "b" }, { from: "c", to: "a" }, { from: "b", to: "d" }])].sort()).toEqual(["a", "b", "c"]);
});
