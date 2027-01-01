// A project with live chats keeps an outline round their dots at every zoom; an idle one stays a mark.
import { expect, test } from "bun:test";
import { arrange, paint, type PaintHub, type PaintInput, type PaintItem } from "./map-paint";
import { createEase } from "./map-ease";
import type { MapStatus } from "./map-model";

const hub = (id: string, x: number, status: MapStatus): PaintHub => ({ id, x, y: 0, r: 500, chars: 6, top: 0, count: 6, weight: 0.5, status, lively: status !== "idle", ring: false, dials: false });
const item = (id: string, h: PaintHub, dx: number, dy: number, status: MapStatus): PaintItem => ({ id, hub: h.id, from: null, role: "member", x: h.x + dx, y: dy, live: status !== "idle", chars: 6, w: 240, h: 180, window: false, morph: true, disc: 44, ring: false, grow: 1, weight: 0.3, dim: false, status });
const live = hub("project:live", 0, "busy"), idle = hub("project:idle", 20_000, "idle");
const items = [item("a", live, 300, 100, "busy"), item("b", live, -300, -60, "waiting"), item("c", live, 200, -250, "ready"), item("d", live, -100, 300, "idle"), item("e", idle, 300, 100, "idle")];
const size = { w: 412, h: 915 };
const DOT = 5; // px: the radius of a far dot

for (const k of [0.03, 0.07, 0.12, 0.18, 0.3]) test(`k=${k}: the outline holds the live dots, and no more than them`, () => {
  const out = arrange({ hubs: [live, idle], items, size, narrow: true }, k);
  const [l, i] = out.hubs;
  const dots = items.filter((x) => x.hub === live.id && x.live).map((x) => { const d = out.drawn.get(x.id)!; return Math.hypot(d.x - l.x, d.y - l.y) * k; });
  for (const far of dots) expect(l.R * k).toBeGreaterThanOrEqual(far + DOT - 0.5);
  if (k <= 0.07) {
    expect(l.R * k).toBeLessThan(Math.max(...dots) + DOT + 8); // hugs
    expect(i.R).toBe(i.markR); // idle: the plain mark
  }
});

test("far out only the live project is drawn with an outline", () => {
  const input: PaintInput = { hubs: [live, idle], items, links: [], sparks: [], marked: new Set(), active: new Set(), size, narrow: true, now: 0, held: 1, at: 0, rest: true, ease: createEase() };
  const { regions } = paint(input, { x: -3000, y: -6000, k: 0.06 }, new Map(), new Map()).scene;
  expect(regions!.map((r) => [r.id, r.mark, r.line > 0.2, r.fill])).toEqual([[live.id, true, true, 0]]);
});
