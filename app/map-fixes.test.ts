import { test, expect } from "bun:test";
import { clustersFor, fitRect, fitScene, layoutGraph, slotOf, boundsOf, discRect, farRadius, PAD } from "./chatmap-layout";
import { isTap, tapAction, tapStep, HOLD_MS, TAP_PX } from "./map-tap";
import { arrange, type PaintHub, type PaintItem } from "./map-paint";
import { DIALS_R } from "./map-gauge";
import { LEAF_W } from "./map-kinds";
import { placeBox, titleSpot } from "./map-place";
import { clearOf, tailSub } from "./map-labels";
import type { MapObject } from "./map-model";

const main = await Bun.file(new URL("./main.tsx", import.meta.url)).text();
const map = await Bun.file(new URL("./chatmap.tsx", import.meta.url)).text();
const chat: MapObject = { id: "chat:a", kind: "chat", label: "A chat", weight: 0.5, open: { chat: "a" } };

test("a window is selected by its first tap and opens the composer by the next, never another view", () => {
  const first = tapStep(null, chat.id, "object", chat);
  expect(first).toEqual({ selected: chat.id, act: null });
  expect(tapStep(first.selected, chat.id, "object", chat).act).toEqual({ do: "panel", chat: "a", at: undefined, name: "A chat" });
  expect(tapStep("chat:other", chat.id, "object", chat).act).toBeNull();
  expect(tapStep(null, chat.id, "title", chat).act?.do).toBe("panel"); // its title: at once
  const past = { ...chat, kind: "past-chat" };
  expect([tapStep(null, past.id, "object", past).act, tapStep(past.id, past.id, "object", past).act?.do]).toEqual([null, "panel"]);
  const sub: MapObject = { ...chat, inner: true, open: { chat: "a", spawned: "sub:1" } }; // its transcript, over the map
  expect([tapStep(null, sub.id, "object", sub).act, tapStep(sub.id, sub.id, "object", sub).act?.do]).toEqual([null, "spawned"]);
  expect(tapAction(chat).do).toBe("panel");
});

test("the map's way to a chat is the composer beside it: no tap on the map reaches the chat view", () => {
  const wired = main.slice(main.indexOf("<ChatMapOverlay"), main.indexOf("</React.Suspense>", main.indexOf("<ChatMapOverlay")));
  expect(wired).toContain("composeRef.current({ chat: id, name })");
  expect(wired).not.toContain("nav.open");
  expect(wired).not.toContain("setChatShown");
  expect(map).not.toContain("onOpen(");
});

test("a drag, a pan, a pinch and a held finger are not taps", () => {
  const start = { x: 100, y: 100 }, still = { moved: false, pinched: false, start };
  expect(isTap(still, { x: 102, y: 103 }, 90, "touch")).toBe(true);
  expect(isTap({ ...still, moved: true }, start, 90, "touch")).toBe(false);          // dragged out and back
  expect(isTap(still, { x: 100 + TAP_PX, y: 100 }, 90, "mouse")).toBe(false);       // lifted past the slop
  expect(isTap({ ...still, pinched: true }, start, 90, "touch")).toBe(false);        // two pointers
  expect(isTap(still, start, HOLD_MS, "touch")).toBe(false);                         // long press
  expect(isTap(still, start, HOLD_MS * 3, "mouse")).toBe(true);                      // a slow click is a click
  const down = map.slice(map.indexOf("const onPointerDown"), map.indexOf("const onPointerMove"));
  expect(down.indexOf("pinched = true")).toBeLessThan(down.indexOf('closest("button, .cm-say")')); // also a second finger on a button
  expect(map).toContain("!isTap(g, local(e)");
});

// #region a machine with one device
const machine: MapObject = { id: "machine:m", kind: "machine", label: "m", weight: 0.5, detail: { rows: [{ label: "CPU", value: "5%" }] } };
const device = (n: number): MapObject => ({ id: `device:${n}`, kind: "device", label: "Pixel", group: machine.id, weight: 0.1 });
const circle = (devices: number, k: number) => {
  const objects = [machine, ...Array.from({ length: devices }, (_, i) => device(i))];
  const g = layoutGraph(clustersFor(objects, []), 2), hub = g.hubs.get(machine.id)!;
  const items = objects.slice(1).map((o): PaintItem => {
    const l = slotOf(o)!, p = g.at.get(o.id)!;
    return { id: o.id, hub: machine.id, from: null, role: "member", x: p.x + l.w / 2, y: p.y + l.h / 2, chars: 5, w: l.w, h: l.h, window: false, morph: false, disc: l.disc, ring: false, grow: 1, weight: 0.1, dim: false, status: "free" };
  });
  const painted: PaintHub = { id: machine.id, ...hub, chars: 1, top: hub.y, count: devices, weight: 0.5, status: "idle", lively: false, ring: false, dials: true };
  const out = arrange({ hubs: [painted], items, size: { w: 1172, h: 900 }, narrow: false }, k);
  return { R: out.hubs[0].R, at: items.map((i) => ({ x: i.x - hub.x, y: i.y - hub.y })) };
};
test("a machine with one device is a circle hardly larger than its dials, the device under them", () => {
  const margin = (k: number) => Math.max(26, 10 / k);
  for (const k of [0.6, 1]) {
    const one = circle(1, k);
    expect(one.at[0].x).toBeCloseTo(0);
    expect(one.at[0].y).toBeGreaterThan(150);
    expect(one.R).toBeLessThanOrEqual(DIALS_R + margin(k) + 30);
    expect(2 * one.R * 0.6).toBeLessThan(340); // it was 415px
  }
  const two = circle(2, 0.6);
  expect(two.at.map((p) => Math.abs(p.x)).every((x) => x > 0 && x < LEAF_W)).toBe(true);
});
// #endregion

test("the first sight and Fit are one view, with all of a scene that spreads as it is zoomed out", () => {
  // on a narrow upright screen the first sight is a part of it (map-first.ts); everywhere else it is Fit's view
  expect(map.match(/show\(whole\.current \? fitAll\(\) : firstView\(\)\)/g)).toHaveLength(1);
  expect(map).toContain("if (size.w > NARROW || !tall || !now || drawnFrom.current !== laid) return all;");
  expect(map).toContain("useEffect(() => { if (tidied) fly(fitAll()); }, [tidied]);"); // the Fit press
  expect(map).not.toContain("fitFirst");
  const size = { w: 390, h: 744 }, discs = [{ x: -2000, y: 0, r: 600 }, { x: 2000, y: 3000, r: 600 }];
  const still = () => boundsOf(discs.map(discRect));
  expect(fitScene(still, size, 0.07).k).toBeCloseTo(fitRect(still(), size, 0, 0.07).k, 4);
  // the marks keep 40px of room each side: below 0.05 the scene grows as the zoom falls
  const spreading = (k: number) => boundsOf(discs.map((d) => { const s = Math.max(1, 0.05 / k); return discRect({ ...d, x: d.x * s, y: d.y * s }); }));
  const v = fitScene(spreading, size, 0.09), r = spreading(v.k);
  expect(r.w * v.k).toBeLessThanOrEqual(size.w - 2 * PAD.side + 1);
  expect((r.x - v.x) * v.k).toBeGreaterThanOrEqual(0);
  expect((r.x + r.w - v.x) * v.k).toBeLessThanOrEqual(size.w);
  expect(farRadius("a")).toBeGreaterThan(0);
});

test("the pinned name lies on nothing, and the new-chat box on no machine's dials", () => {
  const window_ = { x0: 300, y0: 0, x1: 500, y1: 200, alpha: 1 }, pill = { w: 140, h: 34 };
  expect(titleSpot(800, pill, [10, 850], [])).toBe(10);
  expect(titleSpot(800, pill, [10, 850], [window_])).toBe(850);
  expect(titleSpot(800, pill, [10], [window_])).toBeNull();
  expect(titleSpot(800, pill, [10], [{ ...window_, alpha: 0.05 }])).toBe(10);
  const screen = { w: 1172, h: 900 }, box = { w: 360, h: 218 };
  expect(placeBox(screen, box, [])).toEqual({ left: 800, top: 670 });
  const dials = [{ left: 780, top: 620, right: 860, bottom: 700 }];
  for (const [s, b] of [[screen, box], [{ w: 390, h: 844 }, { w: 390, h: 220 }]] as const) {
    const avoid = s.w > 640 ? dials : [{ left: 180, top: 700, right: 270, bottom: 790 }];
    const at = placeBox(s, b, avoid);
    for (const a of avoid) expect(at.left + b.w <= a.left || at.left >= a.right || at.top + b.h <= a.top || at.top >= a.bottom).toBe(true);
  }
});

test("a name gives way to a stack's ring, and a long process path is cut to its tail", () => {
  const ring = { x0: 0, y0: 0, x1: 200, y1: 200, alpha: 1, round: true };
  expect(clearOf([{ x0: 60, y0: 60, x1: 120, y1: 74, alpha: 1 }], [ring])).toEqual([0]);
  expect(clearOf([{ x0: 180, y0: 2, x1: 260, y1: 16, alpha: 1 }], [ring])).toEqual([1]); // the corner of its box is free
  expect(tailSub("Projects/claude-terminal-testfix · CPU 0%")).toBe("claude-terminal-testfix · CPU 0%");
  expect(tailSub("x/an-extremely-long-worktree-folder-name · CPU 1%").split(" · ")[0].length).toBeLessThanOrEqual(24);
  expect(tailSub("tmp/ct-merged · CPU 5%")).toBe("tmp/ct-merged · CPU 5%");
  expect(tailSub("a/b/c/d · CPU 5%")).toBe("c/d · CPU 5%");
  expect(tailSub("coc-bot · CPU 5%")).toBe("coc-bot · CPU 5%");
});

test("a new chat's box says what it is", () => {
  expect(main).toContain('"circle" in mapPanel ? "Message"');
  expect(main).toContain('name: "New chat"');
});

test("the panel's pan is set up after the first fit, so a reload with the composer open still fits the map", () => {
  expect(map.indexOf("show(whole.current ? fitAll() : firstView())")).toBeLessThan(map.indexOf("const panelKey"));
});

test("the composer's room is no new screen: the map's shape is the window's, not the narrowed stage's", () => {
  expect(map).toContain("const tall = window.innerHeight > window.innerWidth;");
  expect(map).not.toContain("tall = size.h > size.w");
});

test("the first fit is not worked out from the input of the layout before (at first: an empty one)", () => {
  expect(map).toContain("const ready = drawnFrom.current === laid");
  expect(map.indexOf("drawnFrom.current = laid")).toBeLessThan(map.indexOf("show(whole.current ? fitAll() : firstView())"));
});
