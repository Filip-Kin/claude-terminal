import { test, expect } from "bun:test";
import { createEase } from "./map-ease";
import { BODY } from "./map-built";
import { paint, type Elements, type PaintHub, type PaintInput, type PaintItem, type PaintLink } from "./map-paint";
import { MOST, HUB_OPENS, openSet, presence } from "./map-open";
import { PAN_STEP, onlyPan, panned } from "./map-pan";
import { sameAnswer } from "./map-share";
import type { View } from "./chatmap-layout";

// six projects in two rows of three, five chats in each
const SIZE = { w: 1440, h: 900 };
const AT = Array.from({ length: 6 }, (_, n) => ({ id: "project:" + n, x: (n % 3) * 2400, y: Math.floor(n / 3) * 2400 }));
const hubs: PaintHub[] = AT.map((h) => ({ ...h, r: 900, top: h.y, chars: 6, count: 5, weight: 0.5, status: "idle", lively: false, ring: false, dials: false }));
const items: PaintItem[] = AT.flatMap((h) => Array.from({ length: 5 }, (_, i) => ({ id: `${h.id}/${i}`, hub: h.id, from: null, role: "member" as const, x: h.x + Math.cos(i * 1.26) * 550, y: h.y + Math.sin(i * 1.26) * 550,
  live: i === 0, chars: 6, w: 280, h: 190, window: true, morph: true, disc: 44, ring: false, grow: 1, weight: 0.3, dim: false, status: "idle" as const })));
const links: PaintLink[] = items.map((i) => ({ a: i.hub, b: i.id, tint: "--cm-p0", alpha: 0.3, width: 1, tie: true, cross: false, focused: false }));

const element = () => { const vars = new Map<string, string>(); return { style: { getPropertyValue: (n: string) => vars.get(n) ?? "", setProperty: (n: string, v: string) => { vars.set(n, v); } } as Record<string, unknown>, classList: { toggle() {} } } as unknown as HTMLElement; };
const elements = (): Elements => new Map([...hubs, ...items].map((o) => [o.id, { slot: element(), face: element(), label: element(), frame: element(), badge: element(), lines: [] }]));
const look = (x: number, y: number, k: number): View => ({ x: x - SIZE.w / 2 / k, y: y - SIZE.h / 2 / k, k });

// a map that is drawn: `at` runs the frame's clock on, so that what cross-fades has got there
function map() {
  const ease = createEase(), els = elements();
  let at = 0;
  return (v: View, lead: string | null = null) => {
    const input: PaintInput = { items, hubs, links, sparks: [], marked: new Set(), active: new Set(), size: SIZE, narrow: false, now: 0, held: 60_000, at: 0, rest: false, ease, lead, ...(lead ? { selected: new Set([lead]) } : {}) };
    paint({ ...input, at: (at += 1000) }, v, els, new Map());
    const out = paint({ ...input, at: (at += 1000) }, v, els, new Map());
    const built = [...out.need].filter(([, n]) => n.build).map(([id]) => id);
    // item 0 of each is live, and its dot is there also in a closed circle: open is where the others are built
    return { out, els, built, open: [...new Set(built.filter((id) => !id.endsWith("/0")).map((id) => id.split("/")[0]))].sort(), kept: [...out.need].filter(([, n]) => n.keep).map(([id]) => id) };
  };
}

test("zoomed in with six circles on the screen, members are built for two at most", () => {
  const draw = map(), seen = draw(look(2400, 1200, 0.3));
  expect(seen.open.length).toBe(MOST);
  expect(seen.kept.every((id) => id.endsWith("/0") || seen.open.includes(id.split("/")[0]))).toBe(true);
});

// the clash: a closed circle draws nothing inside, and live chats inside a circle have an outline round them
test("a closed circle draws its live chat's dot and outline, and nothing else of what is in it", () => {
  const draw = map(), seen = draw(look(2950, 1200, 0.3)); // every live dot is on the screen
  const shut = AT.map((h) => h.id).filter((id) => seen.out.need.get(id + "/1")!.build === 0);
  expect(shut.length).toBe(AT.length - MOST);
  for (const id of shut) {
    // item 0 is live: its dot, with no name and no window
    const live = seen.els.get(id + "/0")!;
    expect(live.slot.style.display).toBe("");
    expect(seen.out.need.get(id + "/0")!.build).toBe(BODY);
    expect(live.frame!.style.display).toBe("none");
    expect(live.label!.style.display).toBe("none");
    expect(seen.out.scene.covers.some((c) => c.id.startsWith(id + "/"))).toBe(false);
    // the others are not there at all
    for (let n = 1; n < 5; n++) {
      expect(seen.els.get(`${id}/${n}`)!.slot.style.display).toBe("none");
      expect(seen.out.need.get(`${id}/${n}`)!.build).toBe(0);
    }
    expect(seen.out.scene.halos.filter((h) => h.id.startsWith(id + "/")).map((h) => h.id)).toEqual([id + "/0"]);
    expect(seen.out.scene.wires.filter((w) => w.to.startsWith(id + "/")).map((w) => w.to)).toEqual([id + "/0"]);
    expect(seen.out.scene.regions!.find((r) => r.id === id)).toMatchObject({ mark: true, fill: 0 });
  }
});

test("a pan to another circle changes which are open, still two at most", () => {
  const draw = map(), first = draw(look(0, 0, 0.3)), then = draw(look(4800, 2400, 0.3));
  expect(first.open).toContain("project:0");
  expect(then.open).toContain("project:5");
  expect(then.open).not.toContain("project:0");
  for (const v of [first, then]) expect(v.open.length).toBeLessThanOrEqual(MOST);
});

test("an object further than half a screen off has no element", () => {
  const seen = map()(look(0, 0, 0.9));
  expect(seen.built.length).toBeGreaterThan(0);
  expect(seen.kept.filter((id) => !id.startsWith("project:0/") && !id.endsWith("/0"))).toEqual([]);
});

test("the selected object's circle is one of the two wherever the screen is", () => {
  const seen = map()(look(0, 0, 0.3), "project:5/2");
  expect(seen.built).toContain("project:5/2");
  expect(seen.open.length).toBeLessThanOrEqual(MOST);
  expect(seen.open).toContain("project:0");
});

test("from far out what is picked keeps its circle open, and is drawn", () => {
  const seen = map()(look(2400, 1200, 0.05), "project:4/2");
  expect(seen.els.get("project:4/2")!.slot.style.display).toBe("");
});

test("from far out nothing is open and a live chat keeps its dot", () => {
  const seen = map()(look(2400, 1200, 0.05));
  expect(seen.built.length).toBeGreaterThan(0);
  expect(seen.built.every((id) => id.endsWith("/0"))).toBe(true);
});

test("the circle in the middle comes first, then the one with most of the screen; an open one holds on", () => {
  const ring = (id: string, x: number, r: number) => ({ id, x, y: 0, r, k: 1 });
  const rings = [ring("left", -900, 500), ring("mid", 0, 300), ring("right", 700, 300)], v = look(0, 0, 1);
  expect([...openSet(rings, v, SIZE, null, new Set(), HUB_OPENS)][0]).toBe("mid");
  expect(openSet(rings, v, SIZE, null, new Set(), HUB_OPENS).size).toBe(MOST);
  const two = [ring("a", -600, 300), ring("b", 590, 300), ring("mid", 0, 200)];
  expect(openSet(two, v, SIZE, null, new Set(), HUB_OPENS).has("b")).toBe(true);
  expect(openSet(two, v, SIZE, null, new Set(["a"]), HUB_OPENS).has("a")).toBe(true);
  expect(presence(1, 0)).toBe(1);
  expect(presence(0, 0)).toBe(0);
  expect(presence(0, 0.4)).toBe(0.4);
});

test("a pan places nothing again until it has gone a step, a zoom or a name at the edge does", () => {
  const from = { x: 100, y: 100, k: 0.5 };
  expect(onlyPan(from, { ...from, x: 100 + (PAN_STEP - 1) / 0.5 }, false)).toBe(true);
  expect(onlyPan(from, { ...from, x: 100 + PAN_STEP / 0.5 }, false)).toBe(false);
  expect(onlyPan(from, { ...from, k: 0.51 }, false)).toBe(false);
  expect(onlyPan(from, from, true)).toBe(false);
  expect(onlyPan(null, from, false)).toBe(false);
  expect(panned([{ x0: 10, x1: 20, y0: 10, y1: 20, alpha: 1 }], from, { ...from, x: 120 })[0]).toMatchObject({ x0: 0, x1: 10, y0: 10 });
});

test("an answer that differs by its clock alone is the same answer", () => {
  const text = (weight: number, now: number) => JSON.stringify({ objects: [{ id: "a", label: 'says "now":5', weight }], now });
  const first = sameAnswer(null, text(1, 10));
  expect([first.same, first.now]).toEqual([false, 10]);
  expect(sameAnswer(first, text(1, 4000))).toMatchObject({ same: true, now: 4000 });
  expect(sameAnswer(first, text(2, 4000)).same).toBe(false);
});
